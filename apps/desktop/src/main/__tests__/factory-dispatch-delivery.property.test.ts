import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createFactoryDispatchOwner,
  type FactoryDispatchIntentStore,
  type FactoryDispatchOwner,
  type FactoryDispatchReceiptStore,
} from "@pwragent/owner-core/factory-dispatch-owner";
import type { FactoryPeerDispatchRequest, FactoryPeerDispatchResponse } from "@pwragent/shared/factory-dispatch";
import {
  createEmptyDeliveryLoopAttempts,
  type FactoryDeliveryLoopIssueInput,
  type FactoryDeliveryLoopPlannedAction,
} from "@pwragent/shared/factory-delivery-loop";
import {
  SqliteFactoryDispatchIntentStore,
  SqliteFactoryDispatchReceiptStore,
} from "@pwragent/sqlite-storage/factory-dispatch-store";
import { createFactoryFederationPlacementService } from "../factory/factory-federation-placement";
import { createFactoryRemoteDispatch } from "../factory/factory-peer-dispatch";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { StateDb } from "../state/state-db";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";

const REPO = "github.com/pwrdrvr/pwragent";
const M4 = "pwr_00000000-0000-4000-8000-000000000004";
const M2 = "pwr_00000000-0000-4000-8000-000000000002";
const V3 = ["turn_control", "thread_navigation", "factory_federation_v3"];

/** What the network does with one request: `late` drops it now and delivers it after a later tick. */
type Delivery = "ok" | "lost_request" | "lost_reply" | "late";

let dir: string;
let db: StateDb;
let receipts: FactoryDispatchReceiptStore;
let intents: FactoryDispatchIntentStore;
let previousMetrics: string | undefined;

beforeEach(async () => {
  previousMetrics = process.env[SQLITE_WRITE_METRICS_ENV];
  process.env[SQLITE_WRITE_METRICS_ENV] = "1";
  dir = await mkdtemp(path.join(tmpdir(), "pwragent-factory-dispatch-"));
  db = StateDb.open(path.join(dir, "state.db"));
  receipts = new SqliteFactoryDispatchReceiptStore(db);
  intents = new SqliteFactoryDispatchIntentStore(db);
});

afterEach(async () => {
  if (previousMetrics === undefined) delete process.env[SQLITE_WRITE_METRICS_ENV];
  else process.env[SQLITE_WRITE_METRICS_ENV] = previousMetrics;
  db.close();
  await rm(dir, { recursive: true, force: true });
});

let journeys = 0;

/** The M4 dispatches one item to the M2 over a network that loses messages. */
function makeJourney(options: {
  capabilities?: string[];
  factoryCpu?: Parameters<typeof createFactoryFederationPlacementService>[0]["factoryCpu"];
} = {}) {
  const capabilities = options.capabilities ?? V3;
  const issue: FactoryDeliveryLoopIssueInput = {
    id: `item-${++journeys}`,
    key: "PWR-1",
    title: "Work PWR-1",
    state: "todo",
    labels: [],
    updatedAt: 1_790_000_000_000,
    blockedBy: [],
    preflightStatus: "posted",
    attempts: createEmptyDeliveryLoopAttempts(),
    placementOverride: {
      executionTarget: "peer",
      pinnedInstanceId: M2,
    },
  };
  const threads: string[] = [];
  const turns: string[] = [];
  const network: Delivery[] = [];
  const late: FactoryPeerDispatchRequest[] = [];

  const newThread = () => {
    threads.push(`${issue.id}-thread-${threads.length + 1}`);
    return threads.at(-1)!;
  };
  const createOwner = (): FactoryDispatchOwner => createFactoryDispatchOwner({
    store: receipts,
    authorize: async () => undefined,
    createThread: async () => ({ backend: "codex", threadId: newThread() }),
    startTurn: async (_request, thread) => { turns.push(thread.threadId); },
    threadIsLive: async (thread) => threads.includes(thread.threadId),
    now: Date.now,
  });
  let owner = createOwner();
  const lost = () => new Error("Federation request timed out: backend.dispatchFactoryPeerThread");
  async function send(request: FactoryPeerDispatchRequest): Promise<FactoryPeerDispatchResponse> {
    const delivery = network.shift() ?? "ok";
    if (delivery === "late") late.push(request);
    if (delivery === "late" || delivery === "lost_request") throw lost();
    const answer = await owner.handle(M4, request);
    if (delivery === "lost_reply") throw lost();
    return answer;
  }

  const placement = () => createFactoryFederationPlacementService({
    localIdentity: () => ({
      instanceId: M4, instanceLabel: "M4", machineId: "hw-m4", isOutpost: false, effectiveRole: "full",
      isContainedOutpost: false, isAlwaysOn: false, isInteractive: true,
    }),
    resolveRepositoryKey: async () => REPO,
    evaluateRefineryAuthority: async () => ({ authorized: true, epoch: 1 }) as never,
    readDeliveryLoopConfig: () => undefined,
    listPersistedIssues: () => [],
    listPlacementPeers: () => [{
      instanceId: M2, label: "M2", status: "connected", machineId: "hw-m2", capabilities, isOutpost: false,
      effectiveRole: "full", isContainedOutpost: false, isAlwaysOn: true, isInteractive: false,
    }] as never,
    factoryCpu: options.factoryCpu,
    discoverPeerProject: async () => ({ ownerProjectKey: "directory:/srv/pwragent" }),
    dispatchLocal: async () => { throw new Error("The item is pinned to the M2."); },
    dispatchRemote: createFactoryRemoteDispatch({
      remote: () => ({
        dispatchFactoryPeerThread: send,
        // What an owner without keyed dispatch offers: every request makes another thread.
        startThread: async () => {
          const delivery = network.shift() ?? "ok";
          if (delivery === "late" || delivery === "lost_request") throw lost();
          const threadId = newThread();
          if (delivery === "lost_reply") throw lost();
          return { threadId };
        },
        startTurn: async ({ threadId }: { threadId: string }) => { turns.push(threadId); },
      }) as never,
      directoryFromKey: (key) => key.replace("directory:", ""),
      resolveNewBackend: async () => "codex",
      requireLease: () => undefined,
    }),
    dispatchIntents: intents,
    settleRemoteDispatch: async (_instanceId, dispatchKey) => await send({ operation: "settle", dispatchKey }),
    readLocalTaskStatus: async () => undefined,
    readRemoteTaskStatus: async () => undefined,
    interruptLocalThread: async () => undefined,
    interruptRemoteThread: async () => undefined,
    cleanupLocalWorktree: async () => undefined,
    cleanupRemoteWorktree: async () => undefined,
  });

  return {
    issue, network, threads, turns,
    restartOwner: () => { owner = createOwner(); },
    async deliverLate() {
      for (const request of late.splice(0)) await owner.handle(M4, request);
    },
    /** One scheduler tick. A new service each time, as after a coordinator restart. */
    tick: async () => await placement().dispatchThread({
      projectKey: "directory:/repos/m4",
      projectDir: "/repos/m4",
      workMode: "worktree",
      prompt: "Do the work.",
      issue,
      action: { action: "dispatch_builder", issueId: issue.id, issueKey: "PWR-1" } as unknown as FactoryDeliveryLoopPlannedAction,
    }),
  };
}

describe("Factory dispatch delivery", () => {
  it("never downgrades a keyed candidate when its live directory retires during placement", async () => {
    const capabilities = [...V3];
    const held = new Set<string>();
    const journey = makeJourney({
      capabilities,
      factoryCpu: {
        resource: machine => machine === "hw-m2" ? "cpu-m2" : undefined,
        async perform({ action, resourceId, requestId }) {
          if (action === "reserve") {
            held.add(requestId);
            capabilities.splice(capabilities.indexOf("factory_federation_v3"), 1);
            return { state: "granted", resourceId, requestId, allocationId: "slot", generation: 1, deadlineAt: Date.now() + 60000 };
          }
          if (action === "release") held.delete(requestId);
          return null;
        },
      },
    });
    expect(await journey.tick()).toMatchObject({ placed: false, blockReason: "hosts_not_accepting_work" });
    expect(capabilities).not.toContain("factory_federation_v3");
    expect(held.size).toBe(0);
    expect(journey.threads).toEqual([]);
    expect(journey.turns).toEqual([]);
  });

  it("starts an item once however many requests and replies are lost", async () => {
    await fc.assert(fc.asyncProperty(
      fc.array(fc.constantFrom<Delivery>("ok", "lost_request", "lost_reply", "late"), { maxLength: 8 }),
      fc.array(fc.boolean(), { minLength: 10, maxLength: 10 }),
      async (deliveries, restarts) => {
        const journey = makeJourney();
        journey.network.push(...deliveries);
        let result = await journey.tick();
        for (let tick = 0; !result.placed && tick < 10; tick += 1) {
          expect(result).toMatchObject({ blockReason: "dispatch_unconfirmed" });
          if (restarts[tick]) journey.restartOwner();
          result = await journey.tick();
        }
        await journey.deliverLate();
        expect(result).toMatchObject({ placed: true, hostInstanceId: M2 });
        expect(journey.threads).toHaveLength(1);
        expect(journey.turns).toEqual(journey.threads);
        expect(result.threadId).toContain(journey.threads[0]);
      },
    ), {
      // Heavy fixture: raise this by hand for a local search.
      numRuns: 5,
      examples: [
        [["lost_reply"], new Array<boolean>(10).fill(false)],
        [["lost_request", "late"], new Array<boolean>(10).fill(true)],
        [["late", "lost_reply", "late"], new Array<boolean>(10).fill(true)],
      ],
    });
  });

  it("waits for the operator when an older version cannot confirm a lost reply", async () => {
    const journey = makeJourney({ capabilities: ["turn_control", "thread_navigation"] });
    journey.network.push("lost_reply");
    for (let tick = 0; tick < 3; tick += 1) {
      expect(await journey.tick()).toMatchObject({ placed: false, blockReason: "dispatch_unconfirmed" });
    }
    expect(journey.threads).toHaveLength(1);
  });

  it("records one intent and two receipts for a dispatch, and nothing for a repeated question", async () => {
    const journey = makeJourney();
    const { writes } = await measureSqliteWrites(async () => {
      journey.network.push("lost_reply");
      await journey.tick();
      await journey.tick();
    });
    expect(journey.turns).toHaveLength(1);
    expectSqliteWriteBudget({
      scenario: "factory-remote-dispatch-lost-reply",
      note: "One remote dispatch: the coordinator's intent, then the owner's reservation and thread receipt. Settling the lost reply only reads.",
      writes,
    });
  });

  it("forgets receipts after 90 days", () => {
    const day = 24 * 60 * 60_000;
    const receipt = (dispatchKey: string, updatedAt: number) => ({
      coordinatorId: M4, dispatchKey, repositoryKey: REPO, workItemKey: dispatchKey, refineryEpoch: 1,
      state: "thread" as const, updatedAt,
    });
    receipts.insert(receipt("old", 0));
    receipts.insert(receipt("recent", 10 * day));
    receipts.insert(receipt("new", 91 * day));
    expect(["old", "recent", "new"].map((key) => receipts.read(M4, key)?.dispatchKey)).toEqual([undefined, "recent", "new"]);
  });
});
