import path from "node:path";
import { createRequire } from "node:module";
import { readFile } from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import type { DesktopApi } from "../src/renderer/src/lib/desktop-api";
import type { WorkflowPin } from "@pwragent/shared/workflow-setup";
import { StateDb } from "../src/main/state/state-db";
import { SqliteOverlayStore } from "../src/main/storage/overlay-store-sqlite";
import { expect, test } from "./fixtures/electron-test";
import { launchElectronApp } from "./fixtures/electron-app";
import { stateDbPathForHomeRoot } from "./fixtures/readme-state-seeding";
import { replacementHostDependencies } from "./fixtures/queue-agent-replacement-bundle";
import type { workflowAgent } from "./fixtures/workflow-agent-driver";

const directory = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(new URL("../package.json", import.meta.url));
const ref = { slug: "orchard-inspection", version: 1 };
const graph = (pin: WorkflowPin) => ({
  ...ref, id: ref.slug, inputs: { batches: "array" },
  setup: {
    crates: { type: "integer", label: "Crate limit", min: 0, max: 24, default: 3, required: true },
    fruit: { type: "choice", label: "Fruit", choices: ["apple", "pear"], default: "apple" },
  },
  nodes: [
    { id: "inspect", type: "match", path: "setup.crates", op: "eq", value: 7, timeoutMs: 3000 },
    { id: "sample", type: "foreach", items: "input.batches", concurrency: 1, failure: "collect",
      action: { type: "script", slug: "unavailable-sampler", args: { batch: "$item" } }, timeoutMs: 15000 },
    { id: "recover", type: "match", path: "setup.fruit", op: "eq", value: "apple", timeoutMs: 3000 },
    { id: "report", type: "script", slug: "batch-report", pin, args: { count: "$setup.crates" }, timeoutMs: 15000 },
    { id: "verify", type: "match", path: "nodes.report.total", op: "eq", value: 7, timeoutMs: 3000 },
  ],
  edges: [
    { from: "inspect", port: "false", exit: "not_selected" },
    { from: "inspect", port: "true", to: "sample" },
    { from: "sample", port: "ok", exit: "complete" },
    { from: "sample", port: "partial", to: "recover" },
    { from: "recover", port: "true", to: "report" },
    { from: "recover", port: "false", to: "sample" },
    { from: "report", port: "ok", to: "verify" },
    { from: "verify", port: "true", exit: "manual_check" },
    { from: "verify", port: "false", exit: "wrong_revision" },
  ],
  limits: { maxIterations: 2, maxStepsPerRun: 12 },
});

for (const theme of ["dark", "light"] as const) {
  test("Agent definition, desktop setup and workflow receipts in " + theme, async () => {
    let driverPath = "";
    const app = await launchElectronApp({
      fixturePath: path.join(directory, "fixtures/smoke/replay.fixture.json"),
      appearance: { theme },
      async preLaunchHook(root) {
        const db = StateDb.open(stateDbPathForHomeRoot(root));
        try {
          const overlays = new SqliteOverlayStore(db);
          const actor = { backend: "codex" as const, threadId: "thread-smoke" };
          await overlays.setThreadAgent({ ...actor, agent: { name: "Produce desk" } });
          await overlays.setThreadExecutionMode({ ...actor, executionMode: "full-access" });
        } finally { db.close(); }
        driverPath = path.join(root, "workflow-driver.cjs");
        await build({
          entryPoints: [path.join(directory, "fixtures/workflow-agent-driver.ts")], outfile: driverPath,
          bundle: true, platform: "node", format: "cjs", logLevel: "silent", external: ["electron"],
          define: { "import.meta.url": JSON.stringify(pathToFileURL(driverPath).href), "import.meta.dirname": JSON.stringify(root) },
          plugins: [replacementHostDependencies(specifier => require.resolve(specifier)), { name: "workflow-raw", setup(builder) {
            builder.onResolve({ filter: /\?raw$/ }, args => ({
              path: path.resolve(args.resolveDir, args.path.slice(0, -4)), namespace: "workflow-raw",
            }));
            builder.onLoad({ filter: /.*/, namespace: "workflow-raw" }, async args => ({
              contents: await readFile(args.path, "utf8"), loader: "text",
            }));
          } }],
        });
      },
    });
    const call = (tool: string, args: Record<string, unknown>) => app.electronApp.evaluate(async (_electron, input) => {
      const driver = process.getBuiltinModule("node:module").createRequire(input.driverPath)(input.driverPath) as {
        workflowAgent: typeof workflowAgent;
      };
      return driver.workflowAgent(input.dbPath, input.tool, input.args);
    }, { driverPath, dbPath: stateDbPathForHomeRoot(app.homeRoot), tool, args });
    try {
      const [page] = await Promise.all([
        app.electronApp.waitForEvent("window"),
        app.window.getByRole("button", { name: "Open automations" }).first().click(),
      ]);
      await page.waitForURL(/#automations\?/);
      // The Agent edits a private script after pinning it. The native desktop
      // must inspect and run the original version, including its labeled call.
      const publish = (slug: string, source: string, nested = false) => call("script_upsert", {
        scope: "agent", slug, source, capabilities: nested ? { scripts: true } : {},
      }) as Promise<Required<WorkflowPin>>;
      const inner = await publish("batch-count", "export default function(ctx) { return { total: ctx.input.count }; }");
      const { scope, revision, sourceHash, version } = await publish("batch-report", `export default async function(ctx) {
        return ctx.step.swarmScript("count", { scope: "agent", slug: "batch-count", revision: "${inner.revision}", input: ctx.input });
      }`, true);
      await call("workflow_upsert", { graph: graph({ scope, revision, sourceHash, version }) });
      await publish("batch-report", "export default function() { return { total: 0 }; }");
      await page.getByRole("button", { name: "Workflows", exact: true }).click();
      const browser = page.getByRole("region", { name: "Workflow browser" });
      await browser.getByRole("combobox", { name: "Workflow definition" }).click();
      await page.getByRole("option", { name: /orchard-inspection/ }).click();
      const button = (name: string) => browser.getByRole("button", { name, exact: true });
      await browser.getByRole("button", { name: /^inspect Entry · match\b/ }).press("ArrowDown");
      await expect(browser.getByRole("button", { name: /^sample 2 · foreach\b/ })).toBeFocused();
      await button("Setup").click();
      const crates = browser.getByLabel("Crate limit", { exact: true });
      await crates.fill("7");
      await button("Save setup").click();
      await expect(browser.getByText("Agent setup · revision 1")).toBeVisible();
      expect(await call("workflow_setup", { ...ref, action: "read" })).toMatchObject({ effective: { crates: 7 } });
      await button("Triggers").click();
      await button("Preview manual run").click();
      await expect(browser.getByText(revision, { exact: true })).toBeVisible();
      await expect(browser.getByText(/batch-report · agent · v1 · Pinned/)).toBeVisible();
      await button("Hide preview").click();
      const batches = browser.getByRole("group", { name: "batches", exact: true });
      await batches.getByRole("button", { name: "Add item", exact: true }).click();
      await batches.getByRole("combobox", { name: "batches 1 type", exact: true }).click();
      await page.getByRole("option", { name: "number", exact: true }).click();
      await batches.getByRole("spinbutton", { name: "batches 1", exact: true }).fill("1");
      await button("Run now").click();
      await expect.poll(async () => (await call("workflow_runs", { slug: ref.slug }))?.runs)
        .toMatchObject([{ status: "succeeded", exit: "manual_check" }]);
      await button("Refresh").click();
      await expect(browser.getByText(/1 recovered failure/).first()).toBeVisible();
      const initial = browser.locator(".wf-step").filter({ hasText: "#1 orchard-inspection / inspect" });
      await initial.locator(":scope > summary").press("Enter");
      await expect(initial.getByText("Input · setup.crates = 7", { exact: true })).toBeVisible();
      const report = browser.locator(".wf-step").filter({ hasText: "orchard-inspection / report" });
      await report.locator(":scope > summary").press("Enter");
      await expect(report.getByRole("group", { name: "Script steps" })).toContainText("swarmScript · Completed");
      const openPin = report.getByRole("button", { name: "Open in workbench" });
      await openPin.click();
      const workbench = page.getByRole("dialog", { name: "Scripts", exact: true });
      const action = (name: string) => workbench.getByRole("button", { name, exact: true });
      await expect(workbench.getByText(sourceHash, { exact: true })).toBeVisible();
      await expect(workbench.getByLabel("JavaScript source")).toHaveValue(/ctx\.step\.swarmScript/);
      await expect(action("View current version")).toBeVisible();
      await action("Back to workflow").click();
      await expect(openPin).toBeFocused();

      // Exercise the inverse direction too. A desktop publication is visible
      // on the owner's MCP surface, without opening a listener or making a token.
      await openPin.click();
      await action("New script").click();
      await workbench.getByLabel("Slug", { exact: true }).fill("orchard-counter");
      await action("Use counter service example").click();
      await action("Validate").click();
      await expect(workbench.getByText(/^Valid · source/)).toBeVisible();
      await action("Review publish").click();
      await workbench.getByRole("dialog", { name: "Publish orchard-counter" }).getByRole("button", { name: "Publish" }).click();
      await workbench.getByRole("tab", { name: "Services" }).click();
      expect(await call("script_get", { slug: "orchard-counter", scope: "agent" })).toMatchObject({
        manifest: { version: 1, services: { objectVersion: 1, actions: [{ name: "increment" }] } },
      });
      await workbench.getByLabel("Object key").fill("sample");
      await action("Review action").click();
      await workbench.getByRole("dialog", { name: "Confirm call" }).getByRole("button", { name: "Run" }).click();
      await action("Inspect").click();
      await expect(workbench.getByRole("status").filter({ hasText: '"state"' })).toContainText('"n": 1');
      await expect(action("Create endpoint")).toBeVisible();
      await action("Back to workflow").click();
      await call("workflow_setup", { ...ref, action: "patch", revision: 1, values: { crates: 11 } });
      await button("Refresh").click();
      await button("Setup").click();
      await expect(crates).toHaveValue("11");

      // An external PR must surface a held destination without replacing
      // the unsaved form, even when Automations is showing another section.
      await crates.fill("12");
      if (theme === "light") {
        await page.getByRole("navigation", { name: "Automation navigation" })
          .getByRole("button", { name: "Agents", exact: true }).click();
        await expect(browser).toBeHidden();
      }
      const prKey = "github.com/owner/orchard#7";
      await app.window.evaluate(async key => {
        const api = (window as Window & { pwragent?: DesktopApi }).pwragent!;
        await api.openAutomationsWindow!({ section: "workflows", prKey: key });
      }, prKey);
      const held = page.getByText("Save or discard the current edits to open #7 · orchard.", { exact: true });
      await expect(held).toBeVisible();
      await expect(crates).toHaveValue("12");
      await expect(browser.getByTitle(prKey)).toHaveCount(0);
      const capture = process.env.PWRAGENT_FACTORY_OWNER_CAPTURE_DIR;
      if (capture) await page.screenshot({ path: path.join(capture, "held-" + theme + ".png") });
      await button("Discard edits").click();
      // The manual input from the earlier run is a second independent draft.
      await expect(browser.getByText("Unsaved changes in Triggers", { exact: true })).toBeVisible();
      await expect(held).toBeVisible();
      await button("Triggers").click();
      await button("Discard edits").click();
      await expect(browser.getByTitle(prKey)).toBeVisible();
      await expect(held).toHaveCount(0);
      if (capture) await page.screenshot({ path: path.join(capture, "destination-" + theme + ".png") });
    } finally {
      await app.close();
    }
  });
}
