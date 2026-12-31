import type { AcpBackendId } from "@pwragent/shared/contracts/normalized-app-server";

export class AcpAssistantTextError extends Error {
  // The original line belongs in notifications and rollout history only.
  readonly sessionMessage: string = "Antigravity reported an API error.";
}

// The final message can start a warning even when padding at a message
// boundary suppresses the paragraph break in the combined output.
export class AcpAssistantReply {
  text = "";
  private messageId?: string;
  private messageStart = 0;
  private lastNonblankStart?: number;
  private endsWithWhitespace = false;

  // Helpers preserve literal deltas and count only provider text towards limits.
  appendHelperChunk(update: Record<string, unknown>, chunk: string): void {
    this.append(update.messageId ?? update.message_id, chunk);
  }

  appendTrackedChunk(id: string, chunk: string): void {
    if (this.messageId && this.messageId !== id && !this.endsWithWhitespace && !/^\s/.test(chunk)) {
      this.text += "\n\n";
    }
    this.append(id, chunk);
    this.endsWithWhitespace = /\s$/.test(chunk);
  }

  private append(id: unknown, chunk: string): void {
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

  get hasText(): boolean {
    return this.lastNonblankStart !== undefined;
  }

  useFallback(text: string): void {
    if (this.hasText) return;
    this.text = text;
    this.lastNonblankStart = /\S/.test(text) ? 0 : undefined;
    this.endsWithWhitespace = /\s$/.test(text);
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
