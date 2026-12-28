import { Pwf3ProfileId, WireErrorCode as E, type DetCbor } from "@pwragent/shared/contracts/pwf3";
import { dispatchKeys, lookupKeys } from "@pwragent/shared/contracts/pwf3-registry";
import type { Session } from "@pwragent/federation/pwf3-transport/session";
import { actionRefusal, isConnectAction, type ConnectActions } from "./connect-actions";
import type { ConnectImages } from "./connect-images";
import { refusal, replyConnect, type ConnectCaller, type ConnectThreadOwner } from "./connect-threads";

type ViewerPorts = { ingress: "paired" | "delegated"; threads: ConnectThreadOwner; actions: ConnectActions;
  images?: ConnectImages; resources?: import("./pwf3-resource-rpc").ResourceRpc };

/** Both ingresses have authenticated the caller. Admission and receipt ownership live at the destination. */
export async function viewerCommand(ports: ViewerPorts, caller: ConnectCaller, session: Session, signal: AbortSignal,
  method: "command.dispatch" | "command.receipt", args: ReadonlyMap<number, DetCbor>) {
  const dispatch = method === "command.dispatch";
  const tag = args.get((dispatch ? dispatchKeys : lookupKeys).tag);
  if (isConnectAction(tag)) {
    if (ports.ingress === "paired" && ((session.profiles?.get(Pwf3ProfileId.NAVIGATION) ?? 0) < 5
      || (tag !== "thread.create" && (session.profiles?.get(Pwf3ProfileId.THREAD_TODOS) ?? 0) < 1))) {
      throw refusal(E.ERR_SCOPE_DENIED);
    }
    try {
      const receipt = await ports.actions.command(tag, dispatch, args, caller);
      if (!caller.allows(15n)) throw refusal(E.ERR_INTERNAL);
      return { receipt };
    } catch (error) {
      return { refused: actionRefusal(error) };
    }
  }
  if (tag !== "turn.start") throw refusal(E.ERR_SCOPE_DENIED);
  return { receipt: await replyConnect(ports.threads, method, args, caller, signal, ports.images,
    ports.resources && { rpc: ports.resources, session }) };
}
