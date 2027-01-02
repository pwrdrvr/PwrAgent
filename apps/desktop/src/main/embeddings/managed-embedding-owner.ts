import type { EmbeddingSettings } from "@pwragent/shared/embeddings";
import type { ManagedEmbeddingStatus } from "@pwragent/shared/managed-embeddings";
import type { InstalledEmbeddingArtifacts } from "./managed-embedding-artifacts";
import { MANAGED_EMBEDDING_MODEL, managedEmbeddingRuntime } from "./managed-embedding-manifest";
import type { ManagedEmbeddingConnection } from "./managed-embedding-process";

type Server = ManagedEmbeddingConnection & { stop(): Promise<void> };

type Ports = {
  readSelection(): EmbeddingSettings | undefined;
  enableSelection(expected: EmbeddingSettings | undefined): Promise<void>;
  findInstalled(signal: AbortSignal): Promise<InstalledEmbeddingArtifacts | undefined>;
  install(signal: AbortSignal, onProgress: (bytes: number) => void): Promise<InstalledEmbeddingArtifacts>;
  start(files: InstalledEmbeddingArtifacts, signal: AbortSignal): Promise<Server>;
};

export function createManagedEmbeddingOwner(ports: Ports) {
  let server: Server | undefined;
  let operation: { abort: AbortController; selection: string; activating: boolean } | undefined;
  let phase: ManagedEmbeddingStatus["phase"] = "idle";
  let downloadedBytes = 0;
  let error: string | undefined;
  let disposed = false;
  let lastManaged = false;
  let resumeSelection = false;
  let completion: Promise<void> | undefined;
  let closing: Promise<void> | undefined;
  const selected = () => ports.readSelection()?.managedLocal === true;
  // Changes to the MCP grant do not replace an already selected child.
  const selectionKey = (value?: EmbeddingSettings) => value?.managedLocal ? "managed" : JSON.stringify(value);

  function status(): ManagedEmbeddingStatus {
    const runtime = managedEmbeddingRuntime();
    return {
      model: { name: MANAGED_EMBEDDING_MODEL.label, bytes: MANAGED_EMBEDDING_MODEL.bytes, context: MANAGED_EMBEDDING_MODEL.context },
      runtime: { name: runtime.label, bytes: runtime.bytes },
      selected: selected(), phase, downloadedBytes, error,
    };
  }

  function cancel() {
    if (!operation || operation.activating) return;
    resumeSelection = false;
    phase = "cancelling";
    operation.abort.abort();
  }

  function stopServer() {
    const child = server;
    server = undefined;
    if (child) closing = child.stop();
    return closing;
  }

  function begin(allowDownload: boolean) {
    if (disposed || operation || (server && !server.closed.aborted)) return;
    const expected = ports.readSelection();
    const run = { abort: new AbortController(), selection: selectionKey(expected), activating: false };
    operation = run;
    downloadedBytes = 0;
    error = undefined;
    phase = allowDownload ? "downloading" : "starting";
    const { signal } = run.abort;
    let pendingServer: Server | undefined;
    completion = (async () => {
      try {
        const files = await (allowDownload
          ? ports.install(signal, (bytes) => {
            if (!signal.aborted && operation === run) downloadedBytes = bytes;
          })
          : ports.findInstalled(signal));
        if (!files) throw new Error("The pinned local embedding files are unavailable.");
        signal.throwIfAborted();
        phase = "starting";
        await closing;
        signal.throwIfAborted();
        pendingServer = await ports.start(files, signal);
        signal.throwIfAborted();
        pendingServer.closed.throwIfAborted();
        if (selectionKey(ports.readSelection()) !== run.selection) throw new Error("The embedding setting changed during setup.");
        if (allowDownload && !selected()) {
          // Stop accepting cancellation during the one configuration commit.
          run.activating = true;
          phase = "activating";
          await ports.enableSelection(expected);
        }
        signal.throwIfAborted();
        pendingServer.closed.throwIfAborted();
        if (!selected()) throw new Error("The local embedding setting is no longer selected.");
        const ready = pendingServer;
        lastManaged = true;
        server = ready;
        pendingServer = undefined;
        phase = "ready";
        ready.closed.addEventListener("abort", () => {
          if (server !== ready) return;
          server = undefined;
          phase = "failed";
          error = "The local embedding server stopped. Retry to start it again.";
        }, { once: true });
      } catch {
        await pendingServer?.stop();
        phase = signal.aborted ? "idle" : "failed";
        error = signal.aborted ? undefined : "Local embedding setup failed. Retry the download or start.";
      } finally {
        if (operation === run) {
          operation = undefined;
          // A newer selection can arrive while the old child is still stopping.
          if (resumeSelection && selected() && !disposed) begin(false);
          resumeSelection = false;
        }
      }
    })();
  }

  return {
    status,
    connection: () => !disposed && selected() && !server?.closed.aborted ? server : undefined,
    enable: () => begin(true),
    cancel,
    reconcile: () => {
      if (disposed) return;
      const managed = selected();
      const entering = managed && !lastManaged;
      lastManaged = managed;
      if (operation && !operation.activating) {
        if (operation.selection !== selectionKey(ports.readSelection())) cancel();
        // A switch back can arrive before the previous child has closed.
        if (entering && operation.abort.signal.aborted) resumeSelection = true;
      }
      if (!managed) {
        stopServer();
        if (!operation) phase = "idle";
        return;
      }
      if (entering && !operation) begin(false);
    },
    dispose: async () => {
      disposed = true;
      operation?.abort.abort();
      await Promise.all([stopServer(), completion]);
    },
  };
}
