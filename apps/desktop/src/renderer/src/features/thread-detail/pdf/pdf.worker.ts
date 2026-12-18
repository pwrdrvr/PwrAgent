// pdf.js's parser runs here, off the renderer's main thread. The worker
// module starts listening on `self` as soon as it is evaluated.
import "pdfjs-dist/build/pdf.worker.min.mjs";
