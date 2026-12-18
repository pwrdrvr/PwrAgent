export const OPENCODE_SESSION_PLUGIN_FILENAME = "pwragent-session-plugin.mjs";
export const OPENCODE_SESSION_SIGNAL_METHOD = "_pwragent/opencode/session_signal";
export const OPENCODE_PROMPT_ID_META = "pwragentOpenCodePromptId";
const OPENCODE_PROMPT_MARKER = "PWRAGENT_OPENCODE_PROMPT ";

export function prepareOpenCodePrompt(params: Record<string, unknown>, pluginLoaded: boolean): Record<string, unknown> {
  const { _meta, prompt, ...request } = params;
  if (!_meta || typeof _meta !== "object" || Array.isArray(_meta)) return params;
  const { [OPENCODE_PROMPT_ID_META]: id, ...meta } = _meta as Record<string, unknown>;
  if (typeof id !== "string") return params;
  // OpenCode detects slash commands before calling chat.message. Leave their
  // arguments intact and let the ACP response report command errors.
  const tagged = pluginLoaded && Array.isArray(prompt) && !prompt
    .flatMap((block) => block?.type === "text" ? [block.text] : [])
    .join("").trimStart().startsWith("/");
  return {
    ...request,
    prompt: tagged ? [...prompt, { type: "text", text: OPENCODE_PROMPT_MARKER + id }] : prompt,
    ...(Object.keys(meta).length ? { _meta: meta } : {}),
  };
}

export function buildOpenCodeSessionPluginSource(): string {
  return String.raw`import { homedir } from "node:os";

const signalMethod = ${JSON.stringify(OPENCODE_SESSION_SIGNAL_METHOD)};
const promptMarker = ${JSON.stringify(OPENCODE_PROMPT_MARKER)};

function emit(signal) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: signalMethod, params: signal }) + "\n");
}

function remember(map, key, value, limit) {
  if (!map.has(key) && map.size === limit) map.delete(map.keys().next().value);
  map.set(key, value);
}

// ACP writes one complete JSON-RPC frame per call. Filter on the producer's
// side of stdout so the same native classification covers live and replayed
// chunks. While a lookup runs, later frames (including the response) wait.
export function createOpenCodeAcpWriter(write, readMessage) {
  const classifications = new Map();
  let pending;
  function record(info) {
    if (info?.role !== "assistant" || !info.id || !info.sessionID) return;
    remember(classifications, info.sessionID + ":" + info.id, info.summary === true, 512);
  }
  function send(chunk, encoding, callback) {
    const raw = typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    let frame;
    try { frame = JSON.parse(raw); } catch { return write(chunk, encoding, callback); }
    const { sessionId, update } = frame?.params ?? {};
    if (frame?.method !== "session/update" || update?.sessionUpdate !== "agent_message_chunk"
      || typeof sessionId !== "string" || typeof update.messageId !== "string") {
      return write(chunk, encoding, callback);
    }
    const key = sessionId + ":" + update.messageId;
    const complete = () => {
      if (classifications.get(key) !== true) return write(chunk, encoding, callback);
      const done = typeof encoding === "function" ? encoding : callback;
      if (done) queueMicrotask(done);
      return true;
    };
    if (classifications.has(key)) return complete();
    return readMessage(sessionId, update.messageId).then(record, () => undefined).then(() => {
      // Unknown metadata can occur with an incompatible provider. Limit
      // retries to one lookup per message while its chunks are streaming.
      if (!classifications.has(key)) remember(classifications, key, false, 512);
      complete();
    });
  }
  return {
    record,
    write(chunk, encoding, callback) {
      const result = pending
        ? pending.then(() => send(chunk, encoding, callback))
        : send(chunk, encoding, callback);
      if (typeof result === "boolean") return result;
      pending = result;
      const release = () => { if (pending === result) pending = undefined; };
      void result.then(release, release);
      return true;
    },
  };
}

let protocolWriter;

function installAcpWriter(client, directory) {
  if (process.env.OPENCODE_CLIENT !== "acp" || protocolWriter || !client?.session?.message) return;
  protocolWriter = createOpenCodeAcpWriter(process.stdout.write.bind(process.stdout), async (sessionId, messageId) => {
    const response = await client.session.message({
      path: { id: sessionId, messageID: messageId },
      query: { directory },
      signal: AbortSignal.timeout(2_000),
    });
    return response?.data?.info;
  });
  process.stdout.write = protocolWriter.write;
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
  installAcpWriter(client, directory);
  const home = homedir().replace(/[/\\]+$/, "");
  // OpenCode reconstructs the history on each model step. Keep the newest
  // reference-bearing parts of a few sessions, keyed by their native part IDs.
  const sessionReferences = new Map();
  const promptIds = new Map();
  const latestPrompts = new Map();
  return {
    "chat.message": async ({ sessionID }, { message, parts }) => {
      const marker = parts.at(-1);
      if (marker?.type !== "text" || !marker.text.startsWith(promptMarker)) return;
      const promptId = marker.text.slice(promptMarker.length);
      if (!/^[a-f0-9-]{36}$/.test(promptId)) return;
      parts.pop();
      remember(promptIds, message.id, promptId, 256);
      remember(latestPrompts, sessionID, promptId, 32);
    },
    event: async ({ event }) => {
      if (event.type === "session.status") {
        const { sessionID, status } = event.properties;
        const promptId = latestPrompts.get(sessionID);
        if (promptId && status?.type === "retry") {
          emit({
            sessionId: sessionID,
            promptId,
            kind: "retry",
            attempt: status.attempt,
            next: status.next,
            reason: isFreeUsageLimit(status.message) ? "free-usage-limit" : "provider-request",
          });
        }
      }
      if (event.type === "message.updated") {
        const { info } = event.properties;
        protocolWriter?.record(info);
        if (info?.role === "assistant" && info.sessionID && !info.summary) {
          // Session errors carry only a session ID. The failed assistant
          // message names its actual parent, including after a later prompt.
          const reason = failureReason(info.error);
          const promptId = promptIds.get(info.parentID);
          if (reason && promptId) emit({ sessionId: info.sessionID, kind: "failure", reason, promptId });
        }
      }
      if (event.type === "session.compacted" && event.properties.sessionID) {
        emit({ sessionId: event.properties.sessionID, kind: "compacted" });
      }
    },
    "experimental.session.compacting": async ({ sessionID }, output) => {
      if (sessionID) emit({ sessionId: sessionID, kind: "compacting" });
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
