export const MANAGED_EMBEDDING_MODEL = {
  id: "bge-small-en-v1.5",
  label: "BGE Small English v1.5",
  name: "bge-small-en-v1.5-f16.gguf",
  bytes: 67_582_560,
  sha256: "c5d2302edc429f679642433b9f96dd217799727a06e675abef3b40a79f5e1589",
  url: "https://huggingface.co/unsloth/bge-small-en-v1.5-GGUF/resolve/395309658a295cc893b3aa279136ce84f472fc62/bge-small-en-v1.5-f16.gguf",
  dimensions: 384,
  pooling: "cls",
  context: 512,
  queryPrefix: "Represent this sentence for searching relevant passages: ",
};

export const MANAGED_EMBEDDING_RUNTIME = {
  label: "llama.cpp b13435",
  name: "llama-b13435-bin-macos-arm64.tar.gz",
  archiveRoot: "llama-b13435",
  bytes: 17_775_148,
  sha256: "b8fc9481304339d3cc5f65765c15a586ac23685a889e7f1c0d72a2e3218240b4",
  // Sorted basename/type/content-or-link inventory of the verified archive.
  extractedSha256: "6e86cb152f1b57eef40a5229236bff471727c0a8564587a9e95a4020c8756c42",
  url: "https://github.com/ggml-org/llama.cpp/releases/download/b13435/llama-b13435-bin-macos-arm64.tar.gz",
};

export const MANAGED_EMBEDDING_REVISION = [
  MANAGED_EMBEDDING_MODEL.sha256.slice(0, 24),
  MANAGED_EMBEDDING_RUNTIME.sha256.slice(0, 24),
  MANAGED_EMBEDDING_MODEL.pooling,
].join(".");

export function managedEmbeddingAvailable(): boolean {
  return process.platform === "darwin" && process.arch === "arm64";
}
