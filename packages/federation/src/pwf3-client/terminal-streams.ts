import { Pwf3FrameType, WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import { phoneTerminal } from "@pwragent/shared/contracts/pwf3-phone";
import type { ThreadKey } from "@pwragent/shared/contracts/pwf3-registry";
import { resizePayload } from "../pwf3-streams/terminal-size";
import { terminalOperations, type Terminal } from "./terminal";
import type { QueryResult, ViewerOperations } from "./operations";
import type { ViewerInterests } from "./interests";

const { PTY_DATA, PTY_RESET, PTY_RESIZE } = Pwf3FrameType.RealtimeIo;
const maxHeld = 512 * 1024;
const maxPendingWrites = 256;
type Snapshot = QueryResult<"pty.snapshot">;
type State = QueryResult<"pty.state">["typedState"];
type Size = Pick<Terminal, "columns" | "rows">;
type Sink = {
  /** Resolve when the emulator has parsed the bytes, including a possibly partial escape. */
  write(data: Uint8Array, snapshot?: Snapshot): Promise<void>;
  ended(state: State): void;
};
type Port = {
  interests: ViewerInterests;
  send(type: number, id: number, bytes: Uint8Array, valid: () => boolean): void;
  credit(id: number, size: number): void;
  error(code: E): Error;
};
type Stream = {
  receive(seq: bigint, bytes: Uint8Array): void;
  reset(): void;
  credit(delta: number): void;
  retire(code: E, offline?: boolean): void;
};

function latch() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

export type TerminalHandle = {
  session: Terminal;
  input(bytes: Uint8Array): Promise<void>;
  resize(size: Size): Promise<void>;
  detach(): Promise<void>;
  close(): Promise<void>;
};

/** One credit lifetime per attached stream. Never use a session id as a
 * routing key: different owners can allocate the same terminal id. */
export class ViewerTerminals {
  private readonly live = new Map<number, Stream>();
  private next = 0x60000001;

  constructor(private readonly port: Port) {}

  narrow(offline = false) {
    for (const stream of this.live.values()) stream.retire(offline ? E.ERR_PEER_DISCONNECTED : E.ERR_SCOPE_DENIED, offline);
  }

  receive(id: number, type: number, payload: Uint8Array) {
    const stream = this.live.get(id);
    if (!stream || type !== PTY_DATA || payload.length <= 8) {
      this.port.credit(id, payload.length + 16);
      if (!stream) return;
      if (type === PTY_RESET && !payload.length) stream.reset();
      else stream.retire(E.ERR_PROTOCOL_VIOLATION);
      return;
    }
    const seq = new DataView(payload.buffer, payload.byteOffset).getBigUint64(0);
    stream.receive(seq, payload.subarray(8));
  }

  credit(id: number, delta: number) { this.live.get(id)?.credit(delta); }

  async attach(client: ViewerOperations, thread: ThreadKey, options: Size & { sessionId?: string },
    sink: Sink, signal: AbortSignal, wire: {
      reserve(id: number, signal: AbortSignal): Promise<number>;
      route?: { destination: string; path: string[]; effectiveScopeMask: bigint };
    }): Promise<TerminalHandle> {
    const { port } = this;
    signal.throwIfAborted();
    if (this.live.size >= 8 || this.next > 0x7fffffff) throw port.error(E.ERR_OVERLOADED_BUSY);
    const id = this.next;
    this.next += 2;
    const lifecycle = new AbortController();
    const active = lifecycle.signal;
    const control = terminalOperations(client, code => port.error(code));
    const ready = latch();
    const installed = latch();
    let session: Terminal | undefined;
    let unsubscribe: (() => void) | undefined;
    let retired = false, remoteReset = false, ending = false;
    let seq = 0n, outputDebt = 0, queued = 0, tasks = 0;
    let writing = installed.promise, sending = Promise.resolve();
    let pending: { remaining: number; complete(): void; fail(error: Error): void } | undefined;
    const current = () => !retired && !ending && !remoteReset;
    const abort = () => finish(E.ERR_CANCELLED);
    const finish = (reason: E, state?: State, offline = false) => {
      if (retired) return;
      retired = true;
      this.live.delete(id);
      signal.removeEventListener("abort", abort);
      const error = port.error(reason);
      lifecycle.abort(error);
      pending?.fail(error);
      installed.resolve();
      ready.resolve();
      if (!offline) {
        if (outputDebt) port.credit(id, outputDebt);
        if (!remoteReset) port.send(PTY_RESET, id, new Uint8Array(), () => true);
      }
      if (!ending && session && !signal.aborted) sink.ended(state ?? { sessionId: session.sessionId, state: "interrupted" });
    };
    const terminal = (event: State) => {
      if (event.sessionId !== session?.sessionId) throw port.error(E.ERR_PROTOCOL_VIOLATION);
      if (event.state !== "attached") finish(E.ERR_CANCELLED, event);
    };
    const inspect = async () => {
      if (!session || ending || retired) return;
      try {
        const { sessionId, lease } = session;
        const value = await client.read({ tag: "pty.state", selector: { sessionId, lease } }, active);
        terminal(value.typedState);
      } finally {
        finish(E.ERR_PEER_DISCONNECTED);
      }
    };
    const stream: Stream = {
      receive(sequence, bytes) {
        const size = bytes.byteLength + 24;
        outputDebt += size;
        if (outputDebt > maxHeld) return finish(E.ERR_FLOW_CONTROL_EXCEEDED);
        writing = writing.then(async () => {
          if (retired) return;
          // An open's atomic snapshot can already contain early live frames.
          if (sequence > seq) {
            if (sequence !== seq + 1n) return finish(E.ERR_CURSOR_EXPIRED);
            if (current()) await sink.write(bytes);
            if (retired) return;
            seq = sequence;
          }
          outputDebt -= size;
          port.credit(id, size);
        }).catch(() => finish(E.ERR_PROTOCOL_VIOLATION));
      },
      credit(delta) {
        if (retired || ending || remoteReset) return;
        if (!pending || !Number.isSafeInteger(delta) || delta <= 0 || delta > pending.remaining) return finish(E.ERR_PROTOCOL_VIOLATION);
        pending.remaining -= delta;
        if (!pending.remaining) {
          pending.complete();
          pending = undefined;
        }
      },
      reset() {
        if (remoteReset) return;
        remoteReset = true;
        // Control and data lanes can cross. Only owner state proves an exit.
        if (session) void inspect().catch(() => {});
      },
      retire: (code, offline) => finish(code, undefined, offline),
    };
    this.live.set(id, stream);
    signal.addEventListener("abort", abort, { once: true });
    try {
      const streamId = await wire.reserve(id, active);
      active.throwIfAborted();
      const { sessionId, columns, rows } = options;
      const snapshot = sessionId === undefined
        ? await control.snapshot(await control.open({ thread, streamId, columns, rows }, active), active)
        : await control.reattach(sessionId, streamId, active);
      active.throwIfAborted();
      if (snapshot.session.thread?.threadId !== thread.threadId || snapshot.session.thread.backend !== thread.backend) {
        throw port.error(E.ERR_PROTOCOL_VIOLATION);
      }
      session = snapshot.session;
      seq = session.outputSeq;
      // A backgrounded emulator may never invoke its write callback.
      // Do not leave an abandoned attach or its caller awaiting that callback.
      await Promise.race([sink.write(snapshot.screen, snapshot), ready.promise]);
      active.throwIfAborted();
      installed.resolve();
      const scope = { sessionId: session.sessionId, lease: session.lease };
      const binding = { ...scope, streamId };
      if (session.status === "exited" || session.status === "restored") {
        finish(E.ERR_CANCELLED, { sessionId: session.sessionId, state: "exit" });
      } else {
        const state = await client.read({ tag: "pty.state", selector: scope }, active);
        active.throwIfAborted();
        terminal(state.typedState);
        if (remoteReset) finish(E.ERR_PEER_DISCONNECTED);
        if (!retired) {
          unsubscribe = port.interests.watch({ topic: "terminal", scope, resume: state.snapshot, ...(wire.route && { route: wire.route }) }, phoneTerminal, active, {
            apply: events => events.forEach(terminal), ready: ready.resolve, reset: code => finish(code),
          });
          await ready.promise;
          active.throwIfAborted();
        }
      }
      const enqueue = (size: number, task: () => Promise<void>) => {
        if (!current()) return Promise.reject(port.error(E.ERR_PEER_DISCONNECTED));
        if (tasks >= maxPendingWrites || queued + size > maxHeld) return Promise.reject(port.error(E.ERR_OVERLOADED_BUSY));
        queued += size;
        tasks++;
        const result = sending.then(async () => {
          if (!current()) throw port.error(E.ERR_CANCELLED);
          await task();
        }).finally(() => { queued -= size; tasks--; });
        sending = result.catch(() => { if (!ending) finish(E.ERR_PEER_DISCONNECTED); });
        return result;
      };
      const write = (type: number, chunk: Uint8Array) => new Promise<void>((resolve, reject) => {
        pending = { remaining: chunk.byteLength + 16, complete: resolve, fail: reject };
        port.send(type, id, chunk, current);
      });
      const end = async (close: boolean) => {
        if (!current()) return;
        ending = true;
        // A final credit can be lost to the detach itself. Release queued
        // writes now, independently of the lifecycle command's receipt.
        pending?.fail(port.error(E.ERR_CANCELLED));
        pending = undefined;
        // Unregister before the owner retires the lease. A subscription reset
        // must never cancel the RPC that intentionally detached this stream.
        unsubscribe?.();
        try {
          if (close) await control.close(scope, false, active);
          else await control.detach(binding, active);
        } finally {
          finish(E.ERR_CANCELLED);
        }
      };
      return {
        session,
        input(bytes) {
          if (!bytes.length) return Promise.resolve();
          if (tasks >= maxPendingWrites || bytes.length + 16 > maxHeld - queued) return Promise.reject(port.error(E.ERR_OVERLOADED_BUSY));
          const copy = Uint8Array.from(bytes);
          return enqueue(copy.length + 16, async () => {
            for (let offset = 0; offset < copy.length; offset += 16384) {
              if (!current()) throw port.error(E.ERR_CANCELLED);
              const chunk = copy.subarray(offset, offset + 16384);
              await write(PTY_DATA, chunk);
            }
          });
        },
        resize: ({ columns, rows }) => enqueue(20, () => write(PTY_RESIZE, resizePayload(columns, rows))),
        detach: () => end(false),
        close: () => end(true),
      };
    } catch (error) {
      finish(E.ERR_CANCELLED);
      throw error;
    }
  }
}
