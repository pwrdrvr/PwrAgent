import type { AppServerBackendKind, AppServerThreadEntry } from "@pwragent/shared/contracts/normalized-app-server";
import fc from "fast-check";
import { expect, it } from "vitest";
import { recordTranscriptAppend } from "../../../lib/transcript-append";
import { projectTranscriptAppend, type TranscriptProjection } from "../transcript-projection";
import { buildTranscriptRenderItems } from "../transcript-render-items";

const change = fc.record({
  op: fc.constantFrom("append", "append", "append", "append", "revise", "prepend", "reverse", "replace", "active"),
  turn: fc.integer({ min: 0, max: 4 }),
  status: fc.constantFrom(...["completed", "in_progress", "interrupted", undefined] as const),
  entries: fc.array(fc.constantFrom("user", "final", "commentary", "read", "edit", "browser", "reasoning", "review"), { minLength: 1, maxLength: 3 }),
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
      if (kind === "reasoning") return { ...base, type: "reasoning", summary: ["Considering"], content: [] };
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
    const input = { entries, backend, activeTurnId, now: 120_000 };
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
