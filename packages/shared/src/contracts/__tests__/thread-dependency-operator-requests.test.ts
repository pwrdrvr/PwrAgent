import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  groupThreadDependencyOperatorRequests,
  type ThreadDependency,
  type ThreadDependencyCondition,
} from "../thread-dependencies";

const ME = "me";
type Wait = { id: number; owner: "me" | "peer"; worker: "rail" | "tank"; on: "me" | "peer"; note: string; heldAt: number; operator: boolean; status: ThreadDependency["status"] };

function dependency(wait: Wait): ThreadDependency {
  const condition: ThreadDependencyCondition = { backend: "codex", threadId: wait.worker, when: "marked_done",
    // An owner names its own threads without a machine.
    ...(wait.on === wait.owner ? {} : { target: { scope: "remote", instanceId: wait.on } }) };
  return {
    id: `wait-${wait.id}`, backend: "codex", threadId: `waiter-${wait.id}`, conditions: [condition], mode: "all", onFailure: "notify",
    status: wait.status, createdAt: 1, updatedAt: 1,
    evidence: [{ condition, state: "waiting", reason: "Waiting", observedAt: 1,
      hold: { note: wait.note, heldBy: "agent:x", heldAt: wait.heldAt, ...(wait.operator ? { blockedOn: "operator" } : {}) } }],
  };
}

const waitArb = fc.record({
  owner: fc.constantFrom("me" as const, "peer" as const), worker: fc.constantFrom("rail" as const, "tank" as const),
  on: fc.constantFrom("me" as const, "peer" as const), note: fc.constantFrom("Start the review", "Pick a name"),
  heldAt: fc.integer({ min: 1, max: 9 }), operator: fc.boolean(), status: fc.constantFrom("waiting" as const, "ready" as const),
});

describe("groupThreadDependencyOperatorRequests", () => {
  it("has one request per asking thread and note, holding exactly the waits it blocks", () => {
    fc.assert(fc.property(fc.array(waitArb, { maxLength: 12, size: "max" }), (drawn) => {
      const waits = drawn.map((wait, id) => ({ ...wait, id }));
      const requests = groupThreadDependencyOperatorRequests(
        waits.map((wait) => ({ dependency: dependency(wait), ...(wait.owner === "me" ? {} : { instanceId: wait.owner }) })), ME);
      const standing = waits.filter((wait) => wait.operator && wait.status === "waiting");
      const key = (on: string, worker: string, note: string) => `${on}/${worker}/${note}`;
      expect(requests.map((request) => key(request.instanceId ?? ME, request.threadId, request.note)).sort())
        .toEqual([...new Set(standing.map((wait) => key(wait.on, wait.worker, wait.note)))].sort());
      for (const request of requests) {
        const mine = standing.filter((wait) => key(wait.on, wait.worker, wait.note) === key(request.instanceId ?? ME, request.threadId, request.note));
        expect(request.waits.map((wait) => wait.dependencyId).sort()).toEqual(mine.map((wait) => `wait-${wait.id}`).sort());
        expect(request.waits.every((wait) => (wait.instanceId ?? ME) === mine.find((other) => `wait-${other.id}` === wait.dependencyId)!.owner)).toBe(true);
        expect(request.heldAt).toBe(Math.min(...mine.map((wait) => wait.heldAt)));
      }
    }), { numRuns: 100 });
  });

  it("counts a wait listed twice once", () => {
    const wait = dependency({ id: 1, owner: "peer", worker: "tank", on: "me", note: "Review", heldAt: 5, operator: true, status: "waiting" });
    expect(groupThreadDependencyOperatorRequests([{ dependency: wait, instanceId: "peer" }, { dependency: wait, instanceId: "peer" }], ME)[0]!.waits)
      .toHaveLength(1);
  });
});
