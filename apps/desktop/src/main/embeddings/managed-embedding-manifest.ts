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

// Release assets, licenses and native smoke evidence are recorded in
// docs/managed-embedding-runtimes.md. Never infer an asset from the host name.
function runtime(
  build: string,
  target: string,
  bytes: number,
  sha256: string,
  extractedBytes: number,
  extractedSha256: string,
  acceleration: "CPU" | "Metal",
) {
  const zip = target === "win-cpu-x64";
  const name = `llama-${build}-bin-${target}.${zip ? "zip" : "tar.gz"}`;
  return {
    label: `llama.cpp ${build} · ${acceleration}`,
    name, bytes, sha256, extractedBytes, extractedSha256, acceleration,
    archiveRoot: `llama-${build}`,
    executable: zip ? "llama-server.exe" : "llama-server",
    flat: zip,
    url: `https://github.com/ggml-org/llama.cpp/releases/download/${build}/${name}`,
  };
}

export const MANAGED_EMBEDDING_RUNTIMES = {
  "darwin-arm64": runtime("b13435", "macos-arm64",
    17_775_148, "b8fc9481304339d3cc5f65765c15a586ac23685a889e7f1c0d72a2e3218240b4",
    45_907_382, "6e86cb152f1b57eef40a5229236bff471727c0a8564587a9e95a4020c8756c42", "Metal"),
  "linux-x64": runtime("b13435", "ubuntu-x64",
    24_713_351, "019514439e3397a7c83686c3529132bfe75787e6fd9893214a1416b84763f045",
    63_080_526, "6da2b17a7da8d1cc4e73da01ef2c60a9cdb69c710796dbaef25062b0ea1e1aa2", "CPU"),
  "win32-x64": runtime("b13435", "win-cpu-x64",
    27_614_131, "370cb8d2d0c1735a5fb83eec6d4a6916f39566b9fbb864baee9f0d409b47189c",
    72_390_429, "e4202fb48f4753cbaa0aab08aa9dd84f03df5d5fae121f7d814bd40eb10a8896", "CPU"),
  // Evaluation only. Upstream retired Intel builds before b13435.
  "darwin-x64": runtime("b13000", "macos-x64",
    12_796_715, "bfb6da6661087f965e53f23b3de8819f4a0bc64e4181c18da30160a2cad8af6e",
    31_107_118, "39a33d641170f5794c89f4bece6001c7691ca0f4593b42b636797e0914d0a538", "CPU"),
};

function selectRuntime(platform: string, arch: string, glibc?: string) {
  if (platform === "darwin" && arch === "arm64") return MANAGED_EMBEDDING_RUNTIMES["darwin-arm64"];
  if (arch !== "x64") return undefined;
  if (platform === "win32") return MANAGED_EMBEDDING_RUNTIMES["win32-x64"];
  if (platform !== "linux" || !glibc) return undefined;
  const version = /^2\.(\d+)$/.exec(glibc);
  return version && Number(version[1]) >= 34 ? MANAGED_EMBEDDING_RUNTIMES["linux-x64"] : undefined;
}

const glibc = process.platform === "linux"
  ? (process.report?.getReport() as { header?: { glibcVersionRuntime?: string } } | undefined)?.header?.glibcVersionRuntime
  : undefined;
const current = selectRuntime(process.platform, process.arch, glibc);

export function managedEmbeddingAvailable(platform?: string, arch?: string, libc?: string): boolean {
  return platform === undefined ? !!current : !!selectRuntime(platform, arch ?? "", libc);
}

export function managedEmbeddingRuntime() {
  if (!current) throw new Error("Managed embeddings are unavailable on this system. Configure a local endpoint instead.");
  return current;
}

export const MANAGED_EMBEDDING_REVISION = [
  MANAGED_EMBEDDING_MODEL.sha256.slice(0, 24),
  current?.sha256.slice(0, 24) ?? "unsupported",
  MANAGED_EMBEDDING_MODEL.pooling,
].join(".");
