import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TranscriptImage } from "../TranscriptImage";
import { TranscriptMessage } from "../TranscriptMessage";
import { ImageLightbox } from "../ImageLightbox";
import {
  TRANSCRIPT_IMAGE_IO_ROOT_MARGIN,
  clearTranscriptImageMetadataCache,
  setCachedTranscriptImageMetadata,
} from "../transcript-image-layout";

afterEach(() => {
  cleanup();
  clearTranscriptImageMetadataCache();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("defers an image URL with 240px rootMargin until it intersects and resets demand for a new source", () => {
  const callbacks: IntersectionObserverCallback[] = [];
  const optionsList: Array<IntersectionObserverInit | undefined> = [];
  const disconnect = vi.fn();
  vi.stubGlobal("IntersectionObserver", class {
    constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
      callbacks.push(callback);
      optionsList.push(options);
    }
    observe = vi.fn();
    disconnect = disconnect;
  });
  const first = "pwragent-image://federation/owner/first";
  const second = "pwragent-image://federation/owner/second";
  const mounted = render(<TranscriptImage src={first} alt="Screenshot" loading="lazy" />);
  const image = mounted.getByRole("img");
  expect(optionsList[0]).toEqual({ rootMargin: TRANSCRIPT_IMAGE_IO_ROOT_MARGIN });
  expect(image.getAttribute("src")).toBeNull();
  const report = (isIntersecting: boolean) => act(() => callbacks.at(-1)!([
    { isIntersecting } as IntersectionObserverEntry,
  ], {} as IntersectionObserver));
  report(false);
  expect(image.getAttribute("src")).toBeNull();
  report(true);
  expect(image.getAttribute("src")).toBe(first);
  mounted.rerender(<TranscriptImage src={second} alt="Screenshot" loading="lazy" />);
  expect(image.getAttribute("src")).toBeNull();
  report(true);
  expect(image.getAttribute("src")).toBe(second);
  mounted.unmount();
  expect(disconnect).toHaveBeenCalled();
});

describe("Option A detached framing, extreme aspect cues, focus origin, and alpha hatch", () => {
  it("renders user images in a detached right-aligned group above the user text bubble and omits bubble for image-only sends", () => {
    const first = "https://example.test/one.png";
    const second = "https://example.test/two.png";
    const { container, rerender } = render(
      <TranscriptMessage
        parentThreadId="thread-1"
        skills={[]}
        message={{
          type: "message",
          id: "user-with-media",
          role: "user",
          text: "Check the sidebar order.",
          parts: [
            { type: "text", text: "Check the sidebar order." },
            { type: "image", url: first, alt: "First capture" },
            { type: "image", url: second, alt: "Second capture" },
          ],
        }}
      />,
    );

    const turnWrapper = container.querySelector(".transcript-user-turn");
    expect(turnWrapper).toBeInTheDocument();
    const mediaGroup = turnWrapper?.querySelector(".transcript-user-turn__media");
    const textBubble = turnWrapper?.querySelector("article.transcript-message--user");
    expect(mediaGroup).toBeInTheDocument();
    expect(textBubble).toBeInTheDocument();
    expect(textBubble).toHaveClass("transcript-message--user-attached-below");
    // Media sits directly above the text bubble in DOM order and not nested inside it.
    expect(textBubble?.contains(mediaGroup!)).toBe(false);
    expect(mediaGroup?.nextElementSibling).toBe(textBubble);

    const grid = mediaGroup?.querySelector(".transcript-message__image-grid");
    expect(grid).toHaveAttribute("data-grid-mode", "grid-2");
    expect(grid).toHaveAttribute("data-grid-align", "end");
    const buttons = mediaGroup!.querySelectorAll("button.transcript-message__image-button");
    expect(buttons).toHaveLength(2);
    expect(buttons[0]).toHaveAttribute("data-seam-bottom", "true");
    expect(buttons[1]).toHaveAttribute("data-seam-bottom", "true");

    // Image-only user message renders no text bubble.
    rerender(
      <TranscriptMessage
        parentThreadId="thread-1"
        skills={[]}
        message={{
          type: "message",
          id: "user-media-only",
          role: "user",
          text: "",
          parts: [{ type: "image", url: first, alt: "Only capture" }],
        }}
      />,
    );

    expect(container.querySelector(".transcript-user-turn")).toBeNull();
    expect(container.querySelector(".transcript-message--user")).toBeNull();
    expect(container.querySelector(".transcript-message--user-media-only")).toBeInTheDocument();
    expect(screen.getByAltText("Only capture")).toBeInTheDocument();
  });

  it("renders extreme-aspect ultra-tall and ultra-wide single images with center-crop and continuation cues", () => {
    const tallSrc = "https://example.test/tall-strip.png";
    const wideSrc = "https://example.test/wide-strip.png";
    setCachedTranscriptImageMetadata(tallSrc, {
      naturalWidth: 100,
      naturalHeight: 9000,
      hasAlpha: false,
    });
    setCachedTranscriptImageMetadata(wideSrc, {
      naturalWidth: 4000,
      naturalHeight: 120,
      hasAlpha: false,
    });

    const { rerender } = render(
      <TranscriptMessage
        parentThreadId="thread-1"
        skills={[]}
        message={{
          type: "message",
          id: "assistant-tall",
          role: "assistant",
          text: "",
          parts: [{ type: "image", url: tallSrc, alt: "Tall capture" }],
        }}
      />,
    );

    const tallButton = screen.getByRole("button", { name: "Expand transcript image 1, 100×9000" });
    expect(tallButton).toHaveAttribute("data-aspect-class", "ultra-tall");
    expect(tallButton).toHaveAttribute("data-image-fit", "cover");
    expect(tallButton).toHaveStyle({ width: "180px", height: "240px" });
    expect(tallButton).not.toHaveAttribute("data-has-alpha");
    expect(tallButton.querySelector('[data-cue-direction="up"]')).toBeInTheDocument();
    expect(tallButton.querySelector('[data-cue-direction="down"]')).toBeInTheDocument();
    expect(tallButton).toHaveTextContent("100×9000");

    rerender(
      <TranscriptMessage
        parentThreadId="thread-1"
        skills={[]}
        message={{
          type: "message",
          id: "assistant-wide",
          role: "assistant",
          text: "",
          parts: [{ type: "image", url: wideSrc, alt: "Wide capture" }],
        }}
      />,
    );

    const wideButton = screen.getByRole("button", { name: "Expand transcript image 1, 4000×120" });
    expect(wideButton).toHaveAttribute("data-aspect-class", "ultra-wide");
    expect(wideButton).toHaveAttribute("data-image-fit", "cover");
    expect(wideButton).toHaveStyle({ width: "380px", height: "240px" });
    expect(wideButton.querySelector('[data-cue-direction="left"]')).toBeInTheDocument();
    expect(wideButton.querySelector('[data-cue-direction="right"]')).toBeInTheDocument();
    expect(wideButton).toHaveTextContent("4000×120");
  });

  it("gates alpha checkerboard strictly on hasAlpha in transcript tiles and ImageLightbox, and tracks pointer vs keyboard focus origin", () => {
    const transparentSrc = "https://example.test/transparent-logo.png";
    const opaqueSrc = "https://example.test/opaque-screenshot.png";
    setCachedTranscriptImageMetadata(transparentSrc, {
      naturalWidth: 256,
      naturalHeight: 256,
      hasAlpha: true,
    });
    setCachedTranscriptImageMetadata(opaqueSrc, {
      naturalWidth: 1440,
      naturalHeight: 900,
      hasAlpha: false,
    });

    const { rerender } = render(
      <>
        <TranscriptMessage
          parentThreadId="thread-1"
          skills={[]}
          message={{
            type: "message",
            id: "alpha-check",
            role: "assistant",
            text: "",
            parts: [
              { type: "image", url: transparentSrc, alt: "Transparent logo" },
              { type: "image", url: opaqueSrc, alt: "Opaque screenshot" },
            ],
          }}
        />
        <ImageLightbox src={transparentSrc} alt="Transparent lightbox" onClose={() => {}} />
      </>,
    );

    const transparentButton = screen.getByRole("button", { name: "Expand transcript image 1" });
    const opaqueButton = screen.getByRole("button", { name: "Expand transcript image 2" });
    expect(transparentButton).toHaveAttribute("data-has-alpha", "true");
    expect(opaqueButton).not.toHaveAttribute("data-has-alpha");
    expect(screen.getByRole("img", { name: "Transparent lightbox" })).toHaveAttribute(
      "data-has-alpha",
      "true",
    );

    // Keyboard focus vs pointer click origin tracking.
    fireEvent.focus(transparentButton);
    expect(transparentButton).toHaveAttribute("data-focus-origin", "keyboard");
    fireEvent.blur(transparentButton);
    expect(transparentButton).not.toHaveAttribute("data-focus-origin");

    fireEvent.pointerDown(transparentButton, { button: 0 });
    fireEvent.focus(transparentButton);
    expect(transparentButton).toHaveAttribute("data-focus-origin", "pointer");

    // Right-click preserves native context menu without selecting text.
    const rightClick = new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 2 });
    fireEvent(transparentButton, rightClick);
    expect(rightClick.defaultPrevented).toBe(true);

    // Opaque image in ImageLightbox renders clean stage with no checkerboard.
    rerender(<ImageLightbox src={opaqueSrc} alt="Opaque lightbox" onClose={() => {}} />);
    expect(screen.getByRole("img", { name: "Opaque lightbox" })).not.toHaveAttribute(
      "data-has-alpha",
    );
  });
});
