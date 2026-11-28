import { mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { ArchiveDependencyTrash } from "../app-server/archive-dependency-trash";
import { worktreeDirectoryIdentity } from "../app-server/worktree-maintenance-registration";

const start = "0123456789abcdef";
const previousStart = "fedcba9876543210";

function trashAt(root: string): ArchiveDependencyTrash {
  return new ArchiveDependencyTrash(root, async () => start);
}

it("purges only confirmed parking entries and pauses while the archive queue is busy", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pwragent-dependency-trash-"));
  try {
    const trashRoot = path.join(root, "trash");
    const trash = trashAt(trashRoot);
    const worktreePath = path.join(root, "checkout");
    const deps = path.join(worktreePath, "node_modules");
    await mkdir(deps, { recursive: true });
    await writeFile(path.join(deps, "file"), "ignored dependency");
    await trash.withParking({ worktreePath, checkoutIdentity: await worktreeDirectoryIdentity(worktreePath) }, async (park) => {
      park!();
      // An idle request cannot purge an unconfirmed entry while Git runs.
      await trash.purgeWhenIdle(() => true);
      const [entry] = await readdir(trashRoot);
      expect(await readFile(path.join(trashRoot, entry!, "node_modules", "file"), "utf8")).toBe("ignored dependency");
      await rm(worktreePath, { recursive: true });
    });
    await trash.purgeWhenIdle(() => false);
    expect(await readdir(trashRoot)).toHaveLength(1);
    await trash.purgeWhenIdle(() => true);
    expect(await readdir(trashRoot)).toEqual([]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("reclaims confirmed trash once under competing recovery, including a reused live PID", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pwragent-dependency-trash-restart-"));
  try {
    const live = `ready-${process.pid}-${start}-live00`;
    const reused = `ready-${process.pid}-${previousStart}-reuse0`;
    const dead = `ready-2147483647-${start}-dead00`;
    const unconfirmed = `parked-2147483647-${start}-parked`;
    const legacy = "2147483647-old000";
    for (const entry of [live, reused, dead, unconfirmed, legacy, "unrecognized"]) {
      await mkdir(path.join(root, entry, "node_modules"), { recursive: true });
      await writeFile(path.join(root, entry, "node_modules", "file"), entry);
    }
    await Promise.all([trashAt(root).purgeWhenIdle(() => true), trashAt(root).purgeWhenIdle(() => true)]);
    const remaining = await readdir(root);
    // There is no checkout record for the interrupted rename. The recovered
    // entry is claimed under the current process identity and kept intact.
    const held = remaining.find((entry) => entry.startsWith("parked-"));
    expect(held).toBeDefined();
    expect(remaining.sort()).toEqual([live, legacy, held, "unrecognized"].sort());
    expect(await readFile(path.join(root, held!, "node_modules", "file"), "utf8")).toBe(unconfirmed);
    expect(await readFile(path.join(root, live, "node_modules", "file"), "utf8")).toBe(live);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it.each(["original", "replaced", "new-dependencies", "absent"] as const)(
  "recovers interrupted parking only into a vacant original checkout (%s)", async (state) => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pwragent-dependency-trash-interrupted-"));
    try {
      const trashRoot = path.join(root, "trash");
      const entry = path.join(trashRoot, `parked-2147483647-${start}-crash0`);
      const worktreePath = path.join(root, "checkout");
      const dependencies = path.join(worktreePath, "node_modules");
      await mkdir(worktreePath);
      const checkoutIdentity = await worktreeDirectoryIdentity(worktreePath);
      await mkdir(path.join(entry, "node_modules"), { recursive: true });
      await writeFile(path.join(entry, "node_modules", "file"), "parked dependencies");
      await writeFile(path.join(entry, "checkout.json"), JSON.stringify({ worktreePath, checkoutIdentity }));
      if (state === "replaced") {
        await rename(worktreePath, path.join(root, "original"));
        await mkdir(worktreePath);
      }
      if (state === "absent") await rm(worktreePath, { recursive: true });
      if (state === "new-dependencies") {
        await mkdir(dependencies);
        await writeFile(path.join(dependencies, "file"), "new dependencies");
      }

      await trashAt(trashRoot).purgeWhenIdle(() => true);
      if (state === "original") {
        expect(await readFile(path.join(dependencies, "file"), "utf8")).toBe("parked dependencies");
        expect(await readdir(trashRoot)).toEqual([]);
      } else {
        const [held] = await readdir(trashRoot);
        expect(await readFile(path.join(trashRoot, held!, "node_modules", "file"), "utf8")).toBe("parked dependencies");
        if (state === "new-dependencies") {
          expect(await readFile(path.join(dependencies, "file"), "utf8")).toBe("new dependencies");
        } else {
          await expect(readFile(path.join(dependencies, "file"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
        }
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);
