import { ForgeReadError, type ForgeRepository } from "../pr-status/forge-tool-contract";

export type GithubStackPull = {
  state?: string;
  number?: number;
  merged?: boolean;
  merged_at?: string | null;
  merge_commit_sha?: string | null;
  closed_at?: string | null;
  created_at?: string;
  head?: { ref?: string; sha?: string; repo?: { full_name?: string } | null };
  base?: { ref?: string; sha?: string; repo?: { default_branch?: string } | null };
  /** GitHub's own stacked pull requests: `number` names the stack, not a pull request. */
  stack?: { number?: number; position?: number; size?: number } | null;
};

export type GithubStackGraphql = (query: string, variables: { owner: string; repo: string; number: number }) => Promise<unknown>;
type Get = (route: string) => Promise<unknown>;
type BaseWindow = { branch: string; since: number; until: number };
type StackParent = { number: number; branch: string; merged: boolean };
type HeadRewrite = { at: number; before: string };
type BaseHistory = { windows: BaseWindow[]; rewrites?: HeadRewrite[] };
type CommitComparison = { merge_base_commit?: { sha?: string }; ahead_by?: number; commits?: Array<{ sha?: string }> };
type FormerBaseRelationship = "cleared" | "depends_on_parent" | undefined;

const HISTORY_LIMIT = 16;
const BASE_LIMIT = 4;
const BRANCH_PR_LIMIT = 20;
const COMMIT_PAGE_LIMIT = 64;
const HEAD_REWRITES = `headRewrites:timelineItems(last:${HISTORY_LIMIT},itemTypes:[HEAD_REF_FORCE_PUSHED_EVENT]){
  pageInfo{hasPreviousPage}
  nodes{... on HeadRefForcePushedEvent{createdAt beforeCommit{oid}}}
}`;
const HISTORY_QUERY = `query PwrAgentStackHistory($owner:String!,$repo:String!,$number:Int!){
  repository(owner:$owner,name:$repo){pullRequest(number:$number){
    baseRefName headRefOid timelineItems(last:${HISTORY_LIMIT},itemTypes:[BASE_REF_CHANGED_EVENT,AUTOMATIC_BASE_CHANGE_SUCCEEDED_EVENT]){
      pageInfo{hasPreviousPage}
      nodes{... on BaseRefChangedEvent{createdAt previousRefName currentRefName}
        ... on AutomaticBaseChangeSucceededEvent{createdAt previousRefName:oldBase currentRefName:newBase}}
    }
    ${HEAD_REWRITES}
  }}
}`;
const PARENT_HISTORY_QUERY = `query PwrAgentStackParentHistory($owner:String!,$repo:String!,$number:Int!){
  repository(owner:$owner,name:$repo){pullRequest(number:$number){
    headRefName headRefOid state ${HEAD_REWRITES}
  }}
}`;

const time = (value: string | null | undefined): number => Date.parse(value ?? "");
const isSha = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{40}$/i.test(value);

function incomplete(number: number): ForgeReadError {
  return new ForgeReadError("stack_parent_open", `Could not verify the historical base of pull request #${number}. Confirm its lower layers and retry once GitHub can provide the stack evidence.`);
}

type RewriteTimeline = {
  pageInfo?: { hasPreviousPage?: boolean };
  nodes?: Array<{ createdAt?: string; beforeCommit?: { oid?: string } | null } | null>;
};

function readHeadRewrites(timeline: RewriteTimeline | undefined, created: number): HeadRewrite[] | undefined {
  if (timeline?.pageInfo?.hasPreviousPage !== false || !Array.isArray(timeline.nodes)
    || timeline.nodes.length > HISTORY_LIMIT) return undefined;
  const rewrites: HeadRewrite[] = [];
  let previous = created;
  for (const node of timeline.nodes) {
    const at = time(node?.createdAt);
    const before = node?.beforeCommit?.oid;
    if (!Number.isFinite(at) || at < previous || !isSha(before)) return undefined;
    rewrites.push({ at, before });
    previous = at;
  }
  return rewrites;
}

async function formerBases(repository: ForgeRepository, child: GithubStackPull, number: number, get: Get, graphql: GithubStackGraphql): Promise<BaseHistory> {
  const created = time(child.created_at);
  if (!Number.isFinite(created) || !isSha(child.head?.sha)) throw incomplete(number);
  let response: unknown;
  try {
    response = await graphql(HISTORY_QUERY, { owner: repository.owner, repo: repository.repo, number });
  } catch (error) {
    // Older GHES schemas may lack the filtered connection or automatic events.
    // REST can confirm there were no retargets, but does not supply old/new refs.
    if (repository.host.toLowerCase() === "github.com" || !(error instanceof Error)
      || !/cannot query field|doesn't exist on type|itemtypes.*invalid value|invalid value for enum|unknown (?:argument|field|type)|does not exist in.*enum/i.test(error.message)) throw error;
    const events = await get(`/issues/${number}/timeline?per_page=100`) as Array<{ event?: string }>;
    if (!Array.isArray(events) || events.length >= 100 || events.some((entry) =>
      !entry?.event || entry.event === "base_ref_changed" || entry.event === "automatic_base_change_succeeded")) throw incomplete(number);
    return { windows: [] };
  }
  const current = (response as { repository?: { pullRequest?: {
    baseRefName?: string; headRefOid?: string;
    timelineItems?: { pageInfo?: { hasPreviousPage?: boolean }; nodes?: Array<{
      previousRefName?: string; currentRefName?: string; createdAt?: string;
    } | null> };
    headRewrites?: RewriteTimeline;
  } } })?.repository?.pullRequest;
  const timeline = current?.timelineItems;
  if (current?.baseRefName !== child.base?.ref || current?.headRefOid !== child.head?.sha
    || timeline?.pageInfo?.hasPreviousPage !== false || !Array.isArray(timeline.nodes)
    || timeline.nodes.length > HISTORY_LIMIT) throw incomplete(number);
  let branch = child.base?.ref;
  let until = Number.POSITIVE_INFINITY;
  const windows: BaseWindow[] = [];
  let last: { from: string; to: string; at: number } | undefined;
  for (const node of [...timeline.nodes].reverse()) {
    const at = time(node?.createdAt);
    if (last && last.from === node?.previousRefName && last.to === node.currentRefName && last.at === at) continue;
    if (!node?.previousRefName || !node.currentRefName || node.currentRefName !== branch || at < created || at > until || !Number.isFinite(at)) {
      throw incomplete(number);
    }
    // GitHub can record both the automatic change and its base ref change.
    last = { from: node.previousRefName, to: node.currentRefName, at };
    if (windows.length) windows[windows.length - 1]!.since = at;
    windows.push({ branch: node.previousRefName, since: created, until: at });
    branch = node.previousRefName;
    until = at;
  }
  return { windows, rewrites: windows.length ? readHeadRewrites(current?.headRewrites, created) : undefined };
}

async function readFormerParentRewrites(
  repository: ForgeRepository, parent: GithubStackPull, graphql: GithubStackGraphql,
): Promise<HeadRewrite[] | undefined> {
  const response = await graphql(PARENT_HISTORY_QUERY, { owner: repository.owner, repo: repository.repo, number: parent.number! });
  const current = (response as { repository?: { pullRequest?: {
    headRefName?: string; headRefOid?: string; state?: string; headRewrites?: RewriteTimeline;
  } } })?.repository?.pullRequest;
  if (!current || current.headRefName !== parent.head?.ref || current.headRefOid !== parent.head?.sha
    || current.state !== parent.state?.toUpperCase()) return undefined;
  return readHeadRewrites(current.headRewrites, time(parent.created_at));
}

/** GitHub supplies historical ref names, not parent identities. Bind a ref to
 * an overlapping same-repository PR and verify immutable commit ancestry
 * before calling it a dependency. An unresolved plausible parent holds the
 * merge without attaching that parent's identity to the child. */
export async function readGithubStackParents(input: {
  repository: ForgeRepository; number: number; child: GithubStackPull; get: Get; graphql: GithubStackGraphql;
}): Promise<{ parents: StackParent[]; incomplete: boolean; clearedFormerBase: boolean }> {
  const { repository, number, child, get, graphql } = input;
  const base = child.base?.ref;
  const trunk = child.base?.repo?.default_branch;
  if (!base || !trunk) throw incomplete(number);
  const history = await formerBases(repository, child, number, get, graphql);
  const active = base !== trunk ? [{
    branch: base, since: history.windows[0]?.until ?? time(child.created_at), until: Number.POSITIVE_INFINITY,
  }] : [];
  const windows = [...active, ...history.windows].filter(({ branch }) => branch !== trunk);
  const sources = new Set(windows.map(({ branch }) => branch));
  if (sources.size > BASE_LIMIT) throw incomplete(number);
  const parents = new Map<number, StackParent>();
  let unresolved = false;
  let clearedFormerBase = false;
  const repo = `${repository.owner}/${repository.repo}`.toLowerCase();
  const byBranch = new Map<string, GithubStackPull[]>();
  const candidatesFor = async (branch: string, ranges: readonly BaseWindow[]) => {
    let rows = byBranch.get(branch);
    if (!rows) {
      if (byBranch.size >= BASE_LIMIT) throw incomplete(number);
      const query = new URLSearchParams({ state: "all", head: `${repository.owner}:${branch}`, per_page: String(BRANCH_PR_LIMIT) });
      rows = await get(`/pulls?${query}`) as GithubStackPull[];
      if (!Array.isArray(rows) || rows.length >= BRANCH_PR_LIMIT) throw incomplete(number);
      byBranch.set(branch, rows);
    }
    return rows.filter((pr) => {
      if (!pr?.number || !Number.isSafeInteger(pr.number) || pr.number < 1 || pr.number === number
        || pr.head?.ref !== branch || pr.head.repo?.full_name?.toLowerCase() !== repo) return false;
      const opened = time(pr.created_at);
      const ended = time(pr.merged_at ?? (pr.state === "closed" ? pr.closed_at : undefined));
      return ranges.some((window) => window.branch === branch
        && !(opened > window.until || ended < window.since));
    });
  };
  let comparisons = 0;
  const readComparison = async (from: string, to: string, pageSize: number): Promise<CommitComparison | undefined> => {
    if (++comparisons > 2 * BASE_LIMIT) throw incomplete(number);
    try {
      return await get(`/compare/${from}...${encodeURIComponent(to)}?per_page=${pageSize}`) as CommitComparison;
    } catch (error) {
      if (!(error instanceof ForgeReadError) || error.code !== "not_found") throw error;
      return undefined;
    }
  };
  const compare = async (ancestor: string, descendant: string): Promise<boolean> =>
    (await readComparison(ancestor, descendant, 1))?.merge_base_commit?.sha === ancestor;
  // Former bases can converge on the same lower layers. Reuse comparisons
  // between immutable commits. A named trunk ref may move during the check.
  const comparedCommits = new Map<string, boolean>();
  const includesCommit = async (ancestor: string, descendant: string): Promise<boolean> => {
    if (ancestor === descendant) return true;
    const pair = `${ancestor}...${descendant}`;
    const cached = comparedCommits.get(pair);
    if (cached !== undefined) return cached;
    const included = await compare(ancestor, descendant);
    comparedCommits.set(pair, included);
    return included;
  };
  const head = child.head?.sha;
  const trunkHead = child.base?.sha;
  const comparedRanges = new Map<string, Set<string> | undefined>();
  const commitsOutsideTrunk = async (trunkHead: string, tip: string): Promise<Set<string> | undefined> => {
    if (!comparedRanges.has(tip)) {
      const page = await readComparison(trunkHead, tip, COMMIT_PAGE_LIMIT);
      const shas = Array.isArray(page?.commits) && page.commits.length <= COMMIT_PAGE_LIMIT
        ? page.commits.map((commit) => commit?.sha) : undefined;
      const commits = shas?.every(isSha) ? new Set(shas) : undefined;
      comparedRanges.set(tip, commits && commits.size === page?.ahead_by ? commits : undefined);
    }
    return comparedRanges.get(tip);
  };
  const formerBaseRelationship = async (branch: string, parent: GithubStackPull, parentHead: string): Promise<FormerBaseRelationship> => {
    if (base !== trunk || child.stack || !isSha(trunkHead) || !isSha(head)) return undefined;
    const lastRewrite = history.rewrites?.at(-1);
    const parentOpened = time(parent.created_at);
    // The PR must have tracked the parent ref throughout every relevant
    // base window, and the child must have been rewritten since using it.
    if (!lastRewrite || history.windows.some((window) => window.branch === branch
      && (parentOpened > window.since || lastRewrite.at < window.since))) return undefined;
    const changed = await commitsOutsideTrunk(trunkHead, head);
    if (!changed?.size) return undefined;
    // A current parent tip in the child's off-trunk range already establishes
    // the dependency. Historical comparisons could exhaust its budget first.
    if (changed.has(parentHead)) return "depends_on_parent";
    const rewrites = await readFormerParentRewrites(repository, parent, graphql);
    if (!rewrites) return undefined;
    // Each fast-forward keeps earlier commits reachable from the next tip.
    // A force push can drop them, so include every pre-push parent tip,
    // including pushes after retargeting. Child-only commits are immaterial.
    const parentTips = new Set([parentHead, ...rewrites.map(({ before }) => before)]);
    for (const tip of parentTips) {
      if (changed.has(tip)) return "depends_on_parent";
    }
    for (const tip of parentTips) {
      if (tip === trunkHead) continue;
      const parentRange = await commitsOutsideTrunk(trunkHead, tip);
      if (!parentRange) return undefined;
      if ([...parentRange].some((commit) => changed.has(commit))) return "depends_on_parent";
    }
    return "cleared";
  };
  const followMerge = async (intermediate: GithubStackPull, seen: Set<number>): Promise<void> => {
    const target = intermediate.base?.ref;
    if (target === trunk) return;
    const mergedAt = time(intermediate.merged_at);
    const commit = intermediate.merge_commit_sha ?? undefined;
    if (!target || !Number.isFinite(mergedAt) || !isSha(commit) || seen.size >= BASE_LIMIT) {
      unresolved = true;
      return;
    }
    const candidates = await candidatesFor(target, [{ branch: target, since: mergedAt, until: mergedAt }]);
    const lower = candidates.length === 1 ? candidates[0] : undefined;
    if (!lower) {
      if (!(await compare(commit, trunk))) unresolved = true;
      return;
    }
    const tip = lower.head?.sha;
    if (seen.has(lower.number!) || !Number.isFinite(time(lower.created_at)) || !isSha(tip) || !(await includesCommit(commit, tip))) {
      unresolved = true;
      return;
    }
    parents.set(lower.number!, { number: lower.number!, branch: target, merged: Boolean(lower.merged_at) });
    if (lower.merged_at) {
      seen.add(lower.number!);
      await followMerge(lower, seen);
    }
  };
  for (const branch of sources) {
    const candidates = await candidatesFor(branch, windows);
    if (candidates.length > 1) {
      // Two overlapping PRs can use the same branch, even at the same SHA.
      if (branch === base || candidates.some((candidate) => !candidate.merged_at || candidate.base?.ref !== trunk)) unresolved = true;
      continue;
    }
    const parent = candidates[0];
    if (!parent) continue;
    const merged = Boolean(parent.merged_at);
    if (merged && branch !== base) {
      await followMerge(parent, new Set([parent.number!]));
      continue;
    }
    const ancestor = parent.head?.sha;
    const descendant = branch === base ? child.base?.sha : child.head?.sha;
    if (!isSha(ancestor) || !isSha(descendant) || !Number.isFinite(time(parent.created_at))) {
      unresolved = true;
      continue;
    }
    const historical = branch === base ? undefined : await formerBaseRelationship(branch, parent, ancestor);
    if (historical === "cleared") {
      clearedFormerBase = true;
      continue;
    }
    if (historical !== "depends_on_parent" && !(await includesCommit(ancestor, descendant))) {
      unresolved = true;
      continue;
    }
    parents.set(parent.number!, { number: parent.number!, branch, merged });
  }
  return { parents: [...parents.values()], incomplete: unresolved, clearedFormerBase };
}

export function githubStackBlock(
  number: number, base: string, evidence: Awaited<ReturnType<typeof readGithubStackParents>>,
): ForgeReadError | undefined {
  const parent = evidence.parents.find((parent) => parent.branch === base || !parent.merged);
  if (parent) {
    return new ForgeReadError("stack_parent_open", `Pull request #${number} depends on #${parent.number} (${parent.branch}). Wait for lower layers to merge and target trunk before merging.`);
  }
  return evidence.incomplete ? incomplete(number) : undefined;
}
