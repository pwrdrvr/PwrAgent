import fc from "fast-check";
import { expect, it } from "vitest";
import type { AppServerThreadEntry, AppServerThreadOutputFile } from "@pwragent/shared/contracts/normalized-app-server";
import { recordTranscriptAppend } from "../../../lib/transcript-append";
import { appendTranscriptHistoryPage, combineTranscriptEntries, createTranscriptHistoryIndex, prependTranscriptHistoryPage } from "../../../lib/segmented-transcript";
import { createThreadOutputFilesCollector } from "../thread-artifacts-collector";
import { buildTranscriptRenderItems } from "../transcript-render-items";

it("replaying calls preserves one file per owner and URI in each turn and in Details", () => {
  const call = fc.record({ server: fc.constantFrom("alpha", "beta"), environmentId: fc.constantFrom("home", "remote"), number: fc.integer({ min: 0, max: 4 }),
    turn: fc.constantFrom("first", "second"), deliveries: fc.integer({ min: 1, max: 3 }) });
  fc.assert(fc.property(fc.array(call, { minLength: 1, maxLength: 20 }), (calls) => {
    const replay = calls.map(({ server, environmentId, number, turn, deliveries }, id) => {
      const name = `report-${number}.txt`;
      const file = { kind: "resource" as const, server, environmentId, uri: `reports:${number}`, name };
      const entry: AppServerThreadEntry = { type: "activity", id: String(id), summary: "Report", turn: { id: turn, status: "completed" },
        details: [{ id: String(id), kind: "command", label: "Report", status: "completed", outputFiles: [file] }] };
      return { entry, turn, deliveries, key: `${server}/${environmentId}/${name}` };
    });
    const collector = createThreadOutputFilesCollector();
    const names = (files: AppServerThreadOutputFile[]) => files.map((file) =>
      file.kind === "resource" ? `${file.server}/${file.environmentId}/${file.name}` : file.name);
    // Fork and restore a replay that shares its final call with the original.
    for (const snapshot of [replay, replay.slice(1), replay]) {
      const expected = new Set<string>();
      const byTurn = new Map<string, Set<string>>();
      const entries: AppServerThreadEntry[] = [];
      for (const { entry, turn, deliveries, key } of snapshot) {
        for (let i = 0; i < deliveries; i++) entries.push(entry);
        expected.add(key);
        const files = byTurn.get(turn) ?? new Set<string>();
        files.add(key);
        byTurn.set(turn, files);
      }
      expect(names(collector.collect({ entries }))).toEqual([...expected]);
      const items = buildTranscriptRenderItems({ entries, backend: "codex" });
      const cards = items.filter((item) => item.type === "turnArtifacts");
      expect(cards).toHaveLength(byTurn.size);
      for (const card of cards) expect(names(card.outputFiles ?? [])).toEqual([...byTurn.get(card.turnId)!]);
    }
  }));
});

it("does not revisit historical output files on streaming updates", () => {
  let reads = 0;
  const files = [{ kind: "resource" as const, server: "alpha", uri: "reports:1", name: "report" }];
  const entries: AppServerThreadEntry[] = Array.from({ length: 128 }, (_, i) => ({
    type: "activity", id: String(i), summary: "Report", turn: { id: String(i) },
    details: [{ id: String(i), kind: "command", label: "Report", status: "completed", get outputFiles() { reads++; return files; } }],
  }));
  const index = createTranscriptHistoryIndex();
  const history = prependTranscriptHistoryPage({ history: undefined, index, tailEntries: [], page: {
    backend: "claude", threadId: "t", fetchedAt: 1, replay: {
      entries, messages: [], pagination: { supportsPagination: true, hasPreviousPage: false },
    },
  } });
  const collector = createThreadOutputFilesCollector();
  const initial = collector.collect({ entries: combineTranscriptEntries(history, index, []) });
  expect(initial).toEqual(files);
  reads = 0;
  for (let delta = 0; delta < 8; delta++) {
    const result = collector.collect({ entries: combineTranscriptEntries(history, index, [
      { type: "message", id: "answer", role: "assistant", text: String(delta) },
    ]) });
    expect(result).toBe(initial);
  }
  expect(reads).toBe(0);
});

it.each([64, 128, 256])("reuses the producer's common prefix across plain streaming snapshots (%i rows)", (size) => {
  let visits = 0;
  const base: AppServerThreadEntry[] = Array.from({ length: size }, (_, i) => ({
    type: "message", id: String(i), role: "assistant", text: String(i),
  }));
  const collector = createThreadOutputFilesCollector();
  for (let delta = 0; delta < 8; delta++) {
    const tail: AppServerThreadEntry = { type: "message", id: "live", role: "assistant", text: String(delta) };
    const snapshot = recordTranscriptAppend(base, new Proxy([...base, tail], {
      get: (target, key, receiver) => {
        if (typeof key === "string" && /^\d+$/.test(key) && Number(key) < size - 32) visits++;
        return Reflect.get(target, key, receiver);
      },
    }));
    collector.collect({ entries: snapshot });
    if (!delta) visits = 0;
  }
  expect(visits).toBe(0);
});

it.each([64, 128, 256])("does not reread settled files when new calls return the same resource (%i calls)", (size) => {
  let reads = 0;
  const file = { kind: "resource" as const, server: "alpha", uri: "reports:1", name: "report" };
  const entry = (id: number, output = file): AppServerThreadEntry => ({ type: "activity", id: String(id), summary: "Report",
    details: [{ id: String(id), kind: "command", label: "Report", status: "completed", outputFiles: [output] }] });
  const index = createTranscriptHistoryIndex();
  let history = prependTranscriptHistoryPage({ history: undefined, index, tailEntries: [], page: {
    backend: "claude", threadId: "t", fetchedAt: 1, replay: { messages: [],
      entries: Array.from({ length: size }, (_, i) => entry(i, { ...file, get uri() { reads++; return file.uri; } })),
      pagination: { supportsPagination: true, hasPreviousPage: false },
    },
  } });
  const collector = createThreadOutputFilesCollector();
  expect(collector.collect({ entries: combineTranscriptEntries(history, index, []) })).toEqual([file]);
  reads = 0;
  for (let i = 0; i < 8; i++) {
    const next = entry(size + i);
    expect(collector.collect({ entries: combineTranscriptEntries(history, index, [next]) })).toEqual([file]);
    history = appendTranscriptHistoryPage({ history, index, tailEntries: [], page: {
      backend: "claude", threadId: "t", fetchedAt: i + 2, replay: { messages: [], entries: [next], pagination: history.pagination },
    } });
  }
  expect(reads).toBe(0);
});

it.each([32, 64, 128])("keeps settled file identities across streaming projections of %i returned files", (count) => {
  let reads = 0;
  const files = Array.from({ length: count }, (_, i) => ({
    kind: "resource" as const, server: "reports", name: String(i), get uri() { reads++; return `reports:${i}`; },
  }));
  const row: AppServerThreadEntry = {
    id: "export", type: "activity", summary: "Export", turn: { id: "prior", status: "completed" },
    details: [{ id: "export", kind: "command", label: "Export", status: "completed", outputFiles: files.slice(0, count / 2) }],
  };
  const second: AppServerThreadEntry = { ...row, id: "more",
    details: [{ ...row.details[0]!, id: "more", outputFiles: files.slice(count / 2) }],
  };
  const collector = createThreadOutputFilesCollector();
  let firstFiles: AppServerThreadOutputFile[] | undefined;
  for (let step = 0; step < 8; step++) {
    const entries: AppServerThreadEntry[] = [
      row, second, { id: "reply", type: "message", role: "assistant", text: String(step), turn: { id: "now" } },
    ];
    const items = buildTranscriptRenderItems({ entries, backend: "codex", activeTurnId: "now" });
    const shown = items.find((item) => item.type === "turnArtifacts")?.outputFiles;
    expect(shown).toHaveLength(count);
    firstFiles ??= shown;
    expect(shown).toBe(firstFiles);
    expect(collector.collect({ entries })).toHaveLength(count);
  }
  expect(reads).toBeLessThanOrEqual(count);
});

it.each([32, 64, 128])("reads each resource identity once across %i late additions to a displayed call", (count) => {
  let reads = 0;
  const collector = createThreadOutputFilesCollector();
  const files: AppServerThreadOutputFile[] = [];
  for (let i = 0; i < count; i++) {
    files.push({ kind: "resource", server: "reports", name: String(i), get uri() { reads++; return `reports:${i}`; } });
    const entries: AppServerThreadEntry[] = [{ id: "export", type: "activity", summary: "Export", turn: { id: "turn", status: "completed" },
      details: [{ id: "export", kind: "command", label: "Export", status: "completed", outputFiles: files.slice() }],
    }];
    const items = buildTranscriptRenderItems({ entries, backend: "codex" });
    expect(items.find((item) => item.type === "turnArtifacts")?.outputFiles).toHaveLength(i + 1);
    expect(collector.collect({ entries })).toHaveLength(i + 1);
  }
  expect(reads).toBeLessThanOrEqual(count);
});
