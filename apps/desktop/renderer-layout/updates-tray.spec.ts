import { expect, test, type Page } from "@playwright/test";
import { runAxeAudit } from "./axe-audit";

type Key = "pwragent" | "codex" | "grok" | "antigravity";
type State = "offer" | "long-offer" | "no-action" | "running" | "succeeded" | "failed" | "cancelable";
type Box = { top: number; right: number; bottom: number; left: number; width: number; height: number };

/** 280 is the sidebar's minimum, 408 its default. */
const WIDTHS = [280, 408, 560];
const ALL: Key[] = ["pwragent", "codex", "grok", "antigravity"];

async function settle(page: Page): Promise<void> {
  await page.evaluate(async () => {
    await document.fonts.ready;
    for (let frame = 0; frame < 4; frame += 1) {
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    }
  });
}

async function open(page: Page, rows: Partial<Record<Key, State>>, sidebarWidth = 408): Promise<void> {
  await page.goto("/updates-tray.html");
  await page.waitForFunction(() => Boolean(window.updatesWorkbench));
  // A strip is the first mono text. Its font arriving late moves the tray 1px.
  await page.evaluate(async () => {
    await Promise.all([...document.fonts].map((font) => font.load()));
  });
  await page.evaluate((width) => window.updatesWorkbench!.configure({ sidebarWidth: width }), sidebarWidth);
  for (const [key, state] of Object.entries(rows)) await publish(page, key as Key, state);
  await settle(page);
}

async function publish(page: Page, key: Key, state: State | undefined): Promise<void> {
  await page.evaluate(([target, next]) => {
    window.updatesWorkbench!.publish(target as Key, next as State | undefined);
  }, [key, state] as const);
  await settle(page);
}

async function setApproval(page: Page, approval: boolean): Promise<void> {
  await page.evaluate((next) => window.updatesWorkbench!.configure({ approval: next }), approval);
  await settle(page);
}

async function box(page: Page, selector: string): Promise<Box> {
  return await page.locator(selector).first().evaluate((element) => {
    const rect = element.getBoundingClientRect();
    return {
      top: rect.top, right: rect.right, bottom: rect.bottom, left: rect.left,
      width: rect.width, height: rect.height,
    };
  });
}

const toggle = (page: Page) => page.locator(".updates-tray__toggle");
const away = (page: Page) => page.mouse.move(900, 200);

test("rows never overflow the sidebar, and every control is a 24px target", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  for (const width of WIDTHS) {
    await open(page, { pwragent: "offer", codex: "long-offer", grok: "offer", antigravity: "failed" }, width);
    const report = await page.evaluate(() => {
      const tray = document.querySelector<HTMLElement>(".updates-tray")!;
      const trayBox = tray.getBoundingClientRect();
      const problems: string[] = [];
      for (const element of tray.querySelectorAll<HTMLElement>("*")) {
        const rect = element.getBoundingClientRect();
        if (rect.right > trayBox.right + 0.5 || rect.left < trayBox.left - 0.5) {
          problems.push(`${element.className} leaves the tray`);
        }
      }
      const rows = tray.querySelector<HTMLElement>(".updates-tray__rows")!;
      if (rows.scrollWidth > rows.clientWidth) problems.push("the rows scroll sideways");
      const buttons = [...tray.querySelectorAll<HTMLElement>("button")];
      for (const button of buttons) {
        const rect = button.getBoundingClientRect();
        const target = getComputedStyle(button, "::before");
        const height = Math.max(rect.height, target.content === "none" ? 0 : Number.parseFloat(target.height));
        if (height < 24 || rect.width < 24) problems.push(`${button.textContent} is ${rect.width}x${height}`);
      }
      return { problems, buttons: buttons.length };
    });
    expect(report.buttons, `${width}px`).toBeGreaterThan(8);
    expect(report.problems, `${width}px`).toEqual([]);
  }
});

// Whatever replaces a control under the pointer must never start an update or
// restart the app: the end of every row is its way out, or empty.
test("the last column is Dismiss, Cancel or nothing, in one place for every state", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const states: State[] = ["offer", "long-offer", "no-action", "succeeded", "failed", "cancelable", "running"];
  for (const width of WIDTHS) {
    await open(page, {}, width);
    for (const lone of [true, false]) {
      if (!lone) await publish(page, "grok", "running");
      for (const state of states) {
        await publish(page, "codex", state);
        const found = await page.evaluate(() => {
          const row = document.querySelector<HTMLElement>("[data-update-item='codex']")!;
          const rect = row.getBoundingClientRect();
          // Every control whose box reaches into the last 24px of the row.
          return [...row.querySelectorAll<HTMLElement>("button")]
            .filter((button) => getComputedStyle(button).visibility !== "hidden")
            .filter((button) => button.getBoundingClientRect().right > rect.right - 32)
            .map((button) => button.getAttribute("aria-label") ?? button.textContent);
        });
        const expected = state === "running" ? [] : state === "cancelable" ? ["Cancel"] : ["Dismiss Codex update"];
        expect(found, `${state} at ${width}px, ${lone ? "lone" : "listed"}`).toEqual(expected);
      }
    }
  }
});

test("a run keeps its row's height through success", async ({ page }) => {
  for (const width of WIDTHS) {
    await open(page, { codex: "running" }, width);
    const running = await box(page, "[data-update-item='codex']");
    await publish(page, "codex", "succeeded");
    expect((await box(page, "[data-update-item='codex']")).height, `${width}px`).toBeCloseTo(running.height, 0);
  }
});

test("the summary does not move when it opens the rows above it", async ({ page }) => {
  for (const [width, height] of [[1280, 900], [960, 640]] as const) {
    await page.setViewportSize({ width, height });
    await open(page, Object.fromEntries(ALL.map((key) => [key, "offer"])));
    const closed = await box(page, ".updates-tray__toggle");
    await toggle(page).click();
    await settle(page);
    expect(await page.locator(".update-row").count()).toBe(4);
    const opened = await box(page, ".updates-tray__toggle");
    for (const edge of ["left", "right", "bottom"] as const) expect(opened[edge]).toBeCloseTo(closed[edge], 1);
    // The divider above it belongs to the summary; nothing else may shift.
    expect(Math.abs(opened.top - closed.top)).toBeLessThanOrEqual(1);
    await toggle(page).click();
    await settle(page);
    expect(await box(page, ".updates-tray__toggle")).toEqual(closed);
    // The rows scroll before the summary can leave a short window.
    expect(opened.bottom).toBeLessThanOrEqual(height);
  }
});

/** Whether a control's box is inside what its scroller shows, clear of the fade. */
async function inView(page: Page, name: string, scroller: string): Promise<boolean> {
  const list = await box(page, scroller);
  const control = await box(page, `button[aria-label="${name}"]`);
  return control.top >= list.top - 0.5 && control.bottom <= list.bottom + 0.5;
}

test("a failure below the fold is scrolled to, when it happens and when the list opens", async ({ page }) => {
  const last = "Try again to update Antigravity";
  for (const [width, height, sidebar] of [[1280, 900, 280], [960, 640, 280], [960, 640, 408]] as const) {
    const at = `${width}x${height}, ${sidebar}px`;
    await page.setViewportSize({ width, height });
    await open(page, { pwragent: "failed", codex: "running", grok: "running", antigravity: "running" }, sidebar);
    await away(page);
    await page.locator(".updates-tray__rows").evaluate((element) => { element.scrollTop = 0; });
    await publish(page, "antigravity", "failed");
    expect(await inView(page, last, ".updates-tray__rows"), at).toBe(true);

    // Not from under the pointer: it waits until the pointer leaves.
    await publish(page, "antigravity", "running");
    await page.locator(".updates-tray__rows").evaluate((element) => { element.scrollTop = 0; });
    await page.locator(".updates-tray__summary").hover();
    await publish(page, "antigravity", "failed");
    expect(await page.locator(".updates-tray__rows").evaluate((element) => element.scrollTop), at).toBe(0);
    await away(page);
    await settle(page);
    expect(await inView(page, last, ".updates-tray__rows"), at).toBe(true);

    await publish(page, "pwragent", "offer");
    await toggle(page).click();
    await settle(page);
    await toggle(page).click();
    await settle(page);
    expect(await inView(page, last, ".updates-tray__rows"), at).toBe(true);
  }
});

test("an edge fades only while rows continue past it", async ({ page }) => {
  await page.setViewportSize({ width: 960, height: 640 });
  const fades = () => page.locator(".updates-tray__rows").evaluate(async (element) => {
    await Promise.all(element.getAnimations({ subtree: true }).map((animation) => animation.finished.catch(() => undefined)));
    return ["::before", "::after"].map((edge) => getComputedStyle(element, edge).opacity);
  });
  await open(page, { codex: "running", grok: "running", antigravity: "running" }, 280);
  const rows = page.locator(".updates-tray__rows");
  await rows.evaluate((element) => { element.scrollTop = 0; });
  await expect.poll(fades).toEqual(["0", "1"]);
  await rows.evaluate((element) => { element.scrollTop = 60; });
  await expect.poll(fades).toEqual(["1", "1"]);
  await rows.evaluate((element) => { element.scrollTop = element.scrollHeight; });
  await expect.poll(fades).toEqual(["1", "0"]);
  // The fades add nothing to scroll to.
  await open(page, { codex: "offer", grok: "offer" }, 280);
  await toggle(page).click();
  await expect.poll(fades).toEqual(["0", "0"]);
  expect(await rows.evaluate((element) => element.scrollHeight - element.clientHeight)).toBe(0);
});

test("a card that arrives sits 8px above the tray, closed or open", async ({ page }) => {
  await page.setViewportSize({ width: 960, height: 640 });
  for (const opened of [false, true]) {
    await open(page, Object.fromEntries(ALL.map((key) => [key, "offer"])));
    if (opened) await toggle(page).click();
    await away(page);
    await settle(page);
    await setApproval(page, true);
    const card = await box(page, ".app-notice-toast");
    const tray = await box(page, ".updates-tray");
    expect(tray.top - card.bottom, opened ? "open" : "closed").toBeCloseTo(8, 0);
    expect(card.top, "the card stays on screen").toBeGreaterThanOrEqual(0);
  }
});

test("no update moves an approval, until the operator uses the tray", async ({ page }) => {
  await page.setViewportSize({ width: 960, height: 640 });
  await open(page, { codex: "offer" });
  await away(page);
  await setApproval(page, true);
  const before = await box(page, ".app-notice-toast");
  for (const [key, state] of [
    ["grok", "offer"], ["pwragent", "offer"], ["codex", "running"], ["codex", "failed"],
    ["grok", undefined], ["codex", undefined], ["pwragent", undefined], ["antigravity", "running"],
  ] as const) {
    await publish(page, key, state);
    expect(await box(page, ".app-notice-toast"), `${key} ${state}`).toEqual(before);
  }
  await publish(page, "antigravity", "offer");
  await publish(page, "codex", "offer");
  // Away again in the same instant, as a tap's hover is.
  await toggle(page).evaluate((element) => (element as HTMLElement).click());
  await settle(page);
  const card = await box(page, ".app-notice-toast");
  expect((await box(page, ".updates-tray")).top - card.bottom).toBeCloseTo(8, 0);
  // With the sidebar hidden, the card must not stay up over the same list.
  await page.evaluate(() => window.updatesWorkbench!.configure({ sidebarHidden: true }));
  await page.getByTestId("updates-button").click();
  await settle(page);
  expect((await box(page, ".app-notice-toast")).bottom).toBeCloseTo(640 - 16, 0);
});

test("an approval stays clear of a row that grows because its Update was clicked", async ({ page }) => {
  await page.setViewportSize({ width: 960, height: 640 });
  await open(page, { codex: "offer" });
  await setApproval(page, true);
  await page.getByRole("button", { name: /^Update Codex/ }).click();
  await settle(page);
  await expect(page.locator("[data-update-item='codex']")).toHaveAttribute("data-state", "running");
  const card = await box(page, ".app-notice-toast");
  expect((await box(page, ".updates-tray")).top - card.bottom).toBeCloseTo(8, 0);

  // A tap has no hover left by the time its run is published.
  await open(page, { codex: "offer" });
  await away(page);
  await setApproval(page, true);
  await page.getByRole("button", { name: /^Update Codex/ }).evaluate((element) => (element as HTMLElement).click());
  await settle(page);
  await expect(page.locator("[data-update-item='codex']")).toHaveAttribute("data-state", "running");
  const lifted = await box(page, ".app-notice-toast");
  expect((await box(page, ".updates-tray")).top - lifted.bottom).toBeCloseTo(8, 0);
});

test("showing the sidebar makes room for the tray under an approval", async ({ page }) => {
  await page.setViewportSize({ width: 960, height: 640 });
  await open(page, { codex: "offer" });
  await page.evaluate(() => window.updatesWorkbench!.configure({ sidebarHidden: true }));
  await settle(page);
  await setApproval(page, true);
  await page.evaluate(() => window.updatesWorkbench!.configure({ sidebarHidden: false }));
  await settle(page);
  const card = await box(page, ".app-notice-toast");
  expect((await box(page, ".updates-tray")).top - card.bottom).toBeCloseTo(8, 0);
});

test("the tray, its failed rows and the popover pass axe in both themes", async ({ page }) => {
  for (const theme of ["dark", "light"]) {
    await open(page, { codex: "offer", grok: "offer" });
    await page.evaluate((value) => { document.documentElement.dataset.theme = value; }, theme);
    await settle(page);
    await runAxeAudit(page, ".updates-tray");
    await publish(page, "codex", "failed");
    await publish(page, "antigravity", "long-offer");
    await expect(page.locator(".update-row")).toHaveCount(3);
    await runAxeAudit(page, ".updates-tray");
    await page.evaluate(() => window.updatesWorkbench!.configure({ sidebarHidden: true }));
    await page.getByTestId("updates-button").click();
    await settle(page);
    await runAxeAudit(page, ".updates-popover");
  }
});
