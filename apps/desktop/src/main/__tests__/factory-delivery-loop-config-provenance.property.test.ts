import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { FactoryDeliveryLoopStore } from "@pwragent/owner-core/factory-delivery-loop";
import { parseFactoryPolicy, type ParsedFactoryPolicy } from "@pwragent/owner-core/factory-policy";
import type {
  FactoryDeliveryLoopCommand,
  FactoryDeliveryLoopConfig,
  FactoryDeliveryLoopIssueInput,
  FactoryDeliveryLoopSnapshot,
  FactoryTrackerKind,
} from "@pwragent/shared/factory-delivery-loop";
import { createFactoryDeliveryLoopRuntime } from "../factory/factory-delivery-loop-runtime";
import { createDeliveryLoopIntakeTriager } from "../factory/factory-intake-triage";
import { createEmptyDeliveryLoopAttempts } from "@pwragent/shared/factory-delivery-loop";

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
  linearProject?: string;
}

function repoPolicy(intake: RepoIntake): ParsedFactoryPolicy {
  const lines = ["---", "intake:"];
  if (intake.trackers) lines.push(`  trackers: [${intake.trackers.join(", ")}]`);
  if (intake.redMain !== undefined) lines.push(`  red_main: ${intake.redMain}`);
  if (intake.linearTeam) lines.push(`  linear_team: ${intake.linearTeam}`);
  if (intake.linearProject) lines.push(`  linear_project: ${intake.linearProject}`);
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

/** Oracle: a stored profile choice overrides the repo only where FACTORY.md declares that setting. */
function expectedOverridesRepo(
  intake: RepoIntake,
  stored: { trackers: boolean; redMain: boolean },
): { overridesRepo?: { trackers: boolean; redMain: boolean } } {
  const overridesRepo = {
    trackers: stored.trackers && intake.trackers !== undefined,
    redMain: stored.redMain && intake.redMain !== undefined,
  };
  return overridesRepo.trackers || overridesRepo.redMain ? { overridesRepo } : {};
}

function createRuntime(readPolicy: () => ParsedFactoryPolicy, options?: { live?: boolean }) {
  const store = createMemoryStore();
  let clock = 1_790_000_000_000;
  const runtime = createFactoryDeliveryLoopRuntime({
    store,
    leaseHeld: () => true,
    readRepoPolicy: async () => readPolicy(),
    now: () => ++clock,
    ...(options?.live ? { ports: { dispatchTask: async () => undefined } } : {}),
  });
  return { store, runtime };
}

describe("Delivery loop config provenance (PWR-242)", () => {
  async function replayScopeEditWhileTriaging(releaseBeforeEdit: boolean) {
    const entered = Promise.withResolvers<void>();
    const releaseTriage = Promise.withResolvers<void>();
    const issue: FactoryDeliveryLoopIssueInput = {
      id: "scoped", key: "PWR-101", title: "Check fixture input", source: "linear", state: "todo",
      labels: [], updatedAt: 1, blockedBy: [], preflightStatus: "none", attempts: createEmptyDeliveryLoopAttempts(),
    };
    const policy = repoPolicy({ linearTeam: "PWR", linearProject: "P-PWR-11" });
    const triager = createDeliveryLoopIntakeTriager({
      askJev: async () => {
        entered.resolve();
        await releaseTriage.promise;
        return { route: { choice: "agent-ready" }, kind: { choice: "chore" }, spec_needed: { value: 0.1 } };
      },
    });
    const writes: string[] = [];
    const duplicateCandidates: string[] = [];
    const runtime = createFactoryDeliveryLoopRuntime({
      store: createMemoryStore(), leaseHeld: () => true, readRepoPolicy: async () => policy,
      syncProjectIssues: async () => ({
        issues: [issue, { ...issue, id: "outside", key: "PWR-102" }],
        fetchedLinearIssueIds: new Set([issue.id]),
      }),
      ports: {
        triageIssue: (args) => {
          duplicateCandidates.push(...args.existingIssues.map(({ key }) => key));
          return triager.triageIssue(args);
        },
        dispatchTask: async () => undefined,
        applyIssueLabel: async () => { writes.push("label"); },
      },
    });
    await runtime.command({ action: "enroll", projectKey: PROJECT_KEY });
    await runtime.command({ action: "set_intake_triage", projectKey: PROJECT_KEY, enabled: true });
    await runtime.command({ action: "set_mode", projectKey: PROJECT_KEY, mode: "live" });
    const tick = runtime.evaluateTick({ projectKey: PROJECT_KEY }).then(() => undefined, () => undefined);
    await Promise.race([entered.promise, tick.then(() => { throw new Error("Tick skipped the triage fixture."); })]);
    if (releaseBeforeEdit) {
      releaseTriage.resolve();
      await tick;
    }
    const changed = await runtime.command({ action: "set_linear_scope", projectKey: PROJECT_KEY, linearProjectId: "P-PWR-14" });
    expect(changed.config.mode).toBe("live");
    releaseTriage.resolve();
    await tick;
    expect(duplicateCandidates).toEqual(["PWR-101"]);
    expect(writes).toEqual(releaseBeforeEdit ? ["label"] : []);
  }

  it("counterexample: a scope edit acknowledged during triage fences the old label write", async () => {
    await replayScopeEditWhileTriaging(false);
  });

  it("agrees with the tracker-write ordering model around a scope edit", async () => {
    await fc.assert(fc.asyncProperty(fc.boolean(), replayScopeEditWhileTriaging), { numRuns: 8 });
  });

  it("offers reset when an operator overrides a team-only repository policy", async () => {
    const { runtime } = createRuntime(() => repoPolicy({ linearTeam: "PWR" }));
    const changed = await runtime.command({ action: "set_linear_scope", projectKey: PROJECT_KEY, linearTeamKey: "AST", linearProjectId: null });
    expect(changed.configSources?.linearScopeOverridesPolicy).toBe(true);
    const restored = await runtime.command({ action: "set_linear_scope", projectKey: PROJECT_KEY, usePolicyDefaults: true });
    expect(restored.config.linearTeamKey).toBe("PWR");
  });

  it("resolves Linear project references from repository policy until explicitly overridden or cleared", async () => {
    await fc.assert(fc.asyncProperty(
      fc.constantFrom("River Git", "P-PWR-11"),
      fc.uuid(),
      async (repoProject, chosenProject) => {
        const policy = repoPolicy({ linearTeam: "PWR", linearProject: repoProject });
        expect(policy.policy.intake.linearProject).toBe(repoProject);
        const { store, runtime } = createRuntime(() => policy, { live: true });
        const read = () => runtime.command({ action: "snapshot", projectKey: PROJECT_KEY });
        await runtime.command({ action: "enroll", projectKey: PROJECT_KEY });
        await runtime.command({ action: "set_mode", projectKey: PROJECT_KEY, mode: "live" });
        expect(store.configs.get(PROJECT_KEY)?.linearProjectId).toBeUndefined();
        expect((await read()).config.linearProjectId).toBe(repoProject);

        for (const linearProjectId of [chosenProject, null]) {
          await runtime.command({ action: "set_linear_scope", projectKey: PROJECT_KEY, linearProjectId });
          const snapshot = await read();
          expect(snapshot.config).toMatchObject({ enrolled: true, mode: "live", linearTeamKey: "PWR", linearProjectId });
        }
      },
    ), { numRuns: 12 });
  });

  it("can reset a cleared project to the profile policy while preserving Live mode", async () => {
    const policy = parseFactoryPolicy(
      "---\nintake:\n  linear_team: PWR\n  linear_project: River Git\n---\n",
      SOURCE,
      { linearProject: "P-PWR-11" },
    );
    const { runtime, store } = createRuntime(() => policy, { live: true });
    await runtime.command({ action: "enroll", projectKey: PROJECT_KEY });
    await runtime.command({ action: "set_mode", projectKey: PROJECT_KEY, mode: "live" });
    await runtime.command({ action: "set_linear_scope", projectKey: PROJECT_KEY, linearProjectId: null });
    const reset = await runtime.command({ action: "set_linear_scope", projectKey: PROJECT_KEY, usePolicyDefaults: true });
    expect(store.configs.get(PROJECT_KEY)?.linearProjectId).toBeUndefined();
    expect(reset.config).toMatchObject({ enrolled: true, mode: "live", linearProjectId: "P-PWR-11" });
  });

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
            ...(after.linearTeam ? { linearScope: "repo" } : {}),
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
          const bothStored = { trackers: true, redMain: true };
          expect(set.configSources).toEqual({
            trackers: "profile",
            redMain: "profile",
            ...(before.linearTeam ? { linearScope: "repo" } : {}),
            ...expectedOverridesRepo(before, bothStored),
          });
          for (const command of commands) {
            await runtime.command(command);
          }

          current = repoPolicy(after);
          const snapshot = await runtime.command({ action: "snapshot", projectKey: PROJECT_KEY });
          expect(snapshot.config.enabledTrackers).toEqual(expectedTrackers({ trackers: chosen }));
          expect(snapshot.config.redMainEnabled).toBe(redMain);
          expect(snapshot.configSources).toEqual({
            trackers: "profile",
            redMain: "profile",
            ...(after.linearTeam ? { linearScope: "repo" } : {}),
            ...expectedOverridesRepo(after, bothStored),
          });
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
    expect(toggled.configSources).toEqual({
      trackers: "repo",
      redMain: "profile",
      overridesRepo: { trackers: false, redMain: true },
    });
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

  it("clearing a profile choice with null hands each cleared setting back to FACTORY.md for good", async () => {
    await fc.assert(
      fc.asyncProperty(
        repoIntake,
        repoIntake,
        trackerSubset,
        fc.boolean(),
        fc.record({ trackers: fc.boolean(), redMain: fc.boolean() }),
        fc.array(unrelatedCommand, { maxLength: 4 }),
        async (before, after, chosen, redMain, clear, commands) => {
          let current = repoPolicy(before);
          const { store, runtime } = createRuntime(() => current);
          await runtime.command({
            action: "set_trackers",
            projectKey: PROJECT_KEY,
            enabledTrackers: chosen,
            redMainEnabled: redMain,
          });
          for (const command of commands) {
            await runtime.command(command);
          }

          const reset = await runtime.command({
            action: "set_trackers",
            projectKey: PROJECT_KEY,
            ...(clear.trackers ? { enabledTrackers: null } : {}),
            ...(clear.redMain ? { redMainEnabled: null } : {}),
          });
          // Rule: a cleared setting is gone from the stored profile config; the other stays.
          const stored = store.configs.get(PROJECT_KEY);
          expect(stored?.enabledTrackers).toEqual(clear.trackers ? undefined : expectedTrackers({ trackers: chosen }));
          expect(stored?.redMainEnabled).toBe(clear.redMain ? undefined : redMain);
          const kept = { trackers: !clear.trackers, redMain: !clear.redMain };
          expect(reset.configSources).toEqual({
            trackers: clear.trackers ? (before.trackers ? "repo" : "default") : "profile",
            redMain: clear.redMain ? (before.redMain !== undefined ? "repo" : "default") : "profile",
            ...(before.linearTeam ? { linearScope: "repo" } : {}),
            ...expectedOverridesRepo(before, kept),
          });
          if (clear.trackers) expect(reset.config.enabledTrackers).toEqual(expectedTrackers(before));
          if (clear.redMain) expect(reset.config.redMainEnabled).toBe(before.redMain ?? false);

          // Rule: later FACTORY.md edits apply to every cleared setting.
          current = repoPolicy(after);
          const snapshot = await runtime.command({ action: "snapshot", projectKey: PROJECT_KEY });
          expect(snapshot.config.enabledTrackers).toEqual(
            clear.trackers ? expectedTrackers(after) : expectedTrackers({ trackers: chosen }),
          );
          expect(snapshot.config.redMainEnabled).toBe(clear.redMain ? (after.redMain ?? false) : redMain);
        },
      ),
      { numRuns: 40 },
    );
  });

  it("example: Reset to repo defaults after toggling a chip follows the next FACTORY.md edit", async () => {
    let current = repoPolicy({ trackers: ["github"], redMain: true });
    const { store, runtime } = createRuntime(() => current);
    await runtime.command({ action: "set_trackers", projectKey: PROJECT_KEY, enabledTrackers: ["local"] });
    await runtime.command({ action: "set_trackers", projectKey: PROJECT_KEY, redMainEnabled: false });
    const reset = await runtime.command({
      action: "set_trackers",
      projectKey: PROJECT_KEY,
      enabledTrackers: null,
      redMainEnabled: null,
    });
    expect(reset.configSources).toEqual({ trackers: "repo", redMain: "repo" });
    expect(store.configs.get(PROJECT_KEY)).not.toHaveProperty("enabledTrackers");
    expect(store.configs.get(PROJECT_KEY)).not.toHaveProperty("redMainEnabled");
    current = repoPolicy({ trackers: ["local", "linear"], redMain: false });
    const snapshot = await runtime.command({ action: "snapshot", projectKey: PROJECT_KEY });
    expect(snapshot.config.enabledTrackers).toEqual(["local", "linear"]);
    expect(snapshot.config.redMainEnabled).toBe(false);
  });

  it("example: a stored choice over a config.toml tracker list offers no repo reset, and clearing it restores config.toml", async () => {
    // config.toml's enabledTrackers suppresses the repo list, so there is no repo value to go back to.
    const policy = parseFactoryPolicy(
      "---\nintake:\n  trackers: [local]\n  label: agent-ready\n---\n",
      SOURCE,
      { enabledTrackers: ["github"] },
    );
    const { store, runtime } = createRuntime(() => policy);
    const set = await runtime.command({ action: "set_trackers", projectKey: PROJECT_KEY, enabledTrackers: ["linear"] });
    expect(set.configSources).toEqual({ trackers: "profile", redMain: "default" });
    const cleared = await runtime.command({ action: "set_trackers", projectKey: PROJECT_KEY, enabledTrackers: null });
    expect(cleared.configSources).toEqual({ trackers: "profile", redMain: "default" });
    expect(cleared.config.enabledTrackers).toEqual(["github"]);
    expect(store.configs.get(PROJECT_KEY)).not.toHaveProperty("enabledTrackers");
  });

  type LoopModel = { enrolled: boolean; mode: "dry_run" | "live"; team: string };
  type LoopStep =
    | { kind: "enroll" }
    | { kind: "set_enrolled"; enrolled: boolean }
    | { kind: "set_mode"; mode: "dry_run" | "live" }
    | { kind: "set_linear_team"; team: string };
  const loopStep: fc.Arbitrary<LoopStep> = fc.oneof(
    fc.constant<LoopStep>({ kind: "enroll" }),
    fc.boolean().map<LoopStep>((enrolled) => ({ kind: "set_enrolled", enrolled })),
    fc.constantFrom<"dry_run" | "live">("dry_run", "live").map<LoopStep>((mode) => ({ kind: "set_mode", mode })),
    fc.constantFrom("PWR", "LAB", "OPS").map<LoopStep>((team) => ({ kind: "set_linear_team", team })),
  );

  it("changing the Linear team never changes enrollment or mode (model)", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(loopStep, { minLength: 1, maxLength: 10 }), async (steps) => {
        const { runtime } = createRuntime(() => repoPolicy({ linearTeam: "PWR" }), { live: true });
        const model: LoopModel = { enrolled: false, mode: "dry_run", team: "PWR" };
        for (const step of steps) {
          if (step.kind === "set_mode" && step.mode === "live" && !model.enrolled) {
            await expect(
              runtime.command({ action: "set_mode", projectKey: PROJECT_KEY, mode: "live" }),
            ).rejects.toThrow();
            continue;
          }
          let snapshot: FactoryDeliveryLoopSnapshot;
          switch (step.kind) {
            case "enroll":
              snapshot = await runtime.command({ action: "enroll", projectKey: PROJECT_KEY });
              model.enrolled = true;
              model.mode = "dry_run";
              break;
            case "set_enrolled":
              snapshot = await runtime.command({ action: "set_enrolled", projectKey: PROJECT_KEY, enrolled: step.enrolled });
              if (step.enrolled && !model.enrolled) model.mode = "dry_run";
              model.enrolled = step.enrolled;
              break;
            case "set_mode":
              snapshot = await runtime.command({ action: "set_mode", projectKey: PROJECT_KEY, mode: step.mode });
              model.mode = step.mode;
              break;
            case "set_linear_team":
              snapshot = await runtime.command({
                action: "set_linear_team",
                projectKey: PROJECT_KEY,
                linearTeamKey: step.team,
              });
              model.team = step.team;
              break;
          }
          expect({
            enrolled: snapshot.config.enrolled,
            mode: snapshot.config.mode,
            team: snapshot.config.linearTeamKey,
          }).toEqual(model);
        }
        const reread = await runtime.command({ action: "snapshot", projectKey: PROJECT_KEY });
        expect({
          enrolled: reread.config.enrolled,
          mode: reread.config.mode,
          team: reread.config.linearTeamKey,
        }).toEqual(model);
      }),
      { numRuns: 40 },
    );
  });

  it("counterexample: a Live loop stays Live when the operator picks another Linear team", async () => {
    const { store, runtime } = createRuntime(() => repoPolicy({ linearTeam: "PWR" }), { live: true });
    await runtime.command({ action: "enroll", projectKey: PROJECT_KEY });
    await runtime.command({ action: "set_mode", projectKey: PROJECT_KEY, mode: "live" });
    const changed = await runtime.command({ action: "set_linear_team", projectKey: PROJECT_KEY, linearTeamKey: "LAB" });
    expect(changed.config.mode).toBe("live");
    expect(changed.config.enrolled).toBe(true);
    expect(changed.config.linearTeamKey).toBe("LAB");
    expect(store.configs.get(PROJECT_KEY)?.linearTeamKey).toBe("LAB");
  });
});
