import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { FactoryProjectOption } from "@pwragent/shared/factory-projection";
import {
  allFactoryWorkflows,
  cloneFactoryWorkflowStep,
  factoryPrModeOf,
  isStepEnabled,
  MAX_FACTORY_WORKFLOW_BADGE_LENGTH,
  MAX_FACTORY_WORKFLOW_NAME_LENGTH,
  MAX_FACTORY_WORKFLOW_STEP_LABEL_LENGTH,
  normalizeWorkflowSteps,
  resolveEffectiveProjectWorkflow,
  resolveStepPromptText,
  type FactoryProjectSkill,
  type FactoryPromptSnippet,
  type FactoryWorkflow,
  type FactoryWorkflowLibrarySnapshot,
  type FactoryWorkflowStep,
} from "@pwragent/shared/factory-workflow";
import { Select, type SelectOption } from "../../components/Select";
import {
  FactoryPromptInlinePreview,
  FactorySkillPromptComposer,
  summarizePromptSkillCoverage,
} from "./FactorySkillPromptComposer";

function stepChainLabel(steps: readonly FactoryWorkflowStep[]): string {
  return steps
    .filter(isStepEnabled)
    .map((step) => {
      const pauseMark = step.kind !== "open_pr" && step.gate === "pause" ? " ⏸" : "";
      const askMark = step.kind === "open_pr" && step.gate === "ask" ? " (asks)" : "";
      return `${step.label}${pauseMark}${askMark}`;
    })
    .join(" → ");
}

function makeStepId(prefix: string, existing: readonly FactoryWorkflowStep[]): string {
  const taken = new Set(existing.map((step) => step.id));
  for (let i = 1; i < 1000; i++) {
    const candidate = `${prefix}-${i}`;
    if (!taken.has(candidate)) return candidate;
  }
  return `${prefix}-${Date.now()}`;
}

function makeCustomId(prefix: string, takenIds: ReadonlySet<string>): string {
  for (let i = 1; i < 1000; i++) {
    const candidate = `${prefix}-${i}`;
    if (!takenIds.has(candidate)) return candidate;
  }
  return `${prefix}-${Date.now()}`;
}

export function FactoryWorkflowSection(props: {
  project: FactoryProjectOption;
  projects: readonly FactoryProjectOption[];
  library: FactoryWorkflowLibrarySnapshot;
  repoWorkflow?: { name?: string; steps: FactoryWorkflowStep[] };
  skills: readonly FactoryProjectSkill[];
  configuredHarnesses: readonly string[];
  disabled?: boolean;
  onSaveLibrary: (next: FactoryWorkflowLibrarySnapshot) => Promise<void> | void;
  onOpenLibrary: () => void;
}) {
  const {
    project,
    projects,
    library,
    repoWorkflow,
    skills,
    configuredHarnesses,
    disabled,
    onSaveLibrary,
    onOpenLibrary,
  } = props;
  const workflowSelectId = useId();
  const [editing, setEditing] = useState(false);
  const [editScopeChoice, setEditScopeChoice] = useState<"ask" | "shared" | "override">("override");
  const [expandedStepId, setExpandedStepId] = useState<string | undefined>(undefined);
  const [savingAsName, setSavingAsName] = useState<string | undefined>(undefined);
  const [deletedUndo, setDeletedUndo] = useState<{ step: FactoryWorkflowStep; index: number } | undefined>(undefined);
  const [draftSteps, setDraftSteps] = useState<FactoryWorkflowStep[] | undefined>(undefined);
  const draftStepsRef = useRef<FactoryWorkflowStep[] | undefined>(undefined);
  draftStepsRef.current = draftSteps;
  const flushTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const workflows = useMemo(() => allFactoryWorkflows(library.workflows), [library.workflows]);
  const resolved = useMemo(
    () => resolveEffectiveProjectWorkflow(project.key, library, repoWorkflow),
    [project.key, library, repoWorkflow],
  );
  const displayedSteps = draftSteps ?? resolved.steps;
  const isRepoLocked = resolved.source === "repo";
  const controlsDisabled = Boolean(disabled || isRepoLocked);

  useEffect(() => {
    setDraftSteps(undefined);
    if (flushTimerRef.current !== undefined) {
      clearTimeout(flushTimerRef.current);
      flushTimerRef.current = undefined;
    }
  }, [project.key, resolved.workflowId]);

  useEffect(() => () => {
    if (flushTimerRef.current !== undefined) {
      clearTimeout(flushTimerRef.current);
      flushTimerRef.current = undefined;
    }
  }, []);

  const sharedProjectCount = useMemo(() => {
    if (!resolved.baseWorkflow) return 0;
    const baseId = resolved.baseWorkflow.id;
    let count = 0;
    for (const candidate of projects) {
      const assigned = library.assignments[candidate.key]?.workflowId ?? "pr-early";
      if (assigned === baseId && !library.assignments[candidate.key]?.override) count++;
    }
    return count;
  }, [library.assignments, projects, resolved.baseWorkflow]);

  const workflowOptions = useMemo<SelectOption<string>[]>(
    () => workflows.map((workflow) => ({
      value: workflow.id,
      label: `${workflow.name}${workflow.builtin ? " · Built-in" : ""}`,
      description: stepChainLabel(workflow.steps),
    })),
    [workflows],
  );

  const uniqueSnippets = useMemo(() => {
    const byId = new Map<string, FactoryPromptSnippet>();
    for (const snippet of library.snippets) {
      if (snippet.scope === project.key) byId.set(snippet.id, snippet);
      else if (snippet.scope === "profile" && !byId.has(snippet.id)) byId.set(snippet.id, snippet);
    }
    return [...byId.values()];
  }, [library.snippets, project.key]);

  const buildStepsLibraryPatch = (
    nextStepsRaw: FactoryWorkflowStep[],
    extraSnippets?: FactoryPromptSnippet[],
  ): FactoryWorkflowLibrarySnapshot => {
    const nextSteps = normalizeWorkflowSteps(nextStepsRaw);
    const snippets = extraSnippets ?? library.snippets;
    if (editScopeChoice === "shared" && resolved.baseWorkflow && !resolved.baseWorkflow.builtin) {
      const targetId = resolved.baseWorkflow.id;
      const nextWorkflows = library.workflows.map((wf) =>
        wf.id === targetId ? { ...wf, revision: wf.revision + 1, steps: nextSteps } : wf,
      );
      return { ...library, snippets, workflows: nextWorkflows };
    }
    const base = resolved.baseWorkflow ?? workflows[0]!;
    return {
      ...library,
      snippets,
      assignments: {
        ...library.assignments,
        [project.key]: {
          workflowId: base.id,
          override: {
            basedOnRevision: base.revision,
            steps: nextSteps,
          },
        },
      },
    };
  };

  const commitSteps = (nextStepsRaw: FactoryWorkflowStep[], options?: { preserveDraft?: boolean }) => {
    if (flushTimerRef.current !== undefined) {
      clearTimeout(flushTimerRef.current);
      flushTimerRef.current = undefined;
    }
    if (!options?.preserveDraft) {
      setDraftSteps(undefined);
    }
    void onSaveLibrary(buildStepsLibraryPatch(nextStepsRaw));
  };

  const flushPendingDraft = (clearDraft = true) => {
    if (flushTimerRef.current !== undefined) {
      clearTimeout(flushTimerRef.current);
      flushTimerRef.current = undefined;
    }
    const pending = draftStepsRef.current;
    if (pending) {
      commitSteps(pending, { preserveDraft: !clearDraft });
    } else if (clearDraft) {
      setDraftSteps(undefined);
    }
  };

  const updateStepDraft = (stepId: string, updater: (step: FactoryWorkflowStep) => FactoryWorkflowStep) => {
    const base = draftStepsRef.current ?? resolved.steps;
    const next = base.map((step) => (step.id === stepId ? updater(step) : step));
    setDraftSteps(next);
    if (flushTimerRef.current !== undefined) clearTimeout(flushTimerRef.current);
    flushTimerRef.current = setTimeout(() => {
      flushTimerRef.current = undefined;
      if (draftStepsRef.current) {
        commitSteps(draftStepsRef.current, { preserveDraft: true });
      }
    }, 450);
  };

  const handleAssignWorkflow = (workflowId: string) => {
    setEditing(false);
    setExpandedStepId(undefined);
    void onSaveLibrary({
      ...library,
      assignments: {
        ...library.assignments,
        [project.key]: { workflowId },
      },
    });
  };

  const handleBeginEdit = () => {
    if (resolved.source === "customized") {
      setEditScopeChoice("override");
      setEditing(true);
      return;
    }
    if (resolved.baseWorkflow?.builtin) {
      setEditScopeChoice("override");
      setEditing(true);
      return;
    }
    if (sharedProjectCount > 1) {
      setEditScopeChoice("ask");
      setEditing(true);
      return;
    }
    setEditScopeChoice("shared");
    setEditing(true);
  };

  const handleResetOverride = () => {
    const baseId = resolved.baseWorkflow?.id ?? "pr-early";
    setEditing(false);
    void onSaveLibrary({
      ...library,
      assignments: {
        ...library.assignments,
        [project.key]: { workflowId: baseId },
      },
    });
  };

  const handleSaveCopyToLibrary = () => {
    const name = savingAsName?.trim().slice(0, MAX_FACTORY_WORKFLOW_NAME_LENGTH);
    if (!name) return;
    const taken = new Set(workflows.map((wf) => wf.id));
    const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32) || "workflow";
    const id = taken.has(slug) ? makeCustomId(slug, taken) : slug;
    const created: FactoryWorkflow = {
      id,
      name,
      builtin: false,
      revision: 1,
      steps: resolved.steps.map(cloneFactoryWorkflowStep),
    };
    setSavingAsName(undefined);
    setEditing(false);
    void onSaveLibrary({
      ...library,
      workflows: [...library.workflows, created],
      assignments: {
        ...library.assignments,
        [project.key]: { workflowId: id },
      },
    });
  };

  const updateStep = (stepId: string, updater: (step: FactoryWorkflowStep) => FactoryWorkflowStep) => {
    const base = draftStepsRef.current ?? resolved.steps;
    commitSteps(base.map((step) => (step.id === stepId ? updater(step) : step)));
  };

  const moveStep = (index: number, delta: -1 | 1) => {
    const base = draftStepsRef.current ?? resolved.steps;
    const target = index + delta;
    // Commit always stays index 0; every other step (including open_pr) can reorder freely!
    if (index <= 0 || target <= 0 || target >= base.length) return;
    const next = [...base];
    const [moved] = next.splice(index, 1);
    next.splice(target, 0, moved!);
    commitSteps(next);
  };

  const insertPromptStep = (snippetId?: string) => {
    const base = draftStepsRef.current ?? resolved.steps;
    const id = makeStepId("prompt", base);
    const snippet = snippetId ? uniqueSnippets.find((s) => s.id === snippetId) : undefined;
    const newStep: FactoryWorkflowStep = {
      id,
      kind: "prompt",
      label: snippet?.name.slice(0, MAX_FACTORY_WORKFLOW_STEP_LABEL_LENGTH) || "Custom prompt",
      badge: "Audited",
      gate: "auto",
      enabled: true,
      when: "always",
      ...(snippet ? { snippetId: snippet.id } : { text: "" }),
    };
    const next = [...base];
    const rebaseIndex = next.findIndex((step) => step.kind === "rebase");
    const openPrIndex = next.findIndex((step) => step.kind === "open_pr");
    const insertAt = rebaseIndex >= 0 ? rebaseIndex : (openPrIndex >= 0 ? openPrIndex : next.length);
    next.splice(insertAt, 0, newStep);
    commitSteps(next);
    setExpandedStepId(id);
  };

  const removePromptStep = (index: number) => {
    const base = draftStepsRef.current ?? resolved.steps;
    const target = base[index];
    if (!target || target.kind !== "prompt") return;
    const next = base.filter((_, i) => i !== index);
    commitSteps(next);
    setDeletedUndo({ step: target, index });
    window.setTimeout(() => {
      setDeletedUndo((current) => (current?.step.id === target.id ? undefined : current));
    }, 6_000);
  };

  const handleSaveInlineAsSnippet = (step: FactoryWorkflowStep) => {
    if (!step.text?.trim()) return;
    if (flushTimerRef.current !== undefined) {
      clearTimeout(flushTimerRef.current);
      flushTimerRef.current = undefined;
    }
    const base = draftStepsRef.current ?? resolved.steps;
    const taken = new Set(library.snippets.map((snippet) => snippet.id));
    const slug = step.label.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32) || "snippet";
    const snippetId = taken.has(slug) ? makeCustomId(slug, taken) : slug;
    const newSnippet: FactoryPromptSnippet = {
      id: snippetId,
      name: step.label.trim() || "Custom prompt",
      scope: "profile",
      text: step.text,
      revision: 1,
    };
    const nextSteps = base.map((candidate) =>
      candidate.id === step.id ? { ...candidate, snippetId, text: undefined } : candidate,
    );
    setDraftSteps(undefined);
    void onSaveLibrary(buildStepsLibraryPatch(nextSteps, [...library.snippets, newSnippet]));
  };

  const sourceTag = resolved.source === "repo"
    ? "Repo"
    : resolved.source === "customized"
      ? "Customized"
      : resolved.source === "builtin"
        ? "Built-in"
        : "Library";

  return (
    <section className="factory-workflow-section" data-testid="factory-workflow">
      <div className="factory-ap-field">
        <div className="factory-ap-field__head">
          <label htmlFor={workflowSelectId}>PR workflow</label>
          <div className="factory-workflow-section__head-right">
            <span className="factory-workflow-mode-tag factory-mono" data-mode={resolved.prMode}>
              {resolved.prMode === "late" ? "PR late" : "PR early"}
            </span>
            <span className="factory-ap-source-pill" data-source={resolved.source}>
              {sourceTag}
            </span>
            <button
              type="button"
              className="button button--ghost factory-btn--sm"
              onClick={onOpenLibrary}
            >
              Library
            </button>
          </div>
        </div>
        <Select
          id={workflowSelectId}
          aria-label="PR workflow"
          value={resolved.workflowId === "repo" ? "pr-early" : resolved.workflowId}
          options={workflowOptions}
          disabled={controlsDisabled}
          onChange={handleAssignWorkflow}
        />
        <div className="factory-ap-help">
          {resolved.prMode === "late"
            ? "Nothing is pushed until Open PR, so CI does not run on every push and rebase."
            : "Pull requests open early; local threads still appear with Commit and Open PR (plus any post-PR steps)."}
        </div>
      </div>

      {isRepoLocked ? (
        <p className="factory-ap-override-note" role="status">
          Team workflow in <code>.pwragent/FACTORY.md</code> takes precedence over profile workflows.
        </p>
      ) : null}

      {resolved.source === "customized" && !isRepoLocked ? (
        <div className="factory-workflow-banner" role="status">
          <span>
            Customized for {project.label} from {resolved.workflowName}.
            {resolved.libraryChangedSinceOverride ? " Library changed since you customized." : ""}
          </span>
          <div className="factory-workflow-banner__actions">
            <button type="button" className="button button--ghost factory-btn--sm" onClick={handleResetOverride}>
              Reset to Library
            </button>
            <button
              type="button"
              className="button button--ghost factory-btn--sm"
              onClick={() => setSavingAsName(`${resolved.workflowName} (${project.label})`)}
            >
              Save to Library as…
            </button>
          </div>
        </div>
      ) : null}

      {savingAsName !== undefined ? (
        <div className="factory-workflow-save-as">
          <input
            type="text"
            className="factory-input"
            aria-label="New workflow name"
            maxLength={MAX_FACTORY_WORKFLOW_NAME_LENGTH}
            value={savingAsName}
            onChange={(event) => setSavingAsName(event.target.value)}
          />
          <button type="button" className="button button--primary factory-btn--sm" onClick={handleSaveCopyToLibrary}>
            Save
          </button>
          <button type="button" className="button button--ghost factory-btn--sm" onClick={() => setSavingAsName(undefined)}>
            Cancel
          </button>
        </div>
      ) : null}

      <div className="factory-workflow-steps-head">
        <span className="factory-ap-field__label">
          Steps ({resolved.steps.filter(isStepEnabled).length})
        </span>
        {!controlsDisabled ? (
          editing ? (
            <button type="button" className="button button--ghost factory-btn--sm" onClick={() => {
              flushPendingDraft(true);
              setEditing(false);
              setExpandedStepId(undefined);
            }}>
              Done
            </button>
          ) : (
            <button type="button" className="button button--ghost factory-btn--sm" onClick={handleBeginEdit}>
              Edit steps
            </button>
          )
        ) : null}
      </div>

      {editing && editScopeChoice === "ask" ? (
        <div className="factory-workflow-banner" role="region" aria-label="Edit scope">
          <span>
            &quot;{resolved.workflowName}&quot; is shared by {sharedProjectCount} projects.
          </span>
          <div className="factory-workflow-banner__actions">
            <button
              type="button"
              className="button button--secondary factory-btn--sm"
              onClick={() => setEditScopeChoice("shared")}
            >
              Edit for all {sharedProjectCount} projects
            </button>
            <button
              type="button"
              className="button button--primary factory-btn--sm"
              onClick={() => setEditScopeChoice("override")}
            >
              Customize for {project.label}
            </button>
          </div>
        </div>
      ) : null}

      <ol className="factory-workflow-steps" data-testid="factory-workflow-steps">
        {displayedSteps.map((step, index) => {
          const enabled = isStepEnabled(step);
          const expanded = editing && editScopeChoice !== "ask" && expandedStepId === step.id;
          const resolvedPrompt = step.kind === "prompt"
            ? resolveStepPromptText(step, project.key, library.snippets)
            : undefined;
          const coverage = resolvedPrompt
            ? summarizePromptSkillCoverage(resolvedPrompt.text, skills, configuredHarnesses)
            : undefined;
          const openPrIndex = displayedSteps.findIndex((s) => s.kind === "open_pr");
          const phaseLabel = step.kind === "open_pr"
            ? (step.gate === "auto" ? "Opens automatically" : "Asks first")
            : index > openPrIndex && openPrIndex >= 0
              ? "After PR"
              : step.kind === "prompt"
                ? (step.snippetId ? "Snippet" : "Inline")
                : step.kind === "commit"
                  ? (step.autoCommitIdleMin ? `Auto after ${step.autoCommitIdleMin}m idle` : "Manual commit")
                  : step.kind === "review"
                    ? `Up to ${step.fixRounds ?? 2} fix rounds`
                    : "Skips when up to date";

          const kindMeta = [
            phaseLabel,
            step.kind === "prompt" && step.when === "logic" ? "Logic only" : undefined,
            step.kind !== "open_pr" && step.gate === "pause" ? "⏸ Pauses after" : undefined,
          ].filter(Boolean).join(" · ");

          return (
            <li
              key={step.id}
              className="factory-scard"
              data-disabled={!enabled ? "true" : "false"}
              data-kind={step.kind}
            >
              <div className="factory-scard__head">
                <span className="factory-scard__num">{index + 1}</span>
                <div className="factory-scard__title-col">
                  <div className="factory-scard__label">{step.label}</div>
                  <div className="factory-scard__kind">{kindMeta}</div>
                </div>
                {step.badge ? (
                  <span className="factory-step-badge" data-stale="false">✓ {step.badge}</span>
                ) : null}
                {editing && editScopeChoice !== "ask" ? (
                  <div className="factory-scard__controls">
                    {step.kind !== "commit" && step.kind !== "open_pr" ? (
                      <button
                        type="button"
                        className="factory-switch"
                        role="switch"
                        aria-checked={enabled}
                        aria-label={`Enable ${step.label}`}
                        onClick={() => updateStep(step.id, (current) => ({ ...current, enabled: !enabled }))}
                      />
                    ) : null}
                    {index > 0 ? (
                      <>
                        <button
                          type="button"
                          className="factory-icon-btn factory-icon-btn--compact"
                          aria-label={`Move ${step.label} up`}
                          disabled={index <= 1}
                          onClick={() => moveStep(index, -1)}
                        >
                          ↑
                        </button>
                        <button
                          type="button"
                          className="factory-icon-btn factory-icon-btn--compact"
                          aria-label={`Move ${step.label} down`}
                          disabled={index >= resolved.steps.length - 1}
                          onClick={() => moveStep(index, 1)}
                        >
                          ↓
                        </button>
                      </>
                    ) : null}
                    <button
                      type="button"
                      className="button button--ghost factory-btn--sm"
                      onClick={() => setExpandedStepId(expanded ? undefined : step.id)}
                    >
                      {expanded ? "Close" : "Edit"}
                    </button>
                    {step.kind === "prompt" ? (
                      <button
                        type="button"
                        className="factory-icon-btn factory-icon-btn--compact"
                        aria-label={`Remove ${step.label}`}
                        onClick={() => removePromptStep(index)}
                      >
                        ×
                      </button>
                    ) : null}
                  </div>
                ) : null}
              </div>

              {step.kind === "prompt" && !expanded && resolvedPrompt ? (
                <div className="factory-scard__collapsed-prompt">
                  <FactoryPromptInlinePreview text={resolvedPrompt.text} skills={skills} />
                  <div className="factory-scard__prompt-meta" data-warn={coverage && coverage.warnings.length > 0 ? "true" : "false"}>
                    {resolvedPrompt.source === "snippet_project"
                      ? `Snippet "${resolvedPrompt.snippetName}" · ${project.label} version${resolvedPrompt.overridesProfile ? " (overrides Profile)" : ""}`
                      : resolvedPrompt.source === "snippet_profile"
                        ? `Snippet "${resolvedPrompt.snippetName}" · Profile`
                        : "Inline prompt"}
                    {coverage ? ` · ${coverage.summary}` : ""}
                  </div>
                </div>
              ) : null}

              {expanded ? (
                <div className="factory-scard__body">
                  <label className="factory-scard__row">
                    <span>Label</span>
                    <input
                      type="text"
                      className="factory-input"
                      maxLength={MAX_FACTORY_WORKFLOW_STEP_LABEL_LENGTH}
                      value={step.label}
                      onChange={(event) => updateStepDraft(step.id, (current) => ({ ...current, label: event.target.value }))}
                      onBlur={() => flushPendingDraft(true)}
                    />
                  </label>

                  {step.kind !== "commit" && step.kind !== "open_pr" ? (
                    <label className="factory-scard__row">
                      <span>Badge</span>
                      <div>
                        <input
                          type="text"
                          className="factory-input"
                          maxLength={MAX_FACTORY_WORKFLOW_BADGE_LENGTH}
                          placeholder="e.g. Audited"
                          value={step.badge ?? ""}
                          onChange={(event) => updateStepDraft(step.id, (current) => ({
                            ...current,
                            badge: event.target.value.slice(0, MAX_FACTORY_WORKFLOW_BADGE_LENGTH),
                          }))}
                          onBlur={() => flushPendingDraft(true)}
                        />
                        <div className="factory-ap-help">Shown on the thread once this step passes (≤ 18 chars).</div>
                      </div>
                    </label>
                  ) : null}

                  {step.kind === "open_pr" ? (
                    <>
                      <div className="factory-scard__row">
                        <span>Before opening</span>
                        <div className="factory-segmented" role="radiogroup" aria-label="Open PR gate">
                          {(["ask", "auto"] as const).map((gateValue) => (
                            <button
                              key={gateValue}
                              type="button"
                              role="radio"
                              aria-checked={step.gate === gateValue}
                              onClick={() => updateStep(step.id, (current) => ({ ...current, gate: gateValue }))}
                            >
                              {gateValue === "ask" ? "Ask me first" : "Open automatically"}
                            </button>
                          ))}
                        </div>
                      </div>
                      <div className="factory-scard__row">
                        <span>Draft PR</span>
                        <button
                          type="button"
                          className="factory-switch"
                          role="switch"
                          aria-checked={Boolean(step.draft)}
                          aria-label="Open as draft PR"
                          onClick={() => updateStep(step.id, (current) => ({ ...current, draft: !current.draft }))}
                        />
                      </div>
                    </>
                  ) : (
                    <div className="factory-scard__row">
                      <span>After it passes</span>
                      <div className="factory-segmented" role="radiogroup" aria-label={`Gate for ${step.label}`}>
                        {(["auto", "pause"] as const).map((gateValue) => (
                          <button
                            key={gateValue}
                            type="button"
                            role="radio"
                            aria-checked={step.gate === gateValue}
                            onClick={() => updateStep(step.id, (current) => ({ ...current, gate: gateValue }))}
                          >
                            {gateValue === "auto" ? "Auto-advance" : "Pause for me"}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}

                  {step.kind === "commit" ? (
                    <div className="factory-scard__row">
                      <span>Auto-commit</span>
                      <div className="factory-scard__inline-row">
                        <button
                          type="button"
                          className="factory-switch"
                          role="switch"
                          aria-checked={typeof step.autoCommitIdleMin === "number"}
                          aria-label="Enable auto-commit after idle"
                          onClick={() => updateStep(step.id, (current) => ({
                            ...current,
                            autoCommitIdleMin: typeof current.autoCommitIdleMin === "number" ? null : 10,
                          }))}
                        />
                        {typeof step.autoCommitIdleMin === "number" ? (
                          <span className="factory-ap-help">
                            After{" "}
                            <input
                              type="number"
                              className="factory-input factory-input--tiny"
                              min={5}
                              max={60}
                              aria-label="Auto-commit idle minutes"
                              value={step.autoCommitIdleMin}
                              onChange={(event) => {
                                const parsed = Number.parseInt(event.target.value, 10);
                                if (Number.isFinite(parsed)) {
                                  updateStep(step.id, (current) => ({
                                    ...current,
                                    autoCommitIdleMin: Math.max(5, Math.min(60, parsed)),
                                  }));
                                }
                              }}
                            />{" "}
                            min idle in Semi-auto
                          </span>
                        ) : (
                          <span className="factory-ap-help">Off until opted in</span>
                        )}
                      </div>
                    </div>
                  ) : null}

                  {step.kind === "review" ? (
                    <>
                      <div className="factory-scard__row">
                        <span>Auto-fix findings</span>
                        <button
                          type="button"
                          className="factory-switch"
                          role="switch"
                          aria-checked={step.resolveFindings !== false}
                          aria-label="Auto-fix findings"
                          onClick={() => updateStep(step.id, (current) => ({
                            ...current,
                            resolveFindings: current.resolveFindings === false,
                          }))}
                        />
                      </div>
                      <label className="factory-scard__row">
                        <span>Max fix rounds</span>
                        <input
                          type="number"
                          className="factory-input factory-input--tiny"
                          min={1}
                          max={3}
                          value={step.fixRounds ?? 2}
                          onChange={(event) => {
                            const parsed = Number.parseInt(event.target.value, 10);
                            if (Number.isFinite(parsed)) {
                              updateStep(step.id, (current) => ({
                                ...current,
                                fixRounds: Math.max(1, Math.min(3, parsed)),
                              }));
                            }
                          }}
                        />
                      </label>
                    </>
                  ) : null}

                  {step.kind === "prompt" ? (
                    <>
                      <div className="factory-scard__row">
                        <span>Runs</span>
                        <div className="factory-segmented" role="radiogroup" aria-label={`When ${step.label} runs`}>
                          {(["always", "logic"] as const).map((whenValue) => (
                            <button
                              key={whenValue}
                              type="button"
                              role="radio"
                              aria-checked={(step.when ?? "always") === whenValue}
                              onClick={() => updateStep(step.id, (current) => ({ ...current, when: whenValue }))}
                            >
                              {whenValue === "always" ? "Always" : "When Logic changes"}
                            </button>
                          ))}
                        </div>
                      </div>
                      <div className="factory-scard__row">
                        <span>Source</span>
                        <div className="factory-segmented" role="radiogroup" aria-label="Prompt source">
                          <button
                            type="button"
                            role="radio"
                            aria-checked={!step.snippetId}
                            onClick={() => {
                              const resolvedText = resolveStepPromptText(step, project.key, library.snippets).text;
                              updateStep(step.id, (current) => ({
                                ...current,
                                snippetId: undefined,
                                text: resolvedText,
                              }));
                            }}
                          >
                            Inline
                          </button>
                          <button
                            type="button"
                            role="radio"
                            aria-checked={Boolean(step.snippetId)}
                            disabled={uniqueSnippets.length === 0}
                            onClick={() => {
                              const first = uniqueSnippets[0];
                              if (first) {
                                updateStep(step.id, (current) => ({
                                  ...current,
                                  snippetId: first.id,
                                  text: undefined,
                                }));
                              }
                            }}
                          >
                            Snippet
                          </button>
                        </div>
                      </div>
                      {step.snippetId ? (
                        <div className="factory-scard__row">
                          <span>Snippet</span>
                          <div className="factory-scard__snippet-box">
                            <Select
                              aria-label="Prompt snippet"
                              value={step.snippetId}
                              options={uniqueSnippets.map((snippet) => ({
                                value: snippet.id,
                                label: snippet.name,
                                description: snippet.scope === "profile" ? "Profile" : project.label,
                              }))}
                              onChange={(nextSnippetId) => updateStep(step.id, (current) => ({
                                ...current,
                                snippetId: nextSnippetId,
                                text: undefined,
                              }))}
                            />
                            {resolvedPrompt ? (
                              <div className="factory-scard__snippet-preview">
                                <FactoryPromptInlinePreview text={resolvedPrompt.text} skills={skills} />
                              </div>
                            ) : null}
                          </div>
                        </div>
                      ) : (
                        <div className="factory-scard__composer-wrap">
                          <FactorySkillPromptComposer
                            value={step.text ?? ""}
                            onChange={(nextText) => updateStepDraft(step.id, (current) => ({ ...current, text: nextText }))}
                            onBlur={() => flushPendingDraft(true)}
                            skills={skills}
                            configuredHarnesses={configuredHarnesses}
                            ariaLabel={`Prompt for ${step.label}`}
                          />
                          {step.text?.trim() ? (
                            <button
                              type="button"
                              className="button button--ghost factory-btn--sm"
                              onClick={() => handleSaveInlineAsSnippet(step)}
                            >
                              Save as snippet
                            </button>
                          ) : null}
                        </div>
                      )}
                    </>
                  ) : null}
                </div>
              ) : null}
            </li>
          );
        })}
      </ol>

      {editing && editScopeChoice !== "ask" ? (
        <div className="factory-workflow-add-row">
          <button type="button" className="button button--secondary factory-btn--sm" onClick={() => insertPromptStep()}>
            + Prompt step
          </button>
          {uniqueSnippets.length > 0 ? (
            <Select
              aria-label="Add step from snippet"
              value=""
              options={[
                { value: "", label: "+ From snippet…" },
                ...uniqueSnippets.map((snippet) => ({ value: snippet.id, label: snippet.name })),
              ]}
              onChange={(snippetId) => {
                if (snippetId) insertPromptStep(snippetId);
              }}
            />
          ) : null}
        </div>
      ) : null}

      {deletedUndo ? (
        <div className="factory-workflow-banner" role="status">
          <span>Removed &quot;{deletedUndo.step.label}&quot;.</span>
          <button
            type="button"
            className="button button--ghost factory-btn--sm"
            onClick={() => {
              const restored = [...resolved.steps];
              restored.splice(Math.min(deletedUndo.index, restored.length), 0, deletedUndo.step);
              commitSteps(restored);
              setDeletedUndo(undefined);
            }}
          >
            Undo
          </button>
        </div>
      ) : null}

      <div className="factory-ap-help">
        Badges stick to the branch head that passed. New commits mark them ↻ stale and the step runs again.
      </div>
    </section>
  );
}

export function FactoryWorkflowLibraryView(props: {
  project: FactoryProjectOption;
  projects: readonly FactoryProjectOption[];
  library: FactoryWorkflowLibrarySnapshot;
  skills: readonly FactoryProjectSkill[];
  configuredHarnesses: readonly string[];
  onSaveLibrary: (next: FactoryWorkflowLibrarySnapshot) => Promise<void> | void;
  onBack: () => void;
}) {
  const { project, projects, library, skills, configuredHarnesses, onSaveLibrary, onBack } = props;
  const [editingSnippetKey, setEditingSnippetKey] = useState<string | undefined>(undefined);
  const [editingSnippetDraft, setEditingSnippetDraft] = useState<string>("");
  const [newSnippetName, setNewSnippetName] = useState<string | undefined>(undefined);
  const [newSnippetText, setNewSnippetText] = useState("");
  const workflows = useMemo(() => allFactoryWorkflows(library.workflows), [library.workflows]);

  const usageSummary = (workflowId: string): string => {
    const used: string[] = [];
    const customized: string[] = [];
    for (const candidate of projects) {
      const assignment = library.assignments[candidate.key];
      const effectiveId = assignment?.workflowId ?? "pr-early";
      if (effectiveId !== workflowId) continue;
      if (assignment?.override) customized.push(candidate.label);
      else used.push(candidate.label);
    }
    const parts = [
      used.length > 0 ? `Used by ${used.join(", ")}` : "",
      customized.length > 0 ? `customized in ${customized.join(", ")}` : "",
    ].filter(Boolean);
    return parts.join(" · ") || "Not assigned";
  };

  const handleDuplicateWorkflow = (workflow: FactoryWorkflow) => {
    const taken = new Set(workflows.map((wf) => wf.id));
    const id = makeCustomId(workflow.id, taken);
    const copy: FactoryWorkflow = {
      id,
      name: `${workflow.name} copy`,
      builtin: false,
      revision: 1,
      steps: workflow.steps.map(cloneFactoryWorkflowStep),
    };
    void onSaveLibrary({
      ...library,
      workflows: [...library.workflows, copy],
    });
  };

  const handleUseForProject = (workflowId: string) => {
    void onSaveLibrary({
      ...library,
      assignments: {
        ...library.assignments,
        [project.key]: { workflowId },
      },
    });
    onBack();
  };

  const snippetGroups = useMemo(() => {
    const byId = new Map<string, FactoryPromptSnippet[]>();
    for (const snippet of library.snippets) {
      const list = byId.get(snippet.id) ?? [];
      list.push(snippet);
      byId.set(snippet.id, list);
    }
    return [...byId.entries()];
  }, [library.snippets]);

  const handleUpdateSnippet = (target: FactoryPromptSnippet, nextText: string) => {
    if (nextText === target.text) return;
    void onSaveLibrary({
      ...library,
      snippets: library.snippets.map((snippet) =>
        snippet.id === target.id && snippet.scope === target.scope
          ? { ...snippet, text: nextText, revision: snippet.revision + 1 }
          : snippet,
      ),
    });
  };

  const handleOverrideSnippetForProject = (profileSnippet: FactoryPromptSnippet) => {
    const exists = library.snippets.some(
      (snippet) => snippet.id === profileSnippet.id && snippet.scope === project.key,
    );
    if (exists) {
      setEditingSnippetKey(`${project.key}::${profileSnippet.id}`);
      return;
    }
    const override: FactoryPromptSnippet = {
      id: profileSnippet.id,
      name: profileSnippet.name,
      scope: project.key as `directory:${string}`,
      text: profileSnippet.text,
      revision: 1,
    };
    void onSaveLibrary({
      ...library,
      snippets: [...library.snippets, override],
    });
    setEditingSnippetKey(`${project.key}::${profileSnippet.id}`);
  };

  const handleCreateSnippet = () => {
    const name = newSnippetName?.trim().slice(0, MAX_FACTORY_WORKFLOW_NAME_LENGTH);
    if (!name) return;
    const taken = new Set(library.snippets.map((snippet) => snippet.id));
    const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32) || "snippet";
    const id = taken.has(slug) ? makeCustomId(slug, taken) : slug;
    const created: FactoryPromptSnippet = {
      id,
      name,
      scope: "profile",
      text: newSnippetText,
      revision: 1,
    };
    setNewSnippetName(undefined);
    setNewSnippetText("");
    void onSaveLibrary({
      ...library,
      snippets: [...library.snippets, created],
    });
  };

  return (
    <div className="factory-workflow-library" data-testid="factory-workflow-library">
      <div className="factory-workflow-library__head">
        <button type="button" className="button button--ghost factory-btn--sm" onClick={onBack}>
          ← {project.label}
        </button>
        <h3>Workflow &amp; Snippet Library</h3>
      </div>

      <div className="factory-workflow-library__group">
        <div className="factory-ap-field__label">Workflows</div>
        {workflows.map((workflow) => (
          <div key={workflow.id} className="factory-lib-card">
            <div className="factory-lib-card__head">
              <strong>{workflow.name}</strong>
              {workflow.builtin ? <span className="factory-ap-source-pill">Built-in</span> : null}
              <span className="factory-workflow-mode-tag factory-mono" data-mode={factoryPrModeOf(workflow.steps)}>
                {factoryPrModeOf(workflow.steps) === "late" ? "PR late" : "PR early"}
              </span>
            </div>
            <div className="factory-lib-card__chain">{stepChainLabel(workflow.steps)}</div>
            <div className="factory-lib-card__foot">
              <span className="factory-ap-help">{usageSummary(workflow.id)}</span>
              <div className="factory-lib-card__actions">
                <button type="button" className="button button--secondary factory-btn--sm" onClick={() => handleUseForProject(workflow.id)}>
                  Use for {project.label}
                </button>
                <button type="button" className="button button--ghost factory-btn--sm" onClick={() => handleDuplicateWorkflow(workflow)}>
                  Duplicate
                </button>
              </div>
            </div>
          </div>
        ))}
      </div>

      <div className="factory-workflow-library__group">
        <div className="factory-workflow-library__subhead">
          <span className="factory-ap-field__label">Prompt snippets</span>
          <button
            type="button"
            className="button button--secondary factory-btn--sm"
            onClick={() => {
              setNewSnippetName("");
              setNewSnippetText("");
            }}
          >
            + New snippet
          </button>
        </div>
        <div className="factory-ap-help">
          Profile snippets work in every project. A project snippet with the same id replaces the profile version in that project.
        </div>

        {newSnippetName !== undefined ? (
          <div className="factory-lib-card">
            <input
              type="text"
              className="factory-input"
              aria-label="New snippet name"
              placeholder="e.g. Bug Hunt & Scaling Audit"
              value={newSnippetName}
              onChange={(event) => setNewSnippetName(event.target.value)}
            />
            <FactorySkillPromptComposer
              value={newSnippetText}
              onChange={setNewSnippetText}
              skills={skills}
              configuredHarnesses={configuredHarnesses}
              ariaLabel="New snippet prompt"
            />
            <div className="factory-lib-card__actions">
              <button type="button" className="button button--primary factory-btn--sm" onClick={handleCreateSnippet}>
                Create snippet
              </button>
              <button type="button" className="button button--ghost factory-btn--sm" onClick={() => setNewSnippetName(undefined)}>
                Cancel
              </button>
            </div>
          </div>
        ) : null}

        {snippetGroups.length === 0 ? (
          <div className="factory-ap-help">No saved prompt snippets yet.</div>
        ) : snippetGroups.map(([id, versions]) => (
          <div key={id} className="factory-lib-card">
            <div className="factory-lib-card__head">
              <strong>{versions[0]!.name}</strong>
              <span className="factory-mono factory-ap-help">{id}</span>
            </div>
            {versions.map((snippet) => {
              const key = `${snippet.scope}::${snippet.id}`;
              const isEditing = editingSnippetKey === key;
              const scopeLabel = snippet.scope === "profile"
                ? "PROFILE"
                : (projects.find((p) => p.key === snippet.scope)?.label ?? snippet.scope.replace(/^directory:/, "")).toUpperCase();
              return (
                <div key={key} className="factory-lib-snippet-ver">
                  <div className="factory-lib-snippet-ver__head">
                    <span className="factory-ap-source-pill">{scopeLabel}</span>
                    <div className="factory-lib-card__actions">
                      <button
                        type="button"
                        className="button button--ghost factory-btn--sm"
                        onClick={() => {
                          if (isEditing) {
                            handleUpdateSnippet(snippet, editingSnippetDraft);
                            setEditingSnippetKey(undefined);
                          } else {
                            setEditingSnippetDraft(snippet.text);
                            setEditingSnippetKey(key);
                          }
                        }}
                      >
                        {isEditing ? "Done" : "Edit"}
                      </button>
                      {snippet.scope === "profile" ? (
                        <button
                          type="button"
                          className="button button--ghost factory-btn--sm"
                          onClick={() => {
                            setEditingSnippetDraft(snippet.text);
                            handleOverrideSnippetForProject(snippet);
                          }}
                        >
                          Override for {project.label}
                        </button>
                      ) : null}
                    </div>
                  </div>
                  {isEditing ? (
                    <FactorySkillPromptComposer
                      value={editingSnippetDraft}
                      onChange={setEditingSnippetDraft}
                      onBlur={() => handleUpdateSnippet(snippet, editingSnippetDraft)}
                      skills={skills}
                      configuredHarnesses={configuredHarnesses}
                      ariaLabel={`Edit snippet ${snippet.name}`}
                    />
                  ) : (
                    <FactoryPromptInlinePreview text={snippet.text} skills={skills} />
                  )}
                </div>
              );
            })}
          </div>
        ))}
      </div>
    </div>
  );
}
