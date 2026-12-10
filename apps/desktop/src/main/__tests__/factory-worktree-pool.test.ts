import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { SqliteFactoryWorktreePoolStore } from "@pwragent/sqlite-storage/factory-worktree-pool-store";
import { runGitCommand } from "../app-server/git-executable";
import { createFactoryWorktreePool } from "../factory/factory-worktree-pool";
import { factoryPoolPathLookup } from "../factory/factory-worktree-pool-owner";
import {
  createFactoryPoolCheckout, factoryPoolBranchName, factoryPoolRootIdentity, readFactoryPoolRepository,
} from "../factory/factory-worktree-pool-git";
import { StateDb } from "../state/state-db";

it("keeps the standard pool branch name for valid issue slugs", () => {
  expect(factoryPoolBranchName(" PWR-379! ", "local-1")).toBe("factory/pwr-379");
  expect(factoryPoolBranchName("ITEM", "local-2")).toBe("factory/item");
});

it.each(["…!/", "整理"])("gives an empty slug from %s a stable, issue-specific pool branch", (issueKey) => {
  const branch = factoryPoolBranchName(issueKey, "local/…/1");
  expect(branch).toMatch(/^factory\/item_[0-9a-f]{64}$/);
  expect(factoryPoolBranchName(issueKey, "local/…/1")).toBe(branch);
  expect(factoryPoolBranchName(issueKey, "local/…/2")).not.toBe(branch);
});

async function makeFixture() {
  const root = await mkdtemp(path.join(tmpdir(), "pwragent-factory-pool-git-"));
  const database = path.join(root, "state.db");
  let db = StateDb.open(database);
  const close = async () => {
    db.close();
    await rm(root, { recursive: true, force: true });
  };
  try {
    const cwd = path.join(root, "repo");
    await mkdir(cwd);
    await runGitCommand(cwd, ["init", "-b", "main"]);
    await writeFile(path.join(cwd, ".gitignore"), "target/\nnode_modules/\n");
    await writeFile(path.join(cwd, "tracked.txt"), "base\n");
    await runGitCommand(cwd, ["add", "."]);
    await runGitCommand(cwd, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-m", "base"]);
    const projectKey = `directory:${cwd}`;
    const repository = await readFactoryPoolRepository(cwd);
    let allocation = 0;
    let hasAuthority = true;
    let capacity = 1;
    let worktreeRoot = path.dirname(repository);
    const beforeAllocation = vi.fn<() => void | Promise<void>>();
    const archiveOwner = vi.fn(async (_slot) => ({ ownerMissing: false }));
    const prepareReusedCheckout = vi.fn(async (_slot, prepare: (assertExclusive: () => void) => Promise<void>) => {
      await prepare(() => {});
    });
    const discardUnownedCheckout = vi.fn<Parameters<typeof createFactoryWorktreePool>[0]["discardUnownedCheckout"]>(async () => {
      throw new Error("Unexpected purge.");
    });
    const reportQuarantine = vi.fn();
    const verifySnapshot = vi.fn(async () => {});
    const releaseCheckout = vi.fn(async (_slot, recycle: (assertExclusive: () => void, verify: () => Promise<void>) => Promise<void>) => {
      await recycle(() => {}, verifySnapshot);
    });
    const allocatePath = async () => {
      await beforeAllocation();
      const dir = path.join(worktreeRoot, `slot-${++allocation}`);
      await mkdir(dir, { recursive: true });
      return path.join(dir, "repo");
    };
    const readStore = () => new SqliteFactoryWorktreePoolStore(db);
    // Set up the Git registration and durable state without dispatching or
    // recycling a different issue first.
    const seedCheckout = async (issueId: string, threadId?: string) => {
      const checkout = await allocatePath();
      const rootIdentity = await factoryPoolRootIdentity(checkout);
      const checkoutIdentity = await createFactoryPoolCheckout(repository, checkout, "HEAD", () => {});
      const branch = `factory/${issueId}`;
      const store = readStore();
      const claimed = store.claim({ projectKey, path: checkout, capacity, issueId, branch, rootIdentity })!;
      const registered = store.change(claimed, { state: "leased", checkoutIdentity, threadId })!;
      if (threadId) {
        await runGitCommand(checkout, ["checkout", "-b", branch]);
      } else {
        const resetting = store.change(registered, { state: "resetting" })!;
        expect(store.change(resetting, { state: "idle" })?.state).toBe("idle");
      }
      return checkout;
    };
    const makePool = () => createFactoryWorktreePool({
      store: readStore(),
      assertAuthority: () => {
        if (!hasAuthority) throw new Error("Inactive owner lease");
      },
      archiveOwner,
      discardUnownedCheckout,
      prepareReusedCheckout,
      readCapacity: () => capacity,
      readPolicy: async () => ({ cwd: repository, capacity }),
      readDeliveryRemote: async () => null,
      allocatePath,
      shouldRecover: async () => true,
      releaseCheckout,
      reportQuarantine,
    });
    const claim = (pool: ReturnType<typeof makePool>, issueId: string) =>
      pool.claim({ projectKey, issueId, branch: `factory/${issueId}`, backend: "claude" });

    return {
      cwd, projectKey, makePool, claim, releaseCheckout, reportQuarantine, close, discardUnownedCheckout,
      archiveOwner, prepareReusedCheckout, verifySnapshot, beforeAllocation,
      setCapacity: (value: number) => { capacity = value; },
      moveRoot: () => { worktreeRoot = path.join(path.dirname(repository), "new-root"); },
      setAuthority: (held: boolean) => { hasAuthority = held; },
      readStore, seedCheckout,
      restart: () => { db.close(); db = StateDb.open(database); },
    };
  } catch (error) {
    await close();
    throw error;
  }
}

it("reconciles a terminal lease after restart, keeping only Git-ignored files", async () => {
  const fixture = await makeFixture();
  try {
    const checkout = await fixture.seedCheckout("one", "thread-one");
    const tracked = path.join(checkout, "tracked.txt");
    const baseBytes = await readFile(tracked);
    await mkdir(path.join(checkout, "target"));
    await writeFile(path.join(checkout, "target", "sentinel"), "warm");
    await mkdir(path.join(checkout, "node_modules"));
    await writeFile(path.join(checkout, "node_modules", "sentinel"), "isolated");
    await writeFile(tracked, "old issue\n");
    await writeFile(path.join(checkout, "stray.txt"), "stray");
    await runGitCommand(checkout, ["bisect", "start"]);

    fixture.restart();
    const recovered = fixture.makePool();
    await recovered.reconcile();
    await recovered.reconcile();
    expect(fixture.releaseCheckout).toHaveBeenCalledTimes(1);
    expect(recovered.summary(fixture.projectKey).slots).toEqual([{ path: checkout, state: "idle" }]);
    expect(await readFile(tracked)).toEqual(baseBytes);
    expect(await readFile(path.join(checkout, "target", "sentinel"), "utf8")).toBe("warm");
    expect(await readFile(path.join(checkout, "node_modules", "sentinel"), "utf8")).toBe("isolated");
    await expect(readFile(path.join(checkout, "stray.txt"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(runGitCommand(fixture.cwd, ["show-ref", "--verify", "--quiet", "refs/heads/factory/one"])).rejects.toThrow();
  } finally {
    await fixture.close();
  }
});

it("skips a contaminated idle worktree and provisions a separate checkout", async () => {
  const fixture = await makeFixture();
  try {
    const pool = fixture.makePool();
    const checkout = await fixture.seedCheckout("one");
    // Model an external write after the owner verified and parked this path.
    const stray = path.join(checkout, "stray.txt");
    await writeFile(stray, "external change");

    expect(await fixture.claim(pool, "two")).toBeUndefined();
    expect(pool.summary(fixture.projectKey).slots[0]?.state).toBe("dirty_quarantined");
    expect(await readFile(stray, "utf8")).toBe("external change");
    const replacement = await fixture.claim(pool, "two");
    expect(replacement?.workspace.cwd).toBeDefined();
    expect(replacement?.workspace.cwd).not.toBe(checkout);
    expect(fixture.reportQuarantine).toHaveBeenCalledTimes(1);
  } finally {
    await fixture.close();
  }
});

it("leaves a busy lease alone and quarantines a missing Git registration", async () => {
  const fixture = await makeFixture();
  try {
    const pool = fixture.makePool();
    const first = await fixture.claim(pool, "one");
    first!.bind("thread-one");
    const checkout = first!.workspace.cwd!;
    await writeFile(path.join(checkout, "stray.txt"), "stray");
    fixture.releaseCheckout.mockRejectedValueOnce(new Error("A command still uses the checkout."));
    await expect(pool.finishThread(fixture.projectKey, "thread-one")).rejects.toThrow("A command still uses the checkout.");
    expect(pool.summary(fixture.projectKey).slots[0]?.state).toBe("leased");
    expect(await readFile(path.join(checkout, "stray.txt"), "utf8")).toBe("stray");

    await rm(path.join(checkout, ".git"));
    fixture.archiveOwner.mockRejectedValueOnce(new Error("Owner is busy."));
    await expect(pool.finishThread(fixture.projectKey, "thread-one")).rejects.toThrow("Owner is busy.");
    expect(await pool.finishThread(fixture.projectKey, "thread-one")).toBe(true);
    expect(fixture.archiveOwner).toHaveBeenCalledWith(expect.objectContaining({ threadId: "thread-one" }));
    expect(pool.summary(fixture.projectKey).slots[0]?.state).toBe("dirty_quarantined");
    expect(fixture.reportQuarantine).toHaveBeenCalledTimes(1);
  } finally {
    await fixture.close();
  }
});

it("keeps edits in a checkout when the snapshot verification refuses recycling", async () => {
  const fixture = await makeFixture();
  try {
    const pool = fixture.makePool();
    const claim = (await fixture.claim(pool, "one"))!;
    claim.bind("thread-one");
    const checkout = claim.workspace.cwd!;
    const edited = path.join(checkout, "tracked.txt");
    await writeFile(edited, "post-snapshot edit");
    fixture.verifySnapshot.mockRejectedValueOnce(new Error("Snapshot changed."));
    await pool.finishThread(fixture.projectKey, "thread-one");
    expect(await readFile(edited, "utf8")).toBe("post-snapshot edit");
    expect(fixture.readStore().read(checkout)?.state).toBe("dirty_quarantined");
  } finally {
    await fixture.close();
  }
});

it("never changes branches in a clean parked checkout with an active workspace user", async () => {
  const fixture = await makeFixture();
  try {
    const pool = fixture.makePool();
    const parked = (await fixture.claim(pool, "one"))!.workspace.cwd!;
    await runGitCommand(parked, ["checkout", "--detach", "HEAD"]);
    const store = fixture.readStore();
    // Start from a parked checkout. The restart test exercises the recycle protocol.
    const resetting = store.change(store.read(parked)!, { state: "resetting" })!;
    expect(store.change(resetting, { state: "idle" })?.state).toBe("idle");
    fixture.prepareReusedCheckout.mockRejectedValueOnce(new Error("A thread is using the checkout."));
    expect(await fixture.claim(pool, "two")).toBeUndefined();
    expect(fixture.prepareReusedCheckout).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ path: parked }), expect.any(Function));
    expect(store.read(parked)?.state).toBe("dirty_quarantined");
    expect((await runGitCommand(parked, ["rev-parse", "--abbrev-ref", "HEAD"])).stdout.trim()).toBe("HEAD");
  } finally {
    await fixture.close();
  }
});

it("uses the capacity saved while an allocation is in flight", async () => {
  const fixture = await makeFixture();
  try {
    fixture.beforeAllocation.mockImplementationOnce(() => { fixture.setCapacity(0); });
    expect(await fixture.claim(fixture.makePool(), "one")).toBeUndefined();
    expect(fixture.readStore().list(fixture.projectKey)).toEqual([]);
  } finally {
    await fixture.close();
  }
});

it("holds an unbound claim on standby and finishes a recorded discard once the checkout and registration are gone", async () => {
  const fixture = await makeFixture();
  try {
    const pool = fixture.makePool();
    const first = await fixture.claim(pool, "one");
    const checkout = first!.workspace.cwd!;
    const store = fixture.readStore();
    const leased = store.read(checkout)!;
    fixture.setAuthority(false);
    await expect(pool.reconcile()).rejects.toThrow("Inactive owner lease");
    expect(store.read(checkout)).toEqual(leased);

    // The crash lands after Git removal and before SQLite evicts the row.
    fixture.setAuthority(true);
    store.change(leased, { state: "resetting", discard: true });
    await runGitCommand(fixture.cwd, ["worktree", "remove", "--force", checkout]);
    fixture.restart();
    await fixture.makePool().reconcile();
    expect(fixture.readStore().read(checkout)).toBeUndefined();
    expect(fixture.discardUnownedCheckout).not.toHaveBeenCalled();
  } finally {
    await fixture.close();
  }
});

it("checks ownership before purging a parked checkout with unsaved work", async () => {
  const fixture = await makeFixture();
  try {
    const pool = fixture.makePool();
    const claim = await fixture.claim(pool, "one");
    const checkout = claim!.workspace.cwd!;
    const store = fixture.readStore();
    store.change(store.change(store.read(checkout)!, { state: "resetting" })!, { state: "idle" });
    await writeFile(path.join(checkout, "stray.txt"), "external unsaved work");
    fixture.discardUnownedCheckout.mockRejectedValueOnce(new Error("Another active thread owns this checkout."));
    await expect(pool.trim(fixture.projectKey, 0, true)).rejects.toThrow("Another active thread");
    expect(fixture.discardUnownedCheckout).toHaveBeenCalledTimes(1);
    expect(await readFile(path.join(checkout, "stray.txt"), "utf8")).toBe("external unsaved work");
    expect(store.read(checkout)?.state).toBe("dirty_quarantined");
  } finally {
    await fixture.close();
  }
});

it("lets ordinary dispatch resolve an explicit remote-tracking branch", async () => {
  const fixture = await makeFixture();
  try {
    await runGitCommand(fixture.cwd, ["update-ref", "refs/remotes/origin/topic", "HEAD"]);
    expect(await fixture.makePool().claim({
      projectKey: fixture.projectKey, issueId: "one", branch: "origin/topic", backend: "claude",
    })).toBeUndefined();
    expect(fixture.readStore().list(fixture.projectKey)).toEqual([]);
  } finally {
    await fixture.close();
  }
});

it("will only reuse an idle slot under the selected worktree root", async () => {
  const fixture = await makeFixture();
  try {
    const store = fixture.readStore();
    const request = { projectKey: fixture.projectKey, issueId: "a", branch: "factory/a", path: "/managed/a/01/repo", capacity: 1 };
    const first = store.claim(request)!;
    store.change(store.change(first, { state: "resetting" })!, { state: "idle" });
    expect(store.claim({ ...request, issueId: "b", path: "/managed/b/01/repo" })).toBeUndefined();
    expect(store.claim({ ...request, issueId: "b", path: "/managed/a/02/repo" })?.path).toBe(first.path);
  } finally {
    await fixture.close();
  }
});

it("retires an obsolete idle checkout before claiming in the new root at capacity", async () => {
  const fixture = await makeFixture();
  try {
    const pool = fixture.makePool();
    const parked = await fixture.seedCheckout("old");
    fixture.moveRoot();
    fixture.discardUnownedCheckout.mockImplementationOnce(async (slot, assertCurrent, verifyCheckout) => {
      await verifyCheckout();
      assertCurrent();
      await runGitCommand(fixture.cwd, ["worktree", "remove", slot.path]);
    });
    const replacement = await fixture.claim(pool, "new");
    expect(replacement?.workspace.cwd).toBeDefined();
    expect(replacement?.workspace.cwd).not.toBe(parked);
    await expect(readFile(path.join(parked, ".git"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(fixture.readStore().list(fixture.projectKey)).toMatchObject([{ path: replacement?.workspace.cwd, state: "leased" }]);
  } finally {
    await fixture.close();
  }
});

it("finishes draining a checkout when the pool is disabled during archival", async () => {
  const fixture = await makeFixture();
  try {
    const pool = fixture.makePool();
    await fixture.seedCheckout("one", "thread-one");
    fixture.releaseCheckout.mockImplementationOnce(async (_slot, recycle) => {
      fixture.setCapacity(0);
      await pool.trim(fixture.projectKey, 0);
      await recycle(() => {}, fixture.verifySnapshot);
    });
    fixture.discardUnownedCheckout.mockImplementationOnce(async (slot, assertCurrent, verifyCheckout) => {
      await verifyCheckout();
      assertCurrent();
      await runGitCommand(fixture.cwd, ["worktree", "remove", slot.path]);
    });
    expect(await pool.finishThread(fixture.projectKey, "thread-one")).toBe(true);
    expect(fixture.readStore().list(fixture.projectKey)).toEqual([]);
  } finally {
    await fixture.close();
  }
});

it("recognizes a pooled checkout by an alias to its managed root", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "pwragent-factory-pool-alias-"));
  const db = StateDb.open(path.join(root, "state.db"));
  try {
    const storage = path.join(root, "storage");
    const alias = path.join(root, "alias");
    const checkout = path.join(storage, "slot", "repo");
    await mkdir(checkout, { recursive: true });
    await symlink(storage, alias, "junction");
    const store = new SqliteFactoryWorktreePoolStore(db);
    store.claim({ projectKey: "repo", path: await realpath(checkout), issueId: "one", branch: "factory/one", capacity: 1 });
    const inPool = factoryPoolPathLookup(store);
    expect(await inPool(path.join(alias, "slot", "repo"))).toBe(true);
    expect(await inPool(path.join(alias, "other", "repo"))).toBe(false);
  } finally {
    db.close();
    await rm(root, { recursive: true, force: true });
  }
});
