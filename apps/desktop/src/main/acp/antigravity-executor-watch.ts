import { antigravityWorkerConversationId } from "./acp-subagents.js";
import { AcpAssistantTextError } from "./acp-assistant-text-error.js";

export class AntigravityExecutorError extends AcpAssistantTextError {
  override readonly sessionMessage = "Antigravity reported an executor error.";
  promptStillOpen = false;
}

const notice = "agent executor error: expected pending tool step at index ";
const status = ", got status CORTEX_STEP_STATUS_CANCELED";

function scheduleExpiry(expire: () => void): () => void {
  // A diagnostic is weaker evidence than an explicit ACP terminal update.
  const timer = setTimeout(expire, 30_000);
  timer.unref?.();
  return () => clearTimeout(timer);
}

// One per prompt owner, including a replacement after an Antigravity steer.
// Only a standalone notice for the immediately preceding step can arm it.
export class AntigravityExecutorWatch {
  private step?: string;
  private candidate?: string;
  private clear?: () => void;
  private readonly expiry = Promise.withResolvers<AntigravityExecutorError>();
  readonly expired = this.expiry.promise.then(() => "expired" as const);
  error?: AntigravityExecutorError;

  constructor(private readonly schedule: (expire: () => void) => () => void = scheduleExpiry) {}

  observe(kind: unknown, update: Record<string, unknown>, text?: string): boolean {
    if (kind === "agent_message_chunk" && text) {
      return this.append(update.messageId ?? update.message_id, text);
    }
    if (kind === "agent_thought_chunk") {
      this.progress();
    } else if (kind === "tool_call" || kind === "tool_call_update") {
      // A worker's activity cannot establish recovery of its parent.
      if (antigravityWorkerConversationId(update)) return false;
      if (kind === "tool_call" || update.status === "in_progress") this.progress();
      else this.extend();
    }
    return true;
  }

  // Helper and control calls have no tracked turn to finalize. Preserve
  // their ordinary stop reasons and reject only a silent, still-open RPC.
  guard<T>(prompt: Promise<T>): Promise<T> {
    return Promise.race([prompt, this.expiry.promise.then(error => { throw error; })]);
  }

  // Return false while the chunk might be the diagnostic itself. It cannot
  // confirm delivery of a pending steer without other evidence.
  append(id: unknown, text: string): boolean {
    if (!text || (this.error && !text.trim())) return false;
    if (typeof id === "string" && id !== this.step) {
      this.step = id;
      this.candidate = /^step-\d+$/.test(id) ? "" : undefined;
    }
    this.disarm();
    if (this.candidate === undefined || this.candidate.length + text.length > 160) {
      this.candidate = undefined;
      return true;
    }
    this.candidate += text;
    const message = this.candidate.trim();
    const expected = notice + (Number(this.step?.slice(5)) - 1) + status;
    const body = message.replace(/^⚠️? /, "");
    if (body !== message && body === expected) {
      this.error = new AntigravityExecutorError(message);
      this.arm();
      return false;
    }
    if (!message || message === "⚠" || message === "⚠️" || (body !== message && expected.startsWith(body))) return false;
    this.candidate = undefined;
    return true;
  }

  progress(): void {
    this.candidate = undefined;
    this.disarm();
  }

  // Activity that does not prove recovery only restarts a running deadline.
  private extend(): void {
    if (!this.clear) return;
    this.pause();
    this.arm();
  }

  private disarm(): void {
    this.pause();
    this.error = undefined;
  }

  pause(): void {
    this.clear?.();
    this.clear = undefined;
  }

  arm(): void {
    const error = this.error;
    if (!error || this.clear) return;
    const clear = this.schedule(() => {
      if (this.clear !== clear) return;
      this.pause();
      error.promptStillOpen = true;
      this.expiry.resolve(error);
    });
    this.clear = clear;
  }
}
