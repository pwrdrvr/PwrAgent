import type { AcpBackendId } from "@pwragent/shared/contracts/normalized-app-server";

export class AcpAssistantTextError extends Error {
  // The original line belongs in notifications and rollout history only.
  readonly sessionMessage = "Antigravity reported an API error.";
}

// Helpers return the concatenated text and enforce limits on its actual length.
// Keep the last message boundary separately so a new message can start a warning
// without a newline, while chunks of the same message still join verbatim.
export class AcpHelperReply {
  text = "";
  private messageId?: string;
  private messageStart = 0;
  private lastNonblankStart = 0;

  append(update: Record<string, unknown>, chunk: string): void {
    const id = update.messageId ?? update.message_id;
    if (typeof id === "string" && id && id !== this.messageId) {
      this.messageId = id;
      this.messageStart = this.text.length;
    }
    // A trailing whitespace-only message cannot hide the last nonblank line.
    if (this.messageStart !== this.lastNonblankStart && /\S/.test(chunk)) {
      this.lastNonblankStart = this.messageStart;
    }
    this.text += chunk;
  }

  get finalMessage(): string {
    return this.text.slice(this.lastNonblankStart);
  }
}

// Antigravity can stream a Google API failure and still return end_turn.
// Inspect the assembled final line only. A terminal "Individual quota reached"
// warning remains a successful prompt handled by the quota observer.
export function acpAssistantTextError(backend: AcpBackendId, text: string): Error | undefined {
  if (backend !== "acp:antigravity") return undefined;
  const trimmed = text.trimEnd();
  const line = trimmed.slice(trimmed.lastIndexOf("\n") + 1).trimStart();
  return /^⚠️?[ \t]*[A-Z]+(?:_[A-Z]+)*[ \t]+\(code[ \t]+\d{3}\):[ \t]*\S.*$/.test(line)
    ? new AcpAssistantTextError(line)
    : undefined;
}
