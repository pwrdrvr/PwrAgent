import { afterEach, expect, it, vi } from "vitest";
import {
  appServerService,
  disposeDesktopAppServerService,
  resetAppServerServiceForTests,
} from "../app-server/desktop-app-server-service";
import * as settings from "../settings/desktop-settings-singleton";

afterEach(() => {
  vi.restoreAllMocks();
  disposeDesktopAppServerService();
});

const context = { backend: "codex", threadId: "coding", transport: "mcp" } as const;
const repository = { provider: "github", host: "github.com", owner: "sample", repo: "project" } as const;
const projectKey = "directory:/controlled/project";

function owner(mode: "live" | "observe", workflowId = "pr-late", excluded = false) {
  resetAppServerServiceForTests();
  const threadRef = "pwragent://thread/coding?backend=codex";
  const assignment = { workflowId, automation: { mode, excludedThreadRefs: excluded ? [threadRef] : [] } };
  vi.spyOn(settings, "getExistingDesktopConfigStore").mockReturnValue({
    read: () => ({
      tracking: { [projectKey]: true },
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
    forgePrToolService: () => ({ execute, prepare, resolveRepository: () => repository }),
  });
  return { execute, prepare, resolveProject };
}

it("blocks an early Factory draft even with ignoreBehindBase before the legacy publisher", async () => {
  const { resolveProject } = owner("live");
  await expect(appServerService.openFactoryLocalPullRequestForOwner({
    ...context, projectKey, draft: true, ignoreBehindBase: true,
  })).rejects.toThrow("PR Late");
  expect(resolveProject).not.toHaveBeenCalled();
});

it("refuses create_pull_request before approval and again at dispatch after enrollment", async () => {
  const { execute, prepare } = owner("live");
  const args = { repository, head: "sample:topic", draft: true };
  await expect(appServerService.prepareForgePrToolForAgent("create_pull_request", args, context)).rejects.toThrow("PR Late");
  await expect(appServerService.runForgePrToolForAgent("create_pull_request", args, {
    ...context, threadId: "parallel",
  })).rejects.toThrow("PR Late");
  expect(prepare).not.toHaveBeenCalled();
  expect(execute).not.toHaveBeenCalled();
});

it("preserves ordinary create_pull_request for a project in observation mode", async () => {
  const { execute } = owner("observe");
  await appServerService.runForgePrToolForAgent("create_pull_request", { repository, head: "topic" }, context);
  expect(execute).toHaveBeenCalledTimes(1);
});

it.each([
  ["pr-early", false],
  ["pr-late", true],
] as const)("preserves %s when excluded=%s", async (workflowId, excluded) => {
  const { execute } = owner("live", workflowId, excluded);
  await appServerService.runForgePrToolForAgent("create_pull_request", { repository, head: "topic" }, context);
  expect(execute).toHaveBeenCalledTimes(1);
});
