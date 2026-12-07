import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { FactoryDeliveryLoopStore } from "@pwragent/owner-core/factory-delivery-loop";
import { parseFactoryPolicy, type ParsedFactoryPolicy } from "@pwragent/owner-core/factory-policy";
import type {
  FactoryDeliveryLoopCommand,
  FactoryDeliveryLoopConfig,
  FactoryDeliveryLoopIssueInput,
  FactoryTrackerKind,
} from "@pwragent/shared/factory-delivery-loop";
import { createFactoryDeliveryLoopRuntime } from "../factory/factory-delivery-loop-runtime";

const PROJECT_KEY = "directory:/example/aster";
const SOURCE = { ref: "refs/remotes/origin/main", commitOid: "a".repeat(40), found: true };

function createMemoryStore(): FactoryDeliveryLoopStore & {
  configs: Map<string, FactoryDeliveryLoopConfig>;
} {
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

interface RepoIntake {
  trackers?: FactoryTrackerKind[];
  redMain?: boolean;
  linearTeam?: string;
}

function repoPolicy(intake: RepoIntake): ParsedFactoryPolicy {
  const lines = ["---", "intake:"];
  if (intake.trackers) lines.push(`  trackers: [${intake.trackers.join(", ")}]`);
  if (intake.redMain !== undefined) lines.push(`  red_main: ${intake.redMain}`);
  if (intake.linearTeam) lines.push(`  linear_team: ${intake.linearTeam}`);
  lines.push("  label: agent-ready", "---", "");
  return parseFactoryPolicy(lines.join("\n"), SOURCE);
}

const trackerSubset = fc.subarray(["local", "github", "linear"] as FactoryTrackerKind[], { minLength: 1 });
const repoIntake: fc.Arbitrary<RepoIntake> = fc.record(
  {
    trackers: trackerSubset,
    redMain: fc.boolean(),
    linearTeam: fc.constantFrom("PWR", "LAB"),
  },
  { requiredKeys: [] },
);

/** Commands that never name a tracker, red-main, team, or triage threshold. */
const unrelatedCommand: fc.Arbitrary<FactoryDeliveryLoopCommand> = fc.oneof(
  fc.constant<FactoryDeliveryLoopCommand>({ action: "enroll", projectKey: PROJECT_KEY }),
  fc.boolean().map<FactoryDeliveryLoopCommand>((enrolled) => ({ action: "set_enrolled", projectKey: PROJECT_KEY, enrolled })),
  fc.integer({ min: 1, max: 9 }).map<FactoryDeliveryLoopCommand>((implement) => ({
    action: "update_caps",
    projectKey: PROJECT_KEY,
    caps: { perTick: { implement } },
  })),
  fc.boolean().map<FactoryDeliveryLoopCommand>((enabled) => ({ action: "set_preflight", projectKey: PROJECT_KEY, enabled })),
  fc.boolean().map<FactoryDeliveryLoopCommand>((enabled) => ({ action: "set_intake_triage", projectKey: PROJECT_KEY, enabled })),
);

function expectedTrackers(intake: RepoIntake): FactoryTrackerKind[] | undefined {
  if (!intake.trackers) return undefined;
  return (["local", "github", "linear"] as const).filter((kind) => intake.trackers!.includes(kind));
}

describe("Delivery loop config provenance (PWR-242)", () => {
  it("never freezes repo .pwragent/FACTORY.md intake defaults into the profile after unrelated commands", async () => {
    await fc.assert(
      fc.asyncProperty(
        repoIntake,
        repoIntake,
        fc.array(unrelatedCommand, { minLength: 1, maxLength: 6 }),
        async (before, after, commands) => {
          const store = createMemoryStore();
          let current = repoPolicy(before);
          let clock = 1_790_000_000_000;
          const runtime = createFactoryDeliveryLoopRuntime({
            store,
            leaseHeld: () => true,
            readRepoPolicy: async () => current,
            now: () => ++clock,
          });

          for (const command of commands) {
            await runtime.command(command);
          }

          // Rule: the stored profile config holds only what the operator set.
          const stored = store.configs.get(PROJECT_KEY);
          expect(stored?.enabledTrackers).toBeUndefined();
          expect(stored?.redMainEnabled).toBeUndefined();
          expect(stored?.linearTeamKey).toBeUndefined();
          expect(stored?.specNeededThreshold).toBeUndefined();

          // Rule: a later FACTORY.md edit applies, and provenance still reads "repo".
          current = repoPolicy(after);
          const snapshot = await runtime.command({ action: "snapshot", projectKey: PROJECT_KEY });
          expect(snapshot.config.enabledTrackers).toEqual(expectedTrackers(after));
          expect(snapshot.config.redMainEnabled).toBe(after.redMain ?? false);
          expect(snapshot.config.linearTeamKey).toBe(after.linearTeam);
          expect(snapshot.configSources).toEqual({
            trackers: after.trackers ? "repo" : "default",
            redMain: after.redMain !== undefined ? "repo" : "default",
          });
        },
      ),
      { numRuns: 60 },
    );
  });

  it("keeps an explicit profile tracker choice over later FACTORY.md edits and reports it as profile", async () => {
    await fc.assert(
      fc.asyncProperty(
        repoIntake,
        repoIntake,
        trackerSubset,
        fc.boolean(),
        fc.array(unrelatedCommand, { maxLength: 4 }),
        async (before, after, chosen, redMain, commands) => {
          const store = createMemoryStore();
          let current = repoPolicy(before);
          let clock = 1_790_000_000_000;
          const runtime = createFactoryDeliveryLoopRuntime({
            store,
            leaseHeld: () => true,
            readRepoPolicy: async () => current,
            now: () => ++clock,
          });

          const set = await runtime.command({
            action: "set_trackers",
            projectKey: PROJECT_KEY,
            enabledTrackers: chosen,
            redMainEnabled: redMain,
          });
          expect(set.configSources).toEqual({ trackers: "profile", redMain: "profile" });
          for (const command of commands) {
            await runtime.command(command);
          }

          current = repoPolicy(after);
          const snapshot = await runtime.command({ action: "snapshot", projectKey: PROJECT_KEY });
          expect(snapshot.config.enabledTrackers).toEqual(expectedTrackers({ trackers: chosen }));
          expect(snapshot.config.redMainEnabled).toBe(redMain);
          expect(snapshot.configSources).toEqual({ trackers: "profile", redMain: "profile" });
        },
      ),
      { numRuns: 40 },
    );
  });

  it("example: raising the WIP cap does not pin FACTORY.md trackers [github] into the profile", async () => {
    const store = createMemoryStore();
    let current = repoPolicy({ trackers: ["github"], redMain: true });
    const runtime = createFactoryDeliveryLoopRuntime({
      store,
      leaseHeld: () => true,
      readRepoPolicy: async () => current,
      now: () => 1_790_000_000_000,
    });
    await runtime.command({ action: "update_caps", projectKey: PROJECT_KEY, caps: { perTick: { implement: 3 } } });
    current = repoPolicy({ trackers: ["local", "linear"], redMain: false });
    const snapshot = await runtime.command({ action: "snapshot", projectKey: PROJECT_KEY });
    expect(snapshot.config.caps.perTick.implement).toBe(3);
    expect(snapshot.config.enabledTrackers).toEqual(["local", "linear"]);
    expect(snapshot.config.redMainEnabled).toBe(false);
  });

  it("example: toggling only red main keeps the FACTORY.md tracker selection and its repo provenance", async () => {
    const store = createMemoryStore();
    let current = repoPolicy({ trackers: ["github"], redMain: true });
    const runtime = createFactoryDeliveryLoopRuntime({
      store,
      leaseHeld: () => true,
      readRepoPolicy: async () => current,
      now: () => 1_790_000_000_000,
    });
    const toggled = await runtime.command({ action: "set_trackers", projectKey: PROJECT_KEY, redMainEnabled: false });
    expect(toggled.configSources).toEqual({ trackers: "repo", redMain: "profile" });
    current = repoPolicy({ trackers: ["local", "github"], redMain: true });
    const snapshot = await runtime.command({ action: "snapshot", projectKey: PROJECT_KEY });
    expect(snapshot.config.enabledTrackers).toEqual(["local", "github"]);
    expect(snapshot.config.redMainEnabled).toBe(false);
  });

  it("counterexample: enroll and update_caps never freeze FACTORY.md intake.label into stored config", async () => {
    const store = createMemoryStore();
    let label = "factory-v1";
    const runtime = createFactoryDeliveryLoopRuntime({
      store,
      leaseHeld: () => true,
      readRepoPolicy: async () =>
        parseFactoryPolicy(`---\nintake:\n  label: ${label}\n---\n`, {
          ref: "refs/remotes/origin/main",
          commitOid: "a".repeat(40),
          found: true,
        }),
      now: () => 1_790_000_000_000,
    });
    const enrolled = await runtime.command({ action: "enroll", projectKey: PROJECT_KEY });
    expect(enrolled.config.releaseLabel).toBe("factory-v1");
    await runtime.command({ action: "update_caps", projectKey: PROJECT_KEY, caps: { perTick: { implement: 3 } } });
    label = "factory-v2";
    const snapshot = await runtime.command({ action: "snapshot", projectKey: PROJECT_KEY });
    expect(snapshot.config.releaseLabel).toBe("factory-v2");
  });
});
