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
type Candidate = Omit<Feedback, "kind"> & { at: number };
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
  private readonly cursors = new Set<string>();
  private reading?: Promise<void>;
  private delivering?: Promise<void>;
  private nextRead = 0;
  private nextDelivery = 0;
  private retrying = false;
  private deliveryFailed = false;
  private readonly candidates = new Map<number, Candidate>();
  private pending: Candidate[] = [];
  private readonly accepted = new Set<string>();
  threadIds = new Set<number>();
  incomplete = false;
  ready = false;
  started = 0;
  completed = 0;

  constructor(readonly kind: Kind, private readonly now: () => number) {}

  get draining() {
    // A failed batch may refresh its evidence and must yield to other watches.
    return this.ready && this.pending.length > 0 && !this.deliveryFailed;
  }

  get unfinished() {
    return this.page > 1 || this.draining;
  }

  get idle() {
    return !this.reading && !this.delivering && this.now() >= Math.max(this.nextRead, this.nextDelivery);
  }

  private collect(row: Record<string, unknown>, since: number, resolved: boolean) {
    const id = this.kind === "inline" ? row.commentId : row.id;
    if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) return;
    // Edits or a resolution can move an ID across pages during a scan.
    this.candidates.delete(id);
    if (this.kind === "inline") this.threadIds.add(id);
    const date = this.kind === "review" ? row.submittedAt : row.createdAt;
    const at = typeof date === "string" ? Date.parse(date) : NaN;
    const { text, truncated } = record(row.body);
    if (resolved || !Number.isFinite(at) || at < since || typeof text !== "string"
      || !text.trim() || truncated || text.length > 4000) return;
    const revision = createHash("sha256").update(JSON.stringify([
      this.kind, id, date, row.updatedAt, row.state, text,
    ])).digest("hex");
    if (!this.accepted.has(revision)) this.candidates.set(id, { commentId: id, at, revision });
  }

  private parse(result: Record<string, unknown>, since: number, perPage: number) {
    const rows = this.kind === "inline" ? result.threads : this.kind === "review" ? result.reviews : result.comments;
    if (!Array.isArray(rows)) throw new Error("Missing feedback page");
    if (this.page === 1) {
      this.cursors.clear();
      this.candidates.clear();
      // A concurrent notes delivery may still be using the preceding snapshot.
      this.threadIds = new Set<number>();
      this.incomplete = false;
    }
    let after: string | undefined;
    if (this.kind === "inline" && result.next != null) {
      const cursor = record(result.next).after;
      if (typeof cursor !== "string" || !cursor.trim() || cursor.length > 500 || this.cursors.has(cursor)) {
        throw new Error("Invalid discussion continuation");
      }
      after = cursor;
      this.cursors.add(cursor);
    }
    for (const value of rows.slice(0, perPage)) {
      const row = record(value);
      if (this.kind !== "inline") {
        this.collect(row, since, false);
      } else if (Array.isArray(row.comments)) {
        const comments = row.comments.slice(0, THREAD_COMMENTS);
        const extra = Array.isArray(row.additionalCommentIds) ? row.additionalCommentIds : [];
        for (const id of extra) {
          if (typeof id === "number" && Number.isSafeInteger(id)) this.threadIds.add(id);
          else this.incomplete = true;
        }
        if (typeof row.commentCount === "number" && row.commentCount > comments.length + extra.length) {
          this.incomplete = true;
        }
        for (const comment of comments) {
          this.collect(record(comment), since, row.isResolved === true);
        }
      } else {
        this.incomplete = true;
      }
    }
    const more = this.kind === "inline" ? after !== undefined : result.nextPage === this.page + 1;
    this.ready = !more || this.page === PAGES;
    if (more && this.ready) this.incomplete = true;
    if (this.ready) {
      // Sort once, then pop the newest from the end across bounded batches.
      this.pending = [...this.candidates.values()].sort((a, b) => a.at - b.at || a.commentId - b.commentId);
      this.candidates.clear();
    }
    this.page = this.ready ? 1 : this.page + 1;
    this.after = this.ready ? undefined : after;
  }

  read(input: Observation, signal: AbortSignal, round: number) {
    if (this.reading) return this.reading;
    if (!this.idle || this.draining || signal.aborted) return Promise.resolve();
    this.reading = this.readPage(input, signal, round).finally(() => { this.reading = undefined; });
    return this.reading;
  }

  private async readPage(input: Observation, signal: AbortSignal, round: number) {
    this.ready = false;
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
      this.nextRead = this.now() + (this.ready ? POLL_MS : CATCH_UP_MS);
    } catch {
      if (signal.aborted) return;
      // Retry a failed page in place, but don't get stuck on an expired cursor.
      if (this.retrying) {
        this.page = 1;
        this.after = undefined;
      }
      this.retrying = true;
      this.nextRead = this.now() + POLL_MS;
      log.warn("Forge feedback read deferred", { kind: this.kind });
    }
  }

  discardUncoveredNotes() {
    // Retry from the next snapshot without pinning a truncated watch in
    // the rotation or acknowledging any of these IDs as delivered.
    if (this.ready && !this.delivering) this.pending.length = 0;
  }

  drain(input: Observation, signal: AbortSignal, exclude?: ReadonlySet<number>) {
    if (this.delivering) return this.delivering;
    if (this.reading || !this.ready || !this.pending.length || this.now() < this.nextDelivery) return;
    this.delivering = this.deliverBatch(input, signal, exclude).finally(() => { this.delivering = undefined; });
    return this.delivering;
  }

  private async deliverBatch(input: Observation, signal: AbortSignal, exclude?: ReadonlySet<number>) {
    let count = 0;
    while (this.pending.length && count < BATCH && !signal.aborted) {
      const { commentId, revision } = this.pending.at(-1)!;
      if (!exclude?.has(commentId)) {
        try {
          await input.deliver({ kind: this.kind, commentId, revision });
        } catch {
          this.deliveryFailed = true;
          if (!signal.aborted) log.warn("Forge feedback delivery deferred", { kind: this.kind });
          this.nextDelivery = this.now() + POLL_MS;
          return;
        }
        this.deliveryFailed = false;
        this.accepted.add(revision);
        if (this.accepted.size > PAGES * 10 * THREAD_COMMENTS) {
          this.accepted.delete(this.accepted.values().next().value!);
        }
        count++;
        this.nextDelivery = this.now() + CATCH_UP_MS;
      }
      this.pending.pop();
    }
  }
}

class Watch {
  private round = 0;
  private readonly comments: Source;
  private readonly inline: Source;
  private readonly reviews: Source;

  private lastPoll = 0;
  private awaitingCoverage = false;

  constructor(private readonly now: () => number) {
    this.comments = new Source("comment", now);
    this.inline = new Source("inline", now);
    this.reviews = new Source("review", now);
  }

  get idle() {
    // A continuation is progress, even after its one-minute cooldown.
    // Release abandoned scans when their attachments stop polling.
    const unfinished = this.awaitingCoverage || this.comments.unfinished || this.reviews.unfinished || this.inline.unfinished;
    return (!unfinished || this.now() - this.lastPoll >= 2 * POLL_MS)
      && this.comments.idle && this.reviews.idle && this.inline.idle;
  }

  async poll(input: Observation, signal: AbortSignal, rotating: boolean) {
    this.lastPoll = this.now();
    const round = ++this.round;
    if (input.repository.provider === "github") {
      await Promise.all([this.comments, this.reviews, this.inline].map(async source => {
        // Let all sources reach a page boundary before another full scan.
        if (!rotating || !source.ready) await source.read(input, signal, round);
        await source.drain(input, signal);
      }));
      return;
    }
    // GitLab approvals have no review ID or timestamp. Discussion notes can also
    // appear in list_issue_comments, including those in resolved threads.
    // Hold a completed notes scan until discussions cover its last page.
    const covered = () => this.inline.ready && this.inline.started >= this.comments.completed;
    const drainComments = () => {
      // Missing IDs are not evidence of standalone comments when coverage
      // ended at the page limit or a discussion omitted some of its IDs.
      if (this.inline.incomplete) return this.comments.discardUncoveredNotes();
      return this.comments.drain(input, signal, this.inline.threadIds);
    };
    if (this.comments.ready && covered() && (rotating || this.comments.draining || this.inline.draining)) {
      // Drain the matched pair before replacing its discussion IDs.
      await Promise.all([drainComments(), this.inline.drain(input, signal)]);
      return;
    }
    // Start the discussion request only after this round's notes snapshot.
    // A scan continued from an earlier round still needs a fresh first page.
    if (!this.comments.ready || covered()) await this.comments.read(input, signal, round);
    await this.inline.read(input, signal, round);
    this.awaitingCoverage = this.comments.ready && this.inline.ready && !covered();
    await Promise.all([covered() && drainComments(), this.inline.drain(input, signal)]);
  }
}

/** The owner supplies only active, matching bindings and durably deduplicates deliveries. */
export class ForgeFeedback {
  private readonly watches = new Map<string, Watch>();
  private readonly waiting = new Map<string, number>();
  private readonly controller = new AbortController();

  constructor(private readonly now: () => number = () => performance.now()) {}

  observe(input: Observation): Promise<void> {
    const { signal } = this.controller;
    if (signal.aborted || !Number.isFinite(input.since)) return Promise.resolve();
    const now = this.now();
    for (const [key, deadline] of this.waiting) {
      if (now < deadline) break;
      this.waiting.delete(key);
    }
    let watch = this.watches.get(input.key);
    // Reserve vacancies before renewing expired watches in a fixed-order rotation.
    if (watch?.idle && this.watches.size + this.waiting.size > MAX_WATCHES) {
      this.watches.delete(input.key);
      return Promise.resolve();
    }
    if (!watch) {
      const reserved = this.waiting.has(input.key);
      if (this.watches.size + (reserved ? 0 : this.waiting.size) >= MAX_WATCHES) {
        // Evicting a fresh watch would let a large rotation bypass the cadence.
        const idle = reserved || !this.waiting.size
          ? [...this.watches].find(([, value]) => value.idle)
          : undefined;
        if (!idle) {
          if (reserved || this.waiting.size < MAX_WATCHES) {
            this.waiting.delete(input.key);
            this.waiting.set(input.key, now + 2 * POLL_MS);
          }
          return Promise.resolve();
        }
        this.watches.delete(idle[0]);
      }
      this.waiting.delete(input.key);
      watch = new Watch(this.now);
    }
    this.watches.delete(input.key);
    this.watches.set(input.key, watch);
    return watch.poll(input, signal, this.waiting.size > 0);
  }

  stop() {
    this.controller.abort();
    this.watches.clear();
    this.waiting.clear();
  }
}
