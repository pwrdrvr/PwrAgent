import { mkdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Page } from "@playwright/test";
import type { FactoryProjectProjection, FactoryProjectReadRequest } from "@pwragent/shared/factory-projection";
import { FACTORY_PROJECT_READ_CHANNEL } from "../src/shared/ipc";
import { launchElectronApp } from "./fixtures/electron-app";
import { expect, test } from "./fixtures/electron-test";
import {
  factoryRepositoryName, factoryRepositoryOwner, openFactoryBoard, seedFactoryBoard,
} from "./fixtures/factory-board";
import { retryTransientRpcCall } from "./fixtures/transient-rpc-poll";

const fixturePath = fileURLToPath(new URL("./fixtures/smoke/replay.fixture.json", import.meta.url));
const captureDir = process.env.PWRAGENT_FACTORY_CAPTURE_DIR;
// Captures the pre-fix layout for a PR's "before" screenshots without asserting it.
const baseline = Boolean(captureDir) && process.env.PWRAGENT_FACTORY_AUDIT_BASELINE === "1";
const themes: ("dark" | "light")[] = captureDir ? ["dark", "light"] : ["dark"];

type Tops = { toolbar: number; board: number; card: number };

/** Where the toolbar, the board and its first card start, in CSS pixels. */
function measure(factory: Page): Promise<Tops> {
  return factory.evaluate(() => {
    const top = (selector: string) => {
      const element = document.querySelector(selector);
      if (!element) throw new Error(`${selector} is not rendered.`);
      return element.getBoundingClientRect().top;
    };
    return { toolbar: top(".factory-project-bar"), board: top(".factory-workspace"), card: top("[data-pr-number]") };
  });
}

for (const theme of themes) {
  test(`Factory refresh and card selection never shift the toolbar or board (${theme})`, async () => {
    const app = await launchElectronApp({
      fixturePath, appearance: { theme }, contextRailPinned: false,
      env: { PWRAGENT_GH_ENABLED: "false", PWRAGENT_GLAB_ENABLED: "false" },
      preLaunchHook: async (homeRoot) => { await seedFactoryBoard(homeRoot); },
    });
    try {
      const factory = await openFactoryBoard(app);
      const repository = { host: "github.com", owner: factoryRepositoryOwner, name: factoryRepositoryName, id: "R_synthetic" } as const;
      const revision = { headOid: "a".repeat(40), baseOid: "b".repeat(40) };
      const rows: FactoryProjectProjection["pullRequests"] = Array.from({ length: 6 }, (_, index) => ({
        title: `Tighten cache invalidation ${index + 1}`, number: index + 1, lifecycle: "open", draft: false, firstParty: true,
        revision, url: `https://github.com/${repository.owner}/${repository.name}/pull/${index + 1}`,
      }));
      // Replace the provider-shaped response inside this disposable Electron fixture, and
      // hold every read until the spec releases it so the in-flight state can be measured.
      // The window, preload and renderer still use the real read IPC boundary.
      await retryTransientRpcCall(() => app.electronApp.evaluate(({ ipcMain }, input) => {
        const held: (() => void)[] = [];
        Reflect.set(globalThis, "factoryRefreshLayoutHeld", held);
        ipcMain.removeHandler(input.channel);
        ipcMain.handle(input.channel, (_event, request: FactoryProjectReadRequest) => new Promise<FactoryProjectProjection>((resolve) => {
          const number = request.selection?.number;
          const observed: FactoryProjectProjection = {
            projectKey: request.projectKey, repository: input.repository, inventory: "observed", truncated: false,
            authority: { source: "local_owner_github", observedAt: Date.now() }, pullRequests: input.rows,
          };
          if (number !== undefined) observed.selected = { kind: "observed", evidence: {
            pullRequest: input.rows[number - 1]!, revision: input.revision, revisionState: "current",
            ci: "pending", review: "absent", reviewCoverage: "complete", candidate: { kind: "none" },
            digest: `fixture-${number}`, receipts: [],
          } };
          held.push(() => resolve(observed));
        }));
      }, { channel: FACTORY_PROJECT_READ_CHANNEL, repository, revision, rows }));
      const heldReads = () => app.electronApp.evaluate(() => (Reflect.get(globalThis, "factoryRefreshLayoutHeld") as unknown[]).length);
      const release = () => app.electronApp.evaluate(() => {
        for (const resolve of (Reflect.get(globalThis, "factoryRefreshLayoutHeld") as (() => void)[]).splice(0)) resolve();
      });
      const refresh = factory.getByRole("button", { name: "Refresh pull requests", exact: true });
      const card = (number: number) => factory.locator(`[data-pr-number="${number}"]`).first();
      const shot = async (name: string) => {
        if (!captureDir) return;
        await mkdir(captureDir, { recursive: true });
        await factory.locator(".factory-window").screenshot({ path: path.join(captureDir, `${name}-${baseline ? "before" : "after"}-${theme}.png`) });
      };

      await refresh.click();
      await expect.poll(heldReads).toBe(1);
      await release();
      await expect(card(1)).toBeVisible();
      await expect(refresh).toBeEnabled();
      const idle = await measure(factory);
      await shot("refresh-idle");

      // Refresh: the read reports in the toolbar while the board stays put.
      await refresh.click();
      await expect.poll(heldReads).toBe(1);
      await expect(refresh).toBeDisabled();
      const refreshing = await measure(factory);
      console.log(`Factory tops (${theme}) idle ${JSON.stringify(idle)} refreshing ${JSON.stringify(refreshing)}`);
      if (!baseline) {
        expect(refreshing).toEqual(idle);
        await expect(refresh).toHaveAttribute("aria-busy", "true");
        await expect(factory.getByTestId("factory-refresh-status")).toContainText("Refreshing…");
      }
      await shot("refresh-pending");
      await expect(card(1)).toBeVisible();
      await release();
      await expect(refresh).toBeEnabled();
      const refreshed = await measure(factory);
      if (!baseline) {
        expect(refreshed).toEqual(idle);
        await expect(factory.locator(".factory-banner")).toHaveCount(0);
      }

      // Selecting a card reads its evidence; the toolbar and board stay put again.
      await card(2).click();
      await expect.poll(heldReads).toBe(1);
      await expect(refresh).toBeDisabled();
      const selecting = await measure(factory);
      console.log(`Factory tops (${theme}) selecting ${JSON.stringify(selecting)}`);
      await shot("select-pending");
      await release();
      await expect(refresh).toBeEnabled();
      const selected = await measure(factory);
      if (!baseline) {
        expect(selecting.toolbar).toBe(idle.toolbar);
        expect(selecting.board).toBe(idle.board);
        expect(selected.toolbar).toBe(idle.toolbar);
        expect(selected.board).toBe(idle.board);
      }
    } finally {
      await app.close();
    }
  });
}
