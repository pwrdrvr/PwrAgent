import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, test } from "./fixtures/electron-test";
import { launchElectronApp } from "./fixtures/electron-app";
import { launchpadWorkspaceBar } from "./fixtures/launchpad-where";
import { writeOnboardingProjectSeed } from "../src/main/onboarding/onboarding-project-seed";

function initGitRepo(repoDir: string, commitMessage: string): void {
  execFileSync("git", ["init"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["checkout", "-B", "main"], { cwd: repoDir, stdio: "ignore" });
  execFileSync(
    "git",
    [
      "-c",
      "user.name=PwrAgent Tests",
      "-c",
      "user.email=pwragent-tests@example.invalid",
      "commit",
      "--allow-empty",
      "-m",
      commitMessage,
    ],
    { cwd: repoDir, stdio: "ignore" },
  );
}

async function createFirstTwoThreadsFixture(): Promise<{
  cleanup: () => Promise<void>;
  fixturePath: string;
  newestRepoDir: string;
  olderRepoDir: string;
}> {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), "pwragent-first-two-threads-e2e-"));
  const newestRepoDir = path.join(rootDir, "NewestRepo");
  const olderRepoDir = path.join(rootDir, "OlderRepo");
  const worktreeDir = path.join(rootDir, ".pwragent", "worktrees", "wt-thread-2", "NewestRepo");
  await mkdir(newestRepoDir, { recursive: true });
  await mkdir(olderRepoDir, { recursive: true });
  initGitRepo(newestRepoDir, "Seed newest onboarding repo");
  initGitRepo(olderRepoDir, "Seed older onboarding repo");

  const thread1Summary = {
    id: "thread-first-local",
    title: "Audit NewestRepo layout",
    titleSource: "derived" as const,
    summary: "NewestRepo has a clean layout.",
    source: "codex" as const,
    executionMode: "default" as const,
    gitBranch: "main",
    linkedDirectories: [
      {
        id: "newest-repo-local",
        label: "NewestRepo",
        path: newestRepoDir,
        kind: "local" as const,
      },
    ],
    updatedAt: 1_760_000_001_000,
  };

  const thread2Summary = {
    id: "thread-second-worktree",
    title: "Implement feature in isolated worktree",
    titleSource: "derived" as const,
    summary: "Implemented inside the new worktree.",
    source: "codex" as const,
    executionMode: "default" as const,
    gitBranch: "HEAD",
    linkedDirectories: [
      {
        id: "newest-repo-worktree",
        label: "NewestRepo",
        path: newestRepoDir,
        worktreePath: worktreeDir,
        kind: "worktree" as const,
      },
    ],
    updatedAt: 1_760_000_002_000,
  };

  const fixturePath = path.join(rootDir, "first-two-threads.fixture.json");
  await writeFile(
    fixturePath,
    JSON.stringify(
      {
        metadata: {
          backend: "codex",
          scenario: "first-two-threads-onboarding",
          threadId: "thread-first-local",
        },
        steps: [
          {
            id: "initialize-1",
            kind: "response",
            method: "initialize",
            result: {
              serverInfo: {
                name: "Replay Codex",
                version: "1.0.0",
              },
              methods: ["thread/list", "thread/read", "skills/list", "thread/start", "turn/start"],
            },
          },
          {
            id: "thread-list-empty",
            kind: "response",
            method: "thread/list",
            result: [],
          },
          {
            id: "thread-start-fail-once",
            kind: "response",
            method: "thread/start",
            error: {
              code: -32000,
              message: "Temporary launch timeout",
            },
          },
          {
            id: "thread-start-1",
            kind: "response",
            method: "thread/start",
            result: {
              threadId: "thread-first-local",
            },
          },
          {
            id: "turn-start-1",
            kind: "response",
            method: "turn/start",
            result: {
              threadId: "thread-first-local",
              turnId: "turn-first-1",
            },
          },
          {
            id: "thread-list-after-first",
            kind: "response",
            method: "thread/list",
            afterResponseId: "thread-start-1",
            result: [thread1Summary],
          },
          {
            id: "thread-read-first-initial",
            kind: "response",
            method: "thread/read",
            threadId: "thread-first-local",
            afterResponseId: "thread-start-1",
            result: {
              entries: [],
              messages: [],
              pagination: {
                supportsPagination: false,
                hasPreviousPage: false,
              },
            },
          },
          {
            id: "turn-started-1",
            kind: "notification",
            notification: {
              method: "turn/started",
              params: {
                threadId: "thread-first-local",
                turn: {
                  id: "turn-first-1",
                  status: "inProgress",
                },
              },
            },
          },
          {
            id: "turn-completed-1",
            kind: "notification",
            notification: {
              method: "turn/completed",
              params: {
                threadId: "thread-first-local",
                turnId: "turn-first-1",
                turn: {
                  id: "turn-first-1",
                  status: "completed",
                  output: [],
                },
              },
            },
          },
          {
            id: "thread-read-first-completed",
            kind: "response",
            method: "thread/read",
            threadId: "thread-first-local",
            afterResponseId: "thread-start-1",
            result: {
              entries: [
                {
                  type: "message",
                  id: "thread-1-msg-user",
                  role: "user",
                  text: "Audit NewestRepo layout",
                },
                {
                  type: "message",
                  id: "thread-1-msg-assistant",
                  role: "assistant",
                  text: "NewestRepo has a clean layout.",
                },
              ],
              messages: [
                {
                  id: "thread-1-msg-user",
                  role: "user",
                  text: "Audit NewestRepo layout",
                },
                {
                  id: "thread-1-msg-assistant",
                  role: "assistant",
                  text: "NewestRepo has a clean layout.",
                },
              ],
              lastUserMessage: "Audit NewestRepo layout",
              lastAssistantMessage: "NewestRepo has a clean layout.",
              pagination: {
                supportsPagination: false,
                hasPreviousPage: false,
              },
            },
          },
          {
            id: "thread-start-2",
            kind: "response",
            method: "thread/start",
            afterResponseId: "thread-start-1",
            result: {
              threadId: "thread-second-worktree",
            },
          },
          {
            id: "turn-start-2",
            kind: "response",
            method: "turn/start",
            afterResponseId: "thread-start-2",
            result: {
              threadId: "thread-second-worktree",
              turnId: "turn-second-1",
            },
          },
          {
            id: "thread-list-after-second",
            kind: "response",
            method: "thread/list",
            afterResponseId: "thread-start-2",
            result: [thread2Summary, thread1Summary],
          },
          {
            id: "thread-read-second-initial",
            kind: "response",
            method: "thread/read",
            threadId: "thread-second-worktree",
            afterResponseId: "thread-start-2",
            result: {
              entries: [],
              messages: [],
              pagination: {
                supportsPagination: false,
                hasPreviousPage: false,
              },
            },
          },
          {
            id: "turn-started-2",
            kind: "notification",
            notification: {
              method: "turn/started",
              params: {
                threadId: "thread-second-worktree",
                turn: {
                  id: "turn-second-1",
                  status: "inProgress",
                },
              },
            },
          },
          {
            id: "turn-completed-2",
            kind: "notification",
            notification: {
              method: "turn/completed",
              params: {
                threadId: "thread-second-worktree",
                turnId: "turn-second-1",
                turn: {
                  id: "turn-second-1",
                  status: "completed",
                  output: [],
                },
              },
            },
          },
          {
            id: "thread-read-second-completed",
            kind: "response",
            method: "thread/read",
            threadId: "thread-second-worktree",
            afterResponseId: "thread-start-2",
            result: {
              entries: [
                {
                  type: "message",
                  id: "thread-2-msg-user",
                  role: "user",
                  text: "Implement feature in isolated worktree",
                },
                {
                  type: "message",
                  id: "thread-2-msg-assistant",
                  role: "assistant",
                  text: "Implemented inside the new worktree.",
                },
              ],
              messages: [
                {
                  id: "thread-2-msg-user",
                  role: "user",
                  text: "Implement feature in isolated worktree",
                },
                {
                  id: "thread-2-msg-assistant",
                  role: "assistant",
                  text: "Implemented inside the new worktree.",
                },
              ],
              lastUserMessage: "Implement feature in isolated worktree",
              lastAssistantMessage: "Implemented inside the new worktree.",
              pagination: {
                supportsPagination: false,
                hasPreviousPage: false,
              },
            },
          },
        ],
      },
      null,
      2,
    ),
    "utf8",
  );

  return {
    fixturePath,
    newestRepoDir,
    olderRepoDir,
    cleanup: async () => {
      await rm(rootDir, { recursive: true, force: true });
    },
  };
}

async function createEmptyDayOneFixture(): Promise<{
  cleanup: () => Promise<void>;
  fixturePath: string;
}> {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), "pwragent-day-one-empty-e2e-"));
  const fixturePath = path.join(rootDir, "day-one-empty.fixture.json");
  await writeFile(
    fixturePath,
    JSON.stringify(
      {
        metadata: {
          backend: "codex",
          scenario: "day-one-empty-hero",
        },
        steps: [
          {
            id: "initialize-1",
            kind: "response",
            method: "initialize",
            result: {
              serverInfo: {
                name: "Replay Codex",
                version: "1.0.0",
              },
              methods: ["thread/list", "thread/read", "skills/list", "thread/start", "turn/start"],
            },
          },
          {
            id: "thread-list-empty",
            kind: "response",
            method: "thread/list",
            result: [],
          },
        ],
      },
      null,
      2,
    ),
    "utf8",
  );

  return {
    fixturePath,
    cleanup: async () => {
      await rm(rootDir, { recursive: true, force: true });
    },
  };
}

test.describe("Post-onboarding first two threads launchpad (PWR-237)", () => {
  test("lands in newest onboarding project, retries failed first send, starts Thread 2 in a new worktree, and reopens both threads independently", async () => {
    const fixture = await createFirstTwoThreadsFixture();
    const app = await launchElectronApp({
      fixturePath: fixture.fixturePath,
      preLaunchHook: async (homeRoot) => {
        const profileDir = path.join(homeRoot, ".pwragent", "profiles", "default");
        writeOnboardingProjectSeed(profileDir, [
          fixture.newestRepoDir,
          fixture.olderRepoDir,
        ]);
      },
    });

    try {
      const { window } = app;

      // 1. Startup lands directly in the newest onboarding-seeded project with
      // visible Project + [ Local | New worktree ] controls and no Day-1 promo tiles.
      const workspaceBar = launchpadWorkspaceBar(window);
      await expect(workspaceBar).toBeVisible({ timeout: 20_000 });
      await expect(
        workspaceBar.getByRole("button", { name: "Project: NewestRepo" }),
      ).toBeVisible();
      const workspaceMode = workspaceBar.getByRole("group", { name: "Workspace mode" });
      await expect(workspaceMode).toHaveAttribute("data-value", "local");
      await expect(
        workspaceMode.getByRole("button", { name: /^Local/ }),
      ).toHaveAttribute("aria-pressed", "true");
      await expect(
        workspaceMode.getByRole("button", { name: "New worktree" }),
      ).toHaveAttribute("aria-pressed", "false");
      await expect(window.locator(".launchpad-connections")).toHaveCount(0);

      // 2. First send fails once; verify draft stays intact in the composer and
      // retries cleanly on the next submit.
      const launchpadInput = window.getByRole("textbox", { name: "New thread" });
      await launchpadInput.click();
      await launchpadInput.fill("Audit NewestRepo layout");
      await window.getByRole("button", { name: "Start thread", exact: true }).click();

      await expect(window.getByText(/Temporary launch timeout/)).toBeVisible({ timeout: 15_000 });
      // Scope Close to the launch-failure panel so Linux's painted titlebar
      // WindowControls button (aria-label="Close") is never matched.
      const closeError = window
        .getByRole("region", { name: "Thread launch failed" })
        .getByRole("button", { name: "Close" });
      if (await closeError.isVisible().catch(() => false)) {
        await closeError.click();
      }
      await expect(launchpadInput).toContainText("Audit NewestRepo layout");

      await window.getByRole("button", { name: "Start thread", exact: true }).click();

      // 3. Thread 1 materializes and completes with an assistant reply, surfacing
      // the dismissible contextual CTA to start Thread 2 in a new worktree.
      await expect(
        window.getByRole("heading", { level: 2, name: "Audit NewestRepo layout" }),
      ).toBeVisible({ timeout: 20_000 });
      await app.advance({ stepId: "turn-started-1" });
      await app.advance({ stepId: "turn-completed-1" });
      await expect(
        window.getByText("NewestRepo has a clean layout."),
      ).toBeVisible({ timeout: 20_000 });

      const worktreeCta = window.getByRole("complementary", {
        name: "Start a second thread in a new worktree",
      });
      await expect(worktreeCta).toBeVisible({ timeout: 15_000 });

      // 4. Clicking "Start in new worktree" opens a Thread 2 launchpad in the
      // same repo with New worktree pre-selected.
      await worktreeCta.getByRole("button", { name: "Start in new worktree" }).click();

      await expect(workspaceBar).toBeVisible({ timeout: 15_000 });
      await expect(
        workspaceBar.getByRole("button", { name: "Project: NewestRepo" }),
      ).toBeVisible();
      await expect(workspaceMode).toHaveAttribute("data-value", "worktree");
      await expect(
        workspaceMode.getByRole("button", { name: "New worktree" }),
      ).toHaveAttribute("aria-pressed", "true");

      const thread2Input = window.getByRole("textbox", { name: "New thread" });
      await thread2Input.click();
      await thread2Input.fill("Implement feature in isolated worktree");
      await window.getByRole("button", { name: "Start thread", exact: true }).click();

      await expect(
        window.getByRole("heading", { level: 2, name: "Implement feature in isolated worktree" }),
      ).toBeVisible({ timeout: 20_000 });
      await app.advance({ stepId: "turn-started-2" });
      await app.advance({ stepId: "turn-completed-2" });
      await expect(
        window.getByText("Implemented inside the new worktree."),
      ).toBeVisible({ timeout: 20_000 });

      // 5. Both Thread 1 and Thread 2 are listed in the sidebar and reopen
      // independently without losing either transcript.
      const sidebar = window.locator("aside.sidebar");
      await expect(
        sidebar.getByText("Audit NewestRepo layout"),
      ).toBeVisible({ timeout: 15_000 });
      await expect(
        sidebar.getByText("Implement feature in isolated worktree"),
      ).toBeVisible({ timeout: 15_000 });

      await sidebar.getByRole("button", { name: "Audit NewestRepo layout" }).click();
      await expect(
        window.getByText("NewestRepo has a clean layout."),
      ).toBeVisible({ timeout: 15_000 });

      await sidebar.getByRole("button", { name: "Implement feature in isolated worktree" }).click();
      await expect(
        window.getByText("Implemented inside the new worktree."),
      ).toBeVisible({ timeout: 15_000 });
    } finally {
      await app.close();
      await fixture.cleanup();
    }
  });

  test("shows Day-1 empty hero with unified Scratch copy when no projects were checked", async () => {
    const fixture = await createEmptyDayOneFixture();
    const app = await launchElectronApp({
      fixturePath: fixture.fixturePath,
    });

    try {
      const { window } = app;

      const hero = window.getByRole("region", { name: "Start your first thread" });
      await expect(hero).toBeVisible({ timeout: 20_000 });
      await expect(
        hero.getByRole("button", { name: "Open a project folder" }),
      ).toBeVisible();
      await expect(
        hero.getByRole("button", { name: "Try in a scratch thread" }),
      ).toBeVisible();

      // Promo connection tiles stay out of the Day-1 canvas.
      await expect(window.locator(".launchpad-connections")).toHaveCount(0);

      // Unified Scratch naming replaces ambiguous "Workspaces" / "No selected project".
      const workspaceBar = launchpadWorkspaceBar(window);
      await expect(
        workspaceBar.getByRole("button", { name: "Choose a project" }),
      ).toContainText("Scratch");
      await expect(window.locator(".thread-header")).toContainText("Scratch");

      // Choosing "Try in a scratch thread" collapses the hero and focuses the composer.
      await hero.getByRole("button", { name: "Try in a scratch thread" }).click();
      await expect(hero).toHaveCount(0);
      await expect(window.locator("#thread-composer")).toBeFocused();
    } finally {
      await app.close();
      await fixture.cleanup();
    }
  });
});
