import { parentPort, workerData } from "node:worker_threads";
import { runProjectSearchJob, type ProjectSearchJob } from "./project-search-job";

void runProjectSearchJob(workerData as ProjectSearchJob).then(
  (result) => parentPort!.postMessage({ result }),
  () => parentPort!.postMessage({ error: "The project files could not be searched." }),
);
