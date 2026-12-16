import fc from "fast-check";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  CODEX_SHARED_HOME_ENTRIES,
  ensureCodexHomeOverlay,
  inspectCodexHomeOverlay,
  nodeCodexHomeOverlayFs,
  removeCodexHomeOverlay,
  type CodexHomeOverlayFs,
} from "../settings/codex-home-overlay";

/**
 * An in-memory filesystem with the POSIX answers the overlay relies on:
 * readlink is EINVAL on a non-link, rmdir is ENOTEMPTY on a folder holding
 * anything and ENOTDIR on a file or link. `failAt` throws EIO on that call.
 */
type FakeNode = { kind: "dir"; content: boolean } | { kind: "file" } | { kind: "link"; target: string };

class FakeFs implements CodexHomeOverlayFs {
  nodes = new Map<string, FakeNode>();
  calls = 0;
  /** Calls that changed the tree. A refused call changes nothing. */
  mutations = 0;
  failAt?: number;

  clone(): FakeFs {
    const copy = new FakeFs();
    copy.nodes = new Map([...this.nodes].map(([key, node]) => [key, { ...node }]));
    return copy;
  }

  private call() {
    this.calls += 1;
    if (this.failAt === this.calls) throw Object.assign(new Error("injected"), { code: "EIO" });
  }

  private hasChildren(dir: string) {
    for (const key of this.nodes.keys()) if (key.startsWith(`${dir}/`)) return true;
    return false;
  }

  private resolve(target: string, depth = 0): string | undefined {
    const node = this.nodes.get(target);
    if (!node || depth > 8) return undefined;
    return node.kind === "link" ? this.resolve(path.posix.resolve(path.posix.dirname(target), node.target), depth + 1) : target;
  }

  private fail(code: string): never {
    throw Object.assign(new Error(code), { code });
  }

  async readlink(link: string) {
    this.call();
    const node = this.nodes.get(link);
    if (!node) this.fail("ENOENT");
    if (node.kind !== "link") this.fail("EINVAL");
    return node.target;
  }

  async realpath(entry: string) {
    this.call();
    return this.resolve(entry) ?? this.fail("ENOENT");
  }

  async symlink(target: string, link: string) {
    this.call();
    if (this.nodes.has(link)) this.fail("EEXIST");
    if (this.nodes.get(path.posix.dirname(link))?.kind !== "dir") this.fail("ENOENT");
    this.nodes.set(link, { kind: "link", target });
    this.mutations += 1;
  }

  async unlink(link: string) {
    this.call();
    const node = this.nodes.get(link);
    if (!node) this.fail("ENOENT");
    if (node.kind === "dir") this.fail("EPERM");
    this.nodes.delete(link);
    this.mutations += 1;
  }

  async rmdir(dir: string) {
    this.call();
    const node = this.nodes.get(dir);
    if (!node) this.fail("ENOENT");
    if (node.kind !== "dir") this.fail("ENOTDIR");
    if (node.content || this.hasChildren(dir)) this.fail("ENOTEMPTY");
    this.nodes.delete(dir);
    this.mutations += 1;
  }

  async mkdir(dir: string) {
    this.call();
    let first: string | undefined;
    const missing: string[] = [];
    for (let current = dir; !this.nodes.has(current); current = path.posix.dirname(current)) missing.unshift(current);
    const existing = this.nodes.get(missing.length ? path.posix.dirname(missing[0]) : dir);
    if (existing && existing.kind !== "dir" && !(existing.kind === "link" && this.resolve(dir))) this.fail("EEXIST");
    for (const folder of missing) {
      first ??= folder;
      this.nodes.set(folder, { kind: "dir", content: false });
      this.mutations += 1;
    }
    return first;
  }
}

const SHARED = "/home/sam/.codex";
const OVERLAY = "/home/sam/.codex/profiles/work";
const SLOT_STATES = ["missing", "emptyDir", "fullDir", "file", "ourLink", "foreignLink", "danglingLink"] as const;
const TARGET_STATES = ["missing", "emptyDir", "fullDir"] as const;
type SlotState = (typeof SLOT_STATES)[number];
type TargetState = (typeof TARGET_STATES)[number];
/** Slots holding something that is not PwrAgent's to change. */
const PRECIOUS: ReadonlySet<SlotState> = new Set(["fullDir", "file", "foreignLink"]);

function seed(layout: Array<{ slot: SlotState; target: TargetState }>): FakeFs {
  const fake = new FakeFs();
  for (const dir of ["/home", "/home/sam", SHARED, `${SHARED}/profiles`, OVERLAY, "/elsewhere"]) {
    fake.nodes.set(dir, { kind: "dir", content: false });
  }
  CODEX_SHARED_HOME_ENTRIES.forEach((name, index) => {
    const { slot, target } = layout[index];
    const slotPath = `${OVERLAY}/${name}`;
    const targetPath = `${SHARED}/${name}`;
    if (target !== "missing") fake.nodes.set(targetPath, { kind: "dir", content: target === "fullDir" });
    if (slot === "emptyDir" || slot === "fullDir") fake.nodes.set(slotPath, { kind: "dir", content: slot === "fullDir" });
    if (slot === "file") fake.nodes.set(slotPath, { kind: "file" });
    if (slot === "ourLink") fake.nodes.set(slotPath, { kind: "link", target: targetPath });
    if (slot === "foreignLink") {
      fake.nodes.set(`/elsewhere/${name}`, { kind: "dir", content: true });
      fake.nodes.set(slotPath, { kind: "link", target: `/elsewhere/${name}` });
    }
    if (slot === "danglingLink") fake.nodes.set(slotPath, { kind: "link", target: `/gone/${name}` });
  });
  return fake;
}

const layoutArb = fc.tuple(...CODEX_SHARED_HOME_ENTRIES.map(() =>
  fc.record({ slot: fc.constantFrom(...SLOT_STATES), target: fc.constantFrom(...TARGET_STATES) })));

const options = (fake: FakeFs) => ({ overlayHome: OVERLAY, sharedHome: SHARED, fs: fake, platform: "linux" as const });

function snapshot(fake: FakeFs): string {
  return JSON.stringify([...fake.nodes].sort(([a], [b]) => a.localeCompare(b)));
}

describe("shared history overlay (model)", () => {
  it("links every free slot, keeps what it does not own, and is idempotent", async () => {
    await fc.assert(fc.asyncProperty(layoutArb, async (layout) => {
      const fake = seed(layout);
      const before = fake.clone();
      const result = await ensureCodexHomeOverlay(options(fake));
      expect(result.error).toBeUndefined();
      CODEX_SHARED_HOME_ENTRIES.forEach((name, index) => {
        const slotPath = `${OVERLAY}/${name}`;
        const { slot } = layout[index];
        if (PRECIOUS.has(slot)) {
          expect(fake.nodes.get(slotPath)).toEqual(before.nodes.get(slotPath));
          expect(result.entries[index].state).toMatch(/^kept-/u);
        } else {
          expect(fake.nodes.get(slotPath)).toEqual({ kind: "link", target: `${SHARED}/${name}` });
          expect(fake.nodes.get(`${SHARED}/${name}`)?.kind).toBe("dir");
          expect(result.entries[index].state).toBe("linked");
        }
        // Shared history is never emptied.
        if (before.nodes.get(`${SHARED}/${name}`)) {
          expect(fake.nodes.get(`${SHARED}/${name}`)).toEqual(before.nodes.get(`${SHARED}/${name}`));
        }
      });
      const mutations = fake.mutations;
      const again = await ensureCodexHomeOverlay(options(fake));
      expect(fake.mutations).toBe(mutations);
      expect(again.entries).toEqual(result.entries);
    }));
  });

  it("undoes its own steps when any call fails part way", async () => {
    await fc.assert(fc.asyncProperty(layoutArb, fc.nat(), async (layout, pick) => {
      const clean = seed(layout);
      await ensureCodexHomeOverlay(options(clean));
      fc.pre(clean.calls > 0);
      const fake = seed(layout);
      const before = snapshot(fake);
      fake.failAt = 1 + (pick % clean.calls);
      const result = await ensureCodexHomeOverlay(options(fake));
      expect(result.error).toMatch(/Nothing was changed/u);
      expect(result.error).toContain("EIO");
      expect(snapshot(fake)).toBe(before);
    }));
  });

  it("removes only PwrAgent's links and keeps every shared folder", async () => {
    await fc.assert(fc.asyncProperty(layoutArb, async (layout) => {
      const fake = seed(layout);
      await ensureCodexHomeOverlay(options(fake));
      const linked = await ensureCodexHomeOverlay(options(fake));
      const before = fake.clone();
      const result = await removeCodexHomeOverlay(options(fake));
      expect(result.error).toBeUndefined();
      CODEX_SHARED_HOME_ENTRIES.forEach((name, index) => {
        const slotPath = `${OVERLAY}/${name}`;
        if (linked.entries[index].state === "linked") {
          expect(fake.nodes.has(slotPath)).toBe(false);
        } else {
          expect(fake.nodes.get(slotPath)).toEqual(before.nodes.get(slotPath));
        }
        expect(fake.nodes.get(`${SHARED}/${name}`)).toEqual(before.nodes.get(`${SHARED}/${name}`));
      });
    }));
  });

  // Shrunk counterexample: a slot already linked to a shared folder that was
  // since deleted stayed a dangling link, so Codex could not create the folder.
  it("recreates a deleted shared folder behind a slot that is already linked", async () => {
    const fake = seed([
      { slot: "missing", target: "missing" },
      { slot: "missing", target: "missing" },
      { slot: "missing", target: "missing" },
      { slot: "ourLink", target: "missing" },
    ]);
    const result = await ensureCodexHomeOverlay(options(fake));
    expect(result.entries[3]).toEqual({ name: "skills", state: "linked" });
    expect(fake.nodes.get(`${SHARED}/skills`)).toEqual({ kind: "dir", content: false });
  });

  it("does nothing to the default home itself", async () => {
    const fake = seed(CODEX_SHARED_HOME_ENTRIES.map(() => ({ slot: "missing" as const, target: "fullDir" as const })));
    const result = await ensureCodexHomeOverlay({ ...options(fake), overlayHome: `${SHARED}/` });
    expect(result).toEqual({ entries: [] });
    expect(fake.calls).toBe(0);
  });

  it("matches a Windows junction target reported with the \\\\?\\ prefix", async () => {
    const calls: string[] = [];
    const windowsFs: CodexHomeOverlayFs = {
      readlink: async (link) => `\\\\?\\${link.replace("\\profiles\\work", "")}`,
      realpath: async (entry) => entry,
      symlink: async () => { calls.push("symlink"); },
      unlink: async () => { calls.push("unlink"); },
      rmdir: async () => { calls.push("rmdir"); },
      mkdir: async () => { calls.push("mkdir"); return undefined; },
    };
    const entries = await inspectCodexHomeOverlay({
      overlayHome: "C:\\Users\\Sam\\.codex\\profiles\\work",
      sharedHome: "c:\\users\\sam\\.codex",
      fs: windowsFs,
      platform: "win32",
    });
    expect(entries.every((entry) => entry.state === "linked")).toBe(true);
    expect(calls).toEqual([]);
  });
});

describe("shared history overlay (real filesystem)", () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
  });

  it("links free slots, keeps a slot with its own history, and unlinks cleanly", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "pwragent-overlay-"));
    roots.push(root);
    const shared = path.join(root, "codex");
    const overlay = path.join(shared, "profiles", "work");
    fs.mkdirSync(path.join(shared, "sessions"), { recursive: true });
    fs.writeFileSync(path.join(shared, "sessions", "marker.txt"), "shared");
    fs.mkdirSync(path.join(overlay, "sqlite"), { recursive: true });
    fs.writeFileSync(path.join(overlay, "sqlite", "own.txt"), "own");
    fs.mkdirSync(path.join(overlay, "skills"));
    fs.writeFileSync(path.join(overlay, "auth.json"), "{}");

    const result = await ensureCodexHomeOverlay({ overlayHome: overlay, sharedHome: shared, fs: nodeCodexHomeOverlayFs });
    expect(result.error).toBeUndefined();
    expect(Object.fromEntries(result.entries.map((entry) => [entry.name, entry.state]))).toEqual({
      sessions: "linked",
      archived_sessions: "linked",
      sqlite: "kept-directory",
      skills: "linked",
    });
    expect(fs.readFileSync(path.join(overlay, "sessions", "marker.txt"), "utf8")).toBe("shared");
    expect(fs.readFileSync(path.join(overlay, "sqlite", "own.txt"), "utf8")).toBe("own");
    expect(fs.readFileSync(path.join(overlay, "auth.json"), "utf8")).toBe("{}");

    const removed = await removeCodexHomeOverlay({ overlayHome: overlay, sharedHome: shared, fs: nodeCodexHomeOverlayFs });
    expect(removed.error).toBeUndefined();
    expect(fs.existsSync(path.join(overlay, "sessions"))).toBe(false);
    expect(fs.readFileSync(path.join(shared, "sessions", "marker.txt"), "utf8")).toBe("shared");
    expect(fs.readFileSync(path.join(overlay, "sqlite", "own.txt"), "utf8")).toBe("own");
  });
});
