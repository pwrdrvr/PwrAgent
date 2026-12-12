import type { AcpBackendId } from "@pwragent/shared/contracts/normalized-app-server";

// Antigravity can stream a Google API failure and still return end_turn.
// Inspect the assembled final line only. A terminal "Individual quota reached"
// warning remains a successful prompt handled by the quota observer.
export function acpAssistantTextError(backend: AcpBackendId, text: string): Error | undefined {
  if (backend !== "acp:antigravity") return undefined;
  const trimmed = text.trimEnd();
  const line = trimmed.slice(trimmed.lastIndexOf("\n") + 1).trimStart();
  return /^⚠️?[ \t]*[A-Z]+(?:_[A-Z]+)*[ \t]+\(code[ \t]+\d{3}\):[ \t]*\S.*$/.test(line)
    ? new Error(line)
    : undefined;
}
