import { mkdir } from "node:fs/promises";
import path from "node:path";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import type { FactoryProjectProjection, FactoryProjectReadRequest } from "@pwragent/shared/factory-projection";
import { AGENT_SUBMIT_THREAD_REPLY_CHANNEL, FACTORY_PROJECT_READ_CHANNEL } from "../src/shared/ipc";
import { launchElectronApp } from "./fixtures/electron-app";
import { expect, test } from "./fixtures/electron-test";
import {
  factoryRepositoryName, factoryRepositoryOwner, openFactoryBoard, seedFactoryBoard,
} from "./fixtures/factory-board";
import { retryTransientRpcCall } from "./fixtures/transient-rpc-poll";

const fixturePath = fileURLToPath(new URL("./fixtures/smoke/replay.fixture.json", import.meta.url));
const captureDir = process.env.PWRAGENT_FACTORY_CAPTURE_DIR;
const baseline = Boolean(captureDir) && process.env.PWRAGENT_FACTORY_AUDIT_BASELINE === "1";
const themes: ("dark" | "light")[] = captureDir ? ["dark", "light"] : ["dark"];

for (const theme of themes) {
  test(`Factory keeps a full inventory and long evidence readable and idle (${theme})`, async () => {
    const app = await launchElectronApp({
      fixturePath, appearance: { theme }, contextRailPinned: false,
      env: { PWRAGENT_GH_ENABLED: "false", PWRAGENT_GLAB_ENABLED: "false" },
      preLaunchHook: async (homeRoot) => { await seedFactoryBoard(homeRoot); },
    });
    try {
      const factory = await openFactoryBoard(app);
      const revision = { headOid: "a".repeat(40), baseOid: "b".repeat(40) };
      const title = "Synchronize translated deployment instructions " + "UnbrokenEvidenceIdentifier".repeat(7);
      const checkName = "integration / " + "UnbrokenCheckName".repeat(11);
      const repository = { host: "github.com", owner: factoryRepositoryOwner, name: factoryRepositoryName, id: "R_synthetic" } as const;
      const rows: FactoryProjectProjection["pullRequests"] = Array.from({ length: 25 }, (_, index) => ({
        title: index === 0 ? title : `Update documentation ${index + 1}`,
        number: index + 1, lifecycle: "open", draft: false, firstParty: true, revision,
        url: `https://github.com/${repository.owner}/${repository.name}/pull/${index + 1}`,
      }));
      // Replace the provider-shaped response inside this disposable Electron fixture.
      // The window, preload and renderer still use the real read IPC boundary.
      await retryTransientRpcCall(() => app.electronApp.evaluate(({ ipcMain }, input) => {
        const calls: (number | null)[] = [];
        Reflect.set(globalThis, "factoryLoadAuditCalls", calls);
        ipcMain.removeHandler(input.channel);
        ipcMain.handle(input.channel, (_event, request: FactoryProjectReadRequest): FactoryProjectProjection => {
          const number = request.selection?.number;
          calls.push(number ?? null);
          const observed: FactoryProjectProjection = {
            projectKey: request.projectKey, repository: input.repository, inventory: "observed", truncated: true,
            authority: { source: "local_owner_github", observedAt: 1_790_000_000_000 },
            pullRequests: number === 2
              ? [{ ...input.rows[0]!, revision: { ...input.revision, baseOid: "c".repeat(40) } }, ...input.rows.slice(1)]
              : input.rows,
          };
          if (number !== undefined) observed.selected = { kind: "observed", evidence: {
            pullRequest: input.rows[number - 1]!, revision: input.revision, revisionState: "current",
            ci: "failed", review: "inconclusive", reviewCoverage: "complete", candidate: { kind: "none" },
            digest: `fixture-${number}`,
            receipts: Array.from({ length: 32 }, (_, i) => ({
              kind: "test", name: `${input.checkName}-${i + 1}`, headOid: input.revision.headOid,
              source: "github", status: "failed",
            })),
          } };
          return observed;
        });
      }, { channel: FACTORY_PROJECT_READ_CHANNEL, repository, revision, rows, checkName }));
      const calls = () => app.electronApp.evaluate(() => Reflect.get(globalThis, "factoryLoadAuditCalls") as (number | null)[]);
      await factory.getByRole("button", { name: "Refresh pull requests", exact: true }).click();
      const queue = factory.getByRole("region", { name: "Outcomes", exact: true });
      const row = (number: number) => queue.locator(`[data-pr-number="${number}"]`);
      // The select button covers a card's title only; its status is elsewhere on the card.
      const card = (number: number) => row(number).locator(
        "xpath=ancestor-or-self::*[contains(concat(' ', normalize-space(@class), ' '), ' factory-card ')"
          + " or contains(concat(' ', normalize-space(@class), ' '), ' factory-row ')][1]",
      );
      await expect(queue.locator("[data-pr-number]")).toHaveCount(25);
      expect(await calls()).toEqual([null]);
      await row(1).click();
      const drawer = factory.getByRole("complementary");
      await expect(drawer.getByRole("heading", { name: title, exact: true })).toBeFocused();
      await expect(drawer.getByText(`${checkName}-32`, { exact: true })).toBeAttached();

      for (const width of [1100, 760, 620, 440]) {
        await app.electronApp.evaluate(({ BrowserWindow }, w) => {
          BrowserWindow.getAllWindows().find((window) => window.webContents.getURL().endsWith("#factory"))?.setSize(w, 660);
        }, width);
        await expect.poll(() => factory.evaluate(() => window.innerWidth)).toBe(width);
        const bounds = await drawer.evaluate((element) => ({
          overflow: element.scrollWidth - element.clientWidth,
          headingLines: element.querySelector("h2")!.getBoundingClientRect().height
            / parseFloat(getComputedStyle(element.querySelector("h2")!).lineHeight),
        }));
        expect(bounds.overflow, `drawer overflow at ${width}px`).toBeLessThanOrEqual(1);
        if (width === 440) expect(bounds.headingLines).toBeGreaterThan(1);
      }
      if (captureDir) {
        await mkdir(captureDir, { recursive: true });
        await factory.locator(".factory-window").screenshot({ path: path.join(captureDir, `load-drawer-440-${theme}.png`) });
      }
      await factory.keyboard.press("Escape");
      await expect(row(1)).toBeFocused();
      expect(await queue.evaluate((element) => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1);
      if (captureDir) await factory.locator(".factory-window").screenshot({ path: path.join(captureDir, `load-board-440-${theme}.png`) });

      const cdp = await factory.context().newCDPSession(factory);
      await cdp.send("Performance.enable");
      const renderWork = async () => Object.fromEntries((await cdp.send("Performance.getMetrics")).metrics
        .filter(({ name }) => ["TaskDuration", "LayoutCount", "RecalcStyleCount"].includes(name))
        .map(({ name, value }) => [name, value]));
      const before = await renderWork();
      await setTimeout(2000);
      const after = await renderWork();
      const work = Object.fromEntries(Object.keys(after).map((name) => [name, after[name]! - (before[name] ?? 0)]));
      console.log("Factory idle renderer over 2 seconds", JSON.stringify(work));
      expect(await calls()).toEqual([null, 1]);
      await cdp.detach();

      await app.electronApp.evaluate(({ BrowserWindow }) => {
        BrowserWindow.getAllWindows().find((window) => window.webContents.getURL().endsWith("#factory"))?.setSize(1100, 660);
      });
      await row(2).click();
      await expect(drawer.getByRole("heading", { name: "Update documentation 2", exact: true })).toBeFocused();
      await expect(card(2)).toContainText("Checks failed");
      if (!baseline) {
        // Beside the drawer the board shows the selected card's column; row 1 stays in Checks & Review.
        await queue.getByRole("group", { name: "Board columns", exact: true })
          .getByRole("button", { name: /^Checks & Review\b/ }).click();
      }
      await expect(card(1)).toContainText(baseline ? "Checks failed" : "Open to read evidence");
      expect(await calls()).toEqual([null, 1, 2]);
      if (captureDir) {
        const version = baseline ? "before" : "after";
        await queue.screenshot({ path: path.join(captureDir, `revision-change-${theme}-${version}.png`) });
      }
    } finally {
      await app.close();
    }
  });

  test(`Factory Kanban separates live status columns, supports List toggle, and fits narrow windows (${theme})`, async () => {
    const app = await launchElectronApp({
      fixturePath, appearance: { theme }, contextRailPinned: false,
      env: { PWRAGENT_GH_ENABLED: "false", PWRAGENT_GLAB_ENABLED: "false" },
      preLaunchHook: async (homeRoot) => { await seedFactoryBoard(homeRoot); },
    });
    try {
      const factory = await openFactoryBoard(app);
      const revision = { headOid: "a".repeat(40), baseOid: "b".repeat(40) };
      const repository = { host: "github.com", owner: factoryRepositoryOwner, name: factoryRepositoryName, id: "R_kanban" } as const;
      const now = 1_790_000_000_000;
      const kanbanPrs: FactoryProjectProjection["pullRequests"] = [
        {
          number: 401,
          title: "Fix queue retry backoff under rate limits",
          url: `https://github.com/${repository.owner}/${repository.name}/pull/401`,
          lifecycle: "open", draft: false, firstParty: true, revision,
          activity: {
            author: "mira", updatedAt: now - 12 * 60_000,
            size: { additions: 64, deletions: 18, files: 4 },
            checks: "failed", review: "review_required",
          },
          localState: {
            threads: [{ threadRef: "pwragent://thread/kanban-401?backend=codex", running: false, snoozed: false, settled: false }],
            agentRunning: false, snoozed: false, settled: false,
          },
        },
        {
          number: 402,
          title: "Resolve schema merge conflict in profile store",
          url: `https://github.com/${repository.owner}/${repository.name}/pull/402`,
          lifecycle: "open", draft: false, firstParty: true, revision,
          activity: {
            author: "devon", updatedAt: now - 35 * 60_000,
            size: { additions: 112, deletions: 49, files: 6 },
            checks: "passed",
          },
          localState: {
            threads: [],
            agentRunning: false, snoozed: false, settled: false, mergeable: "conflicting",
          },
        },
        {
          number: 403,
          title: "Stream sub-agent terminal output to inspector",
          url: `https://github.com/${repository.owner}/${repository.name}/pull/403`,
          lifecycle: "open", draft: false, firstParty: true, revision,
          activity: {
            author: "alex", updatedAt: now - 4 * 60_000,
            size: { additions: 215, deletions: 32, files: 8 },
            checks: "pending",
          },
          localState: {
            threads: [{ threadRef: "pwragent://thread/kanban-403?backend=codex", running: true, snoozed: false, settled: false }],
            agentRunning: true, snoozed: false, settled: false,
          },
        },
        {
          number: 404,
          title: "Draft: keyboard shortcuts for split panes",
          url: `https://github.com/${repository.owner}/${repository.name}/pull/404`,
          lifecycle: "open", draft: true, firstParty: true, revision,
          activity: {
            author: "sasha", updatedAt: now - 2 * 3_600_000,
            size: { additions: 91, deletions: 11, files: 3 },
          },
        },
        {
          number: 405,
          title: "Cache repository remotes across worktrees",
          url: `https://github.com/${repository.owner}/${repository.name}/pull/405`,
          lifecycle: "open", draft: false, firstParty: true, revision,
          activity: {
            author: "jordan", updatedAt: now - 8 * 60_000,
            size: { additions: 48, deletions: 15, files: 3 },
            checks: "pending", review: "review_required",
          },
        },
        {
          number: 406,
          title: "Normalize diff hunk line endings on Windows",
          url: `https://github.com/${repository.owner}/${repository.name}/pull/406`,
          lifecycle: "open", draft: false, firstParty: true, revision,
          activity: {
            author: "riley", updatedAt: now - 42 * 60_000,
            size: { additions: 37, deletions: 12, files: 2 },
            checks: "passed", review: "review_required",
          },
        },
        {
          number: 407,
          title: "Add live Kanban column view to Factory window",
          url: `https://github.com/${repository.owner}/${repository.name}/pull/407`,
          lifecycle: "open", draft: false, firstParty: true, revision,
          activity: {
            author: "casey", updatedAt: now - 15 * 60_000,
            size: { additions: 318, deletions: 24, files: 9 },
            checks: "passed", review: "approved",
          },
          localState: {
            threads: [{ threadRef: "pwragent://thread/kanban-407?backend=codex", running: false, snoozed: false, settled: false }],
            agentRunning: false, snoozed: false, settled: false, managedReview: "settled", mergeable: "mergeable",
          },
        },
        {
          number: 408,
          title: "Tighten sidebar badge contrast in light themes",
          url: `https://github.com/${repository.owner}/${repository.name}/pull/408`,
          lifecycle: "open", draft: false, firstParty: true, revision,
          activity: {
            author: "quinn", updatedAt: now - 22 * 60_000,
            size: { additions: 28, deletions: 19, files: 2 },
            checks: "passed",
          },
          localState: {
            threads: [],
            agentRunning: false, snoozed: false, settled: false, mergeQueueState: "queued",
          },
        },
        {
          number: 409,
          title: "Defer legacy telemetry schema migration",
          url: `https://github.com/${repository.owner}/${repository.name}/pull/409`,
          lifecycle: "open", draft: false, firstParty: true, revision,
          activity: {
            author: "morgan", updatedAt: now - 24 * 3_600_000,
            size: { additions: 145, deletions: 88, files: 5 },
            checks: "passed",
          },
          localState: {
            threads: [{ threadRef: "pwragent://thread/kanban-409?backend=codex", running: false, snoozed: true, snoozedUntil: now + 86_400_000, settled: false }],
            agentRunning: false, snoozed: true, snoozedUntil: now + 86_400_000, settled: false,
          },
        },
      ];

      await retryTransientRpcCall(() => app.electronApp.evaluate(({ ipcMain }, input) => {
        ipcMain.removeHandler(input.channel);
        ipcMain.handle(input.channel, (_event, request: FactoryProjectReadRequest): FactoryProjectProjection => {
          const observed: FactoryProjectProjection = {
            projectKey: request.projectKey,
            repository: input.repository,
            inventory: "observed",
            truncated: false,
            authority: { source: "local_owner_github", observedAt: input.now },
            pullRequests: input.pullRequests,
          };
          const selectedNumber = request.selection?.number;
          if (selectedNumber !== undefined) {
            const match = input.pullRequests.find((pr) => pr.number === selectedNumber);
            if (match) {
              observed.selected = {
                kind: "observed",
                evidence: {
                  pullRequest: { ...match, activity: undefined, localState: undefined },
                  revision: input.revision,
                  revisionState: "current",
                  ci: match.activity?.checks === "failed" ? "failed" : match.activity?.checks === "pending" ? "pending" : "passed",
                  review: "inconclusive",
                  reviewCoverage: "complete",
                  candidate: { kind: "none" },
                  digest: `kanban-fixture-${selectedNumber}`,
                  receipts: [{ kind: "test", name: "ci / test", headOid: input.revision.headOid, source: "github", status: match.activity?.checks === "failed" ? "failed" : "current" }],
                },
              };
            }
          }
          return observed;
        });
      }, { channel: FACTORY_PROJECT_READ_CHANNEL, repository, revision, pullRequests: kanbanPrs, now }));

      await app.electronApp.evaluate(({ BrowserWindow }) => {
        BrowserWindow.getAllWindows().find((window) => window.webContents.getURL().endsWith("#factory"))?.setSize(1240, 820);
      });
      await factory.getByRole("button", { name: "Refresh pull requests", exact: true }).click();

      const queue = factory.getByRole("region", { name: "Outcomes", exact: true });
      await expect(queue.getByRole("region", { name: "Needs you", exact: true }).locator("[data-pr-number]")).toHaveCount(2);
      await expect(queue.getByRole("region", { name: "Draft / Building", exact: true }).locator("[data-pr-number]")).toHaveCount(2);
      await expect(queue.getByRole("region", { name: "Checks & Review", exact: true }).locator("[data-pr-number]")).toHaveCount(3);
      await expect(queue.getByRole("region", { name: "Ready to land", exact: true }).locator("[data-pr-number]")).toHaveCount(1);

      // Snoozed / Intake shelf starts collapsed.
      const snoozedToggle = queue.getByRole("button", { name: /Snoozed \/ Intake/ });
      await expect(snoozedToggle).toHaveAttribute("aria-expanded", "false");

      if (captureDir) {
        await mkdir(captureDir, { recursive: true });
        await factory.locator(".factory-window").screenshot({ path: path.join(captureDir, `factory-kanban-${theme}-after.png`) });
      }

      const prepare = queue.getByRole("button", { name: "Prepare", exact: true });
      await prepare.click();
      await queue.getByRole("checkbox", { name: /#401 Fix queue retry/ }).check();
      // A running thread and a PR ready to land have no step to send.
      await expect(queue.getByRole("checkbox", { name: /#403 Stream sub-agent terminal output/ })).toBeDisabled();
      await expect(queue.getByRole("checkbox", { name: /#407 Add live Kanban/ })).toBeDisabled();
      await queue.getByLabel("Note for #401").fill("Cover the rate-limit retry path.");
      if (captureDir) {
        await factory.locator(".factory-window").screenshot({ path: path.join(captureDir, `factory-prepare-${theme}.png`) });
      }
      // These fixture PRs name synthetic threads. Accept their messages at the owner's IPC boundary.
      await retryTransientRpcCall(() => app.electronApp.evaluate(({ ipcMain }, channel) => {
        ipcMain.removeHandler(channel);
        ipcMain.handle(channel, (_event, request: { threadId: string }) => ({
          threadId: request.threadId, backend: "codex", queueStatus: "queued", queueEntryId: `fixture-${request.threadId}`,
        }));
      }, AGENT_SUBMIT_THREAD_REPLY_CHANNEL));
      await queue.getByRole("button", { name: "Send 1 next step", exact: true }).click();
      await expect(queue.getByText("Queued in thread", { exact: true })).toHaveCount(1);
      // Board, not a second Prepare click, returns from a task view.
      await queue.getByRole("group", { name: "Project view" }).getByRole("button", { name: "Board", exact: true }).click();
      await expect(prepare).toHaveAttribute("aria-pressed", "false");

      // Expand Snoozed / Intake and verify PR #409 appears.
      await snoozedToggle.click();
      await expect(snoozedToggle).toHaveAttribute("aria-expanded", "true");
      await expect(queue.getByRole("region", { name: "Snoozed / Intake", exact: true }).locator('[data-pr-number="409"]')).toBeVisible();

      // Open PR #407 in the Decision Drawer, verify tabbed IA, 0px tab-strip shift, and close button / Escape.
      const readyCard = queue.locator('[data-pr-number="407"]');
      await readyCard.click();
      const drawer = factory.getByRole("complementary");
      await expect(drawer.getByRole("heading", { name: "Add live Kanban column view to Factory window", exact: true })).toBeFocused();
      await expect(drawer.getByRole("button", { name: "Open thread", exact: true })).toHaveCount(1);
      const tablist = drawer.getByRole("tablist", { name: "Decision detail", exact: true });
      const initialTabTop = await tablist.evaluate((el) => Math.round(el.getBoundingClientRect().top));
      const overviewTab = drawer.getByRole("tab", { name: "Overview", exact: true });
      const evidenceTab = drawer.getByRole("tab", { name: /^Evidence & CI/ });
      const timelineTab = drawer.getByRole("tab", { name: /^Timeline & Threads/ });
      await overviewTab.focus();
      await factory.keyboard.press("ArrowRight");
      await expect(evidenceTab).toHaveAttribute("aria-selected", "true");
      expect(await tablist.evaluate((el) => Math.round(el.getBoundingClientRect().top))).toBe(initialTabTop);
      await factory.keyboard.press("ArrowRight");
      await expect(timelineTab).toHaveAttribute("aria-selected", "true");
      expect(await tablist.evaluate((el) => Math.round(el.getBoundingClientRect().top))).toBe(initialTabTop);
      await expect(drawer.getByRole("region", { name: "Linked PwrAgent threads", exact: true })).toBeVisible();
      await expect(drawer.getByText("owner · opened above", { exact: true })).toBeVisible();
      await drawer.getByRole("button", { name: "Close and return to the board", exact: true }).click();
      await expect(readyCard).toBeFocused();

      // Switch to List view (for before/after parity) and back to Kanban.
      const viewSwitch = factory.getByRole("group", { name: "Board view", exact: true });
      await viewSwitch.getByRole("button", { name: "List", exact: true }).click();
      await expect(queue.getByRole("group", { name: "Show lanes", exact: true })).toBeVisible();
      if (captureDir) {
        await factory.locator(".factory-window").screenshot({ path: path.join(captureDir, `factory-list-${theme}-before.png`) });
      }
      await viewSwitch.getByRole("button", { name: "Kanban", exact: true }).click();

      // Narrow window check: 440px width must have zero horizontal overflow in Kanban view.
      await app.electronApp.evaluate(({ BrowserWindow }) => {
        BrowserWindow.getAllWindows().find((window) => window.webContents.getURL().endsWith("#factory"))?.setSize(440, 660);
      });
      await expect.poll(() => factory.evaluate(() => window.innerWidth)).toBe(440);
      expect(await factory.locator(".factory-window").evaluate((element) => element.scrollWidth)).toBeLessThanOrEqual(440);
      expect(await queue.evaluate((element) => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1);
    } finally {
      await app.close();
    }
  });
}
