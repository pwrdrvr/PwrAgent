import { route, type Computer, type Thread } from "./dashboard";
import type { StoredImage } from "./images";

export type Pending = {
  id: string; created: number; text: string; images?: StoredImage[]; thread: Thread; device: string; host: string;
  /** Join the running turn instead of waiting for one of its own. */
  steer?: true;
};

// Vault.write bounds each Keychain item by its encoded byte count.
export const keychainItemBytes = 131072;
export class PendingRepliesFull extends Error {}

/**
 * One Keychain item per pairing, one unresolved operation per thread route.
 * A dashboard and its detail views share the same set. A read already in
 * flight can never replace a later mutation, even when its reply arrives last.
 */
export class PendingReplies {
  readonly items = new Map<string, Pending>();
  private revision = 0;
  private writing?: Promise<void>;
  ready = false;

  constructor(private host: Computer, private vault: (action: string, slot: string, data?: string) => Promise<string>) {}

  async read() {
    const revision = this.revision;
    const stored = JSON.parse(await this.vault("read", this.host.id) || "[]") as Pending | Pending[];
    while (this.writing) await this.writing;
    if (revision !== this.revision) return;
    const current = new Map<string, Pending>();
    for (const item of Array.isArray(stored) ? stored : [stored]) {
      if (item?.host !== this.host.id || item.device !== this.host.device) continue;
      const key = route(this.host, item.thread);
      if (current.has(key)) throw new Error("Duplicate reply receipt");
      current.set(key, item);
    }
    this.items.clear();
    for (const [key, item] of current) this.items.set(key, item);
    this.ready = true;
  }

  async change(item: Pending, action: "hold" | "release") {
    while (this.writing) await this.writing;
    const key = route(this.host, item.thread);
    const previous = this.items.get(key);
    if (!this.ready || item.host !== this.host.id || item.device !== this.host.device
      || (action === "hold" ? !!previous : previous?.id !== item.id)) throw new Error("Reply receipt changed");
    const next = new Map(this.items);
    if (action === "hold") next.set(key, item);
    else next.delete(key);
    const all = [...next.values()];
    // Keep the original representation when only one reply remains.
    const data = all.length ? JSON.stringify(all.length === 1 ? all[0] : all) : "";
    if (new TextEncoder().encode(data).byteLength > keychainItemBytes) throw new PendingRepliesFull();
    this.revision++;
    this.writing = this.vault("write", this.host.id, data).then(() => {
      if (action === "hold") this.items.set(key, item);
      else this.items.delete(key);
    }).finally(() => {
      this.revision++;
      this.writing = undefined;
    });
    await this.writing;
  }
}
