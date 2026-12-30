import fc from "fast-check";
import { expect, it, vi } from "vitest";
import type { AppServerThreadReviewEntry } from "@pwragent/shared/contracts/normalized-app-server";
import type { ThreadReview } from "@pwragent/shared/contracts/thread-reviews";
import type { ThreadReviewStorage } from "@pwragent/owner-core/thread-review-storage";
import { partialReviewText } from "../../shared/__tests__/fixtures/partial-review";
import { ThreadReviewService } from "../thread-reviews/thread-review-service";
import { claudeReviewOutput } from "../claude/claude-review-findings";

function reviewService() {
  const records = new Map<string, ThreadReview>();
  const insert = vi.fn((review: ThreadReview) => records.set(review.id, review));
  const storage: ThreadReviewStorage = {
    trackingStartedAt: () => 0,
    iterate: () => records.values(),
    getAttachedPullRequests: () => [],
    get: (id) => records.get(id),
    insert,
    enrollReview: vi.fn(),
    update: vi.fn(),
    recordAgentReviewRepair: vi.fn(),
    runExclusive: (work) => work(),
  };
  return { service: new ThreadReviewService(storage), insert };
}

const thread = { backend: "codex" as const, threadId: "owner" };

it("never tracks an unsuccessful Codex turn as a completed review", () => {
  fc.assert(fc.property(
    fc.constantFrom("interrupted" as const, "failed" as const),
    fc.string({ minLength: 1 }),
    fc.boolean(),
    fc.constantFrom("live" as const, "replay" as const),
    (status, text, structured, source) => {
      const { service, insert } = reviewService();
      const entry: AppServerThreadReviewEntry = {
        type: "review", id: "artifact", createdAt: 1, review: text,
        turn: { id: "turn", status },
        ...(structured ? { output: {
          findings: [], overall_correctness: "patch is correct", overall_explanation: text,
        } } : {}),
      };
      expect(service.importEntry(thread, entry, source)).toBeUndefined();
      expect(insert).not.toHaveBeenCalled();
    },
  ));
});

it("preserves published Claude reports through later turn failures and replay recovery", () => {
  fc.assert(fc.property(
    fc.constantFrom("failed" as const, "cancelled" as const, "interrupted" as const),
    fc.boolean(),
    (status, clean) => {
      const output = claudeReviewOutput({ findings: clean ? [] : [{
        file: "src/a.ts", line: 3, summary: "Preserve completed reports.",
        failureScenario: "A later fix failure hides an already-published report.",
      }] }, "/repo");
      const entry: AppServerThreadReviewEntry = {
        type: "review", id: "report", createdAt: 1, review: output.overall_explanation,
        reviewer: { backend: "claude" }, output, turn: { id: "turn" },
      };
      const identity = { backend: "claude" as const, threadId: "owner" };
      const { service } = reviewService();
      const published = service.importEntry(identity, entry, "live");
      // ReportFindings completed first; completeTurn later stamps its parent outcome.
      entry.turn = { id: "turn", status };
      expect(service.importEntry(identity, entry, "live")).toEqual(published);
      const recovered = reviewService().service.importEntry(identity, entry, "replay");
      expect(recovered).toMatchObject({ status: clean ? "handled" : "open" });
      expect(recovered?.items.map((item) => item.title)).toEqual(output.findings.map((finding) => finding.title));
    },
  ));
});

it("does not track Codex's no-response exit before the cancellation notification arrives", () => {
  const { service, insert } = reviewService();
  expect(service.importEntry(thread, {
    type: "review", id: "exit", review: "Reviewer failed to output a response.",
  }, "live")).toBeUndefined();
  expect(insert).not.toHaveBeenCalled();
});

it("hides old automatic no-response cards without deleting them or hiding an explicit review", () => {
  const { service } = reviewService();
  const automatic = service.record(thread, {
    sourceKey: "old-exit", title: "Code review", items: [],
    summary: "Reviewer failed to output a response.",
  }, "automatic");
  const explicit = service.record(thread, {
    sourceKey: "explicit", title: "Investigate reviewer failure", items: [],
    summary: "Reviewer failed to output a response.",
  });
  expect(service.list({ status: "all" })).toEqual([explicit]);
  expect(service.get(automatic.id)).toEqual(automatic);
});

it("still tracks a successful clean review", () => {
  const { service } = reviewService();
  expect(service.importEntry(thread, {
    type: "review", id: "clean", review: "No issues found.",
    turn: { id: "turn", status: "completed" },
    output: { findings: [], overall_correctness: "patch is correct", overall_explanation: "No issues found." },
  }, "live")).toMatchObject({ status: "handled", items: [] });
});

it.each(["live", "replay"] as const)("tracks only verified siblings of a damaged finding on %s import", (source) => {
  const { service } = reviewService();
  const review = partialReviewText(["Before", "Broken", "After"], 1);
  const entry = { type: "review" as const, id: "exit", createdAt: 1, review };
  const tracked = service.importEntry(thread, entry, source);
  expect(tracked?.title).toBe("Partial review · 2 validated findings, 1 damaged finding");
  expect(tracked?.status).toBe("open");
  expect(tracked?.items.map((item) => item.title)).toEqual(["Before", "After"]);
  expect(service.importEntry(thread, entry, "replay")).toEqual(tracked);
});

it.each(["live", "replay"] as const)("rejects Codex's JSON line-number expression on %s import", (source) => {
  const { service, insert } = reviewService();
  const review = JSON.stringify({
    findings: [{ title: "Check registration", body: "The update can be missed.", confidence_score: 0.97,
      code_location: { absolute_file_path: "/repo/test.ts", line_range: { start: 12482, end: 12483 } } }],
    overall_correctness: "patch is incorrect", overall_explanation: "A finding.",
  }).replace('"start":12482', '"start":482 + 12000');
  const parse = vi.spyOn(JSON, "parse");
  try {
    expect(service.importEntry(thread, {
      type: "review", id: "exit", review, createdAt: 1, turn: { id: "turn", status: "completed" },
    }, source)).toBeUndefined();
    expect(parse.mock.calls.filter(([text]) => text === review)).toHaveLength(1);
  } finally {
    parse.mockRestore();
  }
  expect(insert).not.toHaveBeenCalled();
});

it("hides earlier automatic empty cards with a clipped raw review in the summary", () => {
  const { service } = reviewService();
  const input = { sourceKey: "old-exit", title: "Code review", items: [],
    summary: '{"findings":[{"title":"' + "x".repeat(1100) };
  service.record(thread, input, "automatic");
  const explicit = service.record(thread, { ...input, sourceKey: "explicit" });
  expect(service.list({ status: "all" }).map((review) => review.id)).toEqual([explicit.id]);
  expect(service.importEntry(thread, {
    type: "review", id: input.sourceKey, review: input.summary, createdAt: 1,
  })).toBeUndefined();
});

it("keeps a location-damaged finding out of automatic tracking", () => {
  const { service } = reviewService();
  const review = JSON.stringify({
    findings: [{ title: "Fix registration", body: "An update is lost.", confidence_score: 1 }],
    overall_correctness: "patch is incorrect", overall_explanation: "Fix the race.",
  });
  expect(service.importEntry(thread, { type: "review", id: "bad-location", review }, "live")).toBeUndefined();
});

it("keeps plain review comments that quote an incomplete JSON report", () => {
  const { service } = reviewService();
  const review = [
    "The importer loses findings.", "", "Review comments:",
    "- [P2] Handle incomplete JSON — /repo/import.ts:42",
    '  This input loses the finding:\n{"findings":[',
  ].join("\n");
  expect(service.importEntry(thread, { type: "review", id: "plain", review }, "live")?.items)
    .toMatchObject([{ title: "Handle incomplete JSON" }]);
});
