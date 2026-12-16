import { mkdtemp, mkdir, readFile, readdir, rm, symlink } from "node:fs/promises";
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
  const write = { action: "write_index", content: "One\none." };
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
