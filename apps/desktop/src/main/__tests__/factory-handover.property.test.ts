import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createFactoryDispatchOwner, type FactoryDispatchOwner } from "@pwragent/owner-core/factory-dispatch-owner";
import { createFactoryWorkHolders, type FactoryWorkHolders } from "@pwragent/owner-core/factory-work-holders";
import { buildThreadUrl, parseThreadUrl } from "@pwragent/shared/contracts/thread-link";
import type { FactoryPeerDispatchRequest } from "@pwragent/shared/factory-dispatch";
import {
  createEmptyDeliveryLoopAttempts,
  type FactoryDeliveryLoopIssueInput,
  type FactoryDeliveryLoopPlannedAction,
} from "@pwragent/shared/factory-delivery-loop";
import {
  SqliteFactoryDispatchIntentStore,
  SqliteFactoryDispatchReceiptStore,
  SqliteFactoryWorkHolderStore,
} from "@pwragent/sqlite-storage/factory-dispatch-store";
import { createFactoryFederationPlacementService } from "../factory/factory-federation-placement";
import { createFactoryHeldWork } from "../factory/factory-held-work";
import { createFactoryRemoteDispatch } from "../factory/factory-peer-dispatch";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { StateDb } from "../state/state-db";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";

const REPO = "github.com/sample/orchard";
const M4 = "pwr_00000000-0000-4000-8000-000000000004";
const M2 = "pwr_00000000-0000-4000-8000-000000000002";
const M5 = "pwr_00000000-0000-4000-8000-000000000005";
const IDS = [M4, M2, M5];
const STEPS = ["implement", "review_fix", "ci_fix"] as const;
const GIB = 1024 ** 3;

interface Machine {
  id: string;
  db: StateDb;
  online: boolean;
  /** This coordinator's own record of the item. No other machine reads it. */
  issue: FactoryDeliveryLoopIssueInput;
  holders: FactoryWorkHolders;
  dispatch: FactoryDispatchOwner;
}

interface Thread {
  id: string; host: string; busy: boolean; archived: boolean; steps: string[];
  /** Runs in the project's own checkout and owns no work. */
  readOnly: boolean;
}

let dir: string;
let dbs: Map<string, StateDb>;
let previousMetrics: string | undefined;

beforeEach(async () => {
  previousMetrics = process.env[SQLITE_WRITE_METRICS_ENV];
  process.env[SQLITE_WRITE_METRICS_ENV] = "1";
  dir = await mkdtemp(path.join(tmpdir(), "pwragent-factory-handover-"));
  dbs = new Map(IDS.map((id) => [id, StateDb.open(path.join(dir, `${id}.db`))]));
});

afterEach(async () => {
  if (previousMetrics === undefined) delete process.env[SQLITE_WRITE_METRICS_ENV];
  else process.env[SQLITE_WRITE_METRICS_ENV] = previousMetrics;
  for (const db of dbs.values()) db.close();
  await rm(dir, { recursive: true, force: true });
});

let journeys = 0;

/** Three machines that share one project. Each has its own database, checkout path and record of the item. */
function makeFleet(options: { roomiest: string; shareHolders?: boolean }) {
  const itemId = `item-${++journeys}`;
  const projectKey = (id: string) => `directory:/srv/${id.slice(-1)}/orchard`;
  const threads: Thread[] = [];
  const pin = { host: M4, epoch: 1 };
  const lose = { reply: 0, announcement: 0, start: 0 };
  let roomiest = options.roomiest;
  let step = 0;
  let clock = Date.UTC(2026, 0, 5, 12);
  const machines = new Map<string, Machine>();
  const at = (id: string) => machines.get(id)!;
  const lost = () => new Error("Federation request timed out");
  const linked = (from: string, to: string) => at(from).online && at(to).online;
  const liveThread = (id: string) => threads.find((thread) => thread.id === id && !thread.archived);
  const create = (host: string, action: string, workMode: "worktree" | "local") => {
    const thread = { id: `${itemId}-${host.slice(-1)}-${threads.length + 1}`, host, busy: true, archived: false, steps: [action],
      readOnly: workMode === "local" };
    threads.push(thread);
    return thread;
  };
  const turn = (id: string, action: string) => {
    const thread = liveThread(id);
    if (!thread) throw new Error("thread not found");
    if (thread.busy) throw new Error("The thread that owns this item is busy.");
    thread.busy = true;
    thread.steps.push(action);
  };

  for (const id of IDS) {
    const db = dbs.get(id)!;
    const issue: FactoryDeliveryLoopIssueInput = {
      id: itemId, key: "ORC-1", title: "Work ORC-1", state: "todo", labels: [], updatedAt: 1, blockedBy: [],
      preflightStatus: "posted", attempts: createEmptyDeliveryLoopAttempts(),
    };
    const held = createFactoryHeldWork({
      localInstanceId: () => id,
      projectKeys: async ([repositoryKey]) => [{ repositoryKey: repositoryKey!, projectKey: projectKey(id) }],
      listIssues: () => [at(id).issue],
      readIssue: (_projectKey, issueId) => at(id).issue.id === issueId ? at(id).issue : undefined,
    });
    let created: Thread | undefined;
    machines.set(id, {
      id, db, online: true, issue,
      holders: createFactoryWorkHolders({
        store: new SqliteFactoryWorkHolderStore(db),
        localId: () => id,
        isShared: () => true,
        audience: () => IDS.filter((other) => other !== id && linked(id, other)),
        async send(target, _repositoryKey, entries) {
          if (lose.announcement > 0) {
            lose.announcement -= 1;
            throw lost();
          }
          at(target).holders.receive(structuredClone(entries));
          return true;
        },
        placedWork: async (repositoryKeys) => await held.placedWork(repositoryKeys),
        now: () => clock,
        onError: () => undefined,
      }),
      dispatch: createFactoryDispatchOwner({
        store: new SqliteFactoryDispatchReceiptStore(db),
        authorize: async (coordinatorId, request) => {
          if (request.refineryEpoch < pin.epoch || coordinatorId !== pin.host) {
            return { status: "refused", reason: "not_coordinator", detail: "This project was handed to a newer coordinator." };
          }
          if (lose.start === 0) return undefined;
          lose.start -= 1;
          return { status: "refused", reason: "not_accepting_work", detail: "This machine is draining." };
        },
        createThread: async (request) => {
          created = create(id, request.action, request.workMode);
          return { backend: "codex", threadId: created.id };
        },
        startTurn: async (request, thread) => {
          // The first turn is part of starting the thread.
          if (created?.id === thread.threadId) created = undefined;
          else turn(thread.threadId, request.action);
        },
        threadIsLive: async (thread) => Boolean(liveThread(thread.threadId)),
        ownThread: async (repositoryKey, itemKey) => await held.ownThread(repositoryKey, itemKey),
        now: () => clock,
      }),
    });
  }

  const load = (id: string) => ({
    loadAvg1m: 1, cpuCount: 10, activeTurnCount: 0, sampledAt: clock,
    availableMemoryBytes: (id === roomiest ? 96 : 16) * GIB, totalMemoryBytes: 128 * GIB,
  });
  const placement = (id: string) => createFactoryFederationPlacementService({
    localIdentity: () => ({
      instanceId: id, instanceLabel: id.slice(-1), machineId: `hw-${id}`, isOutpost: false, effectiveRole: "full",
      isContainedOutpost: false, isAlwaysOn: true, isInteractive: true,
    }),
    resolveRepositoryKey: async () => REPO,
    evaluateRefineryAuthority: async () => ({ authorized: pin.host === id, epoch: pin.epoch, detail: "pinned" }) as never,
    readDeliveryLoopConfig: () => undefined,
    listPersistedIssues: () => [],
    listPlacementPeers: () => IDS.filter((other) => other !== id).map((other) => ({
      instanceId: other, label: other.slice(-1), status: linked(id, other) ? "connected" : "disconnected",
      machineId: `hw-${other}`, capabilities: ["turn_control", "thread_navigation", "factory_federation_v3"],
      isOutpost: false, effectiveRole: "full", isContainedOutpost: false, isAlwaysOn: true, isInteractive: true,
    })) as never,
    discoverPeerProject: async (other) => ({ ownerProjectKey: projectKey(other) }),
    probeLocalLoadStatus: async () => load(id),
    probePeerLoadStatus: async (other) => load(other),
    dispatchLocal: async ({ action, existingThreadId, workMode }) => {
      const existing = existingThreadId && parseThreadUrl(existingThreadId)?.threadId;
      // An archived thread is replaced, as the real dispatcher does.
      if (existing && liveThread(existing)) {
        turn(existing, action.action);
        return { threadId: existingThreadId };
      }
      return { threadId: buildThreadUrl({ backend: "codex", threadId: create(id, action.action, workMode).id }) };
    },
    dispatchRemote: createFactoryRemoteDispatch({
      remote: (other) => ({
        dispatchFactoryPeerThread: async (request: FactoryPeerDispatchRequest) => await send(id, other, request),
        readThreadMetadata: async ({ threadId }: { threadId: string }) => {
          if (!linked(id, other)) throw lost();
          const thread = liveThread(threadId);
          if (!thread) return { thread: undefined, assertCurrent() {} };
          return { thread: { threadStatus: thread.busy ? "active" : "idle" }, pending: false, assertCurrent() {} };
        },
      }) as never,
      directoryFromKey: (key) => key.replace("directory:", ""),
      resolveNewBackend: async () => "codex",
      requireLease: () => undefined,
      now: () => clock,
    }),
    dispatchIntents: new SqliteFactoryDispatchIntentStore(at(id).db),
    settleRemoteDispatch: async (other, dispatchKey) => await send(id, other, { operation: "settle", dispatchKey }),
    ...(options.shareHolders === false
      ? {}
      : {
        workHolders: at(id).holders,
        findHeldThread: async (repositoryKey: string, itemKey: string) =>
          await at(id).dispatch.heldThread(repositoryKey, itemKey),
      }),
    readLocalTaskStatus: async () => undefined,
    readRemoteTaskStatus: async () => undefined,
    interruptLocalThread: async () => undefined,
    interruptRemoteThread: async () => undefined,
    cleanupLocalWorktree: async () => undefined,
    cleanupRemoteWorktree: async () => undefined,
    now: () => clock,
  });
  async function send(from: string, to: string, request: FactoryPeerDispatchRequest) {
    if (!linked(from, to)) throw lost();
    const answer = await at(to).dispatch.handle(from, structuredClone(request));
    if (lose.reply > 0) {
      lose.reply -= 1;
      throw lost();
    }
    return answer;
  }
  const settleMicrotasks = async () => { for (let i = 0; i < 50; i += 1) await Promise.resolve(); };

  const fleet = {
    at, threads, lose, pin,
    /** Threads that hold a checkout for the item. */
    live: () => threads.filter((thread) => !thread.archived && !thread.readOnly),
    prefer: (id: string) => { roomiest = id; },
    /** The wall clock is corrected, in either direction. */
    jump: (ms: number) => { clock += ms; },
    archive(id: string) {
      const thread = liveThread(id)!;
      thread.archived = true;
      thread.busy = false;
    },
    /** The coordinator's scheduler looks at the item once. */
    async tick(workMode: "worktree" | "local" = "worktree") {
      clock += 1_000;
      const { issue } = at(pin.host);
      // An action always runs the same way: a review reads, and the other steps own a checkout.
      const action = workMode === "local" ? "dispatch_review" : `dispatch_${STEPS[step]}`;
      if (issue.lastCompletedTask && `dispatch_${issue.lastCompletedTask.category}` === action) return undefined;
      const result = await placement(pin.host).dispatchThread({
        projectKey: projectKey(pin.host), projectDir: projectKey(pin.host).replace("directory:", ""),
        workMode, prompt: "Do the work.", issue,
        action: { action, issueId: issue.id, issueKey: issue.key } as unknown as FactoryDeliveryLoopPlannedAction,
        ...(workMode === "worktree" && issue.owningThreadId ? { existingThreadId: issue.owningThreadId } : {}),
      }).catch((error: unknown) => {
        // The scheduler tries again on its next tick. Any other failure is a fault in this test.
        if (!/is busy|active turn|timed out/.test(String(error))) throw error;
        return { placed: false as const, recoveredOwningThread: undefined, dispatchKey: undefined };
      });
      if (result.placed) {
        if (workMode === "worktree") issue.owningThreadId = result.threadId;
        issue.lastDispatchKey = result.dispatchKey ?? issue.lastDispatchKey;
        issue.executionLease = { hostInstanceId: result.hostInstanceId, refineryEpoch: result.refineryEpoch,
          threadRef: result.threadId } as never;
        if (workMode === "worktree") issue.lastCompletedTask = { taskId: result.threadId, category: STEPS[step] } as never;
      }
      else {
        // The runtime saves what an earlier dispatch left behind.
        issue.owningThreadId ??= result.recoveredOwningThread?.threadId;
        issue.lastDispatchKey = result.dispatchKey ?? issue.lastDispatchKey;
      }
      await settleMicrotasks();
      return result;
    },
    /** The running step ends, and the item needs its next one. */
    finish() {
      const running = threads.filter((thread) => thread.busy);
      if (!running.length) return;
      for (const thread of running) thread.busy = false;
      if (step < STEPS.length - 1) step += 1;
    },
    /** The reviewer asks for the same step once more. */
    again: () => { step -= 1; },
    async connect(id: string) {
      at(id).online = true;
      for (const other of IDS) {
        if (!linked(id, other) || other === id) continue;
        await at(id).holders.offer([other], [REPO]);
        await at(other).holders.offer([id], [REPO]);
      }
      await settleMicrotasks();
    },
    disconnect: (id: string) => { at(id).online = false; },
    handOver(id: string) { pin.host = id; pin.epoch += 1; },
  };
  return fleet;
}

const machine = fc.constantFrom(...IDS);
const command = fc.oneof(
  { weight: 4, arbitrary: fc.record({ kind: fc.constant("tick" as const) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("finish" as const) }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("handOver" as const), id: machine }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("disconnect" as const), id: machine }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("connect" as const), id: machine }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("prefer" as const), id: machine }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("loseReply" as const) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("decline" as const) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("readOnly" as const) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("archive" as const) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("jump" as const), ms: fc.integer({ min: -7_200_000, max: 7_200_000 }) }) },
);
type Command = typeof command extends fc.Arbitrary<infer T> ? T : never;

describe("Factory coordinator handover", () => {
  it.each([
    ["the new coordinator itself", M2],
    ["a machine that is offline now", M5],
    ["the old coordinator, which is offline now", M4],
  ])("continues an item that %s already has", async (_where, holder) => {
    const fleet = makeFleet({ roomiest: holder });
    expect(await fleet.tick()).toMatchObject({ placed: true, hostInstanceId: holder });
    fleet.disconnect(M4);
    fleet.disconnect(M5);
    fleet.handOver(M2);
    fleet.prefer(M2);
    const after = await fleet.tick();
    if (holder === M2) expect(after).toMatchObject({ placed: true, hostInstanceId: M2 });
    else expect(after).toMatchObject({ placed: false, blockReason: "owning_host_unavailable", heldBy: { instanceId: holder } });
    expect(fleet.threads.map((thread) => thread.steps)).toEqual([["dispatch_implement"]]);

    await fleet.connect(M4);
    await fleet.connect(M5);
    await fleet.tick();
    fleet.finish();
    expect(await fleet.tick()).toMatchObject({ placed: true, hostInstanceId: holder });
    expect(fleet.threads.map((thread) => thread.steps)).toEqual([["dispatch_implement", "dispatch_review_fix"]]);
  });

  it("starts the item elsewhere only when the operator takes it over", async () => {
    const fleet = makeFleet({ roomiest: M5 });
    await fleet.tick();
    fleet.disconnect(M4);
    fleet.disconnect(M5);
    fleet.handOver(M2);
    expect(await fleet.tick()).toMatchObject({ placed: false, blockReason: "owning_host_unavailable" });
    fleet.at(M2).issue.placementOverride = { executionTarget: "any", takeoverFromInstanceId: M5 };
    expect(await fleet.tick()).toMatchObject({ placed: true, hostInstanceId: M2 });
    // The first coordinator returns with its own older record of the item.
    await fleet.connect(M4);
    await fleet.connect(M5);
    fleet.finish();
    fleet.finish();
    fleet.handOver(M4);
    expect(await fleet.tick()).toMatchObject({ placed: true, hostInstanceId: M2 });
    expect(fleet.threads.map((thread) => thread.host)).toEqual([M5, M2]);
  });

  it("finds a thread here when the announcement never arrived", async () => {
    const fleet = makeFleet({ roomiest: M2 });
    fleet.lose.announcement = 2;
    await fleet.tick();
    fleet.disconnect(M4);
    fleet.handOver(M2);
    fleet.prefer(M5);
    expect(await fleet.tick()).toMatchObject({ placed: true, hostInstanceId: M2 });
    expect(fleet.threads).toHaveLength(1);
  });

  it("keeps the item on its machine when the answer to a repeated step is lost", async () => {
    const fleet = makeFleet({ roomiest: M5 });
    fleet.lose.announcement = 1;
    await fleet.tick();
    // M2 never heard where the item is, and picks the same machine itself.
    fleet.handOver(M2);
    fleet.lose.reply = 1;
    // M5 answers that it already runs this step, and M2 never hears it.
    await fleet.tick();
    fleet.prefer(M2);
    expect(await fleet.tick()).toMatchObject({ placed: true, hostInstanceId: M5 });
    expect(fleet.threads.map((thread) => thread.steps)).toEqual([["dispatch_implement"]]);
  });

  it("still knows where the item is after that machine declines a read-only step", async () => {
    const fleet = makeFleet({ roomiest: M5 });
    await fleet.tick();
    fleet.finish();
    fleet.lose.start = 1;
    expect(await fleet.tick("local")).toMatchObject({ placed: false });
    fleet.prefer(M2);
    fleet.handOver(M2);
    expect(await fleet.tick()).toMatchObject({ placed: true, hostInstanceId: M5 });
    expect(fleet.threads.map((thread) => thread.steps)).toEqual([["dispatch_implement", "dispatch_review_fix"]]);
  });

  it.each([
    ["is declined", { start: 1, reply: 0 }],
    ["also loses its answer", { start: 0, reply: 1 }],
  ])("remembers a builder thread whose answer was lost when the read-only step after it %s", async (_how, lost) => {
    const fleet = makeFleet({ roomiest: M5 });
    fleet.lose.reply = 1;
    await fleet.tick();
    fleet.finish();
    // The scheduler saw the pull request, so it asks for a review of work it never heard was placed.
    expect(await fleet.tick("local")).toMatchObject({ placed: false, blockReason: "dispatch_unconfirmed" });
    Object.assign(fleet.lose, lost);
    expect(await fleet.tick("local")).toMatchObject({ placed: false });
    await fleet.tick("local");
    fleet.finish();
    fleet.prefer(M2);
    expect(await fleet.tick()).toMatchObject({ placed: true, hostInstanceId: M5 });
    expect(fleet.live().map((thread) => thread.steps.length)).toEqual([2]);
  });

  it("runs the second round of a step whose first answer was lost", async () => {
    const fleet = makeFleet({ roomiest: M5 });
    await fleet.tick();
    fleet.finish();
    fleet.lose.reply = 1;
    await fleet.tick();
    fleet.finish();
    fleet.again();
    fleet.prefer(M4);
    await fleet.tick("local");
    await fleet.tick("local");
    await fleet.tick();
    expect(fleet.live().map((thread) => thread.steps)).toEqual([
      ["dispatch_implement", "dispatch_review_fix", "dispatch_review_fix"],
    ]);
  });

  it("keeps an item where it runs after an earlier coordinator learns that its own dispatch was declined", async () => {
    const fleet = makeFleet({ roomiest: M4 });
    fleet.handOver(M5);
    fleet.lose.start = 1;
    fleet.lose.reply = 1;
    expect(await fleet.tick()).toMatchObject({ placed: false, blockReason: "dispatch_unconfirmed" });
    fleet.handOver(M4);
    fleet.prefer(M5);
    expect(await fleet.tick()).toMatchObject({ placed: true, hostInstanceId: M4 });
    fleet.handOver(M5);
    await fleet.tick();
    expect(fleet.live().map((thread) => thread.host)).toEqual([M4]);
  });

  it("does not mistake the machine of a read-only step for the one that has the checkout", async () => {
    const fleet = makeFleet({ roomiest: M5 });
    fleet.handOver(M5);
    expect(await fleet.tick()).toMatchObject({ placed: true, hostInstanceId: M5 });
    fleet.finish();
    fleet.prefer(M4);
    expect(await fleet.tick("local")).toMatchObject({ placed: true, hostInstanceId: M4 });
    expect(await fleet.tick()).toMatchObject({ placed: true, hostInstanceId: M5 });
    fleet.finish();
    await fleet.tick("local");
    fleet.handOver(M4);
    expect(await fleet.tick()).toMatchObject({ placed: true, hostInstanceId: M5 });
    expect(fleet.live().map((thread) => thread.steps.length)).toEqual([3]);
  });

  it("finds the current thread after the owner's clock was set back", async () => {
    const fleet = makeFleet({ roomiest: M5 });
    await fleet.tick();
    fleet.finish();
    fleet.archive(fleet.threads[0]!.id);
    fleet.jump(-60 * 60_000);
    fleet.at(M4).issue.owningThreadId = undefined;
    expect(await fleet.tick()).toMatchObject({ placed: true, hostInstanceId: M5 });
    expect(fleet.live()).toHaveLength(1);
    fleet.handOver(M2);
    await fleet.tick();
    expect(fleet.live()).toHaveLength(1);
  });

  it("continues the thread another coordinator started here after the first one was archived", async () => {
    const fleet = makeFleet({ roomiest: M4 });
    await fleet.tick();
    fleet.finish();
    fleet.archive(fleet.threads[0]!.id);
    fleet.handOver(M2);
    fleet.lose.reply = 1;
    await fleet.tick();
    fleet.handOver(M4);
    // M4 still has the archived thread on record, and its machine has the live one.
    expect(await fleet.tick()).toMatchObject({ placed: true, hostInstanceId: M4 });
    expect(fleet.live()).toHaveLength(1);
  });

  it("does not return to a machine the item was taken from while its answer was outstanding", async () => {
    const fleet = makeFleet({ roomiest: M2 });
    fleet.lose.reply = 1;
    await fleet.tick();
    fleet.disconnect(M2);
    fleet.handOver(M5);
    fleet.prefer(M5);
    fleet.at(M5).issue.placementOverride = { executionTarget: "any", takeoverFromInstanceId: M2 };
    expect(await fleet.tick()).toMatchObject({ placed: true, hostInstanceId: M5 });
    await fleet.connect(M2);
    fleet.handOver(M4);
    expect(await fleet.tick()).toMatchObject({ placed: true, hostInstanceId: M5 });
    expect(fleet.threads.map((thread) => [thread.host, thread.steps])).toEqual([
      [M2, ["dispatch_implement"]],
      [M5, ["dispatch_implement"]],
    ]);
  });

  it("never gives one item two threads across any order of handovers and disconnections", async () => {
    await fc.assert(fc.asyncProperty(
      machine, fc.array(command, { minLength: 4, maxLength: 24 }),
      async (roomiest, commands: Command[]) => {
        const fleet = makeFleet({ roomiest });
        /** Machines that have heard, directly or through another one, that the item is placed. */
        const informed = new Set<string>();
        const spread = () => {
          if (IDS.some((id) => informed.has(id) && fleet.at(id).online)) {
            for (const id of IDS) if (fleet.at(id).online) informed.add(id);
          }
        };
        const tick = async (workMode?: "local") => {
          const { host } = fleet.pin;
          // Nobody can tell a machine that was away for the whole time. Its operator decides.
          if (!fleet.at(host).online || (fleet.threads.length > 0 && !informed.has(host))) return undefined;
          const result = await fleet.tick(workMode);
          if (fleet.threads.length > 0) {
            informed.add(host);
            spread();
          }
          return result;
        };
        for (const next of commands) {
          if (next.kind === "tick") await tick();
          else if (next.kind === "finish") fleet.finish();
          else if (next.kind === "handOver") fleet.handOver(next.id);
          else if (next.kind === "disconnect") fleet.disconnect(next.id);
          else if (next.kind === "prefer") fleet.prefer(next.id);
          else if (next.kind === "loseReply") fleet.lose.reply = 1;
          else if (next.kind === "decline") fleet.lose.start = 1;
          else if (next.kind === "readOnly") await tick("local");
          else if (next.kind === "jump") fleet.jump(next.ms);
          else if (next.kind === "archive") {
            // Only a finished thread can be archived.
            const idle = fleet.live().find((thread) => !thread.busy);
            if (idle) fleet.archive(idle.id);
          }
          else {
            await fleet.connect(next.id);
            spread();
          }
          expect(fleet.live().length).toBeLessThanOrEqual(1);
        }
        // Once every machine is back, the current coordinator reaches the one thread.
        fleet.lose.reply = 0;
        fleet.lose.start = 0;
        for (const id of IDS) await fleet.connect(id);
        spread();
        await tick();
        fleet.finish();
        await tick();
        await tick();
        const [live] = fleet.live();
        // Nothing replaces a thread that is archived after its last step.
        if (!live && fleet.threads.some((thread) => thread.archived || thread.readOnly)) return;
        expect(fleet.live()).toHaveLength(1);
        expect(fleet.at(fleet.pin.host).issue.owningThreadId).toContain(live!.id);
      },
    ), {
      // Heavy fixture: raise this by hand for a local search.
      numRuns: 5,
      examples: [
        // Gave the item a second thread while placement was known only to the coordinator that made it.
        [M5, [{ kind: "tick" }, { kind: "prefer", id: M4 }, { kind: "handOver", id: M2 }]],
      ],
    });
  });

  it("writes one row on each machine for a new item, and nothing for its next steps", async () => {
    const fleet = makeFleet({ roomiest: M4 });
    const { writes } = await measureSqliteWrites(async () => {
      await fleet.tick();
      fleet.finish();
      await fleet.tick();
      await fleet.connect(M2);
      await fleet.connect(M5);
    });
    expect(fleet.threads).toHaveLength(1);
    expectSqliteWriteBudget({
      scenario: "factory-work-holder-announcement",
      note: "One item placed on the coordinator with two other machines: one holder row on each of the three. The next step and a reconnect add none.",
      writes,
    });
  });
});
