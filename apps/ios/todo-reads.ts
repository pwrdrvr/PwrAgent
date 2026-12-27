import type { Work } from "./dashboard";
import type { GatewayWindow } from "./gateway";
import type { ConnectTodo } from "./todos";

const spacing = 5000;
const failureSpacing = 30000;

/**
 * To-do cards from a gateway and the computers behind it. A card does not
 * change its thread's row, so read a computer when it appears, when one of its
 * own rows changes, after an action and when the operator looks. One read runs
 * at a time. Each computer waits between reads however busy its threads are,
 * and a busy one never causes reads of the others.
 */
export class TodoReads {
  readonly cards = new Map<string, ConnectTodo[]>();
  private readonly queue = new Set<string>();
  private readonly last = new Map<string, number>();
  private window?: GatewayWindow;
  private reading = false;
  private timer?: ReturnType<typeof setTimeout>;

  constructor(private readonly port: {
    /** Whether this gateway is the one to ask about a computer now. */
    wanted(id: string): boolean;
    read(id: string): Promise<ConnectTodo[]>;
    changed(): void;
  }, private readonly signal: AbortSignal) {
    signal.addEventListener("abort", () => { this.stop(); }, { once: true });
  }

  stop() {
    clearTimeout(this.timer);
    this.queue.clear();
  }

  follow(window: GatewayWindow) {
    const touched = new Set<string>();
    const items: ReadonlyMap<string, Work> | undefined = this.window?.items;
    if (items && items !== window.items) {
      // Unchanged rows keep their object across updates.
      for (const [key, item] of window.items) if (items.get(key) !== item) touched.add(item.remote ?? window.local);
    }
    this.window = window;
    for (const id of [...this.cards.keys(), ...this.queue]) {
      if (this.port.wanted(id)) continue;
      this.cards.delete(id);
      this.queue.delete(id);
    }
    for (const id of this.known()) {
      if (this.port.wanted(id) && (!this.cards.has(id) || touched.has(id))) this.queue.add(id);
    }
    void this.drain();
  }

  /** Reread one computer now, or let every computer refresh at its own pace. */
  refresh(id?: string) {
    if (id) this.last.delete(id);
    for (const next of id ? [id] : this.known()) if (this.port.wanted(next)) this.queue.add(next);
    void this.drain();
  }

  private known() {
    return this.window ? [this.window.local, ...this.window.owners.keys()] : [];
  }

  private async drain() {
    if (this.reading || this.signal.aborted) return;
    this.reading = true;
    clearTimeout(this.timer);
    let wait = Infinity;
    try {
      for (let id = this.next(); id !== undefined; id = this.next()) {
        this.queue.delete(id);
        if (!this.port.wanted(id)) {
          if (this.cards.delete(id)) this.port.changed();
          continue;
        }
        this.last.set(id, performance.now());
        try {
          const cards = await this.port.read(id);
          if (this.signal.aborted) return;
          this.cards.set(id, cards);
          this.port.changed();
        } catch {
          // Keep the last cards and leave a failing computer alone for longer.
          if (this.signal.aborted) return;
          this.last.set(id, performance.now() + failureSpacing - spacing);
          this.queue.add(id);
        }
      }
      for (const id of this.queue) wait = Math.min(wait, this.due(id));
    } finally {
      this.reading = false;
    }
    if (wait < Infinity) this.timer = setTimeout(() => void this.drain(), wait);
  }

  private due(id: string) {
    return Math.max(0, (this.last.get(id) ?? -spacing) + spacing - performance.now());
  }

  private next() {
    for (const id of this.queue) if (!this.due(id)) return id;
  }
}
