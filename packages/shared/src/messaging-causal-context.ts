import type { AppServerThreadMessageOrigin, MessagingCausalSourceRef, ThreadExecutionMode } from "./contracts/normalized-app-server";

/** The messaging contact behind a turn, or the mark that none can be verified downstream. */
export type CausalMessagingContext = Pick<AppServerThreadMessageOrigin, "causalMessagingSource" | "causalMessagingAmbiguous">;

/** A contact's message, without the clearance that only admission reads. */
export function transcriptMessageOrigin<T extends AppServerThreadMessageOrigin | undefined>(origin: T): T {
  if (!origin?.fullAccessCleared) return origin;
  const { fullAccessCleared: _cleared, ...kept } = origin;
  return kept as T;
}

/** The turn would give a contact Full Access that messaging did not clear. */
export function refusesContactFullAccess(
  origin: Pick<AppServerThreadMessageOrigin, "kind" | "fullAccessCleared"> | undefined,
  mode: ThreadExecutionMode,
): boolean {
  return origin?.kind === "messaging" && !origin.fullAccessCleared && mode === "full-access";
}

export const CONTACT_FULL_ACCESS_REFUSAL =
  "This thread has Full Access, and this contact is not allowed to use it from messaging. The message was not sent.";

export function sameCausalMessagingSource(
  source: MessagingCausalSourceRef,
  other: MessagingCausalSourceRef | undefined,
): boolean {
  return source.ownerId === other?.ownerId
    && source.connectionId === other.connectionId
    && (source.requestId === other.requestId
      || Boolean(source.surfaceSelector && source.surfaceSelector === other.surfaceSelector));
}

/**
 * What work caused by a turn may carry of its contact. A contact whose
 * request was not retained cannot be checked outside that turn, so the work
 * is ambiguous rather than the local operator's.
 */
export function downstreamCausalMessagingContext(
  origin: Pick<AppServerThreadMessageOrigin, "kind" | "messaging" | "causalMessagingSource" | "causalMessagingAmbiguous"> | undefined,
  liveMessaging = false,
): CausalMessagingContext {
  if (origin?.causalMessagingAmbiguous) return { causalMessagingAmbiguous: true };
  if (origin?.causalMessagingSource) return { causalMessagingSource: origin.causalMessagingSource };
  return liveMessaging || origin?.kind === "messaging" || origin?.messaging ? { causalMessagingAmbiguous: true } : {};
}

const CAUSAL_SOURCE_FIELDS = {
  instanceId: true, ownerId: true, requestId: true, connectionId: true, surfaceSelector: true,
} as const satisfies Record<keyof MessagingCausalSourceRef, true>;

/**
 * Only the fields that name a contact, from a context another machine sent.
 * Anything else it carries would otherwise reach the turn's origin.
 */
export function receivedCausalMessagingContext(context: CausalMessagingContext): CausalMessagingContext {
  const source = context.causalMessagingSource;
  if (!source || context.causalMessagingAmbiguous) return { causalMessagingAmbiguous: true };
  const fields = (Object.keys(CAUSAL_SOURCE_FIELDS) as (keyof MessagingCausalSourceRef)[])
    .flatMap((field) => source[field] === undefined ? [] : [[field, source[field]] as const]);
  return { causalMessagingSource: Object.fromEntries(fields) as MessagingCausalSourceRef };
}

/**
 * The contact behind work that several requests caused. One contact keeps
 * its latest source; a mix of contacts, or of a contact and the local
 * operator, is ambiguous, which grants no contact's authority.
 */
export function mergeCausalMessagingContext<T extends CausalMessagingContext>(
  origins: Array<T | undefined>,
): CausalMessagingContext {
  const sources = origins.flatMap((origin) => origin?.causalMessagingSource ? [origin.causalMessagingSource] : []);
  if (!sources.length && !origins.some((origin) => origin?.causalMessagingAmbiguous)) return {};
  const first = sources[0];
  const ambiguous = origins.some((origin) => origin?.causalMessagingAmbiguous)
    || sources.length !== origins.length
    || sources.some((source) => !sameCausalMessagingSource(source, first));
  return ambiguous ? { causalMessagingSource: undefined, causalMessagingAmbiguous: true }
    : { causalMessagingSource: sources[sources.length - 1], causalMessagingAmbiguous: undefined };
}
