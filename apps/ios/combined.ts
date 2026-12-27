import type { ThreadLinkRef } from "../../packages/shared/src/contracts/thread-link";
import type { Computer, Work } from "./dashboard";
import type { GatewayWindow, RemoteOwner } from "./gateway";

/** What one pairing shows. Only a live one can carry a call right now. */
export type View = {
  host: Computer;
  state: string;
  window?: Pick<GatewayWindow, "local" | "owners">;
  items: ReadonlyMap<string, Work>;
  /** When its connection was lost. */
  lost?: number;
};

/** After this long, a pairing's own rows give way to a gateway that is live. */
export const awayLimit = 90000;
const away = (view: View) => view.state !== "Live" && view.lost !== undefined && Date.now() - view.lost >= awayLimit;

/**
 * The computer a paired gateway says it is, when its build can say. A pairing
 * ID is private to this phone, so two gateways that both list one computer can
 * only be matched by this identity.
 */
function identity({ host, window }: Pick<View, "host" | "window">) {
  return window?.local ?? "pairing:" + host.id;
}

/** To-dos, new threads and review checks need CONNECT v7 on every link. */
export function serves(owner: RemoteOwner | undefined) {
  return !!owner?.access && (owner.version ?? 0) >= 7;
}

function rank(view: View, owner: RemoteOwner | undefined) {
  return (view.state === "Live" ? 8 : 0) + (owner?.access === 7 ? 4 : owner?.access ? 2 : 0) + (serves(owner) ? 1 : 0);
}

/**
 * One row per thread across every pairing. A pairing with the owner itself
 * comes first, and keeps its rows while it reconnects. Otherwise use the
 * gateway that can do the most, then the order the computers were paired in.
 * Rows from before a connection was lost stay until something live answers for
 * their computer. Then they could only bring back what it has removed.
 */
export function combine(views: readonly View[]): Work[] {
  if (views.length === 1) return [...views[0]!.items.values()];
  const best = new Map<string, { item: Work; rank: number }>();
  // A build without an identity cannot be matched to a gateway's rows. The
  // same provider thread, created at the same moment, is the same thread.
  const unnamed = new Set<string>();
  const created = (item: Work) => JSON.stringify([item.backend, item.id, item.created]);
  const answered = new Set<string>();
  for (const view of views) {
    if (view.state !== "Live") continue;
    answered.add(identity(view));
    for (const [id, owner] of view.window?.owners ?? []) if (owner.state === "included") answered.add(id);
  }
  for (const view of views) {
    const local = identity(view), lapsed = away(view);
    for (const item of view.items.values()) {
      if ((item.remote ? view.state !== "Live" : lapsed) && answered.has(item.remote ?? local)) continue;
      if (!view.window && item.created) unnamed.add(created(item));
      const key = JSON.stringify([item.remote ?? local, item.backend, item.id]);
      const next = item.remote ? rank(view, view.window?.owners.get(item.remote)) : Infinity;
      const prior = best.get(key);
      if (!prior || next > prior.rank) best.set(key, { item, rank: next });
    }
  }
  const rows: Work[] = [];
  for (const { item } of best.values()) {
    if (!item.remote || !unnamed.has(created(item))) rows.push(item);
  }
  return rows.sort((a, b) => b.updated - a.updated);
}

/** The best pairing to reach each computer that has no live pairing of its own. */
export function through<T extends View>(views: readonly T[]) {
  const paired = new Set(views.filter(view => view.state === "Live").map(identity));
  const routes = new Map<string, { view: T; owner: RemoteOwner; rank: number }>();
  for (const view of views) {
    for (const [id, owner] of view.window?.owners ?? []) {
      if (paired.has(id)) continue;
      const next = rank(view, owner) + (owner.state === "included" ? 16 : 0);
      const prior = routes.get(id);
      if (!prior || next > prior.rank) routes.set(id, { view, owner, rank: next });
    }
  }
  return routes;
}

/** The pairing that is this computer, if the phone has one. */
export function pairedWith<T extends View>(views: readonly T[], id: string) {
  return views.find(view => view.window?.local === id);
}

/**
 * Where a thread link leads from this phone, or undefined when no pairing
 * reaches that computer. A link that names no computer means the one that
 * wrote it. The link never grants anything: the owner authorizes every read.
 */
export function linked<T extends View>(views: readonly T[], from: { host: Computer; remote?: string }, ref: ThreadLinkRef) {
  const own = views.find(view => view.host === from.host);
  const owner = ref.instanceId ?? from.remote;
  let view = own, remote: string | undefined;
  if (owner && owner !== own?.window?.local) {
    view = pairedWith(views, owner);
    if (!view) {
      remote = owner;
      view = owner === from.remote ? own : through(views).get(owner)?.view;
    }
  }
  if (!view) return;
  const row = [...view.items.values()].find(item => item.id === ref.threadId && item.remote === remote
    && (!ref.backend || item.backend === ref.backend));
  return { host: view.host, remote, row, backend: ref.backend ?? row?.backend };
}

/** Whether a row came from the computer that this filter names. */
export function belongs(views: readonly View[], item: { host: Computer; remote?: string }, filter: string) {
  if (!filter || views.length === 1) return true;
  if (!item.remote) return item.host.id === filter;
  return item.remote === (views.find(view => view.host.id === filter)?.window?.local ?? filter);
}
