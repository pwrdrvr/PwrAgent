import { createHash } from "node:crypto";
import { encodeCbor } from "@pwragent/federation/pwf3/cbor";
import { tuple } from "@pwragent/federation/pwf3-navigation/wire";
import type { Session } from "@pwragent/federation/pwf3-transport/session";
import { WireErrorCode as E, type DetCbor } from "@pwragent/shared/contracts/pwf3";
import { decodeInboxReply, encodeInboxCall, type InboxCall, type InboxReply } from "@pwragent/shared/contracts/pwf3-registry";
import { UnansweredError, type PhoneReach } from "../native-voice/phone-voice-call";
import type { ConnectActions } from "./connect-actions";
import type { DashboardGateway } from "./connect-dashboard";
import type { ConnectInbox } from "./connect-inbox";
import type { ConnectRelay } from "./connect-relay";
import type { ConnectCaller } from "./connect-threads";

const BUDGET_MS = 20_000;
/** How long an owner's answer about this phone stands, and how long it may take. */
const SHARES_MS = 10_000, SHARES_WAIT_MS = 5_000;

/** Why another computer refused, when it gave no sentence of its own. */
function refused(code: E): string {
  return code === E.ERR_PEER_OFFLINE || code === E.ERR_PEER_DISCONNECTED ? "That computer is not connected."
    : code === E.ERR_SCOPE_DENIED ? "That computer doesn’t allow this from the phone, or it needs a newer PwrAgent."
      : code === E.ERR_DEADLINE_EXCEEDED ? "That computer took too long to answer." : "That computer refused.";
}

/**
 * What one phone's voice call reaches. It uses the calls that the phone's own
 * screens make, with the phone's own grants, so voice can do nothing that a
 * tap could not.
 */
export function phoneReach({ session, gateway, inbox, relay, actions, caller, name }: {
  session: () => Session;
  gateway: DashboardGateway;
  inbox: ConnectInbox;
  relay: ConnectRelay;
  actions: ConnectActions;
  caller: (session: Session) => ConnectCaller;
  name: () => string;
}): PhoneReach {
  const remote = async (owner: string, method: string, params: DetCbor) => {
    const result = await relay.request(session(), owner, method, params, AbortSignal.timeout(BUDGET_MS), BUDGET_MS);
    if (!result.ok) {
      const { code } = result.error, text = ("message" in result.error && result.error.message) || refused(code);
      throw code === E.ERR_DEADLINE_EXCEEDED || code === E.ERR_PEER_DISCONNECTED ? new UnansweredError(text) : new Error(text);
    }
    return result.value;
  };
  const shares = new Map<string, { until: number; answer: Promise<boolean> }>();
  return {
    local: () => gateway.local(),
    computers: () => [{ label: name() }, ...[...gateway.labels?.() ?? []].map(([owner, label]) => ({ owner, label }))],
    access: owner => {
      const phone = session();
      // Nobody holds the phone's rights while its connection is gone.
      if (phone.signal.aborted) return 0;
      phone.refresh();
      if (owner === undefined) return Number(phone.scopes & 15n);
      const threads = gateway.threads?.(phone, owner) ?? "offline";
      return threads === "offline" ? "offline" : threads === "denied" ? 0 : threads.grant;
    },
    shares: owner => {
      const known = shares.get(owner);
      if (known && known.until > performance.now()) return known.answer;
      // The phone's own list asks the same question. Each computer answers for itself.
      const answer = (async () => {
        const phone = session();
        const read = gateway.owners(phone)?.get(owner);
        return !!read && (await read(phone, 1, undefined, AbortSignal.timeout(SHARES_WAIT_MS))).ok;
      })().catch(() => false);
      const entry = { until: performance.now() + SHARES_MS, answer };
      shares.set(owner, entry);
      // Only a yes stands. A computer that was busy gets asked again.
      void answer.then(yes => { if (!yes && shares.get(owner) === entry) shares.delete(owner); });
      return answer;
    },
    inbox: async <K extends InboxCall["tag"]>(owner: string | undefined, call: Extract<InboxCall, { tag: K }>) => {
      const params = encodeInboxCall(call);
      const reply = owner === undefined
        ? await inbox.call(params, { ...caller(session()), decides: () => true }, AbortSignal.timeout(BUDGET_MS))
        : await remote(owner, "connect.inbox", params);
      return decodeInboxReply(call.tag as K, reply) as InboxReply<K>;
    },
    todo: async (owner, { todo }, action, as) => {
      const card = todo!.todo;
      const id = owner ?? session().localId;
      const revision = Buffer.alloc(16);
      revision.writeBigUInt64BE(card.updatedAtMs);
      const type = card.action?.type;
      const tag = action === "done" ? "todo.resolve" : "todo.action";
      const start = action === "run" && type === "start_thread"
        ? tuple("default", "daybreakBlue", todo!.promptHash, card.action!.executionMode ?? "inherit", card.action!.nativeAccessMode ?? "none") : undefined;
      if (action === "run" && !type) throw new Error("This card has no action to run.");
      const input = action === "done" ? tuple(card.id, revision) : tuple(card.id, revision, type, start);
      const target = tuple("thread", tuple(card.threadId, card.backend));
      const hash = createHash("sha256").update(encodeCbor(tuple(tag, id, undefined, undefined, undefined, target, input))).digest();
      const args = tuple(tag, id, as.id, as.at, hash, target, input);
      if (owner === undefined) await actions.command(tag, true, args, caller(session()));
      else await remote(owner, "command.dispatch", args);
    },
  };
}
