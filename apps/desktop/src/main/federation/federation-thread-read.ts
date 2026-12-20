import { isDeepStrictEqual } from "node:util";
import type {
  AppServerReadThreadRequest,
  AppServerReadThreadResponse,
  AppServerThreadMessage,
} from "@pwragent/shared/contracts/normalized-app-server";
import type { ThreadReadResult } from "@pwragent/shared/contracts/thread-tools";

type MessageReference = { entryIndex: number; fields: string[] };
type TextReference = { messageIndex: number };

export type FederationThreadReadRequest = AppServerReadThreadRequest & {
  /** Attach the compact Agent read_thread evaluation instead of accounting details. */
  includeEvaluation?: true;
};

export type FederationThreadReadRequestFieldPolicy =
  /** Forwarded across RPC and into `registry.readThread`, and part of in-flight dedup keys. */
  | "forward"
  /** Forwarded across RPC and part of dedup keys; applied by `conditionalThreadRead` rather than `registry.readThread`. */
  | "conditional"
  /** Owner-side evaluation projection handled by `readThreadForPeer`, and part of dedup keys. */
  | "owner_evaluation"
  /** Viewer-side routing only; stripped before RPC, registry read, and dedup keys. */
  | "viewer_routing";

/**
 * Exhaustive transport and deduplication policy for every `FederationThreadReadRequest`
 * (and therefore every `AppServerReadThreadRequest`) field. Adding a new request field
 * fails typecheck until its forwarding and dedup disposition is declared here.
 */
export const FEDERATION_THREAD_READ_REQUEST_POLICY = {
  backend: "forward",
  threadId: "forward",
  display: "forward",
  countsAsActivity: "forward",
  allowProviderWake: "forward",
  readReason: "forward",
  includeTurns: "forward",
  includeAccounting: "forward",
  includeAllToolInvocations: "forward",
  before: "forward",
  limit: "forward",
  viewOnly: "forward",
  knownRevision: "conditional",
  knownPrefixes: "conditional",
  includeEvaluation: "owner_evaluation",
  federationTarget: "viewer_routing",
} as const satisfies Record<
  keyof FederationThreadReadRequest,
  FederationThreadReadRequestFieldPolicy
>;

type PolicyKeys<P extends FederationThreadReadRequestFieldPolicy> = {
  [K in keyof typeof FEDERATION_THREAD_READ_REQUEST_POLICY]: (typeof FEDERATION_THREAD_READ_REQUEST_POLICY)[K] extends P
    ? K
    : never;
}[keyof typeof FEDERATION_THREAD_READ_REQUEST_POLICY];

const ALL_THREAD_READ_REQUEST_KEYS = Object.keys(
  FEDERATION_THREAD_READ_REQUEST_POLICY,
) as Array<keyof FederationThreadReadRequest>;

const REGISTRY_READ_THREAD_KEYS = ALL_THREAD_READ_REQUEST_KEYS.filter(
  (key): key is PolicyKeys<"forward"> =>
    FEDERATION_THREAD_READ_REQUEST_POLICY[key] === "forward",
);

const REMOTE_RPC_READ_THREAD_KEYS = ALL_THREAD_READ_REQUEST_KEYS.filter(
  (key): key is PolicyKeys<"forward" | "conditional" | "owner_evaluation"> =>
    FEDERATION_THREAD_READ_REQUEST_POLICY[key] !== "viewer_routing",
);

/** Picks every request field that crosses a remote `backend.readThread` RPC call. */
export function pickRemoteReadThreadRequest(
  request: FederationThreadReadRequest,
): Omit<FederationThreadReadRequest, PolicyKeys<"viewer_routing">> {
  const picked: Record<string, unknown> = {};
  for (const key of REMOTE_RPC_READ_THREAD_KEYS) {
    if (!Object.hasOwn(request, key)) {
      continue;
    }
    const value = request[key];
    if (value !== undefined) {
      picked[key] = value;
    }
  }
  return picked as Omit<FederationThreadReadRequest, PolicyKeys<"viewer_routing">>;
}

/** Picks every request field forwarded into `DesktopBackendRegistry.readThread`. */
export function pickRegistryReadThreadRequest(
  request: FederationThreadReadRequest,
): Pick<FederationThreadReadRequest, PolicyKeys<"forward">> {
  const picked: Record<string, unknown> = {};
  for (const key of REGISTRY_READ_THREAD_KEYS) {
    if (!Object.hasOwn(request, key)) {
      continue;
    }
    const value = request[key];
    if (value !== undefined) {
      picked[key] = value;
    }
  }
  return picked as Pick<FederationThreadReadRequest, PolicyKeys<"forward">>;
}

/** Stable in-flight deduplication key covering every non-routing request field. */
export function federationReadThreadDedupKey(
  request: FederationThreadReadRequest,
): string {
  return JSON.stringify(
    REMOTE_RPC_READ_THREAD_KEYS.map((key) => (Object.hasOwn(request, key) ? request[key] : undefined)),
  );
}

export type FederationThreadReadData = AppServerReadThreadResponse & {
  evaluation?: ThreadReadResult["evaluation"];
};

/** A replay carries message content once, in its ordered transcript entries. */
export type FederationThreadReadResponse = Omit<FederationThreadReadData, "replay"> & {
  replay: Omit<AppServerReadThreadResponse["replay"], "messages" | "lastUserMessage" | "lastAssistantMessage"> & {
    messages: Array<AppServerThreadMessage | MessageReference>;
    lastUserMessage?: string | TextReference;
    lastAssistantMessage?: string | TextReference;
  };
};

export function projectFederationThreadRead(response: FederationThreadReadData): FederationThreadReadResponse {
  const entries = response.replay.entries;
  const byId = new Map(entries.map((entry, index) => [entry.id, index]));
  const messages = response.replay.messages.map((message): AppServerThreadMessage | MessageReference => {
    const entryIndex = byId.get(message.id);
    if (entryIndex === undefined) return message;
    const entry = entries[entryIndex];
    if (entry.type !== "message") return message;
    const fields = Object.keys(message).filter((field) => Reflect.get(message, field) !== undefined);
    // Preserve the exact message shape, including omitted optional fields.
    // Standalone messages or messages differing from their entry stay inline.
    if (!fields.every((field) => isDeepStrictEqual(
      Reflect.get(message, field), Reflect.get(entry, field),
    ))) return message;
    const reference = { entryIndex, fields };
    return JSON.stringify(reference).length < JSON.stringify(message).length ? reference : message;
  });
  const textReference = (text: string | undefined): string | TextReference | undefined => {
    if (text === undefined) return undefined;
    const messageIndex = response.replay.messages.findIndex((message) => message.text === text);
    const reference = { messageIndex };
    return messageIndex >= 0 && JSON.stringify(reference).length < JSON.stringify(text).length ? reference : text;
  };
  return {
    ...response,
    replay: {
      ...response.replay,
      messages,
      ...(response.replay.lastUserMessage !== undefined ? { lastUserMessage: textReference(response.replay.lastUserMessage) } : {}),
      ...(response.replay.lastAssistantMessage !== undefined ? { lastAssistantMessage: textReference(response.replay.lastAssistantMessage) } : {}),
    },
  };
}

function isMessageReference(
  value: AppServerThreadMessage | MessageReference,
): value is MessageReference {
  return Object.hasOwn(value, "entryIndex");
}

export function materializeFederationThreadRead(response: FederationThreadReadResponse): FederationThreadReadData {
  const { lastUserMessage, lastAssistantMessage, ...replay } = response.replay;
  const messages = response.replay.messages.map((message): AppServerThreadMessage => {
    if (!message || typeof message !== "object" || Array.isArray(message)) {
      throw new Error("Invalid federation transcript message reference.");
    }
    if (!isMessageReference(message)) return message;
    const entry = Number.isInteger(message.entryIndex) && message.entryIndex >= 0
      ? response.replay.entries[message.entryIndex]
      : undefined;
    if (!entry || entry.type !== "message"
      || !Array.isArray(message.fields)
      || !["id", "role", "text"].every((field) => message.fields.includes(field))
      || !message.fields.every((field) => typeof field === "string" && Object.hasOwn(entry, field)
        && !["__proto__", "constructor", "prototype"].includes(field))) {
      throw new Error("Invalid federation transcript message reference.");
    }
    return Object.fromEntries(message.fields.map((field) => [field, Reflect.get(entry, field)])) as AppServerThreadMessage;
  });
  const text = (value: string | TextReference | undefined): string | undefined => {
    if (value === undefined || typeof value === "string") return value;
    if (!value || typeof value !== "object" || Array.isArray(value)
      || !Number.isInteger(value.messageIndex) || value.messageIndex < 0
      || !messages[value.messageIndex]) {
      throw new Error("Invalid federation transcript text reference.");
    }
    return messages[value.messageIndex].text;
  };
  return {
    ...response,
    replay: {
      ...replay,
      messages,
      ...(lastUserMessage !== undefined ? { lastUserMessage: text(lastUserMessage) } : {}),
      ...(lastAssistantMessage !== undefined ? { lastAssistantMessage: text(lastAssistantMessage) } : {}),
    },
  };
}
