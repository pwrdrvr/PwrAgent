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
  /** Frame boxes whose computed overflow still makes them scroll containers. */
  scrollableFrames: string[];
  /** Each reveal that scrolled a frame box or the document, or moved the chrome. */
  moved: string[];
  /** How many elements were revealed, so an empty pane cannot pass. */
  revealed: number;
};

async function revealEverything(page: Page): Promise<FrameReport> {
  return page.evaluate((frames) => {
    const MAX_REVEALED = 400;
    const describe = (element: Element) =>
      `${element.tagName.toLowerCase()}.${String(element.getAttribute("class") ?? "").trim().split(/\s+/).join(".")}`;
    const layer = document.querySelector(".app-shell__settings-layer")!;
    const pane = document.querySelector(".settings-content")!;
    const navLane = document.querySelector(".settings-nav__sections");
    // Clipping ancestors that clip what resolves strictly inside them. The
    // pane itself may also be the containing block: it is the box that scrolls.
    const clips = [".settings-nav", ".settings-main"].map((selector) => document.querySelector(selector)!);
    const chrome = [".settings-nav__masthead", ".settings-titlebar"].map((selector) => document.querySelector(selector)!);
    const scrollable = new Set(["hidden", "scroll", "auto"]);
    const scrollableFrames: string[] = [];
    for (const selector of frames) {
      const box = document.querySelector<HTMLElement>(selector);
      if (!box) continue;
      const style = getComputedStyle(box);
      if (scrollable.has(style.overflowX) || scrollable.has(style.overflowY)) {
        scrollableFrames.push(`${selector} (${style.overflowX}/${style.overflowY})`);
      }
    }

    // What makes an ancestor the containing block of a `position: absolute`
    // box (CSS Positioned Layout 3, plus the properties Chromium honors).
    const formsContainingBlock = (style: CSSStyleDeclaration) =>
      style.position !== "static"
      || style.transform !== "none"
      || style.perspective !== "none"
      || style.filter !== "none"
      || style.backdropFilter !== "none"
      || /\b(transform|perspective|filter)\b/.test(style.willChange)
      || /\b(layout|paint|strict|content)\b/.test(style.contain);

    // A positioned box is safe only when its containing block sits where a
    // clip applies to it: the pane or inside it, or strictly inside the nav
    // or the right column.
    const escaped: string[] = [];
    for (const element of layer.querySelectorAll<HTMLElement>("*")) {
      const position = getComputedStyle(element).position;
      if (position !== "absolute" && position !== "fixed") continue;
      if (position === "fixed") {
        escaped.push(`${describe(element)} is fixed`);
        continue;
      }
      let block: Element | null = element.parentElement;
      while (block && !formsContainingBlock(getComputedStyle(block))) block = block.parentElement;
      const contained = block !== null
        && (pane.contains(block) || clips.some((clip) => clip !== block && clip.contains(block)));
      if (!contained) {
        escaped.push(`${describe(element)} resolves to ${block ? describe(block) : "the viewport"}`);
      }
    }

    // Each reveal is checked before anything is reset: any frame box or the
    // document scrolled, or the chrome drawn anywhere but the window's top.
    const moved: string[] = [];
    const settle = (how: string, element: Element) => {
      const scrolled: string[] = frames.filter((selector) => {
        const box = document.querySelector<HTMLElement>(selector);
        return box !== null && (box.scrollTop !== 0 || box.scrollLeft !== 0);
      });
      if ((document.scrollingElement?.scrollTop ?? 0) !== 0) scrolled.push("document");
      for (const box of chrome) {
        const top = box.getBoundingClientRect().top;
        if (top !== 0) scrolled.push(`${describe(box)} to y=${top}`);
      }
      if (scrolled.length === 0) return;
      moved.push(`${how} on ${describe(element)} moved ${scrolled.join(", ")}`);
      for (const selector of frames) {
        const box = document.querySelector<HTMLElement>(selector);
        if (box) {
          box.scrollTop = 0;
          box.scrollLeft = 0;
        }
      }
      document.scrollingElement!.scrollTop = 0;
    };
    // Always reveal every pinned frame/chrome element (outside the two
    // scrolling lanes) so stride parity or async pane DOM updates can never
    // skip chrome such as `p.settings-nav__brand`, plus an even sample of the
    // whole layer bounded so the sweep stays a second or two on CI.
    const all = [...layer.querySelectorAll<HTMLElement>("*")];
    const stride = Math.max(1, Math.ceil(all.length / MAX_REVEALED));
    const sampled = new Set<HTMLElement>();
    for (const [index, element] of all.entries()) {
      const inScrollingLane = pane.contains(element) || (navLane !== null && navLane.contains(element));
      if (!inScrollingLane || index % stride === 0) {
        sampled.add(element);
      }
    }
    const elements = [...sampled];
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
    return { escaped, scrollableFrames, moved: moved.slice(0, 5), revealed: elements.length };
  }, FRAME_BOXES);
}

async function expectFrameHolds(page: Page) {
  const report = await revealEverything(page);
  expect(report.revealed, "the pane rendered something to reveal").toBeGreaterThan(100);
  expect.soft(report.escaped, "positioned boxes clipped by the pane, nav or right column").toEqual([]);
  expect.soft(report.scrollableFrames, "frame boxes must clip without becoming scroll containers").toEqual([]);
  expect(report.moved, "reveals that moved the window frame or its chrome").toEqual([]);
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

// Counterexample from CI: before bundled Geist Sans Bold loads (or under a
// wider fallback/custom interface font such as DejaVu Sans on Linux),
// `p.settings-nav__brand` extends past `.settings-nav`'s 215px client width.
// When `.settings-nav` was `overflow: hidden` (still a scroll container),
// `scrollIntoView` on the brand scrolled `.settings-nav` horizontally.
test("overflowing brand text under a wide fallback font never scrolls .settings-nav", async ({ page }) => {
  await page.route("**/*.{woff,woff2}", (route) => route.abort());
  await page.goto("/settings-nav.html?pane=troubleshooting&shell=1");
  await page.locator(".settings-content .settings-panel").first().waitFor();
  // Force a wide fallback face (matching Linux DejaVu Sans before Geist loads)
  // so the brand strictly overflows the 215px nav client box on every OS.
  await page.addStyleTag({
    content: `:root { --font-sans: "DejaVu Sans", Verdana, monospace !important; }`,
  });
  const overflow = await page.evaluate(() => {
    const nav = document.querySelector<HTMLElement>(".settings-nav")!;
    const brand = document.querySelector<HTMLElement>("p.settings-nav__brand")!;
    const navRight = nav.getBoundingClientRect().left + nav.clientLeft + nav.clientWidth;
    const brandRight = brand.getBoundingClientRect().right;
    return { brandRight, navRight };
  });
  expect(overflow.brandRight, "wide fallback font must overflow .settings-nav to exercise the regression").toBeGreaterThan(overflow.navRight);
  await expectFrameHolds(page);
});
