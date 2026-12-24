import { buildPullRequestStatusKey, type PrSummary } from "@pwragent/shared/contracts/navigation";
import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import { threadTodoActionProject, type ThreadTodo } from "@pwragent/shared/contracts/thread-todos";
import { resolveLifecycleState } from "@pwragent/shared/pull-request-rollup";
import { parsePullRequestReferenceUrl } from "../pr-status/forge-reference";
import { parsePrOfferId, PR_OFFER_RETIRE_RESULTS } from "../pr-status/pr-review-readiness";

export type TerminalPullRequestLifecycle = "merged" | "closed";

export type TerminalPullRequestObservation = {
  /** Canonical status key (`provider/org/repo#number`, lowercase). */
  prKey: string;
  /** Equivalent status keys learned for renamed repositories. */
  aliasPrKeys?: readonly string[];
  /** Canonical repository key (`provider/org/repo`, lowercase). */
  repositoryKey: string;
  /** Equivalent repository keys learned for renamed repositories. */
  aliasRepositoryKeys?: readonly string[];
  number: number;
  lifecycleState: TerminalPullRequestLifecycle;
};

export type PullRequestCardIdentity = {
  backend: AppServerBackendKind;
  threadId: string;
  prKey?: string;
  bareNumber?: number;
  projectRepoKeys: readonly string[];
  isPrOffer: boolean;
};

export type OpenPullRequestCardEntry = PullRequestCardIdentity & {
  id: string;
};

export type TerminalPullRequestLookup = (
  card: PullRequestCardIdentity,
) => TerminalPullRequestLifecycle | undefined;

export type TerminalPullRequestCardMatch = {
  lifecycleState: TerminalPullRequestLifecycle;
  isPrOffer: boolean;
};

export function prRepositoryKeyFromStatusKey(prKey: string): string | undefined {
  const hashIndex = prKey.lastIndexOf("#");
  if (hashIndex <= 0) return undefined;
  const repoKey = prKey.slice(0, hashIndex).trim().toLowerCase();
  return repoKey.length > 0 ? repoKey : undefined;
}

export function parseBarePullRequestNumber(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const match = /^#?([1-9]\d*)$/.exec(value.trim());
  if (!match) return undefined;
  const parsed = Number(match[1]);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

export function parsePullRequestStatusKeyFromReference(pullRequest: string): string | undefined {
  const ref = parsePullRequestReferenceUrl(pullRequest);
  return ref ? buildPullRequestStatusKey(ref) : undefined;
}

export function extractProjectRepositoryKeys(
  todo: Pick<ThreadTodo, "sourceProject" | "targetProject">,
): string[] {
  const project = threadTodoActionProject(todo);
  if (!project) return [];
  const keys = new Set<string>();
  const add = (value: string | undefined): void => {
    const normalized = value?.trim().toLowerCase();
    if (normalized) keys.add(normalized);
  };
  add(project.repositoryKey);
  for (const key of project.repositoryKeys ?? []) add(key);
  return [...keys];
}

/**
 * Extracts the PR identity a merge card or PR offer card points at.
 * Returns `undefined` for cards that are neither `merge_pull_request` actions
 * nor `pr-offer:*` review/merge offer cards.
 */
export function extractPullRequestCardIdentity(
  todo: Pick<ThreadTodo, "backend" | "threadId" | "action" | "dependencyId" | "sourceProject" | "targetProject">,
): PullRequestCardIdentity | undefined {
  const offer = parsePrOfferId(todo.dependencyId);
  const actionPullRequest = todo.action?.type === "merge_pull_request"
    ? todo.action.pullRequest
    : undefined;
  if (!offer && actionPullRequest === undefined) return undefined;
  const prKey = (actionPullRequest ? parsePullRequestStatusKeyFromReference(actionPullRequest) : undefined)
    ?? offer?.prKey.trim().toLowerCase();
  const bareNumber = !prKey && actionPullRequest
    ? parseBarePullRequestNumber(actionPullRequest)
    : undefined;
  if (!prKey && bareNumber === undefined) return undefined;
  return {
    backend: todo.backend,
    threadId: todo.threadId,
    ...(prKey ? { prKey } : {}),
    ...(bareNumber !== undefined ? { bareNumber } : {}),
    projectRepoKeys: extractProjectRepositoryKeys(todo),
    isPrOffer: offer !== undefined,
  };
}

export function extractOpenPullRequestCardEntry(
  todo: ThreadTodo,
): OpenPullRequestCardEntry | undefined {
  if (todo.status !== "open") return undefined;
  const identity = extractPullRequestCardIdentity(todo);
  return identity ? { id: todo.id, ...identity } : undefined;
}

/**
 * Dismissal result recorded when a card's PR reaches a terminal state.
 * `pr-offer:*` cards retain `PR_OFFER_RETIRE_RESULTS.closed` so a closed
 * (unmerged) PR that is later reopened can still reopen its withdrawn offer.
 */
export function terminalPullRequestDismissResult(
  lifecycleState: TerminalPullRequestLifecycle,
  isPrOffer: boolean,
): string {
  if (isPrOffer) return PR_OFFER_RETIRE_RESULTS.closed;
  return lifecycleState === "merged"
    ? "The pull request merged"
    : "The pull request closed";
}

export function terminalPullRequestRefusalMessage(
  lifecycleState: TerminalPullRequestLifecycle,
  options: {
    operation?: "add" | "update" | "reopen";
    kind?: "merge" | "review";
  } = {},
): string {
  const state = lifecycleState === "merged" ? "merged" : "closed";
  const noun = options.kind === "review" ? "review to-do" : "merge to-do";
  switch (options.operation) {
    case "reopen":
      return `This pull request is already ${state} and cannot be reopened as a ${noun}.`;
    case "update":
      return `This pull request is already ${state}. The ${noun} card was not updated.`;
    default:
      return `This pull request is already ${state}. No ${noun} card was raised.`;
  }
}

export function buildTerminalPullRequestObservation(
  pr: PrSummary,
  options: {
    canonicalizeKey?: (key: string) => string;
    equivalentStatusKeys?: (key: string) => readonly string[];
  } = {},
): TerminalPullRequestObservation | undefined {
  const lifecycle = resolveLifecycleState(pr);
  if (lifecycle !== "merged" && lifecycle !== "closed") return undefined;
  const rawKey = buildPullRequestStatusKey(pr);
  const prKey = (options.canonicalizeKey ? options.canonicalizeKey(rawKey) : rawKey).toLowerCase();
  const repositoryKey = prRepositoryKeyFromStatusKey(prKey);
  if (!repositoryKey) return undefined;

  const aliasPrKeySet = new Set<string>();
  const addAlias = (candidate: string): void => {
    const normalized = candidate.trim().toLowerCase();
    if (normalized && normalized !== prKey) aliasPrKeySet.add(normalized);
  };
  if (rawKey !== prKey) addAlias(rawKey);
  for (const alias of options.equivalentStatusKeys?.(prKey) ?? []) addAlias(alias);

  const aliasPrKeys = [...aliasPrKeySet];
  const aliasRepositoryKeySet = new Set<string>();
  for (const alias of aliasPrKeys) {
    const repo = prRepositoryKeyFromStatusKey(alias);
    if (repo && repo !== repositoryKey) aliasRepositoryKeySet.add(repo);
  }
  const aliasRepositoryKeys = [...aliasRepositoryKeySet];

  return {
    prKey,
    ...(aliasPrKeys.length > 0 ? { aliasPrKeys } : {}),
    repositoryKey,
    ...(aliasRepositoryKeys.length > 0 ? { aliasRepositoryKeys } : {}),
    number: pr.number,
    lifecycleState: lifecycle,
  };
}

/**
 * In-memory inverted index of currently open `merge_pull_request` and
 * `pr-offer:*` cards. Keeps terminal PR checks `O(1)` per PR observation
 * (zero SQLite reads or writes when no open merge/offer card matches).
 */
export class OpenPullRequestCardIndex {
  private readonly byId = new Map<string, OpenPullRequestCardEntry>();
  private readonly byKey = new Map<string, Set<string>>();
  private readonly byNumber = new Map<number, Set<string>>();

  get size(): number {
    return this.byId.size;
  }

  values(): IterableIterator<OpenPullRequestCardEntry> {
    return this.byId.values();
  }

  clear(): void {
    this.byId.clear();
    this.byKey.clear();
    this.byNumber.clear();
  }

  sync(todo: ThreadTodo): void {
    this.remove(todo.id);
    const entry = extractOpenPullRequestCardEntry(todo);
    if (!entry) return;
    this.byId.set(entry.id, entry);
    if (entry.prKey) {
      let bucket = this.byKey.get(entry.prKey);
      if (!bucket) {
        bucket = new Set();
        this.byKey.set(entry.prKey, bucket);
      }
      bucket.add(entry.id);
    }
    if (entry.bareNumber !== undefined) {
      let bucket = this.byNumber.get(entry.bareNumber);
      if (!bucket) {
        bucket = new Set();
        this.byNumber.set(entry.bareNumber, bucket);
      }
      bucket.add(entry.id);
    }
  }

  remove(id: string): void {
    const existing = this.byId.get(id);
    if (!existing) return;
    this.byId.delete(id);
    if (existing.prKey) {
      const bucket = this.byKey.get(existing.prKey);
      bucket?.delete(id);
      if (bucket && bucket.size === 0) this.byKey.delete(existing.prKey);
    }
    if (existing.bareNumber !== undefined) {
      const bucket = this.byNumber.get(existing.bareNumber);
      bucket?.delete(id);
      if (bucket && bucket.size === 0) this.byNumber.delete(existing.bareNumber);
    }
  }

  removeForThread(backend: AppServerBackendKind, threadId: string): void {
    const ids: string[] = [];
    for (const entry of this.byId.values()) {
      if (entry.backend === backend && entry.threadId === threadId) {
        ids.push(entry.id);
      }
    }
    for (const id of ids) this.remove(id);
  }

  findMatches(
    observations: readonly TerminalPullRequestObservation[],
    options: {
      skipIds?: ReadonlySet<string>;
      threadHasPullRequest?: (
        thread: { backend: AppServerBackendKind; threadId: string },
        observation: TerminalPullRequestObservation,
      ) => boolean;
    } = {},
  ): Map<string, TerminalPullRequestCardMatch> {
    const matches = new Map<string, TerminalPullRequestCardMatch>();
    if (this.byId.size === 0 || observations.length === 0) return matches;

    const record = (id: string, lifecycleState: TerminalPullRequestLifecycle): void => {
      if (options.skipIds?.has(id)) return;
      const entry = this.byId.get(id);
      if (!entry) return;
      const existing = matches.get(id);
      // Prefer "merged" over "closed" if duplicate observations ever disagree.
      if (!existing || (existing.lifecycleState === "closed" && lifecycleState === "merged")) {
        matches.set(id, { lifecycleState, isPrOffer: entry.isPrOffer });
      }
    };

    for (const obs of observations) {
      const direct = this.byKey.get(obs.prKey);
      if (direct) {
        for (const id of direct) record(id, obs.lifecycleState);
      }
      if (obs.aliasPrKeys) {
        for (const aliasKey of obs.aliasPrKeys) {
          const aliasBucket = this.byKey.get(aliasKey);
          if (aliasBucket) {
            for (const id of aliasBucket) record(id, obs.lifecycleState);
          }
        }
      }
      const numbered = this.byNumber.get(obs.number);
      if (numbered) {
        for (const id of numbered) {
          if (options.skipIds?.has(id) || matches.has(id)) continue;
          const entry = this.byId.get(id);
          if (!entry) continue;
          const matchesProjectRepo = entry.projectRepoKeys.includes(obs.repositoryKey)
            || Boolean(obs.aliasRepositoryKeys?.some((repoKey) => entry.projectRepoKeys.includes(repoKey)));
          if (matchesProjectRepo
            || options.threadHasPullRequest?.({ backend: entry.backend, threadId: entry.threadId }, obs)) {
            record(id, obs.lifecycleState);
          }
        }
      }
    }

    return matches;
  }
}
