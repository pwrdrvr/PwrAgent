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

interface Thread { id: string; host: string; busy: boolean; archived: boolean; steps: string[] }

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
  const lose = { reply: 0, announcement: 0 };
  let roomiest = options.roomiest;
  let step = 0;
  let clock = Date.UTC(2026, 0, 5, 12);
  const machines = new Map<string, Machine>();
  const at = (id: string) => machines.get(id)!;
  const lost = () => new Error("Federation request timed out");
  const linked = (from: string, to: string) => at(from).online && at(to).online;
  const liveThread = (id: string) => threads.find((thread) => thread.id === id && !thread.archived);
  const create = (host: string, action: string) => {
    const thread = { id: `${itemId}-${host.slice(-1)}-${threads.length + 1}`, host, busy: true, archived: false, steps: [action] };
    threads.push(thread);
    return thread;
  };
  const turn = (id: string, action: string) => {
    const thread = liveThread(id);
    if (!thread) throw new Error("no rollout found for thread");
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
      projectKeys: async () => [projectKey(id)],
      listIssues: () => [at(id).issue],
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
        placedWork: async (repositoryKey) => await held.placedWork(repositoryKey),
        now: () => clock,
        onError: () => undefined,
      }),
      dispatch: createFactoryDispatchOwner({
        store: new SqliteFactoryDispatchReceiptStore(db),
        authorize: async (coordinatorId, request) => request.refineryEpoch >= pin.epoch && coordinatorId === pin.host
          ? undefined
          : { status: "refused", reason: "not_coordinator", detail: "This project was handed to a newer coordinator." },
        createThread: async (request) => {
          created = create(id, request.action);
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
    dispatchLocal: async ({ action, existingThreadId }) => {
      const existing = existingThreadId && parseThreadUrl(existingThreadId)?.threadId;
      if (existing) {
        turn(existing, action.action);
        return { threadId: existingThreadId };
      }
      return { threadId: buildThreadUrl({ backend: "codex", threadId: create(id, action.action).id }) };
    },
    dispatchRemote: createFactoryRemoteDispatch({
      remote: (other) => ({
        dispatchFactoryPeerThread: async (request: FactoryPeerDispatchRequest) => await send(id, other, request),
        readThread: async ({ threadId }: { threadId: string }) => {
          if (!linked(id, other)) throw lost();
          const thread = liveThread(threadId);
          if (!thread) throw new Error("no rollout found for thread");
          return { threadStatus: thread.busy ? "active" : "idle" };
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
    live: () => threads.filter((thread) => !thread.archived),
    prefer: (id: string) => { roomiest = id; },
    /** The coordinator's scheduler looks at the item once. */
    async tick() {
      clock += 1_000;
      const { issue } = at(pin.host);
      const action = `dispatch_${STEPS[step]}`;
      if (issue.lastCompletedTask && `dispatch_${issue.lastCompletedTask.category}` === action) return undefined;
      const result = await placement(pin.host).dispatchThread({
        projectKey: projectKey(pin.host), projectDir: projectKey(pin.host).replace("directory:", ""),
        workMode: "worktree", prompt: "Do the work.", issue,
        action: { action, issueId: issue.id, issueKey: issue.key } as unknown as FactoryDeliveryLoopPlannedAction,
        ...(issue.owningThreadId ? { existingThreadId: issue.owningThreadId } : {}),
      }).catch((error: unknown) => {
        // The scheduler tries again on its next tick. Any other failure is a fault in this test.
        if (!/is busy|active turn|timed out/.test(String(error))) throw error;
        return { placed: false as const };
      });
      if (result.placed) {
        issue.owningThreadId = result.threadId;
        issue.executionLease = { hostInstanceId: result.hostInstanceId, refineryEpoch: result.refineryEpoch } as never;
        issue.lastCompletedTask = { taskId: result.threadId, category: STEPS[step] } as never;
      }
      await settleMicrotasks();
      return result;
    },
    /** The running step ends, and the item needs its next one. */
    finish() {
      const running = threads.find((thread) => thread.busy);
      if (!running) return;
      running.busy = false;
      if (step < STEPS.length - 1) step += 1;
    },
    async connect(id: string) {
      at(id).online = true;
      for (const other of IDS) {
        if (!linked(id, other) || other === id) continue;
        await at(id).holders.offer(other, REPO);
        await at(other).holders.offer(id, REPO);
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
        const tick = async () => {
          const { host } = fleet.pin;
          // Nobody can tell a machine that was away for the whole time. Its operator decides.
          if (!fleet.at(host).online || (fleet.threads.length > 0 && !informed.has(host))) return undefined;
          const result = await fleet.tick();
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
          else {
            await fleet.connect(next.id);
            spread();
          }
          expect(fleet.live().length).toBeLessThanOrEqual(1);
        }
        // Once every machine is back, the current coordinator reaches the one thread.
        fleet.lose.reply = 0;
        for (const id of IDS) await fleet.connect(id);
        spread();
        await tick();
        fleet.finish();
        await tick();
        await tick();
        expect(fleet.live()).toHaveLength(1);
        expect(fleet.at(fleet.pin.host).issue.owningThreadId).toContain(fleet.live()[0]!.id);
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
