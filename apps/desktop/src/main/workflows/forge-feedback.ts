import { createHash } from "node:crypto";
import { getMainLogger } from "../log";

const log = getMainLogger("pwragent:workflows");
const POLL_MS = 5 * 60_000;
const CATCH_UP_MS = 60_000;
const MAX_WATCHES = 128;
const BATCH = 2;
// Match the stock review script's lookup window and the forge tools' nested limit.
const PAGES = 10;
const THREAD_COMMENTS = 20;

type Kind = "comment" | "review" | "inline";
type Feedback = { kind: Kind; commentId: number; revision: string };
type Observation = {
  key: string;
  since: number;
  number: number;
  repository: { host: string; provider: "github" | "gitlab"; owner: string; repo: string };
  call: (name: string, args: Record<string, unknown>, signal: AbortSignal) => Promise<unknown>;
  deliver: (item: Feedback) => Promise<void>;
};

const tools = {
  comment: "list_issue_comments",
  review: "list_pull_request_reviews",
  inline: "list_pull_request_review_threads",
};

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? value as Record<string, unknown> : {};
}

// Keep only the identity and sort key, even while waiting for subsequent pages.
class Source {
  private page = 1;
  private after?: string;
  private nextRead = 0;
  private nextDelivery = 0;
  private retrying = false;
  private readonly candidates = new Map<number, { at: number; revision: string }>();
  private readonly accepted = new Set<string>();
  readonly threadIds = new Set<number>();
  ready = false;
  started = 0;
  completed = 0;

  constructor(readonly kind: Kind) {}

  get idle() {
    return Date.now() >= this.nextRead;
  }

  private collect(row: Record<string, unknown>, since: number, resolved: boolean) {
    const id = this.kind === "inline" ? row.commentId : row.id;
    if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) return;
    if (this.kind === "inline") this.threadIds.add(id);
    const date = this.kind === "review" ? row.submittedAt : row.createdAt;
    const at = typeof date === "string" ? Date.parse(date) : NaN;
    const { text, truncated } = record(row.body);
    if (resolved || !Number.isFinite(at) || at < since || typeof text !== "string"
      || !text.trim() || truncated || text.length > 4000) return;
    const revision = createHash("sha256").update(JSON.stringify([
      this.kind, id, date, row.updatedAt, row.state, text,
    ])).digest("hex");
    if (!this.accepted.has(revision)) this.candidates.set(id, { at, revision });
  }

  private parse(result: Record<string, unknown>, since: number, perPage: number) {
    const rows = this.kind === "inline" ? result.threads : this.kind === "review" ? result.reviews : result.comments;
    if (!Array.isArray(rows)) throw new Error("Missing feedback page");
    if (this.page === 1) {
      this.candidates.clear();
      this.threadIds.clear();
    }
    for (const value of rows.slice(0, perPage)) {
      const row = record(value);
      if (this.kind !== "inline") {
        this.collect(row, since, false);
      } else if (Array.isArray(row.comments)) {
        for (const comment of row.comments.slice(0, THREAD_COMMENTS)) {
          this.collect(record(comment), since, row.isResolved === true);
        }
      }
    }
    const after = record(result.next).after;
    const more = this.kind === "inline"
      ? typeof after === "string" && after.length > 0 && after.length <= 500 && after !== this.after
      : result.nextPage === this.page + 1;
    this.ready = !more || this.page === PAGES;
    this.page = this.ready ? 1 : this.page + 1;
    this.after = !this.ready && typeof after === "string" ? after : undefined;
  }

  async read(input: Observation, signal: AbortSignal, round: number) {
    if (!this.idle || signal.aborted) return;
    if (this.page === 1) this.started = round;
    const perPage = this.kind === "inline" ? 10 : 20;
    try {
      const result = await input.call(tools[this.kind], {
        repository: input.repository, number: input.number, perPage,
        ...(this.kind === "comment" ? { kind: "pr" } : {}),
        ...(this.kind === "inline" ? this.after ? { after: this.after } : {} : { page: this.page }),
      }, signal);
      if (signal.aborted) return;
      this.parse(record(result), input.since, perPage);
      if (this.ready) this.completed = round;
      this.retrying = false;
      this.nextRead = Date.now() + (this.ready ? POLL_MS : CATCH_UP_MS);
    } catch {
      if (signal.aborted) return;
      // Retry a failed page in place, but don't get stuck on an expired cursor.
      if (this.retrying) {
        this.page = 1;
        this.after = undefined;
      }
      this.retrying = true;
      this.ready = false;
      this.nextRead = Date.now() + POLL_MS;
      log.warn("Forge feedback read deferred", { kind: this.kind });
    }
  }

  async drain(input: Observation, signal: AbortSignal, exclude?: Set<number>) {
    if (!this.ready || !this.candidates.size || Date.now() < this.nextDelivery) return;
    const newest = [...this.candidates].sort(([a, x], [b, y]) => y.at - x.at || b - a);
    let count = 0;
    for (const [commentId, { revision }] of newest) {
      if (signal.aborted || count === BATCH) return;
      if (!exclude?.has(commentId)) {
        try {
          await input.deliver({ kind: this.kind, commentId, revision });
        } catch {
          if (!signal.aborted) log.warn("Forge feedback delivery deferred", { kind: this.kind });
          this.nextDelivery = Date.now() + POLL_MS;
          return;
        }
        this.accepted.add(revision);
        if (this.accepted.size > PAGES * 10 * THREAD_COMMENTS) {
          this.accepted.delete(this.accepted.values().next().value!);
        }
        count++;
        this.nextDelivery = Date.now() + CATCH_UP_MS;
      }
      this.candidates.delete(commentId);
    }
  }
}

class Watch {
  private round = 0;
  readonly comments = new Source("comment");
  readonly inline = new Source("inline");
  readonly reviews = new Source("review");
  running?: Promise<void>;

  get idle() {
    return !this.running && this.comments.idle && this.reviews.idle && this.inline.idle;
  }

  async poll(input: Observation, signal: AbortSignal) {
    const round = ++this.round;
    const gitlab = input.repository.provider === "gitlab";
    // GitLab approvals have no review ID or timestamp. Discussion notes can also
    // appear in list_issue_comments, including those in resolved threads.
    // Hold a completed notes scan until discussions cover its last page.
    const covered = () => this.inline.ready && this.inline.started >= this.comments.completed;
    if (!gitlab || !this.comments.ready || covered()) await this.comments.read(input, signal, round);
    if (!gitlab) await this.reviews.read(input, signal, round);
    await this.inline.read(input, signal, round);
    if (!gitlab || covered()) {
      await this.comments.drain(input, signal, gitlab ? this.inline.threadIds : undefined);
    }
    if (!gitlab) await this.reviews.drain(input, signal);
    await this.inline.drain(input, signal);
  }
}

/** The owner supplies only active, matching bindings and durably deduplicates deliveries. */
export class ForgeFeedback {
  private readonly watches = new Map<string, Watch>();
  private readonly controller = new AbortController();

  observe(input: Observation): Promise<void> {
    const { signal } = this.controller;
    if (signal.aborted || !Number.isFinite(input.since)) return Promise.resolve();
    let watch = this.watches.get(input.key);
    if (watch?.running) return watch.running;
    if (!watch) {
      if (this.watches.size >= MAX_WATCHES) {
        // Evicting a fresh watch would let a large rotation bypass the cadence.
        const idle = [...this.watches].find(([, value]) => value.idle);
        if (!idle) return Promise.resolve();
        this.watches.delete(idle[0]);
      }
      watch = new Watch();
    }
    this.watches.delete(input.key);
    this.watches.set(input.key, watch);
    watch.running = watch.poll(input, signal).finally(() => { watch.running = undefined; });
    return watch.running;
  }

  stop() {
    this.controller.abort();
    this.watches.clear();
  }
}
