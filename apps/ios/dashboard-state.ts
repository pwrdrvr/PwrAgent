import type { Computer, Work } from "./dashboard";
import type { GatewayWindow } from "./gateway";

export type Tab = "Attention" | "Inbox" | "Threads" | "Reviews" | "Settings";
type Range = {
  items: Map<string, Work>;
  depth: number;
  window?: GatewayWindow;
  updated?: number;
  coverage?: "checking" | "degraded";
  /** Read from this iPhone's storage. The rows can be shown, but not resumed. */
  saved?: true;
};
type Position = { scroll: number; focus?: string };

// Pairing object identity includes both pins. Re-pairing never picks up the
// old projection, even if it uses the same hostname or instance identifier.
// Store only the applied gateway window in memory, never a session or grant.
// A lost connection deletes nothing. Only a refusal, a changed identity or
// Forget does.
export class DashboardState {
  private readonly ranges = new WeakMap<Computer, Range>();
  private readonly positions = new Map<string, Position>();
  private readonly choices = new Map<Tab, { scope: string; filter: string }>();

  range(host: Computer) {
    let range = this.ranges.get(host);
    if (!range) {
      range = { items: new Map(), depth: 0 };
      this.ranges.set(host, range);
    }
    return range;
  }

  commit(host: Computer, { items, depth, updated, coverage, window }: Range) {
    this.ranges.set(host, { items, depth, updated, coverage, window });
  }

  /** Show what an earlier run of the app saved, unless this one has read more. */
  restore(host: Computer, range: Range) {
    if (!this.ranges.get(host)?.depth) this.ranges.set(host, { ...range, saved: true });
  }

  purge(host: Computer, thread?: string) {
    const range = this.ranges.get(host);
    if (thread && range) {
      range.items.delete(thread);
      range.window = undefined;
    }
    else this.ranges.delete(host);
    for (const position of this.positions.values()) {
      if (position.focus && JSON.parse(position.focus)[0] === host.id) position.focus = undefined;
    }
  }

  remember(tab: Tab, scope: string, filter: string, position: Position, project = "", query = "") {
    this.choices.set(tab, { scope, filter });
    this.positions.set(JSON.stringify([tab, scope, filter, project, query]), position);
  }

  choice(tab: Tab) {
    return this.choices.get(tab) ?? { scope: "All", filter: "" };
  }

  position(tab: Tab, scope: string, filter: string, project = "", query = "") {
    return this.positions.get(JSON.stringify([tab, scope, filter, project, query]));
  }

  forget(host: Computer) {
    this.purge(host);
    for (const [tab, choice] of this.choices) if (choice.filter === host.id) this.choices.delete(tab);
    for (const key of this.positions.keys()) if (JSON.parse(key)[2] === host.id) this.positions.delete(key);
  }
}
