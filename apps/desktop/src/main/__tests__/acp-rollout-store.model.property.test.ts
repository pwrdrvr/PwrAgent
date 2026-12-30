import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { AcpBackendId } from "@pwragent/shared/contracts/normalized-app-server";
import { compactAcpWholeFileDiffContent } from "../acp/acp-file-diff-window";
import { AcpRolloutStore, type AcpRolloutRecord } from "../acp/acp-rollout-store";
import {
  AcpSessionReplayNormalizer,
  acpSessionReplayNormalizerOptions,
} from "../acp/acp-session-normalizer";

/**
 * Promises of the rollout store for an agent that sends whole files in edit
 * diffs, across writes by this store and appends by another writer (an older
 * build that stored whole files):
 *
 * - A read, synchronous or not, returns what the file holds, with each
 *   whole-file diff cut to its window. A read started before an append
 *   returns the file as it was when the read began.
 * - The replay drawn from the store equals the one the agent's own frames
 *   give, uncut.
 * - A passive read includes the writer's unflushed chunk without changing
 *   the file or the order of the next update.
 *
 * Oracles: a fresh parse of the file, and a normalizer fed the frames.
 */

type Edit = { oldLines: string[]; newLines: string[]; crlf: boolean; newFile: boolean };
type Operation =
  | { kind: "edit"; edit: Edit }
  | { kind: "legacyEdit"; edit: Edit }
  | { kind: "prompt"; text: string }
  | { kind: "chunk"; text: string }
  | { kind: "readSync" }
  | { kind: "readAsync" }
  | { kind: "readPassive" }
  | { kind: "readAsyncDuringAppend"; edit: Edit };

const line = fc.constantFrom("a", "b", "", "x y", "é😀");
const lines = fc.array(line, { maxLength: 30, size: "max" });
const edit: fc.Arbitrary<Edit> = fc.record({
  oldLines: lines,
  newLines: lines,
  crlf: fc.boolean(),
  newFile: fc.boolean(),
}).chain((value) => fc.record({
  // Most edits change a few lines of a longer file.
  shared: fc.array(line, { maxLength: 20, size: "max" }),
  after: fc.array(line, { maxLength: 20, size: "max" }),
}).map(({ shared, after }) => ({
  ...value,
  oldLines: [...shared, ...value.oldLines.slice(0, 3), ...after],
  newLines: [...shared, ...value.newLines.slice(0, 3), ...after],
})));
const word = fc.stringMatching(/^[a-z]{1,6}$/u);
const operation: fc.Arbitrary<Operation> = fc.oneof(
  fc.record({ kind: fc.constant("edit" as const), edit }),
  fc.record({ kind: fc.constant("legacyEdit" as const), edit }),
  fc.record({
    kind: fc.constant("prompt" as const),
    // Some prompts outgrow a read chunk, so its edges land mid-line and
    // mid-character at varied offsets.
    text: fc.oneof(
      { weight: 4, arbitrary: word },
      { weight: 1, arbitrary: fc.integer({ min: 20_000, max: 70_000 }).map((count) => `${"é😀".repeat(count)}!`) },
    ),
  }),
  fc.record({ kind: fc.constant("chunk" as const), text: word }),
  fc.constant({ kind: "readSync" as const }),
  fc.constant({ kind: "readAsync" as const }),
  fc.constant({ kind: "readPassive" as const }),
  fc.record({ kind: fc.constant("readAsyncDuringAppend" as const), edit }),
);

const backendId = "acp:antigravity" as AcpBackendId;
const sessionId = "rollout-model";
const filePath = "/work/src/model.ts";

function text(lines: string[], crlf: boolean): string {
  const eol = crlf ? "\r\n" : "\n";
  return lines.length === 0 ? "" : `${lines.join(eol)}${eol}`;
}

function editUpdate(value: Edit, id: string): Record<string, unknown> {
  return {
    sessionUpdate: "tool_call_update",
    toolCallId: id,
    name: value.newFile ? "write_file" : "edit_file",
    status: "completed",
    kind: "edit",
    title: "model.ts",
    locations: [{ path: filePath }],
    rawInput: { Path: filePath },
    content: [{
      type: "diff",
      path: filePath,
      ...(value.newFile ? {} : { oldText: text(value.oldLines, value.crlf) }),
      newText: text(value.newLines, value.crlf),
    }],
  };
}

/** The file parsed afresh, each whole-file diff cut to its window. */
function parseFile(rolloutPath: string): AcpRolloutRecord[] {
  if (!fs.existsSync(rolloutPath)) return [];
  return fs.readFileSync(rolloutPath, "utf8").split("\n").flatMap((raw) => {
    if (!raw.trim()) return [];
    const record = JSON.parse(raw) as AcpRolloutRecord;
    const content = compactAcpWholeFileDiffContent(record.update.content);
    return [content ? { ...record, update: { ...record.update, content } } : record];
  });
}

async function replay(operations: Operation[]): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pwragent-rollout-model-"));
  const store = new AcpRolloutStore(root);
  const rolloutPath = path.join(root, "acp_antigravity", sessionId, "rollout.jsonl");
  const oracle = new AcpSessionReplayNormalizer(acpSessionReplayNormalizerOptions(backendId));
  let receivedAt = 1_000;
  let ids = 0;
  const apply = (update: Record<string, unknown>) => {
    receivedAt += 1;
    oracle.apply({ sessionId, receivedAt, update });
    return receivedAt;
  };
  const append = (update: Record<string, unknown>) => {
    store.appendUpdate({ backendId, sessionId, receivedAt: apply(update), update });
  };
  const legacyAppend = (update: Record<string, unknown>) => {
    // Another writer appends after this store's buffered text is written.
    store.flushAll();
    fs.mkdirSync(path.dirname(rolloutPath), { recursive: true });
    const at = apply(update);
    fs.appendFileSync(rolloutPath, `${JSON.stringify({ type: "update", receivedAt: at, update })}\n`);
  };
  const read = () => store.readUpdates({ backendId, sessionId });

  try {
    for (const [step, op] of operations.entries()) {
      if (op.kind === "edit") {
        append(editUpdate(op.edit, `call-${ids++}`));
      } else if (op.kind === "legacyEdit") {
        legacyAppend(editUpdate(op.edit, `call-${ids++}`));
      } else if (op.kind === "prompt") {
        append({ kind: "pwragent_user_prompt", prompt: op.text, turnId: `turn-${ids++}` });
      } else if (op.kind === "chunk") {
        append({ sessionUpdate: "agent_message_chunk", messageId: `m-${ids++}`, content: { type: "text", text: op.text } });
      } else if (op.kind === "readSync") {
        const records = read();
        expect({ step, records }).toEqual({ step, records: parseFile(rolloutPath) });
      } else if (op.kind === "readAsync") {
        const records = await store.readUpdatesAsync({ backendId, sessionId });
        expect({ step, records }).toEqual({ step, records: parseFile(rolloutPath) });
      } else if (op.kind === "readPassive") {
        const before = fs.statSync(rolloutPath, { throwIfNoEntry: false, bigint: true });
        const source = await store.passiveSource({ backendId, sessionId }, new AbortController().signal);
        expect({ step, replay: source?.replay() }).toEqual({ step, replay: oracle.replay() });
        expect(fs.statSync(rolloutPath, { throwIfNoEntry: false, bigint: true })?.mtimeNs).toBe(before?.mtimeNs);
      } else {
        const reading = store.readUpdatesAsync({ backendId, sessionId });
        // The read flushed buffered text and took its stat before returning.
        const before = parseFile(rolloutPath);
        append(editUpdate(op.edit, `call-${ids++}`));
        expect({ step, records: await reading }).toEqual({ step, records: before });
        expect({ step, after: read() }).toEqual({ step, after: parseFile(rolloutPath) });
      }
    }
    store.flushAll();
    expect(read()).toEqual(parseFile(rolloutPath));
    expect(store.readReplay({ backendId, sessionId })).toEqual(oracle.replay());
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

describe("ACP rollout store reads and replay across writers", () => {
  const smallEdit: Edit = { oldLines: [], newLines: [], crlf: false, newFile: false };

  it("retains a pending answer across passive reads and a second writer's edit", async () => {
    await replay([
      { kind: "prompt", text: "ask" }, { kind: "readPassive" },
      { kind: "chunk", text: "answer" }, { kind: "readPassive" },
      { kind: "legacyEdit", edit: smallEdit }, { kind: "readPassive" },
      { kind: "prompt", text: "follow up" }, { kind: "readPassive" },
    ]);
  });

  // Shrunk counterexample: an async read that read to the end of the file
  // returned an edit appended after the read began.
  it("returns the file as it was when an async read began", async () => {
    await replay([
      { kind: "edit", edit: smallEdit },
      { kind: "readAsyncDuringAppend", edit: smallEdit },
    ]);
  });

  // Shrunk counterexample: a prompt longer than a read chunk lost the text
  // before a chunk edge, or a character split across one.
  it("reads a line longer than a read chunk, split mid-character", async () => {
    await replay([
      { kind: "prompt", text: `${"é😀".repeat(50_000)}!` },
      { kind: "readAsync" },
    ]);
  });

  it("agrees with the file and with the agent's frames across generated writes and reads", async () => {
    await fc.assert(fc.asyncProperty(fc.array(operation, { minLength: 1, maxLength: 12, size: "max" }), replay), {
      numRuns: Number(process.env.MBT_RUNS ?? 5),
    });
  });
});
