import { randomInt } from "node:crypto";
import fc from "fast-check";
import { expect, test, type Page } from "@playwright/test";
import {
  outerStickyViolations,
  regressionTableStackingScenarios,
  tableStackingScenario,
  tableStackingViolations,
  type OuterStickyMeasurement,
  type StackingComparison,
  type StackingLayerInfo,
  type TableStackingMeasurement,
  type TableStackingScenario,
} from "./table-stacking-oracles";

test("drives sticky markdown table headers on the compositor thread without JS scroll-transform lag", async ({ page }) => {
  const cdp = await page.context().newCDPSession(page);
  const compositeFailures: Array<Record<string, unknown>> = [];
  cdp.on("Tracing.dataCollected", (payload: { value: Array<{ args?: { data?: Record<string, unknown> } }> }) => {
    for (const event of payload.value) {
      if (event.args?.data?.compositeFailed !== undefined) {
        compositeFailures.push(event.args.data);
      }
    }
  });
  await cdp.send("Tracing.start", { categories: "blink.animations" });

  await page.goto("/table-sticky.html");
  await page.waitForFunction(() => Boolean(window.tableStickyFixture));

  const ltrWrap = page.locator('[data-section="ltr-table"] .thread-markdown__table-wrap');
  await expect(ltrWrap).toHaveAttribute("data-sticky-timeline", "true");

  // A table inside a short, non-scrollable container must NOT arm view-timeline
  // so Blink never allocates idle layers or emits compositeFailed: 65536.
  const nonScrollWrap = page.locator('[data-section="non-scrollable-table"] .thread-markdown__table-wrap');
  await expect(nonScrollWrap).not.toHaveAttribute("data-sticky-timeline", "true");

  // Scroll into the middle of the wide LTR table and scroll horizontally to exercise
  // simultaneous compositor vertical sticky + native horizontal column-0 pinning.
  const ltrMid = await page.evaluate(async () => {
    const scroller = document.querySelector<HTMLElement>(".transcript-list__items")!;
    const wrap = document.querySelector<HTMLElement>('[data-section="ltr-table"] .thread-markdown__table-wrap')!;
    const tableScroll = wrap.querySelector<HTMLElement>(".thread-markdown__table-scroll")!;
    const table = tableScroll.querySelector<HTMLTableElement>("table")!;

    const scrollerRect = scroller.getBoundingClientRect();
    const tableRectBefore = table.getBoundingClientRect();
    scroller.scrollTop += tableRectBefore.top - scrollerRect.top + 260;
    tableScroll.scrollLeft = 220;
    tableScroll.dispatchEvent(new Event("scroll"));
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));

    const sRect = scroller.getBoundingClientRect();
    const scrollBoxRect = tableScroll.getBoundingClientRect();
    const th0 = table.querySelector<HTMLElement>("thead th:first-child")!;
    const th1 = table.querySelector<HTMLElement>("thead th:nth-child(2)")!;
    const th0Rect = th0.getBoundingClientRect();
    const th1Rect = th1.getBoundingClientRect();
    const hitAtHeader = document.elementFromPoint(th0Rect.left + 16, sRect.top + 12);

    return {
      stickyHeader: wrap.getAttribute("data-sticky-header"),
      stickyTimeline: wrap.getAttribute("data-sticky-timeline"),
      stickyYVar: wrap.style.getPropertyValue("--table-sticky-y"),
      pinnedActive: wrap.getAttribute("data-pinned-col-active"),
      pinnedScrolled: wrap.getAttribute("data-pinned-col-scrolled"),
      th0TopDelta: Math.abs(th0Rect.top - sRect.top),
      th1TopDelta: Math.abs(th1Rect.top - sRect.top),
      th0LeftDelta: Math.abs(th0Rect.left - (scrollBoxRect.left + tableScroll.clientLeft)),
      phantomVerticalScroll: tableScroll.scrollHeight - tableScroll.clientHeight,
      hitInsideHeader: Boolean(hitAtHeader && th0.contains(hitAtHeader)),
    };
  });

  expect(ltrMid.stickyTimeline).toBe("true");
  expect(ltrMid.stickyHeader).toBe("true");
  expect(ltrMid.stickyYVar).toBe("");
  expect(ltrMid.pinnedActive).toBe("true");
  expect(ltrMid.pinnedScrolled).toBe("true");
  expect(ltrMid.th0TopDelta).toBeLessThan(1.5);
  expect(ltrMid.th1TopDelta).toBeLessThan(1.5);
  expect(ltrMid.th0LeftDelta).toBeLessThan(1.5);
  expect(ltrMid.phantomVerticalScroll).toBeLessThanOrEqual(1);
  expect(ltrMid.hitInsideHeader).toBe(true);

  // Wheel-scroll further down and verify the header stays locked with zero JS --table-sticky-y.
  await page.mouse.move(320, 220);
  await page.mouse.wheel(0, 180);
  await page.waitForTimeout(120);

  const ltrAfterWheel = await page.evaluate(() => {
    const scroller = document.querySelector<HTMLElement>(".transcript-list__items")!;
    const wrap = document.querySelector<HTMLElement>('[data-section="ltr-table"] .thread-markdown__table-wrap')!;
    const table = wrap.querySelector<HTMLTableElement>("table")!;
    const sRect = scroller.getBoundingClientRect();
    const th0Rect = table.querySelector<HTMLElement>("thead th:first-child")!.getBoundingClientRect();
    const th1Rect = table.querySelector<HTMLElement>("thead th:nth-child(2)")!.getBoundingClientRect();
    return {
      stickyYVar: wrap.style.getPropertyValue("--table-sticky-y"),
      th0TopDelta: Math.abs(th0Rect.top - sRect.top),
      th1TopDelta: Math.abs(th1Rect.top - sRect.top),
    };
  });
  expect(ltrAfterWheel.stickyYVar).toBe("");
  expect(ltrAfterWheel.th0TopDelta).toBeLessThan(1.5);
  expect(ltrAfterWheel.th1TopDelta).toBeLessThan(1.5);

  // Append streamed rows and scroll to the table's bottom to confirm ResizeObserver
  // grows `--table-sticky-max-y` so the header clamps flush to the new bottom.
  const maxYBefore = await page.evaluate(() => {
    const wrap = document.querySelector<HTMLElement>('[data-section="ltr-table"] .thread-markdown__table-wrap')!;
    return Number.parseFloat(wrap.style.getPropertyValue("--table-sticky-max-y"));
  });
  await page.evaluate(() => window.tableStickyFixture?.render({ ltrRows: 24 }));
  const ltrBottom = await page.evaluate(async () => {
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const scroller = document.querySelector<HTMLElement>(".transcript-list__items")!;
    const wrap = document.querySelector<HTMLElement>('[data-section="ltr-table"] .thread-markdown__table-wrap')!;
    const tableScroll = wrap.querySelector<HTMLElement>(".thread-markdown__table-scroll")!;
    const table = tableScroll.querySelector<HTMLTableElement>("table")!;
    const sRect = scroller.getBoundingClientRect();
    const tableRectBefore = table.getBoundingClientRect();
    scroller.scrollTop += tableRectBefore.bottom - 24 - sRect.top;
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));

    const tableRect = table.getBoundingClientRect();
    const th0Rect = table.querySelector<HTMLElement>("thead th:first-child")!.getBoundingClientRect();
    return {
      maxYAfter: Number.parseFloat(wrap.style.getPropertyValue("--table-sticky-max-y")),
      overhang: th0Rect.bottom - tableRect.bottom,
      phantomVerticalScroll: tableScroll.scrollHeight - tableScroll.clientHeight,
      stickyYVar: wrap.style.getPropertyValue("--table-sticky-y"),
    };
  });
  expect(ltrBottom.stickyYVar).toBe("");
  expect(ltrBottom.maxYAfter).toBeGreaterThan(maxYBefore + 100);
  expect(ltrBottom.overhang).toBeGreaterThanOrEqual(-1.5);
  expect(ltrBottom.overhang).toBeLessThanOrEqual(0.5);
  expect(ltrBottom.phantomVerticalScroll).toBeLessThanOrEqual(1);

  // Scroll into the RTL table inside the expanded work-phase group and verify
  // its header pins flush under the pinned work-phase header, plus the RTL
  // right-edge pinned column 0. The work-phase header sticks at the scroller's
  // content edge, below its top padding, so the table's inset is that padding
  // plus one 28px pin step. Measured against the scroller's edge alone, the
  // table header sat inside the work-phase header's band.
  const rtlMid = await page.evaluate(async () => {
    const scroller = document.querySelector<HTMLElement>(".transcript-list__items")!;
    const groupHeader = document.querySelector<HTMLElement>(
      '[data-section="rtl-group"] > .transcript-work-phase-group__header',
    )!;
    const wrap = document.querySelector<HTMLElement>('[data-section="rtl-table"] .thread-markdown__table-wrap')!;
    const tableScroll = wrap.querySelector<HTMLElement>(".thread-markdown__table-scroll")!;
    const table = tableScroll.querySelector<HTMLTableElement>("table")!;

    const sRect = scroller.getBoundingClientRect();
    const tableRectBefore = table.getBoundingClientRect();
    scroller.scrollTop += tableRectBefore.top - sRect.top + 140;
    tableScroll.scrollLeft = -180;
    tableScroll.dispatchEvent(new Event("scroll"));
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));

    const scrollBoxRect = tableScroll.getBoundingClientRect();
    const th0Rect = table.querySelector<HTMLElement>("thead th:first-child")!.getBoundingClientRect();
    const th1Rect = table.querySelector<HTMLElement>("thead th:nth-child(2)")!.getBoundingClientRect();
    const scrollerTop = scroller.getBoundingClientRect().top + scroller.clientTop;
    const groupHeaderRect = groupHeader.getBoundingClientRect();
    const scrollerPaddingTop = Number.parseFloat(getComputedStyle(scroller).paddingTop);
    return {
      dir: wrap.getAttribute("dir"),
      stickyTimeline: wrap.getAttribute("data-sticky-timeline"),
      stickyHeader: wrap.getAttribute("data-sticky-header"),
      topInsetVar: wrap.style.getPropertyValue("--table-sticky-top-inset"),
      expectedTopInsetVar: `${scrollerPaddingTop + 28}px`,
      stickyYVar: wrap.style.getPropertyValue("--table-sticky-y"),
      groupHeaderPinnedDelta: Math.abs(groupHeaderRect.top - (scrollerTop + scrollerPaddingTop)),
      th0TopDelta: Math.abs(th0Rect.top - groupHeaderRect.bottom),
      th1TopDelta: Math.abs(th1Rect.top - groupHeaderRect.bottom),
      th0RightDelta: Math.abs(
        th0Rect.right - (scrollBoxRect.right - (tableScroll.offsetWidth - tableScroll.clientWidth - tableScroll.clientLeft)),
      ),
    };
  });

  expect(rtlMid.dir).toBe("rtl");
  expect(rtlMid.stickyTimeline).toBe("true");
  expect(rtlMid.stickyHeader).toBe("true");
  expect(rtlMid.topInsetVar).toBe(rtlMid.expectedTopInsetVar);
  expect(rtlMid.stickyYVar).toBe("");
  expect(rtlMid.groupHeaderPinnedDelta).toBeLessThan(1.5);
  expect(rtlMid.th0TopDelta).toBeLessThan(1.5);
  expect(rtlMid.th1TopDelta).toBeLessThan(1.5);
  expect(rtlMid.th0RightDelta).toBeLessThan(1.5);

  const traceDone = new Promise<void>((resolve) => {
    cdp.once("Tracing.tracingComplete", () => resolve());
  });
  await cdp.send("Tracing.end");
  await traceDone;

  expect(compositeFailures).toEqual([]);
});

async function measureTableStackingScenario(
  page: Page,
  scenario: TableStackingScenario,
): Promise<TableStackingMeasurement> {
  // Move pointer away from the table before re-rendering so stale :hover does
  // not bleed across scenarios.
  await page.mouse.move(1, 1);
  await page.evaluate((next) => {
    window.tableStickyFixture?.renderStacking(next);
  }, scenario);

  // Wait for image load when testing cropped inline images.
  if (scenario.contentKind === "cropped-image") {
    await page.waitForFunction(() => {
      const img = document.querySelector<HTMLImageElement>(
        '[data-section="stacking-table"] tbody tr:nth-child(2) td:nth-child(2) img',
      );
      return Boolean(img && img.complete && img.naturalWidth > 0);
    });
  }

  // Wait two frames for ResizeObserver/IntersectionObserver sticky updates.
  await page.evaluate(async () => {
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });

  // Scroll horizontally so column 2's target actually straddles col 0's pinned
  // edge while leaving its opposite side visible for real pointer hover/click.
  const targetPoint = await page.evaluate(async (next) => {
    const outerScroller = document.querySelector<HTMLElement>(".transcript-list__items")!;
    outerScroller.scrollTop = 0;
    const section = document.querySelector<HTMLElement>('[data-section="stacking-table"]')!;
    const wrap = section.querySelector<HTMLElement>(".thread-markdown__table-wrap")!;
    const tableScroll = wrap.querySelector<HTMLElement>(".thread-markdown__table-scroll")!;
    tableScroll.scrollTop = 0;
    tableScroll.scrollLeft = 0;
    const table = tableScroll.querySelector<HTMLTableElement>("table")!;
    const targetRow = table.querySelector<HTMLTableRowElement>("tbody tr:nth-child(2)")!;
    const td0 = targetRow.querySelector<HTMLElement>("td:first-child")!;
    const td1 = targetRow.querySelector<HTMLElement>("td:nth-child(2)")!;

    const selector = next.contentKind === "cropped-image"
      ? ".transcript-message__image-button"
      : ".transcript-copy-button--inline";
    const candidates = Array.from(td1.querySelectorAll<HTMLElement>(selector));
    // Pick the longest inline code span so `long-inline-code` targets the full
    // 84-char unbroken path and `inline-code` targets the path span rather than
    // a short preceding token.
    let targetIndex = 0;
    if (next.contentKind !== "cropped-image" && candidates.length > 1) {
      let bestLen = -1;
      for (let i = 0; i < candidates.length; i += 1) {
        const len = candidates[i]!.textContent?.length ?? 0;
        if (len >= bestLen) {
          bestLen = len;
          targetIndex = i;
        }
      }
    }
    const target = candidates[targetIndex]!;

    // Compute the horizontal scroll delta directly from target and td0 bounds
    // so target overlaps td0 by ~24px while leaving its opposite half exposed.
    const initialTargetRect = target.getBoundingClientRect();
    const initialTd0Rect = td0.getBoundingClientRect();
    const maxScroll = Math.max(0, tableScroll.scrollWidth - tableScroll.clientWidth);
    const straddleOverlap = Math.min(28, Math.max(12, Math.floor(initialTargetRect.width * 0.25)));
    const desiredScrollLeft = next.direction === "rtl"
      ? -Math.min(
          maxScroll,
          Math.max(16, Math.round(initialTd0Rect.left - initialTargetRect.right + straddleOverlap)),
        )
      : Math.min(
          maxScroll,
          Math.max(16, Math.round(initialTargetRect.left - initialTd0Rect.right + straddleOverlap)),
        );

    tableScroll.scrollLeft = desiredScrollLeft;
    tableScroll.dispatchEvent(new Event("scroll"));
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));

    const targetRect = target.getBoundingClientRect();
    const td0Rect = td0.getBoundingClientRect();
    const scrollRect = tableScroll.getBoundingClientRect();

    // Pick a visible point on the target that is NOT covered by td0.
    const visibleLeft = next.direction === "rtl"
      ? Math.max(targetRect.left + 4, scrollRect.left + 4)
      : Math.max(targetRect.left + 4, td0Rect.right + 12);
    const visibleRight = next.direction === "rtl"
      ? Math.min(targetRect.right - 4, td0Rect.left - 12)
      : Math.min(targetRect.right - 4, scrollRect.right - 4);
    const hoverX = (visibleLeft + visibleRight) / 2;
    const hoverY = targetRect.top + Math.min(targetRect.height / 2, 9);

    return {
      desiredScrollLeft,
      hoverX,
      hoverY,
      targetIndex,
    };
  }, scenario);

  // Apply real user interaction state on the target element inside td:nth-child(2).
  if (scenario.contentKind !== "cropped-image") {
    if (scenario.interaction === "hover") {
      await page.mouse.move(targetPoint.hoverX, targetPoint.hoverY);
    } else if (scenario.interaction === "keyboard-focus") {
      // Drive real keyboard Tab from an adjacent focusable sentinel so Chromium
      // activates genuine `:focus-visible` and TranscriptCopyButton records
      // `data-focus-origin="keyboard"`.
      await page.evaluate((targetIndex) => {
        const td1 = document.querySelector<HTMLElement>(
          '[data-section="stacking-table"] tbody tr:nth-child(2) td:nth-child(2)',
        )!;
        const target = td1.querySelectorAll<HTMLElement>(".transcript-copy-button--inline")[targetIndex]!;
        const sentinel = document.createElement("button");
        sentinel.type = "button";
        sentinel.dataset.layoutFocusSentinel = "true";
        sentinel.textContent = "sentinel";
        target.before(sentinel);
        sentinel.focus({ preventScroll: true });
      }, targetPoint.targetIndex);
      await page.keyboard.press("Tab");
      // Remove sentinel and restore the straddling horizontal scroll position in
      // case Tab auto-scrolled the horizontal container to reveal the target.
      await page.evaluate(async (desiredScrollLeft) => {
        document.querySelector("[data-layout-focus-sentinel]")?.remove();
        const outerScroller = document.querySelector<HTMLElement>(".transcript-list__items")!;
        outerScroller.scrollTop = 0;
        const tableScroll = document.querySelector<HTMLElement>(
          '[data-section="stacking-table"] .thread-markdown__table-scroll',
        )!;
        tableScroll.scrollLeft = desiredScrollLeft;
        tableScroll.dispatchEvent(new Event("scroll"));
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      }, targetPoint.desiredScrollLeft);
    } else if (scenario.interaction === "copied") {
      await page.evaluate((targetIndex) => {
        const td1 = document.querySelector<HTMLElement>(
          '[data-section="stacking-table"] tbody tr:nth-child(2) td:nth-child(2)',
        )!;
        const target = td1.querySelectorAll<HTMLElement>(".transcript-copy-button--inline")[targetIndex]!;
        target.setAttribute("data-copied", "true");
      }, targetPoint.targetIndex);
    }
  }

  await page.evaluate(async () => {
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });

  // Measure paint-order comparisons, hit-testing, and cell bounds.
  const measurement = await page.evaluate(async ({ next, targetIndex }) => {
    const createsStackingContext = (el: HTMLElement): boolean => {
      const style = getComputedStyle(el);
      if (style.isolation === "isolate") return true;
      if (style.position !== "static" && style.zIndex !== "auto") return true;
      if (Number.parseFloat(style.opacity) < 1) return true;
      if (style.transform !== "none") return true;
      if (style.filter !== "none") return true;
      if (style.clipPath !== "none") return true;
      if (style.mixBlendMode !== "normal") return true;
      if (/\b(?:transform|opacity|isolation)\b/.test(style.willChange)) return true;
      if (/\b(?:layout|paint|strict|content)\b/.test(style.contain)) return true;
      return false;
    };

    type ResolvedLayer = {
      anchor: HTMLElement;
      layer: number;
      pseudoSlot: -1 | 0 | 1;
    };

    const resolveInRoot = (
      root: HTMLElement,
      el: HTMLElement,
      pseudo?: "::before" | "::after",
    ): ResolvedLayer => {
      if (el === root && pseudo) {
        const style = getComputedStyle(el, pseudo);
        const layer = style.position !== "static" && style.zIndex !== "auto"
          ? Number.parseInt(style.zIndex, 10)
          : style.position !== "static"
            ? 0
            : -0.5;
        return {
          anchor: root,
          layer,
          pseudoSlot: pseudo === "::before" ? -1 : 1,
        };
      }

      const chain: HTMLElement[] = [];
      let cur: HTMLElement | null = el;
      while (cur && cur !== root) {
        chain.push(cur);
        cur = cur.parentElement;
      }
      chain.reverse();

      for (const node of chain) {
        const isLeafWithoutPseudo = node === el && !pseudo;
        if (createsStackingContext(node)) {
          const style = getComputedStyle(node);
          const layer = style.zIndex !== "auto" ? Number.parseInt(style.zIndex, 10) : 0;
          return { anchor: node, layer, pseudoSlot: 0 };
        }
        if (isLeafWithoutPseudo) {
          const style = getComputedStyle(node);
          return {
            anchor: node,
            layer: style.position !== "static" ? 0 : -0.5,
            pseudoSlot: 0,
          };
        }
      }

      const leafStyle = pseudo ? getComputedStyle(el, pseudo) : getComputedStyle(el);
      const layer = leafStyle.position !== "static" && leafStyle.zIndex !== "auto"
        ? Number.parseInt(leafStyle.zIndex, 10)
        : leafStyle.position !== "static"
          ? 0
          : -0.5;
      return {
        anchor: el,
        layer,
        pseudoSlot: pseudo === "::before" ? -1 : pseudo === "::after" ? 1 : 0,
      };
    };

    const compareLayers = (
      root: HTMLElement,
      targetLabel: string,
      targetEl: HTMLElement,
      targetPseudo: "::before" | "::after" | undefined,
      overlayLabel: string,
      overlayEl: HTMLElement,
      overlayPseudo: "::before" | "::after" | undefined,
    ): StackingComparison => {
      const t = resolveInRoot(root, targetEl, targetPseudo);
      const o = resolveInRoot(root, overlayEl, overlayPseudo);
      let domTieBreaker: -1 | 0 | 1 = 0;
      if (t.anchor === o.anchor) {
        domTieBreaker = t.pseudoSlot > o.pseudoSlot ? 1 : t.pseudoSlot < o.pseudoSlot ? -1 : 0;
      } else if (o.anchor === root) {
        domTieBreaker = o.pseudoSlot === -1 ? 1 : -1;
      } else if (t.anchor === root) {
        domTieBreaker = t.pseudoSlot === -1 ? -1 : 1;
      } else {
        const pos = o.anchor.compareDocumentPosition(t.anchor);
        domTieBreaker = (pos & Node.DOCUMENT_POSITION_FOLLOWING) !== 0 ? 1 : -1;
      }
      const targetInfo: StackingLayerInfo = {
        domTieBreaker,
        label: targetLabel,
        layer: t.layer,
      };
      const overlayInfo: StackingLayerInfo = {
        domTieBreaker: 0,
        label: overlayLabel,
        layer: o.layer,
      };
      const targetPaintsOverOverlay = targetInfo.layer !== overlayInfo.layer
        ? targetInfo.layer > overlayInfo.layer
        : targetInfo.domTieBreaker > 0;
      return { overlay: overlayInfo, target: targetInfo, targetPaintsOverOverlay };
    };

    const section = document.querySelector<HTMLElement>('[data-section="stacking-table"]')!;
    const wrap = section.querySelector<HTMLElement>(".thread-markdown__table-wrap")!;
    const table = wrap.querySelector<HTMLTableElement>("table")!;
    const targetRow = table.querySelector<HTMLTableRowElement>("tbody tr:nth-child(2)")!;
    const td0 = targetRow.querySelector<HTMLElement>("td:first-child")!;
    const td1 = targetRow.querySelector<HTMLElement>("td:nth-child(2)")!;
    const th0 = table.querySelector<HTMLElement>("thead th:first-child")!;
    const th1 = table.querySelector<HTMLElement>("thead th:nth-child(2)")!;

    const comparisons: StackingComparison[] = [];

    const targets: Array<{ el: HTMLElement; label: string; pseudo?: "::before" | "::after" }> = [];
    let primaryTarget: HTMLElement;

    if (next.contentKind === "cropped-image") {
      const button = td1.querySelector<HTMLElement>(".transcript-message__image-button")!;
      primaryTarget = button;
      targets.push({ el: button, label: "image-button" });
      targets.push({ el: button, label: "image-button::after", pseudo: "::after" });
      const fade = button.querySelector<HTMLElement>(".transcript-image__fade");
      const cue = button.querySelector<HTMLElement>(".transcript-image__cue");
      if (fade) targets.push({ el: fade, label: "transcript-image__fade" });
      if (cue) targets.push({ el: cue, label: "transcript-image__cue" });
    } else {
      const inline = td1.querySelectorAll<HTMLElement>(".transcript-copy-button--inline")[targetIndex]!;
      primaryTarget = inline;
      targets.push({ el: inline, label: `inline-code(${next.interaction})` });
      targets.push({ el: inline, label: `inline-code(${next.interaction})::before`, pseudo: "::before" });
      targets.push({ el: inline, label: `inline-code(${next.interaction})::after`, pseudo: "::after" });
    }

    // Overlays inside `.thread-markdown__table-wrap` that unpinned col 2 content must NEVER paint over:
    const overlays: Array<{ el: HTMLElement; label: string; pseudo?: "::before" | "::after" }> = [
      { el: wrap, label: "table-wrap::before (left scroll fade)", pseudo: "::before" },
      { el: wrap, label: "table-wrap::after (right scroll fade)", pseudo: "::after" },
    ];
    if (next.pinnedFirstColumn) {
      overlays.push({ el: td0, label: "pinned td:first-child" });
      overlays.push({ el: th0, label: "pinned th:first-child" });
    }
    if (next.stickyMode !== "none") {
      overlays.push({ el: th1, label: "sticky thead th" });
    }

    for (const target of targets) {
      for (const overlay of overlays) {
        comparisons.push(
          compareLayers(
            wrap,
            target.label,
            target.el,
            target.pseudo,
            overlay.label,
            overlay.el,
            overlay.pseudo,
          ),
        );
      }
    }

    // Also verify header inline code inside `th:nth-child(2)` never paints over `th:first-child`.
    const headerInline = th1.querySelector<HTMLElement>(".transcript-copy-button--inline");
    if (headerInline && next.pinnedFirstColumn) {
      comparisons.push(
        compareLayers(wrap, "header inline-code", headerInline, undefined, "pinned th:first-child", th0, undefined),
      );
      comparisons.push(
        compareLayers(wrap, "header inline-code::before", headerInline, "::before", "pinned th:first-child", th0, undefined),
      );
    }

    // Verify the active interaction rule genuinely fired and elevated primaryTarget.
    const primaryTargetLayer = resolveInRoot(wrap, primaryTarget, undefined).layer;
    const primaryTargetStateActive = next.contentKind === "cropped-image"
      || next.interaction === "rest"
      ? true
      : next.interaction === "hover"
        ? primaryTarget.matches(":hover")
        : next.interaction === "keyboard-focus"
          ? primaryTarget === document.activeElement
            && primaryTarget.matches(":focus-visible")
            && primaryTarget.dataset.focusOrigin !== "pointer"
          : primaryTarget.getAttribute("data-copied") === "true";

    // Real Chromium hit-test inside pinned td:first-child at the exact overlap
    // with col 2's scrolled-under primaryTarget (no silent non-overlapping fallback).
    let pinnedTdHitOk: boolean | null = null;
    let pinnedTdHitTag: string | null = null;
    let pinnedTdOverlapPx: number | null = null;
    if (next.pinnedFirstColumn) {
      const td0Rect = td0.getBoundingClientRect();
      const targetRect = primaryTarget.getBoundingClientRect();
      const overlapLeft = Math.max(td0Rect.left + 1, targetRect.left + 1);
      const overlapRight = Math.min(td0Rect.right - 1, targetRect.right - 1);
      pinnedTdOverlapPx = Math.max(0, Number((overlapRight - overlapLeft).toFixed(2)));
      if (pinnedTdOverlapPx > 0) {
        const probeX = (overlapLeft + overlapRight) / 2;
        const probeY = Math.min(
          td0Rect.bottom - 2,
          Math.max(td0Rect.top + 2, targetRect.top + Math.min(targetRect.height / 2, 9)),
        );
        const hit = document.elementFromPoint(probeX, probeY);
        pinnedTdHitOk = Boolean(hit && td0.contains(hit));
        pinnedTdHitTag = hit ? `${hit.tagName.toLowerCase()}.${hit.className}` : null;
      } else {
        pinnedTdHitOk = false;
        pinnedTdHitTag = "no-horizontal-overlap";
      }
    }

    // Check cell bounds (S3): target must stay inside its owning `td1` and remain visible.
    const td1Rect = td1.getBoundingClientRect();
    const targetRect = primaryTarget.getBoundingClientRect();
    const cellBounds = {
      cellLeft: td1Rect.left,
      cellRight: td1Rect.right,
      targetHeight: targetRect.height,
      targetLeft: targetRect.left,
      targetRight: targetRect.right,
      targetWidth: targetRect.width,
    };

    // Check sibling inline-code elevation (S4, PR #4768 preservation).
    let siblingElevation: { activeLayer: number; restingLayer: number } | null = null;
    const siblingParagraph = section.querySelector<HTMLElement>("p.transcript-message__paragraph");
    const siblingSpans = siblingParagraph?.querySelectorAll<HTMLElement>(".transcript-copy-button--inline");
    if (siblingSpans && siblingSpans.length >= 2 && next.contentKind !== "cropped-image") {
      const first = siblingSpans[0]!;
      const second = siblingSpans[1]!;
      if (next.interaction !== "rest") {
        first.setAttribute("data-copied", "true");
      }
      const active = resolveInRoot(siblingParagraph!, first, undefined);
      const resting = resolveInRoot(siblingParagraph!, second, undefined);
      siblingElevation = {
        activeLayer: active.layer,
        restingLayer: resting.layer,
      };
      first.removeAttribute("data-copied");
    }

    // Also test vertical sticky header occlusion over the scrolled body row.
    let stickyHeaderHitOk: boolean | null = null;
    let stickyHeaderHitTag: string | null = null;
    if (next.stickyMode !== "none") {
      const tableScroll = wrap.querySelector<HTMLElement>(".thread-markdown__table-scroll")!;
      const vScroller = next.stickyMode === "native"
        ? tableScroll
        : document.querySelector<HTMLElement>(".transcript-list__items")!;
      const scrollerRect = vScroller.getBoundingClientRect();
      const rowRectBefore = targetRow.getBoundingClientRect();
      vScroller.scrollTop += rowRectBefore.top - scrollerRect.top;
      vScroller.dispatchEvent(new Event("scroll"));
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const th1RectAfter = th1.getBoundingClientRect();
      const scrollBoxRect = tableScroll.getBoundingClientRect();
      const visibleLeft = Math.max(th1RectAfter.left + 4, scrollBoxRect.left + 4);
      const visibleRight = Math.min(th1RectAfter.right - 4, scrollBoxRect.right - 4);
      const probeX = visibleRight > visibleLeft
        ? (visibleLeft + visibleRight) / 2
        : th1RectAfter.left + th1RectAfter.width / 2;
      const hit = document.elementFromPoint(
        probeX,
        th1RectAfter.top + Math.min(12, th1RectAfter.height / 2),
      );
      stickyHeaderHitOk = Boolean(hit && table.tHead?.contains(hit));
      stickyHeaderHitTag = hit ? `${hit.tagName.toLowerCase()}.${hit.className}` : null;
    }

    return {
      cellBounds,
      comparisons,
      pinnedTdHitOk,
      pinnedTdHitTag,
      pinnedTdOverlapPx,
      primaryTargetLayer,
      primaryTargetStateActive,
      siblingElevation,
      stickyHeaderHitOk,
      stickyHeaderHitTag,
    };
  }, { next: scenario, targetIndex: targetPoint.targetIndex });

  return measurement;
}

test("keeps table cell inline code and image overlays strictly below pinned columns, sticky headers, and scroll fades", async ({ page }) => {
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));

  await page.goto("/table-sticky.html");
  await page.waitForFunction(() => Boolean(window.tableStickyFixture));

  for (const { name, scenario } of regressionTableStackingScenarios) {
    await test.step(name, async () => {
      const measured = await measureTableStackingScenario(page, scenario);
      expect(tableStackingViolations(scenario, measured)).toEqual([]);
    });
  }

  const seed = Number(process.env.PWRAGENT_LAYOUT_SEED ?? randomInt(-(2 ** 31), 2 ** 31));
  if (!Number.isInteger(seed) || (seed | 0) !== seed) {
    throw new Error("PWRAGENT_LAYOUT_SEED must be a signed 32-bit integer");
  }
  await test.step(`fast-check seed ${seed}`, async () => {
    await fc.assert(
      fc.asyncProperty(tableStackingScenario, async (scenario) => {
        const measured = await measureTableStackingScenario(page, scenario);
        expect(tableStackingViolations(scenario, measured)).toEqual([]);
      }),
      { seed, numRuns: Number(process.env.MBT_RUNS ?? 5) },
    );
  });

  expect(pageErrors).toEqual([]);
});

test("keeps inline code and markdown inside To-dos cards and command outputs below outer sticky headers and fades", async ({ page }) => {
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));

  await page.goto("/table-sticky.html");
  await page.waitForFunction(() => Boolean(window.tableStickyFixture));
  await page.evaluate(() => window.tableStickyFixture?.renderOuterSticky());
  await page.evaluate(async () => {
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });

  const measured: OuterStickyMeasurement = await page.evaluate(async () => {
    const createsStackingContext = (el: HTMLElement): boolean => {
      const style = getComputedStyle(el);
      if (style.isolation === "isolate") return true;
      if (style.position !== "static" && style.zIndex !== "auto") return true;
      if (Number.parseFloat(style.opacity) < 1) return true;
      if (style.transform !== "none") return true;
      if (style.filter !== "none") return true;
      return false;
    };

    const resolveInRoot = (
      root: HTMLElement,
      el: HTMLElement,
      pseudo?: "::before" | "::after",
    ) => {
      if (el === root && pseudo) {
        const style = getComputedStyle(el, pseudo);
        const layer = style.position !== "static" && style.zIndex !== "auto"
          ? Number.parseInt(style.zIndex, 10)
          : style.position !== "static"
            ? 0
            : -0.5;
        return { anchor: root, layer, pseudoSlot: (pseudo === "::before" ? -1 : 1) as -1 | 0 | 1 };
      }
      const chain: HTMLElement[] = [];
      let cur: HTMLElement | null = el;
      while (cur && cur !== root) {
        chain.push(cur);
        cur = cur.parentElement;
      }
      chain.reverse();
      for (const node of chain) {
        if (createsStackingContext(node)) {
          const style = getComputedStyle(node);
          const layer = style.zIndex !== "auto" ? Number.parseInt(style.zIndex, 10) : 0;
          return { anchor: node, layer, pseudoSlot: 0 as -1 | 0 | 1 };
        }
        if (node === el && !pseudo) {
          const style = getComputedStyle(node);
          return { anchor: node, layer: style.position !== "static" ? 0 : -0.5, pseudoSlot: 0 as -1 | 0 | 1 };
        }
      }
      const style = pseudo ? getComputedStyle(el, pseudo) : getComputedStyle(el);
      const layer = style.position !== "static" && style.zIndex !== "auto"
        ? Number.parseInt(style.zIndex, 10)
        : style.position !== "static"
          ? 0
          : -0.5;
      return { anchor: el, layer, pseudoSlot: (pseudo === "::before" ? -1 : pseudo === "::after" ? 1 : 0) as -1 | 0 | 1 };
    };

    const compare = (
      root: HTMLElement,
      targetLabel: string,
      targetEl: HTMLElement,
      targetPseudo: "::before" | "::after" | undefined,
      overlayLabel: string,
      overlayEl: HTMLElement,
      overlayPseudo: "::before" | "::after" | undefined,
    ): StackingComparison => {
      const t = resolveInRoot(root, targetEl, targetPseudo);
      const o = resolveInRoot(root, overlayEl, overlayPseudo);
      let domTieBreaker: -1 | 0 | 1 = 0;
      if (t.anchor === o.anchor) {
        domTieBreaker = t.pseudoSlot > o.pseudoSlot ? 1 : t.pseudoSlot < o.pseudoSlot ? -1 : 0;
      } else if (o.anchor === root) {
        domTieBreaker = o.pseudoSlot === -1 ? 1 : -1;
      } else {
        const pos = o.anchor.compareDocumentPosition(t.anchor);
        domTieBreaker = (pos & Node.DOCUMENT_POSITION_FOLLOWING) !== 0 ? 1 : -1;
      }
      const targetInfo: StackingLayerInfo = { domTieBreaker, label: targetLabel, layer: t.layer };
      const overlayInfo: StackingLayerInfo = { domTieBreaker: 0, label: overlayLabel, layer: o.layer };
      const targetPaintsOverOverlay = targetInfo.layer !== overlayInfo.layer
        ? targetInfo.layer > overlayInfo.layer
        : targetInfo.domTieBreaker > 0;
      return { overlay: overlayInfo, target: targetInfo, targetPaintsOverOverlay };
    };

    const comparisons: StackingComparison[] = [];

    // 1. To-dos panel: scroll card's active inline code directly behind both
    // sticky headings and hit-test the actual 2D rectangle intersection.
    const todosBody = document.querySelector<HTMLElement>('[data-section="todos-sticky"] .thread-todos-panel__body')!;
    const groupTitle = todosBody.querySelector<HTMLElement>(".thread-todos-panel__group-title")!;
    const threadTitle = todosBody.querySelector<HTMLElement>(".thread-todos-panel__thread-title")!;
    const todoInline = todosBody.querySelector<HTMLElement>(".transcript-copy-button--inline")!;
    todoInline.setAttribute("data-copied", "true");

    const probeIntersection = (
      heading: HTMLElement,
      target: HTMLElement,
    ): { areaPx: number; hitOk: boolean; hitTag: string | null } => {
      const hRect = heading.getBoundingClientRect();
      const tRect = target.getBoundingClientRect();
      const left = Math.max(hRect.left, tRect.left);
      const right = Math.min(hRect.right, tRect.right);
      const top = Math.max(hRect.top, tRect.top);
      const bottom = Math.min(hRect.bottom, tRect.bottom);
      const width = Math.max(0, right - left);
      const height = Math.max(0, bottom - top);
      const areaPx = Number((width * height).toFixed(2));
      if (width <= 0 || height <= 0) {
        return { areaPx: 0, hitOk: false, hitTag: "no-overlap" };
      }
      const hit = document.elementFromPoint((left + right) / 2, (top + bottom) / 2);
      return {
        areaPx,
        hitOk: Boolean(hit && heading.contains(hit)),
        hitTag: hit ? `${hit.tagName.toLowerCase()}.${hit.className}` : null,
      };
    };

    const bodyRect = todosBody.getBoundingClientRect();
    const threadStickyTop = Number.parseFloat(getComputedStyle(threadTitle).top) || 0;
    const threadHeight = threadTitle.getBoundingClientRect().height;
    const inlineRectForThread = todoInline.getBoundingClientRect();
    todosBody.scrollTop += (inlineRectForThread.top + inlineRectForThread.height / 2)
      - (bodyRect.top + threadStickyTop + threadHeight / 2);
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));

    comparisons.push(compare(todosBody, "todo inline-code(copied)", todoInline, undefined, "todos group-title", groupTitle, undefined));
    comparisons.push(compare(todosBody, "todo inline-code(copied)", todoInline, undefined, "todos thread-title", threadTitle, undefined));

    const threadProbe = probeIntersection(threadTitle, todoInline);

    // Scroll further so the active inline code's center aligns with stuck groupTitle.
    const groupStickyTop = Number.parseFloat(getComputedStyle(groupTitle).top) || 0;
    const groupHeight = groupTitle.getBoundingClientRect().height;
    const inlineRectForGroup = todoInline.getBoundingClientRect();
    todosBody.scrollTop += (inlineRectForGroup.top + inlineRectForGroup.height / 2)
      - (bodyRect.top + groupStickyTop + groupHeight / 2);
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const groupProbe = probeIntersection(groupTitle, todoInline);

    // 2. Command output pane: active inline code vs sticky top/bottom overflow fades.
    const cmdOutput = document.querySelector<HTMLElement>('[data-section="command-sticky"] .transcript-command__output')!;
    const cmdInline = cmdOutput.querySelector<HTMLElement>(".transcript-copy-button--inline")!;
    cmdInline.setAttribute("data-copied", "true");
    cmdOutput.scrollTop = 48;
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));

    comparisons.push(compare(cmdOutput, "command inline-code(copied)", cmdInline, undefined, "command-output::before fade", cmdOutput, "::before"));
    comparisons.push(compare(cmdOutput, "command inline-code(copied)", cmdInline, undefined, "command-output::after fade", cmdOutput, "::after"));

    return {
      comparisons,
      groupHeadingHitOk: groupProbe.hitOk,
      groupHeadingHitTag: groupProbe.hitTag,
      groupOverlapAreaPx: groupProbe.areaPx,
      threadHeadingHitOk: threadProbe.hitOk,
      threadHeadingHitTag: threadProbe.hitTag,
      threadOverlapAreaPx: threadProbe.areaPx,
    };
  });

  expect(outerStickyViolations(measured)).toEqual([]);
  expect(pageErrors).toEqual([]);
});

test("keeps compositor layer count O(1) as wide markdown tables with inline code scale from 25 to 100 rows", async ({ page }) => {
  const cdp = await page.context().newCDPSession(page);

  await page.goto("/table-sticky.html");
  await page.waitForFunction(() => Boolean(window.tableStickyFixture));

  const sampleCommittedLayerCount = async (): Promise<number> => {
    const freshLayerTree = new Promise<number>((resolve) => {
      const onTree = (event: { layers?: unknown[] }) => {
        if (Array.isArray(event.layers) && event.layers.length > 0) {
          cdp.off("LayerTree.layerTreeDidChange", onTree);
          resolve(event.layers.length);
        }
      };
      cdp.on("LayerTree.layerTreeDidChange", onTree);
    });
    // Enabling LayerTree before committing a frame guarantees Blink pushes a
    // fresh LayerTree.layerTreeDidChange snapshot for this table size, even
    // when the O(1) layer set did not grow since the previous pass.
    await cdp.send("LayerTree.enable");
    await page.evaluate(async () => {
      const scroller = document.querySelector<HTMLElement>('[data-section="scaling-table"] .thread-markdown__table-scroll')!;
      scroller.scrollLeft = scroller.scrollLeft === 120 ? 121 : 120;
      scroller.dispatchEvent(new Event("scroll"));
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    });
    const count = await freshLayerTree;
    await cdp.send("LayerTree.disable");
    return count;
  };

  const layerCounts: number[] = [];
  for (const rowCount of [25, 50, 100]) {
    await page.evaluate(async (count) => {
      window.tableStickyFixture?.renderScaling(count);
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const scroller = document.querySelector<HTMLElement>('[data-section="scaling-table"] .thread-markdown__table-scroll')!;
      scroller.scrollLeft = 120;
      scroller.dispatchEvent(new Event("scroll"));
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    }, rowCount);
    layerCounts.push(await sampleCommittedLayerCount());
  }

  // Every pass must report a non-empty compositor layer tree, and layer count
  // must stay bounded O(1) as rows quadruple (25 -> 100, 150 -> 600 cells).
  for (const count of layerCounts) {
    expect(count).toBeGreaterThan(0);
  }
  expect(layerCounts[2]! - layerCounts[0]!).toBeLessThanOrEqual(4);
});
