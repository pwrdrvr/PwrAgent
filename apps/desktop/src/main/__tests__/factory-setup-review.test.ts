import { expect, it, vi } from "vitest";
import { parseFactoryPolicy } from "@pwragent/owner-core/factory-policy";
import { defaultFactoryDeliveryLoopConfig, type FactoryRepoPullRequest } from "@pwragent/shared/factory-delivery-loop";
import { resolveFactoryProjectAutomation, type FactoryProjectWorkflowAssignment } from "@pwragent/shared/factory-workflow";
import { operatorSetup } from "../agent-tools/factory-project-setup-validation";
import { buildPwrAgentFactoryToolDefinitions } from "../agent-tools/pwragent-factory-agent-tools";
import { handleFactoryProjectSetup, type FactoryProjectSetupPorts } from "../factory/factory-agent-tools-service";
import { operatorProjectSetup, projectSetupSnapshot, setupRevision } from "../factory/factory-project-setup";
import { checkedPeerInventory } from "../factory/factory-setup-inventory";
import { factorySettingsRevision } from "../settings/factory-project-automation";
import { setupOwner } from "./helpers/factory-setup";

const projectKey = "directory:/fixture";
const origin = { host: "github.com", owner: "fixture", repo: "current" };
const policy = (dailySpendUsd = 2) => parseFactoryPolicy(
  `---\nautopilot: {mode: semi_auto, daily_spend_usd: ${dailySpendUsd}}\n---`,
  { ref: "refs/remotes/origin/main", commitOid: "a".repeat(40), found: true },
  { dailySpendUsd: 20, autopilotMode: "semi_auto" },
);
const assignment: FactoryProjectWorkflowAssignment = {
  workflowId: "pr-late",
  attestedPlanDigest: "a".repeat(64),
  automation: { ...resolveFactoryProjectAutomation(), mode: "live", spendUsd: 10, turnMaxUsd: 1, jevMaxUsd: 0 },
};
function fixture() {
  const library = { workflows: [], snippets: [], assignments: { [projectKey]: assignment } };
  const owner = setupOwner(() => library);
  const environment = vi.fn(async () => ({
    ...await owner.environment(projectKey),
    config: {
      tracking: { [projectKey]: true }, workflowLibrary: library,
      projectPolicies: { [projectKey]: { autopilotMode: "semi_auto" as const, dailySpendUsd: 20 } },
    },
  }));
  const saveAssignment = vi.fn(async (_key: string, next: FactoryProjectWorkflowAssignment, _revision: string) =>
    ({ ...library, assignments: { [projectKey]: next } }));
  const ports: FactoryProjectSetupPorts = {
    ...owner, environment, saveAssignment,
    readRegisteredPolicy: async () => ({ ...policy(), origin }), readLibrary: () => library,
    listSkills: async () => [], readLoopConfig: () => undefined, linearDiscovery: () => "missing",
    enroll: async () => defaultFactoryDeliveryLoopConfig(projectKey),
  };
  return { ports, environment, saveAssignment };
}

const operation = "configure_factory_project_workflow" as const;
const args = { projectKey, action: "assign_workflow", workflowId: "pr-early" } as const;

it("uses live turn metadata rather than the stored Agent mode", async () => {
  const { ports, environment, saveAssignment } = fixture();
  const input = { ...args, expectedRevision: setupRevision(projectKey, await environment(), policy()) };
  ports.authorizedAgent = async (caller) => caller?.turnId !== "restricted";
  const tool = buildPwrAgentFactoryToolDefinitions(async (request) => {
    if (request.operation !== operation) throw new Error("Unexpected operation");
    return handleFactoryProjectSetup(ports, request);
  }).find((entry) => entry.name === operation)!;
  await tool.dispatch(input, { backend: "codex", threadId: "agent", turnId: "restricted", transport: "codex_dynamic_tool" });
  expect(saveAssignment).not.toHaveBeenCalled();
  await tool.dispatch(input, { backend: "codex", threadId: "agent", turnId: "full", transport: "codex_dynamic_tool" });
  expect(saveAssignment).toHaveBeenCalledTimes(1);
});

it("passes the fresh delivery remote to ownership verification", async () => {
  const { ports, environment } = fixture();
  await handleFactoryProjectSetup(ports, { operation: "read_factory_project_setup", args: { projectKey }, context: {} });
  expect(environment).toHaveBeenCalledWith(projectKey, origin);
  const env = await environment();
  const before = { ...env, repositoryKey: "github.com/fixture/old" };
  const after = { ...env, repositoryKey: "github.com/fixture/current" };
  expect(setupRevision(projectKey, before, policy())).not.toBe(setupRevision(projectKey, after, policy()));
});

it.each(["legacy", "revisioned"])("preserves approved costs on a %s workflow-only save during discovery", async (mode) => {
  const { ports, environment, saveAssignment } = fixture();
  const env = { ...await environment(), modelPlan: () => ({ digest: "pending", holds: ["Unavailable"], summaries: [] }) };
  ports.environment = async () => env;
  const result = await handleFactoryProjectSetup(ports, {
    operation, context: {}, args: { ...args, ...(mode === "revisioned" ? { expectedRevision: setupRevision(projectKey, env, policy()) } : {}) },
  });
  expect(result.ok).toBe(true);
  expect(saveAssignment).toHaveBeenCalledWith(projectKey, { ...assignment, workflowId: "pr-early" }, factorySettingsRevision(env.config, projectKey));
  if (result.ok) expect(result.data.automation).not.toHaveProperty("turnMaxUsd");
});

it("keeps revision checks for edits that change automation", async () => {
  const { ports, saveAssignment } = fixture();
  const update = { ...args, automation: resolveFactoryProjectAutomation() };
  for (const request of [update, { ...update, expectedRevision: "stale" }]) {
    expect(await handleFactoryProjectSetup(ports, { operation, context: {}, args: request }))
      .toMatchObject({ ok: false, error: { code: "policy_blocked" } });
  }
  expect(saveAssignment).not.toHaveBeenCalled();
});

it.each([0, 1, 12])("uses the lower of the project budget and a repository ceiling of %i", async (cap) => {
  const snapshot = projectSetupSnapshot(projectKey, await fixture().environment(), policy(cap));
  expect(snapshot.automation.spendUsd).toBe(Math.min(10, cap));
  expect(snapshot.preview.find((row) => row.stepId === "review")?.automatic).toBe(cap > 0);
});

it("shows independent request ceilings and keeps a stricter repository approval gate", async () => {
  const env = await fixture().environment();
  const parsed = policy();
  parsed.policy.workflow = { steps: [
    { id: "commit", label: "Commit", kind: "commit", gate: "auto" },
    { id: "open_pr", label: "Publish", kind: "open_pr", gate: "ask" },
  ] };
  const snapshot = projectSetupSnapshot(projectKey, env, parsed, {
    assignment: { ...assignment, openPrAuthority: "auto_ready" }, tracked: true,
  });
  expect(snapshot.requestCeilings).toEqual({ threadsPerProjectDay: 24, turnsPerThreadDay: 8, decisionsPerThreadDay: 8 });
  expect(snapshot.openPrAuthority).toBe("ask");
  expect(snapshot.preview.find((row) => row.stepId === "open_pr")?.automatic).toBe(false);
});

it("a manual checkpoint does not disable automatic review after that checkpoint", async () => {
  const snapshot = projectSetupSnapshot(projectKey, await fixture().environment(), policy());
  expect(snapshot.preview[0]).toMatchObject({ stepId: "commit", automatic: false });
  expect(snapshot.preview.find((row) => row.stepId === "review")).toMatchObject({ automatic: true });
});

it("acknowledges a committed untrack without a second project read", async () => {
  const { ports, environment, saveAssignment } = fixture();
  const read = vi.fn(ports.readRegisteredPolicy).mockResolvedValueOnce(policy()).mockRejectedValue(new Error("Access revoked"));
  const saved = await operatorProjectSetup({ readRegisteredPolicy: read, environment, saveAssignment }, {
    projectKey, tracked: false, assignment, action: "save", expectedRevision: setupRevision(projectKey, await environment(), policy()),
  });
  expect(saved).toMatchObject({ tracked: false, eligibleThreadRefs: [] });
  expect(read).toHaveBeenCalledTimes(1);
  expect(saveAssignment).toHaveBeenCalledTimes(1);
});

it.each(["title", "headBranch", "repositoryKey", "url", "issueReferences"])("rejects malformed peer PR %s", (field) => {
  const row = {
    threadRef: "pwragent://thread/fixture?backend=codex", hostLabel: "peer", status: "idle" as const,
    title: "Work", branches: [], issueReferences: [],
    pullRequests: [{ number: 1, [field]: 42 } as FactoryRepoPullRequest],
  };
  expect(() => checkedPeerInventory({ items: [], deliveryOwnership: { project: [row] } }, "project", "peer")).toThrow(/incomplete/);
});

it("rejects blank thread exclusions before preview and persistence", () => {
  expect(operatorSetup.safeParse({
    projectKey, action: "preview", tracked: true, expectedRevision: "abc",
    assignment: { ...assignment, automation: { ...assignment.automation, excludedThreadRefs: ["   "] } },
  }).success).toBe(false);
});

it("holds previously attested unlimited coding when the owner cannot supply subscription evidence", async () => {
  const env = await fixture().environment();
  const saved = { ...assignment, automation: { ...assignment.automation!, codingBudgetMode: "unlimited" as const } };
  delete saved.automation.turnMaxUsd;
  const snapshot = projectSetupSnapshot(projectKey, {
    ...env, config: { tracking: env.config.tracking, workflowLibrary: { ...env.config.workflowLibrary, assignments: { [projectKey]: saved } } },
  }, parseFactoryPolicy(undefined, { ref: "origin/main", commitOid: "a".repeat(40), found: false }));
  expect(snapshot.plan.digest).toBe(saved.attestedPlanDigest);
  expect(snapshot.codingBudget).toMatchObject({
    mode: "unlimited", effectiveUnlimited: false, holdReason: expect.stringMatching(/subscription/i),
  });
});
