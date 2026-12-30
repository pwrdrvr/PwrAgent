import { route, type Computer, type Thread } from "./dashboard";
import type { StoredAttachment } from "./images";

export type Pending = {
  id: string; created: number; text: string; images?: StoredAttachment[]; thread: Thread; device: string; host: string;
  /** Join the running turn instead of waiting for one of its own. */
  steer?: true;
  /** A receipt from Other computers waits for an explicit selection. */
  catalog?: true;
  /** Previous receipts can reconstruct this from the stored text, images and delivery. */
  payloadHash?: string;
};

// Vault.write bounds each Keychain item by its encoded byte count.
export const keychainItemBytes = 131072;
export class PendingRepliesFull extends Error {}

/**
 * One Keychain item per pairing, one receipt per request ID in each thread
 * route. A dashboard and its detail views share the same set. A read already in
 * flight can never replace a later mutation, even when its reply arrives last.
 */
export class PendingReplies {
  /** In the order they were sent. */
  readonly items = new Map<string, Pending>();
  private revision = 0;
  private writing?: Promise<void>;
  ready = false;
  /** The last reply did not fit. Any release makes room to try again. */
  full = false;

  constructor(private host: Computer, private vault: (action: string, slot: string, data?: string) => Promise<string>) {}

  private key(item: Pending) { return JSON.stringify([route(this.host, item.thread), item.id]); }

  has(item: Pending) { return this.items.has(this.key(item)); }

  /** What this iPhone still answers for in one thread, oldest first. */
  held(thread: Thread) {
    const key = route(this.host, thread);
    return [...this.items.values()].filter(item => route(this.host, item.thread) === key);
  }

  async read() {
    const revision = this.revision;
    const stored = JSON.parse(await this.vault("read", this.host.id) || "[]") as Pending | Pending[];
    while (this.writing) await this.writing.catch(() => {});
    if (revision !== this.revision) return;
    const current = new Map<string, Pending>();
    for (const item of Array.isArray(stored) ? stored : [stored]) {
      if (item?.host !== this.host.id || item.device !== this.host.device) continue;
      const key = this.key(item);
      if (current.has(key)) throw new Error("Duplicate reply receipt");
      current.set(key, item);
    }
    this.items.clear();
    for (const [key, item] of current) this.items.set(key, item);
    this.ready = true;
  }

  /**
   * Hold a new reply, or release one that is answered for. A thread takes
   * another reply only while its owner confirmed every earlier one as queued.
   */
  async change(item: Pending, action: "hold" | "release", queued?: ReadonlySet<string>) {
    // Whoever asked for the write before this one hears that it failed.
    while (this.writing) await this.writing.catch(() => {});
    const key = this.key(item);
    if (!this.ready || item.host !== this.host.id || item.device !== this.host.device
      || (action === "hold" ? this.items.has(key) || this.held(item.thread).some(({ id }) => !queued?.has(id))
        : !this.items.has(key))) throw new Error("Reply receipt changed");
    const next = new Map(this.items);
    if (action === "hold") next.set(key, item);
    else next.delete(key);
    const all = [...next.values()];
    // Keep the original representation when only one reply remains.
    const data = all.length ? JSON.stringify(all.length === 1 ? all[0] : all) : "";
    if (new TextEncoder().encode(data).byteLength > keychainItemBytes) {
      this.full = true;
      throw new PendingRepliesFull();
    }
    this.revision++;
    this.writing = this.vault("write", this.host.id, data).then(() => {
      if (action === "hold") this.items.set(key, item);
      else {
        this.items.delete(key);
        this.full = false;
      }
    }).finally(() => {
      this.revision++;
      this.writing = undefined;
    });
    await this.writing;
  }
}
