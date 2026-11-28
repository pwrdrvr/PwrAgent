import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { ArchiveDependencyTrash } from "../app-server/archive-dependency-trash";

it("purges only settled parking entries and pauses when the archive queue gets busy", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pwragent-dependency-trash-"));
  try {
    const trashRoot = path.join(root, "trash");
    const trash = new ArchiveDependencyTrash(trashRoot);
    const deps = path.join(root, "node_modules");
    await mkdir(deps);
    await writeFile(path.join(deps, "file"), "ignored dependency");
    await trash.withParking(deps, async (park) => {
      park!();
      // Even an early idle request cannot remove the directory while Git is
      // still using this parking reservation.
      await trash.purgeWhenIdle(() => true);
      const [entry] = await readdir(trashRoot);
      expect(await readFile(path.join(trashRoot, entry!, "node_modules", "file"), "utf8")).toBe("ignored dependency");
    });
    await trash.purgeWhenIdle(() => false);
    expect(await readdir(trashRoot)).toHaveLength(1);
    await trash.purgeWhenIdle(() => true);
    expect(await readdir(trashRoot)).toEqual([]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("reclaims a dead process's entries while leaving the live owner's files in place", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pwragent-dependency-trash-restart-"));
  try {
    const live = `${process.pid}-live00`;
    const dead = "2147483647-dead00";
    for (const entry of [live, dead, "unrecognized"]) {
      await mkdir(path.join(root, entry));
      await writeFile(path.join(root, entry, "file"), entry);
    }
    await Promise.all([
      new ArchiveDependencyTrash(root).purgeWhenIdle(() => true),
      new ArchiveDependencyTrash(root).purgeWhenIdle(() => true),
    ]);
    expect((await readdir(root)).sort()).toEqual([live, "unrecognized"].sort());
    expect(await readFile(path.join(root, live, "file"), "utf8")).toBe(live);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
