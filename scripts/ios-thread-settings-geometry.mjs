// Real mobile bundle and synthetic computers. Playwright WebKit is not native iOS evidence.
// node scripts/ios-thread-settings-geometry.mjs [--webkit]
import { strict as assert } from "node:assert";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { buildPage, openPage, playwright } from "./ios-page.mjs";

const { AxeBuilder } = createRequire(resolve("apps/desktop/package.json"))("@axe-core/playwright");
const engine = process.argv.includes("--webkit") ? "webkit" : "chromium";
const out = resolve(".local/ios-thread-settings", engine);
const url = await buildPage(out, resolve("scripts/ios-thread-settings-scene.mjs"));
const browser = await playwright[engine].launch();
const surface = { async newPage(options) {
  const context = await browser.newContext(options);
  return context.newPage();
} };
const sizes = [[320, 568, 1], [390, 844, 1], [768, 1024, 1], [390, 510, 1.6]];
let measured = 0;
try {
  for (const [width, height, scale] of sizes) for (const theme of ["light", "dark"]) {
    const page = await openPage(surface, url, "running", { width, height, colorScheme: theme, reducedMotion: "reduce" });
    try {
      await page.locator("#main .thread").first().click();
      const draft = page.locator("#composer textarea");
      if (await draft.count()) await draft.fill("Unsent synthetic draft");
      if (scale !== 1) await page.evaluate(value => { document.documentElement.style.fontSize = 17 * value + "px"; }, scale);
      await page.locator("#thread-settings").click();
      await page.getByText("This turn: Fixture A", { exact: false }).waitFor();
      await page.evaluate(async () => { await document.fonts.ready; await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))); });
      const sheet = page.locator(".thread-settings-sheet");
      const counts = await sheet.evaluate(root => {
        const rect = root.getBoundingClientRect(), failures = [];
        if (rect.left < -1 || rect.right > innerWidth + 1 || rect.top < -1 || rect.bottom > innerHeight + 1) failures.push("sheet bounds");
        for (const item of [root, ...root.querySelectorAll("section, .settings-access-options")]) {
          if (item.scrollWidth > item.clientWidth + 1) failures.push("horizontal overflow: " + item.className);
        }
        let controls = 0;
        for (const control of root.querySelectorAll("button")) {
          const r = control.getBoundingClientRect();
          if (!r.width || !r.height || r.bottom > rect.bottom || r.top < rect.top || control.disabled) continue;
          controls++;
          if (r.width < 44 || r.height < 44) failures.push("target smaller than 44px: " + control.textContent);
          if (!control.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2))) failures.push("occluded: " + control.textContent);
        }
        return { failures, controls };
      });
      assert.deepEqual(counts.failures, []); assert.ok(counts.controls > 0); measured += counts.controls;
      if (width === 390 && scale === 1) {
        const include = ".thread-settings-sheet";
        const wcag = await new AxeBuilder({ page }).include(include).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze();
        const extra = ["label-content-name-mismatch", "aria-allowed-role", "aria-dialog-name", "nested-interactive"];
        const names = await new AxeBuilder({ page }).include(include).withRules(extra).analyze();
        const present = result => new Set(["passes", "violations", "incomplete", "inapplicable"].flatMap(key => result[key].map(item => item.id)));
        assert.ok(present(wcag).has("target-size"));
        for (const rule of extra) assert.ok(present(names).has(rule));
        assert.deepEqual([...wcag.violations, ...names.violations].map(row => ({ id: row.id, targets: row.nodes.map(item => item.target) })), []);
      }
      await page.screenshot({ path: resolve(out, [engine, width, height, scale, theme, "running.png"].join("-")) });
      await page.getByRole("button", { name: "Full Access", exact: true }).click();
      await page.getByRole("button", { name: "Save access", exact: true }).click();
      await page.getByRole("button", { name: "Allow Full Access", exact: true }).scrollIntoViewIfNeeded();
      await page.screenshot({ path: resolve(out, [engine, width, height, scale, theme, "confirmation.png"].join("-")) });
      assert.equal(await page.evaluate(() => fleet.machines[0].commands.length), 0);
      await page.keyboard.press("Escape");
      await page.waitForFunction(() => !document.querySelector(".thread-settings-sheet").open);
      assert.equal(await page.evaluate(() => document.activeElement.id), "thread-settings");
      if (await draft.count()) assert.equal(await draft.inputValue(), "Unsent synthetic draft");
      assert.deepEqual(page.errors, []);
    } finally { await page.context().close(); }
  }
  for (const width of [320, 390]) for (const kind of ["idle", "pending", "readonly", "missing", "removed", "older", "oldOwner", "secondGateway", "conflict", "uncertain", "offline"]) {
    const page = await openPage(surface, url, kind, { width, height: 844, reducedMotion: "reduce" });
    try {
      await page.locator("#main .thread").first().click();
      await page.locator("#thread-settings").click();
      const sheet = page.locator(".thread-settings-sheet");
      await page.waitForFunction(() => !document.querySelector(".settings-status").textContent.includes("Checking"));
      if (["uncertain", "offline"].includes(kind)) {
        await page.getByRole("button", { name: "Full Access", exact: true }).click();
        await page.getByRole("button", { name: "Save access", exact: true }).click();
        await page.getByRole("button", { name: "Allow Full Access", exact: true }).click();
        await page.getByText("Check again", { exact: true }).waitFor();
      }
      if (kind === "offline") {
        await page.evaluate(() => fleet.disconnect());
        await page.getByText("Last known", { exact: false }).waitFor();
        assert.equal(await page.getByRole("button", { name: "Check again", exact: true }).isDisabled(), true);
      }
      if (kind === "conflict") {
        await sheet.locator(".model-pill").click();
        await page.locator(".model-sheet [data-model]").filter({ hasText: "Fixture B" }).click();
        await page.locator(".model-sheet").getByRole("button", { name: "Done", exact: true }).click();
        await page.evaluate(() => {
          const machine = fleet.machines[0]; machine.settings.model.revision = "desktop-change";
          fleet.touch(machine, machine.threads[0]);
        });
        await page.getByRole("button", { name: "Keep mine", exact: true }).waitFor();
      }
      if (["oldOwner", "secondGateway"].includes(kind)) assert.match(await sheet.innerText(), /route.*does not support thread settings/);
      if (kind === "older") assert.match(await sheet.innerText(), /Update PwrAgent/);
      if (kind === "pending") assert.match(await sheet.innerText(), /When this turn ends: Full Access/);
      if (kind === "readonly") assert.equal(await sheet.locator(".settings-access-options button").count(), 0);
      await page.screenshot({ path: resolve(out, engine + "-" + width + "-" + kind + ".png") });
      assert.deepEqual(page.errors, []);
    } finally { await page.context().close(); }
  }
  console.log(JSON.stringify({ engine, measuredControls: measured, nativeIOS: false, synthetic: true }));
} finally { await browser.close(); }
