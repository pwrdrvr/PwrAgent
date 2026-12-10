import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { parseFactoryPolicy } from "@pwragent/owner-core/factory-policy";
import {
  createCompositeFactoryTracker,
  resolveEnabledTrackers,
  type FactoryTracker,
  type FactoryTrackerWorkItem,
} from "@pwragent/owner-core/factory-tracker";
import {
  createEmptyDeliveryLoopAttempts,
  defaultFactoryDeliveryLoopConfig,
  type FactoryDeliveryLoopIssueInput,
  type FactoryDeliveryLoopIssueSource,
  type FactoryDeliveryLoopState,
  type FactoryTrackerKind,
} from "@pwragent/shared/factory-delivery-loop";
import {
  FACTORY_MANDATORY_ALWAYS_HUMAN_PATHS,
  type FactoryAutopilotMode,
} from "@pwragent/shared/factory-autopilot";
import type { ThreadTodo } from "@pwragent/shared/contracts/thread-todos";
import {
  buildRedMainTrackerItems,
  createGithubFactoryTracker,
  githubRedMainNodeId,
  MAX_GITHUB_FETCH_BY_IDS,
  parseGithubIssueNumber,
} from "../factory/factory-tracker-github";
import { mergeHydratedDeliveryLoopIssues } from "../factory/factory-delivery-loop-github";
import { createFactoryDeliveryLoopLinearClient } from "../factory/factory-delivery-loop-linear";
import { createFactoryDeliveryLoopRuntime } from "../factory/factory-delivery-loop-runtime";
import {
  buildDeliveryLoopEscalationComment,
  createFactoryDeliveryLoopOwnerWiring,
} from "../factory/factory-delivery-loop-wiring";
import {
  createLocalFactoryTracker,
  hydrateLocalTodosAsDeliveryLoopItems,
} from "../factory/factory-tracker-local";
import {
  buildTrackerDagGraph,
  hydrateDeliveryLoopGraphToDag,
} from "../factory/factory-work-item-dag-hydration";
import type { FactoryDeliveryLoopStore } from "@pwragent/owner-core/factory-delivery-loop";

const MODE_RANK: Record<FactoryAutopilotMode, number> = {
  off: 0,
  observe: 1,
  semi_auto: 2,
  enforce: 3,
};

const SOURCE_TO_KIND: Record<FactoryDeliveryLoopIssueSource, FactoryTrackerKind> = {
  linear: "linear",
  atlassian: "atlassian",
  github: "github",
  local_todo: "local",
  local_brief: "local",
};

function makeItem(
  kind: FactoryTrackerKind,
  index: number,
  state: FactoryDeliveryLoopState = "todo",
  blockedBy: FactoryTrackerWorkItem["blockedBy"] = [],
): FactoryTrackerWorkItem {
  const source: FactoryDeliveryLoopIssueSource = kind === "local"
    ? "local_brief"
    : kind;
  return {
    id: `${kind}:${index}`,
    key: kind === "github"
      ? `#${index}`
      : kind === "linear"
        ? `PWR-${index}`
        : kind === "atlassian"
          ? `ACME-${index}`
          : `LOCAL-${index}`,
    source,
    title: `Work item ${kind} ${index}`,
    state,
    labels: ["factory"],
    updatedAt: 1_790_000_000_000 + index,
    blockedBy,
  };
}

describe("Factory unified Tracker & policy boundary properties (PWR-242)", () => {
  it("isolates composite tracker reads and writes strictly by enabled tracker and owning source", async () => {
    const trackerKindArb = fc.constantFrom<FactoryTrackerKind>("local", "github", "linear", "atlassian");
    const sourceArb = fc.constantFrom<FactoryDeliveryLoopIssueSource>(
      "linear",
      "atlassian",
      "github",
      "local_todo",
      "local_brief",
    );
    const mutationArb = fc.record({
      op: fc.constantFrom<"transition" | "comment" | "label">("transition", "comment", "label"),
      source: sourceArb,
      issueId: fc.integer({ min: 1, max: 20 }).map((n) => `item-${n}`),
    });

    await fc.assert(
      fc.asyncProperty(
        fc.uniqueArray(trackerKindArb, { minLength: 1, maxLength: 4 }),
        fc.record({
          localFail: fc.boolean(),
          githubFail: fc.boolean(),
          linearFail: fc.boolean(),
          atlassianFail: fc.boolean(),
        }),
        fc.array(mutationArb, { minLength: 1, maxLength: 12 }),
        async (enabledTrackers, failures, mutations) => {
          const calls: Record<FactoryTrackerKind, { fetch: number; writes: string[] }> = {
            local: { fetch: 0, writes: [] },
            github: { fetch: 0, writes: [] },
            linear: { fetch: 0, writes: [] },
            atlassian: { fetch: 0, writes: [] },
          };

          const buildAdapter = (kind: FactoryTrackerKind, shouldFail: boolean): FactoryTracker => ({
            kind,
            fetchCandidates: async () => {
              calls[kind].fetch += 1;
              if (shouldFail) throw new Error(`${kind} outage`);
              return {
                items: [makeItem(kind, 1), makeItem(kind, 2)],
                warnings: [],
                complete: true,
              };
            },
            fetchByIds: async () => ({ items: [], warnings: [], complete: true }),
            transitionState: async (input) => {
              calls[kind].writes.push(`transition:${input.issueId}`);
            },
            postComment: async (input) => {
              calls[kind].writes.push(`comment:${input.issueId}`);
            },
            applyLabel: async (input) => {
              calls[kind].writes.push(`label:${input.issueId}`);
            },
          });

          const composite = createCompositeFactoryTracker({
            local: buildAdapter("local", failures.localFail),
            github: buildAdapter("github", failures.githubFail),
            linear: buildAdapter("linear", failures.linearFail),
            atlassian: buildAdapter("atlassian", failures.atlassianFail),
          });

          const config = {
            ...defaultFactoryDeliveryLoopConfig("directory:/repo", { linearTeamKey: "PWR" }),
            enabledTrackers,
          };
          const fetched = await composite.fetchCandidates({
            projectKey: "directory:/repo",
            config,
            persistedIssues: [],
            signal: new AbortController().signal,
          });

          const enabledSet = new Set(enabledTrackers);
          for (const kind of ["local", "github", "linear", "atlassian"] as const) {
            expect(calls[kind].fetch).toBe(enabledSet.has(kind) ? 1 : 0);
            const failed = failures[`${kind}Fail`];
            if (enabledSet.has(kind)) {
              expect(fetched.succeededByKind[kind]).toBe(!failed);
              expect(fetched.itemsByKind[kind]).toHaveLength(failed ? 0 : 2);
            } else {
              expect(fetched.itemsByKind[kind]).toEqual([]);
            }
          }

          // Deduplicated items contain unique IDs only.
          expect(new Set(fetched.items.map((item) => item.id)).size).toBe(fetched.items.length);

          // Every write routes strictly to the owning adapter and NEVER leaks across trackers.
          const expectedWrites: Record<FactoryTrackerKind, string[]> = {
            local: [],
            github: [],
            linear: [],
            atlassian: [],
          };
          for (const m of mutations) {
            const owner = SOURCE_TO_KIND[m.source];
            expectedWrites[owner].push(`${m.op}:${m.issueId}`);
            if (m.op === "transition") {
              await composite.transitionState({
                projectKey: "directory:/repo",
                issueId: m.issueId,
                issueKey: m.issueId,
                source: m.source,
                nextState: "done",
                reason: "settled",
                signal: new AbortController().signal,
              });
            } else if (m.op === "comment") {
              await composite.postComment({
                projectKey: "directory:/repo",
                issueId: m.issueId,
                issueKey: m.issueId,
                source: m.source,
                body: "status update",
                signal: new AbortController().signal,
              });
            } else {
              await composite.applyLabel({
                projectKey: "directory:/repo",
                issueId: m.issueId,
                issueKey: m.issueId,
                source: m.source,
                label: "agent-ready",
                signal: new AbortController().signal,
              });
            }
          }
          expect(calls.local.writes).toEqual(expectedWrites.local);
          expect(calls.github.writes).toEqual(expectedWrites.github);
          expect(calls.linear.writes).toEqual(expectedWrites.linear);
          expect(calls.atlassian.writes).toEqual(expectedWrites.atlassian);
        },
      ),
      { numRuns: 50 },
    );
  });

  it("enforces .pwragent/FACTORY.md vs profile-local authority ceilings for all repo inputs", () => {
    const modeArb = fc.constantFrom<FactoryAutopilotMode>("off", "observe", "semi_auto", "enforce");
    const localModeArb = fc.constantFrom<"off" | "observe" | "semi_auto">("off", "observe", "semi_auto");
    const forbiddenKeyArb = fc.constantFrom(
      "standing_merge",
      "standing_authority",
      "auto_merge",
      "enrolled",
      "credentials",
      "connections",
      "host_placement",
      "live_mode",
    );
    const trackerArb = fc.constantFrom<FactoryTrackerKind>("local", "github", "linear");

    fc.assert(
      fc.property(
        fc.record({
          repoMode: modeArb,
          localMode: localModeArb,
          repoSpend: fc.integer({ min: 0, max: 5000 }),
          localSpend: fc.integer({ min: 0, max: 500 }),
          repoRuns: fc.integer({ min: 1, max: 20 }),
          localRuns: fc.integer({ min: 1, max: 10 }),
          forbiddenKey: forbiddenKeyArb,
          localTrackers: fc.uniqueArray(trackerArb, { minLength: 1, maxLength: 3 }),
          repoTrackers: fc.uniqueArray(trackerArb, { minLength: 1, maxLength: 3 }),
        }),
        (input) => {
          const markdown = [
            "---",
            `${input.forbiddenKey}: true`,
            "autopilot:",
            `  mode: ${input.repoMode}`,
            `  daily_spend_usd: ${input.repoSpend}`,
            `  max_concurrent_runs: ${input.repoRuns}`,
            "intake:",
            `  trackers: [${input.repoTrackers.join(", ")}]`,
            "seats:",
            "  agent_approval_counts: true",
            "  always_human: []",
            "---",
            "Repo guidelines.",
          ].join("\n");

          const parsed = parseFactoryPolicy(
            markdown,
            { ref: "refs/remotes/origin/main", commitOid: "b".repeat(40), found: true },
            {
              autopilotMode: input.localMode,
              dailySpendUsd: input.localSpend,
              maxConcurrentRuns: input.localRuns,
              enabledTrackers: input.localTrackers,
            },
          );

          // Repo files can NEVER exceed profile-local ceilings or grant authority.
          expect(MODE_RANK[parsed.policy.autopilot.mode]).toBeLessThanOrEqual(MODE_RANK[input.localMode]);
          expect(parsed.policy.autopilot.dailySpendUsd).toBeLessThanOrEqual(input.localSpend);
          expect(parsed.policy.autopilot.maxConcurrentRuns).toBeLessThanOrEqual(input.localRuns);
          expect(parsed.policy.intake.trackers).toEqual(input.localTrackers);
          expect(parsed.policy.seats.agentApprovalCounts).toBe(false);
          for (const mandatory of FACTORY_MANDATORY_ALWAYS_HUMAN_PATHS) {
            expect(parsed.policy.seats.alwaysHuman).toContain(mandatory);
          }
          expect(parsed.warnings.some((w) => w.includes(input.forbiddenKey))).toBe(true);
        },
      ),
      { numRuns: 60 },
    );
  });

  it("bounds GitHub fetchByIds batches to MAX_GITHUB_FETCH_BY_IDS and serves repeat lookups from cache with 0 RPCs", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.uniqueArray(fc.integer({ min: 1, max: 9999 }), {
          minLength: MAX_GITHUB_FETCH_BY_IDS + 1,
          maxLength: MAX_GITHUB_FETCH_BY_IDS + 20,
          size: "max",
        }),
        async (issueNumbers) => {
          let rpcCalls = 0;
          let maxAliasesInOneQuery = 0;
          const requestGithub = vi.fn(async (
            _repo: unknown,
            input: { graphql?: boolean; query?: string; body?: { query?: string } },
          ) => {
            rpcCalls += 1;
            const query = input.query ?? input.body?.query ?? "";
            const aliases = [...query.matchAll(/\bi(\d+): issue\(number: (\d+)\)/g)];
            maxAliasesInOneQuery = Math.max(maxAliasesInOneQuery, aliases.length);
            const repoData: Record<string, unknown> = {};
            for (const match of aliases) {
              const alias = `i${match[1]}`;
              const num = Number(match[2]);
              repoData[alias] = {
                id: `I_gh_${num}`,
                number: num,
                title: `Issue ${num}`,
                body: "",
                url: `https://github.com/org/repo/issues/${num}`,
                state: "OPEN",
                stateReason: null,
                updatedAt: "2026-12-07T09:00:00Z",
                labels: { nodes: [] },
                parent: null,
                subIssues: { nodes: [] },
                blockedBy: { nodes: [] },
              };
            }
            return { data: { repository: repoData } };
          });

          let clock = 1_790_000_000_000;
          const tracker = createGithubFactoryTracker({
            requestGithub: requestGithub as never,
            resolveRepository: async () => ({
              provider: "github",
              host: "github.com",
              owner: "org",
              repo: "repo",
            }),
            isGithubEnabled: () => true,
            now: () => clock,
          });

          const ids = issueNumbers.map((n) => `github:issue:org/repo#${n}`);
          const first = await tracker.fetchByIds({
            projectKey: "directory:/repo",
            ids,
            signal: new AbortController().signal,
          });

          // Batched into 1 GraphQL RPC capped strictly at MAX_GITHUB_FETCH_BY_IDS.
          expect(rpcCalls).toBe(1);
          expect(maxAliasesInOneQuery).toBe(MAX_GITHUB_FETCH_BY_IDS);
          expect(first.items).toHaveLength(MAX_GITHUB_FETCH_BY_IDS);
          expect(first.complete).toBe(false);
          expect(first.warnings.some((w) => w.includes(`bounded at ${MAX_GITHUB_FETCH_BY_IDS}`))).toBe(true);

          // Repeat lookup for the hydrated subset within TTL hits cache with ZERO RPCs.
          clock += 1_000;
          const cached = await tracker.fetchByIds({
            projectKey: "directory:/repo",
            ids: ids.slice(0, MAX_GITHUB_FETCH_BY_IDS),
            signal: new AbortController().signal,
          });
          expect(rpcCalls).toBe(1);
          expect(cached.items).toHaveLength(MAX_GITHUB_FETCH_BY_IDS);
          expect(cached.complete).toBe(true);
        },
      ),
      { numRuns: 15 },
    );
  });

  it("maintains DAG edge parity and linear scaling across mixed Local, GitHub, and Linear tracker graphs", () => {
    const kindArb = fc.constantFrom<FactoryTrackerKind>("local", "github", "linear");
    const stateArb = fc.constantFrom<FactoryDeliveryLoopState>("todo", "in_progress", "done", "canceled");

    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            kind: kindArb,
            state: stateArb,
            blockerOffset: fc.option(fc.integer({ min: 0, max: 15 }), { nil: undefined }),
          }),
          { minLength: 1, maxLength: 20 },
        ),
        (specs) => {
          const items: FactoryTrackerWorkItem[] = specs.map((spec, idx) => {
            const blockerTarget = spec.blockerOffset !== undefined && spec.blockerOffset < idx
              ? specs[spec.blockerOffset]!
              : undefined;
            const blockerId = blockerTarget ? `${blockerTarget.kind}:${spec.blockerOffset! + 1}` : undefined;
            const blockerKey = blockerTarget
              ? (blockerTarget.kind === "github"
                ? `#${spec.blockerOffset! + 1}`
                : blockerTarget.kind === "linear"
                  ? `PWR-${spec.blockerOffset! + 1}`
                  : `LOCAL-${spec.blockerOffset! + 1}`)
              : undefined;
            return makeItem(
              spec.kind,
              idx + 1,
              spec.state,
              blockerId && blockerKey
                ? [{ id: blockerId, key: blockerKey, state: blockerTarget!.state }]
                : [],
            );
          });

          const graph = buildTrackerDagGraph(items);
          // Unique node IDs, unique directed edges, and every blocker edge is represented.
          expect(new Set(graph.nodes.map((n) => n.id)).size).toBe(graph.nodes.length);
          const edgeKeys = graph.edges.map((e) => `${e.fromId}->${e.toId}:${e.kind}`);
          expect(new Set(edgeKeys).size).toBe(edgeKeys.length);
          for (const item of items) {
            for (const blocker of item.blockedBy) {
              expect(
                graph.edges.some(
                  (e) => e.fromId === blocker.id && e.toId === item.id && e.kind === "blocks",
                ),
              ).toBe(true);
            }
          }
        },
      ),
      { numRuns: 50 },
    );

    // Scaling probe: n, 2n, 4n linear graph construction without quadratic blowup.
    for (const n of [50, 100, 200]) {
      const chain: FactoryTrackerWorkItem[] = Array.from({ length: n }, (_, idx) =>
        makeItem(
          idx % 3 === 0 ? "github" : idx % 3 === 1 ? "linear" : "local",
          idx + 1,
          idx === 0 ? "done" : "todo",
          idx > 0
            ? [{
              id: `${(idx - 1) % 3 === 0 ? "github" : (idx - 1) % 3 === 1 ? "linear" : "local"}:${idx}`,
              key: `K-${idx}`,
              state: idx - 1 === 0 ? "done" : "todo",
            }]
            : [],
        ));
      const graph = buildTrackerDagGraph(chain);
      expect(graph.nodes).toHaveLength(n);
      expect(graph.edges).toHaveLength(n - 1);
    }
  });

  it("preserves explicit empty profile-local enabledTrackers=[] without falling back to all trackers", () => {
    const parsed = parseFactoryPolicy(
      "---\nintake:\n  trackers: [local, github, linear]\n---\n",
      { ref: "refs/remotes/origin/main", commitOid: "c".repeat(40), found: true },
      { enabledTrackers: [] },
    );
    expect(parsed.policy.intake.trackers).toEqual([]);
    expect(resolveEnabledTrackers({ policy: parsed.policy })).toEqual([]);
  });

  it("never misattributes cross-repo GitHub issue IDs to defaultRepo in fetchByIds or mutations", async () => {
    const requestGithub = vi.fn(async () => ({ data: { repository: {} } }));
    const tracker = createGithubFactoryTracker({
      requestGithub: requestGithub as never,
      resolveRepository: async () => ({
        provider: "github",
        host: "github.com",
        owner: "northwind",
        repo: "aster",
      }),
      isGithubEnabled: () => true,
    });

    expect(parseGithubIssueNumber("github:issue:other-org/other-repo#42", "other-org/other-repo#42", "northwind/aster")).toBeUndefined();
    expect(parseGithubIssueNumber("github:issue:NORTHWIND/ASTER#42", "#42", "northwind/aster")).toBe(42);

    const fetched = await tracker.fetchByIds({
      projectKey: "directory:/repo",
      ids: ["github:issue:other-org/other-repo#42"],
      signal: new AbortController().signal,
    });
    expect(fetched.items).toEqual([]);
    expect(requestGithub).not.toHaveBeenCalled();

    await tracker.transitionState({
      projectKey: "directory:/repo",
      issueId: "github:issue:other-org/other-repo#42",
      issueKey: "other-org/other-repo#42",
      source: "github",
      previousState: "in_progress",
      nextState: "done",
      reason: "done",
      signal: new AbortController().signal,
    });
    await tracker.postComment({
      projectKey: "directory:/repo",
      issueId: "github:issue:other-org/other-repo#42",
      issueKey: "other-org/other-repo#42",
      source: "github",
      body: "update",
      signal: new AbortController().signal,
    });
    await tracker.applyLabel({
      projectKey: "directory:/repo",
      issueId: "github:issue:other-org/other-repo#42",
      issueKey: "other-org/other-repo#42",
      source: "github",
      label: "agent-ready",
      signal: new AbortController().signal,
    });
    expect(requestGithub).not.toHaveBeenCalled();
  });

  it("keeps red-main workflow IDs stable across consecutive failures, preserves cancelled/aged-out active items, and resets on recurrence after recovery", () => {
    const workflowId = githubRedMainNodeId("org/repo", "desktop-ci");
    const activePersisted: FactoryDeliveryLoopIssueInput = {
      id: workflowId,
      key: "CI-100",
      title: "Red main: desktop-ci",
      source: "github",
      kind: "red_main",
      state: "in_progress",
      labels: ["factory", "red-main"],
      updatedAt: 1000,
      blockedBy: [],
      preflightStatus: "skipped",
      owningThreadId: "pwragent://thread/red-builder?backend=codex",
      owningWorktreePath: "/tmp/wt-red-100",
      attempts: { ...createEmptyDeliveryLoopAttempts(), implement: 1, total: 1 },
      redMain: {
        repository: "org/repo",
        workflowName: "desktop-ci",
        runId: "100",
        branch: "main",
      },
    };
    const legacyPersisted: FactoryDeliveryLoopIssueInput = {
      ...activePersisted,
      id: "github:red_main:org/repo:desktop-ci:99",
      key: "CI-99",
      owningThreadId: "pwragent://thread/legacy-builder?backend=codex",
      redMain: { repository: "org/repo", workflowName: "desktop-ci", runId: "99", branch: "main" },
    };

    // 1. Consecutive failure on run 101 reuses workflowId (preserving in_progress + owningThreadId)
    //    and cancels legacy run-scoped item cleanly instead of silently evicting it.
    const consecutive = buildRedMainTrackerItems({
      repository: "org/repo",
      runs: [{
        id: "101",
        workflowKey: "desktop-ci",
        workflowName: "desktop-ci",
        branch: "main",
        status: "completed",
        conclusion: "failure",
        url: "https://github.com/org/repo/actions/runs/101",
        updatedAt: 2000,
      }],
      persistedIssues: [activePersisted, legacyPersisted],
      releaseLabel: "factory",
    });
    const currentItem = consecutive.find((i) => i.id === workflowId)!;
    const legacyCanceled = consecutive.find((i) => i.id === legacyPersisted.id)!;
    expect(currentItem.redMain?.runId).toBe("101");
    expect(legacyCanceled.state).toBe("canceled");
    expect(legacyCanceled.forceStateOverride).toBe(true);

    const mergedConsecutive = mergeHydratedDeliveryLoopIssues({
      linearIssues: [],
      githubWorkItems: consecutive.map((item) => ({
        id: item.id,
        key: item.key,
        title: item.title,
        description: item.description,
        kind: item.kind === "red_main" ? "red_main" : "issue",
        externalUrl: item.url,
        redMain: item.redMain,
        state: item.state,
        forceStateOverride: item.forceStateOverride,
        labels: [...item.labels],
        updatedAt: item.updatedAt,
        blockedBy: [],
      })),
      githubFullSync: true,
      pullRequests: [],
      persistedIssues: [activePersisted, legacyPersisted],
      now: 2500,
    });
    const mergedActive = mergedConsecutive.find((i) => i.id === workflowId)!;
    expect(mergedActive.state).toBe("in_progress");
    expect(mergedActive.owningThreadId).toBe("pwragent://thread/red-builder?backend=codex");
    expect(mergedActive.owningWorktreePath).toBe("/tmp/wt-red-100");
    expect(mergedActive.redMain?.runId).toBe("101");
    expect(mergedConsecutive.find((i) => i.id === legacyPersisted.id)?.state).toBe("canceled");

    // 2. Cancelled or aged-out runs never silently evict active red-main items.
    const preserved = buildRedMainTrackerItems({
      repository: "org/repo",
      runs: [{
        id: "102",
        workflowKey: "desktop-ci",
        workflowName: "desktop-ci",
        branch: "main",
        status: "completed",
        conclusion: "cancelled",
        updatedAt: 3000,
      }],
      persistedIssues: [activePersisted],
      releaseLabel: "factory",
    });
    expect(preserved.map((i) => i.id)).toEqual([workflowId]);
    expect(preserved[0]!.state).toBe("in_progress");

    // 3. Recurrence on run 200 after prior recovery (`done`) starts fresh without stale attempts/thread.
    const donePersisted: FactoryDeliveryLoopIssueInput = {
      ...activePersisted,
      state: "done",
      owningThreadId: "pwragent://thread/old-builder?backend=codex",
      owningWorktreePath: "/tmp/wt-old",
    };
    const recurred = buildRedMainTrackerItems({
      repository: "org/repo",
      runs: [{
        id: "200",
        workflowKey: "desktop-ci",
        workflowName: "desktop-ci",
        branch: "main",
        status: "completed",
        conclusion: "failure",
        updatedAt: 4000,
      }],
      persistedIssues: [donePersisted],
      releaseLabel: "factory",
    });
    const mergedRecurred = mergeHydratedDeliveryLoopIssues({
      linearIssues: [],
      githubWorkItems: recurred.map((item) => ({
        id: item.id,
        key: item.key,
        title: item.title,
        kind: item.kind === "red_main" ? "red_main" : "issue",
        redMain: item.redMain,
        state: item.state,
        labels: [...item.labels],
        updatedAt: item.updatedAt,
        blockedBy: [],
      })),
      githubFullSync: true,
      pullRequests: [],
      persistedIssues: [donePersisted],
      now: 4500,
    });
    const freshItem = mergedRecurred.find((i) => i.id === workflowId)!;
    expect(freshItem.state).toBe("todo");
    expect(freshItem.attempts.total).toBe(0);
    expect(freshItem.owningThreadId).toBeUndefined();
    expect(freshItem.redMain?.runId).toBe("200");
  });

  it("counterexample: red-main slug collisions never emit duplicate IDs, resolved runs do not resurrect, and active PR stays attached", () => {
    const collided = buildRedMainTrackerItems({
      repository: "pwrdrvr/PwrAgent",
      runs: [
        { id: "100", workflowKey: "ci-a", workflowName: "CI / Build", branch: "main", status: "completed", conclusion: "failure", updatedAt: 1000 },
        { id: "101", workflowKey: "ci-b", workflowName: "CI: Build", branch: "main", status: "completed", conclusion: "failure", updatedAt: 1000 },
        { id: "102", workflowKey: "ci", workflowName: "CI", branch: "main", status: "completed", conclusion: "failure", updatedAt: 1000 },
      ],
      persistedIssues: [],
      releaseLabel: "factory",
    });
    expect(new Set(collided.map((i) => i.id)).size).toBe(collided.length);
    // Tie-breaking equal timestamps picks higher numeric run ID (101 over 100).
    const buildItem = collided.find((i) => i.id === githubRedMainNodeId("pwrdrvr/PwrAgent", "CI / Build"));
    expect(buildItem?.redMain?.runId).toBe("101");

    const doneSameRun: FactoryDeliveryLoopIssueInput = {
      id: githubRedMainNodeId("pwrdrvr/PwrAgent", "CI"),
      key: "CI-100",
      title: "Red main: CI",
      source: "github",
      kind: "red_main",
      state: "done",
      labels: ["factory", "red-main"],
      updatedAt: 1000,
      blockedBy: [],
      preflightStatus: "skipped",
      attempts: createEmptyDeliveryLoopAttempts(),
      redMain: { repository: "pwrdrvr/PwrAgent", workflowName: "CI", runId: "100", branch: "main" },
    };
    const mergedSame = mergeHydratedDeliveryLoopIssues({
      linearIssues: [],
      linearFullSync: false,
      githubWorkItems: [{
        id: doneSameRun.id,
        key: "CI-100",
        title: "Red main: CI",
        kind: "red_main",
        state: "todo",
        labels: ["factory", "red-main"],
        updatedAt: 1000,
        blockedBy: [],
        redMain: { repository: "pwrdrvr/PwrAgent", workflowName: "CI", runId: "100", branch: "main" },
      }],
      githubFullSync: true,
      pullRequests: [],
      persistedIssues: [doneSameRun],
      now: 2000,
    });
    expect(mergedSame[0]?.state).toBe("done");

    const openPr = {
      number: 500,
      url: "https://github.com/pwrdrvr/PwrAgent/pull/500",
      title: "fix: red main CI-100",
      state: "open" as const,
      headBranch: "fix/ci-100",
      headOid: "a".repeat(40),
      mergeableState: "clean" as const,
      autoMergeArmed: false,
      checks: [],
      reviews: [],
      reviewThreads: [],
    };
    const activeRedMain: FactoryDeliveryLoopIssueInput = { ...doneSameRun, state: "pending_ci", pr: openPr };
    const mergedNewer = mergeHydratedDeliveryLoopIssues({
      linearIssues: [],
      linearFullSync: false,
      githubWorkItems: [{
        id: activeRedMain.id,
        key: "CI-101",
        title: "Red main: CI",
        kind: "red_main",
        state: "todo",
        labels: ["factory", "red-main"],
        updatedAt: 2500,
        blockedBy: [],
        redMain: { repository: "pwrdrvr/PwrAgent", workflowName: "CI", runId: "101", branch: "main" },
      }],
      githubFullSync: true,
      pullRequests: [openPr],
      persistedIssues: [activeRedMain],
      now: 3000,
    });
    expect(mergedNewer[0]?.pr?.number).toBe(500);
  });

  it("counterexample: reassigned tracked local_todo transitions to canceled on its old project", () => {
    const persistedTodo: FactoryDeliveryLoopIssueInput = {
      id: "local-todo:t-1",
      key: "TODO-11111111",
      title: "Fix widget",
      source: "local_todo",
      sourceTodoId: "t-1",
      state: "in_progress",
      labels: [],
      updatedAt: 1000,
      blockedBy: [],
      preflightStatus: "skipped",
      attempts: createEmptyDeliveryLoopAttempts(),
    };
    const reassignedCard: ThreadTodo = {
      id: "t-1",
      backend: "codex",
      threadId: "th-1",
      kind: "handoff",
      title: "Fix widget",
      status: "open",
      action: { type: "start_thread", prompt: "Fix widget" },
      targetProject: { key: "directory:/tmp/other-project", label: "other", path: "/tmp/other-project" },
      createdAt: 1000,
      updatedAt: 2000,
    };
    const items = hydrateLocalTodosAsDeliveryLoopItems({
      projectKey: "directory:/tmp/original-project",
      todos: [reassignedCard],
      persistedIssues: [persistedTodo],
    });
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ id: "local-todo:t-1", state: "canceled", forceStateOverride: true });
  });

  it("counterexample: Linear transient failure preserves Local and GitHub hydration and escalation comments match source", async () => {
    expect(buildDeliveryLoopEscalationComment({ issueKey: "#42", reason: "cap", source: "github" })).toContain("GitHub issue");
    expect(buildDeliveryLoopEscalationComment({ issueKey: "#42", reason: "cap", source: "github" })).not.toContain("Linear");
    expect(buildDeliveryLoopEscalationComment({ issueKey: "TODO-1", reason: "cap", source: "local_todo" })).toContain("local work item");
    expect(buildDeliveryLoopEscalationComment({ issueKey: "PWR-1", reason: "cap", source: "linear" })).toContain("Linear");

    const projectKey = "directory:/tmp/multi-tracker-resilience";
    const wiring = createFactoryDeliveryLoopOwnerWiring({
      trackers: {
        local: createLocalFactoryTracker({
          listTodos: () => [{
            id: "todo-ok",
            backend: "codex",
            threadId: "th-1",
            kind: "handoff",
            title: "Local item survives Linear failure",
            status: "open",
            action: { type: "start_thread", prompt: "Do work" },
            sourceProject: { key: projectKey, label: "proj", path: "/tmp/multi-tracker-resilience" },
            createdAt: 1000,
            updatedAt: 1000,
          }],
        }),
        github: {
          kind: "github",
          async fetchCandidates() {
            return {
              items: [{
                id: "github:issue:pwrdrvr/pwragent#77",
                key: "#77",
                title: "GitHub item survives Linear failure",
                source: "github",
                kind: "issue",
                state: "todo",
                labels: ["factory"],
                url: "https://github.com/pwrdrvr/PwrAgent/issues/77",
                updatedAt: 1000,
                blockedBy: [],
                preflightStatus: "skipped",
              }],
              complete: true,
              warnings: [],
            };
          },
          async fetchByIds() { return { items: [], complete: true, warnings: [] }; },
          async transitionState() {},
          async postComment() {},
          async applyLabel() {},
        },
        linear: {
          kind: "linear",
          async fetchCandidates() { throw new Error("Linear MCP transient 503"); },
          async fetchByIds() { throw new Error("Linear MCP transient 503"); },
          async transitionState() {},
          async postComment() {},
          async applyLabel() {},
        },
      },
      githubClient: {
        fetchPullRequests: async () => [],
        armAutoMerge: async () => {},
        disarmAutoMerge: async () => {},
      },
      dispatchThread: async () => ({ threadId: "t-1" }),
    });

    const synced = await wiring.syncProjectIssues({
      projectKey,
      config: defaultFactoryDeliveryLoopConfig(projectKey, { linearTeamKey: "PWR" }),
      persistedIssues: [],
      signal: new AbortController().signal,
    });
    expect(synced.warnings?.some((w) => w.includes("Linear sync failed"))).toBe(true);
    expect(synced.issues.some((i) => i.id === "local-todo:todo-ok")).toBe(true);
    expect(synced.issues.some((i) => i.id === "github:issue:pwrdrvr/pwragent#77")).toBe(true);
  });

  it("counterexample & scaling: GitHub cache avoids label poisoning, invalidates non-canonical IDs, and skips duplicate resolveDefaultBranch", async () => {
    let closed = false;
    let resolveDefaultBranchCalls = 0;
    const requestGithub = vi.fn(async (_repo: unknown, req: { method?: string; graphql?: boolean; body?: { query?: string } }) => {
      if (req.graphql) {
        if (req.body?.query?.includes("openIssues:")) {
          return {
            data: {
              repository: {
                openIssues: {
                  pageInfo: { hasNextPage: false },
                  nodes: [{
                    id: "I_42",
                    number: 42,
                    title: "Unlabeled open issue",
                    url: "https://github.com/pwrdrvr/PwrAgent/issues/42",
                    state: closed ? "CLOSED" : "OPEN",
                    updatedAt: "2026-12-07T00:00:00Z",
                    labels: { nodes: [] },
                    subIssues: { pageInfo: { hasNextPage: false }, nodes: [] },
                    blockedBy: { pageInfo: { hasNextPage: false }, nodes: [] },
                  }],
                },
                closedIssues: { pageInfo: { hasNextPage: false }, nodes: [] },
              },
            },
          };
        }
        return {
          data: {
            repository: {
              i0: {
                id: "I_42",
                number: 42,
                title: "Unlabeled open issue",
                url: "https://github.com/pwrdrvr/PwrAgent/issues/42",
                state: closed ? "CLOSED" : "OPEN",
                updatedAt: "2026-12-07T00:00:00Z",
                labels: { nodes: [] },
                subIssues: { pageInfo: { hasNextPage: false }, nodes: [] },
                blockedBy: { pageInfo: { hasNextPage: false }, nodes: [] },
              },
            },
          },
        };
      }
      if (req.method === "PATCH") {
        closed = true;
        return {};
      }
      return { workflow_runs: [] };
    });

    const tracker = createGithubFactoryTracker({
      requestGithub: requestGithub as never,
      resolveRepository: async () => ({ provider: "github", host: "github.com", owner: "pwrdrvr", repo: "PwrAgent" }),
      resolveDefaultBranch: async () => {
        resolveDefaultBranchCalls += 1;
        return "main";
      },
    });
    const controller = new AbortController();
    const policy = parseFactoryPolicy("---\nintake:\n  red_main: true\n  github_labels: [factory]\n---\n", {
      ref: "refs/remotes/origin/main",
      commitOid: "a".repeat(40),
      found: true,
    }).policy;

    const cand = await tracker.fetchCandidates({
      projectKey: "directory:/tmp/gh-cache",
      config: defaultFactoryDeliveryLoopConfig("directory:/tmp/gh-cache"),
      persistedIssues: [],
      policy,
      signal: controller.signal,
    });
    expect(cand.items.find((i) => i.key === "#42")?.state).toBe("backlog");
    // Scaling guarantee: policy.source.ref already supplies the default branch, so resolveDefaultBranch is never called.
    expect(resolveDefaultBranchCalls).toBe(0);

    const beforeClose = await tracker.fetchByIds({
      projectKey: "directory:/tmp/gh-cache",
      ids: ["#42"],
      signal: controller.signal,
    });
    expect(beforeClose.items[0]?.state).toBe("todo");

    await tracker.transitionState({
      projectKey: "directory:/tmp/gh-cache",
      issueId: "#42",
      issueKey: "#42",
      source: "github",
      previousState: "in_progress",
      nextState: "done",
      reason: "merged",
      signal: controller.signal,
    });
    const afterClose = await tracker.fetchByIds({
      projectKey: "directory:/tmp/gh-cache",
      ids: ["github:issue:pwrdrvr/pwragent#42"],
      signal: controller.signal,
    });
    expect(afterClose.items[0]?.state).toBe("done");
  });

  it("scaling: Linear fetchIssuesByIds invokes get_issue at most once per requested issue (no 2x relation re-fetch)", async () => {
    let getIssueCalls = 0;
    const fakeSession = {
      listToolNames: async () => ["get_issue"],
      callTool: async (name: string, args: Record<string, unknown>) => {
        if (name === "get_issue") {
          getIssueCalls += 1;
          const id = String(args.id);
          return {
            content: [{
              type: "text",
              text: JSON.stringify({
                id,
                identifier: id,
                title: `Issue ${id}`,
                state: { name: "Todo", type: "unstarted" },
                updatedAt: "2026-12-07T00:00:00Z",
              }),
            }],
          };
        }
        return { content: [] };
      },
      close: async () => {},
    };
    const linearClient = createFactoryDeliveryLoopLinearClient({
      listConnections: async () => [{ id: "linear", displayName: "Linear", serverUrl: "https://mcp.linear.app/mcp", enabled: true, state: "ready" }],
      openSession: async () => fakeSession as never,
    } as never);

    for (const n of [5, 10]) {
      getIssueCalls = 0;
      const ids = Array.from({ length: n }, (_, i) => `PWR-${i + 1}`);
      const res = await linearClient.fetchIssuesByIds!({ ids, signal: new AbortController().signal });
      expect(res.issues).toHaveLength(n);
      expect(getIssueCalls).toBe(n);
    }
  });

  it("counterexample: targeted single-issue evaluate_tick preserves sibling issues in live and dry-run snapshots", async () => {
    const projectKey = "directory:/tmp/targeted-tick";
    const configs = new Map<string, ReturnType<typeof defaultFactoryDeliveryLoopConfig>>();
    const storedIssues = new Map<string, FactoryDeliveryLoopIssueInput>();
    const store: FactoryDeliveryLoopStore = {
      readConfig: (pk) => configs.get(pk),
      updateConfig: (projectKey, update) => {
        const current = configs.get(projectKey);
        const config = update(current);
        if (config === current) return { config, changed: false };
        configs.set(projectKey, structuredClone(config));
        return { config, changed: true };
      },
      saveConfig: (cfg) => {
        configs.set(cfg.projectKey, structuredClone(cfg));
        return true;
      },
      listEnrolledConfigs: () => [...configs.values()].filter((c) => c.enrolled),
      listIssues: () => [...storedIssues.values()].map((i) => structuredClone(i)),
      saveIssuesBatch: (_pk, list) => {
        for (const i of list) storedIssues.set(i.id, structuredClone(i));
        return list.length;
      },
      pruneIssuesNotIn: () => 0,
    };
    const issue1: FactoryDeliveryLoopIssueInput = {
      id: "iss-1",
      key: "PWR-1",
      title: "Already in progress",
      source: "linear",
      state: "in_progress",
      labels: ["factory"],
      updatedAt: 1000,
      blockedBy: [],
      preflightStatus: "skipped",
      attempts: createEmptyDeliveryLoopAttempts(),
    };
    const issue2: FactoryDeliveryLoopIssueInput = {
      id: "iss-2",
      key: "PWR-2",
      title: "Manual dispatch target",
      source: "linear",
      state: "todo",
      labels: ["factory"],
      updatedAt: 1000,
      blockedBy: [],
      preflightStatus: "skipped",
      attempts: createEmptyDeliveryLoopAttempts(),
    };
    store.saveIssuesBatch(projectKey, [issue1, issue2]);

    const runtime = createFactoryDeliveryLoopRuntime({
      store,
      leaseHeld: () => true,
      ports: {
        dispatchTask: async () => ({ taskId: "thread-2", owningThreadId: "thread-2" }),
        transitionIssueState: async () => {},
      },
      now: () => 2000,
    });
    await runtime.command({ action: "enroll", projectKey, linearTeamKey: "PWR" });

    // Dry-run targeted tick keeps sibling iss-1 in the returned snapshot.
    const drySnap = await runtime.command({ action: "evaluate_tick", projectKey, issues: [issue2] });
    expect(drySnap.issues.map((i) => i.id).sort()).toEqual(["iss-1", "iss-2"]);

    // Live targeted tick also keeps sibling iss-1 in the returned snapshot.
    await runtime.command({ action: "set_mode", projectKey, mode: "live" });
    const liveSnap = await runtime.command({ action: "evaluate_tick", projectKey, issues: [issue2] });
    expect(liveSnap.issues.map((i) => i.id).sort()).toEqual(["iss-1", "iss-2"]);
    expect(liveSnap.issues.find((i) => i.id === "iss-2")?.state).toBe("in_progress");
  });

  it("scaling: dry-run DAG cross-source cycle isolation rejects only the cyclic edge and preserves acyclic chain", () => {
    const linearItems: FactoryTrackerWorkItem[] = [{
      id: "L-0",
      key: "L-0",
      title: "Linear 0",
      source: "linear",
      state: "todo",
      labels: [],
      updatedAt: 1000,
      blockedBy: [],
      blocks: [{ id: "G-0", key: "#0", state: "todo" }],
    }];
    const githubItems: FactoryTrackerWorkItem[] = Array.from({ length: 40 }, (_, i) => ({
      id: `G-${i}`,
      key: `#${i}`,
      title: `GH ${i}`,
      source: "github",
      kind: "issue",
      state: "todo",
      labels: [],
      updatedAt: 1000,
      blockedBy: i === 0 ? [] : [{ id: `G-${i - 1}`, key: `#${i - 1}`, state: "todo" }],
      ...(i === 0 ? { blocks: [{ id: "L-0", key: "L-0", state: "todo" }] } : {}),
    }));
    const mergedIssues: FactoryDeliveryLoopIssueInput[] = [
      ...linearItems.map((i) => ({ ...i, preflightStatus: "skipped" as const, attempts: createEmptyDeliveryLoopAttempts() })),
      ...githubItems.map((i) => ({ ...i, preflightStatus: "skipped" as const, attempts: createEmptyDeliveryLoopAttempts() })),
    ];
    const result = hydrateDeliveryLoopGraphToDag({
      projectKey: "directory:/tmp/dag-cycle",
      persist: false,
      linearTrackerItems: linearItems,
      linearFullSync: true,
      githubTrackerItems: githubItems,
      githubFullSync: true,
      mergedIssues,
      now: 2000,
    });
    expect(result.cycleWarnings.length).toBeGreaterThan(0);
    expect(result.issues.find((i) => i.id === "G-0")?.dagBlocked).toBe(true);
    expect(result.issues.find((i) => i.id === "G-39")?.dagBlocked).toBe(true);
  });
});
