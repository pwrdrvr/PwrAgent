import "@testing-library/jest-dom/vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  clearTranscriptPdfCoverCache,
  TranscriptFileAttachment,
} from "../TranscriptFileAttachment";
import { TranscriptMessage } from "../TranscriptMessage";
import { scopeDesktopApiToFederationTarget } from "../../../lib/federation-desktop-api";
import { messageContentFromUserItem } from "../../../lib/useThreadSessionState";

const retainedPdf = "/profiles/test/state/thread-assets/claude/t1/abc/Resume.pdf";
const pdfPart = {
  type: "file" as const,
  name: "Resume.pdf",
  mimeType: "application/pdf",
  sizeBytes: 270 * 1024,
  path: retainedPdf,
};
const cover = { dataUrl: "data:image/png;base64,AQID", width: 371, height: 480, pageCount: 3 };

afterEach(() => {
  clearTranscriptPdfCoverCache();
});

describe("TranscriptFileAttachment", () => {
  it("labels file-ID-only audio without a playback request on a remote transcript", () => {
    const readTranscriptAudio = vi.fn();
    const content = messageContentFromUserItem({ type: "userMessage", content: [{ type: "audio", fileId: "file-clip" }] });
    render(<TranscriptMessage parentThreadId="audio-thread" message={{ id: "audio-1", type: "message", role: "user", ...content }}
      desktopApi={scopeDesktopApiToFederationTarget({ readTranscriptAudio }, { scope: "remote", instanceId: "owner" })}
      skills={[]} />);
    expect(screen.getByText("Playback unavailable · File ID file-clip")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Play audio" })).toBeNull();
    expect(readTranscriptAudio).not.toHaveBeenCalled();
  });

  it("reads an owner-local clip on play and shows an unavailable state for an older owner", async () => {
    const target = { scope: "remote" as const, instanceId: "owner" };
    const readTranscriptAudio = vi.fn().mockRejectedValue(new Error("method_not_found"));
    render(<TranscriptFileAttachment desktopApi={scopeDesktopApiToFederationTarget({ readTranscriptAudio }, target)}
      filePart={{ type: "file", name: "clip.wav", path: "/owner/clip.wav", audio: {} }} />);
    expect(readTranscriptAudio).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Play audio" }));
    expect(readTranscriptAudio).toHaveBeenCalledExactlyOnceWith({ path: "/owner/clip.wav", federationTarget: target });
    expect(await screen.findByText("Playback unavailable")).toBeInTheDocument();
  });

  it("plays inline audio on demand and handles a decoder failure", async () => {
    const url = "data:audio/wav;base64,UklGRg==";
    const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockRejectedValue(new Error("Invalid clip"));
    try {
      const { container } = render(<TranscriptFileAttachment filePart={{ type: "file", name: "Audio attachment", audio: { url } }} />);
      expect(container.querySelector("audio")).not.toHaveAttribute("src");
      fireEvent.click(screen.getByRole("button", { name: "Play audio" }));
      await waitFor(() => expect(play).toHaveBeenCalledOnce());
      expect(container.querySelector("audio")).toHaveAttribute("src", url);
      expect(await screen.findByText("Playback unavailable")).toBeInTheDocument();
    } finally {
      play.mockRestore();
    }
  });

  it("shows a retained PDF's cover and page count, and opens the retained copy", async () => {
    const renderTranscriptPdfCover = vi.fn(async () => cover);
    const openTranscriptPdf = vi.fn(async () => ({ opened: true }));
    const { container } = render(
      <TranscriptFileAttachment
        desktopApi={{ openTranscriptPdf, renderTranscriptPdfCover }}
        filePart={pdfPart}
      />,
    );

    expect(await screen.findByText("PDF · 3 pages · 270 KB")).toBeInTheDocument();
    expect(container.querySelector("img")).toHaveAttribute("src", cover.dataUrl);
    expect(screen.getByText("Resume.pdf")).toHaveAttribute("data-tooltip", "Resume.pdf");
    expect(renderTranscriptPdfCover).toHaveBeenCalledWith({ path: retainedPdf });

    fireEvent.click(screen.getByRole("button", { name: "Open Resume.pdf" }));
    expect(openTranscriptPdf).toHaveBeenCalledWith({ path: retainedPdf });
  });

  it("opens a retained PDF in the thread's Files window when the owner can read it", async () => {
    const renderTranscriptPdfCover = vi.fn(async () => cover);
    const openTranscriptPdf = vi.fn(async () => ({ opened: true }));
    const openMarkdownFileViewer = vi.fn(async () => ({ opened: true as const }));
    const readTranscriptPdf = vi.fn(async () => ({ data: new Uint8Array() }));
    const fileViewerContext = { key: "claude:t1", title: "Files - Resume review" };
    render(
      <TranscriptFileAttachment
        desktopApi={{
          openMarkdownFileViewer,
          openTranscriptPdf,
          readTranscriptPdf,
          renderTranscriptPdfCover,
        }}
        filePart={pdfPart}
        fileViewerContext={fileViewerContext}
      />,
    );
    // Not clickable until the cover proves the copy is local.
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
    await screen.findByText("PDF · 3 pages · 270 KB");

    const card = screen.getByRole("button", { name: "Open Resume.pdf" });
    // One control: the card is the only button, with nothing nested in it.
    expect(screen.getAllByRole("button")).toEqual([card]);
    fireEvent.click(card);

    expect(openMarkdownFileViewer).toHaveBeenCalledWith({
      context: fileViewerContext,
      file: { path: retainedPdf, label: "Resume.pdf", viewerKind: "pdf" },
    });
    expect(openTranscriptPdf).not.toHaveBeenCalled();
    // The viewer reads the bytes itself; the card only names the file.
    expect(readTranscriptPdf).not.toHaveBeenCalled();
  });

  it("opens the default app when the Files window cannot read the PDF", async () => {
    const renderTranscriptPdfCover = vi.fn(async () => cover);
    const openTranscriptPdf = vi.fn(async () => ({ opened: true }));
    const openMarkdownFileViewer = vi.fn(async () => ({ opened: true as const }));
    render(
      <TranscriptFileAttachment
        desktopApi={{ openMarkdownFileViewer, openTranscriptPdf, renderTranscriptPdfCover }}
        filePart={pdfPart}
      />,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Open Resume.pdf" }));
    expect(openTranscriptPdf).toHaveBeenCalledWith({ path: retainedPdf });
    expect(openMarkdownFileViewer).not.toHaveBeenCalled();
  });

  it("keeps a PDF static when neither the Files window reader nor default-app open is available", async () => {
    const renderTranscriptPdfCover = vi.fn(async () => cover);
    const openMarkdownFileViewer = vi.fn(async () => ({ opened: true as const }));
    render(
      <TranscriptFileAttachment
        desktopApi={{ openMarkdownFileViewer, renderTranscriptPdfCover }}
        filePart={pdfPart}
      />,
    );
    expect(await screen.findByText("PDF · 3 pages · 270 KB")).toBeInTheDocument();
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
    expect(openMarkdownFileViewer).not.toHaveBeenCalled();
  });

  it("opens a peer thread's PDF in the Files window routed to its owner", async () => {
    const remoteTarget = { scope: "remote" as const, instanceId: "owner-mac" };
    const renderTranscriptPdfCover = vi.fn(async () => cover);
    const readTranscriptPdf = vi.fn(async () => ({ data: new Uint8Array([37, 80, 68, 70, 45]) }));
    const openTranscriptPdf = vi.fn(async () => ({ opened: true }));
    const openMarkdownFileViewer = vi.fn(async () => ({ opened: true as const }));
    const scopedApi = scopeDesktopApiToFederationTarget(
      {
        openMarkdownFileViewer,
        openTranscriptPdf,
        readTranscriptPdf,
        renderTranscriptPdfCover,
      },
      remoteTarget,
    );
    const fileViewerContext = { key: "claude:t1", title: "Files - Peer thread" };
    render(
      <TranscriptFileAttachment
        desktopApi={scopedApi}
        filePart={pdfPart}
        fileViewerContext={fileViewerContext}
      />,
    );

    const card = await screen.findByRole("button", { name: "Open Resume.pdf" });
    expect(renderTranscriptPdfCover).toHaveBeenCalledWith({
      path: retainedPdf,
      federationTarget: remoteTarget,
    });
    fireEvent.click(card);
    expect(openMarkdownFileViewer).toHaveBeenCalledWith({
      context: {
        ...fileViewerContext,
        key: "remote:owner-mac:claude:t1",
        federationTarget: remoteTarget,
      },
      file: { path: retainedPdf, label: "Resume.pdf", viewerKind: "pdf" },
    });
    expect(openTranscriptPdf).not.toHaveBeenCalled();
  });

  it("isolates cached PDF covers per owning instance when two owners share a retained path", async () => {
    // Pinned MBT counterexample: a path-only cover cache served peer-a's cover
    // for peer-b (and made peer-b clickable) when both retained the same path.
    const coverA = { dataUrl: "data:image/png;base64,AAA", width: 300, height: 400, pageCount: 3 };
    const coverB = { dataUrl: "data:image/png;base64,BBB", width: 300, height: 400, pageCount: 9 };
    const renderTranscriptPdfCover = vi.fn(
      async (req: { path: string; federationTarget?: { scope: string; instanceId?: string } }) => {
        if (req.federationTarget?.scope === "remote" && req.federationTarget.instanceId === "peer-a") {
          return coverA;
        }
        if (req.federationTarget?.scope === "remote" && req.federationTarget.instanceId === "peer-b") {
          return coverB;
        }
        throw new Error("not retained locally");
      },
    );
    const apiA = scopeDesktopApiToFederationTarget(
      { renderTranscriptPdfCover },
      { scope: "remote", instanceId: "peer-a" },
    );
    const apiB = scopeDesktopApiToFederationTarget(
      { renderTranscriptPdfCover },
      { scope: "remote", instanceId: "peer-b" },
    );

    const first = render(<TranscriptFileAttachment desktopApi={apiA} filePart={pdfPart} />);
    expect(await screen.findByText("PDF · 3 pages · 270 KB")).toBeInTheDocument();
    first.unmount();

    const second = render(<TranscriptFileAttachment desktopApi={apiB} filePart={pdfPart} />);
    expect(await screen.findByText("PDF · 9 pages · 270 KB")).toBeInTheDocument();
    second.unmount();

    // Local instance with the same path must not inherit either peer's cover.
    render(<TranscriptFileAttachment desktopApi={{ renderTranscriptPdfCover }} filePart={pdfPart} />);
    expect(await screen.findByText("application/pdf | 270 KB")).toBeInTheDocument();
    expect(renderTranscriptPdfCover).toHaveBeenCalledTimes(3);
  });

  it("does not offer to open a PDF before its cover proves the copy is local", () => {
    const renderTranscriptPdfCover = vi.fn(() => new Promise<typeof cover>(() => undefined));
    const openTranscriptPdf = vi.fn(async () => ({ opened: true }));
    render(
      <TranscriptFileAttachment
        desktopApi={{ openTranscriptPdf, renderTranscriptPdfCover }}
        filePart={pdfPart}
      />,
    );

    expect(screen.getByText("Resume.pdf")).toBeInTheDocument();
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });

  it("draws a cached cover on the first render after a remount, without asking main again", async () => {
    const renderTranscriptPdfCover = vi.fn(async () => cover);
    const first = render(
      <TranscriptFileAttachment desktopApi={{ renderTranscriptPdfCover }} filePart={pdfPart} />,
    );
    await screen.findByText("PDF · 3 pages · 270 KB");
    first.unmount();

    const second = render(
      <TranscriptFileAttachment desktopApi={{ renderTranscriptPdfCover }} filePart={pdfPart} />,
    );
    expect(second.container.querySelector("img")).toHaveAttribute("src", cover.dataUrl);
    expect(renderTranscriptPdfCover).toHaveBeenCalledTimes(1);
  });

  it("falls back to a static chip on failure, and asks again on the next mount", async () => {
    const renderTranscriptPdfCover = vi.fn()
      .mockRejectedValueOnce(new Error("busy"))
      .mockResolvedValueOnce(cover);
    const first = render(
      <TranscriptFileAttachment desktopApi={{ renderTranscriptPdfCover }} filePart={pdfPart} />,
    );
    expect(await screen.findByText("application/pdf | 270 KB")).toBeInTheDocument();
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
    first.unmount();

    render(<TranscriptFileAttachment desktopApi={{ renderTranscriptPdfCover }} filePart={pdfPart} />);
    expect(await screen.findByText("PDF · 3 pages · 270 KB")).toBeInTheDocument();
    expect(renderTranscriptPdfCover).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["a file sent before paths were retained", { type: "file" as const, name: "notes.pdf" }],
    ["a retained file that is not a PDF", {
      type: "file" as const,
      name: "deploy.command",
      mimeType: "text/plain",
      path: "/profiles/test/state/thread-assets/claude/t1/def/deploy.command",
    }],
  ])("keeps a static chip for %s", (_label, filePart) => {
    const renderTranscriptPdfCover = vi.fn(async () => cover);
    const openTranscriptPdf = vi.fn(async () => ({ opened: true }));
    render(
      <TranscriptFileAttachment
        desktopApi={{ openTranscriptPdf, renderTranscriptPdfCover }}
        filePart={filePart}
      />,
    );

    expect(screen.getByText(filePart.name)).toBeInTheDocument();
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
    expect(renderTranscriptPdfCover).not.toHaveBeenCalled();
  });
});

describe("sent files echoed by the backend", () => {
  it("shows an ACP agent's replayed file reference as the file's cover card", async () => {
    const renderTranscriptPdfCover = vi.fn(async () => cover);
    render(
      <TranscriptMessage
        parentThreadId="thread-1"
        skills={[]}
        desktopApi={{ renderTranscriptPdfCover } as never}
        message={{
          type: "message",
          id: "acp-user",
          role: "user",
          text: "Tighten this",
          parts: [{
            type: "text",
            text: `Tighten this\n[Local file reference: Resume.pdf (${retainedPdf}) | Type: application/pdf | Size: 270.0 KB]`,
          }],
        }}
      />,
    );

    expect(await screen.findByText("PDF · 3 pages")).toBeInTheDocument();
    expect(screen.queryByText(/Local file reference/)).not.toBeInTheDocument();
    expect(screen.getByText("Tighten this")).toBeInTheDocument();
    expect(renderTranscriptPdfCover).toHaveBeenCalledWith({ path: retainedPdf });
  });

  it("reads a live Codex echo as the operator's words and the sent file", () => {
    expect(messageContentFromUserItem({
      type: "userMessage",
      content: [
        {
          type: "text",
          text: [
            "Files attached or referenced from PwrAgent are available locally for this turn:",
            `- Resume.pdf: ${retainedPdf} (Type: application/pdf | Size: 270.0 KB)`,
            "PwrAgent provided local path references rather than raw file payloads. Small validated text previews may appear above; use local tools to inspect files as needed.",
          ].join("\n"),
        },
        { type: "text", text: "Tighten this" },
        { type: "mention", name: "Resume.pdf", path: retainedPdf },
      ],
    })).toEqual({
      text: "Tighten this",
      parts: [
        { type: "text", text: "Tighten this" },
        { type: "file", name: "Resume.pdf", path: retainedPdf, mimeType: "application/pdf" },
      ],
    });
  });
});
