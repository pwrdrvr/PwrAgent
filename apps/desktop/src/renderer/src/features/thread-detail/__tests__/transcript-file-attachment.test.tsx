import "@testing-library/jest-dom/vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  clearTranscriptPdfCoverCache,
  TranscriptFileAttachment,
} from "../TranscriptFileAttachment";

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
  it("shows a retained PDF's cover and page count, and opens the retained copy", async () => {
    const renderTranscriptPdfCover = vi.fn(async () => cover);
    const openPath = vi.fn(async () => ({ opened: true }));
    const { container } = render(
      <TranscriptFileAttachment
        desktopApi={{ openPath, renderTranscriptPdfCover }}
        filePart={pdfPart}
      />,
    );

    expect(await screen.findByText("PDF · 3 pages · 270 KB")).toBeInTheDocument();
    expect(container.querySelector("img")).toHaveAttribute("src", cover.dataUrl);
    expect(renderTranscriptPdfCover).toHaveBeenCalledWith({ path: retainedPdf });

    fireEvent.click(screen.getByRole("button", { name: "Open Resume.pdf" }));
    expect(openPath).toHaveBeenCalledWith({ path: retainedPdf });
  });

  it("renders each retained cover once across remounts", async () => {
    const renderTranscriptPdfCover = vi.fn(async () => cover);
    const first = render(
      <TranscriptFileAttachment desktopApi={{ renderTranscriptPdfCover }} filePart={pdfPart} />,
    );
    await screen.findByText("PDF · 3 pages · 270 KB");
    first.unmount();

    render(<TranscriptFileAttachment desktopApi={{ renderTranscriptPdfCover }} filePart={pdfPart} />);
    await screen.findByText("PDF · 3 pages · 270 KB");
    expect(renderTranscriptPdfCover).toHaveBeenCalledTimes(1);
  });

  it("falls back to the file chip when the owner cannot render the cover", async () => {
    const renderTranscriptPdfCover = vi.fn(async () => {
      throw new Error("Only attachments retained with a thread can be previewed.");
    });
    render(
      <TranscriptFileAttachment desktopApi={{ renderTranscriptPdfCover }} filePart={pdfPart} />,
    );

    expect(await screen.findByText("application/pdf | 270 KB")).toBeInTheDocument();
    expect(screen.queryByRole("img")).not.toBeInTheDocument();
  });

  it("keeps a static chip for a file sent before paths were retained", () => {
    const renderTranscriptPdfCover = vi.fn(async () => cover);
    render(
      <TranscriptFileAttachment
        desktopApi={{ renderTranscriptPdfCover }}
        filePart={{ type: "file", name: "notes.pdf" }}
      />,
    );

    expect(screen.getByText("notes.pdf")).toBeInTheDocument();
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
    expect(renderTranscriptPdfCover).not.toHaveBeenCalled();
  });
});
