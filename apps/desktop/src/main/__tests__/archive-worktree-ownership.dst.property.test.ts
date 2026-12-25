import fc from "fast-check";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { AppServerThreadSummary } from "@pwragent/shared/contracts/normalized-app-server";
import {
  ArchiveWorkspaceAdmission,
  ArchiveWorkspaceOwnership,
} from "../app-server/archive-cleanup-workspace-scope";
import { ArchiveWorktreeReferences } from "../app-server/archive-worktree-references";
import {
  buildCanonicalArchiveOwnershipIndex,
  lookupCanonicalArchiveOwnership,
} from "../app-server/thread-archive-helpers";
import { drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

const realpathMock = vi.hoisted(() => ({
  aliases: new Map<string, string>(),
  unreadable: new Set<string>(),
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const nodePath = await import("node:path");
  const toModel = (value: string) =>
    process.platform === "win32"
      ? value.replace(/^[A-Za-z]:/, "").replace(/\\/g, "/").toLowerCase()
      : value;
  const toNative = (value: string) =>
    process.platform === "win32" ? nodePath.resolve(value) : value;
  return {
    ...actual,
    realpath: vi.fn(async (input: string) => {
      const value = toModel(input);
      if (!value.startsWith("/dst-model")) return await actual.realpath(input);
      if (realpathMock.unreadable.has(value) || value.includes("/unreadable")) {
        throw Object.assign(new Error("EACCES"), { code: "EACCES" });
      }
      for (const [alias, target] of realpathMock.aliases) {
        if (value === alias || value.startsWith(`${alias}/`)) {
          return toNative(target + value.slice(alias.length));
        }
      }
      return toNative(value);
    }),
  };
});

function makeThread(
  id: string,
  options: {
    projectKey?: string;
    linkedPaths?: string[];
    externalPaths?: string[];
  } = {},
): AppServerThreadSummary {
  const linkedDirectories = [
    ...(options.linkedPaths ?? []).map((value) => ({
      id: value,
      kind: "local" as const,
      label: path.basename(value) || value,
      path: value,
    })),
    ...(options.externalPaths ?? []).map((value) => ({
      id: `ext:${value}`,
      kind: "worktree" as const,
      label: path.basename(value) || value,
      path: "/dst-model/repo",
      worktreePath: value,
      worktreeOwnership: "external" as const,
    })),
  ];
  return {
    id,
    source: "codex",
    title: id,
    titleSource: "explicit",
    projectKey: options.projectKey,
    linkedDirectories,
  };
}

describe("canonical archive ownership index (MBT oracle & scaling)", () => {
  it("matches brute-force prefix scanning across arbitrary active/unknown/overlay/external combinations", async () => {
    const candidatePaths = [
      "/dst-model/wt-a",
      "/dst-model/wt-a/sub",
      "/dst-model/wt-a-sibling",
      "/dst-model/wt-b",
      "/dst-model/wt-b/nested/deep",
      "/dst-model/link-a",
      "/dst-model/unreadable",
    ];
    realpathMock.aliases.clear();
    realpathMock.aliases.set("/dst-model/link-a", "/dst-model/wt-a");

    const canonical = async (value: string): Promise<string> => {
      if (!value || !path.isAbsolute(value) || value.includes("/unreadable")) {
        throw new Error("unresolvable");
      }
      if (value === "/dst-model/link-a" || value.startsWith("/dst-model/link-a/")) {
        return path.resolve("/dst-model/wt-a" + value.slice("/dst-model/link-a".length));
      }
      return path.resolve(value);
    };

    const threadSpec = fc.record({
      projectKey: fc.option(fc.constantFrom(...candidatePaths), { nil: undefined }),
      linkedPaths: fc.subarray(candidatePaths, { maxLength: 2 }),
      externalPaths: fc.subarray(candidatePaths, { maxLength: 1 }),
      unknownProviderWorkspace: fc.boolean(),
    });

    await fc.assert(
      fc.asyncProperty(
        fc.array(threadSpec, { maxLength: 8 }),
        fc.constantFrom("/dst-model/wt-a", "/dst-model/wt-a-sibling", "/dst-model/wt-b", "/dst-model/link-a"),
        async (specs, queryPath) => {
          const activeThreads: AppServerThreadSummary[] = [];
          const unknownWorkspaceThreads = new Set<AppServerThreadSummary>();
          specs.forEach((spec, index) => {
            const thread = makeThread(`t-${index}`, {
              projectKey: spec.projectKey,
              linkedPaths: spec.linkedPaths,
              externalPaths: spec.externalPaths,
            });
            activeThreads.push(thread);
            if (spec.unknownProviderWorkspace) unknownWorkspaceThreads.add(thread);
          });

          const index = await buildCanonicalArchiveOwnershipIndex(
            { activeThreads, archivedThreads: [], unknownWorkspaceThreads },
            { canonical },
          );
          const actual = await lookupCanonicalArchiveOwnership(index, queryPath);

          // Brute-force reference oracle.
          const queryKey = await canonical(queryPath);
          const expectedConfirmed = new Set<AppServerThreadSummary>();
          const expectedUnknown = new Set<AppServerThreadSummary>();
          let expectedExternal = false;
          for (const thread of activeThreads) {
            const rawPaths = [
              thread.projectKey,
              ...thread.linkedDirectories.flatMap((dir) => [dir.worktreePath, dir.path]),
            ].filter((v): v is string => Boolean(v));
            if (!rawPaths.length || unknownWorkspaceThreads.has(thread)) {
              expectedUnknown.add(thread);
            }
            for (const value of rawPaths) {
              try {
                const resolved = await canonical(value);
                if (resolved === queryKey || resolved.startsWith(queryKey + path.sep)) {
                  expectedConfirmed.add(thread);
                }
              } catch {
                expectedUnknown.add(thread);
              }
            }
            for (const dir of thread.linkedDirectories) {
              if (dir.worktreeOwnership !== "external") continue;
              try {
                if ((await canonical(dir.worktreePath ?? dir.path)) === queryKey) expectedExternal = true;
              } catch {
                expectedExternal = true;
              }
            }
          }
          const expectedUnknownOnly = [...expectedUnknown].filter((t) => !expectedConfirmed.has(t));
          expect(new Set(actual.confirmedUsers)).toEqual(expectedConfirmed);
          expect(new Set(actual.unknownUsers)).toEqual(new Set(expectedUnknownOnly));
          expect(new Set(actual.users)).toEqual(new Set([...expectedConfirmed, ...expectedUnknownOnly]));
          expect(actual.hasExternal).toBe(expectedExternal);
        },
      ),
      { numRuns: dstRunCount(50) },
    );
  });

  it("reuses one canonical path cache and avoids O(N*M) rescans across growing active/worktree counts", async () => {
    const measure = async (size: number) => {
      const canonicalCalls = new Map<string, number>();
      const base = new Map<string, Promise<string>>();
      const canonical = (value: string): Promise<string> => {
        let pending = base.get(value);
        if (!pending) {
          canonicalCalls.set(value, (canonicalCalls.get(value) ?? 0) + 1);
          pending = Promise.resolve(path.resolve(value));
          base.set(value, pending);
        }
        return pending;
      };
      const activeThreads = Array.from({ length: size }, (_, i) =>
        makeThread(`active-${i}`, { projectKey: `/dst-model/repo/active-${i}/nested` }),
      );
      const worktrees = Array.from({ length: size }, (_, i) =>
        i % 2 === 0 ? `/dst-model/repo/active-${i}` : `/dst-model/repo/archived-${i}`,
      );
      const index = await buildCanonicalArchiveOwnershipIndex(
        { activeThreads, archivedThreads: [] },
        { canonical },
      );
      let confirmedHits = 0;
      for (const worktree of worktrees) {
        const result = await lookupCanonicalArchiveOwnership(index, worktree);
        if (result.confirmedUsers.length > 0) confirmedHits += 1;
      }
      const totalUniqueResolutions = [...canonicalCalls.values()].reduce((a, b) => a + b, 0);
      return { totalUniqueResolutions, confirmedHits };
    };

    const small = await measure(40);
    const medium = await measure(80);
    const large = await measure(160);

    // Every unique path is resolved once (size active + size worktrees = 2 * size).
    expect(small).toEqual({ totalUniqueResolutions: 80, confirmedHits: 20 });
    expect(medium).toEqual({ totalUniqueResolutions: 160, confirmedHits: 40 });
    expect(large).toEqual({ totalUniqueResolutions: 320, confirmedHits: 80 });
    expect(large.totalUniqueResolutions / small.totalUniqueResolutions).toBe(4);
  });
});

describe("archive workspace admission & reference release (DST)", () => {
  it("never certifies disjoint from a stale refresh generation or an empty unknown path under scheduler interleavings", async () => {
    realpathMock.aliases.clear();
    const pathChoice = fc.constantFrom(
      [] as string[],
      ["/dst-model/other"],
      ["/dst-model/target"],
      ["/dst-model/target/nested"],
    );
    const stepArb = fc.oneof(
      fc.record({ kind: fc.constant("mutate" as const), paths: pathChoice, fail: fc.boolean() }),
      fc.record({ kind: fc.constant("invalidate" as const), paths: pathChoice, fail: fc.boolean() }),
      fc.constant({ kind: "check" as const }),
    );

    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.array(stepArb, { minLength: 1, maxLength: 10 }),
        async (scheduler, steps) => {
          const scope = new ArchiveWorkspaceAdmission("codex:owner", "/dst-model/target");
          const ownership = new ArchiveWorkspaceOwnership(() => [scope]);
          let inFlight = 0;
          let latestExpected: { paths: readonly string[]; fail: boolean } | undefined;
          let mutated = false;

          for (const step of steps) {
            if (step.kind === "mutate" || step.kind === "invalidate") {
              mutated = true;
              const obs = step.kind === "mutate"
                ? ownership.beginMutation("codex:other", false)()
                : ownership.invalidate("codex:other", "observed");
              latestExpected = { paths: step.paths, fail: step.fail };
              inFlight += 1;
              void ownership.refresh(obs, async () => {
                await scheduler.schedule(
                  Promise.resolve(),
                  `refresh:${step.kind}:${step.fail ? "fail" : step.paths.join(",")}`,
                );
                if (step.fail) throw new Error("read failed");
                return step.paths;
              }).finally(() => {
                inFlight -= 1;
              });
            } else {
              // While a refresh is still pending, assertCurrent must never admit removal.
              if (inFlight > 0) {
                expect(() => scope.assertCurrent([])).toThrow(/workspace state changed/);
              }
            }
          }

          await drainSchedulerUntil(scheduler, () => inFlight === 0);
          if (!mutated || !latestExpected) return;
          const allDisjoint = steps.every((step) =>
            step.kind === "check"
            || (!step.fail && step.paths.length > 0 && step.paths.every((value) =>
              value !== "/dst-model/target" && !value.startsWith("/dst-model/target/"),
            )),
          );
          const latestMustBlock = latestExpected.fail
            || latestExpected.paths.length === 0
            || latestExpected.paths.some((value) => value === "/dst-model/target" || value.startsWith("/dst-model/target/"));
          if (latestMustBlock) {
            expect(() => scope.assertCurrent([])).toThrow(/workspace state changed/);
          } else if (allDisjoint) {
            expect(() => scope.assertCurrent([])).not.toThrow();
          }
        },
      ),
      { numRuns: dstRunCount(40) },
    );
  });

  it("never releases a deferred worktree blocker from a stale observation generation under scheduler interleavings", async () => {
    realpathMock.aliases.clear();
    const refs = new ArchiveWorktreeReferences();
    const intent = {
      backend: "codex" as const,
      threadId: "owner-1",
      archivedAt: 1,
      codexRolloutMissing: false,
      messagingCleanup: {},
    };
    await refs.retain(intent, { worktreePath: "/dst-model/target", blockers: ["codex:blocker"] });

    await fc.assert(
      fc.asyncProperty(fc.scheduler(), async (scheduler) => {
        const localRefs = new ArchiveWorktreeReferences();
        await localRefs.retain(intent, { worktreePath: "/dst-model/target", blockers: ["codex:blocker"] });
        const gen1 = localRefs.beginObservation("codex:blocker");
        const gen2 = localRefs.beginObservation("codex:blocker");
        let staleReleased: number | undefined;
        let currentReleased: number | undefined;
        const p1 = scheduler.schedule(
          localRefs.observe("codex:blocker", gen1, ["/dst-model/other"]),
          "stale-disjoint-observe",
        ).then((ready) => { staleReleased = ready.length; });
        const p2 = scheduler.schedule(
          localRefs.observe("codex:blocker", gen2, ["/dst-model/target"]),
          "current-holding-observe",
        ).then((ready) => { currentReleased = ready.length; });
        await drainSchedulerUntil(scheduler, () => staleReleased !== undefined && currentReleased !== undefined);
        await Promise.all([p1, p2]);
        expect(staleReleased).toBe(0);
        expect(currentReleased).toBe(0);
        expect(localRefs.readyIntents()).toEqual([]);
        expect(localRefs.hasReference("codex:blocker")).toBe(true);
      }),
      { numRuns: dstRunCount(20) },
    );
  });
});
