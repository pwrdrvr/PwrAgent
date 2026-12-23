import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ImageLightbox } from "../ImageLightbox";
import { TranscriptImageGrid } from "../TranscriptImageTile";
import { clearTranscriptImageMetadataCache } from "../transcript-image-layout";

const ORIGINAL = `pwragent-image://federation/owner_one/${encodeURIComponent("pwragent-image://file/shot.png")}`;
const PREVIEW = `${ORIGINAL}?preview=1`;

afterEach(() => {
  cleanup();
  clearTranscriptImageMetadataCache();
  vi.unstubAllGlobals();
});

function finishLoading(image: HTMLElement, naturalWidth: number, naturalHeight: number): void {
  Object.defineProperties(image, {
    naturalWidth: { configurable: true, value: naturalWidth },
    naturalHeight: { configurable: true, value: naturalHeight },
  });
  fireEvent.load(image);
}

it("loads a peer's inline image as a preview and keeps the frame when it arrives", () => {
  const onOpenImage = vi.fn();
  const image = { type: "image" as const, url: ORIGINAL, alt: "Shot", width: 3000, height: 2000 };
  render(<TranscriptImageGrid align="start" images={[image]} onOpenImage={onOpenImage} />);
  const element = screen.getByAltText("Shot");
  expect(element).toHaveAttribute("src", PREVIEW);
  const button = screen.getByRole("button");
  const frame = button.getAttribute("style");
  finishLoading(element, 840, 560);
  expect(button).toHaveAttribute("data-image-state", "loaded");
  expect(button.getAttribute("style")).toBe(frame);
  fireEvent.click(button);
  expect(onOpenImage).toHaveBeenCalledWith(image);
});

/** Loads the frame, then opens the lightbox with the original still on its way. */
function openWhileOriginalLoads() {
  type PendingImage = { src: string; onload: (() => void) | null; onerror: (() => void) | null };
  const pending: PendingImage[] = [];
  vi.stubGlobal("Image", class {
    src = "";
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    constructor() { pending.push(this); }
  });
  const inline = render(
    <TranscriptImageGrid
      align="start"
      images={[{ type: "image", url: ORIGINAL, alt: "Shot", width: 3000, height: 2000 }]}
    />,
  );
  finishLoading(screen.getByAltText("Shot"), 840, 560);
  inline.unmount();
  render(<ImageLightbox src={ORIGINAL} alt="Shot" onClose={() => undefined} />);
  expect(screen.getByAltText("Shot")).toHaveAttribute("src", PREVIEW);
  const original = pending.find((image) => image.src === ORIGINAL);
  expect(original).toBeDefined();
  return original!;
}

it("opens the lightbox on the preview at full size, then swaps in the original", () => {
  const original = openWhileOriginalLoads();
  act(() => original.onload?.());
  expect(screen.getByAltText("Shot")).toHaveAttribute("src", ORIGINAL);
});

it("keeps the preview on screen when the peer cannot send the original", () => {
  const original = openWhileOriginalLoads();
  act(() => original.onerror?.());
  expect(screen.getByAltText("Shot")).toHaveAttribute("src", PREVIEW);
});

it("opens the original directly when the preview's full size is unknown", () => {
  render(<ImageLightbox src={ORIGINAL} alt="Shot" onClose={() => undefined} />);
  expect(screen.getByAltText("Shot")).toHaveAttribute("src", ORIGINAL);
});
