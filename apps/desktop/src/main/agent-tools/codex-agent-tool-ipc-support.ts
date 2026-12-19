/**
 * The native relay verifies the calling Codex process's ancestry, which is
 * available only on macOS and Linux.
 */
export function codexAgentToolsNativeIpcSupported(platform: NodeJS.Platform = process.platform): boolean {
  return platform === "darwin" || platform === "linux";
}
