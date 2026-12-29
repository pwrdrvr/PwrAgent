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
  const markup = `<script type="module">import "${CONTROLS_MODULE}"; import { plot } from "${PLOT_MODULE}"; if (customElements.get("dash-tabs")) document.body.append(plot());</script>`;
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
