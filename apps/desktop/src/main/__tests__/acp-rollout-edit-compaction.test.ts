import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AcpBackendId } from "@pwragent/shared/contracts/normalized-app-server";
import {
  ACP_DIFF_WINDOW_START_LINE_META_KEY,
  compactAcpWholeFileDiffContent,
} from "../acp/acp-file-diff-window";
import { readAcpFileEdit } from "../acp/acp-file-edit";
import { ACP_ROLLOUT_READ_CHUNK_BYTES, AcpRolloutStore } from "../acp/acp-rollout-store";
import {
  AcpSessionReplayNormalizer,
  acpSessionReplayNormalizerOptions,
} from "../acp/acp-session-normalizer";

// Antigravity's edit_file sends the whole file before and after every edit, so
// each stored edit held two copies of the file: a 92 MB rollout for one
// session, most of it read and parsed again on every cold open. Only the
// changed lines and three lines of context reach the transcript, so the store
// keeps that window and the line it starts on.

const filePath = "/work/src/app.ts";
const backendId = "acp:antigravity" as AcpBackendId;
const antigravityOptions = { wholeFileDiffContent: true, antigravity: true };
const geminiOptions = { wholeFileDiffContent: true };

function editUpdate(oldText: string | null, newText: string, id = "call-1"): Record<string, unknown> {
  return {
    sessionUpdate: "tool_call_update",
    toolCallId: id,
    name: "edit_file",
    status: "completed",
    kind: "edit",
    title: "app.ts",
    locations: [{ path: filePath }],
    rawInput: { Path: filePath },
    content: [{ type: "diff", path: filePath, oldText, newText }],
  };
}

function compacted(update: Record<string, unknown>): Record<string, unknown> {
  const content = compactAcpWholeFileDiffContent(update.content);
  return content ? { ...update, content } : update;
}

function numberedFile(lines: number, changedLine?: number): string {
  let text = "";
  for (let line = 1; line <= lines; line += 1) {
    text += line === changedLine ? `changed line ${line}\n` : `const value${line} = ${line};\n`;
  }
  return text;
}

describe("whole-file edit compaction", () => {
  const line = fc.constantFrom("a", "b", "c", "", "  x y", "é😀");
  const lines = (maxLength: number) => fc.array(line, { maxLength, size: "max" });

  it("draws the same diff from the stored window as from the whole files", () => {
    fc.assert(
      fc.property(
        lines(24),
        lines(6),
        lines(6),
        lines(24),
        fc.boolean(),
        fc.boolean(),
        fc.constantFrom("\n", "\r\n"),
        (shared, removed, added, after, oldEndsInNewline, newEndsInNewline, eol) => {
          const text = (middle: string[], endsInNewline: boolean) => {
            const all = [...shared, ...middle, ...after];
            return all.length === 0 ? "" : all.join(eol) + (endsInNewline ? eol : "");
          };
          const update = editUpdate(text(removed, oldEndsInNewline), text(added, newEndsInNewline));
          for (const options of [antigravityOptions, geminiOptions]) {
            expect(readAcpFileEdit(compacted(update), options)).toEqual(readAcpFileEdit(update, options));
          }
        },
      ),
    );
  });

  it.each([
    ["an append at the end", numberedFile(40), `${numberedFile(40)}const tail = 1;\n`],
    ["an edit in the middle", numberedFile(40), numberedFile(40, 20)],
    ["the last line losing its newline", numberedFile(40), numberedFile(40).slice(0, -1)],
    ["an unchanged file", numberedFile(40), numberedFile(40)],
    ["CRLF line endings", numberedFile(40).replaceAll("\n", "\r\n"), numberedFile(40, 20).replaceAll("\n", "\r\n")],
  ])("keeps the diff for %s", (_name, oldText, newText) => {
    const update = editUpdate(oldText, newText);
    expect(readAcpFileEdit(compacted(update), antigravityOptions)).toEqual(
      readAcpFileEdit(update, antigravityOptions),
    );
  });

  it("cuts an edit in a long file to its window and records where it starts", () => {
    const content = compactAcpWholeFileDiffContent(
      editUpdate(numberedFile(1_000), numberedFile(1_000, 500)).content,
    );
    expect(content).toEqual([{
      type: "diff",
      path: filePath,
      oldText: numberedFile(503).split("\n").slice(496, 503).join("\n") + "\n",
      newText: numberedFile(503, 500).split("\n").slice(496, 503).join("\n") + "\n",
      _meta: { [ACP_DIFF_WINDOW_START_LINE_META_KEY]: 497 },
    }]);
  });

  it("leaves new files, short files, and positioned replacements alone", () => {
    expect(compactAcpWholeFileDiffContent(editUpdate(null, numberedFile(100)).content)).toBeUndefined();
    expect(compactAcpWholeFileDiffContent(editUpdate(numberedFile(7), numberedFile(7, 4)).content)).toBeUndefined();
    expect(compactAcpWholeFileDiffContent([{
      type: "diff",
      path: filePath,
      oldText: numberedFile(100),
      newText: numberedFile(100, 50),
      _meta: { details: [] },
    }])).toBeUndefined();
  });
});

describe("AcpRolloutStore edit storage", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pwragent-acp-edit-compaction-"));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  function rolloutPath(sessionId: string): string {
    return path.join(tempDir, "acp_antigravity", sessionId, "rollout.jsonl");
  }

  function writeLegacyRollout(sessionId: string, lines: string[]): void {
    fs.mkdirSync(path.dirname(rolloutPath(sessionId)), { recursive: true });
    fs.writeFileSync(rolloutPath(sessionId), lines.join(""));
  }

  function legacyLine(update: Record<string, unknown>, receivedAt = 1_000): string {
    return `${JSON.stringify({ type: "update", receivedAt, update })}\n`;
  }

  it("stores the same bytes for a one-line edit whatever the file's size", () => {
    const store = new AcpRolloutStore(tempDir);
    const sizes = [2_000, 4_000, 8_000].map((lines, index) => {
      const sessionId = `size-${lines}`;
      store.appendUpdate({
        backendId,
        sessionId,
        receivedAt: 1_000 + index,
        update: editUpdate(numberedFile(lines), numberedFile(lines, lines / 2)),
      });
      return fs.statSync(rolloutPath(sessionId)).size;
    });
    // Whole files stored 2 × 60–130 KB here; the window is under 1 KB.
    expect(Math.max(...sizes)).toBeLessThan(1_024);
    expect(Math.max(...sizes) - Math.min(...sizes)).toBeLessThan(16);
  });

  it("replays a rollout written with whole files as the provider's frames would", () => {
    const updates = [
      editUpdate(numberedFile(3_000), numberedFile(3_000, 1_500), "call-1"),
      editUpdate(numberedFile(3_000, 1_500), `${numberedFile(3_000, 1_500)}const tail = 1;\n`, "call-2"),
    ];
    writeLegacyRollout("legacy", updates.map((update, index) => legacyLine(update, 1_000 + index)));
    const store = new AcpRolloutStore(tempDir);

    const oracle = new AcpSessionReplayNormalizer(acpSessionReplayNormalizerOptions(backendId));
    updates.forEach((update, index) => oracle.apply({ sessionId: "legacy", receivedAt: 1_000 + index, update }));
    expect(store.readReplay({ backendId, sessionId: "legacy" })).toEqual(oracle.replay());

    // The parsed records keep only the windows, not the files.
    const kept = JSON.stringify(store.readUpdates({ backendId, sessionId: "legacy" })).length;
    expect(kept).toBeLessThan(4_096);
    // The rollout file itself is append-only and stays as written.
    expect(fs.readFileSync(rolloutPath("legacy"), "utf8")).toContain("const value2999 = 2999;");
  });

  it("reads asynchronously exactly what the synchronous read returns", async () => {
    // Lines longer than a read chunk, multibyte text across chunk edges,
    // CRLF endings, a malformed line, and a final line with no newline.
    const big = "é😀".repeat(ACP_ROLLOUT_READ_CHUNK_BYTES / 3);
    const lines = [
      legacyLine({ kind: "pwragent_user_prompt", prompt: big, turnId: "t1" }, 1),
      "not json\n",
      legacyLine(editUpdate(numberedFile(4_000), numberedFile(4_000, 2_000), "call-1"), 2).replace("\n", "\r\n"),
      "\n",
      ...Array.from({ length: 300 }, (_, index) => legacyLine(
        { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `${index} ${"z".repeat(index * 7)}` } },
        3 + index,
      )),
      legacyLine({ kind: "pwragent_user_prompt", prompt: "last", turnId: "t2" }, 999).trimEnd(),
    ];
    writeLegacyRollout("chunks", lines);
    expect(fs.statSync(rolloutPath("chunks")).size).toBeGreaterThan(3 * ACP_ROLLOUT_READ_CHUNK_BYTES);

    const asyncRecords = await new AcpRolloutStore(tempDir).readUpdatesAsync({ backendId, sessionId: "chunks" });
    const syncRecords = new AcpRolloutStore(tempDir).readUpdates({ backendId, sessionId: "chunks" });
    expect(asyncRecords).toEqual(syncRecords);
    expect(asyncRecords).toHaveLength(303);
    expect(asyncRecords.at(-1)?.receivedAt).toBe(999);
  });

  it("serves later reads of an unchanged rollout from the asynchronous read", async () => {
    writeLegacyRollout("cached", [legacyLine({ kind: "pwragent_user_prompt", prompt: "hi", turnId: "t" })]);
    const store = new AcpRolloutStore(tempDir);
    await store.readUpdatesAsync({ backendId, sessionId: "cached" });
    const readFileSync = vi.spyOn(fs, "readFileSync");
    expect(store.readUpdates({ backendId, sessionId: "cached" })).toHaveLength(1);
    expect(readFileSync).not.toHaveBeenCalled();
  });
});
