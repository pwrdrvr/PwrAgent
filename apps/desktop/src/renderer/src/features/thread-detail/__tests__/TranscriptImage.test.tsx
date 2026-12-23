import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppServerThreadMessageOrigin } from "@pwragent/shared/contracts/normalized-app-server";
import { transcriptImagePreviewUrl } from "@pwragent/shared/transcript-image-sources";
import { TranscriptImage } from "../TranscriptImage";
import { TranscriptImageGrid } from "../TranscriptImageTile";
import { TranscriptMessage } from "../TranscriptMessage";
import { ImageLightbox } from "../ImageLightbox";
import { createTranscriptReadingAnchor } from "../transcript-reading-anchor";
import * as transcriptImageLayout from "../transcript-image-layout";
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

describe("detached framing, extreme aspect cues, focus origin, and alpha hatch", () => {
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
    // Media sits directly above the text bubble in DOM order and not nested inside it.
    expect(textBubble?.contains(mediaGroup!)).toBe(false);
    expect(mediaGroup?.nextElementSibling).toBe(textBubble);

    const grid = mediaGroup?.querySelector(".transcript-message__image-grid");
    expect(grid).toHaveAttribute("data-grid-mode", "grid-2");
    expect(grid).toHaveAttribute("data-grid-align", "end");
    const buttons = mediaGroup!.querySelectorAll("button.transcript-message__image-button");
    expect(buttons).toHaveLength(2);
    // A 2-image mosaic: one row, each tile spanning half of the six tracks.
    expect(buttons[0]).toHaveStyle({ gridColumn: "span 3" });
    expect(buttons[1]).toHaveStyle({ gridColumn: "span 3" });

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

  it("renders extreme-aspect ultra-tall and ultra-wide single images cropped from their start with a continuation cue", () => {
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
    expect(tallButton).toHaveAttribute("data-crop-anchor", "top");
    expect(tallButton).toHaveStyle({ width: "100px", aspectRatio: "100 / 280" });
    expect(tallButton).not.toHaveAttribute("data-has-alpha");
    expect(tallButton.querySelector('[data-fade-edge="bottom"]')).toBeInTheDocument();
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
    expect(wideButton).toHaveAttribute("data-crop-anchor", "left");
    expect(wideButton).toHaveStyle({ width: "520px", aspectRatio: "520 / 96" });
    expect(wideButton.querySelector('[data-fade-edge="right"]')).toBeInTheDocument();
    expect(wideButton).toHaveTextContent("4000×120");
  });

  it("detaches every user-role message's images from its bubble, whatever the message's origin", () => {
    // 1.6.0-prerelease.2 drew a handoff's iPhone capture inside its own
    // full-width bordered article, stranded mid-box. Every origin, image
    // count, and text/no-text combination must render the images as one
    // edge-aligned gallery outside any bubble.
    const origins: Array<[string, AppServerThreadMessageOrigin | undefined]> = [
      ["plain", undefined],
      ["handoff", {
        kind: "agent",
        sourceThread: { backend: "codex", threadId: "source-thread", title: "Polish the iOS list" },
      }],
      ["to-do", { kind: "agent", threadTodo: { id: "todo-1", title: "Fix clipping" } }],
      ["messaging", {
        kind: "messaging",
        messaging: {
          platform: "telegram",
          surface: { kind: "dm", id: "dm-1" },
          actor: { platformUserId: "operator", displayName: "Operator" },
        },
      }],
      ["automation", { kind: "automation" }],
    ];
    for (const [originName, origin] of origins) {
      for (const imageCount of [1, 2, 5]) {
        for (const withText of [true, false]) {
          const images = Array.from({ length: imageCount }, (_, index) => ({
            type: "image" as const,
            url: `https://example.test/${originName}-${imageCount}-${index}.png`,
            alt: `Capture ${index + 1}`,
          }));
          const text = withText ? "Screenshot from the device attached." : "";
          const { container, unmount } = render(
            <TranscriptMessage
              parentThreadId="thread-1"
              skills={[]}
              message={{
                type: "message",
                id: `${originName}-${imageCount}-${withText}`,
                role: "user",
                text,
                ...(origin ? { origin } : {}),
                parts: [...(withText ? [{ type: "text" as const, text }] : []), ...images],
              }}
            />,
          );
          const label = `${originName}, ${imageCount} image(s), text: ${withText}`;
          const grids = container.querySelectorAll(".transcript-message__image-grid");
          expect(grids, label).toHaveLength(1);
          expect(grids[0], label).toHaveAttribute("data-grid-align", "end");
          const buttons = [...container.querySelectorAll("button.transcript-message__image-button")];
          expect(buttons, label).toHaveLength(imageCount);
          for (const button of buttons) {
            const holder = button.closest("article, .transcript-user-turn__media");
            expect(
              holder?.matches(".transcript-user-turn__media, .transcript-message--user-media-only"),
              label,
            ).toBe(true);
          }
          if (withText) {
            const bubble = container.querySelector(".transcript-user-turn > article.transcript-message");
            expect(bubble, label).toHaveClass(
              origin ? "transcript-message--injected" : "transcript-message--user",
            );
            expect(bubble?.querySelector(".transcript-message__image-button"), label).toBeNull();
          }
          if (origin) {
            // Provenance survives detachment, on the bubble or above the images.
            expect(container.querySelector(".transcript-message__header"), label).not.toBeNull();
          }
          unmount();
        }
      }
    }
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

describe("MBT and scaling regressions for transcript images", () => {
  function setWindowPwragent(api: Record<string, unknown> | undefined): void {
    Object.defineProperty(window, "pwragent", {
      configurable: true,
      writable: true,
      value: api,
    });
  }

  function stubTaintedImgAndAlphaBitmapCanvas(alphaPixels: number[]): void {
    vi.stubGlobal("createImageBitmap", vi.fn(async () => ({
      width: 2,
      height: 2,
      close: vi.fn(),
    })));
    const originalCreateElement = document.createElement.bind(document);
    vi.spyOn(document, "createElement").mockImplementation(((tagName: string) => {
      if (tagName.toLowerCase() === "canvas") {
        let lastSource: unknown;
        return {
          width: 0,
          height: 0,
          getContext: () => ({
            clearRect: vi.fn(),
            drawImage: (source: unknown) => {
              lastSource = source;
            },
            getImageData: () => {
              if (lastSource instanceof HTMLImageElement) {
                throw new DOMException("Tainted canvas", "SecurityError");
              }
              return { data: new Uint8ClampedArray(alphaPixels) };
            },
          }),
        } as unknown as HTMLCanvasElement;
      }
      return originalCreateElement(tagName);
    }) as typeof document.createElement);
  }

  afterEach(() => {
    setWindowPwragent(undefined);
  });

  it("shares O(1) IntersectionObserver across N lazy transcript images", () => {
    const counts: number[] = [];
    for (const n of [20, 40, 80]) {
      let observerCreations = 0;
      vi.stubGlobal("IntersectionObserver", class {
        constructor(_callback: IntersectionObserverCallback) {
          observerCreations += 1;
        }
        observe = vi.fn();
        unobserve = vi.fn();
        disconnect = vi.fn();
      });
      const images = Array.from({ length: n }, (_, index) => ({
        type: "image" as const,
        url: `https://example.test/shared-io-${n}-${index}.png`,
        alt: `Shared IO ${index}`,
      }));
      const view = render(<TranscriptImageGrid align="start" images={images} />);
      counts.push(observerCreations);
      view.unmount();
    }
    expect(counts).toEqual([1, 1, 1]);
  });

  it("retries tainted async alpha probing after unmount-abort and coalesces concurrent tiles to 1 IPC", async () => {
    const src = "pwragent-image://file/" + encodeURIComponent("file:///tmp/tainted-transparent.png");
    let resolveFirst!: (value: { dataBase64: string; mimeType: string }) => void;
    let resolveSecond!: (value: { dataBase64: string; mimeType: string }) => void;
    let callCount = 0;
    const readTranscriptImage = vi.fn(() => {
      callCount += 1;
      return new Promise<{ dataBase64: string; mimeType: string }>((resolve) => {
        if (callCount === 1) resolveFirst = resolve;
        else resolveSecond = resolve;
      });
    });
    setWindowPwragent({ readTranscriptImage });
    stubTaintedImgAndAlphaBitmapCanvas([255, 0, 0, 0, 255, 0, 0, 255]);

    // 1. Mount tile, trigger tainted load, unmount before IPC resolves.
    const firstView = render(
      <TranscriptImageGrid align="start" images={[{ type: "image", url: src, alt: "First mount" }]} />,
    );
    const firstImg = firstView.getByAltText("First mount") as HTMLImageElement;
    Object.defineProperty(firstImg, "naturalWidth", { configurable: true, value: 120 });
    Object.defineProperty(firstImg, "naturalHeight", { configurable: true, value: 120 });
    fireEvent.load(firstImg);
    expect(readTranscriptImage).toHaveBeenCalledTimes(1);
    firstView.unmount();
    resolveFirst({ dataBase64: "AAAA", mimeType: "image/png" });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // 2. Remount 3 tiles sharing the same src: must retry (not poisoned), coalesce to 1 IPC, and fan out to all 3.
    const secondView = render(
      <TranscriptImageGrid
        align="start"
        images={[
          { type: "image", url: src, alt: "Shared A" },
          { type: "image", url: src, alt: "Shared B" },
          { type: "image", url: src, alt: "Shared C" },
        ]}
      />,
    );
    for (const alt of ["Shared A", "Shared B", "Shared C"]) {
      const img = secondView.getByAltText(alt) as HTMLImageElement;
      Object.defineProperty(img, "naturalWidth", { configurable: true, value: 120 });
      Object.defineProperty(img, "naturalHeight", { configurable: true, value: 120 });
      fireEvent.load(img);
    }
    expect(readTranscriptImage).toHaveBeenCalledTimes(2);
    resolveSecond({ dataBase64: "AAAA", mimeType: "image/png" });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    const buttons = secondView.getAllByRole("button");
    expect(buttons.map((button) => button.getAttribute("data-has-alpha"))).toEqual([
      "true",
      "true",
      "true",
    ]);
  });

  it("avoids O(M * N) unchanged image-tile re-renders during streaming text updates", () => {
    const recomputationsByN: number[] = [];
    for (const n of [10, 20, 40]) {
      const imgParts = Array.from({ length: n }, (_, index) => ({
        type: "image" as const,
        url: `https://example.test/stream-${n}-${index}.png`,
        alt: `Stream ${index}`,
      }));
      const makeMessage = (text: string) => ({
        type: "message" as const,
        id: `stream-msg-${n}`,
        role: "assistant" as const,
        text,
        parts: [...imgParts, { type: "text" as const, text }],
      });
      const view = render(
        <TranscriptMessage parentThreadId="thread-1" skills={[]} message={makeMessage("chunk 0")} />,
      );
      const spy = vi.spyOn(transcriptImageLayout, "isSquareTileImageIntrinsic");
      for (let chunk = 1; chunk <= 10; chunk += 1) {
        view.rerender(
          <TranscriptMessage parentThreadId="thread-1" skills={[]} message={makeMessage(`chunk ${chunk}`)} />,
        );
      }
      recomputationsByN.push(spy.mock.calls.length);
      spy.mockRestore();
      view.unmount();
    }
    expect(recomputationsByN).toEqual([0, 0, 0]);
  });

  it("excludes the .transcript-user-turn wrapper from reading-anchor blocks so tiles anchor directly", () => {
    const scroller = document.createElement("div");
    const row = document.createElement("div");
    row.id = "row-user-media";
    row.className = "transcript-list__item";
    const turn = document.createElement("div");
    turn.className = "transcript-user-turn";
    const media = document.createElement("div");
    media.className = "transcript-user-turn__media";
    const grid = document.createElement("div");
    grid.className = "transcript-message__image-grid";
    const tile = document.createElement("button");
    tile.id = "tile-user-1";
    const article = document.createElement("article");
    article.className = "transcript-message transcript-message--user";

    grid.appendChild(tile);
    media.appendChild(grid);
    turn.appendChild(media);
    turn.appendChild(article);
    row.appendChild(turn);
    scroller.appendChild(row);
    document.body.appendChild(scroller);

    vi.spyOn(scroller, "getBoundingClientRect").mockReturnValue({ top: 0, bottom: 500, height: 500 } as DOMRect);
    Object.defineProperty(scroller, "clientHeight", { configurable: true, value: 500 });
    vi.spyOn(turn, "getBoundingClientRect").mockReturnValue({ top: 20, bottom: 400, height: 380 } as DOMRect);
    vi.spyOn(tile, "getBoundingClientRect").mockReturnValue({ top: 33, bottom: 273, height: 240 } as DOMRect);
    vi.spyOn(article, "getBoundingClientRect").mockReturnValue({ top: 277, bottom: 400, height: 123 } as DOMRect);

    const anchor = createTranscriptReadingAnchor();
    anchor.capture(scroller, ["row-user-media"], true);
    vi.spyOn(tile, "getBoundingClientRect").mockReturnValue({ top: 83, bottom: 323, height: 240 } as DOMRect);
    anchor.restore(scroller);
    expect(scroller.scrollTop).toBe(50);

    scroller.remove();
  });

  it("avoids offscreen IPC and self-aborting duplicate IPC when a sole lazy tile remounts with alphaPending", async () => {
    let ioCallback: IntersectionObserverCallback | undefined;
    vi.stubGlobal("IntersectionObserver", class {
      constructor(callback: IntersectionObserverCallback) {
        ioCallback = callback;
      }
      observe = vi.fn();
      unobserve = vi.fn();
      disconnect = vi.fn();
    });

    const src = "pwragent-image://file/" + encodeURIComponent("file:///tmp/sole-subscriber.png");
    let resolveProbe!: (value: { dataBase64: string; mimeType: string }) => void;
    const readTranscriptImage = vi.fn(
      () => new Promise<{ dataBase64: string; mimeType: string }>((resolve) => {
        resolveProbe = resolve;
      }),
    );
    setWindowPwragent({ readTranscriptImage });
    stubTaintedImgAndAlphaBitmapCanvas([255, 0, 0, 0, 255, 0, 0, 255]);

    // Simulate returning to a thread whose cached entry was left alphaPending after an earlier unmount-abort.
    setCachedTranscriptImageMetadata(src, {
      naturalWidth: 180,
      naturalHeight: 180,
      hasAlpha: false,
      alphaPending: true,
    });

    const view = render(
      <TranscriptImageGrid align="start" images={[{ type: "image", url: src, alt: "Sole lazy tile" }]} />,
    );
    const img = view.getByAltText("Sole lazy tile") as HTMLImageElement;
    // Offscreen lazy image must NOT start readTranscriptImage IPC before intersecting.
    expect(readTranscriptImage).not.toHaveBeenCalled();

    // Intersecting starts exactly 1 IPC probe.
    act(() => {
      ioCallback?.([{ isIntersecting: true, target: img } as unknown as IntersectionObserverEntry], {} as IntersectionObserver);
    });
    expect(readTranscriptImage).toHaveBeenCalledTimes(1);

    // Firing load while IPC is still in flight must NOT self-abort or duplicate the IPC.
    Object.defineProperty(img, "naturalWidth", { configurable: true, value: 180 });
    Object.defineProperty(img, "naturalHeight", { configurable: true, value: 180 });
    fireEvent.load(img);
    expect(readTranscriptImage).toHaveBeenCalledTimes(1);

    resolveProbe({ dataBase64: "AAAA", mimeType: "image/png" });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(view.getByRole("button", { name: "Expand transcript image 1" })).toHaveAttribute(
      "data-has-alpha",
      "true",
    );
  });

  it("probes tainted federated transcript images through readTranscriptImage and updates data-has-alpha", async () => {
    const federatedSrc =
      "pwragent-image://federation/peer-1/"
      + encodeURIComponent("pwragent-image://file/" + encodeURIComponent("file:///tmp/fed-transparent.png"));
    let resolveProbe!: (value: { dataBase64: string; mimeType: string }) => void;
    const readTranscriptImage = vi.fn(
      () => new Promise<{ dataBase64: string; mimeType: string }>((resolve) => {
        resolveProbe = resolve;
      }),
    );
    setWindowPwragent({ readTranscriptImage });
    stubTaintedImgAndAlphaBitmapCanvas([10, 20, 30, 0, 40, 50, 60, 255]);

    const view = render(
      <TranscriptImageGrid
        align="start"
        images={[{ type: "image", url: federatedSrc, alt: "Federated transparent" }]}
      />,
    );
    const img = view.getByAltText("Federated transparent") as HTMLImageElement;
    Object.defineProperty(img, "naturalWidth", { configurable: true, value: 128 });
    Object.defineProperty(img, "naturalHeight", { configurable: true, value: 128 });
    fireEvent.load(img);

    expect(readTranscriptImage).toHaveBeenCalledTimes(1);
    // The preview, not the original: a probe must not fetch what the frame avoided.
    expect(readTranscriptImage).toHaveBeenCalledWith(transcriptImagePreviewUrl(federatedSrc));
    expect(view.getByRole("button")).not.toHaveAttribute("data-has-alpha");

    resolveProbe({ dataBase64: "AAAA", mimeType: "image/png" });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(view.getByRole("button")).toHaveAttribute("data-has-alpha", "true");
  });

  it("preserves forceTransparentBackground when canvas probing is tainted or pending, then yields to verified pixels", async () => {
    const externalSrc = "https://example.test/generated.png";
    const federatedSrc =
      "pwragent-image://federation/peer-1/"
      + encodeURIComponent("pwragent-image://file/" + encodeURIComponent("file:///tmp/generated.png"));
    const localSrc =
      "pwragent-image://file/" + encodeURIComponent("file:///tmp/local-generated-opaque.png");

    const pendingProbes = new Map<string, (value: { dataBase64: string; mimeType: string }) => void>();
    const readTranscriptImage = vi.fn(
      (url: string) => new Promise<{ dataBase64: string; mimeType: string }>((resolve) => {
        pendingProbes.set(url, resolve);
      }),
    );
    setWindowPwragent({ readTranscriptImage });
    // Opaque bitmap pixels so we also verify that a confirmed opaque probe removes the hint.
    stubTaintedImgAndAlphaBitmapCanvas([10, 20, 30, 255, 40, 50, 60, 255]);

    const view = render(
      <>
        <TranscriptImageGrid
          align="start"
          forceTransparentBackground
          images={[{ type: "image", url: externalSrc, alt: "External generated" }]}
        />
        <TranscriptImageGrid
          align="start"
          forceTransparentBackground
          images={[{ type: "image", url: localSrc, alt: "Local generated" }]}
        />
        <TranscriptImageGrid
          align="start"
          images={[{ type: "image", url: externalSrc, alt: "External unhinted" }]}
        />
        <TranscriptImageGrid
          align="start"
          forceTransparentBackground
          images={[{ type: "image", url: federatedSrc, alt: "Federated generated" }]}
        />
      </>,
    );

    for (const alt of ["External generated", "Local generated", "External unhinted", "Federated generated"]) {
      const img = view.getByAltText(alt) as HTMLImageElement;
      Object.defineProperty(img, "naturalWidth", { configurable: true, value: 256 });
      Object.defineProperty(img, "naturalHeight", { configurable: true, value: 256 });
      fireEvent.load(img);
    }

    const buttons = view.getAllByRole("button");
    // Unprobeable cross-origin image without async fallback keeps forceTransparentBackground hint.
    expect(buttons[0]).toHaveAttribute("data-has-alpha", "true");
    // Local and federated pending async probes keep forceTransparentBackground hint without flashing off.
    expect(buttons[1]).toHaveAttribute("data-has-alpha", "true");
    // Unhinted tainted external image stays safely false.
    expect(buttons[2]).not.toHaveAttribute("data-has-alpha");
    expect(buttons[3]).toHaveAttribute("data-has-alpha", "true");

    // Once the local and federated async probes verify opaque pixels, the checkerboard turns off.
    pendingProbes.get(localSrc)?.({ dataBase64: "AAAA", mimeType: "image/png" });
    pendingProbes.get(transcriptImagePreviewUrl(federatedSrc))?.({ dataBase64: "AAAA", mimeType: "image/png" });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(buttons[1]).not.toHaveAttribute("data-has-alpha");
    expect(buttons[3]).not.toHaveAttribute("data-has-alpha");
  });

  it("invalidates cached reading-anchor rowBlocks when .transcript-user-turn article children mutate", () => {
    const scroller = document.createElement("div");
    const row = document.createElement("div");
    row.id = "row-user-mutate";
    row.className = "transcript-list__item";
    const turn = document.createElement("div");
    turn.className = "transcript-user-turn";
    const media = document.createElement("div");
    media.className = "transcript-user-turn__media";
    const grid = document.createElement("div");
    grid.className = "transcript-message__image-grid";
    const tile = document.createElement("button");
    tile.id = "tile-mutate-1";
    const oldArticle = document.createElement("article");
    oldArticle.className = "transcript-message transcript-message--user";

    grid.appendChild(tile);
    media.appendChild(grid);
    turn.appendChild(media);
    turn.appendChild(oldArticle);
    row.appendChild(turn);
    scroller.appendChild(row);
    document.body.appendChild(scroller);

    vi.spyOn(scroller, "getBoundingClientRect").mockReturnValue({ top: 0, bottom: 500, height: 500 } as DOMRect);
    Object.defineProperty(scroller, "clientHeight", { configurable: true, value: 500 });
    vi.spyOn(turn, "getBoundingClientRect").mockReturnValue({ top: -100, bottom: 400, height: 500 } as DOMRect);
    vi.spyOn(tile, "getBoundingClientRect").mockReturnValue({ top: -100, bottom: 10, height: 110 } as DOMRect);
    vi.spyOn(oldArticle, "getBoundingClientRect").mockReturnValue({ top: 14, bottom: 400, height: 386 } as DOMRect);

    const anchor = createTranscriptReadingAnchor();
    const stopWatching = anchor.watchBlocks(scroller);
    try {
      // Populate rowBlocks cache for this row.
      anchor.capture(scroller, ["row-user-mutate"], true);

      // Replace the <article> directly under .transcript-user-turn.
      const newArticle = document.createElement("article");
      newArticle.className = "transcript-message transcript-message--user";
      vi.spyOn(newArticle, "getBoundingClientRect").mockReturnValue({ top: 14, bottom: 400, height: 386 } as DOMRect);
      turn.replaceChild(newArticle, oldArticle);

      // Re-capture must pick up the new article instead of stale cached rowBlocks.
      anchor.capture(scroller, ["row-user-mutate"], true);
      vi.spyOn(newArticle, "getBoundingClientRect").mockReturnValue({ top: 64, bottom: 450, height: 386 } as DOMRect);
      anchor.restore(scroller);
      expect(scroller.scrollTop).toBe(50);
    } finally {
      stopWatching();
      scroller.remove();
    }
  });
});
