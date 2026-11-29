import { mkdir } from "node:fs/promises";
import path from "node:path";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";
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
      await expect(row(2)).toContainText("Checks failed");
      await expect(row(1)).toContainText(baseline ? "Checks failed" : "Open to read evidence");
      expect(await calls()).toEqual([null, 1, 2]);
      if (captureDir) {
        const version = baseline ? "before" : "after";
        await queue.screenshot({ path: path.join(captureDir, `revision-change-${theme}-${version}.png`) });
      }
    } finally {
      await app.close();
    }
  });
}
