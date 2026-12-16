export const OPENCODE_SESSION_PLUGIN_FILENAME = "pwragent-session-plugin.mjs";
export const OPENCODE_SESSION_SIGNAL_METHOD = "_pwragent/opencode/session_signal";
export const OPENCODE_SESSION_SIGNAL_PREFIX = "PWRAGENT_OPENCODE_SESSION ";

/** Retain only a bounded partial line when stderr splits a signal across reads. */
export function readOpenCodeSessionSignals(onSignal: (signal: Record<string, unknown>) => void): (chunk: string) => void {
  let pending = "";
  let discard = false;
  return (chunk) => {
    const lines = chunk.split("\n");
    for (const [index, part] of lines.entries()) {
      if (!discard && pending.length + part.length <= 1_024) {
        pending += part;
      } else {
        discard = true;
        pending = "";
      }
      if (index === lines.length - 1) break;
      const line = pending;
      pending = "";
      discard = false;
      if (!line.startsWith(OPENCODE_SESSION_SIGNAL_PREFIX)) continue;
      let signal: unknown;
      try {
        signal = JSON.parse(line.slice(OPENCODE_SESSION_SIGNAL_PREFIX.length));
      } catch {
        continue;
      }
      if (signal !== null && typeof signal === "object" && !Array.isArray(signal)) {
        onSignal(signal as Record<string, unknown>);
      }
    }
  };
}

export function buildOpenCodeSessionPluginSource(): string {
  return String.raw`import { homedir } from "node:os";

const signalPrefix = ${JSON.stringify(OPENCODE_SESSION_SIGNAL_PREFIX)};

function emit(signal) {
  process.stderr.write(signalPrefix + JSON.stringify(signal) + "\n");
}

function localReferences(text, home) {
  return text.replace(/\[@[^\[\]\r\n]+\]\(([^()\r\n]+)\)/g, (link, target) => {
    // Check the encoded destination before decoding it, so an ordinary link
    // or a path that only looks absolute after decoding stays ordinary text.
    if (!/^(?:~(?:\/|$)|\/|[A-Za-z]:(?:[\/\\]|%5c)|%5c%5c)/i.test(target)) return link;
    let pathname;
    try {
      pathname = decodeURIComponent(target);
    } catch {
      return link;
    }
    if (/[\x00-\x1f\x7f]/.test(pathname)) return link;
    if (pathname.startsWith("~")) pathname = home + pathname.slice(1);
    return link + " [local path: " + JSON.stringify(pathname) + "]";
  });
}

function isFreeUsageLimit(message) {
  return typeof message === "string" && /^Free usage limit reached\b/i.test(message.trim());
}

function failureReason(error) {
  if (error?.name === "ProviderAuthError") return "provider-auth";
  if (error?.name !== "APIError") return;
  const status = error.data?.statusCode;
  if (isFreeUsageLimit(error.data?.message)) {
    return "free-usage-limit";
  }
  if (status === 429) return "rate-limit";
  if (status === 401 || status === 403) return "provider-auth";
  return "provider-request";
}

export const PwrAgentSession = async ({ client, directory } = {}) => {
  const home = homedir().replace(/[/\\]+$/, "");
  // OpenCode reconstructs the history on each model step. Keep the newest
  // reference-bearing parts of a few sessions, keyed by their native part IDs.
  const sessionReferences = new Map();
  return {
    event: async ({ event }) => {
      if (event.type === "session.error") {
        const { sessionID, error } = event.properties;
        const reason = failureReason(error);
        if (sessionID && reason) emit({ sessionId: sessionID, kind: "failure", reason });
      }
      if (event.type === "session.status") {
        const { sessionID, status } = event.properties;
        if (sessionID && status?.type === "retry") {
          emit({
            sessionId: sessionID,
            kind: "retry",
            attempt: status.attempt,
            next: status.next,
            reason: isFreeUsageLimit(status.message) ? "free-usage-limit" : "provider-request",
          });
        }
      }
      if (event.type === "message.updated") {
        const { info } = event.properties;
        if (info?.role === "assistant" && info.summary === true && info.sessionID && info.id) {
          emit({ sessionId: info.sessionID, kind: "summary", messageId: info.id });
        }
      }
      if (event.type === "session.compacted" && event.properties.sessionID) {
        emit({ sessionId: event.properties.sessionID, kind: "compacted" });
      }
    },
    "experimental.session.compacting": async (_input, output) => {
      output.context.push(
        "Preserve the operator's last actual request and its scope. Record any unanswered question or " +
        "pending operator decision. A synthetic context continuation never supplies that decision.",
      );
    },
    "experimental.compaction.autocontinue": async ({ sessionID }, output) => {
      // Keep a checkpoint but do not restart after a completed answer. If
      // OpenCode compacted between tool calls, the unfinished work can resume.
      const response = await client?.session.messages({
        path: { id: sessionID },
        query: { directory, limit: 12 },
      }).catch(() => undefined);
      const history = response?.data;
      if (!Array.isArray(history)) return;
      for (let i = history.length - 1; i >= 0; i--) {
        const { info, parts } = history[i];
        if (info.role === "user") {
          // Skip OpenCode's compaction marker and continuations, but stop at
          // a real request. A final answer to an older request means nothing.
          if (parts.every((part) => part.type === "compaction" || part.synthetic === true)) continue;
          return;
        }
        if (info.role !== "assistant" || info.summary) continue;
        if (info.finish === "stop" && !info.error
          && parts.some((part) => part.type === "text" && part.text?.trim())
          && parts.every((part) => part.type !== "tool")) {
          output.enabled = false;
        }
        return;
      }
    },
    "experimental.chat.messages.transform": async (_input, output) => {
      const sessionID = output.messages.at(-1)?.info.sessionID;
      const previous = sessionReferences.get(sessionID);
      const references = new Map();
      for (let index = output.messages.length - 1; index >= 0; index--) {
        const message = output.messages[index];
        if (message.info.role !== "user") continue;
        let parts;
        for (let partIndex = message.parts.length - 1; partIndex >= 0; partIndex--) {
          const part = message.parts[partIndex];
          if (part.type !== "text") continue;
          let text;
          if (part.synthetic === true && part.metadata?.compaction_continue === true) {
            text = "OpenCode generated this after context compaction. This is not an operator reply. " +
              "If you are still waiting for the operator to answer or authorize a change, stop and wait. " +
              "Otherwise stay within the original request.\n\n" + part.text;
          } else if (part.text.includes("[@")) {
            const cached = previous?.get(part.id);
            const reference = cached?.text === part.text ? cached : {
              text: part.text,
              expanded: localReferences(part.text, home),
            };
            if (part.id && references.size < 128 && reference.expanded.length <= 4_096) {
              references.set(part.id, reference);
            }
            text = reference.expanded;
          }
          if (text === undefined || text === part.text) continue;
          parts ??= message.parts.slice();
          parts[partIndex] = { ...part, text };
        }
        if (parts) output.messages[index] = { ...message, parts };
      }
      sessionReferences.delete(sessionID);
      if (references.size === 0) return;
      if (sessionReferences.size === 4) sessionReferences.delete(sessionReferences.keys().next().value);
      sessionReferences.set(sessionID, references);
    },
  };
};
`;
}
