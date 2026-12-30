import type { ConnectFactoryBoardRow as Row } from "../../packages/shared/src/contracts/pwf3-registry";
import { age } from "./dashboard";
import { FactoryReads } from "./factory-reads";
import type { InboxReturn } from "./inbox";
import type { InboxRoute } from "./inbox-reads";

const states = {
  working: "Working", quiet: "Quiet", held: "Held", paused: "Paused", failed: "Failed",
  unknown: "Unknown", needs_you: "Needs you", recent: "Recent", not_checking: "Not checking",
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

type Item = { row: Row; route: InboxRoute; key?: string; partial: boolean; link: object };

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
  private readonly entry = el("button", "Factory", "factory-toggle");
  private readonly menu = el("div", "", "factory-menu");
  private readonly header = el("header", "", "board-header");
  private readonly back = el("button", "Inbox", "factory-toggle factory-return");
  private readonly controls = el("div", "", "inbox-bar factory-bar");
  private readonly project = el("select");
  private readonly summary = el("div", "", "board-status");
  private readonly feed = el("div", "", "factory-feed board-feed");
  private readonly hint = el("p", "Use the mic for GPT Live. During a call, just ask “How’s Factory?”", "board-hint");
  private selected = "";
  private view = "";
  private refresh = false;
  active = false;

  constructor(private readonly changed: () => void, private readonly open: (from: InboxReturn) => void,
    private readonly thread: (route: InboxRoute, key: NonNullable<Row["thread"]>, title: string) => void) {
    this.entry.onclick = () => {
      this.active = true;
      this.changed();
      this.back.focus();
    };
    this.back.onclick = () => { this.close(); this.entry.focus(); };
    const reload = el("button", "Refresh");
    reload.onclick = () => this.returned();
    this.header.append(this.back, reload);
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

  follow(routes: InboxRoute[], link: (id: string) => object | undefined) {
    const sources = this.active ? routes.flatMap(({ id, state, board }) => {
      const token = link(id);
      return state === "live" && board && token ? [{ id, link: token, read: board }] : [];
    }) : [];
    this.reads.follow(sources, this.refresh);
    this.refresh = false;
    if (!sources.length && this.view) {
      this.view = "";
      this.feed.replaceChildren();
      this.project.replaceChildren();
      this.summary.replaceChildren();
    }
  }

  render(routes: InboxRoute[], term: string) {
    const nodes = [this.header, this.controls, this.summary, this.feed, this.hint];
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
      if (!read?.result || read.pending) {
        gaps.push(state === "denied" || read?.error === "denied" ? "No access to " + name + "."
          : state === "offline" ? name + " is offline."
            : state === "connecting" ? "Connecting to " + name + "…"
              : route.boardUpdate || state === "update" ? name + " needs an update on " + (route.boardUpdate ?? name) + ". Check Dreaming for older workflows."
                : read?.pending ? "Loading " + name + "…" : "Couldn’t load Factory on " + name + ".");
        continue;
      }
      const { rows, total } = read.result;
      const partial = total > rows.length || rows.some(row => row.partial);
      if (partial) gaps.push("Partial results on " + name + (total > rows.length ? " · " + rows.length + " of " + total : "") + ".");
      else if (!rows.length) gaps.push("No Factory status reported by " + name + ".");
      asOf = Math.min(asOf, read.checked!);
      for (const row of evidence(rows, partial)) {
        const key = row.projectKey && JSON.stringify([id, row.projectKey]);
        if (key && (!projects.has(key) || row.kind === "project")) {
          projects.set(key, (row.project || (row.kind === "project" ? row.title : "Project")) + " · " + name);
        }
        items.push({ row, route, key, partial, link: read.source.link });
      }
    }
    const labels = new Map<string, number>();
    for (const [key, name] of projects) {
      const n = (labels.get(name) ?? 0) + 1;
      labels.set(name, n);
      if (n > 1) projects.set(key, name + " (" + n + ")");
    }
    if (this.selected && !projects.has(this.selected)) projects.set(this.selected, "Project unavailable");
    this.project.replaceChildren(new window.Option("All projects", ""),
      ...Array.from(projects, ([key, name]) => new window.Option(name, key)));
    this.project.value = this.selected;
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
    section("Recent", work.filter(({ row }) => row.state === "recent"));
    this.feed.replaceChildren(...parts);
    return nodes;
  }

  private card({ row, route, partial, link }: Item, location: string) {
    const project = row.kind === "project";
    const node = el("article", "", project ? "board-project" : "");
    node.dataset.state = row.state;
    const meta = [!project && kinds[row.kind], states[row.state], row.checkedAgoMs !== undefined ? checked(row.checkedAgoMs)
      : project ? "Last check unknown" : row.updatedAt && age(row.updatedAt), !route.writable && "Read only"];
    if (!project) node.append(el("small", location, "todo-meta"));
    node.append(el("h3", project ? location : row.title), el("strong", meta.filter(Boolean).join(" · ")));
    if (row.detail) node.append(el("p", row.detail, "todo-sub"));
    if (row.until !== undefined) node.append(el("p", (row.state === "paused" ? "Paused until " : "Retry at ")
      + new Date(row.until).toLocaleString(), "todo-sub"));
    if (row.steps?.length) {
      const steps = el("ol");
      steps.append(...row.steps.map(step => el("li", step)));
      node.append(steps);
    }
    const action = (label: string, run: () => void) => {
      const button = el("button", label);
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
      item: { key: "todo:" + todoId, kind: "todo", label: "To-do", title: row.title, openedAtMs: row.updatedAt ?? 0,
        threadId: "", backend: "" },
    }));
    if (!partial && thread) action("Open work thread", () => this.thread(route, thread, row.title));
    return node;
  }
}
