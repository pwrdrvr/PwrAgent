import type { FederationCapability } from "./federation";
import type { UnbindMessagingThreadRequest } from "./messaging";
import { isAppServerBackendKind, type NavigationThreadSummary } from "./navigation";
import type { AppServerBackendKind } from "./normalized-app-server";

/**
 * The owner answers `backend.revokeThreadMessagingBindingV1`: it revokes one
 * messaging binding of a thread it owns, through the same pipeline as its own
 * window's Unbind, for a viewer it grants `turn_control`. A viewer offers no
 * Unbind on an older owner's threads.
 */
export const MESSAGING_BINDING_REVOKE_FEDERATION_CAPABILITY =
  "messaging_binding_revoke_v1" satisfies FederationCapability;

/** What a viewer hears when the owning instance predates a peer's Unbind. */
export const MESSAGING_BINDING_REVOKE_UNSUPPORTED_MESSAGE =
  "Update PwrAgent on the owning instance to unbind its messaging conversations from here.";

/** What a viewer hears when the owner does not grant it turn control. */
export const MESSAGING_BINDING_REVOKE_FORBIDDEN_MESSAGE =
  "The owning instance does not let this one unbind its messaging conversations.";

/** What a viewer hears when the owning instance cannot be reached. */
export const MESSAGING_BINDING_REVOKE_OFFLINE_MESSAGE =
  "The owning instance is offline. Unbind the conversation once it reconnects.";

/** What a viewer hears when the owner took the request but not its result. */
export const MESSAGING_BINDING_REVOKE_UNCONFIRMED_MESSAGE =
  "The owning instance did not confirm the unbind. Check whether the conversation is still bound, then try again.";

/**
 * How each field of a desktop Unbind reaches the instance that revokes it.
 * `forward` fields travel to a peer owner as its request, and the owner
 * validates each one. `viewer_only` fields route the request on this
 * machine and never leave it: a target would send the request on again.
 */
export const UNBIND_MESSAGING_THREAD_FIELD_POLICY = {
  bindingId: "forward",
  connectionId: "forward",
  backend: "forward",
  threadId: "forward",
  federationTarget: "viewer_only",
} as const satisfies Record<keyof Required<UnbindMessagingThreadRequest>, "forward" | "viewer_only">;

type UnbindFieldPolicy = typeof UNBIND_MESSAGING_THREAD_FIELD_POLICY;

export type ForwardedUnbindMessagingThreadField = {
  [K in keyof UnbindFieldPolicy]: UnbindFieldPolicy[K] extends "forward" ? K : never;
}[keyof UnbindFieldPolicy];

/**
 * What a viewer sends `backend.revokeThreadMessagingBindingV1`: the forwarded
 * fields, with the thread required so the owner can check the binding is one
 * its own row for that thread shows.
 */
export type FederationRevokeThreadMessagingBindingRequestV1 =
  Pick<UnbindMessagingThreadRequest, ForwardedUnbindMessagingThreadField>
  & Required<Pick<UnbindMessagingThreadRequest, "backend" | "threadId">>;

/** The owner's answer. Its refusals arrive as Federation errors instead. */
export type FederationRevokeThreadMessagingBindingResultV1 = {
  /**
   * `revoked`: the owner retired the binding. `not_found`: the owner has no
   * active binding with that id on that thread, so it was already unbound.
   */
  outcome: "revoked" | "not_found";
  /** The owner's platform adapter posted its "Thread detached" confirmation. */
  notifiedPlatform: boolean;
};

/** Longest identifier either side accepts; real ones are far shorter. */
const MAX_IDENTIFIER_LENGTH = 1024;

type FieldRead<T> = { ok: true; value: T | undefined } | { ok: false };

function identifier(required: boolean) {
  return (value: unknown): FieldRead<string> => {
    if (value === undefined) return required ? { ok: false } : { ok: true, value: undefined };
    return typeof value === "string" && value.length > 0 && value.length <= MAX_IDENTIFIER_LENGTH
      ? { ok: true, value }
      : { ok: false };
  };
}

function backendKind(value: unknown): FieldRead<AppServerBackendKind> {
  return typeof value === "string" && isAppServerBackendKind(value) ? { ok: true, value } : { ok: false };
}

// One reader per forwarded field. A field the policy forwards cannot compile
// without a way to validate it here.
const FORWARDED_FIELD_READERS = {
  bindingId: identifier(true),
  connectionId: identifier(false),
  backend: backendKind,
  threadId: identifier(true),
} as const satisfies Record<ForwardedUnbindMessagingThreadField, (value: unknown) => FieldRead<unknown>>;

const FORWARDED_FIELDS = (Object.keys(UNBIND_MESSAGING_THREAD_FIELD_POLICY) as Array<keyof UnbindFieldPolicy>)
  .filter((field): field is ForwardedUnbindMessagingThreadField =>
    UNBIND_MESSAGING_THREAD_FIELD_POLICY[field] === "forward");

/**
 * The owner request a value carries, or undefined when a forwarded field is
 * missing or malformed. It copies only the fields the policy forwards, so the
 * viewer applies it before sending and the owner applies it on arrival: a
 * viewer-only field never leaves, and nothing else a peer sends survives.
 */
export function readFederationRevokeThreadMessagingBindingRequest(
  value: unknown,
): FederationRevokeThreadMessagingBindingRequestV1 | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const input = value as Record<string, unknown>;
  const request: Record<string, unknown> = {};
  for (const field of FORWARDED_FIELDS) {
    const read = FORWARDED_FIELD_READERS[field](input[field]);
    if (!read.ok) return undefined;
    if (read.value !== undefined) request[field] = read.value;
  }
  return request as FederationRevokeThreadMessagingBindingRequestV1;
}

/**
 * Whether an owner advertising these capabilities takes Unbind from this
 * machine: it answers the request and lets this machine control its threads,
 * the grant archiving (which also revokes bindings) needs.
 */
export function ownerTakesMessagingUnbind(capabilities: readonly string[] | undefined): boolean {
  return capabilities?.includes(MESSAGING_BINDING_REVOKE_FEDERATION_CAPABILITY) === true
    && capabilities.includes("turn_control");
}

/**
 * Whether a row's menu offers Unbind for its bindings. In this instance's own
 * windows (`windowOwnerTakesUnbind` undefined) a local row always does and a
 * peer's row does while that peer is connected and takes Unbind. In a peer's
 * window, the window's owner decides for every row: the bindings it shows are
 * that owner's.
 */
export function messagingUnbindOffered(
  thread: Pick<NavigationThreadSummary, "federation" | "messagingBindings">,
  windowOwnerTakesUnbind?: boolean,
): boolean {
  if ((thread.messagingBindings?.length ?? 0) === 0) return false;
  if (windowOwnerTakesUnbind !== undefined) return windowOwnerTakesUnbind;
  const federation = thread.federation;
  if (!federation || federation.ref.target.scope !== "remote") return true;
  return federation.peerStatus === "connected" && ownerTakesMessagingUnbind(federation.capabilities);
}
