// Synthetic transcript, real page and layout. This does not prove native pans.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { buildPage, openPage, playwright } from "./ios-page.mjs";

const out = resolve(".local/ios-history-geometry");
mkdirSync(out, { recursive: true });
const url = await buildPage(out, resolve("scripts/ios-workflow-scene.mjs"));
const browser = await (process.argv.includes("--webkit") ? playwright.webkit : playwright.chromium).launch();
const results = [];
try {
  for (const width of [320, 393]) {
    const page = await openPage(browser, url, "scene", { width });
    try {
      await page.locator("#main .thread", { hasText: "Ship the checkout" }).first().click();
      await page.locator("#detail-main article").first().waitFor();
      await page.evaluate(() => {
        const pane = document.querySelector("#detail-main");
        pane.scrollTop = 0;
        pane.dispatchEvent(new Event("scroll"));
      });
      await page.waitForTimeout(300);
      const measure = () => page.evaluate(() => {
        const row = document.querySelector(".history-controls"), pane = document.querySelector("#detail-main");
        const box = row.getBoundingClientRect(), button = row.querySelector("button").getBoundingClientRect();
        return { height: box.height, width: pane.clientWidth, overflow: pane.scrollWidth - pane.clientWidth,
          targetHeight: button.height, targetWidth: button.width, text: row.textContent };
      });
      const idle = await measure();
      assert.ok(idle.targetHeight >= 44 && idle.targetWidth >= 44);
      await page.evaluate(() => { document.querySelector(".history-controls [role=status]").textContent = "Loading earlier messages"; });
      assert.equal((await measure()).height, idle.height, "live announcement stays outside transcript layout");
      for (const [kind, y] of [["touchstart", 180], ["touchmove", 240], ["touchmove", 310]]) {
        await page.evaluate(({ kind, y }) => {
          const node = document.querySelector("#detail-main article");
          const event = new Event(kind, { bubbles: true });
          Object.defineProperty(event, "touches", { value: [{ identifier: 0, clientX: 150, clientY: y }] });
          node.dispatchEvent(event);
        }, { kind, y });
        const current = await measure();
        assert.equal(current.height, idle.height);
        assert.ok(current.overflow <= 1);
        if (kind === "touchmove") {
          assert.match(current.text, y < 300 ? /Keep pulling/ : /Release to load/);
          await page.screenshot({ path: resolve(out, width + "-" + (y < 300 ? "pulling" : "armed") + ".png") });
        }
      }
      await page.evaluate(() => document.querySelector("#detail-main").dispatchEvent(new Event("touchcancel")));
      await page.evaluate(() => { document.documentElement.style.fontSize = "125%"; });
      const large = await measure();
      assert.equal(large.height, idle.height);
      assert.ok(large.overflow <= 1);
      assert.deepEqual(page.errors, []);
      results.push({ width, idle, large });
    } finally { await page.close(); }
  }
  writeFileSync(resolve(out, "results.json"), JSON.stringify(results, null, 2));
  console.log(JSON.stringify(results));
} finally { await browser.close(); }
