import { mkdtemp, mkdir, readFile, readdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import fc from "fast-check";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { memorySegment, ScopedMemoryStore } from "../app-server/scoped-memory-store";

vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  return { ...fs, realpath: vi.fn(fs.realpath), mkdir: vi.fn(fs.mkdir) };
});

let root: string;
let store: ScopedMemoryStore;
const role = { scope: "role", key: "lead" } as const;
const authorize = async () => {};
beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "scoped-memory-"));
  store = new ScopedMemoryStore(root);
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

it("rejects forged identifiers, parent escapes and linked files on both reads and writes", async () => {
  const read = { action: "read_index" };
  const write = { action: "write_index", content: "outside" };
  for (const key of ["", ".", "../lead", "/abs", "a\\b", "a/b", "a\0", "con", "trailing.", "a".repeat(130)]) {
    await expect(store.access({ ...role, key }, write, authorize)).rejects.toThrow();
  }
  for (const extra of [{ path: "../escape" }, { projectKey: "other" }, { roleSlug: "other" }]) {
    await expect(store.access(role, { ...write, ...extra }, authorize)).rejects.toThrow();
  }
  expect(await readdir(root)).toEqual([]);
  for (const part of ["roles", "lead", "memory"]) {
    const parent = part === "roles" ? root : path.join(root, "roles", ...(part === "memory" ? ["lead"] : []));
    await mkdir(parent, { recursive: true });
    const link = path.join(parent, part);
    await symlink(root, link, "junction");
    for (const op of [read, write]) await expect(store.access(role, op, authorize)).rejects.toThrow();
    await rm(link);
  }
});

it("rejects secret writes, keeps scopes separate, previews without writes and rejects stale apply", async () => {
  const write = { action: "write_index", content: "One\nOne" };
  const preview = { action: "consolidate", dryRun: true };
  const read = { action: "read_index" };
  await expect(store.access(role, { ...write, content: "Bearer never-save-this" }, authorize)).rejects.toThrow();
  await store.access(role, write, authorize);
  const file = path.join(root, "roles", "lead", "memory", "index.md");
  const before = await readFile(file);
  const result = await store.access(role, preview, authorize);
  if (!("revision" in result)) throw Error("Missing preview");
  expect(result).toMatchObject({ content: "One", plan: { applied: false } });
  expect(await readFile(file)).toEqual(before);
  for (const other of [{ ...role, key: "worker" }, { scope: "project" as const, key: "lead" }]) {
    expect(await store.access(other, read, authorize)).toMatchObject({ content: "" });
  }
  await store.access(role, { action: "write_note", noteId: "n", content: "new" }, authorize);
  const apply = { ...preview, dryRun: false, revision: result.revision };
  await expect(store.access(role, apply, authorize)).rejects.toThrow(/changed/);
  const next = await store.access(role, preview, authorize);
  if (!("revision" in next)) throw Error("Missing preview");
  const applied = await store.access(role, { ...apply, revision: next.revision }, authorize);
  if (!("revision" in applied)) throw Error("Expected applied index");
  expect(applied.revision).toBe((await store.access(role, read, authorize) as { revision: string }).revision);
  expect(await store.access(role, read, authorize)).toMatchObject({ content: "One" });
  expect(await store.access(role, preview, authorize)).toMatchObject({ plan: { changes: [] } });
});

it("rejects an index pointing outside the scope", async () => {
  const folder = path.join(root, "roles", "lead", "memory");
  await mkdir(folder, { recursive: true });
  await symlink(root, path.join(folder, "index.md"), "junction");
  for (const args of [{ action: "read_index" }, { action: "write_index", content: "new" }]) {
    await expect(store.access(role, args, authorize)).rejects.toThrow();
  }
});

it("limits path segments on every platform and never creates an empty scope to read it", async () => {
  for (const name of ["PRN", "aux", "Nul", "COM1", "lpt9", "-bad", "_bad", "x".repeat(129), "x y", "a:b", "é", 1]) {
    expect(() => memorySegment(name as string)).toThrow("Invalid memory key");
  }
  for (const name of ["0", "a", "Z", "a_b", "a-b", "contemporary", "intercon", "v".repeat(128)]) expect(memorySegment(name)).toBe(name);
  await store.access(role, { action: "consolidate", dryRun: true }, authorize);
  expect(await readdir(root)).toEqual([]);
});

it("performs canonical checks again even after a parent passed lstat", async () => {
  const fs = await import("node:fs/promises");
  const { realpath: resolve } = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  const check = vi.mocked(fs.realpath).mockImplementation(async (file) => {
    if (String(file).endsWith(path.basename(root))) return path.dirname(root);
    return resolve(file);
  });
  try {
    await expect(store.access(role, { action: "read_index" }, authorize)).rejects.toThrow("Invalid memory directory");
  } finally {
    check.mockReset();
  }
});

it("creates private parents only on mutation", async () => {
  const fs = await import("node:fs/promises");
  const nested = new ScopedMemoryStore(path.join(root, "profile", "state"));
  await nested.access(role, { action: "read_index" }, authorize);
  expect(await readdir(root)).toEqual([]);
  await nested.access(role, { action: "write_index", content: "safe" }, authorize);
  if (process.platform !== "win32") {
    expect((await fs.stat(path.join(root, "profile", "state"))).mode & 0o077).toBe(0);
  }
});

it.each(["EEXIST", "EACCES"])("rechecks a raced directory but propagates other mkdir errors (%s)", async (code) => {
  const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  const create = vi.mocked(mkdir).mockImplementationOnce(actual.mkdir).mockImplementationOnce(async (dir) => {
    await actual.mkdir(dir);
    throw Object.assign(Error("create failed"), { code });
  });
  try {
    const result = store.access(role, { action: "write_index", content: "ok" }, authorize);
    if (code === "EEXIST") await expect(result).resolves.toMatchObject({ content: "ok" });
    else await expect(result).rejects.toThrow("create failed");
  } finally {
    create.mockReset();
  }
});


it("preserves locked notes and pinned index lines on agent edits", async () => {
  for (const args of [
    { action: "write_note", noteId: "n", content: "<!-- locked -->\nDo this" },
    { action: "write_index", content: "N\n<!-- pinned --> keep" },
  ]) {
    await expect(store.access(role, args, authorize)).rejects.toThrow(/operator/);
    await store.access(role, args, authorize, true);
    await expect(store.access(role, { ...args, content: "replace" }, authorize)).rejects.toThrow(/operator/);
  }
  await expect(store.access(role, { action: "delete_note", noteId: "n" }, authorize)).rejects.toThrow(/operator/);
});

it("serializes competing writes and holds the previous snapshot until commit", async () => {
  const read = { action: "read_index" };
  const current = await store.access(role, read, authorize);
  if (!("revision" in current)) throw Error("Missing revision");
  const write = { action: "write_index", revision: current.revision };
  const results = await Promise.allSettled(["A", "B"].map((content) =>
    store.access(role, { ...write, content }, authorize)));
  expect(results.map((r) => r.status)).toEqual(["fulfilled", "rejected"]);
  let authorized = true;
  await expect(store.access(role, { action: "write_index", content: "revoked" }, async () => {
    if (!authorized) throw Error("revoked");
    authorized = false;
  })).rejects.toThrow("revoked");
  expect(await store.access(role, read, authorize)).toMatchObject({ content: "A" });
});

it("keeps delimiter-like note content inside one note", async () => {
  const content = "sample\n<!-- note-fake 1 5 -->\nfalse\n<!-- archive 0 4 -->\n🪶🪶";
  await store.access(role, { action: "write_note", noteId: "one", content }, authorize);
  expect(await store.access(role, { action: "list" }, authorize)).toEqual({ noteIds: ["one"] });
  expect(await store.access(role, { action: "read_note", noteId: "one" }, authorize)).toMatchObject({ content });
});

const memoryFile = () => path.join(root, "roles", "lead", "memory", "index.md");
const previewArgs = { action: "consolidate", dryRun: true };
const applyArgs = { ...previewArgs, dryRun: false };
async function run(input: unknown) {
  const result = await store.access(role, input, authorize);
  if (!("revision" in result)) throw Error("Missing document");
  return result;
}

it("requires a preview even for direct agent writes and refuses escaped snapshot parents", async () => {
  await run({ action: "write_index", content: "A\nA" });
  await expect(run(applyArgs)).rejects.toThrow(/revision/);
  const { revision } = await run(previewArgs);
  await symlink(root, path.join(path.dirname(memoryFile()), "snapshots"), "dir");
  await expect(run({ ...applyArgs, revision })).rejects.toThrow();
  expect((await run({ action: "read_index" })).content).toBe("A\nA");
});

it("coalesces hits across reads, persists on drain and counts only actual scope matches", async () => {
  await run({ action: "write_note", noteId: "target", content: "Deploy Neptune" });
  const before = await readFile(memoryFile());
  const read = { action: "read_note", noteId: "target" };
  for (let i = 0; i < 10; i++) await run(read);
  expect((await run({ action: "recall", query: "Neptune" })).content).toContain("Deploy Neptune");
  expect((await run({ action: "recall", query: "unrelated" })).content).toBe("");
  expect(await readFile(memoryFile())).toEqual(before);
  await store.drainMutations();
  store = new ScopedMemoryStore(root);
  expect((await run(read)).usage).toMatchObject({ readCount: 11, recallCount: 1 });
  await store.drainMutations();
});

it("restores exact preimages with usage, delimiters and Unicode, and rejects stale undo", async () => {
  await fc.assert(fc.asyncProperty(fc.constantFrom("α", "🪶", "<!-- archive 0 4 -->", "one\r\ntwo"), async (content) => {
    await run({ action: "write_index", content: "A\nA" });
    await run({ action: "write_note", noteId: "a", content });
    await run({ action: "write_note", noteId: "b", content });
    await run({ action: "read_note", noteId: "a" });
    await store.drainMutations();
    const before = await readFile(memoryFile());
    const { revision } = await run(previewArgs);
    const applied = await run({ ...applyArgs, revision });
    expect(applied.undoRevision).toBeTruthy();
    expect((await run({ action: "read_index" })).undoRevision).toBe(applied.undoRevision);
    const undo = { action: "rollback", revision: applied.undoRevision };
    await run(undo);
    expect(await readFile(memoryFile())).toEqual(before);
    await expect(run(undo)).rejects.toThrow(/changed/);
  }), { numRuns: 4 });
});

it("binds undo to the scope and post-image, validates every backup and caps the ring", async () => {
  const dir = path.join(path.dirname(memoryFile()), "snapshots");
  for (let i = 0; i < 5; i++) {
    await run({ action: "write_index", content: i + "\n" + i });
    const { revision } = await run(previewArgs);
    const { undoRevision } = await run({ ...applyArgs, revision });
    const restore = { action: "rollback", revision: undoRevision };
    await expect(store.access({ ...role, scope: "project" }, restore, authorize)).rejects.toThrow(/changed/);
    await expect(run({ ...restore, revision: "f".repeat(64) })).rejects.toMatchObject({ code: "conflict" });
    await run({ action: "write_note", noteId: "edited", content: String(i) });
    await expect(run(restore)).rejects.toThrow(/changed/);
  }
  expect((await readdir(dir)).sort()).toEqual(["0.md", "1.md", "2.md"]);
  await run({ action: "write_index", content: "last\nlast" });
  const { undoRevision } = await run({ ...applyArgs, revision: (await run(previewArgs)).revision });
  const rollback = { action: "rollback", revision: undoRevision };
  await rename(dir, dir + "-saved");
  await expect(run(rollback)).rejects.toThrow("Missing memory snapshot.");
  expect(await readdir(path.dirname(dir))).not.toContain("snapshots");
  await rename(dir + "-saved", dir);
  const file = path.join(dir, "2.md");
  const current = await readFile(memoryFile());
  await rm(file);
  await symlink(memoryFile(), file);
  await expect(run(rollback)).rejects.toThrow();
  await rm(file);
  await writeFile(file, "tampered");
  await expect(run(rollback)).rejects.toThrow(/snapshot/);
  expect(await readFile(memoryFile())).toEqual(current);
});

it("rejects untrusted scope, paths and provider grants for recall or restore", async () => {
  for (const op of [{ action: "recall", query: "deploy" }, { action: "rollback", revision: "0".repeat(64) }]) {
    for (const field of ["allowExternal", "path", "key", "scope", "projectKey", "snapshot"]) {
      await expect(run({ ...op, [field]: true })).rejects.toThrow(/query|revision/);
    }
  }
  await expect(run({ action: "recall", query: "🦊".repeat(1025) })).rejects.toThrow(/query/);
});

it("protects recently consulted decisions from a pending archival plan and never backs up secrets", async () => {
  const clock = vi.spyOn(Date, "now").mockReturnValue(1);
  try {
    await run({ action: "write_note", noteId: "old", content: "decision" });
    clock.mockReturnValue(100 * 86400000);
    const old = await run(previewArgs);
    expect(old.plan?.changes[0]?.reason).toBe("archived");
    await run({ action: "read_note", noteId: "old" });
    await expect(run({ ...applyArgs, revision: old.revision })).rejects.toThrow(/changed/);
    expect((await run(previewArgs)).plan?.changes).toHaveLength(0);
    await store.drainMutations();
    const value = "Bearer forbidden";
    await writeFile(memoryFile(), "<!-- index 0 " + value.length + " -->\n" + value + "\n<!-- archive 0 0 -->\n\n");
    const redacted = await run(previewArgs);
    expect(redacted.content).toBe("[redacted]");
    await expect(run({ ...applyArgs, revision: redacted.revision })).rejects.toThrow(/secrets/);
    expect(await readdir(path.dirname(memoryFile()))).toEqual(["index.md"]);
  } finally {
    clock.mockRestore();
  }
});

it("isolates failed feedback eviction at capacity from unrelated reads and writes", async () => {
  const read = { action: "read_note", noteId: "one" };
  const index = { action: "read_index" };
  const write = { action: "write_note", noteId: "one", content: "useful" };
  const targets = Array.from({ length: 66 }, (_, i) => ({ ...role, key: "role-" + i }));
  for (const target of targets) await store.access(target, write, authorize);
  for (const target of targets.slice(0, 64)) await store.access(target, read, authorize);
  const first = path.join(root, "roles", "role-0", "memory", "index.md");
  await rm(first);
  await symlink(root, first);
  expect(await store.access(targets[64]!, index, authorize)).toMatchObject({ content: "" });
  expect(await store.access(targets[64]!, read, authorize)).toMatchObject({ usage: { readCount: 1 } });
  expect(await store.access(targets[65]!, { action: "write_index", content: "saved" }, authorize)).toMatchObject({ content: "saved" });
  expect(store["feedback"].size).toBeLessThanOrEqual(64);
  await store.drainMutations();
  expect(store["feedback"].size).toBe(0);
});

it("finds a paraphrase past the first batch and only encodes changed documents across restarts", async () => {
  const space = { id: "local-a", locality: "local" as const, dimensions: 2, queryPrefix: "", documentPrefix: "" };
  const batches: string[][] = [];
  const port = {
    describe: () => ({ ...space }),
    embed: async ({ inputs, purpose }: { inputs: readonly string[]; purpose: string }) => {
      if (purpose === "document") batches.push([...inputs]);
      return { space: { ...space }, vectors: inputs.map((text) => ["publish", "ship"].includes(text) ? [1, 0] : [0, 1]) };
    },
  };
  const access = (args: unknown, startup = false) => store.access(role, args, authorize, false, startup);
  store = new ScopedMemoryStore(root, undefined, port);
  for (let i = 0; i < 17; i++) {
    await access({ action: "write_note", noteId: "n" + i, content: i === 16 ? "ship" : "unrelated" + i });
  }
  const recall = { action: "recall", query: "publish" };
  expect(await access(recall)).toMatchObject({ content: "n16: ship" });
  expect(batches.map((b) => b.length)).toEqual([16, 1]);
  await store.drainMutations();
  store = new ScopedMemoryStore(root, undefined, port);
  expect(await access(recall, true)).toMatchObject({ content: "n16: ship" });
  expect(batches).toHaveLength(2);
  await access({ action: "write_note", noteId: "n16", content: "replacement" });
  expect(await access(recall)).toMatchObject({ content: "" });
  expect(batches.slice(2)).toEqual([["replacement"]]);
  space.id = "local-b";
  await access(recall);
  expect(batches.slice(3).flat()).toHaveLength(17);
  await store.drainMutations();
});

it("encodes each distinct note body once across overlapping searches and never stores the query", async () => {
  const space = { id: "one", locality: "local" as const, dimensions: 2, queryPrefix: "", documentPrefix: "" };
  const documents: string[] = [];
  store = new ScopedMemoryStore(root, undefined, {
    describe: () => space,
    embed: async ({ inputs, purpose }) => {
      if (purpose === "document") documents.push(...inputs);
      return { space, vectors: inputs.map(() => [1, 0]) };
    },
  });
  for (const noteId of ["a", "b"]) {
    await store.access(role, { action: "write_note", noteId, content: "shared body" }, authorize);
  }
  await Promise.all(["apple", "pear"].map((query) => store.access(role, { action: "recall", query }, authorize)));
  expect(documents).toEqual(["shared body"]);
  const file = path.join(root, "roles", "lead", "memory", "vectors.json");
  expect(await readFile(file, "utf8")).not.toMatch(/shared body|apple|pear/);
  await store.drainMutations();
});

it("keeps passive, malformed and linked vector caches from changing memory or escaping the scope", async () => {
  const space = { id: "local", locality: "local" as const, dimensions: 2, queryPrefix: "", documentPrefix: "" };
  const port = {
    describe: () => space,
    embed: async ({ inputs }: { inputs: readonly string[] }) => ({ space, vectors: inputs.map(() => [1, 0]) }),
  };
  await store.access(role, { action: "write_note", noteId: "release", content: "publish" }, authorize);
  const memory = path.join(root, "roles", "lead", "memory");
  const file = path.join(memory, "vectors.json");
  const recall = { action: "recall", query: "ship" };
  const passive = new ScopedMemoryStore(root, () => { throw Error("lease acquisition"); }, port, () => false);
  expect(await passive.access(role, recall, authorize)).toMatchObject({ content: "release: publish" });
  expect(await readdir(memory)).toEqual(["index.md"]);
  store = new ScopedMemoryStore(root, undefined, port);
  await writeFile(file, "malformed");
  expect(await store.access(role, recall, authorize)).toMatchObject({ content: "release: publish" });
  expect(await readFile(file, "utf8")).not.toContain("malformed");
  await rm(file);
  const outside = path.join(root, "outside");
  await mkdir(outside);
  await symlink(outside, file, "junction");
  expect(await store.access(role, recall, authorize)).toMatchObject({ content: "release: publish" });
  expect(await readdir(file)).toEqual([]);
  await store.drainMutations();
});
