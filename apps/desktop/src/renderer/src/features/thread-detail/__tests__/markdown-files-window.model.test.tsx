import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type {
  MarkdownFileViewerSnapshot,
  ReadMarkdownFileRequest,
  ReadMarkdownFileResponse,
  ReadMarkdownFileViewerSnapshotResponse,
} from "@pwragent/shared/contracts/settings";
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import type { DesktopApi } from "../../../lib/desktop-api";
import { MarkdownFilesWindow } from "../MarkdownFilesWindow";

// A model of the Files window against the main process's snapshot rules:
// every open from the app upserts the file, selects it and bumps the open
// sequence; the window may select another listed file on its own; file reads
// resolve in any order.

const PROJECT = "/work/greenhouse";
const PATHS = [`${PROJECT}/docs/plan.md`, `${PROJECT}/notes.md`, `${PROJECT}/docs/brief.md`] as const;
const TITLES = ["Greenhouse sensors", "Greenhouse sensor calibration"] as const;

type Command =
  | { kind: "open"; file: number; title: number }
  | { kind: "select"; row: number }
  | { kind: "resolve"; pick: number };

const command: fc.Arbitrary<Command> = fc.oneof(
  fc.record({
    kind: fc.constant("open" as const),
    file: fc.integer({ min: 0, max: PATHS.length - 1 }),
    title: fc.integer({ min: 0, max: TITLES.length - 1 }),
  }),
  fc.record({ kind: fc.constant("select" as const), row: fc.integer({ min: 0, max: PATHS.length - 1 }) }),
  fc.record({ kind: fc.constant("resolve" as const), pick: fc.nat() }),
);

type PendingRead = { id: number; path: string; resolve: (response: ReadMarkdownFileResponse) => void };

function nameOf(path: string): string {
  return path.split("/").pop()!;
}

/** Mirrors upsertMarkdownFileViewerSnapshot in src/main/shell/markdown-file-viewer-snapshot.ts. */
type MainModel = { snapshot: MarkdownFileViewerSnapshot | undefined };

function mainOpen(model: MainModel, path: string, title: string): MarkdownFileViewerSnapshot {
  const context = {
    key: "codex:thread-1",
    thread: { backend: "codex" as const, threadId: "thread-1" },
    title: `Files - ${title}`,
    threadTitle: title,
    projectPath: PROJECT,
  };
  const current: MarkdownFileViewerSnapshot = model.snapshot ?? { context, files: [], selectedPath: path };
  const file = { path, label: nameOf(path) };
  const files = current.files.some((candidate) => candidate.path === path)
    ? current.files.map((candidate) => candidate.path === path ? file : candidate)
    : [...current.files, file];
  model.snapshot = {
    ...current,
    context,
    files,
    selectedPath: path,
    openSequence: (current.openSequence ?? 0) + 1,
  };
  return model.snapshot;
}

async function replayFilesWindow(commands: Command[]): Promise<void> {
  window.location.hash = "#files/codex%3Athread-1";
  const main: MainModel = { snapshot: undefined };
  mainOpen(main, PATHS[0], TITLES[0]);
  let notify!: (response: ReadMarkdownFileViewerSnapshotResponse) => void;
  const pending: PendingRead[] = [];
  let nextReadId = 0;
  // What the window should show, by the promise: the selected file, the
  // newest read of it, and the latest thread title the app sent.
  let selected: string = PATHS[0];
  let latestTitle: string = TITLES[0];
  let expectedReadId: number | undefined;
  const readOf = new Map<number, string>();

  (window as Window & { pwragent?: DesktopApi }).pwragent = {
    readMarkdownFileViewerSnapshot: async () => ({ snapshot: main.snapshot }),
    onMarkdownFileViewerSnapshotChanged: (listener) => {
      notify = listener;
      return () => undefined;
    },
    readMarkdownFile: (request: ReadMarkdownFileRequest) => new Promise((resolve) => {
      const id = nextReadId++;
      readOf.set(id, request.path);
      expectedReadId = id;
      pending.push({ id, path: request.path, resolve });
    }),
  };

  function check(label: string) {
    const heading = screen.getByRole("heading", { level: 1, name: nameOf(selected) });
    const shown = document.querySelector(".markdown-files-window__markdown h1")?.textContent;
    const shownRead = shown === undefined ? undefined : Number(/#(\d+)$/.exec(shown)?.[1]);
    const breadcrumb = document.querySelector(".activity-titlebar__breadcrumb")?.getAttribute("aria-label");
    expect({
      label,
      heading: heading.textContent,
      // Content shown is never another file's, nor an older read of this one.
      shownPath: shownRead === undefined ? undefined : readOf.get(shownRead),
      shownIsNewest: shownRead === undefined ? undefined : shownRead === expectedReadId,
      breadcrumb,
    }).toEqual({
      label,
      heading: nameOf(selected),
      shownPath: shownRead === undefined ? undefined : selected,
      shownIsNewest: shownRead === undefined ? undefined : true,
      breadcrumb: `greenhouse > ${latestTitle} > Files`,
    });
  }

  try {
    await act(async () => { render(<MarkdownFilesWindow />); });
    await screen.findByRole("heading", { level: 1, name: nameOf(PATHS[0]) });
    check("mounted");
    for (const [step, cmd] of commands.entries()) {
      if (cmd.kind === "open") {
        const path = PATHS[cmd.file];
        latestTitle = TITLES[cmd.title];
        selected = path;
        await act(async () => notify({ snapshot: mainOpen(main, path, latestTitle) }));
      } else if (cmd.kind === "select") {
        const rows = within(screen.getByRole("complementary", { name: "Open files" })).getAllByRole("button");
        const row = rows[cmd.row];
        if (!row) continue;
        const path = main.snapshot!.files[cmd.row]!.path;
        await act(async () => { fireEvent.click(row); });
        selected = path;
      } else {
        if (pending.length === 0) continue;
        const [read] = pending.splice(cmd.pick % pending.length, 1);
        await act(async () => read!.resolve({ path: read!.path, content: `# ${nameOf(read!.path)} #${read!.id}` }));
      }
      check(`${step}: ${JSON.stringify(cmd)}`);
    }
    while (pending.length > 0) {
      const read = pending.shift()!;
      await act(async () => read.resolve({ path: read.path, content: `# ${nameOf(read.path)} #${read.id}` }));
    }
    check("settled");
    expect(document.querySelector(".markdown-files-window__markdown h1")?.textContent)
      .toBe(`${nameOf(selected)} #${expectedReadId}`);
  } finally {
    cleanup();
    delete (window as Window & { pwragent?: DesktopApi }).pwragent;
    window.location.hash = "";
  }
}

afterEach(() => {
  cleanup();
});

describe("Files window model", () => {
  it("agrees with the snapshot model under opens, selections and out-of-order reads", async () => {
    await fc.assert(fc.asyncProperty(
      fc.array(command, { minLength: 1, maxLength: 12, size: "max" }),
      replayFilesWindow,
    ), { numRuns: 5 });
  });
});
