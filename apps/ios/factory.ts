import { operatorTodoItemKey } from "../../packages/shared/src/contracts/operator-requests";
import type { ConnectFactoryRow } from "../../packages/shared/src/contracts/pwf3-registry";
import { age } from "./dashboard";
import { sampledCost } from "./todo-card";
import { FactoryReads } from "./factory-reads";
import type { InboxReturn } from "./inbox";
import type { InboxRoute } from "./inbox-reads";

function el<K extends keyof HTMLElementTagNameMap>(tag: K, text = "", style = "") {
  const node = document.createElement(tag);
  node.textContent = text;
  if (style) node.className = style;
  return node;
}

const labels = { repair: "Dreaming repair", draft: "Dreaming draft", notice: "Factory notice", workflow: "Factory" };
const states = { open: "Open", held: "On hold", running: "Running", failed: "Failed", recent: "Recent", desktop: "Review on computer" };

export class FactoryScreen {
  private readonly reads: FactoryReads;
  private readonly toggle = el("button", "Dreaming & Factory", "factory-toggle");
  private readonly controls = el("div", "", "inbox-bar factory-bar");
  private readonly project = el("select");
  private readonly summary = el("p", "", "factory-summary");
  private readonly gaps = el("p", "", "factory-summary");
  private readonly body = el("div", "", "factory-feed");
  private selected = "";
  private options = "";
  private content = "";
  private lastView = "";
  private refresh = false;
  active = false;

  constructor(private readonly changed: () => void, private readonly open: (from: InboxReturn) => void) {
    this.reads = new FactoryReads(() => {
      this.lastView = "";
      changed();
    });
    this.toggle.onclick = () => {
      this.active = !this.active;
      this.toggle.classList.toggle("factory-return", this.active);
      this.toggle.textContent = this.active ? "Back to Inbox" : "Dreaming & Factory";
      this.changed();
    };
    this.project.setAttribute("aria-label", "Factory project and computer");
    this.project.onchange = () => {
      this.selected = this.project.value;
      this.changed();
    };
    const reload = el("button", "Refresh");
    reload.onclick = () => { this.refresh = true; this.changed(); };
    this.controls.append(this.project, reload);
    this.summary.setAttribute("role", "status");
  }

  close() {
    if (this.active) this.toggle.click();
  }

  follow(routes: InboxRoute[], link: (id: string) => object | undefined, visible = true) {
    this.reads.follow(!this.active ? [] : routes.flatMap(({ id, state, factory }) => {
      const token = link(id);
      return state === "live" && factory && token ? [{ id, link: token, read: factory }] : [];
    }), this.refresh && visible);
    if (visible) this.refresh = false;
  }

  render(routes: InboxRoute[], term: string) {
    if (!this.active) {
      this.body.replaceChildren();
      this.content = "";
      this.lastView = "";
      this.selected = "";
      this.options = "";
      this.project.replaceChildren();
      return [this.toggle];
    }
    // Inventory ticks can arrive many times per second. Only scan evidence
    // when a page, route or filter changes.
    const view = JSON.stringify([this.selected, term, routes.map(route => {
      const read = this.reads.status(route.id);
      return [route.id, route.name, route.state, route.outdated, route.factoryGateway, !!route.factory,
        route.writable, read?.pending, !!read?.result, read?.error];
    })]);
    const nodes = [this.toggle, this.controls, this.summary, this.gaps, this.body];
    if (view === this.lastView) return nodes;
    this.lastView = view;
    const gaps: string[] = [];
    let loaded = 0, checked = Infinity;
    const entries: { route: InboxRoute; row: ConnectFactoryRow; key: string }[] = [];
    const projects = new Map<string, string>();
    for (const route of routes) {
      const { name, id, state } = route;
      const page = this.reads.get(id);
      const read = this.reads.status(id);
      if (!page) {
        gaps.push(state === "denied" || read?.error === "denied" ? "This iPhone can’t read work on " + name + "."
          : state === "offline" || state === "connecting" ? name + " is " + state + "."
            : !route.factory ? "Update PwrAgent on " + (route.factoryGateway ?? route.outdated ?? name) + ". Open its to-dos in Inbox or Attention."
              : read?.error ? "Couldn’t load work from " + name + ". Try Refresh." : "Checking " + name + "…");
        continue;
      }
      loaded++;
      if (read?.pending) gaps.push("Refreshing " + name + "…");
      if (read?.checked) checked = Math.min(checked, read.checked);
      if (page.total > page.rows.length) gaps.push(name + " shows " + page.rows.length + " of " + page.total + " items.");
      for (const row of page.rows) {
        const key = JSON.stringify([id, row.projectKey]);
        projects.set(key, (row.project ?? "No project recorded") + " · " + name);
        entries.push({ route, row, key });
      }
    }
    // A failed read or revoked link cannot silently broaden the filter,
    // nor keep displaying the removed project's name.
    if (this.selected && !projects.has(this.selected)) projects.set(this.selected, "Selected project unavailable");
    const options = JSON.stringify([...projects]);
    if (this.options !== options) {
      this.options = options;
      this.project.replaceChildren(new window.Option("All projects", ""),
        ...[...projects].map(([key, label]) => new window.Option(label, key)));
      this.project.value = this.selected;
    }
    const shown = entries.filter(({ row, key }) => (!this.selected || key === this.selected)
      && (!term || [row.title, row.detail, projects.get(key), labels[row.kind], states[row.state], ...row.steps ?? []]
        .some(value => value?.toLowerCase().includes(term.toLowerCase()))));
    const count = new Set(shown.map(item => item.key)).size;
    const status = loaded ? [shown.length + (shown.length === 1 ? " item" : " items"),
      count + (count === 1 ? " project" : " projects"),
      Number.isFinite(checked) && "Checked " + new Date(checked).toLocaleTimeString()].filter(Boolean).join(" · ")
      : routes.length ? "No results available yet" : "No computers selected";
    const warnings = gaps.join(" ");
    this.gaps.hidden = !warnings;
    if (this.gaps.textContent !== warnings) this.gaps.textContent = warnings;
    if (this.summary.textContent !== status) this.summary.textContent = status;
    const signature = JSON.stringify([!!loaded, shown.map(({ row, route }) => [row, route.id, route.name, route.writable])]);
    if (signature !== this.content) {
      this.content = signature;
      const parts: HTMLElement[] = [];
      for (const dreaming of [true, false]) {
        const rows = shown.filter(({ row }) => (row.kind === "repair" || row.kind === "draft") === dreaming);
        if (!rows.length) continue;
        const rank = (row: ConnectFactoryRow) => row.state === "held" ? 0 : row.state === "failed" ? 1 : row.state === "recent" ? 3 : 2;
        rows.sort((a, b) => rank(a.row) - rank(b.row) || b.row.updatedAt - a.row.updatedAt);
        parts.push(el("h2", dreaming ? "Dreaming" : "Factory"));
        if (dreaming) parts.push(el("p", "Profile samples can span projects. Savings are estimates. Prices without a measurement are unknown.", "todo-sub"));
        else parts.push(el("p", "Only the latest 100 workflow runs per computer are checked. Older holds may be missing.", "todo-sub"));
        for (const { row, route, key } of rows) parts.push(this.item(row, route, projects.get(key)!));
      }
      if (loaded && !shown.length) parts.push(el("p", "No matching work. Only the latest 100 workflow runs per computer are checked.", "todo-sub"));
      this.body.replaceChildren(...parts);
    }
    return nodes;
  }

  private item(row: ConnectFactoryRow, route: InboxRoute, location: string) {
    const node = el("article");
    node.append(el("small", location, "todo-meta"), el("h3", row.title),
      el("strong", [labels[row.kind], states[row.state], age(row.updatedAt), !route.writable && "Read only"].filter(Boolean).join(" · ")));
    if (row.detail) {
      node.append(el("p", sampledCost(row.detail), "todo-detail"));
    }
    if (row.kind === "repair" && !row.detail) node.append(el("p", "No evidence supplied · Cost unmeasured", "todo-sub"));
    if (row.until) node.append(el("p", "Held until " + new Date(row.until).toLocaleString()));
    if (row.steps?.length) {
      if (row.kind === "workflow") node.append(el("small", "Recent activity"));
      const list = el("ol");
      list.append(...row.steps.map(step => el("li", step)));
      node.append(list);
    }
    const { todoId } = row;
    if (todoId && row.state !== "running") {
      const review = el("button", row.kind === "repair" ? "Review repair" : "Review to-do", "todo-act");
      review.setAttribute("aria-label", review.textContent + " · " + row.title + " · " + location);
      review.dataset.key = JSON.stringify([route.id, todoId]);
      review.onclick = () => {
        if (!review.isConnected) return;
        this.refresh = true;
        this.open({ owner: route.id, answers: new Map(), factory: row,
          item: { key: operatorTodoItemKey(todoId), kind: "todo", label: labels[row.kind], title: row.title,
            openedAtMs: row.updatedAt, threadId: "", backend: "" } });
      };
      node.append(review);
    }
    return node;
  }
}
