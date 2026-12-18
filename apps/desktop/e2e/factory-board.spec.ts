import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { factoryWorkItemKey, type FactoryWorkItem } from "@pwragent/shared/factory-work-item";
import type { FactoryProjectProjection, FactoryProjectReadRequest } from "@pwragent/shared/factory-projection";
import { FACTORY_PROJECT_READ_CHANNEL } from "../src/shared/ipc";
import { launchElectronApp } from "./fixtures/electron-app";
import { seedProfileOverlayState } from "./fixtures/overlay-state-seeding";
import { expect, test } from "./fixtures/electron-test";
import {
  factoryBranch as branch, factoryIssue as issue, factoryRepositoryName, factoryRepositoryOwner as repositoryOwner,
  factoryReviewId as reviewId, fillFactoryBranch, openFactoryBoard, seedFactoryBoard,
} from "./fixtures/factory-board";
import { retryTransientRpcCall } from "./fixtures/transient-rpc-poll";

const fixturePath = fileURLToPath(new URL("./fixtures/smoke/replay.fixture.json", import.meta.url));
const captureDir = process.env.PWRAGENT_FACTORY_CAPTURE_DIR;
const before = process.env.PWRAGENT_FACTORY_CAPTURE_BASELINE === "1";

test("starts a planning thread and an isolated PR worktree through the owner and replay backend", async () => {
  const replay = JSON.parse(await readFile(fixturePath, "utf8"));
  const threadId = "thread-factory-brief";
  replay.steps[0].result.methods.push("thread/start", "turn/start");
  replay.steps.push(
    { id: "assessment-turn", kind: "response", method: "turn/start", result: { threadId: "thread-smoke", turnId: "assess-turn" } },
    { id: "factory-thread-start", kind: "response", method: "thread/start", result: { threadId } },
    { id: "factory-turn-start", kind: "response", method: "turn/start", result: { threadId, turnId: "brief-turn" } },
    { id: "pr-thread-start", kind: "response", method: "thread/start", result: { threadId: "thread-factory-pr" } },
    { id: "pr-turn-start", kind: "response", method: "turn/start", result: { threadId: "thread-factory-pr", turnId: "pr-turn" } },
  );
  const taskFixture = test.info().outputPath("factory-task.fixture.json");
  await mkdir(path.dirname(taskFixture), { recursive: true });
  await writeFile(taskFixture, JSON.stringify(replay));
  const app = await launchElectronApp({
    fixturePath: taskFixture, contextRailPinned: false,
    env: { PWRAGENT_GH_ENABLED: "false", PWRAGENT_GLAB_ENABLED: "false" },
    preLaunchHook: async (homeRoot) => {
      await seedFactoryBoard(homeRoot);
      await seedProfileOverlayState(homeRoot, { threads: [{
        backend: "codex", threadId: "thread-smoke",
        extraLinkedDirectories: [{ id: "fixture-aster", kind: "local", label: "Aster", path: path.join(homeRoot, "aster") }],
        prs: [{
          provider: "github.com", org: repositoryOwner, repo: factoryRepositoryName, number: 3, state: "passing",
          lifecycleState: "open", url: `https://github.com/${repositoryOwner}/${factoryRepositoryName}/pull/3`,
        }],
      }] });
    },
  });
  try {
    await expect(app.window.getByText("The replay harness is live.").last()).toBeVisible({ timeout: 10_000 });
    await app.window.locator(".thread-row-shell").first().hover({ position: { x: 40, y: 12 }, timeout: 5_000 });
    // The hover card carries the PR through its chip and to-do cards; Factory adds no prompt buttons there.
    await expect(app.window.locator(".thread-info-card").first()).toBeVisible();
    await expect(app.window.getByRole("button", { name: /merge-ready|Read-only review|Read checks/ })).toHaveCount(0);
    if (captureDir) {
      await mkdir(captureDir, { recursive: true });
      await app.window.screenshot({ path: path.join(captureDir, "sidebar-thread-card.png") });
    }
    const factory = await openFactoryBoard(app, "sidebar");
    await factory.getByTestId("factory-new-brief").click();
    await factory.getByLabel("What should Aster deliver?").fill("Plan cancellation of a running import.");
    await factory.getByRole("button", { name: "Draft specification" }).click();
    await expect(factory.getByText("Brief delivered to the planning thread.")).toBeVisible();
    await expect(factory.getByRole("button", { name: "Open planning thread" })).toBeEnabled();
    const brief = factory.getByTestId("factory-brief");
    await brief.getByRole("button", { name: "Close", exact: true }).click();
    await expect(brief).toBeHidden();
    const repository = { host: "github.com", owner: repositoryOwner, name: factoryRepositoryName, id: "R_factory" } as const;
    await retryTransientRpcCall(() => app.electronApp.evaluate(({ ipcMain }, input) => {
      ipcMain.removeHandler(input.channel);
      ipcMain.handle(input.channel, (_event, request: FactoryProjectReadRequest): FactoryProjectProjection => ({
        projectKey: request.projectKey, repository: input.repository, inventory: "observed", truncated: false,
        authority: { source: "local_owner_github", observedAt: Date.now() },
        pullRequests: [{
          number: 42, url: `https://github.com/${input.repository.owner}/${input.repository.name}/pull/42`,
          title: "Fix import cancellation", lifecycle: "open", draft: false, firstParty: true,
        }],
      }));
    }, { channel: FACTORY_PROJECT_READ_CHANNEL, repository }));
    await factory.getByRole("button", { name: "Refresh pull requests" }).click();
    await factory.getByTestId("factory-board-batch").click();
    await factory.getByRole("checkbox", { name: "#42 Fix import cancellation" }).check();
    await factory.getByRole("button", { name: "Send 1 next step" }).click();
    await expect(factory.getByText("Started in new worktree")).toBeVisible();
    const preparation = factory.getByTestId("factory-prepare-sheet");
    await preparation.getByRole("button", { name: "Close", exact: true }).click();
    await expect(preparation).toBeHidden();
    await factory.getByTestId("factory-views").getByRole("tab", { name: /^Backlog/ }).click();
    await expect(factory.getByTestId("factory-backlog")).toBeVisible();
  } finally {
    await app.close();
  }
});

for (const theme of (captureDir ? ["dark", "light"] : ["dark"]) as ("dark" | "light")[]) {
  test(`opens Factory from the sidebar and follows owner evidence (${theme})`, async () => {
    let seed: Awaited<ReturnType<typeof seedFactoryBoard>>;
    const app = await launchElectronApp({
      fixturePath,
      appearance: { theme },
      contextRailPinned: false,
      env: { PWRAGENT_GH_ENABLED: "false", PWRAGENT_GLAB_ENABLED: "false" },
      preLaunchHook: async (homeRoot) => { seed = await seedFactoryBoard(homeRoot); },
    });

    try {
      const { worktree, head, base } = seed!;
      const factory = await openFactoryBoard(app, before ? "menu" : "sidebar");
      await factory.getByText("Read a local branch", { exact: true }).click();
      await factory.getByRole("combobox", { name: "Tracking record", exact: true }).click();
      await factory.getByRole("option", { name: "Linear issue", exact: true }).click();
      await factory.getByLabel("Linear issue ID", { exact: true }).fill(issue);
      await fillFactoryBranch(factory, worktree);

      const queue = factory.getByRole("region", { name: "Outcomes", exact: true });
      const row = queue.getByRole("button", { name: /^fix\/keyboard-focus\b/ });
      await expect(row).toBeVisible();
      await expect(row).toHaveAttribute("data-row-key", `linear:${issue}`);
      await expect(factory.getByText(`${before ? "pwrdrvr" : repositoryOwner}/${factoryRepositoryName}`, { exact: true })).toBeVisible();
      const suffix = `${theme}-${before ? "before" : "after"}.png`;
      if (captureDir) {
        await mkdir(captureDir, { recursive: true });
        await factory.locator(".factory-window").screenshot({ path: path.join(captureDir, `board-${suffix}`) });
      }

      await row.focus();
      await row.press("Enter");
      const drawer = factory.getByRole("complementary");
      await expect(drawer.getByRole("heading", { name: branch, exact: true })).toBeFocused();
      await expect(drawer.getByText(issue, { exact: true }).first()).toBeVisible();
      if (!before) {
        await drawer.getByRole("tab", { name: /^Evidence & CI/ }).click();
        // Nothing moved, so the object IDs start folded under Revisions.
        await expect(drawer.getByText(head, { exact: true })).toBeHidden();
        await drawer.locator("summary", { hasText: "Revisions" }).click();
      }
      await expect(drawer.getByText(head, { exact: true })).toBeVisible();
      await expect(drawer.getByText(base, { exact: true })).toBeVisible();
      await expect(drawer.getByText(reviewId, { exact: true })).toBeVisible();
      if (!before) {
        await expect(drawer.getByText("Reviewed merge base", { exact: true })).toHaveCount(0);
        await expect(drawer.getByRole("listitem").filter({ hasText: reviewId })).toContainText("Inconclusive");
        await expect(drawer.getByText("Local branch observed", { exact: false }).locator("time")).toHaveAttribute("datetime", /T/);
      }
      if (captureDir) await factory.locator(".factory-window").screenshot({ path: path.join(captureDir, `drawer-${suffix}`) });

      await app.electronApp.evaluate(({ BrowserWindow }) => {
        BrowserWindow.getAllWindows().find((window) => window.webContents.getURL().endsWith("#factory"))?.setSize(440, 660);
      });
      await expect(queue).toBeHidden();
      expect(await factory.locator(".factory-window").evaluate((element) => element.scrollWidth)).toBeLessThanOrEqual(440);
      await factory.keyboard.press("Escape");
      await expect(row).toBeFocused();
      await row.press("Enter");
      if (!before) {
        await drawer.getByRole("tab", { name: /^Evidence & CI/ }).click();
      }
      await drawer.getByRole("button", { name: "Open review thread", exact: true }).click();
      await expect(app.window.getByRole("heading", { name: "Replay smoke thread", exact: true })).toBeVisible();
      await expect(app.window.getByText("The replay harness is live.", { exact: true }).last()).toBeVisible();

      await app.electronApp.evaluate(({ BrowserWindow }) => {
        BrowserWindow.getAllWindows().find((window) => window.webContents.getURL().endsWith("#factory"))?.setSize(1100, 800);
      });
      await factory.keyboard.press("Escape");
      const branchForm = factory.getByText("Read a local branch", { exact: true });
      const alternateRecords: Array<{ label: string; item: FactoryWorkItem; filename: string }> = [
        { label: "GitHub issue", item: { provider: "github", kind: "issue", repositoryId: "R_aster_fixture", number: 42 }, filename: "github-issue" },
        { label: "GitHub pull request", item: { provider: "github", kind: "pull_request", repositoryId: "R_aster_fixture", number: 42 }, filename: "github-pr" },
        { label: "Jira issue", item: { provider: "jira", siteId: "aster-cloud", id: "10042" }, filename: "jira-issue" },
      ];
      for (const { label, item, filename } of alternateRecords) {
        if (!await branchForm.evaluate((summary) => summary.closest("details")?.open)) await branchForm.click();
        await factory.getByRole("combobox", { name: "Tracking record", exact: true }).click();
        await factory.getByRole("option", { name: label, exact: true }).click();
        if (item.provider === "github") {
          await factory.getByLabel("GitHub repository ID", { exact: true }).fill(item.repositoryId);
          await factory.getByLabel(item.kind === "issue" ? "Issue number" : "Pull request number", { exact: true }).fill(String(item.number));
        } else if (item.provider === "jira") {
          await factory.getByLabel("Jira site ID", { exact: true }).fill(item.siteId);
          await factory.getByLabel("Jira issue ID", { exact: true }).fill(item.id);
        }
        if (captureDir) await factory.locator(".factory-window").screenshot({ path: path.join(captureDir, `form-${filename}-${theme}.png`) });
        await factory.getByRole("button", { name: "Read branch evidence", exact: true }).click();
        await expect(row).toHaveAttribute("data-row-key", factoryWorkItemKey(item));
        await row.click();
        await expect(drawer.getByText(/Operator selected/)).toContainText(label);
        if (!before && item.provider === "github" && item.kind === "pull_request") {
          await expect(drawer.getByRole("button", { name: "Compare tracked PR #42", exact: true })).toBeVisible();
        }
        if (!before) {
          await drawer.getByRole("tab", { name: /^Evidence & CI/ }).click();
        }
        await expect(drawer.getByText("Owner review", { exact: false })).toBeVisible();
        if (captureDir) await factory.locator(".factory-window").screenshot({ path: path.join(captureDir, `drawer-${filename}-${theme}.png`) });
        await factory.keyboard.press("Escape");
      }
    } finally {
      await app.close();
    }
  });
}
