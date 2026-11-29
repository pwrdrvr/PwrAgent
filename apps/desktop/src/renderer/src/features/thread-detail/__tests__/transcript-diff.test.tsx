import "@testing-library/jest-dom/vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { AppServerThreadFileDiffRef } from "@pwragent/shared/contracts/normalized-app-server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TranscriptDiff } from "../TranscriptDiff";

const MULTI_HUNK_DIFF = [
  "--- a/src/example.ts",
  "+++ b/src/example.ts",
  "@@ -1,7 +1,7 @@",
  " import { alpha } from './alpha';",
  "-import { beta } from './beta';",
  "+import { beta } from './beta/index';",
  " const keep = 1;",
  " const keep2 = 2;",
  " const keep3 = 3;",
  " const keep4 = 4;",
  "@@ -18,7 +18,7 @@",
  " function one() {",
  "   return keep;",
  "-  // old comment",
  "+  // refreshed comment",
  " }",
  " ",
  " export function two() {",
  "@@ -34,7 +34,7 @@",
  " export function three() {",
  "   return 'three';",
  "-  const label = 'before';",
  "+  const label = 'after';",
  "   return label;",
  " }",
  " ",
  " export function four() {",
  "@@ -50,7 +50,7 @@",
  " export function five() {",
  "   return 'five';",
  "-  // lint",
  "+  // linted",
  " }",
  " ",
  " export const six = 6;"
].join("\n");

const DETAIL = {
  id: "detail-1",
  kind: "write" as const,
  label: "Update example.ts",
  path: "/repo/src/example.ts",
  fileDiff: {
    kind: "update" as const,
    additions: 4,
    removals: 4,
    diff: MULTI_HUNK_DIFF
  }
};

describe("TranscriptDiff", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    delete (window as Window & { pwragent?: unknown }).pwragent;
  });

  it("renders every hunk and context line in patch order", () => {
    render(<TranscriptDiff detail={DETAIL} />);

    const table = screen.getByRole("table", { name: "Update example.ts diff" });
    const patchRows = MULTI_HUNK_DIFF.split("\n").slice(2);
    expect(within(table).getAllByRole("row").map((row) =>
      row.querySelector("code")?.textContent ?? row.textContent
    )).toEqual(patchRows.map((line) => line.startsWith("@@") ? line : line.slice(1) || " "));
  });

  it("renders omitted large diffs", () => {
    render(
      <TranscriptDiff
        detail={{
          ...DETAIL,
          fileDiff: {
            kind: "delete",
            additions: 0,
            removals: 3,
            diff: "",
            omittedReason: "Large file diff omitted from transcript view (518 KB).",
            originalLength: 530_180
          }
        }}
      />
    );

    expect(
      screen.getByText("Large file diff omitted from transcript view (518 KB).")
    ).toBeInTheDocument();
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
  });

  it("fetches referenced live diff text only when the diff component renders", async () => {
    const getThreadFileDiff = vi.fn(async () => ({ diff: MULTI_HUNK_DIFF }));
    (window as Window & { pwragent?: unknown }).pwragent = {
      getThreadFileDiff
    };
    const diffRef = {
      source: "live" as const,
      key: "live:thread-1:entry-1:detail-1",
      threadId: "thread-1",
      entryId: "entry-1",
      detailId: "detail-1"
    };

    render(
      <TranscriptDiff
        detail={{
          ...DETAIL,
          fileDiff: {
            ...DETAIL.fileDiff,
            diff: "",
            diffRef
          }
        }}
      />
    );

    expect(screen.getByText("Loading diff...")).toBeInTheDocument();
    await screen.findByText(
      (_, element) => element?.tagName === "CODE" && /beta\/index/.test(element.textContent ?? ""),
    );
    expect(
      screen.getByText(
        (_, element) => element?.tagName === "CODE" && element.textContent === "const keep3 = 3;",
      ),
    ).toBeInTheDocument();
    expect(getThreadFileDiff).toHaveBeenCalledWith({ ref: diffRef });
  });

  it("fetches and stacks multiple referenced diff chunks for merged rows", async () => {
    const firstDiff = [
      "@@ -1,1 +1,2 @@",
      " alpha",
      "+beta",
    ].join("\n");
    const secondDiff = [
      "@@ -4,1 +5,2 @@",
      " gamma",
      "+delta",
    ].join("\n");
    const refs: AppServerThreadFileDiffRef[] = [
      {
        source: "thread" as const,
        key: "thread:thread-1:entry-1:detail-1",
        backend: "codex" as const,
        threadId: "thread-1",
        entryId: "entry-1",
        detailId: "detail-1",
      },
      {
        source: "thread" as const,
        key: "thread:thread-1:entry-2:detail-1",
        backend: "codex" as const,
        threadId: "thread-1",
        entryId: "entry-2",
        detailId: "detail-1",
      },
    ];
    const getThreadFileDiff = vi.fn(
      async ({ ref }: { ref: AppServerThreadFileDiffRef }) => ({
      diff: ref.key.endsWith("entry-1:detail-1") ? firstDiff : secondDiff,
    }));
    (window as Window & { pwragent?: unknown }).pwragent = {
      getThreadFileDiff,
    };

    render(
      <TranscriptDiff
        detail={{
          ...DETAIL,
          fileDiff: {
            ...DETAIL.fileDiff,
            diff: "",
            diffRef: refs[1],
            diffRefs: refs,
            additions: 2,
            removals: 0,
          },
        }}
      />
    );

    await screen.findByText("beta");
    expect(screen.getByText("delta")).toBeInTheDocument();
    expect(getThreadFileDiff).toHaveBeenCalledTimes(2);
    expect(getThreadFileDiff).toHaveBeenNthCalledWith(1, { ref: refs[0] });
    expect(getThreadFileDiff).toHaveBeenNthCalledWith(2, { ref: refs[1] });
  });

  it("relativizes the diff header path against directoryPaths while preserving full path title", () => {
    const { container } = render(
      <TranscriptDiff
        detail={DETAIL}
        directoryPaths={["/repo"]}
      />,
    );

    const pathEl = container.querySelector(".transcript-diff__path");
    expect(pathEl).toHaveTextContent("src/example.ts");
    expect(pathEl).toHaveAttribute("title", "/repo/src/example.ts");
  });

  it("supports Unified and Split view modes, intraline marks, and syntax highlighting", async () => {
    const { container } = render(<TranscriptDiff detail={DETAIL} />);

    // Intraline emphasis highlights the changed segments on paired removed/added edits.
    const marks = Array.from(container.querySelectorAll("mark.transcript-diff__intraline")).map(
      (node) => node.textContent,
    );
    expect(marks).toContain("/index");
    expect(marks).toContain("before");
    expect(marks).toContain("after");

    // Syntax highlighting resolves lazily for .ts files using CSS-var tokens.
    await waitFor(() => {
      const styledToken = container.querySelector<HTMLSpanElement>(
        ".transcript-diff__text span[style]",
      );
      expect(styledToken).not.toBeNull();
      expect(styledToken!.style.color).toMatch(/^var\(--syntax-/);
    });

    // Switching to Split view renders paired side-by-side rows.
    const splitButton = screen.getByRole("button", { name: "Split" });
    const unifiedButton = screen.getByRole("button", { name: "Unified" });
    expect(unifiedButton).toHaveAttribute("aria-pressed", "true");
    expect(splitButton).toHaveAttribute("aria-pressed", "false");

    fireEvent.click(splitButton);
    expect(splitButton).toHaveAttribute("aria-pressed", "true");
    expect(unifiedButton).toHaveAttribute("aria-pressed", "false");
    expect(container.querySelectorAll(".transcript-diff__split-row").length).toBeGreaterThan(0);
    expect(container.querySelector(".transcript-diff__split-cell--removed")).not.toBeNull();
    expect(container.querySelector(".transcript-diff__split-cell--added")).not.toBeNull();
  });

  it("hides the Unified/Split mode switch in compact narrow-rail mode", () => {
    render(<TranscriptDiff detail={DETAIL} compact />);
    expect(screen.queryByRole("group", { name: "Diff view mode" })).not.toBeInTheDocument();
  });
});
