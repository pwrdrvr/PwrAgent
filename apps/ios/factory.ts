import { operatorTodoItemKey } from "../../packages/shared/src/contracts/operator-requests";
import type { ConnectDreamingRow } from "../../packages/shared/src/contracts/pwf3-registry";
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

const labels = { scan: "Last scan", correction: "Correction", reflection: "Guidance", started: "Started fix",
  measurement: "Measured change", schedule: "Schedule", repair: "Dreaming repair", draft: "Dreaming draft", notice: "Factory notice", workflow: "Factory" };
const states = { open: "Open", held: "On hold", running: "Running", failed: "Failed", recent: "Recent", desktop: "Review on computer" };

function scanTime(at: number) {
  return new Date(at).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

// Older owners used "Completed" with no evidence of completeness.
// A phone clock or a refresh timestamp cannot make a saved scan old.
function scanSummary(row: ConnectDreamingRow) {
  const old = row.coverage === "old";
  const complete = row.title === "Complete scan" && row.coverage !== "unknown";
  const label = complete ? "Complete scan" : row.coverage === "partial" || row.title === "Partial scan"
    ? "Partial scan" : "Coverage unavailable";
  const partial = !complete || row.coverage === "partial";
  const count = row.state === "recent" && (!partial || (row.count ?? 0) > 0) ? row.count : undefined;
  const open = count === undefined ? "Open count unavailable"
    : (partial ? "At least " : "") + count + " still open from this scan";
  return { label, open, old, count, partial };
}

export class FactoryScreen {
  private readonly reads: FactoryReads;
  private readonly toggle = el("button", "Dreaming", "factory-toggle");
  private readonly controls = el("div", "", "inbox-bar factory-bar");
  private readonly project = el("select");
  private readonly computer = el("select");
  private readonly heading = el("header", "", "dreaming-header");
  private device = "";
  private devices = "";
  private readonly summary = el("p", "", "factory-summary");
  private readonly gaps = el("p", "", "factory-summary");
  private readonly body = el("div", "", "factory-feed");
  private selected = "";
  private options = "";
  private content = "";
  private lastView = "";
  private refresh = false;
  private supersede = false;
  active = false;

  constructor(private readonly changed: () => void, private readonly open: (from: InboxReturn) => void,
    private readonly openFix: (route: InboxRoute, child: NonNullable<ConnectDreamingRow["child"]>, title: string) => void) {
    this.reads = new FactoryReads(() => {
      this.lastView = "";
      changed();
    });
    this.toggle.onclick = () => {
      this.active = !this.active;
      this.toggle.classList.toggle("factory-return", this.active);
      this.toggle.textContent = this.active ? "Inbox" : "Dreaming";
      if (this.active) this.heading.prepend(this.toggle);
      this.changed();
    };
    this.project.setAttribute("aria-label", "Dreaming scan scope and project");
    this.project.onchange = () => {
      this.selected = this.project.value;
      this.changed();
    };
    const reload = el("button", "Refresh");
    reload.onclick = () => { this.refresh = true; this.changed(); };
    this.computer.setAttribute("aria-label", "Dreaming computer");
    this.computer.onchange = () => {
      this.device = this.computer.value;
      this.selected = "";
      this.changed();
    };
    this.heading.append(this.toggle, el("h1", "Dreaming"), reload);
    this.controls.append(this.project, this.computer);
    this.summary.setAttribute("role", "status");
  }

  close() {
    if (this.active) this.toggle.click();
  }

  returned() {
    // A refresh issued before the receipt can still be in flight. Give
    // the returning screen a new read lifetime, retaining both filters.
    this.supersede = true;
    this.refresh = true;
    this.changed();
  }

  follow(routes: InboxRoute[], link: (id: string) => object | undefined, visible = true) {
    this.reads.follow(!this.active ? [] : routes.flatMap(({ id, state, factory }) => {
      const token = link(id);
      return state === "live" && factory && token ? [{ id, link: token, read: factory }] : [];
    }), this.refresh && visible, this.supersede);
    if (visible) this.refresh = this.supersede = false;
  }

  render(routes: InboxRoute[], term: string) {
    if (!this.active) {
      this.body.replaceChildren();
      this.content = "";
      this.lastView = "";
      this.selected = "";
      this.device = "";
      this.devices = "";
      this.options = "";
      this.project.replaceChildren();
      return [this.toggle];
    }
    // Inventory ticks can arrive many times per second. Only scan evidence
    // when a page, route or filter changes.
    const view = JSON.stringify([this.device, this.selected, term, routes.map(route => {
      const read = this.reads.status(route.id);
      return [route.id, route.name, route.state, route.outdated, route.factoryGateway, !!route.factory,
        !!route.board, route.writable, read?.pending, !!read?.result, read?.error];
    })]);
    const nodes = [this.heading, this.controls, this.summary, this.gaps, this.body];
    if (view === this.lastView) return nodes;
    this.lastView = view;
    const devices = new Map(routes.map(route => [route.id, route.name]));
    if (this.device && !devices.has(this.device)) devices.set(this.device, "Computer unavailable");
    const choices = JSON.stringify([...devices]);
    if (choices !== this.devices) {
      this.devices = choices;
      this.computer.replaceChildren(new window.Option("All computers", ""),
        ...[...devices].map(([key, label]) => new window.Option(label, key)));
      this.computer.value = this.device;
    }
    if (this.device) routes = routes.filter(route => route.id === this.device);
    const gaps: string[] = [];
    let loaded = 0, checked = Infinity;
    const entries: { route: InboxRoute; row: ConnectDreamingRow; key: string }[] = [];
    const projects = new Map<string, string>();
    const summaries = new Map<string, string>();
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
      if (page.rows.some(row => row.kind === "schedule" && row.coverage === "partial")) gaps.push("Some schedules on " + name + " may be missing.");
      if (page.total > page.rows.length) gaps.push(route.board ? "Some results on " + name + " may be missing."
        : name + " shows " + page.rows.length + " of " + page.total + " items.");
      for (const row of page.rows) {
        // Some notices are only available here. Workflow runs moved to Factory.
        if (route.board && row.kind === "workflow") continue;
        const key = JSON.stringify([id, row.projectKey, row.scope ?? "project"]);
        const subject = row.scope === "profile" ? "Local profile" : row.scope === "target" ? "Profile → " + row.project
          : row.project ?? "No project recorded";
        projects.set(key, subject + " · " + name);
        if (row.kind === "scan" && row.state === "recent" && !summaries.has(key)) {
          const { count, old, partial } = scanSummary(row);
          if (count !== undefined) summaries.set(key, (old ? " · Old · " : " · ") + count + (partial ? "+" : "") + " open from last scan");
        }
        entries.push({ route, row, key });
      }
    }
    // A failed read or revoked link cannot silently broaden the filter,
    // nor keep displaying the removed project's name.
    if (this.selected && !projects.has(this.selected)) projects.set(this.selected, "Selected project unavailable");
    const choicesByScope = [...projects].map(([key, label]) => [key, label + (summaries.get(key) ?? "")] as const);
    const options = JSON.stringify(choicesByScope);
    if (this.options !== options) {
      this.options = options;
      this.project.replaceChildren(new window.Option("All scopes", ""),
        ...choicesByScope.map(([key, label]) => new window.Option(label, key)));
      this.project.value = this.selected;
    }
    const shown = entries.filter(({ row, key, route }) => (!this.selected || key === this.selected
      || row.scanScopes?.some(scope => {
        const [kind, ...project] = scope.split(":");
        return JSON.stringify([route.id, project.join(":") || undefined, kind]) === this.selected;
      }))
      && (!term || [row.title, row.detail, projects.get(key), labels[row.kind], states[row.state], ...row.steps ?? []]
        .some(value => value?.toLowerCase().includes(term.toLowerCase()))));
    const status = loaded ? [Number.isFinite(checked) && "Phone refreshed " + new Date(checked).toLocaleTimeString(),
      "Run scans on the computer"].filter(Boolean).join(" · ") : routes.length ? "Saved results unavailable" : "No computers selected";
    const warnings = gaps.join(" ");
    this.gaps.hidden = !warnings;
    if (this.gaps.textContent !== warnings) this.gaps.textContent = warnings;
    if (this.summary.textContent !== status) this.summary.textContent = status;
    const signature = JSON.stringify([!!loaded, shown.map(({ row, route }) =>
      [row, route.id, route.name, route.writable, !!route.board, this.reads.status(route.id)?.pending])]);
    if (signature !== this.content) {
      this.content = signature;
      const parts: HTMLElement[] = [];
      const scans = shown.filter(item => item.row.kind === "scan")
        .sort((a, b) => Number(b.row.state === "recent") - Number(a.row.state === "recent"));
      const more = el("details", "", "dream-scans");
      const computers = new Set<string>();
      for (const { row, key, route } of scans) {
        const box = el("article", "", "dream-scan");
        const completed = row.state === "recent";
        const { old, label, open } = scanSummary(row);
        const when = scanTime(row.updatedAt);
        box.append(el("strong", projects.get(key)!), el("h3", (completed ? "Last scan" : "Last run · " + row.title) + " · " + when));
        if (completed) box.append(el("p", (old ? "Old · " : "") + label + " · 7-day window"), el("p", open));
        else box.append(el("p", "This run has no saved scan"));
        if (row.detail) box.append(el("p", row.detail + (row.until ? " · " + scanTime(row.until) : "")));
        if (row.source) box.append(el("small", (completed ? "Scan by " : "Run by ") + row.source, "todo-sub"));
        if (computers.has(route.id)) more.append(box);
        else parts.push(box);
        computers.add(route.id);
      }
      if (more.childElementCount) {
        more.prepend(el("summary", "More scan details (" + more.childElementCount + ")"));
        parts.push(more);
      }
      if (loaded && !scans.length) parts.push(el("p", "No saved scan available for this selection.", "todo-sub"));
      const groups: [string, ConnectDreamingRow["kind"][], string][] = [
        ["To review", ["repair", "correction", "reflection", "draft"], "No visible proposals in this selection."],
        ["In progress", ["started"], "No started fixes visible."],
        ["Measured change", ["measurement"], "No tracked results available."],
        ["Schedules", ["schedule"], "No schedules visible."],
        ["Notices", ["notice"], ""],
        ["Factory", ["notice", "workflow"], ""],
      ];
      for (const [name, kinds, empty] of groups) {
        const rows = shown.filter(({ row, route }) => kinds.includes(row.kind)
          && (row.kind !== "notice" || !!route.board === (name === "Notices")));
        if (!loaded || !rows.length && !empty) continue;
        parts.push(el("h2", name));
        if (!rows.length) parts.push(el("p", empty, "todo-sub"));
        if (name === "In progress" && rows.some(item => item.row.state !== "failed")) parts.push(el("p", "Choose Mark live on the owner’s desktop after adoption.", "todo-sub"));
        if (name === "Schedules") parts.push(el("p", "Manage schedules on the owner’s desktop.", "todo-sub"));
        if (name === "Factory") parts.push(el("p", "Latest 100 workflow runs per computer. Older holds may be missing.", "todo-sub"));
        const rank = (row: ConnectDreamingRow) => name !== "Factory" ? kinds.indexOf(row.kind)
          : row.state === "held" ? 0 : row.state === "failed" ? 1 : row.state === "recent" ? 3 : 2;
        rows.sort((a, b) => rank(a.row) - rank(b.row) || b.row.updatedAt - a.row.updatedAt);
        for (const { row, route, key } of rows) parts.push(this.item(row, route, projects.get(key)!));
      }
      this.body.replaceChildren(...parts);
    }
    return nodes;
  }

  private item(row: ConnectDreamingRow, route: InboxRoute, location: string) {
    const node = el("article");
    const reviewOnly = row.kind === "correction" || row.kind === "reflection";
    const state = reviewOnly ? "Review only" : row.kind === "started" || row.kind === "measurement" || row.kind === "schedule"
      ? undefined : states[row.state];
    node.append(el("small", location, "todo-meta"), el("h3", row.title),
      el("strong", [labels[row.kind], state, row.updatedAt ? age(row.updatedAt) : undefined, !route.writable && "Read only"].filter(Boolean).join(" · ")));
    if (row.source) node.append(el("small", "Agent · " + row.source, "todo-sub"));
    if (row.detail) {
      const detail = row.kind === "repair" ? row.detail.replace("Cost not measured", "Cost unmeasured") : sampledCost(row.detail);
      node.append(el("p", detail, "todo-detail"));
    }
    if (row.kind === "repair" && !row.detail) node.append(el("p", "No evidence supplied · Cost unmeasured", "todo-sub"));
    if (row.until) node.append(el("p", (row.kind === "schedule" ? "Next run · " : "Held until ") + new Date(row.until).toLocaleString()));
    if (row.kind === "repair" && row.steps?.length) node.append(el("p", row.steps.join(" "), "todo-sub"));
    else if (row.steps?.length) {
      if (row.kind === "workflow") node.append(el("small", "Recent activity"));
      const list = el("ol");
      list.append(...row.steps.map(step => el("li", step)));
      node.append(list);
    }
    const { todoId, child } = row;
    if (row.kind === "started" && child) {
      const button = el("button", "Open fix thread", "todo-act");
      button.setAttribute("aria-label", "Open fix thread · " + row.title + " · " + location);
      button.onclick = () => { if (button.isConnected) this.openFix(route, child, row.title); };
      node.append(button);
    }
    if (todoId && row.state !== "running") {
      const review = el("button", row.kind === "repair" ? "Review repair" : row.kind === "reflection" ? "Review guidance" : reviewOnly ? "Review correction" : "Review to-do", "todo-act");
      review.setAttribute("aria-label", review.textContent + " · " + row.title + " · " + location);
      review.disabled = !!this.reads.status(route.id)?.pending;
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
