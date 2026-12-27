import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import type { FederationCapability, FederationRemoteTarget } from "@pwragent/shared/contracts/federation";
import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import {
  THREAD_DEPENDENCIES_FEDERATION_CAPABILITY,
  THREAD_DEPENDENCY_HOLDS_FEDERATION_CAPABILITY,
  parseThreadDependencyMarkDoneCaller,
  groupThreadDependencyOperatorRequests,
  threadDependencyOperatorHeldIndexes,
  type ThreadDependency,
  type ThreadDependencyCondition,
  type ThreadDependencyEvidence,
} from "@pwragent/shared/contracts/thread-dependencies";
import { ThreadDependencyCoordinator } from "../app-server/thread-dependency-coordinator";
import { dependencyHoldCards } from "../app-server/thread-dependency-hold-cards";
import {
  manageRemoteThreadDependencies,
  readFederationThreadDependenciesRequest,
  type ThreadDependenciesFederationRuntime,
} from "../app-server/thread-dependencies-federation";
import { MemoryThreadDependencyStore } from "./helpers/memory-thread-dependency-store";

/*
 * Rules for `mark_done` and `hold` condition selection on multi-condition waits:
 *
 * - On a wait with multiple `marked_done` conditions, an omitted `conditionIndex`
 *   from an agent thread resolves ONLY to its unique matching `marked_done`
 *   condition by full thread identity (scope/instance + backend + threadId).
 * - If zero conditions match, multiple conditions match, or the caller's unique
 *   matching condition is already satisfied, the call fails with an actionable
 *   error and performs NO mutation (no premature wake, no wrong attribution,
 *   no wrong-condition hold).
 * - A direct peer call (`peer:<instanceId>`) without full caller thread identity
 *   cannot guess among multiple `marked_done` conditions when `conditionIndex`
 *   is omitted: it fails with an actionable ambiguity error and no mutation.
 * - Explicit `conditionIndex` controls (operator UI, hold cards, peer settle,
 *   explicit agent calls), operator defaults, and single-`marked_done`-condition
 *   waits preserve existing behavior — except that a non-`marked_done`
 *   prerequisite thread on a mixed multi-condition wait cannot accidentally
 *   mark/hold another thread's `marked_done` condition by omitting the index.
 */

const CONSUMER = { backend: "codex" as const, threadId: "orchestrator" };

type ParticipantSpec =
  | { kind: "local"; backend: AppServerBackendKind; threadId: string; title?: string }
  | { kind: "remote"; instanceId: string; backend: AppServerBackendKind; threadId: string; title?: string }
  | { kind: "subject"; subject: string };

function conditionFromSpec(spec: ParticipantSpec): ThreadDependencyCondition {
  if (spec.kind === "subject") {
    return { backend: "codex", threadId: "", when: "marked_done", subject: spec.subject };
  }
  return {
    backend: spec.backend,
    threadId: spec.threadId,
    when: "marked_done",
    ...(spec.title ? { title: spec.title } : {}),
    ...(spec.kind === "remote" ? { target: { scope: "remote" as const, instanceId: spec.instanceId } } : {}),
  };
}

function evidenceAt(item: ThreadDependency, index: number): ThreadDependencyEvidence | undefined {
  const condition = item.conditions[index];
  if (!condition) return undefined;
  const key = JSON.stringify(condition);
  return item.evidence.find((entry) => JSON.stringify(entry.condition) === key);
}

function createFixture() {
  const store = new MemoryThreadDependencyStore();
  let clock = 10_000;
  let wakeCount = 0;
  const submit = vi.fn(async () => ({ status: "started" as const, turnId: `wake-${++wakeCount}` }));
  const coordinator = new ThreadDependencyCoordinator({
    store,
    now: () => ++clock,
    readThread: async () => ({ turns: [], prs: [] }),
    submit,
    changed: async () => {},
  });
  return { store, coordinator, submit };
}

type ModelCondition = {
  spec: ParticipantSpec;
  done: boolean;
  reason?: string;
  markedDoneBy?: string;
  hold?: { note: string; blockedOn?: "operator"; heldBy: string };
};

const BACKENDS: readonly AppServerBackendKind[] = ["codex", "claude", "acp:antigravity"];
const otherBackend = (backend: AppServerBackendKind): AppServerBackendKind =>
  BACKENDS[(BACKENDS.indexOf(backend) + 1) % BACKENDS.length]!;

function conditionMatchesLocalActor(spec: ParticipantSpec, backend: AppServerBackendKind, threadId: string): boolean {
  return spec.kind === "local" && spec.backend === backend && spec.threadId === threadId;
}

describe("manage_thread_dependencies mark_done and hold selection", () => {
  // Exact regression for wait 03dcd597-0da9-43ca-aa7e-abb6c933cb99:
  // Claude child at index 2 omitted conditionIndex on a 3-child mode:all wait;
  // pre-fix code blindly picked index 0 (the Codex child).
  it("resolves an omitted conditionIndex from a Claude child at index 2 to index 2 without touching Codex at index 0", async () => {
    const { store, coordinator, submit } = createFixture();
    const { dependencies: [wait] } = await coordinator.manage({
      action: "create",
      ...CONSUMER,
      mode: "all",
      continuation: "Collect all three child reports.",
      conditions: [
        { backend: "codex", threadId: "codex-child-0", when: "marked_done" },
        { backend: "codex", threadId: "codex-child-1", when: "marked_done" },
        { backend: "claude", threadId: "claude-child-2", when: "marked_done" },
      ],
    }, undefined, "agent:codex:orchestrator");

    await coordinator.manage({
      action: "mark_done",
      ...CONSUMER,
      dependencyId: wait!.id,
      note: "Claude child 2 finished its audit",
    }, undefined, "agent:claude:claude-child-2");

    const afterFirst = store.get(CONSUMER.backend, CONSUMER.threadId, wait!.id)!;
    expect(afterFirst.status).toBe("waiting");
    expect(submit).not.toHaveBeenCalled();
    expect(evidenceAt(afterFirst, 0)?.state ?? "waiting").toBe("waiting");
    expect(evidenceAt(afterFirst, 0)?.markedDoneBy).toBeUndefined();
    expect(evidenceAt(afterFirst, 1)?.state ?? "waiting").toBe("waiting");
    expect(evidenceAt(afterFirst, 2)).toMatchObject({
      state: "satisfied",
      reason: "Claude child 2 finished its audit",
      markedDoneBy: "agent:claude:claude-child-2",
    });

    // Out-of-order completion of the remaining two children (index 1 then index 0)
    // wakes the wait exactly once, only after all three have reported.
    await coordinator.manage({
      action: "mark_done",
      ...CONSUMER,
      dependencyId: wait!.id,
      note: "Codex child 1 finished",
    }, undefined, "agent:codex:codex-child-1");
    expect(store.get(CONSUMER.backend, CONSUMER.threadId, wait!.id)!.status).toBe("waiting");
    expect(submit).not.toHaveBeenCalled();

    await coordinator.manage({
      action: "mark_done",
      ...CONSUMER,
      dependencyId: wait!.id,
      note: "Codex child 0 finished",
    }, undefined, "agent:codex:codex-child-0");
    const delivered = store.get(CONSUMER.backend, CONSUMER.threadId, wait!.id)!;
    expect(delivered.status).toBe("delivered");
    expect(submit).toHaveBeenCalledTimes(1);
    expect(evidenceAt(delivered, 0)).toMatchObject({ state: "satisfied", reason: "Codex child 0 finished", markedDoneBy: "agent:codex:codex-child-0" });
    expect(evidenceAt(delivered, 1)).toMatchObject({ state: "satisfied", reason: "Codex child 1 finished", markedDoneBy: "agent:codex:codex-child-1" });
    expect(evidenceAt(delivered, 2)).toMatchObject({ state: "satisfied", reason: "Claude child 2 finished its audit", markedDoneBy: "agent:claude:claude-child-2" });
  });

  it("applies the same full-identity selection to hold when conditionIndex is omitted", async () => {
    const { store, coordinator } = createFixture();
    const { dependencies: [wait] } = await coordinator.manage({
      action: "create",
      ...CONSUMER,
      mode: "all",
      continuation: "Collect all three child reports.",
      conditions: [
        { backend: "codex", threadId: "codex-child-0", when: "marked_done" },
        { backend: "codex", threadId: "codex-child-1", when: "marked_done" },
        { backend: "claude", threadId: "claude-child-2", when: "marked_done" },
      ],
    }, undefined, "agent:codex:orchestrator");

    await coordinator.manage({
      action: "hold",
      ...CONSUMER,
      dependencyId: wait!.id,
      note: "Claude child 2 waiting on operator approval",
      blockedOn: "operator",
    }, undefined, "agent:claude:claude-child-2");

    const held = store.get(CONSUMER.backend, CONSUMER.threadId, wait!.id)!;
    expect(held.status).toBe("waiting");
    expect(evidenceAt(held, 0)?.hold).toBeUndefined();
    expect(evidenceAt(held, 1)?.hold).toBeUndefined();
    expect(evidenceAt(held, 2)?.hold).toMatchObject({
      note: "Claude child 2 waiting on operator approval",
      blockedOn: "operator",
      heldBy: "agent:claude:claude-child-2",
    });
    expect(threadDependencyOperatorHeldIndexes(held)).toEqual([2]);
    expect(groupThreadDependencyOperatorRequests([{ dependency: held }])).toEqual([
      expect.objectContaining({
        threadId: "claude-child-2", waits: [expect.objectContaining({ dependencyId: wait!.id, conditionIndex: 2 })],
      }),
    ]);
    expect(dependencyHoldCards(held)).toEqual([]);
  });

  it("refuses a retry from an already-satisfied child instead of satisfying the last remaining open child", async () => {
    const { store, coordinator, submit } = createFixture();
    const { dependencies: [wait] } = await coordinator.manage({
      action: "create",
      ...CONSUMER,
      mode: "all",
      continuation: "Wait for all three.",
      conditions: [
        { backend: "codex", threadId: "codex-child-0", when: "marked_done" },
        { backend: "codex", threadId: "codex-child-1", when: "marked_done" },
        { backend: "claude", threadId: "claude-child-2", when: "marked_done" },
      ],
    }, undefined, "agent:codex:orchestrator");

    await coordinator.manage({ action: "mark_done", ...CONSUMER, dependencyId: wait!.id, note: "c1" }, undefined, "agent:codex:codex-child-1");
    await coordinator.manage({ action: "mark_done", ...CONSUMER, dependencyId: wait!.id, note: "c2" }, undefined, "agent:claude:claude-child-2");
    const snapshotBeforeRetry = JSON.stringify(store.get(CONSUMER.backend, CONSUMER.threadId, wait!.id));

    await expect(coordinator.manage({
      action: "mark_done", ...CONSUMER, dependencyId: wait!.id, note: "c2 retry",
    }, undefined, "agent:claude:claude-child-2")).rejects.toThrow(/conditionIndex/i);

    await expect(coordinator.manage({
      action: "hold", ...CONSUMER, dependencyId: wait!.id, note: "c2 late hold",
    }, undefined, "agent:claude:claude-child-2")).rejects.toThrow(/conditionIndex/i);

    expect(JSON.stringify(store.get(CONSUMER.backend, CONSUMER.threadId, wait!.id))).toBe(snapshotBeforeRetry);
    expect(store.get(CONSUMER.backend, CONSUMER.threadId, wait!.id)!.status).toBe("waiting");
    expect(submit).not.toHaveBeenCalled();
  });

  it("matches full thread identity across backends, colons in ACP ids/threadIds, and local vs remote scope", async () => {
    const { store, coordinator, submit } = createFixture();
    const { dependencies: [wait] } = await coordinator.manage({
      action: "create",
      ...CONSUMER,
      mode: "all",
      continuation: "All four finish.",
      conditions: [
        { backend: "codex", threadId: "shared:id", when: "marked_done" },
        { backend: "claude", threadId: "shared:id", when: "marked_done" },
        { backend: "acp:antigravity", threadId: "shared:id", when: "marked_done" },
        { backend: "claude", threadId: "remote-only", when: "marked_done", target: { scope: "remote", instanceId: "mac-b" } },
      ],
    }, undefined, "agent:codex:orchestrator");

    // Local agent with same backend/threadId as remote condition must NOT match the remote condition.
    const beforeMismatch = JSON.stringify(store.get(CONSUMER.backend, CONSUMER.threadId, wait!.id));
    await expect(coordinator.manage({
      action: "mark_done", ...CONSUMER, dependencyId: wait!.id, note: "local imposter",
    }, undefined, "agent:claude:remote-only")).rejects.toThrow(/conditionIndex/i);
    expect(JSON.stringify(store.get(CONSUMER.backend, CONSUMER.threadId, wait!.id))).toBe(beforeMismatch);

    // Direct peer call without thread identity cannot guess on a multi-condition wait.
    await expect(coordinator.manage({
      action: "mark_done", ...CONSUMER, dependencyId: wait!.id, note: "peer without index",
    }, undefined, "peer:mac-b")).rejects.toThrow(/conditionIndex/i);
    await expect(coordinator.manage({
      action: "hold", ...CONSUMER, dependencyId: wait!.id, note: "peer hold without index",
    }, undefined, "peer:mac-b")).rejects.toThrow(/conditionIndex/i);
    expect(JSON.stringify(store.get(CONSUMER.backend, CONSUMER.threadId, wait!.id))).toBe(beforeMismatch);

    // ACP backend with colons + threadId with colons resolves uniquely to index 2.
    await coordinator.manage({
      action: "mark_done", ...CONSUMER, dependencyId: wait!.id, note: "ACP done",
    }, undefined, "agent:acp:antigravity:shared:id");
    expect(evidenceAt(store.get(CONSUMER.backend, CONSUMER.threadId, wait!.id)!, 2)).toMatchObject({
      state: "satisfied", reason: "ACP done", markedDoneBy: "agent:acp:antigravity:shared:id",
    });
    expect(evidenceAt(store.get(CONSUMER.backend, CONSUMER.threadId, wait!.id)!, 0)?.state ?? "waiting").toBe("waiting");
    expect(evidenceAt(store.get(CONSUMER.backend, CONSUMER.threadId, wait!.id)!, 1)?.state ?? "waiting").toBe("waiting");
    expect(submit).not.toHaveBeenCalled();

    // Claude with the same threadId resolves uniquely to index 1.
    await coordinator.manage({
      action: "mark_done", ...CONSUMER, dependencyId: wait!.id, note: "Claude done",
    }, undefined, "agent:claude:shared:id");
    expect(evidenceAt(store.get(CONSUMER.backend, CONSUMER.threadId, wait!.id)!, 1)).toMatchObject({
      state: "satisfied", reason: "Claude done", markedDoneBy: "agent:claude:shared:id",
    });
    expect(evidenceAt(store.get(CONSUMER.backend, CONSUMER.threadId, wait!.id)!, 0)?.state ?? "waiting").toBe("waiting");
  });

  it("refuses ambiguous duplicate-identity conditions and non-marked_done sibling prerequisites with no mutation", async () => {
    const { store, coordinator, submit } = createFixture();
    // Same thread listed twice with different titles.
    const { dependencies: [dup] } = await coordinator.manage({
      action: "create",
      ...CONSUMER,
      mode: "all",
      continuation: "Both phases done.",
      conditions: [
        { backend: "claude", threadId: "worker", when: "marked_done", title: "Phase 1" },
        { backend: "claude", threadId: "worker", when: "marked_done", title: "Phase 2" },
      ],
    }, undefined, "agent:codex:orchestrator");

    const dupBefore = JSON.stringify(store.get(CONSUMER.backend, CONSUMER.threadId, dup!.id));
    await expect(coordinator.manage({
      action: "mark_done", ...CONSUMER, dependencyId: dup!.id, note: "Phase 1 done",
    }, undefined, "agent:claude:worker")).rejects.toThrow(/conditionIndex/i);
    await expect(coordinator.manage({
      action: "hold", ...CONSUMER, dependencyId: dup!.id, note: "Blocked",
    }, undefined, "agent:claude:worker")).rejects.toThrow(/conditionIndex/i);
    expect(JSON.stringify(store.get(CONSUMER.backend, CONSUMER.threadId, dup!.id))).toBe(dupBefore);

    // Explicit index works for Phase 1; omitting index afterward STILL refuses rather than guessing Phase 2.
    await coordinator.manage({
      action: "mark_done", ...CONSUMER, dependencyId: dup!.id, conditionIndex: 0, note: "Phase 1 done",
    }, undefined, "agent:claude:worker");
    const dupAfterPhase1 = JSON.stringify(store.get(CONSUMER.backend, CONSUMER.threadId, dup!.id));
    await expect(coordinator.manage({
      action: "mark_done", ...CONSUMER, dependencyId: dup!.id, note: "Phase 1 retry",
    }, undefined, "agent:claude:worker")).rejects.toThrow(/conditionIndex/i);
    expect(JSON.stringify(store.get(CONSUMER.backend, CONSUMER.threadId, dup!.id))).toBe(dupAfterPhase1);
    expect(submit).not.toHaveBeenCalled();
  });

  it("prevents a non-marked_done sibling prerequisite from mutating the sole marked_done slot when omitting conditionIndex", async () => {
    const store = new MemoryThreadDependencyStore();
    let clock = 10_000;
    const coordinator = new ThreadDependencyCoordinator({
      store,
      now: () => ++clock,
      readThread: async (target) => target.threadId === "claude-turn-child"
        ? { activeTurnId: "t1", turns: [{ id: "t1", status: "in_progress" }], prs: [] }
        : { turns: [], prs: [] },
      submit: async () => ({ status: "started", turnId: "wake-1" }),
      changed: async () => {},
    });
    const { dependencies: [mixed] } = await coordinator.manage({
      action: "create",
      ...CONSUMER,
      mode: "all",
      continuation: "Both finish.",
      conditions: [
        { backend: "codex", threadId: "codex-child-0", when: "marked_done" },
        { backend: "claude", threadId: "claude-turn-child", when: "turn_completed", turnId: "t1" },
      ],
    }, undefined, "agent:codex:orchestrator");

    const before = JSON.stringify(store.get(CONSUMER.backend, CONSUMER.threadId, mixed!.id));
    await expect(coordinator.manage({
      action: "mark_done", ...CONSUMER, dependencyId: mixed!.id, note: "wrong child",
    }, undefined, "agent:claude:claude-turn-child")).rejects.toThrow(/conditionIndex/i);
    await expect(coordinator.manage({
      action: "hold", ...CONSUMER, dependencyId: mixed!.id, note: "wrong child hold",
    }, undefined, "agent:claude:claude-turn-child")).rejects.toThrow(/conditionIndex/i);
    expect(JSON.stringify(store.get(CONSUMER.backend, CONSUMER.threadId, mixed!.id))).toBe(before);

    // The actual marked_done prerequisite thread (or the parent orchestrator) still resolves cleanly.
    await coordinator.manage({
      action: "mark_done", ...CONSUMER, dependencyId: mixed!.id, note: "codex child done",
    }, undefined, "agent:codex:codex-child-0");
    expect(evidenceAt(store.get(CONSUMER.backend, CONSUMER.threadId, mixed!.id)!, 0)).toMatchObject({
      state: "satisfied", reason: "codex child done", markedDoneBy: "agent:codex:codex-child-0",
    });
  });

  it("preserves single-condition waits, supervisory waits, and explicit operator controls", async () => {
    const { store, coordinator, submit } = createFixture();
    // 1. Single-condition wait: parent or peer omitting conditionIndex still succeeds.
    const { dependencies: [single] } = await coordinator.manage({
      action: "create",
      ...CONSUMER,
      mode: "all",
      continuation: "Continue single.",
      conditions: [{ backend: "claude", threadId: "only-child", when: "marked_done" }],
    }, undefined, "agent:codex:orchestrator");
    await coordinator.manage({
      action: "hold", ...CONSUMER, dependencyId: single!.id, note: "Parent holding single wait",
    }, undefined, "agent:codex:orchestrator");
    expect(evidenceAt(store.get(CONSUMER.backend, CONSUMER.threadId, single!.id)!, 0)?.hold?.note).toBe("Parent holding single wait");
    await coordinator.manage({
      action: "mark_done", ...CONSUMER, dependencyId: single!.id, note: "Parent marking single wait done",
    }, undefined, "agent:codex:orchestrator");
    expect(store.get(CONSUMER.backend, CONSUMER.threadId, single!.id)!.status).toBe("delivered");
    expect(submit).toHaveBeenCalledTimes(1);

    // 2. Explicit operator controls on a multi-condition wait.
    const { dependencies: [multi] } = await coordinator.manage({
      action: "create",
      ...CONSUMER,
      mode: "all",
      continuation: "Continue multi.",
      conditions: [
        { backend: "codex", threadId: "c0", when: "marked_done" },
        { backend: "claude", threadId: "c1", when: "marked_done" },
      ],
    }, undefined, "operator");
    await coordinator.manage({
      action: "hold", ...CONSUMER, dependencyId: multi!.id, conditionIndex: 1, note: "Operator hold", blockedOn: "operator",
    }, undefined, "operator");
    expect(evidenceAt(store.get(CONSUMER.backend, CONSUMER.threadId, multi!.id)!, 1)?.hold).toMatchObject({
      note: "Operator hold", blockedOn: "operator", heldBy: "operator",
    });
    await coordinator.manage({
      action: "mark_done", ...CONSUMER, dependencyId: multi!.id, conditionIndex: 1, note: "Operator marked 1",
    }, undefined, "operator");
    // Operator omitting conditionIndex still marks the remaining open condition.
    await coordinator.manage({
      action: "mark_done", ...CONSUMER, dependencyId: multi!.id, note: "Operator marked remaining",
    }, undefined, "operator");
    expect(store.get(CONSUMER.backend, CONSUMER.threadId, multi!.id)!.status).toBe("delivered");
    expect(submit).toHaveBeenCalledTimes(2);
  });

  // Model-based oracle: out-of-order completions, holds, retries, mismatches, and operator overrides.
  it("never wakes prematurely or misattributes reports/holds across out-of-order multi-condition sequences", async () => {
    const specArb: fc.Arbitrary<ParticipantSpec> = fc.oneof(
      { weight: 5, arbitrary: fc.record({
        kind: fc.constant("local" as const),
        backend: fc.constantFrom(...BACKENDS),
        threadId: fc.constantFrom("child-a", "child-b", "child-c", "child-d"),
        title: fc.option(fc.constantFrom("Part 1", "Part 2"), { nil: undefined }),
      }) },
      { weight: 2, arbitrary: fc.record({
        kind: fc.constant("remote" as const),
        instanceId: fc.constantFrom("mac-b", "win-c"),
        backend: fc.constantFrom("codex" as const, "claude" as const),
        threadId: fc.constantFrom("child-a", "child-b"),
      }) },
      { weight: 1, arbitrary: fc.record({
        kind: fc.constant("subject" as const),
        subject: fc.constantFrom("Legal review", "Design signoff"),
      }) },
    );

    const scenarioArb = fc.record({
      mode: fc.constantFrom("all" as const, "any" as const),
      specs: fc.uniqueArray(specArb, {
        minLength: 2,
        maxLength: 4,
        selector: (spec) => JSON.stringify(conditionFromSpec(spec)),
      }),
      ops: fc.array(fc.oneof(
        fc.record({
          kind: fc.constant("mark_done" as const),
          actorKind: fc.constantFrom("local_participant" as const, "wrong_backend" as const, "unrelated" as const, "peer" as const, "operator" as const),
          targetIdx: fc.nat(3),
          explicitIndex: fc.boolean(),
          note: fc.constantFrom("Report A", "Report B", "Report C"),
        }),
        fc.record({
          kind: fc.constant("hold" as const),
          actorKind: fc.constantFrom("local_participant" as const, "wrong_backend" as const, "unrelated" as const, "peer" as const, "operator" as const),
          targetIdx: fc.nat(3),
          explicitIndex: fc.boolean(),
          note: fc.constantFrom("Waiting on CI", "Waiting on operator"),
          blockedOnOperator: fc.boolean(),
        }),
      ), { minLength: 4, maxLength: 24, size: "max" }),
    });

    await fc.assert(fc.asyncProperty(scenarioArb, async ({ mode, specs, ops }) => {
      const { store, coordinator, submit } = createFixture();
      const { dependencies: [created] } = await coordinator.manage({
        action: "create",
        ...CONSUMER,
        mode,
        continuation: "All conditions met.",
        conditions: specs.map(conditionFromSpec),
      }, undefined, "agent:codex:orchestrator");

      const model: ModelCondition[] = specs.map((spec) => ({ spec, done: false }));
      let delivered = false;

      const openIndexes = () => model.flatMap((entry, idx) => entry.done ? [] : [idx]);

      for (const [step, op] of ops.entries()) {
        const idx = op.targetIdx % specs.length;
        const targetSpec = specs[idx]!;
        let actor: string;
        let actorThread: { backend: AppServerBackendKind; threadId: string } | undefined;
        if (op.actorKind === "operator") {
          actor = "operator";
        } else if (op.actorKind === "peer") {
          actor = `peer:${targetSpec.kind === "remote" ? targetSpec.instanceId : "mac-b"}`;
        } else if (op.actorKind === "unrelated") {
          actor = "agent:codex:orchestrator";
          actorThread = { backend: "codex", threadId: "orchestrator" };
        } else if (op.actorKind === "wrong_backend") {
          const b = targetSpec.kind === "subject" ? "claude" : otherBackend(targetSpec.backend);
          const tid = targetSpec.kind === "subject" ? "child-a" : targetSpec.threadId;
          actor = `agent:${b}:${tid}`;
          actorThread = { backend: b, threadId: tid };
        } else {
          // local_participant: uses targetSpec's (backend, threadId) as a LOCAL agent actor.
          const b = targetSpec.kind === "subject" ? "codex" : targetSpec.backend;
          const tid = targetSpec.kind === "subject" ? "unrelated-thread" : targetSpec.threadId;
          actor = `agent:${b}:${tid}`;
          actorThread = { backend: b, threadId: tid };
        }

        // Compute oracle expected target index (or refusal).
        let expectedIndex: number | undefined;
        if (!delivered) {
          if (op.explicitIndex) {
            expectedIndex = !model[idx]!.done ? idx : undefined;
          } else if (op.actorKind === "operator") {
            expectedIndex = openIndexes()[0];
          } else if (actorThread) {
            const matchingAll = model.flatMap((entry, i) =>
              conditionMatchesLocalActor(entry.spec, actorThread!.backend, actorThread!.threadId) ? [i] : []);
            if (matchingAll.length === 1 && !model[matchingAll[0]!]!.done) {
              expectedIndex = matchingAll[0]!;
            }
          }
          // peer without explicitIndex on a multi-marked_done wait: expectedIndex stays undefined (refused).
        }

        const beforeSnapshot = JSON.stringify(store.get(CONSUMER.backend, CONSUMER.threadId, created!.id));
        const request = op.kind === "mark_done"
          ? {
            action: "mark_done" as const,
            ...CONSUMER,
            dependencyId: created!.id,
            ...(op.explicitIndex ? { conditionIndex: idx } : {}),
            note: `${op.note}-${step}`,
          }
          : {
            action: "hold" as const,
            ...CONSUMER,
            dependencyId: created!.id,
            ...(op.explicitIndex ? { conditionIndex: idx } : {}),
            note: `${op.note}-${step}`,
            ...(op.blockedOnOperator ? { blockedOn: "operator" as const } : {}),
          };

        const outcome = await coordinator.manage(request, undefined, actor)
          .then(() => ({ ok: true as const }), (error: unknown) => ({ ok: false as const, error }));

        const current = store.get(CONSUMER.backend, CONSUMER.threadId, created!.id)!;
        if (expectedIndex === undefined) {
          expect(outcome.ok, `step ${step}: expected refusal for ${actor} (${JSON.stringify(request)})`).toBe(false);
          expect(JSON.stringify(current), `step ${step}: refused call must not mutate wait`).toBe(beforeSnapshot);
        } else {
          expect(outcome.ok, `step ${step}: expected success for ${actor}: ${!outcome.ok ? String(outcome.error) : ""}`).toBe(true);
          const entry = model[expectedIndex]!;
          if (op.kind === "mark_done") {
            entry.done = true;
            entry.reason = `${op.note}-${step}`;
            entry.markedDoneBy = actor;
            entry.hold = undefined;
            if (mode === "any" ? model.some((c) => c.done) : model.every((c) => c.done)) {
              delivered = true;
            }
          } else {
            entry.hold = {
              note: `${op.note}-${step}`,
              ...(op.blockedOnOperator ? { blockedOn: "operator" } : {}),
              heldBy: actor,
            };
          }
        }

        // Verify oracle invariants after EVERY step: no premature wake, exact attribution, exact holds.
        expect(current.status, `step ${step}: wait status`).toBe(delivered ? "delivered" : "waiting");
        expect(submit, `step ${step}: wake count`).toHaveBeenCalledTimes(delivered ? 1 : 0);
        for (const [i, entry] of model.entries()) {
          const ev = evidenceAt(current, i);
          if (entry.done) {
            expect(ev, `step ${step}: condition ${i} satisfied`).toMatchObject({
              state: "satisfied",
              reason: entry.reason,
              markedDoneBy: entry.markedDoneBy,
            });
            expect(ev?.hold, `step ${step}: condition ${i} hold cleared`).toBeUndefined();
          } else {
            expect(ev?.state ?? "waiting", `step ${step}: condition ${i} still waiting`).toBe("waiting");
            expect(ev?.markedDoneBy, `step ${step}: condition ${i} unattributed`).toBeUndefined();
            if (entry.hold) {
              expect(ev?.hold, `step ${step}: condition ${i} hold`).toMatchObject(entry.hold);
            } else {
              expect(ev?.hold, `step ${step}: condition ${i} has no hold`).toBeUndefined();
            }
          }
        }
      }
    }), { numRuns: 50 });
  });

  describe("local and remote identity parity", () => {
    const OWNER_TARGET: FederationRemoteTarget = { scope: "remote", instanceId: "owner-a" };
    const CAPABILITIES: FederationCapability[] = [
      THREAD_DEPENDENCIES_FEDERATION_CAPABILITY,
      THREAD_DEPENDENCY_HOLDS_FEDERATION_CAPABILITY,
      "turn_control",
    ];

    function makePeerRuntime(coordinator: ThreadDependencyCoordinator, peerInstanceId: string) {
      const mutationCalls: unknown[] = [];
      const runtime: ThreadDependenciesFederationRuntime = {
        connectedPeerTargets: () => [{ target: OWNER_TARGET, capabilities: CAPABILITIES }],
        remoteTargetSupportsCapability: (_target, cap) => CAPABILITIES.includes(cap),
        remoteBackend: () => ({
          manageThreadDependencies: async (rawRequest) => {
            const owned = readFederationThreadDependenciesRequest(rawRequest);
            if (!owned) throw new Error("Unknown Continue After action.");
            if (owned.action !== "list") mutationCalls.push(owned);
            return await coordinator.manage(
              owned as Parameters<ThreadDependencyCoordinator["manage"]>[0],
              undefined,
              `peer:${peerInstanceId}`,
            );
          },
        }),
      };
      return { runtime, mutationCalls };
    }

    it("resolves remote mark_done and hold by full (instanceId, backend, threadId) identity and blocks mutations on ambiguity", async () => {
      const { store, coordinator, submit } = createFixture();
      const { dependencies: [wait] } = await coordinator.manage({
        action: "create",
        ...CONSUMER,
        mode: "all",
        continuation: "All local and remote workers finished.",
        conditions: [
          { backend: "codex", threadId: "shared-child", when: "marked_done" },
          { backend: "codex", threadId: "shared-child", when: "marked_done", target: { scope: "remote", instanceId: "mac-b" } },
          { backend: "claude", threadId: "shared-child", when: "marked_done", target: { scope: "remote", instanceId: "mac-b" } },
          { backend: "claude", threadId: "shared-child", when: "marked_done", target: { scope: "remote", instanceId: "win-c" } },
        ],
      }, undefined, "agent:codex:orchestrator");

      const macB = makePeerRuntime(coordinator, "mac-b");
      const winC = makePeerRuntime(coordinator, "win-c");

      // Remote Claude on mac-b holds without conditionIndex -> attaches ONLY to index 2.
      await manageRemoteThreadDependencies({
        action: "hold", ...CONSUMER, dependencyId: wait!.id, note: "mac-b Claude blocked", blockedOn: "operator",
      }, OWNER_TARGET, "mac-b", macB.runtime, {}, "agent:claude:shared-child");

      const afterHold = store.get(CONSUMER.backend, CONSUMER.threadId, wait!.id)!;
      expect(threadDependencyOperatorHeldIndexes(afterHold)).toEqual([2]);
      expect(evidenceAt(afterHold, 0)?.hold).toBeUndefined();
      expect(evidenceAt(afterHold, 1)?.hold).toBeUndefined();
      expect(evidenceAt(afterHold, 2)?.hold).toMatchObject({ note: "mac-b Claude blocked", blockedOn: "operator", heldBy: "peer:mac-b" });
      expect(evidenceAt(afterHold, 3)?.hold).toBeUndefined();

      // Unrelated thread on mac-b cannot guess a slot; zero mutation RPCs are sent to owner.
      const callsBeforeReject = macB.mutationCalls.length;
      const beforeReject = JSON.stringify(store.get(CONSUMER.backend, CONSUMER.threadId, wait!.id));
      await expect(manageRemoteThreadDependencies({
        action: "mark_done", ...CONSUMER, dependencyId: wait!.id, note: "wrong thread on mac-b",
      }, OWNER_TARGET, "mac-b", macB.runtime, {}, "agent:claude:other-child")).rejects.toThrow(/conditionIndex/i);
      expect(macB.mutationCalls.length).toBe(callsBeforeReject);
      expect(JSON.stringify(store.get(CONSUMER.backend, CONSUMER.threadId, wait!.id))).toBe(beforeReject);

      // Missing or blank viewerInstanceId fails closed without downgrading to local scope or sending a mutation RPC.
      for (const blankId of [undefined, "", "   "] as const) {
        await expect(manageRemoteThreadDependencies({
          action: "mark_done", ...CONSUMER, dependencyId: wait!.id, note: "blank instanceId",
        }, OWNER_TARGET, blankId, macB.runtime, {}, "agent:codex:shared-child")).rejects.toThrow(/conditionIndex/i);
      }
      expect(parseThreadDependencyMarkDoneCaller("agent:codex:shared-child", "")).toEqual({ kind: "peer" });
      expect(parseThreadDependencyMarkDoneCaller("agent:codex:shared-child", "   ")).toEqual({ kind: "peer" });
      expect(macB.mutationCalls.length).toBe(callsBeforeReject);
      expect(JSON.stringify(store.get(CONSUMER.backend, CONSUMER.threadId, wait!.id))).toBe(beforeReject);

      // Out-of-order completion across win-c (index 3), mac-b Claude (index 2), mac-b Codex (index 1), local Codex (index 0).
      await manageRemoteThreadDependencies({
        action: "mark_done", ...CONSUMER, dependencyId: wait!.id, note: "win-c Claude done",
      }, OWNER_TARGET, "win-c", winC.runtime, {}, "agent:claude:shared-child");
      expect(evidenceAt(store.get(CONSUMER.backend, CONSUMER.threadId, wait!.id)!, 3)).toMatchObject({
        state: "satisfied", reason: "win-c Claude done", markedDoneBy: "peer:win-c",
      });
      expect(submit).not.toHaveBeenCalled();

      await manageRemoteThreadDependencies({
        action: "mark_done", ...CONSUMER, dependencyId: wait!.id, note: "mac-b Claude done",
      }, OWNER_TARGET, "mac-b", macB.runtime, {}, "agent:claude:shared-child");
      expect(evidenceAt(store.get(CONSUMER.backend, CONSUMER.threadId, wait!.id)!, 2)).toMatchObject({
        state: "satisfied", reason: "mac-b Claude done", markedDoneBy: "peer:mac-b",
      });
      expect(evidenceAt(store.get(CONSUMER.backend, CONSUMER.threadId, wait!.id)!, 2)?.hold).toBeUndefined();

      // Retry from win-c Claude after index 3 is already satisfied refuses without touching index 0 or 1.
      const winCallsBeforeRetry = winC.mutationCalls.length;
      await expect(manageRemoteThreadDependencies({
        action: "mark_done", ...CONSUMER, dependencyId: wait!.id, note: "win-c Claude retry",
      }, OWNER_TARGET, "win-c", winC.runtime, {}, "agent:claude:shared-child")).rejects.toThrow(/conditionIndex/i);
      expect(winC.mutationCalls.length).toBe(winCallsBeforeRetry);
      expect(submit).not.toHaveBeenCalled();

      await manageRemoteThreadDependencies({
        action: "mark_done", ...CONSUMER, dependencyId: wait!.id, note: "mac-b Codex done",
      }, OWNER_TARGET, "mac-b", macB.runtime, {}, "agent:codex:shared-child");
      expect(evidenceAt(store.get(CONSUMER.backend, CONSUMER.threadId, wait!.id)!, 1)).toMatchObject({
        state: "satisfied", reason: "mac-b Codex done", markedDoneBy: "peer:mac-b",
      });
      expect(evidenceAt(store.get(CONSUMER.backend, CONSUMER.threadId, wait!.id)!, 0)?.state ?? "waiting").toBe("waiting");
      expect(submit).not.toHaveBeenCalled();

      // Finally local Codex on owner finishes index 0 and wakes the wait exactly once.
      await coordinator.manage({
        action: "mark_done", ...CONSUMER, dependencyId: wait!.id, note: "local Codex done",
      }, undefined, "agent:codex:shared-child");
      const finalWait = store.get(CONSUMER.backend, CONSUMER.threadId, wait!.id)!;
      expect(finalWait.status).toBe("delivered");
      expect(submit).toHaveBeenCalledTimes(1);
      expect(evidenceAt(finalWait, 0)).toMatchObject({ state: "satisfied", reason: "local Codex done", markedDoneBy: "agent:codex:shared-child" });
    });

    it("preserves remote operator mark_done and hold defaults when conditionIndex is omitted on multi-condition waits", async () => {
      const { store, coordinator, submit } = createFixture();
      const { dependencies: [wait] } = await coordinator.manage({
        action: "create",
        ...CONSUMER,
        mode: "all",
        continuation: "Both children done.",
        conditions: [
          { backend: "codex", threadId: "child-0", when: "marked_done" },
          { backend: "claude", threadId: "child-1", when: "marked_done" },
        ],
      }, undefined, "operator");

      const macB = makePeerRuntime(coordinator, "mac-b");

      // Remote operator omitting conditionIndex holds index 0 (first open), matching local operator behavior.
      await manageRemoteThreadDependencies({
        action: "hold", ...CONSUMER, dependencyId: wait!.id, note: "Operator remote hold", blockedOn: "operator",
      }, OWNER_TARGET, undefined, macB.runtime, {}, "operator");
      expect(evidenceAt(store.get(CONSUMER.backend, CONSUMER.threadId, wait!.id)!, 0)?.hold).toMatchObject({
        note: "Operator remote hold", blockedOn: "operator", heldBy: "peer:mac-b",
      });
      expect(evidenceAt(store.get(CONSUMER.backend, CONSUMER.threadId, wait!.id)!, 1)?.hold).toBeUndefined();

      // Remote operator omitting conditionIndex marks index 0 done, then marks the remaining open index 1 done.
      await manageRemoteThreadDependencies({
        action: "mark_done", ...CONSUMER, dependencyId: wait!.id, note: "Operator remote mark 0",
      }, OWNER_TARGET, "mac-b", macB.runtime, {}, "operator");
      expect(evidenceAt(store.get(CONSUMER.backend, CONSUMER.threadId, wait!.id)!, 0)).toMatchObject({
        state: "satisfied", reason: "Operator remote mark 0", markedDoneBy: "peer:mac-b",
      });
      expect(evidenceAt(store.get(CONSUMER.backend, CONSUMER.threadId, wait!.id)!, 1)?.state ?? "waiting").toBe("waiting");
      expect(submit).not.toHaveBeenCalled();

      await manageRemoteThreadDependencies({
        action: "mark_done", ...CONSUMER, dependencyId: wait!.id, note: "Operator remote mark 1",
      }, OWNER_TARGET, "mac-b", macB.runtime, {}, "operator");
      expect(store.get(CONSUMER.backend, CONSUMER.threadId, wait!.id)!.status).toBe("delivered");
      expect(submit).toHaveBeenCalledTimes(1);
    });

    it("enforces identical selection, attribution, and zero-mutation refusal across mixed local and remote callers", async () => {
      type Machine = "local" | "mac-b" | "win-c";
      const MACHINES: readonly Machine[] = ["local", "mac-b", "win-c"];
      const remoteSpecArb: fc.Arbitrary<ParticipantSpec> = fc.record({
        machine: fc.constantFrom(...MACHINES),
        backend: fc.constantFrom("codex" as const, "claude" as const, "acp:antigravity" as const),
        threadId: fc.constantFrom("child-a", "child-b"),
      }).map(({ machine, backend, threadId }) =>
        machine === "local"
          ? { kind: "local" as const, backend, threadId }
          : { kind: "remote" as const, instanceId: machine, backend, threadId });

      const opArb = fc.record({
        kind: fc.constantFrom("mark_done" as const, "hold" as const),
        machine: fc.constantFrom(...MACHINES),
        backend: fc.constantFrom("codex" as const, "claude" as const, "acp:antigravity" as const),
        threadId: fc.constantFrom("child-a", "child-b", "stranger"),
        note: fc.constantFrom("Note 1", "Note 2"),
        blockedOnOperator: fc.boolean(),
      });

      const scenarioArb = fc.record({
        mode: fc.constantFrom("all" as const, "any" as const),
        specs: fc.uniqueArray(remoteSpecArb, {
          minLength: 2,
          maxLength: 4,
          selector: (spec) => JSON.stringify(conditionFromSpec(spec)),
        }),
        ops: fc.array(opArb, { minLength: 4, maxLength: 18, size: "max" }),
      });

      await fc.assert(fc.asyncProperty(scenarioArb, async ({ mode, specs, ops }) => {
        const { store, coordinator, submit } = createFixture();
        const { dependencies: [created] } = await coordinator.manage({
          action: "create",
          ...CONSUMER,
          mode,
          continuation: "Multi-machine barrier.",
          conditions: specs.map(conditionFromSpec),
        }, undefined, "agent:codex:orchestrator");

        const peers = {
          "mac-b": makePeerRuntime(coordinator, "mac-b"),
          "win-c": makePeerRuntime(coordinator, "win-c"),
        };
        const model: ModelCondition[] = specs.map((spec) => ({ spec, done: false }));
        let delivered = false;

        for (const [step, op] of ops.entries()) {
          const matching = model.flatMap((entry, i) => {
            const spec = entry.spec;
            if (op.machine === "local") {
              return spec.kind === "local" && spec.backend === op.backend && spec.threadId === op.threadId ? [i] : [];
            }
            return spec.kind === "remote" && spec.instanceId === op.machine
              && spec.backend === op.backend && spec.threadId === op.threadId ? [i] : [];
          });
          const expectedIndex = !delivered && matching.length === 1 && !model[matching[0]!]!.done
            ? matching[0]!
            : undefined;

          const actor = `agent:${op.backend}:${op.threadId}`;
          const expectedRecordedActor = op.machine === "local" ? actor : `peer:${op.machine}`;
          const request = op.kind === "mark_done"
            ? { action: "mark_done" as const, ...CONSUMER, dependencyId: created!.id, note: `${op.note}-${step}` }
            : {
              action: "hold" as const, ...CONSUMER, dependencyId: created!.id, note: `${op.note}-${step}`,
              ...(op.blockedOnOperator ? { blockedOn: "operator" as const } : {}),
            };

          const beforeSnapshot = JSON.stringify(store.get(CONSUMER.backend, CONSUMER.threadId, created!.id));
          const peerMutationsBefore = op.machine === "local" ? 0 : peers[op.machine].mutationCalls.length;

          const runCall = op.machine === "local"
            ? coordinator.manage(request, undefined, actor)
            : manageRemoteThreadDependencies(request, OWNER_TARGET, op.machine, peers[op.machine].runtime, {}, actor);
          const outcome = await runCall.then(() => ({ ok: true as const }), (error: unknown) => ({ ok: false as const, error }));

          const current = store.get(CONSUMER.backend, CONSUMER.threadId, created!.id)!;
          if (expectedIndex === undefined) {
            expect(outcome.ok, `step ${step}: expected refusal`).toBe(false);
            expect(JSON.stringify(current), `step ${step}: no mutation on refusal`).toBe(beforeSnapshot);
            if (!delivered && op.machine !== "local") {
              expect(peers[op.machine].mutationCalls.length, `step ${step}: refused remote call sends no mutation RPC`)
                .toBe(peerMutationsBefore);
            }
          } else {
            expect(outcome.ok, `step ${step}: expected success: ${!outcome.ok ? String(outcome.error) : ""}`).toBe(true);
            const entry = model[expectedIndex]!;
            if (op.kind === "mark_done") {
              entry.done = true;
              entry.reason = `${op.note}-${step}`;
              entry.markedDoneBy = expectedRecordedActor;
              entry.hold = undefined;
              if (mode === "any" ? model.some((c) => c.done) : model.every((c) => c.done)) {
                delivered = true;
              }
            } else {
              entry.hold = {
                note: `${op.note}-${step}`,
                ...(op.blockedOnOperator ? { blockedOn: "operator" } : {}),
                heldBy: expectedRecordedActor,
              };
            }
          }

          expect(current.status, `step ${step}: wait status`).toBe(delivered ? "delivered" : "waiting");
          expect(submit, `step ${step}: wake count`).toHaveBeenCalledTimes(delivered ? 1 : 0);
          for (const [i, entry] of model.entries()) {
            const ev = evidenceAt(current, i);
            if (entry.done) {
              expect(ev).toMatchObject({ state: "satisfied", reason: entry.reason, markedDoneBy: entry.markedDoneBy });
              expect(ev?.hold).toBeUndefined();
            } else {
              expect(ev?.state ?? "waiting").toBe("waiting");
              expect(ev?.markedDoneBy).toBeUndefined();
              if (entry.hold) expect(ev?.hold).toMatchObject(entry.hold);
              else expect(ev?.hold).toBeUndefined();
            }
          }
        }
      }), { numRuns: 40 });
    });
  });
});
