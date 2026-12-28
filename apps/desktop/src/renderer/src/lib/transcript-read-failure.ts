import { WireErrorCode as Code, wireRetryable } from "@pwragent/shared/contracts/pwf3";
import { typedNavigationCode } from "../../../shared/navigation-ipc-result";

type Read = "latest" | "older" | "details" | "restart";

export type TranscriptReadFailure = {
  diagnostic: string;
  message: string;
  retry?: () => Promise<void>;
};

// Cache data only. Bind actions to the current owner and selection at render
// time so an error in an inactive session never keeps a live reader alive.
export type FailedTranscriptRead = Pick<TranscriptReadFailure, "diagnostic" | "message"> & { action?: Read };

export function failedTranscriptRead(error: unknown, read: Read, remote: boolean): FailedTranscriptRead {
  const diagnostic = error instanceof Error ? error.message : String(error);
  // Local providers can give actionable instructions, such as signing in.
  // Keep those without Electron's method prefix or a speculative wire code.
  if (!remote) {
    const message = diagnostic.replace(/^Error invoking remote method 'app-server:read-thread': (?:Error: )?/, "");
    return { diagnostic, message: message || "Couldn’t load this conversation.", action: read };
  }
  const code = typedNavigationCode(error);
  const expired = read === "older" && (code === Code.ERR_CURSOR_EXPIRED || code === Code.ERR_ANCHOR_NOT_FOUND);
  const message = expired ? "History changed. Reload the latest messages to continue."
    : code === Code.ERR_SCOPE_DENIED ? "You don’t have access to this thread."
    : code === Code.ERR_OVERLOADED_BUSY ? "The owner is busy. Messages couldn’t load."
    : code === Code.ERR_DEADLINE_EXCEEDED ? "The owner didn’t respond in time."
    : read === "older" ? "Couldn’t load earlier messages."
    : read === "details" ? "Couldn’t load message details."
    : "Couldn’t load this conversation.";
  // Expired positions cannot be sent again. An explicit Retry starts a
  // new page, and a failed restart must still avoid the old cursor.
  const retryable = code === undefined || (wireRetryable[code]
    && !(error instanceof Error && "retryable" in error && error.retryable === false));
  return { diagnostic, message, action: expired ? "restart" : retryable ? read : undefined };
}
