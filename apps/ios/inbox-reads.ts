import { decodeInboxReply, encodeInboxCall, type InboxCall, type InboxReply, type InboxWireItem } from "../../packages/shared/src/contracts/pwf3-registry";
import { WireErrorCode, type DetCbor } from "../../packages/shared/src/contracts/pwf3";
import {
  compareInboxItems, findInboxProjectGroup, groupInboxProjects, mergeInboxSources,
  type InboxOrder, type InboxPosition, type InboxProject, type InboxProjectGroup,
} from "../../packages/shared/src/action-inbox";
import { ReadError, type DecisionAttempt, type InboxAnswer } from "../../packages/federation/relay/viewer";
import type { Computer } from "./dashboard";

/** One computer, and what this iPhone can ask of it now. */
export type InboxRoute = {
  /** The computer's own ID, whichever pairing reaches it. */
  id: string;
  host: Computer;
  /** Set when a gateway carries the calls. */
  remote?: string;
  name: string;
  state: "live" | "connecting" | "offline" | "update" | "denied";
  /** The computer to update, when that is not this one. */
  outdated?: string;
  /** An older build still sends its to-dos to Attention. */
  todos?: boolean;
  factoryGateway?: string;
  board?(signal: AbortSignal): Promise<ReturnType<typeof import("./factory-reads").boardPage>>;
  boardUpdate?: string;
  lastSeen?: number;
  factory?(): Promise<ReturnType<typeof import("./factory-reads").factoryPage>>;
  /** Whether it takes answers from this iPhone. */
  writable: boolean;
  /** What the dashboard last said about its inbox. */
  count?: number;
  revision?: string;
  /** The session these calls run on. Another one may have another grant. */
  session?: object;
  read?(params: Map<number, DetCbor>): Promise<Map<number, DetCbor>>;
  decide?(attempt: DecisionAttempt, item: InboxWireItem, answer: InboxAnswer): Promise<InboxReply<"decide">>;
};

export type InboxItem = InboxPosition & { route: InboxRoute; item: InboxWireItem; stale: boolean };

export type InboxCoverage = {
  route: InboxRoute;
  /** What the list shows for this computer. */
  state: "current" | "loading" | "stale" | "failed" | "offline" | "update" | "denied";
  hidden: number;
  withheld: boolean;
};

type Entry = {
  items: InboxWireItem[];
  next?: { openedAtMs: number; key: string };
  projects: InboxProject[];
  loaded: boolean;
  hidden: number;
  withheld: boolean;
  /** The inbox these items are from, and the one announced when it was read. */
  revision?: string;
  asked?: string;
  /** Reads in a row that did not find the announced inbox. */
  misses: number;
  session?: object;
  filter: string;
  reading: boolean;
  /** Answered since the read in progress began, which can still list them. */
  gone: Set<string>;
  dirty: boolean;
  error?: "failed" | "denied";
  retryAt: number;
};

const parallel = 4, spacing = 1000;
/** How long a failed read waits before it is tried again. */
export const failureSpacing = 30_000;
export const hex = (bytes: Uint8Array) => Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");

/**
 * The items that wait on every computer this iPhone reaches, merged here. The
 * dashboard says whose inbox changed, and only that computer is read again. A
 * computer that does not answer keeps its last items, marked as old, and never
 * holds back the others.
 */
export class InboxReads {
  private readonly entries = new Map<string, Entry>();
  private routes: InboxRoute[] = [];
  private links = new Map<string, { route: InboxRoute; token: object }>();
  private active = false;
  private order: InboxOrder = "newest";
  private selected?: Pick<InboxProjectGroup, "repositoryKeys" | "members" | "label">;
  private generation = 0;
  private running = 0;
  private extending = false;
  private timer?: ReturnType<typeof setTimeout>;

  constructor(private readonly changed: () => void, private readonly signal: AbortSignal) {
    signal.addEventListener("abort", () => clearTimeout(this.timer), { once: true });
  }

  get sort() { return this.order; }
  get project() { return this.selected; }
  route(id: string) { return this.links.get(id)?.route; }
  /** Remote owners can go away and return on the same gateway connection. */
  link(id: string) { return this.links.get(id)?.token; }

  /** The dashboard changed. Nothing is read while the inbox is not on screen. */
  follow(routes: InboxRoute[], active: boolean) {
    this.routes = routes;
    this.active = active;
    this.links = new Map(routes.map(route => {
      const last = this.links.get(route.id);
      const same = last && last.route.session === route.session && last.route.state === route.state
        && last.route.remote === route.remote && last.route.writable === route.writable;
      return [route.id, { route, token: same ? last.token : {} }];
    }));
    for (const id of this.entries.keys()) if (!this.links.has(id)) this.entries.delete(id);
    // Items from a computer that took this iPhone's access away do not stay.
    for (const { id, state } of routes) if (state === "denied") this.entries.delete(id);
    this.drain();
  }

  setOrder(order: InboxOrder) {
    if (order !== this.order) this.restart(() => { this.order = order; });
  }

  setProject(group?: InboxProjectGroup) {
    this.restart(() => { this.selected = group && { repositoryKeys: group.repositoryKeys, members: group.members, label: group.label }; });
  }

  /** Every page so far has another order or another filter. Keep the projects. */
  private restart(apply: () => void) {
    apply();
    this.generation++;
    for (const [id, entry] of this.entries) this.entries.set(id, { ...fresh(), projects: entry.projects });
    this.changed();
    this.drain();
  }

  refresh(id?: string) {
    for (const [key, entry] of this.entries) if (!id || key === id) {
      entry.dirty = true;
      entry.error = undefined;
      entry.retryAt = 0;
    }
    this.drain();
  }

  /** An answer was accepted. Its item is gone before the computer says so. */
  answered(id: string, key: string) {
    const entry = this.entries.get(id);
    if (!entry) return;
    entry.items = entry.items.filter(item => item.key !== key);
    if (entry.reading) entry.gone.add(key);
    this.refresh(id);
    this.changed();
  }

  groups(): InboxProjectGroup[] {
    return groupInboxProjects(this.routes.flatMap(({ id, name }) => {
      const entry = this.entries.get(id);
      return entry ? [{ owner: id, label: name, projects: entry.projects }] : [];
    }));
  }

  private group() {
    return this.selected && (findInboxProjectGroup(this.groups(), this.selected) ?? this.selected);
  }

  /** The chosen project's keys on each computer. A computer reads only its own. */
  private filters() {
    const group = this.group();
    return group && ((id: string) => group.members.filter(({ owner }) => owner === id).map(({ key }) => key).sort().slice(0, 64));
  }

  /** `only` narrows to one computer, as the dashboard's own filter does. */
  view(only?: (route: InboxRoute) => boolean): { items: InboxItem[]; more: boolean; coverage: InboxCoverage[] } {
    const shown = only ? this.routes.filter(only) : this.routes;
    const { items, more } = mergeInboxSources(this.sources(shown), this.order);
    const coverage = shown.map((route): InboxCoverage => {
      const entry = this.entries.get(route.id);
      const state = route.state === "update" || route.state === "denied" ? route.state
        : route.state === "offline" ? (entry?.loaded ? "stale" : "offline")
          : entry?.error === "denied" ? "denied" : entry?.error ? "failed"
            : !entry?.loaded ? "loading" : route.state === "connecting" || entry.session !== this.link(route.id) ? "stale" : "current";
      return { route, state, hidden: entry?.hidden ?? 0, withheld: entry?.withheld ?? false };
    });
    return { items, more, coverage };
  }

  // A computer that has not answered yet is reported, and holds nothing back.
  private sources(routes: readonly InboxRoute[]) {
    return routes.flatMap(route => {
      const entry = this.entries.get(route.id);
      if (!entry?.loaded) return [];
      const stale = route.state !== "live" || !!entry.error || entry.session !== this.link(route.id);
      // Nothing more can come from a computer that does not answer.
      return [{ more: !!entry.next && !stale, items: entry.items.map((item): InboxItem =>
        ({ owner: route.id, key: item.key, openedAt: item.openedAtMs, route, item, stale })) }];
    });
  }

  /** Read on where the merged list stops, until it has more than `before` items. */
  async more(only?: (route: InboxRoute) => boolean, before = this.view(only).items.length) {
    if (this.extending) return;
    this.extending = true;
    const { generation } = this;
    try {
      const compare = compareInboxItems(this.order);
      for (let page = 0; page < 8 && !this.signal.aborted && generation === this.generation; page++) {
        const now = this.view(only);
        if (!now.more || now.items.length > before) return;
        const edges = this.sources(only ? this.routes.filter(only) : this.routes).filter(({ more }) => more)
          .map(({ items }) => items.at(-1)!).sort(compare);
        const { route } = edges[0]!;
        const entry = this.entries.get(route.id)!;
        // A refresh is replacing these pages, and reads as far as they went.
        if (entry.reading) return;
        if (!await this.read(route, entry, true)) return;
      }
    } finally {
      this.extending = false;
      this.changed();
    }
  }

  private due(route: InboxRoute, entry: Entry, projects: string[] | undefined) {
    if (route.state !== "live" || !route.read || entry.reading) return;
    const another = entry.session !== this.link(route.id);
    // An answer can be newer than what the dashboard last said. That is
    // announced next, unless the inbox changed back first. So look again, a
    // few times.
    const missed = entry.loaded && !entry.error && route.revision !== entry.revision && entry.misses < 4;
    const announced = route.revision !== entry.asked && route.revision !== entry.revision;
    const moved = announced || missed
      // It joined the chosen project, or left it.
      || String(projects) !== entry.filter;
    if (entry.error === "denied" && !another && !moved && !entry.dirty) return;
    if (entry.loaded && !entry.error && !entry.dirty && !another && !moved) return;
    const backoff = missed && !announced && !entry.dirty ? spacing * (4 ** entry.misses - 1) : 0;
    return another && !entry.loaded ? 0 : Math.max(0, entry.retryAt + backoff - performance.now());
  }

  private drain() {
    clearTimeout(this.timer);
    if (!this.active || this.signal.aborted) return;
    let wait = Infinity;
    const filters = this.filters();
    for (const route of this.routes) {
      const entry = this.entries.get(route.id) ?? fresh();
      const due = this.due(route, entry, filters?.(route.id));
      if (due === undefined) continue;
      this.entries.set(route.id, entry);
      if (due) { wait = Math.min(wait, due); continue; }
      if (this.running >= parallel) return;
      void this.read(route, entry, false);
    }
    if (wait < Infinity) this.timer = setTimeout(() => this.drain(), wait);
  }

  /** One computer's next page, or its pages again from the top. */
  private async read(route: InboxRoute, entry: Entry, extend: boolean) {
    // Another order or filter starts new entries, and so does a lost link.
    const session = this.link(route.id);
    const current = () => !this.signal.aborted && this.entries.get(route.id) === entry && this.link(route.id) === session;
    const projects = this.filters()?.(route.id), filter = String(projects);
    entry.reading = true;
    entry.gone.clear();
    // The next page alone does not answer a refresh that waits for its turn.
    if (!extend) entry.dirty = false;
    const depth = extend ? 0 : entry.items.length, asked = route.revision;
    this.running++;
    let revision: string | undefined;
    try {
      const items = extend ? [...entry.items] : [];
      const seen = new Set(items.map(({ key }) => key));
      let after = extend ? entry.next : undefined, page: InboxReply<"list">;
      do {
        const call: InboxCall & { tag: "list" } = { tag: "list", ...(this.order === "oldest" && { oldestFirst: true as const }),
          ...(after && { after }), ...(projects?.length ? { projects } : projects && { limit: 1 }) };
        page = decodeInboxReply("list", await route.read!(encodeInboxCall(call) as Map<number, DetCbor>));
        if (!current()) return false;
        // A later page says nothing about what opened above it.
        revision ??= hex(page.revision);
        // This computer has nothing in the project. Its own projects still count.
        if (projects && !projects.length) page = { ...page, items: [], next: undefined };
        for (const item of page.items) {
          if (seen.has(item.key)) continue;
          seen.add(item.key);
          items.push(item);
        }
        after = page.next;
      } while (after && items.length < depth);
      Object.assign(entry, { items: items.filter(({ key }) => !entry.gone.has(key)), next: after, projects: page.projects, loaded: true, hidden: page.hidden ?? 0, withheld: !!page.withheld,
        error: undefined, retryAt: performance.now() + spacing,
        ...(!extend && { asked, session, filter, revision, misses: revision === asked ? 0 : asked === entry.asked ? entry.misses + 1 : 1 }) });
      return true;
    } catch (error) {
      if (!current()) return false;
      const denied = error instanceof ReadError && error.code === WireErrorCode.ERR_SCOPE_DENIED;
      if (denied) Object.assign(entry, fresh());
      Object.assign(entry, { error: denied ? "denied" : "failed", asked, session, filter, retryAt: performance.now() + failureSpacing });
      return false;
    } finally {
      this.running--;
      entry.reading = false;
      if (!this.signal.aborted) {
        this.changed();
        this.drain();
      }
    }
  }
}

function fresh(): Entry {
  return { items: [], next: undefined, revision: undefined, misses: 0, projects: [], loaded: false, hidden: 0, withheld: false, filter: "", reading: false, gone: new Set(), dirty: false, retryAt: 0 };
}
