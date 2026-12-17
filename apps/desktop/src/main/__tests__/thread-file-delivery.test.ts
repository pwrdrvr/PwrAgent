import { openInMemoryStateDb } from "./sqlite-test-utils";
import { RestartContinuationStore } from "../state/restart-continuation-store";
import { ProjectHeldWakeupStore } from "../state/project-held-wakeup-store";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { stageThreadFiles, sweepThreadInbox } from "../app-server/thread-file-delivery";

let root: string;
let workspace: string;
let inbox: string;
const day = 86_400_000;
const script = Buffer.from("if True:\n    print('keep indentation')\n");
const binary = Buffer.alloc(512 * 1024 + 3, Buffer.from([0, 1, 255]));
const send = async (names: string[]) => (await stageThreadFiles(
  names.map((name) => ({ sourcePath: path.join(workspace, name) })),
  { allowedRoots: [workspace], privateStorageRoots: [] },
  inbox,
)).manifest;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "delivery-"));
  workspace = path.join(root, "source");
  inbox = path.join(root, "thread-inbox");
  await mkdir(workspace);
  await writeFile(path.join(workspace, "big.py"), script);
  await writeFile(path.join(workspace, "data.bin"), binary);
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

it("preserves bytes, protects queued files, and expires only the unclaimed copy", async () => {
  const text = await send(["big.py", "data.bin"]);
  expect(text).not.toContain("keep indentation");
  expect(text).not.toContain(binary.subarray(0, 32).toString("base64"));
  const [batch] = await readdir(inbox);
  expect(batch).toMatch(/^in-[a-f0-9]{16}-\d+$/u);
  const directory = path.join(inbox, batch!);
  for (const [name, bytes] of [["big.py", script], ["data.bin", binary]] as const) {
    const file = path.join(directory, name);
    expect(text).toContain(JSON.stringify({ path: file, bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") }));
    expect((await readFile(file)).equals(bytes)).toBe(true);
  }
  const now = Date.now();
  await sweepThreadInbox(() => [{ input: [{ type: "text", text }] }], inbox, now + 8 * day);
  const claimed = path.join(root, "claimed.py");
  await rename(path.join(directory, "big.py"), claimed);
  await sweepThreadInbox(() => [], inbox, now + 16 * day);
  expect(await readdir(inbox)).toEqual([]);
  expect(await readFile(claimed)).toEqual(script);
  expect(await readFile(path.join(workspace, "big.py"))).toEqual(script);
});

it("rolls back partial batches on duplicate names or an out-of-workspace file", async () => {
  await mkdir(inbox);
  await expect(send(["big.py", "big.py"])).rejects.toThrow();
  await writeFile(path.join(root, "outside"), binary);
  await symlink(root, path.join(workspace, "link"), "junction");
  await expect(send(["big.py", "link/outside"])).rejects.toThrow(/workspace/u);
  expect(await readdir(inbox)).toEqual([]);
});

it("admits at most the remaining profile budget across concurrent deliveries", async () => {
  await mkdir(inbox);
  const remaining = script.length;
  await mkdir(path.join(inbox, `in-abcdefab12345678-${1024 ** 3 - remaining}`));
  const results = await Promise.allSettled([send(["big.py"]), send(["big.py"])]);
  const accepted = results.filter((result) => result.status === "fulfilled").length;
  expect(accepted).toBeLessThanOrEqual(1);
  expect(await readdir(inbox)).toHaveLength(1 + accepted);
  if (!accepted) await send(["big.py"]);
  await expect(send(["big.py"])).rejects.toThrow(/budget/);
});

it.each(["restart", "held"])("retains another instance's durable %s input until release", async (kind) => {
  const db = openInMemoryStateDb();
  try {
    const text = await send(["big.py"]);
    const entry = { id: "pending", backend: "codex", threadId: "target", createdAt: 1,
      input: [{ type: "text", text }] } as const;
    const restart = new RestartContinuationStore(db.raw);
    const held = new ProjectHeldWakeupStore(db.raw);
    if (kind === "restart") restart.saveAll("offline", [{ ...entry, input: [...entry.input], kind: "queued" }]);
    else held.save("offline", { ...entry, input: [...entry.input], origin: "agent", holdReason: "paused",
      projectHold: { directoryKey: "work", source: "other", summary: "waiting" } });
    const stores = [new RestartContinuationStore(db.raw), new ProjectHeldWakeupStore(db.raw)];
    const now = Date.now();
    await sweepThreadInbox(() => [], inbox, now + 8 * day, stores);
    expect(await readdir(inbox)).toHaveLength(1);
    (kind === "restart" ? restart : held).remove(entry.id);
    await sweepThreadInbox(() => [], inbox, now + 16 * day, stores);
    expect(await readdir(inbox)).toEqual([]);
  } finally {
    db.close();
  }
});
