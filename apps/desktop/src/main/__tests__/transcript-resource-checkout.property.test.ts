import fc from "fast-check";
import { expect, it } from "vitest";
import type { ThreadDependencyCondition } from "@pwragent/shared/contracts/thread-dependencies";
import { summarizeThreadDependencyPrompt } from "@pwragent/shared/contracts/thread-system-messages";
import { buildDependencyPrompt } from "../app-server/thread-dependency-coordinator";

it("round-trips checkout evidence and only navigates when the builder recorded both keys", () => {
  fc.assert(fc.property(fc.string({ minLength: 1 }), fc.string({ minLength: 1 }), fc.string(), fc.boolean(), (id, key, suffix, failed) => {
    const title = `Lab "A": ${suffix}`;
    const condition: ThreadDependencyCondition = {
      backend: "codex", threadId: "", when: "resource_checkout", title, resourceCheckout: { resourceId: id, requestKey: key },
    };
    const reason = failed ? "Checkout expired." : "Allocation a1, generation 2, authority epoch 3.";
    const prompt = buildDependencyPrompt({
      id: "abc", backend: "codex", threadId: "consumer", status: "dispatching", mode: "all", onFailure: "notify",
      conditions: [condition], outcome: failed ? "failure" : "success", createdAt: 1, updatedAt: 1,
      evidence: [{ condition, state: failed ? "failed" : "satisfied", reason, observedAt: 1 }],
    });
    const recorded = { name: title.trim(), detail: reason, ...failed ? {} : { allocation: { id: "a1", generation: 2, epoch: 3 } } };
    expect(summarizeThreadDependencyPrompt(prompt)?.resourceCheckout).toEqual({ ...recorded, resourceId: id, requestKey: key });
    const legacy = prompt.split("\n").filter((line) => !line.startsWith("Before using the resource,")).join("\n");
    expect(summarizeThreadDependencyPrompt(legacy)?.resourceCheckout).toEqual(recorded);
  }));
});
