import PdfWorker from "./pdf.worker?worker&inline";

// Inlined as a blob-URL worker, like the image diff's, so it starts the same
// way from the dev server and from a packaged `file://` renderer. Keep this
// module lazy but import Vite's wrapper statically: a dynamic import of the
// wrapper emits a chunk with an empty source map.
export function createPdfWorker(): Worker {
  return new PdfWorker();
}
