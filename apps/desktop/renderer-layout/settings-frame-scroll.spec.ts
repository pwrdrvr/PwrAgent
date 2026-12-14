import { expect, test, type Page } from "@playwright/test";

/**
 * The window's frame never scrolls. Settings draws over the shell in
 * `.app-shell__settings-layer`, and only `.settings-content` (and the nav's
 * own lane) may scroll. Every box between the window and that pane must stay
 * put whatever a pane reveals: `scrollIntoView` and a scrolling `focus()`
 * scroll EVERY scroll container up the chain, `overflow: hidden` ones too.
 *
 * It broke when a visually hidden `position: absolute` span in the Federation
 * pane's host policy had no positioned ancestor before the layer. No clip
 * below the layer applied to it, it sat at its unscrolled place ~5,000px down,
 * and `.app-shell` (then `overflow: hidden`) gained that much hidden overflow.
 * Saving an Outpost proxy reveals the proxy with `scrollIntoView`; once the
 * pane ran out of room the rest of the scroll went to the shell, and the
 * whole Settings screen slid ~40px up under the macOS stoplights until it
 * closed.
 *
 * Both checks run every element of a pane through every reveal, so a pane
 * that adds a new escape fails here before an operator meets it.
 */

const FRAME_BOXES = [
  ".app-shell",
  ".app-shell__settings-layer",
  ".settings-screen",
  ".settings-nav",
  ".settings-main",
] as const;

type FrameReport = {
  /** Positioned boxes whose containing block lies outside the scrolling pane. */
  escaped: string[];
  /** Each reveal that left a frame box (or the document) scrolled. */
  moved: string[];
  /** How many elements were revealed, so an empty pane cannot pass. */
  revealed: number;
};

async function revealEverything(page: Page): Promise<FrameReport> {
  return page.evaluate((frames) => {
    const describe = (element: Element) =>
      `${element.tagName.toLowerCase()}.${String(element.getAttribute("class") ?? "").trim().split(/\s+/).join(".")}`;
    const layer = document.querySelector(".app-shell__settings-layer")!;
    const pane = document.querySelector(".settings-content")!;
    const nav = document.querySelector(".settings-nav")!;

    // A positioned box resolves to its nearest positioned (or transformed or
    // contained) ancestor. It is safe only when that ancestor sits inside a
    // box that clips it: the pane, or the nav.
    const escaped: string[] = [];
    for (const element of layer.querySelectorAll<HTMLElement>("*")) {
      const position = getComputedStyle(element).position;
      if (position !== "absolute" && position !== "fixed") continue;
      if (position === "fixed") {
        escaped.push(`${describe(element)} is fixed`);
        continue;
      }
      let block: Element | null = element.parentElement;
      while (block) {
        const style = getComputedStyle(block);
        if (style.position !== "static" || style.transform !== "none" || style.contain !== "none") break;
        block = block.parentElement;
      }
      const contained = block !== null
        && (pane.contains(block) || (nav.contains(block) && block !== nav));
      if (!contained) {
        escaped.push(`${describe(element)} resolves to ${block ? describe(block) : "the viewport"}`);
      }
    }

    const moved: string[] = [];
    const settle = (how: string, element: Element) => {
      const scrolled: string[] = frames.filter((selector) => {
        const box = document.querySelector<HTMLElement>(selector);
        return box !== null && (box.scrollTop !== 0 || box.scrollLeft !== 0);
      });
      if ((document.scrollingElement?.scrollTop ?? 0) !== 0) scrolled.push("document");
      if (scrolled.length === 0) return;
      moved.push(`${how} on ${describe(element)} scrolled ${scrolled.join(", ")}`);
      for (const selector of frames) {
        const box = document.querySelector<HTMLElement>(selector);
        if (box) {
          box.scrollTop = 0;
          box.scrollLeft = 0;
        }
      }
      document.scrollingElement!.scrollTop = 0;
    };
    const elements = [...layer.querySelectorAll<HTMLElement>("*")];
    for (const element of elements) {
      for (const block of ["start", "center", "end", "nearest"] as const) {
        element.scrollIntoView({ block });
        settle(`scrollIntoView({ block: "${block}" })`, element);
      }
      if (element.matches("button, input, textarea, select, summary, a[href], [tabindex]")) {
        element.focus();
        settle("focus()", element);
      }
    }
    return { escaped, moved: moved.slice(0, 5), revealed: elements.length };
  }, FRAME_BOXES);
}

async function expectFrameHolds(page: Page) {
  const report = await revealEverything(page);
  expect(report.revealed, "the pane rendered something to reveal").toBeGreaterThan(100);
  expect.soft(report.escaped, "positioned boxes clipped by the pane or nav").toEqual([]);
  expect(report.moved, "reveals that scrolled the window frame").toEqual([]);
  // The chrome is where the window draws it, under the stoplights' band.
  await expect(page.locator(".settings-nav__masthead")).toHaveJSProperty("offsetTop", 0);
  expect((await page.locator(".settings-titlebar").boundingBox())?.y).toBe(0);
}

test.beforeEach(async ({ page }) => {
  // The height of the window in the operator's report.
  await page.setViewportSize({ width: 1190, height: 775 });
});

// The reported case: the Federation pane's host policy, whose hidden
// "allowed / blocked" labels escaped to the layer.
test("Federation host policy reveals never scroll the Settings frame", async ({ page }) => {
  await page.goto("/federation-tailscale.html");
  await page.waitForFunction(() => Boolean(window.tailscaleAuditFixture));
  await page.evaluate(() => window.tailscaleAuditFixture!.mount({
    theme: "dark",
    scenario: "outpost-policy",
    shell: "settings-screen",
  }));
  await page.locator(".host-policy").first().waitFor();
  await expectFrameHolds(page);
});

// Found by the same search across every pane: these two escaped as well, and
// only their place near the top of the pane kept them from overflowing yet.
// Profiles: the list's visually hidden announcement. Troubleshooting: the CPU
// capture rules' empty live region.
for (const pane of ["profiles", "troubleshooting"] as const) {
  test(`${pane} reveals never scroll the Settings frame`, async ({ page }) => {
    await page.goto(`/settings-nav.html?pane=${pane}&shell=1`);
    await page.locator(".settings-content .settings-panel").first().waitFor();
    await expectFrameHolds(page);
  });
}
