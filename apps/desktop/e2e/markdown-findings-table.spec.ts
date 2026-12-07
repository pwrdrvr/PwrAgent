import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "./fixtures/electron-test";
import { launchElectronApp } from "./fixtures/electron-app";

const specDir = path.dirname(fileURLToPath(import.meta.url));
const harnessTableBlock = `## Quick matrix

---

| Harness | Executable | Primary install | First run |
|---|---|---|---|
| Grok Build | \`grok\` | Shell installer on macOS/Linux; PowerShell installer on Windows | Browser sign-in or API key |
| Kimi Code | \`kimi\` | Vendor installer, with Git for Windows on native Windows | Run \`/login\` in the TUI |
| Qwen Code | \`qwen\` | Standalone installer; package-manager fallback needs Node 22+ | Run \`/auth\` in the session |
| Codex CLI | \`codex\` | Standalone installer for macOS, Linux, and Windows | Sign in with ChatGPT or provide an API key |`;
const harnessMessage = `Research is complete. This is a compact cross-platform setup guide for the public harnesses.

${harnessTableBlock}

Implementation note: keep the matrix horizontally scrollable without widening the transcript.`;

test("renders a wide assistant markdown findings table without crushing the columns", async () => {
  const app = await launchElectronApp({
    fixturePath: path.resolve(
      specDir,
      "fixtures/markdown-findings-table/replay.fixture.json"
    ),
    windowSize: {
      width: 1440,
      // This spec validates wide transcript/table layout; height is not part
      // of the assertion. Keep it below Linux CI's observed 873px content cap
      // so the shared launcher can still assert the requested viewport exactly.
      height: 860,
    },
    // This spec asserts on the full-width transcript layout; unpin the
    // (default pinned-open) context rail so it doesn't narrow the assistant
    // column under test.
    contextRailPinned: false,
  });

  try {
    await app.window
      .getByRole("button", { name: /Sanitized Markdown table/i })
      .first()
      .click();

    await expect(
      app.window.getByRole("heading", {
        level: 2,
        name: "Sanitized Markdown table",
      })
    ).toBeVisible();

    const transcript = app.window.getByRole("region", { name: "Transcript" });
    const proseMessage = transcript
      .locator(".transcript-message--assistant")
      .filter({ hasText: "Verdict: Not ready for enforcement" })
      .first();
    const wideTableMessage = transcript
      .locator(".transcript-message--table-wide")
      .filter({ hasText: "InvoiceDispatcher.scala" })
      .first();
    const tableScroll = wideTableMessage.locator(".thread-markdown__table-scroll");
    const table = tableScroll.locator("table.thread-markdown__table");

    await expect(proseMessage).toBeVisible();
    await expect(proseMessage).not.toHaveClass(/transcript-message--table-wide/);
    await expect(wideTableMessage).toBeVisible();
    await expect(
      wideTableMessage.getByRole("heading", { level: 2, name: "Findings" })
    ).toBeVisible();
    await expect(tableScroll).toBeVisible();
    await expect(table).toBeVisible();
    await expect(table.getByRole("columnheader", { name: "#" })).toBeVisible();
    await expect(table.getByRole("columnheader", { name: "Sev" })).toBeVisible();
    await expect(table.getByRole("columnheader", { name: "File" })).toBeVisible();
    await expect(table.getByRole("columnheader", { name: "Issue" })).toBeVisible();
    await expect(table.getByRole("columnheader", { name: "Fix" })).toBeVisible();
    await expect(table.locator("tbody tr")).toHaveCount(5);
    await expect(table.getByRole("link", { name: "InvoiceDispatcher.scala (line 48)" })).toBeVisible();
    await expect(table).toContainText("Retry suppressed");
    await expect(table).toContainText("failure-heavy behavior explicitly");

    // One evaluate for both widths, because the assertion below compares
    // them to each other. Read separately they can straddle a reflow, and
    // then the comparison is between two different layouts rather than
    // between two columns.
    //
    // That is not hypothetical. `Windows Desktop E2E (lane 3 of 4)` failed
    // twice with `assistantWidth=566` against `proseWidth=760` — and a wide
    // message cannot be narrower than a prose one in any single layout:
    // `.transcript-message` is `width: min(100%, 760px)` capped at
    // `max-width: 84%`, `.transcript-message--table-wide` is `width: 100%`,
    // so the wide one is the container and the prose one is at most 84% of
    // it. 760px of prose needs a container of at least 905px; the table saw
    // 566. The transcript column therefore grew by ~340px between the two
    // reads, which is the context rail unpinning — this spec asks for
    // `contextRailPinned: false`, and that used to arrive with the settings
    // snapshot rather than at first paint.
    const proseHandle = await proseMessage.elementHandle();
    expect(proseHandle).not.toBeNull();
    const dimensions = await tableScroll.evaluate((node, prose) => {
      const tableNode = node.querySelector("table");
      const contentNode = node.closest(".transcript-list__content");
      const headerKinds = Array.from(node.querySelectorAll("thead th")).map((th) =>
        th.getAttribute("data-col-kind")
      );
      const linkNode = node.querySelector("tbody tr:first-child td:nth-child(3) a");
      const fileCell = node.querySelector("tbody tr:first-child td:nth-child(3)");
      const issueCell = node.querySelector("tbody tr:first-child td:nth-child(4)");
      return {
        clientWidth: node.clientWidth,
        scrollWidth: node.scrollWidth,
        contentWidth: contentNode?.getBoundingClientRect().width ?? 0,
        assistantWidth: node.closest(".transcript-message")?.getBoundingClientRect().width ?? 0,
        tableWidth: tableNode?.getBoundingClientRect().width ?? 0,
        fileCellWidth: fileCell?.getBoundingClientRect().width ?? 0,
        fileLinkWidth: linkNode?.getBoundingClientRect().width ?? 0,
        issueCellWidth: issueCell?.getBoundingClientRect().width ?? 0,
        proseWidth: (prose as HTMLElement).getBoundingClientRect().width,
        headerKinds,
      };
    }, proseHandle);

    // Assistant replies (both prose and wide-table cards) span 100% of the
    // centered transcript content column (`--chat-column-max`). Check that
    // both fill the column cleanly without shrinking below the content width
    // (a detached handle would report 0).
    expect(dimensions.contentWidth).toBeGreaterThan(0);
    expect(dimensions.proseWidth).toBeGreaterThanOrEqual(dimensions.contentWidth - 2);
    expect(dimensions.assistantWidth).toBeGreaterThanOrEqual(dimensions.contentWidth - 2);
    // Content-aware profile for the canonical review-findings header
    expect(dimensions.headerKinds).toEqual(["tag", "tag", "label", "prose", "prose"]);
    // File column is profiled as `label` and should host the full filename
    // on a single line rather than wrapping character-by-character
    expect(dimensions.fileLinkWidth).toBeGreaterThan(120);
    expect(dimensions.fileCellWidth).toBeGreaterThan(180);
    // Issue column is profiled as `prose` and gets a generous prose floor
    expect(dimensions.issueCellWidth).toBeGreaterThan(180);

    const compactTableMessage = transcript
      .locator(".transcript-message--assistant")
      .filter({ hasText: "Compact summary:" })
      .first();
    await expect(compactTableMessage).toBeVisible();
    await expect(compactTableMessage).not.toHaveClass(/transcript-message--table/);
    await expect(compactTableMessage).not.toHaveClass(/transcript-message--table-wide/);
    await expect(compactTableMessage.locator("table")).toContainText("Billing");

    const oversizedTableScroll = transcript
      .locator(".transcript-message--table-wide")
      .filter({ hasText: "north-america-invoice-pacing-window-retry-suppressed-001" })
      .locator(".thread-markdown__table-scroll")
      .first();
    await expect(oversizedTableScroll).toBeVisible();
    const oversizedDimensions = await oversizedTableScroll.evaluate((node) => {
      const headers = Array.from(node.querySelectorAll("thead th")).map((header) =>
        header.getBoundingClientRect()
      );

      return {
        clientWidth: node.clientWidth,
        scrollWidth: node.scrollWidth,
        tableWidth: node.querySelector("table")?.getBoundingClientRect().width ?? 0,
        metricWidth: headers[0]?.width ?? 0,
        northAmericaWidth: headers[1]?.width ?? 0,
        metricRight: headers[0]?.right ?? 0,
        northAmericaLeft: headers[1]?.left ?? 0,
        northAmericaRight: headers[1]?.right ?? 0,
        europeLeft: headers[2]?.left ?? 0,
      };
    });
    expect(oversizedDimensions.scrollWidth).toBeGreaterThan(
      oversizedDimensions.clientWidth + 120
    );
    expect(oversizedDimensions.tableWidth).toBeGreaterThan(
      oversizedDimensions.clientWidth + 120
    );
    expect(oversizedDimensions.metricWidth).toBeGreaterThan(120);
    expect(oversizedDimensions.northAmericaWidth).toBeGreaterThan(140);
    expect(oversizedDimensions.metricRight).toBeLessThanOrEqual(
      oversizedDimensions.northAmericaLeft + 1
    );
    expect(oversizedDimensions.northAmericaRight).toBeLessThanOrEqual(
      oversizedDimensions.europeLeft + 1
    );

    const harnessProseMessage = transcript
      .locator(".transcript-message--assistant")
      .filter({ hasText: "Research is complete" })
      .first();
    const harnessTableMessage = transcript
      .locator(".transcript-message--table-wide")
      .filter({ hasText: "Quick matrix" })
      .first();
    await expect(harnessProseMessage).toBeVisible();
    await expect(harnessProseMessage).not.toContainText("Quick matrix");
    await expect(harnessTableMessage).toBeVisible();
    await expect(
      harnessTableMessage.getByRole("heading", { level: 2, name: "Quick matrix" })
    ).toBeVisible();
    await expect(harnessTableMessage.locator(".transcript-message__rule")).toBeVisible();
    await expect(harnessTableMessage.locator("table")).toContainText("Grok Build");

    // The split-off table's toolbar Copy copies the table; the heading above
    // it stays with the message's Copy.
    await expect(
      harnessTableMessage.getByRole("button", { name: "Copy table block" }),
    ).toHaveCount(0);
    // The toolbar floats over the heading and ignores the pointer until the
    // table is hovered, as a person reaching for it would.
    await harnessTableMessage.locator(".thread-markdown__table-frame").hover();
    await harnessTableMessage
      .getByRole("button", { name: "Copy table", exact: true })
      .click();
    await expect
      .poll(async () => await app.getClipboardSnapshot())
      .toMatchObject({ text: harnessTableBlock.slice(harnessTableBlock.indexOf("| Harness")) });

    // The message's Copy sits under its last segment, after the split-off
    // table, and still copies the whole message.
    await expect(harnessProseMessage.getByRole("button", { name: "Copy message" })).toHaveCount(0);
    await transcript
      .locator(".transcript-message--assistant")
      .filter({ hasText: "Implementation note" })
      .first()
      .getByRole("button", { name: "Copy message" })
      .click();
    await expect
      .poll(async () => await app.getClipboardSnapshot())
      .toMatchObject({ text: harnessMessage });

    // Sticky headers + auto-pinned bold row-title column + popout table viewer
    const gatewayCard = transcript
      .locator(".transcript-message--table-wide")
      .filter({ hasText: "Gateway Comparison Matrix" })
      .first();
    // The toolbar sits above the table, so it lives in the frame, not the wrap.
    const gatewayFrame = gatewayCard.locator(".thread-markdown__table-frame");
    await expect(gatewayCard).toBeVisible();
    await expect(gatewayCard.locator("table.thread-markdown__table")).toHaveAttribute(
      "data-pin-first-col",
      "auto",
    );

    // Scroll the transcript so the table header moves 160px above the viewport top
    // while rows remain visible, and scroll horizontally right to exercise column 0 pinning.
    const stickyMetrics = await app.window.evaluate(async () => {
      const scroller = document.querySelector<HTMLElement>(".transcript-list__items");
      const wrap = Array.from(document.querySelectorAll<HTMLElement>(".transcript-message--table-wide"))
        .find((el) => el.textContent?.includes("Gateway Comparison Matrix"))
        ?.querySelector<HTMLElement>(".thread-markdown__table-wrap");
      const tableScroll = wrap?.querySelector<HTMLElement>(".thread-markdown__table-scroll");
      const table = tableScroll?.querySelector<HTMLTableElement>("table");
      if (!scroller || !wrap || !tableScroll || !table) {
        return null;
      }

      const scrollerRect = scroller.getBoundingClientRect();
      const tableRectBefore = table.getBoundingClientRect();
      scroller.scrollTop += tableRectBefore.top - scrollerRect.top + 160;
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));

      const maxScrollLeft = Math.max(0, tableScroll.scrollWidth - tableScroll.clientWidth);
      if (maxScrollLeft > 40) {
        tableScroll.scrollLeft = Math.min(260, maxScrollLeft);
        tableScroll.dispatchEvent(new Event("scroll"));
      }
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));

      const firstTh = table.querySelector<HTMLElement>("thead th:first-child");
      const secondTh = table.querySelector<HTMLElement>("thead th:nth-child(2)");
      const scrollerTopNow = scroller.getBoundingClientRect().top;
      const scrollLeftEdge = tableScroll.getBoundingClientRect().left;
      const firstThRect = firstTh?.getBoundingClientRect();
      const secondThRect = secondTh?.getBoundingClientRect();

      return {
        stickyActive: wrap.getAttribute("data-sticky-header"),
        stickyY: wrap.style.getPropertyValue("--table-sticky-y"),
        pinnedActive: wrap.getAttribute("data-pinned-col-active"),
        pinnedScrolled: wrap.getAttribute("data-pinned-col-scrolled"),
        canScrollX: maxScrollLeft > 40,
        firstThTopDelta: firstThRect ? Math.abs(firstThRect.top - scrollerTopNow) : 999,
        firstThLeftDelta: firstThRect ? Math.abs(firstThRect.left - scrollLeftEdge) : 999,
        secondThTopDelta: secondThRect ? Math.abs(secondThRect.top - scrollerTopNow) : 999,
      };
    });

    expect(stickyMetrics).not.toBeNull();
    expect(stickyMetrics?.stickyActive).toBe("true");
    expect(stickyMetrics?.firstThTopDelta).toBeLessThan(8);
    expect(stickyMetrics?.secondThTopDelta).toBeLessThan(8);
    if (stickyMetrics?.canScrollX) {
      expect(stickyMetrics.pinnedActive).toBe("true");
      expect(stickyMetrics.pinnedScrolled).toBe("true");
      expect(stickyMetrics.firstThLeftDelta).toBeLessThan(6);
    }

    // A table after a heading reserves no toolbar row: the shown toolbar
    // floats above the table's top edge, never over its header row.
    await gatewayFrame.hover();
    await expect(gatewayFrame.locator(".thread-markdown__table-actions")).toHaveCSS("opacity", "1");
    const toolbarGeometry = await gatewayFrame.evaluate((frame) => {
      const actions = frame.querySelector(".thread-markdown__table-actions");
      const wrap = frame.querySelector(".thread-markdown__table-wrap");
      if (!actions || !wrap) {
        return null;
      }

      return {
        actionsBottom: actions.getBoundingClientRect().bottom,
        frameTop: frame.getBoundingClientRect().top,
        wrapTop: wrap.getBoundingClientRect().top,
      };
    });
    expect(toolbarGeometry).not.toBeNull();
    expect(Math.abs((toolbarGeometry?.wrapTop ?? 0) - (toolbarGeometry?.frameTop ?? 999))).toBeLessThan(1);
    expect(toolbarGeometry?.actionsBottom).toBeLessThanOrEqual((toolbarGeometry?.wrapTop ?? 0) + 1);

    // Open the popout table document viewer modal, filter rows, and close with Escape.
    await gatewayFrame.getByRole("button", { name: "Open table viewer" }).click();
    const viewerDialog = app.window.getByRole("dialog", {
      name: "Table viewer: Gateway Comparison Matrix",
    });
    await expect(viewerDialog).toBeVisible();
    await expect(viewerDialog.getByText("5 cols · 12 rows")).toBeVisible();

    await viewerDialog
      .getByRole("textbox", { name: "Filter table rows" })
      .fill("keychain");
    await expect(viewerDialog.getByText("5 cols · 1 / 12 rows")).toBeVisible();

    await app.window.keyboard.press("Escape");
    await expect(viewerDialog).toBeHidden();
  } finally {
    await app.close();
  }
});
