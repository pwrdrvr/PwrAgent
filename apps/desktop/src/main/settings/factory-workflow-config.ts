import {
  BUILTIN_PR_EARLY_WORKFLOW_ID,
  BUILTIN_PR_LATE_WORKFLOW_ID,
  FACTORY_WORKFLOW_GATES,
  FACTORY_OPEN_PR_AUTHORITIES,
  FACTORY_OPEN_PR_AUTHORITY_OPERATOR_MESSAGE,
  FACTORY_WORKFLOW_STEP_KINDS,
  MAX_FACTORY_PROMPT_TEXT_LENGTH,
  MAX_FACTORY_WORKFLOW_BADGE_LENGTH,
  MAX_FACTORY_WORKFLOW_NAME_LENGTH,
  MAX_FACTORY_WORKFLOW_STEP_LABEL_LENGTH,
  allFactoryWorkflows,
  normalizeWorkflowSteps,
  raisesFactoryOpenPrAuthority,
  resolveFactoryProjectAutomation,
  resolvePromptSnippet,
  type FactoryProjectWorkflowAssignment,
  type FactoryPromptSnippet,
  type FactoryPromptSnippetScope,
  type FactoryWorkflow,
  type FactoryWorkflowGate,
  type FactoryWorkflowLibrarySnapshot,
  type FactoryWorkflowStep,
  type FactoryWorkflowStepKind,
} from "@pwragent/shared/factory-workflow";
import { isSpendAmount, type FactorySetupGrant } from "@pwragent/shared/setup-proposal";
import {
  automationFields, modelFields, modelOptionFields, projectAutomationFields, raisesProjectAutomation, readProjectAutomation,
} from "./factory-project-automation";
import type { TomlEdit, TomlEditScalar, TomlValue } from "./toml-editor";

type TomlRow = Record<string, TomlEditScalar | string[]>;

function tableRows(stored: TomlValue | undefined): TomlRow[] {
  return Array.isArray(stored)
    ? stored.filter((row): row is TomlRow => row !== null && typeof row === "object" && !Array.isArray(row))
    : [];
}

function asNonEmptyString(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.slice(0, maxLength);
}

function asPositiveInt(value: unknown, min = 1, max = Number.MAX_SAFE_INTEGER): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max
    ? value
    : undefined;
}

function parseStepRow(row: TomlRow): { owner: string; position: number; step: FactoryWorkflowStep } | undefined {
  const owner = asNonEmptyString(row.owner, 2048);
  const id = asNonEmptyString(row.id, 128);
  const kind = typeof row.kind === "string"
    && (FACTORY_WORKFLOW_STEP_KINDS as readonly string[]).includes(row.kind)
    ? row.kind as FactoryWorkflowStepKind
    : undefined;
  if (!owner || !id || !kind) return undefined;

  const position = typeof row.position === "number" && Number.isFinite(row.position) ? row.position : 0;
  const label = asNonEmptyString(row.label, MAX_FACTORY_WORKFLOW_STEP_LABEL_LENGTH) ?? kind;
  const badge = asNonEmptyString(row.badge, MAX_FACTORY_WORKFLOW_BADGE_LENGTH);
  const rawGate = typeof row.gate === "string"
    && (FACTORY_WORKFLOW_GATES as readonly string[]).includes(row.gate)
    ? row.gate as FactoryWorkflowGate
    : undefined;
  const gate: FactoryWorkflowGate = kind === "open_pr"
    ? (rawGate ?? "ask")
    : (kind === "land_local" ? "ask" : rawGate === "pause" ? "pause" : "auto");
  const enabled = typeof row.enabled === "boolean" ? row.enabled : true;
  const when = row.when === "logic" ? "logic" : row.when === "always" ? "always" : undefined;
  const text = typeof row.text === "string" ? row.text.slice(0, MAX_FACTORY_PROMPT_TEXT_LENGTH) : undefined;
  const snippetId = asNonEmptyString(row.snippet_id, 128);
  const autoCommitIdleMin = asPositiveInt(row.auto_commit_idle_min, 5, 60);
  const resolveFindings = typeof row.resolve_findings === "boolean" ? row.resolve_findings : undefined;
  const fixRounds = asPositiveInt(row.fix_rounds, 1, 3);
  const draft = typeof row.draft === "boolean" ? row.draft : undefined;

  return {
    owner,
    position,
    step: {
      id,
      kind,
      label,
      ...(badge ? { badge } : {}),
      gate,
      enabled: kind === "commit" || kind === "open_pr" ? true : enabled,
      ...(when ? { when } : {}),
      ...(kind === "prompt" && (row.ux_review === "auto" || row.ux_review === "required" || row.ux_review === "off")
        ? { uxReview: row.ux_review } : {}),
      ...(kind === "prompt" && Array.isArray(row.audit_skills) && row.audit_skills.length === 3
        && row.audit_skills.every(name => typeof name === "string")
        ? { auditSkills: row.audit_skills as [string, string, string] } : {}),
      ...(snippetId ? { snippetId } : text !== undefined ? { text } : {}),
      ...(kind === "commit" ? { autoCommitIdleMin: autoCommitIdleMin ?? null } : {}),
      ...(resolveFindings !== undefined ? { resolveFindings } : {}),
      ...(fixRounds !== undefined ? { fixRounds } : {}),
      ...(draft !== undefined ? { draft } : {}),
    },
  };
}

function serializeStepRow(owner: string, position: number, step: FactoryWorkflowStep): TomlRow {
  const row: TomlRow = {
    step_key: `${owner}::${step.id}`,
    owner,
    id: step.id,
    position,
    kind: step.kind,
    label: step.label.slice(0, MAX_FACTORY_WORKFLOW_STEP_LABEL_LENGTH),
    gate: step.gate,
  };
  if (step.badge?.trim()) row.badge = step.badge.trim().slice(0, MAX_FACTORY_WORKFLOW_BADGE_LENGTH);
  if (step.kind !== "commit" && step.kind !== "open_pr" && step.enabled === false) row.enabled = false;
  if (step.kind === "prompt") {
    if (step.when) row.when = step.when;
    if (step.uxReview) row.ux_review = step.uxReview;
    if (step.auditSkills) row.audit_skills = step.auditSkills;
    if (step.snippetId?.trim()) row.snippet_id = step.snippetId.trim();
    else if (step.text !== undefined) row.text = step.text.slice(0, MAX_FACTORY_PROMPT_TEXT_LENGTH);
  }
  if (step.kind === "commit" && typeof step.autoCommitIdleMin === "number"
    && step.autoCommitIdleMin >= 5 && step.autoCommitIdleMin <= 60) {
    row.auto_commit_idle_min = Math.trunc(step.autoCommitIdleMin);
  }
  if (step.kind === "review") {
    if (step.resolveFindings !== undefined) row.resolve_findings = step.resolveFindings;
    if (typeof step.fixRounds === "number" && step.fixRounds >= 1 && step.fixRounds <= 3) {
      row.fix_rounds = Math.trunc(step.fixRounds);
    }
  }
  if (step.kind === "open_pr" && step.draft !== undefined) {
    row.draft = step.draft;
  }
  return row;
}

/**
 * Reads the profile's Factory workflow library, scoped prompt snippets, and per-project
 * workflow assignments/overrides from `[factory]` TOML tables.
 */
export function readFactoryWorkflowLibrary(factoryTable: Record<string, TomlValue> | undefined): FactoryWorkflowLibrarySnapshot {
  const stepsByOwner = new Map<string, Array<{ position: number; step: FactoryWorkflowStep }>>();
  for (const row of tableRows(factoryTable?.workflow_steps)) {
    const parsed = parseStepRow(row);
    if (!parsed) continue;
    const list = stepsByOwner.get(parsed.owner) ?? [];
    list.push({ position: parsed.position, step: parsed.step });
    stepsByOwner.set(parsed.owner, list);
  }
  const sortedStepsFor = (owner: string): FactoryWorkflowStep[] | undefined => {
    const list = stepsByOwner.get(owner);
    if (!list || list.length === 0) return undefined;
    list.sort((a, b) => a.position - b.position);
    return normalizeWorkflowSteps(list.map((entry) => entry.step));
  };

  const workflows: FactoryWorkflow[] = [];
  for (const row of tableRows(factoryTable?.workflows)) {
    const id = asNonEmptyString(row.id, 128);
    const name = asNonEmptyString(row.name, MAX_FACTORY_WORKFLOW_NAME_LENGTH);
    if (!id || !name) continue;
    const revision = asPositiveInt(row.revision) ?? 1;
    const steps = sortedStepsFor(id);
    if (!steps || steps.length === 0) continue;
    workflows.push({ id, name, builtin: false, revision, steps });
  }

  const snippets: FactoryPromptSnippet[] = [];
  for (const row of tableRows(factoryTable?.prompt_snippets)) {
    const id = asNonEmptyString(row.id, 128);
    const name = asNonEmptyString(row.name, MAX_FACTORY_WORKFLOW_NAME_LENGTH);
    const rawScope = asNonEmptyString(row.scope, 2048);
    if (!id || !name || !rawScope) continue;
    if (rawScope !== "profile" && !rawScope.startsWith("directory:")) continue;
    const text = typeof row.prompt === "string" ? row.prompt.slice(0, MAX_FACTORY_PROMPT_TEXT_LENGTH) : "";
    const revision = asPositiveInt(row.revision) ?? 1;
    snippets.push({
      id,
      name,
      scope: rawScope as FactoryPromptSnippetScope,
      text,
      revision,
    });
  }

  const assignments: Record<string, FactoryProjectWorkflowAssignment> = {};
  for (const row of tableRows(factoryTable?.projects)) {
    const projectKey = asNonEmptyString(row.project_key, 2048);
    if (!projectKey || !projectKey.startsWith("directory:")) continue;
    const workflowId = asNonEmptyString(row.workflow, 128);
    const overrideSteps = sortedStepsFor(projectKey);
    const overrideRevision = asPositiveInt(row.workflow_override_revision);
    const openPrAuthority = FACTORY_OPEN_PR_AUTHORITIES.find((authority) => authority === row.open_pr_authority);
    const automation = readProjectAutomation(row);
    if (!workflowId && !overrideSteps && !openPrAuthority && !automation.automation) continue;
    assignments[projectKey] = {
      ...automation,
      workflowId: workflowId ?? BUILTIN_PR_EARLY_WORKFLOW_ID,
      ...(openPrAuthority ? { openPrAuthority } : {}),
      ...(overrideSteps
        ? { override: { basedOnRevision: overrideRevision ?? 1, steps: overrideSteps } }
        : {}),
    };
  }

  return { workflows, snippets, assignments };
}

// Operator proposals can approve a subset. Patch only its columns, in the same
// guarded write as tracking and policy. Never reserialize overrides or snippets.
function approvedProjectEdit(
  projectKey: string, before: FactoryProjectWorkflowAssignment | undefined,
  grants: readonly FactorySetupGrant[], approved: FactoryProjectWorkflowAssignment, preserveTracking?: boolean,
): TomlEdit {
  const decision = approved.automation?.models.decision;
  const row: TomlRow = { project_key: projectKey };
  const remove: string[] = [];
  if (!before?.automation && grants.some((grant) => grant === "route_jev" || grant === "repair_push" || grant === "semi_auto"
    || grant === "model_plan" || grant === "coding_turns" || grant === "daily_spend" || grant === "decision_calls" || grant === "auto_merge_low")) {
    Object.assign(row, projectAutomationFields({
      workflowId: before?.workflowId ?? BUILTIN_PR_EARLY_WORKFLOW_ID, automation: resolveFactoryProjectAutomation(),
    }));
  }
  if (grants.includes("track_project") || preserveTracking) row.tracked = true;
  if (grants.includes("pr_late")) row.workflow = BUILTIN_PR_LATE_WORKFLOW_ID;
  if (grants.includes("open_ready_pr")) row.open_pr_authority = "auto_ready";
  if (grants.includes("repair_push")) row.repair_authority = "auto_push";
  if (grants.includes("observe_merge")) {
    if (before?.automation) row.merge_authority = "observe";
    row.standing_merge_authority = false;
  }
  if (grants.includes("route_jev")) {
    if (!decision?.startsWith("jev-")) throw new Error("Select a bound Jev model.");
    row.decision_model = decision;
    remove.push("decision_account_ref", "attested_plan_digest", "turn_max_usd", "jev_max_usd", "coding_budget_mode", "decision_call_plan_digest", "decision_call_max_usd");
  }
  if (grants.includes("model_plan")) {
    const fields = [...Object.values(modelFields), ...modelOptionFields];
    const values = projectAutomationFields(approved);
    for (const field of fields) {
      const value = values[field];
      if (value !== undefined) row[field] = value;
      else remove.push(field);
    }
    remove.push("attested_plan_digest", "turn_max_usd", "jev_max_usd", "coding_budget_mode");
  }
  if (grants.includes("coding_turns")) {
    const turn = approved.automation?.turnMaxUsd;
    const jev = approved.automation?.jevMaxUsd;
    const unlimited = approved.automation?.codingBudgetMode === "unlimited";
    if (unlimited) {
      if (!approved.attestedPlanDigest || turn !== undefined || !isSpendAmount(jev)) {
        throw new Error("Confirm the subscription model plan and Jev cost guarantee without a per-turn dollar maximum.");
      }
      row.attested_plan_digest = approved.attestedPlanDigest;
      row.coding_budget_mode = "unlimited";
      row.jev_max_usd = jev;
      remove.push("turn_max_usd");
    } else {
      if (!approved.attestedPlanDigest || turn === undefined || !Number.isFinite(turn) || turn < 0 || !isSpendAmount(jev)) {
        throw new Error("Confirm the model plan and both cost guarantees.");
      }
      row.attested_plan_digest = approved.attestedPlanDigest;
      row.turn_max_usd = turn;
      row.jev_max_usd = jev;
      remove.push("coding_budget_mode");
    }
  }
  if (grants.includes("daily_spend")) {
    const usd = approved.automation?.spendUsd;
    if (!isSpendAmount(usd)) throw new Error("Enter a daily limit above $0.");
    row.automation_spend_usd = usd;
  }
  if (grants.includes("decision_calls")) {
    const { decisionCalls } = approved;
    if (!decision || !decisionCalls || !isSpendAmount(decisionCalls.maxUsd)) throw new Error("Confirm the decision call cost.");
    row.decision_call_plan_digest = decisionCalls.planDigest;
    row.decision_call_max_usd = decisionCalls.maxUsd;
  }
  if (grants.includes("semi_auto")) {
    row.autopilot_mode = "semi_auto";
    row.automation_mode = "live";
  }
  // The operator's separate opt-in outranks the observation default approved with it.
  if (grants.includes("auto_merge_low")) row.merge_authority = "auto_low";
  return {
    op: "setTableArray", path: ["factory", "projects"], identityKey: "project_key",
    replaceRowsWhere: { field: "project_key", equals: projectKey, ownedFields: remove },
    value: [row],
  };
}

/** Edit one project's assignment against the file being saved, leaving other owners' rows intact. */
export function factoryProjectWorkflowEdits(
  factoryTable: Record<string, TomlValue> | undefined,
  projectKey: string,
  assignment: FactoryProjectWorkflowAssignment,
  operatorTracking?: boolean,
  operatorGrants?: readonly FactorySetupGrant[],
): TomlEdit[] {
  const library = readFactoryWorkflowLibrary(factoryTable);
  const before = library.assignments[projectKey];
  if (operatorGrants) {
    return [approvedProjectEdit(projectKey, before, operatorGrants, assignment, operatorTracking)];
  }
  const policy = (value?: FactoryProjectWorkflowAssignment) => {
    const audit = value?.override?.steps.find(step => step.id === "investigate");
    return JSON.stringify([audit?.uxReview ?? "auto", audit?.auditSkills]);
  };
  if (operatorTracking === undefined && policy(before) !== policy(assignment)) {
    throw new Error("Only the local operator can change PR Late audit skills or UX policy.");
  }
  if (operatorTracking === undefined && raisesProjectAutomation(before, assignment)) {
    throw new Error("Only the local operator can raise Factory automation authority.");
  }
  if (operatorTracking === undefined && raisesFactoryOpenPrAuthority(projectKey, library, assignment)) {
    throw new Error(FACTORY_OPEN_PR_AUTHORITY_OPERATOR_MESSAGE);
  }
  const preset = allFactoryWorkflows(library.workflows).find((workflow) => workflow.id === assignment.workflowId);
  const override = assignment.override;
  if (!preset || (override && (preset.revision !== override.basedOnRevision
    || override.steps.some((step) => step.snippetId && !resolvePromptSnippet(step.snippetId, projectKey, library.snippets))))) {
    throw new Error("The workflow preset or snippets changed. Inspect project setup again.");
  }
  const project: TomlRow = {
    project_key: projectKey, workflow: assignment.workflowId,
    ...projectAutomationFields(assignment),
    ...(operatorTracking !== undefined ? { tracked: operatorTracking } : {}),
  };
  if (assignment.openPrAuthority) project.open_pr_authority = assignment.openPrAuthority;
  if (override) project.workflow_override_revision = override.basedOnRevision;
  return [
    { op: "setTableArray", path: ["factory", "projects"], identityKey: "project_key",
      replaceRowsWhere: { field: "project_key", equals: projectKey, ownedFields: [
        "workflow_override_revision", "workflow", "open_pr_authority", ...automationFields,
        ...(operatorTracking !== undefined ? ["tracked"] : []),
      ] },
      value: [project] },
    { op: "setTableArray", path: ["factory", "workflow_steps"], identityKey: "step_key",
      replaceRowsWhere: { field: "owner", equals: projectKey },
      value: override?.steps.map((step, index) => serializeStepRow(projectKey, index + 1, step)) ?? [] },
  ];
}

/**
 * Builds targeted TOML edits for saving the profile's Factory workflow library and/or
 * per-project workflow assignments without rewriting unrelated sections or comments.
 */
export function factoryWorkflowLibraryEdits(
  factoryTable: Record<string, TomlValue> | undefined,
  next: FactoryWorkflowLibrarySnapshot,
): TomlEdit[] {
  const edits: TomlEdit[] = [];

  // 1. Update `workflow` / `workflow_override_revision` on `[[factory.projects]]`.
  const projectRows = tableRows(factoryTable?.projects).map((row) => ({ ...row }));
  const saved = readFactoryWorkflowLibrary(factoryTable);
  const seenProjects = new Set<string>();
  for (const row of projectRows) {
    const key = typeof row.project_key === "string" ? row.project_key : undefined;
    if (!key) continue;
    seenProjects.add(key);
    const assignment = next.assignments[key];
    // The generic library form cannot edit an operator-bound project behind its revision check.
    if (row.automation_mode !== undefined) {
      const current = saved.assignments[key];
      if (JSON.stringify(current) !== JSON.stringify(assignment)) {
        throw new Error("Edit this project in Factory setup.");
      }
    }
    if (assignment) {
      row.workflow = assignment.workflowId;
      if (assignment.openPrAuthority) row.open_pr_authority = assignment.openPrAuthority;
      else delete row.open_pr_authority;
      if (assignment.override) {
        row.workflow_override_revision = assignment.override.basedOnRevision;
      } else {
        delete row.workflow_override_revision;
      }
    } else {
      delete row.workflow;
      delete row.open_pr_authority;
      delete row.workflow_override_revision;
    }
  }
  for (const [projectKey, assignment] of Object.entries(next.assignments)) {
    if (!projectKey.startsWith("directory:") || seenProjects.has(projectKey)) continue;
    const row: TomlRow = {
      project_key: projectKey,
      workflow: assignment.workflowId,
    };
    if (assignment.override) row.workflow_override_revision = assignment.override.basedOnRevision;
    if (assignment.openPrAuthority) row.open_pr_authority = assignment.openPrAuthority;
    projectRows.push(row);
  }
  if (projectRows.length > 0) {
    edits.push({
      op: "setTableArray",
      path: ["factory", "projects"],
      identityKey: "project_key",
      value: projectRows,
    });
  }

  // 2. Write custom workflows (`[[factory.workflows]]`) + all steps (`[[factory.workflow_steps]]`).
  const customWorkflows = next.workflows.filter((workflow) => !workflow.builtin);
  const workflowRows: TomlRow[] = customWorkflows.map((workflow) => ({
    id: workflow.id,
    name: workflow.name.slice(0, MAX_FACTORY_WORKFLOW_NAME_LENGTH),
    revision: Math.max(1, Math.trunc(workflow.revision)),
  }));
  if (workflowRows.length > 0) {
    edits.push({
      op: "setTableArray",
      path: ["factory", "workflows"],
      identityKey: "id",
      value: workflowRows,
    });
  } else if (factoryTable?.workflows !== undefined) {
    edits.push({ op: "deleteTableArray", path: ["factory", "workflows"] });
  }

  const stepRows: TomlRow[] = [];
  for (const workflow of customWorkflows) {
    const normalized = normalizeWorkflowSteps(workflow.steps);
    normalized.forEach((step, index) => {
      stepRows.push(serializeStepRow(workflow.id, index + 1, step));
    });
  }
  for (const [projectKey, assignment] of Object.entries(next.assignments)) {
    if (!assignment.override || assignment.override.steps.length === 0) continue;
    const normalized = normalizeWorkflowSteps(assignment.override.steps);
    normalized.forEach((step, index) => {
      stepRows.push(serializeStepRow(projectKey, index + 1, step));
    });
  }
  if (stepRows.length > 0) {
    edits.push({
      op: "setTableArray",
      path: ["factory", "workflow_steps"],
      identityKey: "step_key",
      value: stepRows,
    });
  } else if (factoryTable?.workflow_steps !== undefined) {
    edits.push({ op: "deleteTableArray", path: ["factory", "workflow_steps"] });
  }

  // 3. Write scoped prompt snippets (`[[factory.prompt_snippets]]`).
  const snippetRows: TomlRow[] = next.snippets.map((snippet) => ({
    snippet_key: `${snippet.scope}::${snippet.id}`,
    id: snippet.id,
    scope: snippet.scope,
    name: snippet.name.slice(0, MAX_FACTORY_WORKFLOW_NAME_LENGTH),
    revision: Math.max(1, Math.trunc(snippet.revision)),
    prompt: snippet.text.slice(0, MAX_FACTORY_PROMPT_TEXT_LENGTH),
  }));
  if (snippetRows.length > 0) {
    edits.push({
      op: "setTableArray",
      path: ["factory", "prompt_snippets"],
      identityKey: "snippet_key",
      value: snippetRows,
    });
  } else if (factoryTable?.prompt_snippets !== undefined) {
    edits.push({ op: "deleteTableArray", path: ["factory", "prompt_snippets"] });
  }

  return edits;
}
