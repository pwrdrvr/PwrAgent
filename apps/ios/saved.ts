import type { Computer } from "./dashboard";

type Call = (body: Record<string, string>) => Promise<string>;
/** One stored row: its place in the list, its ID and its JSON. */
type Stored = [at: number, id: string, body: string];
type Item = { readonly id: string; readonly value: object };
type Place = { at: number; value: object; body: string };
export type Content = { items: readonly Item[]; meta: Meta };
/** `at` is when the owner last confirmed this copy. SQLite deletes it by that age. */
export type Meta = { at: number } & Record<string, unknown>;

/**
 * A pairing owns its rows. A phone that forgets a computer and pairs again has
 * another key, so it never finds what the earlier pairing left. Another computer
 * behind that one has a part of its own, so access to it can end on its own.
 */
const scope = (host: Computer, remote?: string) => host.id + "." + host.device + (remote ? "." + remote : "");
/** A pairing keeps its thread list beside its threads, under a name no thread has. */
const list = "list";
/** Where the person was. It names a thread, so Forget deletes it too. */
const app = "app";

const bridge: Call = body => window.webkit.messageHandlers.phone.postMessage(body);

/** One thread or list as SQLite has it. Writes only what changed since the last write. */
export class SavedCopy {
  private stored = new Map<string, Place>();
  private meta = "";
  private wanted?: () => Content;
  private users = 0;
  private writing?: Promise<void>;
  private timer?: ReturnType<typeof setTimeout>;
  private closed = false;

  constructor(private readonly call: Call, private readonly pairing: string, private readonly key: string) {}

  /**
   * Begin to use this copy. Gives what was saved, oldest first, or undefined.
   * Never throws: a phone that cannot read its storage reads the owner.
   */
  async read(): Promise<{ meta: Meta; items: object[] } | undefined> {
    this.users++;
    // What a screen wrote as it closed is what the next one opens with.
    await this.flush();
    let data: string;
    try { data = await this.call({ saved: "read", pairing: this.pairing, key: this.key }); } catch { return; }
    if (!data || this.closed) return;
    try {
      const { meta, rows } = JSON.parse(data) as { meta: string; rows: Stored[] };
      const items = rows.map(([at, id, body]) => ({ id, at, body, value: JSON.parse(body) as object }));
      const parsed = JSON.parse(meta) as Meta;
      // A write that started meanwhile knows more than this read.
      if (!this.wanted && !this.writing && !this.stored.size) {
        this.stored = new Map(items.map(({ id, ...row }) => [id, row]));
        this.meta = meta;
      }
      return { meta: parsed, items: items.map(({ value }) => value) };
    } catch { return; }
  }

  /** Stop using it. Once no screen does, SQLite alone holds the text. */
  async leave() {
    this.users--;
    await this.flush();
    if (this.users <= 0 && !this.wanted) this.forgotten();
  }

  /**
   * Keep this content, within `wait` milliseconds. Streamed text calls this for
   * every piece, and one write carries them all. The first call sets the time.
   * The content is read when it is written.
   */
  keep(content: () => Content, wait: number) {
    if (this.closed) return;
    this.wanted = content;
    this.timer ??= setTimeout(() => void this.flush(), wait);
  }

  /** Write now what waits. A failed write stays wanted, and the next one repeats it. */
  flush(): Promise<void> {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (this.writing) return this.writing.then(() => this.flush());
    const wanted = this.wanted;
    if (!wanted || this.closed) return Promise.resolve();
    return this.writing = this.write(wanted()).then(done => {
      if (done && this.wanted === wanted) this.wanted = undefined;
    }, () => {}).finally(() => { this.writing = undefined; });
  }

  /** SQLite has nothing of this any more. The next write is a whole one. */
  forgotten() {
    this.stored = new Map();
    this.meta = "";
  }

  /** Stop, and write nothing more. What replaces this copy must not find it coming back. */
  close() {
    this.closed = true;
    clearTimeout(this.timer);
    this.wanted = undefined;
  }

  private async write({ items, meta }: Content, replace = false): Promise<boolean> {
    const prior = replace ? new Map<string, Place>() : this.stored;
    // A list is sorted when it is shown. Its rows keep one number, so a thread
    // that moves to the top is one changed row.
    const next = place(items, prior, this.key !== list);
    const text = JSON.stringify(meta);
    const rows: Stored[] = [];
    for (const [id, entry] of next) {
      const old = prior.get(id);
      if (old?.body !== entry.body || old.at !== entry.at) rows.push([entry.at, id, entry.body]);
    }
    const remove = [...prior.keys()].filter(id => !next.has(id));
    if (!replace && !rows.length && !remove.length && text === this.meta) return true;
    const count = Number(await this.call({
      saved: "put", pairing: this.pairing, key: this.key, data: JSON.stringify({ meta: text, at: meta.at, replace, remove, rows }),
    }));
    if (this.closed) return true;
    this.stored = next;
    this.meta = text;
    // The person cleared saved data, or it was evicted or damaged. Write it whole.
    return count === next.size || replace || this.write({ items, meta }, true);
  }
}

/** Give each row a number that sorts it, keeping the numbers that rows have. */
function place(items: readonly Item[], prior: Map<string, Place>, ordered: boolean) {
  const next = new Map<string, Place>();
  const first = items.findIndex(({ id }) => prior.has(id));
  // Rows above the first saved one count down from it. The rest count up.
  let at = first < 0 ? 0 : prior.get(items[first]!.id)!.at - first;
  for (const { id, value } of items) {
    const old = prior.get(id);
    if (old && old.at >= at) at = old.at;
    next.set(id, { at: ordered ? at++ : 0, value, body: old?.value === value ? old.body : JSON.stringify(value) });
  }
  return next;
}

/** Everything this iPhone keeps to show without a connection. */
export class Saved {
  private readonly open = new Map<string, SavedCopy>();
  private readonly forgotten = new Set<string>();
  /** Deletions that iOS refused, such as on a locked iPhone. */
  private readonly owed = new Map<string, Record<string, string>>();

  constructor(private readonly call: Call = bridge) {}

  /**
   * Read each list and where the person was, for the first screen. Drops what
   * belongs to a pairing that is gone.
   */
  async start(hosts: readonly Computer[]) {
    await this.call({ saved: "keep", data: JSON.stringify([app, ...hosts.map(host => scope(host))]) }).catch(() => {});
    const [place, ...lists] = await Promise.all([this.copy(app, app).read(), ...hosts.map(host => this.list(host).read())]);
    return { place: place?.meta, lists: new Map(hosts.map((host, i) => [host, lists[i]])) };
  }

  place() { return this.copy(app, app); }
  list(host: Computer) { return this.copy(scope(host), list); }
  thread(host: Computer, key: string, remote?: string) { return this.copy(scope(host, remote), key); }

  private copy(pairing: string, key: string) {
    const name = pairing + " " + key;
    let copy = this.open.get(name);
    if (!copy) {
      copy = new SavedCopy(this.call, pairing, key);
      if ([...this.forgotten].some(gone => pairing === gone || pairing.startsWith(gone + "."))) copy.close();
      else this.open.set(name, copy);
    }
    return copy;
  }

  /** Write everything that waits. The app can stop at any moment after this. */
  async flush() {
    for (const [name, body] of this.owed) void this.erase(name, body);
    await Promise.all([...this.open.values()].map(copy => copy.flush()));
  }

  private async erase(name: string, body: Record<string, string>) {
    this.owed.set(name, body);
    try {
      await this.call(body);
      if (this.owed.get(name) === body) this.owed.delete(name);
    } catch { /* flush() asks again. */ }
  }

  /** This iPhone may no longer read that computer, or one behind it, or one thread there. */
  async drop(host: Computer, remote?: string, key?: string) {
    const pairing = scope(host, remote);
    for (const [name, copy] of [...this.open]) {
      if (key === undefined ? !name.startsWith(pairing + " ") && !name.startsWith(pairing + ".") : name !== pairing + " " + key) continue;
      copy.close();
      this.open.delete(name);
    }
    await this.erase(pairing + " " + (key ?? ""), { saved: "drop", pairing, ...(key !== undefined && { key }) });
  }

  /** The person removed this pairing. Its screens are still closing, and can write nothing more. */
  forget(host: Computer) {
    this.forgotten.add(scope(host));
    return this.drop(host);
  }

  /** For Settings: how much this iPhone keeps. */
  async size() {
    const { bytes, threads } = JSON.parse(await this.call({ saved: "size" })) as { bytes: number; threads: number };
    return { bytes, threads };
  }

  /** For Settings: delete it all. What is open is saved again as it changes. */
  async clear() {
    await this.call({ saved: "clear" });
    for (const copy of this.open.values()) copy.forgotten();
  }
}
