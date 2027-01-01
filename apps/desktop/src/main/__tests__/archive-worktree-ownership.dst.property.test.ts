import fc from "fast-check";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { buildThreadIdentityKey, type ThreadOverlayState } from "@pwragent/shared/contracts/navigation";
import type { AppServerThreadSummary } from "@pwragent/shared/contracts/normalized-app-server";
import { ArchiveCleanupInventory } from "../app-server/archive-cleanup-inventory";
import type { ArchiveCleanupContext } from "../app-server/archive-cleanup-queue";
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

vi.mock("../log", () => ({
  getMainLogger: () => ({ debug() {}, info() {}, warn() {}, error() {} }),
}));

const realpathMock = vi.hoisted(() => ({
  aliases: new Map<string, string>(),
  unreadable: new Set<string>(),
  calls: 0,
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
      realpathMock.calls += 1;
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
          const unknownWorkspaceThreadKeys = new Set<string>();
          specs.forEach((spec, index) => {
            const thread = makeThread(`t-${index}`, {
              projectKey: spec.projectKey,
              linkedPaths: spec.linkedPaths,
              externalPaths: spec.externalPaths,
            });
            activeThreads.push(thread);
            if (spec.unknownProviderWorkspace) {
              unknownWorkspaceThreadKeys.add(buildThreadIdentityKey(thread.source, thread.id));
            }
          });

          // Simulate repair enrichment splicing cloned thread objects into activeThreads.
          const splicedActiveThreads = activeThreads.map((thread) => ({ ...thread }));
          const index = await buildCanonicalArchiveOwnershipIndex(
            { activeThreads: splicedActiveThreads, archivedThreads: [], unknownWorkspaceThreadKeys },
            { canonical },
          );
          const actual = await lookupCanonicalArchiveOwnership(index, queryPath);

          // Brute-force reference oracle.
          const queryKey = await canonical(queryPath);
          const expectedConfirmed = new Set<AppServerThreadSummary>();
          const expectedUnknown = new Set<AppServerThreadSummary>();
          let expectedExternal = false;
          for (const thread of splicedActiveThreads) {
            const rawPaths = [
              thread.projectKey,
              ...thread.linkedDirectories.flatMap((dir) => [dir.worktreePath, dir.path]),
            ].filter((v): v is string => Boolean(v));
            if (!rawPaths.length || unknownWorkspaceThreadKeys.has(buildThreadIdentityKey(thread.source, thread.id))) {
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

  it("reuses the default canonicalWorktreePaths cache and performs O(1) map lookups without O(N*M) rescans", async () => {
    realpathMock.aliases.clear();
    realpathMock.aliases.set("/dst-model/alias-0", "/dst-model/repo/active-0");

    const measure = async (size: number) => {
      realpathMock.calls = 0;
      const activeThreads = Array.from({ length: size }, (_, i) =>
        makeThread(`active-${i}`, { projectKey: `/dst-model/repo/active-${i}` }),
      );
      // Half overlap active thread paths directly (must hit cached realpath with 0 new calls),
      // half are archived paths queried twice (second pass must also hit cached realpath).
      const worktrees = Array.from({ length: size }, (_, i) =>
        i % 2 === 0 ? `/dst-model/repo/active-${i}` : `/dst-model/repo/archived-${i}`,
      );
      const index = await buildCanonicalArchiveOwnershipIndex({ activeThreads, archivedThreads: [] });
      const callsAfterBuild = realpathMock.calls;

      const getSpy = vi.spyOn(index.activeUnder, "get");
      const iterSpy = vi.spyOn(index.activeUnder, Symbol.iterator);
      const entriesSpy = vi.spyOn(index.activeUnder, "entries");
      const keysSpy = vi.spyOn(index.activeUnder, "keys");
      const valuesSpy = vi.spyOn(index.activeUnder, "values");
      const forEachSpy = vi.spyOn(index.activeUnder, "forEach");

      let confirmedHits = 0;
      for (const worktree of worktrees) {
        const result = await lookupCanonicalArchiveOwnership(index, worktree);
        if (result.confirmedUsers.length > 0) confirmedHits += 1;
      }
      const callsAfterFirstLookupPass = realpathMock.calls;
      // Second lookup pass over the exact same worktrees must make 0 additional realpath calls.
      for (const worktree of worktrees) {
        await lookupCanonicalArchiveOwnership(index, worktree);
      }
      const callsAfterSecondLookupPass = realpathMock.calls;

      const mapScanCount = iterSpy.mock.calls.length
        + entriesSpy.mock.calls.length
        + keysSpy.mock.calls.length
        + valuesSpy.mock.calls.length
        + forEachSpy.mock.calls.length;
      return {
        callsAfterBuild,
        firstPassNewCalls: callsAfterFirstLookupPass - callsAfterBuild,
        secondPassNewCalls: callsAfterSecondLookupPass - callsAfterFirstLookupPass,
        getCalls: getSpy.mock.calls.length,
        mapScanCount,
        confirmedHits,
      };
    };

    const small = await measure(40);
    const medium = await measure(80);
    const large = await measure(160);

    // Every overlapping active path is already cached from build, so first pass only resolves
    // the size/2 archived paths, and the second pass makes 0 realpath calls.
    expect(small).toEqual({
      callsAfterBuild: 40,
      firstPassNewCalls: 20,
      secondPassNewCalls: 0,
      getCalls: 80,
      mapScanCount: 0,
      confirmedHits: 20,
    });
    expect(medium).toEqual({
      callsAfterBuild: 80,
      firstPassNewCalls: 40,
      secondPassNewCalls: 0,
      getCalls: 160,
      mapScanCount: 0,
      confirmedHits: 40,
    });
    expect(large).toEqual({
      callsAfterBuild: 160,
      firstPassNewCalls: 80,
      secondPassNewCalls: 0,
      getCalls: 320,
      mapScanCount: 0,
      confirmedHits: 80,
    });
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

  it("never admits removal when an external restore, Codex user, overlay attach, or Claude session lands before admission completes under scheduler interleavings", async () => {
    realpathMock.aliases.clear();
    type ConcurrentEvent =
      | "external-restore"
      | "external-codex-user"
      | "external-overlay-attach"
      | "external-claude-user"
      | "unrelated-activity";
    const eventArb = fc.constantFrom<ConcurrentEvent>(
      "external-restore",
      "external-codex-user",
      "external-overlay-attach",
      "external-claude-user",
      "unrelated-activity",
    );

    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.array(eventArb, { minLength: 1, maxLength: 5 }),
        async (scheduler, events) => {
          const targetWt = "/dst-model/wt-target";
          let clock = 2_000;
          let overlayToken = "ov-0";
          let claudeToken = "cl-0";
          const codexRows = new Map<string, { thread: AppServerThreadSummary; archived: boolean; updatedAt: number }>([
            ["target", {
              thread: makeThread("target", { projectKey: targetWt }),
              archived: true,
              updatedAt: 1_000,
            }],
            ["unrelated-0", {
              thread: makeThread("unrelated-0", { projectKey: "/dst-model/unrelated-0" }),
              archived: false,
              updatedAt: 1_001,
            }],
          ]);
          const overlays = new Map<string, ThreadOverlayState>();
          const claudeActive: AppServerThreadSummary[] = [];

          // Track per-source mutation sequences, per-source final admission checks,
          // and the last pacing/enrichment boundary during admission.
          let opSeq = 0;
          let codexBlockingSeq: number | undefined;
          let overlayBlockingSeq: number | undefined;
          let claudeBlockingSeq: number | undefined;
          let lastCodexCheckSeq = 0;
          let lastOverlayCheckSeq = 0;
          let lastClaudeCheckSeq = 0;
          let lastPacingOrEnrichSeq = 0;
          let inAdmission = false;

          const markCodexBlocking = () => {
            opSeq += 1;
            if (codexBlockingSeq === undefined) codexBlockingSeq = opSeq;
          };
          const markOverlayBlocking = () => {
            opSeq += 1;
            if (overlayBlockingSeq === undefined) overlayBlockingSeq = opSeq;
          };
          const markClaudeBlocking = () => {
            opSeq += 1;
            if (claudeBlockingSeq === undefined) claudeBlockingSeq = opSeq;
          };
          const markCodexCheck = () => {
            opSeq += 1;
            if (inAdmission) lastCodexCheckSeq = opSeq;
          };
          const markOverlayCheck = () => {
            opSeq += 1;
            if (inAdmission) lastOverlayCheckSeq = opSeq;
          };
          const markClaudeCheck = () => {
            opSeq += 1;
            if (inAdmission) lastClaudeCheckSeq = opSeq;
          };
          const markPacingOrEnrich = () => {
            opSeq += 1;
            if (inAdmission) lastPacingOrEnrichSeq = opSeq;
          };

          const inventory = new ArchiveCleanupInventory(
            {
              providers: {
                codex: {
                  archiveCleanupRecencyReads: true,
                  listArchiveCleanupThreadsPage: async (params: {
                    archived: boolean;
                    cwd?: string;
                    cursor?: string;
                    limit: number;
                    sortKey?: "created_at" | "updated_at";
                  }) => {
                    await scheduler.schedule(Promise.resolve(), `codex:list:${params.archived}:${params.sortKey ?? "created"}`);
                    markCodexCheck();
                    const all = [...codexRows.values()]
                      .filter((row) => row.archived === params.archived && (!params.cwd || row.thread.projectKey === params.cwd))
                      .sort((left, right) => params.sortKey === "updated_at" ? right.updatedAt - left.updatedAt : 0);
                    const offset = Number(params.cursor ?? 0);
                    const slice = all.slice(offset, offset + params.limit);
                    return {
                      threads: slice.map((row) => ({ ...row.thread, updatedAt: row.updatedAt })),
                      nextCursor: offset + slice.length < all.length ? String(offset + slice.length) : undefined,
                    };
                  },
                  enrichArchiveCleanupThreads: async (
                    threads: AppServerThreadSummary[],
                    params: { directoryFilter?: (cwd: string | undefined) => Promise<boolean> },
                  ) => {
                    await scheduler.schedule(Promise.resolve(), "codex:enrich");
                    markPacingOrEnrich();
                    return await Promise.all(threads.map(async (row) => {
                      if (!row.projectKey || (params.directoryFilter && !await params.directoryFilter(row.projectKey))) {
                        return row;
                      }
                      return {
                        ...row,
                        linkedDirectories: row.projectKey === targetWt
                          ? [{ id: targetWt, kind: "worktree" as const, label: "repo", path: "/dst-model/repo", worktreePath: targetWt }]
                          : row.linkedDirectories,
                      };
                    }));
                  },
                  readArchiveCleanupThreadSummary: async (threadId: string) => {
                    await scheduler.schedule(Promise.resolve(), `codex:read:${threadId}`);
                    const row = codexRows.get(threadId);
                    if (!row) throw new Error("missing");
                    return { ...row.thread, updatedAt: row.updatedAt };
                  },
                },
                acp: {
                  archiveCleanupBackendIds: async () => [],
                  listArchiveCleanupSessionsPage: () => ({ sessions: [], nextCursor: undefined }),
                  sessionToThreadSummary: (session: unknown) => session as AppServerThreadSummary,
                  getSession: () => undefined,
                },
                claude: {
                  archiveCleanupChangeToken: async () => {
                    markClaudeCheck();
                    return claudeToken;
                  },
                  listThreads: async ({ archived }: { archived: boolean }) => {
                    await scheduler.schedule(Promise.resolve(), `claude:list:${archived}`);
                    markClaudeCheck();
                    return archived ? [] : [...claudeActive];
                  },
                  readListedThreadSummary: async () => undefined,
                },
              },
              stores: {
                archive: {
                  readArchiveCleanupChangeToken: () => {
                    markOverlayCheck();
                    return overlayToken;
                  },
                  getArchiveCleanupOverlayStates: async ({ threadIds }: { threadIds: string[] }) => {
                    await scheduler.schedule(Promise.resolve(), "overlay:read");
                    return Object.fromEntries(threadIds.map((id) => [id, overlays.get(id)]));
                  },
                },
                threads: {
                  getThreadOverlayStates: async ({ threadIds }: { threadIds: string[] }) => {
                    await scheduler.schedule(Promise.resolve(), "overlay:read-fallback");
                    return Object.fromEntries(threadIds.map((id) => [id, overlays.get(id)]));
                  },
                },
              },
            } as never,
            () => ({
              acpWorktreeRepositoryResolver: async (cwd) =>
                cwd === targetWt
                  ? { id: targetWt, kind: "worktree", label: "repo", path: "/dst-model/repo", worktreePath: targetWt }
                  : undefined,
              isBootstrapModeFn: () => false,
              isCodexBootstrapDeferredFn: () => false,
              pendingStartedThreads: new Map(),
              runtimeInstanceId: "dst-instance",
              listThreads: async () => [],
              invalidateThreadListCache: () => {},
              withPendingStartedThreads: (_backend, threads) => threads,
            }),
            () => 1,
          );

          const batch = {};
          const context: ArchiveCleanupContext = {
            batch,
            assertCurrent() {},
            checkpoint: async () => {
              await scheduler.schedule(Promise.resolve(), "cleanup:checkpoint");
              markPacingOrEnrich();
            },
            settleCheckpoint: async () => {},
          };

          // Build the batch fleet index with target archived (preliminary discovery).
          let preDone = false;
          const prePromise = inventory.findThreadForArchiveCleanup({
            backend: "codex",
            threadId: "target",
            context,
          }).finally(() => { preDone = true; });
          await drainSchedulerUntil(scheduler, () => preDone);
          await prePromise;

          // Now run removal admission concurrently with scheduler-interleaved external events.
          inAdmission = true;
          let admissionDone = false;
          let eventsDone = 0;
          let admissionError: unknown;
          let admissionResult: Awaited<ReturnType<ArchiveCleanupInventory["findThreadForArchiveCleanup"]>> | undefined;

          const scope = new ArchiveWorkspaceAdmission("codex:target", targetWt);
          const admissionPromise = inventory.findThreadForArchiveCleanup({
            backend: "codex",
            threadId: "target",
            context,
            ownershipScope: targetWt,
            removalAdmission: scope,
          }).then(
            (res) => { admissionResult = res; },
            (err) => { admissionError = err; },
          ).finally(() => { admissionDone = true; });

          const eventPromises = events.map((event, index) =>
            scheduler.schedule(Promise.resolve(), `event:${index}:${event}`).then(() => {
              if (event === "external-restore") {
                const row = codexRows.get("target")!;
                row.archived = false;
                row.updatedAt = ++clock;
                markCodexBlocking();
              } else if (event === "external-codex-user") {
                const id = `ext-codex-${index}`;
                codexRows.set(id, {
                  thread: makeThread(id, { projectKey: targetWt }),
                  archived: false,
                  updatedAt: ++clock,
                });
                markCodexBlocking();
              } else if (event === "external-overlay-attach") {
                overlays.set("unrelated-0", {
                  backend: "codex",
                  threadId: "unrelated-0",
                  extraLinkedDirectories: [{
                    id: targetWt,
                    kind: "worktree",
                    label: "repo",
                    path: "/dst-model/repo",
                    worktreePath: targetWt,
                  }],
                });
                overlayToken = `ov-${++clock}`;
                markOverlayBlocking();
              } else if (event === "external-claude-user") {
                claudeActive.push({
                  ...makeThread(`ext-claude-${index}`, { projectKey: targetWt }),
                  source: "claude",
                });
                claudeToken = `cl-${++clock}`;
                markClaudeBlocking();
              } else {
                const id = `unrelated-extra-${index}`;
                codexRows.set(id, {
                  thread: makeThread(id, { projectKey: `/dst-model/unrelated-${index + 10}` }),
                  archived: false,
                  updatedAt: ++clock,
                });
                inventory.noteArchiveFleetChange({ backend: "codex", threadId: id }, "provider", "unrelated");
              }
            }).finally(() => { eventsDone += 1; }),
          );

          await drainSchedulerUntil(scheduler, () => admissionDone && eventsDone === events.length);
          await Promise.all([admissionPromise, ...eventPromises]);

          const hasBlockingEvent = events.some((event) => event !== "unrelated-activity");
          if (!admissionError) {
            // Whenever admission returns without error, its final Codex, overlay,
            // and Claude checks must all follow the last pacing checkpoint and
            // Git enrichment boundary.
            expect(lastCodexCheckSeq, "final Codex check must follow pacing/enrichment").toBeGreaterThan(lastPacingOrEnrichSeq);
            expect(lastOverlayCheckSeq, "final overlay check must follow pacing/enrichment").toBeGreaterThan(lastPacingOrEnrichSeq);
            expect(lastClaudeCheckSeq, "final Claude check must follow pacing/enrichment").toBeGreaterThan(lastPacingOrEnrichSeq);
          }

          if (!hasBlockingEvent) {
            expect(admissionError).toBeUndefined();
            expect(admissionResult?.thread.id).toBe("target");
            const activeOnTarget = (admissionResult?.activeThreads ?? []).filter(
              (thread) =>
                thread.projectKey === targetWt
                || thread.linkedDirectories.some((dir) => (dir.worktreePath ?? dir.path) === targetWt),
            );
            expect(activeOnTarget).toEqual([]);
          } else {
            // Check each source against its own final admission check sequence so
            // mutations landing after a source's final read cannot cause false
            // failures while any earlier blocking event must be detected.
            const codexBeforeFinalCheck = codexBlockingSeq !== undefined && codexBlockingSeq < lastCodexCheckSeq;
            const overlayBeforeFinalCheck = overlayBlockingSeq !== undefined && overlayBlockingSeq < lastOverlayCheckSeq;
            const claudeBeforeFinalCheck = claudeBlockingSeq !== undefined && claudeBlockingSeq < lastClaudeCheckSeq;
            if ((codexBeforeFinalCheck || overlayBeforeFinalCheck || claudeBeforeFinalCheck) && !admissionError) {
              const activeOnTarget = (admissionResult?.activeThreads ?? []).filter(
                (thread) =>
                  thread.projectKey === targetWt
                  || thread.linkedDirectories.some((dir) => (dir.worktreePath ?? dir.path) === targetWt),
              );
              expect(
                activeOnTarget.length,
                `admission missed blocking event before final check (${events.join(", ")})`,
              ).toBeGreaterThan(0);
            }
          }
        },
      ),
      { numRuns: dstRunCount(20) },
    );
  });
});
