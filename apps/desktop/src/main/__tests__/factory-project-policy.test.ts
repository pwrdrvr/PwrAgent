import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { defaultFactoryPolicy, parseFactoryPolicy } from "@pwragent/owner-core/factory-policy";
import { createManualPrRun, reduceFactoryRun } from "@pwragent/owner-core/factory-autopilot-engine";
import * as gitExecutable from "../app-server/git-executable";
import { parseFactoryProjectPolicy } from "../settings/factory-project-policy";
import type { FactoryAutopilotProjectSnapshot } from "@pwragent/shared/factory-autopilot";
import { factoryDispatchThread, resolveFactoryDispatchBackend } from "../factory/factory-dispatch-backend";
import { createGitDefaultBranchPolicyReader, createOwnerFactoryAutopilot } from "../factory/factory-autopilot-runtime";
import { performFactoryPullRequestAction } from "../factory/factory-pull-request-actions";
import { applyDesktopSettingsPatch, readDesktopSettingsConfig } from "../settings/desktop-config";
import { hasFactoryLaunchGrant } from "../factory/factory-local-authority";

it("restarts with a lower profile mode, the default-branch budget and the same PR Late assignment", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "factory-mode-"));
  const config = path.join(directory, "config.toml");
  const projectKey = "directory:/projects/local";
  const profile = () => readDesktopSettingsConfig(config).factory;
  const start = () => createOwnerFactoryAutopilot({
    leaseHeld: () => true,
    resolveProjectDir: async () => directory,
    resolvePolicySelection: async () => "refs/heads/main",
    store: {
      listRuns: () => [], listObserveEntries: () => [], readRun: () => undefined, readRunBySource: () => undefined,
      saveRunAndObserveEntries: () => { throw new Error("Unexpected run write"); }, resolveObserveEntry: () => undefined,
    },
    readLocalPolicy: (key) => profile()?.projectPolicies?.[key],
    readSpendingAuthority: () => ({ setupUsd: 100 }),
    updateLocalPolicy: async (key, patch) => {
      applyDesktopSettingsPatch(config, { factory: { projectPolicy: { projectKey: key, patch } } });
    },
  });
  try {
    const git = (...args: string[]) => execFileSync("git", args, { cwd: directory, stdio: "ignore" });
    git("init", "-b", "main");
    mkdirSync(path.join(directory, ".pwragent"));
    const policyPath = path.join(directory, ".pwragent", "FACTORY.md");
    writeFileSync(policyPath, "---\nautopilot:\n  daily_spend_usd: 500\n---\n");
    git("add", ".pwragent/FACTORY.md");
    git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "budget only");
    writeFileSync(policyPath, "---\nautopilot:\n  mode: off\n---\n");
    writeFileSync(config, `[[factory.projects]]
project_key = "${projectKey}"
autopilot_mode = "semi_auto"
workflow = "pr-late"
automation_mode = "live"
automation_paused = false
excluded_thread_refs = []
repair_authority = "ask"
merge_authority = "observe"
automation_spend_usd = 100
`);
    const assignment = profile()?.workflowLibrary?.assignments[projectKey];
    expect(hasFactoryLaunchGrant(projectKey, profile())).toBe(true);
    const runtime = start();
    const snapshot = { action: "snapshot", projectKey };
    expect(await runtime.command(snapshot)).toMatchObject({
      localMode: "semi_auto", policy: { autopilot: { mode: "semi_auto", dailySpendUsd: 500 } },
      budget: { limitUsd: 100, limits: [{ source: "setup", usd: 100 }, { source: "repository", usd: 500 }] },
    });
    const save = (autopilotMode: string) => runtime.command({
      action: "update_local_policy", projectKey, patch: { autopilotMode },
    });
    expect(await save("observe")).toMatchObject({ policy: { autopilot: { mode: "observe" } } });
    expect(hasFactoryLaunchGrant(projectKey, profile())).toBe(false);
    await save("off");
    expect(await start().command(snapshot)).toMatchObject({
      localMode: "off", policy: { autopilot: { mode: "off", dailySpendUsd: 500 } },
    });
    expect(profile()?.projectPolicies?.[projectKey]?.autopilotMode).toBe("off");
    // Legacy profiles infer tracking from a non-Off mode until explicitly saved.
    expect(profile()?.tracking?.[projectKey]).toBe(true);
    expect(profile()?.workflowLibrary?.assignments[projectKey]).toEqual(assignment);
    expect(hasFactoryLaunchGrant(projectKey, profile())).toBe(false);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it("merges successive operator edits across profile reloads, then overlays only explicit repository fields", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "factory-policy-"));
  const config = path.join(directory, "config.toml");
  const projectKey = "directory:/projects/a.b";
  const source = { ref: "origin/main", commitOid: "a".repeat(40), found: false };
  let markdown: string | undefined;
  let held = true;
  const runtime = createOwnerFactoryAutopilot({
    leaseHeld: () => held,
    resolveProjectDir: async () => directory,
    store: {
      listRuns: () => [], listObserveEntries: () => [], readRun: () => undefined, readRunBySource: () => undefined,
      saveRunAndObserveEntries: () => { throw new Error("Unexpected run write"); }, resolveObserveEntry: () => undefined,
    },
    policyReader: { readDefaultBranchPolicy: async () => ({
      policy: defaultFactoryPolicy({ ...source, found: markdown !== undefined, rawMarkdown: markdown }), warnings: [],
    }) },
    readLocalPolicy: (key) => readDesktopSettingsConfig(config).factory?.projectPolicies?.[key],
    updateLocalPolicy: async (key, patch) => {
      applyDesktopSettingsPatch(config, { factory: { projectPolicy: { projectKey: key, patch } } });
    },
  });
  try {
    writeFileSync(config, "[factory]\nrequire_exact_head_review = true\n");
    const save = (patch: unknown) => runtime.command({ projectKey, action: "update_local_policy", patch });
    expect(await runtime.command({ projectKey, action: "snapshot" })).toMatchObject({ policySource: "default", repoPolicyFound: false });
    await save({ autopilotMode: "semi_auto", linearTeam: "ENG", riskRouting: { lowRiskMaxFiles: 3 } });
    const saved = await save({ preferredBackend: "claude", reviewPolicy: { coverage: "exact_head", requiredReviewers: { low: 1, high: 2 } }, riskRouting: { allowGithubApprovedReady: false } });
    expect(saved).toMatchObject({ policySource: "local", repoPolicyFound: false, policy: {
      autopilot: { mode: "semi_auto" }, intake: { linearTeam: "ENG" }, preferredBackend: "claude",
      review: { coverage: "exact_head" }, seats: { byBand: { low: 1, high: 2 } }, riskRouting: { lowRiskMaxFiles: 3, allowGithubApprovedReady: false },
    } });
    markdown = "---\nautopilot:\n  mode: off\nseats:\n  low: 2\n  always_human:\n    - critical/**\nrisk_routing:\n  low_risk_max_files: 1\n---\n";
    const repo = await runtime.command({ projectKey, action: "snapshot" }) as FactoryAutopilotProjectSnapshot;
    expect(repo).toMatchObject({ policySource: "repo", repoPolicyFound: true, localMode: "semi_auto", policy: {
      autopilot: { mode: "off", repoMode: "off" }, intake: { linearTeam: "ENG" }, riskRouting: { lowRiskMaxFiles: 1, allowGithubApprovedReady: false },
    } });
    expect(repo.policy.seats.byBand.low).toBe(2);
    expect(repo.policy.seats.alwaysHuman).toEqual(expect.arrayContaining(["critical/**", "AGENTS.md"]));
    expect(readDesktopSettingsConfig(config).factory?.requireExactHeadReview).toBe(true);
    await expect(save({ riskRouting: { lowRiskMaxFiles: -1 } })).rejects.toThrow();
    await expect(runtime.command({
      action: "update_local_policy", projectKey: "repo:github.com/org/repo", patch: { autopilotMode: "off" },
    })).rejects.toThrow(/local checkout/i);
    held = false;
    await expect(save({ autopilotMode: "observe" })).rejects.toThrow(/lease/);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

it("reports the declared mode separately from the lower of the repository and local modes", () => {
  const source = { ref: "refs/heads/main", commitOid: "a".repeat(40), found: true };
  const modes = ["off", "observe", "semi_auto", "enforce"] as const;
  for (const autopilotMode of ["off", "observe", "semi_auto"] as const) {
    for (const declared of [...modes, undefined, "invalid"] as const) {
      const field = declared ? `  mode: ${declared}\n` : "";
      const { policy, warnings } = parseFactoryPolicy(
        `---\nautopilot:\n  daily_spend_usd: 500\n${field}---\n`, source, { autopilotMode },
      );
      const ceiling = declared === "invalid" ? "observe" : declared ?? "enforce";
      const expected = modes[Math.min(modes.indexOf(ceiling), modes.indexOf(autopilotMode))];
      expect(policy.autopilot.mode).toBe(expected);
      expect(policy.autopilot.repoMode).toBe(declared === "invalid" ? undefined : declared ?? null);
      if (declared === "invalid") expect(warnings.length).toBeGreaterThan(0);
    }
  }
});

it.each([
  ["claude", "codex", false, "claude"],
  ["unsupported", "claude", false, "claude"],
  ["claude", "claude", true, "codex"],
  [undefined, "unavailable", false, "codex"],
] as const)("dispatches with preference %s, default %s and isolation %s", async (preferred, fallback, isolatedBuilder, expected) => {
  const readDefault = vi.fn(async () => fallback);
  const listAvailable = vi.fn(async () => new Set(["claude"] as const));
  expect(await resolveFactoryDispatchBackend({ preferred, readDefault, listAvailable, isolatedBuilder })).toBe(expected);
  expect(listAvailable.mock.calls.length).toBeLessThanOrEqual(1);
  if (isolatedBuilder || preferred === expected) expect(readDefault).not.toHaveBeenCalled();
});

it("routes a follow-up to the thread's original provider and selects a compatible pinned-review host", () => {
  const builder = "pwragent://thread/builder?backend=claude";
  const reviewer = "pwragent://thread/reviewer?backend=codex";
  expect(factoryDispatchThread([builder, reviewer])).toEqual({ backend: "claude", threadId: "builder", ref: builder });
  expect(factoryDispatchThread([builder, reviewer], "codex")).toEqual({ backend: "codex", threadId: "reviewer", ref: reviewer });
  expect(factoryDispatchThread([builder], "codex")).toBeUndefined();
});

it("holds an unacknowledged merge when the owner's always-human policy cannot be read", async () => {
  const head = "a".repeat(40);
  const merge = vi.fn(async () => { throw new Error("unexpected merge"); });
  const result = await performFactoryPullRequestAction("merge", {
    projectKey: "directory:/repo", expectedHeadOid: head, prNumber: 1, prUrl: "https://github.com/org/repo/pull/1",
  }, {
    enabled: () => true, origin: async () => ({ host: "github.com", owner: "org", repo: "repo" }),
    alwaysHumanPatterns: async () => { throw new Error("policy unavailable"); },
    requestGithub: async () => ({ data: { repository: { pullRequest: {
      headRefOid: head, state: "OPEN", isDraft: false, files: { nodes: [{ path: "README.md" }], pageInfo: { hasNextPage: false } },
    } } } }), merge, ready: async () => {}, invalidate: () => {},
  });
  expect(result).toMatchObject({ ok: false, code: "unavailable", message: "policy unavailable" });
  expect(merge).not.toHaveBeenCalled();
});

it("accepts maxRounds: 0 for GitHub-approval-only policy across local validation, FACTORY.md parsing, and autopilot transitions", () => {
  const patch = parseFactoryProjectPolicy({
    riskRouting: { allowLowRiskFastPath: true, allowGithubApprovedReady: true },
    reviewPolicy: { maxRounds: 0 },
  });
  expect(patch.reviewPolicy?.maxRounds).toBe(0);

  const source = { ref: "origin/main", commitOid: "a".repeat(40), found: true };
  const parsed = parseFactoryPolicy("---\nautopilot:\n  mode: semi_auto\n  preferred_backend: claude\nreview:\n  max_rounds: 0\n---\n", source);
  expect(parsed.warnings).toEqual([]);
  expect(parsed.policy.review.maxRounds).toBe(0);
  expect(parsed.policy.preferredBackend).toBe("claude");

  const headOid = "b".repeat(40);
  const run = createManualPrRun({
    id: "run-gh-only",
    projectKey: "directory:/repo",
    repository: "org/repo",
    repositoryId: "R_repo",
    prNumber: 77,
    url: "https://github.com/org/repo/pull/77",
    title: "GitHub approval only PR",
    headOid,
    baseOid: "a".repeat(40),
    policy: parsed.policy,
    now: 1000,
  });
  const res = reduceFactoryRun(run, {
    kind: "pr_observed",
    prNumber: 77,
    prUrl: "https://github.com/org/repo/pull/77",
    headOid,
    baseOid: "a".repeat(40),
    checksState: "passed",
    changedFiles: ["src/a.ts"],
    at: 2000,
  }, {
    todaySpendUsd: 0,
    activeRunCount: 0,
  });
  expect(res.run.review.roundCapHit).toBe(false);
  expect(res.run.blockerKind).not.toBe("round_cap");
  expect(res.run.stage).toBe("land");
});

it("resolves default-branch policy with 1 warm Git spawn and coalesces concurrent callers", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "factory-policy-git-"));
  const spy = vi.spyOn(gitExecutable, "runGitCommand");
  try {
    execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: dir, stdio: "ignore" });
    execFileSync("git", ["commit", "--allow-empty", "-m", "init"], { cwd: dir, stdio: "ignore" });

    const reader = createGitDefaultBranchPolicyReader();
    spy.mockClear();
    await Promise.all(Array.from({ length: 8 }, () => reader.readDefaultBranchPolicy(dir)));
    expect(spy.mock.calls.length).toBeLessThanOrEqual(3);

    spy.mockClear();
    await reader.readDefaultBranchPolicy(dir);
    expect(spy.mock.calls.length).toBe(1);
  } finally {
    spy.mockRestore();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("evaluates syncInventory guards in one batch call across M pull requests", async () => {
  const readGuardsBatch = vi.fn(async (lookups: readonly unknown[]) =>
    lookups.map(() => ({ handsOff: false, mergeHeld: false, forgeAutomationPaused: false })));
  const readGuards = vi.fn(async () => { throw new Error("should use readGuardsBatch"); });
  const runtime = createOwnerFactoryAutopilot({
    leaseHeld: () => true,
    readLocalPolicy: () => ({ prImport: "all" }),
    resolveProjectDir: async () => "/repo",
    store: {
      listRuns: () => [], listObserveEntries: () => [], readRun: () => undefined, readRunBySource: () => undefined,
      saveRunAndObserveEntries: () => {}, resolveObserveEntry: () => undefined,
    },
    policyReader: {
      readDefaultBranchPolicy: async () => ({
        policy: defaultFactoryPolicy({ ref: "refs/heads/main", commitOid: "a".repeat(40), found: false }),
        warnings: [],
      }),
    },
    readGuards,
    readGuardsBatch,
  });

  await runtime.syncInventory({
    action: "sync_inventory",
    projectKey: "directory:/repo",
    repository: "org/repo",
    repositoryId: "R_repo",
    pullRequests: Array.from({ length: 40 }, (_, i) => ({
      prNumber: i + 1,
      title: `PR ${i + 1}`,
      url: `https://github.com/org/repo/pull/${i + 1}`,
      headOid: (i + 1).toString(16).padStart(40, "a"),
      lifecycle: "open",
      firstParty: true,
    })),
  });

  expect(readGuardsBatch).toHaveBeenCalledTimes(1);
  expect(readGuardsBatch.mock.calls[0]?.[0]).toHaveLength(40);
  expect(readGuards).not.toHaveBeenCalled();
});

it("round-trips the per-project PR import policy through config.toml and rejects unknown values", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "factory-pr-import-"));
  const config = path.join(directory, "config.toml");
  const projectKey = "directory:/projects/solo";
  try {
    writeFileSync(config, "# operator note\n[factory]\n");
    applyDesktopSettingsPatch(config, { factory: { projectPolicy: { projectKey, patch: { prImport: "mine" } } } });
    expect(readDesktopSettingsConfig(config).factory?.projectPolicies?.[projectKey]).toEqual({ prImport: "mine" });
    applyDesktopSettingsPatch(config, { factory: { projectPolicy: { projectKey, patch: { prImport: "all" } } } });
    expect(readDesktopSettingsConfig(config).factory?.projectPolicies?.[projectKey]?.prImport).toBe("all");
    expect(() => parseFactoryProjectPolicy({ prImport: "everything" })).toThrow("Invalid Factory project policy.");

    // A hand-edited unknown value fails closed for that project only.
    writeFileSync(config, `[[factory.projects]]\nproject_key = "${projectKey}"\npr_import = "everything"\n`);
    expect(readDesktopSettingsConfig(config).factory?.projectPolicies?.[projectKey]).toEqual({ autopilotMode: "off" });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it("persists placement policy and per-stage WIP caps cleanly in profile config.toml", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "factory-placement-toml-"));
  const configPath = path.join(directory, "config.toml");
  const projectKey = "directory:/projects/outpost-repo";
  try {
    writeFileSync(configPath, "[factory]\n");
    applyDesktopSettingsPatch(configPath, {
      factory: {
        projectPolicy: {
          projectKey,
          patch: {
            placement: {
              executionTarget: "outpost_contained",
              pinnedInstanceId: "outpost-arm-01",
              pinnedHostLabel: "outpost-arm-01",
              requireOutpostForExternalPrs: true,
            },
            stageWipCaps: {
              implement: 3,
              fix: 2,
              review: 2,
              preflight: 1,
              reservedReviewSlots: 1,
              maxTotalConcurrent: 6,
            },
          },
        },
      },
    });
    const reloaded = readDesktopSettingsConfig(configPath).factory?.projectPolicies?.[projectKey];
    expect(reloaded?.placement).toEqual({
      executionTarget: "outpost_contained",
      pinnedInstanceId: "outpost-arm-01",
      pinnedHostLabel: "outpost-arm-01",
      requireOutpostForExternalPrs: true,
    });
    expect(reloaded?.stageWipCaps).toEqual({
      implement: 3,
      fix: 2,
      review: 2,
      preflight: 1,
      reservedReviewSlots: 1,
      maxTotalConcurrent: 6,
    });

    // Finding #8: clearing pinnedInstanceId back to "Any Contained Outpost" must delete the TOML pin keys.
    applyDesktopSettingsPatch(configPath, {
      factory: {
        projectPolicy: {
          projectKey,
          patch: {
            placement: {
              executionTarget: "outpost_contained",
              pinnedInstanceId: undefined,
              pinnedHostLabel: undefined,
            },
          },
        },
      },
    });
    const afterClearPin = readDesktopSettingsConfig(configPath).factory?.projectPolicies?.[projectKey];
    expect(afterClearPin?.placement).toEqual({
      executionTarget: "outpost_contained",
      requireOutpostForExternalPrs: true,
    });

    // Switching from a pinned non-outpost peer to outpost_contained without a new pin also clears the peer pin.
    applyDesktopSettingsPatch(configPath, {
      factory: {
        projectPolicy: {
          projectKey,
          patch: {
            placement: {
              executionTarget: "peer",
              pinnedInstanceId: "mac-studio-peer",
              pinnedHostLabel: "Studio Peer",
            },
          },
        },
      },
    });
    expect(readDesktopSettingsConfig(configPath).factory?.projectPolicies?.[projectKey]?.placement?.pinnedInstanceId).toBe("mac-studio-peer");
    applyDesktopSettingsPatch(configPath, {
      factory: {
        projectPolicy: {
          projectKey,
          patch: {
            placement: { executionTarget: "outpost_contained" },
          },
        },
      },
    });
    expect(readDesktopSettingsConfig(configPath).factory?.projectPolicies?.[projectKey]?.placement?.pinnedInstanceId).toBeUndefined();
    expect(readDesktopSettingsConfig(configPath).factory?.projectPolicies?.[projectKey]?.placement?.pinnedHostLabel).toBeUndefined();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it("reads Autopilot policy from the branch the project delivers into: local base, named GitHub remote, or origin", async () => {
  // Without a selection, the default-branch reader prefers remote-tracking refs,
  // so a repository whose origin is not on GitHub reads refs/remotes/origin/main.
  const readDefaultBranchPolicy = vi.fn(async (_projectDir: string, selection?: string | { remote: string }) => ({
    policy: defaultFactoryPolicy({
      ref: typeof selection === "string"
        ? selection
        : selection ? `refs/remotes/${selection.remote}/HEAD` : "refs/remotes/origin/main",
      commitOid: "a".repeat(40),
      found: false,
    }),
    warnings: [],
  }));
  const selections: Record<string, string | { remote: string } | undefined> = {
    "directory:/local-only": "refs/heads/main",
    "directory:/upstream": { remote: "upstream" },
    "directory:/github": undefined,
  };
  const runtime = createOwnerFactoryAutopilot({
    leaseHeld: () => true,
    resolveProjectDir: async (projectKey) => projectKey.slice("directory:".length),
    resolvePolicySelection: async (projectKey) => selections[projectKey],
    store: {
      listRuns: () => [], listObserveEntries: () => [], readRun: () => undefined, readRunBySource: () => undefined,
      saveRunAndObserveEntries: () => {}, resolveObserveEntry: () => undefined,
    },
    policyReader: { readDefaultBranchPolicy },
  });

  expect((await runtime.readPolicy("directory:/local-only")).policy.source.ref).toBe("refs/heads/main");
  expect(readDefaultBranchPolicy).toHaveBeenLastCalledWith("/local-only", "refs/heads/main");
  // A project delivering to a GitHub remote other than origin reads that remote's default branch.
  expect((await runtime.readPolicy("directory:/upstream")).policy.source.ref).toBe("refs/remotes/upstream/HEAD");
  expect(readDefaultBranchPolicy).toHaveBeenLastCalledWith("/upstream", { remote: "upstream" });
  expect((await runtime.readPolicy("directory:/github")).policy.source.ref).toBe("refs/remotes/origin/main");
  expect(readDefaultBranchPolicy).toHaveBeenLastCalledWith("/github");
});
