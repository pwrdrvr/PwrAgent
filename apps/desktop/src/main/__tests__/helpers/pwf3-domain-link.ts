import { createPublicKey, generateKeyPairSync, sign } from "node:crypto";
import type fc from "fast-check";
import { onTestFinished } from "vitest";
import type { Pwf3Frame } from "@pwragent/federation/pwf3/codec";
import { Session } from "@pwragent/federation/pwf3-transport/session";
import type { CommandReceiptStore } from "@pwragent/owner-core/pwf3-command-receipts";
import { WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import { PeerRole, type DomainRead } from "@pwragent/shared/contracts/pwf3-registry";
import { DomainDispatcher, type OwnerCommands, type OwnerQueries } from "../../app-server/pwf3-domain-dispatch";
import { DomainCommandRpc, type DomainServer } from "../../federation/pwf3-domain-command-rpc";
import { type SimulatedClock, drainSchedulerUntil } from "./dst-kit";

function identity(id: string) {
  const { privateKey } = generateKeyPairSync("ed25519");
  const key = createPublicKey(privateKey).export({ type: "spki", format: "der" }).subarray(-32);
  return { id, key, scopes: 8191n, sign: (bytes: Uint8Array) => sign(null, bytes, privateKey) };
}

export interface ScheduledLink {
  rpc: DomainCommandRpc;
  sending: Session;
  receiving: Session;
  frames: Pwf3Frame[];
  pauseDelivery: (paused: boolean) => void;
  narrowRemote: (scopes: bigint) => void;
  close: (code?: E) => void;
}

/**
 * Connect two real PWF3 Sessions over an in-memory link whose record writes
 * are scheduled by `fc.scheduler`, so fast-check deterministically explores
 * arbitrary interleavings of chunk writes, WINDOW_UPDATE credits, RPC_CANCEL,
 * GRANT_RENEW, concurrent reads, and mid-stream disconnects.
 */
export async function connectScheduled(
  scheduler: fc.Scheduler,
  clock: SimulatedClock,
  from: string,
  server: DomainServer,
  options: {
    scopes?: bigint;
    zstd?: boolean;
    onViewerReplyFrame?: (frame: Pwf3Frame) => void;
    consume?: (frame: Pwf3Frame) => Promise<void>;
  } = {},
): Promise<ScheduledLink> {
  const a = identity(from);
  const b = identity(server.local);
  const scopes = options.scopes ?? 8191n;
  const features = options.zstd === false ? 0x1a8n : 0x1a9n;
  const ready = Promise.withResolvers<void>();
  // Production sessions read performance.now(), which a wall-clock jump does not move.
  const sessionOpts = { features, profiles: new Map([[1, 1], [2, 5], [3, 1]]), scopes, now: clock.monotonic };
  const frames: Pwf3Frame[] = [];
  let paused = false;
  const heldWrites: Array<() => void> = [];

  const makePort = (remote: () => Session, label: string, pauseable = false) => {
    // WebSocket/TCP records arrive in FIFO order per direction; scheduling each
    // delivery lets fc.scheduler arbitrarily interleave directions, links, and faults.
    const fifo: Array<{ copy: Buffer; done: () => void }> = [];
    return {
      pause() {},
      resume() {},
      close() {},
      write(bytes: Buffer, done: () => void) {
        const entry = { copy: Buffer.from(bytes), done };
        const scheduleNext = () => {
          fifo.push(entry);
          void scheduler.schedule(Promise.resolve(), label).then(() => {
            const next = fifo.shift();
            if (!next) return;
            remote().receive(next.copy);
            next.done();
          });
        };
        if (pauseable && paused) heldWrites.push(scheduleNext);
        else scheduleNext();
      },
    };
  };

  const receiving: Session = new Session(makePort(() => sending, `${server.local}->${from}`, true), {
    ...sessionOpts,
    identity: b,
    pins: () => [a],
    role: server.local === "owner" ? PeerRole.owner : PeerRole.gateway,
    async handle(frame, signal) {
      await inbound.handle(frame, signal, server);
    },
  });

  const sending: Session = new Session(makePort(() => receiving, `${from}->${server.local}`), {
    ...sessionOpts,
    identity: a,
    pins: () => [b],
    ready: () => ready.resolve(),
    role: from === "viewer" ? PeerRole.client : PeerRole.gateway,
    async handle(frame, signal) {
      if (frame.lane === 2 && frame.frameType !== 1) {
        frames.push(frame);
        options.onViewerReplyFrame?.(frame);
        if (options.consume) await options.consume(frame);
      }
      await rpc.handle(frame, signal, { local: from, authenticate: () => undefined });
    },
  }, b);

  let id = 0;
  const rpc = new DomainCommandRpc(sending, () => ++id);
  const inbound = new DomainCommandRpc(receiving, () => ++id);
  const cleanup = () => {
    rpc.close();
    inbound.close();
    sending.close();
    receiving.close();
  };
  onTestFinished(cleanup);

  let handshakeDone = false;
  void ready.promise.then(() => { handshakeDone = true; });
  await drainSchedulerUntil(scheduler, () => handshakeDone, 200);

  return {
    rpc,
    sending,
    receiving,
    frames,
    pauseDelivery(next: boolean) {
      paused = next;
      if (!next) {
        for (const run of heldWrites.splice(0)) run();
      }
    },
    narrowRemote(nextScopes: bigint) {
      a.scopes = nextScopes;
      receiving.refresh();
    },
    close(code: E = E.ERR_PEER_DISCONNECTED) {
      sending.close(code);
      receiving.close(code);
      rpc.close();
      inbound.close();
    },
  };
}

export function createOwnerServer(queries: Partial<OwnerQueries>) {
  const store: CommandReceiptStore = {
    transaction: run => run(),
    read: () => undefined,
    readLegacy: () => undefined,
    writeLegacy() { throw new Error("unused"); },
    snapshot: () => ({ epoch: 1n, seq: 1n }),
    advance: () => ({ epoch: 1n, seq: 2n }),
    write: () => undefined,
    pruneExpired: () => undefined,
  };
  const owner = new DomainDispatcher("owner", store, queries as OwnerQueries, {} as OwnerCommands);
  const policy = { grants: 8191n, role: PeerRole.client as PeerRole };
  const server: DomainServer = {
    local: "owner",
    owner,
    authenticate(session, hop) {
      if (session.peer === "viewer") return { ...policy, authenticatedOrigin: "viewer" };
      if (session.peer === "gateway") {
        if (hop?.path[0] !== "viewer") return;
        return { ...policy, authenticatedOrigin: "viewer" };
      }
    },
  };
  return { server, policy };
}

export const route = { target: "owner", path: ["viewer"], effectiveScopeMask: 8191n };
export const usageQuery = (id: number): DomainRead => ({
  tag: "usage.activity",
  selector: { thread: { backend: "codex", threadId: `owner-${id}` }, window: { from: 1, to: 1000 } },
});
export const activeQuery: DomainRead = { tag: "turn.active", selector: { backend: "codex", threadId: "t" } };
