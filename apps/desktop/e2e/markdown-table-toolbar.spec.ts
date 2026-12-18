import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, test, type Page } from "./fixtures/electron-test";
import { launchElectronApp } from "./fixtures/electron-app";

/**
 * A table's toolbar (Pin, Copy, Expand) floats above the table, over the end
 * of the block before it, so tables keep the normal block gap. The replies
 * below came from a model-based search over generated Markdown rendered by
 * the real ThreadMarkdown with app.css. Each broke a promise checked in
 * `toolbarReports` on an earlier version of the overlay rule. Every table's
 * first cell names its case. Contrived data only.
 */
const table = (firstCell: string, prefix = "") => [
  "| Case | Status |",
  "| --- | --- |",
  `| ${firstCell} | Ready |`,
].map((line) => `${prefix}${line}`).join("\n");

const replies = [
  // A quote's first child is its Copy button, so a table that opens the
  // quote looked like a table after content. The quote is a scroll box: the
  // floated toolbar was clipped out of sight and could not be clicked.
  table("quote-first", "> "),
  // A rule is shorter than the toolbar, so a toolbar floated over it covered
  // the message header.
  `---\n\n${table("after-rule")}`,
  // The smallest first block: at 12px text size, an h6 plus the block gap is
  // shorter than the 30px toolbar the first overlay used.
  `###### Rollout window\n\n${table("after-small-heading")}`,
  // After prose, after another table, in a list item and in a quote: each
  // of these floats.
  [
    "Rollout summary for the sample service.",
    table("after-prose"),
    table("after-table"),
    `- Regions waiting on review:\n\n${table("in-list-item", "  ")}`,
    `> Quoted from the runbook:\n>\n${table("in-quote-after-text", "> ")}`,
  ].join("\n\n"),
];

type ToolbarReport = { floats: boolean; reservedRow: number; problems: string[] };

/**
 * Hovers each table and checks the promises every toolbar keeps: it shows,
 * each button is the topmost element under its center, it ends at or above
 * the table's top edge, and it never overlaps its own message header, which
 * may sit above the message or float over its corner or under it. A table
 * with content before it (other than the quote's Copy button or a rule)
 * reserves no toolbar row. Reports are keyed by the table's first cell.
 */
async function toolbarReports(page: Page): Promise<Record<string, ToolbarReport>> {
  const frames = page.locator(".transcript-message .thread-markdown__table-frame");
  const reports: Record<string, ToolbarReport> = {};
  for (let index = 0; index < await frames.count(); index++) {
    const frame = frames.nth(index);
    await frame.scrollIntoViewIfNeeded();
    await frame.locator(".thread-markdown__table-wrap").hover({ position: { x: 8, y: 8 } });
    await expect(frame.locator(".thread-markdown__table-actions")).toHaveCSS("opacity", "1");
    const [key, report] = await frame.evaluate((node): [string, ToolbarReport] => {
      const actions = node.querySelector<HTMLElement>(":scope > .thread-markdown__table-actions")!;
      const wrap = node.querySelector<HTMLElement>(":scope > .thread-markdown__table-wrap")!;
      const header = node.closest(".transcript-message")?.querySelector(".transcript-message__header");
      const a = actions.getBoundingClientRect();
      const w = wrap.getBoundingClientRect();
      const problems: string[] = [];
      for (const button of actions.querySelectorAll<HTMLElement>("button")) {
        if (getComputedStyle(button).display === "none") continue;
        const box = button.getBoundingClientRect();
        const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
        if (!button.contains(hit)) {
          problems.push(`${button.getAttribute("aria-label")} is covered by ${hit?.tagName.toLowerCase()}.${[...hit?.classList ?? []].join(".")}`);
        }
      }
      if (a.bottom > w.top + 0.5) problems.push(`toolbar overlaps the table by ${(a.bottom - w.top).toFixed(1)}px`);
      const h = header?.getBoundingClientRect();
      if (h && h.width > 0 && h.height > 0) {
        const overlapX = Math.min(a.right, h.right) - Math.max(a.left, h.left);
        const overlapY = Math.min(a.bottom, h.bottom) - Math.max(a.top, h.top);
        if (overlapX > 0.5 && overlapY > 0.5) {
          problems.push(`toolbar covers the message header by ${overlapY.toFixed(1)}px`);
        }
      }
      let previous = node.previousElementSibling;
      if (previous?.matches(".transcript-copy-button--section")) previous = previous.previousElementSibling;
      const reservedRow = Math.round(w.top - node.getBoundingClientRect().top);
      if (previous && !previous.matches("hr.transcript-message__rule") && reservedRow > 0) {
        problems.push(`reserves a ${reservedRow}px toolbar row after a ${previous.tagName.toLowerCase()}`);
      }
      const firstCell = wrap.querySelector("tbody td")?.textContent?.trim() ?? "";
      return [firstCell, { floats: getComputedStyle(actions).position === "absolute", reservedRow, problems }];
    });
    reports[key] = report;
  }
  await page.mouse.move(0, 0);
  return reports;
}

test("a table toolbar never hides, covers its table, or covers the message header", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pwragent-table-toolbar-"));
  const fixturePath = path.join(root, "replay.fixture.json");
  const threadId = "table-toolbar";
  // A user turn between replies keeps each reply's own header.
  const entries = replies.flatMap((text, index) => [
    { type: "message", id: `user-${index}`, role: "user", text: `Show table set ${index + 1}.`, createdAt: 1_791_600_000_000 + index * 2_000 },
    { type: "message", id: `assistant-${index}`, role: "assistant", text, createdAt: 1_791_600_001_000 + index * 2_000 },
  ]);
  await writeFile(fixturePath, JSON.stringify({
    metadata: { backend: "codex", scenario: "markdown-table-toolbar", threadId },
    steps: [
      { id: "initialize", kind: "response", method: "initialize", result: {
        serverInfo: { name: "Replay Codex", version: "1.0.0" }, methods: ["thread/list", "thread/read", "skills/list"],
      } },
      { id: "threads", kind: "response", method: "thread/list", result: [{
        id: threadId, title: "Table toolbar placement", summary: "Table toolbar placement", source: "codex",
        executionMode: "default", model: "gpt-5.5", reasoningEffort: "high", linkedDirectories: [], updatedAt: 1_791_600_010_000,
      }] },
      { id: "read", kind: "response", method: "thread/read", result: {
        entries, messages: [], threadStatus: "idle", pagination: { supportsPagination: false, hasPreviousPage: false },
      } },
      { id: "skills", kind: "response", method: "skills/list", result: { data: [] } },
    ],
  }));
  const app = await launchElectronApp({ fixturePath, windowSize: { width: 1280, height: 900 } });
  try {
    await app.window.getByRole("button", { name: "Table toolbar placement", exact: true }).click();
    await expect(app.window.locator(".transcript-message .thread-markdown__table-frame")).toHaveCount(7);

    const reports = await toolbarReports(app.window);
    expect(Object.keys(reports).sort()).toEqual([
      "after-prose", "after-rule", "after-small-heading", "after-table", "in-list-item", "in-quote-after-text", "quote-first",
    ]);

    await test.step("a table that opens a quote keeps its row and stays clickable", () => {
      expect(reports["quote-first"]).toEqual({ floats: false, reservedRow: 28, problems: [] });
    });

    await test.step("a table after a rule keeps its row below the message header", () => {
      expect(reports["after-rule"]).toEqual({ floats: false, reservedRow: 28, problems: [] });
    });

    await test.step("tables after prose, in a list item, in a quote and after a table float", () => {
      for (const key of ["after-prose", "in-list-item", "in-quote-after-text", "after-table", "after-small-heading"]) {
        expect({ key, ...reports[key] }).toEqual({ key, floats: true, reservedRow: 0, problems: [] });
      }
    });

    await test.step("at the smallest text size, a toolbar after an h6 stays below the header", async () => {
      await app.window.evaluate(() => document.documentElement.setAttribute("data-transcript-text", "xs"));
      try {
        const small = await toolbarReports(app.window);
        expect({ floats: small["after-small-heading"]?.floats, problems: small["after-small-heading"]?.problems })
          .toEqual({ floats: true, problems: [] });
        expect(Object.values(small).flatMap((report) => report.problems)).toEqual([]);
      } finally {
        await app.window.evaluate(() => document.documentElement.removeAttribute("data-transcript-text"));
      }
    });
  } finally {
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});
