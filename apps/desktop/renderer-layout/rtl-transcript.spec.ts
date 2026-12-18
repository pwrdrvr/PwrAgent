import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import type { RtlFixtureTheme } from "./rtl-transcript-fixture";

const THEMES: readonly RtlFixtureTheme[] = ["dark", "light"];

async function openTranscript(page: Page, theme: RtlFixtureTheme): Promise<void> {
  await page.goto("/rtl-transcript.html");
  await page.waitForFunction(() => Boolean(window.rtlFixture));
  await page.evaluate((nextTheme) => window.rtlFixture.render(nextTheme), theme);
  await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
}

test("describes the inline code copy action without repeating the snippet", async ({ page }) => {
  await openTranscript(page, "dark");
  const control = page.getByRole("button", { name: "pnpm lint:oxlint, copy inline code", exact: true });
  await expect(control).toHaveAccessibleDescription("");
  await control.hover();
  await expect(page.getByRole("tooltip")).toHaveText("Copy inline code");
  await expect(control).toHaveAccessibleDescription("Copy inline code");
});

for (const theme of THEMES) {
  test(`includes visible inline code in copy control names in the ${theme} theme`, async ({ page }) => {
    // Keep the inline code in the lower tables in view for axe's visible-text check.
    await page.setViewportSize({ width: 1600, height: 2400 });
    await openTranscript(page, theme);
    const selector = ".transcript-message__inline-code";
    const controls = page.locator(selector);
    await expect(controls.first()).toBeVisible();
    await expect(controls.last()).toBeInViewport();
    const audit = await new AxeBuilder({ page })
      .include(selector)
      .withRules(["label-content-name-mismatch"])
      .analyze();
    expect(audit.violations.flatMap((rule) => rule.nodes.map((node) => node.target))).toEqual([]);
    expect(audit.passes[0]?.nodes).toHaveLength(await controls.count());
  });

  test(`renders RTL Arabic, Hebrew, mixed-script, CJK, tables, and composer layout cleanly in ${theme} theme`, async ({ page }) => {
    await openTranscript(page, theme);

    // 1. Pure Arabic prose: headings, paragraph, blockquote + copy button,
    // unordered/ordered/task lists, footnote backref, and LTR code block.
    const arabicMetrics = await page.locator('[data-section="arabic"]').evaluate((section) => {
      const h1 = section.querySelector<HTMLElement>("h1")!;
      const p = section.querySelector<HTMLElement>("p.transcript-message__paragraph")!;
      const bq = section.querySelector<HTMLElement>("blockquote.transcript-message__blockquote")!;
      const bqCopy = bq.querySelector<HTMLElement>(".transcript-copy-button--section")!;
      const ul = section.querySelector<HTMLElement>("ul.transcript-message__list:not(.contains-task-list)")!;
      const ol = section.querySelector<HTMLElement>("ol.transcript-message__list")!;
      const taskUl = section.querySelector<HTMLElement>("ul.contains-task-list")!;
      const taskCheckbox = taskUl.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
      const backref = section.querySelector<HTMLElement>("a[data-footnote-backref]")!;
      const codeblock = section.querySelector<HTMLElement>(".transcript-codeblock")!;

      const bqRect = bq.getBoundingClientRect();
      const bqInnerLeft = bqRect.left + bq.clientLeft;
      const bqCopyRect = bqCopy.getBoundingClientRect();
      const taskUlRect = taskUl.getBoundingClientRect();
      const checkboxRect = taskCheckbox.getBoundingClientRect();

      return {
        h1Dir: getComputedStyle(h1).direction,
        pDir: getComputedStyle(p).direction,
        bqDir: getComputedStyle(bq).direction,
        bqBorderRight: getComputedStyle(bq).borderRightWidth,
        bqBorderLeft: getComputedStyle(bq).borderLeftWidth,
        bqPaddingRight: getComputedStyle(bq).paddingRight,
        bqPaddingLeft: getComputedStyle(bq).paddingLeft,
        bqCopyAtVisualLeft:
          bqCopyRect.left >= bqInnerLeft - 1
          && bqCopyRect.left <= bqInnerLeft + 8
          && bqCopyRect.right < bqRect.right - 20,
        ulDir: getComputedStyle(ul).direction,
        ulPaddingRight: Number.parseFloat(getComputedStyle(ul).paddingRight),
        ulPaddingLeft: Number.parseFloat(getComputedStyle(ul).paddingLeft),
        olDir: getComputedStyle(ol).direction,
        olPaddingRight: Number.parseFloat(getComputedStyle(ol).paddingRight),
        taskUlDir: getComputedStyle(taskUl).direction,
        checkboxInRightGutter:
          checkboxRect.right <= taskUlRect.right + 1
          && checkboxRect.left >= taskUlRect.right - 26,
        backrefMarginRight: getComputedStyle(backref).marginRight,
        backrefMarginLeft: getComputedStyle(backref).marginLeft,
        codeblockDir: getComputedStyle(codeblock).direction,
        codeblockBidi: getComputedStyle(codeblock).unicodeBidi,
      };
    });

    expect(arabicMetrics).toEqual({
      h1Dir: "rtl",
      pDir: "rtl",
      bqDir: "rtl",
      bqBorderRight: "2px",
      bqBorderLeft: "0px",
      bqPaddingRight: "14px",
      bqPaddingLeft: "38px",
      bqCopyAtVisualLeft: true,
      ulDir: "rtl",
      ulPaddingRight: 20,
      ulPaddingLeft: 0,
      olDir: "rtl",
      olPaddingRight: 20,
      taskUlDir: "rtl",
      checkboxInRightGutter: true,
      backrefMarginRight: "4px",
      backrefMarginLeft: "0px",
      codeblockDir: "ltr",
      codeblockBidi: "isolate",
    });

    // 2. Pure Hebrew prose: heading, paragraph, blockquote bar + copy placement, task list, footnote.
    const hebrewMetrics = await page.locator('[data-section="hebrew"]').evaluate((section) => {
      const h2 = section.querySelector<HTMLElement>("h2")!;
      const p = section.querySelector<HTMLElement>("p.transcript-message__paragraph")!;
      const bq = section.querySelector<HTMLElement>("blockquote.transcript-message__blockquote")!;
      const bqCopy = bq.querySelector<HTMLElement>(".transcript-copy-button--section")!;
      const taskUl = section.querySelector<HTMLElement>("ul.contains-task-list")!;
      const checkbox = taskUl.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
      const footnoteLi = section.querySelector<HTMLElement>("section[data-footnotes] li")!;

      const bqRect = bq.getBoundingClientRect();
      const bqInnerLeft = bqRect.left + bq.clientLeft;
      const bqCopyRect = bqCopy.getBoundingClientRect();
      const taskUlRect = taskUl.getBoundingClientRect();
      const checkboxRect = checkbox.getBoundingClientRect();

      return {
        h2Dir: getComputedStyle(h2).direction,
        pDir: getComputedStyle(p).direction,
        bqDir: getComputedStyle(bq).direction,
        bqBorderRight: getComputedStyle(bq).borderRightWidth,
        bqCopyAtVisualLeft:
          bqCopyRect.left >= bqInnerLeft - 1
          && bqCopyRect.left <= bqInnerLeft + 8
          && bqCopyRect.right < bqRect.right - 20,
        checkboxInRightGutter:
          checkboxRect.right <= taskUlRect.right + 1
          && checkboxRect.left >= taskUlRect.right - 26,
        footnoteLiDir: getComputedStyle(footnoteLi).direction,
      };
    });

    expect(hebrewMetrics).toEqual({
      h2Dir: "rtl",
      pDir: "rtl",
      bqDir: "rtl",
      bqBorderRight: "2px",
      bqCopyAtVisualLeft: true,
      checkboxInRightGutter: true,
      footnoteLiDir: "rtl",
    });

    // 3. Mixed Arabic/English with inline code (including leading inline code)
    // and mixed-direction lists.
    const firstInlineCode = page
      .locator('[data-section="mixed"] .transcript-message__inline-code')
      .first();
    await firstInlineCode.hover();
    await expect
      .poll(() =>
        firstInlineCode.evaluate((element) => getComputedStyle(element, "::after").opacity),
      )
      .toBe("1");

    const mixedMetrics = await page.locator('[data-section="mixed"]').evaluate((section) => {
      const paragraphs = Array.from(
        section.querySelectorAll<HTMLElement>("p.transcript-message__paragraph"),
      );
      const inlineWrapper = section.querySelector<HTMLElement>(".transcript-message__inline-code")!;
      const inlineCode = inlineWrapper.querySelector<HTMLElement>("code.transcript-message__code")!;
      const afterStyle = getComputedStyle(inlineWrapper, "::after");
      const beforeStyle = getComputedStyle(inlineWrapper, "::before");

      const lists = Array.from(section.querySelectorAll<HTMLElement>("ul.transcript-message__list"));
      const ltrList = lists[0]!;
      const rtlItemInLtrList = ltrList.querySelectorAll<HTMLElement>("li")[1]!;
      const rtlList = lists[1]!;
      const ltrItemInRtlList = rtlList.querySelectorAll<HTMLElement>("li")[1]!;
      const codeLeadList = lists[2]!;
      const codeLeadItem = codeLeadList.querySelector<HTMLElement>("li")!;
      const codeLeadBlock = codeLeadItem.querySelector<HTMLElement>(".transcript-codeblock")!;

      return {
        sentenceDir: getComputedStyle(paragraphs[0]!).direction,
        leadingCodeSentenceDir: getComputedStyle(paragraphs[1]!).direction,
        inlineWrapperDir: getComputedStyle(inlineWrapper).direction,
        inlineWrapperBidi: getComputedStyle(inlineWrapper).unicodeBidi,
        inlineCodeDir: getComputedStyle(inlineCode).direction,
        inlineCodeBidi: getComputedStyle(inlineCode).unicodeBidi,
        overlayRight: afterStyle.right,
        iconRight: beforeStyle.right,
        overlayVisibleOnHover: afterStyle.opacity === "1",
        ltrListDir: getComputedStyle(ltrList).direction,
        rtlItemDir: getComputedStyle(rtlItemInLtrList).direction,
        rtlItemMarginRight: Number.parseFloat(getComputedStyle(rtlItemInLtrList).marginRight),
        rtlListDir: getComputedStyle(rtlList).direction,
        ltrItemDir: getComputedStyle(ltrItemInRtlList).direction,
        ltrItemMarginLeft: Number.parseFloat(getComputedStyle(ltrItemInRtlList).marginLeft),
        codeLeadListDir: getComputedStyle(codeLeadList).direction,
        codeLeadItemDir: getComputedStyle(codeLeadItem).direction,
        codeLeadBlockDir: getComputedStyle(codeLeadBlock).direction,
      };
    });

    expect(mixedMetrics).toEqual({
      sentenceDir: "rtl",
      leadingCodeSentenceDir: "rtl",
      inlineWrapperDir: "ltr",
      inlineWrapperBidi: "isolate",
      inlineCodeDir: "ltr",
      inlineCodeBidi: "isolate",
      overlayRight: "0px",
      iconRight: "6px",
      overlayVisibleOnHover: true,
      ltrListDir: "ltr",
      rtlItemDir: "rtl",
      rtlItemMarginRight: 20,
      rtlListDir: "rtl",
      ltrItemDir: "ltr",
      ltrItemMarginLeft: 20,
      codeLeadListDir: "rtl",
      codeLeadItemDir: "rtl",
      codeLeadBlockDir: "ltr",
    });

    // 4. CJK stays LTR with left quote bar and left list padding.
    const cjkMetrics = await page.locator('[data-section="cjk"]').evaluate((section) => {
      const p = section.querySelector<HTMLElement>("p.transcript-message__paragraph")!;
      const bq = section.querySelector<HTMLElement>("blockquote.transcript-message__blockquote")!;
      const ul = section.querySelector<HTMLElement>("ul.transcript-message__list")!;
      return {
        pDir: getComputedStyle(p).direction,
        bqDir: getComputedStyle(bq).direction,
        bqBorderLeft: getComputedStyle(bq).borderLeftWidth,
        bqBorderRight: getComputedStyle(bq).borderRightWidth,
        ulDir: getComputedStyle(ul).direction,
        ulPaddingLeft: Number.parseFloat(getComputedStyle(ul).paddingLeft),
      };
    });

    expect(cjkMetrics).toEqual({
      pDir: "ltr",
      bqDir: "ltr",
      bqBorderLeft: "2px",
      bqBorderRight: "0px",
      ulDir: "ltr",
      ulPaddingLeft: 20,
    });

    // 5. Pure Arabic wide table: RTL column flow, sticky col 0 pinned on right
    // when scrolled left (negative scrollLeft), actions toolbar on left.
    const arabicTableSection = page.locator('[data-section="arabic-table"]');
    const arabicTableInitial = await arabicTableSection.evaluate((section) => {
      const wrap = section.querySelector<HTMLElement>(".thread-markdown__table-wrap")!;
      const scroller = section.querySelector<HTMLElement>(".thread-markdown__table-scroll")!;
      const actions = section.querySelector<HTMLElement>(".thread-markdown__table-actions")!;
      const headers = Array.from(section.querySelectorAll<HTMLElement>("th.thread-markdown__th"));
      const wrapRect = wrap.getBoundingClientRect();
      const scrollerRect = scroller.getBoundingClientRect();
      const actionsRect = actions.getBoundingClientRect();
      const col0Rect = headers[0]!.getBoundingClientRect();
      const col1Rect = headers[1]!.getBoundingClientRect();

      return {
        wrapDir: getComputedStyle(wrap).direction,
        scrollerOverflows: scroller.scrollWidth > scroller.clientWidth + 20,
        col0RightOfCol1: col0Rect.left >= col1Rect.right - 1,
        col0AtRightEdge: Math.abs(col0Rect.right - scrollerRect.right) <= 2,
        actionsAtVisualLeft: actionsRect.left <= wrapRect.left + 12,
        dataScrollLeft: wrap.getAttribute("data-scroll-left"),
        dataScrollRight: wrap.getAttribute("data-scroll-right"),
        dataPinnedActive: wrap.getAttribute("data-pinned-col-active"),
        dataPinnedScrolled: wrap.getAttribute("data-pinned-col-scrolled"),
        col0BorderRight: getComputedStyle(headers[0]!).borderRightWidth,
        col1BorderRight: getComputedStyle(headers[1]!).borderRightWidth,
        col1BorderLeft: getComputedStyle(headers[1]!).borderLeftWidth,
      };
    });

    expect(arabicTableInitial).toEqual({
      wrapDir: "rtl",
      scrollerOverflows: true,
      col0RightOfCol1: true,
      col0AtRightEdge: true,
      actionsAtVisualLeft: true,
      dataScrollLeft: "true",
      dataScrollRight: null,
      dataPinnedActive: "true",
      dataPinnedScrolled: null,
      col0BorderRight: "0px",
      col1BorderRight: "1px",
      col1BorderLeft: "0px",
    });

    // Scroll left inside the RTL table (negative scrollLeft in Chromium) and
    // verify column 0 stays pinned at the right edge with RTL scroll edges.
    const arabicTableScrolled = await arabicTableSection.evaluate((section) => {
      const wrap = section.querySelector<HTMLElement>(".thread-markdown__table-wrap")!;
      const scroller = section.querySelector<HTMLElement>(".thread-markdown__table-scroll")!;
      scroller.scrollLeft = -160;
      scroller.dispatchEvent(new Event("scroll"));
      const scrollerRect = scroller.getBoundingClientRect();
      const col0 = section.querySelector<HTMLElement>("th.thread-markdown__th:first-child")!;
      const col0Rect = col0.getBoundingClientRect();
      return {
        scrollLeft: scroller.scrollLeft,
        col0StillPinnedAtRight: Math.abs(col0Rect.right - scrollerRect.right) <= 2,
        dataScrollRight: wrap.getAttribute("data-scroll-right"),
        dataPinnedScrolled: wrap.getAttribute("data-pinned-col-scrolled"),
      };
    });

    expect(arabicTableScrolled.scrollLeft).toBeLessThan(-100);
    expect(arabicTableScrolled.col0StillPinnedAtRight).toBe(true);
    expect(arabicTableScrolled.dataScrollRight).toBe("true");
    expect(arabicTableScrolled.dataPinnedScrolled).toBe("true");

    // 6. Multi-script table: English headers keep LTR column order while Arabic
    // and Hebrew cells render RTL with consistent column dividers.
    const multiScriptMetrics = await page.locator('[data-section="multi-script-table"]').evaluate((section) => {
      const wrap = section.querySelector<HTMLElement>(".thread-markdown__table-wrap")!;
      const rows = Array.from(section.querySelectorAll<HTMLTableRowElement>("tbody tr"));
      const [enRow, arRow, heRow, cjkRow] = rows;
      const arSampleCell = arRow!.cells[1]!;
      const heSampleCell = heRow!.cells[1]!;
      const enSampleCell = enRow!.cells[1]!;
      const cjkSampleCell = cjkRow!.cells[1]!;

      return {
        wrapDir: getComputedStyle(wrap).direction,
        enCellDir: getComputedStyle(enSampleCell).direction,
        arCellDir: getComputedStyle(arSampleCell).direction,
        heCellDir: getComputedStyle(heSampleCell).direction,
        cjkCellDir: getComputedStyle(cjkSampleCell).direction,
        arCellBorderLeft: getComputedStyle(arSampleCell).borderLeftWidth,
        arCellBorderRight: getComputedStyle(arSampleCell).borderRightWidth,
        arInlineCodeDir: getComputedStyle(
          arSampleCell.querySelector<HTMLElement>(".transcript-message__inline-code")!,
        ).direction,
      };
    });

    expect(multiScriptMetrics).toEqual({
      wrapDir: "ltr",
      enCellDir: "ltr",
      arCellDir: "rtl",
      heCellDir: "rtl",
      cjkCellDir: "ltr",
      arCellBorderLeft: "1px",
      arCellBorderRight: "0px",
      arInlineCodeDir: "ltr",
    });

    // 7. Composer: RTL paragraphs/headings/blockquote/list flip cleanly while
    // inline code and code blocks remain LTR-isolated.
    const composerMetrics = await page.locator('[data-section="composer"]').evaluate((section) => {
      const editor = section.querySelector<HTMLElement>(".composer-tiptap-input__editor")!;
      const h1 = editor.querySelector<HTMLElement>("h1")!;
      const paragraphs = Array.from(editor.querySelectorAll<HTMLElement>(":scope > p"));
      const inlineCode = editor.querySelector<HTMLElement>("p code")!;
      const blockquotes = Array.from(editor.querySelectorAll<HTMLElement>("blockquote"));
      const bq = blockquotes[0]!;
      const headingBq = blockquotes[1]!;
      const ul = editor.querySelector<HTMLElement>("ul")!;
      const pre = editor.querySelector<HTMLElement>("pre")!;

      return {
        h1Dir: getComputedStyle(h1).direction,
        arabicPDir: getComputedStyle(paragraphs[0]!).direction,
        hebrewPDir: getComputedStyle(paragraphs[1]!).direction,
        englishPDir: getComputedStyle(paragraphs[2]!).direction,
        inlineCodeDir: getComputedStyle(inlineCode).direction,
        inlineCodeBidi: getComputedStyle(inlineCode).unicodeBidi,
        bqDir: getComputedStyle(bq).direction,
        bqBorderRight: getComputedStyle(bq).borderRightWidth,
        headingBqDir: getComputedStyle(headingBq).direction,
        headingBqBorderRight: getComputedStyle(headingBq).borderRightWidth,
        ulDir: getComputedStyle(ul).direction,
        ulPaddingRight: Number.parseFloat(getComputedStyle(ul).paddingRight),
        preDir: getComputedStyle(pre).direction,
        preBidi: getComputedStyle(pre).unicodeBidi,
      };
    });

    expect(composerMetrics).toEqual({
      h1Dir: "rtl",
      arabicPDir: "rtl",
      hebrewPDir: "rtl",
      englishPDir: "ltr",
      inlineCodeDir: "ltr",
      inlineCodeBidi: "isolate",
      bqDir: "rtl",
      bqBorderRight: "2px",
      headingBqDir: "rtl",
      headingBqBorderRight: "2px",
      ulDir: "rtl",
      ulPaddingRight: 20,
      preDir: "ltr",
      preBidi: "isolate",
    });

    const composerMentionMetrics = await page
      .locator('[data-section="composer-mentions"]')
      .evaluate((section) => {
        const editor = section.querySelector<HTMLElement>(".composer-tiptap-input__editor")!;
        const p = editor.querySelector<HTMLElement>(":scope > p")!;
        const mentionChip = p.querySelector<HTMLElement>(".composer-tiptap-input__mention")!;
        const bq = editor.querySelector<HTMLElement>("blockquote")!;
        return {
          mentionLeadPDir: getComputedStyle(p).direction,
          mentionChipDir: getComputedStyle(mentionChip).direction,
          mentionChipDirAttr: mentionChip.getAttribute("dir"),
          mentionBqDir: getComputedStyle(bq).direction,
          mentionBqBorderRight: getComputedStyle(bq).borderRightWidth,
        };
      });

    expect(composerMentionMetrics).toEqual({
      mentionLeadPDir: "rtl",
      mentionChipDir: "ltr",
      mentionChipDirAttr: "ltr",
      mentionBqDir: "rtl",
      mentionBqBorderRight: "2px",
    });

    // 8. No unexpected horizontal overflow on the fixture shell.
    const shellOverflow = await page.locator(".rtl-fixture-shell").evaluate((shell) => ({
      clientWidth: shell.clientWidth,
      scrollWidth: shell.scrollWidth,
    }));
    expect(shellOverflow.scrollWidth).toBeLessThanOrEqual(shellOverflow.clientWidth + 1);
  });
}
