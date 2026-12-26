import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import type { FederationCapability, FederationRemoteTarget } from "@pwragent/shared/contracts/federation";
import {
  THREAD_DEPENDENCIES_FEDERATION_CAPABILITY, THREAD_DEPENDENCY_HOLDS_FEDERATION_CAPABILITY, THREAD_DEPENDENCY_NOTICES_FEDERATION_CAPABILITY,
  type ThreadDependency,
} from "@pwragent/shared/contracts/thread-dependencies";
import { ThreadDependencyCoordinator } from "../app-server/thread-dependency-coordinator";
import { MemoryThreadDependencyStore } from "./helpers/memory-thread-dependency-store";
import {
  PEER_ACTIVE_TIMEOUT_MS, THREAD_DEPENDENCIES_UNSUPPORTED_MESSAGE, THREAD_DEPENDENCY_HOLDS_UNSUPPORTED_MESSAGE,
  appendPeerDependents, collectPeerActiveDependencies, readPeerActiveDependencies,
  manageRemoteThreadDependencies, markPeerWaitsOnSettledThreadsDone, qualifyPeerDependentOwners, readFederationThreadDependenciesRequest,
  readFederationThreadDependencyProvenance, THREAD_DEPENDENCY_PROVENANCE_UNSUPPORTED_MESSAGE,
  collectUntoldPeerNoticeWaits, recordPeerNotices, untoldPeerNoticeWaits,
  type ThreadDependenciesFederationRuntime,
} from "../app-server/thread-dependencies-federation";

const lab: FederationRemoteTarget = { scope: "remote", instanceId: "lab" };
const win: FederationRemoteTarget = { scope: "remote", instanceId: "win" };

function wait(id: string, conditionTarget: string, threadId = "prereq"): ThreadDependency {
  return {
    id, backend: "codex", threadId: "waiting", status: "waiting", mode: "all", onFailure: "notify", deliver: "operator",
    createdAt: 1, updatedAt: 1, evidence: [],
    conditions: [{ backend: "codex", threadId, when: "marked_done", target: { scope: "remote", instanceId: conditionTarget } }],
  };
}

function runtime(peers: Array<{ target: FederationRemoteTarget; capabilities: FederationCapability[]; answer: () => Promise<{ dependencies: ThreadDependency[] }> }>) {
  const calls: Array<{ instanceId: string; request: unknown }> = [];
  const value: ThreadDependenciesFederationRuntime = {
    connectedPeerTargets: () => peers.map(({ target, capabilities }) => ({ target, capabilities })),
    remoteTargetSupportsCapability: (target, capability) => peers.find((peer) => peer.target.instanceId === target.instanceId)?.capabilities.includes(capability) ?? false,
    remoteBackend: (target) => ({
      manageThreadDependencies: vi.fn(async (request) => {
        calls.push({ instanceId: target.instanceId, request });
        return await peers.find((peer) => peer.target.instanceId === target.instanceId)!.answer();
      }),
    }),
  };
  return { value, calls };
}

describe("Continue After across machines", () => {
  // A peer's create carries the contact whose turn asked for it. Without
  // one the owner runs the wait as the peer, so the contact can only narrow
  // it. A contact the owner cannot attribute to its messaging owner must
  // narrow it all the way, never disappear.
  it("reads a peer's contact fail-closed: absent, well-formed with its messaging owner, or ambiguous", () => {
    // Shaped like a source, with each field valid, empty, mistyped or absent.
    const field = fc.oneof(fc.string({ minLength: 1 }), fc.constant(""), fc.integer(), fc.constant(null), fc.constant(undefined));
    const sourceLike = fc.record({ ownerId: field, requestId: field, surfaceSelector: field, instanceId: field }, { requiredKeys: [] });
    const provenanceArb = fc.oneof(fc.anything(), fc.record({
      causalMessagingSource: fc.oneof(sourceLike, fc.anything()),
      causalMessagingAmbiguous: fc.oneof(fc.constant(undefined), fc.constant(true), fc.anything()),
    }, { requiredKeys: [] }));
    fc.assert(fc.property(provenanceArb, (provenance) => {
      const read = readFederationThreadDependencyProvenance({ action: "create", provenance });
      const fields = provenance && typeof provenance === "object"
        ? provenance as { causalMessagingSource?: unknown; causalMessagingAmbiguous?: unknown } : {};
      if (fields.causalMessagingSource === undefined && fields.causalMessagingAmbiguous === undefined) {
        expect(read).toEqual({});
      } else if (read.causalMessagingSource) {
        expect(fields.causalMessagingAmbiguous).toBeUndefined();
        // The owner keeps the source's own fields as sent, and nothing else.
        const sent = fields.causalMessagingSource as Record<string, unknown>;
        expect(read.causalMessagingSource).toEqual(Object.fromEntries(["ownerId", "requestId", "surfaceSelector", "instanceId"]
          .filter((key) => sent[key] !== undefined).map((key) => [key, sent[key]])));
        expect(read.causalMessagingSource.instanceId).toEqual(expect.stringMatching(/./));
        expect(typeof read.causalMessagingSource.ownerId).toBe("string");
        expect(typeof read.causalMessagingSource.requestId).toBe("string");
      } else {
        expect(read).toEqual({ causalMessagingAmbiguous: true });
      }
    }));
    const source = { ownerId: "profile", requestId: "request", surfaceSelector: "telegram:alice", instanceId: "mac" };
    expect(readFederationThreadDependencyProvenance({ provenance: { causalMessagingSource: source } }))
      .toEqual({ causalMessagingSource: source });
    // A source that names no messaging owner would read as this owner's own contact.
    for (const instanceId of [undefined, ""]) {
      expect(readFederationThreadDependencyProvenance({ provenance: { causalMessagingSource: { ...source, instanceId } } }))
        .toEqual({ causalMessagingAmbiguous: true });
    }
    expect(readFederationThreadDependencyProvenance({ action: "create" })).toEqual({});
  });

  it("sends a contact's create only to an owner that keeps the contact", async () => {
    const source = { ownerId: "profile", requestId: "request", instanceId: "mac" };
    const create = { action: "create" as const, backend: "codex" as const, threadId: "waiting", continuation: "Go on." };
    const older = runtime([{ target: lab, capabilities: ["thread_dependencies_v1", "turn_control"],
      answer: async () => ({ dependencies: [] }) }]);
    for (const provenance of [{ causalMessagingSource: source }, { causalMessagingAmbiguous: true }]) {
      await expect(manageRemoteThreadDependencies(create, lab, "mac", older.value, provenance))
        .rejects.toThrow(THREAD_DEPENDENCY_PROVENANCE_UNSUPPORTED_MESSAGE);
    }
    expect(older.calls).toEqual([]);
    // The operator's own create, and every other action, still reach it.
    await manageRemoteThreadDependencies(create, lab, "mac", older.value, {});
    await manageRemoteThreadDependencies({ action: "list", backend: "codex", threadId: "waiting" }, lab, "mac", older.value,
      { causalMessagingSource: source });
    expect(older.calls.map((call) => call.request)).toEqual([create, { action: "list", backend: "codex", threadId: "waiting" }]);

    const current = runtime([{ target: lab,
      capabilities: ["thread_dependencies_v1", "thread_dependency_provenance_v1", "turn_control"],
      answer: async () => ({ dependencies: [] }) }]);
    await manageRemoteThreadDependencies(create, lab, "mac", current.value, { causalMessagingSource: source });
    expect(current.calls).toEqual([{ instanceId: "lab", request: { ...create, provenance: { causalMessagingSource: source } } }]);
    expect(readFederationThreadDependencyProvenance(current.calls[0]!.request)).toEqual({ causalMessagingSource: source });
  });

  it("never forwards the viewer's federation target or unknown fields to the owner", () => {
    expect(readFederationThreadDependenciesRequest({
      action: "mark_done", backend: "codex", threadId: "waiting", dependencyId: "d", note: "done",
      federationTarget: lab, injected: true,
    })).toEqual({ action: "mark_done", backend: "codex", threadId: "waiting", dependencyId: "d", note: "done" });
    expect(readFederationThreadDependenciesRequest({ action: "drop_table" })).toBeUndefined();
  });

  // A peer's prerequisite thread holds the owner's wait the way it marks it
  // done: through its own machine, which forwards to the wait's owner.
  it("round-trips a hold from a peer's prerequisite thread to the wait's owner", async () => {
    const store = new MemoryThreadDependencyStore();
    const owner = new ThreadDependencyCoordinator({
      store, now: () => 5_000,
      readThread: async () => ({ turns: [], prs: [] }),
      submit: async () => ({ status: "started", turnId: "continuation" }),
      changed: async () => {},
    });
    const [created] = (await owner.manage({
      action: "create", backend: "codex", threadId: "waiting", continuation: "Merge once the Windows run is checked.",
      conditions: [{ backend: "codex", threadId: "prereq", when: "marked_done", target: { scope: "remote", instanceId: "mac" } }],
    })).dependencies;
    // The owner side of the wire: only named fields cross, and the actor is the peer.
    const ownerAnswers = async (request: unknown) =>
      await owner.manage(readFederationThreadDependenciesRequest(request) as Parameters<ThreadDependencyCoordinator["manage"]>[0], undefined, "peer:mac");
    const peers = (capabilities: FederationCapability[]): ThreadDependenciesFederationRuntime => ({
      connectedPeerTargets: () => [{ target: lab, capabilities }],
      remoteTargetSupportsCapability: (_target, capability) => capabilities.includes(capability),
      remoteBackend: () => ({ manageThreadDependencies: ownerAnswers }),
    });
    const hold = {
      action: "hold" as const, backend: "codex" as const, threadId: "waiting", dependencyId: created!.id,
      note: "Waiting for an operator-started review of c23096db", blockedOn: "operator" as const,
      federationTarget: lab, brief: true,
    };
    // An owner that cannot record a hold is never sent one.
    await expect(manageRemoteThreadDependencies(hold, lab, "mac", peers(["thread_dependencies_v1", "turn_control"])))
      .rejects.toThrow(THREAD_DEPENDENCY_HOLDS_UNSUPPORTED_MESSAGE);
    expect(store.active()[0]!.evidence[0]?.hold).toBeUndefined();

    const response = await manageRemoteThreadDependencies(hold, lab, "mac",
      peers(["thread_dependencies_v1", THREAD_DEPENDENCY_HOLDS_FEDERATION_CAPABILITY, "turn_control"]));
    const expected = { note: hold.note, blockedOn: "operator", heldBy: "peer:mac", heldAt: 5_000 };
    expect(response.dependencies[0]!.evidence[0]!.hold).toEqual(expected);
    expect(store.active()[0]!.evidence[0]!.hold).toEqual(expected);
    expect(store.active()[0]!.status).toBe("waiting");

    // Marking done from the same peer ends the hold with the wait.
    await manageRemoteThreadDependencies({ ...hold, action: "mark_done", note: "Review settled", blockedOn: undefined }, lab, "mac",
      peers(["thread_dependencies_v1", THREAD_DEPENDENCY_HOLDS_FEDERATION_CAPABILITY, "turn_control"]));
    const done = [...store.rows.values()][0]!;
    expect(done.evidence[0]).toMatchObject({ state: "satisfied", markedDoneBy: "peer:mac" });
    expect(done.evidence[0]!.hold).toBeUndefined();
  });

  it("forwards a hold's blocker and nothing the viewer added", () => {
    expect(readFederationThreadDependenciesRequest({
      action: "hold", backend: "codex", threadId: "waiting", dependencyId: "d", conditionIndex: 1,
      note: "Waiting on you", blockedOn: "operator", federationTarget: lab, heldBy: "operator",
    })).toEqual({ action: "hold", backend: "codex", threadId: "waiting", dependencyId: "d", conditionIndex: 1,
      note: "Waiting on you", blockedOn: "operator" });
  });

  it("forwards a merge card's PR, so the owner answers its merge holds", () => {
    expect(readFederationThreadDependenciesRequest({
      action: "list", backend: "codex", threadId: "merging", pullRequest: "https://github.com/acme/app/pull/17",
    })).toEqual({ action: "list", backend: "codex", threadId: "merging", pullRequest: "https://github.com/acme/app/pull/17" });
  });

  it("sends nothing to an owner without the capability or turn control", async () => {
    const { value, calls } = runtime([{ target: lab, capabilities: ["turn_control"], answer: async () => ({ dependencies: [] }) }]);
    await expect(manageRemoteThreadDependencies({ action: "list", backend: "codex", threadId: "waiting" }, lab, "mac", value))
      .rejects.toThrow(THREAD_DEPENDENCIES_UNSUPPORTED_MESSAGE);
    expect(calls).toEqual([]);
  });

  it("lists only the waits peers keep on this machine's thread, skipping peers that do not answer", async () => {
    const { value } = runtime([
      { target: lab, capabilities: ["thread_dependencies_v1", "turn_control"], answer: async () => ({
        dependencies: [wait("on-us", "mac"), wait("on-someone-else", "win"), wait("other-thread", "mac", "unrelated")],
      }) },
      { target: win, capabilities: ["thread_dependencies_v1", "turn_control"], answer: async () => { throw new Error("offline"); } },
    ]);
    const response = await appendPeerDependents({ dependencies: [] }, { backend: "codex", threadId: "prereq" }, "mac", value);
    expect(response.peerDependents?.map((entry) => [entry.dependency.id, entry.owner])).toEqual([["on-us", lab]]);
  });

  it("does not keep a stopping owner alive for an unanswered peer snapshot", async () => {
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    const { value } = runtime([
      { target: lab, capabilities: ["thread_dependencies_v1", "turn_control"], answer: async () => {
        await pending;
        return { dependencies: [] };
      } },
    ]);
    const timers = vi.spyOn(globalThis, "setTimeout");
    const listed = collectPeerActiveDependencies(value);
    try {
      await Promise.resolve();
      const deadlines = timers.mock.results.filter((_, i) => timers.mock.calls[i][1] === PEER_ACTIVE_TIMEOUT_MS);
      expect(deadlines.map(result => result.value.hasRef())).toEqual([false]);
    } finally {
      timers.mockRestore();
      finish();
      await listed;
    }
  });

  it("leaves out a peer that does not answer in time instead of holding up the rest", async () => {
    vi.useFakeTimers();
    try {
      const { value } = runtime([
        { target: lab, capabilities: ["thread_dependencies_v1", "turn_control"], answer: async () => ({ dependencies: [wait("lab-wait", "mac")] }) },
        { target: win, capabilities: ["thread_dependencies_v1", "turn_control"], answer: () => new Promise(() => {}) },
      ]);
      const listed = collectPeerActiveDependencies(value);
      await vi.advanceTimersByTimeAsync(PEER_ACTIVE_TIMEOUT_MS);
      expect((await listed).map((entry) => entry.dependency.id)).toEqual(["lab-wait"]);
    } finally { vi.useRealTimers(); }
  });

  it("lists a silent peer's waits as last seen, and an answering peer's as they are", async () => {
    const capabilities: FederationCapability[] = ["thread_dependencies_v1", "turn_control"];
    const { value } = runtime([
      { target: lab, capabilities, answer: async () => ({ dependencies: [wait("lab-now", "mac")] }) },
      { target: win, capabilities, answer: async () => { throw new Error("timed out"); } },
    ]);
    const seen = [{ dependency: wait("lab-before", "mac"), owner: lab }, { dependency: wait("win-before", "mac"), owner: win }];
    const lastSeen = (answered: ReadonlySet<string>) => seen.filter(({ owner }) => !answered.has(owner.instanceId));
    expect((await collectPeerActiveDependencies(value, undefined, lastSeen)).map(({ dependency }) => dependency.id)).toEqual(["lab-now", "win-before"]);
    const listed = await appendPeerDependents({ dependencies: [] }, { backend: "codex", threadId: "prereq" }, "mac", value, lastSeen);
    expect(listed.peerDependents?.map(({ dependency }) => dependency.id)).toEqual(["lab-now", "win-before"]);
  });

  it("asks a peer once more when one reading gets no answer", async () => {
    let asked = 0;
    const { value } = runtime([{ target: lab, capabilities: ["thread_dependencies_v1", "turn_control"], answer: async () => {
      asked += 1;
      if (asked === 1) throw new Error("timed out");
      return { dependencies: [wait("lab-wait", "mac")] };
    } }]);
    expect((await readPeerActiveDependencies(value, lab.instanceId))?.map(({ id }) => id)).toEqual(["lab-wait"]);
    expect(asked).toBe(2);
  });

  it("shows a viewer its own waits on a peer's thread, relayed by the owner", async () => {
    // The viewer "mac" opens the owner "win"'s thread. The owner relays every
    // machine's waits on it, the viewer's included.
    const { value } = runtime([{ target: { scope: "remote", instanceId: "mac" }, capabilities: ["thread_dependencies_v1", "turn_control"],
      answer: async () => ({ dependencies: [wait("mac-wait", "win")] }) }]);
    const owned = await appendPeerDependents({ dependencies: [] }, { backend: "codex", threadId: "prereq" }, "win", value);
    const seen = qualifyPeerDependentOwners(owned, win, "mac");
    expect(seen.peerDependents?.map((entry) => [entry.dependency.id, entry.owner])).toEqual([["mac-wait", { scope: "local" }]]);
  });
});

describe("Settle across machines", () => {
  /**
   * The rule: when this owner settles threads, every connected peer that
   * takes Continue After from it gets one Mark Done for each open
   * `marked_done` prerequisite of a waiting or ready wait that names a
   * settled thread on this owner, and nothing else. A peer's wait on another
   * machine, a milestone, an already-done prerequisite and an ended wait
   * are left alone.
   */
  const OWNER = "owner";
  const GRANTS: FederationCapability[] = [THREAD_DEPENDENCIES_FEDERATION_CAPABILITY, "turn_control"];
  const threads = ["a", "b", "c"] as const;
  const conditionArb = fc.oneof(
    fc.record({ threadId: fc.constantFrom(...threads), on: fc.constantFrom(OWNER, "elsewhere"), when: fc.constantFrom("marked_done" as const, "pr_merged" as const), done: fc.boolean() }),
  );
  const waitArb = fc.record({
    status: fc.constantFrom<ThreadDependency["status"]>("waiting", "ready", "delivered"),
    conditions: fc.uniqueArray(conditionArb, { minLength: 1, maxLength: 3, selector: (entry) => `${entry.threadId}:${entry.on}:${entry.when}` }),
  });
  const peerArb = fc.record({ capable: fc.boolean(), waits: fc.array(waitArb, { maxLength: 3 }) });

  it("marks done exactly the open marked-done prerequisites peers keep on settled threads here", async () => {
    await fc.assert(fc.asyncProperty(
      fc.array(peerArb, { minLength: 1, maxLength: 3 }), fc.subarray([...threads]), fc.option(fc.integer({ min: 0, max: 2 }), { nil: undefined }),
      async (peers, settledIds, only) => {
        const targets = peers.map((_, index): FederationRemoteTarget => ({ scope: "remote", instanceId: `peer-${index}` }));
        const dependencies = peers.map(({ waits }, peerIndex) => waits.map(({ status, conditions }, waitIndex): ThreadDependency => {
          const built = conditions.map(({ threadId, on, when }) => ({
            backend: "codex" as const, threadId, when, ...(when === "marked_done" ? { target: { scope: "remote" as const, instanceId: on } } : {}),
          }));
          return {
            id: `wait-${peerIndex}-${waitIndex}`, backend: "codex", threadId: "waiting", status, mode: "all", onFailure: "notify",
            createdAt: 1, updatedAt: 1, conditions: built,
            evidence: conditions.flatMap(({ done }, index) => done ? [{ condition: built[index]!, state: "satisfied" as const, reason: "Done", observedAt: 1 }] : []),
          };
        }));
        const marks: string[] = [];
        const value: ThreadDependenciesFederationRuntime = {
          connectedPeerTargets: () => targets.map((target, index) => ({ target, capabilities: peers[index]!.capable ? GRANTS : [] })),
          remoteTargetSupportsCapability: (target, capability) => {
            const index = targets.findIndex((entry) => entry.instanceId === target.instanceId);
            return peers[index]!.capable && GRANTS.includes(capability);
          },
          remoteBackend: (target) => ({
            manageThreadDependencies: async (request) => {
              const index = targets.findIndex((entry) => entry.instanceId === target.instanceId);
              if (request.action === "active") return { dependencies: dependencies[index]! };
              marks.push(`${target.instanceId}/${request.dependencyId}/${request.conditionIndex}/${request.note}`);
              return { dependencies: [] };
            },
          }),
        };
        const settled = new Set<string>(settledIds);
        const onlyInstanceId = only === undefined ? undefined : `peer-${only}`;
        await markPeerWaitsOnSettledThreadsDone({
          runtime: value, localInstanceId: OWNER, note: "Settled", isSettled: ({ threadId }) => settled.has(threadId),
          ...(onlyInstanceId ? { onlyInstanceId } : {}),
        });
        const expected = peers.flatMap(({ capable, waits }, peerIndex) => !capable || (onlyInstanceId && onlyInstanceId !== `peer-${peerIndex}`) ? []
          : waits.flatMap(({ status, conditions }, waitIndex) => status === "delivered" ? [] : conditions.flatMap(({ threadId, on, when, done }, conditionIndex) =>
            when === "marked_done" && on === OWNER && !done && settled.has(threadId)
              ? [`peer-${peerIndex}/wait-${peerIndex}-${waitIndex}/${conditionIndex}/Settled`] : [])));
        expect([...marks].sort()).toEqual(expected.sort());
      },
    ));
  });

  it("skips a peer that refuses and still reaches the rest", async () => {
    const { value } = runtime([]);
    const marks: string[] = [];
    value.connectedPeerTargets = () => [lab, win].map((target) => ({ target, capabilities: [THREAD_DEPENDENCIES_FEDERATION_CAPABILITY, "turn_control"] as FederationCapability[] }));
    value.remoteTargetSupportsCapability = () => true;
    value.remoteBackend = (target) => ({
      manageThreadDependencies: async (request) => {
        if (request.action === "active") return { dependencies: [wait(`wait-${target.instanceId}`, "owner")] };
        if (target.instanceId === "lab") throw new Error("This wait is no longer active.");
        marks.push(target.instanceId);
        return { dependencies: [] };
      },
    });
    await expect(markPeerWaitsOnSettledThreadsDone({ runtime: value, localInstanceId: "owner", note: "Settled", isSettled: () => true }))
      .resolves.toEqual({ marked: 1, failed: 1 });
    expect(marks).toEqual(["win"]);
  });

  it("catches up a reconnecting peer by asking that peer alone, so an owner restart lists each peer once", async () => {
    // Before the fix each reconnect listed every connected peer: 16 peers
    // reconnecting after a restart made 256 listings instead of 16.
    const targets = Array.from({ length: 4 }, (_, index): FederationRemoteTarget => ({ scope: "remote", instanceId: `peer-${index}` }));
    const listed: string[] = [];
    const value: ThreadDependenciesFederationRuntime = {
      connectedPeerTargets: () => targets.map((target) => ({ target, capabilities: GRANTS })),
      remoteTargetSupportsCapability: () => true,
      remoteBackend: (target) => ({
        manageThreadDependencies: async (request) => {
          if (request.action === "active") listed.push(target.instanceId);
          return { dependencies: [] };
        },
      }),
    };
    await markPeerWaitsOnSettledThreadsDone({ runtime: value, localInstanceId: OWNER, note: "Settled", isSettled: () => true, onlyInstanceId: "peer-2" });
    expect(listed).toEqual(["peer-2"]);
  });

  it("lists afresh at Settle, so a wait registered just before it is not missed", async () => {
    const waits: ThreadDependency[] = [];
    const marks: string[] = [];
    const value: ThreadDependenciesFederationRuntime = {
      connectedPeerTargets: () => [{ target: lab, capabilities: GRANTS }],
      remoteTargetSupportsCapability: () => true,
      remoteBackend: () => ({
        manageThreadDependencies: async (request) => {
          if (request.action === "active") return { dependencies: [...waits] };
          marks.push(request.dependencyId!);
          return { dependencies: [] };
        },
      }),
    };
    // A window's read caches the peer's (empty) snapshot; then the peer registers a wait.
    expect(await collectPeerActiveDependencies(value)).toEqual([]);
    waits.push(wait("fresh", OWNER));
    await expect(markPeerWaitsOnSettledThreadsDone({ runtime: value, localInstanceId: OWNER, note: "Settled", isSettled: () => true }))
      .resolves.toEqual({ marked: 1, failed: 0 });
    expect(marks).toEqual(["fresh"]);
  });

  it("reaches every peer while one does not answer, and gives up on that one after the peer timeout", async () => {
    vi.useFakeTimers();
    try {
      const marks: string[] = [];
      const value: ThreadDependenciesFederationRuntime = {
        connectedPeerTargets: () => [lab, win].map((target) => ({ target, capabilities: GRANTS })),
        remoteTargetSupportsCapability: () => true,
        remoteBackend: (target) => ({
          manageThreadDependencies: async (request) => {
            if (request.action === "active") return { dependencies: [wait(`wait-${target.instanceId}`, OWNER)] };
            if (target.instanceId === "lab") return await new Promise<never>(() => {});
            marks.push(target.instanceId);
            return { dependencies: [] };
          },
        }),
      };
      const done = markPeerWaitsOnSettledThreadsDone({ runtime: value, localInstanceId: OWNER, note: "Settled", isSettled: () => true });
      await vi.advanceTimersByTimeAsync(0);
      expect(marks).toEqual(["win"]);
      await vi.advanceTimersByTimeAsync(PEER_ACTIVE_TIMEOUT_MS);
      await expect(done).resolves.toEqual({ marked: 1, failed: 1 });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("telling a prerequisite thread about a peer's wait", () => {
  const thread = { backend: "codex", threadId: "prereq" };

  it("offers only waiting, unmarked, untold conditions naming this machine's thread", () => {
    const told = wait("told", "here");
    told.evidence = [{ condition: told.conditions[0]!, state: "waiting", reason: "Waiting to be marked done", observedAt: 1, notifiedAt: 2 }];
    const marked = wait("marked", "here");
    marked.evidence = [{ condition: marked.conditions[0]!, state: "satisfied", reason: "Done", observedAt: 1 }];
    const delivered = { ...wait("delivered", "here"), status: "delivered" as const };
    const offered = untoldPeerNoticeWaits([
      { dependency: wait("open", "here"), owner: lab },
      { dependency: told, owner: lab },
      { dependency: marked, owner: lab },
      { dependency: delivered, owner: lab },
      { dependency: wait("elsewhere", "another-machine"), owner: lab },
      { dependency: wait("other-thread", "here", "another-thread"), owner: win },
    ], thread, "here");
    expect(offered).toEqual([{ backend: "codex", threadId: "waiting", dependencyId: "open", conditionIndexes: [0], instanceId: "lab" }]);
  });

  it("asks only peers that keep notice records, and records the notice on the wait's owner", async () => {
    const notices = [THREAD_DEPENDENCIES_FEDERATION_CAPABILITY, THREAD_DEPENDENCY_NOTICES_FEDERATION_CAPABILITY, "turn_control"] as FederationCapability[];
    const older = [THREAD_DEPENDENCIES_FEDERATION_CAPABILITY, "turn_control"] as FederationCapability[];
    const { value, calls } = runtime([
      { target: lab, capabilities: notices, answer: async () => ({ dependencies: [wait("lab-wait", "here")] }) },
      { target: win, capabilities: older, answer: async () => ({ dependencies: [wait("win-wait", "here")] }) },
    ]);
    const waits = await collectUntoldPeerNoticeWaits(value, thread, "here");
    // An older owner could not keep the record, so its wait is never offered.
    expect(waits.map((entry) => entry.dependencyId)).toEqual(["lab-wait"]);
    calls.length = 0;
    await recordPeerNotices(value, waits, "here");
    expect(calls).toEqual([{ instanceId: "lab", request: {
      action: "record_notice", backend: "codex", threadId: "waiting", dependencyId: "lab-wait", conditionIndex: 0,
    } }]);
    expect(readFederationThreadDependenciesRequest({ action: "record_notice", dependencyId: "x", conditionIndex: 0, brief: true }))
      .toEqual({ action: "record_notice", dependencyId: "x", conditionIndex: 0, brief: true });
  });
});

