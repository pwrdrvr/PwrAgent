import fc from "fast-check";
import { expect, it } from "vitest";
import type { ThreadSubAgentSummary } from "@pwragent/shared/contracts/navigation";
import type { AppServerThreadReviewEntry } from "@pwragent/shared/contracts/normalized-app-server";
import { attachReviewEntryMetadata, reviewEntryReviewer } from "../app-server/thread-transcript-helpers";
import { drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

type Delivery = "usage" | "result" | "read" | "legacyTokens";

// A review can be saved before its provider's usage is reported. Once both
// have arrived, the settled replay must agree with the model the provider
// reported, irrespective of the configured alias or intervening reads.
function fixture() {
  const card: ThreadSubAgentSummary = {
    monitorId: "review:turn", monitorTurnId: "turn", task: "Review",
    status: "running", createdAt: 1, updatedAt: 1, backend: "codex",
    preferredModel: "configured", preferredReasoningEffort: "high",
  };
  let entry: AppServerThreadReviewEntry | undefined;
  let reported = false;
  function read() {
    if (!entry) return;
    const [result] = attachReviewEntryMetadata({
      subAgents: [card],
      replay: {
        entries: [entry], messages: [],
        pagination: { supportsPagination: true, hasPreviousPage: false },
      },
    }).entries;
    expect(result).toMatchObject({
      reviewer: {
        backend: "codex",
        model: reported ? "reported" : "configured",
        reasoningEffort: "high",
      },
    });
  }
  return (delivery: Delivery) => {
    if (delivery === "usage") {
      reported = true;
      card.monitorUsage = { model: "reported", tokenUsage: { totalTokens: 1 }, summary: "1 token" };
    } else if (delivery === "legacyTokens") {
      // Older writers filled model-less notifications with the configured alias.
      card.monitorUsage = { model: "configured", tokenUsage: { totalTokens: 2 }, summary: "2 tokens" };
    } else if (delivery === "result") {
      card.status = "success";
      entry = {
        type: "review", id: "managed-review:turn:result", review: "Clean.", turn: { id: "turn" },
        reviewer: reviewEntryReviewer({
          backend: "codex", model: card.preferredModel, reasoningEffort: card.preferredReasoningEffort,
          latestUsage: card.monitorUsage,
        }),
      };
    } else {
      read();
    }
  };
}

it("keeps a saved provider model when a later token-only update stored the alias", () => {
  const deliver = fixture();
  deliver("usage");
  deliver("result");
  deliver("legacyTokens");
  deliver("read");
});

it("updates the configured alias on replay when usage follows the saved review", () => {
  const deliver = fixture();
  deliver("result");
  deliver("read");
  deliver("usage");
  deliver("read");
});

it("converges under reordered usage, duplicate notifications and replay reads", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.array(fc.constantFrom<Delivery>("usage", "read"), {
    maxLength: 6,
  }), async (scheduler, extra) => {
    const deliver = fixture();
    const deliveries: Delivery[] = ["usage", "result", "read", ...extra];
    const steps = deliveries.map((op) => scheduler.schedule(Promise.resolve(op), op).then(deliver));
    let drained = false;
    const settled = Promise.allSettled(steps).then((results) => {
      drained = true;
      return results;
    });
    await drainSchedulerUntil(scheduler, () => drained);
    for (const step of await settled) if (step.status === "rejected") throw step.reason;
    deliver("read");
  }), { numRuns: dstRunCount(12) });
});
