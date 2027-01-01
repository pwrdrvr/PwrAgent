import { WireErrorCode as E, wireRetryable, type Pwf3IpcResult, type WireError } from "@pwragent/shared/contracts/pwf3";
import { dispatchHashInput, endedUncertain, type Dispatch, type Lookup, type Receipt } from "@pwragent/shared/contracts/pwf3-registry";
import { encodeBytes } from "../pwf3/cbor-values";

export type Creation = Extract<Dispatch, { tag: "thread.create" }>;
type Identity = Pick<Dispatch, "owner" | "requestId" | "createdAtMs" | "callerScope">;

export function threadCreation({ owner, requestId, createdAtMs, callerScope }: Identity, typedInput: Creation["typedInput"]): Creation {
  return { owner, requestId, createdAtMs, ...(callerScope !== undefined && { callerScope }),
    tag: "thread.create", target: { owner }, typedInput, payloadHash: new Uint8Array(32) };
}

/** Own all inputs before yielding. A paused digest must never observe a redraw or a replaced buffer. */
export async function prepareCommand<D extends Dispatch>(input: D): Promise<D> {
  const request = structuredClone(input);
  // THREADS_CORE v3 verifies the V1 inbox hash over reconstructed bytes.
  // Ephemeral transfer handles must never enter this identity.
  if (request.tag === "turn.start" && request.target.durableFiles && request.typedInput.durableFiles) return request;
  const bytes = encodeBytes(dispatchHashInput(request));
  request.payloadHash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return request;
}

export function commandIdentity(request: Dispatch): Lookup {
  const { owner, tag, target, requestId, callerScope } = request;
  const phoneSettings = (tag === "thread.model" || tag === "execution.set") && !!request.typedInput.phoneSettings;
  return { owner, tag, target, requestId, ...(callerScope !== undefined && { callerScope }),
    ...(phoneSettings && { phoneSettings: true }) } as Lookup;
}

export type CommandAnswer = Pwf3IpcResult<Receipt>;
export type CommandOutcome = { ok: true; value: Receipt } | { ok: false; error: WireError; uncertain: boolean };
export type CommandTransport = {
  dispatch(request: Dispatch): Promise<CommandAnswer>;
  // A replacement link can read the original receipt. It never gets the command.
  receipt(request: Lookup, budgetMs: number): Promise<CommandAnswer> | undefined;
};

type Deadline = {
  kind: "deadline";
  long: boolean;
  remaining(): number;
  signal: AbortSignal;
  pause(ms: number): Promise<void>;
};
export type Foreground = {
  kind: "foreground";
  visible(): boolean;
  /** The owner has the command and is still working on it. */
  starting(receipt: Receipt): void;
  followLoss: boolean;
  pause(ms: number): Promise<void>;
};

/** Ask often at first, when most starts finish, then less. Only a time without any answer ends the wait. */
export const quickFollowMs = 1000, quickFollows = 15, followEveryMs = 3000;
export const followSilenceMs = 120_000, lostSilenceMs = 15_000;
const unreadable = new Set<E>([E.ERR_INVALID_REQUEST, E.ERR_ITEM_TOO_LARGE, E.ERR_FRAME_TOO_LARGE]);
const uncertain = new Set<E>([E.ERR_PEER_DISCONNECTED, E.ERR_PEER_OFFLINE, E.ERR_DEADLINE_EXCEEDED,
  E.ERR_INTERNAL, E.ERR_STORAGE_IO, E.ERR_BACKEND_UNAVAILABLE]);

function failed(error: WireError, admitted = false): CommandOutcome {
  return { ok: false, error, uncertain: admitted || uncertain.has(error.code) };
}

function mismatch() {
  return failed({ code: E.ERR_CONFLICT, retryable: false, message: "The owner returned a different command receipt." }, true);
}

function matches(request: Dispatch, receipt: Receipt) {
  // Both transports validate the complete target against the request schema.
  // A lookup omits the digest, so verify it here against the original send.
  return request.tag === receipt.tag && request.owner === receipt.owner && request.requestId === receipt.requestId
    && receipt.payloadHash.length === request.payloadHash.length && request.payloadHash.every((b, i) => b === receipt.payloadHash[i]);
}

/** The caller selects the route immediately before entry. There is no await before the single dispatch. */
export async function deliverCommand(request: Dispatch, via: CommandTransport, policy: Deadline | Foreground): Promise<CommandOutcome> {
  const result = await via.dispatch(request);
  if (result.ok) {
    if (!matches(request, result.value)) return mismatch();
    if (policy.kind !== "foreground" || result.value.state !== "dispatching") return result;
    policy.starting(result.value);
  } else if (policy.kind === "foreground" && (!policy.followLoss
    || result.error.code !== E.ERR_PEER_DISCONNECTED && result.error.code !== E.ERR_DEADLINE_EXCEEDED)) {
    return failed(result.error);
  }
  const original = result.ok ? { code: E.ERR_PEER_DISCONNECTED, retryable: true } : result.error;
  const identity = commandIdentity(request);
  let admitted = result.ok, silence = 0, follows = 0;
  for (let delay = 100; ; delay = Math.min(delay * 2, 2000)) {
    let remaining = 5000;
    if (policy.kind === "foreground") {
      if (silence >= (admitted ? followSilenceMs : lostSilenceMs)) break;
      const wait = admitted && follows++ < quickFollows ? quickFollowMs : followEveryMs;
      await policy.pause(wait);
      if (!policy.visible()) continue;
      silence += wait;
    } else {
      remaining = Math.floor(policy.remaining());
      if (remaining <= 0 || policy.signal.aborted) break;
    }
    const found = await via.receipt(identity, Math.min(5000, remaining));
    if (!found?.ok) {
      if (policy.kind === "foreground") {
        if (!found) continue;
        const { code, message } = found.error;
        // Explicit uncertainty is an answer. Retain the prompt and original identity.
        if (code === E.ERR_INTERNAL && message) return failed(found.error, true);
        if (wireRetryable[code]) continue;
        if (code === E.ERR_RESOURCE_NOT_FOUND) break;
        return failed(found.error, admitted);
      }
      // Some owners can refuse their own oversized response after the effect.
      admitted ||= unreadable.has(original.code) && found?.error.code !== E.ERR_RESOURCE_NOT_FOUND;
      break;
    }
    const receipt = found.value;
    if (!matches(request, receipt)) return mismatch();
    admitted = true;
    if (policy.kind === "foreground") {
      if (receipt.state !== "dispatching") return found;
      policy.starting(receipt);
      silence = 0;
      continue;
    }
    const { state, result: value, queueEntryId } = receipt;
    const running = state === "dispatching" || (state === "accepted" && !value && !queueEntryId);
    if (policy.long ? state === "completed" || value || endedUncertain(receipt) : !running) return found;
    if (!original.retryable) break;
    try {
      await policy.pause(delay);
    } catch (error) {
      if (!policy.signal.aborted) throw error;
      break;
    }
  }
  if (policy.kind === "deadline" && policy.signal.aborted) {
    return failed({ code: policy.signal.reason?.name === "TimeoutError" ? E.ERR_DEADLINE_EXCEEDED : E.ERR_CANCELLED,
      retryable: false }, admitted);
  }
  return failed(original, admitted);
}
