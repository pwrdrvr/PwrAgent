import { decodeInboxReply, encodeInboxCall, type InboxReply } from "../../packages/shared/src/contracts/pwf3-registry";
import type { DetCbor } from "../../packages/shared/src/contracts/pwf3";
import type { Thread } from "./dashboard";
import { failureSpacing, type InboxItem, type InboxRoute } from "./inbox-reads";
import { todoBadge } from "./todo-card";
import type { ConnectTodo } from "./todos";

type WireItem = InboxItem["item"];
/** Reads this many pages of an inbox to find what one thread waits for. */
const pages = 4;
/** An inbox moves for every thread on its computer. This one looks no more often than this. */
const spacing = 1000;

export type ThreadStripPort = {
  node: HTMLElement;
  thread: Thread;
  /** The inbox of the thread's own computer, once the dashboard has it. */
  route(): InboxRoute | undefined;
  /** Whether the list says that this thread waits for the person. */
  waiting(): boolean;
  name(): string;
  open(owner: string, item: WireItem): void;
  signal: AbortSignal;
};

/**
 * What a thread wants, between its title and its messages. A question or an
 * approval is one tap from the thread that asked. To-dos stay one line until
 * they are opened, so they do not take the place of the conversation.
 */
export class ThreadStrip {
  private readonly asks = document.createElement("div");
  private readonly todos = document.createElement("div");
  private readonly summary = document.createElement("button");
  private readonly cards = document.createElement("div");
  private items: WireItem[] = [];
  private open = false;
  private gone = false;
  private asked?: string;
  private reading = false;
  private again = false;
  private failed?: { session?: object; revision?: string; until: number };
  private next = 0;
  private retry?: ReturnType<typeof setTimeout>;
  private drawn = "";

  constructor(private readonly port: ThreadStripPort) {
    this.asks.className = "thread-asks";
    this.asks.setAttribute("role", "status");
    this.summary.type = "button";
    this.summary.className = "thread-todos";
    this.summary.onclick = () => { this.open = !this.open; this.fold(); };
    this.cards.className = "thread-todo-cards";
    this.cards.id = "thread-todo-cards";
    this.summary.setAttribute("aria-controls", this.cards.id);
    this.todos.append(this.summary, this.cards);
    this.todos.hidden = this.asks.hidden = true;
    port.node.replaceChildren(this.asks, this.todos);
    port.signal.addEventListener("abort", () => clearTimeout(this.retry), { once: true });
    this.changed();
  }

  /** This iPhone may not read the thread any more, nor what it asks for. */
  clear() {
    this.gone = true;
    this.items = [];
    this.asks.hidden = this.todos.hidden = true;
    this.asks.replaceChildren();
    this.cards.replaceChildren();
    this.summary.replaceChildren();
    this.fold();
  }

  private fold() {
    this.summary.setAttribute("aria-expanded", String(this.open));
    this.cards.hidden = !this.open;
    this.port.node.hidden = this.asks.hidden && this.todos.hidden;
  }

  showTodos(todos: ConnectTodo[], nodes: HTMLElement[]) {
    if (this.port.signal.aborted || this.gone) return;
    this.todos.hidden = !todos.length;
    this.cards.replaceChildren(...nodes);
    const [first] = todos;
    const count = document.createElement("strong"), title = document.createElement("span");
    count.textContent = todos.length === 1 ? "To-do · " + todoBadge(first!) : todos.length + " to-dos";
    title.textContent = first?.title ?? "";
    this.summary.replaceChildren(count, title);
    this.fold();
  }

  /** The dashboard changed. Read again only if this inbox did, or the last read failed. */
  changed() {
    const { port } = this, route = port.route();
    if (port.signal.aborted || this.gone) return;
    // Neither of these waits for a read. One that is on its way is out of date.
    if (route?.state === "denied") { this.asked = this.failed = undefined; this.items = []; }
    else if (route?.state === "live" && route.read) {
      if (route.count === 0 && !port.waiting()) { this.asked = route.revision; this.failed = undefined; this.items = []; }
      else if (this.asked === undefined || route.revision !== this.asked) void this.read(route);
    }
    this.draw();
  }

  /** News, or another link, does not wait for a failed read's next try. */
  private due({ session, revision }: InboxRoute) {
    const { failed } = this;
    return failed && failed.session === session && failed.revision === revision ? failed.until : this.next;
  }

  private async read(route: InboxRoute) {
    if (this.reading) { this.again = true; return; }
    clearTimeout(this.retry);
    const wait = this.due(route) - performance.now();
    if (wait > 0) { this.retry = setTimeout(() => this.changed(), wait); return; }
    this.reading = true;
    const asked = this.asked = route.revision ?? "", { session, revision } = route;
    this.failed = undefined;
    this.next = performance.now() + spacing;
    const { port } = this;
    try {
      const found: WireItem[] = [];
      let after: InboxReply<"list">["next"], page = 0;
      do {
        const reply = decodeInboxReply("list", await route.read!(encodeInboxCall({ tag: "list", ...(after && { after }) }) as Map<number, DetCbor>));
        found.push(...reply.items.filter(({ threadId, backend, kind }) => kind !== "todo" && threadId === port.thread.id && backend === port.thread.backend));
        after = reply.next;
      } while (after && ++page < pages && !port.signal.aborted);
      if (!this.gone && this.asked === asked) this.items = found;
    } catch {
      if (this.asked === asked) {
        this.failed = { session, revision, until: performance.now() + failureSpacing };
        this.asked = undefined;
        this.again = true;
      }
    } finally {
      this.reading = false;
      if (this.again) { this.again = false; this.changed(); }
      else if (!port.signal.aborted) this.draw();
    }
  }

  private draw() {
    if (this.gone) return;
    const { port } = this, route = port.route();
    // An item this iPhone cannot read is still something the thread waits for.
    const unread = !this.items.length && port.waiting() ? route?.state === "update" ? "Update PwrAgent on " + (route.outdated ?? port.name()) + " to answer this thread here."
      : this.failed ? "Couldn’t load what this thread is waiting for. Trying again…" : "" : "";
    const signature = JSON.stringify([unread, this.items.map(({ key, title, label, answered }) => [key, title, label, answered])]);
    if (signature !== this.drawn) {
      this.drawn = signature;
      const nodes: HTMLElement[] = this.items.map(item => {
        const node = document.createElement("button"), label = document.createElement("strong"), title = document.createElement("span");
        node.type = "button";
        node.className = "thread-ask" + (item.answered ? " answered" : "");
        label.textContent = item.answered ? "Answer sent" : item.label;
        title.textContent = item.title;
        node.append(label, title);
        node.onclick = () => port.open(route?.id ?? "", item);
        return node;
      });
      if (unread) nodes.push(Object.assign(document.createElement("p"), { textContent: unread }));
      this.asks.replaceChildren(...nodes);
      this.asks.hidden = !nodes.length;
    }
    this.fold();
  }
}
