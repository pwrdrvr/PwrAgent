import * as pdfjsLib from "pdfjs-dist";
import { createPdfWorker } from "./pdf-worker-loader";

export type PdfRuntime = {
  lib: typeof import("pdfjs-dist");
  viewer: typeof import("pdfjs-dist/web/pdf_viewer.mjs");
};

let runtime: Promise<PdfRuntime> | undefined;

/**
 * pdf.js for the Files window, loaded on the first PDF a window shows.
 *
 * The viewer components read the library from `globalThis.pdfjsLib`, which
 * `pdfjs-dist` sets when it is evaluated. The static import above runs
 * before this module's body, so the viewer's dynamic import always finds it.
 * One worker serves every document in the window: a port handed to pdf.js
 * outlives each document it loads.
 */
export function loadPdfRuntime(): Promise<PdfRuntime> {
  runtime ??= (async () => {
    if (!pdfjsLib.GlobalWorkerOptions.workerPort) {
      pdfjsLib.GlobalWorkerOptions.workerPort = createPdfWorker();
    }
    const viewer = await import("pdfjs-dist/web/pdf_viewer.mjs");
    return { lib: pdfjsLib, viewer };
  })();
  runtime.catch(() => {
    runtime = undefined;
  });
  return runtime;
}
