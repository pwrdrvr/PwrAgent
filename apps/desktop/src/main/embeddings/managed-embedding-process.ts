import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { dirname } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { postEmbeddingBatch, requestEmbeddingHttp } from "./embedding-http";
import type { ActiveEmbeddingSettings } from "./embedding-config";
import type { InstalledEmbeddingArtifacts } from "./managed-embedding-artifacts";
import { MANAGED_EMBEDDING_MODEL, MANAGED_EMBEDDING_REVISION, managedEmbeddingRuntime } from "./managed-embedding-manifest";

export type ManagedEmbeddingConnection = {
  endpoint: string;
  authorization: string;
  closed: AbortSignal;
};

export async function startManagedEmbeddingProcess(
  files: InstalledEmbeddingArtifacts,
  signal: AbortSignal,
): Promise<ManagedEmbeddingConnection & { stop(): Promise<void> }> {
  signal.throwIfAborted();
  const model = MANAGED_EMBEDDING_MODEL;
  const runtime = managedEmbeddingRuntime();
  const key = randomBytes(32).toString("hex");
  const authorization = "Bearer " + key;
  // llama-server itself asks the kernel for a port and reports the socket it
  // bound. No "reserve then rebind" interval or scanning for services.
  const child = spawn(files.server, [
    "-m", files.model, "--alias", model.id, "--host", "127.0.0.1", "--port", "0",
    "--embedding", "--pooling", model.pooling, "--ctx-size", String(model.context),
    "--batch-size", "2048", "--ubatch-size", "2048", "--parallel", "1",
    "--threads", "2", "--threads-batch", "2",
    "--n-gpu-layers", runtime.acceleration === "Metal" ? "99" : "0", "--fit", "off",
    "--no-webui", "--no-slots",
  ], {
    cwd: dirname(files.server),
    windowsHide: true,
    env: {
      ...(process.platform === "win32" ? { SystemRoot: process.env.SystemRoot } : { PATH: "/usr/bin:/bin" }),
      LLAMA_API_KEY: key, LLAMA_LOG_VERBOSITY: "3",
    },
    stdio: ["ignore", "ignore", "pipe"],
  });

  const closed = new AbortController();
  child.on("error", () => closed.abort());
  child.once("exit", () => closed.abort());
  const exited = new Promise<void>((resolve) => child.once("close", () => resolve()));
  let stopping = false;
  const stop = () => {
    if (stopping) return exited;
    stopping = true;
    closed.abort();
    if (child.exitCode !== null || child.signalCode !== null) return exited;
    child.kill("SIGTERM");
    const force = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }, 2_000);
    force.unref();
    child.once("close", () => clearTimeout(force));
    return exited;
  };
  const startup = AbortSignal.any([signal, closed.signal, AbortSignal.timeout(90_000)]);
  const lines = createInterface({ input: child.stderr });
  try {
    const endpoint = await new Promise<string>((resolve, reject) => {
      const abort = () => {
        lines.off("line", line);
        reject(startup.reason);
      };
      const line = (message: string) => {
        const bound = /(?:^|\s)listening on http:\/\/(?:localhost|127\.0\.0\.1):(\d{1,5})\s*$/u.exec(message);
        const port = Number(bound?.[1]);
        if (!Number.isInteger(port) || port < 1 || port > 65535) return;
        startup.removeEventListener("abort", abort);
        lines.off("line", line);
        resolve("http://127.0.0.1:" + port + "/v1");
      };
      lines.on("line", line);
      startup.addEventListener("abort", abort, { once: true });
      if (startup.aborted) abort();
    });
    await verifyReadiness(endpoint, authorization, startup);
    startup.throwIfAborted();
    const abortChild = () => { void stop(); };
    signal.addEventListener("abort", abortChild, { once: true });
    closed.signal.addEventListener("abort", () => signal.removeEventListener("abort", abortChild), { once: true });
    return { endpoint, authorization, closed: closed.signal, stop };
  } catch {
    await stop();
    signal.throwIfAborted();
    throw new Error("The local embedding server could not start and verify its model.");
  }
}

async function verifyReadiness(endpoint: string, authorization: string, signal: AbortSignal) {
  const settings: ActiveEmbeddingSettings = {
    provider: "local", endpoint, model: MANAGED_EMBEDDING_MODEL.id,
    dimensions: MANAGED_EMBEDDING_MODEL.dimensions, configVersion: MANAGED_EMBEDDING_REVISION,
  };
  // Verify that the new listener requires our per-process key before sending
  // even the synthetic probe with the key attached.
  const probe = JSON.stringify({ model: settings.model, input: ["PwrAgent local embedding check"] });
  const url = new URL(endpoint + "/embeddings");
  for (;;) {
    signal.throwIfAborted();
    const attempt = AbortSignal.any([signal, AbortSignal.timeout(2_000)]);
    let status = 0;
    try {
      const response = await requestEmbeddingHttp(url, { "Content-Type": "application/json" }, probe, attempt);
      status = response.statusCode ?? 0;
      response.destroy();
    } catch {
      signal.throwIfAborted();
    }
    if (status === 401 || status === 403) break;
    if (status !== 0 && status !== 503) throw new Error("The local listener did not require authentication.");
    await delay(100, undefined, { signal });
  }
  const result = await postEmbeddingBatch(settings, ["PwrAgent local embedding check"], { Authorization: authorization },
    AbortSignal.any([signal, AbortSignal.timeout(5_000)]), requestEmbeddingHttp, () => {});
  const vector = result.vectors[0];
  if (!Array.isArray(vector) || vector.length !== settings.dimensions
    || vector.some((component) => typeof component !== "number" || !Number.isFinite(component))
    || vector.every((component) => component === 0)) throw new Error("The local encoder returned an invalid probe vector.");
}
