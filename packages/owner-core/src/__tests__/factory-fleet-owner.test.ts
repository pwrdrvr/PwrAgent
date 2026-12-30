import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { defaultFactoryAvailabilityPlan } from "@pwragent/shared/factory-availability";
import { compareFactoryWorkHolders, type FactoryWorkHolder } from "@pwragent/shared/factory-dispatch";
import type { FactoryFleetEnrollment, FactoryPeerConfigureRequest } from "@pwragent/shared/factory-fleet";
import type { FactorySetupGrant } from "@pwragent/shared/setup-proposal";
import { factoryFleetSpendLimit } from "../factory-fleet";
import {
  createFactoryFleetOwner,
  type FactoryFleetOwner,
  type FactoryFleetPeerRead,
  type FactoryFleetState,
} from "../factory-fleet-owner";
import type { FactoryPlacedWork, FactoryWorkHolderStore } from "../factory-work-holders";

const REPO = "github.com/acme/widget";
const M4 = "m4";
const M2 = "m2";
const M5 = "m5";
const OUTPOST = "outpost";
const ALL = [M4, M2, M5, OUTPOST];
const COSTS = { planDigest: "plan-1", models: {}, turnMaxUsd: 1 } as unknown as FactoryFleetEnrollment["costs"];

function memoryHolders(): FactoryWorkHolderStore {
  const kept = new Map<string, FactoryWorkHolder>();
  return {
    read: (repositoryKey, workItemKey) => kept.get(`${repositoryKey} ${workItemKey}`),
    list: (repositoryKey, limit) => [...kept.values()].filter((holder) => holder.repositoryKey === repositoryKey)
      .sort((left, right) => right.updatedAt - left.updatedAt).slice(0, limit),
    merge(holders) {
      for (const holder of holders) {
        const key = `${holder.repositoryKey} ${holder.workItemKey}`;
        const known = kept.get(key);
        if (!known || compareFactoryWorkHolders(holder, known) > 0) kept.set(key, holder);
      }
    },
  };
}

interface Node {
  id: string;
  state: FactoryFleetState;
  online: boolean;
  /** This machine's own path. Every machine uses another one. */
  checkout?: string;
  lookupFails?: boolean;
  reach?: Exclude<FactoryFleetPeerRead["reach"], "ready">;
  settings: Set<FactorySetupGrant>;
  spent: number;
  /** What this machine believes about coordination. */
  pin: { host: string; epoch: number };
  writes: number;
  /** Requests that arrived from other machines. */
  received: { from: string; request: FactoryPeerConfigureRequest }[];
  /** Items this machine placed before the project was shared. */
  placed: FactoryPlacedWork[];
  /** How often it looked for them, which lists every local checkout. */
  placedReads: number;
  owner: FactoryFleetOwner;
}

/** Real owners on an in-memory network. Only storage, settings and the wire are replaced. */
function makeNetwork() {
  const nodes = new Map<string, Node>();
  const loseReplies = { count: 0 };
  /** Lets a message storm fail its test, because it would never let a timer run. */
  let messages = 0;
  /** Status answers that were given but have not arrived. */
  let holding: Promise<void> | undefined;
  let now = Date.UTC(2026, 0, 5, 12);
  const linked = (a: Node, b: Node) => a.online && b.online;

  for (const id of ALL) {
    const node: Node = {
      id,
      online: true,
      state: {
        enrollment: {
          managers: [M4, M2, M5].filter((other) => other !== id),
          grants: ["track_project", "pr_late", "semi_auto", "open_ready_pr"], dailySpendUsd: 50, costs: COSTS,
        },
      },
      checkout: `directory:/Users/${id}/src/widget`,
      settings: new Set(),
      spent: 0,
      pin: { host: M4, epoch: 1 },
      writes: 0,
      received: [],
      placed: [],
      placedReads: 0,
      owner: undefined as never,
    };
    const limit = () => factoryFleetSpendLimit(node.state, { projectKey: node.checkout ?? "" }, id) ?? 0;
    const call = async <T>(target: string, run: (peer: Node) => Promise<T>): Promise<T> => {
      const peer = nodes.get(target)!;
      messages += 1;
      await Promise.resolve();
      if (messages > 20_000) throw new Error("Too many messages");
      if (!linked(node, peer)) throw new Error("Federation request timed out");
      const answer = await run(peer);
      if (loseReplies.count > 0) {
        loseReplies.count -= 1;
        throw new Error("Federation request timed out");
      }
      return structuredClone(answer);
    };
    node.owner = createFactoryFleetOwner({
      local: () => ({ instanceId: id, label: id.toUpperCase(), isContainedOutpost: id === OUTPOST }),
      readState: () => node.state,
      async write(patch) {
        node.writes += 1;
        await Promise.resolve();
        node.state = "availability" in patch
          ? { ...node.state, availability: patch.availability }
          : "enrollment" in patch
          ? { ...node.state, enrollment: patch.enrollment ?? undefined }
          : { ...node.state, fleet: { ...node.state.fleet, [patch.fleetRecord.workflow.repositoryKey]: patch.fleetRecord } };
      },
      async findCheckout(_key, ownerKey) {
        if (node.lookupFails && ownerKey) throw new Error("git failed");
        return node.checkout && (!ownerKey || ownerKey === node.checkout)
          ? { projectKey: node.checkout, label: "widget" }
          : undefined;
      },
      usedUsd: () => node.spent,
      readMissingSettings: async () => (["track_project", "pr_late", "semi_auto", "open_ready_pr", "repair_push"] as const)
        .filter((grant) => !node.settings.has(grant)).map((grant) => ({ grant, reason: "Not in force." })),
      async applySettings({ apply, withdraw }) {
        for (const grant of withdraw) node.settings.delete(grant);
        for (const grant of apply) if (grant !== "semi_auto" || limit() > 0) node.settings.add(grant);
      },
      readAuthority: async () => ({
        authorized: node.pin.host === id, epoch: node.pin.epoch, activeHostInstanceId: node.pin.host, detail: "pinned",
      }),
      coordinatorRefusal: async (_key, caller, epoch) => node.pin.epoch > epoch
        ? "handed over"
        : node.pin.epoch === epoch && node.pin.host !== caller ? "another coordinator" : undefined,
      conditions: () => ({ sampledAt: now }),
      peers: () => ALL.filter((other) => other !== id)
        .map((other) => ({ instanceId: other, label: other.toUpperCase(), isContainedOutpost: other === OUTPOST })),
      repositoryHosts: () => new Map(ALL.map((other) => [other, nodes.get(other)!.checkout ? "yes" : "unknown"])),
      async readPeer(target, request) {
        const peer = nodes.get(target)!;
        if (peer.reach) return { reach: peer.reach, detail: `${target} is ${peer.reach}` };
        if (!linked(node, peer)) return { reach: "disconnected", detail: "This machine is not connected." };
        try {
          const arrives = holding;
          const status = await call(target, (to) => to.owner.status(request, id));
          await arrives;
          return { reach: "ready", status };
        } catch {
          return { reach: "stale", detail: "It did not answer." };
        }
      },
      configurePeer: async (target, request) => await call(target, (to) => {
        to.received.push({ from: id, request });
        return to.owner.configure(structuredClone(request), id);
      }),
      workHolders: memoryHolders(),
      placedWork: async (repositoryKeys) => {
        node.placedReads += 1;
        return node.placed.filter((work) => repositoryKeys.includes(work.repositoryKey));
      },
      now: () => now,
      onError: () => undefined,
    });
    nodes.set(id, node);
  }

  const at = (id: string) => nodes.get(id)!;
  const quiet = async () => {
    for (let turn = 0; turn < 400; turn += 1) await Promise.resolve();
  };
  return {
    at,
    quiet,
    loseReplies,
    messages: () => messages,
    /** Holds back the answers to status requests made during `run`. */
    async holdStatus(run: () => void): Promise<() => void> {
      let release = () => {};
      holding = new Promise<void>((resolve) => { release = resolve; });
      run();
      await quiet();
      holding = undefined;
      return release;
    },
    tick: () => { now += 1_000; },
    limit: (id: string) => factoryFleetSpendLimit(at(id).state, { projectKey: at(id).checkout ?? "" }, id) ?? 0,
    async setUp(from: string, change: Partial<Parameters<FactoryFleetOwner["setWorkflow"]>[0]> = {}) {
      const workflow = at(from).state.fleet?.[REPO]?.workflow;
      const result = await at(from).owner.setWorkflow({
        repositoryKey: REPO, members: [M4, M2, M5], grants: ["track_project", "pr_late", "semi_auto"], dailyBudgetUsd: 30,
        ...(workflow ? { expectedKey: `${workflow.revision}:${workflow.updatedAt}:${workflow.updatedByInstanceId}` } : {}),
        ...change,
      });
      await quiet();
      return result;
    },
    async connect(id: string) {
      at(id).online = true;
      for (const other of ALL) {
        if (other === id || !at(other).online) continue;
        // The refinery assignment is synced on reconnect too.
        const newest = at(id).pin.epoch > at(other).pin.epoch ? at(id).pin : at(other).pin;
        at(id).pin = newest;
        at(other).pin = newest;
      }
      for (const other of ALL) {
        if (other === id || !at(other).online) continue;
        await at(other).owner.syncPeer(id);
        await at(id).owner.syncPeer(other);
      }
      await quiet();
      await at(at(id).pin.host).owner.runBudgets(REPO);
      await quiet();
    },
  };
}

describe("one shared project across machines", () => {
  it("sets up every machine once, each in its own checkout, and divides the budget", async () => {
    const net = makeNetwork();
    const result = await net.setUp(M4);
    expect(result).toMatchObject({ ok: true });
    for (const id of [M4, M2, M5]) {
      expect(net.at(id).state.fleet?.[REPO]?.ownerProjectKey).toBe(`directory:/Users/${id}/src/widget`);
      expect(net.at(id).settings).toEqual(new Set(["track_project", "pr_late", "semi_auto"]));
      expect(net.limit(id)).toBe(10);
    }
    expect(net.at(OUTPOST).state.fleet).toBeUndefined();
    expect(net.at(OUTPOST).received).toEqual([]);
    const view = await net.at(M2).owner.snapshot([REPO]);
    expect(view.projects[0]).toMatchObject({ coordinator: { instanceId: M4 }, budget: { sharedUsd: 30, staleHosts: [] } });
  });

  it.each([
    ["is gone and spent nothing today", {}, "/moved/widget"],
    ["spent money today", { spent: 2 }, "/Users/m5/src/widget"],
    ["cannot be looked up", { lookupFails: true }, "/Users/m5/src/widget"],
  ])("handles a moved checkout when the managed one %s", async (_case, change, expected) => {
    const net = makeNetwork();
    await net.setUp(M4);
    const m5 = net.at(M5);
    m5.checkout = "directory:/moved/widget";
    Object.assign(m5, change);
    // Its settings were made for the old checkout.
    m5.settings.clear();
    net.tick();
    await net.setUp(M4, { members: [M4, M2] });
    net.tick();
    await net.setUp(M4);
    expect(m5.state.fleet?.[REPO]?.ownerProjectKey).toBe(`directory:${expected}`);
    if (expected === "/moved/widget") {
      expect(m5.settings).toEqual(new Set(["track_project", "pr_late", "semi_auto"]));
      expect(net.limit(M5)).toBe(10);
    }
  });

  it("puts only what the owner allowed in force and says what is missing", async () => {
    const net = makeNetwork();
    await net.setUp(M4, { grants: ["track_project", "repair_push"] });
    expect(net.at(M2).settings).toEqual(new Set(["track_project"]));
    const status = await net.at(M2).owner.status({ repositoryKeys: [REPO], includeSettings: true }, M4);
    expect(status.projects[0]?.settings?.remaining).toEqual([
      { grant: "repair_push", reason: "This machine's operator has not allowed managers to set this." },
    ]);
  });

  it("changes nothing on a machine whose owner has not enrolled it", async () => {
    const net = makeNetwork();
    net.at(M5).state = {};
    const result = await net.setUp(M4);
    expect(result.hosts.find((host) => host.instanceId === M5)).toMatchObject({ ok: false });
    expect(net.at(M5).writes).toBe(0);
    expect(net.at(M5).settings.size).toBe(0);
    expect(net.limit(M5)).toBe(0);
  });

  it("joins a project that was offered earlier as soon as its owner enrolls the machine", async () => {
    const net = makeNetwork();
    const enrollment = net.at(M5).state.enrollment!;
    net.at(M5).state = {};
    await net.setUp(M4);
    expect(net.limit(M4)).toBe(15);
    await net.at(M5).owner.setEnrollment(enrollment, [REPO]);
    await net.quiet();
    expect(net.at(M5).state.fleet?.[REPO]?.ownerProjectKey).toBe("directory:/Users/m5/src/widget");
    expect(net.at(M5).settings).toEqual(new Set(["track_project", "pr_late", "semi_auto"]));
    expect([M4, M2, M5].map((id) => net.limit(id))).toEqual([10, 10, 10]);
  });

  it("stops the budget when its owner ends enrollment, and nothing else can bring it back", async () => {
    const net = makeNetwork();
    await net.setUp(M4);
    await net.at(M5).owner.setEnrollment(null);
    await net.quiet();
    expect(net.limit(M5)).toBe(0);
    await net.setUp(M4, { dailyBudgetUsd: 60 });
    expect(net.limit(M5)).toBe(0);
  });

  it("takes a request to enroll or raise a limit from nobody", async () => {
    const net = makeNetwork();
    const before = structuredClone(net.at(M2).state.enrollment);
    await net.setUp(M4, { dailyBudgetUsd: 1_000 });
    expect(net.at(M2).state.enrollment).toEqual(before);
    expect(net.limit(M2)).toBeLessThanOrEqual(50);
  });

  it("lets another machine manage the project while its coordinator is offline", async () => {
    const net = makeNetwork();
    await net.setUp(M4);
    net.at(M4).online = false;
    net.tick();
    const changed = await net.setUp(M5, { grants: ["track_project", "pr_late", "semi_auto", "open_ready_pr"] });
    expect(changed.hosts.find((host) => host.instanceId === M4)).toMatchObject({ ok: false });
    expect(net.at(M2).settings.has("open_ready_pr")).toBe(true);
    // Shares stay as they were: nobody else divides the budget meanwhile.
    expect([net.limit(M2), net.limit(M5)]).toEqual([10, 10]);
    await net.connect(M4);
    expect(net.at(M4).settings.has("open_ready_pr")).toBe(true);
  });

  it("refuses the old coordinator's shares after a handover", async () => {
    const net = makeNetwork();
    await net.setUp(M4);
    net.at(M4).online = false;
    net.at(M2).pin = net.at(M5).pin = { host: M2, epoch: 2 };
    net.at(M4).online = true;
    const share = net.at(M5).state.fleet![REPO]!.share!;
    const { workflow } = net.at(M5).state.fleet![REPO]!;
    await expect(net.at(M5).owner.configure({
      operation: "share", share: { ...share, usd: 30, sequence: 99 }, replacesSequence: share.sequence,
      workflowKey: `${workflow.revision}:${workflow.updatedAt}:${workflow.updatedByInstanceId}`,
    }, M4)).resolves.toMatchObject({ ok: false, reason: "not_coordinator" });
    expect(net.limit(M5)).toBe(10);
  });

  it("names each reason a machine cannot answer", async () => {
    const net = makeNetwork();
    await net.setUp(M4);
    for (const reach of ["disconnected", "stale", "denied", "unsupported"] as const) {
      net.at(M5).reach = reach;
      const view = await net.at(M4).owner.snapshot([REPO]);
      const host = view.hosts.find((entry) => entry.instanceId === M5)!;
      expect(host).toMatchObject({ reach, reachDetail: `m5 is ${reach}` });
      // The last answer stays visible, with its age.
      expect(host.statusAt).toBeTypeOf("number");
      expect(view.projects[0]!.budget.staleHosts).toEqual([M5]);
    }
  });

  it("starts a member once its checkout appears", async () => {
    const net = makeNetwork();
    const { checkout } = net.at(M2);
    net.at(M2).checkout = undefined;
    await net.setUp(M4);
    expect(net.limit(M4)).toBe(15);
    net.at(M2).checkout = checkout;
    await net.at(M4).owner.runBudgets(REPO);
    await net.quiet();
    expect(net.limit(M2)).toBe(10);
  });

  it("does not wait for an offline machine that answered that it has no checkout", async () => {
    const net = makeNetwork();
    net.at(M5).checkout = undefined;
    await net.setUp(M4, { members: [M4, M2] });
    net.at(M5).online = false;
    await net.setUp(M4, { members: [M4, M2], dailyBudgetUsd: 40 });
    expect([net.limit(M4), net.limit(M2)]).toEqual([20, 20]);
  });

  it("changes no machine when one that leaves the project cannot confirm", async () => {
    const net = makeNetwork();
    await net.setUp(M4);
    net.at(M5).online = false;
    net.tick();
    const before = net.at(M2).state.fleet;
    const result = await net.setUp(M4, { members: [M4] });
    expect(result).toMatchObject({ ok: false, hosts: [{ instanceId: M5, ok: false }] });
    expect(net.at(M2).state.fleet).toEqual(before);
    expect(net.limit(M2)).toBe(10);
  });

  it("does not repeat its rounds while another machine also believes that it coordinates", async () => {
    const net = makeNetwork();
    await net.setUp(M4);
    // M2 heard of a handover that M4 has not heard of, and no member can hold a budget.
    for (const id of [M4, M2, M5]) net.at(id).state = { ...net.at(id).state, enrollment: { ...net.at(id).state.enrollment!, dailySpendUsd: 0 } };
    net.at(M2).pin = { host: M2, epoch: 2 };
    for (const id of [M4, M2, M5]) await net.at(id).owner.runBudgets(REPO);
    await net.quiet();
    const before = net.messages();
    await net.at(M4).owner.runBudgets(REPO);
    await net.quiet();
    expect(net.messages() - before).toBeLessThanOrEqual(12);
  });

  it("keeps the newest answer when an older one arrives after it", async () => {
    const net = makeNetwork();
    await net.setUp(M4);
    let early: Promise<unknown> = Promise.resolve();
    const release = await net.holdStatus(() => { early = net.at(M4).owner.snapshot([REPO]); });
    net.tick();
    net.at(M5).spent = 7;
    await net.at(M4).owner.runBudgets(REPO);
    release();
    await early;
    net.at(M5).online = false;
    const view = await net.at(M4).owner.snapshot([REPO]);
    const m5 = view.hosts.find((host) => host.instanceId === M5)!.status!.projects[0]!;
    expect(m5.spend.usedUsd).toBe(7);
  });

  it("still says which settings a machine lacks after a budget round read it", async () => {
    const net = makeNetwork();
    await net.setUp(M4, { grants: ["track_project", "repair_push"] });
    await net.at(M4).owner.snapshot([REPO]);
    await net.at(M4).owner.runBudgets(REPO);
    net.at(M5).online = false;
    const view = await net.at(M4).owner.snapshot([REPO]);
    const m5 = view.hosts.find((host) => host.instanceId === M5)!.status!.projects[0]!;
    expect(m5.settings?.remaining.map((entry) => entry.grant)).toEqual(["repair_push"]);
  });

  it("changes availability only for a manager who saw the current plan", async () => {
    const net = makeNetwork();
    const plan = { ...defaultFactoryAvailabilityPlan(), mode: "draining" as const };
    const request = { operation: "availability" as const, expectedRevision: plan.revision, plan };
    await expect(net.at(M2).owner.configure(request, "stranger")).resolves.toMatchObject({ reason: "not_enrolled" });
    await expect(net.at(M2).owner.configure(request, M4)).resolves.toMatchObject({ ok: true });
    await expect(net.at(M2).owner.configure(request, M5)).resolves.toMatchObject({ reason: "stale" });
    await expect(net.at(M4).owner.peerAvailability(M2)).resolves.toMatchObject({ plan: { mode: "draining" } });
  });
});

type Step =
  | { kind: "toggle"; id: string }
  | { kind: "manage"; id: string; members: string[] }
  | { kind: "handover"; to: string }
  | { kind: "spend"; id: string }
  | { kind: "round"; id: string }
  | { kind: "lose"; count: number };

const machine = fc.constantFrom(M4, M2, M5);
const step: fc.Arbitrary<Step> = fc.oneof(
  fc.record({ kind: fc.constant("toggle" as const), id: machine }),
  fc.record({ kind: fc.constant("manage" as const), id: machine, members: fc.subarray([M4, M2, M5]) }),
  fc.record({ kind: fc.constant("handover" as const), to: machine }),
  fc.record({ kind: fc.constant("spend" as const), id: machine }),
  fc.record({ kind: fc.constant("round" as const), id: machine }),
  fc.record({ kind: fc.constant("lose" as const), count: fc.integer({ min: 1, max: 3 }) }),
);

describe("the project's daily ceiling", () => {
  it("holds across outages, lost replies, handovers and edits, and every machine converges", async () => {
    await fc.assert(fc.asyncProperty(fc.array(step, { maxLength: 14 }), async (steps) => {
      const net = makeNetwork();
      let epoch = 1;
      await net.setUp(M4);
      for (const next of steps) {
        net.tick();
        if (next.kind === "toggle") {
          if (net.at(next.id).online) net.at(next.id).online = false;
          else await net.connect(next.id);
        } else if (next.kind === "manage") await net.setUp(next.id, { members: next.members });
        else if (next.kind === "handover") {
          // An offline coordinator does not hear that it was replaced.
          epoch += 1;
          if (net.at(next.to).online) {
            for (const id of ALL) if (net.at(id).online) net.at(id).pin = { host: next.to, epoch };
          }
        } else if (next.kind === "spend") net.at(next.id).spent = Math.max(net.at(next.id).spent, net.limit(next.id));
        else if (next.kind === "round") await net.at(next.id).owner.runBudgets(REPO);
        else net.loseReplies.count = next.count;
        await net.quiet();
        const committed = [M4, M2, M5].reduce((sum, id) => sum + Math.max(net.at(id).spent, net.limit(id)), 0);
        expect(committed).toBeLessThanOrEqual(30);
      }
      net.loseReplies.count = 0;
      for (const id of [M4, M2, M5]) net.at(id).online = true;
      for (const id of [M4, M2, M5]) await net.connect(id);
      const versions = [M4, M2, M5].map((id) => net.at(id).state.fleet?.[REPO]?.workflow);
      expect(versions[1]).toEqual(versions[0]);
      expect(versions[2]).toEqual(versions[0]);
    }), { numRuns: Number(process.env.MBT_RUNS ?? 60) });
  }, 30_000);
});

describe("which machine holds an item", () => {
  const ITEM = "linear:ORC-1";
  const claim = (holderInstanceId: string) =>
    ({ repositoryKey: REPO, workItemKey: ITEM, holderInstanceId, refineryEpoch: 1 });

  it("tells the other members and never the Outpost", async () => {
    const net = makeNetwork();
    await net.setUp(M4);
    net.at(M4).owner.workHolders.claim(claim(M5));
    await net.quiet();
    expect(net.at(M2).owner.workHolders.placedByOther(REPO, ITEM)).toEqual({ instanceId: M5 });
    expect(net.at(M4).owner.workHolders.placedByOther(REPO, ITEM)).toBeUndefined();
    expect(net.at(OUTPOST).received).toEqual([]);
  });

  it("tells a machine that was away once it reconnects, and through a third machine", async () => {
    const net = makeNetwork();
    await net.setUp(M4);
    net.at(M2).online = false;
    net.at(M4).owner.workHolders.claim(claim(M5));
    await net.quiet();
    net.at(M4).online = false;
    await net.connect(M2);
    expect(net.at(M2).owner.workHolders.placedByOther(REPO, ITEM)).toEqual({ instanceId: M5 });
  });

  it("tells a machine that joins later, including work from before the project was shared", async () => {
    const net = makeNetwork();
    net.at(M4).placed = [{ repositoryKey: REPO, workItemKey: ITEM, holderInstanceId: M4 }];
    await net.setUp(M4, { members: [M4, M2] });
    expect(net.at(M2).owner.workHolders.placedByOther(REPO, ITEM)).toEqual({ instanceId: M4 });
    net.tick();
    await net.setUp(M4, { members: [M4, M2, M5] });
    expect(net.at(M5).owner.workHolders.placedByOther(REPO, ITEM)).toEqual({ instanceId: M4 });
  });

  it.each([1, 10, 20])("looks for its own placed work once when a machine connects, with %i shared projects", async (count) => {
    const net = makeNetwork();
    await net.setUp(M4);
    const keys = Array.from({ length: count }, (_, index) => index ? `${REPO}-${index}` : REPO);
    const { fleet } = net.at(M4).state;
    const record = fleet![REPO]!;
    net.at(M4).state = {
      ...net.at(M4).state,
      fleet: Object.fromEntries(keys.map((repositoryKey) =>
        [repositoryKey, { ...record, workflow: { ...record.workflow, repositoryKey } }])),
    };
    net.at(M4).placed = keys.map((repositoryKey) => ({ repositoryKey, workItemKey: ITEM, holderInstanceId: M4 }));
    net.at(M4).placedReads = 0;
    await net.at(M4).owner.syncPeer(M2);
    expect(net.at(M4).placedReads).toBe(1);
    for (const key of keys) {
      expect(net.at(M2).owner.workHolders.placedByOther(key, ITEM)).toEqual({ instanceId: M4 });
    }
  });

  it("accepts entries only from members and managers of a shared project", async () => {
    const net = makeNetwork();
    const entry = (updatedAt: number): FactoryPeerConfigureRequest => ({
      operation: "holders", repositoryKey: REPO,
      holders: [{ ...claim(M5), coordinatorId: M4, updatedAt }],
    });
    const at = Date.UTC(2026, 0, 5, 12);
    expect(await net.at(M2).owner.configure(entry(at), M4)).toMatchObject({ ok: false, reason: "stale" });
    await net.setUp(M4);
    for (const stranger of ["stranger", OUTPOST]) {
      expect(await net.at(M2).owner.configure(entry(at), stranger)).toMatchObject({ ok: false, reason: "not_enrolled" });
    }
    // An entry from the far future could never be replaced.
    await net.at(M2).owner.configure(entry(at + 7 * 24 * 60 * 60_000), M4);
    expect(net.at(M2).owner.workHolders.placedByOther(REPO, ITEM)).toBeUndefined();
    expect(await net.at(M2).owner.configure(entry(at), M4)).toMatchObject({ ok: true });
    expect(net.at(M2).owner.workHolders.placedByOther(REPO, ITEM)).toEqual({ instanceId: M5 });
  });

  it("ends with the same holder on every machine, whatever order the entries arrive in", () => {
    const holder = fc.record({
      repositoryKey: fc.constant(REPO), workItemKey: fc.constant(ITEM),
      holderInstanceId: fc.option(fc.constantFrom(M4, M2, M5), { nil: undefined }),
      coordinatorId: fc.constantFrom(M4, M2), refineryEpoch: fc.integer({ min: 1, max: 3 }), updatedAt: fc.integer({ min: 1, max: 3 }),
    });
    fc.assert(fc.property(fc.array(holder, { minLength: 1, maxLength: 8 }), fc.infiniteStream(fc.nat()), (entries, order) => {
      const shuffled = entries.map((entry) => ({ entry, rank: order.next().value as number }))
        .sort((left, right) => left.rank - right.rank).map(({ entry }) => entry);
      const [left, right] = [memoryHolders(), memoryHolders()];
      left.merge(entries, 0);
      for (const entry of [...shuffled, ...entries]) right.merge([entry], 0);
      expect(right.read(REPO, ITEM)).toEqual(left.read(REPO, ITEM));
    }), { numRuns: 100 });
  });
});

it.each([[2, 8], [2, 16], [2, 32], [4, 16], [8, 32]])(
  "indexes each peer's projects once per phase (%i peers, %i repositories)", async (count, size) => {
    const keys = Array.from({ length: size }, (_, i) => `github.com/a/repo-${i}`);
    let visits = 0;
    const owner = createFactoryFleetOwner({
      local: () => undefined,
      readState: () => ({}),
      now: () => 0,
      readAuthority: async () => ({ authorized: false, epoch: 0, detail: "standby" }),
      peers: () => Array.from({ length: count }, (_, i) => ({
        instanceId: String(i), label: String(i), isContainedOutpost: false,
      })),
      readPeer: async (instanceId: string) => ({
        reach: "ready",
        status: {
          instanceId, instanceLabel: instanceId, sampledAt: 0, availability: { plan: defaultFactoryAvailabilityPlan() },
          projects: [...keys].reverse().map((key, index) => ({
            get repositoryKey() {
              visits++;
              return key;
            },
            share: { repositoryKey: key, usd: size - index, ceilingUsd: size, refineryEpoch: 1,
              sequence: 1, coordinatorId: "0" },
            spend: { day: "1970-01-01", usedUsd: 1, limitUsd: 2 },
          })),
        },
      }),
    } as unknown as Parameters<typeof createFactoryFleetOwner>[0]);
    const result = await owner.snapshot(keys);
    expect(result.projects.map(project => project.budget.sharedUsd)).toEqual(keys.map((_, index) => count * (index + 1)));
    expect(visits).toBeLessThanOrEqual(2 * count * size);
  },
);
