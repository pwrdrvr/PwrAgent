import { WireErrorCode, type DetCbor } from "../../packages/shared/src/contracts/pwf3";
import { replayCursor } from "../../packages/shared/src/contracts/pwf3-registry";
import { decodeValue } from "../../packages/shared/src/contracts/pwf3-schema";
import { fields, ReadError, tuple, type openViewer } from "../../packages/federation/relay/viewer";
import { check } from "../../packages/federation/src/pwf3/cbor-values";
import { route, work, type Computer, type Work } from "./dashboard";

type Viewer = Awaited<ReturnType<typeof openViewer>>;
type Fields = ReturnType<typeof fields>;
type Ranked = { owner: string; time: bigint; item: Work };
export type GatewayWindow = {
  local: string;
  name?: string;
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

function coverage(value: DetCbor | undefined) {
  const metadata = fields(value);
  const local = metadata.get(3);
  check(typeof local === "string" && local.length);
  const states = list(metadata.get(1)).map(fields);
  check(states.some(entry => entry.get(1) === local));
  return {
    local, name: metadata.get(4) as string | undefined,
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

export function gatewaySession(host: Computer, viewer: Viewer, port: {
  active(): boolean;
  retained(): GatewayWindow | undefined;
  publish(view: GatewayWindow): void;
  fail(error: unknown): void;
}) {
  let view: GatewayWindow | undefined;
  let generation = 0;
  let live = false;
  let reading = false;
  let rebuilding = false;
  let depth = 1;

  function follow(start: GatewayWindow, resuming = false) {
    const epoch = start.epoch;
    const current = ++generation;
    const active = () => current === generation && port.active();
    viewer.followDashboard(tuple(start.epoch, start.seq), {
      ready() {
        if (!active()) return;
        if (resuming && port.retained()?.epoch !== epoch) return rebuild();
        live = true;
        port.publish(view!);
        void repair();
      },
      batch(batch) {
        if (!active()) return;
        try {
          view = dashboardBatch(host, view!, batch);
        } catch {
          // Rebuild from the head on a discontinuous or unresolvable batch.
          return rebuild();
        }
        if (live) {
          port.publish(view);
          void repair();
        }
      },
      reset(error) {
        if (!active()) return;
        if (error.code === WireErrorCode.ERR_CURSOR_EXPIRED) rebuild();
        else port.fail(error);
      },
    });
  }

  function rebuild() {
    if (rebuilding) return port.fail(new ReadError(WireErrorCode.ERR_CURSOR_EXPIRED));
    rebuilding = true;
    void load();
  }

  async function repair() {
    if (!live || !view || reading) return;
    // A head ACK is not a successful repair until the loaded range is
    // restored. Otherwise repeated cursor expiry loops on the next page.
    if (view.next && view.depth < depth) await load(view.next);
    else rebuilding = false;
  }

  async function load(cursor?: string | Uint8Array) {
    if (!port.active() || reading && (cursor || !live)) return;
    if (cursor && (!live || cursor !== view?.next)) return;
    if (!cursor) {
      generation++;
      live = false;
      viewer.closeDashboard();
    }
    const current = generation;
    const prior = cursor ? view : undefined;
    reading = true;
    try {
      const page = await viewer.read("collection.read", tuple(1, tuple("gateway", "summary"), cursor, 50));
      if (!port.active() || current !== generation || prior && prior !== view) return;
      view = dashboardPage(host, page, prior);
      if (!prior) {
        reading = false;
        follow(view);
      } else {
        depth = Math.max(depth, view.depth);
        port.publish(view);
      }
    } catch (error) {
      if (current === generation && port.active()) {
        if (prior && error instanceof ReadError && error.code === WireErrorCode.ERR_CURSOR_EXPIRED) {
          if (prior === view) rebuild();
        } else port.fail(error);
      }
    } finally {
      if (generation === current) reading = false;
      if (port.active()) void repair();
    }
  }

  return {
    load,
    start() {
      view = port.retained();
      if (!view) return load();
      depth = view.depth;
      follow(view, true);
    },
  };
}
