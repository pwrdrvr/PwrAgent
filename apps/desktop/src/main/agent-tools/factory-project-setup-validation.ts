import { spendMicros } from "@pwragent/shared/setup-proposal";
import { z } from "zod";
import {
  normalizeAtlassianJql, normalizeAtlassianSite, normalizeJiraProjectKey,
} from "@pwragent/shared/factory-atlassian-scope";
import { FACTORY_EXECUTION_TARGETS } from "@pwragent/shared/factory-placement";
import {
  FACTORY_CODING_BUDGET_MODES,
  FACTORY_WORKFLOW_STEP_KINDS, FACTORY_WORKFLOW_GATES, FACTORY_OPEN_PR_AUTHORITIES,
  MAX_FACTORY_WORKFLOW_STEP_LABEL_LENGTH, MAX_FACTORY_WORKFLOW_BADGE_LENGTH, MAX_FACTORY_PROMPT_TEXT_LENGTH,
} from "@pwragent/shared/factory-workflow";
import { modelSelectionDescriptions } from "./factory-model-schema";

const setupProjectKey = z.string().startsWith("directory:").min("directory:".length + 1).max(2048);
export const setupRead = z.strictObject({ projectKey: setupProjectKey });
const stepId = z.string().trim().min(1).max(128);
const optionKinds = {
  uxReview: "prompt", auditSkills: "prompt", when: "prompt", text: "prompt", snippetId: "prompt", autoCommitIdleMin: "commit",
  resolveFindings: "review", fixRounds: "review", draft: "open_pr",
} as const;
const auditName = z.string().regex(/^[\w.-]+$/).max(128);
const setupStep = z.strictObject({
  id: stepId,
  kind: z.enum(FACTORY_WORKFLOW_STEP_KINDS),
  label: z.string().trim().min(1).max(MAX_FACTORY_WORKFLOW_STEP_LABEL_LENGTH),
  gate: z.enum(FACTORY_WORKFLOW_GATES),
  badge: z.string().max(MAX_FACTORY_WORKFLOW_BADGE_LENGTH).optional(),
  enabled: z.boolean().optional(),
  when: z.enum(["always", "logic"]).optional(),
  text: z.string().max(MAX_FACTORY_PROMPT_TEXT_LENGTH).optional(),
  snippetId: stepId.optional(),
  uxReview: z.enum(["auto", "required", "off"]).optional(),
  auditSkills: z.array(auditName).length(3)
    .refine((names): names is [string, string, string] => names.length === 3 && new Set(names).size === 3)
    .optional(),
  autoCommitIdleMin: z.int().min(5).max(60).nullable().optional(),
  resolveFindings: z.boolean().optional(),
  fixRounds: z.int().min(1).max(3).optional(),
  draft: z.boolean().optional(),
}).refine((step) => step.kind === "open_pr" ? step.gate !== "pause"
  : step.kind === "land_local" ? step.gate === "ask" : step.gate === "auto" || step.gate === "pause", "Invalid gate for step kind")
  .superRefine((step, ctx) => {
    if ((step.uxReview || step.auditSkills) && step.id !== "investigate") {
      ctx.addIssue({ code: "custom", message: "Audit skills and UX policy belong to Investigate." });
    }
    for (const field of Object.keys(optionKinds) as (keyof typeof optionKinds)[]) {
      if (step[field] !== undefined && step.kind !== optionKinds[field]) {
        ctx.addIssue({ code: "custom", path: [field], message: `${field} requires a ${optionKinds[field]} step` });
      }
    }
  })
  .refine((step) => step.text === undefined || step.snippetId === undefined, "Choose inline text or a snippet");

const accountRef = z.string().regex(/^[a-f0-9]{64}$/).describe(modelSelectionDescriptions.accountRef);
const codingOptions = z.strictObject({
  reasoningEffort: stepId.optional(), contextWindow: z.int().positive().optional(), accountRef: accountRef.optional(),
});
const orderedOptions = codingOptions.extend({
  alternatives: z.array(codingOptions.extend({
    backend: stepId, model: stepId, accountRef, reasoningEffort: stepId.max(64).optional(),
  })).min(1).max(3).describe(modelSelectionDescriptions.alternatives).optional(),
});
const selection = z.strictObject({
  models: z.strictObject({
    decision: stepId.optional(), investigation: stepId.optional(), review: stepId.optional(),
    repair: stepId.optional(), fallback: stepId.optional(),
  }).describe(modelSelectionDescriptions.models),
  modelOptions: z.strictObject({
    decision: z.strictObject({ accountRef }).optional(),
    investigation: orderedOptions.optional(), review: orderedOptions.optional(),
    repair: orderedOptions.optional(), fallback: codingOptions.optional(),
  }).optional(),
});

const amount = z.number().nonnegative().refine((value) => spendMicros(value) !== undefined);
export const setupPreferences = selection.partial().extend({
  dailyUsd: amount.positive().optional(),
  decisionMaxUsd: amount.positive().optional(),
  turnMaxUsd: amount.optional(),
  codingBudgetMode: z.enum(FACTORY_CODING_BUDGET_MODES).optional(),
  semiAuto: z.boolean().optional(),
  autoMergeLow: z.boolean().optional(),
}).refine((value) => Object.keys(value).length > 0, "Supply the requested settings.")
  .refine(
    (value) => !(value.codingBudgetMode === "unlimited" && value.turnMaxUsd !== undefined),
    "Unlimited subscription mode does not use a per-turn dollar maximum.",
  );

const automation = selection.extend({
  mode: z.enum(["observe", "live"]),
  paused: z.boolean(),
  excludedThreadRefs: z.array(z.string().trim().min(1).max(1024)).max(4096),
  repairAuthority: z.enum(["ask", "auto_push"]),
  mergeAuthority: z.enum(["observe", "auto_low"]),
  spendUsd: z.number().nonnegative(),
});

const assignWorkflow = setupRead.extend({
  expectedRevision: stepId.optional(),
  preview: z.boolean().optional(),
  automation: automation.optional(),
  action: z.literal("assign_workflow"),
  workflowId: stepId,
  openPrAuthority: z.enum(FACTORY_OPEN_PR_AUTHORITIES).optional(),
  steps: z.array(setupStep).min(1).max(128)
    .refine((steps) => new Set(steps.map((step) => step.id)).size === steps.length, "Step ids must be unique")
    .refine((steps) => ["commit", "open_pr"].every((kind) => {
      const required = steps.filter((step) => step.kind === kind);
      return required.length <= 1 && required[0]?.enabled !== false
        && (required.length > 0 || !steps.some((step) => step.id === kind));
    }), "Use at most one enabled commit and open_pr step and reserve their default ids when omitted")
    .optional(),
});
export const operatorSetup = z.union([setupRead, setupRead.extend({
  action: z.enum(["preview", "save"]),
  expectedRevision: stepId,
  expectedPlanDigest: stepId.optional(),
  reattestCosts: z.boolean().optional(),
  tracked: z.boolean(),
  assignment: z.strictObject({
    workflowId: stepId,
    openPrAuthority: z.enum(FACTORY_OPEN_PR_AUTHORITIES).optional(),
    attestedPlanDigest: stepId.optional(),
    decisionCalls: z.strictObject({ planDigest: stepId, maxUsd: z.number().positive() }).optional(),
    automation: automation.extend({
      jevMaxUsd: z.number().nonnegative().optional(),
      turnMaxUsd: z.number().nonnegative().optional(),
      codingBudgetMode: z.enum(FACTORY_CODING_BUDGET_MODES).optional(),
    }).refine(
      (value) => !(value.codingBudgetMode === "unlimited" && value.turnMaxUsd !== undefined),
      "Unlimited subscription mode does not use a per-turn dollar maximum.",
    ).optional(),
    override: z.strictObject({
      basedOnRevision: z.int().positive(),
      steps: assignWorkflow.shape.steps.unwrap(),
    }).optional(),
  }),
})]);

const enrollDryRun = setupRead.extend({
  action: z.literal("enroll_dry_run"),
  linearTeamKey: stepId.max(64).optional(),
  linearProjectId: stepId.optional(),
});
const setLinearScope = setupRead.extend({
  action: z.literal("set_linear_scope"),
  linearTeamKey: stepId.max(64).nullable().optional(),
  linearProjectId: stepId.nullable().optional(),
}).refine(
  (args) => args.linearTeamKey !== undefined || args.linearProjectId !== undefined,
  "Set or clear the Linear team or project.",
);
const setAtlassianScope = setupRead.extend({
  action: z.literal("set_atlassian_scope"),
  atlassianSite: z.string()
    .refine((value) => normalizeAtlassianSite(value) !== undefined, "Use an Atlassian site host or cloud ID.")
    .nullable().optional(),
  atlassianProjectKey: z.string()
    .refine((value) => normalizeJiraProjectKey(value) !== undefined, "Use a Jira project key such as ACME.")
    .nullable().optional(),
  // The runtime parser measures trimmed values, so no raw length cap here; an
  // empty string clears the filter, like null.
  atlassianJql: z.string()
    .refine(
      (value) => value.trim() === "" || normalizeAtlassianJql(value) !== undefined,
      "Use a JQL filter without ORDER BY, control characters, or unbalanced quotes or parentheses.",
    )
    .nullable().optional(),
}).refine(
  (args) => args.atlassianSite !== undefined || args.atlassianProjectKey !== undefined || args.atlassianJql !== undefined,
  "Set or clear the Atlassian site, Jira project, or JQL filter.",
);
const setItemPlacement = setupRead.extend({
  action: z.literal("set_item_placement"),
  issueId: z.string().trim().min(1).max(256),
  executionTarget: z.enum(FACTORY_EXECUTION_TARGETS).nullable(),
  pinnedInstanceId: z.string().trim().min(1).max(256).optional(),
  pinnedHostLabel: z.string().trim().min(1).max(256).optional(),
  takeoverFromInstanceId: z.string().trim().min(1).max(256).optional()
    .describe("Move the item off this unreachable machine. Its unfinished work may still exist there, so use only when the operator asked."),
  ignoreSoftAvailability: z.boolean().optional()
    .describe("Use a machine despite battery power, a metered network, or an upcoming departure."),
});
const adoptCurrentThread = setupRead.extend({
  action: z.literal("adopt_current_thread"),
  issueKeys: z.array(stepId).min(1).max(100),
});
export const configureFactoryProjectWorkflowSchema = z.discriminatedUnion("action", [
  assignWorkflow,
  setupRead.extend({
    action: z.literal("set_models"), ...selection.shape,
    expectedRevision: stepId, preview: z.boolean().optional(), expectedPlanDigest: stepId.optional(),
  }).refine((input) => Object.keys(input.models).length > 0, "Select at least one model."),
  enrollDryRun,
  setLinearScope,
  setAtlassianScope,
  setItemPlacement,
  adoptCurrentThread,
  setupRead.extend({ action: z.literal("set_worktree_pool_size"), worktreePoolSize: z.number().int().min(0).max(8) }),
  setupRead.extend({ action: z.literal("purge_worktree_pool") }),
]);
