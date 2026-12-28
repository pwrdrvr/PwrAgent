// node scripts/ios-thread-tools-geometry.mjs [--webkit]
import { strict as assert } from "node:assert";
import { resolve } from "node:path";
import { buildPage, openPage, playwright } from "./ios-page.mjs";

const engine = process.argv.includes("--webkit") ? "webkit" : "chromium";
const root = resolve(".local/ios-thread-tools", engine);
const url = await buildPage(root, resolve("scripts/ios-thread-tools-scene.mjs"));
const browser = await playwright[engine].launch();
const sizes = [[320, 568, 1], [390, 844, 1], [390, 844, 1.6], [390, 510, 1]];
try {
  for (const [width, height, scale] of sizes) {
    const page = await openPage(browser, url, "terminal", { width, height });
    const name = [engine, width, height, scale].join("-");
    const capture = action => page.screenshot({ path: resolve(root, name + "-" + action + ".png") });
    try {
      await page.locator("#main .thread").first().waitFor();
      if (scale !== 1) await page.evaluate(value => { document.documentElement.style.fontSize = 17 * value + "px"; }, scale);
      await page.locator("#main .thread").first().click();
      const git = page.locator("#thread-git");
      await git.tap();
      await page.locator(".git-show").tap();
      await page.locator(".git-patch").waitFor({ state: "attached" });
      await capture("git");
      assert.equal(await page.locator(".git-branch").innerText(), "feat/account-settings");
      const sheetErrors = await page.evaluate(() => {
        const failed = [];
        for (const button of document.querySelectorAll(".git-top button, .git-show, #thread-git, #thread-terminal")) {
          const rect = button.getBoundingClientRect();
          if (rect.width < 44 || rect.height < 44 || rect.left < 0 || rect.right > innerWidth + .5) failed.push(button.id || button.className);
        }
        for (const item of document.querySelectorAll(".git-sheet, .git-body, .git-review, .git-branch, .git-patch")) {
          if (item.scrollWidth > item.clientWidth + 1) failed.push("overflow " + item.className);
        }
        return failed;
      });
      assert.deepEqual(sheetErrors, []);
      await page.locator(".git-done").tap();
      await page.waitForFunction(() => fleet.machines[0].gitClosed);
      await page.locator("#thread-terminal").tap();
      await page.locator(".shell-new").tap();
      const field = page.locator(".shell-keyboard");
      await page.waitForFunction(() => document.querySelector(".shell-output")?.innerText.includes("On branch main"));
      await field.tap();
      await page.keyboard.type("abc");
      await page.keyboard.press("Enter");
      await page.locator(".shell-keys button[aria-label=Ctrl-C]").tap();
      await page.locator(".shell-ctrl").tap();
      await page.keyboard.type("dX");
      assert.equal(await page.evaluate(() => fleet.machines[0].writes.join("")), "abc\r\x03\x04X");
      await capture("shell");
      const { failed, height: screen } = await page.evaluate(() => {
        const failed = [];
        for (const node of document.querySelectorAll(".shell-top button, .shell-keyboard, .shell-keys button, .shell-ctrl")) {
          const rect = node.getBoundingClientRect();
          if (rect.width < 44 || rect.height < 44 || rect.left < 0 || rect.top < 0
            || rect.right > innerWidth + 0.5 || rect.bottom > innerHeight + 0.5) failed.push(node.className || node.ariaLabel);
        }
        const view = document.querySelector(".shell-output");
        if (view.scrollWidth > view.clientWidth + 1) failed.push("screen overflow");
        return { failed, height: view.clientHeight };
      });
      assert.deepEqual(failed, []);
      assert.ok(screen >= 8 * 18);
      await page.setViewportSize({ width, height: height - 72 });
      await page.waitForFunction(() => {
        const view = document.querySelector(".shell-output");
        const cell = document.querySelector(".shell-cell").getBoundingClientRect();
        return fleet.machines[0].sizes.at(-1)?.rows === Math.floor(view.clientHeight / cell.height)
          && document.querySelector(".shell-sheet").clientHeight === Math.floor(window.visualViewport.height);
      });
      const counts = [];
      for (const rows of [128, 256, 512]) {
        await page.evaluate(n => fleet.machines[0].output(("\r\nrow ").repeat(n) + n), rows);
        await page.waitForFunction(n => document.querySelector(".shell-output").innerText.includes("row " + n), rows);
        counts.push(await page.locator(".shell-output div > span").count());
      }
      assert.equal(new Set(counts).size, 1, "visible runs changed: " + counts.join(", "));
      await page.locator(".shell-end").tap();
      await page.locator(".shell-cancel").tap();
      await page.locator(".shell-done").tap();
      await page.waitForFunction(() => fleet.machines[0].detached);
      assert.deepEqual(page.errors, []);
      console.log(name, "display height", screen, "rendered runs", counts);
    } catch (error) {
      console.error(name, page.errors);
      await capture("failure");
      throw error;
    } finally {
      await page.close();
    }
  }
} finally {
  await browser.close();
}
