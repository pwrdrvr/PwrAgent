import "@testing-library/jest-dom/vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { AppServerThreadFileDiffRef } from "@pwragent/shared/contracts/normalized-app-server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getCachedSyntaxHighlight } from "../syntax-highlight";
import { readTranscriptDiff } from "../transcript-diff-reads";
import { TranscriptDisclosures } from "../transcript-disclosure-state";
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

  it("restores the chosen mode per detail when a row remounts", () => {
    const remembered = new Set<string>();
    const row = (id: string) => (
      <TranscriptDisclosures.Provider value={remembered}>
        <TranscriptDiff key={id} detail={{ ...DETAIL, id, path: "example.txt" }} />
      </TranscriptDisclosures.Provider>
    );
    const view = render(row("first"));
    const split = () => screen.getByRole("button", { name: "Split" });
    fireEvent.click(split());
    view.rerender(row("second"));
    expect(split()).toHaveAttribute("aria-pressed", "false");
    view.rerender(row("first"));
    expect(split()).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(screen.getByRole("button", { name: "Unified" }));
    view.rerender(row("second"));
    view.rerender(row("first"));
    expect(split()).toHaveAttribute("aria-pressed", "false");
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

  it("retries an evicted replay patch and then shares the repopulated payload", async () => {
    const ref: AppServerThreadFileDiffRef = { source: "thread", backend: "codex", key: "hash", threadId: "t", entryId: "e", detailId: "d" };
    const reader = vi.fn().mockResolvedValueOnce({ omittedReason: "Evicted" }).mockResolvedValue({ diff: "+restored" });
    expect(await readTranscriptDiff(reader, ref)).toEqual({ omittedReason: "Evicted" });
    for (let i = 0; i < 2; i++) expect(await readTranscriptDiff(reader, { ...ref })).toEqual({ diff: "+restored" });
    expect(reader).toHaveBeenCalledTimes(2);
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

  it("uses old-side syntax tokens for split-diff left context lines and skips unused old-side work in unified additions-only diffs", async () => {
    const commentDiff = [
      "--- a/src/multiline-ctx.ts",
      "+++ b/src/multiline-ctx.ts",
      "@@ -1,3 +1,4 @@",
      " const beforeComment = 1;",
      "+/* open multiline comment",
      " const insideAfterAdd = 2;",
      " const stillInside = 3;",
    ].join("\n");

    const { container } = render(
      <TranscriptDiff
        detail={{
          id: "detail-multiline",
          kind: "write",
          label: "Update multiline-ctx.ts",
          path: "/repo/src/multiline-ctx.ts",
          fileDiff: {
            kind: "update",
            additions: 1,
            removals: 0,
            diff: commentDiff,
          },
        }}
      />,
    );

    const oldSideOnly = [
      "const beforeComment = 1;",
      "const insideAfterAdd = 2;",
      "const stillInside = 3;",
    ].join("\n");
    const newSideOnly = [
      "const beforeComment = 1;",
      "/* open multiline comment",
      "const insideAfterAdd = 2;",
      "const stillInside = 3;",
    ].join("\n");

    // Unified mode on an additions-only diff highlights newCode and skips oldCode.
    await waitFor(() => {
      expect(getCachedSyntaxHighlight(newSideOnly, "typescript")).toBeDefined();
    });
    expect(getCachedSyntaxHighlight(oldSideOnly, "typescript")).toBeUndefined();

    // Switching to Split mode highlights oldCode so left-pane context lines use
    // old-side tokens (keyword, not comment) while right-pane context lines are commented.
    fireEvent.click(screen.getByRole("button", { name: "Split" }));

    await waitFor(() => {
      expect(getCachedSyntaxHighlight(oldSideOnly, "typescript")).toBeDefined();
      const splitRows = Array.from(container.querySelectorAll(".transcript-diff__split-row"));
      const targetRow = splitRows.find((row) =>
        row.textContent?.includes("const insideAfterAdd = 2;"),
      );
      expect(targetRow).toBeDefined();
      const [leftCell, rightCell] = Array.from(
        targetRow!.querySelectorAll(".transcript-diff__split-cell"),
      );
      const leftSpan = leftCell!.querySelector<HTMLSpanElement>(".transcript-diff__text span[style]");
      const rightSpan = rightCell!.querySelector<HTMLSpanElement>(".transcript-diff__text span[style]");
      expect(leftSpan?.style.color).not.toBe("var(--syntax-token-comment)");
      expect(rightSpan?.style.color).toBe("var(--syntax-token-comment)");
    });
  });

  it("resets streaming mount state when a mounted diff switches file languages", async () => {
    const tsDiff = [
      "--- a/src/first-lang.ts",
      "+++ b/src/first-lang.ts",
      "@@ -1,1 +1,2 @@",
      " const firstLangMarker = 1;",
      "+const firstLangAdded = 2;",
    ].join("\n");
    const pyDiff = [
      "--- a/scripts/second-lang.py",
      "+++ b/scripts/second-lang.py",
      "@@ -1,1 +1,2 @@",
      " def second_lang_marker():",
      "+    return 'switched-language-cached'",
    ].join("\n");
    const expectedPyNewCode = "def second_lang_marker():\n    return 'switched-language-cached'";

    const { rerender } = render(
      <TranscriptDiff
        detail={{
          id: "detail-switch",
          kind: "write",
          label: "Update first-lang.ts",
          path: "/repo/src/first-lang.ts",
          fileDiff: {
            kind: "update",
            additions: 1,
            removals: 0,
            diff: tsDiff,
          },
        }}
      />,
    );

    await waitFor(() => {
      expect(
        getCachedSyntaxHighlight("const firstLangMarker = 1;\nconst firstLangAdded = 2;", "typescript"),
      ).toBeDefined();
    });

    rerender(
      <TranscriptDiff
        detail={{
          id: "detail-switch",
          kind: "write",
          label: "Update second-lang.py",
          path: "/repo/scripts/second-lang.py",
          fileDiff: {
            kind: "update",
            additions: 1,
            removals: 0,
            diff: pyDiff,
          },
        }}
      />,
    );

    await waitFor(() => {
      expect(getCachedSyntaxHighlight(expectedPyNewCode, "python")).toBeDefined();
    });
  });
});

it("shares each hovered edit chunk with the expanded diff and rereads a revised live ref", async () => {
  const { EditedFileRow } = await import("../EditedFileGroupList");
  const { act, cleanup } = await import("@testing-library/react");
  const read = vi.fn(async () => ({ diff: "@@ -1 +1 @@\n-first\n+changed" }));
  (window as Window & { pwragent?: unknown }).pwragent = { getThreadFileDiff: read };
  vi.useFakeTimers();
  try {
    const live: AppServerThreadFileDiffRef = { source: "live", key: "a", entryId: "a", threadId: "thread", detailId: "d" };
    const replay = { ...live, source: "thread" as const, key: "b" };
    const detail = { ...DETAIL, fileDiff: { ...DETAIL.fileDiff, diff: "", diffRefs: [live, replay] } };
    const view = render(<EditedFileRow detail={detail} />);
    const toggle = view.container.querySelector("button")!;
    fireEvent.pointerEnter(toggle);
    await act(() => vi.advanceTimersByTimeAsync(80));
    expect(read.mock.calls).toEqual([[{ ref: live }], [{ ref: replay }]]);
    await act(async () => fireEvent.click(toggle));
    expect(screen.getByRole("table")).toBeVisible();
    expect(read).toHaveBeenCalledTimes(2);
    read.mockResolvedValue({ diff: "@@ -1 +1 @@\n-first\n+revised" });
    await act(async () => view.rerender(<EditedFileRow detail={{
      ...detail, fileDiff: { ...detail.fileDiff, diffRefs: [{ ...live }, replay] },
    }} />));
    expect(screen.getByText("revised")).toBeVisible();
    expect(read).toHaveBeenCalledTimes(3);
  } finally {
    cleanup();
    vi.useRealTimers();
    delete (window as Window & { pwragent?: unknown }).pwragent;
  }
});
