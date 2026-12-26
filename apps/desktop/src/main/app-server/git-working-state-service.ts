import { DelimitedTextReader } from "../delimited-text-reader.js";
import path from "node:path";
import { readFile, realpath, stat } from "node:fs/promises";
import { IterableMapper } from "@shutterstock/p-map-iterable";
import type {
  AppServerThreadActivityDetail,
  ThreadGitWorkingState,
} from "@pwragent/shared/contracts/normalized-app-server";
import type {
  EditGroupCommitInput,
  EditGroupCommitState,
  WorktreeUnpublishedCommit,
  WorktreeUnpublishedCommitFile,
  WorktreeOtherChangeEntry,
  WorktreeOtherChangeStatus,
} from "@pwragent/shared/contracts/navigation";
import { readStatusWithoutNestedWorktrees } from "@pwragent/shared/nested-worktree-pathspec";
import { GitReadCache, type GitReadRequest } from "../git-info/read-cache";
import { getForgeHostRegistry } from "../pr-status/forge-host-registry";
import { forgeRepositoryName, repositoryKey } from "../pr-status/forge-repository-names";
import {
  parseForgeRemote,
  parseGitFetchRemotes,
  readGitHubFetchRemotes,
  readSshHost,
  type GitHubRepoRef,
  type GitRemote,
} from "../pr-status/git-remote";
import type { GitHubRepositoryParentLookup } from "../pr-status/github-repository-parent";
import type { OpenPrBaseHint } from "../../shared/pull-request-publication";
import { streamGitCommand, runGitCommand } from "./git-executable";

function normalizeAbsolutePath(value: string): string {
  return path.resolve(value).replace(/\\/g, "/");
}

/** Bounded concurrency for the per-group `git log`/`rev-list` commit probes. */
const EDIT_COMMIT_RESOLVE_CONCURRENCY = 4;
const DEFAULT_OTHER_CHANGES_MAX_FILES = 50;
const HARD_OTHER_CHANGES_MAX_FILES = 100;
const OTHER_CHANGES_MAX_FILES_PER_TOP_LEVEL = 20;
const DEFAULT_OTHER_CHANGE_DIFF_MAX_BYTES = 200_000;
const HARD_OTHER_CHANGE_DIFF_MAX_BYTES = 500_000;
const DEFAULT_UNPUBLISHED_COMMITS_MAX = 20;
const HARD_UNPUBLISHED_COMMITS_MAX = 50;
const DEFAULT_UNPUBLISHED_COMMIT_FILES_MAX = 50;
const HARD_UNPUBLISHED_COMMIT_FILES_MAX = 100;
const UNPUBLISHED_COMMIT_SUMMARY_CONCURRENCY = 4;
const UNTRACKED_DIRECTORY_EXPANSION_MAX_BYTES = 128_000;
const UNTRACKED_DIRECTORY_EXPANSION_TIMEOUT_MS = 1_500;
const MAX_BASE_BRANCH_CANDIDATES = 24;
const MAX_PR_BASE_DRIFTS = 64;
const PR_BASE_DRIFT_CONCURRENCY = 4;
const PR_BASE_DRIFT_MISS_TTL_MS = 10_000;

type GitCommandRunner = (
  cwd: string,
  args: string[],
  env?: NodeJS.ProcessEnv,
  input?: string,
) => Promise<string>;
type UntrackedPathFilter = (repoPath: string) => boolean;

type AcceptedPushedCommitOptions = {
  acceptedPushedCommitShas?: string[];
};

type WorktreeWorkingStateProbeOptions = AcceptedPushedCommitOptions & {
  openPrBaseHints?: OpenPrBaseHint[];
  prBaseDriftMemo?: PrBaseDriftMemo;
};

type BranchDiffStat = { files: number; additions: number; deletions: number };

type CommitPairEntry<T> = { value: T } | { pending: Promise<T | undefined> };

/**
 * A comparison is immutable once it succeeds, but a missing object or
 * failed Git process is local to the checkout that attempted it. Join an
 * in-flight read first. On a miss each waiter may try its own checkout once.
 */
class CommitPairMemo<T> {
  private readonly entries = new Map<string, CommitPairEntry<T>>();

  constructor(private readonly maxEntries = 512) {}

  async read(key: string, probe: () => Promise<T | undefined>): Promise<T | undefined> {
    const existing = this.entries.get(key);
    if (existing) {
      this.remember(key, existing);
      if ("value" in existing) return existing.value;
      const shared = await existing.pending;
      if (shared !== undefined) return shared;
      // Another retry may have succeeded while this particular probe failed.
      const winner = this.entries.get(key);
      if (winner && "value" in winner) return winner.value;
    }

    // Multiple waiters can retry the same failed read. Register the retry
    // for new arrivals, and let any success win over an overlapping miss.
    const pending = probe().catch(() => undefined);
    const entry = { pending };
    this.remember(key, entry);
    const result = await pending;
    if (result !== undefined) {
      this.remember(key, { value: result });
      return result;
    }
    const current = this.entries.get(key);
    if (current === entry) this.entries.delete(key);
    return current && "value" in current ? current.value : undefined;
  }

  private remember(key: string, entry: CommitPairEntry<T>): void {
    this.entries.delete(key);
    this.entries.set(key, entry);
    if (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
  }
}

export class BranchDiffMemo extends CommitPairMemo<BranchDiffStat> {}

type PrBaseDrift = { baseSha: string; headSha: string; behind: number; ahead: number };

export class PrBaseDriftMemo {
  private readonly shared: CommitPairMemo<PrBaseDrift>;
  private readonly local: GitReadCache<PrBaseDrift | undefined>;

  constructor(maxEntries = 512) {
    this.shared = new CommitPairMemo(maxEntries);
    this.local = new GitReadCache({
      ttlMs: PR_BASE_DRIFT_MISS_TTL_MS,
      groupBy: worktreeCacheGroup,
      maxEntries,
    });
  }

  read(
    worktreePath: string,
    baseSha: string,
    headSha: string,
    probe: () => Promise<PrBaseDrift | undefined>,
  ): Promise<PrBaseDrift | undefined> {
    const key = `${baseSha}:${headSha}`;
    // Check shared successes before the checkout's short-lived misses.
    return this.shared.read(key, () => this.local.read(`${worktreePath}\0${key}`, () =>
      probe().catch(() => undefined)));
  }

  clearMisses(worktreePath: string): void {
    this.local.invalidateGroup(worktreePath);
  }
}

type WorktreeBaseState = Pick<
  ThreadGitWorkingState,
  | "baseBranch"
  | "baseRepository"
  | "baseCommit"
  | "baseTipCommit"
  | "baseBehindCommitCount"
  | "baseAheadCommitCount"
  | "isBehindBase"
  | "upstreamBranch"
  | "upstreamBehindCommitCount"
>;

type ResolvedWorktreeBaseState = {
  ref: string;
  baseBranch: string;
  baseRepository?: string;
  baseCommit: string;
  baseTipCommit: string;
  baseBehindCommitCount: number;
  baseAheadCommitCount: number;
  isBehindBase: boolean;
  sourceRank: number;
  isShadowedByRemote: boolean;
  remotePriority: number;
};

type BaseBranchCandidate = {
  ref: string;
  label: string;
  baseRepository?: string;
  parsed?: ParsedBranchRef;
  sourceRank: number;
  baseTipCommit?: string;
  baseBehindCommitCount?: number;
  baseAheadCommitCount?: number;
};

type BaseBranchRefState = {
  ref: string;
  baseTipCommit: string;
  baseBehindCommitCount?: number;
  baseAheadCommitCount?: number;
  symref?: string;
  upstream?: string;
};

type ParsedBranchRef =
  | { kind: "local"; branch: string }
  | { kind: "remote"; remote: string; branch: string };

type RemoteMatcher = {
  remotes: GitRemote[];
  remoteNames: ReadonlySet<string>;
  hasSlashRemote: boolean;
  repoByRemoteName: Map<string, GitHubRepoRef>;
};

function buildAcceptedPushedCommitSet(
  commitShas: string[] | undefined,
): Set<string> {
  return new Set(
    (commitShas ?? [])
      .map((sha) => sha.trim().toLowerCase())
      .filter((sha) => /^[0-9a-f]{40}$/.test(sha)),
  );
}

function normalizeOpenPrBaseHints(
  hints: readonly OpenPrBaseHint[] | undefined,
): OpenPrBaseHint[] {
  if (!hints?.length) {
    return [];
  }
  const byKey = new Map<string, OpenPrBaseHint>();
  for (const hint of hints) {
    const headRefName = hint.headRefName.trim();
    const baseRefName = hint.baseRefName.trim();
    const repoKey = hint.repositoryKey.trim().toLowerCase();
    const baseSha = hint.baseSha?.trim().toLowerCase();
    const headSha = hint.headSha?.trim().toLowerCase();
    if (!headRefName || !baseRefName || !repoKey) {
      continue;
    }
    const key = `${repoKey}\0${headRefName}\0${baseRefName}\0${baseSha ?? ""}\0${headSha ?? ""}`;
    if (!byKey.has(key)) {
      byKey.set(key, {
        headRefName,
        baseRefName,
        repositoryKey: repoKey,
        ...(baseSha ? { baseSha } : {}),
        ...(headSha ? { headSha } : {}),
      });
    }
  }
  return [...byKey.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([, hint]) => hint);
}

function worktreeCacheGroup(key: string): string {
  const separator = key.indexOf("\0");
  return separator < 0 ? key : key.slice(0, separator);
}

function buildWorkingStateCacheKey(
  worktreePath: string,
  acceptedPushedCommitShas: string[] | undefined,
  openPrBaseHints: readonly OpenPrBaseHint[] | undefined,
): string {
  const accepted = [...buildAcceptedPushedCommitSet(acceptedPushedCommitShas)]
    .sort()
    .join(",");
  const prHints = normalizeOpenPrBaseHints(openPrBaseHints)
    .map((hint) => `${hint.repositoryKey}\x1f${hint.headRefName}\x1f${hint.baseRefName}\x1f${hint.baseSha ?? ""}\x1f${hint.headSha ?? ""}`)
    .join("\x1e");
  if (!accepted && !prHints) {
    return worktreePath;
  }
  return `${worktreePath}\0${accepted}\0${prHints}`;
}

/**
 * `git status --porcelain=v1 -z` that does not report a linked worktree of
 * the same repository nested inside this checkout (`.claude/worktrees/…`) as
 * an untracked change. It is another checkout, not content of this one.
 */
function readWorktreeStatus(
  cwd: string,
  runGitNoLocks: (args: string[]) => Promise<string>,
): Promise<string> {
  return readStatusWithoutNestedWorktrees({
    cwd,
    git: runGitNoLocks,
    statusArgs: ["status", "--porcelain=v1", "-z", "--untracked-files=normal"],
    realpath: (value) => realpath(value),
  });
}

function buildRevisionExclusionInput(
  commitShas: Iterable<string>,
): string | undefined {
  const exclusions = [...commitShas].sort().map((sha) => `^${sha}`);
  return exclusions.length > 0 ? `${exclusions.join("\n")}\n` : undefined;
}

async function defaultRunGit(
  cwd: string,
  args: string[],
  env?: NodeJS.ProcessEnv,
  input?: string,
): Promise<string> {
  return (await runGitCommand(cwd, args, { env, input, purpose: "working-state" })).stdout;
}

function parseNumstat(output: string): {
  files: number;
  additions: number;
  deletions: number;
} {
  let files = 0;
  let additions = 0;
  let deletions = 0;
  for (const line of output.split("\n")) {
    const match = line.match(/^(\d+|-)\t(\d+|-)\t/);
    if (!match) {
      continue;
    }
    files += 1;
    if (match[1] !== "-") {
      additions += Number(match[1]);
    }
    if (match[2] !== "-") {
      deletions += Number(match[2]);
    }
  }
  return { files, additions, deletions };
}

/**
 * The diff a pull request from `head` against `baseCommit` shows. Diffs the
 * resolved head commit, not `HEAD`, so a commit landing mid-probe cannot pair
 * one head's diff with another's key.
 */
async function readBranchDiff(
  runGitNoLocks: (args: string[]) => Promise<string>,
  baseCommit: string,
  headCommit: string,
  memo: BranchDiffMemo | undefined,
): Promise<BranchDiffStat | undefined> {
  const key = `${baseCommit}..${headCommit}`;
  // --numstat, not --shortstat: Git translates the shortstat sentence.
  // Renames on and textconv off whatever the user's config says, as a
  // forge counts a PR's lines.
  const probe = () => runGitNoLocks([
    "diff",
    "--numstat",
    "--find-renames",
    "--no-textconv",
    "--no-ext-diff",
    baseCommit,
    headCommit,
  ]).then(parseNumstat);
  return memo ? memo.read(key, probe) : probe().catch(() => undefined);
}

function parseGitCount(value: string | undefined): number {
  const parsed = Number.parseInt(value?.trim() ?? "", 10);
  return Number.isFinite(parsed) ? parsed : 0;
}

function parseGitLines(output: string | undefined): string[] {
  return (output ?? "")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

function parseBaseBranchRefStates(output: string | undefined): BaseBranchRefState[] {
  return parseGitLines(output).flatMap((line) => {
    const [rawRef, baseTipCommit, rawAheadBehind, rawSymref, rawUpstream] = line.split("\0");
    const ref = rawRef?.trim();
    if (!ref) {
      return [];
    }
    const [rawAhead, rawBehind] = (rawAheadBehind ?? "").trim().split(/\s+/);
    const ahead = Number.parseInt(rawAhead ?? "", 10);
    const behind = Number.parseInt(rawBehind ?? "", 10);
    const symref = rawSymref?.trim();
    return [{
      ref,
      baseTipCommit: baseTipCommit?.trim() ?? "",
      // `ahead-behind:HEAD` describes the candidate ref. A commit ahead of
      // HEAD is one HEAD is behind, and vice versa.
      ...(Number.isFinite(ahead) && Number.isFinite(behind)
        ? {
            baseBehindCommitCount: ahead,
            baseAheadCommitCount: behind,
          }
        : {}),
      ...(symref ? { symref } : {}),
      ...(rawUpstream ? { upstream: rawUpstream } : {}),
    }];
  });
}

function normalizeBaseBranchLabel(refName: string): string {
  return refName
    .trim()
    .replace(/^refs\/heads\//, "")
    .replace(/^refs\/remotes\//, "");
}

function normalizeParsedRepo(repo: GitHubRepoRef | undefined): GitHubRepoRef | undefined {
  if (!repo) {
    return undefined;
  }
  return repo.host === "ssh.github.com" ? { ...repo, host: "github.com" } : repo;
}

function buildRemoteMatcher(remotesOutput: string): RemoteMatcher {
  const remotes = parseGitFetchRemotes(remotesOutput);
  const remoteNames = new Set<string>();
  for (const { name } of remotes) {
    remoteNames.add(name);
  }
  for (const line of parseGitLines(remotesOutput)) {
    if (!line.includes("\t")) {
      remoteNames.add(line);
    }
  }
  const hasSlashRemote = [...remoteNames].some((name) => name.includes("/"));
  const repoByRemoteName = new Map<string, GitHubRepoRef>();
  for (const { name, repo } of readGitHubFetchRemotes(remotes)) {
    if (!repoByRemoteName.has(name)) {
      repoByRemoteName.set(name, repo);
    }
  }
  const forgeHostRegistry = getForgeHostRegistry();
  for (const { name, url } of remotes) {
    if (repoByRemoteName.has(name) || !url) {
      continue;
    }
    const parsed = normalizeParsedRepo(parseForgeRemote(url));
    if (!parsed) {
      continue;
    }
    // Never emit an unexpanded SSH config alias (e.g. `github-work` on a cold
    // SSH cache or a non-GitHub SSH alias) as a canonical forge repository.
    if (readSshHost(url) && !forgeHostRegistry.resolveHostKind(parsed.host)) {
      continue;
    }
    repoByRemoteName.set(name, parsed);
  }
  return { remotes, remoteNames, hasSlashRemote, repoByRemoteName };
}

function parseBranchRef(refName: string, matcher: RemoteMatcher): ParsedBranchRef | undefined {
  const trimmed = refName.trim();
  if (trimmed.startsWith("refs/heads/")) {
    const branch = trimmed.slice("refs/heads/".length);
    return branch ? { kind: "local", branch } : undefined;
  }
  if (trimmed.startsWith("refs/remotes/")) {
    const rest = trimmed.slice("refs/remotes/".length);
    if (!rest) {
      return undefined;
    }
    let slash = rest.indexOf("/");
    if (matcher.hasSlashRemote) {
      // Prefer the longest configured remote. Check only prefixes of this
      // ref, independent of the number of other remotes in the checkout.
      for (let end = rest.lastIndexOf("/"); end > slash; end = rest.lastIndexOf("/", end - 1)) {
        if (matcher.remoteNames.has(rest.slice(0, end))) {
          slash = end;
          break;
        }
      }
    }
    if (slash <= 0 || slash === rest.length - 1) {
      return undefined;
    }
    return {
      kind: "remote",
      remote: rest.slice(0, slash),
      branch: rest.slice(slash + 1),
    };
  }
  return undefined;
}

function isConventionalDefaultBranch(branch: string): boolean {
  return /^(main|master|develop|development|trunk)$/.test(branch);
}

// A prefix makes a branch a possible comparison target for other work.
// It cannot tell us whether this checkout itself has a base.
function isLikelyBaseBranchName(branch: string): boolean {
  return (
    isConventionalDefaultBranch(branch) ||
    /^(release|releases|stable|support|maintenance)\//.test(branch)
  );
}

function formatBaseBranchLabel(refName: string, parsed: ParsedBranchRef | undefined): string {
  if (!parsed) {
    return normalizeBaseBranchLabel(refName);
  }
  if (parsed.kind === "local" || parsed.remote === "origin") {
    return parsed.branch;
  }
  return `${parsed.remote}/${parsed.branch}`;
}

function isCurrentBranchRef(
  refName: string,
  currentBranch: string | undefined,
  matcher: RemoteMatcher,
): boolean {
  if (!currentBranch) {
    return false;
  }
  const parsed = parseBranchRef(refName, matcher);
  if (parsed) {
    return parsed.branch === currentBranch;
  }
  return normalizeBaseBranchLabel(refName) === currentBranch;
}

function resolveBaseRepositoryKey(
  parsed: ParsedBranchRef | undefined,
  matcher: RemoteMatcher,
): string | undefined {
  if (parsed?.kind !== "remote") {
    return undefined;
  }
  const repo = matcher.repoByRemoteName.get(parsed.remote);
  return repo ? repositoryKey(forgeRepositoryName(repo)) : undefined;
}

function addBaseBranchCandidate(
  candidates: BaseBranchCandidate[],
  seenRefs: Set<string>,
  ref: string | undefined,
  sourceRank: number,
  refStates: ReadonlyMap<string, BaseBranchRefState>,
  matcher: RemoteMatcher,
  currentBranch?: string,
): boolean {
  const refName = ref?.trim() ?? "";
  if (!refName) {
    return false;
  }
  const refState = refStates.get(refName)
    ?? refStates.get(`refs/${refName}`)
    ?? refStates.get(`refs/heads/${refName}`)
    ?? refStates.get(`refs/remotes/${refName}`);
  const canonicalRef = refState?.ref ?? refName;
  const parsed = parseBranchRef(canonicalRef, matcher);
  if (parsed?.branch === "HEAD") return false;
  if (currentBranch && parsed?.branch === currentBranch) {
    // A same-name branch on another fork can be the explicitly configured
    // base. Only discard the local branch and its own tracking ref.
    if (parsed.kind === "local") return false;
    const upstream = refStates.get(`refs/heads/${currentBranch}`)?.upstream;
    if (canonicalRef === upstream) return false;
    // Without tracking metadata, only infer self-comparison for an
    // identical origin tip. A different tip is a meaningful explicit base.
    if (!upstream && parsed.remote === "origin"
      && refState?.baseAheadCommitCount === 0 && refState.baseBehindCommitCount === 0) {
      return false;
    }
  }
  const label = formatBaseBranchLabel(canonicalRef, parsed);
  if (!label || label === "HEAD" || seenRefs.has(canonicalRef)) {
    return false;
  }
  seenRefs.add(canonicalRef);
  const baseRepository = resolveBaseRepositoryKey(parsed, matcher);
  candidates.push({
    ref: canonicalRef,
    label,
    ...(baseRepository ? { baseRepository } : {}),
    ...(parsed ? { parsed } : {}),
    sourceRank,
    ...(refState?.baseTipCommit
      ? { baseTipCommit: refState.baseTipCommit }
      : {}),
    ...(refState?.baseBehindCommitCount === undefined
      ? {}
      : { baseBehindCommitCount: refState.baseBehindCommitCount }),
    ...(refState?.baseAheadCommitCount === undefined
      ? {}
      : { baseAheadCommitCount: refState.baseAheadCommitCount }),
  });
  return true;
}

function compareBaseStates(
  left: ResolvedWorktreeBaseState,
  right: ResolvedWorktreeBaseState,
): number {
  if (left.sourceRank !== right.sourceRank) {
    return left.sourceRank - right.sourceRank;
  }
  if (left.baseAheadCommitCount !== right.baseAheadCommitCount) {
    return left.baseAheadCommitCount - right.baseAheadCommitCount;
  }
  if (left.isShadowedByRemote !== right.isShadowedByRemote) {
    return left.isShadowedByRemote ? 1 : -1;
  }
  if (left.baseBehindCommitCount !== right.baseBehindCommitCount) {
    return left.baseBehindCommitCount - right.baseBehindCommitCount;
  }
  if (left.remotePriority !== right.remotePriority) {
    return left.remotePriority - right.remotePriority;
  }
  return left.ref.localeCompare(right.ref);
}

// Match a hint against both the configured name and any rename the forge
// has already reported. Build this index only for a checkout with hints.
function indexRemotesByRepository(matcher: RemoteMatcher): Map<string, string[]> {
  const byRepository = new Map<string, string[]>();
  for (const [name, repo] of matcher.repoByRemoteName) {
    const keys = new Set([repositoryKey(repo), repositoryKey(forgeRepositoryName(repo))]);
    for (const key of keys) {
      const names = byRepository.get(key) ?? [];
      names.push(name);
      byRepository.set(key, names);
    }
  }
  return byRepository;
}

async function resolveWorktreeBaseState(
  runGitNoLocks: (args: string[]) => Promise<string>,
  remotes: Promise<string | undefined>,
  resolveRepositoryParent?: GitHubRepositoryParentLookup,
  openPrBaseHints?: readonly OpenPrBaseHint[],
  onHeadCommit?: (headCommit: string) => void,
): Promise<WorktreeBaseState | undefined> {
  const headCommit = (
    await runGitNoLocks(["rev-parse", "--verify", "HEAD^{commit}"]).catch(
      () => "",
    )
  ).trim();
  if (!headCommit) {
    return undefined;
  }
  onHeadCommit?.(headCommit);

  const rawCurrentBranch = (
    await runGitNoLocks(["rev-parse", "--abbrev-ref", "HEAD"]).catch(() => "")
  ).trim();
  const currentBranch = rawCurrentBranch && rawCurrentBranch !== "HEAD"
    ? rawCurrentBranch
    : undefined;
  if (currentBranch && isConventionalDefaultBranch(currentBranch)) {
    return undefined;
  }

  const [configuredBase, remoteHeadRaw, refsOutput, remotesOutput] = await Promise.all([
    currentBranch
      ? runGitNoLocks([
          "config",
          "--get",
          `branch.${currentBranch}.vscode-merge-base`,
        ]).catch(() => "")
      : Promise.resolve(""),
    runGitNoLocks(["symbolic-ref", "refs/remotes/origin/HEAD"]).catch(
      () => "",
    ),
    runGitNoLocks([
      "for-each-ref",
      "refs/heads",
      "refs/remotes",
      "--sort=-committerdate",
      // Keep the ranking, merge-base and diff on the same commits even
      // when a reset or fetch moves a ref between Git processes.
      `--format=%(refname)%00%(objectname)%00%(ahead-behind:${headCommit})%00%(symref)%00%(upstream)`,
    ]).catch(() =>
      runGitNoLocks([
        "for-each-ref",
        "refs/heads",
        "refs/remotes",
        "--sort=-committerdate",
        "--format=%(refname)%00%(objectname)%00%00%(symref)%00%(upstream)",
      ]).catch(() => ""),
    ),
    remotes,
  ]);

  const remoteHead = remoteHeadRaw.trim();
  const matcher = buildRemoteMatcher(remotesOutput ?? "");
  const refStates = parseBaseBranchRefStates(refsOutput);
  const refStateByRef = new Map(refStates.map((state) => [state.ref, state]));
  const remoteHeadTargets = new Set<string>();
  if (remoteHead) {
    remoteHeadTargets.add(remoteHead);
  }
  for (const refState of refStates) {
    const parsed = parseBranchRef(refState.ref, matcher);
    if (parsed?.kind === "remote" && parsed.branch === "HEAD" && refState.symref) {
      remoteHeadTargets.add(refState.symref);
    }
  }
  // A non-standard default branch (such as `next` advertised via remote HEAD)
  // is itself a base branch, not a feature branch behind a release branch.
  if (
    currentBranch
    && [...remoteHeadTargets].some((target) => isCurrentBranchRef(target, currentBranch, matcher))
  ) {
    return undefined;
  }

  const candidates: BaseBranchCandidate[] = [];
  const seenRefs = new Set<string>();
  addBaseBranchCandidate(candidates, seenRefs, configuredBase, 0, refStateByRef, matcher, currentBranch);

  if (currentBranch && openPrBaseHints?.length) {
    let remotesByRepository: Map<string, string[]> | undefined;
    for (const hint of normalizeOpenPrBaseHints(openPrBaseHints)) {
      if (hint.headRefName !== currentBranch || hint.baseRefName === currentBranch) {
        continue;
      }
      remotesByRepository ??= indexRemotesByRepository(matcher);
      const matchingRemotes = remotesByRepository.get(hint.repositoryKey);
      if (!matchingRemotes) continue;
      let matchedRemoteRef = false;
      for (const remoteName of matchingRemotes) {
        const remoteRef = `refs/remotes/${remoteName}/${hint.baseRefName}`;
        if (refStateByRef.has(remoteRef)) {
          addBaseBranchCandidate(candidates, seenRefs, remoteRef, 5, refStateByRef, matcher);
          matchedRemoteRef = true;
        }
      }
      // Only fall back to a local branch for a non-conventional (stacked) PR
      // base whose remote ref has not been fetched. Falling back for `main`
      // when `upstream/main` is unfetched would promote stale local `main`
      // (which usually tracks `origin/main`) ahead of `origin/main`.
      if (!matchedRemoteRef && !isLikelyBaseBranchName(hint.baseRefName)) {
        const localRef = `refs/heads/${hint.baseRefName}`;
        if (refStateByRef.has(localRef)) {
          addBaseBranchCandidate(candidates, seenRefs, localRef, 6, refStateByRef, matcher);
        }
      }
    }
  }

  for (const target of remoteHeadTargets) {
    if (!isCurrentBranchRef(target, currentBranch, matcher)) {
      addBaseBranchCandidate(candidates, seenRefs, target, 10, refStateByRef, matcher);
    }
  }

  let legacySubprocessCandidates = candidates.filter(
    (entry) => entry.baseBehindCommitCount === undefined || entry.baseAheadCommitCount === undefined,
  ).length;
  for (const refState of refStates) {
    const parsed = parseBranchRef(refState.ref, matcher);
    if (
      !parsed
      || parsed.branch === "HEAD"
      || isCurrentBranchRef(refState.ref, currentBranch, matcher)
      || !isLikelyBaseBranchName(parsed.branch)
    ) {
      continue;
    }
    const needsSubprocess =
      refState.baseBehindCommitCount === undefined
      || refState.baseAheadCommitCount === undefined;
    if (needsSubprocess && legacySubprocessCandidates >= MAX_BASE_BRANCH_CANDIDATES) {
      continue;
    }
    if (addBaseBranchCandidate(candidates, seenRefs, refState.ref, 10, refStateByRef, matcher) && needsSubprocess) {
      legacySubprocessCandidates += 1;
    }
  }

  const evaluated: Array<{
    candidate: BaseBranchCandidate;
    baseCommit: string;
    baseTipCommit: string;
    baseBehindCommitCount: number;
    baseAheadCommitCount: number;
  }> = [];
  for (const candidate of candidates) {
    const baseTipCommit = candidate.baseTipCommit ?? (
      await runGitNoLocks([
        "rev-parse",
        "--verify",
        `${candidate.ref}^{commit}`,
      ]).catch(() => "")
    ).trim();
    if (!baseTipCommit) {
      continue;
    }

    let baseBehindCommitCount = candidate.baseBehindCommitCount;
    let baseAheadCommitCount = candidate.baseAheadCommitCount;
    let baseCommit = "";
    if (
      baseBehindCommitCount === undefined
      || baseAheadCommitCount === undefined
    ) {
      // Compatibility for Git versions without the `ahead-behind` ref atom,
      // and for a configured base that is not a branch ref. Current Git
      // versions keep candidate evaluation in the single for-each-ref walk.
      baseCommit = (
        await runGitNoLocks(["merge-base", headCommit, baseTipCommit]).catch(() => "")
      ).trim();
      if (!baseCommit) {
        continue;
      }
      const [baseBehindOutput, baseAheadOutput] = await Promise.all([
        runGitNoLocks([
          "rev-list",
          "--count",
          `${baseCommit}..${baseTipCommit}`,
        ]).catch(() => ""),
        runGitNoLocks(["rev-list", "--count", `${baseCommit}..${headCommit}`]).catch(
          () => "",
        ),
      ]);
      baseBehindCommitCount = parseGitCount(baseBehindOutput);
      baseAheadCommitCount = parseGitCount(baseAheadOutput);
    }
    evaluated.push({
      candidate,
      baseCommit,
      baseTipCommit,
      baseBehindCommitCount,
      baseAheadCommitCount,
    });
  }

  // A stale local branch (e.g. `refs/heads/main` still at the branch point)
  // must not beat its remote tracking ref (`refs/remotes/origin/main`) when
  // the remote ref has the same or smaller ahead distance from HEAD.
  const minRemoteAheadByRankAndBranch = new Map<string, number>();
  for (const entry of evaluated) {
    const parsed = entry.candidate.parsed;
    if (parsed?.kind !== "remote") {
      continue;
    }
    const key = `${entry.candidate.sourceRank}\0${parsed.branch}`;
    const existing = minRemoteAheadByRankAndBranch.get(key);
    if (existing === undefined || entry.baseAheadCommitCount < existing) {
      minRemoteAheadByRankAndBranch.set(key, entry.baseAheadCommitCount);
    }
  }

  let best: ResolvedWorktreeBaseState | undefined;
  const ranked: ResolvedWorktreeBaseState[] = [];
  for (const entry of evaluated) {
    const { candidate } = entry;
    const parsed = candidate.parsed;
    const isShadowedByRemote = candidate.sourceRank > 0
      && parsed?.kind === "local"
      && (minRemoteAheadByRankAndBranch.get(`${candidate.sourceRank}\0${parsed.branch}`) ?? Infinity)
        <= entry.baseAheadCommitCount;
    const remotePriority =
      candidate.ref === remoteHead || (parsed?.kind === "remote" && parsed.remote === "origin")
        ? 0
        : parsed?.kind === "remote" && remoteHeadTargets.has(candidate.ref)
          ? 1
          : parsed?.kind === "remote"
            ? 2
            : 3;
    const state: ResolvedWorktreeBaseState = {
      ref: candidate.ref,
      baseBranch: candidate.label,
      ...(candidate.baseRepository ? { baseRepository: candidate.baseRepository } : {}),
      baseCommit: entry.baseCommit,
      baseTipCommit: entry.baseTipCommit,
      baseBehindCommitCount: entry.baseBehindCommitCount,
      baseAheadCommitCount: entry.baseAheadCommitCount,
      isBehindBase: entry.baseBehindCommitCount > 0,
      sourceRank: candidate.sourceRank,
      isShadowedByRemote,
      remotePriority,
    };

    if (!best || compareBaseStates(state, best) < 0) {
      best = state;
    }
    ranked.push(state);
  }

  if (!best) {
    return undefined;
  }
  if (!best.baseCommit) {
    // The ahead/behind atom gives every candidate's ranking in one Git
    // process. Resolve the merge-base for the winner first without sorting;
    // only fall back through remaining ranked candidates if the winner is
    // disconnected from HEAD.
    const winnerBaseCommit = (
      await runGitNoLocks(["merge-base", headCommit, best.baseTipCommit]).catch(() => "")
    ).trim();
    if (winnerBaseCommit) {
      best = { ...best, baseCommit: winnerBaseCommit };
    } else {
      ranked.sort(compareBaseStates);
      let attempts = 0;
      for (const candidate of ranked) {
        if (candidate.ref === best.ref) {
          continue;
        }
        if (attempts >= MAX_BASE_BRANCH_CANDIDATES) {
          break;
        }
        attempts += 1;
        const baseCommit = (
          await runGitNoLocks(["merge-base", headCommit, candidate.baseTipCommit]).catch(
            () => "",
          )
        ).trim();
        if (baseCommit) {
          best = { ...candidate, baseCommit };
          break;
        }
      }
      if (!best.baseCommit) {
        return undefined;
      }
    }
  }
  const {
    ref: baseRef,
    sourceRank: _sourceRank,
    isShadowedByRemote: _isShadowedByRemote,
    remotePriority: _remotePriority,
    ...state
  } = best;
  const upstream = resolveUpstreamDrift(refStateByRef, baseRef, matcher, resolveRepositoryParent);
  return upstream ? { ...state, ...upstream } : state;
}

/** Conventional remote name used when the parent cannot be mapped. */
const UPSTREAM_REMOTE = "upstream";

/** Reuse the ref walk's counts and any forge observation already available. */
function resolveUpstreamDrift(
  refStates: ReadonlyMap<string, BaseBranchRefState>,
  baseRef: string,
  matcher: RemoteMatcher,
  resolveRepositoryParent?: GitHubRepositoryParentLookup,
): Pick<WorktreeBaseState, "upstreamBranch" | "upstreamBehindCommitCount"> | undefined {
  const parsed = parseBranchRef(baseRef, matcher);
  const baseRemote = parsed?.kind === "remote" ? parsed.remote : undefined;
  const branch = parsed ? parsed.branch : normalizeBaseBranchLabel(baseRef);
  const githubRemotes = resolveRepositoryParent && matcher.remotes.length > 1
    ? readGitHubFetchRemotes(matcher.remotes)
    : [];
  const upstreamRemote = resolveRepositoryParent && githubRemotes.length > 1
    ? readForkParentRemote(githubRemotes, resolveRepositoryParent, baseRemote ?? "origin", branch, refStates)
    : undefined;
  if (
    !upstreamRemote
    && baseRemote
    && baseRemote !== "origin"
    && resolveRepositoryParent
    && isKnownForkParentRemote(githubRemotes, resolveRepositoryParent, baseRemote)
  ) {
    return undefined;
  }
  const upstreamBranch = `${upstreamRemote ?? UPSTREAM_REMOTE}/${branch}`;
  const upstreamRef = `refs/remotes/${upstreamBranch}`;
  if (baseRef === upstreamRef) return undefined;
  const behind = refStates.get(upstreamRef)?.baseBehindCommitCount;
  return behind === undefined ? undefined : { upstreamBranch, upstreamBehindCommitCount: behind };
}

function isKnownForkParentRemote(
  remotes: ReturnType<typeof readGitHubFetchRemotes>,
  resolveRepositoryParent: GitHubRepositoryParentLookup,
  candidateParentRemote: string,
): boolean {
  try {
    const candidate = remotes.find(({ name }) => name === candidateParentRemote);
    if (!candidate) return false;
    const candidateKeys = new Set([
      repositoryKey(candidate.repo),
      repositoryKey(forgeRepositoryName(candidate.repo)),
    ]);
    for (const remote of remotes) {
      if (remote.name === candidateParentRemote) continue;
      const parent = resolveRepositoryParent(remote.repo);
      if (parent && candidateKeys.has(repositoryKey(parent))) {
        return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

function readForkParentRemote(
  remotes: ReturnType<typeof readGitHubFetchRemotes>,
  resolveRepositoryParent: GitHubRepositoryParentLookup,
  baseRemote: string,
  branch: string,
  refStates: ReadonlyMap<string, BaseBranchRefState>,
): string | undefined {
  try {
    const fork = remotes.find(({ name }) => name === baseRemote);
    if (!fork) return undefined;
    const forkKey = repositoryKey(fork.repo);
    if (!remotes.some(({ repo }) => repositoryKey(repo) !== forkKey)) return undefined;
    const parent = resolveRepositoryParent(fork.repo);
    if (!parent) return undefined;
    const parentKey = repositoryKey(parent);
    const matches = remotes.filter(({ repo }) =>
      repositoryKey(repo) === parentKey || repositoryKey(forgeRepositoryName(repo)) === parentKey);
    const counted = matches.filter(({ name }) =>
      refStates.get(`refs/remotes/${name}/${branch}`)?.baseBehindCommitCount !== undefined);
    return counted.find(({ name }) => name === UPSTREAM_REMOTE)?.name ?? counted[0]?.name ?? matches[0]?.name;
  } catch {
    return undefined;
  }
}

function clampPositiveInteger(
  value: number | undefined,
  fallback: number,
  max: number,
): number {
  if (!Number.isFinite(value) || value === undefined) {
    return fallback;
  }
  return Math.max(1, Math.min(Math.floor(value), max));
}

function normalizeGitRelativePath(value: string): string {
  return value.replace(/\\/g, "/").replace(/^\/+/, "");
}

function statusCodeToChangeStatus(
  indexCode: string,
  worktreeCode: string,
): WorktreeOtherChangeStatus {
  const code = indexCode !== " " && indexCode !== "?" ? indexCode : worktreeCode;
  switch (code) {
    case "A":
      return "added";
    case "C":
      return "copied";
    case "D":
      return "deleted";
    case "M":
      return "modified";
    case "R":
      return "renamed";
    case "T":
      return "typechange";
    case "?":
      return "untracked";
    default:
      return "unknown";
  }
}

function parseStatusPorcelainRecord(
  record: string,
  cwd: string,
): WorktreeOtherChangeEntry | undefined {
  if (record.length < 3) {
    return undefined;
  }
  let indexCode = record[0] ?? " ";
  let worktreeCode = record[1] ?? " ";
  let pathStart = 3;
  if (record[1] === " " && record[2] !== " ") {
    // Legacy injected runners may trim stdout; an unstaged-only record starts
    // with a leading space (` M path`), so the first record can arrive
    // as `M path`. Recover that shape instead of dropping the path's first
    // character (`apps/...` -> `pps/...`).
    indexCode = " ";
    worktreeCode = record[0] ?? " ";
    pathStart = 2;
  }
  let repoPath = record.slice(pathStart);
  const renameSeparator = repoPath.indexOf(" -> ");
  if (renameSeparator >= 0) {
    repoPath = repoPath.slice(renameSeparator + " -> ".length);
  }
  repoPath = normalizeGitRelativePath(repoPath);
  if (!repoPath) {
    return undefined;
  }
  return {
    path: normalizeAbsolutePath(path.resolve(cwd, repoPath)),
    repoPath,
    status: statusCodeToChangeStatus(indexCode, worktreeCode),
    staged: indexCode !== " " && indexCode !== "?",
    unstaged: worktreeCode !== " " || indexCode === "?",
  };
}

function parseStatusPorcelain(
  output: string,
  cwd: string,
): WorktreeOtherChangeEntry[] {
  if (output.includes("\0")) {
    const records = output.split("\0").filter(Boolean);
    const entries: WorktreeOtherChangeEntry[] = [];
    for (let index = 0; index < records.length; index += 1) {
      const entry = parseStatusPorcelainRecord(records[index]!, cwd);
      if (!entry) {
        continue;
      }
      entries.push(entry);
      if (entry.status === "renamed" || entry.status === "copied") {
        index += 1;
      }
    }
    return entries;
  }

  const entries: WorktreeOtherChangeEntry[] = [];
  for (const rawLine of output.split("\n")) {
    if (!rawLine) {
      continue;
    }
    const entry = parseStatusPorcelainRecord(rawLine, cwd);
    if (entry) entries.push(entry);
  }
  return entries;
}

function isCollapsedUntrackedDirectoryEntry(
  entry: WorktreeOtherChangeEntry,
): boolean {
  return entry.status === "untracked" && entry.repoPath.endsWith("/");
}

function topLevelChangeBucket(repoPath: string): string {
  const normalized = normalizeGitRelativePath(repoPath).replace(/\/+$/, "");
  return normalized.split("/").filter(Boolean)[0] ?? normalized;
}

function makeUntrackedEntry(
  cwd: string,
  repoPath: string,
): WorktreeOtherChangeEntry | undefined {
  const normalizedRepoPath = normalizeGitRelativePath(repoPath);
  if (!normalizedRepoPath || normalizedRepoPath.endsWith("/")) {
    return undefined;
  }
  return {
    path: normalizeAbsolutePath(path.resolve(cwd, normalizedRepoPath)),
    repoPath: normalizedRepoPath,
    status: "untracked",
    staged: false,
    unstaged: true,
  };
}

function parseLimitedNulRecords(
  output: string,
  limit: number,
  includeRepoPath: UntrackedPathFilter = () => true,
): { records: string[]; truncated: boolean } {
  const records = output
    .split("\0")
    .map(normalizeGitRelativePath)
    .filter((record) => record && includeRepoPath(record));
  return {
    records: records.slice(0, limit),
    truncated: records.length > limit,
  };
}

function parseNumstatByPath(
  output: string,
): Map<string, { additions?: number; removals?: number; binary?: boolean }> {
  const stats = new Map<
    string,
    { additions?: number; removals?: number; binary?: boolean }
  >();
  for (const line of output.split("\n")) {
    const [rawAdditions, rawRemovals, ...pathParts] = line.split("\t");
    const repoPath = normalizeGitRelativePath(pathParts.join("\t"));
    if (!repoPath) {
      continue;
    }
    if (rawAdditions === "-" || rawRemovals === "-") {
      stats.set(repoPath, { binary: true });
    } else {
      stats.set(repoPath, {
        additions: rawAdditions ? Number(rawAdditions) || 0 : 0,
        removals: rawRemovals ? Number(rawRemovals) || 0 : 0,
      });
    }
  }
  return stats;
}

function parseUnpublishedCommitSummary(
  cwd: string,
  output: string,
  maxFiles: number,
): WorktreeUnpublishedCommit | undefined {
  const [sha, shortSha, subject, committedAtSeconds, ...rawRecords] =
    output.split("\0");
  if (!sha || !shortSha || subject === undefined) {
    return undefined;
  }

  const files: WorktreeUnpublishedCommitFile[] = [];
  let totalFiles = 0;
  let additions = 0;
  let removals = 0;
  for (const [index, rawRecord] of rawRecords.entries()) {
    const record = index === 0 && rawRecord.startsWith("\n")
      ? rawRecord.slice(1)
      : rawRecord;
    const additionsSeparator = record.indexOf("\t");
    const removalsSeparator = record.indexOf("\t", additionsSeparator + 1);
    if (additionsSeparator < 0 || removalsSeparator < 0) {
      continue;
    }
    const rawAdditions = record.slice(0, additionsSeparator);
    const rawRemovals = record.slice(additionsSeparator + 1, removalsSeparator);
    const repoPath = normalizeGitRelativePath(record.slice(removalsSeparator + 1));
    if (!repoPath) {
      continue;
    }
    totalFiles += 1;
    const binary = rawAdditions === "-" || rawRemovals === "-";
    const fileAdditions = binary ? undefined : parseGitCount(rawAdditions);
    const fileRemovals = binary ? undefined : parseGitCount(rawRemovals);
    additions += fileAdditions ?? 0;
    removals += fileRemovals ?? 0;
    if (files.length < maxFiles) {
      files.push({
        path: normalizeAbsolutePath(path.resolve(cwd, repoPath)),
        repoPath,
        ...(binary
          ? { binary: true }
          : { additions: fileAdditions ?? 0, removals: fileRemovals ?? 0 }),
      });
    }
  }

  const committedAt = Number.parseInt(committedAtSeconds ?? "", 10);
  return {
    sha,
    shortSha,
    subject,
    ...(Number.isFinite(committedAt) ? { committedAt: committedAt * 1_000 } : {}),
    files,
    totalFiles,
    filesTruncated: totalFiles > files.length,
    additions,
    removals,
  };
}

function isPathInsideWorktree(cwd: string, absolutePath: string): boolean {
  const relative = path.relative(cwd, absolutePath);
  return Boolean(relative) && !relative.startsWith("..") && !path.isAbsolute(relative);
}

function summarizeDiffText(diff: string): {
  additions: number;
  removals: number;
} {
  let additions = 0;
  let removals = 0;
  for (const line of diff.split("\n")) {
    if (
      line.startsWith("+++") ||
      line.startsWith("---") ||
      line.startsWith("@@") ||
      line.startsWith("\\")
    ) {
      continue;
    }
    if (line.startsWith("+")) {
      additions += 1;
    } else if (line.startsWith("-")) {
      removals += 1;
    }
  }
  return { additions, removals };
}

function countTextLines(contents: string): number {
  if (contents.length === 0) {
    return 0;
  }
  const lines = contents.split("\n");
  return lines.length > 0 && lines[lines.length - 1] === ""
    ? lines.length - 1
    : lines.length;
}

async function readFileSize(absolutePath: string): Promise<number | undefined> {
  try {
    const fileStat = await stat(absolutePath);
    return fileStat.size;
  } catch {
    return undefined;
  }
}

async function enrichUntrackedChangeStats(
  entry: WorktreeOtherChangeEntry,
): Promise<void> {
  try {
    const fileStat = await stat(entry.path);
    if (!fileStat.isFile()) {
      return;
    }
    entry.sizeBytes = fileStat.size;
    if (fileStat.size > DEFAULT_OTHER_CHANGE_DIFF_MAX_BYTES) {
      return;
    }
    const buffer = await readFile(entry.path);
    if (buffer.includes(0)) {
      entry.binary = true;
      return;
    }
    entry.additions = countTextLines(buffer.toString("utf8"));
    entry.removals = 0;
  } catch {
    // Summary stats are best-effort; expansion can still report a precise
    // omitted/unavailable reason for the single requested file.
  }
}

async function listUntrackedDirectoryFilesWithRunner(
  cwd: string,
  repoPath: string,
  limit: number,
  includeRepoPath: UntrackedPathFilter,
  runGit: GitCommandRunner,
  gitEnv?: NodeJS.ProcessEnv,
): Promise<{ repoPaths: string[]; truncated: boolean }> {
  const output = await runGit(
    cwd,
    [
      "--no-optional-locks",
      "ls-files",
      "--others",
      "--exclude-standard",
      "-z",
      "--",
      repoPath,
    ],
    gitEnv,
  ).catch(() => "");
  const parsed = parseLimitedNulRecords(output, limit, includeRepoPath);
  return {
    repoPaths: parsed.records,
    truncated: parsed.truncated,
  };
}

async function listUntrackedDirectoryFilesLimited(
  cwd: string,
  repoPath: string,
  limit: number,
  includeRepoPath: UntrackedPathFilter,
  gitEnv?: NodeJS.ProcessEnv,
): Promise<{ repoPaths: string[]; truncated: boolean }> {
  if (limit <= 0) {
    return { repoPaths: [], truncated: true };
  }

  const repoPaths: string[] = [];
  const records = new DelimitedTextReader("\0");
  let bytesRead = 0;
  const result = await streamGitCommand(cwd, [
    "--no-optional-locks", "ls-files", "--others", "--exclude-standard", "-z", "--", repoPath,
  ], {
    env: gitEnv,
    timeout: UNTRACKED_DIRECTORY_EXPANSION_TIMEOUT_MS,
    purpose: "working-state",
    onStdout: (chunk) => {
      bytesRead += Buffer.byteLength(chunk);
      for (const record of records.push(chunk)) {
        if (record === null) return false;
        const normalized = normalizeGitRelativePath(record);
        if (normalized && includeRepoPath(normalized)) {
          repoPaths.push(normalized);
          if (repoPaths.length > limit) return false;
        }
      }
      return bytesRead <= UNTRACKED_DIRECTORY_EXPANSION_MAX_BYTES;
    },
  }).catch(() => ({ stopped: true }));
  return { repoPaths: repoPaths.slice(0, limit), truncated: result.stopped };
}

async function expandUntrackedDirectoryEntry(
  cwd: string,
  entry: WorktreeOtherChangeEntry,
  limit: number,
  includeRepoPath: UntrackedPathFilter,
  runGit: GitCommandRunner,
  gitEnv?: NodeJS.ProcessEnv,
): Promise<{ changes: WorktreeOtherChangeEntry[]; truncated: boolean }> {
  const listing =
    runGit === defaultRunGit
      ? await listUntrackedDirectoryFilesLimited(
          cwd,
          entry.repoPath,
          limit,
          includeRepoPath,
          gitEnv,
        )
      : await listUntrackedDirectoryFilesWithRunner(
          cwd,
          entry.repoPath,
          limit,
          includeRepoPath,
          runGit,
          gitEnv,
        );
  return {
    changes: listing.repoPaths
      .map((repoPath) => makeUntrackedEntry(cwd, repoPath))
      .filter((change): change is WorktreeOtherChangeEntry => Boolean(change)),
    truncated: listing.truncated,
  };
}

async function summarizeUntrackedChanges(
  cwd: string,
  statusOutput: string,
  runGit: GitCommandRunner,
  gitEnv?: NodeJS.ProcessEnv,
): Promise<{ files: number; additions: number }> {
  const untrackedEntries = parseStatusPorcelain(statusOutput, cwd).filter(
    (entry) => entry.status === "untracked",
  );
  const visibleEntries: WorktreeOtherChangeEntry[] = [];
  let files = 0;
  for (const entry of untrackedEntries) {
    if (isCollapsedUntrackedDirectoryEntry(entry)) {
      const remaining = Math.max(
        0,
        DEFAULT_OTHER_CHANGES_MAX_FILES - visibleEntries.length,
      );
      const expanded = await expandUntrackedDirectoryEntry(
        cwd,
        entry,
        remaining,
        () => true,
        runGit,
        gitEnv,
      );
      files += expanded.changes.length;
      if (expanded.truncated || expanded.changes.length === 0) {
        files += 1;
      }
      visibleEntries.push(
        ...expanded.changes.slice(
          0,
          Math.max(0, DEFAULT_OTHER_CHANGES_MAX_FILES - visibleEntries.length),
        ),
      );
      continue;
    }

    files += 1;
    if (visibleEntries.length < DEFAULT_OTHER_CHANGES_MAX_FILES) {
      visibleEntries.push(entry);
    }
  }
  await Promise.all(visibleEntries.map((entry) => enrichUntrackedChangeStats(entry)));
  return {
    files,
    additions: visibleEntries.reduce(
      (sum, entry) => sum + (entry.additions ?? 0),
      0,
    ),
  };
}

function buildUntrackedFileDiff(repoPath: string, contents: string): string {
  const lines = contents.length > 0 ? contents.split("\n") : [];
  const lineCount = countTextLines(contents);
  const body = lines
    .slice(0, lineCount)
    .map((line) => `+${line}`)
    .join("\n");
  return [
    `diff --git a/${repoPath} b/${repoPath}`,
    "new file mode 100644",
    "index 0000000..0000000",
    "--- /dev/null",
    `+++ b/${repoPath}`,
    `@@ -0,0 +1,${lineCount} @@`,
    body,
  ]
    .filter((line, index) => index < 6 || line.length > 0)
    .join("\n");
}

function statusLabel(status: WorktreeOtherChangeStatus): string {
  switch (status) {
    case "added":
      return "Added";
    case "copied":
      return "Copied";
    case "deleted":
      return "Deleted";
    case "modified":
      return "Modified";
    case "renamed":
      return "Renamed";
    case "typechange":
      return "Type changed";
    case "untracked":
      return "Untracked";
    default:
      return "Changed";
  }
}

/**
 * Probe a thread's working directory for its local git working state:
 * uncommitted change totals (staged + unstaged vs HEAD), untracked file
 * count, and commits reachable from HEAD that exist on no remote ref.
 *
 * Read-only and lock-safe: every git invocation passes
 * `--no-optional-locks` so a background probe never takes the index lock
 * out from under an agent running its own git commands in the same
 * worktree. Returns `undefined` when the directory is not a git checkout
 * or every probe failed.
 */
export async function probeWorktreeWorkingState(
  worktreePath: string,
  options: {
    runGit?: GitCommandRunner;
    gitEnv?: NodeJS.ProcessEnv;
    resolveRepositoryParent?: GitHubRepositoryParentLookup;
    branchDiffMemo?: BranchDiffMemo;
  } & WorktreeWorkingStateProbeOptions = {},
): Promise<ThreadGitWorkingState | undefined> {
  const runGit = options.runGit ?? defaultRunGit;
  const gitEnv = options.gitEnv;
  const runGitNoLocks = (args: string[], input?: string): Promise<string> =>
    runGit(worktreePath, ["--no-optional-locks", ...args], gitEnv, input);

  // The remote-presence check also supplies effective fetch URLs for drift.
  const remotes = runGitNoLocks(["remote", "--verbose"]).catch(() => undefined);
  let headCommit: string | undefined;
  const [numstatOutput, statusOutput, remotesOutput, baseState] = await Promise.all([
    // Staged + unstaged line counts vs HEAD. Fails on an unborn HEAD
    // (fresh repo with no commits) — treated as "no tracked changes".
    runGitNoLocks(["diff", "--numstat", "HEAD"]).catch(() => undefined),
    readWorktreeStatus(worktreePath, runGitNoLocks).catch(() => undefined),
    remotes,
    resolveWorktreeBaseState(
      runGitNoLocks,
      remotes,
      options.resolveRepositoryParent,
      options.openPrBaseHints,
      (commit) => {
        headCommit = commit;
      },
    ).catch(() => undefined),
  ]);
  if (numstatOutput === undefined && statusOutput === undefined) {
    return undefined;
  }

  const numstat = parseNumstat(numstatOutput ?? "");
  const untracked = await summarizeUntrackedChanges(
    worktreePath,
    statusOutput ?? "",
    runGit,
    gitEnv,
  );

  // What HEAD's commits change since the merge-base: the diff a pull request
  // from this branch would show, readable before one exists. Skipped when
  // HEAD has no commits of its own past the base.
  const baseDiff = baseState?.baseCommit && headCommit && (baseState.baseAheadCommitCount ?? 0) > 0
    ? readBranchDiff(runGitNoLocks, baseState.baseCommit, headCommit, options.branchDiffMemo)
    : undefined;

  // "Unpushed" means reachable from HEAD but on no remote ref or accepted
  // published PR head. Excluding an accepted head also excludes its ancestors,
  // including when a push leaves local remote refs stale or a squash merge
  // deletes the source branch. The provider lookup confirms the published
  // PR head independently of local remote refs. Commits added after that head
  // remain countable. With no remotes configured, every commit would count —
  // meaningless for a local-only repo, so report 0 instead.
  let unpushedCommits = 0;
  if (remotesOutput?.trim()) {
    const acceptedPushedCommitInput = buildRevisionExclusionInput(
      buildAcceptedPushedCommitSet(options.acceptedPushedCommitShas),
    );
    const countArgs = [
      "rev-list",
      "--ignore-missing",
      "--count",
      headCommit ?? "HEAD",
      "--not",
      "--remotes",
    ];
    let count = await runGitNoLocks(
      acceptedPushedCommitInput ? [...countArgs, "--stdin"] : countArgs,
      acceptedPushedCommitInput,
    ).catch(() => undefined);
    if (count === undefined && acceptedPushedCommitInput) {
      // If the ancestry-aware probe fails, retry without PR exclusions. A
      // false-positive badge is safer than hiding genuinely local work.
      count = await runGitNoLocks(countArgs).catch(() => undefined);
    }
    unpushedCommits = count !== undefined ? Number(count) || 0 : 1;
  }
  const baseDiffStat = await baseDiff;

  const prPairs: Array<{ baseSha: string; headSha: string }> = [];
  const seenPrPairs = new Set<string>();
  for (const hint of normalizeOpenPrBaseHints(options.openPrBaseHints)) {
    if (seenPrPairs.size >= MAX_PR_BASE_DRIFTS) break;
    const baseSha = hint.baseSha;
    const headSha = hint.headSha;
    if (!baseSha || !headSha || !/^[0-9a-f]{40}$/.test(baseSha) || !/^[0-9a-f]{40}$/.test(headSha)) continue;
    const pair = `${baseSha}:${headSha}`;
    if (seenPrPairs.has(pair)) continue;
    seenPrPairs.add(pair);
    prPairs.push({ baseSha, headSha });
  }
  const comparisons: Array<PrBaseDrift | undefined> = new Array(prPairs.length);
  let nextPrPair = 0;
  const compareNext = async (): Promise<void> => {
    while (nextPrPair < prPairs.length) {
      const index = nextPrPair++;
      const { baseSha, headSha } = prPairs[index]!;
      const probe = async (): Promise<PrBaseDrift | undefined> => {
        const output = await runGitNoLocks(["rev-list", "--left-right", "--count", `${baseSha}...${headSha}`])
          .catch(() => "");
        const match = /^(\d+)\s+(\d+)\s*$/.exec(output);
        if (!match) return undefined;
        const behind = Number(match[1]);
        const ahead = Number(match[2]);
        return Number.isSafeInteger(behind) && Number.isSafeInteger(ahead)
          ? { baseSha, headSha, behind, ahead }
          : undefined;
      };
      comparisons[index] = await (options.prBaseDriftMemo
        ? options.prBaseDriftMemo.read(worktreePath, baseSha, headSha, probe)
        : probe());
    }
  };
  await Promise.all(Array.from({ length: Math.min(PR_BASE_DRIFT_CONCURRENCY, prPairs.length) },
    () => compareNext()));
  const prBaseDrifts = comparisons.filter((entry): entry is PrBaseDrift => Boolean(entry));

  return {
    dirtyFiles: numstat.files + untracked.files,
    dirtyAdditions: numstat.additions + untracked.additions,
    dirtyDeletions: numstat.deletions,
    untrackedFiles: untracked.files,
    unpushedCommits,
    ...(headCommit ? { headCommit: headCommit.toLowerCase() } : {}),
    ...(baseState ?? {}),
    ...(prBaseDrifts.length ? { prBaseDrifts } : {}),
    ...(baseDiffStat
      ? {
          baseDiffFiles: baseDiffStat.files,
          baseDiffAdditions: baseDiffStat.additions,
          baseDiffDeletions: baseDiffStat.deletions,
        }
      : {}),
  };
}

export type WorktreeWorkingStateEntry = {
  worktreePath: string;
  gitWorkingState?: ThreadGitWorkingState;
};

export type GitWorkingStateEntryOptions = GitReadRequest & {
  acceptedPushedCommitShasByWorktreePath?: Record<string, string[] | undefined>;
  openPrBaseHintsByWorktreePath?: Record<string, OpenPrBaseHint[] | undefined>;
};

export type ResolveEditCommitStatesOptions = AcceptedPushedCommitOptions;

type GitWorkingStateServiceOptions = {
  cacheTtlMs?: number;
  concurrency?: number;
  maxUnread?: number;
  gitEnv?: NodeJS.ProcessEnv;
  runGit?: GitCommandRunner;
  resolveRepositoryParent?: GitHubRepositoryParentLookup;
};

/**
 * Per-worktree git working-state probe with the same in-flight-dedup +
 * short-TTL in-memory cache shape as `GitDirectoryService.readDirectoryStatus`.
 * Keyed by worktree path (a thread's `projectKey`). Concurrent probes of the
 * same path share one in-flight promise; a fresh cache entry short-circuits the
 * git exec. The persistent sqlite layer, refresh scheduling, and push
 * notifications live in `DesktopAppServerService`, mirroring how directory git
 * status is wired.
 */
export class GitWorkingStateService {
  private readonly cache: GitReadCache<ThreadGitWorkingState | undefined>;
  private readonly concurrency: number;
  private readonly maxUnread: number;
  private readonly gitEnv?: NodeJS.ProcessEnv;
  private readonly runGit: GitCommandRunner;
  private readonly resolveRepositoryParent?: GitHubRepositoryParentLookup;
  private readonly branchDiffMemo = new BranchDiffMemo();
  private readonly prBaseDriftMemo = new PrBaseDriftMemo();

  constructor(options: GitWorkingStateServiceOptions = {}) {
    this.cache = new GitReadCache({ ttlMs: options.cacheTtlMs ?? 3_000, groupBy: worktreeCacheGroup });
    this.concurrency = options.concurrency ?? 4;
    this.maxUnread = Math.max(options.maxUnread ?? 8, this.concurrency);
    this.gitEnv = options.gitEnv;
    this.runGit = options.runGit ?? defaultRunGit;
    this.resolveRepositoryParent = options.resolveRepositoryParent;
  }

  readWorkingStateEntries(
    worktreePaths: string[],
    options: GitWorkingStateEntryOptions = {},
  ): AsyncIterable<WorktreeWorkingStateEntry> {
    return new IterableMapper(
      worktreePaths,
      async (worktreePath): Promise<WorktreeWorkingStateEntry> => ({
        worktreePath,
        gitWorkingState: await this.readWorkingState(worktreePath, {
          userAction: options.userAction, caller: options.caller,
          acceptedPushedCommitShas:
            options.acceptedPushedCommitShasByWorktreePath?.[worktreePath],
          openPrBaseHints:
            options.openPrBaseHintsByWorktreePath?.[worktreePath],
        }),
      }),
      {
        concurrency: this.concurrency,
        maxUnread: this.maxUnread,
      },
    );
  }

  async readWorkingState(
    worktreePath: string,
    options: WorktreeWorkingStateProbeOptions & GitReadRequest = {},
  ): Promise<ThreadGitWorkingState | undefined> {
    const key = worktreePath?.trim();
    if (!key) {
      return undefined;
    }
    const cacheKey = buildWorkingStateCacheKey(
      key,
      options.acceptedPushedCommitShas,
      options.openPrBaseHints,
    );

    return this.cache.read(cacheKey, () => probeWorktreeWorkingState(key, {
      runGit: this.runGit,
      gitEnv: this.gitEnv,
      resolveRepositoryParent: this.resolveRepositoryParent,
      branchDiffMemo: this.branchDiffMemo,
      prBaseDriftMemo: this.prBaseDriftMemo,
      acceptedPushedCommitShas: options.acceptedPushedCommitShas,
      openPrBaseHints: options.openPrBaseHints,
    }), options);
  }

  invalidate(worktreePath?: string): void {
    const key = worktreePath?.trim();
    if (key) {
      this.cache.invalidateGroup(key);
      this.prBaseDriftMemo.clearMisses(key);
    }
  }

  /**
   * List worktree changes that are not already represented by turn-level
   * edited-file groups. This is intentionally summary-only: file count is
   * capped overall and per top-level directory, collapsed untracked directories
   * are expanded only up to those caps, and no patch text is generated here.
   */
  async listOtherChanges(
    worktreePath: string,
    options: {
      excludePaths?: string[];
      maxFiles?: number;
    } = {},
  ): Promise<{
    changes: WorktreeOtherChangeEntry[];
    totalChanges: number;
    truncated: boolean;
    maxFiles: number;
  }> {
    const cwd = worktreePath?.trim();
    const maxFiles = clampPositiveInteger(
      options.maxFiles,
      DEFAULT_OTHER_CHANGES_MAX_FILES,
      HARD_OTHER_CHANGES_MAX_FILES,
    );
    if (!cwd) {
      return { changes: [], totalChanges: 0, truncated: false, maxFiles };
    }

    const noLocks = (args: string[]): Promise<string> =>
      this.runGit(cwd, ["--no-optional-locks", ...args], this.gitEnv);
    const output = await readWorktreeStatus(cwd, noLocks).catch(() => "");
    const excluded = new Set(
      (options.excludePaths ?? [])
        .map((value) => value.trim())
        .filter(Boolean)
        .map(normalizeAbsolutePath),
    );
    const includeRepoPath = (repoPath: string): boolean =>
      !excluded.has(normalizeAbsolutePath(path.resolve(cwd, repoPath)));
    const allChanges: WorktreeOtherChangeEntry[] = [];
    const changesByTopLevel = new Map<string, number>();
    let stoppedBeforeEnd = false;
    let expansionTruncated = false;
    let topLevelTruncated = false;
    const addChange = (
      entry: WorktreeOtherChangeEntry,
    ): "added" | "total-capped" | "top-level-capped" => {
      if (allChanges.length >= maxFiles + 1) {
        return "total-capped";
      }
      const bucket = topLevelChangeBucket(entry.repoPath);
      const bucketCount = changesByTopLevel.get(bucket) ?? 0;
      if (bucketCount >= OTHER_CHANGES_MAX_FILES_PER_TOP_LEVEL) {
        return "top-level-capped";
      }
      changesByTopLevel.set(bucket, bucketCount + 1);
      allChanges.push(entry);
      return "added";
    };
    const parsedChanges = parseStatusPorcelain(output, cwd);
    for (const entry of parsedChanges) {
      if (excluded.has(normalizeAbsolutePath(entry.path))) {
        continue;
      }
      if (!isCollapsedUntrackedDirectoryEntry(entry)) {
        const result = addChange(entry);
        if (result === "top-level-capped") {
          topLevelTruncated = true;
        }
      } else {
        const bucket = topLevelChangeBucket(entry.repoPath);
        const remainingForTopLevel =
          OTHER_CHANGES_MAX_FILES_PER_TOP_LEVEL -
          (changesByTopLevel.get(bucket) ?? 0);
        if (remainingForTopLevel <= 0) {
          topLevelTruncated = true;
          continue;
        }
        const remaining = Math.min(
          maxFiles + 1 - allChanges.length,
          remainingForTopLevel + 1,
        );
        const expanded = await expandUntrackedDirectoryEntry(
          cwd,
          entry,
          remaining,
          includeRepoPath,
          this.runGit,
          this.gitEnv,
        );
        expansionTruncated ||= expanded.truncated;
        for (const expandedEntry of expanded.changes) {
          const result = addChange(expandedEntry);
          if (result === "top-level-capped") {
            topLevelTruncated = true;
          }
          if (result !== "added") {
            break;
          }
        }
      }
      if (allChanges.length > maxFiles) {
        stoppedBeforeEnd = true;
        break;
      }
    }
    const visible = allChanges.slice(0, maxFiles);
    const totalChanges =
      (expansionTruncated || topLevelTruncated) && allChanges.length <= maxFiles
        ? allChanges.length + 1
        : allChanges.length;

    const trackedPaths = visible
      .filter((entry) => entry.status !== "untracked")
      .map((entry) => entry.repoPath);
    if (trackedPaths.length > 0) {
      const numstatOutput = await noLocks([
        "diff",
        "--numstat",
        "HEAD",
        "--",
        ...trackedPaths,
      ]).catch(() => "");
      const statsByPath = parseNumstatByPath(numstatOutput);
      for (const entry of visible) {
        const stats = statsByPath.get(entry.repoPath);
        if (stats) {
          if (stats.binary) {
            entry.binary = true;
            entry.sizeBytes = await readFileSize(entry.path);
          } else {
            entry.additions = stats.additions ?? 0;
            entry.removals = stats.removals ?? 0;
          }
        }
      }
    }

    await Promise.all(
      visible
        .filter((entry) => entry.status === "untracked")
        .map((entry) => enrichUntrackedChangeStats(entry)),
    );

    return {
      changes: visible,
      totalChanges,
      truncated:
        expansionTruncated ||
        topLevelTruncated ||
        stoppedBeforeEnd ||
        allChanges.length > visible.length,
      maxFiles,
    };
  }

  async getOtherChangeDiff(
    worktreePath: string,
    filePath: string,
    options: { maxBytes?: number } = {},
  ): Promise<{ detail?: AppServerThreadActivityDetail }> {
    const cwd = worktreePath?.trim();
    const absolutePath = normalizeAbsolutePath(path.resolve(filePath));
    const maxBytes = clampPositiveInteger(
      options.maxBytes,
      DEFAULT_OTHER_CHANGE_DIFF_MAX_BYTES,
      HARD_OTHER_CHANGE_DIFF_MAX_BYTES,
    );
    if (!cwd || !isPathInsideWorktree(cwd, absolutePath)) {
      return {};
    }

    const repoPath = normalizeGitRelativePath(path.relative(cwd, absolutePath));
    const noLocks = (args: string[]): Promise<string> =>
      this.runGit(cwd, ["--no-optional-locks", ...args], this.gitEnv);
    const status = parseStatusPorcelain(
      await noLocks([
        "status",
        "--porcelain=v1",
        "-z",
        "--untracked-files=normal",
        "--",
        repoPath,
      ]).catch(() => ""),
      cwd,
    ).find((entry) => normalizeAbsolutePath(entry.path) === absolutePath);
    if (!status) {
      return {};
    }

    let diff = "";
    let omittedReason: string | undefined;
    if (status.status === "untracked") {
      try {
        const fileStat = await stat(absolutePath);
        if (!fileStat.isFile()) {
          return {};
        } else if (fileStat.size > maxBytes) {
          omittedReason = `Diff omitted for large untracked file (${fileStat.size.toLocaleString()} bytes).`;
        } else {
          const buffer = await readFile(absolutePath);
          if (buffer.includes(0)) {
            omittedReason = "Diff omitted for binary untracked file.";
          } else {
            diff = buildUntrackedFileDiff(repoPath, buffer.toString("utf8"));
          }
        }
      } catch {
        omittedReason = "Diff unavailable for this untracked file.";
      }
    } else {
      diff = await noLocks(["diff", "--no-ext-diff", "HEAD", "--", repoPath]).catch(
        () => "",
      );
      if (diff.length > maxBytes) {
        omittedReason = `Diff omitted because it exceeds ${maxBytes.toLocaleString()} bytes.`;
        diff = "";
      }
    }

    const stats = summarizeDiffText(diff);
    const fileDiffKind =
      status.status === "deleted"
        ? "delete"
        : status.status === "untracked" || status.status === "added"
          ? "add"
          : "update";
    return {
      detail: {
        id: `other-change:${absolutePath}`,
        kind: "write",
        label: path.basename(repoPath) || repoPath,
        path: absolutePath,
        fileDiff: {
          kind: fileDiffKind,
          diff,
          additions: status.additions ?? stats.additions,
          removals: status.removals ?? stats.removals,
          ...(omittedReason ? { omittedReason } : {}),
        },
        markdown: statusLabel(status.status),
      },
    };
  }

  /**
   * List commits reachable from HEAD that exist on no remote ref or accepted
   * published PR head. Commit and per-commit file lists are bounded; patch text is
   * loaded only when the renderer expands an individual file.
   */
  async listUnpublishedCommits(
    worktreePath: string,
    options: {
      maxCommits?: number;
      maxFilesPerCommit?: number;
    } & AcceptedPushedCommitOptions = {},
  ): Promise<{
    commits: WorktreeUnpublishedCommit[];
    totalCommits: number;
    truncated: boolean;
    maxCommits: number;
    maxFilesPerCommit: number;
  }> {
    const cwd = worktreePath?.trim();
    const maxCommits = clampPositiveInteger(
      options.maxCommits,
      DEFAULT_UNPUBLISHED_COMMITS_MAX,
      HARD_UNPUBLISHED_COMMITS_MAX,
    );
    const maxFilesPerCommit = clampPositiveInteger(
      options.maxFilesPerCommit,
      DEFAULT_UNPUBLISHED_COMMIT_FILES_MAX,
      HARD_UNPUBLISHED_COMMIT_FILES_MAX,
    );
    const empty = {
      commits: [],
      totalCommits: 0,
      truncated: false,
      maxCommits,
      maxFilesPerCommit,
    };
    if (!cwd) {
      return empty;
    }

    const noLocks = (args: string[], input?: string): Promise<string> =>
      this.runGit(cwd, ["--no-optional-locks", ...args], this.gitEnv, input);
    const remotes = await noLocks(["remote"]).catch(() => "");
    if (!remotes.trim()) {
      return empty;
    }

    const exclusionInput = buildRevisionExclusionInput(
      buildAcceptedPushedCommitSet(options.acceptedPushedCommitShas),
    );
    const readRevisions = async (
      input?: string,
    ): Promise<{ countOutput: string; shasOutput: string }> => {
      const stdinArg = input ? ["--stdin"] : [];
      const [countOutput, shasOutput] = await Promise.all([
        noLocks(
          [
            "rev-list",
            "--ignore-missing",
            "--count",
            "HEAD",
            "--not",
            "--remotes",
            ...stdinArg,
          ],
          input,
        ),
        noLocks(
          [
            "rev-list",
            "--ignore-missing",
            `--max-count=${maxCommits + 1}`,
            "HEAD",
            "--not",
            "--remotes",
            ...stdinArg,
          ],
          input,
        ),
      ]);
      return { countOutput, shasOutput };
    };
    let revisionData: { countOutput: string; shasOutput: string };
    try {
      revisionData = await readRevisions(exclusionInput);
    } catch {
      if (!exclusionInput) {
        return empty;
      }
      // Mirror the working-state badge: a false-positive raw list is safer
      // than hiding genuinely local work when the accepted-head probe fails.
      revisionData = await readRevisions().catch(() => ({
        countOutput: "",
        shasOutput: "",
      }));
    }
    const { countOutput, shasOutput } = revisionData;
    const shas = parseGitLines(shasOutput).filter((sha) =>
      /^[0-9a-f]{40}$/i.test(sha),
    );
    const visibleShas = shas.slice(0, maxCommits);
    const summaries: Array<WorktreeUnpublishedCommit | undefined> =
      new Array(visibleShas.length);
    for await (const entry of new IterableMapper(
      visibleShas,
      async (sha, index) => ({
        index,
        summary: parseUnpublishedCommitSummary(
          cwd,
          await noLocks([
            "show",
            "--first-parent",
            "--no-ext-diff",
            "--no-renames",
            "--format=%H%x00%h%x00%s%x00%ct",
            "--numstat",
            "-z",
            sha,
            "--",
          ]).catch(() => ""),
          maxFilesPerCommit,
        ),
      }),
      {
        concurrency: UNPUBLISHED_COMMIT_SUMMARY_CONCURRENCY,
        maxUnread: UNPUBLISHED_COMMIT_SUMMARY_CONCURRENCY * 2,
      },
    )) {
      summaries[entry.index] = entry.summary;
    }
    const commits = summaries.filter(
      (commit): commit is WorktreeUnpublishedCommit => Boolean(commit),
    );
    const totalCommits = Math.max(parseGitCount(countOutput), shas.length);
    return {
      commits,
      totalCommits,
      truncated: totalCommits > commits.length,
      maxCommits,
      maxFilesPerCommit,
    };
  }

  async getUnpublishedCommitDiff(
    worktreePath: string,
    commitSha: string,
    filePath: string,
    options: { maxBytes?: number } & AcceptedPushedCommitOptions = {},
  ): Promise<{ detail?: AppServerThreadActivityDetail }> {
    const cwd = worktreePath?.trim();
    const sha = commitSha?.trim();
    const absolutePath = normalizeAbsolutePath(path.resolve(filePath));
    const maxBytes = clampPositiveInteger(
      options.maxBytes,
      DEFAULT_OTHER_CHANGE_DIFF_MAX_BYTES,
      HARD_OTHER_CHANGE_DIFF_MAX_BYTES,
    );
    if (
      !cwd
      || !/^[0-9a-f]{40}$/i.test(sha)
      || !isPathInsideWorktree(cwd, absolutePath)
    ) {
      return {};
    }

    const noLocks = (args: string[], input?: string): Promise<string> =>
      this.runGit(cwd, ["--no-optional-locks", ...args], this.gitEnv, input);
    const [remotes, isAncestor] = await Promise.all([
      noLocks(["remote"]).catch(() => ""),
      noLocks(["merge-base", "--is-ancestor", sha, "HEAD"])
        .then(() => true)
        .catch(() => false),
    ]);
    if (!remotes.trim() || !isAncestor) {
      return {};
    }

    const exclusionInput = buildRevisionExclusionInput(
      buildAcceptedPushedCommitSet(options.acceptedPushedCommitShas),
    );
    const unpublished = await noLocks(
      [
        "rev-list",
        "--ignore-missing",
        "-1",
        sha,
        "--not",
        "--remotes",
        ...(exclusionInput ? ["--stdin"] : []),
      ],
      exclusionInput,
    ).catch(() => "");
    if (!unpublished.trim()) {
      return {};
    }

    const repoPath = normalizeGitRelativePath(path.relative(cwd, absolutePath));
    let diff = await noLocks([
      "show",
      "--first-parent",
      "--format=",
      "--no-ext-diff",
      "--no-renames",
      sha,
      "--",
      repoPath,
    ]).catch(() => "");
    if (!diff) {
      return {};
    }

    let omittedReason: string | undefined;
    if (/^(?:Binary files |GIT binary patch)/m.test(diff)) {
      omittedReason = "Diff omitted for binary committed file.";
      diff = "";
    } else if (diff.length > maxBytes) {
      omittedReason = `Diff omitted because it exceeds ${maxBytes.toLocaleString()} bytes.`;
      diff = "";
    }
    const stats = summarizeDiffText(diff);
    const kind = diff.includes("deleted file mode")
      ? "delete"
      : diff.includes("new file mode")
        ? "add"
        : "update";
    return {
      detail: {
        id: `unpublished-commit:${sha}:${repoPath}`,
        kind: "write",
        label: path.basename(repoPath) || repoPath,
        path: absolutePath,
        fileDiff: {
          kind,
          diff,
          additions: stats.additions,
          removals: stats.removals,
          ...(omittedReason ? { omittedReason } : {}),
        },
        markdown: `Unpublished commit ${sha.slice(0, 7)}`,
      },
    };
  }

  /**
   * Resolve the git commit lifecycle of a thread's edited-file groups against
   * the live worktree. For each group: it's `committed` when none of its files
   * still differ from HEAD or sit untracked; if committed, `git log` gives the
   * most recent commit touching those files, and a remote-reachability check
   * marks it pushed vs local-only. Read-only and lock-safe. Git itself
   * normalizes the (absolute) paths, so callers don't path-match.
   */
  async resolveEditCommitStates(
    worktreePath: string,
    groups: EditGroupCommitInput[],
    options: ResolveEditCommitStatesOptions = {},
  ): Promise<Record<string, EditGroupCommitState>> {
    const cwd = worktreePath?.trim();
    const states: Record<string, EditGroupCommitState> = {};
    if (!cwd || groups.length === 0) {
      return states;
    }

    const gitEnv = this.gitEnv;
    const noLocks = (args: string[], input?: string): Promise<string> =>
      this.runGit(cwd, ["--no-optional-locks", ...args], gitEnv, input);
    const acceptedPushedCommitShas = buildAcceptedPushedCommitSet(
      options.acceptedPushedCommitShas,
    );
    const acceptedPushedCommitInput = buildRevisionExclusionInput(
      acceptedPushedCommitShas,
    );

    // The set of files that still have working-tree changes (tracked diffs vs
    // HEAD + untracked). Clean newline-separated relative paths — easier to
    // parse than `status --porcelain` status codes / rename arrows.
    const [diffOutput, untrackedOutput] = await Promise.all([
      noLocks(["diff", "--name-only", "HEAD"]).catch(() => ""),
      noLocks(["ls-files", "--others", "--exclude-standard"]).catch(() => ""),
    ]);
    const dirtyPaths = new Set<string>();
    for (const line of `${diffOutput}\n${untrackedOutput}`.split("\n")) {
      const relative = line.trim();
      if (relative) {
        dirtyPaths.add(normalizeAbsolutePath(path.resolve(cwd, relative)));
      }
    }

    // Gitignored inputs, resolved in one `check-ignore` over the union of all
    // group paths (relative to cwd, dropping any outside the worktree). These
    // files can never be committed, so they're carried separately rather than
    // letting their absence silently read as "committed". `check-ignore` exits
    // non-zero when nothing matches — treated here as "none ignored".
    const allInputPaths = [
      ...new Set(
        groups.flatMap((group) =>
          group.paths.map((value) => value.trim()).filter(Boolean),
        ),
      ),
    ];
    const ignoredPaths = new Set<string>();
    const relativeInputs = allInputPaths
      .map((value) => path.relative(cwd, value))
      .filter((relative) => relative && !relative.startsWith(".."));
    if (relativeInputs.length > 0) {
      const ignoredOutput = await noLocks([
        "check-ignore",
        "--",
        ...relativeInputs,
      ]).catch(() => "");
      for (const line of ignoredOutput.split("\n")) {
        const relative = line.trim();
        if (relative) {
          ignoredPaths.add(normalizeAbsolutePath(path.resolve(cwd, relative)));
        }
      }
    }

    // Memoize the per-commit remote-reachability check by promise so concurrent
    // groups sharing a commit run `rev-list` once.
    const pushedBySha = new Map<string, Promise<boolean>>();
    const resolvePushed = (sha: string): Promise<boolean> => {
      const existing = pushedBySha.get(sha);
      if (existing) {
        return existing;
      }
      // `rev-list -1 <sha> --not --remotes` lists sha only when it (or its
      // tip) isn't reachable from any remote ref or accepted published PR head.
      // Accepted heads intentionally act as revision exclusions rather than
      // exact-SHA matches so earlier commits from a squash-merged branch also
      // read as pushed. Empty ⇒ pushed. With no remotes or accepted heads,
      // nothing is excluded ⇒ non-empty ⇒ local-only.
      const baseArgs = [
        "rev-list",
        "--ignore-missing",
        "-1",
        sha,
        "--not",
        "--remotes",
      ];
      const promise = (async () => {
        if (acceptedPushedCommitInput) {
          try {
            const output = await noLocks(
              [...baseArgs, "--stdin"],
              acceptedPushedCommitInput,
            );
            return output.trim() === "";
          } catch {
            // Retry without PR exclusions so an input/protocol failure cannot
            // silently classify local work as pushed.
          }
        }
        try {
          return (await noLocks(baseArgs)).trim() === "";
        } catch {
          return false;
        }
      })();
      pushedBySha.set(sha, promise);
      return promise;
    };

    const resolveGroupState = async (
      group: EditGroupCommitInput,
    ): Promise<{ key: string; state: EditGroupCommitState }> => {
      const paths = [
        ...new Set(group.paths.map((value) => value.trim()).filter(Boolean)),
      ];
      // Ignored files are surfaced separately and excluded from the
      // committed/pushed judgement — only the tracked files decide that.
      const ignored = paths.filter((value) =>
        ignoredPaths.has(normalizeAbsolutePath(value)),
      );
      const ignoredState: Pick<EditGroupCommitState, "ignoredPaths"> =
        ignored.length > 0 ? { ignoredPaths: ignored } : {};
      const trackedPaths = paths.filter(
        (value) => !ignoredPaths.has(normalizeAbsolutePath(value)),
      );

      if (trackedPaths.length === 0) {
        return { key: group.key, state: { committed: false, ...ignoredState } };
      }
      if (
        trackedPaths.some((value) =>
          dirtyPaths.has(normalizeAbsolutePath(value)),
        )
      ) {
        return { key: group.key, state: { committed: false, ...ignoredState } };
      }

      const sha = (
        await noLocks([
          "log",
          "-1",
          "--format=%H",
          "--",
          ...trackedPaths,
        ]).catch(() => "")
      ).trim();
      // Not dirty AND no commit in history ⇒ the files left the working tree
      // without a commit we can find. Don't claim "committed" without a SHA.
      if (!sha) {
        return { key: group.key, state: { committed: false, ...ignoredState } };
      }

      return {
        key: group.key,
        state: {
          committed: true,
          commitSha: sha,
          shortSha: sha.slice(0, 7),
          pushed: await resolvePushed(sha),
          ...ignoredState,
        },
      };
    };

    // Bounded concurrency rather than one git subprocess at a time.
    for await (const entry of new IterableMapper(groups, resolveGroupState, {
      concurrency: EDIT_COMMIT_RESOLVE_CONCURRENCY,
      maxUnread: EDIT_COMMIT_RESOLVE_CONCURRENCY * 2,
    })) {
      states[entry.key] = entry.state;
    }

    return states;
  }
}
