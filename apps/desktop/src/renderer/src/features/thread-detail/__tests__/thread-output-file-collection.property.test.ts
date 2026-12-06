import fc from "fast-check";
import { expect, it } from "vitest";
import type { AppServerThreadEntry, AppServerThreadOutputFile } from "@pwragent/shared/contracts/normalized-app-server";
import { recordTranscriptAppend } from "../../../lib/transcript-append";
import { appendTranscriptHistoryPage, combineTranscriptEntries, createTranscriptHistoryIndex, prependTranscriptHistoryPage } from "../../../lib/segmented-transcript";
import { createThreadOutputFilesCollector } from "../thread-artifacts-collector";
import { collectTurnOutputFiles } from "../thread-output-files";

it("replaying calls preserves one file per owner and URI in each turn and in Details", () => {
  const call = fc.record({ server: fc.constantFrom("alpha", "beta"), number: fc.integer({ min: 0, max: 4 }),
    turn: fc.constantFrom("first", "second"), deliveries: fc.integer({ min: 1, max: 3 }) });
  fc.assert(fc.property(fc.array(call, { minLength: 1, maxLength: 20 }), (calls) => {
    const entries: AppServerThreadEntry[] = [];
    const expected = new Set<string>();
    const expectedByTurn = new Map<string, Set<string>>();
    for (const [id, { server, number, turn, deliveries }] of calls.entries()) {
      const name = `report-${number}.txt`;
      const file = { kind: "resource" as const, server, uri: `reports:${number}`, name };
      const entry: AppServerThreadEntry = { type: "activity", id: String(id), summary: "Report", turn: { id: turn },
        details: [{ id: String(id), kind: "command", label: "Report", status: "completed", outputFiles: [file] }] };
      for (let replay = 0; replay < deliveries; replay++) entries.push(entry);
      const key = `${server}/${name}`;
      expected.add(key);
      let turnFiles = expectedByTurn.get(turn);
      if (!turnFiles) expectedByTurn.set(turn, turnFiles = new Set());
      turnFiles.add(key);
    }
    const names = (files: Iterable<AppServerThreadOutputFile>) => Array.from(files, (file) =>
      file.kind === "resource" ? `${file.server}/${file.name}` : file.name);
    expect(names(createThreadOutputFilesCollector().collect({ entries }))).toEqual([...expected]);
    const byTurn = collectTurnOutputFiles(entries);
    for (const [turn, expectedFiles] of expectedByTurn) {
      expect(names(byTurn.get(turn)!.values())).toEqual([...expectedFiles]);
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
