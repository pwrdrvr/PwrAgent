import path from "node:path";
import type {
  ThreadCommitPushPlan,
  ThreadGitActionRefusal,
  ThreadGitRemote,
} from "@pwragent/shared/contracts/thread-git-actions";
import { runGitCommand } from "./git-executable";
import {
  decideBranchSwitch,
  decideCommitAndPush,
  isAcceptableBranchName,
  pickDefaultRemote,
  parseBranchUpstream,
  type BranchSwitchState,
  type CommitPushState,
} from "./thread-git-action-rules";

/**
 * Runs Git in a directory and returns stdout. Rejects when Git exits
 * non-zero, with Git's stderr on the error. Tests pass a fake.
 */
export type ThreadGitRunner = (
  cwd: string,
  args: string[],
  options?: { timeoutMs?: number; input?: string },
) => Promise<string>;

const READ_TIMEOUT_MS = 15_000;
// Hooks run on commit, and a push waits on the network and credential helpers.
const WRITE_TIMEOUT_MS = 120_000;
const DRAFT_DIFF_LIMIT = 24_000;
const DRAFT_UNTRACKED_LIMIT = 40;

export const defaultThreadGitRunner: ThreadGitRunner = async (cwd, args, options) =>
  (await runGitCommand(cwd, args, {
    timeout: options?.timeoutMs ?? READ_TIMEOUT_MS,
    ...(options?.input !== undefined ? { input: options.input } : {}),
    maxBuffer: 1024 * 1024 * 16,
  })).stdout;

async function readOptional(
  git: ThreadGitRunner,
  cwd: string,
  args: string[],
  options?: { timeoutMs?: number; input?: string },
): Promise<string | undefined> {
  try {
    const value = (await git(cwd, args, options)).trim();
    return value || undefined;
  } catch {
    return undefined;
  }
}

const GIT_COMMIT_SHA_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

function buildPublishedCommitExclusionInput(
  commitShas: readonly string[] | undefined,
): string | undefined {
  if (!commitShas?.length) return undefined;
  const unique = [...new Set(
    commitShas
      .map((sha) => sha.trim().toLowerCase())
      .filter((sha) => GIT_COMMIT_SHA_RE.test(sha)),
  )].sort();
  return unique.length > 0 ? `${unique.map((sha) => `^${sha}`).join("\n")}\n` : undefined;
}

function gitFailureText(error: unknown): string {
  const stderr = (error as { stderr?: unknown })?.stderr;
  const text = typeof stderr === "string" && stderr.trim()
    ? stderr.trim()
    : error instanceof Error ? error.message : String(error);
  // The last lines carry Git's reason; hook output above them can run long.
  return text.split(/\r?\n/).filter((line) => line.trim()).slice(-4).join("\n");
}

function failed(prefix: string, error: unknown): ThreadGitActionRefusal {
  return { ok: false, reason: "failed", message: `${prefix} ${gitFailureText(error)}`.trim() };
}

// Short refs are display names. A tag named "feature" makes Git shorten
// refs/heads/feature to heads/feature, which would push a different branch.
function withinRef(ref: string | undefined, prefix: string): string | undefined {
  return ref?.startsWith(prefix) ? ref.slice(prefix.length) : undefined;
}

async function readCurrentBranch(git: ThreadGitRunner, cwd: string): Promise<string | undefined> {
  return withinRef(await readOptional(git, cwd, ["symbolic-ref", "--quiet", "HEAD"]), "refs/heads/");
}

/**
 * Changed and untracked files. "all" lists each file in a new directory, as
 * the rail's working-state count does; "normal" lists the directory once,
 * enough to tell whether there is anything.
 */
async function countChangedFiles(
  git: ThreadGitRunner,
  cwd: string,
  untracked: "normal" | "all" = "normal",
): Promise<number> {
  const status = await git(cwd, ["status", "--porcelain", `--untracked-files=${untracked}`]);
  return status.split("\n").filter((line) => line.trim()).length;
}

async function countConflictedFiles(git: ThreadGitRunner, cwd: string): Promise<number> {
  // One line per stage of each conflicted path: count the paths.
  const unmerged = await git(cwd, ["ls-files", "--unmerged", "-z"]);
  return new Set(unmerged.split("\0").filter(Boolean).map((entry) => entry.slice(entry.indexOf("\t") + 1))).size;
}

function normalizePath(value: string): string {
  return path.resolve(value).replace(/\\/g, "/").replace(/\/+$/, "");
}

/** The worktree, other than `cwd`'s own, that has `branch` checked out. */
async function findBranchWorktree(
  git: ThreadGitRunner,
  cwd: string,
  branch: string,
): Promise<string | undefined> {
  const top = await readOptional(git, cwd, ["rev-parse", "--show-toplevel"]);
  const listing = await readOptional(git, cwd, ["worktree", "list", "--porcelain"]);
  if (!listing) return undefined;
  let worktree: string | undefined;
  for (const line of listing.split("\n")) {
    if (line.startsWith("worktree ")) worktree = line.slice("worktree ".length).trim();
    else if (line.trim() === `branch refs/heads/${branch}` && worktree
      && (!top || normalizePath(worktree) !== normalizePath(top))) {
      return worktree;
    }
  }
  return undefined;
}

export async function readBranchSwitchState(
  git: ThreadGitRunner,
  cwd: string,
  target: string,
): Promise<BranchSwitchState> {
  const currentBranch = await readCurrentBranch(git, cwd);
  if (currentBranch === target || !isAcceptableBranchName(target)) {
    return { currentBranch, targetExists: currentBranch === target, dirty: false };
  }
  const targetExists = await readOptional(git, cwd, ["rev-parse", "--verify", "--quiet", `refs/heads/${target}`]) !== undefined;
  return {
    currentBranch,
    targetExists,
    targetCheckedOutAt: targetExists ? await findBranchWorktree(git, cwd, target) : undefined,
    dirty: (await countChangedFiles(git, cwd)) > 0,
  };
}

export async function switchCheckoutBranch(
  git: ThreadGitRunner,
  cwd: string,
  target: string,
): Promise<{ ok: true; branch: string; switched: boolean } | ThreadGitActionRefusal> {
  let state: BranchSwitchState;
  try {
    state = await readBranchSwitchState(git, cwd, target);
  } catch (error) {
    return failed("Could not read this checkout.", error);
  }
  const decision = decideBranchSwitch(target, state);
  if (decision.kind === "refuse") return { ok: false, reason: decision.reason, message: decision.message };
  if (decision.kind === "unchanged") return { ok: true, branch: target, switched: false };
  try {
    // `--no-guess`: only the local branch the rules checked, never a new
    // branch Git would create from a remote of the same name.
    await git(cwd, ["switch", "--no-guess", target], { timeoutMs: WRITE_TIMEOUT_MS });
  } catch (error) {
    return failed(`Could not switch to ${target}.`, error);
  }
  return { ok: true, branch: target, switched: true };
}

async function readRemoteNames(git: ThreadGitRunner, cwd: string): Promise<string[]> {
  return ((await readOptional(git, cwd, ["remote"])) ?? "")
    .split("\n").map((name) => name.trim()).filter(Boolean);
}

async function readUpstream(git: ThreadGitRunner, cwd: string, branch: string, names: readonly string[]) {
  // A custom fetch refspec can put the tracking ref anywhere. Ask Git for
  // the remote and the source ref instead of parsing the local destination.
  const ref = `refs/heads/${branch}`;
  const row = await readOptional(git, cwd, [
    "for-each-ref", "--count=1", "--format=%(refname)%09%(upstream:remotename)%09%(upstream:remoteref)", ref,
  ]);
  return row ? parseBranchUpstream(row, ref, names) : undefined;
}

async function countUnpushedCommits(
  git: ThreadGitRunner,
  cwd: string,
  name: string,
  exclusionInput?: string,
): Promise<number> {
  const args = ["rev-list", "--ignore-missing", "--count", "HEAD", "--not", `--remotes=${name}`];
  const count = exclusionInput
    ? (await readOptional(git, cwd, [...args, "--stdin"], { input: exclusionInput }))
      ?? (await readOptional(git, cwd, args))
    : await readOptional(git, cwd, args);
  const unpushed = Number.parseInt(count ?? "0", 10);
  return Number.isFinite(unpushed) ? unpushed : 0;
}

async function readRemotes(
  git: ThreadGitRunner,
  cwd: string,
  acceptedPushedCommitShas?: readonly string[],
): Promise<ThreadGitRemote[]> {
  const names = await readRemoteNames(git, cwd);
  const hasHead = await readOptional(git, cwd, ["rev-parse", "--verify", "--quiet", "HEAD"]) !== undefined;
  const exclusionInput = buildPublishedCommitExclusionInput(acceptedPushedCommitShas);
  const remotes: ThreadGitRemote[] = [];
  for (const name of names) {
    const url = await readOptional(git, cwd, ["remote", "get-url", "--push", name]);
    const unpushedCommits = hasHead ? await countUnpushedCommits(git, cwd, name, exclusionInput) : 0;
    remotes.push({ name, ...(url ? { url } : {}), unpushedCommits });
  }
  return remotes;
}

async function readDefaultBranch(
  git: ThreadGitRunner,
  cwd: string,
  remotes: readonly ThreadGitRemote[],
): Promise<string | undefined> {
  for (const remote of remotes) {
    const prefix = `refs/remotes/${remote.name}/`;
    const head = await readOptional(git, cwd, ["symbolic-ref", "--quiet", `${prefix}HEAD`]);
    const branch = withinRef(head, prefix);
    if (branch) return branch;
  }
  for (const candidate of ["main", "master"]) {
    if (await readOptional(git, cwd, ["rev-parse", "--verify", "--quiet", `refs/heads/${candidate}`])) return candidate;
  }
  return undefined;
}

export type CommitPushPlanOptions = {
  acceptedPushedCommitShas?: readonly string[];
};

export async function readCommitPushPlan(
  git: ThreadGitRunner,
  cwd: string,
  options: CommitPushPlanOptions = {},
): Promise<ThreadCommitPushPlan> {
  const branch = await readCurrentBranch(git, cwd);
  const remotes = await readRemotes(git, cwd, options.acceptedPushedCommitShas);
  const upstream = branch ? await readUpstream(git, cwd, branch, remotes.map((remote) => remote.name)) : undefined;
  const defaultBranch = await readDefaultBranch(git, cwd, remotes);
  const defaultRemote = pickDefaultRemote(remotes, upstream);
  return {
    ...(branch ? { branch } : {}),
    ...(defaultBranch ? { defaultBranch } : {}),
    ...(upstream ? { upstream } : {}),
    remotes,
    ...(defaultRemote ? { defaultRemote } : {}),
    changedFiles: await countChangedFiles(git, cwd, "all"),
    conflictedFiles: await countConflictedFiles(git, cwd),
  };
}

export async function commitAndPushCheckout(
  git: ThreadGitRunner,
  cwd: string,
  request: { message: string; remote: string },
  options: CommitPushPlanOptions = {},
): Promise<{ ok: true; branch: string; remote: string; commit?: string } | (ThreadGitActionRefusal & { commit?: string })> {
  let state: CommitPushState;
  try {
    // Only the preview needs URLs, default branches and counts for every
    // remote. A write needs history only for a push without a new commit.
    const branch = await readCurrentBranch(git, cwd);
    const remoteNames = await readRemoteNames(git, cwd);
    const upstream = branch ? await readUpstream(git, cwd, branch, remoteNames) : undefined;
    const changedFiles = await countChangedFiles(git, cwd, "all");
    const conflictedFiles = await countConflictedFiles(git, cwd);
    const hasUnpushedCommits = changedFiles === 0 && conflictedFiles === 0
      && branch !== undefined && remoteNames.includes(request.remote)
      && await countUnpushedCommits(
        git, cwd, request.remote, buildPublishedCommitExclusionInput(options.acceptedPushedCommitShas),
      ) > 0;
    state = { branch, upstream, remoteNames, hasUnpushedCommits, changedFiles, conflictedFiles };
  } catch (error) {
    return failed("Could not read this checkout.", error);
  }
  const decision = decideCommitAndPush(request, state);
  if (decision.kind === "refuse") return { ok: false, reason: decision.reason, message: decision.message };
  const branch = state.branch!;
  let commit: string | undefined;
  if (decision.commit) {
    // The index as the operator left it, so a commit a hook rejects does not
    // leave every change staged in its place.
    const indexTree = await readOptional(git, cwd, ["write-tree"]);
    try {
      await git(cwd, ["add", "--all"], { timeoutMs: WRITE_TIMEOUT_MS });
      // The message goes as one argument; Git keeps its blank-line body.
      await git(cwd, ["commit", "--message", request.message.trim()], { timeoutMs: WRITE_TIMEOUT_MS });
    } catch (error) {
      if (indexTree) await readOptional(git, cwd, ["read-tree", indexTree]);
      return failed("The commit failed.", error);
    }
    commit = await readOptional(git, cwd, ["rev-parse", "--short", "HEAD"]);
  }
  try {
    await git(cwd, [
      "push",
      ...(decision.setUpstream ? ["--set-upstream"] : []),
      "--",
      decision.remote,
      decision.refspec,
    ], { timeoutMs: WRITE_TIMEOUT_MS });
  } catch (error) {
    return {
      ...failed(commit ? `Committed ${commit}, but the push to ${decision.remote} failed.` : `The push to ${decision.remote} failed.`, error),
      ...(commit ? { commit } : {}),
    };
  }
  return { ok: true, branch, remote: decision.remote, ...(commit ? { commit } : {}) };
}

/**
 * Commits working-tree changes locally without pushing to any remote.
 * When HEAD is detached and `branchName` is provided, creates and switches to that
 * branch first so PR-late work stays on a named local branch.
 */
export async function commitCheckoutOnly(
  git: ThreadGitRunner,
  cwd: string,
  request: { message: string; branchName?: string },
): Promise<{ ok: true; branch?: string; commit: string; headOid: string } | ThreadGitActionRefusal> {
  const message = request.message.trim();
  if (!message) {
    return { ok: false, reason: "message_required", message: "Enter a commit message." };
  }
  let plan: ThreadCommitPushPlan;
  try {
    plan = await readCommitPushPlan(git, cwd);
  } catch (error) {
    return failed("Could not read this checkout.", error);
  }
  if (plan.conflictedFiles > 0) {
    return {
      ok: false,
      reason: "conflicted",
      message: "Resolve merge or rebase conflicts before committing.",
    };
  }
  if (plan.changedFiles === 0) {
    return { ok: false, reason: "nothing_to_push", message: "There are no uncommitted changes." };
  }

  let branch = plan.branch;
  if (!branch && request.branchName?.trim()) {
    const requested = request.branchName.trim();
    if (!isAcceptableBranchName(requested)) {
      return { ok: false, reason: "invalid", message: `"${requested}" is not a valid branch name.` };
    }
    try {
      await git(cwd, ["switch", "-c", requested], { timeoutMs: WRITE_TIMEOUT_MS });
      branch = requested;
    } catch (error) {
      return failed(`Could not create branch ${requested}.`, error);
    }
  }

  const indexTree = await readOptional(git, cwd, ["write-tree"]);
  try {
    await git(cwd, ["add", "--all"], { timeoutMs: WRITE_TIMEOUT_MS });
    await git(cwd, ["commit", "--message", message], { timeoutMs: WRITE_TIMEOUT_MS });
  } catch (error) {
    if (indexTree) await readOptional(git, cwd, ["read-tree", indexTree]);
    return failed("The commit failed.", error);
  }
  const headOid = (await readOptional(git, cwd, ["rev-parse", "HEAD"])) ?? "";
  const commit = (await readOptional(git, cwd, ["rev-parse", "--short", "HEAD"])) ?? headOid.slice(0, 7);
  return { ok: true, ...(branch ? { branch } : {}), commit, headOid };
}

export async function abortCheckoutRebase(
  git: ThreadGitRunner,
  cwd: string,
): Promise<{ ok: true } | ThreadGitActionRefusal> {
  try {
    await git(cwd, ["rebase", "--abort"], { timeoutMs: WRITE_TIMEOUT_MS });
    return { ok: true };
  } catch (error) {
    return failed("Could not abort rebase.", error);
  }
}

/**
 * What a helper model reads to draft a commit message: the diff against
 * HEAD, cut to a budget, the names of untracked files, and the latest
 * subjects so the draft matches the repository's style.
 */
export async function readCommitDraftMaterial(
  git: ThreadGitRunner,
  cwd: string,
): Promise<{ branch?: string; stat: string; diff: string; truncated: boolean; untracked: string[]; recentSubjects: string[] }> {
  const hasHead = await readOptional(git, cwd, ["rev-parse", "--verify", "--quiet", "HEAD"]) !== undefined;
  const base = hasHead ? ["HEAD"] : ["--cached"];
  const stat = (await readOptional(git, cwd, ["diff", "--no-color", "--no-ext-diff", "--stat", ...base])) ?? "";
  const fullDiff = (await readOptional(git, cwd, ["diff", "--no-color", "--no-ext-diff", ...base])) ?? "";
  const untracked = ((await readOptional(git, cwd, ["ls-files", "--others", "--exclude-standard"])) ?? "")
    .split("\n").map((line) => line.trim()).filter(Boolean);
  const recentSubjects = hasHead
    ? ((await readOptional(git, cwd, ["log", "-n", "8", "--format=%s"])) ?? "").split("\n").filter(Boolean)
    : [];
  return {
    branch: await readCurrentBranch(git, cwd),
    stat,
    diff: fullDiff.slice(0, DRAFT_DIFF_LIMIT),
    truncated: fullDiff.length > DRAFT_DIFF_LIMIT,
    untracked: untracked.slice(0, DRAFT_UNTRACKED_LIMIT),
    recentSubjects,
  };
}

export const COMMIT_MESSAGE_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["subject", "body"],
  properties: {
    subject: { type: "string" },
    body: { type: "string" },
  },
} as const;

export function buildCommitDraftPrompt(material: Awaited<ReturnType<typeof readCommitDraftMaterial>>): {
  system: string;
  prompt: string;
} {
  return {
    system: [
      "You write a git commit message for the operator's uncommitted changes.",
      "subject: one line, imperative mood, at most 72 characters, no trailing period.",
      "Follow the style of the recent subjects when they share one, such as a",
      "conventional-commit prefix like \"fix(desktop): \".",
      "body: a few short lines on what changed and why, wrapped at 72 columns,",
      "or an empty string when the subject says enough.",
      "Describe only what the diff shows. Never invent issue numbers or names.",
      "Return JSON matching the schema exactly.",
    ].join("\n"),
    prompt: [
      material.branch ? `Branch: ${material.branch}` : "Branch: (detached HEAD)",
      material.recentSubjects.length > 0
        ? `Recent subjects:\n${material.recentSubjects.map((subject) => `- ${subject}`).join("\n")}`
        : "",
      material.untracked.length > 0
        ? `New files:\n${material.untracked.map((file) => `- ${file}`).join("\n")}`
        : "",
      material.stat ? `Diff summary:\n${material.stat}` : "",
      material.diff
        ? `Diff${material.truncated ? " (cut short)" : ""}:\n${material.diff}`
        : "",
    ].filter(Boolean).join("\n\n"),
  };
}

/** Joins the helper's answer into a message, or undefined when it has no subject. */
export function formatDraftedCommitMessage(object: unknown): string | undefined {
  if (typeof object !== "object" || object === null) return undefined;
  const record = object as { subject?: unknown; body?: unknown };
  const subject = typeof record.subject === "string" ? record.subject.trim().split(/\r?\n/)[0]?.trim() : "";
  if (!subject) return undefined;
  const body = typeof record.body === "string" ? record.body.trim() : "";
  return body ? `${subject}\n\n${body}` : subject;
}
