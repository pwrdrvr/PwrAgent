import nodeFs, { appendFileSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { compactAntigravityRollouts } from "../acp/acp-rollout-compaction";
import { readAcpFileEdit } from "../acp/acp-file-edit";

const options = { antigravity: true, wholeFileDiffContent: true };
const source = {
  type: "update", receivedAt: 10, clientTerminalSnapshot: true,
  update: { sessionUpdate: "tool_call_update", toolCallId: "edit", content: [{
    type: "diff", path: "large.txt", oldText: "prefix\n".repeat(1000) + "before\n" + "suffix\n".repeat(1000),
    newText: "prefix\n".repeat(1000) + "after\n" + "suffix\n".repeat(1000),
  }] },
};
const body = JSON.stringify(source) + "\n";

it.each(["quiet", "append", "other owner"])("atomically compacts the old diff and preserves other records and archives (%s)", async (scenario) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "acp-compaction-"));
  try {
    const session = path.join(root, "acp_antigravity", "one");
    const legacy = path.join(root, "acp_3Aantigravity", "old");
    await fs.mkdir(session, { recursive: true });
    await fs.mkdir(legacy, { recursive: true });
    const file = path.join(session, "rollout.jsonl");
    const corrupt = path.join(legacy, "rollout.jsonl");
    const archive = path.join(session, "archive-1000.json");
    const later = JSON.stringify({ type: "update", receivedAt: 11, update: { kind: "turn_finished", outputText: "Unicode\u2028line\u2029break" } });
    const initial = later + "\n" + body;
    await fs.writeFile(file, initial);
    await fs.writeFile(corrupt, body + "{broken\n");
    await fs.writeFile(archive, "archive content");
    const result = await compactAntigravityRollouts(root, (commit) => {
      if (scenario === "other owner") return false;
      if (scenario === "append") appendFileSync(file, later + "\n");
      commit();
      return true;
    });
    if (scenario !== "quiet") {
      expect(result.complete).toBe(false);
      expect(await fs.readFile(file, "utf8")).toBe(scenario === "append" ? initial + later + "\n" : initial);
      expect(await fs.readdir(session)).toHaveLength(2);
    }
    const admitted = (commit: () => void) => { commit(); return true; };
    if (scenario !== "quiet") expect((await compactAntigravityRollouts(root, admitted)).complete).toBe(true);
    const text = await fs.readFile(file, "utf8");
    const [originalLine, editLine, tail] = text.split("\n");
    expect(originalLine).toBe(later);
    expect(tail).toBe(scenario === "append" ? later : "");
    expect(text.length).toBeLessThan(initial.length / 10);
    const edit = JSON.parse(editLine!);
    expect(edit.clientTerminalSnapshot).toBe(true);
    expect(readAcpFileEdit(edit.update, options)).toEqual(readAcpFileEdit(source.update, options));
    expect(await fs.readFile(archive, "utf8")).toBe("archive content");
    expect(await fs.readFile(corrupt, "utf8")).toBe(body + "{broken\n");
    expect(await compactAntigravityRollouts(root, admitted)).toEqual({ bytesBefore: 0, bytesAfter: 0, skipped: 1, complete: true });
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

it("opens no scratch file for an unchanged rollout", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "acp-compaction-"));
  const session = path.join(root, "acp_antigravity", "one");
  await fs.mkdir(session, { recursive: true });
  await fs.writeFile(path.join(session, "rollout.jsonl"), JSON.stringify({
    type: "update", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Legacy reply" } },
  }) + "\n");
  const writes = vi.spyOn(nodeFs, "createWriteStream").mockImplementation(() => {
    throw Object.assign(new Error("disk quota exhausted"), { code: "ENOSPC" });
  });
  try {
    expect(await compactAntigravityRollouts(root, () => false)).toEqual({
      bytesBefore: 0, bytesAfter: 0, skipped: 0, complete: true,
    });
    expect(writes).not.toHaveBeenCalled();
  } finally {
    writes.mockRestore();
    await fs.rm(root, { recursive: true, force: true });
  }
});
