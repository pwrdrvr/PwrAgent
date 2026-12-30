import { PWRAGENT_TOOL_NAMESPACE } from "@pwragent/shared/contracts/agent-tools";
import type { AppServerThreadSummary } from "@pwragent/shared/contracts/normalized-app-server";
import { canonicalizeNavigationPath } from "@pwragent/shared/directory-navigation";
import {
  approvableSetupGrants, missingSetupInputs, replaceableSetupWorker, setupNeedsInput, setupNextStep,
  type FactorySetupBlocker, type FactorySetupGrant, type FactorySetupRemedy, type SetupDiscovery, type SetupProposal, type SetupProposalRequester,
} from "@pwragent/shared/setup-proposal";
import { selectionProperties } from "./factory-model-schema";
import { redactSecretStringValue } from "../util/redact-mcp-tool-args";
import { agentToolFailure, agentToolSuccess, type AgentToolCallContext, type AgentToolDefinition } from "./agent-tool-definition";

export type SetupProposalBridge = {
  requester: SetupProposalRequester;
  readThread: (caller: Pick<AgentToolCallContext, "backend" | "threadId">) =>
    Pick<AppServerThreadSummary, "linkedDirectories"> | undefined;
};

const projectKey = {
  type: "string", minLength: 1, maxLength: 512, pattern: "^directory:.+",
  description: "Exact linked directory:… key. Optional for discovery when only one project is linked.",
};
const preferences = {
  type: "object", additionalProperties: false,
  description: "Propose PR Late settings. Only operator-requested USD amounts. No attestation or grants. Merge needs separate opt-in.",
  properties: {
    ...selectionProperties,
    dailyUsd: { type: "number", exclusiveMinimum: 0 },
    decisionMaxUsd: { type: "number", exclusiveMinimum: 0 },
    turnMaxUsd: { type: "number", minimum: 0 },
    codingBudgetMode: { type: "string", enum: ["capped", "unlimited"] },
    semiAuto: { type: "boolean" }, autoMergeLow: { type: "boolean" },
  },
};
const proposalId = {
  type: "string", pattern: "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$",
};
const uuid = new RegExp(proposalId.pattern);
const operations = {
  setup_discover: "Inspect how to configure PwrAgent on this machine, including settings changes, prerequisites and the Agent candidate (possibly none). Read only.",
  setup_request: "Request one Setup Proposal for operator review from this thread. Does not approve, grant access or apply settings.",
  setup_status: "Read this thread's Setup Proposal status and actual settings readback by proposal ID.",
} as const satisfies Record<`setup_${keyof Pick<SetupProposalRequester, "discover" | "request" | "status">}`, string>;

const allows: Record<FactorySetupGrant, string> = {
  model_plan: "Save the reviewed role models and options. Changing the plan clears prior cost guarantees",
  coding_turns: "Confirm the maximum cost per coding turn, or disable the Factory dollar budget for eligible subscription coding turns",
  track_project: "Track this project in Factory",
  pr_late: "Use PR Late for eligible linked branches",
  route_jev: "Use Jev for project recovery and risk classifications",
  observe_merge: "Observe merges only",
  open_ready_pr: "Open one ready PR automatically",
  repair_push: "Push repairs to a PR branch automatically",
  semi_auto: "Run PR Late semi-automatically within the daily budget",
  daily_spend: "Set the project's daily spending limit to an amount the operator enters",
  decision_calls: "Pay for recovery and risk classifications within the daily limit. No coding turn, publication or merge",
  auto_merge_low: "Merge a low-risk PR automatically after fresh checks and required approvals",
};

/** The card has a button for each of these. Named here so a thread can point the operator to it. */
const remedies: Record<FactorySetupRemedy, string> = {
  project_setup: "Models and costs, from the Setup Proposal card",
  factory: "Factory",
  decision_account: "Settings, Models, Jev",
  github: "Settings, Git, Agent forge tools",
  pr_automation: "Settings, Git, Pull request automation",
  skills: "Settings, Models, Codex skills",
};

const nextSteps = {
  approve: "The operator can approve the listed changes in the Setup Proposal card.",
  resolve_blockers: "None of the remaining changes can be approved yet. The operator resolves the missing inputs, then checks again in the card.",
  refresh: "This version can no longer be approved. The operator can request a current one in the card.",
  wait: "The approved changes are being applied.",
  none: "Nothing is waiting for the operator.",
  request: "Call setup_request to ask the operator to review this.",
} as const;

/** One summary of what is effective, what can be approved and what is missing. It describes authority and grants none. */
function preview(result: SetupDiscovery | SetupProposal) {
  const { plan, worker } = result;
  const proposal = "status" in result ? result : undefined;
  // A standing offer to edit a positive limit needs no review until a different amount is requested.
  const settled = !plan.requiredGrants.length && !plan.prerequisites.length
    && !plan.optIns?.some(({ grant, before }) => grant !== "daily_spend" || !before
      || (plan.preferences?.dailyUsd !== undefined && plan.preferences.dailyUsd !== before));
  // A request made now could not be approved, so the thread must not send one.
  const waiting = worker && !replaceableSetupWorker(worker) ? worker : undefined;
  const next = proposal ? setupNextStep(proposal)
    : waiting && !settled ? waiting.state === "unavailable" ? "refresh" : "none"
      : setupNeedsInput(plan) ? "resolve_blockers" : settled ? "none" : "request";
  const nextStepDetail = waiting && (proposal ? proposal.status === "failed" : !settled) ? waiting.message
    : worker && !waiting && (next === "approve" || next === "request") ? worker.message + " " + nextSteps[next]
      : nextSteps[next];
  const outcome = proposal?.outcome;
  const describe = (grant: FactorySetupGrant) => ({
    grant, allows: allows[grant], changes: plan.changes.filter((change) => change.grant === grant)
      .map(({ setting, before, after }) => ({ setting, before, after })),
  });
  const missing = (blockers: FactorySetupBlocker[]) => blockers.map(({ grant, reason, kind, remedy }) => ({
    grant, reason, ...(kind ? { kind } : {}), ...(remedy ? { resolveIn: remedies[remedy] } : {}),
  }));
  return {
    project: { projectKey: plan.projectKey, repository: plan.repositoryKey ?? null, machine: plan.instanceLabel ?? plan.instanceId },
    modelPlan: plan.info?.find(({ setting }) => setting === "Models and accounts")?.value ?? null,
    nextStep: next,
    nextStepDetail,
    ...(outcome ? {
      approved: proposal.approvedGrants,
      verified: { status: outcome.status, at: proposal.readbackAt ?? null, settings: outcome.readback },
      remaining: missing(outcome.remaining),
    } : {
      canApprove: approvableSetupGrants(plan).map(describe),
      missing: missing(missingSetupInputs(plan)),
      // Never implied by the changes above, by a role or by text in a thread.
      separateChoices: (plan.optIns ?? []).map(({ grant, setting, before, after }) => ({
        grant, allows: allows[grant], changes: [{ setting, before, after }],
      })),
    }),
    ...(proposal?.applied ? { alreadyApplied: {
      version: proposal.applied.version, grants: proposal.applied.grants, at: proposal.applied.readbackAt ?? null,
    } } : {}),
  };
}

const success = (result: SetupDiscovery | SetupProposal) => agentToolSuccess({ preview: preview(result), ...result });

export function setupTools(bridge?: SetupProposalBridge): AgentToolDefinition[] {
  if (!bridge) return [];
  return Object.entries(operations).map(([name, description]) => {
    const status = name === "setup_status";
    const field = status ? "proposalId" : "projectKey";
    const required = name !== "setup_discover";
    return {
      name, description, namespace: PWRAGENT_TOOL_NAMESPACE, deferLoading: true, scriptAvailable: false,
      annotations: { readOnlyHint: name !== "setup_request" },
      inputSchema: {
        type: "object", properties: status ? {
          proposalId, version: { type: "integer", minimum: 1, description: "Exact version named by a setup report. Omit for current status." },
        } : { projectKey, preferences },
        required: required ? [field] : [], additionalProperties: false,
      },
      async dispatch(args, context) {
        if (context.source === "script" || !context.turnId) {
          return agentToolFailure({ code: "forbidden", message: "Setup requires a live thread turn." });
        }
        const { backend, threadId, turnId } = context;
        const caller = { backend, threadId, turnId };
        const provided = Object.hasOwn(args, field);
        const value = provided ? args[field] : undefined;
        if (Object.keys(args).some(key => key !== field && key !== (status ? "version" : "preferences"))
          || ((required || provided) && (typeof value !== "string" || !value || value !== value.trim()))) {
          return agentToolFailure({ code: "invalid_arguments", message: "Expected only " + field + "." });
        }
        try {
          if (status) {
            if (typeof value !== "string" || !uuid.test(value)) {
              return agentToolFailure({ code: "invalid_arguments", message: "Expected a proposal UUID." });
            }
            if (Object.hasOwn(args, "version")) {
              const version = args.version;
              if (typeof version !== "number" || !Number.isSafeInteger(version) || version < 1) {
                return agentToolFailure({ code: "invalid_arguments", message: "Expected a positive proposal version." });
              }
              return success(await bridge.requester.status(caller, value, version));
            }
            return success(await bridge.requester.status(caller, value));
          }
          // Use the owning checkout, never a worktree CWD, a role, or the first of several links.
          const links = bridge.readThread(caller)?.linkedDirectories ?? [];
          const keys = new Set<string>();
          for (const { path } of links) {
            const canonical = path ? canonicalizeNavigationPath(path) : "";
            if (canonical) keys.add("directory:" + canonical);
          }
          const key = value ?? (keys.size === 1 ? keys.values().next().value : undefined);
          if (typeof key !== "string" || key !== key.trim() || key.length > projectKey.maxLength || !keys.has(key)) {
            return agentToolFailure({
              code: "invalid_arguments",
              message: keys.size ? "Select an exact linked projectKey." : "Link a project to this thread first.",
              data: { projectKeys: [...keys] },
            });
          }
          if (Object.hasOwn(args, "preferences")) {
            const { setupPreferences } = await import("./factory-project-setup-validation");
            const input = setupPreferences.safeParse(args.preferences);
            if (!input.success) return agentToolFailure({ code: "invalid_arguments", message: input.error.message });
            return success(name === "setup_request"
              ? await bridge.requester.request(caller, key, input.data)
              : await bridge.requester.discover(caller, key, input.data));
          }
          return success(name === "setup_request"
            ? await bridge.requester.request(caller, key)
            : await bridge.requester.discover(caller, key));
        } catch (error) {
          return agentToolFailure({ code: "setup_failed", message: error instanceof Error
            ? redactSecretStringValue(error.message).slice(0, 512) : "Setup request failed." });
        }
      },
    };
  });
}
