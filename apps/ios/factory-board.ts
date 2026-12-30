import { operatorTodoItemKey } from "../../packages/shared/src/contracts/operator-requests";
import { isThreadLinkId } from "../../packages/shared/src/contracts/thread-link";
import type { ConnectFactoryBoardRow as Row } from "../../packages/shared/src/contracts/pwf3-registry";
import { age } from "./dashboard";
import { FactoryReads } from "./factory-reads";
import type { InboxReturn } from "./inbox";
import type { InboxRoute } from "./inbox-reads";

const states = {
  working: "Working", quiet: "Quiet", held: "Held", paused: "Paused", failed: "Failed",
  unknown: "Unknown", needs_you: "Needs you", recent: "Recent", not_checking: "Not checking", queued: "Queued",
};
const kinds = { workflow: "Workflow", autopilot: "Autopilot", backlog: "Backlog", notice: "Notice", project: "Project" };

function el<K extends keyof HTMLElementTagNameMap>(tag: K, text = "", style = "") {
  const node = document.createElement(tag);
  node.textContent = text;
  if (style) node.className = style;
  return node;
}

function checked(ms: number, prefix: string) {
  const minutes = Math.floor(ms / 60000);
  return prefix + (!minutes ? " just now" : " " + (minutes < 60 ? minutes + "m"
    : minutes < 1440 ? Math.floor(minutes / 60) + "h" : Math.floor(minutes / 1440) + "d") + " ago");
}

type Item = { row: Row; route: InboxRoute; key?: string; work?: string; link: object; received: number; pending: boolean };
const safeId = (id: string) => isThreadLinkId(id) && !/[\p{Cc}\p{Cf}\uD800-\uDFFF]/u.test(id);
const identity = (thread: NonNullable<Row["thread"]>) => JSON.stringify([thread.backend, thread.threadId]);

// Only the owner knows the scheduler interval, lease and tracker coverage.
// Never infer quiet from the absence of work, or from the phone's clock.
function evidence(rows: Row[], truncated: boolean) {
  const busy = new Set<string | undefined>();
  const projects = new Map<string, string | undefined>();
  const todos = new Set<string>(), ambiguous = new Set<string>();
  for (const row of rows) {
    if (row.partial || row.state !== "recent" && row.state !== "quiet") busy.add(row.projectKey);
    if (row.todoId) {
      if (todos.has(row.todoId)) ambiguous.add(row.todoId);
      todos.add(row.todoId);
    }
    if (row.thread) {
      const id = identity(row.thread);
      if (projects.has(id) && projects.get(id) !== (row.projectKey ?? "")) projects.set(id, undefined);
      else if (!projects.has(id)) projects.set(id, row.projectKey ?? "");
    }
  }
  return rows.map(row => {
    if (row.state === "quiet" && (row.kind !== "project" || !row.projectKey || row.checkedAgoMs === undefined
      || truncated || busy.has(undefined) || busy.has(row.projectKey))) {
      return { ...row, state: "unknown" as const, thread: undefined, todoId: undefined };
    }
    const { thread, todoId } = row;
    if (!thread && !todoId) return row;
    if (row.kind === "project" || row.partial || row.state === "unknown" || row.state === "not_checking"
      || thread && (!safeId(thread.threadId) || !safeId(thread.backend) || projects.get(identity(thread)) === undefined)
      || todoId && (!safeId(todoId) || ambiguous.has(todoId) || todoId.startsWith("remote-todo:"))) {
      return { ...row, thread: undefined, todoId: undefined };
    }
    return row;
  });
}

export class FactoryBoard {
  private readonly reads = new FactoryReads<Row>(() => { this.view = ""; this.changed(); });
  private readonly cards = new WeakMap<Row, { location: string; work?: string; node: HTMLElement; pending: boolean }>();
  private readonly entry = el("button", "Factory", "factory-toggle");
  private readonly menu = el("div", "", "factory-menu");
  private readonly header = el("header", "", "dreaming-header board-header");
  private readonly back = el("button", "Inbox", "factory-toggle factory-return");
  private readonly controls = el("div", "", "inbox-bar factory-bar");
  private readonly project = el("select");
  private readonly summary = el("div", "", "board-status");
  private readonly feed = el("div", "", "factory-feed board-feed");
  private readonly hint = el("p", "Use the mic for GPT Live. On a call, just ask “How’s Factory?”", "board-hint");
  private readonly host = el("div", "", "board-host");
  private readonly destination = el("span");
  private selected = "";
  private choices = "";
  private view = "";
  private linked: Item[] = [];
  private refresh = false;
  private expiry?: number;
  active = false;

  constructor(private readonly changed: () => void,
    private readonly open: (from: InboxReturn, todoId: string, link: object, thread?: Row["thread"]) => void,
    private readonly thread: (route: InboxRoute, key: NonNullable<Row["thread"]>, title: string) => void,
    private readonly arrange: (parent: HTMLElement, nodes: HTMLElement[]) => void,
    private readonly title?: (route: InboxRoute, thread: NonNullable<Row["thread"]>) => string | undefined,
    changeHost?: () => void) {
    const change = el("button", "Change");
    change.setAttribute("aria-label", "Change where calls start");
    change.onclick = () => { change.focus({ preventScroll: true }); changeHost?.(); };
    this.host.append(this.destination, change);
    this.host.hidden = true;
    this.entry.onclick = () => {
      this.active = true;
      this.changed();
      this.back.focus();
    };
    this.back.onclick = () => { this.close(); this.entry.focus(); };
    const reload = el("button", "Refresh");
    reload.onclick = () => this.returned();
    this.header.append(this.back, el("h1", "Factory"), reload);
    this.project.setAttribute("aria-label", "Factory project and computer");
    this.project.onchange = () => { this.selected = this.project.value; this.changed(); };
    this.controls.append(this.project);
    this.summary.setAttribute("role", "status");
  }

  entries(dreaming: HTMLElement) {
    if (dreaming.parentNode !== this.menu) this.menu.replaceChildren(this.entry, dreaming);
    return this.menu;
  }

  close() {
    if (!this.active) return;
    this.active = false;
    this.selected = "";
    this.changed();
  }

  returned() {
    this.refresh = true;
    this.changed();
  }

  pause() { this.reads.pause(); }

  follow(routes: InboxRoute[], link: (id: string) => object | undefined, visible = true) {
    const sources = this.active ? routes.flatMap(({ id, state, board }) => {
      const token = link(id);
      return state === "live" && board && token ? [{ id, link: token, read: board }] : [];
    }) : [];
    this.reads.follow(sources, visible && this.refresh, false, visible);
    if (visible) this.refresh = false;
    if (!this.active || !routes.length) {
      window.clearTimeout(this.expiry);
      if (!this.view && !this.linked.length) return;
      this.view = "";
      this.linked = [];
      this.feed.replaceChildren();
      this.project.replaceChildren();
      this.choices = "";
      this.summary.replaceChildren();
    }
  }

  refreshAges() {
    window.clearTimeout(this.expiry);
    const now = Date.now();
    let next = Infinity;
    for (const stamp of this.feed.querySelectorAll<HTMLElement>("[data-received]")) {
      const elapsed = now - Number(stamp.dataset.received);
      if (stamp.dataset.checked) {
        const state = stamp.closest("article")!.dataset.state!;
        const prefix = ["failed", "paused", "unknown", "not_checking"].includes(state) ? "Last good check" : "Checked";
        const label = checked(Number(stamp.dataset.checked) + Math.max(0, elapsed), prefix);
        if (stamp.textContent !== label) stamp.textContent = label;
      }
      if (!stamp.dataset.fresh) continue;
      if (elapsed < 0 || elapsed >= 60000) {
        delete stamp.dataset.fresh;
        stamp.dataset.expired = "true";
        stamp.textContent = "Refresh to check";
        stamp.closest("article")!.dataset.state = "unknown";
      } else next = Math.min(next, 60000 - elapsed);
    }
    const heading = this.feed.querySelector("[data-working]");
    if (heading && this.feed.querySelector("article:not(.board-project) [data-expired]")) heading.textContent = "At last refresh";
    if (Number.isFinite(next)) this.expiry = window.setTimeout(() => this.refreshAges(), next);
  }

  calls(message: string, canAsk: boolean) {
    this.host.hidden = !message;
    if (this.destination.textContent !== message) this.destination.textContent = message;
    this.hint.hidden = !canAsk;
  }

  render(routes: InboxRoute[], term: string, filtered = false) {
    const nodes = [this.header, this.controls, this.summary, this.host, this.hint, this.feed];
    const view = JSON.stringify([this.selected, term, filtered, routes.map(route => {
      const read = this.reads.status(route.id);
      return [route.id, route.name, route.state, route.state === "offline" && route.lastSeen,
        route.writable, route.boardUpdate, read?.pending, read?.error];
    })]);
    // A title may arrive, change or leave the live inventory between board reads.
    if (this.view === view && this.linked.every(({ row, route, work }) => work === this.title?.(route, row.thread!))) return nodes;
    this.view = view;
    const gaps: string[] = [], items: Item[] = [], names: string[] = [];
    const projects = new Map<string, string>();
    let asOf = Infinity;
    for (const route of routes) {
      const { id, name, state, lastSeen } = route;
      const read = this.reads.status(id);
      if (!read?.result) {
        if (state === "denied" || read?.error === "denied") gaps.push("No access to " + name + ".");
        else if (state === "offline") {
          const seen = lastSeen ? " Last seen " + new Date(lastSeen).toLocaleString(undefined, { dateStyle: "short", timeStyle: "short" }) + "." : "";
          gaps.push(name + " is offline." + seen + " Its work isn’t shown.");
        } else if (state === "connecting") gaps.push("Connecting to " + name + "…");
        else if (route.boardUpdate || state === "update") {
          const via = route.boardUpdate && route.boardUpdate !== name ? " for " + name : "";
          gaps.push("Update PwrAgent on " + (route.boardUpdate ?? name) + via + ". Check Dreaming for older workflows.");
        } else if (!route.board) gaps.push("This iPhone can’t read Factory on " + name + ".");
        else gaps.push(!read || read.pending ? "Loading " + name + "…" : "Couldn’t load Factory on " + name + ".");
        continue;
      }
      if (read.pending) gaps.push("Refreshing " + name + "…");
      names.push(name);
      const { rows, total } = read.result;
      const truncated = !!read.result.continued || total > rows.length;
      if (truncated || rows.some(row => row.partial)) {
        // The owner can signal incomplete coverage without knowing how many rows are missing.
        gaps.push("Partial results on " + name + ".");
      } else if (!rows.length) gaps.push("No Factory status reported by " + name + ".");
      asOf = Math.min(asOf, read.checked!);
      for (const row of evidence(rows, truncated)) {
        const key = row.projectKey && JSON.stringify([id, row.projectKey]);
        if (key && (!projects.has(key) || row.kind === "project")) {
          projects.set(key, (row.project || (row.kind === "project" ? row.title : "Project")) + " · " + name);
        }
        const work = row.thread && this.title?.(route, row.thread);
        items.push({ row, route, key, work, link: read.source.link, received: read.checked!, pending: read.pending });
      }
    }
    this.linked = items.filter(item => item.row.thread);
    const labels = new Map<string, number>();
    for (const [key, name] of projects) {
      const n = (labels.get(name) ?? 0) + 1;
      labels.set(name, n);
      if (n > 1) projects.set(key, name + " (" + n + ")");
    }
    if (this.selected && !projects.has(this.selected)) projects.set(this.selected, "Project unavailable");
    const choices = JSON.stringify([...projects]);
    if (choices !== this.choices) {
      this.choices = choices;
      this.project.replaceChildren(new window.Option("All projects", ""),
        ...Array.from(projects, ([key, name]) => new window.Option(name, key)));
      this.project.value = this.selected;
    }
    this.controls.hidden = !projects.size;
    const shown = items.filter(({ row, route, key, work }) => (!this.selected || key === this.selected)
      && (!term || [work, row.title, row.project, route.name, row.detail, states[row.state], kinds[row.kind], ...row.steps ?? []]
        .some(value => value?.toLowerCase().includes(term.toLowerCase()))));
    if (!routes.length) gaps.push("No computers selected.");
    if (!shown.length && items.length) gaps.push("No matching Factory status.");
    const status = [];
    if (gaps.length) status.push(el("p", gaps.join(" "), "board-gap"));
    const coverage = names.length ? (filtered ? "Filtered to " : "Showing ") + new Intl.ListFormat("en").format(names)
      + " · Snapshot at " + new Date(asOf).toLocaleTimeString() + ". " : "";
    status.push(el("p", filtered ? coverage || "Computer filter on." : coverage + "Other computers may be offline or not shared.", "board-time"));
    this.summary.replaceChildren(...status);

    const parts: HTMLElement[] = [];
    const section = (name: string, rows: Item[]) => {
      if (!rows.length) return;
      const heading = el("h2", name + " · " + rows.length);
      if (name === "Working") heading.dataset.working = "true";
      parts.push(heading);
      for (const item of rows) parts.push(this.card(item, item.key ? projects.get(item.key)! :
        [item.row.project, item.route.name].filter(Boolean).join(" · ")));
    };
    const work = shown.filter(item => item.row.kind !== "project");
    section("Needs you", work.filter(({ row }) => row.state === "needs_you" || row.state === "failed"));
    section("Held", work.filter(({ row }) => row.state === "held" || row.state === "paused"));
    section("Check status", work.filter(({ row }) => row.state === "unknown" || row.state === "not_checking"));
    section("Projects", shown.filter(item => item.row.kind === "project"));
    section("Working", work.filter(({ row }) => row.state === "working"));
    section("Queued", work.filter(({ row }) => row.state === "queued"));
    section("Recent", work.filter(({ row }) => row.state === "recent"));
    const focus = document.activeElement;
    const key = focus && this.feed.contains(focus) ? focus.getAttribute("data-key") : undefined;
    this.arrange(this.feed, parts);
    if (key && document.activeElement !== focus) {
      const next = [...this.feed.querySelectorAll<HTMLButtonElement>("button")].find(button => button.dataset.key === key);
      (next ?? this.back).focus({ preventScroll: !!next });
    }
    this.refreshAges();
    return nodes;
  }

  private card({ row, route, work, link, received, pending }: Item, location: string) {
    const cached = this.cards.get(row);
    if (cached && cached.location === location && cached.work === work && cached.pending === pending) return cached.node;
    const project = row.kind === "project";
    const node = el("article", "", project ? "board-project" : "");
    node.dataset.state = row.state;
    const meta = el("strong");
    if (!project) {
      node.append(el("small", location, "todo-meta"));
      meta.append((work && work !== row.title ? row.title : kinds[row.kind]) + " · ");
    }
    const state = el("span", states[row.state]);
    if (row.state === "quiet" || row.state === "working") {
      state.dataset.received = String(received);
      state.dataset.fresh = "true";
    }
    meta.append(state);
    if (row.checkedAgoMs !== undefined) {
      const stamp = el("span");
      stamp.dataset.checked = String(row.checkedAgoMs);
      stamp.dataset.received = String(received);
      meta.append(" · ", stamp);
    } else if (project) meta.append(" · Last check unknown");
    else if (row.updatedAt) {
      const stamp = el("time", age(row.updatedAt));
      stamp.dataset.updated = String(row.updatedAt);
      meta.append(" · ", stamp);
    }
    if (row.partial) meta.append(" · Incomplete");
    if (!route.writable) meta.append(" · Read only");
    node.append(el("h3", project ? location : work || row.title), meta);
    if (project && row.project && row.title !== row.project) node.append(el("p", row.title, "todo-sub"));
    if (row.detail) node.append(el("p", row.detail, "todo-sub"));
    if (row.until !== undefined && (row.state === "paused" || row.state === "held")) {
      const retry = new Date(row.until);
      const when = retry.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
      const label = row.state === "paused" ? "Paused until " : "Retry at ";
      node.append(el("p", Number.isNaN(retry.valueOf()) ? "Time unavailable" : label + when, "todo-sub"));
    }
    if (row.steps?.length) {
      const steps = el("ol");
      steps.append(...row.steps.map(step => el("li", step)));
      node.append(steps);
    }
    const action = (label: string, run: () => void) => {
      const button = el("button", label);
      if (pending) button.setAttribute("aria-disabled", "true");
      button.dataset.key = JSON.stringify(["factory", route.id, label, row.todoId, row.thread]);
      button.setAttribute("aria-label", [label, work || row.title, location].join(" · "));
      button.onclick = () => {
        const source = this.reads.status(route.id);
        if (this.active && button.isConnected && source?.source.link === link && !source.pending) run();
      };
      node.append(button);
    };
    const { thread, todoId } = row;
    if (todoId) action("Review to-do", () => this.open({
      owner: route.id, answers: new Map(),
      item: { key: operatorTodoItemKey(todoId), kind: "todo", label: "To-do", title: row.title, openedAtMs: row.updatedAt ?? 0,
        threadId: "", backend: "" },
    }, todoId, link, thread));
    if (thread) action("Open work thread", () => this.thread(route, thread, work || row.title));
    this.cards.set(row, { location, work, node, pending });
    return node;
  }
}
