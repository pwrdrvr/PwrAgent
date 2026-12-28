import { appendFile, mkdtemp, open, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import fc from "fast-check";
import { expect, it, vi } from "vitest";
import type { AppServerThreadEntry, AppServerThreadMessageEntry, AppServerThreadReviewEntry } from "@pwragent/shared/contracts/normalized-app-server";
import { pageNormalizedReplay } from "../app-server/thread-replay-pagination";
import { claudeCommandActivity, groupClaudeActivities } from "../claude/claude-activity";
import { ClaudeBackend } from "../claude/claude-backend";
import { ClaudeSessionStore } from "../claude/claude-session-store";
import { ClaudeTranscriptHistory } from "../claude/claude-transcript-history";

vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return { ...fs, open: vi.fn(fs.open) };
});

const realOpen = (await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")).open;
const id = "e4444444-4444-4444-8444-444444444444";

function row(index: number, revision = "saved", turnId = `turn-${index}`): AppServerThreadMessageEntry {
  return {
    id: `entry-${index}`, type: "message", role: "assistant", text: `history-probe-${index}-${revision}`,
    turn: { id: turnId },
  };
}

async function withStores<T>(test: (writer: ClaudeSessionStore, reader: ClaudeSessionStore, root: string) => Promise<T>) {
  const root = await mkdtemp(path.join(os.tmpdir(), "pwragent-claude-history-property-"));
  try {
    return await test(new ClaudeSessionStore(root), new ClaudeSessionStore(root), root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

it("replays task deltas across warm reads, TodoWrite replacements, rewind and undo", async () => {
  await withStores(async (writer, reader) => {
    const plan = {
      id: "plan:t1", type: "plan" as const, turn: { id: "t1" },
      claudeChecklist: { listId: "tasks", taskIds: ["1"] },
      steps: [{ step: "Original", status: "pending" as const }],
    };
    await writer.append(id, [plan]);
    const initial = (await reader.entries(id))[0];
    const done = { step: "Original", status: "completed" as const };
    await writer.appendChecklistDelta(id, { type: "pwragent_checklist_delta", id: plan.id, change: { ...done, taskId: "1" } });
    const history = await reader.transcript(id);
    expect(history.page({}, new Map())?.entries[0]).toMatchObject({ steps: [done] });
    expect(initial).toMatchObject({ steps: plan.steps });
    const todo = { id: plan.id, type: "plan" as const, turn: plan.turn, steps: [{ step: "Todo", status: "pending" as const }] };
    await writer.append(id, [todo]);
    expect((await reader.transcript(id)).entryById(plan.id)).toEqual(todo);
    expect(history.checklist("tasks")?.steps).toEqual([done]);
    const later = { ...plan, id: "plan:t2", turn: { id: "t2" } };
    await writer.append(id, [later]);
    await writer.appendChecklistDelta(id, { type: "pwragent_checklist_delta", id: later.id, change: { taskId: "1", deleted: true } });
    expect((await reader.transcript(id)).checklist("tasks")?.steps).toEqual([]);
    const rewind = await writer.truncate(id, later.id);
    expect((await reader.transcript(id)).checklist("tasks")?.steps).toEqual([done]);
    await writer.undoTruncation(id, rewind);
    expect((await reader.transcript(id)).checklist("tasks")?.steps).toEqual([]);
  });
});

it.each([
  { priorEntries: 32, newEntries: 1 },
  { priorEntries: 220, newEntries: 8 },
])("decodes only the revision and $newEntries new records after warming $priorEntries entries", async ({ priorEntries, newEntries }) => {
  await withStores(async (writer, reader) => {
    const old = Array.from({ length: priorEntries }, (_, index) => row(index));
    await writer.append(id, old);
    expect(await reader.entries(id)).toEqual(old);
    const newer = Array.from({ length: newEntries }, (_, index) => row(priorEntries + index));
    const revision = row(0, "changed");
    await writer.append(id, [revision, ...newer]);
    let decoded = 0;
    const parse = JSON.parse;
    const spy = vi.spyOn(JSON, "parse").mockImplementation((text, reviver) => {
      if (text.includes('"text":"history-probe-')) decoded++;
      return parse(text, reviver);
    });
    try {
      const expected = [revision, ...old.slice(1), ...newer];
      expect(await reader.entries(id)).toEqual(expected);
      expect(await reader.entries(id)).toEqual(expected);
      expect(decoded).toBe(newEntries + 1);
    } finally {
      spy.mockRestore();
    }
  });
});

it("includes appends committed before a second reader joins", async () => {
  await withStores(async (writer, reader, root) => {
    const first = row(0);
    await writer.append(id, [first]);
    const captured = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const mockedOpen = vi.mocked(open).mockClear().mockImplementationOnce(async (file, flags, mode) => {
      expect(file).toBe(path.join(root, `${id}.jsonl`));
      const handle = await realOpen(file, flags, mode);
      const stat = handle.stat.bind(handle);
      const readStat = async () => {
        const snapshot = await stat();
        captured.resolve();
        await release.promise;
        return snapshot;
      };
      vi.spyOn(handle, "stat").mockImplementationOnce(readStat as typeof handle.stat);
      return handle;
    });
    const firstRead = reader.entries(id);
    try {
      await Promise.race([captured.promise, firstRead.then(() => { throw new Error("The first read did not capture its file stat"); })]);
      const appended = [row(0, "revised"), row(1), row(2)];
      await writer.append(id, appended);
      const laterReads = Array.from({ length: 6 }, () => reader.entries(id));
      release.resolve();
      expect(await firstRead).toEqual([first]);
      for (const entries of await Promise.all(laterReads)) expect(entries).toEqual(appended);
      expect(mockedOpen).toHaveBeenCalledTimes(2);
      expect(await reader.entries(id)).toEqual(appended);
    } finally {
      release.resolve();
      await firstRead.catch(() => undefined);
      mockedOpen.mockReset();
    }
  });
});

it("matches a cold restart through append, revision, rewind, undo and a torn final line", async () => {
  await withStores(async (writer, reader, root) => {
    const first = row(0);
    const second = row(1);
    await writer.append(id, [first, second]);
    expect(await reader.entries(id)).toEqual([first, second]);
    const truncation = await writer.truncate(id, second.id);
    expect(await reader.entries(id)).toEqual([first]);
    await writer.undoTruncation(id, truncation);
    expect(await reader.entries(id)).toEqual([first, second]);

    const file = path.join(root, `${id}.jsonl`);
    const line = JSON.stringify(row(2));
    const split = Math.floor(line.length / 2);
    await appendFile(file, line.slice(0, split));
    expect(await reader.entries(id)).toEqual([first, second]);
    await appendFile(file, line.slice(split) + "\n");
    const update = row(0, "revised");
    await writer.append(id, [update], { turnId: "turn-0", status: "completed", startedAt: 1, completedAt: 2 });
    const expected = [{ ...update, createdAt: 2, turn: { id: "turn-0", status: "completed", startedAt: 1, completedAt: 2 } }, second, row(2)];
    expect(await reader.entries(id)).toEqual(expected);
    expect(await new ClaudeSessionStore(root).entries(id)).toEqual(expected);
  });
});

it("groups adjacent tool calls with work proportional to the number of details", () => {
  fc.assert(fc.property(fc.integer({ min: 20, max: 220 }), (count) => {
    let visits = 0;
    const entries: AppServerThreadEntry[] = Array.from({ length: count }, (_, index) => {
      const activity = claudeCommandActivity({ id: `command-${index}`, command: "git status", status: "completed" });
      const detail = activity.details[0]!;
      activity.details[0] = { ...detail, get command() { visits++; return detail.command; } };
      return { ...activity, turn: { id: "one-turn" } };
    });
    const [group] = groupClaudeActivities(entries);
    expect(group).toMatchObject({ id: "command-0", summary: `Ran ${count} commands` });
    expect(group?.type === "activity" && group.details.map((detail) => detail.id))
      .toEqual(Array.from({ length: count }, (_, index) => `command-${index}`));
    expect(visits).toBeLessThanOrEqual(6 * count);
  }));
});

const historyOperations = ["append", "revise", "finish", "rewind", "undo", "read"] as const;
type HistoryOperation = typeof historyOperations[number];

async function replayHistory(operations: readonly HistoryOperation[], limit: number, legacyUntimed: boolean) {
  return withStores(async (writer, reader, root) => {
    await writer.save({
      thread: { id, title: "Transcript fixture", titleSource: "explicit", source: "claude", linkedDirectories: [] },
      cwd: root,
    });
    const backend = new ClaudeBackend({
      store: reader, emit: async () => undefined, request: async () => undefined, cancelRequest: async () => undefined,
    });
    const otherObserver = new ClaudeBackend({
      store: new ClaudeSessionStore(root), emit: async () => undefined,
      request: async () => undefined, cancelRequest: async () => undefined,
    });
    let next = 1;
    const seed = row(0);
    if (legacyUntimed) delete seed.turn;
    await writer.append(id, [seed]);
    let truncation: string | undefined;

    async function observe() {
      const full = await backend.readThread(id);
      expect(full).toEqual(await otherObserver.readThread(id));
      const options = { limit, backend: "claude" as const, threadId: id };
      const expected = pageNormalizedReplay(full, options);
      const actual = await backend.readThread(id, options);
      expect(actual).toEqual(expected);
      const before = expected.pagination.previousCursor;
      if (before) {
        expect(await backend.readThread(id, { limit, before }))
          .toEqual(pageNormalizedReplay(full, { ...options, before }));
      }
      return { full, before };
    }

    try {
      let observed = await observe();
      expect(await backend.readThread(id, { limit: 0 })).toEqual(pageNormalizedReplay(observed.full, { limit: 0 }));
      for (const operation of operations) {
        const last = observed.full.entries.at(-1);
        let rewoundId: string | undefined;
        if (operation === "append") {
          // Include adjacent tool calls and a task whose turn interleaves
          // with subsequent turns.
          const index = next++;
          const turnId = `turn-${index}`;
          const calls = ["a", "b"].map((name) => ({
            ...claudeCommandActivity({ id: `tool-${index}-${name}`, command: "git status", status: "completed" }),
            turn: { id: turnId },
          }));
          await writer.append(id, [row(index), ...calls, row(next++, "follow-up", "turn-0")]);
          truncation = undefined;
        } else if (operation === "revise" && last?.type === "message") {
          await writer.append(id, [{ ...last, text: `${last.text} revised` }]);
          truncation = undefined;
        } else if (operation === "finish" && last?.turn?.id) {
          await writer.append(id, [], { turnId: last.turn.id, status: "completed", completedAt: next });
        } else if (operation === "rewind" && observed.full.entries.length > 1 && last) {
          truncation = await writer.truncate(id, last.id);
          rewoundId = last.id;
        } else if (operation === "undo" && truncation) {
          await writer.undoTruncation(id, truncation);
          truncation = undefined;
        }
        observed = await observe();
        if (rewoundId) expect(observed.full.entries.map((entry) => entry.id)).not.toContain(rewoundId);
      }
      // An independent store supplies the full, ungrouped order. A passive
      // window carries each tool as a locator rather than rendering a group.
      const expectedRows = await writer.entries(id);
      const input = { threadId: id, backend: "claude", items: limit + 1, bytes: 1024, signal: new AbortController().signal } as const;
      let part = await backend.readHistoryTail(input);
      let end = expectedRows.length;
      for (;;) {
        if (part.kind !== "page") throw new Error(part.reason);
        const start = Math.max(0, end - input.items);
        expect(part.entries.map(row => [row.id, row.turnId, row.type === "message" ? row.text : row.kind]))
          .toEqual(expectedRows.slice(start, end).map(row => [row.id, row.turn?.id ?? row.id, row.type === "message" ? row.text : row.type]));
        expect(Boolean(part.before)).toBe(start > 0);
        if (!part.before) break;
        end = start;
        part = await backend.readHistoryTail({ ...input, before: part.before });
      }
      return observed;
    } finally {
      await backend.close();
      await otherObserver.close();
    }
  });
}

it.each([
  { legacyUntimed: false, limit: 2 },
  { legacyUntimed: true, limit: 1 },
])("serves the same page as the full replay through re-observation and history changes (legacyUntimed=$legacyUntimed)", async ({ legacyUntimed, limit }) => {
  const { full, before } = await replayHistory(["append", "revise", "finish", "rewind", "undo"], limit, legacyUntimed);
  expect(before).toBeDefined();
  expect(full.entries.at(-1)).toMatchObject({
    id: "entry-2", text: "history-probe-2-follow-up revised", turn: { id: "turn-0", status: "completed" },
  });
});

const stressRuns = Number(process.env.MBT_RUNS ?? 0);
// Each generated sequence opens fresh disk-backed stores. Opt in locally with MBT_RUNS.
it.runIf(stressRuns > 0)("matches full replay across generated history changes", async () => {
  await fc.assert(fc.asyncProperty(
    fc.array(fc.constantFrom(...historyOperations), { minLength: 8, maxLength: 25 }),
    fc.integer({ min: 0, max: 4 }),
    fc.boolean(),
    async (operations, limit, legacyUntimed) => {
      await replayHistory(operations, limit, legacyUntimed);
    },
  ), { numRuns: stressRuns });
});

it("does no transcript work for metadata reads and imports only newly settled or retryable reviews", async () => {
  await withStores(async (writer, reader, root) => {
    await writer.save({
      thread: { id, title: "Transcript fixture", titleSource: "explicit", source: "claude", linkedDirectories: [] },
      cwd: root,
    });
    await writer.append(id, [{
      id: "review", type: "review", review: "Earlier findings.",
      turn: { id: "review-turn", status: "in_progress" },
    }, row(0)]);
    const backend = new ClaudeBackend({
      store: reader, emit: async () => undefined, request: async () => undefined, cancelRequest: async () => undefined,
    });
    const read = vi.spyOn(reader, "transcript");
    const importReviews = vi.fn<(entries: AppServerThreadReviewEntry[]) => readonly string[] | void>();
    try {
      expect((await backend.readThread(id, { includeTurns: false, limit: 0, importReviews })).threadStatus).toBe("idle");
      expect(read).not.toHaveBeenCalled();
      await backend.readThread(id, { limit: 1, importReviews });
      expect(importReviews).not.toHaveBeenCalled();
      await writer.append(id, [], { turnId: "review-turn", status: "completed" });
      importReviews.mockReturnValueOnce(["review"]);
      const page = await backend.readThread(id, { limit: 1, importReviews });
      expect(page.entries.map((entry) => entry.id)).toEqual(["entry-0"]);
      expect(importReviews).toHaveBeenCalledExactlyOnceWith([
        expect.objectContaining({ id: "review", turn: { id: "review-turn", status: "completed" } }),
      ]);
      await backend.readThread(id, { limit: 1, importReviews });
      await backend.readThread(id, { limit: 1, importReviews });
      expect(importReviews).toHaveBeenCalledTimes(2);
    } finally {
      await backend.close();
    }
  });
});

it("bounds a warm newest-page read independently of stored turns", () => {
  fc.assert(fc.property(fc.integer({ min: 500, max: 2_000 }), fc.integer({ min: 1, max: 10 }), (size, limit) => {
    const history = new ClaudeTranscriptHistory();
    let visits = 0;
    history.apply(Array.from({ length: size }, (_, index) => new Proxy(row(index), {
      get(target, property, receiver) {
        if (property === "turn") visits++;
        return Reflect.get(target, property, receiver);
      },
    })));
    visits = 0;
    const page = history.page({ limit }, new Map());
    expect(page?.entries.map((entry) => entry.id)).toEqual(Array.from({ length: limit }, (_, index) => row(size - limit + index).id));
    expect(page?.hasOlderEntries).toBe(true);
    expect(visits).toBeLessThanOrEqual(3 * limit + 4);
  }));
});

it("backfills createdAt from turn.completedAt only for a settled turn's untimed final assistant message", () => {
  fc.assert(fc.property(
    fc.array(
      fc.record({
        assistantCount: fc.integer({ min: 1, max: 4 }),
        explicitMask: fc.array(fc.boolean(), { minLength: 4, maxLength: 4 }),
        completedAt: fc.integer({ min: 10_000, max: 99_999 }),
        status: fc.constantFrom("completed" as const, "failed" as const, "cancelled" as const),
      }),
      { minLength: 1, maxLength: 5 },
    ),
    fc.boolean(),
    (turns, rewindLastTurn) => {
      const history = new ClaudeTranscriptHistory();
      const expectedById = new Map<string, number | undefined>();
      let lastTurnFirstId: string | undefined;

      turns.forEach((turnSpec, turnIndex) => {
        const turnId = `turn-${turnIndex}`;
        const lines: AppServerThreadEntry[] = [
          {
            type: "message", id: `user:${turnId}`, role: "user", text: "prompt",
            createdAt: turnIndex * 100 + 1, turn: { id: turnId, status: "in_progress" },
          },
        ];
        if (turnIndex === turns.length - 1) lastTurnFirstId = lines[0]!.id;
        for (let i = 0; i < turnSpec.assistantCount; i++) {
          const explicit = turnSpec.explicitMask[i] ? turnIndex * 100 + 10 + i : undefined;
          const entryId = `assistant:${turnId}:${i}`;
          lines.push({
            type: "message", id: entryId, role: "assistant", text: `reply ${i}`,
            ...(explicit !== undefined ? { createdAt: explicit } : {}),
            turn: { id: turnId, status: "in_progress" },
          });
          const isLast = i === turnSpec.assistantCount - 1;
          expectedById.set(entryId, explicit ?? (isLast ? turnSpec.completedAt : undefined));
        }
        history.apply([
          ...lines,
          {
            type: "pwragent_turn_end", turnId, status: turnSpec.status,
            startedAt: turnIndex * 100 + 1, completedAt: turnSpec.completedAt, createdAt: turnSpec.completedAt,
          },
        ]);
      });

      if (rewindLastTurn && turns.length > 1 && lastTurnFirstId) {
        history.apply([{ type: "pwragent_truncation", id: "trunc-1", beforeEntryId: lastTurnFirstId, createdAt: 100_000 }]);
      }

      const full = history.entries();
      const paged = history.page({ limit: turns.length }, new Map())?.entries;
      expect(paged).toEqual(full);
      for (const entry of full) {
        if (entry.type !== "message" || entry.role !== "assistant") continue;
        expect(entry.createdAt).toBe(expectedById.get(entry.id));
      }
    },
  ), { numRuns: 100 });
});

it("matches an independent replay oracle across appends, revisions, role/turn reassignments, turn ends, and truncations", () => {
  type Op =
    | { kind: "append"; idNum: number; role: "user" | "assistant"; turnId: string | undefined; createdAt: number | undefined; text: string }
    | { kind: "turnEnd"; turnId: string; status: "completed" | "failed" | "cancelled" | "in_progress"; completedAt: number | undefined }
    | { kind: "truncate"; idNum: number; beforeIdNum: number; undone: boolean };

  const opArb: fc.Arbitrary<Op> = fc.oneof(
    fc.record({
      kind: fc.constant("append" as const),
      idNum: fc.integer({ min: 0, max: 9 }),
      role: fc.constantFrom("user" as const, "assistant" as const),
      turnId: fc.constantFrom(undefined, "t0", "t1", "t2"),
      createdAt: fc.constantFrom(undefined, 100, 200, 300),
      text: fc.constantFrom("a", "b", "c"),
    }),
    fc.record({
      kind: fc.constant("turnEnd" as const),
      turnId: fc.constantFrom("t0", "t1", "t2"),
      status: fc.constantFrom("completed" as const, "failed" as const, "cancelled" as const, "in_progress" as const),
      completedAt: fc.constantFrom(undefined, 500, 900),
    }),
    fc.record({
      kind: fc.constant("truncate" as const),
      idNum: fc.integer({ min: 0, max: 5 }),
      beforeIdNum: fc.integer({ min: 0, max: 9 }),
      undone: fc.boolean(),
    }),
  );

  function oracleReplay(lines: readonly import("../claude/claude-transcript-history").ClaudeHistoryLine[]): AppServerThreadEntry[] {
    const undone = new Set<string>();
    for (const line of lines) {
      if (line.type === "pwragent_truncation_undo") undone.add(line.truncationId);
    }
    const rows: AppServerThreadEntry[] = [];
    const turnEnds = new Map<string, NonNullable<AppServerThreadEntry["turn"]>>();
    for (const line of lines) {
      if (line.type === "pwragent_truncation_undo" || line.type === "pwragent_checklist_delta") continue;
      if (line.type === "pwragent_turn_end") {
        turnEnds.set(line.turnId, {
          id: line.turnId,
          status: line.status,
          ...(line.completedAt !== undefined ? { completedAt: line.completedAt } : {}),
        });
        continue;
      }
      if (line.type === "pwragent_truncation") {
        if (undone.has(line.id)) continue;
        const cut = rows.findIndex((entry) => entry.id === line.beforeEntryId);
        if (cut >= 0) rows.splice(cut);
        continue;
      }
      const existing = rows.findIndex((entry) => entry.id === line.id);
      if (existing >= 0) rows[existing] = line;
      else rows.push(line);
    }
    const lastAssistantIdx = new Map<string, number>();
    rows.forEach((entry, index) => {
      if (entry.type === "message" && entry.role === "assistant" && entry.turn?.id) {
        lastAssistantIdx.set(entry.turn.id, index);
      }
    });
    return rows.map((entry, index) => {
      const turnId = entry.turn?.id;
      const turn = turnId ? turnEnds.get(turnId) : undefined;
      if (!turn) return entry;
      const backfill =
        entry.type === "message"
        && entry.role === "assistant"
        && entry.createdAt === undefined
        && typeof turn.completedAt === "number"
        && lastAssistantIdx.get(turnId!) === index
          ? turn.completedAt
          : undefined;
      return {
        ...entry,
        ...(backfill !== undefined ? { createdAt: backfill } : {}),
        turn: entry.turn?.error ? { ...turn, error: entry.turn.error } : turn,
      };
    });
  }

  fc.assert(
    fc.property(
      fc.array(opArb, { minLength: 1, maxLength: 32, size: "max" }),
      (ops) => {
        const lines: import("../claude/claude-transcript-history").ClaudeHistoryLine[] = [];
        ops.forEach((op, step) => {
          if (op.kind === "append") {
            lines.push({
              type: "message",
              id: `e-${op.idNum}`,
              role: op.role,
              text: `${op.text}-${step}`,
              ...(op.createdAt !== undefined ? { createdAt: op.createdAt } : {}),
              ...(op.turnId ? { turn: { id: op.turnId, status: "in_progress" as const } } : {}),
            });
          } else if (op.kind === "turnEnd") {
            lines.push({
              type: "pwragent_turn_end",
              turnId: op.turnId,
              status: op.status,
              ...(op.completedAt !== undefined ? { completedAt: op.completedAt } : {}),
              createdAt: 1_000 + step,
            });
          } else {
            const truncId = `trunc-${op.idNum}-${step}`;
            lines.push({
              type: "pwragent_truncation",
              id: truncId,
              beforeEntryId: `e-${op.beforeIdNum}`,
              createdAt: 1_000 + step,
            });
            if (op.undone) {
              lines.push({
                type: "pwragent_truncation_undo",
                truncationId: truncId,
                createdAt: 1_000 + step + 1,
              });
            }
          }
        });

        const history = new ClaudeTranscriptHistory();
        history.apply(lines);
        const expected = oracleReplay(lines);
        expect(history.entries()).toEqual(expected);
        for (const entry of expected) {
          expect(history.entryById(entry.id)).toEqual(entry);
        }
        expect(history.page({ limit: 50 }, new Map())?.entries).toEqual(expected);
      },
    ),
    { numRuns: 100 },
  );
});

it("keeps appends, same-turn assistant revisions, and tail pages linear across n, 2n, and 4n turns", () => {
  const applyVisits: number[] = [];
  const pageVisits: number[] = [];
  for (const size of [500, 1_000, 2_000]) {
    const history = new ClaudeTranscriptHistory();
    let visits = 0;
    const track = (entry: AppServerThreadMessageEntry): AppServerThreadMessageEntry =>
      new Proxy(entry, {
        get(target, property, receiver) {
          if (property === "turn") visits += 1;
          return Reflect.get(target, property, receiver);
        },
      });
    const initial = Array.from({ length: size }, (_, index) => track(row(index, "initial", `turn-${index}`)));
    history.apply(initial);
    // Revise the final assistant entry `size` times in the same turn: must not
    // trigger O(n) reindexTurns on any revision.
    for (let index = 0; index < size; index += 1) {
      history.apply([track(row(size - 1, `rev-${index}`, `turn-${size - 1}`))]);
    }
    applyVisits.push(visits);
    expect(visits).toBeLessThanOrEqual(size * 6);

    visits = 0;
    const page = history.page({ limit: 5 }, new Map());
    expect(page?.entries).toHaveLength(5);
    pageVisits.push(visits);
    expect(visits).toBeLessThanOrEqual(3 * 5 + 4);
  }
  expect(applyVisits[1]!).toBeLessThanOrEqual(applyVisits[0]! * 2.1);
  expect(applyVisits[2]!).toBeLessThanOrEqual(applyVisits[0]! * 4.1);
  expect(pageVisits[2]!).toBeLessThanOrEqual(3 * 5 + 4);
});
