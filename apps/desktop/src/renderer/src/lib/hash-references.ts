import {
  buildPullRequestStatusKey,
  buildThreadIdentityKey,
  type NavigationThreadSummary,
  type PrSummary,
} from "@pwragent/shared/contracts/navigation";
import { federatedThreadIdentityKey } from "@pwragent/shared/contracts/federation";
import { graphemePrefix } from "@pwragent/shared/text-graphemes";
import {
  createThreadJumpMatcher,
  parseCanonicalPrNumberQuery,
  threadHasExactPrNumberMatch,
  type ThreadJumpCandidate,
} from "@pwragent/shared/thread-jump-match";
import {
  DEFAULT_HASH_REFERENCE_NUMERIC_ORDER,
  type HashReferenceNumericOrder,
} from "./hash-reference-preferences";

export type HashReferenceTrigger = {
  end: number;
  query: string;
  start: number;
};

export type HashReferenceCandidates = {
  pullRequests: PrSummary[];
  threads: ThreadJumpCandidate[];
};

const THREAD_CANDIDATE_LIMIT = 8;
const PULL_REQUEST_CANDIDATE_LIMIT = 6;
const THREAD_LABEL_LENGTH_LIMIT = 72;
const THREAD_TOOLTIP_LENGTH_LIMIT = 300;
const REFERENCE_CLOSERS: Readonly<Record<string, string>> = {
  "(": ")",
  "[": "]",
  "{": "}",
  "“": "”",
  "‘": "’",
};

/**
 * How long a `#` query may get, with nothing to show for it, before the
 * `#` stops being an autocomplete anchor and goes back to being prose.
 *
 * Zero results is safe to treat as *terminal* rather than transient
 * because matching is monotonic: `threadMatchesQuery` is a set of
 * `includes(needle)` tests over fixed haystacks (title, id, branch,
 * agent metadata, PR numbers, directory labels), so extending a query
 * can only ever narrow the result set. A query matching nothing at
 * eight characters cannot start matching at nine. The one exception is a
 * `@project` mention (see `parseThreadJumpQuery`): a trailing `@` is text
 * until its next character turns it into a project filter, so
 * `#release @` can match nothing and go cold before `#release @pine`
 * would have matched. Mentions are a ⌘K filter, and the picker forgoes
 * them past this length. Without this, a `#`
 * anywhere in a sentence keeps the picker armed — and the federated
 * search re-firing — for the whole rest of the line.
 */
export const HASH_ANCHOR_COLD_QUERY_LENGTH = 8;

/**
 * A cold `#` is remembered by the whole query that matched nothing, as the
 * search sees it (trimmed, lowercased), deliberately NOT by the `#`'s offset
 * in the document. An offset shifts the moment the operator edits anything
 * earlier in the line, which would silently re-arm a retired anchor
 * mid-sentence. The query is stable as text before the `#` changes.
 */
function hashReferenceColdKey(query: string): string {
  return query.trim().toLowerCase();
}

/**
 * True when `query` extends a query that already matched nothing. By the
 * monotonicity above it can only match nothing too, so the picker stays
 * closed and the search stays quiet while the operator types on. A query
 * that does not extend one — backspacing out of a typo, say — is live
 * again: `#factory px` matching nothing says nothing about `#factory p`.
 * A key of any shorter leading run would claim it did.
 */
export function isHashReferenceQueryCold(
  coldQueries: ReadonlySet<string>,
  query: string,
): boolean {
  const key = hashReferenceColdKey(query);
  for (const cold of coldQueries) {
    if (key.startsWith(cold)) {
      return true;
    }
  }
  return false;
}

/**
 * Remember that `query` matched nothing; see `isHashReferenceQueryCold`.
 * A whitespace-only query is never remembered: its key is empty, every
 * query extends it, and it would retire every `#` left in the draft.
 */
export function retireHashReferenceQuery(
  coldQueries: ReadonlySet<string>,
  query: string,
): ReadonlySet<string> {
  const key = hashReferenceColdKey(query);
  return !key || isHashReferenceQueryCold(coldQueries, query)
    ? coldQueries
    : new Set(coldQueries).add(key);
}

/** Collapse a free-text thread title onto one line. */
export function collapseHashReferenceWhitespace(
  value: string | undefined,
): string {
  return (value ?? "").replace(/\s+/g, " ").trim();
}

function truncateAtWordBoundary(value: string, limit: number): string {
  if (value.length <= limit) {
    return value;
  }

  const breakWindow = value.slice(0, limit + 1);
  const wordBreak = breakWindow.lastIndexOf(" ");
  const truncated =
    wordBreak >= Math.floor(limit / 2)
      ? value.slice(0, wordBreak)
      : graphemePrefix(value, limit);
  return `${truncated.replace(/[\s,;:.-]+$/, "")}…`;
}

/**
 * A thread title is free text, and nothing guarantees it is short: a
 * provider that never derived a name leaves the operator's entire first
 * prompt — paragraphs, newlines and all — as the title. The `#` popover
 * renders one row per candidate inside a ~320px list, so an unbounded
 * title wraps until it is the only row the operator can see. Collapse to
 * a single line and cut at a word boundary.
 *
 * This is the label for every surface that names a referenced thread —
 * the popover row, the composer chip, and the `[title](pwragent://…)`
 * markdown the agent receives. Apply it wherever a token is minted, not
 * just at the picker: a draft restore rebuilds tokens from the live
 * thread summary rather than from the saved link text, so a formatter
 * that skips that path is undone by the next restore.
 */
export function formatHashReferenceThreadLabel(
  thread: Pick<ThreadJumpCandidate, "id" | "title">,
): string {
  const collapsed = collapseHashReferenceWhitespace(thread.title);
  if (!collapsed) {
    return thread.id;
  }
  return truncateAtWordBoundary(collapsed, THREAD_LABEL_LENGTH_LIMIT);
}

/**
 * The hover text behind a clamped row. Longer than the label — the point
 * is to recover what the ellipsis hid — but still bounded, because a
 * native tooltip carrying a whole pasted prompt is its own unreadable
 * wall of text.
 */
export function formatHashReferenceThreadTooltip(
  thread: Pick<ThreadJumpCandidate, "id" | "title">,
): string {
  const collapsed = collapseHashReferenceWhitespace(thread.title);
  if (!collapsed) {
    return thread.id;
  }
  return truncateAtWordBoundary(collapsed, THREAD_TOOLTIP_LENGTH_LIMIT);
}

/**
 * Match a composer `#` reference from the trigger through the caret. Thread
 * titles can contain spaces, so the query spans the rest of the current line.
 * A second `#` starts a new candidate instead of extending the first one.
 */
export function findHashReferenceTrigger(
  text: string,
  caret: number,
): HashReferenceTrigger | undefined {
  const prefix = text.slice(0, caret);
  const match = /(?:^|[\s\p{Ps}\p{Pi}])#([^\r\n#]*)$/u.exec(prefix);
  if (!match) {
    return undefined;
  }

  const query = match[1] ?? "";
  // A reference in parentheses or brackets ends at the matching close.
  // Balanced punctuation inside a thread title can still be searched.
  const opener = match[0][0];
  const closer = REFERENCE_CLOSERS[opener];
  if (closer) {
    let depth = 1;
    for (const character of query) {
      if (character === opener) depth += 1;
      if (character === closer) {
        depth -= 1;
        if (depth === 0) return undefined;
      }
    }
  }
  // A numeric hash is a pull-request query, so the first whitespace ends
  // autocomplete. Thread-title queries may still span spaces.
  if (/^\d{1,7}\s/.test(query)) {
    return undefined;
  }

  const start = prefix.length - match[0].length + match[0].lastIndexOf("#");
  return {
    start,
    end: caret,
    query,
  };
}

export type HashReferenceFilterOptions = {
  excludePrKeys?: ReadonlySet<string>;
  preferredRepoNames?: ReadonlySet<string>;
};

function compareHashReferencePullRequests(
  left: PrSummary,
  right: PrSummary,
  trimmed: string,
  canonicalNumber: number,
  preferredRepoNames?: ReadonlySet<string>,
): number {
  const exactDifference =
    Number(right.number === canonicalNumber)
    - Number(left.number === canonicalNumber);
  if (exactDifference !== 0) {
    return exactDifference;
  }
  if (preferredRepoNames && preferredRepoNames.size > 0) {
    const repoDifference =
      Number(preferredRepoNames.has(right.repo.toLowerCase()))
      - Number(preferredRepoNames.has(left.repo.toLowerCase()));
    if (repoDifference !== 0) {
      return repoDifference;
    }
  }
  const leftNumber = String(left.number);
  const rightNumber = String(right.number);
  const prefixDifference =
    Number(rightNumber.startsWith(trimmed))
    - Number(leftNumber.startsWith(trimmed));
  if (prefixDifference !== 0) {
    return prefixDifference;
  }
  const numberDifference = left.number - right.number;
  if (numberDifference !== 0) {
    return numberDifference;
  }
  return buildPullRequestStatusKey(left).localeCompare(buildPullRequestStatusKey(right));
}

function collectCurrentThreadRepoNames(
  thread: ThreadJumpCandidate | undefined,
): Set<string> {
  const names = new Set<string>();
  if (!thread) {
    return names;
  }
  for (const pr of thread.prs ?? []) {
    if (pr.repo) names.add(pr.repo.toLowerCase());
  }
  if (thread.projectKey) {
    const basename = thread.projectKey.replace(/[\\/]+$/, "").split(/[\\/]/).at(-1);
    if (basename) names.add(basename.toLowerCase());
  }
  for (const directory of thread.linkedDirectories ?? []) {
    if (directory.label) names.add(directory.label.toLowerCase());
    const basename = directory.path?.replace(/[\\/]+$/, "").split(/[\\/]/).at(-1);
    if (basename) names.add(basename.toLowerCase());
  }
  return names;
}

/**
 * The inline sibling of Cmd+K: filter the same thread population with the
 * shared matcher, then add repository-scoped PR choices when the query is
 * a canonical positive number (`1`–`9999999`). A PR attached to several threads
 * appears once.
 */
export function filterHashReferenceCandidates(
  threads: readonly ThreadJumpCandidate[],
  query: string,
  ownerMatched = false,
  options?: HashReferenceFilterOptions,
): HashReferenceCandidates {
  const trimmed = query.trim();
  const normalized = trimmed.toLowerCase();
  const matchingThreads = ownerMatched || !trimmed
    ? [...threads] : threads.filter(createThreadJumpMatcher(trimmed));
  const threadCandidates = matchingThreads
    .sort((left, right) => {
      const exactPrDifference =
        Number(threadHasExactPrNumberMatch(right, trimmed))
        - Number(threadHasExactPrNumberMatch(left, trimmed));
      if (exactPrDifference !== 0) {
        return exactPrDifference;
      }

      const titleDifference =
        threadTitleMatchRank(left.title, normalized)
        - threadTitleMatchRank(right.title, normalized);
      if (titleDifference !== 0) {
        return titleDifference;
      }

      const timeDifference =
        (right.updatedAt ?? right.createdAt ?? 0)
        - (left.updatedAt ?? left.createdAt ?? 0);
      if (timeDifference !== 0) {
        return timeDifference;
      }

      return hashReferenceThreadIdentity(left).localeCompare(
        hashReferenceThreadIdentity(right),
      );
    })
    .slice(0, THREAD_CANDIDATE_LIMIT);

  const canonicalNumber = parseCanonicalPrNumberQuery(trimmed);
  if (canonicalNumber === null) {
    return { pullRequests: [], threads: threadCandidates };
  }

  const canonicalText = String(canonicalNumber);
  const excludedKeys = options?.excludePrKeys;
  const pullRequests = new Map<string, PrSummary>();
  for (const thread of threads) {
    for (const pr of thread.prs ?? []) {
      if (!String(pr.number).includes(canonicalText)) {
        continue;
      }
      const key = buildPullRequestStatusKey(pr);
      if (excludedKeys?.has(key)) {
        continue;
      }
      if (!pullRequests.has(key)) {
        pullRequests.set(key, pr);
      }
    }
  }

  return {
    threads: threadCandidates,
    pullRequests: [...pullRequests.values()]
      .sort((left, right) =>
        compareHashReferencePullRequests(
          left,
          right,
          canonicalText,
          canonicalNumber,
          options?.preferredRepoNames,
        ),
      )
      .slice(0, PULL_REQUEST_CANDIDATE_LIMIT),
  };
}

/**
 * The secondary line under a `#` thread row: the details that tell two
 * similarly-titled threads apart — a PR number (the one the query matched,
 * when it matched one), the branch, the first linked directory.
 */
export function describeHashReferenceThread(
  thread: ThreadJumpCandidate,
  query: string,
): string {
  const parts: string[] = [];
  const canonicalNumber = parseCanonicalPrNumberQuery(query);
  const pullRequest = canonicalNumber !== null && threadHasExactPrNumberMatch(thread, query)
    ? (thread.prs ?? []).find(
        (candidate) => candidate.number === canonicalNumber,
      )
    : (thread.prs ?? [])[0];
  if (pullRequest) {
    parts.push(`#${pullRequest.number}`);
  }
  if (thread.gitBranch) {
    parts.push(thread.gitBranch);
  }
  const directory = (thread.linkedDirectories ?? [])[0];
  if (directory?.label) {
    parts.push(directory.label);
  }
  if (parts.length > 0) {
    return parts.join(" · ");
  }
  // The id is the last-resort disambiguator between same-named threads. A
  // thread with no title is already showing that same id as its label, so
  // repeating it here would just print the uuid twice.
  return collapseHashReferenceWhitespace(thread.title) ? thread.id : "";
}

/**
 * One row in the `#` popover: a thread or a pull request, and whether it
 * came from a peer rather than this instance's own navigation snapshot.
 */
export type HashReferenceOption =
  | {
      kind: "thread";
      remote: boolean;
      thread: ThreadJumpCandidate;
    }
  | {
      kind: "pull-request";
      /** True when this PR comes from the active thread's own attachments rather than a peer search. */
      attached?: boolean;
      pullRequest: PrSummary;
      remote: boolean;
    };

/**
 * True when a `#` popover row belongs in the trailing "Other instances"
 * peer-search section rather than the active thread / local section.
 */
export function isHashReferencePeerSearchOption(
  option: HashReferenceOption | undefined,
): boolean {
  return Boolean(option?.remote && !(option.kind === "pull-request" && option.attached));
}

/**
 * Assemble the `#` popover's rows from the local thread population and
 * whatever a federated search turned up. Matching attachments on the current
 * thread come first, independently of the bounded search page.
 *
 * Shared by every composer surface so the two never disagree about what a
 * `#` offers. Three things are filtered out, in this order:
 *   - the thread row being written in (but not its PRs) — referencing it
 *     tells the agent nothing it does not already have, and on a bare `#`
 *     it is the most recently
 *     updated thread, so it would otherwise take the first row;
 *   - remote threads the local snapshot already carries, which would
 *     otherwise appear twice once a peer answers;
 *   - remote pull requests already offered by a local thread.
 */
export function hashReferenceThreadIdentity(thread: ThreadJumpCandidate): string {
  return thread.federation?.ref ? federatedThreadIdentityKey(thread.federation.ref)
    : buildThreadIdentityKey(thread.source, thread.id);
}

export function hashReferenceOptionKey(option: HashReferenceOption): string {
  return option.kind === "thread" ? `thread:${hashReferenceThreadIdentity(option.thread)}`
    : `pull-request:${buildPullRequestStatusKey(option.pullRequest)}`;
}

export function buildHashReferenceOptions(params: {
  currentThreadKey?: string;
  currentThread?: ThreadJumpCandidate;
  loadedThreads?: readonly NavigationThreadSummary[];
  viewerInstanceId?: string;
  localThreads: readonly ThreadJumpCandidate[];
  localOwnerMatched?: boolean;
  numericOrder?: HashReferenceNumericOrder;
  remoteOwnerMatched?: boolean;
  query: string;
  remoteThreads?: readonly ThreadJumpCandidate[];
}): HashReferenceOption[] {
  const { currentThread, localThreads, query } = params;
  const numericOrder = params.numericOrder ?? DEFAULT_HASH_REFERENCE_NUMERIC_ORDER;
  const canonicalNumber = parseCanonicalPrNumberQuery(query);
  const currentThreadKey = currentThread
    ? hashReferenceThreadIdentity(currentThread)
    : params.currentThreadKey;
  const isCurrentThread = (thread: ThreadJumpCandidate): boolean =>
    currentThreadKey !== undefined
    && hashReferenceThreadIdentity(thread) === currentThreadKey;
  const selectedThread = currentThread
    ?? localThreads.find(isCurrentThread)
    ?? params.remoteThreads?.find(isCurrentThread);
  const preferredRepoNames = collectCurrentThreadRepoNames(selectedThread);
  const attachedPullRequests = filterHashReferenceCandidates(
    selectedThread ? [selectedThread] : [],
    query,
    false,
    { preferredRepoNames },
  ).pullRequests;
  const attachedKeys = new Set(attachedPullRequests.map(buildPullRequestStatusKey));
  const hasQuery = Boolean(query.trim());
  const matchesQuery = createThreadJumpMatcher(query);
  const localMatches = localThreads.filter((thread) => !isCurrentThread(thread)
    && (!hasQuery || params.localOwnerMatched || matchesQuery(thread)));
  const localThreadKeys = new Set(localMatches.map(hashReferenceThreadIdentity));
  // Use rows already visible on this owner while its bounded search page
  // catches up. Keep bare `#` on the owner's recent-results page.
  if (hasQuery && params.loadedThreads) {
    for (const thread of params.loadedThreads) {
      const target = thread.federation?.ref.target;
      const instanceId = target?.scope === "remote" ? target.instanceId : undefined;
      if (instanceId !== params.viewerInstanceId || thread.archivedAt !== undefined
        || thread.codexNativeSubAgent !== undefined) continue;
      const key = hashReferenceThreadIdentity(thread);
      if (key === currentThreadKey || localThreadKeys.has(key) || !matchesQuery(thread)) continue;
      localThreadKeys.add(key);
      localMatches.push(thread);
    }
  }
  const localCandidates = filterHashReferenceCandidates(localMatches, query, true, {
    excludePrKeys: attachedKeys,
    preferredRepoNames,
  });
  const localPullRequestKeys = new Set(
    [...attachedKeys, ...localCandidates.pullRequests.map(buildPullRequestStatusKey)],
  );
  const remoteCandidates = filterHashReferenceCandidates(
    (params.remoteThreads ?? []).filter(
      (thread) =>
        thread.federation?.ref.target.scope === "remote"
        && !isCurrentThread(thread)
        && !localThreadKeys.has(
          hashReferenceThreadIdentity(thread),
        ),
    ),
    query,
    params.remoteOwnerMatched,
    { excludePrKeys: localPullRequestKeys, preferredRepoNames },
  );

  const selectedRemote = selectedThread?.federation?.ref.target.scope === "remote";
  const toPrOption = (
    pullRequest: PrSummary,
    remote: boolean,
    attached = false,
  ): HashReferenceOption => ({
    kind: "pull-request",
    ...(attached ? { attached: true } : {}),
    pullRequest,
    remote,
  });
  const toThreadOption = (thread: ThreadJumpCandidate, remote: boolean): HashReferenceOption => ({
    kind: "thread",
    remote,
    thread,
  });

  const localThreadOptions = localCandidates.threads.map((thread) => toThreadOption(thread, false));
  const remoteThreadOptions = remoteCandidates.threads.map((thread) => toThreadOption(thread, true));
  if (canonicalNumber === null) {
    return [...localThreadOptions, ...remoteThreadOptions];
  }

  const attachedExactPrs = attachedPullRequests
    .filter((pr) => pr.number === canonicalNumber)
    .map((pr) => toPrOption(pr, selectedRemote, true));
  const attachedSubstringPrs = attachedPullRequests
    .filter((pr) => pr.number !== canonicalNumber)
    .map((pr) => toPrOption(pr, selectedRemote, true));
  const localExactPrs = localCandidates.pullRequests
    .filter((pr) => pr.number === canonicalNumber)
    .map((pr) => toPrOption(pr, false));
  const localSubstringPrs = localCandidates.pullRequests
    .filter((pr) => pr.number !== canonicalNumber)
    .map((pr) => toPrOption(pr, false));
  const remoteExactPrs = remoteCandidates.pullRequests
    .filter((pr) => pr.number === canonicalNumber)
    .map((pr) => toPrOption(pr, true));
  const remoteSubstringPrs = remoteCandidates.pullRequests
    .filter((pr) => pr.number !== canonicalNumber)
    .map((pr) => toPrOption(pr, true));

  if (numericOrder === "threads-first") {
    return [
      ...localThreadOptions,
      ...attachedExactPrs,
      ...localExactPrs,
      ...attachedSubstringPrs,
      ...localSubstringPrs,
      ...remoteThreadOptions,
      ...remoteExactPrs,
      ...remoteSubstringPrs,
    ];
  }

  return [
    ...attachedExactPrs,
    ...localExactPrs,
    ...localThreadOptions,
    ...attachedSubstringPrs,
    ...localSubstringPrs,
    ...remoteExactPrs,
    ...remoteThreadOptions,
    ...remoteSubstringPrs,
  ];
}

function threadTitleMatchRank(title: string, query: string): number {
  if (!query) {
    return 0;
  }
  const normalizedTitle = title.toLowerCase();
  if (normalizedTitle === query) {
    return 0;
  }
  if (normalizedTitle.startsWith(query)) {
    return 1;
  }
  if (normalizedTitle.includes(query)) {
    return 2;
  }
  return 3;
}
