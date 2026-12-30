import { failure } from "@pwragent/federation/pwf3/cbor";
import { decodeWireError, type Pwf3Frame } from "@pwragent/federation/pwf3/codec";
import { body } from "@pwragent/federation/pwf3-navigation/wire";
import type { ThreadCall } from "@pwragent/federation/pwf3-transport/connect-bridge";
import type { Session } from "@pwragent/federation/pwf3-transport/session";
import { WireErrorCode as E, type DetCbor, type Pwf3IpcResult } from "@pwragent/shared/contracts/pwf3";

/**
 * The gateway's client for a phone's calls on one owner link. The session
 * validates each request and its reply against the registered operation, so
 * this only correlates them. It makes one attempt and keeps no copy.
 */
export class ConnectCalls {
  private readonly pending = new Map<number, (result: Pwf3IpcResult<DetCbor>) => void>();

  constructor(private readonly session: Session) {}

  close() {
    for (const finish of this.pending.values()) finish(failure(this.session.closeCode ?? E.ERR_PEER_DISCONNECTED));
  }

  call = (method: string, params: DetCbor, budget: number, signal: AbortSignal, route?: Parameters<ThreadCall>[4]): ReturnType<ThreadCall> => {
    const { session } = this;
    if (session.signal.aborted) return Promise.resolve(failure(session.closeCode ?? E.ERR_PEER_DISCONNECTED));
    if (signal.aborted) return Promise.resolve(failure(E.ERR_CANCELLED));
    if (!(budget > 0)) return Promise.resolve(failure(E.ERR_DEADLINE_EXCEEDED));
    const id = session.allocateRpcId();
    return new Promise(resolve => {
      const cancel = () => finish(failure(E.ERR_CANCELLED));
      const finish = (result: Pwf3IpcResult<DetCbor>) => {
        this.pending.delete(id);
        signal.removeEventListener("abort", cancel);
        resolve(result);
      };
      this.pending.set(id, finish);
      signal.addEventListener("abort", cancel, { once: true });
      try {
        session.request(id, method, budget, params, signal, route);
      } catch {
        finish(failure(E.ERR_PEER_DISCONNECTED));
      }
    });
  };

  /** Returns false for a reply that belongs to another client on this link. */
  handle({ streamId, frameType, payload }: Pwf3Frame) {
    const finish = this.pending.get(streamId);
    if (!finish) return false;
    if (frameType === 3) {
      const error = decodeWireError(payload);
      finish(error.ok ? { ok: false, error: error.value } : error);
    } else {
      const reply = body(payload);
      const value = reply.get(1);
      finish(frameType === 2 && reply.size === 1 && value !== undefined ? { ok: true, value } : failure());
    }
    return true;
  }
}
