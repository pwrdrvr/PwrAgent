import { operatorTodoItemKey } from "../../packages/shared/src/contracts/operator-requests";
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

function checked(ms: number) {
  const minutes = Math.floor(ms / 60000);
  return !minutes ? "Checked just now" : "Checked " + (minutes < 60 ? minutes + "m"
    : minutes < 1440 ? Math.floor(minutes / 60) + "h" : Math.floor(minutes / 1440) + "d") + " ago";
}

type Item = { row: Row; route: InboxRoute; key?: string; partial: boolean; link: object; received: number; pending: boolean };

// Only the owner knows the scheduler interval, lease and tracker coverage.
// Never infer quiet from the absence of work, or from the phone's clock.
function evidence(rows: Row[], partial: boolean) {
  const busy = new Set(rows.filter(row => row.state !== "recent" && row.state !== "quiet").map(row => row.projectKey));
  return rows.map(row => {
    if (row.state !== "quiet" || row.kind === "project" && row.projectKey && row.checkedAgoMs !== undefined
      && !partial && !busy.has(undefined) && !busy.has(row.projectKey)) return row;
    return { ...row, state: "unknown" as const, thread: undefined, todoId: undefined };
  });
}

export class FactoryBoard {
  private readonly reads = new FactoryReads<Row>(() => { this.view = ""; this.changed(); });
  private readonly cards = new WeakMap<Row, { location: string; node: HTMLElement; pending: boolean }>();
  private readonly entry = el("button", "Factory", "factory-toggle");
  private readonly menu = el("div", "", "factory-menu");
  private readonly header = el("header", "", "dreaming-header board-header");
  private readonly back = el("button", "Inbox", "factory-toggle factory-return");
  private readonly controls = el("div", "", "inbox-bar factory-bar");
  private readonly project = el("select");
  private readonly summary = el("div", "", "board-status");
  private readonly feed = el("div", "", "factory-feed board-feed");
  private readonly hint = el("p", "Use the mic for GPT Live. On a call, just ask “How’s Factory?”", "board-hint");
  private selected = "";
  private choices = "";
  private view = "";
  private refresh = false;
  active = false;

  constructor(private readonly changed: () => void, private readonly open: (from: InboxReturn, todoId: string, link: object) => void,
    private readonly thread: (route: InboxRoute, key: NonNullable<Row["thread"]>, title: string) => void,
    private readonly arrange: (parent: HTMLElement, nodes: HTMLElement[]) => void) {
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
    if ((!this.active || !routes.length) && this.view) {
      this.view = "";
      this.feed.replaceChildren();
      this.project.replaceChildren();
      this.choices = "";
      this.summary.replaceChildren();
    }
  }

  refreshAges() {
    for (const stamp of this.feed.querySelectorAll<HTMLElement>("[data-received]")) {
      const elapsed = Date.now() - Number(stamp.dataset.received);
      if (stamp.dataset.checked) {
        const label = checked(Number(stamp.dataset.checked) + Math.max(0, elapsed));
        if (stamp.textContent !== label) stamp.textContent = label;
      }
      if (stamp.dataset.quiet && (elapsed < 0 || elapsed >= 60000)) {
        delete stamp.dataset.quiet;
        stamp.textContent = "Refresh to check";
        stamp.closest("article")!.dataset.state = "unknown";
      }
    }
  }

  render(routes: InboxRoute[], term: string, voice: boolean) {
    this.hint.hidden = !voice;
    const nodes = [this.header, this.controls, this.summary, this.hint, this.feed];
    const view = JSON.stringify([this.selected, term, routes.map(route => {
      const read = this.reads.status(route.id);
      return [route.id, route.name, route.state, route.writable, route.boardUpdate, read?.pending, read?.error];
    })]);
    if (this.view === view) return nodes;
    this.view = view;
    const gaps: string[] = [], items: Item[] = [];
    const projects = new Map<string, string>();
    let asOf = Infinity;
    for (const route of routes) {
      const { id, name, state } = route;
      const read = this.reads.status(id);
      if (!read?.result) {
        if (state === "denied" || read?.error === "denied") gaps.push("No access to " + name + ".");
        else if (state === "offline") gaps.push(name + " is offline. Its work isn’t shown.");
        else if (state === "connecting") gaps.push("Connecting to " + name + "…");
        else if (route.boardUpdate || state === "update") {
          const via = route.boardUpdate && route.boardUpdate !== name ? " for " + name : "";
          gaps.push("Update PwrAgent on " + (route.boardUpdate ?? name) + via + ". Check Dreaming for older workflows.");
        } else if (!route.board) gaps.push("This iPhone can’t read Factory on " + name + ".");
        else gaps.push(!read || read.pending ? "Loading " + name + "…" : "Couldn’t load Factory on " + name + ".");
        continue;
      }
      if (read.pending) gaps.push("Refreshing " + name + "…");
      const { rows, total } = read.result;
      const partial = read.result.continued || total > rows.length || rows.some(row => row.partial);
      if (partial) gaps.push("Partial results on " + name + (total > rows.length ? " · " + rows.length + " of " + total : "") + ".");
      else if (!rows.length) gaps.push("No Factory status reported by " + name + ".");
      asOf = Math.min(asOf, read.checked!);
      for (const row of evidence(rows, partial)) {
        const key = row.projectKey && JSON.stringify([id, row.projectKey]);
        if (key && (!projects.has(key) || row.kind === "project")) {
          projects.set(key, (row.project || (row.kind === "project" ? row.title : "Project")) + " · " + name);
        }
        items.push({ row, route, key, partial, link: read.source.link, received: read.checked!, pending: read.pending });
      }
    }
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
    const shown = items.filter(({ row, route, key }) => (!this.selected || key === this.selected)
      && (!term || [row.title, row.project, route.name, row.detail, states[row.state], kinds[row.kind], ...row.steps ?? []]
        .some(value => value?.toLowerCase().includes(term.toLowerCase()))));
    if (!routes.length) gaps.push("No computers selected.");
    if (!shown.length && items.length) gaps.push("No matching Factory status.");
    const status = [];
    if (gaps.length) status.push(el("p", gaps.join(" "), "board-gap"));
    if (Number.isFinite(asOf)) status.push(el("p", "Snapshot at " + new Date(asOf).toLocaleTimeString(), "board-time"));
    this.summary.replaceChildren(...status);

    const parts: HTMLElement[] = [];
    const section = (name: string, rows: Item[]) => {
      if (!rows.length) return;
      parts.push(el("h2", name + " · " + rows.length));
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

  private card({ row, route, partial, link, received, pending }: Item, location: string) {
    const cached = this.cards.get(row);
    if (cached && cached.location === location && cached.pending === pending) return cached.node;
    const project = row.kind === "project";
    const node = el("article", "", project ? "board-project" : "");
    node.dataset.state = row.state;
    const meta = el("strong");
    if (!project) {
      node.append(el("small", location, "todo-meta"));
      meta.append(kinds[row.kind] + " · ");
    }
    const state = el("span", states[row.state]);
    if (row.state === "quiet") {
      state.dataset.received = String(received);
      state.dataset.quiet = "true";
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
    if (!route.writable) meta.append(" · Read only");
    node.append(el("h3", project ? location : row.title), meta);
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
      button.setAttribute("aria-label", [label, row.title, location].join(" · "));
      button.onclick = () => {
        const source = this.reads.status(route.id);
        if (this.active && button.isConnected && source?.source.link === link && !source.pending) run();
      };
      node.append(button);
    };
    const { thread, todoId } = row;
    if (!partial && todoId && !todoId.startsWith("remote-todo:")) action("Review to-do", () => this.open({
      owner: route.id, answers: new Map(),
      item: { key: operatorTodoItemKey(todoId), kind: "todo", label: "To-do", title: row.title, openedAtMs: row.updatedAt ?? 0,
        threadId: "", backend: "" },
    }, todoId, link));
    if (!partial && thread) action("Open work thread", () => this.thread(route, thread, row.title));
    this.cards.set(row, { location, node, pending });
    return node;
  }
}
