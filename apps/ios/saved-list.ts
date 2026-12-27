import { route, type Computer, type Work } from "./dashboard";
import type { GatewayWindow, RemoteOwner } from "./gateway";
import type { Content, Meta } from "./saved";

type Listed = {
  items: ReadonlyMap<string, Work>;
  window?: GatewayWindow;
  updated?: number;
};
/** More than a person scrolls before the live list is back. */
const most = 200, page = 50;

/** One computer's thread list for storage: its newest rows, and who they belong to. */
export function listContent({ items, window, updated }: Listed, name: string | undefined): Content {
  const rows = [...items].sort(([, a], [, b]) => b.updated - a.updated).slice(0, most);
  const owners = [...window?.owners ?? []].map(([id, { state, access, name, version }]) => [id, { state, access, name, version }]);
  return {
    items: rows.map(([id, { host: _host, ...value }]) => ({ id, value })),
    meta: { at: updated ?? 0, name, ...(window && { local: window.local, owners }) },
  };
}

/** What listContent saved, for a computer that may be away. */
export function listed(host: Computer, { meta, items }: { meta: Meta; items: object[] }) {
  const rows = (items as Omit<Work, "host">[]).map(item => ({ ...item, host }))
    .sort((a, b) => b.updated - a.updated);
  const map = new Map<string, Work>(rows.map(item => [route(host, item), item]));
  const depth = Math.ceil(rows.length / page) || 1;
  // Its position in the owner's feed is not kept: a new read replaces it.
  const window: GatewayWindow | undefined = typeof meta.local !== "string" ? undefined : {
    local: meta.local, owners: new Map(meta.owners as [string, RemoteOwner][]), partial: false, included: 0,
    revision: new Uint8Array(), epoch: 0n, seq: 0n, depth, head: [], items: map,
  };
  return { name: meta.name, range: { items: map, depth, window, updated: meta.at } };
}
