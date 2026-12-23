import type { FactoryPeerConfigureRequest, FactoryPeerConfigureResponse, FactoryPeerStatusRequest,
  FactoryPeerStatusResponse } from "../factory-fleet";
import type { FactoryPeerDispatchRequest, FactoryPeerDispatchResponse } from "../factory-dispatch";
import { backend } from "./pwf3-navigation-fields";
import { usd } from "./pwf3-selected-detail";
import { array, bool, enumeration as one, literal as lit, optional as opt, struct as row,
  text, u53, union, type Schema } from "./pwf3-schema";

const id = text(512, 1);
const label = text(4096);
const detail = text(32768);
const grant = one("track_project", "pr_late", "route_jev", "observe_merge", "open_ready_pr", "repair_push", "semi_auto");
const grants = array(grant, 7);
const condition = one("allow", "avoid", "decline");
const plan = {
  mode: one("available", "draining", "unavailable"), modeUntil: opt(u53), note: opt(label),
  periods: array(row({ id, kind: one("offline", "sleep", "departure"), startsAt: u53, endsAt: opt(u53), label: opt(label) }), 32),
  drainLeadMinutes: u53, onBattery: condition, onMetered: condition, meteredOverride: opt(bool),
};
const availability = row({ revision: u53, updatedAt: u53, ...plan });
const workflow = row({ repositoryKey: id, revision: u53, updatedAt: u53, updatedByInstanceId: id,
  members: array(id, 32), grants, dailyBudgetUsd: usd });
const share = row({ repositoryKey: id, usd, ceilingUsd: usd, refineryEpoch: u53, sequence: u53, coordinatorId: id });
const project = row({
  repositoryKey: id, ownerProjectKey: opt(label), label: opt(label), desired: opt(workflow), share: opt(share),
  settings: opt(row({ applied: grants, remaining: array(row({ grant, reason: label }), 32) })),
  spend: row({ day: id, usedUsd: usd, limitUsd: usd }), error: opt(detail),
});
export const fleetRequest: Schema<FactoryPeerStatusRequest> = row({ repositoryKeys: array(id, 50), includeSettings: opt(bool) });
export const fleetStatus: Schema<FactoryPeerStatusResponse> = row({
  instanceId: id, instanceLabel: label, sampledAt: u53,
  availability: row({ plan: availability, conditions: opt(row({ sampledAt: u53, onBattery: opt(bool), onMetered: opt(bool) })) }),
  enrollment: opt(row({ grants, dailySpendUsd: usd, costsConfirmed: bool })), projects: array(project, 50),
});
export const fleetConfiguration: Schema<FactoryPeerConfigureRequest> = union(
  row({ operation: lit("availability"), expectedRevision: u53, plan: row(plan) }),
  row({ operation: lit("workflow"), workflow, announce: opt(bool) }),
  row({ operation: lit("holders"), repositoryKey: id, holders: array(row({ repositoryKey: id, workItemKey: id,
    holderInstanceId: opt(id), holderLabel: opt(label), coordinatorId: id, refineryEpoch: u53, updatedAt: u53 }), 500) }),
  row({ operation: lit("share"), share, replacesSequence: u53, workflowKey: id }),
);
export const fleetConfigured: Schema<FactoryPeerConfigureResponse> = union(
  row({ ok: lit(true), availability: opt(availability), project: opt(project) }),
  row({ ok: lit(false), reason: one("not_enrolled", "not_coordinator", "stale", "no_checkout", "contained"), detail }),
);
export const fleetDispatch: Schema<FactoryPeerDispatchRequest> = union(
  row({ operation: lit("settle"), dispatchKey: id }),
  row({ operation: lit("start"), dispatchKey: id, repositoryKey: id, workItemKey: id, action: id, refineryEpoch: u53,
    backend, workMode: one("worktree", "local"), branchName: opt(id), prompt: text(1600000, 1),
    existingThread: opt(row({ backend, threadId: id })), requireExistingThread: opt(bool),
    requiresContainment: opt(bool), ignoreSoftAvailability: opt(bool) }),
);
export const fleetDispatched: Schema<FactoryPeerDispatchResponse> = union(
  row({ status: lit("started"), backend, threadId: id, worktreePath: opt(label), alreadyStarted: opt(bool) }),
  row({ status: lit("in_progress") }), row({ status: lit("not_started") }),
  row({ status: lit("refused"), reason: one("not_coordinator", "not_enrolled", "not_accepting_work",
    "no_checkout", "isolation_unavailable", "key_retired", "start_failed"), detail }),
);
