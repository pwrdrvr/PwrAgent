import { WireErrorCode, wireRetryable, type DetCbor } from "../../packages/shared/src/contracts/pwf3";
import { replayCursor } from "../../packages/shared/src/contracts/pwf3-registry";
import { decodeValue } from "../../packages/shared/src/contracts/pwf3-schema";
import { fields, ReadError, tuple, type openViewer } from "../../packages/federation/relay/viewer";
import { check } from "../../packages/federation/src/pwf3/cbor-values";
import { route, work, type Computer, type Work } from "./dashboard";
import { hex } from "./inbox-reads";
import { ReadRetry } from "./connection-supervisor";

type Viewer = Awaited<ReturnType<typeof openViewer>>;
type Fields = ReturnType<typeof fields>;
type Ranked = { owner: string; time: bigint; item: Work };
// How long an interrupted read of the pages below the head waits. The first
// wait is longer than the gateway takes to send a change that it refused a
// page for.
const settleMs = 250, longestSettleMs = 10_000;
// How long those pages count as fresh enough on a computer that keeps changing.
const freshMs = 3000;
// How much waits on the operator there, and a value that moves with it.
export type OwnerInbox = { count: number; revision: string };
// Another computer the gateway may show this phone. Without access its
// threads are summaries only. The name is a label, never an authority. The
// version is what the gateway and that computer can carry together.
export type RemoteOwner = { state: string; access?: number; name?: string; version?: number; inbox?: OwnerInbox; historyWindow?: true; services?: number };
export type GatewayWindow = {
  owners: Map<string, RemoteOwner>;
  local: string;
  name?: string;
  inbox?: OwnerInbox;
  partial: boolean;
  included: number;
  revision: Uint8Array;
  epoch: bigint;
  seq: bigint;
  next?: Uint8Array;
  depth: number;
  head: Ranked[];
  last?: Ranked;
  items: Map<string, Work>;
  /** The head is current. The rows below it are from before it changed. */
  behind?: true;
};

function list(value: DetCbor | undefined): readonly DetCbor[] {
  check(Array.isArray(value));
  return value;
}

function key({ owner, item }: Ranked) {
  return JSON.stringify([owner, item.backend, item.id]);
}

function before(a: Ranked, b: Ranked) {
  if (a.time !== b.time) return a.time > b.time;
  if (a.owner !== b.owner) return a.owner < b.owner;
  if (a.item.backend !== b.item.backend) return a.item.backend < b.item.backend;
  return a.item.id < b.item.id;
}

function row(host: Computer, local: string, value: DetCbor): Ranked {
  const qualified = fields(value);
  const owner = qualified.get(1);
  check(typeof owner === "string");
  const summary = fields(qualified.get(2));
  const item = work(host, summary);
  if (owner !== local) item.remote = owner;
  return { owner, time: BigInt((summary.get(8) ?? 0) as bigint), item };
}

function inbox(entry: Fields): OwnerInbox | undefined {
  const value = entry.get(6);
  if (!(value instanceof Map)) return;
  return { count: Number(value.get(1)), revision: hex(value.get(2) as Uint8Array) };
}

function coverage(value: DetCbor | undefined) {
  const metadata = fields(value);
  const local = metadata.get(3);
  check(typeof local === "string" && local.length);
  const states = list(metadata.get(1)).map(fields);
  check(states.some(entry => entry.get(1) === local));
  const owners = new Map<string, RemoteOwner>();
  for (const entry of states) {
    if (entry.get(1) !== local) owners.set(entry.get(1) as string, {
      state: entry.get(2) as string, access: entry.get(3) as number | undefined, name: entry.get(4) as string | undefined,
      version: entry.get(5) as number | undefined, inbox: inbox(entry), ...(entry.get(7) === true && { historyWindow: true }),
      ...(entry.has(8) && { services: entry.get(8) as number }),
    });
  }
  return {
    local, owners, name: metadata.get(4) as string | undefined, inbox: inbox(states.find(entry => entry.get(1) === local)!),
    included: states.filter(entry => entry.get(2) === "included").length,
    partial: states.some(entry => entry.get(2) !== "included"),
  };
}

function index(head: Ranked[]) {
  return new Map(head.map(({ item }) => [route(item.host, item), item]));
}

// The viewer has already validated each response against the corresponding
// request. Check the cross-page and cross-event invariants here.
export function dashboardPage(host: Computer, page: Fields, prior?: GatewayWindow): GatewayWindow {
  const info = coverage(page.get(10));
  const cursor = decodeValue(replayCursor, fields(page.get(3)));
  const revision = page.get(2);
  check(revision instanceof Uint8Array);
  const rows = list(page.get(6)).map(value => row(host, info.local, value));
  const next = page.get(7) as Uint8Array | undefined;
  if (!prior) return { ...info, ...cursor, revision, head: rows, items: index(rows), last: rows.at(-1), next, depth: 1 };
  check(prior.local === info.local && prior.epoch === cursor.epoch && prior.seq === cursor.seq
    && prior.revision.length === revision.length && revision.every((byte, i) => byte === prior.revision[i]));
  check(!prior.last || !rows.length || before(prior.last, rows[0]!));
  for (const { item } of rows) check(!prior.items.has(route(host, item)));
  for (const { item } of rows) prior.items.set(route(host, item), item);
  return { ...prior, last: rows.at(-1) ?? prior.last, next, depth: prior.depth + 1 };
}

export function dashboardBatch(host: Computer, window: GatewayWindow, batch: Fields): GatewayWindow {
  const changes = list(batch.get(4));
  const seq = BigInt(batch.get(3) as bigint);
  check(window.epoch === BigInt(batch.get(6) as bigint) && window.seq === BigInt(batch.get(2) as bigint)
    && seq === window.seq + BigInt(changes.length));
  // Stage every reconstruction before committing any part of the batch.
  let result = window;
  for (const value of changes) {
    const event = fields(value);
    const info = coverage(event.get(4));
    check(info.local === window.local);
    const available = new Map(result.head.map(item => [key(item), item]));
    for (const updated of list(event.get(3))) {
      const fresh = row(host, info.local, updated);
      available.set(key(fresh), fresh);
    }
    const head: Ranked[] = [];
    for (const entry of list(event.get(2))) {
      const id = fields(entry);
      const current = available.get(JSON.stringify([id.get(1), id.get(2), id.get(3)]));
      check(current && (!head.length || before(head.at(-1)!, current)));
      head.push(current);
    }
    result = { ...info, epoch: window.epoch, seq, revision: event.get(1) as Uint8Array,
      head, last: head.at(-1), next: event.get(5) as Uint8Array | undefined, items: index(head), depth: 1 };
  }
  return result;
}

// The visible range can still contain older rows below the live head. Only
// the exact retained object may resume its verified prefix and pending page.
// Purging that range also loses the checkpoint. Nothing goes to storage.
const partial = new WeakMap<GatewayWindow, { prefix: GatewayWindow; depth: number }>();

export function gatewaySession(host: Computer, viewer: Viewer, port: {
  active(): boolean;
  retained(): GatewayWindow | undefined;
  /** Rows from storage that are on screen until this session has read as many pages. They cannot resume. */
  saved?(): Pick<GatewayWindow, "items" | "depth"> | undefined;
  invalidate(): void;
  publish(view: GatewayWindow, refreshing: boolean): void;
  retrying?(head: boolean): void;
  fail(error: unknown): void;
}) {
  let view: GatewayWindow | undefined;
  let generation = 0;
  let live = false;
  let reading = false;
  let refreshRequested = false;
  let rebuilding = false;
  let depth = 1;
  // The pages below the head are read again after a change. When the next
  // change comes first, wait longer each time.
  let settling = 0, settleAt = 0, changed = false;
  let settle: ReturnType<typeof setTimeout> | undefined;
  let refused: GatewayWindow | undefined;
  const retry = new ReadRetry();

  function pause() {
    settling = Math.min(longestSettleMs, settling * 2 || settleMs);
    settleAt = performance.now() + settling;
  }

  function follow(start: GatewayWindow, retained?: GatewayWindow) {
    const current = ++generation;
    const active = () => current === generation && port.active();
    viewer.followDashboard(tuple(start.epoch, start.seq), {
      ready() {
        if (!active()) return;
        if (retained && port.retained() !== retained) return rebuild();
        live = true;
        // The shared thread can use this authorized connection as soon as
        // replay is complete, even if a lower list page keeps timing out.
        if (retained && view?.next && view.depth < depth) {
          const shown = above(view);
          partial.set(shown, { prefix: view, depth });
          port.publish(shown, true);
        }
        // The feed can outlive the displayed range by hours.
        retained = undefined;
        advance();
      },
      batch(batch) {
        if (!active()) return;
        try {
          view = dashboardBatch(host, view!, batch);
        } catch {
          // Rebuild from the head on a discontinuous or unresolvable batch.
          return rebuild();
        }
        // A busy fleet can change again before the pages below are read. The
        // head must not wait for them, or nothing new would ever show.
        const below = !!view.next && view.depth < depth;
        changed ||= below;
        if (live && port.retained() && (below || reading)) port.publish(below ? above(view) : view, true);
        else withhold(view);
        advance();
      },
      reset(error) {
        if (!active()) return;
        if (error.code === WireErrorCode.ERR_SCOPE_DENIED) invalidate(error);
        else if (error.code === WireErrorCode.ERR_CURSOR_EXPIRED) rebuild();
        else port.fail(error);
      },
    });
  }

  // A computer that left takes its rows with it at once, even while the
  // range below the head is still being read again.
  function withhold({ owners }: GatewayWindow) {
    const shown = port.retained();
    const listed = ({ remote }: Work) => !remote || owners.has(remote);
    if (!shown || [...shown.items.values()].every(listed)) return;
    port.publish({ ...shown,
      owners: new Map([...shown.owners].filter(([id]) => owners.has(id))),
      items: new Map([...shown.items].filter(([, item]) => listed(item))),
      head: shown.head.filter(({ item }) => listed(item)),
    }, true);
  }

  // A changed head, over the rows below it that are on screen. A row that
  // would sort into the head and is not there has left the list, and so has
  // each row of a computer that is no longer included.
  function above(head: GatewayWindow, shown: Pick<GatewayWindow, "items" | "depth"> = port.retained()!): GatewayWindow {
    const { last, owners, local } = head, items = new Map(head.items);
    for (const [id, item] of shown.items) {
      if (items.has(id) || item.remote && owners.get(item.remote)?.state !== "included") continue;
      if (last && before(last, { owner: item.remote ?? local, time: BigInt(item.updated), item })) items.set(id, item);
    }
    return { ...head, items, depth: shown.depth, behind: true };
  }

  function invalidate(error: ReadError) {
    // A binding change can reach the stream or an outstanding read first.
    // Fence the other response and never reuse the old projection.
    port.invalidate();
    view = undefined;
    depth = 1;
    // This phone lost access only if its own grant did. Otherwise a computer
    // behind the gateway left or changed access. Gateways before CONNECT v6
    // report every such change this way, and v6 only where it cannot remove
    // that computer's rows alone. A second change can arrive before the
    // rebuild settles, so that reconnects with backoff.
    if ((viewer.scopes & 3) !== 3) return port.fail(error);
    rebuild();
  }

  function rebuild() {
    if (rebuilding) return port.fail(new ReadError(WireErrorCode.ERR_CURSOR_EXPIRED));
    rebuilding = true;
    generation++;
    live = false;
    if (reading) refreshRequested = true;
    else void load();
  }

  function advance() {
    clearTimeout(settle);
    if (reading || !port.active()) return;
    if (live && view) {
      // Keep the committed range and its applied cursor intact until the
      // replacement reaches the prior depth or the end of the collection.
      if (!view.next || view.depth >= depth) {
        if (!retry.waitingForOwner) retry.reset();
        partial.delete(view);
        rebuilding = false;
        depth = view.depth;
        settling = 0;
        if (changed) settleAt = performance.now() + freshMs;
        changed = false;
        port.publish(view, refreshRequested);
      } else {
        // The current head goes over saved rows at once. They stay below it
        // until the pages that replace them are read.
        const saved = port.retained() ? undefined : port.saved?.();
        if (saved) port.publish(above(view, saved), true);
        if (!refreshRequested && !retry.pending) {
          const wait = settleAt - performance.now();
          if (wait > 0) settle = setTimeout(advance, wait);
          else void load(view.next);
        }
      }
    }
    if (refreshRequested && !retry.waitingForOwner) {
      refreshRequested = false;
      void load();
    }
  }

  async function load(cursor?: string | Uint8Array) {
    if (!port.active()) return;
    if (reading) {
      // Coalesce refreshes during an append. A pending head already
      // satisfies a manual refresh. Never compete with our own read.
      if (!cursor && live) refreshRequested = true;
      return;
    }
    if (cursor && (!live || cursor !== view?.next)) return;
    if (!cursor) {
      retry.clear();
      // The displayed range still owns its prefix until a replacement
      // is published. This head request can itself lose the connection.
      generation++;
      live = changed = false;
      settling = settleAt = 0;
      viewer.closeDashboard();
    }
    const current = generation;
    const prior = cursor ? view : undefined;
    const shown = port.retained();
    // A replacement head starts its own epoch. Keep its verified pages
    // with the exact displayed range until its own feed confirms replay.
    if (prior && shown) {
      partial.set(shown, { prefix: prior, depth });
    }
    reading = true;
    try {
      const page = await viewer.read("collection.read", tuple(1, tuple("gateway", "summary"), cursor, 50));
      if (!port.active() || current !== generation) return;
      if (prior && prior !== view) return;
      view = dashboardPage(host, page, prior);
      retry.reset();
      if (!prior) {
        withhold(view);
        // The link can break during the handshake, before the next read.
        const retained = port.retained();
        if (retained && view.next && depth > 1) partial.set(retained, { prefix: view, depth });
        follow(view);
      }
    } catch (error) {
      if (!port.active()) return;
      if (error instanceof ReadError && (error.code === WireErrorCode.ERR_AUTH_FAILED
        || error.code === WireErrorCode.ERR_PEER_REVOKED)) return port.fail(error);
      if (current !== generation) return;
      if (prior && error instanceof ReadError && error.code === WireErrorCode.ERR_SCOPE_DENIED) invalidate(error);
      else if (error instanceof ReadError && error.code === WireErrorCode.ERR_CURSOR_EXPIRED) {
        // The computers changed under a fresh head. Its rows are not current.
        if (!prior) invalidate(error);
        else if (prior === view) {
          if (refused === view) return rebuild();
          refused = view;
          pause();
        }
      } else if (error instanceof ReadError && wireRetryable[error.code as WireErrorCode]) {
        // The viewer probes liveness separately. A late page alone must
        // not tear down the feed and every thread sharing this connection.
        retry.schedule(() => {
          if (!port.active() || generation !== current) return;
          if (prior) advance();
          else void load();
        }, error.retry_after_ms, 1000 + Math.random() * 250);
        port.retrying?.(!prior);
      } else port.fail(error);
    } finally {
      reading = false;
      if (prior && current === generation && prior.seq !== view?.seq) {
        pause();
      }
      advance();
    }
  }

  return {
    async load(cursor?: string | Uint8Array) {
      if (cursor ? retry.pending : retry.waitingForOwner) return;
      // The next page is the one after what is on screen, however often a
      // change comes first. Pages between that are not current are read on the way.
      const shown = port.retained();
      if (cursor && live && shown && cursor === view?.next) {
        // Asked for already. It goes on by itself when the changes let it.
        if (settling && depth > shown.depth) return;
        depth = Math.max(depth, shown.depth + 1);
        settling = settleAt = 0;
      }
      return load(cursor);
    },
    reading: () => reading,
    waiting: () => retry.pending,
    wake: retry.wake,
    stop() { retry.clear(); clearTimeout(settle); },
    start() {
      view = port.retained();
      if (!view) {
        depth = port.saved?.()?.depth ?? 1;
        return load();
      }
      const retained = view, pending = partial.get(retained);
      depth = pending?.depth ?? view.depth;
      // Resume the feed before reading more. A batch replaces the prefix.
      if (pending) view = pending.prefix;
      else if (view.behind) view = { ...view, items: index(view.head), depth: 1, behind: undefined };
      follow(view, retained);
    },
  };
}
