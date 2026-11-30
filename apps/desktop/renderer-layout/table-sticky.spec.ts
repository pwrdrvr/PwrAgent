import { expect, test } from "@playwright/test";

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
  // the 28px sticky top inset and RTL right-edge pinned column 0.
  const rtlMid = await page.evaluate(async () => {
    const scroller = document.querySelector<HTMLElement>(".transcript-list__items")!;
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
    return {
      dir: wrap.getAttribute("dir"),
      stickyTimeline: wrap.getAttribute("data-sticky-timeline"),
      stickyHeader: wrap.getAttribute("data-sticky-header"),
      topInsetVar: wrap.style.getPropertyValue("--table-sticky-top-inset"),
      stickyYVar: wrap.style.getPropertyValue("--table-sticky-y"),
      th0TopDelta: Math.abs(th0Rect.top - (sRect.top + 28)),
      th1TopDelta: Math.abs(th1Rect.top - (sRect.top + 28)),
      th0RightDelta: Math.abs(
        th0Rect.right - (scrollBoxRect.right - (tableScroll.offsetWidth - tableScroll.clientWidth - tableScroll.clientLeft)),
      ),
    };
  });

  expect(rtlMid.dir).toBe("rtl");
  expect(rtlMid.stickyTimeline).toBe("true");
  expect(rtlMid.stickyHeader).toBe("true");
  expect(rtlMid.topInsetVar).toBe("28px");
  expect(rtlMid.stickyYVar).toBe("");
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
