import { setupOwner } from "./helpers/factory-setup";
import { readFileSync } from "node:fs";
import path from "node:path";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { parseFactoryPolicy } from "@pwragent/owner-core/factory-policy";
import { defaultFactoryDeliveryLoopConfig, type FactoryTrackerKind } from "@pwragent/shared/factory-delivery-loop";
import {
  handleFactoryProjectSetup,
  type FactoryProjectSetupPorts,
} from "../factory/factory-agent-tools-service";

const PROJECT_KEY = "directory:/work/repo";
const BASE_SHA = "a".repeat(40);

it.each(["explicit", "replacement step"] as const)("requires the operator to raise Open PR authority through an %s", async (form) => {
  const library = { workflows: [], snippets: [], assignments: {} };
  const saveAssignment = vi.fn(async () => library);
  const result = await handleFactoryProjectSetup({
    ...setupOwner(),
    readRegisteredPolicy: async () => parseFactoryPolicy(undefined, { ref: "refs/remotes/origin/main", commitOid: BASE_SHA, found: false }),
    readLibrary: () => library, saveAssignment, listSkills: async () => [], readLoopConfig: () => undefined,
    enroll: async ({ projectKey }) => defaultFactoryDeliveryLoopConfig(projectKey), linearDiscovery: () => "missing",
  }, {
    operation: "configure_factory_project_workflow", context: {}, args: {
      projectKey: PROJECT_KEY, action: "assign_workflow", workflowId: "pr-early",
      ...(form === "explicit" ? { openPrAuthority: "auto_ready" } : {
        steps: [{ id: "open_pr", kind: "open_pr", label: "Open PR", gate: "auto_draft" }],
      }),
    },
  });
  expect(result).toMatchObject({ ok: false, error: { code: "policy_blocked" } });
  expect(saveAssignment).not.toHaveBeenCalled();
});

describe("read_factory_project_setup multi-tracker readiness (Bug 4)", () => {
  it("reports ready=true when GitHub Issues, local to-dos, and red-main CI are configured without Linear", async () => {
    const policy = parseFactoryPolicy(
      [
        "---",
        "intake:",
        "  trackers: [local, github]",
        "  github_labels: [factory]",
        "  red_main: true",
        "---",
      ].join("\n"),
      { ref: "refs/remotes/origin/main", commitOid: BASE_SHA, found: true },
    );

    const ports: FactoryProjectSetupPorts = {
      readRegisteredPolicy: async () => policy,
      readLibrary: () => ({ workflows: [], snippets: [], assignments: {} }),
      saveAssignment: async () => ({ workflows: [], snippets: [], assignments: {} }),
      listSkills: async () => [],
      readLoopConfig: () => undefined,
      enroll: async (args) => ({ ...defaultFactoryDeliveryLoopConfig(args.projectKey), enrolled: true, mode: "dry_run" }),
      linearDiscovery: () => "missing",
      githubStatus: () => ({
        enabled: true,
        hasGithubOrigin: true,
        repository: "pwrdrvr/PwrAgnt",
        ready: true,
      }),
    };

    const response = await handleFactoryProjectSetup(ports, {
      operation: "read_factory_project_setup",
      context: {},
      args: { projectKey: PROJECT_KEY },
    });

    expect(response.ok).toBe(true);
    if (!response.ok) return;

    const data = response.data as {
      deliveryLoop: { enabledTrackers?: FactoryTrackerKind[]; redMainEnabled?: boolean };
      tracker: { ready: boolean; provider: string; readySources?: string[] };
      trackers: {
        ready: boolean;
        readySources: string[];
        local: { enabled: boolean; ready: boolean };
        github: { enabled: boolean; ready: boolean; forgeEnabled: boolean; hasGithubOrigin: boolean };
        redMain: { enabled: boolean; ready: boolean };
        linear: { enabled: boolean; ready: boolean; discovery: string };
      };
    };

    expect(data.deliveryLoop.enabledTrackers).toEqual(["local", "github"]);
    expect(data.deliveryLoop.redMainEnabled).toBe(true);
    expect(data.tracker.ready).toBe(true);
    expect(data.tracker.provider).not.toBe("linear");
    expect(data.trackers).toMatchObject({
      ready: true,
      readySources: ["local", "github", "red_main"],
      local: { enabled: true, ready: true },
      github: { enabled: true, forgeEnabled: true, hasGithubOrigin: true, ready: true },
      redMain: { enabled: true, ready: true },
      linear: { enabled: false, discovery: "missing", ready: false },
    });
  });

  it("satisfies multi-tracker readiness invariants across all tracker/discovery combinations", async () => {
    const trackerKindsArb = fc.subarray<FactoryTrackerKind>(["local", "github", "linear"]);
    const discoveryArb = fc.constantFrom<"missing" | "untested" | "unsupported" | "ready" | "failed">(
      "missing",
      "untested",
      "unsupported",
      "ready",
      "failed",
    );

    await fc.assert(
      fc.asyncProperty(
        trackerKindsArb,
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        discoveryArb,
        fc.option(fc.constant("PWR"), { nil: undefined }),
        async (enabledTrackers, redMainEnabled, forgeEnabled, hasGithubOrigin, linearDiscovery, linearTeamKey) => {
          const githubReady = forgeEnabled && hasGithubOrigin;
          const policy = parseFactoryPolicy(
            [
              "---",
              "intake:",
              `  trackers: [${enabledTrackers.join(", ")}]`,
              `  red_main: ${redMainEnabled ? "true" : "false"}`,
              ...(linearTeamKey ? [`  linear_team: ${linearTeamKey}`] : []),
              "---",
            ].join("\n"),
            { ref: "refs/remotes/origin/main", commitOid: BASE_SHA, found: true },
          );
          const ports: FactoryProjectSetupPorts = {
            readRegisteredPolicy: async () => policy,
            readLibrary: () => ({ workflows: [], snippets: [], assignments: {} }),
            saveAssignment: async () => ({ workflows: [], snippets: [], assignments: {} }),
            listSkills: async () => [],
            readLoopConfig: () => undefined,
            enroll: async (args) => ({ ...defaultFactoryDeliveryLoopConfig(args.projectKey), enrolled: true, mode: "dry_run" }),
            linearDiscovery: () => linearDiscovery,
            githubStatus: () => ({
              enabled: forgeEnabled,
              hasGithubOrigin,
              ready: githubReady,
            }),
          };

          const response = await handleFactoryProjectSetup(ports, {
            operation: "read_factory_project_setup",
            context: {},
            args: { projectKey: PROJECT_KEY },
          });
          expect(response.ok).toBe(true);
          if (!response.ok) return;

          const data = response.data as {
            tracker: { ready: boolean; provider: string };
            trackers: {
              ready: boolean;
              local: { enabled: boolean; ready: boolean };
              github: { enabled: boolean; ready: boolean };
              redMain: { enabled: boolean; ready: boolean };
              linear: { enabled: boolean; ready: boolean };
            };
          };

          const expectedLocal = enabledTrackers.includes("local");
          const expectedGithub = enabledTrackers.includes("github") && githubReady;
          const expectedRedMain = redMainEnabled && enabledTrackers.includes("github") && githubReady;
          const expectedLinear = enabledTrackers.includes("linear") && linearDiscovery === "ready" && Boolean(linearTeamKey);
          const expectedAny = expectedLocal || expectedGithub || expectedRedMain || expectedLinear;
          const distinctReadyProviders = new Set<"local" | "github" | "linear">();
          if (expectedLocal) distinctReadyProviders.add("local");
          if (expectedGithub || expectedRedMain) distinctReadyProviders.add("github");
          if (expectedLinear) distinctReadyProviders.add("linear");

          expect(data.trackers.local.ready).toBe(expectedLocal);
          expect(data.trackers.github.ready).toBe(expectedGithub);
          expect(data.trackers.redMain.ready).toBe(expectedRedMain);
          expect(data.trackers.linear.ready).toBe(expectedLinear);
          expect(data.trackers.ready).toBe(expectedAny);
          expect(data.tracker.ready).toBe(expectedAny);
          if (distinctReadyProviders.size === 1) {
            expect(data.tracker.provider).toBe([...distinctReadyProviders][0]);
          } else if (distinctReadyProviders.size > 1) {
            expect(data.tracker.provider).toBe(expectedLinear ? "linear" : "multi");
          }
        },
      ),
      { numRuns: 40 },
    );
  });

  it("reports tracker.provider='github' (not 'multi') when only GitHub Issues and red-main CI are ready", async () => {
    const policy = parseFactoryPolicy(
      [
        "---",
        "intake:",
        "  trackers: [github]",
        "  red_main: true",
        "---",
      ].join("\n"),
      { ref: "refs/remotes/origin/main", commitOid: BASE_SHA, found: true },
    );
    const ports: FactoryProjectSetupPorts = {
      readRegisteredPolicy: async () => policy,
      readLibrary: () => ({ workflows: [], snippets: [], assignments: {} }),
      saveAssignment: async () => ({ workflows: [], snippets: [], assignments: {} }),
      listSkills: async () => [],
      readLoopConfig: () => undefined,
      enroll: async (args) => ({ ...defaultFactoryDeliveryLoopConfig(args.projectKey), enrolled: true, mode: "dry_run" }),
      linearDiscovery: () => "missing",
      githubStatus: () => ({
        enabled: true,
        hasGithubOrigin: true,
        repository: "pwrdrvr/PwrAgnt",
        ready: true,
      }),
    };

    const response = await handleFactoryProjectSetup(ports, {
      operation: "read_factory_project_setup",
      context: {},
      args: { projectKey: PROJECT_KEY },
    });

    expect(response.ok).toBe(true);
    if (!response.ok) return;
    const data = response.data as { tracker: { provider: string; ready: boolean; readySources: string[] } };
    expect(data.tracker.ready).toBe(true);
    expect(data.tracker.readySources).toEqual(["github", "red_main"]);
    expect(data.tracker.provider).toBe("github");
  });

  it("documents multi-tracker intake (local, github, red_main, linear) in factory-project-setup/SKILL.md", () => {
    const skillPath = path.resolve(
      import.meta.dirname,
      "../agent-tools/skills/factory-project-setup/SKILL.md",
    );
    const content = readFileSync(skillPath, "utf8");
    expect(content).toMatch(/trackers/i);
    expect(content).toMatch(/github_labels/i);
    expect(content).toMatch(/GitHub Issues/i);
    expect(content).toMatch(/red[- ]main/i);
  });
});

it("keeps live enrollment during coordinator setup and adopts only the caller's thread", async () => {
  const projectConfig = {
    ...defaultFactoryDeliveryLoopConfig(PROJECT_KEY, { linearTeamKey: "AST" }),
    enrolled: true,
    mode: "live" as const,
  };
  await fc.assert(fc.asyncProperty(fc.boolean(), async (withTeam) => {
    const calls: unknown[] = [];
    const ports: FactoryProjectSetupPorts = {
      readRegisteredPolicy: async () => parseFactoryPolicy("", { ref: "refs/heads/main", commitOid: BASE_SHA, found: false }),
      readLibrary: () => ({ workflows: [], snippets: [], assignments: {} }),
      saveAssignment: async () => ({ workflows: [], snippets: [], assignments: {} }),
      listSkills: async () => [],
      ...setupOwner(),
      readLoopConfig: () => projectConfig,
      enroll: async () => projectConfig,
      adoptCurrentThread: async (input) => { calls.push(input); return projectConfig; },
      linearDiscovery: () => "ready",
    };
    const context = { caller: { backend: "claude" as const, threadId: "existing-coordinator" } };
    const setup = await handleFactoryProjectSetup(ports, {
      operation: "configure_factory_project_workflow",
      context,
      args: { action: "enroll_dry_run", projectKey: PROJECT_KEY, ...(withTeam ? { linearTeamKey: "AST" } : {}) },
    });
    expect(setup).toMatchObject({ ok: true, data: { deliveryLoop: { mode: "live" } } });

    const response = await handleFactoryProjectSetup(ports, {
      operation: "configure_factory_project_workflow",
      context,
      args: { action: "adopt_current_thread", projectKey: PROJECT_KEY, issueKeys: ["AST-1", "AST-2"] },
    });
    expect(response).toMatchObject({ ok: true, data: { deliveryLoop: { mode: "live" } } });
    expect(calls).toEqual([{
      projectKey: PROJECT_KEY, threadRef: "pwragent://thread/existing-coordinator?backend=claude", issueKeys: ["AST-1", "AST-2"],
    }]);
  }), { numRuns: 5 });
});
