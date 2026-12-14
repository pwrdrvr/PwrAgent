import { forgeReferenceKey, type ForgeReferenceIdentity } from "@pwragent/shared/contracts/forge-references";

/**
 * What kind of thing each forge number turned out to be, learned from any
 * read that answered it: the PR status poll, a transcript issue or stack read.
 *
 * GitHub allocates issue, PR and stack numbers from one sequence per
 * repository, and a number never changes kind, so a learned issue, PR or
 * stack is final. `not_pull_request` is what a PR read alone shows: GitHub
 * answered NOT_FOUND for `pullRequest(number)` in a repository it resolved.
 * That is also the answer for a number not allocated yet, which agents link
 * when they name the next PR before opening it, so it expires like `missing`.
 *
 * Memory only, bounded. A restart learns kinds again on first view.
 */
export type ForgeNumberKind = "pull_request" | "issue" | "stack" | "not_pull_request" | "missing";

export const FORGE_NUMBER_KIND_LIMIT = 2_048;
export const FORGE_MISSING_NUMBER_TTL_MS = 30 * 60_000;

type Entry = { kind: ForgeNumberKind; at: number };

export class ForgeNumberKinds {
  private readonly entries = new Map<string, Entry>();

  constructor(
    private readonly now: () => number = Date.now,
    private readonly limit = FORGE_NUMBER_KIND_LIMIT,
  ) {}

  get size(): number {
    return this.entries.size;
  }

  read(identity: ForgeReferenceIdentity): ForgeNumberKind | undefined {
    const key = forgeReferenceKey(identity);
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (!isFinal(entry.kind) && this.now() - entry.at >= FORGE_MISSING_NUMBER_TTL_MS) {
      this.entries.delete(key);
      return undefined;
    }
    return entry.kind;
  }

  /**
   * Record what a read proved. A specific kind refines `not_pull_request`;
   * the weaker answers never overwrite a specific kind, since a later
   * coverage gap is not evidence that the number changed.
   */
  record(identity: ForgeReferenceIdentity, kind: ForgeNumberKind): void {
    const key = forgeReferenceKey(identity);
    const previous = this.entries.get(key);
    if (previous && isFinal(previous.kind) && !isFinal(kind)) return;
    this.entries.delete(key);
    this.entries.set(key, { kind, at: this.now() });
    while (this.entries.size > this.limit) {
      this.entries.delete(this.entries.keys().next().value!);
    }
  }

  clear(): void {
    this.entries.clear();
  }
}

function isFinal(kind: ForgeNumberKind): boolean {
  return kind === "pull_request" || kind === "issue" || kind === "stack";
}

/** Whether a kind proves the number cannot be polled as a pull request. */
export function isKnownNonPullRequest(kind: ForgeNumberKind | undefined): boolean {
  return kind === "issue" || kind === "stack" || kind === "not_pull_request";
}

let shared: ForgeNumberKinds | undefined;

/** The process's one cache, shared by the PR poll and transcript reference reads. */
export function getForgeNumberKinds(): ForgeNumberKinds {
  shared ??= new ForgeNumberKinds();
  return shared;
}

/** For tests: start from a process that has learned nothing. */
export function resetForgeNumberKinds(): void {
  shared = undefined;
}
