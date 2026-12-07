import { parentPort, workerData } from "node:worker_threads";
import { outlineSource } from "./file-outline";

const { file, source, query, offset } = workerData;
parentPort!.postMessage(outlineSource(file, source, query, offset));
