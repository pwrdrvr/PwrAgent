import { existsSync, mkdtempSync, rmSync } from "node:fs";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BUNDLED_SKILL_SET_RETENTION_MS,
  bundledSkillRoot,
  materializeBundledSkillSet,
} from "../bundled-skill-root";
import { PWRAGENT_NATIVE_SKILLS, type BundledSkill } from "../pwragent-workflow-skills";

// Profiles share the PwrAgent root, so a release and a development build can
// write their skill sets at the same time. The newer build here plays the
// pruner; the other build owns a set it may resume after the retention window.
const PRUNER = PWRAGENT_NATIVE_SKILLS;
const OWNER = PWRAGENT_NATIVE_SKILLS.slice(1);
const FS_METHODS = ["stat", "readdir", "readFile", "writeFile", "rename", "utimes", "mkdir", "rm", "chmod"] as const;

type Scenario = [ownerFirst: boolean, pauseAt: number, ownerStale: boolean];

const roots: string[] = [];
const spies: Array<{ mockRestore(): void }> = [];
afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore();
  for (const root of roots.splice(0)) rmSync(root, { force: true, recursive: true });
});

function tempRoot(): string {
  const root = mkdtempSync(path.join(tmpdir(), "bundled-skill-set-"));
  roots.push(root);
  return root;
}

/** Runs `onCall` around every fs/promises call until `restore` is called. */
function interceptFs(onCall: (method: string, args: unknown[]) => Promise<void> | void): () => void {
  const installed = FS_METHODS.map((method) => {
    const real = (fs[method] as (...args: unknown[]) => Promise<unknown>).bind(fs);
    const spy = vi.spyOn(fs, method).mockImplementation((async (...args: unknown[]) => {
      await onCall(method, args);
      return await real(...args);
    }) as never);
    spies.push(spy);
    return spy;
  });
  return () => {
    for (const spy of installed) spy.mockRestore();
  };
}

function missingFiles(root: string, skills: readonly BundledSkill[]): string[] {
  const skillRoot = bundledSkillRoot(root, skills);
  return skills.flatMap((skill) => skill.native.files.map((file) => path.join(skill.native.name, file.path)))
    .filter((file) => !existsSync(path.join(skillRoot, file)));
}

/**
 * The first build runs until its `pauseAt`-th fs call, the other build runs
 * to completion there, then the first finishes. Every write must succeed and
 * leave the owner's set complete: the owner wrote it last, at `now`.
 */
async function replay([ownerFirst, pauseAt, ownerStale]: Scenario): Promise<void> {
  const root = tempRoot();
  const now = Date.now();
  await materializeBundledSkillSet(root, OWNER, ownerStale ? now - BUNDLED_SKILL_SET_RETENTION_MS - 60_000 : now - 1_000);
  const write = (skills: readonly BundledSkill[]) => async () =>
    await materializeBundledSkillSet(root, skills, now).then(() => "ok", (error: unknown) => String(error));
  const [first, second] = ownerFirst ? [write(OWNER), write(PRUNER)] : [write(PRUNER), write(OWNER)];
  let calls = 0;
  let secondRun: Promise<string> | undefined;
  const restore = interceptFs(async () => {
    if (++calls !== pauseAt || secondRun) return;
    restore();
    secondRun = second();
    await secondRun;
  });
  const firstResult = await first();
  restore();
  secondRun ??= second();
  expect({ first: firstResult, second: await secondRun, missing: missingFiles(root, OWNER) })
    .toEqual({ first: "ok", second: "ok", missing: [] });
}

describe("bundled skill sets shared by builds", () => {
  // Pre-fix: the owner checked its unchanged files, a prune deleted the
  // folder, and the owner touched a recreated folder and reported success.
  it.each([1, 3, 6, 11])("keeps a resumed set when another build prunes it after the owner's read #%i", async (pauseAt) => {
    const root = tempRoot();
    const now = Date.now();
    await materializeBundledSkillSet(root, OWNER, now - BUNDLED_SKILL_SET_RETENTION_MS - 60_000);
    let reads = 0;
    let pruned: Promise<unknown> | undefined;
    const restore = interceptFs(async (method, args) => {
      if (method !== "readFile" || !String(args[0]).startsWith(bundledSkillRoot(root, OWNER)) || ++reads !== pauseAt || pruned) return;
      restore();
      pruned = materializeBundledSkillSet(root, PRUNER, now);
      await pruned;
    });
    await expect(materializeBundledSkillSet(root, OWNER, now)).resolves.toBeDefined();
    restore();
    expect({ pruned: Boolean(pruned), missing: missingFiles(root, OWNER) }).toEqual({ pruned: true, missing: [] });
  });

  // Pre-fix: the pruner checked the set's age, its owner wrote the whole set
  // again and returned, then the pruner deleted it.
  it("keeps a set its owner writes between the pruner's age check and its removal", async () => {
    const root = tempRoot();
    const now = Date.now();
    await materializeBundledSkillSet(root, OWNER, now - BUNDLED_SKILL_SET_RETENTION_MS - 60_000);
    const ownerSet = path.dirname(bundledSkillRoot(root, OWNER));
    let owner: Promise<unknown> | undefined;
    const restore = interceptFs(async (method, args) => {
      if (method !== "rename" || String(args[0]) !== ownerSet || owner) return;
      restore();
      owner = materializeBundledSkillSet(root, OWNER, now);
      await owner;
    });
    await materializeBundledSkillSet(root, PRUNER, now);
    restore();
    expect({ ownerWrote: Boolean(owner), missing: missingFiles(root, OWNER) }).toEqual({ ownerWrote: true, missing: [] });
  });

  // The pruner checks the set's age before its owner marks it in use, the
  // owner checks some files, the pruner moves the set away, the owner writes
  // the rest into a new folder, and the pruner cannot put the old one back.
  // Without writing the set again, the files checked first are lost.
  it.each([2, 6])("rewrites a set moved away after the owner checked %i files", async (checked) => {
    const root = tempRoot();
    const now = Date.now();
    await materializeBundledSkillSet(root, OWNER, now - BUNDLED_SKILL_SET_RETENTION_MS - 60_000);
    const ownerSet = path.dirname(bundledSkillRoot(root, OWNER));
    const gate = () => {
      let open!: () => void;
      return { opened: new Promise<void>((resolve) => { open = resolve; }), open: () => open() };
    };
    const prunerAtRename = gate();
    const renameMayRun = gate();
    const prunerAtRestoreCheck = gate();
    const restoreMayRun = gate();
    let pruner: Promise<unknown> | undefined;
    let reads = 0;
    const restore = interceptFs(async (method, args) => {
      const target = String(args[0]);
      if (method === "utimes" && target === ownerSet && !pruner) {
        pruner = materializeBundledSkillSet(root, PRUNER, now);
        await prunerAtRename.opened;
      } else if (method === "rename" && target === ownerSet) {
        prunerAtRename.open();
        await renameMayRun.opened;
      } else if (method === "readFile" && target.startsWith(bundledSkillRoot(root, OWNER)) && ++reads === checked + 1) {
        renameMayRun.open();
        await prunerAtRestoreCheck.opened;
      } else if (method === "stat" && path.basename(target).startsWith(".pruned-")) {
        prunerAtRestoreCheck.open();
        await restoreMayRun.opened;
      }
    });
    const owner = await materializeBundledSkillSet(root, OWNER, now).then(() => "ok", (error: unknown) => String(error));
    restoreMayRun.open();
    await pruner;
    restore();
    expect({ owner, missing: missingFiles(root, OWNER) }).toEqual({ owner: "ok", missing: [] });
  });

  // Shrunk from the generated property on the pre-fix code.
  it("keeps the owner's set when the pruner runs at the owner's seventh fs call", async () => {
    await replay([true, 7, true]);
  });

  it("keeps every set its build wrote, in generated interleavings", async () => {
    await fc.assert(fc.asyncProperty(
      fc.tuple(fc.boolean(), fc.integer({ min: 1, max: 90 }), fc.boolean()),
      replay,
    ), { numRuns: Number(process.env.MBT_RUNS ?? 5) });
  });

  // Several harnesses' sessions launch together; they share one write.
  it("does the work of one write for concurrent writes in a process", async () => {
    const root = tempRoot();
    await materializeBundledSkillSet(root);
    const count = async (writes: number) => {
      let calls = 0;
      const restore = interceptFs(() => {
        calls++;
      });
      try {
        await Promise.all(Array.from({ length: writes }, async () => await materializeBundledSkillSet(root)));
      } finally {
        restore();
      }
      return calls;
    };
    const one = await count(1);
    expect(one).toBeGreaterThan(0);
    expect(await count(8)).toBe(one);
  });
});
