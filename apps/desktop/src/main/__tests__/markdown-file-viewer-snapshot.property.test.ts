import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type {
  MarkdownFileViewerSnapshot,
  OpenMarkdownFileViewerRequest,
} from "@pwragent/shared/contracts/settings";
import { upsertMarkdownFileViewerSnapshot } from "../shell/markdown-file-viewer-snapshot";

// The Files window's state is a fold of the app's opens. Oracle: each path is
// listed once in first-open order with its latest entry, the latest open is
// selected, every open counts, and the context and editor are the latest
// opener's.

const PATHS = ["/work/greenhouse/plan.md", "/work/greenhouse/notes.md", "/work/archive/plan.md"];
const TITLES = ["Greenhouse sensors", "Greenhouse sensor calibration"];
const PROJECTS = ["/work/greenhouse", "/work/greenhouse-v2"];

const editor = {
  id: "vscode",
  kind: "editor" as const,
  name: "VS Code",
  source: "application" as const,
  appPath: "/Applications/Visual Studio Code.app",
  canOpenWorkspace: true,
};

function request(path: number, title: number, project: number, line?: number, withEditor = false): OpenMarkdownFileViewerRequest {
  return {
    context: {
      key: "codex:thread-1",
      thread: { backend: "codex", threadId: "thread-1" },
      title: `Files - ${TITLES[title]}`,
      threadTitle: TITLES[title],
      projectPath: PROJECTS[project],
    },
    file: { path: PATHS[path]!, label: PATHS[path]!.split("/").pop()!, ...(line === undefined ? {} : { line }) },
    ...(withEditor ? { editorApplication: editor } : {}),
  };
}

function fold(requests: OpenMarkdownFileViewerRequest[]): MarkdownFileViewerSnapshot | undefined {
  return requests.reduce<MarkdownFileViewerSnapshot | undefined>(upsertMarkdownFileViewerSnapshot, undefined);
}

function oracle(requests: OpenMarkdownFileViewerRequest[]) {
  const order: string[] = [];
  const latest = new Map<string, OpenMarkdownFileViewerRequest["file"]>();
  for (const { file } of requests) {
    if (!latest.has(file.path)) order.push(file.path);
    latest.set(file.path, file);
  }
  const last = requests.at(-1)!;
  const lastEditor = requests.findLast((open) => open.editorApplication)?.editorApplication;
  return {
    context: last.context,
    files: order.map((path) => latest.get(path)),
    selectedPath: last.file.path,
    openSequence: requests.length,
    editorApplication: lastEditor,
  };
}

const open = fc.tuple(
  fc.integer({ min: 0, max: PATHS.length - 1 }),
  fc.integer({ min: 0, max: TITLES.length - 1 }),
  fc.integer({ min: 0, max: PROJECTS.length - 1 }),
  fc.option(fc.integer({ min: 1, max: 40 }), { nil: undefined }),
  fc.boolean(),
).map(([path, title, project, line, withEditor]) => request(path, title, project, line, withEditor));

describe("Files window snapshot", () => {
  // Caught: the first open's context was kept for the window's whole life, so
  // a renamed thread kept its old breadcrumb and window title.
  it("takes the latest opener's context when the thread is renamed", () => {
    const snapshot = fold([request(0, 0, 0), request(1, 1, 0)]);
    expect(snapshot?.context.threadTitle).toBe(TITLES[1]);
    expect(snapshot?.context.title).toBe(`Files - ${TITLES[1]}`);
  });

  // Caught by the same rule: a project moved to a new path still listed its
  // files relative to the old one.
  it("takes the latest opener's project path", () => {
    expect(fold([request(0, 0, 0), request(0, 0, 1)])?.context.projectPath).toBe(PROJECTS[1]);
  });

  it("agrees with the fold oracle for any sequence of opens", () => {
    fc.assert(fc.property(fc.array(open, { minLength: 1, maxLength: 12 }), (requests) => {
      const snapshot = fold(requests)!;
      expect({
        context: snapshot.context,
        files: snapshot.files,
        selectedPath: snapshot.selectedPath,
        openSequence: snapshot.openSequence,
        editorApplication: snapshot.editorApplication,
      }).toEqual(oracle(requests));
    }), { numRuns: 50 });
  });
});
