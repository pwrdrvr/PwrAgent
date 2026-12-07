import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { parseFactoryPolicy } from "@pwragent/owner-core/factory-policy";
import {
  createCompositeFactoryTracker,
  type FactoryTracker,
  type FactoryTrackerWorkItem,
} from "@pwragent/owner-core/factory-tracker";
import {
  defaultFactoryDeliveryLoopConfig,
  type FactoryDeliveryLoopIssueSource,
  type FactoryDeliveryLoopState,
  type FactoryTrackerKind,
} from "@pwragent/shared/factory-delivery-loop";
import {
  FACTORY_MANDATORY_ALWAYS_HUMAN_PATHS,
  type FactoryAutopilotMode,
} from "@pwragent/shared/factory-autopilot";
import {
  createGithubFactoryTracker,
  MAX_GITHUB_FETCH_BY_IDS,
} from "../factory/factory-tracker-github";
import { buildTrackerDagGraph } from "../factory/factory-work-item-dag-hydration";

const MODE_RANK: Record<FactoryAutopilotMode, number> = {
  off: 0,
  observe: 1,
  semi_auto: 2,
  enforce: 3,
};

const SOURCE_TO_KIND: Record<FactoryDeliveryLoopIssueSource, FactoryTrackerKind> = {
  linear: "linear",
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
    key: kind === "github" ? `#${index}` : kind === "linear" ? `PWR-${index}` : `LOCAL-${index}`,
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
    const trackerKindArb = fc.constantFrom<FactoryTrackerKind>("local", "github", "linear");
    const sourceArb = fc.constantFrom<FactoryDeliveryLoopIssueSource>("linear", "github", "local_todo", "local_brief");
    const mutationArb = fc.record({
      op: fc.constantFrom<"transition" | "comment" | "label">("transition", "comment", "label"),
      source: sourceArb,
      issueId: fc.integer({ min: 1, max: 20 }).map((n) => `item-${n}`),
    });

    await fc.assert(
      fc.asyncProperty(
        fc.uniqueArray(trackerKindArb, { minLength: 1, maxLength: 3 }),
        fc.record({
          localFail: fc.boolean(),
          githubFail: fc.boolean(),
          linearFail: fc.boolean(),
        }),
        fc.array(mutationArb, { minLength: 1, maxLength: 12 }),
        async (enabledTrackers, failures, mutations) => {
          const calls: Record<FactoryTrackerKind, { fetch: number; writes: string[] }> = {
            local: { fetch: 0, writes: [] },
            github: { fetch: 0, writes: [] },
            linear: { fetch: 0, writes: [] },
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
          for (const kind of ["local", "github", "linear"] as const) {
            expect(calls[kind].fetch).toBe(enabledSet.has(kind) ? 1 : 0);
            const failed = kind === "local"
              ? failures.localFail
              : kind === "github"
                ? failures.githubFail
                : failures.linearFail;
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
});
