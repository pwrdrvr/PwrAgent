import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AppServerThreadSummary } from "@pwragent/shared/contracts/normalized-app-server";
import type { DesktopApi } from "../src/renderer/src/lib/desktop-api";
import type { NavigationListingDiagnostics } from "../src/renderer/src/lib/navigation-listing-diagnostics";
import type { NavigationWiggleSnapshot } from "../src/renderer/src/lib/navigation-wiggle-tripwire";
import { validateReplayFixture, type ReplayFixture } from "../src/main/testing/replay-fixture";
import { launchElectronApp, threadRowCard } from "./fixtures/electron-app";
import { expect, test } from "./fixtures/electron-test";
import { seedProfileOverlayState } from "./fixtures/overlay-state-seeding";

const PROJECT = "Sidebar Demo";
const ANCHOR = "Selected anchor";
const PARENT = "Unread project parent";
const BROWSER = ".sidebar__section--fill";
const CHILDREN = Array.from({ length: 12 }, (_, index) => `Child ${String(index + 1).padStart(2, "0")}`);

async function makeReplay(root: string): Promise<string> {
  const project = path.join(root, PROJECT);
  await mkdir(project);
  const summary = (id: string, title: string, updatedAt: number): AppServerThreadSummary => ({
    id, title, updatedAt, createdAt: updatedAt, titleSource: "explicit", source: "codex",
    linkedDirectories: [{ id: project, kind: "local", label: PROJECT, path: project }],
  });
  const threads = [
    summary("anchor", ANCHOR, 4_000),
    summary("parent", PARENT, 3_000),
    ...CHILDREN.map((title, i) => summary(`child-${i + 1}`, title, 2_000 - i)),
  ];
  const replay: ReplayFixture = {
    metadata: { backend: "codex", scenario: "sidebar-stability", threadId: "anchor" },
    steps: [
      { id: "initialize", kind: "response", method: "initialize", result: { methods: ["thread/list", "thread/read"] } },
      { id: "inventory", kind: "response", method: "thread/list", result: threads },
      { id: "transcript", kind: "response", method: "thread/read", result: { entries: [], messages: [] } },
      { id: "provider-refresh", kind: "notification", notification: {
        method: "navigation/providerThreads/refreshed", params: { backend: "codex", failedProviders: 0 },
      } },
      { id: "turn-start", kind: "notification", notification: {
        method: "turn/started", params: { threadId: "anchor", turn: { id: "demo-turn" } },
      } },
      { id: "turn-complete", kind: "notification", notification: {
        method: "turn/completed", params: { threadId: "anchor", turnId: "demo-turn",
          turn: { id: "demo-turn", status: "completed", output: [] } },
      } },
      { id: "duplicate-provider-refresh", kind: "notification", notification: {
        method: "navigation/providerThreads/refreshed", params: { failedProviders: 0 },
      } },
      { id: "renderer-refresh-barrier", kind: "notification", notification: {
        method: "thread/name/updated", params: { threadId: "anchor", threadName: ANCHOR, titleSource: "explicit" },
      } },
    ],
  };
  validateReplayFixture(replay);
  const filename = path.join(root, "sidebar-stability.fixture.json");
  await writeFile(filename, JSON.stringify(replay), "utf8");
  return filename;
}

test("replays quiet refreshes and one real tray change in the desktop sidebar", async () => {
  const testInfo = test.info();
  await mkdir(testInfo.outputDir, { recursive: true });
  const root = await mkdtemp(path.join(os.tmpdir(), "pwragent-sidebar-stability-"));
  try {
    const app = await launchElectronApp({
      fixturePath: await makeReplay(root),
      windowSize: { width: 1150, height: 1000 },
      preLaunchHook: (homeRoot) => seedProfileOverlayState(homeRoot, { threads: [
        { backend: "codex", threadId: "parent", lastSeenUpdatedAt: 1_000, subthreadsCollapsed: true, pinnedRank: "1024", extraLinkedDirectories: [] },
        ...CHILDREN.map((_, i) => ({
          backend: "codex" as const, threadId: `child-${i + 1}`, parentThreadId: "parent", parentThreadBackend: "codex" as const, extraLinkedDirectories: [],
        })),
      ] }),
    });
    try {
      const page = app.window;
      const browser = page.getByRole("region", { name: "Thread browser", exact: true });
      await browser.getByRole("button", { name: ANCHOR, exact: true }).click();
      await browser.getByRole("tab", { name: "Directories", exact: true }).click();
      const project = browser.locator(".directory-row__summary").filter({ hasText: PROJECT });
      await expect(project).toBeVisible();
      if (await project.getAttribute("aria-expanded") === "false") await project.click();
      await browser.getByRole("button", { name: `Expand sub-threads for ${PARENT}`, exact: true }).click();
      await page.getByRole("heading", { level: 2, name: ANCHOR, exact: true }).hover();
      const unread = threadRowCard(browser, PARENT).locator('[data-thread-status="unread"]');
      await expect(unread).toHaveCount(1);
      await expect(browser.getByRole("button", { name: CHILDREN[0], exact: true })).toBeVisible();
      const directoryKey = await project.evaluate((node) => node.closest("[data-directory-key]")?.getAttribute("data-directory-key"));
      expect(directoryKey).toBeTruthy();

      const readTray = () => page.evaluate(async (projectKey) => {
        const api = (window as unknown as { pwragent: DesktopApi }).pwragent;
        try {
          const tray = await api.getNavigationQueryPage!({ protocol: 2, consumer: "main-sidebar", inventory: "viewer",
            query: { kind: "children", parent: { backend: "codex", threadId: "parent" }, directoryKey: projectKey },
            pageSize: 20 }, "sidebar-demo-oracle");
          return { coverage: tray.coverage.state, complete: tray.complete, observation: tray.observation,
            ids: tray.entries.map(({ row }) => row.id).sort() };
        } finally { await api.releaseNavigationQuery!("sidebar-demo-oracle"); }
      }, directoryKey!);
      const ids = CHILDREN.map((_, i) => `child-${i + 1}`).sort();
      await expect.poll(readTray).toMatchObject({ coverage: "complete", complete: true, ids });

      // Record actual sidebar commits even when a mutation bounces back between Playwright assertions.
      await page.evaluate((selector) => {
        const sidebar = document.querySelector(selector);
        if (!sidebar) throw new Error("Missing sidebar fixture surface.");
        const host = globalThis as unknown as { __pwragentNavigationWiggles: { clear(): void };
          __pwragentSetNavigationListingDiagnosticsEnabled(enabled: boolean): void };
        host.__pwragentNavigationWiggles.clear();
        host.__pwragentSetNavigationListingDiagnosticsEnabled(true);
        const frames: string[] = [];
        const sample = () => {
          const parent = sidebar.querySelector('[data-thread-key="codex:parent"]');
          const shape = JSON.stringify([
            [...sidebar.querySelectorAll("[data-directory-key]")].map((node) => node.getAttribute("data-directory-key")),
            Boolean(parent),
            Boolean(parent?.querySelector('[data-thread-status="unread"]')),
            Boolean(sidebar.querySelector('[data-thread-key="codex:child-1"]')),
          ]);
          if (frames.at(-1) !== shape) frames.push(shape);
        };
        const observer = new MutationObserver(sample);
        observer.observe(sidebar, { subtree: true, childList: true, attributes: true });
        sample();
        Object.assign(globalThis, { sidebarDemo: { stop: () => { observer.disconnect(); return frames; } } });
      }, BROWSER);
      const before = testInfo.outputPath("sidebar-before.png");
      await browser.screenshot({ path: before });
      await testInfo.attach("sidebar-before", { path: before, contentType: "image/png" });
      await app.advance({ stepId: "provider-refresh" });
      await app.advance({ stepId: "turn-start" });
      await expect(page.getByTestId("composer-stop-turn")).toBeVisible();
      await app.advance({ stepId: "turn-complete" });
      await expect(page.getByTestId("composer-stop-turn")).toBeHidden();
      const beforeRefresh = (await readTray()).observation;
      expect(beforeRefresh).toBeDefined();
      await app.advance({ stepId: "duplicate-provider-refresh" });
      const reconciled = async () => {
        const tray = await readTray();
        return tray.coverage === "complete" && tray.complete && JSON.stringify(tray.ids) === JSON.stringify(ids)
          ? tray.observation ?? 0 : 0;
      };
      await expect.poll(reconciled).toBeGreaterThan(beforeRefresh!);
      const ownerObservation = await reconciled();
      // A no-op reconciliation may send no completion notice. Send an
      // idempotent event after the owner barrier so the renderer reads again.
      await app.advance({ stepId: "renderer-refresh-barrier" });
      await expect.poll(() => page.evaluate((observation) => {
        const host = globalThis as unknown as {
          __pwragentNavigationListingDiagnostics(): ReturnType<NavigationListingDiagnostics["snapshot"]>;
        };
        const { events } = host.__pwragentNavigationListingDiagnostics();
        const barrier = events.findLast((event) => event.phase === "invalidate" && event.trigger === "thread/name/updated");
        if (!barrier) return false;
        const after = events.filter((event) => event.view === barrier.view && event.at >= barrier.at);
        return after.some((event) => event.phase === "reply" && event.query === "directory-index"
          && event.disposition === "accepted" && (event.observation ?? 0) >= observation)
          && after.filter((event) => event.phase === "dispatch").every((dispatch) =>
            after.some((event) => event.phase === "settled" && event.read === dispatch.read && event.attempt === dispatch.attempt));
      }, ownerObservation), { message: "Wait for the sidebar to accept reads at or after the reconciled owner observation" }).toBe(true);

      const result = await page.evaluate(async () => {
        await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
        const host = globalThis as unknown as { sidebarDemo: { stop(): string[] };
          __pwragentNavigationWiggles: { snapshot(): NavigationWiggleSnapshot } };
        return { frames: host.sidebarDemo.stop(), events: host.__pwragentNavigationWiggles.snapshot().events };
      });
      const trajectory = testInfo.outputPath("sidebar-refresh-trajectory.json");
      await writeFile(trajectory, JSON.stringify(result, null, 2) + "\n");
      await testInfo.attach("sidebar-refresh-trajectory", { path: trajectory, contentType: "application/json" });
      expect(result.frames).toEqual([JSON.stringify([[directoryKey], true, true, true])]);
      expect(result.events.filter(({ kind }) => ["directory", "row", "children", "unread"].includes(kind))).toEqual([]);

      // An actual owner reparent must change the tray, unlike provider replay.
      const receipt = await page.evaluate(async () => {
        const api = (window as unknown as { pwragent: DesktopApi }).pwragent;
        return api.setThreadParent!({ backend: "codex", threadId: "child-1", parentThreadId: null,
          expectedParent: { backend: "codex", threadId: "parent" } });
      });
      expect(receipt.parentThreadId).toBeUndefined();
      await expect.poll(readTray).toMatchObject({ coverage: "complete", complete: true, ids: ids.filter((id) => id !== "child-1") });
      const detached = browser.locator('[data-thread-key="codex:child-1"]');
      await expect(detached).toBeVisible();
      await expect(detached).not.toHaveAttribute("data-nested-depth", /.+/);
      await expect(unread).toHaveCount(1);
      const after = testInfo.outputPath("sidebar-after-reparent.png");
      await browser.screenshot({ path: after });
      await testInfo.attach("sidebar-after-reparent", { path: after, contentType: "image/png" });
    } finally {
      await app.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
