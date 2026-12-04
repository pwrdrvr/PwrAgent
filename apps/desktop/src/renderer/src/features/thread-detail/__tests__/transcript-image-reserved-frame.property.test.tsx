import "@testing-library/jest-dom/vitest";
import { cleanup, render } from "@testing-library/react";
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import type { AppServerThreadImagePart } from "@pwragent/shared/contracts/normalized-app-server";
import { TranscriptImageTile } from "../TranscriptImageTile";
import {
  clearTranscriptImageMetadataCache,
  setCachedTranscriptImageMetadata,
} from "../transcript-image-layout";

// Rule: when the owner sends an image's size, the tile reserves the frame the
// loaded image will have, so the transcript does not shift when the bytes
// arrive. "Loaded" is the metadata the renderer records once the image
// decodes; jsdom never decodes, so the first render is the pre-load frame.

function frameOf(imagePart: AppServerThreadImagePart, fluid: boolean) {
  const { container, unmount } = render(
    <TranscriptImageTile fluid={fluid} imageNumber={1} imagePart={imagePart} />,
  );
  const button = container.querySelector<HTMLButtonElement>("button")!;
  const frame = {
    width: button.style.width,
    maxWidth: button.style.maxWidth,
    aspectRatio: button.style.aspectRatio,
    fit: button.dataset.imageFit,
    aspect: button.dataset.aspectClass,
    // A table sizes its columns from this, before and after the image loads.
    intrinsic: button.querySelector("img")!.style.containIntrinsicSize,
  };
  unmount();
  return frame;
}

describe("transcript image reserved frame", () => {
  afterEach(() => {
    cleanup();
    clearTranscriptImageMetadataCache();
  });

  it("reserves the loaded frame before load when the part carries its size", () => {
    let run = 0;
    fc.assert(fc.property(
      fc.integer({ min: 1, max: 6000 }),
      fc.integer({ min: 1, max: 6000 }),
      fc.boolean(),
      (width, height, fluid) => {
        run += 1;
        const url = `pwragent-image://file/reserved-${run}.png`;
        const beforeLoad = frameOf({ type: "image", url, width, height }, fluid);
        setCachedTranscriptImageMetadata(url, { naturalWidth: width, naturalHeight: height, hasAlpha: false });
        const afterLoad = frameOf({ type: "image", url, width, height }, fluid);
        expect(beforeLoad).toEqual(afterLoad);
      },
    ), { numRuns: 5 });
  });

  // The before/after table in PR #5032: a 580×281 screenshot reserved 420×280
  // and then changed to 520×252. The property's shrunk counterexample, 1×1, is
  // a small image that shows at its own size.
  it.each([
    { name: "wide screenshot", width: 580, height: 281, frameWidth: "520px" },
    { name: "1×1 pixel", width: 1, height: 1, frameWidth: "44px" },
  ])("reserves the $name frame before it loads", ({ width, height, frameWidth }) => {
    const url = `pwragent-image://file/${width}x${height}.png`;
    const beforeLoad = frameOf({ type: "image", url, width, height }, false);
    setCachedTranscriptImageMetadata(url, { naturalWidth: width, naturalHeight: height, hasAlpha: false });
    expect(beforeLoad).toEqual(frameOf({ type: "image", url }, false));
    expect(beforeLoad.width).toBe(frameWidth);
  });

  it("declares a fluid image's natural size so a table cell does not resize on load", () => {
    const { container } = render(
      <TranscriptImageTile
        fluid
        imageNumber={1}
        imagePart={{ type: "image", url: "pwragent-image://file/cell.png", width: 580, height: 281 }}
      />,
    );
    const image = container.querySelector("img")!;
    expect(image.style.contain).toBe("size");
    expect(image.style.containIntrinsicSize).toBe("580px 281px");
  });

  it("keeps the default frame and pending state for a part without a size", () => {
    const { container } = render(
      <TranscriptImageTile imageNumber={1} imagePart={{ type: "image", url: "pwragent-image://file/unsized.png" }} />,
    );
    const button = container.querySelector("button")!;
    expect(button.style.width).toBe("420px");
    expect(button).toHaveAttribute("data-image-state", "pending");
  });

  it("does not mark a sized part loaded before its bytes arrive", () => {
    const { container } = render(
      <TranscriptImageTile
        imageNumber={1}
        imagePart={{ type: "image", url: "pwragent-image://file/sized.png", width: 32, height: 32 }}
      />,
    );
    expect(container.querySelector("button")).toHaveAttribute("data-image-state", "pending");
  });
});
