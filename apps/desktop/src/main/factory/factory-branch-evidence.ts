import { realpath, stat } from "node:fs/promises";
import os from "node:os";
import { isAbsolute } from "node:path";
import type { ThreadReview } from "@pwragent/shared/contracts/thread-reviews";
import { buildThreadUrl, isThreadLinkId } from "@pwragent/shared/contracts/thread-link";
import type { FactoryBranchProjection, FactoryBranchSelection, FactoryReceiptProjection } from "@pwragent/shared/factory-projection";
import { factoryWorkItemKey, type FactoryWorkItem } from "@pwragent/shared/factory-work-item";
import { isGitObjectId } from "@pwragent/shared/git-object-id";
import { runGitCommand } from "../app-server/git-executable";
import { isGitLaunchCircuitOpenError } from "../git-info/git-launch-circuit-breaker";
import { getProcessRuntimeIdentity, resolveActiveProfileName } from "../profile";
import { parseGitFetchRemotes, resolveGitHubFetchUrl, type GitHubRepoRef } from "../pr-status/git-remote";

type ReviewLookup = (id: string) => ThreadReview | undefined;

export function isFactoryBranchName(branch: string): boolean {
  return !!branch && !branch.startsWith("refs/");
}

export function isFactoryIntegrationRef(ref: string): boolean {
  return /^refs\/(?:heads\/.+|remotes\/[^/]+\/.+)$/.test(ref);
}

async function git(cwd: string, args: string[], maxBuffer = 32_768, trim = true): Promise<string | undefined> {
  // Owner observations address the selected checkout, not a caller's Git index or object store.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  try {
    const result = await runGitCommand(cwd, args, {
      env: { ...env, GIT_NO_LAZY_FETCH: "1", GIT_OPTIONAL_LOCKS: "0", GIT_NO_REPLACE_OBJECTS: "1" }, timeout: 3_000, maxBuffer,
    });
    return trim ? result.stdout.trim() : result.stdout;
  } catch (error) {
    // Propagate circuit-breaker throttling so callers never mistake it for a missing origin or ref.
    if (isGitLaunchCircuitOpenError(error)) throw error;
    return undefined;
  }
}

export async function readFactoryProjectHead(directory: string): Promise<string> {
  const head = await git(directory, ["rev-parse", "--verify", "HEAD^{commit}"]);
  if (!head || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(head)) throw new Error("Cannot verify project HEAD.");
  return head;
}

const FACTORY_REMOTE_CONFIG_PATTERN =
  "^remote\\..*\\.(url|fetch)$|^url\\..*\\.(push)?insteadof$|^extensions\\.worktreeconfig$|^includeif\\.";

type FactoryRemoteConfig = {
  fetchEntries: Array<{ remote: string; spec: string }>;
  localRemoteUrls: Map<string, string[]>;
  hasUrlRewrite: boolean;
  hasWorktreeConfig: boolean;
  conditionalIncludeKeys: string[];
  hasOtherScopeRemoteUrl: Set<string>;
};

/** True when an `includeIf.<cond>.path` key might match `project` or `worktree`
 * differently. Anchored `gitdir:` prefixes outside both checkouts cannot match,
 * and `hasconfig:remote.*.url:` evaluates identically across shared local config. */
function conditionalIncludeMayAffectCheckout(key: string, paths: readonly string[]): boolean {
  if (/^includeif\.hasconfig:remote\.\*\.url:/i.test(key)) return false;
  const gitdir = /^includeif\.(gitdir|gitdir\/i):(.+)\.path$/i.exec(key);
  if (!gitdir) return true;
  const caseInsensitive = gitdir[1]!.toLowerCase() === "gitdir/i" || process.platform === "win32" || process.platform === "darwin";
  let pattern = gitdir[2]!.replaceAll("\\", "/");
  if (pattern.startsWith("~/")) {
    const home = os.homedir().replaceAll("\\", "/").replace(/\/+$/, "");
    pattern = `${home}/${pattern.slice(2)}`;
  }
  const anchored = pattern.startsWith("/") || /^[A-Za-z]:\//.test(pattern);
  if (!anchored || pattern.includes("/../") || pattern.endsWith("/..")) return true;
  const wildcard = pattern.search(/[*?[\]]/);
  const rawPrefix = wildcard === -1 ? pattern : pattern.slice(0, wildcard);
  const midSegmentWildcard = wildcard !== -1 && !rawPrefix.endsWith("/");
  const prefix = rawPrefix.replace(/\/+$/, "");
  if (!prefix) return true;
  const normPrefix = caseInsensitive ? prefix.toLowerCase() : prefix;
  for (const rawPath of paths) {
    const candidate = (caseInsensitive ? rawPath.toLowerCase() : rawPath).replaceAll("\\", "/");
    if (
      candidate === normPrefix
      || candidate.startsWith(`${normPrefix}/`)
      || normPrefix.startsWith(`${candidate}/`)
      || (midSegmentWildcard && (candidate.startsWith(normPrefix) || normPrefix.startsWith(candidate)))
    ) {
      return true;
    }
  }
  return false;
}

async function checkout(directory: string, withHead = false) {
  const localPath = await realpath(directory).catch(() => undefined);
  if (!localPath) return;
  const args = withHead
    ? ["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir", "--symbolic-full-name", "HEAD"]
    : ["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir"];
  const result = await git(localPath, args);
  const lines = result?.split(/\r?\n/) ?? [];
  const [root, common, headRef] = lines.length === (withHead ? 3 : 2) ? lines : [];
  if (!root || !common || await realpath(root).catch(() => undefined) !== localPath) return;
  const realCommon = await realpath(common).catch(() => undefined);
  return realCommon ? { path: localPath, common: realCommon, headRef } : undefined;
}

export async function readFactoryGitCheckout(directory: string): Promise<boolean> {
  return Boolean(await checkout(directory));
}

async function readGitHubRemote(
  root: string,
  name: string,
  resolveSsh?: (host: string) => Promise<string | undefined>,
) {
  const url = await git(root, ["remote", "get-url", "--", name]);
  return url ? resolveGitHubFetchUrl(url, resolveSsh) : undefined;
}

export function readFactoryOrigin(
  root: string,
  resolveSsh?: (host: string) => Promise<string | undefined>,
) {
  return readGitHubRemote(root, "origin", resolveSsh);
}

export async function readFactoryDeliveryRemote(root: string, resolveSsh?: (host: string) => Promise<string | undefined>): Promise<(GitHubRepoRef & { remoteName?: string }) | undefined> {
  const origin = await readFactoryOrigin(root, resolveSsh);
  if (origin?.host === "github.com" && !origin.owner.includes("/")) return origin;
  const remotes = parseGitFetchRemotes(await git(root, ["remote", "-v"]) ?? "");
  const choices = await Promise.all(remotes.filter((remote) => remote.name !== "origin").map(async ({ name, url }) => {
    const repo = await resolveGitHubFetchUrl(url, resolveSsh);
    return repo?.host === "github.com" && !repo.owner.includes("/") ? { ...repo, remoteName: name } : undefined;
  }));
  return choices.find((remote): remote is GitHubRepoRef & { remoteName: string } => Boolean(remote));
}

/** Git's check_refname_format(ref, 0) for printable ASCII refs. Non-ASCII
 * falls back to Git so platform encoding rules stay owned by Git. */
function isAsciiValidGitRefFormat(ref: string): boolean | undefined {
  if (!ref || ref.startsWith("/") || ref.endsWith("/") || ref.endsWith(".") || !ref.includes("/")) return false;
  if (ref.includes("..") || ref.includes("@{") || ref.includes("//")) return false;
  for (let i = 0; i < ref.length; i++) {
    const code = ref.charCodeAt(i);
    if (code >= 0x80) return undefined;
    if (code <= 0x20 || code === 0x7f || code === 0x7e || code === 0x5e
      || code === 0x3a || code === 0x3f || code === 0x2a || code === 0x5b || code === 0x5c) {
      return false;
    }
  }
  for (const component of ref.split("/")) {
    if (!component || component.startsWith(".") || component.endsWith(".lock")) return false;
  }
  return true;
}

async function assertValidGitRef(root: string, ref: string): Promise<void> {
  const ascii = isAsciiValidGitRefFormat(ref);
  if (ascii === true) return;
  if (ascii === false || await git(root, ["check-ref-format", ref]) === undefined) {
    throw new Error("Select a valid Factory Git ref.");
  }
}

async function readRefs(root: string, refs: string[]) {
  for (const ref of refs) await assertValidGitRef(root, ref);
  const unique = [...new Set(refs)];
  const found = new Map<string, { oid: string; ref: string }>();
  if (!unique.length) return found;
  const value = await git(root, [
    "for-each-ref", `--count=${unique.length}`, "--format=%(refname) %(objecttype) %(objectname) %(symref)", "--", ...unique,
  ]);
  for (const line of value?.split(/\r?\n/) ?? []) {
    if (!line) continue;
    const [name, type, oid, target] = line.split(" ");
    if (name && type === "commit" && oid && isGitObjectId(oid)) {
      found.set(name, { oid, ref: target || name });
    }
  }
  return found;
}

async function readRef(root: string, ref: string) {
  return (await readRefs(root, [ref])).get(ref);
}

function refspecMatch(pattern: string, ref: string): string | undefined {
  const wildcard = pattern.indexOf("*");
  if (wildcard === -1) return pattern === ref ? "" : undefined;
  const prefix = pattern.slice(0, wildcard);
  const suffix = pattern.slice(wildcard + 1);
  if (ref.length >= prefix.length + suffix.length && ref.startsWith(prefix) && ref.endsWith(suffix)) {
    return ref.slice(prefix.length, ref.length - suffix.length);
  }
  return undefined;
}

function trackingSource(entries: readonly { remote: string; spec: string }[], ref: string) {
  const negatives = new Map<string, string[]>();
  let match: { remote: string; source: string } | undefined;
  for (const { remote, spec } of entries) {
    if (spec.startsWith("^")) {
      let patterns = negatives.get(remote);
      if (!patterns) negatives.set(remote, patterns = []);
      patterns.push(spec.slice(1));
      continue;
    }
    const mapping = /^\+?([^:\s]+):([^:\s]+)$/.exec(spec);
    if (!mapping) continue;
    const [, source, destination] = mapping;
    const captured = refspecMatch(destination, ref);
    if (captured === undefined) continue;
    const mapped = source.replace("*", () => captured);
    if (source.includes("*") !== destination.includes("*") || mapped.includes("*")) return undefined;
    // Several sources may have written this ref, even if a source is now excluded.
    if (match && (match.remote !== remote || match.source !== mapped)) return undefined;
    match = { remote, source: mapped };
  }
  if (!match) return undefined;
  const { remote, source } = match;
  return negatives.get(remote)?.some((pattern) => refspecMatch(pattern, source) !== undefined) ? undefined : match;
}

async function readFactoryRemoteConfig(root: string): Promise<FactoryRemoteConfig | undefined> {
  const raw = await git(root, [
    "config", "--null", "--show-scope", "--includes", "--get-regexp", FACTORY_REMOTE_CONFIG_PATTERN,
  ], 65_536, false);
  if (raw === undefined) return undefined;
  const records = raw.split("\0");
  if (records.pop() !== "" || records.length % 2 !== 0) return undefined;
  const fetchEntries: Array<{ remote: string; spec: string }> = [];
  const localRemoteUrls = new Map<string, string[]>();
  const hasOtherScopeRemoteUrl = new Set<string>();
  const conditionalIncludeKeys: string[] = [];
  let hasUrlRewrite = false;
  let hasWorktreeConfig = false;
  for (let i = 0; i < records.length; i += 2) {
    const scope = records[i]!;
    const entry = records[i + 1]!;
    const newline = entry.indexOf("\n");
    const key = newline < 0 ? entry : entry.slice(0, newline);
    const value = newline < 0 ? undefined : entry.slice(newline + 1);
    if (key.startsWith("includeif.")) {
      conditionalIncludeKeys.push(key);
      continue;
    }
    if (key === "extensions.worktreeconfig") {
      if (value === undefined || value.trim().toLowerCase() !== "false") hasWorktreeConfig = true;
      continue;
    }
    if (/^url\..*\.(?:push)?insteadof$/.test(key)) {
      hasUrlRewrite = true;
      continue;
    }
    const fetchMatch = /^remote\.(.+)\.fetch$/.exec(key);
    if (fetchMatch && value !== undefined) {
      fetchEntries.push({ remote: fetchMatch[1]!, spec: value });
      continue;
    }
    const urlMatch = /^remote\.(.+)\.url$/.exec(key);
    if (urlMatch) {
      const name = urlMatch[1]!;
      if (scope !== "local" || value === undefined || !value.trim() || /[\r\n]/.test(value)) {
        hasOtherScopeRemoteUrl.add(name);
      } else {
        let urls = localRemoteUrls.get(name);
        if (!urls) localRemoteUrls.set(name, urls = []);
        urls.push(value);
      }
    }
  }
  return { fetchEntries, localRemoteUrls, hasUrlRewrite, hasWorktreeConfig, conditionalIncludeKeys, hasOtherScopeRemoteUrl };
}

async function readConfiguredGitHubRemote(root: string, name: string, config: FactoryRemoteConfig | undefined) {
  if (config && !config.hasUrlRewrite && !config.hasOtherScopeRemoteUrl.has(name)) {
    const urls = config.localRemoteUrls.get(name);
    if (urls?.length === 1) return resolveGitHubFetchUrl(urls[0]!);
  }
  return readGitHubRemote(root, name);
}

async function resolveIntegrationTarget(
  root: string,
  ref: string,
  tip: { oid: string; ref: string } | undefined,
  repository: string,
  config?: FactoryRemoteConfig,
  cachedRemotes?: Map<string, Awaited<ReturnType<typeof readGitHubRemote>>>,
) {
  if (!tip) return undefined;
  if (ref.startsWith("refs/heads/") && tip.ref.startsWith("refs/heads/")) {
    return { oid: tip.oid, branch: tip.ref.slice("refs/heads/".length) };
  }
  const effectiveConfig = config ?? await readFactoryRemoteConfig(root);
  const tracking = effectiveConfig && trackingSource(effectiveConfig.fetchEntries, tip.ref);
  const branch = tracking && /^refs\/heads\/(.+)$/.exec(tracking.source)?.[1];
  if (!tracking || !branch) return undefined;
  const remote = cachedRemotes?.has(tracking.remote)
    ? cachedRemotes.get(tracking.remote)
    : await readConfiguredGitHubRemote(root, tracking.remote, effectiveConfig);
  if (!remote || `${remote.host}/${remote.owner}/${remote.repo}`.toLowerCase() !== repository.toLowerCase()) return undefined;
  return { oid: tip.oid, branch };
}

export async function readFactoryIntegrationTarget(root: string, ref: string, repository: string) {
  const tip = await readRef(root, ref);
  return resolveIntegrationTarget(root, ref, tip, repository);
}

export type FactoryCleanCandidate =
  | { state: "clean"; headOid: string; baseOid: string; baseBranch: string }
  | { state: "dirty" | "unverified" };

/** Sample the approved linked worktree. Ref drift during the clean check fails closed. */
export async function readFactoryCleanCandidate(
  projectPath: string, repository: string, selection: Pick<FactoryBranchSelection, "branch" | "baseRef">, worktreePath: string,
): Promise<FactoryCleanCandidate> {
  const [project, worktree] = await Promise.all([checkout(projectPath), checkout(worktreePath, true)]);
  if (!project || !worktree || project.common !== worktree.common || project.path === worktree.path) return { state: "unverified" };
  const branchRef = `refs/heads/${selection.branch}`;
  const repositoryKey = `github.com/${repository}`;
  const sample = async (observedBranch?: string) => {
    const [config, refs, branch] = await Promise.all([
      readFactoryRemoteConfig(project.path),
      readRefs(project.path, [branchRef, selection.baseRef]),
      observedBranch !== undefined ? observedBranch : git(worktree.path, ["symbolic-ref", "--quiet", "HEAD"]),
    ]);
    const checkoutPaths = [project.path, project.common, worktree.path, worktree.common];
    const hasRelevantConditionalIncludes = Boolean(
      config?.conditionalIncludeKeys.some((key) => conditionalIncludeMayAffectCheckout(key, checkoutPaths)),
    );
    const shareWorktreeOrigin = Boolean(
      config && !config.hasWorktreeConfig && !hasRelevantConditionalIncludes
      && !config.hasUrlRewrite && !config.hasOtherScopeRemoteUrl.has("origin")
      && config.localRemoteUrls.get("origin")?.length === 1,
    );
    const [projectOrigin, worktreeOrigin] = shareWorktreeOrigin
      ? await readConfiguredGitHubRemote(project.path, "origin", config).then((origin) => [origin, origin] as const)
      : await Promise.all([
          readConfiguredGitHubRemote(project.path, "origin", config),
          readFactoryOrigin(worktree.path),
        ]);
    const originMatches = [projectOrigin, worktreeOrigin].every((remote) =>
      remote && `${remote.host}/${remote.owner}/${remote.repo}`.toLowerCase() === repositoryKey.toLowerCase());
    const head = refs.get(branchRef);
    const cachedRemotes = new Map([["origin", projectOrigin]]);
    const base = originMatches && branch === branchRef && head
      ? await resolveIntegrationTarget(project.path, selection.baseRef, refs.get(selection.baseRef), repositoryKey, config, cachedRemotes)
      : undefined;
    return originMatches && branch === branchRef && head && base && head.oid.length === base.oid.length
      ? { headOid: head.oid, baseOid: base.oid, baseBranch: base.branch } : undefined;
  };
  const before = await sample(worktree.headRef);
  if (!before) return { state: "unverified" };
  const state = await readWorktreeState(worktree.path);
  if (state !== "clean") return { state };
  const after = await sample();
  return after?.headOid === before.headOid && after.baseOid === before.baseOid && after.baseBranch === before.baseBranch
    ? { state: "clean", ...after } : { state: "unverified" };
}

async function readWorktreeState(worktree: string): Promise<"dirty" | "unverified" | "clean"> {
  const [status, index] = await Promise.all([
    git(worktree, ["-c", "core.fsmonitor=false", "status", "--porcelain=v1", "--untracked-files=normal", "--ignore-submodules=none"]),
    git(worktree, ["ls-files", "-v", "-z"], 2 * 1024 * 1024),
  ]);
  if (status) return "dirty";
  // Git status skips paths marked assume-unchanged or skip-worktree.
  return status === undefined || index === undefined || /(?:^|\0)[a-zS] /.test(index) ? "unverified" : "clean";
}


async function checkoutIdentity(directory: string): Promise<string | undefined> {
  if (!isAbsolute(directory)) return undefined;
  const info = await stat(directory, { bigint: true }).catch(() => undefined);
  if (!info?.isDirectory()) return undefined;
  return info.ino ? `${info.dev}:${info.ino}` : realpath(directory).catch(() => undefined);
}

async function reviewReceipt(
  review: ThreadReview | undefined, matchesCheckout: (directory: string) => Promise<boolean>, branch: string,
): Promise<FactoryReceiptProjection | undefined> {
  const context = review?.context;
  if (review?.origin !== "automatic" || !context
    || !isThreadLinkId(review.threadId) || context.gitBranch !== branch || context.reviewedTree
    || context.pullRequest || context.pullRequests?.length) return;
  if (!context.headCommit || !isGitObjectId(context.headCommit) || !context.baseCommit || !isGitObjectId(context.baseCommit)) return;
  if (!await matchesCheckout(context.workspacePath)
    && (!context.repositoryPath || !await matchesCheckout(context.repositoryPath))) return;
  const reference = buildThreadUrl({
    threadId: review.threadId, backend: review.backend,
    messageId: isThreadLinkId(review.sourceKey) ? review.sourceKey : undefined,
  });
  return {
    // The recorded commits describe the checkout at review start. A base-branch
    // reviewer can see staged and unstaged changes that differ from that range.
    kind: "review", source: "owner_review", name: review.id, reference,
    status: review.status === "open" || review.items.some((item) => item.status === "open") ? "pending" : "inconclusive",
  };
}

export async function readFactoryBranchRevision(
  projectPath: string, repository: string, selection: FactoryBranchSelection,
) {
  const project = await checkout(projectPath);
  if (!project) throw new Error("The registered Factory project checkout could not be verified.");
  const worktree = selection.worktree ? await checkout(selection.worktree) : undefined;
  if (worktree && worktree.common !== project.common) throw new Error("The Factory worktree belongs to a different project.");
  const branchRef = `refs/heads/${selection.branch}`;
  const [head, base, checkedOut] = await Promise.all([
    readRef(project.path, branchRef),
    readFactoryIntegrationTarget(project.path, selection.baseRef, repository),
    worktree ? git(worktree.path, ["symbolic-ref", "--quiet", "HEAD"]) : undefined,
  ]);
  const headOid = head?.oid;
  const baseOid = base?.oid;
  const active = checkedOut === branchRef && headOid !== undefined && baseOid !== undefined;
  return { project, worktree, headOid, baseOid, baseBranch: base?.branch, active };
}

async function readMergeBase(root: string, headOid: string, baseOid: string) {
  const result = await git(root, ["merge-base", "--all", headOid, baseOid]);
  return result && isGitObjectId(result) ? result : undefined;
}

/** A review only reads committed objects from the admitted worktree. */
export async function verifyFactoryReviewRange(
  worktree: string, headOid: string, baseOid: string,
): Promise<string | undefined> {
  const [head, state, mergeBase] = await Promise.all([
    git(worktree, ["rev-parse", "--verify", "HEAD^{commit}"]),
    readWorktreeState(worktree),
    readMergeBase(worktree, headOid, baseOid),
  ]);
  return head === headOid && state === "clean" && mergeBase !== headOid ? mergeBase : undefined;
}

/** Read the selected branch and recorded review subjects from their local authorities. */
export async function readFactoryBranch(
  projectPath: string, repository: string, selection: FactoryBranchSelection & { workItem: FactoryWorkItem }, readReview: ReviewLookup, now: () => number,
): Promise<{ candidate: FactoryBranchProjection; baseBranch?: string }> {
  const { project, worktree, headOid, baseOid, active, baseBranch } = await readFactoryBranchRevision(projectPath, repository, selection);
  const reviewIds = selection.reviewIds ?? [];
  const receipts: FactoryReceiptProjection[] = [];
  if (headOid && reviewIds.length) {
    const identities = new Map<string, Promise<string | undefined>>();
    const identify = (directory: string) => {
      let identity = identities.get(directory);
      if (!identity) identities.set(directory, identity = checkoutIdentity(directory));
      return identity;
    };
    const roots = new Set(await Promise.all([identify(project.path), worktree && identify(worktree.path)]));
    const observed = await Promise.all(reviewIds.map((id) => reviewReceipt(
      readReview(id), async (directory) => {
        const identity = await identify(directory);
        return identity !== undefined && roots.has(identity);
      }, selection.branch,
    )));
    for (const receipt of observed) if (receipt) receipts.push(receipt);
  }
  const { workItem } = selection;
  const result: FactoryBranchProjection = {
    outcomeId: factoryWorkItemKey(workItem), workItem, branch: selection.branch, baseRef: selection.baseRef,
    ...(workItem.provider === "linear" ? { issue: { ...workItem, source: "local_operator" as const } } : {}),
    authority: {
      source: "local_owner_git", runtimeInstanceId: getProcessRuntimeIdentity().instanceId,
      profile: resolveActiveProfileName(), observedAt: now(),
    },
    worktree: worktree?.path, stage: active ? "branch" : "parked", publication: "unobserved", headOid, baseOid, receipts,
  };
  if (selection.assessment && headOid && baseOid && headOid.length === baseOid.length) {
    result.assessment = {
      candidate: { issue: result.outcomeId, repository, branch: selection.branch },
      headSha: headOid, baseSha: baseOid, ...selection.assessment, evidence: [],
    };
  }
  return { candidate: result, baseBranch };
}

const standingDocument = /^docs\/(?:[a-z\d][a-z\d_-]*\/)*[a-z\d][a-z\d_-]*\.md$/;
const excludedDocument = /(^|[/_-])(access|acl|api|auth[a-z]*|backup[a-z]*|billing|ci|credential[a-z]*|deploy[a-z]*|dependency|destruct[a-z]*|disaster|helm|infra[a-z]*|irrevers[a-z]*|legal|licens[a-z]*|migrat[a-z]*|network[a-z]*|oauth|operator|payment[a-z]*|permission[a-z]*|polic[a-z]*|privacy|provision[a-z]*|release[a-z]*|restore[a-z]*|rollback[a-z]*|runbook[a-z]*|sandbox[a-z]*|schema[a-z]*|secret[a-z]*|secur[a-z]*|setup|sign[a-z]*|storage|token[a-z]*|ui|ux|webhook[a-z]*|workflow[a-z]*)(?=[/_.-]|$)/;
const sensitiveDocumentText = /\b(?:authenticat\w*|authoriz\w*|billing|credentials?|data loss|decommission\w*|delete (?:all|production|users?)|deploy\w*|infrastructure|migrat\w*|payment\w*|private key|production secrets?|rollback|rotate (?:keys?|tokens?)|security policy)\b/i;
const obviousSecret = /-----BEGIN [A-Z ]*PRIVATE KEY-----|github_pat_[\da-z_]{20,}|gh[pousr]_[\da-z]{20,}|sk-[\da-z_-]{20,}|(?<![A-Z0-9])(?:AKIA|ASIA)[A-Z0-9]{16}/i;

export function isFactoryStandingDocument(value: string): boolean {
  return standingDocument.test(value) && !excludedDocument.test(value);
}

/** Inspect the exact committed trees, including file modes and both sides of each text change. */
export async function readFactoryStandingDocuments(worktree: string, headOid: string, baseOid: string, allowedPaths: string[]) {
  const [ancestry, raw] = await Promise.all([
    git(worktree, ["merge-base", "--is-ancestor", baseOid, headOid]),
    git(worktree, ["diff", "--raw", "--no-abbrev", "--no-renames", "--no-ext-diff", "--ignore-submodules=none",
      "-z", baseOid, headOid, "--"], 8_192, false),
  ]);
  if (ancestry === undefined || !raw || !raw.endsWith("\0")) return undefined;
  const entries = raw.slice(0, -1).split("\0");
  if (entries.length % 2 !== 0 || entries.length > allowedPaths.length * 2) return undefined;
  const changes: { path: string; before: string; after: string }[] = [];
  for (let i = 0; i < entries.length; i += 2) {
    const entry = /^:100644 100644 ([a-f0-9]+) ([a-f0-9]+) M$/.exec(entries[i]!);
    const path = entries[i + 1]!;
    if (!entry || !isGitObjectId(entry[1]!) || !isGitObjectId(entry[2]!) || !allowedPaths.includes(path)) return undefined;
    changes.push({ path, before: entry[1]!, after: entry[2]! });
  }
  const contents = await Promise.all(changes.map(async (entry) => {
    const [before, after] = await Promise.all([entry.before, entry.after].map((oid) =>
      git(worktree, ["cat-file", "blob", oid], 4_096, false)));
    if (before === undefined || after === undefined) return undefined;
    const text = `${before}\n${after}`;
    if (/[\0\uFFFD]/.test(text) || obviousSecret.test(text) || sensitiveDocumentText.test(text)) return undefined;
    return { path: entry.path, before, after };
  }));
  if (contents.some((entry) => !entry)) return undefined;
  const change = JSON.stringify(contents);
  return change.length <= 4_096 ? change : undefined;
}
