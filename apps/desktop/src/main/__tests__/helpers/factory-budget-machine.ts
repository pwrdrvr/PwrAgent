import { factoryPolicyDailyLimits } from "@pwragent/owner-core/factory-day-cost";
import { parseFactoryPolicy } from "@pwragent/owner-core/factory-policy";
import { effectiveFactoryDailyLimit } from "@pwragent/shared/factory-budget";
import type { FactoryAutopilotProjectSnapshot } from "@pwragent/shared/factory-autopilot";
import { buildThreadUrl } from "@pwragent/shared/contracts/thread-link";
import { normalizeFactoryPrUrl } from "@pwragent/shared/factory-walkthrough";
import { SqliteFactoryAutopilotStore } from "@pwragent/sqlite-storage/factory-autopilot-store";
import { SqliteFactoryLaunchSpendStore } from "@pwragent/sqlite-storage/factory-launch-spend-store";
import { createOwnerFactoryAutopilot } from "../../factory/factory-autopilot-runtime";
import { factoryCostReader } from "../../factory/factory-cost";
import { factoryLaunchSpend } from "../../factory/factory-launch-spend";
import { SqliteOverlayStore } from "../../state/overlay-store-sqlite";
import { openInMemoryStateDb } from "../sqlite-test-utils";

export const projectKey = "directory:/workspace/orchard";
export const repository = "acme/orchard";
export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;
/** Five minutes into a UTC day, as in the 1.6.43 report. */
export const T0 = Date.UTC(2026, 11, 26, 0, 5);
export const base = "f".repeat(40);
export const head = (n: number) => n.toString(16).padStart(40, "0");
export const prUrl = (n: number) => `https://github.com/${repository}/pull/${n}`;
export const threadRef = (threadId: string) => buildThreadUrl({ backend: "codex", threadId });
export const missingPolicy = { ref: "refs/remotes/origin/main", commitOid: base, found: false };

export type BudgetSettings = { now?: number; markdown?: string; machineUsd?: number; setupUsd?: number; fleetUsd?: number };

/**
 * One owner over a real profile database. `options` are the owner's live
 * settings, so a test changes a limit by assigning to them. `seam` runs at each
 * place where production waits between reading a setting and using it.
 */
export function budgetMachine(db = openInMemoryStateDb(), options: BudgetSettings = {}, seam: (label: string) => Promise<void> = async () => {}) {
  const state = { now: options.now ?? T0, links: new Map<number, string>(), afterCost: () => {} };
  const runs = new SqliteFactoryAutopilotStore(db);
  const ledgerStore = new SqliteFactoryLaunchSpendStore(db);
  const overlay = new SqliteOverlayStore(db);
  const readCost = factoryCostReader({ runs, ledger: ledgerStore, usage: overlay });
  const local = () => options.machineUsd === undefined ? {} : { dailySpendUsd: options.machineUsd };
  const parsed = () => parseFactoryPolicy(options.markdown, { ...missingPolicy, found: options.markdown !== undefined }, local());
  const runtime = createOwnerFactoryAutopilot({
    store: runs, now: () => state.now, leaseHeld: () => true,
    resolveProjectDir: async () => "/workspace/orchard", resolveProjectRepository: async () => repository,
    policyReader: { readDefaultBranchPolicy: async () => { const read = parsed(); await seam("policy"); return read; } },
    readLocalPolicy: local,
    readCost,
    readThreadEstimateUsd: (thread) => overlay.readThreadsSpendUsd([thread]),
    readSpendingAuthority: () => ({ setupUsd: options.setupUsd, fleetUsd: options.fleetUsd }),
    resolveFleetRepositoryKey: async () => { await seam("repository"); return undefined; },
    resolveLinkedThreads: () => Object.fromEntries([...state.links].map(([n, threadId]) => [normalizeFactoryPrUrl(prUrl(n))!, {
      backend: "codex" as const, threadId, threadRef: threadRef(threadId), title: threadId, running: false,
      openPrCount: 1, canCloseAndSettle: false,
    }])),
  });
  const limitUsd = () => Math.min(parsed().policy.autopilot.dailySpendUsd, options.setupUsd ?? Infinity, options.fleetUsd ?? Infinity);
  /** The setting that supplies the limit, named as Project setup's snapshot names it. */
  const limitSource = () => effectiveFactoryDailyLimit([
    ...options.setupUsd === undefined ? [] : [{ source: "setup" as const, usd: options.setupUsd }],
    ...factoryPolicyDailyLimits(parsed().policy, options.machineUsd, options.fleetUsd),
  ])?.source;
  const ledger = factoryLaunchSpend(ledgerStore, async () => {
    const setup = { spendUsd: limitUsd(), planDigest: "plan", limitSource: limitSource() };
    await seam("setup");
    return setup;
  }, () => state.now, () => Math.min(options.setupUsd ?? Infinity, options.machineUsd ?? Infinity, options.fleetUsd ?? Infinity), (key, now) => {
    const { usedUsd } = readCost(key, now);
    state.afterCost();
    return usedUsd;
  });
  let line = 0;
  return {
    db, state, runs, ledger, ledgerStore, overlay, runtime, limitUsd,
    today: () => readCost(projectKey, state.now),
    snapshot: async () => await runtime.command({ action: "snapshot", projectKey, repository }) as FactoryAutopilotProjectSnapshot,
    attach: async (n: number, lifecycle?: "open" | "merged") => await runtime.command({
      action: "attach_pr", projectKey, repository, repositoryId: "repo", prNumber: n, title: `PR ${n}`, url: prUrl(n),
      headOid: head(n), baseOid: base, ...(lifecycle ? { lifecycle } : {}),
    }),
    run: (n: number) => runs.listRuns(projectKey, 100).find((run) => run.prNumber === n)!,
    bind: (n: number, role: "builder" | "verifier" | "steward", threadId: string) => runtime.engine.applyEvent(
      projectKey, runs.listRuns(projectKey, 100).find((run) => run.prNumber === n)!.id,
      { kind: "thread_bound", role, threadRef: threadRef(threadId), at: state.now },
    ),
    reserve: (claimId: string, maxUsd: number, threadId = "launch-" + claimId, kind: "investigation" | "review" = "investigation") =>
      ledger.reserveSpend({ projectKey, threadRef: threadRef(threadId), claimId, planDigest: "plan", maxUsd, kind }),
    verified: (n: number, { usd, thread, passed = true, detail = "ok" }: { usd: number; thread?: string; passed?: boolean; detail?: string }) =>
      runtime.engine.applyEvent(projectKey, runs.listRuns(projectKey, 100).find((run) => run.prNumber === n)!.id, {
        kind: "verifier_completed", headOid: head(n), passed, artifacts: [], detail, spendUsd: usd, at: state.now,
        ...(thread ? { threadRef: threadRef(thread) } : {}),
      }),
    /** A dispatch always moves its run forward. */
    touch(n: number) {
      const run = runs.listRuns(projectKey, 100).find((entry) => entry.prNumber === n)!;
      runs.saveRunAndObserveEntries(run.revision, { ...run, revision: run.revision + 1, updatedAt: state.now }, []);
    },
    /** What Autopilot's gate compares against now, without reading the policy again. */
    capUsd: () => runtime.engine.readProjectSnapshot({ projectKey, repository, policy: parsed().policy, policyWarnings: [] }).dailySpendCapUsd,
    /** One priced turn. `started` can precede the time its usage arrived. */
    usage(threadId: string, usd: number, at = state.now, { parent, started = at }: { parent?: string; started?: number } = {}) {
      const id = `${threadId}-${++line}-${at}-${Math.random()}`;
      db.raw.prepare(`INSERT INTO thread_usage_turns (usage_turn_id, provider, backend, thread_id, turn_id, started_at, observed_at, updated_at)
        VALUES (?, 'openai', 'codex', ?, ?, ?, ?, ?)`).run(id, threadId, id, started, at, at);
      const micros = Math.round(usd * 1_000_000);
      db.raw.prepare(`INSERT INTO thread_usage_lines (
        usage_line_id, usage_turn_id, backend, thread_id, parent_thread_id, turn_id, provider, currency, source, scope, status, price_status,
        created_at, updated_at, input_tokens, cached_input_tokens, uncached_input_tokens, output_tokens, reasoning_output_tokens,
        total_tokens, uncached_input_cost_micros, cached_input_cost_micros, output_cost_micros, total_cost_micros
      ) VALUES (?, ?, 'codex', ?, ?, ?, 'openai', 'USD', 'live', 'turn', 'finalized', 'priced', ?, ?, 1, 0, 1, 0, 0, 1, ?, 0, 0, ?)`)
        .run(id, id, threadId, parent ?? null, id, at, at, micros, micros);
      db.raw.prepare(`INSERT INTO thread_pricing_summaries (provider, backend, thread_id, currency, usage_line_count, priced_usage_line_count,
        unpriced_usage_line_count, input_tokens, cached_input_tokens, uncached_input_tokens, output_tokens, reasoning_output_tokens,
        total_tokens, total_cost_micros, updated_at) VALUES ('openai', 'codex', ?, 'USD', 1, 1, 0, 1, 0, 1, 0, 0, 1, ?, ?)
        ON CONFLICT DO UPDATE SET total_cost_micros = total_cost_micros + excluded.total_cost_micros`).run(parent ?? threadId, micros, at);
    },
  };
}

export type BudgetMachine = ReturnType<typeof budgetMachine>;
