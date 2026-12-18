import { parentPort, workerData } from "node:worker_threads";
import { outlinePages } from "./file-outline";

const { file, source, digest, query, offset } = workerData;
// A full batch contributes at most 256 KiB of page text to the owner cache.
void outlinePages(file, source, query, offset, { digest }).then(
  (pages) => parentPort!.postMessage(pages),
  (error: unknown) => parentPort!.postMessage({ error: error instanceof Error ? error.message : "Unable to outline this file." }),
);
