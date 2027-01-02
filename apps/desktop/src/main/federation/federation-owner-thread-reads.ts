import { withAcpReplayReadScope } from "../diagnostics/acp-replay-diagnostics";
import { ownerHistory } from "../app-server/owner-capabilities";
import type {
  AppServerBackendKind,
  AppServerReadThreadResponse,
  AppServerThreadMessage,
  AppServerThreadReplay,
} from "@pwragent/shared/contracts/normalized-app-server";
import type { DesktopBackendRegistry } from "../app-server/backend-registry";
import { toThreadReadEvaluation } from "../app-server/thread-usage-math";
import { getMainLogger } from "../log";
import { findAssistantMessageForText } from "../messaging/find-assistant-reply-message";
import { materializeTranscriptImageUrlsForRenderer } from "../transcript-images";
import type {
  FederationReadTurnAssistantReplyRequest,
  FederationReadTurnAssistantReplyResponse,
} from "./federation-backend-bridge";
import {
  pickRegistryReadThreadRequest,
  type FederationThreadReadData,
  type FederationThreadReadRequest,
} from "./federation-thread-read";

const log = getMainLogger("pwragent:federation-owner-thread-reads");

export type TurnAssistantReplyMessageFieldPolicy = "include" | "omit";

/**
 * Exhaustive wire projection policy for `backend.readTurnAssistantReply`.
 * Adding a new field to `AppServerThreadMessage` fails typecheck until its
 * disposition for federated turn-reply messaging lookups is declared here.
 */
export const TURN_ASSISTANT_REPLY_MESSAGE_POLICY = {
  id: "include",
  role: "include",
  text: "include",
  parts: "include",
  delivery: "omit",
  questions: "omit",
  origin: "omit",
  createdAt: "omit",
  memoryCitation: "omit",
  startedAtMs: "omit",
  completedAtMs: "omit",
} as const satisfies Record<
  keyof AppServerThreadMessage,
  TurnAssistantReplyMessageFieldPolicy
>;

const TURN_ASSISTANT_REPLY_INCLUDED_KEYS = (
  Object.keys(TURN_ASSISTANT_REPLY_MESSAGE_POLICY) as Array<keyof AppServerThreadMessage>
).filter((key) => TURN_ASSISTANT_REPLY_MESSAGE_POLICY[key] === "include");

/** Projects a transcript message to the fields returned by `backend.readTurnAssistantReply`. */
export function pickTurnAssistantReplyMessage(
  found: AppServerThreadMessage,
): AppServerThreadMessage {
  const projected: Record<string, unknown> = {};
  for (const key of TURN_ASSISTANT_REPLY_INCLUDED_KEYS) {
    const value = found[key];
    if (value !== undefined) {
      projected[key] = value;
    }
  }
  return projected as AppServerThreadMessage;
}

/** The registry reads an owner answers a peer's transcript requests with. */
export type FederationOwnerThreadReadRegistry = Pick<
  DesktopBackendRegistry,
  | "getThreadTranscriptImageRoots"
  | "getThreadTranscriptRelativeLinkBase"
  | "readThread"
  | "readThreadTurnReplay"
>;

/**
 * Owner-local images in a peer's read become `pwragent-image://` URLs this
 * owner serves through `backend.readTranscriptImage`. Markdown-linked files
 * live on this machine's disk, so only the owner can materialize them.
 */
export async function materializeTranscriptImagesForPeer(
  registry: FederationOwnerThreadReadRegistry,
  thread: { backend: AppServerBackendKind; threadId: string },
  response: AppServerReadThreadResponse,
): Promise<AppServerReadThreadResponse> {
  return await materializeTranscriptImageUrlsForRenderer(response, {}, {
    includeTemporaryImageRoots: true,
    resolveApprovedLocalImageRoots: () => registry.getThreadTranscriptImageRoots({
      backend: thread.backend,
      threadId: thread.threadId,
    }),
    resolveRelativeImageLinkBase: () => registry.getThreadTranscriptRelativeLinkBase({
      backend: thread.backend,
      threadId: thread.threadId,
    }),
  });
}

/** A peer's `backend.readThread`, answered from this owner's registry. */
export async function readThreadForPeer(
  registry: FederationOwnerThreadReadRegistry,
  request: FederationThreadReadRequest,
): Promise<FederationThreadReadData> {
  const backend = request.backend ?? "codex";
  const includeAccounting = request.includeEvaluation === true ? true : request.includeAccounting;
  const response = await withAcpReplayReadScope(
    {
      caller: "federation-peer",
      resource: request.display?.resource ?? "data",
      readReason: request.readReason,
    },
    () => ownerHistory(registry).readThread({
      ...pickRegistryReadThreadRequest(request),
      backend,
      ...(includeAccounting !== undefined ? { includeAccounting } : {}),
    }),
    { overrideCaller: true },
  );
  const read = await materializeTranscriptImagesForPeer(
    registry,
    { backend, threadId: request.threadId },
    response,
  );
  if (request.includeEvaluation !== true) return read;
  const { pricing: _pricing, toolAccounting: _toolAccounting, ...transcript } = read;
  return { ...transcript, evaluation: toThreadReadEvaluation(read) };
}

/**
 * A peer's `backend.readTurnAssistantReply`: the reply one finished turn
 * wrote, from that turn alone. A messaging gateway asked for a 20-turn page
 * at every bound turn end to find this one message. One turn's replay carries
 * the parts a page would, including the turn's tool screenshots.
 */
export async function readTurnAssistantReplyForPeer(
  registry: FederationOwnerThreadReadRegistry,
  request: FederationReadTurnAssistantReplyRequest,
): Promise<FederationReadTurnAssistantReplyResponse> {
  // Only Codex reads a single turn. Another backend's reply, or one whose
  // turn read failed, is found in the last page, as the gateway's transcript
  // read found it, but only the message crosses the wire.
  let replay: AppServerThreadReplay | undefined;
  try {
    replay = await registry.readThreadTurnReplay({
      backend: request.backend,
      threadId: request.threadId,
      turnId: request.turnId,
    });
  } catch (error) {
    log.warn("peer reply turn read failed; reading the last page", {
      backend: request.backend,
      error: error instanceof Error ? error.message : String(error),
      threadId: request.threadId,
      turnId: request.turnId,
    });
  }
  replay ??= (await withAcpReplayReadScope(
    { caller: "federation-reply", resource: "data" },
    () => registry.readThread({
      backend: request.backend,
      includeAccounting: false,
      limit: 20,
      threadId: request.threadId,
      viewOnly: true,
    }),
    { overrideCaller: true },
  )).replay;
  // The text only picks among this turn's own messages. Materializing the
  // peer's text instead would let it name files on this machine.
  const found = findAssistantMessageForText(
    replay,
    request.text,
    request.itemId,
    request.turnId,
  );
  if (!found) {
    return { message: null };
  }
  const message = pickTurnAssistantReplyMessage(found);
  const materialized = await materializeTranscriptImagesForPeer(
    registry,
    { backend: request.backend, threadId: request.threadId },
    {
      backend: request.backend,
      fetchedAt: Date.now(),
      threadId: request.threadId,
      replay: {
        entries: [],
        messages: [message],
        pagination: { supportsPagination: false, hasPreviousPage: false },
      },
    },
  );
  return { message: materialized.replay.messages[0] ?? null };
}
