import {
  forgeReferenceKey,
  forgeReferenceWebUrl,
  parseForgeReferenceUrl,
  type ForgeIssueSummary,
  type ForgeReferenceIdentity,
  type ForgeReferenceResolution,
  type ForgeStackSummary,
  type ParsedForgeReference,
  type SetTranscriptForgeReferencesRequest,
  type TranscriptForgeReferenceStatuses,
} from "@pwragent/shared/contracts/forge-references";
import { getForgeNumberKinds, type ForgeNumberKinds } from "./forge-number-kinds";

/** Keep a result this long after its last chip unmounts, so scrolling back costs nothing. */
export const REFERENCE_CACHE_GRACE_MS = 120_000;
/** Visible refresh cadence by state. Hidden chips never refresh. */
export const OPEN_ISSUE_REFRESH_MS = 5 * 60_000;
export const OPEN_STACK_REFRESH_MS = 2 * 60_000;
export const SETTLED_REFRESH_MS = 30 * 60_000;
/**
 * A tick also refreshes answers due within this window. Numbers first seen
 * at different moments then share one query per repository instead of one
 * request each, and stay aligned on later refreshes: a refresh interval
 * holds at most interval/window queries per repository, whatever the count.
 */
export const REFRESH_BATCH_WINDOW_MS = 30_000;
const FIRST_RETRY_MS = 15_000;
/**
 * Failed reads before a chip with no answer falls back to the authored link
 * (no gh login, the forge switched off, offline). Reads continue on backoff.
 */
export const FAILURES_BEFORE_FALLBACK = 3;
const MAX_RETRY_MS = 10 * 60_000;
/** Numbers per GitHub kind query: one repository, one aliased document. */
export const GITHUB_KIND_QUERY_LIMIT = 25;

/** One answer from a GitHub `issueOrPullRequest` lookup. */
export type GithubNumberAnswer =
  | { kind: "issue"; issue: ForgeIssueSummary }
  | { kind: "pull_request" }
  /** NOT_FOUND under a repository that resolved: a stack, or nothing. */
  | { kind: "absent" }
  /** The repository itself did not resolve for this viewer. */
  | { kind: "missing" };

export type ForgeReferenceFetchers = {
  /** Undefined: no answer (no token, cooldown, budget, failure). Retried later. */
  resolveGithubNumbers: (
    repository: Pick<ForgeReferenceIdentity, "host" | "owner" | "repo">,
    numbers: readonly number[],
  ) => Promise<Map<number, GithubNumberAnswer> | undefined>;
  /** `missing`: GitHub has no such stack. Undefined: no answer. */
  readGithubStack: (identity: ForgeReferenceIdentity) => Promise<ForgeStackSummary | "missing" | undefined>;
  readGitlabIssue: (identity: ForgeReferenceIdentity) => Promise<ForgeIssueSummary | "missing" | undefined>;
  /** The transcript origin allowlist and Settings → Git switches. */
  isAllowed: (identity: ForgeReferenceIdentity) => boolean;
};

type Entry = {
  identity: ParsedForgeReference;
  reference?: ForgeReferenceResolution;
  fetchedAt: number;
  subscribers: Map<number, boolean>;
  visibleCount: number;
  inFlight: boolean;
  failures: number;
  retryAt: number;
  eviction?: ReturnType<typeof setTimeout>;
};

/**
 * Main-process, memory-only issue and stack status for transcript links.
 * Windows report the links they mount; the owner reads each distinct number
 * once, however many chips and windows show it. Mirrors
 * `TranscriptPrSubscriptions`, whose PR links never come here.
 */
export class TranscriptForgeReferences {
  private readonly senders = new Map<number, {
    keys: Set<string>;
    publish: (statuses: TranscriptForgeReferenceStatuses) => void;
  }>();
  private readonly entries = new Map<string, Entry>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private timerAt = Number.POSITIVE_INFINITY;
  /** Answers settled in this task, one message per window when it ends. */
  private readonly outbox = new Map<number, TranscriptForgeReferenceStatuses["statuses"]>();

  constructor(private readonly options: {
    fetchers: ForgeReferenceFetchers;
    /** Told which numbers' kinds a read learned, so PR links naming them stop polling. */
    onKindsLearned?: (identities: ForgeReferenceIdentity[]) => void;
    kinds?: () => ForgeNumberKinds;
    now?: () => number;
    setTimer?: (callback: () => void, delayMs: number) => ReturnType<typeof setTimeout>;
    clearTimer?: (timer: ReturnType<typeof setTimeout>) => void;
  }) {}

  get size(): number {
    return this.entries.size;
  }

  private get now(): number {
    return (this.options.now ?? Date.now)();
  }

  private get kinds(): ForgeNumberKinds {
    return (this.options.kinds ?? getForgeNumberKinds)();
  }

  /** Apply only changed links; scrolling never rebuilds every subscription. */
  set(
    sender: number,
    request: SetTranscriptForgeReferencesRequest,
    publish: (statuses: TranscriptForgeReferenceStatuses) => void,
  ): TranscriptForgeReferenceStatuses {
    const owner = this.senders.get(sender) ?? { keys: new Set<string>(), publish };
    owner.publish = publish;
    this.senders.set(sender, owner);
    for (const url of request.removedUrls) {
      const identity = parseForgeReferenceUrl(url);
      if (identity) this.release(sender, forgeReferenceKey(identity));
    }
    const statuses: TranscriptForgeReferenceStatuses["statuses"] = [];
    let wake = false;
    for (const { url, visible } of request.updates) {
      const identity = parseForgeReferenceUrl(url);
      if (!identity || !this.options.fetchers.isAllowed(identity)) continue;
      const key = forgeReferenceKey(identity);
      let entry = this.entries.get(key);
      if (!entry) {
        entry = { identity, fetchedAt: 0, subscribers: new Map(), visibleCount: 0, inFlight: false, failures: 0, retryAt: 0 };
        this.entries.set(key, entry);
        wake = true;
      }
      if (entry.eviction) this.clearTimer(entry.eviction);
      entry.eviction = undefined;
      const wasVisible = entry.subscribers.get(sender) ?? false;
      entry.visibleCount += Number(visible) - Number(wasVisible);
      entry.subscribers.set(sender, visible);
      owner.keys.add(key);
      // A chip coming into view may be due for its refresh.
      if (visible && !wasVisible) wake = true;
      if (entry.reference) statuses.push({ key, reference: entry.reference, fetchedAt: entry.fetchedAt });
    }
    if (!owner.keys.size) this.senders.delete(sender);
    if (wake) this.schedule(50);
    return { statuses };
  }

  clearSender(sender: number): void {
    const owner = this.senders.get(sender);
    if (!owner) return;
    for (const key of [...owner.keys]) this.release(sender, key);
    this.senders.delete(sender);
  }

  /** The cached answer for a key, without subscribing or reading. */
  peek(key: string): { reference: ForgeReferenceResolution; fetchedAt: number } | undefined {
    const entry = this.entries.get(key);
    return entry?.reference ? { reference: entry.reference, fetchedAt: entry.fetchedAt } : undefined;
  }

  /** Forget every window and result; the service stays usable. */
  clear(): void {
    if (this.timer) this.clearTimer(this.timer);
    this.timer = undefined;
    this.timerAt = Number.POSITIVE_INFINITY;
    this.outbox.clear();
    for (const entry of this.entries.values()) if (entry.eviction) this.clearTimer(entry.eviction);
    this.entries.clear();
    this.senders.clear();
  }

  /** When a subscribed entry is next due, or undefined when none will be. */
  private dueAt(entry: Entry): number | undefined {
    if (!entry.subscribers.size || entry.inFlight) return undefined;
    if (!entry.reference) return entry.retryAt;
    if (entry.failures > 0) return entry.visibleCount > 0 ? entry.retryAt : undefined;
    if (entry.visibleCount === 0) return undefined;
    const ttl = refreshInterval(entry.reference);
    return ttl === undefined ? undefined : entry.fetchedAt + ttl;
  }

  private schedule(delayMs: number): void {
    const at = this.now + Math.max(0, delayMs);
    if (this.timer && this.timerAt <= at) return;
    if (this.timer) this.clearTimer(this.timer);
    this.timerAt = at;
    this.timer = (this.options.setTimer ?? setTimeout)(() => {
      this.timer = undefined;
      this.timerAt = Number.POSITIVE_INFINITY;
      void this.tick();
    }, Math.max(0, delayMs));
    (this.timer as { unref?: () => void }).unref?.();
  }

  private scheduleNext(): void {
    let next = Number.POSITIVE_INFINITY;
    for (const entry of this.entries.values()) {
      const due = this.dueAt(entry);
      if (due !== undefined && due < next) next = due;
    }
    if (Number.isFinite(next)) this.schedule(Math.max(1_000, next - this.now));
  }

  /**
   * Read every due number: one query per GitHub repository, one read per
   * stack or GitLab issue. A read can wait behind forge admission for
   * minutes, so ticks never wait for each other: an entry's `inFlight` is
   * the only exclusion, and other numbers keep their schedule meanwhile.
   */
  async tick(): Promise<void> {
    const now = this.now;
    const due: Entry[] = [];
    let anyDue = false;
    const early: Entry[] = [];
    for (const entry of this.entries.values()) {
      const at = this.dueAt(entry);
      if (at === undefined) continue;
      if (at <= now) {
        due.push(entry);
        anyDue = true;
      } else if (entry.reference && entry.failures === 0 && at - now <= REFRESH_BATCH_WINDOW_MS) {
        early.push(entry);
      }
    }
    // Ride along only with a read that is going out anyway.
    if (anyDue) due.push(...early);
    for (const entry of due) entry.inFlight = true;
    this.scheduleNext();
    try {
      await this.read(due);
    } finally {
      this.scheduleNext();
    }
  }

  private async read(due: Entry[]): Promise<void> {
    const githubByRepository = new Map<string, Entry[]>();
    const singles: Array<Promise<void>> = [];
    for (const entry of due) {
      const { identity } = entry;
      if (identity.forge === "gitlab") {
        singles.push(this.readSingle(entry, () => this.options.fetchers.readGitlabIssue(identity)));
        continue;
      }
      const known = this.kinds.read(identity);
      if (known === "pull_request") {
        this.settle(entry, { ...identityOf(identity), kind: "pull_request", url: pullRequestUrl(identity) });
        continue;
      }
      if (known === "missing") {
        this.settle(entry, { ...identityOf(identity), kind: "missing" });
        continue;
      }
      if (known === "stack") {
        singles.push(this.readSingle(entry, () => this.options.fetchers.readGithubStack(identity)));
        continue;
      }
      const repository = `${identity.host}/${identity.owner}/${identity.repo}`.toLowerCase();
      const group = githubByRepository.get(repository) ?? [];
      group.push(entry);
      githubByRepository.set(repository, group);
    }
    const learned: ForgeReferenceIdentity[] = [];
    const groups: Array<Promise<void>> = [];
    for (const group of githubByRepository.values()) {
      for (let start = 0; start < group.length; start += GITHUB_KIND_QUERY_LIMIT) {
        groups.push(this.readGithubGroup(group.slice(start, start + GITHUB_KIND_QUERY_LIMIT), learned));
      }
    }
    await Promise.all([...singles, ...groups]);
    if (learned.length) this.options.onKindsLearned?.(learned);
  }

  private async readGithubGroup(group: Entry[], learned: ForgeReferenceIdentity[]): Promise<void> {
    const [first] = group;
    if (!first) return;
    let answers: Map<number, GithubNumberAnswer> | undefined;
    try {
      answers = await this.options.fetchers.resolveGithubNumbers(first.identity, group.map((entry) => entry.identity.number));
    } catch {
      answers = undefined;
    }
    const stacks: Array<Promise<void>> = [];
    for (const entry of group) {
      const answer = answers?.get(entry.identity.number);
      const { identity } = entry;
      if (!answer) {
        this.fail(entry);
        continue;
      }
      if (answer.kind === "issue") {
        this.recordKind(identity, "issue", learned);
        this.settle(entry, answer.issue);
      } else if (answer.kind === "pull_request") {
        this.recordKind(identity, "pull_request", learned);
        this.settle(entry, { ...identityOf(identity), kind: "pull_request", url: pullRequestUrl(identity) });
      } else if (answer.kind === "missing") {
        this.recordKind(identity, "missing", learned);
        this.settle(entry, { ...identityOf(identity), kind: "missing" });
      } else {
        // Not an issue or a PR: in GitHub's one sequence, that leaves a stack.
        this.recordKind(identity, "not_pull_request", learned);
        if (!entry.subscribers.size) {
          // Every chip went away while the kind query ran: read nothing more.
          entry.inFlight = false;
          continue;
        }
        stacks.push(this.readSingle(entry, () => this.options.fetchers.readGithubStack(identity), learned));
      }
    }
    await Promise.all(stacks);
  }

  private async readSingle(
    entry: Entry,
    read: () => Promise<ForgeIssueSummary | ForgeStackSummary | "missing" | undefined>,
    learned?: ForgeReferenceIdentity[],
  ): Promise<void> {
    let result: Awaited<ReturnType<typeof read>>;
    try {
      result = await read();
    } catch {
      result = undefined;
    }
    const { identity } = entry;
    if (result === undefined) {
      this.fail(entry);
    } else if (result === "missing") {
      if (identity.forge === "github") this.recordKind(identity, "missing", learned);
      this.settle(entry, { ...identityOf(identity), kind: "missing" });
    } else {
      if (result.kind === "stack") this.recordKind(identity, "stack", learned);
      this.settle(entry, result);
    }
  }

  private recordKind(
    identity: ForgeReferenceIdentity,
    kind: "issue" | "pull_request" | "stack" | "not_pull_request" | "missing",
    learned?: ForgeReferenceIdentity[],
  ): void {
    if (identity.forge !== "github") return;
    this.kinds.record(identity, kind);
    learned?.push(identity);
  }

  private fail(entry: Entry): void {
    entry.inFlight = false;
    entry.failures += 1;
    entry.retryAt = this.now + Math.min(FIRST_RETRY_MS * 2 ** (entry.failures - 1), MAX_RETRY_MS);
    if (entry.reference || entry.failures < FAILURES_BEFORE_FALLBACK) return;
    // Nothing answered: show the authored link instead of a chip that loads
    // forever. No kind is recorded, so the PR poll learns nothing from it.
    const failures = entry.failures;
    const retryAt = entry.retryAt;
    this.settle(entry, { ...identityOf(entry.identity), kind: "missing" });
    entry.failures = failures;
    entry.retryAt = retryAt;
  }

  private settle(entry: Entry, reference: ForgeReferenceResolution): void {
    entry.inFlight = false;
    entry.failures = 0;
    entry.retryAt = 0;
    const fetchedAt = Math.max(this.now, entry.fetchedAt + 1);
    entry.reference = reference;
    entry.fetchedAt = fetchedAt;
    const key = forgeReferenceKey(entry.identity);
    // Inverted index: touch only windows subscribed to this number.
    for (const sender of entry.subscribers.keys()) {
      const statuses = this.outbox.get(sender);
      if (statuses) statuses.push({ key, reference, fetchedAt });
      else this.outbox.set(sender, [{ key, reference, fetchedAt }]);
    }
    if (this.outbox.size) queueMicrotask(() => this.flush());
  }

  private flush(): void {
    for (const [sender, statuses] of this.outbox) this.senders.get(sender)?.publish({ statuses });
    this.outbox.clear();
  }

  private release(sender: number, key: string): void {
    this.senders.get(sender)?.keys.delete(key);
    const entry = this.entries.get(key);
    if (!entry?.subscribers.has(sender)) return;
    if (entry.subscribers.get(sender)) entry.visibleCount -= 1;
    entry.subscribers.delete(sender);
    if (entry.subscribers.size) return;
    this.armEviction(key, entry);
  }

  /**
   * Forget an unwatched entry after the grace period, but never while its
   * read is in flight: a new chip for the number would start a second read.
   */
  private armEviction(key: string, entry: Entry): void {
    entry.eviction = (this.options.setTimer ?? setTimeout)(() => {
      entry.eviction = undefined;
      if (this.entries.get(key) !== entry || entry.subscribers.size) return;
      if (entry.inFlight) this.armEviction(key, entry);
      else this.entries.delete(key);
    }, REFERENCE_CACHE_GRACE_MS);
    (entry.eviction as { unref?: () => void }).unref?.();
  }

  private clearTimer(timer: ReturnType<typeof setTimeout>): void {
    (this.options.clearTimer ?? clearTimeout)(timer);
  }
}

/** How long a resolved reference stays fresh while visible; undefined: never refreshed. */
export function refreshInterval(reference: ForgeReferenceResolution): number | undefined {
  switch (reference.kind) {
    case "issue":
      return reference.state === "open" ? OPEN_ISSUE_REFRESH_MS : SETTLED_REFRESH_MS;
    case "stack":
      return reference.open ? OPEN_STACK_REFRESH_MS : SETTLED_REFRESH_MS;
    case "missing":
      return SETTLED_REFRESH_MS;
    case "pull_request":
      // The PR poller owns its status; its kind never changes.
      return undefined;
  }
}

function identityOf(identity: ForgeReferenceIdentity): ForgeReferenceIdentity {
  return { forge: identity.forge, host: identity.host, owner: identity.owner, repo: identity.repo, number: identity.number };
}

function pullRequestUrl(identity: ForgeReferenceIdentity): string {
  return forgeReferenceWebUrl(identity, "pull_request");
}
