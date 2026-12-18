import "@testing-library/jest-dom/vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DesktopApi } from "../../../lib/desktop-api";
import type { PdfRuntime } from "../pdf/pdf-runtime";

type Listener = (payload: never) => void;

/** Stands in for pdf.js's viewer components, which jsdom cannot run. */
function fakePdfRuntime(pageCount = 3) {
  const dispatched: Array<[string, unknown]> = [];
  const viewers: FakeViewer[] = [];
  const destroyed = vi.fn(async () => undefined);

  class FakeEventBus {
    private listeners = new Map<string, Listener[]>();
    on(name: string, listener: Listener) {
      this.listeners.set(name, [...(this.listeners.get(name) ?? []), listener]);
    }
    dispatch(name: string, payload?: unknown) {
      dispatched.push([name, payload]);
      for (const listener of this.listeners.get(name) ?? []) {
        listener(payload as never);
      }
    }
  }

  class FakeViewer {
    currentScaleValue = "";
    increaseScale = vi.fn();
    decreaseScale = vi.fn();
    constructor(readonly options: { eventBus: FakeEventBus; container: HTMLDivElement }) {
      viewers.push(this);
    }
    setDocument() {
      this.options.eventBus.dispatch("pagesinit");
      this.options.eventBus.dispatch("scalechanging", { scale: 1, presetValue: "auto" });
    }
  }

  const getDocument = vi.fn((_params: { data: Uint8Array }) => ({
    promise: Promise.resolve({ numPages: pageCount }),
    destroy: destroyed,
  }));
  const runtime = {
    lib: {
      AnnotationMode: { ENABLE: 1 },
      AnnotationEditorType: { DISABLE: -1 },
      VerbosityLevel: { ERRORS: 0 },
      getDocument,
    },
    viewer: {
      EventBus: FakeEventBus,
      LinkTarget: { BLANK: 2 },
      PDFFindController: class {},
      PDFLinkService: class {
        setViewer() {}
        setDocument() {}
      },
      PDFViewer: FakeViewer,
    },
  } as unknown as PdfRuntime;
  return { destroyed, dispatched, getDocument, runtime, viewers };
}

const fake = vi.hoisted(() => ({ load: undefined as undefined | (() => Promise<unknown>) }));
vi.mock("../pdf/pdf-runtime", () => ({
  loadPdfRuntime: () => fake.load?.() ?? new Promise(() => undefined),
}));

const { PdfFilePreview } = await import("../PdfFilePreview");
const { MarkdownFilesWindow } = await import("../MarkdownFilesWindow");

const retainedPdf = "/profiles/test/state/thread-assets/claude/t1/abc/Resume.pdf";

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class {
    observe() {}
    disconnect() {}
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  fake.load = undefined;
  delete (window as Window & { pwragent?: DesktopApi }).pwragent;
  window.location.hash = "";
});

describe("PdfFilePreview", () => {
  it("loads the retained bytes through the owner and shows every page in one column", async () => {
    const pdf = fakePdfRuntime(3);
    const data = new Uint8Array([37, 80, 68, 70, 45]);
    const readTranscriptPdf = vi.fn(async () => ({ data }));
    render(
      <PdfFilePreview
        desktopApi={{ readTranscriptPdf }}
        label="Resume.pdf"
        loadRuntime={async () => pdf.runtime}
        path={retainedPdf}
      />,
    );

    expect(await screen.findByText("Page 1 of 3")).toBeInTheDocument();
    expect(readTranscriptPdf).toHaveBeenCalledWith({ path: retainedPdf });
    expect(pdf.getDocument).toHaveBeenCalledWith(expect.objectContaining({ data }));
    expect(pdf.viewers).toHaveLength(1);
    expect(pdf.viewers[0]!.currentScaleValue).toBe("auto");
    expect(screen.getByText("100%")).toBeInTheDocument();

    act(() => {
      pdf.viewers[0]!.options.eventBus.dispatch("pagechanging", { pageNumber: 2 });
    });
    expect(screen.getByText("Page 2 of 3")).toBeInTheDocument();
  });

  it("finds as the query changes, and steps through matches with Enter and Shift+Enter", async () => {
    const pdf = fakePdfRuntime();
    render(
      <PdfFilePreview
        desktopApi={{ readTranscriptPdf: async () => ({ data: new Uint8Array() }) }}
        label="Resume.pdf"
        loadRuntime={async () => pdf.runtime}
        path={retainedPdf}
      />,
    );
    const search = await screen.findByRole("textbox", { name: "Find in PDF" });
    await waitFor(() => expect(search).toBeEnabled());

    fireEvent.change(search, { target: { value: "rust" } });
    fireEvent.keyDown(search, { key: "Enter" });
    fireEvent.keyDown(search, { key: "Enter", shiftKey: true });
    const finds = pdf.dispatched.filter(([name]) => name === "find").map(([, payload]) => payload);
    expect(finds).toEqual([
      expect.objectContaining({ query: "rust", type: "", findPrevious: false, highlightAll: true }),
      expect.objectContaining({ query: "rust", type: "again", findPrevious: false }),
      expect.objectContaining({ query: "rust", type: "again", findPrevious: true }),
    ]);

    act(() => {
      pdf.viewers[0]!.options.eventBus.dispatch("updatefindcontrolstate", {
        state: 0,
        matchesCount: { current: 2, total: 5 },
      });
    });
    expect(screen.getByText("2 of 5")).toBeInTheDocument();

    act(() => {
      pdf.viewers[0]!.options.eventBus.dispatch("updatefindcontrolstate", {
        state: 1,
        matchesCount: { current: 0, total: 0 },
      });
    });
    expect(screen.getByText("No matches")).toBeInTheDocument();

    fireEvent.change(search, { target: { value: "" } });
    expect(pdf.dispatched.at(-1)?.[0]).toBe("findbarclose");
  });

  it("zooms in steps and fits the page width", async () => {
    const pdf = fakePdfRuntime();
    render(
      <PdfFilePreview
        desktopApi={{ readTranscriptPdf: async () => ({ data: new Uint8Array() }) }}
        label="Resume.pdf"
        loadRuntime={async () => pdf.runtime}
        path={retainedPdf}
      />,
    );
    await screen.findByText("Page 1 of 3");
    const viewer = pdf.viewers[0]!;

    fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
    fireEvent.click(screen.getByRole("button", { name: "Zoom out" }));
    expect(viewer.increaseScale).toHaveBeenCalledTimes(1);
    expect(viewer.decreaseScale).toHaveBeenCalledTimes(1);

    const fit = screen.getByRole("button", { name: "Fit to width" });
    expect(fit).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(fit);
    expect(viewer.currentScaleValue).toBe("page-width");
    act(() => {
      viewer.options.eventBus.dispatch("scalechanging", { scale: 1.5, presetValue: "page-width" });
    });
    expect(fit).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByText("150%")).toBeInTheDocument();
  });

  it("shows the owner's refusal and destroys nothing it never loaded", async () => {
    const pdf = fakePdfRuntime();
    render(
      <PdfFilePreview
        desktopApi={{
          readTranscriptPdf: async () => {
            throw new Error(
              "Error invoking remote method 'navigation:read-transcript-pdf': "
              + "Error: Only attachments retained with a thread can be previewed.",
            );
          },
        }}
        label="Resume.pdf"
        loadRuntime={async () => pdf.runtime}
        path={retainedPdf}
      />,
    );
    expect(await screen.findByRole("alert")).toHaveTextContent(
      /^Only attachments retained with a thread can be previewed\.$/,
    );
    expect(pdf.getDocument).not.toHaveBeenCalled();
  });

  it("destroys the loading document when the file closes", async () => {
    const pdf = fakePdfRuntime();
    const view = render(
      <PdfFilePreview
        desktopApi={{ readTranscriptPdf: async () => ({ data: new Uint8Array() }) }}
        label="Resume.pdf"
        loadRuntime={async () => pdf.runtime}
        path={retainedPdf}
      />,
    );
    await screen.findByText("Page 1 of 3");
    view.unmount();
    expect(pdf.destroyed).toHaveBeenCalledTimes(1);
  });
});

describe("MarkdownFilesWindow with a PDF", () => {
  function installWindowApi(api: DesktopApi, federationTarget?: { scope: "remote"; instanceId: string }) {
    window.location.hash = "#files/claude%3At1";
    (window as Window & { pwragent?: DesktopApi }).pwragent = {
      onMarkdownFileViewerSnapshotChanged: () => () => undefined,
      readMarkdownFileViewerSnapshot: async () => ({
        snapshot: {
          context: {
            federationTarget,
            thread: { backend: "claude" as const, threadId: "t1" },
            key: "claude:t1",
            title: "Files - Resume review",
          },
          editorApplication: {
            id: "vscode",
            kind: "editor",
            name: "VS Code",
            source: "application",
            appPath: "/Applications/Visual Studio Code.app",
            canOpenWorkspace: true,
          },
          files: [{ path: retainedPdf, label: "Resume.pdf" }],
          selectedPath: retainedPdf,
        },
      }),
      ...api,
    };
  }

  it("selects the PDF type, reads through the owner, and offers the default app", async () => {
    const pdf = fakePdfRuntime(2);
    fake.load = async () => pdf.runtime;
    const readMarkdownFile = vi.fn(async () => ({ path: retainedPdf, content: "" }));
    const readTranscriptPdf = vi.fn(async () => ({ data: new Uint8Array() }));
    const openTranscriptPdf = vi.fn(async () => ({ opened: true }));
    installWindowApi({ openTranscriptPdf, readMarkdownFile, readTranscriptPdf });

    const { container } = render(<MarkdownFilesWindow />);

    expect(await screen.findByRole("heading", { name: "Resume.pdf" })).toBeInTheDocument();
    expect(container.querySelector(".file-viewer-header__kind")).toHaveTextContent("PDF");
    expect(await screen.findByText("Page 1 of 2")).toBeInTheDocument();
    expect(readTranscriptPdf).toHaveBeenCalledWith({ path: retainedPdf });
    // Never through the text read, which refuses PDFs anyway.
    expect(readMarkdownFile).not.toHaveBeenCalled();
    // A PDF opens in its default app, not in the code editor.
    expect(screen.queryByRole("button", { name: /Open file in VS Code/ })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Open in default app: Resume.pdf" }));
    expect(openTranscriptPdf).toHaveBeenCalledWith({ path: retainedPdf });
  });

  it("shows a sent PDF retained without a .pdf name, which the card marks as a PDF", async () => {
    // Model-based search: the card opened an extensionless retained PDF (a
    // Composer-sent "Jeep"), and the window sent it to the text read, which
    // refuses it. The card's kind hint now routes it to the PDF read.
    const pdf = fakePdfRuntime(1);
    fake.load = async () => pdf.runtime;
    const jeep = "/profiles/test/state/thread-assets/claude/t1/abc/Jeep";
    const readMarkdownFile = vi.fn(async () => ({ path: jeep, content: "" }));
    const readTranscriptPdf = vi.fn(async () => ({ data: new Uint8Array() }));
    const openTranscriptPdf = vi.fn(async () => ({ opened: true }));
    window.location.hash = "#files/claude%3At1";
    (window as Window & { pwragent?: DesktopApi }).pwragent = {
      onMarkdownFileViewerSnapshotChanged: () => () => undefined,
      openTranscriptPdf,
      readMarkdownFile,
      readTranscriptPdf,
      readMarkdownFileViewerSnapshot: async () => ({
        snapshot: {
          context: { key: "claude:t1", title: "Files" },
          files: [{ path: jeep, label: "Jeep", viewerKind: "pdf" }],
          selectedPath: jeep,
        },
      }),
    };

    const { container } = render(<MarkdownFilesWindow />);

    expect(await screen.findByText("Page 1 of 1")).toBeInTheDocument();
    expect(readTranscriptPdf).toHaveBeenCalledWith({ path: jeep });
    expect(readMarkdownFile).not.toHaveBeenCalled();
    expect(container.querySelector(".file-viewer-header__kind")).toHaveTextContent("PDF");
    // The default app opens only a file named .pdf, so the window does not offer it.
    expect(screen.queryByRole("button", { name: /Open in default app/ })).not.toBeInTheDocument();
  });

  it("routes a peer's PDF read to its owner in the Files window and hides Open in default app", async () => {
    const pdf = fakePdfRuntime(4);
    fake.load = async () => pdf.runtime;
    const data = new Uint8Array([37, 80, 68, 70, 45]);
    const readTranscriptPdf = vi.fn(async () => ({ data }));
    const openTranscriptPdf = vi.fn(async () => ({ opened: true }));
    const remoteTarget = { scope: "remote" as const, instanceId: "owner" };
    installWindowApi({ openTranscriptPdf, readTranscriptPdf }, remoteTarget);

    render(<MarkdownFilesWindow />);

    expect(await screen.findByText("Page 1 of 4")).toBeInTheDocument();
    expect(readTranscriptPdf).toHaveBeenCalledWith({
      path: retainedPdf,
      federationTarget: remoteTarget,
    });
    expect(pdf.getDocument).toHaveBeenCalledWith(expect.objectContaining({ data }));
    // A peer's path never opens in the viewing machine's default app.
    expect(screen.queryByRole("button", { name: /Open in default app/ })).not.toBeInTheDocument();
    expect(openTranscriptPdf).not.toHaveBeenCalled();
  });

  it("shows an error in the Files window when no PDF reader is available", async () => {
    const pdf = fakePdfRuntime();
    fake.load = async () => pdf.runtime;
    installWindowApi({ readTranscriptPdf: undefined }, { scope: "remote", instanceId: "owner" });

    render(<MarkdownFilesWindow />);

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "This PDF can be shown only on the instance that retained it.",
    );
  });

  it("retries a failed remote PDF when reopened, without re-fetching an already-ready PDF", async () => {
    const pdf = fakePdfRuntime(2);
    fake.load = async () => pdf.runtime;
    const data = new Uint8Array([37, 80, 68, 70, 45]);
    const readTranscriptPdf = vi.fn()
      .mockRejectedValueOnce(new Error("Peer is disconnected."))
      .mockResolvedValueOnce({ data });
    const remoteTarget = { scope: "remote" as const, instanceId: "owner" };
    let notifySnapshot!: (response: { snapshot?: unknown }) => void;
    const makeSnapshot = (openSequence: number) => ({
      context: {
        federationTarget: remoteTarget,
        thread: { backend: "claude" as const, threadId: "t1" },
        key: "claude:t1",
        title: "Files - Resume review",
      },
      files: [{ path: retainedPdf, label: "Resume.pdf", viewerKind: "pdf" as const }],
      selectedPath: retainedPdf,
      openSequence,
    });
    window.location.hash = "#files/claude%3At1";
    (window as Window & { pwragent?: DesktopApi }).pwragent = {
      onMarkdownFileViewerSnapshotChanged: (listener) => {
        notifySnapshot = listener as (response: { snapshot?: unknown }) => void;
        return () => undefined;
      },
      readMarkdownFileViewerSnapshot: async () => ({ snapshot: makeSnapshot(1) }),
      readTranscriptPdf,
    };

    render(<MarkdownFilesWindow />);
    expect(await screen.findByRole("alert")).toHaveTextContent("Peer is disconnected.");
    expect(readTranscriptPdf).toHaveBeenCalledTimes(1);

    // Reopening the card bumps openSequence and retries the failed PDF read.
    act(() => {
      notifySnapshot({ snapshot: makeSnapshot(2) });
    });
    expect(await screen.findByText("Page 1 of 2")).toBeInTheDocument();
    expect(readTranscriptPdf).toHaveBeenCalledTimes(2);

    // Reopening again while ready focuses the window without re-fetching bytes.
    act(() => {
      notifySnapshot({ snapshot: makeSnapshot(3) });
    });
    await waitFor(() => {
      expect(screen.getByText("Page 1 of 2")).toBeInTheDocument();
    });
    expect(readTranscriptPdf).toHaveBeenCalledTimes(2);
  });
});
