import path from "node:path";
import { createRequire } from "node:module";
import { readFile } from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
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
const graph = {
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
  ],
  edges: [
    { from: "inspect", port: "false", exit: "not_selected" },
    { from: "inspect", port: "true", to: "sample" },
    { from: "sample", port: "ok", exit: "complete" },
    { from: "sample", port: "partial", to: "recover" },
    { from: "recover", port: "true", exit: "manual_check" },
    { from: "recover", port: "false", to: "sample" },
  ],
  limits: { maxIterations: 2, maxStepsPerRun: 12 },
};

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
      const page = app.window;
      await page.getByRole("button", { name: "Open automations" }).first().click();
      await call("workflow_upsert", { graph });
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
      await browser.getByLabel("batches", { exact: true }).fill("[1]");
      await button("Run now").click();
      await expect.poll(async () => (await call("workflow_runs", { slug: ref.slug }))?.runs)
        .toMatchObject([{ status: "succeeded", exit: "manual_check" }]);
      await button("Refresh").click();
      await expect(browser.getByText(/1 recovered failure/).first()).toBeVisible();
      const initial = browser.locator(".wf-step").filter({ hasText: "#1 orchard-inspection / inspect" });
      await initial.locator(":scope > summary").press("Enter");
      await expect(initial.getByText("Input · setup.crates = 7", { exact: true })).toBeVisible();
      await call("workflow_setup", { ...ref, action: "patch", revision: 1, values: { crates: 11 } });
      await button("Refresh").click();
      await button("Setup").click();
      await expect(crates).toHaveValue("11");
    } finally {
      await app.close();
    }
  });
}
