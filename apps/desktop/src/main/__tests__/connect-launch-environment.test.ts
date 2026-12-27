import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { NavigationLaunchpadDraft } from "@pwragent/shared/contracts/navigation";
import { listBackgroundCodexEnvironmentOptions } from "../app-server/codex-environment-config";
import type { CodexEnvironmentCommandRunner } from "../app-server/codex-environment-runtime";
import type { ConnectLaunchChoice } from "../federation/connect-actions";
import { connectOwnerPort } from "../federation/connect-owner";
import { createOverlayStoreMock, createTestDesktopBackendRegistry, MockBackendClient } from "./helpers/backend-registry-fixture";

vi.mock("../app-server/codex-environment-config", async importOriginal => {
  const actual = await importOriginal<typeof import("../app-server/codex-environment-config")>();
  return { ...actual, listBackgroundCodexEnvironmentOptions: vi.fn(actual.listBackgroundCodexEnvironmentOptions) };
});

let root: string, project: string, worktree: string;
const key = () => "directory:" + project;
beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), "phone-environment-")));
  project = path.join(root, "app");
  worktree = path.join(root, "worktree");
  await mkdir(path.join(project, ".codex", "environments"), { recursive: true });
  await mkdir(worktree);
  // Nobody has committed this file, so no new worktree has it.
  await writeFile(path.join(project, ".codex", "environments", "web.toml"), 'version = 1\nname = "Web app"\n\n[setup]\nscript = "pnpm install"\n');
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

/** This computer as a phone reaches it, with a real registry and a pretend Git and shell. */
async function computer(run: (owner: ReturnType<typeof connectOwnerPort>, seen: {
  scripts: { cwd: string; command: string }[]; store: ReturnType<typeof createOverlayStoreMock>;
}) => Promise<void>, failure?: string) {
  const scripts: { cwd: string; command: string }[] = [];
  const store = createOverlayStoreMock();
  const registry = createTestDesktopBackendRegistry({
    codexClient: new MockBackendClient({ threads: [], archivedThreads: [] }), overlayStore: store,
    messagingStore: null, pdfToolMcpServer: null, threadTitleGenerationService: null,
    codexEnvironmentCommandRunner: (async ({ cwd, command }: { cwd: string; command: string }) => {
      scripts.push({ cwd, command });
      if (failure) throw new Error(failure);
      return { output: "ready", exitCode: 0, durationMs: 1 };
    }) as unknown as CodexEnvironmentCommandRunner,
    gitDirectoryService: {
      prepareLaunchpadWorkspace: async (draft: NavigationLaunchpadDraft) =>
        ({ cwd: draft.workMode === "worktree" ? worktree : draft.directoryPath, workMode: draft.workMode }),
    } as never,
  });
  vi.spyOn(registry, "listBackends").mockResolvedValue({ backends: [{ kind: "codex", label: "Codex", available: true,
    capabilities: { createThread: true }, executionModes: [{ mode: "default", label: "Default", available: true }], launchpadOptions: { models: [] } }] } as never);
  try {
    await run(connectOwnerPort(registry, {} as never), { scripts, store });
  } finally {
    await registry.close();
  }
}
const start = async (owner: ReturnType<typeof connectOwnerPort>, choice: ConnectLaunchChoice) =>
  (await owner.prepareThread!({ backend: "codex", projectKey: key(), projectLabel: "App", cwd: project, choice }))();

it("runs a project's setup in a new worktree, though its file is not committed", () => computer(async (owner, { scripts, store }) => {
  expect(await start(owner, { workMode: "worktree", environment: "web" })).toEqual({ backend: "codex", threadId: expect.any(String), executionMode: "default" });
  expect(scripts).toEqual([{ cwd: worktree, command: expect.stringContaining("pnpm install") }]);
  // The next sheet, and New Chat in this project, open on it.
  expect(await store.getDirectoryLaunchpad({ directoryKey: key() })).toMatchObject({ codexEnvironmentId: "web", hiddenFromDirectoryList: true });
  expect((await owner.environments!([{ key: key(), path: project }])).get(key())).toEqual({ options: [{ id: "web", name: "Web app" }], opens: "web" });
  // A phone that could not see the list gets the same, and one that chose none gets none.
  await start(owner, { workMode: "local" });
  await start(owner, { workMode: "worktree", environment: null });
  expect(scripts.map(({ cwd }) => cwd)).toEqual([worktree, project]);
}));

it("makes the thread and says why its setup failed", () => computer(async owner => {
  expect(await start(owner, { workMode: "worktree", environment: "web" })).toMatchObject({
    threadId: expect.any(String), setupFailure: { message: expect.stringContaining("No network"), phase: "setup", worktreeCleanupAvailable: true },
  });
}, "No network"));

it("runs nothing for an environment that is not in the project", () => computer(async (owner, { scripts }) => {
  await expect(start(owner, { workMode: "worktree", environment: "../secrets" })).rejects.toThrow("no longer in this project");
  expect(scripts).toEqual([]);
}));

it("offers the other projects when one never answers, and reads it once for every phone", () => computer(async owner => {
  const stuck = path.join(root, "stuck");
  const read = vi.mocked(listBackgroundCodexEnvironmentOptions), real = read.getMockImplementation()!;
  read.mockImplementation((path, platform) => path === stuck ? new Promise(() => {}) : real(path, platform));
  const projects = [{ key: "stuck", path: stuck }, { key: key(), path: project }];
  const offers = await Promise.all([owner.environments!(projects), owner.environments!(projects)]);
  for (const offer of offers) expect([...offer.keys()]).toEqual([key()]);
  expect(read.mock.calls.filter(([path]) => path === stuck)).toHaveLength(1);
  read.mockImplementation(real);
}));
