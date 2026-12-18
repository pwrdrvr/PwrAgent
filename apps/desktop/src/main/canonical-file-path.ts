import path from "node:path";

const WINDOWS_FILESYSTEM_ROOT = /^\\\\\?\\(?:[a-z]:\\|Volume\{[\da-f-]{36}\}\\|UNC\\[^\\/:]+\\[^\\/:]+\\)/i;

export function canonicalFilePathParts(
  filename: string,
  invalidPathMessage = "Expected a canonical absolute file path.",
): [root: string, relative: string] {
  if (process.platform === "win32") {
    // Reject drive-relative, device and dot-component paths before passing a
    // volume or share root to Win32. The helper validates each relative name.
    if (path.isAbsolute(filename) && path.parse(filename).root.length > 1
      && !filename.split(/[\\/]/).some((name) => name === "." || name === "..")) {
      const namespaced = path.toNamespacedPath(filename);
      const root = WINDOWS_FILESYSTEM_ROOT.exec(namespaced)?.[0];
      if (root) return [root, namespaced.slice(root.length)];
    }
  } else if (filename.startsWith("/")) {
    return ["/", filename.slice(1)];
  }
  throw new Error(invalidPathMessage);
}
