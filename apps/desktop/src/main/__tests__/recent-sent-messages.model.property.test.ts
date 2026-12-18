import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ComposerDraftSnapshotRecord } from "@pwragent/shared/contracts/composer-drafts";
import {
  listSentComposerDrafts,
  recordComposerDraftHistory,
} from "../composer-drafts/composer-draft-service";
import type { StateDb } from "../state/state-db";
import {
  recentFromSentDrafts,
  RECENT_SENT_MESSAGES_LIMIT,
  recentSentDraftsRequest,
  threadKey,
} from "../../renderer/src/features/composer/recent-sent-messages";
import { openInMemoryStateDb } from "./sqlite-test-utils";

/**
 * Model test for the / picker's Recent tab, through the real layers: the
 * composer journals each send into the real recovery store, the Recent
 * read goes through the real IPC service, and the renderer's real mapping
 * turns the rows into the tab. The oracle keeps its own copy of the
 * journal (one row per scope, text and status; the cap sweep keeps the
 * newest rows) and its own rule for the tab: every retained message sent
 * in the composer's project, each text once at its newest send, newest
 * first, at most 50. A message from a thread the sidebar has not loaded is
 * left out, except from the composer's own thread.
 */

const active = vi.hoisted(() => ({ db: undefined as StateDb | undefined }));
vi.mock("../state/app-state", () => ({
  getAppStateDb: () => {
    if (!active.db) throw new Error("App state not initialized.");
    return active.db;
  },
}));

afterEach(() => {
  active.db?.close();
  active.db = undefined;
});

const PROJECTS = { A: "/src/app-a", B: "/src/app-b" } as const;
type Source = "a1" | "a2" | "b1" | "x1" | "launchA" | "launchB";
/** Threads the sidebar has loaded; x1 (project A) is not. */
const LOADED: Record<string, string> = { a1: PROJECTS.A, a2: PROJECTS.A, b1: PROJECTS.B };
const THREAD_PROJECT: Record<string, string> = { ...LOADED, x1: PROJECTS.A };
type Viewer = { label: string; project: string; ownThread?: string };
const VIEWERS: Viewer[] = [
  { label: "thread a1", project: PROJECTS.A, ownThread: "a1" },
  { label: "thread x1 (row not loaded)", project: PROJECTS.A, ownThread: "x1" },
  { label: "launchpad A", project: PROJECTS.A },
  { label: "thread b1", project: PROJECTS.B, ownThread: "b1" },
];

type Command =
  | { kind: "send"; from: Source; text: number }
  | { kind: "burst"; from: Source; count: number }
  | { kind: "abandon"; from: Source; text: number }
  | { kind: "sweep" }
  | { kind: "read"; viewer: number };

const TEXTS = ["Run the tests", "  Run the tests ", "Rebase on main", "Ship it", "Fix the flaky spec"];
// Abandoned drafts: none is a prefix of another, so the journal keeps each.
const ABANDONED = ["Draft alpha", "Draft beta", "Draft gamma"];
const source = fc.constantFrom<Source>("a1", "a2", "b1", "x1", "launchA", "launchB");
const command: fc.Arbitrary<Command> = fc.oneof(
  { weight: 6, arbitrary: fc.record({ kind: fc.constant("send" as const), from: source, text: fc.nat({ max: TEXTS.length - 1 }) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("burst" as const), from: source, count: fc.integer({ min: 20, max: 160 }) }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("abandon" as const), from: source, text: fc.nat({ max: ABANDONED.length - 1 }) }) },
  { weight: 1, arbitrary: fc.constant({ kind: "sweep" as const }) },
  { weight: 3, arbitrary: fc.record({ kind: fc.constant("read" as const), viewer: fc.nat({ max: VIEWERS.length - 1 }) }) },
);

function scope(from: Source) {
  if (from === "launchA" || from === "launchB") {
    const directoryKey = `directory:${from === "launchA" ? PROJECTS.A : PROJECTS.B}`;
    return { scopeKey: `launchpad:${directoryKey}`, scopeKind: "launchpad" as const, directoryKey };
  }
  return { scopeKey: `thread:codex:${from}`, scopeKind: "thread" as const, backend: "codex" as const, threadId: from };
}

function record(from: Source, text: string, status: "sent" | "abandoned", at: number): ComposerDraftSnapshotRecord {
  return {
    ...scope(from),
    text,
    skillTokens: [],
    imageAttachments: [],
    status,
    createdAt: at,
    updatedAt: at,
    contentHash: `h:${text}`,
    charCount: text.length,
  };
}

/** The journal as the oracle sees it: one row per scope, text and status. */
type ModelRow = { id: number; from: Source; text: string; status: "sent" | "abandoned"; at: number };
const JOURNAL_CAP = 300;

async function replay(commands: Command[]): Promise<void> {
  active.db = openInMemoryStateDb();
  const db = active.db;
  const rows = new Map<string, ModelRow>();
  let nextId = 1;
  let clock = 1_000;

  const journal = (from: Source, text: string, status: "sent" | "abandoned") => {
    const at = clock++;
    recordComposerDraftHistory({ draft: record(from, text, status, at) });
    const key = `${scope(from).scopeKey}\u0000${text}\u0000${status}`;
    const row = rows.get(key);
    if (row) row.at = at;
    else rows.set(key, { id: nextId++, from, text, status, at });
  };

  const expected = (viewer: Viewer) => {
    const newest = new Map<string, number>();
    for (const row of rows.values()) {
      if (row.status !== "sent") continue;
      const project = row.from === "launchA" ? PROJECTS.A
        : row.from === "launchB" ? PROJECTS.B
        : row.from === viewer.ownThread || LOADED[row.from] ? THREAD_PROJECT[row.from]
        : undefined;
      if (project !== viewer.project) continue;
      const body = row.text.trim();
      newest.set(body, Math.max(newest.get(body) ?? 0, row.at));
    }
    return [...newest.entries()]
      .sort(([leftBody, left], [rightBody, right]) => right - left || leftBody.localeCompare(rightBody))
      .slice(0, RECENT_SENT_MESSAGES_LIMIT)
      .map(([body]) => body);
  };

  const actual = (viewer: Viewer) => {
    const threads = new Map<string, string>();
    for (const [id, project] of Object.entries(LOADED)) threads.set(threadKey("codex", id)!, project);
    const { drafts } = listSentComposerDrafts(recentSentDraftsRequest({
      threads: Object.entries(LOADED).map(([threadId, projectPath]) => ({ backend: "codex", threadId, projectPath })),
      ...(viewer.ownThread ? { ownThread: { backend: "codex", threadId: viewer.ownThread } } : {}),
      projectPath: viewer.project,
    }));
    return recentFromSentDrafts({
      drafts,
      threads,
      ownThreadKey: viewer.ownThread ? threadKey("codex", viewer.ownThread) : undefined,
      projectPath: viewer.project,
    }).map((message) => message.body);
  };

  for (const [step, cmd] of commands.entries()) {
    if (cmd.kind === "send") {
      journal(cmd.from, TEXTS[cmd.text]!, "sent");
    } else if (cmd.kind === "burst") {
      for (let index = 0; index < cmd.count; index += 1) journal(cmd.from, `Burst ${step}.${index}`, "sent");
    } else if (cmd.kind === "abandon") {
      journal(cmd.from, ABANDONED[cmd.text]!, "abandoned");
    } else if (cmd.kind === "sweep") {
      db.cleanupExpired(clock);
      // The sweep keeps the newest rows of every status.
      const kept = [...rows.entries()]
        .sort(([, left], [, right]) => right.at - left.at || right.id - left.id)
        .slice(0, JOURNAL_CAP);
      rows.clear();
      for (const [key, row] of kept) rows.set(key, row);
    } else {
      const viewer = VIEWERS[cmd.viewer]!;
      expect({ step, viewer: viewer.label, recent: actual(viewer) })
        .toEqual({ step, viewer: viewer.label, recent: expected(viewer) });
    }
  }
}

describe("the / picker's Recent tab model", () => {
  // Found by the model: main returned the newest 200 sends of every project
  // and the renderer filtered afterwards, so a busy project's sends pushed a
  // quiet project's message out of its own list while the journal still
  // held it and the tab had room.
  it("keeps a project's message when other projects sent more since", () => replay([
    { kind: "send", from: "a1", text: 2 },
    { kind: "burst", from: "b1", count: 160 },
    { kind: "burst", from: "launchB", count: 60 },
    { kind: "read", viewer: 0 },
    { kind: "read", viewer: 2 },
  ]));

  it("lists what a composer's project sent, through the real journal, service and mapping", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(command, { minLength: 4, maxLength: 30, size: "max" }), replay),
      { numRuns: 5 },
    );
  });
});
