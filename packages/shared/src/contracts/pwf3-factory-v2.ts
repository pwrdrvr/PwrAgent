import { backend } from "./pwf3-navigation-fields";
import { array, bool, enumeration as one, literal as lit, optional as opt, struct as row, text, u32, u53 } from "./pwf3-schema";

const id = text(1024, 1);
const label = text(4096);
const body = text(32768);
const thread = { backend, threadId: id };
const local = { projectKey: id, ...thread, ownerProjectKey: opt(id) };
const mode = one("auto", "pinned", "disabled");
const configurable = one("off", "observe", "semi_auto");
const assignment = row({
  repositoryKey: id, mode, hostInstanceId: opt(id), hostLabel: opt(label), epoch: u53, updatedAt: u53, updatedByInstanceId: opt(id),
});
const authority = {
  mode, authorized: bool, role: one("primary", "standby", "disabled"), epoch: u53,
  reason: one("standalone_local", "pinned_local", "pinned_remote", "elected_auto", "elected_remote", "peer_offline_in_auto",
    "local_ineligible", "refinery_disabled"),
  activeHostInstanceId: opt(id), activeHostLabel: opt(label),
};
const policy = row({
  repositoryKey: id, ownerProjectKey: id, projectLabel: label, effectiveMode: one("off", "observe", "semi_auto", "enforce"),
  localMode: configurable, policySource: one("local", "repo", "default"), repoPolicyFound: bool, tracked: bool,
  refinery: opt(row({ ...authority, assignment: opt(assignment) })),
});
export const projects = row({
  projects: array(row({
    repositoryKey: id, origin: row({ owner: id, repository: id }), label, ownerProjectKey: id, tracked: bool,
    lastActivityAt: opt(u53), recentThreadCount: opt(u32), activeThreadCount: opt(u32), linkedPrCount: opt(u32),
  }), 1024), truncated: opt(bool),
});
export const policies = row({
  instanceId: id, instanceLabel: label, refineryEligible: bool, isAlwaysOn: opt(bool), machineId: opt(id), isOutpost: opt(bool),
  effectiveRole: opt(one("full", "contained")), isContainedOutpost: opt(bool), policies: array(policy, 1024),
});
export const setMode = row({ repositoryKey: id, mode: configurable, ownerProjectKey: opt(id) });
export const modeResult = row({ ok: lit(true), policy });
export const sync = row({ assignment });
export const synced = row({ ok: lit(true), accepted: bool, effectiveAssignment: assignment,
  authority: row({ repositoryKey: id, ...authority, detail: body }) });
export const advance = row({
  ...local, stepId: id, override: opt(one("open_pr_now", "skip", "continue_gate", "continue_without_fixing",
    "abort_rebase", "hold", "release_hold", "commit_only")),
  commitMessage: opt(label), branchName: opt(id), draft: opt(bool),
  verifyRetry: opt(row({ headOid: id, baseOid: id, policyKey: id, failedAt: u53 })),
});
export const advanced = row({
  ok: lit(true), action: id, prNumber: opt(u32), prUrl: opt(label), commit: opt(id), warnings: opt(array(body, 256)),
});
export const open = row({
  ...local, draft: opt(bool), title: opt(label), body: opt(body), branchName: opt(id), ignoreBehindBase: opt(bool),
});
export const opened = row({ ok: lit(true), prNumber: u32, prUrl: label, branch: id, headOid: id });
const action = one("dispatch", "dismiss", "set_loop", "pause", "resume");
export const control = row({
  ...local, action, prKey: opt(id), prNumber: opt(u32), prUrl: opt(label), mergeCommitSha: opt(id),
  loopEnabled: opt(bool), pauseDurationMs: opt(u53), automatic: opt(bool),
});
export const controlled = row({
  ok: lit(true), action, status: one("dispatched", "already_handled", "dismissed", "thread_busy", "ineligible", "updated"),
  prKey: opt(id), prNumber: opt(u32), turnId: opt(id), waveCount: opt(u32), record: opt(row({
    ...thread, loopEnabled: bool, pausedUntil: opt(u53), waveCount: u32, updatedAt: u53,
    handledPrs: array(row({
      prKey: id, prNumber: u32, prUrl: opt(label), mergeCommitSha: opt(id), status: one("dispatched", "dismissed", "failed"),
      at: u53, wave: opt(u32), turnId: opt(id), error: opt(body),
    }), 32),
  })),
});
