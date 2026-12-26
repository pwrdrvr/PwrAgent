import { installManagedEmbeddingArtifacts, managedEmbeddingDirectory } from "./managed-embedding-artifacts";
import { MANAGED_EMBEDDING_MODEL, managedEmbeddingRuntime } from "./managed-embedding-manifest";
import { startManagedEmbeddingProcess } from "./managed-embedding-process";

// A one-shot operator action. No settings writes, agent grants or daemon RPC.
// The next owner independently revalidates the files before serving requests.
export async function provisionManagedEmbeddings(profileDirectory: string, signal: AbortSignal) {
  const runtime = managedEmbeddingRuntime();
  const directory = managedEmbeddingDirectory(profileDirectory);
  const files = await installManagedEmbeddingArtifacts(directory, signal, () => {});
  const server = await startManagedEmbeddingProcess(files, signal);
  try {
    signal.throwIfAborted();
    server.closed.throwIfAborted();
    return {
      model: MANAGED_EMBEDDING_MODEL.id,
      dimensions: MANAGED_EMBEDDING_MODEL.dimensions,
      runtime: runtime.label,
    };
  } finally {
    await server.stop();
  }
}
