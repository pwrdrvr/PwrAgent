import type { Canvas } from "@napi-rs/canvas";
import { lazyModule } from "../lazy-module";
import type { HostImage } from "../owner-host";

type CanvasModule = typeof import("@napi-rs/canvas");

/**
 * The canvas binding, loaded on first image decode. A static import put its
 * cold load (~70 ms) on every headless owner start, and most owners decode
 * no image for a long time, if ever.
 */
const canvasBinding = lazyModule(() => import("@napi-rs/canvas"));

function fromCanvas(canvasModule: CanvasModule, canvas: Canvas): HostImage {
  return {
    isEmpty: () => canvas.width < 1 || canvas.height < 1,
    getSize: () => ({ width: canvas.width, height: canvas.height }),
    resize: ({ width = canvas.width, height = canvas.height }) => {
      const resized = canvasModule.createCanvas(width, height);
      const context = resized.getContext("2d");
      context.imageSmoothingEnabled = true;
      context.imageSmoothingQuality = "high";
      context.drawImage(canvas, 0, 0, width, height);
      return fromCanvas(canvasModule, resized);
    },
    toPNG: () => canvas.toBuffer("image/png"),
    toJPEG: (quality) => canvas.toBuffer("image/jpeg", quality),
    toBitmap: () => {
      const { data } = canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height);
      return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    },
    toDataURL: () => canvas.toDataURL("image/png"),
  };
}

export async function createHeadlessImage(buffer: Buffer): Promise<HostImage> {
  const canvasModule = await canvasBinding.load();
  const image = await canvasModule.loadImage(buffer).catch(() => undefined);
  const width = image?.width ?? 0;
  const height = image?.height ?? 0;
  const canvas = canvasModule.createCanvas(Math.max(1, width), Math.max(1, height));
  if (image && width > 0 && height > 0) canvas.getContext("2d").drawImage(image, 0, 0);
  const value = fromCanvas(canvasModule, canvas);
  return { ...value, isEmpty: () => width < 1 || height < 1, getSize: () => ({ width, height }) };
}
