import { nullable } from "./pwf3-checkouts";
import { backend, directory } from "./pwf3-navigation-fields";
import { acpRuntime, keyed } from "./pwf3-selected-detail";
import { array, bool, enumeration as one, integer, literal as lit, optional as opt, struct as row, text, u32, u53, union } from "./pwf3-schema";

const id = text(1024, 1);
const path = text(4096);
const body = text(64 * 1024);
const directoryKind = one("directory", "workspace", "unlinked");
const target = one("local", "remote");
const executionMode = one("default", "auto", "full-access");
const workMode = one("local", "worktree");
const base = { directoryKind, directoryLabel: path, directoryPath: opt(path), registeredAt: opt(u53),
  parentThreadId: opt(id), parentThreadBackend: opt(backend), parentThreadInstanceId: opt(id), parentThreadTitle: opt(path) };
const branch = row({ name: path, lastCommitAt: opt(u53), inUse: opt(bool) });
export const gitStatus = row({
  currentBranch: opt(path), defaultBranch: opt(path), upstreamBranch: opt(path), worktreeCreationAvailable: opt(bool),
  worktreeCreationUnavailableReason: opt(body), ahead: opt(u32), behind: opt(u32), branches: opt(array(path, 4096)),
  branchDetails: opt(array(branch, 4096)), baseBranches: opt(array(path, 4096)), baseBranchDetails: opt(array(branch, 4096)),
  recentCommits: opt(array(row({ sha: id, shortSha: id, committedAt: opt(u53), subject: path }), 512)),
  handoffBranches: opt(array(path, 4096)), originRepository: opt(path), remoteRepositories: opt(array(path, 256)),
  syncState: opt(one("in-sync", "ahead", "behind", "diverged", "untracked", "status-unavailable")),
  directoryMissing: opt(bool), statusUnavailableReason: opt(body),
});
export const ensure = row({
  ...base, gitStatusSourcePath: opt(path), gitStatus: opt(gitStatus), currentBranch: opt(path), preferredBackend: opt(backend),
});
const environment = {
  codexEnvironmentId: opt(id), codexEnvironmentActionId: opt(id), codexEnvironmentExecutionTarget: opt(target),
};
const model = {
  codexSkillProfileId: opt(nullable(id)), model: opt(id), reasoningEffort: opt(id), serviceTier: opt(id),
  fastMode: opt(bool), cyberAccessProgram: opt(one("standard", "daybreakBlue", "daybreakRed")), acpRuntime: opt(acpRuntime),
};
const defaults = {
  backend, executionMode, ...model, codexModelProviderId: opt(id),
  providerSettings: opt(keyed(row({ ...model, ...environment, executionMode: opt(executionMode), reasoningEffortsByModel: opt(keyed(id)) }))),
};
// No draft content, editor document, Agent or local attachment is part of a configuration.
const launchpad = row({
  ...defaults, workMode, ...base, ...environment, directoryKey: path, draftEditId: opt(id), createdAt: u53, updatedAt: u53,
  mcpConnectionIds: opt(array(id, 512)), mcpConnectionIdsFromDefaults: opt(bool), mcpProviderServersEnabled: opt(bool),
  hiddenFromDirectoryList: opt(lit(true)), settingsTouchedAt: opt(u53), tokenMiserEnabled: opt(bool), prAutoDispatchEnabled: opt(bool),
  messagingToolUpdateMode: opt(one("show_none", "show_less", "show_some", "show_more", "show_all")),
  branchName: opt(path), sourceThreadId: opt(id), codexEnvironmentSetupEnabled: opt(bool),
  codexEnvironmentOptions: opt(array(row({
    id, name: path, sourcePath: path, setupScript: opt(body), cleanupScript: opt(body), shell: opt(lit("powershell")),
    actions: array(row({ id, name: path, icon: opt(path), command: body, shell: opt(lit("powershell")) }), 256),
  }), 128)),
});
export const settings = row({ ...defaults, workMode: opt(workMode) });
export const ensured = row({ launchpad, defaults: settings, gitStatus: opt(nullable(gitStatus)), preferredBackendFallback: opt(backend) });
export const config = row({ defaults: opt(settings), launchpad: opt(launchpad), directoryGitStatus: opt(gitStatus) });
const thread = { backend, threadId: id };
export const attached = union(
  row({ ok: lit(true), ...thread, directory }),
  row({ ok: lit(false), ...thread, reason: one("inaccessible", "not-a-directory"), message: body }),
);
export const detached = union(
  row({ ok: lit(true), ...thread, directories: array(directory, 256) }),
  row({ ok: lit(false), ...thread, reason: one("not-found", "primary-directory", "last-directory", "not-attached"), message: body }),
);
export const creation = {
  operationId: id, directoryKey: path, backend: opt(backend), projectPath: opt(path), cwd: opt(path), title: opt(path),
  submittedAt: u53, startedAt: u53, updatedAt: u53, finishedAt: opt(u53), threadId: opt(id), error: opt(body),
  phase: one("preparing", "setup", "creating", "dispatching", "cancelling", "cancelled", "completed", "failed"),
  cancellable: bool, observedAt: opt(u53), stages: opt(array(row({
    id: one("worktree", "setup", "provider"), startedAt: u53, endedAt: opt(u53), outcome: opt(one("failed", "cancelled", "skipped")),
  }), 64)),
  setupProgress: opt(row({
    sequence: opt(u53), operationId: opt(id), startedAt: opt(u53), directoryKey: path, environmentId: id, environmentName: path,
    command: body, cwd: opt(path), phase: one("started", "stdout", "stderr", "completed", "failed"), chunk: opt(body),
    output: opt(body), exitCode: opt(integer(-2147483648, 2147483647)), durationMs: opt(u53), error: opt(body), at: u53,
  })),
};
