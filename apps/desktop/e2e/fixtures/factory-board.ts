import { execFile } from "node:child_process";
import { mkdir, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { SqliteFactoryDeliveryLoopStore } from "@pwragent/sqlite-storage/factory-delivery-loop-store";
import { SqliteThreadReviewStorage } from "@pwragent/sqlite-storage/thread-review-storage-sqlite";
import { defaultFactoryDeliveryLoopConfig } from "@pwragent/shared/factory-delivery-loop";
import type { ElectronApplication } from "@playwright/test";
import { McpConnectionRegistry } from "../../src/main/mcp-connections/mcp-connection-registry";
import { applyDesktopSettingsPatch } from "../../src/main/settings/desktop-config";
import { StateDb } from "../../src/main/state/state-db";
import { clickApplicationMenuItem } from "./application-menu";
import { expect, type Page } from "./electron-test";
import { seedProfileOverlayState } from "./overlay-state-seeding";
import { configTomlPathForHomeRoot, stateDbPathForHomeRoot } from "./readme-state-seeding";

const git = promisify(execFile);
export const factoryIssue = "10000000-0000-4000-a000-000000000042";
export const factoryBranch = "fix/keyboard-focus";
export const factoryReviewId = "aster-keyboard-review";
export const factoryRepositoryName = "Aster-Factory-Fixture";
export const factoryRepositoryOwner = "northwind-labs";

export async function factoryWorktreePath(homeRoot: string) {
  return path.join(await realpath(homeRoot), "aster-keyboard-focus");
}

export async function seedFactoryBoard(homeRoot: string) {
  const root = await realpath(homeRoot);
  const repository = path.join(root, "aster");
  const worktree = await factoryWorktreePath(homeRoot);
  await mkdir(repository);
  const run = async (args: string[], cwd = repository) => (await git("git", args, {
    cwd,
    env: { ...process.env, GIT_AUTHOR_DATE: "2026-10-01T12:00:00Z", GIT_COMMITTER_DATE: "2026-10-01T12:00:00Z" },
  })).stdout.trim();
  const commit = ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "--allow-empty", "--no-gpg-sign", "-m"];
  await run(["init", "--template=", "-b", "main"]);
  await run([...commit, "Aster base"]);
  const mergeBase = await run(["rev-parse", "HEAD"]);
  await run(["remote", "add", "origin", `https://github.com/${factoryRepositoryOwner}/${factoryRepositoryName}.git`]);
  await run(["worktree", "add", "-b", factoryBranch, worktree]);
  await run([...commit, "Keep focus on the selected row"], worktree);
  const head = await run(["rev-parse", "HEAD"], worktree);
  await run([...commit, "Advance the target after review"]);
  const base = await run(["rev-parse", "HEAD"]);
  await run(["update-ref", "refs/remotes/origin/main", base]);
  await seedProfileOverlayState(homeRoot, {
    directoryLaunchpads: [{
      directoryKey: `directory:${repository}`, directoryKind: "directory",
      directoryLabel: "Aster", directoryPath: repository, registeredAt: 1,
      backend: "codex", executionMode: "default", workMode: "local", prompt: "", createdAt: 1, updatedAt: 1,
    }],
  });
  applyDesktopSettingsPatch(configTomlPathForHomeRoot(homeRoot), {
    factory: {
      projectTracking: {
        projectKey: `directory:${repository}`,
        tracked: true,
      },
    },
  });
  const db = StateDb.open(stateDbPathForHomeRoot(homeRoot));
  try {
    new SqliteThreadReviewStorage(db).insert({
      backend: "codex", threadId: "thread-smoke", id: factoryReviewId, origin: "automatic",
      sourceKey: "message-2", title: "Aster keyboard review", status: "handled",
      items: [], createdAt: 1, updatedAt: 1,
      context: { workspacePath: worktree, repositoryPath: repository, gitBranch: factoryBranch, headCommit: head, baseCommit: mergeBase },
    });
  } finally {
    db.close();
  }
  return { worktree, head, base, mergeBase };
}

/** The fake Linear team the seeded delivery loop watches. */
export const fakeLinearTeamKey = "AST";

function fakeLinearMcpLogPath(homeRoot: string): string {
  return path.join(homeRoot, "fake-linear-mcp.log");
}

/**
 * Adds a local command MCP connection named "Linear" that runs
 * fake-linear-mcp-server.cjs under this test's Node, and a delivery loop for
 * the seeded Aster repository scoped to the whole AST team. The loop stays
 * unenrolled, so no tick runs; Backlog's Watching row still shows the Linear
 * Team and Project pickers and the whole-team note. Call after
 * `seedFactoryBoard`.
 */
export async function seedFakeLinearMcp(homeRoot: string) {
  const repository = path.join(await realpath(homeRoot), "aster");
  const server = fileURLToPath(new URL("./fake-linear-mcp-server.cjs", import.meta.url));
  new McpConnectionRegistry({ configPath: configTomlPathForHomeRoot(homeRoot) }).createStdio({
    displayName: "Linear",
    launch: { command: process.execPath, args: [server, "--log", fakeLinearMcpLogPath(homeRoot)], env: [] },
  });
  const db = StateDb.open(stateDbPathForHomeRoot(homeRoot));
  try {
    new SqliteFactoryDeliveryLoopStore(db).saveConfig({
      ...defaultFactoryDeliveryLoopConfig(`directory:${repository}`, { linearTeamKey: fakeLinearTeamKey, now: 1 }),
      linearProjectId: null,
    });
  } finally {
    db.close();
  }
}

/**
 * What the fake Linear server logged, the app's view of its connection, and a
 * fresh scope-options read, for a wait on Linear data that timed out.
 */
export async function describeFakeLinearMcp(homeRoot: string, page: Page): Promise<string> {
  const log = await readFile(fakeLinearMcpLogPath(homeRoot), "utf8")
    .catch((error: NodeJS.ErrnoException) => `(no log: ${error.code ?? String(error)})`);
  const app = await page.evaluate(async (team) => {
    type Api = {
      listMcpConnections?: () => Promise<unknown>;
      readFactoryLinearScopeOptions?: (team?: string) => Promise<unknown>;
    };
    const api = (window as Window & { pwragent?: Api }).pwragent;
    const settle = async (read: (() => Promise<unknown>) | undefined) => {
      try {
        return JSON.stringify(read ? await read() : "(no API)").slice(0, 1_500);
      } catch (error) {
        return `threw ${String(error)}`;
      }
    };
    return {
      connections: await settle(api?.listMcpConnections),
      teams: await settle(api?.readFactoryLinearScopeOptions && (() => api.readFactoryLinearScopeOptions!())),
      projects: await settle(api?.readFactoryLinearScopeOptions && (() => api.readFactoryLinearScopeOptions!(team))),
    };
  }, fakeLinearTeamKey);
  return [
    `fake Linear MCP log:\n${log}`,
    `connections: ${app.connections}`,
    `teams re-read: ${app.teams}`,
    `projects re-read: ${app.projects}`,
  ].join("\n");
}

/** Opens Factory from View or sidebar, selects Aster in the scope menu, and opens Board view. */
export async function openFactoryBoard(
  app: { window: Page; electronApp: ElectronApplication },
  entry: "menu" | "sidebar" = "menu",
  options?: { scope?: "all" | "aster"; homeView?: "queue" | "board" | "backlog" },
) {
  const sidebarButton = app.window.getByRole("button", { name: "Open Factory", exact: true });
  if (entry === "sidebar") await expect(sidebarButton).toBeVisible();
  const [factory] = await Promise.all([
    app.electronApp.waitForEvent("window", { timeout: 10_000 }),
    entry === "sidebar" ? sidebarButton.click({ timeout: 5_000 }) : clickApplicationMenuItem(app.electronApp, "View", "Factory"),
  ]);
  await expect(factory).toHaveURL(/#factory$/);
  // The titlebar names Factory; the board heading is visually hidden for screen readers.
  await expect(factory.getByRole("heading", { name: "Factory board" })).toBeAttached();
  const scopeTrigger = factory.getByTestId("factory-scope");
  await expect(scopeTrigger).toBeVisible();
  if ((options?.scope ?? "aster") === "aster") {
    await scopeTrigger.click();
    const scopeFilter = factory.getByTestId("factory-scope-filter");
    await scopeFilter.fill("Aster");
    await scopeFilter.press("Enter");
    await expect(scopeTrigger).toContainText("Aster");
  }
  const homeView = options?.homeView ?? "board";
  if (homeView !== "queue") {
    const tabName = homeView === "board" ? /^Board/ : /^Backlog/;
    await factory.getByTestId("factory-views").getByRole("tab", { name: tabName }).click();
  }
  return factory;
}

export async function fillFactoryBranch(factory: Page, worktree: string) {
  await factory.getByLabel("Branch", { exact: true }).fill(factoryBranch);
  await factory.getByLabel("Base ref", { exact: true }).fill("refs/remotes/origin/main");
  await factory.getByLabel("Worktree path (optional)", { exact: true }).fill(worktree);
  await factory.getByLabel("Review IDs (optional)", { exact: true }).fill(factoryReviewId);
  await factory.getByRole("button", { name: "Read branch evidence", exact: true }).click();
}
