import { afterEach, expect, it, vi } from "vitest";
import {
  appServerService,
  disposeDesktopAppServerService,
  resetAppServerServiceForTests,
} from "../app-server/desktop-app-server-service";
import * as settings from "../settings/desktop-settings-singleton";
import { buildForgePrToolDefinitions } from "../agent-tools/pwragent-forge-pr-agent-tools";
import { guardFactoryLaunchCreatePullRequest, guardFactoryLaunchLocalPr, prepareFactoryLaunchCreate } from "../factory-launch-ingress";
import { automaticFixture } from "./helpers/factory-automatic-fixture";
import { ctx, harness, json } from "./github-pr-tool-test-fixture";

afterEach(() => {
  vi.restoreAllMocks();
  disposeDesktopAppServerService();
});

const context = { backend: "codex", threadId: "coding", transport: "mcp" } as const;
const repository = { provider: "github", host: "github.com", owner: "sample", repo: "project" } as const;
const projectKey = "directory:/controlled/project";

function owner(mode: "live" | "observe", workflowId = "pr-late", excluded = false, autopilotMode = "semi_auto") {
  resetAppServerServiceForTests();
  const threadRef = "pwragent://thread/coding?backend=codex";
  const assignment = { workflowId, automation: { mode, excludedThreadRefs: excluded ? [threadRef] : [] } };
  vi.spyOn(settings, "getExistingDesktopConfigStore").mockReturnValue({
    read: () => ({
      tracking: { [projectKey]: true },
      projectPolicies: { [projectKey]: { autopilotMode } },
      workflowLibrary: { assignments: { [projectKey]: assignment } },
    }),
  } as unknown as ReturnType<typeof settings.getExistingDesktopConfigStore>);
  const item = {
    ...context, workflowId, projectKey, branch: "topic", worktreePath: "/controlled/wt", threadRef,
  };
  const execute = vi.fn(async () => ({ number: 42 }));
  const prepare = vi.fn(async () => ({ repository }));
  const resolveProject = vi.fn(async () => { throw new Error("Reached legacy publisher"); });
  Object.assign(appServerService, {
    resolveOwnedLocalItemForAction: async () => item,
    resolveOwnedFactoryProjectContext: resolveProject,
    readLocalOnlyFactoryItems: async () => [item],
    resolveCanonicalRepositoryKeyForProject: async () => "github.com/sample/project",
    forgePrToolScope: async () => ({ branch: "topic", directories: [item.worktreePath] }),
    forgePrToolService: () => ({ execute, prepare, resolveRepository: (args: { repository: typeof repository }) => args.repository }),
  });
  return { execute, prepare, resolveProject };
}

it.each(["semi_auto", "observe", "off"])("live PR Late retains publication for local %s", async (mode) => {
  const { resolveProject, execute } = owner("live", "pr-late", false, mode);
  await expect(appServerService.openFactoryLocalPullRequestForOwner({
    ...context, projectKey, draft: true, ignoreBehindBase: true,
  })).rejects.toThrow("PR Late");
  expect(resolveProject).not.toHaveBeenCalled();
  await expect(appServerService.runForgePrToolForAgent("create_pull_request", {
    repository, head: "topic",
  }, context)).rejects.toThrow("PR Late");
  expect(execute).not.toHaveBeenCalled();
});

// A local publication hold must reach the caller at either gate, before any forge work.
it.each(["preflight", "dispatch"] as const)("reports Factory ownership at create_pull_request %s", async (gate) => {
  const { execute, prepare } = owner("live");
  const tool = buildForgePrToolDefinitions(async (operation, args, caller) => {
    if (gate === "preflight") await appServerService.prepareForgePrToolForAgent(operation, args, caller);
    return appServerService.runForgePrToolForAgent(operation, args, caller);
  }).find((definition) => definition.name === "create_pull_request")!;
  const result = await tool.dispatch({
    repository, head: "topic", base: "main", title: "Updates", body: "Private body", addLabels: ["ci:a11y"],
    ...(gate === "dispatch" ? { head: "sample:topic", draft: true } : {}),
    attachments: Array.from({ length: 8 }, (_, i) => ({ path: `/controlled/wt/${i}.png`, alt: `After: image, ${i}` })),
  }, gate === "preflight" ? context : { ...context, threadId: "parallel", source: "script" });
  expect(prepare).not.toHaveBeenCalled();
  expect(execute).not.toHaveBeenCalled();
  expect(result).toMatchObject({ ok: false, code: "forbidden", message: expect.stringMatching(/PR Late.*Factory/) });
  expect(result).not.toHaveProperty("data.providerFailure");
  expect(JSON.stringify(result)).not.toMatch(/controlled|Private body|After:/);
});

it("preserves a PR Late refusal discovered during final GitHub admission", async () => {
  const { library, item } = automaticFixture("auto_ready", projectKey);
  await expect(prepareFactoryLaunchCreate(
    () => ({ tracking: { [projectKey]: true }, workflowLibrary: library }),
    { ...context, repository, head: "topic" }, async () => "github.com/sample/project", async () => [item()],
  )).rejects.toMatchObject({ code: "forbidden", message: expect.stringContaining("PR Late") });
});

it("keeps private enrollment read errors out of the final create check", async () => {
  const read = () => { throw new Error("ghp_fixtureSecret /private/config.toml"); };
  await expect(prepareFactoryLaunchCreate(read, { ...context, repository, head: "topic" },
    async () => undefined, async () => [])).rejects.toMatchObject({
    code: "cancelled", message: "Cannot confirm PR Late enrollment.",
  });
});

it("cancels a failed enrollment reread without putting GitHub on cooldown", async () => {
  const { client, calls } = harness(() => json([]));
  let reads = 0;
  const prepareCreate = () => prepareFactoryLaunchCreate(() => {
    if (++reads === 2) throw new Error("private config path");
    return undefined;
  }, { ...context, repository, head: "topic" }, async () => undefined, async () => []);
  const scope = ctx({ repository, prepareCreate });
  const create = client.execute("create_pull_request", { title: "Fix", base: "main", head: "topic" }, scope);
  await expect.soft(create).rejects.toMatchObject({ code: "cancelled", message: "Cannot confirm PR Late enrollment." });
  expect(calls).toHaveLength(0);
  await expect(client.execute("list_pull_requests", {}, scope)).resolves.toMatchObject({ pullRequests: [] });
});

it("checks the current owner exclusions on every single-thread publication", () => {
  const { library, item } = automaticFixture("auto_ready", projectKey);
  const config = { tracking: { [projectKey]: false }, workflowLibrary: library };
  const target = { ...item(), projectKey: "directory:/alias" };
  const check = () => guardFactoryLaunchLocalPr(config, target);
  expect(check).not.toThrow();
  config.tracking[projectKey] = true;
  const exclusions = library.assignments[projectKey]!.automation.excludedThreadRefs;
  exclusions.push(target.threadRef);
  expect(check).not.toThrow();
  exclusions.pop();
  expect(check).toThrow("PR Late");
});

it("reads each project's exclusions once for threads sharing a branch", async () => {
  const { library, item } = automaticFixture("auto_ready", projectKey);
  const first = item();
  const second = { ...first, threadId: "second", threadRef: "pwragent://thread/second?backend=codex" };
  const refs = [first.threadRef, second.threadRef];
  let visits = 0;
  const exclusions = library.assignments[projectKey]!.automation.excludedThreadRefs;
  refs.forEach((ref, index) => Object.defineProperty(exclusions, index, {
    configurable: true, get: () => { visits++; return ref; },
  }));
  const check = () => guardFactoryLaunchCreatePullRequest(
    { tracking: { [projectKey]: true }, workflowLibrary: library }, { ...context, repository, head: "topic" },
    async () => "github.com/sample/project", async () => [first, second],
  );
  await check();
  expect(visits).toBeLessThanOrEqual(refs.length);
  // A new approval or dispatch must see a withdrawn exclusion.
  exclusions.pop();
  await expect(check()).rejects.toMatchObject({ code: "forbidden" });
});

it("preserves ordinary create_pull_request for a project in observation mode", async () => {
  const { execute } = owner("observe");
  await appServerService.runForgePrToolForAgent("create_pull_request", { repository, head: "topic" }, context);
  expect(execute).toHaveBeenCalledTimes(1);
});

it("qualifies a fork's branch by the source project, independent of destination", async () => {
  const { execute } = owner("live");
  const action = (destination: string, head: string) => appServerService.runForgePrToolForAgent(
    "create_pull_request", { repository: { ...repository, owner: destination }, head }, { ...context, threadId: "other" });
  await action("sample", "unrelated:topic");
  await expect(action("upstream", "sample:topic")).rejects.toThrow("PR Late");
  expect(execute).toHaveBeenCalledTimes(1);
});

it("cancels a previously allowed PR at dispatch when PR Late has since been enabled", async () => {
  let mode: "live" | "observe" = "observe";
  const guard = await prepareFactoryLaunchCreate(() => ({
    tracking: { [projectKey]: true },
    workflowLibrary: { snippets: [], workflows: [], assignments: { [projectKey]: {
      workflowId: "pr-late",
      automation: {
        mode, paused: false, excludedThreadRefs: [], repairAuthority: "ask", mergeAuthority: "observe", spendUsd: 0, models: {},
      },
    } } },
  }), { ...context, repository, head: "topic" }, async () => "github.com/sample/project", async () => []);
  expect(guard).not.toThrow();
  mode = "live";
  expect(guard).toThrow("enrollment changed");
});

it.each([
  ["pr-early", false],
  ["pr-late", true],
] as const)("preserves %s when excluded=%s", async (workflowId, excluded) => {
  const { execute } = owner("live", workflowId, excluded);
  await appServerService.runForgePrToolForAgent("create_pull_request", { repository, head: "topic" }, context);
  expect(execute).toHaveBeenCalledTimes(1);
});

it("keeps the matching failed step visible across turn start and drops it on head change", () => {
  const f = automaticFixture();
  const { headOid, policyKey, git, disposition } = f.item();
  const stepId = disposition.nextStep!.step.id;
  const reason = "Implementing session is pinned to its provider.";
  f.ports.store.compareAndSet(undefined, {
    ...f.identity, workflowId: "pr-late", updatedAt: 1, done: [], resumedGates: [],
    failed: { stepId, reason, headOid, baseOid: git.baseTipCommit, policyKey, at: 1 },
  });
  f.activity.agentRunning = true;
  expect(f.item().disposition.reasonLine).toContain(reason);
  expect(f.item().disposition.auto).toBe(false);
  f.checkout.headOid = "e".repeat(40);
  expect(f.item().disposition.reasonLine).not.toContain(reason);
});

it("offers one-call operator confirmation to the owning thread without authorizing direct execution", async () => {
  const f = automaticFixture("auto_ready", projectKey);
  const { execute } = owner("live");
  const operatorFactoryCreate = vi.fn(async () => ({ reconcile: false }));
  Object.assign(appServerService, { readLocalOnlyFactoryItems: async () => [f.item()], operatorFactoryCreate });
  const caller = { ...context, ...f.identity, turnId: "active" };
  const args = { repository, head: "topic", base: "main", title: "Changes", body: "Details" };
  const prepared = await appServerService.prepareForgePrToolForAgent("create_pull_request", args, caller);
  expect(operatorFactoryCreate).toHaveBeenCalledWith(expect.anything(), expect.anything(), caller, true);
  expect(prepared.factoryHandback?.message).toContain(f.checkout.headOid);
  await expect(appServerService.runForgePrToolForAgent("create_pull_request", args, caller)).rejects.toThrow("PR Late");
  expect(execute).not.toHaveBeenCalled();
});

it("exempts only the known idle UX child on the same checkout", async () => {
  const { item, library } = automaticFixture("auto_ready", projectKey);
  const own = item();
  const child = { ...own, threadId: "ux", threadRef: "pwragent://thread/ux?backend=claude" };
  const offer = () => guardFactoryLaunchCreatePullRequest({ tracking: { [projectKey]: true }, workflowLibrary: library },
    { ...own, repository, head: own.branch }, async () => "github.com/sample/project",
    async () => [child, own], { base: "main", uxChildRef: () => child.threadRef });
  await expect(offer()).resolves.toBe(own);
  child.agentRunning = true;
  await expect(offer()).rejects.toThrow("PR Late");
});
