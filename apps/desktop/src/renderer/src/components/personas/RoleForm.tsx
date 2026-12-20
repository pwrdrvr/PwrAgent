import { useRef, useState } from "react";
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
  const { values, set, dirty } = useSettingsDraft({
    name: role ? duplicate ? role.name.slice(0, 55) + " copy" : role.name : "",
    slug: role ? role.slug + (duplicate ? "-copy" : "") : "",
    description: role?.description ?? "",
    mode: role?.mode ?? "isolated",
    project: role?.projectKey ?? "",
    backend: defaults.defaultBackend,
    model: defaults.defaultModel,
    effort: defaults.defaultReasoningEffort,
  });
  const [manual, setManual] = useState(Boolean(role));
  const [discard, setDiscard] = useState(false);
  const form = useRef<HTMLFormElement>(null);
  const dismiss = () => {
    if (busy) return;
    if (dirty) setDiscard(true);
    else cancel();
  };
  useDismissableLayer({ open: true, surfaceRef: form, onDismiss: dismiss });
  const { project, backend, model, effort, mode } = values;
  const name = values.name.trim();
  const slug = manual ? values.slug.trim() : slugFor(name);
  const description = values.description.trim();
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
  return (
    <form className="persona-card persona-form" ref={form} aria-label={label}
      onSubmit={(event) => {
        event.preventDefault();
        if (!valid || busy || discard) return;
        if (edit && role) {
          save({ action: "edit", id: role.id, updatedAt: role.updatedAt, name, description });
          return;
        }
        save({ action: "create", definition: {
          name, description, slug, mode, scope: project ? "project" : "profile",
          ...(project ? { projectKey: project } : {}),
          defaultBackend: backend, defaultModel: model, defaultReasoningEffort: effort,
          toolAllowlist: [],
        } });
      }}>
      <header className="persona-row">
        <strong>{duplicate ? "Duplicate role" : label}</strong>
        {edit && <AllowlistChip tools={role?.toolAllowlist} />}
      </header>
      {!role && directory.presets.length > 0 && <Select aria-label="Name from preset" value=""
        placeholder="Name from preset"
        options={directory.presets.map((item) => ({ value: item.id, label: item.name }))}
        onChange={(id) => changeName(directory.presets.find((item) => item.id === id)?.name ?? "")} />}
      <label>Name<input required maxLength={60} value={values.name} onChange={(e) => changeName(e.target.value)} /></label>
      {edit ? <div>Slug · <code>{slug}</code></div> : <label>Slug<input required maxLength={80} value={slug} onChange={(e) => {
        setManual(true);
        set("slug", e.target.value);
      }} /></label>}
      {collision && <div role="alert">Slug in use in {project || "All projects"}</div>}
      <label>Description<textarea required maxLength={2048} rows={3} value={values.description}
        onChange={(e) => set("description", e.target.value)} /></label>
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
        {!duplicate && <div>Saved as an empty allowlist. Tools are added outside this form.</div>}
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
