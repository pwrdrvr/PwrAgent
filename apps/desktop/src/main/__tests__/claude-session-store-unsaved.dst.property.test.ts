import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import fc from "fast-check";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { AppServerThreadActivityEntry } from "@pwragent/shared/contracts/normalized-app-server";
import { ClaudeSessionStore } from "../claude/claude-session-store";
import { ClaudeTranscriptHistory } from "../claude/claude-transcript-history";
import { toTranscriptImageProtocolUrl } from "../transcript-images";
import { dstRunCount } from "./helpers/dst-kit";

/**
 * How much of each coming write lands before the disk is full, as a fraction.
 * Empty: it all lands. A slow disk reports a write some time after it landed.
 */
const disk = vi.hoisted(() => ({ cuts: [] as (number | undefined)[], slow: false, written: 0 }));

vi.mock("node:fs/promises", async (original) => {
  const real = await original<typeof import("node:fs/promises")>();
  return {
    ...real,
    appendFile: async (...args: Parameters<typeof real.appendFile>) => {
      const cut = disk.cuts.shift();
      disk.written += String(args[1]).length;
      if (cut === undefined) {
        await real.appendFile(...args);
        if (disk.slow) await new Promise((resolve) => setTimeout(resolve, 2));
        return;
      }
      const bytes = Buffer.from(String(args[1]));
      await real.appendFile(args[0], bytes.subarray(0, Math.floor(bytes.length * cut)), args[2]);
      throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
    },
  };
});

const threadId = "33333333-3333-4333-8333-333333333333";
let root: string;
beforeAll(async () => { root = await mkdtemp(path.join(os.tmpdir(), "pwragent-claude-store-dst-")); });
afterAll(async () => { await rm(root, { recursive: true, force: true }); });
afterEach(() => { disk.cuts = []; });

/**
 * Writes at once, with a read beside or after them. `quit` saves what is held
 * and opens a new store; `crash` opens one without saving.
 */
type Step =
  | { kind: "write"; rows: number[]; cuts: (number | undefined)[]; read: "during" | "after" | "none"; slow?: boolean }
  | { kind: "quit" | "crash" };

const cut = fc.option(fc.constantFrom(0, 0.3, 0.7, 0.99), { nil: undefined });
const steps: fc.Arbitrary<Step[]> = fc.array(fc.oneof(
  { weight: 5, arbitrary: fc.record({
    kind: fc.constant("write" as const),
    rows: fc.uniqueArray(fc.nat(3), { minLength: 1, maxLength: 3 }),
    cuts: fc.array(cut, { maxLength: 4 }),
    read: fc.constantFrom("during", "after", "none"),
    slow: fc.boolean(),
  }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constantFrom("quit", "crash") }) },
), { minLength: 2, maxLength: 12, size: "max" });

function row(id: number, revision: number): AppServerThreadActivityEntry {
  return { type: "activity", id: `row-${id}`, summary: `revision ${revision}`, status: "completed", details: [], turn: { id: "turn-1" } };
}

async function replay(run: Step[]): Promise<void> {
  disk.cuts = [];
  let store = new ClaudeSessionStore(root);
  await store.delete(threadId);
  const shown = new Map<string, string>();
  let revision = 0;
  const check = async (label: string) => {
    const entries = await store.entries(threadId);
    expect(Object.fromEntries(entries.map((entry) => [entry.id, (entry as AppServerThreadActivityEntry).summary])), label)
      .toEqual(Object.fromEntries(shown));
  };
  for (const [index, step] of run.entries()) {
    if (step.kind !== "write") {
      disk.cuts = [];
      // Space is back when the app quits, so nothing the operator saw is lost.
      if (step.kind === "quit") expect(await store.saveAllUnsaved()).toEqual([]);
      store = new ClaudeSessionStore(root);
      if (step.kind === "crash") {
        // Rows never saved are gone. Nothing written from here on may be.
        shown.clear();
        for (const entry of await store.entries(threadId)) shown.set(entry.id, (entry as AppServerThreadActivityEntry).summary);
      }
      await check(`${index}: ${step.kind}`);
      continue;
    }
    disk.cuts = [...step.cuts];
    disk.slow = step.slow === true;
    const reading = step.read === "during" ? new Promise((resolve) => setTimeout(resolve, 1)).then(() => store.entries(threadId)) : undefined;
    await Promise.all(step.rows.map(async (id) => {
      const entry = row(id, ++revision);
      shown.set(entry.id, entry.summary);
      // What the backend does with a row whose write fails.
      await store.append(threadId, [entry]).catch(() => store.holdUnsaved(threadId, [entry]));
    }));
    await reading;
    if (step.read === "after") await check(`${index}: write`);
  }
  await check("at the end");
  disk.cuts = [];
  expect(await store.saveAllUnsaved()).toEqual([]);
  store = new ClaudeSessionStore(root);
  await check("reopened");
}

describe("Claude history written while the disk is full", () => {
  it("keeps a row saved beside one whose write was cut off", () => replay([
    { kind: "write", rows: [0, 1], cuts: [0.3], read: "none" },
  ]));

  it("keeps the first row saved after a crash that cut one off", () => replay([
    { kind: "write", rows: [0], cuts: [0.3], read: "none" }, { kind: "crash" },
    { kind: "write", rows: [1], cuts: [], read: "after" },
  ]));

  it("does not show a held row again after a newer one was saved", () => replay([
    { kind: "write", rows: [3], cuts: [], read: "none" },
    { kind: "write", rows: [0], cuts: [0], read: "after" },
    { kind: "write", rows: [2], cuts: [0], read: "none" },
    { kind: "write", rows: [0, 2], cuts: [0], read: "after" },
  ]));

  it("tries and shows each row once, however many are already waiting for space", async () => {
    const store = new ClaudeSessionStore(root);
    await store.delete(threadId);
    const rows = 40;
    disk.cuts = Array.from({ length: rows }, () => 0);
    disk.written = 0;
    const apply = vi.spyOn(ClaudeTranscriptHistory.prototype, "apply");
    for (let id = 0; id < rows; id++) {
      const entry = row(id, id);
      await store.append(threadId, [entry]).catch(() => store.holdUnsaved(threadId, [entry]));
      await store.entries(threadId);
    }
    expect(apply.mock.calls.reduce((total, [lines]) => total + lines.length, 0)).toBe(rows);
    expect(disk.written).toBeLessThan(rows * (JSON.stringify(row(rows, rows)).length + 1));
    apply.mockRestore();
  });

  it("saves again after an unsaved row's image is gone", async () => {
    const store = new ClaudeSessionStore(root);
    await store.delete(threadId);
    // A fork's row can name an image in a source thread deleted since.
    const gone = path.join(root, "images", "44444444-4444-4444-8444-444444444444", `${"a".repeat(64)}.png`);
    const url = toTranscriptImageProtocolUrl(pathToFileURL(gone).toString());
    const entry: AppServerThreadActivityEntry = { ...row(0, 1), details: [{ id: "image", kind: "read", label: "Read", images: [{ type: "image", url }] }] };
    await expect(store.append(threadId, [entry])).rejects.toMatchObject({ code: "ENOENT" });
    store.holdUnsaved(threadId, [entry]);

    await store.append(threadId, [row(1, 2)]);

    expect((await new ClaudeSessionStore(root).entries(threadId)).map(({ id }) => id)).toEqual(["row-0", "row-1"]);
  });

  it("shows the latest revision of every row, now and after a restart", async () => {
    await fc.assert(fc.asyncProperty(steps, replay), { numRuns: dstRunCount(10) });
  });
});
