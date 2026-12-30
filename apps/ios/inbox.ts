import { findInboxProjectGroup, inboxLimits, INBOX_NO_PROJECT, type InboxAnswers, type InboxChoice, type InboxField, type InboxSection } from "../../packages/shared/src/action-inbox";
import { sanitizeProjectDisplayName } from "../../packages/shared/src/connect-display-labels";
import { decodeInboxReply, encodeInboxCall, type InboxReply } from "../../packages/shared/src/contracts/pwf3-registry";
import { WireErrorCode, type DetCbor } from "../../packages/shared/src/contracts/pwf3";
import { fields, ReadError, tuple, type DecisionAttempt, type InboxAnswer, type openViewer } from "../../packages/federation/relay/viewer";
import { age, type Computer, type Thread } from "./dashboard";
import { failureSpacing, hex, type InboxCoverage, type InboxItem, type InboxReads, type InboxRoute } from "./inbox-reads";
import { grow } from "./composer";
import type { Said } from "./toast";
import { decodeTodos, refusalText } from "./todos";
import { renderTodoCard } from "./todo-card";
import type { UndoPort } from "./todo-undo";

type Viewer = Awaited<ReturnType<typeof openViewer>>;

type Answers = Map<string, { values: string[]; text?: string }>;
type RequestField = NonNullable<InboxReply<"item">["request"]>["fields"][number];
/** What was filled in and not sent, by item. Only in memory, and never a secret. */
const unsent = new Map<string, InboxReturn>();
const unsentKey = ({ owner, item }: InboxReturn) => JSON.stringify([owner, item.key]);
/** An open item, with what was filled in for the request that was read. */
export type InboxReturn = { owner: string; item: InboxItem["item"]; answers: Answers;
  /** The questions as they were asked. An answer stays only with the same question. */
  asked?: Map<string, string>;
  /** Return to the Factory snapshot after reviewing a to-do. */
  board?: { todoId: string; link: object; thread?: { threadId: string; backend: string }; run(): void };
  factory?: import("../../packages/shared/src/contracts/pwf3-registry").ConnectDreamingRow;
  /** The request that was read. */
  digest?: string;
  /** The thread it was opened from. Without one, Back is the list. */
  back?: { label: string; run(): void } };

export type InboxScreenPort = {
  reads: InboxReads;
  /** Which computers the dashboard's own filter keeps. */
  only(route: InboxRoute): boolean;
  /** What the search field narrows the loaded items to. */
  query(): string;
  viewer(host: Computer): Viewer | undefined;
  /** Takes back the dismissal of a card on host, or on remote behind it. */
  undo(host: Computer, remote?: string): UndoPort;
  /** `back` reopens this item from the thread. */
  openThread(host: Computer, thread: Thread, back?: InboxReturn, problem?: string): void;
  /** `again` opens the same item after the app was away. */
  push(title: string, previous: () => void, again: () => InboxReturn, label: string): AbortSignal;
  pop(): void;
  detail: HTMLElement;
  status: HTMLElement;
  announce(text: string, more?: Said): void;
  /** Opens an item from wherever the person is now. */
  reopen(from: InboxReturn): void;
};

function el<K extends keyof HTMLElementTagNameMap>(tag: K, text = "", className = "") {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function press(text: string, run: () => void, className = "") {
  const node = el("button", text, className);
  node.type = "button";
  node.onclick = run;
  return node;
}

const plural = (count: number, one: string) => count + " " + one + (count === 1 ? "" : "s");

/** What the list leaves out for one computer, and why. Silence would read as nothing. */
export function inboxGap({ route: { name, outdated = name, todos }, state, hidden, withheld }: InboxCoverage): string | undefined {
  if (state === "loading") return "Checking " + name + "…";
  if (state === "offline") return name + " is offline. Anything waiting there isn’t shown.";
  if (state === "stale") return name + " isn’t connected. These items may be out of date.";
  if (state === "failed") return name + " didn’t answer. Anything new there isn’t shown.";
  if (state === "denied") return "This iPhone can’t read the inbox on " + name + ".";
  if (state === "update") return "Update PwrAgent on " + outdated + " to see what waits " + (outdated === name ? "there." : "on " + name + ".")
    + (todos ? " Its to-dos are in Attention." : "");
  return [
    withheld && "Approvals are waiting on " + name + ". Only that computer may answer them.",
    hidden && plural(hidden, "more item") + " on " + name + (hidden === 1 ? " belongs" : " belong") + " to threads this iPhone can’t open.",
  ].filter(Boolean).join(" ") || undefined;
}

/** Every update draws the list again, so it holds this many rows until more are asked for. */
const pageRows = 50;

/**
 * The inbox list. Rows keep their nodes across updates, so nothing moves the
 * VoiceOver focus or a scroll position when another computer answers.
 */
export class InboxScreen {
  private readonly rows = new Map<string, { node: HTMLButtonElement; signature: string }>();
  private bar?: { node: HTMLElement; project: HTMLSelectElement; order: HTMLButtonElement; signature: string };
  private coverage?: { node: HTMLElement; signature: string };
  private projects = new Map<string, string>();
  private readonly tail = el("p");
  private readonly extend = press("Show more", () => this.more(), "notice");
  private limit = pageRows;
  /** Loaded items that the list does not show yet, and whether anything at all is left to show. */
  private held = false;
  private rest = false;
  private opened?: { owner: string; key: string; changed(): void; reopened(): void };

  constructor(private readonly port: InboxScreenPort) {}

  more() {
    if (!this.rest) return;
    this.limit += pageRows;
    void this.port.reads.more(this.port.only, this.held ? 0 : undefined);
  }

  /** A to-do that was closed from its own screen is open again. */
  reopened(owner: string, key: string) {
    if (this.opened?.owner === owner && this.opened.key === key) this.opened.reopened();
  }

  changed() { this.opened?.changed(); }

  render(): HTMLElement[] {
    this.changed();
    const { items, more, coverage } = this.port.reads.view(this.port.only);
    this.projects = new Map(this.port.reads.groups().flatMap(({ label, members }) =>
      members.map(({ owner, key }) => [JSON.stringify([owner, key]), sanitizeProjectDisplayName(label) ?? ""] as const)));
    const term = this.port.query().toLowerCase();
    const found = !term ? items : items.filter(({ item, route }) =>
      [item.title, item.detail ?? "", item.label, item.threadTitle ?? "", route.name, this.projectOf(route.id, item)].some(text => text.toLowerCase().includes(term)));
    const shown = found.slice(0, this.limit);
    this.held = found.length > shown.length;
    const keys = new Set<string>();
    const nodes: HTMLElement[] = [this.controls(), ...this.gaps(coverage)];
    for (const entry of shown) {
      const key = JSON.stringify([entry.owner, entry.key]);
      keys.add(key);
      nodes.push(this.row(key, entry));
    }
    for (const key of this.rows.keys()) if (!keys.has(key)) this.rows.delete(key);
    if (!shown.length) {
      const checking = coverage.some(({ state }) => state === "loading");
      const complete = coverage.length > 0 && coverage.every(source => !inboxGap(source));
      const place = this.port.reads.project ? " in " + this.port.reads.project.label : "";
      // A computer that was offline at launch may never have appeared.
      const text = term ? "No loaded item matches." : checking ? "" : complete
        ? "Nothing waiting" + place + " on the computers checked. Other computers may be offline or not shared."
        : "Nothing else to show" + place + ".";
      if (this.tail.textContent !== text) this.tail.textContent = text;
      if (text) nodes.push(this.tail);
    }
    this.rest = more || this.held;
    if (this.rest) nodes.push(this.extend);
    return nodes;
  }

  private projectOf(owner: string, { project }: InboxItem["item"]) {
    return project === INBOX_NO_PROJECT ? "" : this.projects.get(JSON.stringify([owner, project])) ?? "";
  }

  private controls() {
    const { reads } = this.port;
    if (!this.bar) {
      const node = el("div", "", "inbox-bar");
      const project = el("select");
      project.setAttribute("aria-label", "Project");
      project.onchange = () => {
        this.limit = pageRows;
        reads.setProject(reads.groups().find(({ id }) => id === project.value));
      };
      const order = press("", () => {
        this.limit = pageRows;
        reads.setOrder(reads.sort === "newest" ? "oldest" : "newest");
      });
      node.append(project, order);
      this.bar = { node, project, order, signature: "" };
    }
    const { node, project, order } = this.bar;
    const groups = reads.groups(), { project: selected } = reads;
    const current = selected && findInboxProjectGroup(groups, selected);
    const options = [["", "All projects"], ...groups.map(({ id, label, detail, count }) =>
      [id, (sanitizeProjectDisplayName(label) ?? "Project") + (detail ? " · " + detail : "") + " (" + count + ")"])];
    // A chosen project with nothing left in it stays chosen.
    if (selected && !current) options.push(["selected", selected.label + " (0)"]);
    const value = current?.id ?? (selected ? "selected" : "");
    const signature = JSON.stringify([options, value]);
    if (signature !== this.bar.signature) {
      this.bar.signature = signature;
      project.replaceChildren(...options.map(([id, label]) => new window.Option(label, id)));
      project.value = value;
    }
    const text = reads.sort === "newest" ? "Newest first" : "Oldest first";
    if (order.textContent !== text) {
      order.textContent = text;
      order.setAttribute("aria-label", text + ". Change the order");
    }
    return node;
  }

  private gaps(coverage: InboxCoverage[]) {
    const gaps = coverage.flatMap(source => {
      const text = inboxGap(source);
      return text ? [{ text, retry: source.state === "failed" ? source.route.id : undefined }] : [];
    });
    if (!gaps.length) return [];
    const signature = JSON.stringify(gaps);
    if (this.coverage?.signature !== signature) {
      const node = el("section", "", "inbox-gaps");
      node.setAttribute("aria-label", "Not everything is shown");
      for (const { text, retry } of gaps) {
        const line = el("div");
        line.append(el("p", text));
        if (retry) line.append(press("Try again", () => this.port.reads.refresh(retry)));
        node.append(line);
      }
      this.coverage = { node, signature };
    }
    return [this.coverage.node];
  }

  private row(key: string, { item, route, stale }: InboxItem) {
    const project = this.projectOf(route.id, item);
    const signature = JSON.stringify([item, route.name, stale, project]);
    let entry = this.rows.get(key);
    if (!entry) {
      entry = { node: press("", () => {}, "inbox-row"), signature: "" };
      entry.node.dataset.key = key;
      this.rows.set(key, entry);
    }
    const { node } = entry;
    node.onclick = () => this.open({ owner: route.id, item, answers: new Map() });
    if (entry.signature === signature) {
      const stamp = node.querySelector("time"), text = age(item.openedAtMs);
      if (stamp && stamp.textContent !== text) stamp.textContent = text;
      return node;
    }
    entry.signature = signature;
    node.classList.toggle("offline", stale);
    const kind = el("span", item.answered ? "Answer sent" : item.label, "todo-badge" + (item.blocking ? " todo-badge-warn" : ""));
    const when = el("time", age(item.openedAtMs), "row-age");
    when.dataset.updated = String(item.openedAtMs);
    const meta = [project, route.name, item.threadTitle].filter(Boolean).join(" · ");
    const head = el("span", "", "inbox-row-head");
    head.append(kind, when);
    node.replaceChildren(head, el("span", item.title, "row-title"));
    if (item.detail) node.append(el("small", item.detail, "inbox-row-detail"));
    node.append(el("small", meta, "row-meta"));
    return node;
  }

  open(from: InboxReturn) {
    const { port } = this, key = unsentKey(from), kept = unsent.get(key);
    if (kept && !from.answers.size) from = { ...from, answers: kept.answers, asked: kept.asked, digest: kept.digest };
    let view: InboxDetail | undefined;
    const parent = from.back?.label ?? (from.board ? "Factory" : from.factory ? "Dreaming" : "Inbox");
    const lifetime = port.push(from.item.label, () => (from.back?.run ?? from.board?.run ?? port.pop)(), () => view?.left() ?? from, parent);
    if (from.factory || from.board) document.getElementById("back")?.focus({ preventScroll: true });
    view = new InboxDetail(port, from, lifetime);
    this.opened = view;
    lifetime.addEventListener("abort", () => {
      if (this.opened === view) this.opened = undefined;
      unsent.delete(key);
      const left = view!.left();
      if (view!.answered || ![...left.answers.values()].some(({ values, text }) => values.length || text)) return;
      if (unsent.size >= 20) unsent.delete(unsent.keys().next().value!);
      unsent.set(key, left);
    }, { once: true });
  }
}

/**
 * One item with everything its computer would act on. An answer names what was
 * read, so the computer refuses it if the request has changed since.
 */
class InboxDetail {
  private shown?: { reply: InboxReply<"item">; raw: Map<number, DetCbor> };
  private readonly answers: Answers = new Map();
  private readonly feedback = el("p", "", "todo-error");
  private actions = el("div", "", "inbox-actions");
  private readonly needs = el("p", "", "todo-sub inbox-needs");
  // The same answer keeps its ID, so asking again never answers twice.
  private request?: DecisionAttempt & { asks: string; choice: InboxChoice; answer: InboxAnswer };
  private revision?: string;
  private writable?: boolean;
  private session?: object;
  private link?: object;
  /** The last read, if it failed: the link it ran on, if any, and what was said. */
  private failed?: { session?: object; text?: string };
  private reading = false;
  private again = false;
  private busy = false;
  private done = false;
  /** The questions on screen, as they were asked. */
  private asked = new Map<string, string>();
  private settling = false;
  private painted = false;
  private item: InboxItem["item"];
  readonly key: string;
  readonly owner: string;

  constructor(private readonly port: InboxScreenPort, private readonly from: InboxReturn, private readonly lifetime: AbortSignal) {
    this.item = from.item;
    this.owner = from.owner;
    this.key = from.item.key;
    this.feedback.setAttribute("role", "status");
    lifetime.addEventListener("abort", () => this.forget(), { once: true });
    port.detail.append(el("p", "Loading…", "todo-sub"));
    void this.read();
  }

  // Nothing keeps a secret once its form is gone, not even to come back to.
  private forget() {
    for (const { id, secret } of this.shown?.reply.request?.fields ?? []) if (secret) this.answers.delete(id);
    this.request = undefined;
  }

  left(): InboxReturn {
    if (!this.shown) return this.from;
    const secret = new Set(this.shown.reply.request?.fields.filter(field => field.secret).map(({ id }) => id));
    return { owner: this.owner, item: this.item, answers: new Map([...this.answers].filter(([id]) => !secret.has(id))),
      factory: this.from.factory, board: this.from.board, asked: this.asked, digest: hex(this.shown.reply.digest), ...(this.from.back && { back: this.from.back }) };
  }

  get answered() { return this.done; }

  /** Its to-do was closed from here, and is open again. */
  reopened() {
    if (!this.done || this.item.kind !== "todo" || this.lifetime.aborted) return;
    this.done = false;
    this.shown = undefined;
    this.port.detail.replaceChildren(el("p", "Loading…", "todo-sub"));
    void this.read();
  }

  private leave() { (this.from.back?.run ?? this.from.board?.run ?? this.port.pop)(); }

  private inspected = false;
  private get route() { return this.port.reads.route(this.owner); }

  // Board details belong to the precise read grant that offered the handoff.
  private lostBoardLink() {
    if (!this.from.board || this.from.board.link === this.port.reads.link(this.owner)) return false;
    if (this.done && !this.shown) return true;
    this.shown = undefined;
    this.port.status.textContent = "";
    this.finish("The connection changed. Return to Factory to check again.");
    return true;
  }

  /** Its computer's inbox moved, or the link to it did. */
  changed() {
    const { route } = this;
    if (this.lifetime.aborted || this.lostBoardLink()) return;
    if (!route || route.state === "denied") {
      this.forget();
      this.answers.clear();
      this.asked.clear();
      this.shown = undefined;
      this.link = undefined;
      this.revision = undefined;
      // Even that it ended is no longer on screen. It is read again once access is back.
      this.done = false;
      this.port.status.textContent = "";
      this.say(route ? "This iPhone can’t read the inbox on " + route.name + "." : "That computer is no longer connected.");
      return;
    }
    if (this.done) return;
    const writable = route?.state === "live" && route.writable;
    // A to-do's card holds the link it was made with.
    if (this.shown?.reply.todo && (writable !== this.writable || (route?.session && route.session !== this.session))) this.paint();
    else if (writable !== this.writable) this.paintActions();
    if (route?.state === "live") {
      // A new link may answer what the last one did not.
      if (route.revision !== this.revision || this.link !== this.port.reads.link(this.owner)
        || (this.failed && route.session !== this.failed.session)) void this.read();
    } else if (!this.shown && !this.reading) void this.read();
  }

  private async read() {
    // The pane belongs to another screen once this one is left.
    if (this.lifetime.aborted || this.done || this.lostBoardLink()) return;
    const { route } = this;
    if (this.reading) { this.again = true; return; }
    // Its computer can come back on the same session, with the inbox it had.
    if (route?.state === "connecting") { this.failed = { text: this.failed?.text }; return; }
    if (!route?.read || route.state !== "live") {
      const text = !route ? "That computer is no longer connected."
        : route.state === "denied" || route.state === "update" ? inboxGap({ route, state: route.state, hidden: 0, withheld: false })!
          : route.name + " is offline. Try again when it reconnects.";
      this.failed = { text };
      return this.say(text);
    }
    this.reading = true;
    const { failed } = this;
    this.failed = undefined;
    this.revision = route.revision;
    const link = this.link = this.port.reads.link(this.owner);
    const current = () => !this.lifetime.aborted && !this.done && link === this.port.reads.link(this.owner)
      && this.route?.revision === route.revision;
    try {
      const raw = await route.read(encodeInboxCall({ tag: "item", key: this.key }) as Map<number, DetCbor>);
      if (!current()) return;
      if (this.busy) { this.revision = undefined; return; }
      const reply = decodeInboxReply("item", raw);
      const { board } = this.from;
      const expected = board?.thread;
      if (board && (reply.item.key !== this.key || reply.item.kind !== "todo" || reply.todo?.todo.id !== board.todoId
        || expected && (reply.item.threadId !== expected.threadId || reply.item.backend !== expected.backend
          || reply.todo.todo.threadId !== expected.threadId || reply.todo.todo.backend !== expected.backend))) {
        this.shown = undefined;
        this.port.status.textContent = "";
        return this.finish("This to-do changed. Return to Factory to review it again.");
      }
      const same = this.shown && hex(this.shown.reply.digest) === hex(reply.digest) && this.item.answered === reply.item.answered;
      if (same) {
        if (failed && this.feedback.textContent === failed.text) this.say("");
        return;
      }
      // It can also have changed while the person was in its thread, or the app was away.
      const open = !!this.shown, changed = open || !!this.from.digest && this.from.digest !== hex(reply.digest);
      this.shown = { reply, raw };
      this.item = reply.item;
      this.request = undefined;
      this.paint();
      if (changed) {
        this.say("This changed while " + (open ? "it was open" : "you were away") + ". Read it again before you answer.");
        // A finger already on its way down must not answer the new request.
        this.settling = true;
        this.paintActions();
        setTimeout(() => {
          this.settling = false;
          if (!this.lifetime.aborted) this.paintActions();
        }, 1000);
      }
    } catch (error) {
      if (!current()) return;
      if (error instanceof ReadError && error.code === WireErrorCode.ERR_RESOURCE_NOT_FOUND) return this.finish(this.item.kind === "todo"
        ? "This to-do is closed." : "This was already answered, or its thread stopped waiting.");
      const text = refusalText(error, route.name) ?? "Couldn’t load this from " + route.name + ".";
      const mark = this.failed = { session: route.session, text };
      this.say(text);
      // What is on screen may be out of date. Do not wait for another change to find out.
      setTimeout(() => { if (this.failed === mark && !this.lifetime.aborted) void this.read(); }, failureSpacing);
      if (!this.shown) this.port.detail.replaceChildren(this.feedback, press("Try again", () => { this.say(""); void this.read(); }));
    } finally {
      this.reading = false;
      if (this.again) {
        this.again = false;
        void this.read();
      }
    }
  }

  private say(text: string, waiting = false) {
    this.feedback.hidden = !text;
    this.feedback.className = waiting ? "todo-feedback" : "todo-error";
    // Setting the same text again would make VoiceOver repeat it.
    if (this.feedback.textContent !== text) this.feedback.textContent = text;
    // Until the item is read there is only "Loading…" to replace.
    if (!this.shown && text) this.port.detail.replaceChildren(this.feedback);
    else if (!this.feedback.isConnected) this.port.detail.append(this.feedback);
  }

  /** Nothing more can be done here. Leave what was read on screen. */
  private finish(text: string) {
    this.done = true;
    const back = this.from.board ? "Back to Factory" : this.from.back ? "Back to the thread" : "Back to Inbox";
    this.actions.replaceChildren(el("p", text, "todo-feedback"), press(back, () => this.leave(), "primary"));
    this.feedback.hidden = true;
    const { detail } = this.port;
    for (const input of detail.querySelectorAll<HTMLInputElement>("input, textarea, button.todo-act, button.todo-step")) input.disabled = true;
    if (!this.shown) detail.replaceChildren(this.actions);
    else if (!this.actions.isConnected) detail.append(this.actions);
  }

  private paint() {
    const { port, item } = this;
    const { reply, raw } = this.shown!;
    const { route } = this;
    const target = port.detail;
    const given = this.painted ? new Map(this.answers) : this.from.answers, asked = this.painted ? this.asked : this.from.asked;
    this.painted = true;
    this.asked = new Map((reply.request?.fields ?? []).map(field => [field.id, JSON.stringify(field)]));
    const kept = (field: RequestField) => asked?.get(field.id) === this.asked.get(field.id) ? given.get(field.id) : undefined;
    this.answers.clear();
    this.feedback.hidden = true;
    port.status.textContent = "Open " + (age(item.openedAtMs) === "Now" ? "less than a minute" : age(item.openedAtMs)) + " · " + (route?.name ?? "");
    const nodes: HTMLElement[] = [];
    const place = press((item.threadTitle ?? "Open its thread") + " ›", () => {
      const now = this.route;
      if (this.from.board && (this.lifetime.aborted || this.done || this.lostBoardLink())) return;
      if (this.from.back) this.leave();
      else if (now) port.openThread(now.host, { id: item.threadId, backend: item.backend, title: item.threadTitle ?? "Thread",
        ...(now.remote && { remote: now.remote, machine: now.name }) }, this.left());
    }, "todo-thread-link");
    place.setAttribute("aria-label", "Open thread " + (item.threadTitle ?? ""));
    if (reply.todo) {
      nodes.push(place, ...reply.todo.sections.map(section), this.todo(reply, raw));
    } else {
      const request = reply.request!;
      nodes.push(el("h1", request.title), place, ...request.sections.map(section),
        ...request.fields.map(field => this.field(field, kept(field))));
      if (request.note) nodes.push(el("p", request.note, "inbox-note"));
      this.actions = el("div", "", "inbox-actions");
      nodes.push(this.feedback, this.actions);
      this.paintActions();
    }
    target.replaceChildren(...nodes);
    target.scrollTop = 0;
  }

  // A card already knows its own action, confirmation and steps.
  private todo({ todo }: InboxReply<"item">, raw: Map<number, DetCbor>) {
    const { port, route } = this;
    this.writable = route?.state === "live" && route.writable;
    this.session = route?.session;
    if (!route) return el("p", "That computer is no longer connected.", "todo-sub");
    const row = fields(fields(raw.get(4)).get(1));
    const [card] = decodeTodos(route.host, tuple(undefined, undefined, undefined, undefined, undefined, [row]), route.remote);
    const proposal = this.from.factory;
    if (proposal && (card?.id !== proposal.todoId || !this.inspected && card?.updatedAt !== proposal.updatedAt
      || (proposal.kind === "correction" || proposal.kind === "reflection") && card?.action
      || proposal.kind === "repair" && (card?.action?.type !== "start_thread" || !card.project))) {
      return el("p", "This proposal changed. Return to Dreaming and review the latest card.", "todo-error");
    }
    if (!card) return el("p", "Update this app to see this to-do.", "todo-sub");
    this.inspected = true;
    // The list cuts a long prompt. This one is whole, and so can be started.
    if (card.action && todo!.prompt) Object.assign(card.action, { prompt: todo!.prompt, promptHash: todo!.promptHash });
    const reviewedLink = port.reads.link(this.owner);
    const node = renderTodoCard(card, {
      confirmRepair: proposal?.kind === "repair",
      current: () => !this.lifetime.aborted && !this.done && this.route?.state === "live" && this.route.session === route.session
        && this.route.writable && this.port.reads.link(this.owner) === reviewedLink,
      onRefreshDetail: () => void this.read(),
      hostLabel: route.name, viewer: port.viewer(route.host), writable: route.writable && route.state === "live", showThreadLink: false,
      undo: port.undo(route.host, route.remote),
      here: () => !this.lifetime.aborted,
      onOpenThread: (host, thread, problem) => {
        port.openThread(host, thread.remote ? { ...thread, machine: route.name } : thread, undefined, problem);
      },
      onRefresh: () => {
        port.reads.refresh(route.id);
        void this.read();
      },
    });
    node.classList.add("inbox-todo");
    return node;
  }

  private field(field: RequestField,
    kept?: { values: string[]; text?: string }) {
    const { kind, id, label, description, options, value } = field as InboxField;
    const box = el("fieldset", "", "inbox-field");
    box.append(el("legend", label + (field.required ? "" : " (optional)")));
    if (description) box.append(el("p", description, "todo-sub"));
    const answer = { values: [...kept?.values ?? value ?? []], text: kept?.text };
    this.answers.set(id, answer);
    const typed = (set: (text: string) => void, name: string, initial = "") => {
      const input = field.secret ? Object.assign(el("input"), { type: "password", autocomplete: "off" }) : el("textarea");
      if (input instanceof window.HTMLTextAreaElement) {
        input.rows = field.options ? 1 : 2;
        input.addEventListener("input", () => grow(input as HTMLTextAreaElement));
      }
      input.value = initial;
      input.setAttribute("aria-label", name);
      input.oninput = () => { set(input.value); this.gate(); };
      box.append(input);
      return input;
    };
    const choices: { value?: string; label: string; description?: string; preview?: string }[] | undefined = kind === "boolean" ? [{ value: "true", label: "Yes" }, { value: "false", label: "No" }]
      // A radio cannot be taken back, so an optional choice offers none.
      : kind === "single" && !field.required && options ? [...options, { label: "No answer" }] : options;
    if (!choices) {
      const input = typed(text => { answer.values = text ? [text] : []; }, label, answer.values[0]);
      if (kind === "number") input.inputMode = "decimal";
      return box;
    }
    const inputs: HTMLInputElement[] = [];
    let other: HTMLElement & { value: string } | undefined;
    for (const option of choices) {
      const line = el("label", "", "inbox-option");
      const input = Object.assign(el("input"), { type: kind === "multi" ? "checkbox" : "radio", name: "field-" + id, value: option.value ?? "" });
      input.checked = option.value === undefined ? !answer.values.length && !answer.text : answer.values.includes(option.value);
      input.onchange = () => {
        answer.values = choices.flatMap(({ value }, i) => value !== undefined && inputs[i]!.checked ? [value] : []);
        if (kind !== "multi" && other) { other.value = ""; answer.text = undefined; }
        this.gate();
      };
      inputs.push(input);
      const text = el("span", option.label);
      if (option.description) text.append(el("small", option.description));
      line.append(input, text);
      box.append(line);
      if (option.preview) box.append(el("pre", option.preview, "inbox-code"));
    }
    if (field.other) {
      other = typed(text => {
        answer.text = text || undefined;
        // One answer only: typing one takes the choice back.
        if (text && kind !== "multi") { answer.values = []; for (const input of inputs) input.checked = false; }
      }, "Your own answer to " + label, answer.text);
      other.setAttribute("placeholder", "Or type your own answer");
    }
    return box;
  }

  /** How many required questions have no answer yet. */
  private missing() {
    return this.shown?.reply.request?.fields.filter(({ id, required }) => {
      const { values, text } = this.answers.get(id) ?? { values: [] };
      return required && !values.length && !text?.trim();
    }).length ?? 0;
  }

  private complete() { return !!this.shown?.reply.request && !this.missing(); }

  private gate() {
    for (const node of this.actions.querySelectorAll<HTMLButtonElement>("button[data-effect]")) {
      node.disabled = this.busy || this.settling || (node.dataset.effect === "allow" && !this.complete());
    }
    const open = this.busy ? 0 : this.missing(), all = this.shown?.reply.request?.fields.length ?? 0;
    const text = !open ? "" : all === 1 ? "Answer the question to send." : "Answer " + plural(open, "more question") + " to send.";
    this.needs.hidden = !text;
    if (this.needs.textContent !== text) this.needs.textContent = text;
  }

  private paintActions() {
    const request = this.shown?.reply.request;
    if (!request || this.done) return;
    const { route } = this;
    // Its thread is where to answer. The note says so.
    if (this.item.kind === "dependency") return this.actions.replaceChildren();
    const writable = this.writable = route?.state === "live" && route.writable;
    if (!writable) {
      return this.actions.replaceChildren(el("p", route?.state !== "live"
        ? (route?.name ?? "That computer") + " isn’t connected. You can answer when it reconnects."
        : "This iPhone can’t answer requests on " + route.name + ".", "todo-sub"));
    }
    if (this.request?.checking) {
      const { choice } = this.request;
      const check = press("Check answer", () => void this.decide(choice), "primary");
      check.dataset.effect = "check";
      this.actions.replaceChildren(check);
      this.gate();
      return;
    }
    const act = (choice: InboxChoice) => {
      const node = press(choice.label, () => void this.decide(choice), choice.role === "primary" ? "primary" : "");
      node.dataset.effect = choice.effect;
      return node;
    };
    const others = request.choices.filter(({ role }) => role === "other");
    const row = el("div", "", "inbox-answers");
    row.append(...["decline", "primary"].flatMap(role => request.choices.filter(choice => choice.role === role)).map(act));
    const nodes: HTMLElement[] = [row];
    if (others.length) {
      const more = el("details", "", "inbox-more");
      const wasOpen = this.actions.querySelector("details")?.open;
      more.append(el("summary", "More options"), ...others.map(act));
      if (wasOpen) more.open = true;
      nodes.push(more);
    }
    this.actions.replaceChildren(this.needs, ...nodes);
    this.gate();
  }

  private async decide(choice: InboxChoice) {
    const { route, shown } = this;
    if (this.busy || this.settling || this.done || !shown || !route?.decide || route.state !== "live" || !route.writable) return;
    const given: InboxAnswers = this.answers;
    // An emptied field is an answer too, or its default would be sent.
    const answers = choice.effect === "allow"
      ? [...given].map(([id, { values, text }]) => ({ id, values: [...values], ...(text && { text }) })) : [];
    if (!this.request?.checking && answers.some(({ values, text = "" }) =>
      [...values, text].some(value => new TextEncoder().encode(value).length > inboxLimits.answerBytes))) {
      return this.say("This answer is too long to send from here. Shorten it, or answer in its thread on a computer.");
    }
    const asks = JSON.stringify([choice.id, answers]);
    if (!this.request || (!this.request.checking && this.request.asks !== asks)) this.request = {
      id: crypto.randomUUID(), at: Date.now(), asks, choice,
      answer: { key: this.key, digest: shown.reply.digest, choice: choice.id, ...(answers.length && { answers }) },
    };
    const attempt = this.request;
    const link = this.port.reads.link(this.owner);
    this.busy = true;
    this.say(attempt.checking ? "Checking answer…" : "Sending to " + route.name + "…", true);
    this.gate();
    let taken: InboxReply<"decide"> | undefined;
    try {
      taken = await route.decide(attempt, shown.reply.item, attempt.answer);
    } catch (error) {
      const code = error instanceof ReadError ? error.code : undefined;
      if (attempt.checking === false && this.request === attempt) this.request = undefined;
      if (this.port.reads.link(this.owner) !== link) return;
      if (code === WireErrorCode.ERR_RESOURCE_NOT_FOUND) this.port.reads.refresh(route.id);
      const unheard = !(error instanceof ReadError) || code === WireErrorCode.ERR_PEER_DISCONNECTED || code === WireErrorCode.ERR_DEADLINE_EXCEEDED;
      const why = attempt.checking ? route.name + " didn’t confirm your answer. Check it without sending again."
        : unheard ? route.name + " didn’t confirm your answer. It is safe to send it again. It won’t count twice."
        : refusalText(error, route.name) ?? "Couldn’t send your answer to " + route.name + ".";
      // Someone who has moved on still has to know that the agent has no answer.
      if (this.lifetime.aborted) return this.port.announce(this.item.title + " · " + why, { action: { label: "Open", run: () => this.port.reopen(this.left()) }, warn: true });
      this.say(why);
      if (code === WireErrorCode.ERR_CONFLICT || code === WireErrorCode.ERR_RESOURCE_NOT_FOUND) this.revision = undefined;
    } finally {
      this.busy = false;
      if (!taken && !this.lifetime.aborted) {
        this.paintActions();
        if (this.revision === undefined) void this.read();
      }
    }
    if (!taken) return;
    if (this.port.reads.link(this.owner) !== link) {
      this.port.reads.refresh(route.id);
      if (!this.lifetime.aborted) void this.read();
      return;
    }
    this.done = true;
    unsent.delete(unsentKey(this.from));
    const text = taken.outcome === "dismissed" ? "Dismissed." : taken.outcome === "replied" ? "Your answer is on its way to the thread."
      : choice.effect === "allow" ? choice.label + ". Sent to " + route.name + "." : choice.label + ". " + route.name + " has your answer.";
    // An answer that waits in the thread's queue stays listed until it is read.
    if (taken.outcome === "replied") this.port.reads.refresh(route.id);
    else this.port.reads.answered(route.id, this.key);
    if (!this.lifetime.aborted) this.leave();
    this.port.announce(text);
  }
}

export function section({ kind, label, text }: InboxSection): HTMLElement {
  if (kind === "warning") return el("p", text, "inbox-warning");
  if (kind === "text") return el("p", text, "inbox-text");
  if (kind === "fact") {
    const node = el("div", "", "inbox-fact");
    node.append(el("small", label ?? ""), el("span", text));
    return node;
  }
  const code = el("pre", "", "inbox-code");
  if (kind === "code") {
    code.textContent = text;
    if (!label) return code;
    const node = el("div");
    node.append(el("small", label, "todo-sub"), code);
    return node;
  }
  const lines = text.split("\n");
  let added = 0, removed = 0, hunk = false;
  for (const line of lines) {
    // Inside a hunk these are changed lines, such as a deleted SQL comment.
    if (line.startsWith("@@")) hunk = true;
    else if (line.startsWith("diff --git ")) hunk = false;
    const sign = !hunk && /^(\+\+\+|---)/.test(line) ? "" : line[0];
    if (sign === "+") added++;
    if (sign === "-") removed++;
    code.append(el("span", line + "\n", sign === "+" ? "added" : sign === "-" ? "removed" : ""));
  }
  const node = el("details", "", "inbox-diff");
  const summary = el("summary");
  summary.append(el("span", label ?? "Changes"), el("small", "+" + added + " −" + removed));
  node.append(summary, code);
  node.open = lines.length <= 60;
  return node;
}
