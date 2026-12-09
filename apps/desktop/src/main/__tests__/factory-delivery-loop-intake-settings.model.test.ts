import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { FactoryDeliveryLoopStore } from "@pwragent/owner-core/factory-delivery-loop";
import { parseFactoryPolicy, type ParsedFactoryPolicy } from "@pwragent/owner-core/factory-policy";
import type {
  FactoryDeliveryLoopConfig,
  FactoryDeliveryLoopIssueInput,
  FactoryDeliveryLoopSnapshot,
  FactoryTrackerKind,
} from "@pwragent/shared/factory-delivery-loop";
import { createFactoryDeliveryLoopRuntime } from "../factory/factory-delivery-loop-runtime";

/**
 * Model test for the Delivery loop's intake settings (PWR-242): which trackers
 * it watches, red-main intake, the Linear team, enrollment and mode. Commands
 * run through the real runtime against an in-memory store while the repo
 * `.pwragent/FACTORY.md` and profile `config.toml` change underneath it.
 *
 * Oracle: a setting the operator chose is stored in the profile and wins; a
 * setting never chosen (or cleared with null) follows config.toml, then
 * FACTORY.md, then the built-in default, including after later edits.
 * Enrollment and mode change only through enroll, set_enrolled and set_mode.
 */

const PROJECT_KEY = "directory:/example/aster";
const SOURCE = { ref: "refs/remotes/origin/main", commitOid: "a".repeat(40), found: true };
const KINDS = ["local", "github", "linear"] as const satisfies readonly FactoryTrackerKind[];
const TEAMS = ["PWR", "LAB", "OPS"] as const;

interface RepoFile {
  trackers?: FactoryTrackerKind[];
  redMain?: boolean;
  linearTeam?: string;
}

interface LocalPolicy {
  enabledTrackers?: FactoryTrackerKind[];
  linearTeam?: string;
}

type Step =
  | { kind: "set_trackers"; trackers?: FactoryTrackerKind[] | null; redMain?: boolean | null }
  | { kind: "set_linear_team"; team: string }
  | { kind: "enroll" }
  | { kind: "enroll_dry_run"; team?: string }
  | { kind: "set_enrolled"; enrolled: boolean }
  | { kind: "set_mode"; mode: "dry_run" | "live" }
  | { kind: "update_caps"; implement: number }
  | { kind: "edit_repo"; repo: RepoFile }
  | { kind: "edit_local"; local: LocalPolicy }
  | { kind: "read" };

const trackerList = fc.subarray([...KINDS]);
const repoFile: fc.Arbitrary<RepoFile> = fc.record(
  { trackers: trackerList, redMain: fc.boolean(), linearTeam: fc.constantFrom(...TEAMS) },
  { requiredKeys: [] },
);
const localPolicy: fc.Arbitrary<LocalPolicy> = fc.record(
  { enabledTrackers: trackerList, linearTeam: fc.constantFrom(...TEAMS) },
  { requiredKeys: [] },
);
const step: fc.Arbitrary<Step> = fc.oneof(
  fc.record(
    {
      kind: fc.constant("set_trackers" as const),
      trackers: fc.oneof(fc.constant(null), fc.subarray([...KINDS], { minLength: 1 })),
      redMain: fc.oneof(fc.constant(null), fc.boolean()),
    },
    { requiredKeys: ["kind"] },
  ),
  fc.constantFrom(...TEAMS).map<Step>((team) => ({ kind: "set_linear_team", team })),
  fc.constant<Step>({ kind: "enroll" }),
  fc.option(fc.constantFrom(...TEAMS), { nil: undefined })
    .map<Step>((team) => (team ? { kind: "enroll_dry_run", team } : { kind: "enroll_dry_run" })),
  fc.boolean().map<Step>((enrolled) => ({ kind: "set_enrolled", enrolled })),
  fc.constantFrom("dry_run" as const, "live" as const).map<Step>((mode) => ({ kind: "set_mode", mode })),
  fc.integer({ min: 1, max: 9 }).map<Step>((implement) => ({ kind: "update_caps", implement })),
  repoFile.map<Step>((repo) => ({ kind: "edit_repo", repo })),
  localPolicy.map<Step>((local) => ({ kind: "edit_local", local })),
  fc.constant<Step>({ kind: "read" }),
);

type Scenario = [repo: RepoFile, local: LocalPolicy, steps: Step[]];
const scenario: fc.Arbitrary<Scenario> = fc.tuple(
  repoFile,
  localPolicy,
  fc.array(step, { minLength: 1, maxLength: 16, size: "max" }),
);

function policyFrom(repo: RepoFile, local: LocalPolicy): ParsedFactoryPolicy {
  const lines = ["---", "intake:"];
  if (repo.trackers) lines.push(`  trackers: [${repo.trackers.join(", ")}]`);
  if (repo.redMain !== undefined) lines.push(`  red_main: ${repo.redMain}`);
  if (repo.linearTeam) lines.push(`  linear_team: ${repo.linearTeam}`);
  lines.push("  label: agent-ready", "---", "");
  const hasLocal = local.enabledTrackers !== undefined || local.linearTeam !== undefined;
  return parseFactoryPolicy(lines.join("\n"), SOURCE, hasLocal ? local : undefined);
}

function canonical(trackers: readonly FactoryTrackerKind[]): FactoryTrackerKind[] {
  return KINDS.filter((kind) => trackers.includes(kind));
}

/** What the operator stored in the profile, plus the loop state commands own. */
interface Model {
  stored: boolean;
  trackers?: FactoryTrackerKind[];
  redMain?: boolean;
  team?: string;
  enrolled: boolean;
  mode: "dry_run" | "live";
}

function expectedView(model: Model, repo: RepoFile, local: LocalPolicy) {
  const policyTrackers = local.enabledTrackers ?? repo.trackers;
  const overridesRepo = {
    trackers: model.trackers !== undefined && local.enabledTrackers === undefined && repo.trackers !== undefined,
    redMain: model.redMain !== undefined && repo.redMain !== undefined,
  };
  return {
    enrolled: model.enrolled,
    mode: model.mode,
    team: model.team ?? local.linearTeam ?? repo.linearTeam,
    trackers: model.trackers ?? (policyTrackers ? canonical(policyTrackers) : undefined),
    redMain: model.redMain ?? repo.redMain ?? false,
    sources: {
      trackers: model.trackers !== undefined || local.enabledTrackers !== undefined
        ? "profile"
        : repo.trackers !== undefined ? "repo" : "default",
      redMain: model.redMain !== undefined ? "profile" : repo.redMain !== undefined ? "repo" : "default",
      ...(model.team || local.linearTeam ? { linearScope: "profile" } : repo.linearTeam ? { linearScope: "repo" } : {}),
      ...(model.team && (repo.linearTeam || local.linearTeam) ? { linearScopeOverridesPolicy: true } : {}),
      ...(overridesRepo.trackers || overridesRepo.redMain ? { overridesRepo } : {}),
    },
  };
}

function observedView(snapshot: FactoryDeliveryLoopSnapshot) {
  return {
    enrolled: snapshot.config.enrolled,
    mode: snapshot.config.mode,
    team: snapshot.config.linearTeamKey,
    trackers: snapshot.config.enabledTrackers,
    redMain: snapshot.config.redMainEnabled ?? false,
    sources: snapshot.configSources,
  };
}

function createMemoryStore(): FactoryDeliveryLoopStore & { configs: Map<string, FactoryDeliveryLoopConfig> } {
  const configs = new Map<string, FactoryDeliveryLoopConfig>();
  const issues = new Map<string, FactoryDeliveryLoopIssueInput[]>();
  return {
    configs,
    readConfig: (projectKey) => configs.get(projectKey),
    updateConfig: (projectKey, update) => {
      const current = configs.get(projectKey);
      const config = update(current);
      if (config === current) return { config, changed: false };
      configs.set(projectKey, config);
      return { config, changed: true };
    },
    saveConfig: (config) => {
      configs.set(config.projectKey, config);
      return true;
    },
    listIssues: (projectKey) => issues.get(projectKey) ?? [],
    saveIssuesBatch: (projectKey, next) => {
      issues.set(projectKey, [...(issues.get(projectKey) ?? []), ...next]);
      return next.length;
    },
  };
}

async function replay([initialRepo, initialLocal, steps]: Scenario): Promise<void> {
  let repo = initialRepo;
  let local = initialLocal;
  let policy = policyFrom(repo, local);
  const store = createMemoryStore();
  let clock = 1_790_000_000_000;
  const runtime = createFactoryDeliveryLoopRuntime({
    store,
    leaseHeld: () => true,
    readRepoPolicy: async () => policy,
    now: () => ++clock,
    ports: { dispatchTask: async () => undefined },
  });
  const model: Model = { stored: false, enrolled: false, mode: "dry_run" };

  const check = (label: string, snapshot: FactoryDeliveryLoopSnapshot) => {
    expect({ label, ...observedView(snapshot) }).toEqual({ label, ...expectedView(model, repo, local) });
    const stored = store.configs.get(PROJECT_KEY);
    expect({
      label,
      storedTrackers: stored?.enabledTrackers,
      storedRedMain: stored?.redMainEnabled,
      storedTeam: stored?.linearTeamKey,
    }).toEqual({ label, storedTrackers: model.trackers, storedRedMain: model.redMain, storedTeam: model.team });
  };

  for (const [index, current] of steps.entries()) {
    const label = `${index}: ${JSON.stringify(current)}`;
    switch (current.kind) {
      case "edit_repo":
        repo = current.repo;
        policy = policyFrom(repo, local);
        continue;
      case "edit_local":
        local = current.local;
        policy = policyFrom(repo, local);
        continue;
      case "read":
        check(label, await runtime.command({ action: "snapshot", projectKey: PROJECT_KEY }));
        continue;
      case "enroll_dry_run": {
        await runtime.enrollDryRun({ projectKey: PROJECT_KEY, ...(current.team ? { linearTeamKey: current.team } : {}) });
        const unchanged = model.mode === "live"
          || (model.enrolled && (!current.team || current.team === model.team));
        if (!unchanged) {
          model.stored = true;
          model.team = current.team ?? model.team;
          model.enrolled = true;
          model.mode = "dry_run";
        }
        check(label, await runtime.command({ action: "snapshot", projectKey: PROJECT_KEY }));
        continue;
      }
      case "set_mode":
        if (current.mode === "live" && !model.enrolled) {
          await expect(runtime.command({ action: "set_mode", projectKey: PROJECT_KEY, mode: "live" })).rejects.toThrow();
          continue;
        }
        break;
      default:
        break;
    }

    let snapshot: FactoryDeliveryLoopSnapshot;
    switch (current.kind) {
      case "set_trackers":
        snapshot = await runtime.command({
          action: "set_trackers",
          projectKey: PROJECT_KEY,
          ...(current.trackers !== undefined ? { enabledTrackers: current.trackers } : {}),
          ...(current.redMain !== undefined ? { redMainEnabled: current.redMain } : {}),
        });
        if (current.trackers !== undefined) model.trackers = current.trackers === null ? undefined : canonical(current.trackers);
        if (current.redMain !== undefined) model.redMain = current.redMain ?? undefined;
        break;
      case "set_linear_team":
        snapshot = await runtime.command({ action: "set_linear_team", projectKey: PROJECT_KEY, linearTeamKey: current.team });
        model.team = current.team;
        break;
      case "enroll":
        snapshot = await runtime.command({ action: "enroll", projectKey: PROJECT_KEY });
        model.enrolled = true;
        model.mode = "dry_run";
        break;
      case "set_enrolled":
        snapshot = await runtime.command({ action: "set_enrolled", projectKey: PROJECT_KEY, enrolled: current.enrolled });
        if (current.enrolled && !model.enrolled) model.mode = "dry_run";
        model.enrolled = current.enrolled;
        break;
      case "set_mode":
        snapshot = await runtime.command({ action: "set_mode", projectKey: PROJECT_KEY, mode: current.mode });
        model.mode = current.mode;
        break;
      case "update_caps":
        snapshot = await runtime.command({
          action: "update_caps",
          projectKey: PROJECT_KEY,
          caps: { perTick: { implement: current.implement } },
        });
        break;
    }
    model.stored = true;
    check(label, snapshot);
  }
  check("final", await runtime.command({ action: "snapshot", projectKey: PROJECT_KEY }));
}

type Writer = Exclude<Step, { kind: "edit_repo" } | { kind: "edit_local" } | { kind: "read" }>;
const writer = step.filter((candidate): candidate is Writer => (
  candidate.kind !== "edit_repo" && candidate.kind !== "edit_local" && candidate.kind !== "read"
));

async function runWriter(
  runtime: ReturnType<typeof createFactoryDeliveryLoopRuntime>,
  op: Writer,
): Promise<void> {
  switch (op.kind) {
    case "set_trackers":
      await runtime.command({
        action: "set_trackers",
        projectKey: PROJECT_KEY,
        ...(op.trackers !== undefined ? { enabledTrackers: op.trackers } : {}),
        ...(op.redMain !== undefined ? { redMainEnabled: op.redMain } : {}),
      });
      return;
    case "set_linear_team":
      await runtime.command({ action: "set_linear_team", projectKey: PROJECT_KEY, linearTeamKey: op.team });
      return;
    case "enroll":
      await runtime.command({ action: "enroll", projectKey: PROJECT_KEY });
      return;
    case "enroll_dry_run":
      await runtime.enrollDryRun({ projectKey: PROJECT_KEY, ...(op.team ? { linearTeamKey: op.team } : {}) });
      return;
    case "set_enrolled":
      await runtime.command({ action: "set_enrolled", projectKey: PROJECT_KEY, enrolled: op.enrolled });
      return;
    case "set_mode":
      await runtime.command({ action: "set_mode", projectKey: PROJECT_KEY, mode: op.mode });
      return;
    case "update_caps":
      await runtime.command({ action: "update_caps", projectKey: PROJECT_KEY, caps: { perTick: { implement: op.implement } } });
      return;
  }
}

function permutations<T>(items: readonly T[]): T[][] {
  if (items.length <= 1) return [[...items]];
  return items.flatMap((item, index) => permutations([...items.slice(0, index), ...items.slice(index + 1)])
    .map((rest) => [item, ...rest]));
}

function storedView(store: ReturnType<typeof createMemoryStore>) {
  const stored = store.configs.get(PROJECT_KEY);
  return {
    enrolled: stored?.enrolled ?? false,
    mode: stored?.mode ?? "dry_run",
    team: stored?.linearTeamKey,
    trackers: stored?.enabledTrackers,
    redMain: stored?.redMainEnabled,
    implement: stored?.caps.perTick.implement,
  };
}

type ConcurrentScenario = [repo: RepoFile, setup: Writer[], concurrent: Writer[]];
const concurrentScenario: fc.Arbitrary<ConcurrentScenario> = fc.tuple(
  repoFile,
  fc.array(writer, { maxLength: 3 }),
  fc.array(writer, { minLength: 2, maxLength: 3 }),
);

/**
 * Linearizability: commands that overlap in time must leave the stored config
 * as some one-at-a-time order of the same commands would.
 */
async function replayConcurrent(
  [repo, setup, concurrent]: ConcurrentScenario,
  scheduler: fc.Scheduler,
): Promise<void> {
  const policy = policyFrom(repo, {});
  const build = (readPolicy: () => Promise<ParsedFactoryPolicy>) => {
    const store = createMemoryStore();
    let clock = 1_790_000_000_000;
    const runtime = createFactoryDeliveryLoopRuntime({
      store,
      leaseHeld: () => true,
      readRepoPolicy: readPolicy,
      now: () => ++clock,
      ports: { dispatchTask: async () => undefined },
    });
    return { store, runtime };
  };
  const settle = (promise: Promise<void>) => promise.catch(() => undefined);

  const allowed = [];
  for (const order of permutations(concurrent)) {
    const serial = build(async () => policy);
    for (const op of [...setup, ...order]) await settle(runWriter(serial.runtime, op));
    allowed.push(storedView(serial.store));
  }

  let scheduleReads = false;
  const live = build(() => (scheduleReads ? scheduler.schedule(Promise.resolve(policy)) : Promise.resolve(policy)));
  for (const op of setup) await settle(runWriter(live.runtime, op));
  scheduleReads = true;
  const all = Promise.all(concurrent.map((op) => settle(runWriter(live.runtime, op))));
  await scheduler.waitFor(all);
  expect(allowed).toContainEqual(storedView(live.store));
}

/** The first policy read waits for release(), so a second writer can run while the first is mid-command. */
function gatedRuntime() {
  const store = createMemoryStore();
  const policy = policyFrom({}, {});
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let first = true;
  let clock = 1_790_000_000_000;
  const runtime = createFactoryDeliveryLoopRuntime({
    store,
    leaseHeld: () => true,
    readRepoPolicy: async () => {
      if (first) {
        first = false;
        await gate;
      }
      return policy;
    },
    now: () => ++clock,
    ports: { dispatchTask: async () => undefined },
  });
  const yieldToRuntime = () => new Promise<void>((resolve) => setImmediate(resolve));
  return { store, runtime, release, yieldToRuntime };
}

describe("Delivery loop intake settings model (PWR-242)", () => {
  // Caught pre-fix: set_linear_team saved its stale read over the agent's enrollment (enrolled false).
  it("counterexample: a UI team change no longer erases an agent's concurrent dry-run enrollment", async () => {
    const { store, runtime, release, yieldToRuntime } = gatedRuntime();
    const teamChange = runtime.command({ action: "set_linear_team", projectKey: PROJECT_KEY, linearTeamKey: "LAB" });
    await yieldToRuntime();
    const enrollment = runtime.enrollDryRun({ projectKey: PROJECT_KEY });
    await yieldToRuntime();
    release();
    await Promise.all([teamChange, enrollment]);
    const stored = store.configs.get(PROJECT_KEY);
    expect({ enrolled: stored?.enrolled, mode: stored?.mode, team: stored?.linearTeamKey })
      .toEqual({ enrolled: true, mode: "dry_run", team: "LAB" });
  });

  // Shrunk by the linearizability property; caught pre-fix: the WIP cap reverted to 2.
  it("counterexample: an overlapping mode change no longer reverts a WIP cap change", async () => {
    const { store, runtime, release, yieldToRuntime } = gatedRuntime();
    const modeChange = runtime.command({ action: "set_mode", projectKey: PROJECT_KEY, mode: "dry_run" });
    await yieldToRuntime();
    const capChange = runtime.command({ action: "update_caps", projectKey: PROJECT_KEY, caps: { perTick: { implement: 1 } } });
    await yieldToRuntime();
    release();
    await Promise.all([modeChange, capChange]);
    expect(store.configs.get(PROJECT_KEY)?.caps.perTick.implement).toBe(1);
  });

  it("overlapping commands leave the config some serial order would", async () => {
    await fc.assert(
      fc.asyncProperty(concurrentScenario, fc.scheduler(), replayConcurrent),
      { numRuns: Number(process.env.MBT_RUNS ?? 25) },
    );
  });

  it("agrees with the profile-over-repo model across commands and policy edits", async () => {
    await fc.assert(fc.asyncProperty(scenario, replay), {
      numRuns: Number(process.env.MBT_RUNS ?? 25),
    });
  });
});
