import { useEffect, useRef, useState } from "react";
import type { AssignedAgent } from "@pwragent/shared/assigned-agents";
import type { PersonaDirectory, PersonaMutation } from "@pwragent/shared/persona-directory";
import { useSettingsDraft } from "../../features/settings/useSettingsDraft";
import { useDismissableLayer } from "../../lib/useDismissableLayer";
import { AllowlistChip, RoleAllowlist } from "./RoleAllowlist";
import { ProjectLabel, runsAs, type ProjectIndex } from "./PersonaLabels";
import { Select } from "../Select";

export type RoleDraft = { action: "create" } | { action: "duplicate" | "edit"; role: AssignedAgent };

function slugFor(name: string) {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
}

export function RoleForm({ draft, directory, projects, busy, save, cancel }: {
  draft: RoleDraft;
  directory: PersonaDirectory;
  projects: ProjectIndex;
  busy: boolean;
  save: (mutation: PersonaMutation) => void;
  cancel: () => void;
}) {
  const role = draft.action === "create" ? undefined : draft.role;
  const edit = draft.action === "edit";
  const duplicate = draft.action === "duplicate";
  const defaults = role ?? directory.defaults;
  const existingInstruction = role ? directory.roleInstructions?.[role.id] : undefined;
  const initialInstructionsText = edit ? (existingInstruction?.body ?? "") : "";
  const initialTemplateId = edit ? (role?.instructionsTemplateId ?? "") : "";
  const { values, set, dirty } = useSettingsDraft({
    name: role ? duplicate ? role.name.slice(0, 55) + " copy" : role.name : "",
    slug: role ? role.slug + (duplicate ? "-copy" : "") : "",
    description: role?.description ?? "",
    instructionMode: "write" as "write" | "saved",
    instructionsText: initialInstructionsText,
    instructionsTemplateId: initialTemplateId,
    mode: role?.mode ?? "isolated",
    project: role?.projectKey ?? "",
    backend: defaults.defaultBackend,
    model: defaults.defaultModel,
    effort: defaults.defaultReasoningEffort,
  });
  const [manual, setManual] = useState(Boolean(role));
  const [discard, setDiscard] = useState(false);
  const [copiedSourceInstructions, setCopiedSourceInstructions] = useState(false);
  const form = useRef<HTMLFormElement>(null);
  const nameInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    nameInputRef.current?.focus();
  }, []);

  const dismiss = () => {
    if (busy) return;
    if (dirty) setDiscard(true);
    else cancel();
  };
  useDismissableLayer({ open: true, surfaceRef: form, onDismiss: dismiss });
  const { project, backend, model, effort, mode, instructionMode } = values;
  const name = values.name.trim();
  const slug = manual ? values.slug.trim() : slugFor(name);
  const description = values.description.trim();
  const instructionsText = values.instructionsText.trim();
  const selectedTemplateId = values.instructionsTemplateId.trim();
  const prompts = directory.prompts ?? [];
  const selectedPrompt = prompts.find((item) => item.name === selectedTemplateId);
  const collision = !edit && directory.roles.some((entry) =>
    entry.slug === slug && (entry.projectKey ?? "") === project);
  const catalog = directory.backends.find((item) => item.kind === backend)?.launchpadOptions;
  const models = catalog?.models ?? [];
  const selected = models.find((item) => item.id === model);
  const efforts = selected?.reasoningEfforts ?? catalog?.reasoningEfforts ?? [];
  const valid = name && description && (edit || (/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/.test(slug) && !collision && model && effort));
  const label = edit ? "Edit role" : "Create role";
  function changeName(value: string) {
    set("name", value.slice(0, 60));
  }

  function submitForm(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!valid || busy || discard) return;
    if (edit && role) {
      const instructionEdit: Partial<Extract<PersonaMutation, { action: "edit" }>> = {};
      if (instructionMode === "saved") {
        if (selectedTemplateId !== initialTemplateId) {
          instructionEdit.instructionsTemplateId = selectedTemplateId || null;
        }
      } else if (instructionsText !== initialInstructionsText.trim()) {
        if (instructionsText) {
          instructionEdit.instructions = instructionsText;
        } else if (role.instructionsTemplateId) {
          instructionEdit.instructionsTemplateId = null;
        }
      }
      save({
        action: "edit",
        id: role.id,
        updatedAt: role.updatedAt,
        name,
        description,
        ...instructionEdit,
      });
      return;
    }
    const useSaved = instructionMode === "saved" && selectedTemplateId;
    const useWrite = instructionMode === "write" && instructionsText;
    save({
      action: "create",
      definition: {
        name,
        description,
        slug,
        mode,
        scope: project ? "project" : "profile",
        ...(project ? { projectKey: project } : {}),
        defaultBackend: backend,
        defaultModel: model,
        defaultReasoningEffort: effort,
        ...(useSaved ? { instructionsTemplateId: selectedTemplateId } : {}),
        toolAllowlist: [],
      },
      ...(useWrite ? { instructions: instructionsText } : {}),
    });
  }

  return (
    <form className="persona-card persona-form" ref={form} aria-label={label} onSubmit={submitForm}>
      <header className="persona-row">
        <strong>{duplicate ? "Duplicate role" : label}</strong>
        {edit && <AllowlistChip tools={role?.toolAllowlist} />}
      </header>
      {!role && directory.presets.length > 0 && <>
        <Select aria-label="Start from preset" value=""
          placeholder="Start from preset"
          options={directory.presets.map((item) => ({ value: item.id, label: item.name }))}
          onChange={(id) => {
            const preset = directory.presets.find((item) => item.id === id);
            if (!preset) return;
            changeName(preset.name);
            if (preset.instructions) {
              set("instructionMode", "write");
              set("instructionsText", preset.instructions);
            }
          }} />
        <div className="persona-muted">Presets fill the name and instructions. Owner tools stay off.</div>
      </>}
      <label>Name<input ref={nameInputRef} required maxLength={60} value={values.name} onChange={(e) => changeName(e.target.value)} /></label>
      {edit ? <div>Slug · <code>{slug}</code></div> : <label>Slug<input required maxLength={80} value={slug} onChange={(e) => {
        setManual(true);
        set("slug", e.target.value);
      }} /></label>}
      {collision && <div role="alert">Slug in use in {project || "All projects"}</div>}
      <label>Description<textarea required maxLength={2048} rows={2} value={values.description}
        onChange={(e) => set("description", e.target.value)} /></label>

      <div className="persona-field-group">
        <div className="persona-row">
          <span>Instructions</span>
          <div className="persona-row" role="group" aria-label="Instructions source">
            <button type="button" className="button button--secondary" aria-pressed={instructionMode === "write"}
              onClick={() => set("instructionMode", "write")}>Write</button>
            <button type="button" className="button button--secondary" aria-pressed={instructionMode === "saved"}
              disabled={prompts.length === 0}
              onClick={() => set("instructionMode", "saved")}>Use saved prompt</button>
          </div>
        </div>
        {duplicate && !copiedSourceInstructions && (
          <div className="persona-row">
            <span className="persona-muted">Instructions aren’t copied.</span>
            {existingInstruction?.body && (
              <button type="button" className="button button--secondary" onClick={() => {
                set("instructionMode", "write");
                set("instructionsText", existingInstruction.body ?? "");
                setCopiedSourceInstructions(true);
              }}>Copy instructions</button>
            )}
          </div>
        )}
        {instructionMode === "write" ? (
          <>
            <textarea
              aria-label="Instructions"
              maxLength={16000}
              rows={4}
              placeholder="Tell this role how to work, delegate, and report results"
              value={values.instructionsText}
              onChange={(e) => set("instructionsText", e.target.value)}
            />
            {!instructionsText && (
              <div className="persona-muted">No instructions. Workers get only the task.</div>
            )}
          </>
        ) : (
          <>
            <Select
              aria-label="Saved prompt"
              value={selectedTemplateId}
              placeholder="Choose a saved prompt"
              options={prompts.map((item) => ({
                value: item.name,
                label: item.name,
                description: item.description,
              }))}
              onChange={(value) => set("instructionsTemplateId", value)}
            />
            {selectedPrompt ? (
              <pre className="persona-instructions-body">{selectedPrompt.body}</pre>
            ) : (
              <div className="persona-muted">No instructions. Workers get only the task.</div>
            )}
          </>
        )}
        {edit && (
          <div className="persona-muted">Tasks already running keep the instructions they started with.</div>
        )}
      </div>

      {edit && role ? <>
        <div>{mode === "singleton" ? "Standing" : "Per task"} · {role.scope === "profile"
          ? "All projects" : <ProjectLabel projects={projects} projectKey={project} detail />}</div>
        <div>Runs as · {runsAs(directory, role)}</div>
        <div>Fixed after creation. Duplicate to change.</div>
        <RoleAllowlist tools={role?.toolAllowlist} />
      </> : <>
        <span>Mode</span>
        <div className="persona-row" role="group" aria-label="Mode">
          <button type="button" className="button button--secondary" aria-pressed={mode === "singleton"}
            onClick={() => set("mode", "singleton")}>Standing</button>
          <button type="button" className="button button--secondary" aria-pressed={mode === "isolated"}
            onClick={() => set("mode", "isolated")}>Per task</button>
          {mode === "singleton" ? "One thread, tasks queue" : "New thread for each task"}
        </div>
        <span>Scope</span>
        <Select aria-label="Scope" value={project} onChange={(value) => set("project", value)}
          options={[{ value: "", label: "All projects" }, ...Array.from(projects, ([value, item]) => ({ value, label: item.name, description: item.path }))]} />
        <span>Runs as</span>
        {!model && <div role="status">Choose an available backend and model.</div>}
        <Select aria-label="Provider" value={backend} placeholder={directory.backends.find((item) => item.kind === backend)?.label ?? backend}
          options={directory.backends.filter((item) => item.available).map((item) => ({ value: item.kind, label: item.label }))}
          onChange={(value) => {
            if (value === backend) return;
            set("backend", value);
            const options = directory.backends.find((item) => item.kind === value)?.launchpadOptions;
            const next = options?.models?.find((item) => item.current) ?? options?.models?.[0];
            set("model", next?.id ?? "");
            set("effort", next?.defaultReasoningEffort ?? next?.reasoningEfforts?.[0] ?? options?.reasoningEfforts?.[0] ?? directory.defaults.defaultReasoningEffort);
          }} />
        <Select aria-label="Model" value={model} placeholder={model || "Choose model"}
          options={models.map((item) => ({ value: item.id, label: item.label ?? item.id }))}
          onChange={(value) => {
            set("model", value);
            const next = models.find((item) => item.id === value);
            set("effort", next?.defaultReasoningEffort ?? next?.reasoningEfforts?.[0] ?? catalog?.reasoningEfforts?.[0] ?? directory.defaults.defaultReasoningEffort);
          }} />
        <Select aria-label="Effort" value={effort} placeholder={effort || "Default"}
          options={efforts.map((value) => ({ value, label: value }))} onChange={(value) => set("effort", value)} />
        <div className="persona-row"><span>Owner tools</span><span className="chip">No owner tools</span></div>
        {!duplicate && <div>Add owner tools from the role’s page after creating it.</div>}
        {duplicate && <div>The tool allowlist isn’t copied. The copy starts with no owner tools.</div>}
      </>}
      <div className="persona-row">
        {discard ? <>
          <strong>Discard changes?</strong>
          <button type="button" className="button button--secondary" onClick={cancel}>Discard</button>
          <button type="button" className="button button--secondary" onClick={() => setDiscard(false)}>Keep editing</button>
        </> : <>
          <button type="button" className="button button--secondary" disabled={busy} onClick={dismiss}>Cancel</button>
          <button type="submit" className="button button--primary" disabled={!valid || busy}>{edit ? "Save" : label}</button>
        </>}
      </div>
    </form>
  );
}
