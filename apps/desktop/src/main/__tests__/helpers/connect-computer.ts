import { createHash } from "node:crypto";
import type { ConnectBridge } from "@pwragent/federation/pwf3-transport/connect-bridge";
import type { Session } from "@pwragent/federation/pwf3-transport/session";
import { failure } from "@pwragent/federation/pwf3/cbor";
import { tuple } from "@pwragent/federation/pwf3-navigation/wire";
import { WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import { CORE_NATIVE, PeerRole } from "@pwragent/shared/contracts/pwf3-registry";

/** A connected computer. Its link ends for good, as a real session's does. */
export class ScriptedComputer {
  link?: AbortController;
  grant = 7;
  refuses = false;
  // The CONNECT version its link negotiates.
  profile = 5;
  reads = 0;
  version = 0;
  // True once it has answered this phone over its current link.
  listed = false;
  gate?: Promise<void>;
  answer?: () => Promise<unknown>;
  // Large rows make a real owner end its page before the requested limit.
  pageLimit = 50;
  constructor(readonly id: string, public threads: number) {}

  connect(bridge: ConnectBridge) {
    const life = this.link = new AbortController();
    this.listed = false;
    const session = {
      peer: this.id, role: PeerRole.dual, peerRole: PeerRole.dual, features: CORE_NATIVE, signal: life.signal,
      profiles: new Map([[1, 3], [13, this.profile]]), receiveScopes: 7n, peerReceiveScopes: 7n, onConnectNarrowed() {}, send() {},
    } as unknown as Session;
    bridge.peer(session, () => this.grant, async (_phone, limit, cursor, signal, known) => {
      this.reads++;
      await this.gate;
      await this.answer?.();
      if (signal.aborted || life.signal.aborted) return failure(E.ERR_PEER_DISCONNECTED);
      if (this.refuses) return failure(E.ERR_SCOPE_DENIED);
      this.listed = true;
      const revision = createHash("sha256").update([this.id, this.version, this.threads].join("/")).digest();
      if (known && revision.equals(known)) return { ok: true, value: {
        kind: "Unchanged", collection_rev: revision, resume_seq: 0n, metadata: tuple("complete"),
      } };
      const start = cursor ? Number(Buffer.from(cursor)) : 0;
      const end = Math.min(this.threads, start + Math.min(limit, this.pageLimit));
      return { ok: true, value: {
        kind: "Page", collection_rev: revision, range_rev: Buffer.alloc(32), resume_seq: 0n,
        baseline_token: Buffer.alloc(16), metadata: tuple("complete"),
        next_cursor: end < this.threads ? Buffer.from(String(end)) : undefined,
        items: Array.from({ length: end - start }, (_, i) => tuple(String(start + i).padStart(3, "0"), undefined, undefined,
          "Thread v" + this.version, undefined, 1, undefined, 1000 - start - i).set(17, "codex").set(18, "recent").set(19, false)),
      } };
    }, async () => failure(E.ERR_SCOPE_DENIED));
  }
}
