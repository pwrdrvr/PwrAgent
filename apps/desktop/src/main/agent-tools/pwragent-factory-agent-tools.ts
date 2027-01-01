import { portfolioSchema } from "./factory-portfolio-schema";
import { FACTORY_EXECUTION_TARGETS } from "@pwragent/shared/factory-placement";
import {
  FACTORY_WORKFLOW_STEP_KINDS, FACTORY_WORKFLOW_GATES, FACTORY_OPEN_PR_AUTHORITIES,
  MAX_FACTORY_WORKFLOW_STEP_LABEL_LENGTH, MAX_FACTORY_WORKFLOW_BADGE_LENGTH, MAX_FACTORY_PROMPT_TEXT_LENGTH,
} from "@pwragent/shared/factory-workflow";
import {
  FACTORY_ADVANCE_DIRECTIONS,
  FACTORY_MERGE_METHODS,
  PWRAGENT_FACTORY_OPERATION_NAMES,
  type AssessFactoryPrToolArgs,
  type FactoryAdvanceDirection,
  type FactoryMergeMethod,
  type FocusFactoryItemToolArgs,
  type MergeFactoryPrToolArgs,
  type PrepareFactoryPrToolArgs,
  type PwrAgentFactoryOperationName,
  type PwrAgentFactoryRequest,
  type PwrAgentFactoryResponse,
  type ReadFactoryPrEvidenceToolArgs,
  type ReadFactoryStateToolArgs,
  type ReviewFactoryPrToolArgs,
  type ScheduleFactoryMergeAfterReadyToolArgs,
} from "@pwragent/shared/contracts/factory-tools";
import {
  OPERATOR_FOCUS_FACTORY_MODES,
  type OperatorFocusFactoryMode,
} from "@pwragent/shared/contracts/star-map-tools";
import { PWRAGENT_TOOL_NAMESPACE } from "@pwragent/shared/contracts/agent-tools";
import { isGitObjectId } from "@pwragent/shared/git-object-id";
import type {
  AgentToolDefinition,
  AgentToolDispatchResult,
} from "./agent-tool-definition.js";
import {
  agentToolFailure,
  agentToolSuccess,
} from "./agent-tool-definition.js";
import { selectionProperties } from "./factory-model-schema.js";
import { AgentToolRouter } from "./agent-tool-router.js";

export const PWRAGENT_FACTORY_UNAVAILABLE_MESSAGE =
  "PwrAgent Factory tools are not available.";

export type PwrAgentFactoryHandler = (
  request: PwrAgentFactoryRequest,
) => PwrAgentFactoryResponse | Promise<PwrAgentFactoryResponse>;

export function buildPwrAgentFactoryToolRouter(
  handler: PwrAgentFactoryHandler | undefined,
  options: { namespace?: string; unsupportedMessage?: string } = {},
): AgentToolRouter {
  return new AgentToolRouter(
    buildPwrAgentFactoryToolDefinitions(handler, {
      namespace: options.namespace,
    }),
    {
      unsupportedMessage:
        options.unsupportedMessage ?? "Unsupported PwrAgent Factory tool.",
    },
  );
}

// The catalog is built synchronously for every owner. Keep its wire schema
// available without loading the setup-only runtime validator.
const setupProjectKey = { type: "string", minLength: 11, maxLength: 2048, format: "starts_with", pattern: "^directory:.*" };
const setupInputSchema = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  type: "object",
  additionalProperties: false,
  required: ["projectKey"],
  properties: { projectKey: setupProjectKey },
};
const stepId = { type: "string", minLength: 1, maxLength: 128 };
const configureInputSchema = {
  ...setupInputSchema,
  required: ["projectKey", "action"],
  properties: {
    projectKey: setupProjectKey,
    action: { type: "string", enum: ["assign_workflow", "set_models", "enroll_dry_run", "set_linear_scope", "set_atlassian_scope", "set_item_placement", "adopt_current_thread", "set_worktree_pool_size", "purge_worktree_pool"] },
    worktreePoolSize: { type: "integer", minimum: 0, maximum: 8 },
    expectedRevision: stepId,
    expectedPlanDigest: stepId,
    ...selectionProperties,
    preview: { type: "boolean" },
    automation: {
      type: "object", additionalProperties: false,
      required: ["models", "mode", "paused", "excludedThreadRefs", "repairAuthority", "mergeAuthority", "spendUsd"],
      properties: {
        mode: { type: "string", enum: ["observe", "live"] },
        paused: { type: "boolean" },
        excludedThreadRefs: { type: "array", maxItems: 4096, items: { type: "string", minLength: 1, maxLength: 1024 } },
        repairAuthority: { type: "string", enum: ["ask", "auto_push"] },
        mergeAuthority: { type: "string", enum: ["observe", "auto_low"] },
        spendUsd: { type: "number", minimum: 0 },
        ...selectionProperties,
      },
    },
    workflowId: stepId,
    openPrAuthority: { type: "string", enum: FACTORY_OPEN_PR_AUTHORITIES },
    steps: {
      type: "array", minItems: 1, maxItems: 128,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["id", "kind", "label", "gate"],
        properties: {
          id: stepId,
          kind: { type: "string", enum: FACTORY_WORKFLOW_STEP_KINDS },
          label: { type: "string", minLength: 1, maxLength: MAX_FACTORY_WORKFLOW_STEP_LABEL_LENGTH },
          gate: { type: "string", enum: FACTORY_WORKFLOW_GATES },
          badge: { type: "string", maxLength: MAX_FACTORY_WORKFLOW_BADGE_LENGTH },
          enabled: { type: "boolean" },
          when: { type: "string", enum: ["always", "logic"] },
          text: { type: "string", maxLength: MAX_FACTORY_PROMPT_TEXT_LENGTH },
          snippetId: stepId,
          uxReview: { type: "string", enum: ["auto", "required", "off"] },
          auditSkills: {
            type: "array", minItems: 3, maxItems: 3,
            items: { type: "string", pattern: "^[\\w.-]+$", maxLength: 128 },
          },
          autoCommitIdleMin: { anyOf: [{ type: "integer", minimum: 5, maximum: 60 }, { type: "null" }] },
          resolveFindings: { type: "boolean" },
          fixRounds: { type: "integer", minimum: 1, maximum: 3 },
          draft: { type: "boolean" },
        },
      },
    },
    linearTeamKey: { anyOf: [{ ...stepId, maxLength: 64 }, { type: "null" }] },
    linearProjectId: { anyOf: [stepId, { type: "null" }] },
    atlassianSite: { type: ["string", "null"] },
    atlassianProjectKey: { type: ["string", "null"] },
    atlassianJql: { type: ["string", "null"] },
    issueId: { type: "string", minLength: 1, maxLength: 256 },
    issueKeys: { type: "array", minItems: 1, maxItems: 100, items: stepId },
    executionTarget: { anyOf: [{ type: "string", enum: FACTORY_EXECUTION_TARGETS }, { type: "null" }] },
    pinnedInstanceId: { type: "string", minLength: 1, maxLength: 256 },
    pinnedHostLabel: { type: "string", minLength: 1, maxLength: 256 },
    takeoverFromInstanceId: {
      type: "string",
      minLength: 1,
      maxLength: 256,
      description: "Move the item off this unreachable machine. Its unfinished work may still exist there, so use only when the operator asked.",
    },
    ignoreSoftAvailability: {
      type: "boolean",
      description: "Use a machine despite battery power, a metered network, or an upcoming departure.",
    },
  },
};

const READ_ONLY_OPERATIONS = new Set<PwrAgentFactoryOperationName>([
  "read_factory_portfolio",
  "read_factory_project_setup",
  "read_factory_state",
  "read_factory_pr_evidence",
  "assess_factory_pr",
]);

export function buildPwrAgentFactoryToolDefinitions(
  handler: PwrAgentFactoryHandler | undefined,
  options: { namespace?: string } = {},
): AgentToolDefinition<PwrAgentFactoryOperationName>[] {
  return PWRAGENT_FACTORY_OPERATION_NAMES.map((operation) => ({
    namespace: options.namespace ?? PWRAGENT_TOOL_NAMESPACE,
    name: operation,
    ...(operation === "manage_factory_portfolio" ? { scriptAvailable: false } : {}),
    annotations: { readOnlyHint: READ_ONLY_OPERATIONS.has(operation) },
    description: descriptionForOperation(operation),
    inputSchema: inputSchemaForOperation(operation),
    deferLoading: false,
    dispatch: async (args, context): Promise<AgentToolDispatchResult> => {
      if (!handler) {
        return agentToolFailure({
          code: "internal_error",
          message: PWRAGENT_FACTORY_UNAVAILABLE_MESSAGE,
        });
      }
      const parsed = await parseArgs(operation, args);
      if ("error" in parsed) {
        return agentToolFailure({
          code: "invalid_arguments",
          message: parsed.error,
        });
      }
      const response = await handler({
        operation,
        context: { caller: {
          backend: context.backend, threadId: context.threadId,
          ...(context.turnId ? { turnId: context.turnId } : {}),
        } },
        args: parsed.args,
      } as PwrAgentFactoryRequest);
      if (response.ok) return agentToolSuccess(response.data);
      return agentToolFailure(response.error);
    },
  }));
}

function descriptionForOperation(operation: PwrAgentFactoryOperationName): string {
  switch (operation) {
    case "read_factory_portfolio":
      return "Find registered projectKeys with read_factory_state. List named Factory groups or read status by name and optional effortId. Preview with name, new effortId and steps (one title and optional description per projectKey, after lists prerequisite keys). Only Done unlocks dependents. Show holds, partial results, next and planDigest before asking to launch.";
    case "manage_factory_portfolio":
      return "Full access profile role with Configure Factory workflow and Coordinate Factory projects only. Save a complete group with profile-local coordinate and dreaming defaults and member overrides. Dreaming opts into rollups only. Use expectedRevision 0 to create, or remove by revision. No enrollment or grants. After operator confirmation start with preview steps, name, effortId, expectedPlanDigest and exact next as projectKeys. Advance explicitly from fresh status when prerequisites finish. Queues up to four local briefs for Factory’s next check. Pausing coordination or removing the group leaves released work under the delivery loop.";
    case "read_factory_project_setup":
      return "Inspect a project's local Factory setup and workflow policy. Includes the owner, tracking, eligible threads, approval gates, effective model plan, skills and tracker readiness. Check modelChoices for account references, effort and context. For partial status, check ownership.warnings and deliveryLoop.worktreePoolWarning. Ordinary threads can inspect and direct the operator to Factory setup.";
    case "configure_factory_project_workflow":
      return "Authorized full-access Agent only. Use set_models for a role patch (models, modelOptions) or assign_workflow. Preview with expectedRevision from setup, then save set_models with expectedPlanDigest from preview.plan.digest. Only the local Factory operator can raise authority or attest costs. Assign a workflow, enroll in dry run, adopt issues from this thread, resize the pool, or purge cached checkouts. Set Linear or Jira intake scope. Existing live enrollment stays live. Use factory-project-setup for repository policy PRs.";
    case "read_factory_state":
      return "Read Factory projects, lanes, PRs, to-dos, backlog, focus, budget, holds, next steps. hold.reason is current, hold.recorded is history. includeFleet adds machines.";
    case "read_factory_pr_evidence":
      return "Read a Factory PR's CI checks, changed files, linked threads, reviews, and review-vs-logic staleness.";
    case "focus_factory_item":
      return "Open a Factory project, view or PR drawer, or step through its Queue. todos opens Backlog, walkthrough opens Queue. Read cards with read_factory_state.";
    case "assess_factory_pr":
      return "Build verified owner PR evidence and run the registered factory_pr_review_v1 decision model for risk evaluation.";
    case "prepare_factory_pr":
      return "Dispatch follow-up instructions or skills to the PR's owning thread or a new isolated worktree. Never use for PR reviews or review attribution; use review_factory_pr instead.";
    case "merge_factory_pr":
      return "Merge the focused Factory PR at expectedHeadSha after verifying focus, green CI, and settled independent review.";
    case "schedule_factory_merge_after_ready":
      return "Dispatch PR follow-up instructions or skills and arm a durable post-CI, post-review conditional merge gate.";
    case "review_factory_pr":
      return "Start a managed review of a Factory PR in its owning thread, or pass privateReviewOnly=true for an isolated private read-only review of an ownerless contributor PR. Never starts an implementation thread, enables repairs, posts, approves, schedules, or merges.";
  }
}

function inputSchemaForOperation(operation: PwrAgentFactoryOperationName): Record<string, unknown> {
  switch (operation) {
    case "read_factory_portfolio":
    case "manage_factory_portfolio":
      return portfolioSchema(operation === "manage_factory_portfolio");
    case "read_factory_project_setup":
      return setupInputSchema;
    case "configure_factory_project_workflow":
      return configureInputSchema;
    case "read_factory_state":
      return {
        type: "object",
        additionalProperties: false,
        properties: {
          projectKey: { type: "string" },
          repository: { type: "string" },
          includeTodos: { type: "boolean" },
          includeBacklog: { type: "boolean" },
          includeFleet: { type: "boolean" },
          refresh: { type: "boolean" },
          limit: { type: "integer", minimum: 1, maximum: 50 },
        },
      };
    case "read_factory_pr_evidence":
      return {
        type: "object",
        additionalProperties: false,
        properties: {
          projectKey: { type: "string" },
          repository: { type: "string" },
          prNumber: { type: "integer", minimum: 1 },
          refresh: { type: "boolean" },
        },
      };
    case "focus_factory_item":
      return {
        type: "object",
        additionalProperties: false,
        properties: {
          projectKey: { type: "string" },
          repository: { type: "string" },
          mode: { type: "string", enum: [...OPERATOR_FOCUS_FACTORY_MODES] },
          prNumber: { type: "integer", minimum: 1 },
          advance: { type: "string", enum: [...FACTORY_ADVANCE_DIRECTIONS] },
        },
      };
    case "assess_factory_pr":
      return {
        type: "object",
        additionalProperties: false,
        properties: {
          projectKey: { type: "string" },
          repository: { type: "string" },
          prNumber: { type: "integer", minimum: 1 },
          outcome: { type: "string", minLength: 1, maxLength: 4096 },
          refresh: { type: "boolean" },
        },
      };
    case "prepare_factory_pr":
      return {
        type: "object",
        additionalProperties: false,
        required: ["instructions"],
        properties: {
          projectKey: { type: "string" },
          repository: { type: "string" },
          prNumber: { type: "integer", minimum: 1 },
          instructions: { type: "string", minLength: 1, maxLength: 4000 },
          skills: { type: "array", items: { type: "string", minLength: 1, maxLength: 120 }, maxItems: 10 },
          createIsolatedWorktree: { type: "boolean" },
        },
      };
    case "merge_factory_pr":
      return {
        type: "object",
        additionalProperties: false,
        required: ["repository", "prNumber", "expectedHeadSha"],
        properties: {
          repository: { type: "string", minLength: 3 },
          prNumber: { type: "integer", minimum: 1 },
          expectedHeadSha: { type: "string", minLength: 40, maxLength: 64 },
          method: { type: "string", enum: [...FACTORY_MERGE_METHODS] },
          confirmedPrNumber: { type: "integer", minimum: 1 },
          confirmedTitle: { type: "string", maxLength: 500 },
        },
      };
    case "schedule_factory_merge_after_ready":
      return {
        type: "object",
        additionalProperties: false,
        required: ["instructions"],
        properties: {
          projectKey: { type: "string" },
          repository: { type: "string" },
          prNumber: { type: "integer", minimum: 1 },
          expectedHeadSha: { type: "string", minLength: 40, maxLength: 64 },
          instructions: { type: "string", minLength: 1, maxLength: 4000 },
          skills: { type: "array", items: { type: "string", minLength: 1, maxLength: 120 }, maxItems: 10 },
          method: { type: "string", enum: [...FACTORY_MERGE_METHODS] },
          lowRiskOnly: {
            type: "boolean", enum: [true],
            description: "Require the same verified low-risk model and diff through dispatch. Holds on uncertainty. Grants no merge authority.",
          },
          createIsolatedWorktree: { type: "boolean" },
        },
      };
    case "review_factory_pr":
      return {
        type: "object",
        additionalProperties: false,
        properties: {
          projectKey: { type: "string" },
          repository: { type: "string" },
          prNumber: { type: "integer", minimum: 1 },
          expectedHeadSha: { type: "string", minLength: 40, maxLength: 64 },
          privateReviewOnly: {
            type: "boolean",
            description: "Run an isolated private read-only managed review for an ownerless PR (such as an external contributor fork) using live GitHub read-only metadata, an isolated PR ref fetch, and an ephemeral read-only Codex reviewer without creating an implementation thread, checking out or running contributor code, enabling repairs, or making GitHub writes.",
          },
          recoverUncertainAttemptId: {
            type: "string",
            minLength: 1,
            maxLength: 128,
            description: "Operator-acknowledged uncertain private review attempt ID to abandon before starting a fresh private review. Refused if the attempt is still running.",
          },
        },
      };
  }
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function optionalText(value: unknown, field: string, maxLen = 500): { value?: string } | { error: string } {
  if (value === undefined) return {};
  if (typeof value !== "string" || !value.trim() || value.length > maxLen) {
    return { error: `${field} must be a non-empty string of at most ${maxLen} characters.` };
  }
  return { value: value.trim() };
}

function optionalPositiveInt(value: unknown, field: string, max = 2_147_483_647): { value?: number } | { error: string } {
  if (value === undefined) return {};
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > max) {
    return { error: `${field} must be a positive integer.` };
  }
  return { value };
}

function optionalBool(value: unknown, field: string): { value?: boolean } | { error: string } {
  if (value === undefined) return {};
  if (typeof value !== "boolean") return { error: `${field} must be a boolean.` };
  return { value };
}

function optionalSkills(value: unknown): { value?: string[] } | { error: string } {
  if (value === undefined) return {};
  if (!Array.isArray(value) || value.length > 10) {
    return { error: "skills must be an array of at most 10 skill names." };
  }
  const normalized: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || !item.trim() || item.length > 120) {
      return { error: "Each skill name must be a non-empty string." };
    }
    normalized.push(item.trim());
  }
  return { value: normalized };
}

function optionalMergeMethod(value: unknown): { value?: FactoryMergeMethod } | { error: string } {
  if (value === undefined) return {};
  if (typeof value !== "string" || !FACTORY_MERGE_METHODS.includes(value as FactoryMergeMethod)) {
    return { error: `method must be one of: ${FACTORY_MERGE_METHODS.join(", ")}.` };
  }
  return { value: value as FactoryMergeMethod };
}

function rejectUnknownKeys(obj: Record<string, unknown>, allowed: readonly string[]): string | undefined {
  const allowSet = new Set(allowed);
  for (const key of Object.keys(obj)) {
    if (!allowSet.has(key)) return `Unknown argument "${key}".`;
  }
  return undefined;
}

async function parseArgs(
  operation: PwrAgentFactoryOperationName,
  raw: Record<string, unknown>,
): Promise<{ args: Record<string, unknown> } | { error: string }> {
  const obj = asObject(raw);
  if (!obj) return { error: "Tool arguments must be an object." };

  switch (operation) {
    case "read_factory_portfolio":
    case "manage_factory_portfolio": {
      const { readPortfolio, managePortfolio } = await import("./factory-portfolio-validation");
      const result = (operation === "read_factory_portfolio" ? readPortfolio : managePortfolio).safeParse(obj);
      return result.success ? { args: result.data } : { error: result.error.message };
    }
    case "read_factory_project_setup":
    case "configure_factory_project_workflow": {
      const { setupRead, configureFactoryProjectWorkflowSchema } = await import("./factory-project-setup-validation");
      const schema = operation === "read_factory_project_setup" ? setupRead : configureFactoryProjectWorkflowSchema;
      const result = schema.safeParse(obj);
      return result.success ? { args: result.data } : { error: result.error.message };
    }
    case "read_factory_state": {
      const unknown = rejectUnknownKeys(obj, ["projectKey", "repository", "includeTodos", "includeBacklog", "includeFleet", "refresh", "limit"]);
      if (unknown) return { error: unknown };
      const projectKey = optionalText(obj.projectKey, "projectKey");
      if ("error" in projectKey) return projectKey;
      const repository = optionalText(obj.repository, "repository");
      if ("error" in repository) return repository;
      const includeTodos = optionalBool(obj.includeTodos, "includeTodos");
      if ("error" in includeTodos) return includeTodos;
      const includeBacklog = optionalBool(obj.includeBacklog, "includeBacklog");
      if ("error" in includeBacklog) return includeBacklog;
      const includeFleet = optionalBool(obj.includeFleet, "includeFleet");
      if ("error" in includeFleet) return includeFleet;
      const refresh = optionalBool(obj.refresh, "refresh");
      if ("error" in refresh) return refresh;
      const limit = optionalPositiveInt(obj.limit, "limit", 50);
      if ("error" in limit) return limit;
      const parsed: ReadFactoryStateToolArgs = {
        ...(projectKey.value !== undefined ? { projectKey: projectKey.value } : {}),
        ...(repository.value !== undefined ? { repository: repository.value } : {}),
        ...(includeTodos.value !== undefined ? { includeTodos: includeTodos.value } : {}),
        ...(includeBacklog.value !== undefined ? { includeBacklog: includeBacklog.value } : {}),
        ...(includeFleet.value !== undefined ? { includeFleet: includeFleet.value } : {}),
        ...(refresh.value !== undefined ? { refresh: refresh.value } : {}),
        ...(limit.value !== undefined ? { limit: limit.value } : {}),
      };
      return { args: parsed };
    }
    case "read_factory_pr_evidence": {
      const unknown = rejectUnknownKeys(obj, ["projectKey", "repository", "prNumber", "refresh"]);
      if (unknown) return { error: unknown };
      const projectKey = optionalText(obj.projectKey, "projectKey");
      if ("error" in projectKey) return projectKey;
      const repository = optionalText(obj.repository, "repository");
      if ("error" in repository) return repository;
      const prNumber = optionalPositiveInt(obj.prNumber, "prNumber");
      if ("error" in prNumber) return prNumber;
      const refresh = optionalBool(obj.refresh, "refresh");
      if ("error" in refresh) return refresh;
      const parsed: ReadFactoryPrEvidenceToolArgs = {
        ...(projectKey.value !== undefined ? { projectKey: projectKey.value } : {}),
        ...(repository.value !== undefined ? { repository: repository.value } : {}),
        ...(prNumber.value !== undefined ? { prNumber: prNumber.value } : {}),
        ...(refresh.value !== undefined ? { refresh: refresh.value } : {}),
      };
      return { args: parsed };
    }
    case "focus_factory_item": {
      const unknown = rejectUnknownKeys(obj, ["projectKey", "repository", "mode", "prNumber", "todoId", "advance"]);
      if (unknown) return { error: unknown };
      const projectKey = optionalText(obj.projectKey, "projectKey");
      if ("error" in projectKey) return projectKey;
      const repository = optionalText(obj.repository, "repository");
      if ("error" in repository) return repository;
      const prNumber = optionalPositiveInt(obj.prNumber, "prNumber");
      if ("error" in prNumber) return prNumber;
      const todoId = optionalText(obj.todoId, "todoId");
      if ("error" in todoId) return todoId;
      let mode: OperatorFocusFactoryMode | undefined;
      if (obj.mode !== undefined) {
        if (typeof obj.mode !== "string" || !OPERATOR_FOCUS_FACTORY_MODES.includes(obj.mode as OperatorFocusFactoryMode)) {
          return { error: `mode must be one of: ${OPERATOR_FOCUS_FACTORY_MODES.join(", ")}.` };
        }
        mode = obj.mode as OperatorFocusFactoryMode;
      }
      let advance: FactoryAdvanceDirection | undefined;
      if (obj.advance !== undefined) {
        if (typeof obj.advance !== "string" || !FACTORY_ADVANCE_DIRECTIONS.includes(obj.advance as FactoryAdvanceDirection)) {
          return { error: `advance must be one of: ${FACTORY_ADVANCE_DIRECTIONS.join(", ")}.` };
        }
        advance = obj.advance as FactoryAdvanceDirection;
      }
      if (prNumber.value !== undefined && advance !== undefined) {
        return { error: "Provide prNumber or advance, not both." };
      }
      if (
        projectKey.value === undefined
        && repository.value === undefined
        && mode === undefined
        && prNumber.value === undefined
        && todoId.value === undefined
        && advance === undefined
      ) {
        return { error: "focus_factory_item requires projectKey, repository, mode, prNumber, todoId, or advance." };
      }
      const parsed: FocusFactoryItemToolArgs = {
        ...(projectKey.value !== undefined ? { projectKey: projectKey.value } : {}),
        ...(repository.value !== undefined ? { repository: repository.value } : {}),
        ...(mode !== undefined ? { mode } : {}),
        ...(prNumber.value !== undefined ? { prNumber: prNumber.value } : {}),
        ...(todoId.value !== undefined ? { todoId: todoId.value } : {}),
        ...(advance !== undefined ? { advance } : {}),
      };
      return { args: parsed };
    }
    case "assess_factory_pr": {
      const unknown = rejectUnknownKeys(obj, ["projectKey", "repository", "prNumber", "outcome", "refresh"]);
      if (unknown) return { error: unknown };
      const projectKey = optionalText(obj.projectKey, "projectKey");
      if ("error" in projectKey) return projectKey;
      const repository = optionalText(obj.repository, "repository");
      if ("error" in repository) return repository;
      const prNumber = optionalPositiveInt(obj.prNumber, "prNumber");
      if ("error" in prNumber) return prNumber;
      const outcome = optionalText(obj.outcome, "outcome", 4096);
      if ("error" in outcome) return outcome;
      const refresh = optionalBool(obj.refresh, "refresh");
      if ("error" in refresh) return refresh;
      const parsed: AssessFactoryPrToolArgs = {
        ...(projectKey.value !== undefined ? { projectKey: projectKey.value } : {}),
        ...(repository.value !== undefined ? { repository: repository.value } : {}),
        ...(prNumber.value !== undefined ? { prNumber: prNumber.value } : {}),
        ...(outcome.value !== undefined ? { outcome: outcome.value } : {}),
        ...(refresh.value !== undefined ? { refresh: refresh.value } : {}),
      };
      return { args: parsed };
    }
    case "prepare_factory_pr": {
      const unknown = rejectUnknownKeys(obj, ["projectKey", "repository", "prNumber", "instructions", "skills", "createIsolatedWorktree"]);
      if (unknown) return { error: unknown };
      const projectKey = optionalText(obj.projectKey, "projectKey");
      if ("error" in projectKey) return projectKey;
      const repository = optionalText(obj.repository, "repository");
      if ("error" in repository) return repository;
      const prNumber = optionalPositiveInt(obj.prNumber, "prNumber");
      if ("error" in prNumber) return prNumber;
      const instructions = optionalText(obj.instructions, "instructions", 4000);
      if ("error" in instructions || !instructions.value) {
        return { error: "instructions must be a non-empty string." };
      }
      const skills = optionalSkills(obj.skills);
      if ("error" in skills) return skills;
      const createIsolatedWorktree = optionalBool(obj.createIsolatedWorktree, "createIsolatedWorktree");
      if ("error" in createIsolatedWorktree) return createIsolatedWorktree;
      const parsed: PrepareFactoryPrToolArgs = {
        ...(projectKey.value !== undefined ? { projectKey: projectKey.value } : {}),
        ...(repository.value !== undefined ? { repository: repository.value } : {}),
        ...(prNumber.value !== undefined ? { prNumber: prNumber.value } : {}),
        instructions: instructions.value,
        ...(skills.value !== undefined ? { skills: skills.value } : {}),
        ...(createIsolatedWorktree.value !== undefined ? { createIsolatedWorktree: createIsolatedWorktree.value } : {}),
      };
      return { args: parsed };
    }
    case "merge_factory_pr": {
      const unknown = rejectUnknownKeys(obj, ["repository", "prNumber", "expectedHeadSha", "method", "confirmedPrNumber", "confirmedTitle"]);
      if (unknown) return { error: unknown };
      const repository = optionalText(obj.repository, "repository");
      if ("error" in repository || !repository.value) {
        return { error: "repository (owner/name) is required." };
      }
      const prNumber = optionalPositiveInt(obj.prNumber, "prNumber");
      if ("error" in prNumber || prNumber.value === undefined) {
        return { error: "prNumber must be a positive integer." };
      }
      const expectedHeadSha = optionalText(obj.expectedHeadSha, "expectedHeadSha", 64);
      if (
        "error" in expectedHeadSha
        || !expectedHeadSha.value
        || !isGitObjectId(expectedHeadSha.value)
        || /^0+$/.test(expectedHeadSha.value)
      ) {
        return { error: "expectedHeadSha must be a full non-zero Git commit SHA." };
      }
      const method = optionalMergeMethod(obj.method);
      if ("error" in method) return method;
      const confirmedPrNumber = optionalPositiveInt(obj.confirmedPrNumber, "confirmedPrNumber");
      if ("error" in confirmedPrNumber) return confirmedPrNumber;
      const confirmedTitle = optionalText(obj.confirmedTitle, "confirmedTitle", 500);
      if ("error" in confirmedTitle) return confirmedTitle;
      const parsed: MergeFactoryPrToolArgs = {
        repository: repository.value,
        prNumber: prNumber.value,
        expectedHeadSha: expectedHeadSha.value.toLowerCase(),
        ...(method.value !== undefined ? { method: method.value } : {}),
        ...(confirmedPrNumber.value !== undefined ? { confirmedPrNumber: confirmedPrNumber.value } : {}),
        ...(confirmedTitle.value !== undefined ? { confirmedTitle: confirmedTitle.value } : {}),
      };
      return { args: parsed };
    }
    case "schedule_factory_merge_after_ready": {
      const unknown = rejectUnknownKeys(obj, [
        "projectKey", "repository", "prNumber", "expectedHeadSha", "instructions", "skills", "method", "createIsolatedWorktree", "lowRiskOnly",
      ]);
      if (unknown) return { error: unknown };
      const projectKey = optionalText(obj.projectKey, "projectKey");
      if ("error" in projectKey) return projectKey;
      const repository = optionalText(obj.repository, "repository");
      if ("error" in repository) return repository;
      const prNumber = optionalPositiveInt(obj.prNumber, "prNumber");
      if ("error" in prNumber) return prNumber;
      const expectedHeadSha = optionalText(obj.expectedHeadSha, "expectedHeadSha", 64);
      if ("error" in expectedHeadSha) return expectedHeadSha;
      if (expectedHeadSha.value && (!isGitObjectId(expectedHeadSha.value) || /^0+$/.test(expectedHeadSha.value))) {
        return { error: "expectedHeadSha must be a full non-zero Git commit SHA." };
      }
      const instructions = optionalText(obj.instructions, "instructions", 4000);
      if ("error" in instructions || !instructions.value) {
        return { error: "instructions must be a non-empty string." };
      }
      const skills = optionalSkills(obj.skills);
      if ("error" in skills) return skills;
      const method = optionalMergeMethod(obj.method);
      if ("error" in method) return method;
      const createIsolatedWorktree = optionalBool(obj.createIsolatedWorktree, "createIsolatedWorktree");
      if ("error" in createIsolatedWorktree) return createIsolatedWorktree;
      if (obj.lowRiskOnly !== undefined && obj.lowRiskOnly !== true) {
        return { error: "lowRiskOnly must be true when provided." };
      }
      const parsed: ScheduleFactoryMergeAfterReadyToolArgs = {
        ...(obj.lowRiskOnly === true ? { lowRiskOnly: true } : {}),
        ...(projectKey.value !== undefined ? { projectKey: projectKey.value } : {}),
        ...(repository.value !== undefined ? { repository: repository.value } : {}),
        ...(prNumber.value !== undefined ? { prNumber: prNumber.value } : {}),
        ...(expectedHeadSha.value !== undefined ? { expectedHeadSha: expectedHeadSha.value.toLowerCase() } : {}),
        instructions: instructions.value,
        ...(skills.value !== undefined ? { skills: skills.value } : {}),
        ...(method.value !== undefined ? { method: method.value } : {}),
        ...(createIsolatedWorktree.value !== undefined ? { createIsolatedWorktree: createIsolatedWorktree.value } : {}),
      };
      return { args: parsed };
    }
    case "review_factory_pr": {
      const unknown = rejectUnknownKeys(obj, [
        "projectKey",
        "repository",
        "prNumber",
        "expectedHeadSha",
        "privateReviewOnly",
        "recoverUncertainAttemptId",
      ]);
      if (unknown) return { error: unknown };
      const projectKey = optionalText(obj.projectKey, "projectKey");
      if ("error" in projectKey) return projectKey;
      const repository = optionalText(obj.repository, "repository");
      if ("error" in repository) return repository;
      const prNumber = optionalPositiveInt(obj.prNumber, "prNumber");
      if ("error" in prNumber) return prNumber;
      const expectedHeadSha = optionalText(obj.expectedHeadSha, "expectedHeadSha", 64);
      if ("error" in expectedHeadSha) return expectedHeadSha;
      if (expectedHeadSha.value && (!isGitObjectId(expectedHeadSha.value) || /^0+$/.test(expectedHeadSha.value))) {
        return { error: "expectedHeadSha must be a full non-zero Git commit SHA." };
      }
      const privateReviewOnly = optionalBool(obj.privateReviewOnly, "privateReviewOnly");
      if ("error" in privateReviewOnly) return privateReviewOnly;
      const recoverUncertainAttemptId = optionalText(obj.recoverUncertainAttemptId, "recoverUncertainAttemptId", 128);
      if ("error" in recoverUncertainAttemptId) return recoverUncertainAttemptId;
      const parsed: ReviewFactoryPrToolArgs = {
        ...(projectKey.value !== undefined ? { projectKey: projectKey.value } : {}),
        ...(repository.value !== undefined ? { repository: repository.value } : {}),
        ...(prNumber.value !== undefined ? { prNumber: prNumber.value } : {}),
        ...(expectedHeadSha.value !== undefined ? { expectedHeadSha: expectedHeadSha.value.toLowerCase() } : {}),
        ...(privateReviewOnly.value !== undefined ? { privateReviewOnly: privateReviewOnly.value } : {}),
        ...(recoverUncertainAttemptId.value !== undefined ? { recoverUncertainAttemptId: recoverUncertainAttemptId.value } : {}),
      };
      return { args: parsed };
    }
  }
}
