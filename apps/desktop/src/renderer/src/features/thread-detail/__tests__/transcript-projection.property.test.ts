import type { AppServerBackendKind, AppServerThreadEntry } from "@pwragent/shared/contracts/normalized-app-server";
import fc from "fast-check";
import { expect, it } from "vitest";
import { recordTranscriptAppend } from "../../../lib/transcript-append";
import { projectTranscriptAppend, type TranscriptProjection } from "../transcript-projection";
import { buildTranscriptRenderItems, selectLivePendingReasoningEntry } from "../transcript-render-items";

const change = fc.record({
  op: fc.constantFrom("append", "append", "append", "append", "revise", "prepend", "reverse", "replace", "active"),
  turn: fc.integer({ min: 0, max: 4 }),
  status: fc.constantFrom(...["completed", "in_progress", "interrupted", undefined] as const),
  entries: fc.array(fc.constantFrom("user", "final", "commentary", "read", "edit", "browser", "reasoning", "empty-reasoning", "review"), { minLength: 1, maxLength: 3 }),
});

type Change = typeof change extends fc.Arbitrary<infer T> ? T : never;

function replay(backend: AppServerBackendKind, changes: Change[]) {
  let entries: AppServerThreadEntry[] = [];
  let projection: TranscriptProjection | undefined;
  let activeTurnId: string | undefined;
  let id = 0;
  for (const step of changes) {
    const turn = step.turn ? { id: String(step.turn), status: step.status, startedAt: 1 } : undefined;
    const added = step.entries.map((kind): AppServerThreadEntry => {
      const base = { turn, id: String(++id) };
      if (kind === "read" || kind === "edit") return {
        ...base, type: "activity", summary: kind,
        details: [{ id: base.id, label: kind, kind: kind === "edit" ? "write" : "read", path: "/fixture" }],
      };
      if (kind === "review") return { ...base, type: "review", review: "Findings" };
      if (kind === "reasoning") return { ...base, type: "reasoning", status: step.status === "in_progress" ? "in_progress" : "completed", summary: ["Considering"], content: [] };
      if (kind === "empty-reasoning") return { ...base, type: "reasoning", status: step.status === "in_progress" ? "in_progress" : "completed", summary: [], content: [] };
      return {
        ...base, type: "message", role: kind === "user" ? "user" : "assistant",
        phase: kind === "final" ? "final" : kind === "user" ? undefined : "commentary",
        text: kind === "browser" ? '::browser-complete{title="Done"}' : kind,
      };
    });
    switch (step.op) {
      case "active": activeTurnId = turn?.id; break;
      case "prepend": entries = [...added, ...entries]; break;
      case "reverse": entries = [...entries].reverse(); break;
      case "replace": entries = [...entries.slice(0, 1), ...added, ...entries.slice(-1)]; break;
      case "revise": {
        const position = Math.floor(entries.length / 2);
        const revised = { ...added[0]!, id: entries[position]?.id ?? "revision" };
        entries = [...entries.slice(0, position), revised, ...entries.slice(position + 1), ...added];
        break;
      }
      default: entries = recordTranscriptAppend(entries, entries.concat(added));
    }
    const hiddenReasoningEntryId = selectLivePendingReasoningEntry({
      entries,
      activeTurnId,
      pendingStatusText: activeTurnId ? "Thinking" : undefined,
    })?.id;
    const input = { entries, backend, activeTurnId, hiddenReasoningEntryId, now: 120_000 };
    projection = projectTranscriptAppend(input, projection, "thread");
    expect([...projection.items]).toEqual(buildTranscriptRenderItems(input));
  }
}

it("matches cold projection through commits, middle revisions, prepends and reorderings", () => {
  fc.assert(fc.property(fc.constantFrom<AppServerBackendKind>("codex", "acp:antigravity", "claude"),
    fc.array(change, { minLength: 8, maxLength: 40, size: "max" }), replay), { numRuns: 5 });
});

it("reconciles a fallback commentary group spanning two turns when the last turn gains work", () => {
  const first: AppServerThreadEntry = { type: "message", role: "assistant", phase: "commentary", text: "First", id: "a" };
  const next: AppServerThreadEntry = { ...first, text: "Next", id: "b", turn: { id: "turn" } };
  const entries = [first, next];
  const prior = projectTranscriptAppend({ entries });
  expect(prior.items).toHaveLength(1);
  const work: AppServerThreadEntry = {
    type: "activity", id: "tool", summary: "Read", details: [{ id: "x", kind: "read", label: "Read" }],
    turn: { id: "turn", status: "completed" },
  };
  const appended = recordTranscriptAppend<AppServerThreadEntry>(entries, [...entries, work]);
  expect([...projectTranscriptAppend({ entries: appended }, prior).items]).toEqual(buildTranscriptRenderItems({ entries: appended }));
});

it("keeps both branches of an immutable append readable", () => {
  const message = (id: string): AppServerThreadEntry => ({ type: "message", id, role: "user", text: id });
  const root = [message("a")];
  const a = recordTranscriptAppend(root, [...root, message("b")]);
  const prior = projectTranscriptAppend({ entries: root });
  const prefix = projectTranscriptAppend({ entries: a }, prior);
  const left = recordTranscriptAppend(a, [...a, message("left")]);
  const right = recordTranscriptAppend(a, [...a, message("right")]);
  const one = projectTranscriptAppend({ entries: left }, prefix);
  const two = projectTranscriptAppend({ entries: right }, prefix);
  expect([...prefix.items]).toEqual(buildTranscriptRenderItems({ entries: a }));
  expect([...one.items]).toEqual(buildTranscriptRenderItems({ entries: left }));
  expect([...two.items]).toEqual(buildTranscriptRenderItems({ entries: right }));
});

test("incremental projection keeps zero historical visits across streaming appends after an artifact publish and preserves cross-turn metadata", () => {
  const uuid = "483c1a30-1111-4222-8333-444444444444";
  const canonical = "https://claude.ai/artifact/9vMQKXLMcp8phcnzjsJaUk";
  const codeUrl = `https://claude.ai/code/artifact/${uuid}`;
  let historicalVisits = 0;

  const history: AppServerThreadEntry[] = [
    {
      id: "hist-read",
      type: "activity",
      summary: "Read PwrGit",
      status: "completed",
      createdAt: 10,
      details: [],
      artifacts: [{ id: uuid, url: canonical, title: "PwrGit", change: "read", touchedAt: 10 }],
      turn: { id: "hist-0", status: "completed", completedAt: 10 },
    },
    ...Array.from({ length: 120 }, (_, i): AppServerThreadEntry => ({
      id: `hist-${i + 1}`,
      get type() {
        historicalVisits += 1;
        return "message" as const;
      },
      role: i % 2 === 0 ? "user" : "assistant",
      text: `msg ${i}`,
      createdAt: (i + 2) * 10,
      turn: { id: `hist-${Math.floor(i / 2) + 1}`, status: "completed", completedAt: (i + 2) * 10 },
    })),
  ];

  let entries = [...history];
  let proj = projectTranscriptAppend({ entries, backend: "claude" }, undefined, "thread-art");

  const prompt: AppServerThreadEntry = {
    id: "live-prompt",
    type: "message",
    role: "user",
    text: "Publish",
    createdAt: 10_000,
    turn: { id: "live-turn", status: "in_progress", startedAt: 10_000 },
  };
  const pub: AppServerThreadEntry = {
    id: "live-pub",
    type: "activity",
    summary: "Opened PwrGit",
    status: "completed",
    createdAt: 10_100,
    details: [],
    artifacts: [{ url: codeUrl, change: "opened", touchedAt: 10_100 }],
    turn: { id: "live-turn", status: "in_progress", startedAt: 10_000 },
  };
  entries = recordTranscriptAppend(entries, [...entries, prompt, pub]);
  proj = projectTranscriptAppend({ entries, backend: "claude", activeTurnId: "live-turn" }, proj, "thread-art");

  historicalVisits = 0;
  for (let c = 0; c < 10; c += 1) {
    entries = recordTranscriptAppend(entries, [
      ...entries,
      {
        id: `live-step-${c}`,
        type: "activity",
        summary: `Step ${c}`,
        status: "completed",
        createdAt: 10_200 + c,
        details: [],
        turn: { id: "live-turn", status: "in_progress", startedAt: 10_000 },
      },
    ]);
    proj = projectTranscriptAppend({ entries, backend: "claude", activeTurnId: "live-turn" }, proj, "thread-art");
  }
  expect(historicalVisits).toBe(0);

  // Appending a new completed turn that opens `/code/artifact/{uuid}` without
  // a title still inherits title + canonical URL incrementally from `hist-read`.
  const nextTurnOpen: AppServerThreadEntry = {
    id: "next-open",
    type: "activity",
    summary: "Opened",
    status: "completed",
    createdAt: 20_000,
    details: [],
    artifacts: [{ url: codeUrl, change: "opened", touchedAt: 20_000 }],
    turn: { id: "completed-next", status: "completed", completedAt: 20_000 },
  };
  entries = recordTranscriptAppend(entries, [...entries, nextTurnOpen]);
  proj = projectTranscriptAppend({ entries, backend: "claude", activeTurnId: "live-turn" }, proj, "thread-art");
  expect(historicalVisits).toBe(0);
  const card = proj.items.find((item) => item.type === "turnArtifacts" && item.turnId === "completed-next");
  expect(card).toMatchObject({
    type: "turnArtifacts",
    turnId: "completed-next",
    artifacts: [{ id: uuid, url: canonical, title: "PwrGit" }],
  });
  expect([...proj.items]).toEqual(buildTranscriptRenderItems({ entries, backend: "claude", activeTurnId: "live-turn" }));
});
