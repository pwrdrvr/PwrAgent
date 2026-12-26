import { runGitCommand } from "../app-server/git-executable";
import { SENSITIVE_PATH } from "../embeddings/embedding-documents";

// Dependencies, bundles, lockfiles and binaries hold text nobody wrote here.
const EXCLUDED_PATH = /(?:^|\/)(?:node_modules|bower_components|vendor|third_party|dist|\.venv|venv|__pycache__|Pods)\/|(?:^|\/)(?:package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|go\.sum|[^/]*\.lock)$|\.(?:min\.(?:js|css)|map|snap|generated\.[^/]+|pb\.go)$|_pb2\.pyi?$/iu;
const BINARY = /\.(?:png|jpe?g|gif|webp|avif|ico|icns|bmp|tiff?|heic|pdf|zip|gz|tgz|bz2|xz|zst|7z|rar|jar|wasm|exe|dll|so|dylib|a|o|class|pyc|woff2?|ttf|otf|eot|mp[34]|m4a|mov|webm|wav|ogg|flac|sqlite|db|gguf|bin|dat|car|psd)$/iu;
const CREDENTIAL_FILE = /\.(?:pem|key|p12|pfx|jks|keystore|kdbx|ppk)$|(?:^|\/)id_(?:rsa|dsa|ecdsa|ed25519)[^/]*$|(?:^|\/)(?:credentials|secrets)(?:\.[^/]*)?$/iu;

export function isSearchablePath(path: string): boolean {
  return !EXCLUDED_PATH.test(path) && !BINARY.test(path) && !SENSITIVE_PATH.test(path) && !CREDENTIAL_FILE.test(path)
    // Git printed bytes that are not UTF-8, so the name cannot be opened.
    && !path.includes("\uFFFD");
}

export class ProjectSearchError extends Error {
  constructor(readonly code: "invalid_query" | "not_a_repository" | "scope_unavailable" | "busy" | "failed", message: string) {
    super(message);
    this.name = "ProjectSearchError";
  }
}

/**
 * Lists the files in scope. Git applies the ignore rules and stays inside
 * `root`, also when `root` is a folder within a larger repository.
 */
export async function listProjectSearchFiles(root: string, signal: AbortSignal): Promise<string[]> {
  try {
    const { stdout } = await runGitCommand(root, [
      // A checkout can name a program for Git to run here. Listing needs none.
      "-c", "core.fsmonitor=false", "ls-files", "-z", "--cached", "--others", "--exclude-standard",
    ], { signal, timeout: 15_000, maxBuffer: 64 * 1024 * 1024 });
    // An unmerged file is listed once per stage.
    return [...new Set(stdout.split("\0"))].filter((path) => path && isSearchablePath(path));
  } catch (error) {
    signal.throwIfAborted();
    if ((error as { code?: number | string }).code !== 128) throw error;
    throw new ProjectSearchError("not_a_repository", "Project search needs a Git repository. It uses Git's ignore rules to choose files.");
  }
}
