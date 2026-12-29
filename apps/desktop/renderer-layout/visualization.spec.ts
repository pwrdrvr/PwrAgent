import AxeBuilder from "@axe-core/playwright";
import { createHash } from "node:crypto";
import { CONTROLS_MODULE, createVisualizationRuntime, PLOT_MODULE } from "../src/main/visualization-runtime";
import { expect, test } from "@playwright/test";
import type {} from "./transcript-fixture";

test("inline visualizations stay isolated, interactive and within the transcript", async ({ page }) => {
  await page.goto("/transcript.html");
  await page.waitForFunction(() => Boolean(window.transcriptLayout));
  await page.evaluate(() => window.transcriptLayout.visualization(`
    <div style="height:410px"><button type="button">Add</button><output>0</output></div>
    <script>
      document.querySelector("button").onclick = () => document.querySelector("output").textContent++;
    </script>
  `));
  const frame = page.frameLocator("figure iframe");
  await frame.getByRole("button", { name: "Add" }).click();
  await expect(frame.locator("output")).toHaveText("1");
  await expect.poll(async () => (await page.locator("figure iframe").boundingBox())?.height ?? 0)
    .toBeGreaterThanOrEqual(410);
  await expect(page.locator("figure iframe")).toHaveAttribute("sandbox", "allow-scripts");
  for (const [width, theme] of [[320, "dark"], [736, "light"], [1440, "dark"]] as const) {
    await page.setViewportSize({ width, height: 900 });
    const { hits, overflow } = await page.evaluate(async (mode) => {
      document.documentElement.dataset.theme = mode;
      await document.fonts.ready;
      await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
      return window.transcriptLayout.visualizationControls();
    }, theme);
    expect(overflow.checkedControls).toBeGreaterThan(0);
    expect([...hits.violations, ...overflow.violations]).toEqual([]);
    await expect(frame.locator("output")).toHaveText("1");
  }
  await page.getByRole("button", { name: /Expand visualization/ }).click();
  await expect(page.getByRole("dialog").locator("iframe")).toBeVisible();
  await expect(page.frameLocator('[role="dialog"] iframe').locator("output")).toHaveText("1");
  await page.frameLocator('[role="dialog"] iframe').getByRole("button", { name: "Add" }).click();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(frame.locator("output")).toHaveText("2");
  await page.getByRole("button", { name: /Reload visualization/ }).click();
  await expect(frame.locator("output")).toHaveText("0");
});

test("fragments follow transcript size without resetting controls", async ({ page }) => {
  await page.goto("/transcript.html");
  await page.waitForFunction(() => Boolean(window.transcriptLayout));
  await page.evaluate(() => window.transcriptLayout.visualization("<input>"));
  const frame = page.frameLocator("figure iframe");
  await frame.locator("input").fill("keep");
  for (const [size, px] of [["xl", "16px"], ["xs", "12px"]] as const) {
    await page.evaluate((value) => document.documentElement.dataset.transcriptText = value, size);
    await expect(frame.locator("body")).toHaveCSS("font-size", px);
    await expect(frame.locator("input")).toHaveCSS("font-size", px);
    await expect(frame.locator("input")).toHaveValue("keep");
  }
});

test("full pages retain their own typography", async ({ page }) => {
  await page.goto("/transcript.html");
  await page.waitForFunction(() => Boolean(window.transcriptLayout));
  await page.evaluate(() => {
    document.documentElement.dataset.transcriptText = "xl";
    window.transcriptLayout.visualization('<!doctype html><body style="font-size:19px">Report</body>');
  });
  const body = page.frameLocator("figure iframe").locator("body");
  await expect(body).toHaveCSS("font-size", "19px");
  await page.evaluate(() => document.documentElement.dataset.transcriptText = "xs");
  await expect(body).toHaveCSS("font-size", "19px");
});

test("shares the verified Plot module and draws through the pinned import", async ({ page }) => {
  const source = 'export function plot() { return document.createTextNode("Fixture chart"); }';
  const controls = 'customElements.define("dash-tabs", class extends HTMLElement {});';
  let calls = 0;
  const prepare = createVisualizationRuntime(
    [source, controls].map((value, i) => ({
      url: i ? CONTROLS_MODULE : PLOT_MODULE,
      size: Buffer.byteLength(value), sha256: createHash("sha256").update(value).digest("hex"),
    })),
    async (url) => {
      expect([PLOT_MODULE, CONTROLS_MODULE]).toContain(url);
      calls++;
      return new Response(url === PLOT_MODULE ? source : controls);
    },
  );
  const markup = `<script type="module">import "${CONTROLS_MODULE}"; const { plot } = await import(\`${PLOT_MODULE}\`); if (customElements.get("dash-tabs")) document.body.append(plot());</script>`;
  const [first, second] = await Promise.all([prepare(markup), prepare(markup)]);
  expect(calls).toBe(2);
  expect(first).toBe(second);
  await page.goto("/transcript.html");
  await page.waitForFunction(() => Boolean(window.transcriptLayout));
  await page.evaluate((html) => window.transcriptLayout.visualization(html), first);
  await expect(page.frameLocator("figure iframe").locator("body")).toHaveText("Fixture chart");
});

test("only the clicked chart offers a link and cancellation leaves the frame intact", async ({ page }) => {
  await page.goto("/transcript.html");
  await page.waitForFunction(() => Boolean(window.transcriptLayout));
  await page.evaluate(() => window.transcriptLayout.visualization(
    '<a href="https://example.org/report">Read</a><input>',
    '::visualize{"path":"/a.html"}\n\n::visualize{"path":"/b.html"}',
  ));
  const charts = page.locator("figure");
  const frame = charts.last().frameLocator("iframe");
  await frame.locator("input").fill("keep");
  await frame.getByText("Read").click();
  await expect(charts.last().getByText("https://example.org/report")).toBeVisible({ timeout: 2000 });
  await expect(charts.first().getByText("https://example.org/report")).toHaveCount(0);
  await charts.last().getByRole("button", { name: "Cancel" }).click();
  await expect(frame.locator("input")).toHaveValue("keep");
});

test("status buttons leave room for their labels at narrow widths", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await page.goto("/transcript.html");
  await page.waitForFunction(() => Boolean(window.transcriptLayout));
  await page.evaluate(() => window.transcriptLayout.visualization(null, undefined, true));
  for (const name of ["Run", "Try again"]) {
    const button = page.getByRole("button", { name });
    await expect(button).toBeVisible();
    const fits = await button.evaluate((element) => {
      const range = document.createRange();
      range.selectNodeContents(element);
      const style = getComputedStyle(element);
      return range.getClientRects().length === 1
        && range.getBoundingClientRect().width + parseFloat(style.paddingLeft) + parseFloat(style.paddingRight)
          <= element.clientWidth + 1;
    });
    expect(fits, name).toBe(true);
    if (name === "Run") await button.click();
  }
});

test("remote Plot marks need Run and a separate confirmation, including modified clicks", async ({ page }) => {
  await page.goto("/transcript.html");
  await page.waitForFunction(() => Boolean(window.transcriptLayout));
  const popups: string[] = [];
  page.on("popup", (popup) => popups.push(popup.url()));
  await page.evaluate(() => window.transcriptLayout.visualization(`
    <svg width="270" height="60"><a id="mark"><rect width="210" height="44" fill="#3377bb"/></a></svg>
    <script>document.querySelector("#mark").setAttributeNS("http://www.w3.org/1999/xlink",
      "xlink:href", "https://example.org/report");</script>
    <a href="http://example.org/">Blocked</a>`, undefined, true));
  await expect(page.locator("figure iframe")).toHaveCount(0);
  await page.getByRole("button", { name: "Run" }).click();
  const frame = page.frameLocator("figure iframe");
  const mark = frame.locator("rect");
  for (const theme of ["light", "dark"]) {
    await page.setViewportSize({ width: theme === "dark" ? 320 : 820, height: 660 });
    await page.evaluate((mode) => { document.documentElement.dataset.theme = mode; }, theme);
    if (theme === "dark") await mark.click({ button: "middle" });
    else await mark.click({ modifiers: ["Shift"] });
    const cancel = page.getByRole("button", { name: "Cancel" });
    await expect(cancel).toBeFocused();
    await expect(page.getByText("https://example.org/report")).toBeVisible();
    const { overflow, hits } = await page.evaluate(() => window.transcriptLayout.visualizationControls());
    expect([...overflow.violations, ...hits.violations]).toEqual([]);
    const results = await new AxeBuilder({ page }).include(".html-preview__link")
      .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze();
    expect(results.violations.map((violation) => violation.id)).toEqual([]);
    await cancel.press("Escape");
    await expect(cancel).toHaveCount(0);
  }
  await frame.getByText("Blocked").click();
  await expect(page.getByRole("button", { name: "Dismiss" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Open", exact: true })).toHaveCount(0);
  expect(popups).toEqual([]);
});

test("a script can only offer a link, and Escape closes a chart popup before the dialog", async ({ page }) => {
  await page.goto("/transcript.html");
  await page.waitForFunction(() => Boolean(window.transcriptLayout));
  await page.evaluate(() => window.transcriptLayout.visualization(`
    <script>window.open("https://example.org/auto")</script>
    <button onclick="window.open('https://example.org/click')">Read</button>
    <button popovertarget="more">More</button><div id="more" popover>Options</div>
  `));
  const frame = page.frameLocator("figure iframe");
  await expect(frame.getByText("Read")).toBeVisible();
  await expect(page.getByText("https://example.org/auto")).toHaveCount(0);
  await page.getByRole("button", { name: /Expand visualization/ }).click();
  await frame.getByText("Read").click();
  await expect(page.getByText("https://example.org/click")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByText("https://example.org/click")).toHaveCount(0);
  await frame.getByText("More").click();
  await expect(frame.getByText("Options")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(frame.getByText("Options")).toBeHidden();
  const close = page.getByRole("button", { name: "Close visualization" });
  await expect(close).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(close).toHaveCount(0);
});

test("reports an unsupported chart library without contacting its host", async ({ page }) => {
  const attempted: string[] = [];
  await page.route("https://persistent.oaistatic.com/**", (route) => {
    attempted.push(route.request().url());
    return route.abort();
  });
  await page.goto("/transcript.html");
  await page.waitForFunction(() => Boolean(window.transcriptLayout));
  await page.evaluate(() => window.transcriptLayout.visualization(
    '<p>Summary</p><script type="module">import "https://persistent.oaistatic.com/plugins/visualize/charts/1.10.3/plot.js"</script>',
  ));
  await expect(page.frameLocator("figure iframe").getByText("Summary")).toBeVisible();
  await expect(page.getByText(/uses a library PwrAgent/)).toBeVisible();
  expect(attempted).toEqual([]);
});

test("a passive tooltip does not keep Escape from closing an expanded chart", async ({ page }) => {
  await page.goto("/transcript.html");
  await page.waitForFunction(() => Boolean(window.transcriptLayout));
  // Plot shows its readout as a manual popover, which Escape never closes.
  await page.evaluate(() => window.transcriptLayout.visualization(`
    <button>Mark</button><div id="tip" popover="manual">Readout</div>
    <script>document.querySelector("button").onclick = () => document.querySelector("#tip").showPopover();</script>
  `));
  const frame = page.frameLocator("figure iframe");
  await page.getByRole("button", { name: /Expand visualization/ }).click();
  await frame.getByText("Mark").click();
  await expect(frame.getByText("Readout")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("button", { name: "Close visualization" })).toHaveCount(0);
});

test("an offer at the foot of a tall chart is visible, uncovered, and leaves the chart in place", async ({ page }) => {
  await page.goto("/transcript.html");
  await page.waitForFunction(() => Boolean(window.transcriptLayout));
  const address = "https://example.org/" + "long-address-segment/".repeat(12);
  await page.evaluate((url) => {
    window.transcriptLayout.visualization(`<a href="${url}">Head</a><div style="height:1000px"></div><a href="${url}">Foot</a>`);
    const scroller = document.querySelector("main")!;
    scroller.className = "transcript-list__items";
    scroller.style.cssText = "display: block; height: 400px";
    scroller.insertAdjacentHTML("beforeend", '<div style="height: 600px"></div>');
  }, address);
  const chart = page.locator("figure iframe");
  const frame = page.frameLocator("figure iframe");
  const cancel = page.getByRole("button", { name: "Cancel" });
  const offer = page.locator(".html-preview__link");
  await expect.poll(async () => (await chart.boundingBox())!.height).toBeGreaterThan(1000);
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  // The card's end is offscreen for Head and in view for Foot.
  for (const [link, width] of [["Head", 820], ["Foot", 820], ["Head", 320], ["Foot", 320]] as const) {
    await page.setViewportSize({ width, height: 400 });
    await frame.getByText(link).scrollIntoViewIfNeeded();
    const before = (await chart.boundingBox())!.y;
    await frame.getByText(link).click();
    await expect(cancel).toBeFocused();
    await expect(offer).toBeVisible();
    await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    expect((await chart.boundingBox())!.y, link).toBe(before);
    // Sample the whole address, since the buttons can be clear while the URL is obscured.
    const covered = await offer.evaluate((bar) => {
      const { left, right, top, bottom } = bar.getBoundingClientRect();
      const points: string[] = [];
      for (let x = left + 2; x < right; x += 8) {
        for (let y = top + 2; y < bottom; y += 4) {
          const hit = document.elementFromPoint(x, y);
          if (!hit || !bar.contains(hit)) points.push(`${Math.round(x)},${Math.round(y)} ${hit?.className}`);
        }
      }
      return points;
    });
    expect(covered, `${link} at ${width}px`).toEqual([]);
    await cancel.press("Escape");
    await expect(cancel).toHaveCount(0);
  }
});
