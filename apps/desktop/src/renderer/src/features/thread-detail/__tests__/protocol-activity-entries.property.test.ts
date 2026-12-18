import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { AppServerThreadActivityEntry } from "@pwragent/shared/contracts/normalized-app-server";
import {
  applyProtocolActivityNotice,
  protocolActivityEntriesAtTurnEnd,
  type ProtocolActivityNotice,
  type ProtocolActivityTurnEnd,
} from "../protocol-activity-entries";

// Rule: during one turn, no protocol notice erases a notice of another kind.
// MCP startup and login status, warnings, model reroutes, and verification
// requests each keep a row in the live transcript. A completed turn defers
// every one of them into the transcript; a failed or cancelled turn keeps the
// ones that explain the ending (warnings and model routing).
//
// Oracle: the distinct notices received, built from the notifications alone.
// A repeat of the same notice (the same server, warning text, reroute pair or
// verification) updates its own row instead of adding one. Codex reports each
// automatic approval review as a warning; every review stays visible as a
// detail of one shared row instead of a row of its own.

const server = fc.constantFrom("github", "linear", "figma");
const model = fc.constantFrom("gpt-6.2-sol", "gpt-6-luna", "gpt-6-mini");

// Codex's guardianWarning text for one review decision.
const autoReviewMessage = fc.constantFrom(
  "Automatic approval review approved (risk: low, authorization: high): Runs the requested unit tests.",
  "Automatic approval review approved (risk: medium, authorization: medium): Installs locked dependencies.",
  "Automatic approval review approved (risk: low, authorization: high): Creates the requested branch.",
  "Automatic approval review denied (risk: high, authorization: low): Deletes data outside the worktree.",
  "Automatic approval review timed out: The reviewer did not answer.",
  "warning: Automatic approval review aborted (risk: low, authorization: high): The turn ended.",
);
const AUTO_REVIEW_TEXT = /^Automatic approval review (approved|denied|timed out|aborted)/i;

const noticeArb: fc.Arbitrary<ProtocolActivityNotice> = fc.oneof(
  fc.record({
    method: fc.constant("mcpServer/startupStatus/updated" as const),
    params: fc.record(
      {
        name: server,
        status: fc.constantFrom("starting", "ready", "failed"),
        error: fc.constantFrom("timed out", "exit 1"),
      },
      { requiredKeys: ["name", "status"] },
    ),
  }),
  fc.record({
    method: fc.constant("mcpServer/oauthLogin/completed" as const),
    params: fc.record(
      { name: server, success: fc.boolean(), error: fc.constant("denied") },
      { requiredKeys: ["name", "success"] },
    ),
  }),
  fc.record({
    method: fc.constant("warning" as const),
    params: fc.record({
      // Codex sometimes prefixes the text; an empty warning is not a notice.
      message: fc.oneof(fc.constantFrom(
        "Low disk space",
        "warning: Low disk space",
        "Model gpt-6-mini is deprecated",
        "Context window nearly full",
        "",
        "warning:   ",
        "Automatic approval review rejected too many approval requests for this turn; interrupting the turn.",
      ), autoReviewMessage),
    }),
  }),
  fc.record({
    method: fc.constant("turn/modelRerouted" as const),
    params: fc.record({
      turnId: fc.constant("turn-1"),
      fromModel: model,
      toModel: model,
      reason: fc.constantFrom("highRiskCyberActivity", "aFutureReason"),
    }),
  }),
  fc.record({
    method: fc.constant("turn/verificationRequested" as const),
    params: fc.record({
      turnId: fc.constant("turn-1"),
      verifications: fc.array(fc.constantFrom("trustedAccessForCyber", "aFutureCheck"), {
        minLength: 1,
        maxLength: 3,
      }),
    }),
  }),
);

type NoticeKind = "mcp" | "warning" | "routing";

/** Distinct notices, keyed by what makes them distinct, with the text the latest one carries. */
function expectedNotices(notices: readonly ProtocolActivityNotice[]): Map<string, { kind: NoticeKind; label?: string }> {
  const expected = new Map<string, { kind: NoticeKind; label?: string }>();
  for (const notice of notices) {
    switch (notice.method) {
      case "mcpServer/startupStatus/updated": {
        const { name, status, error } = notice.params as { name: string; status: string; error?: string };
        expected.set(`live-mcp-status-${name}`, {
          kind: "mcp",
          label: error ? `MCP ${name} ${status}: ${error}` : `MCP ${name} ${status}`,
        });
        break;
      }
      case "mcpServer/oauthLogin/completed": {
        const { name, success, error } = notice.params as { name: string; success: boolean; error?: string };
        expected.set(`live-mcp-oauth-${name}`, {
          kind: "mcp",
          label: success
            ? `MCP ${name} login completed`
            : `MCP ${name} login failed${error ? `: ${error}` : ""}`,
        });
        break;
      }
      case "warning": {
        const text = String(notice.params.message).replace(/^warning:\s*/i, "").trim();
        if (AUTO_REVIEW_TEXT.test(text)) {
          expected.set(`live-auto-review-${text}`, { kind: "warning" });
        } else if (text) {
          expected.set(`warning:Warning: ${text}`, { kind: "warning" });
        }
        break;
      }
      case "turn/modelRerouted": {
        const { fromModel, toModel } = notice.params;
        expected.set(`reroute:${fromModel}:${toModel}`, { kind: "routing" });
        break;
      }
      case "turn/verificationRequested":
        for (const verification of notice.params.verifications) {
          expected.set(`verification:${verification}`, { kind: "routing" });
        }
        break;
    }
  }
  return expected;
}

/** What the rows show: each detail by id, and each detail-less row by its summary. */
function shownNotices(entries: readonly AppServerThreadActivityEntry[]): Map<string, string> {
  const shown = new Map<string, string>();
  for (const entry of entries) {
    if (entry.details.length === 0) {
      shown.set(`warning:${entry.summary}`, entry.summary);
    }
    for (const detail of entry.details) {
      shown.set(detail.id, detail.label);
    }
  }
  return shown;
}

function expectAllShown(
  entries: readonly AppServerThreadActivityEntry[],
  expected: Map<string, { kind: NoticeKind; label?: string }>,
) {
  const shown = shownNotices(entries);
  for (const [key, notice] of expected) {
    expect(shown.has(key), `notice ${key} is missing`).toBe(true);
    if (notice.label) expect(shown.get(key)).toBe(notice.label);
  }
  // Rows render with their id as a React key and defer into the transcript by id.
  const ids = entries.map((entry) => entry.id);
  expect(new Set(ids).size).toBe(ids.length);
}

function replay(notices: readonly ProtocolActivityNotice[], check?: (entries: readonly AppServerThreadActivityEntry[], step: number) => void) {
  let entries: readonly AppServerThreadActivityEntry[] = [];
  notices.forEach((notice, step) => {
    entries = applyProtocolActivityNotice(entries, notice, { threadId: "thread-1", now: 1_000 + step });
    check?.(entries, step);
  });
  return entries;
}

describe("pending protocol activity rows", () => {
  it("keeps every distinct notice in the live transcript and defers all of them when the turn completes", () => {
    fc.assert(
      fc.property(fc.array(noticeArb, { minLength: 1, maxLength: 16, size: "max" }), (notices) => {
        const entries = replay(notices, (live, step) => {
          expectAllShown(live, expectedNotices(notices.slice(0, step + 1)));
        });
        expectAllShown(protocolActivityEntriesAtTurnEnd(entries, "completed", undefined), expectedNotices(notices));
      }),
    );
  });

  it("keeps the warnings and model-routing notices that explain a failed or cancelled turn", () => {
    fc.assert(
      fc.property(
        fc.array(noticeArb, { minLength: 1, maxLength: 16, size: "max" }),
        fc.constantFrom<ProtocolActivityTurnEnd>("failed", "cancelled"),
        (notices, end) => {
          const kept = protocolActivityEntriesAtTurnEnd(replay(notices), end, undefined);
          const explaining = new Map(
            [...expectedNotices(notices)].filter(([, notice]) => notice.kind !== "mcp"),
          );
          expectAllShown(kept, explaining);
          // Ambient MCP startup and login status is not why a turn ended.
          expect([...shownNotices(kept).keys()].some((key) => key.startsWith("live-mcp-"))).toBe(false);
        },
      ),
    );
  });

  it("keeps each turn's deferred rows when a later turn repeats the same notices", () => {
    // `upsertLiveTranscriptEntry` retains deferred rows in a Map keyed by row
    // id, so a later turn's row with the same id would replace this turn's.
    const turnArb = fc.record({
      notices: fc.array(noticeArb, { maxLength: 6 }),
      end: fc.constantFrom<ProtocolActivityTurnEnd>("completed", "failed", "cancelled"),
    });
    fc.assert(
      fc.property(fc.array(turnArb, { minLength: 2, maxLength: 4, size: "max" }), (turns) => {
        const retained = new Map<string, AppServerThreadActivityEntry>();
        const expectedByTurn = turns.map(({ notices, end }, index) => {
          const turnId = `turn-${index + 1}`;
          const turnNotices = notices.map((notice): ProtocolActivityNotice =>
            notice.method === "turn/modelRerouted" || notice.method === "turn/verificationRequested"
              ? { ...notice, params: { ...notice.params, turnId } } as ProtocolActivityNotice
              : notice
          );
          const deferred = protocolActivityEntriesAtTurnEnd(
            replay(turnNotices),
            end,
            { id: turnId, status: end === "completed" ? "completed" : end },
          );
          for (const entry of deferred) retained.set(entry.id, entry);
          const expected = expectedNotices(turnNotices);
          return {
            turnId,
            expected: end === "completed"
              ? expected
              : new Map([...expected].filter(([, notice]) => notice.kind !== "mcp")),
          };
        });
        for (const { turnId, expected } of expectedByTurn) {
          expectAllShown(
            [...retained.values()].filter((entry) => entry.turn?.id === turnId),
            expected,
          );
        }
      }),
    );
  });

  it("gathers every automatic approval review into one row, warning-toned only once a review is not approved", () => {
    fc.assert(
      fc.property(fc.array(noticeArb, { minLength: 1, maxLength: 24, size: "max" }), (notices) => {
        replay(notices, (live, step) => {
          const reviews = new Set(
            notices.slice(0, step + 1).flatMap((notice) => {
              if (notice.method !== "warning") return [];
              const text = String(notice.params.message).replace(/^warning:\s*/i, "").trim();
              return AUTO_REVIEW_TEXT.test(text) ? [text] : [];
            }),
          );
          const reviewRows = live.filter((entry) =>
            entry.details.some((detail) => detail.id.startsWith("live-auto-review-"))
            || AUTO_REVIEW_TEXT.test(entry.summary.replace(/^Warning:\s*/, ""))
          );
          expect(reviewRows).toHaveLength(reviews.size > 0 ? 1 : 0);
          const row = reviewRows[0];
          if (!row) return;
          expect(row.details.map((detail) => detail.id).sort())
            .toEqual([...reviews].map((text) => `live-auto-review-${text}`).sort());
          const decisions = [...reviews].map((text) => AUTO_REVIEW_TEXT.exec(text)?.[1]?.toLowerCase());
          expect(row.tone === "warning").toBe(decisions.some((decision) => decision !== "approved"));
          const approved = decisions.filter((decision) => decision === "approved").length;
          if (approved > 0) expect(row.summary).toContain(`${approved} approved`);
        });
      }),
    );
  });

  it("shows each review's rationale in the grouped row", () => {
    const entries = replay([
      {
        method: "warning",
        params: {
          message: "Automatic approval review approved (risk: low, authorization: high): Runs the requested tests.",
        },
      },
      {
        method: "warning",
        params: {
          message: "Automatic approval review denied (risk: high, authorization: low): Deletes data.",
        },
      },
    ]);
    expect(entries).toHaveLength(1);
    expect(entries[0]?.summary).toBe("Auto reviews: 1 approved, 1 denied");
    expect(entries[0]?.tone).toBe("warning");
    expect(entries[0]?.details.map((detail) => detail.label)).toEqual([
      "Approved (risk: low, authorization: high): Runs the requested tests.",
      "Denied (risk: high, authorization: low): Deletes data.",
    ]);
  });

  it("shows a review's rationale as written, not as Markdown", () => {
    const rationale = "Deletes *.log and *.tmp in `build_output`, then runs [cleanup] <fast>.";
    const [entry] = replay([
      {
        method: "warning",
        params: { message: `Automatic approval review denied (risk: high, authorization: low): ${rationale}` },
      },
    ]);
    const markdown = entry?.details[0]?.markdown ?? "";
    expect(markdown).toBe(
      "**Denied (risk: high, authorization: low):** "
        + "Deletes \\*.log and \\*.tmp in \\`build\\_output\\`, then runs \\[cleanup\\] \\<fast\\>.",
    );
    // Removing each escape gives back the rationale exactly.
    expect(markdown.replace(/^\*\*[^*]*\*\* /, "").replace(/\\(.)/g, "$1")).toBe(rationale);
    expect(entry?.summary).toBe("Auto reviews: 1 denied");
  });

  it("keeps the deferred rows of two failed turns whose turn is unknown", () => {
    const retained = new Map<string, AppServerThreadActivityEntry>();
    for (const [index, now] of [1_000, 9_000].entries()) {
      const live = applyProtocolActivityNotice(
        [],
        {
          method: "warning",
          params: { message: `Automatic approval review denied (risk: high, authorization: low): Turn ${index}.` },
        },
        { threadId: "thread-1", now },
      );
      for (const entry of protocolActivityEntriesAtTurnEnd(live, "failed", undefined)) {
        retained.set(entry.id, entry);
      }
    }
    expect([...retained.values()].map((entry) => entry.details[0]?.label)).toEqual([
      "Denied (risk: high, authorization: low): Turn 0.",
      "Denied (risk: high, authorization: low): Turn 1.",
    ]);
  });

  it("keeps the denial-limit notice as a warning row of its own", () => {
    const message =
      "Automatic approval review rejected too many approval requests for this turn; interrupting the turn.";
    const entries = replay([
      {
        method: "warning",
        params: { message: "Automatic approval review approved (risk: low, authorization: high): Reads a file." },
      },
      { method: "warning", params: { message } },
    ]);
    expect(entries.map((entry) => entry.summary)).toEqual([
      "Auto reviews: 1 approved",
      `Warning: ${message}`,
    ]);
    expect(entries[0]?.tone).toBeUndefined();
  });

  it("does not erase an MCP row with a warning that arrives after it", () => {
    const entries = replay([
      { method: "mcpServer/startupStatus/updated", params: { name: "github", status: "ready" } },
      { method: "warning", params: { message: "Low disk space" } },
    ]);
    expect(entries.map((entry) => entry.summary)).toEqual([
      "MCP github ready",
      "Warning: Low disk space",
    ]);
  });

  it("does not erase a warning with a reroute that arrives after it", () => {
    const entries = replay([
      { method: "warning", params: { message: "Low disk space" } },
      {
        method: "turn/modelRerouted",
        params: { turnId: "turn-1", fromModel: "gpt-6.2-sol", toModel: "gpt-6-luna", reason: "x" },
      },
    ]);
    expect(entries).toHaveLength(2);
    expect(protocolActivityEntriesAtTurnEnd(entries, "failed", undefined).map((entry) => entry.summary)[0])
      .toBe("Warning: Low disk space");
  });

  it("ignores an empty warning instead of clearing the rows", () => {
    const before = replay([
      { method: "mcpServer/startupStatus/updated", params: { name: "github", status: "ready" } },
    ]);
    expect(applyProtocolActivityNotice(before, { method: "warning", params: { message: "warning: " } }, {
      threadId: "thread-1",
    })).toBe(before);
  });

  it("surfaces stopped, blocked, and failed workspace hook/completed runs and stays silent on clean completions", () => {
    const clean = replay([
      {
        method: "hook/completed",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          run: {
            id: "hook-clean",
            eventName: "preToolUse",
            handlerType: "command",
            executionMode: "sync",
            scope: "turn",
            sourcePath: "/repo/.codex/hooks/pre.sh",
            displayOrder: 0,
            createdAt: 1_000,
            status: "completed",
            entries: [],
          },
        },
      },
    ]);
    expect(clean).toEqual([]);

    const stopped = replay([
      {
        method: "hook/completed",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          run: {
            id: "hook-stop",
            eventName: "preToolUse",
            handlerType: "command",
            executionMode: "sync",
            scope: "turn",
            sourcePath: "/repo/.codex/hooks/guard.sh",
            displayOrder: 0,
            createdAt: 1_000,
            status: "stopped",
            statusMessage: "Blocked unreviewed push to main",
            entries: [{ kind: "stop", text: "Blocked unreviewed push to main" }],
          },
        },
      },
    ]);
    expect(stopped).toHaveLength(1);
    expect(stopped[0]?.tone).toBe("warning");
    expect(stopped[0]?.status).toBe("failed");
    expect(stopped[0]?.summary).toContain("Hook preToolUse stopped turn");
    expect(stopped[0]?.summary).toContain("Blocked unreviewed push to main");

    // Hook stop warnings survive a failed or cancelled turn end to explain why it stopped.
    const deferred = protocolActivityEntriesAtTurnEnd(stopped, "cancelled", {
      id: "turn-1",
      status: "interrupted",
    });
    expect(deferred).toHaveLength(1);
    expect(deferred[0]?.summary).toBe(stopped[0]?.summary);
  });
});

// Rule: a notice the backend stores (Claude's resets, limits, refusals and
// other notices) shows as exactly one row, and that row is the stored one,
// whenever the thread is open: before a read, after a mid-turn read, after the
// turn ends however it ends, and after the read that follows. Reopening the
// thread shows the stored row alone, so the live view must show it too.
//
// Model: the transcript is the last read's snapshot of the store. Turn-end
// rows are retained by id and pruned by id when a read returns them, and
// pending rows replace a row with the same id (TranscriptList's
// insertPendingEntry); each later layer replaces an earlier one by id.
describe("stored backend notices", () => {
  type Step =
    | { kind: "notice"; key: number }
    | { kind: "read" }
    | { kind: "end"; end: ProtocolActivityTurnEnd };
  const stepArb: fc.Arbitrary<Step> = fc.oneof(
    fc.record({ kind: fc.constant("notice" as const), key: fc.integer({ min: 1, max: 3 }) }),
    fc.constant({ kind: "read" as const }),
    fc.record({
      kind: fc.constant("end" as const),
      end: fc.constantFrom<ProtocolActivityTurnEnd>("completed", "failed", "cancelled"),
    }),
  );

  function layer(
    rows: AppServerThreadActivityEntry[],
    over: Iterable<AppServerThreadActivityEntry>,
  ): AppServerThreadActivityEntry[] {
    const next = [...rows];
    for (const entry of over) {
      const index = next.findIndex((row) => row.id === entry.id);
      if (index >= 0) next[index] = entry;
      else next.push(entry);
    }
    return next;
  }

  it("shows each stored notice once, as stored, before and after reads and turn ends", () => {
    fc.assert(
      fc.property(fc.array(stepArb, { minLength: 1, maxLength: 24, size: "max" }), (steps) => {
        const store = new Map<string, AppServerThreadActivityEntry>();
        const retained = new Map<string, AppServerThreadActivityEntry>();
        let transcript: AppServerThreadActivityEntry[] = [];
        let pending: readonly AppServerThreadActivityEntry[] = [];
        let turnNumber = 1;
        steps.forEach((step, index) => {
          const now = 1_000 + index;
          if (step.kind === "notice") {
            const text = `Claude notice ${step.key}`;
            const id = `notice:${step.key}`;
            // The backend stores the row, then warns with it.
            const entry: AppServerThreadActivityEntry = {
              type: "activity",
              id,
              summary: `Stored notice ${step.key} (${index})`,
              status: "completed",
              tone: "warning",
              details: [{ id: `${id}:detail`, kind: "read", label: text, status: "completed" }],
              createdAt: store.get(id)?.createdAt ?? now,
              turn: { id: `turn-${turnNumber}` },
            };
            store.set(id, entry);
            pending = applyProtocolActivityNotice(
              pending,
              { method: "warning", params: { message: text, entry } },
              { threadId: "thread-1", now },
            );
          } else if (step.kind === "read") {
            transcript = [...store.values()];
            for (const id of store.keys()) retained.delete(id);
          } else {
            const turnId = `turn-${turnNumber}`;
            const turn = { id: turnId, status: step.end === "completed" ? "completed" : step.end } as const;
            for (const entry of protocolActivityEntriesAtTurnEnd(pending, step.end, turn)) {
              retained.set(entry.id, entry);
            }
            pending = [];
            turnNumber += 1;
          }

          const visible = layer(layer(transcript, retained.values()), pending);
          for (const [id, stored] of store) {
            const key = id.slice("notice:".length);
            const rows = visible.filter((row) =>
              row.id === id
              || row.id.includes(`Claude notice ${key}`)
              || row.summary.includes(`Claude notice ${key}`)
            );
            expect(rows).toEqual([stored]);
          }
        });
      }),
      {
        examples: [
          // Pre-fix: the live "Warning: ..." row, then its turn-end copy.
          [[{ kind: "notice", key: 1 }, { kind: "end", end: "completed" }]],
          // Pre-fix: a mid-turn read showed the stored row beside the live one.
          [[{ kind: "notice", key: 1 }, { kind: "read" }]],
        ],
      },
    );
  });
});
