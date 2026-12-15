import { createOverlayStoreMock, createTestDesktopBackendRegistry, MockBackendClient } from "./helpers/backend-registry-fixture";
import { expect, it, vi } from "vitest";
import { GitWorkingStateService } from "../app-server/git-working-state-service";

vi.mock("../storage/factory-admission-storage", async (original) => ({
  ...await original<typeof import("../storage/factory-admission-storage")>(),
  createFactoryDeliveryLoopStorage: () => ({ listIssues: () => [] }),
}));

it("probes the active worktree with the canonical open PR base, excluding detached and closed PRs", async () => {
  const pr = {
    provider: "github.com", org: "example", repo: "repo", number: 1, state: "passing" as const,
    url: "https://github.com/example/repo/pull/1", headRefName: "child", baseRefName: "main",
  };
  const gitWorkingStateService = new GitWorkingStateService();
  const probe = vi.spyOn(gitWorkingStateService, "readWorkingState").mockResolvedValue(undefined);
  const registry = createTestDesktopBackendRegistry({
    codexClient: new MockBackendClient({ threads: [] }),
    gitWorkingStateService,
    overlayStore: createOverlayStoreMock({
      overlays: { "codex:one": {
        backend: "codex", threadId: "one", extraLinkedDirectories: [],
        prs: [pr, { ...pr, number: 2, state: "closed", headRefName: "closed" }],
        detachedPrs: [{ ...pr, number: 3, headRefName: "detached" }],
      } },
    }),
  });
  try {
    vi.spyOn(registry, "getCachedNavigationThread").mockReturnValue({
      id: "one", source: "codex", title: "Child", titleSource: "explicit",
      linkedDirectories: [{ id: "dir", path: "/repo", label: "repo", kind: "worktree", worktreePath: "/child" }],
    });
    vi.spyOn(registry, "resolveAgentCallerExecutionMode").mockResolvedValue("default");
    registry.setThreadPullRequestCanonicalizer(async (prs) => prs.map((row) => ({ ...row, baseRefName: "parent" })));
    await registry.constructionPorts().promptTemplateOwner({ backend: "codex", threadId: "one", transport: "mcp" }, true);
    expect(probe).toHaveBeenCalledWith("/child", {
      openPrBaseHints: [{ headRefName: "child", baseRefName: "parent", repositoryKey: "github.com/example/repo" }],
    });
  } finally {
    await registry.close();
  }
});
