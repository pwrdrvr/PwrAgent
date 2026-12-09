import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";
import { runAxeAudit } from "./axe-audit";
import type { ThreadInfoCardScenario } from "./thread-info-card-fixture";

/**
 * The sidebar's thread card replaced the branch chip's tooltip, so what it
 * says about the branch must be readable in the card itself. At the shipped
 * card width, the base-drift sentence is never cut by an ellipsis and stays
 * inside the card, a to-do title takes at most two lines, and every row's
 * counts fit beside their values.
 */
const scenarios: ThreadInfoCardScenario[] = ["committed", "uncommitted", "unpushed", "todos", "fork", "longest"];

for (const scenario of scenarios) {
  test(`thread card shows its Git state whole: ${scenario}`, async ({ page }) => {
    await page.goto(`/thread-info-card.html?scenario=${scenario}`);
    const card = page.getByTestId("card");
    await expect(card).toBeVisible();

    const rows = await card.locator(".thread-info-card__fact").evaluateAll((facts) => {
      const box = facts[0]!.closest("[data-testid=card]")!.getBoundingClientRect();
      return facts.map((fact) => {
        const value = fact.querySelector<HTMLElement>(".thread-info-card__fact-value")!;
        const meta = fact.querySelector<HTMLElement>(".thread-info-card__fact-meta");
        const valueBox = value.getBoundingClientRect();
        const metaBox = meta?.getBoundingClientRect();
        return {
          text: value.textContent ?? "",
          drift: value.classList.contains("thread-info-card__fact-value--wrap"),
          clamped: value.classList.contains("thread-info-card__fact-value--clamp"),
          height: valueBox.height,
          clipped: value.scrollWidth > value.clientWidth + 0.5,
          valueInside: valueBox.width > 0 && valueBox.right <= box.right + 0.5 && valueBox.bottom <= box.bottom + 0.5,
          metaInside: !metaBox || (metaBox.left >= valueBox.right - 0.5 && metaBox.right <= box.right + 0.5),
        };
      });
    });
    expect(await card.evaluate((element) => element.getBoundingClientRect().width)).toBe(312);

    const drift = rows.filter((row) => row.drift);
    expect(drift).toHaveLength(1);
    expect(drift[0]).toMatchObject({ clipped: false, valueInside: true });
    // A to-do title is prose: at most two lines, inside the card. One line
    // is the height of a value that never wraps.
    const line = Math.min(...rows.filter((row) => !row.drift && !row.clamped).map((row) => row.height));
    expect(line).toBeGreaterThan(0);
    for (const row of rows.filter((candidate) => candidate.clamped)) {
      expect({ text: row.text, lines: Math.round(row.height / line), valueInside: row.valueInside })
        .toEqual({ text: row.text, lines: Math.min(Math.round(row.height / line), 2), valueInside: true });
    }
    for (const row of rows) {
      expect({ text: row.text, metaInside: row.metaInside }).toEqual({ text: row.text, metaInside: true });
    }
    // Unread to-dos read differently from the other rows' muted counts.
    const colors = await card.locator(".thread-info-card__fact-meta").evaluateAll((metas) => metas.map((meta) => ({
      unread: meta.classList.contains("thread-info-card__fact-meta--unread"),
      color: getComputedStyle(meta).color,
    })));
    const muted = colors.find((meta) => !meta.unread)!.color;
    for (const meta of colors.filter((candidate) => candidate.unread)) {
      expect(meta.color).not.toBe(muted);
    }
  });
}

// The to-dos row's unread count is accent text on the card's surface, and
// interactive fact targets must satisfy WCAG 2.5.3 Label in Name both at rest
// and during the brief "Copied" confirmation state.
for (const theme of ["dark", "light"]) {
  test(`thread card passes axe with unread to-dos and every Git row: ${theme}`, async ({ page }) => {
    await page.goto(`/thread-info-card.html?theme=${theme}&scenario=longest`);
    await expect(page.getByTestId("card")).toBeVisible();
    const results = await runAxeAudit(page, "[data-testid=card]");
    expect(results.violations.map((violation) => violation.id)).toEqual([]);
  });
}

// A marked row sits on the accent-soft wash, and its muted text (a folder's
// "+ docs", a binding's supergroup, every row's right-hand meta) read 4.36:1
// there in the light theme. One page per theme draws a card per marked row,
// and one contrast-only pass audits them all: the layout job runs close to its
// 10-minute limit, so this avoids a reload and a full audit per row.
const POINTABLE_ROWS = ["folder", "branch", "base", "todos", "messaging:tg", "messaging:dc"] as const;
for (const theme of ["dark", "light"]) {
  test(`thread card keeps AA contrast on every marked row: ${theme}`, async ({ page }) => {
    await page.goto(
      `/thread-info-card.html?theme=${theme}&scenario=messaging&pointedEach=${encodeURIComponent(POINTABLE_ROWS.join(","))}`,
    );
    for (const fact of POINTABLE_ROWS) {
      await expect(page.locator(`[data-testid="card-${fact}"] [data-fact="${fact}"]`))
        .toHaveClass(/thread-info-card__fact--pointed/);
    }
    const results = await new AxeBuilder({ page }).include("[data-testid=cards]").withRules(["color-contrast"]).analyze();
    // Every marked row's muted text was measured, not skipped.
    expect(results.passes.find((rule) => rule.id === "color-contrast")?.nodes.length ?? 0)
      .toBeGreaterThan(POINTABLE_ROWS.length);
    expect(results.violations.flatMap((violation) => violation.nodes.map((node) => node.target.join(" "))))
      .toEqual([]);
  });
}

test("thread card keeps WCAG 2.5.3 Label in Name while folder and branch rows show Copied", async ({ page }) => {
  await page.goto("/thread-info-card.html?theme=dark&scenario=longest");
  const card = page.getByTestId("card");
  await expect(card).toBeVisible();

  for (const fact of ["folder", "branch"] as const) {
    const button = card.locator(`button[data-fact=${fact}]`);
    await button.click();
    await expect(button).toContainText("Copied");
    const results = await runAxeAudit(page, "[data-testid=card]");
    expect(
      results.violations.map((violation) => violation.id),
      `axe violations during ${fact} Copied state`,
    ).toEqual([]);
  }
});

// A tall sidebar thread card (every Git row + to-dos + PR + expanded Snooze
// choices) stays between the macOS traffic-light gutter and the viewport bottom
// on short windows, scrolls internally without dismissing, and leaves the
// hover-bridge strip outside the card border unclipped.
for (const viewportHeight of [460, 520]) {
  test(`hosted sidebar thread card stays inside short viewport (${viewportHeight}px) when Snooze expands`, async ({ page }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (error) => pageErrors.push(error.message));
    await page.setViewportSize({ width: 900, height: viewportHeight });
    await page.goto("/thread-info-card.html?hosted=1&scenario=longest");
    const card = page.locator(".sidebar-thread-card");
    await expect(card).toBeVisible();

    const measure = () => page.evaluate(() => {
      const cardEl = document.querySelector<HTMLElement>(".sidebar-thread-card")!;
      const masthead = document.querySelector<HTMLElement>("[data-testid=masthead]")!;
      const bridge = cardEl.querySelector<HTMLElement>(".tooltip-hover-bridge");
      const scroll = cardEl.querySelector<HTMLElement>(".sidebar-thread-card__scroll");
      const cardRect = cardEl.getBoundingClientRect();
      const mastheadRect = masthead.getBoundingClientRect();
      const bridgeRect = bridge?.getBoundingClientRect();
      return {
        cardTop: cardRect.top,
        cardBottom: cardRect.bottom,
        cardOverflowY: getComputedStyle(cardEl).overflowY,
        gutterBottom: mastheadRect.bottom,
        viewportHeight: window.innerHeight,
        bridgeWidth: bridgeRect?.width ?? 0,
        bridgeHeight: bridgeRect?.height ?? 0,
        bridgeLeft: bridgeRect?.left ?? 0,
        cardLeft: cardRect.left,
        scrollHeight: scroll?.scrollHeight ?? 0,
        scrollClientHeight: scroll?.clientHeight ?? 0,
        scrollTabIndex: scroll?.getAttribute("tabindex"),
      };
    });

    const before = await measure();
    expect(before.cardTop).toBeGreaterThanOrEqual(before.gutterBottom - 0.5);
    expect(before.cardBottom).toBeLessThanOrEqual(before.viewportHeight - 12 + 0.5);
    expect(before.cardOverflowY).toBe("visible");
    expect(before.bridgeWidth).toBeGreaterThan(0);
    expect(before.bridgeHeight).toBeGreaterThan(0);
    expect(before.bridgeLeft).toBeLessThan(before.cardLeft);
    expect(before.scrollTabIndex).toBe(
      before.scrollHeight > before.scrollClientHeight + 1 ? "0" : null,
    );

    await card.locator(".sidebar-thread-card__settle-caret").click();
    await expect(card.getByTestId("thread-card-snooze-choices")).toBeVisible();

    const expanded = await measure();
    expect(expanded.cardTop).toBeGreaterThanOrEqual(expanded.gutterBottom - 0.5);
    expect(expanded.cardBottom).toBeLessThanOrEqual(expanded.viewportHeight - 12 + 0.5);
    expect(expanded.cardOverflowY).toBe("visible");
    expect(expanded.scrollHeight).toBeGreaterThan(expanded.scrollClientHeight);
    expect(expanded.scrollTabIndex).toBe("0");

    const axeResults = await runAxeAudit(page, ".sidebar-thread-card");
    expect(
      axeResults.violations.map((violation) => violation.id),
      `axe violations while overflowing at ${viewportHeight}px`,
    ).toEqual([]);
    expect(
      axeResults.incomplete.filter((item) => item.id === "scrollable-region-focusable"),
      `axe incomplete scrollable-region-focusable while overflowing at ${viewportHeight}px`,
    ).toEqual([]);

    // Scrolling the card's inner body keeps the card open and brings the bottom
    // action row cleanly inside the clamped card box.
    const scrolled = await page.evaluate(() => {
      const cardEl = document.querySelector<HTMLElement>(".sidebar-thread-card")!;
      const scroll = cardEl.querySelector<HTMLElement>(".sidebar-thread-card__scroll")!;
      scroll.scrollTop = scroll.scrollHeight;
      scroll.dispatchEvent(new Event("scroll", { bubbles: false }));
      const actions = cardEl.querySelector<HTMLElement>(".sidebar-thread-card__actions")!;
      const cardRect = cardEl.getBoundingClientRect();
      const actionsRect = actions.getBoundingClientRect();
      return {
        scrollTop: scroll.scrollTop,
        actionsBottom: actionsRect.bottom,
        cardBottom: cardRect.bottom,
      };
    });
    await expect(card).toBeVisible();
    expect(scrolled.scrollTop).toBeGreaterThan(0);
    expect(scrolled.actionsBottom).toBeLessThanOrEqual(scrolled.cardBottom + 0.5);
    expect(pageErrors, "no uncaught errors while hosting the thread card").toEqual([]);
  });
}

// A pointed-at chip's row reads as marked, its arrival glow is not cut off by
// the card, and it plays only for viewers who allow motion.
for (const motion of ["no-preference", "reduce"] as const) {
  test(`thread card marks the pointed row (motion: ${motion})`, async ({ page }) => {
    await page.emulateMedia({ reducedMotion: motion });
    await page.goto("/thread-info-card.html?scenario=unpushed&pointed=base");
    const card = page.getByTestId("card");
    await expect(card).toBeVisible();
    const state = await card.evaluate((element) => {
      const marked = element.querySelector<HTMLElement>("[data-fact=base]")!;
      const plain = element.querySelector<HTMLElement>("[data-fact=machine]")!;
      const box = element.getBoundingClientRect();
      const row = marked.getBoundingClientRect();
      return {
        markedBackground: getComputedStyle(marked).backgroundColor,
        plainBackground: getComputedStyle(plain).backgroundColor,
        animations: marked.getAnimations().length,
        // The 3px glow ring around the row, inside the card's own box.
        ringInside: row.left - 3 >= box.left && row.right + 3 <= box.right,
      };
    });
    expect(state.markedBackground).not.toBe(state.plainBackground);
    expect(state.ringInside).toBe(true);
    expect(state.animations).toBe(motion === "reduce" ? 0 : 1);
  });
}
