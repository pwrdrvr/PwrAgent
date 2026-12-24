import { useCallback, useEffect, useState, type Ref } from "react";
import type { FactoryLinearIssueCounts, FactoryLinearScopeOptions } from "@pwragent/shared/factory-delivery-loop";
import { Select } from "../../components/Select";
import { getDesktopApi } from "../../lib/desktop-api";
import { FactoryLinearProjectPicker } from "./FactoryLinearProjectPicker";
import {
  buildLinearProjectOptions,
  LINEAR_PROJECT_MANUAL_VALUE,
  LINEAR_PROJECT_PENDING_VALUE,
  usesLinearProjectSearch,
} from "./factory-linear-project-options";

export interface LinearScopeSelection {
  linearTeamKey: string | null;
  linearProjectId: string | null;
}

/** A team change becomes effective only after the operator commits a project choice. */
export function useLinearScopeDraft(
  repositoryKey: string | undefined,
  saved: LinearScopeSelection,
  onSave: (scope: LinearScopeSelection) => void,
) {
  const [draft, setDraft] = useState<{ repositoryKey?: string; team: string; savedTeam: string | null }>();
  const pending = draft && draft.repositoryKey === repositoryKey && draft.savedTeam === saved.linearTeamKey;
  return {
    selection: pending ? { linearTeamKey: draft.team, linearProjectId: null } : saved,
    awaitingProject: Boolean(pending),
    changeTeam: (team: string | null) => {
      if (!team) {
        setDraft(undefined);
        onSave({ linearTeamKey: null, linearProjectId: null });
      } else if (team === saved.linearTeamKey) {
        setDraft(undefined);
      } else {
        setDraft({ repositoryKey, savedTeam: saved.linearTeamKey, team });
      }
    },
    save: (next: LinearScopeSelection) => {
      setDraft(undefined);
      onSave(next);
    },
  };
}

type LinearScopePickerOptions = FactoryLinearScopeOptions & {
  retry?: () => void;
  /** The selected team's projects are still being read, as opposed to failed or unreadable. */
  loadingProjects?: boolean;
};

type ScopeReader = (teamKey?: string) => Promise<FactoryLinearScopeOptions>;
const EMPTY_OPTIONS: FactoryLinearScopeOptions = {};

export function useLinearScopeOptions(enabled: boolean, teamKey: string | null, readOptions?: ScopeReader): LinearScopePickerOptions {
  const read = readOptions ?? getDesktopApi()?.readFactoryLinearScopeOptions;
  const [teams, setTeams] = useState<FactoryLinearScopeOptions>();
  const [attempt, setAttempt] = useState(0);
  const [projectOptions, setProjectOptions] = useState<{ teamKey: string; projects: FactoryLinearScopeOptions["projects"] }>();

  useEffect(() => {
    if (!enabled || !read) return;
    let current = true;
    void read().then(
      (result) => { if (current) setTeams(result); },
      () => { if (current) setTeams({}); },
    );
    return () => { current = false; };
  }, [attempt, enabled, read]);

  useEffect(() => {
    if (!enabled || !read || !teamKey) return;
    let current = true;
    void read(teamKey).then(
      (result) => { if (current) setProjectOptions({ teamKey, projects: result.projects }); },
      () => { if (current) setProjectOptions({ teamKey, projects: undefined }); },
    );
    return () => { current = false; };
  }, [attempt, enabled, read, teamKey]);

  if (!enabled) return EMPTY_OPTIONS;
  const selected = projectOptions?.teamKey === teamKey ? projectOptions : undefined;
  const retry = read && ((teams && !teams.teams) || (selected && !selected.projects))
    ? () => setAttempt((value) => value + 1)
    : undefined;
  return {
    teams: teams?.teams,
    projects: selected?.projects,
    retry,
    loadingProjects: Boolean(read && teamKey && !selected),
  };
}

export function resolveLinearProjectOption(value: string | null | undefined, options: FactoryLinearScopeOptions) {
  if (!value) return undefined;
  const normalized = value.toLowerCase();
  return options.projects?.find(({ id, name, identifier }) => (
    id.toLowerCase() === normalized || identifier?.toLowerCase() === normalized || name.toLowerCase() === normalized
  ));
}

export function isWholeTeamScope(selection: LinearScopeSelection, options: FactoryLinearScopeOptions): boolean {
  return Boolean(selection.linearTeamKey && !selection.linearProjectId && (options.projects?.length ?? 0) > 1);
}

export function FactoryLinearScopeWarning({ teamKey, id }: { teamKey: string; id?: string }) {
  return (
    <span role="status" id={id}>
      <strong className="factory-scope-mark">Scoped to whole team {teamKey}</strong>
      {" — choose a Linear project to avoid pulling unrelated repos’ issues."}
    </span>
  );
}

export function FactoryLinearScopeFields(props: {
  selection: LinearScopeSelection;
  options: LinearScopePickerOptions;
  onChange: (scope: LinearScopeSelection) => void;
  onTeamChange?: (team: string | null) => void;
  awaitingProject?: boolean;
  disabled?: boolean;
  projectTriggerRef?: Ref<HTMLButtonElement>;
  teamTriggerRef?: (element: HTMLButtonElement | HTMLInputElement | null) => void;
  projectWarningId?: string;
  repositoryName?: string;
}) {
  const { selection, options, onChange, disabled, projectTriggerRef } = props;
  const { linearTeamKey, linearProjectId } = selection;
  const [manualTeam, setManualTeam] = useState<string>();
  const manualProject = manualTeam !== undefined && manualTeam === linearTeamKey;
  const typesProject = manualProject || Boolean(linearTeamKey && !options.projects);
  const focusManualProject = useCallback((input: HTMLInputElement | null) => input?.focus(), []);
  const matchedTeam = options.teams?.find(({ key, name }) => (
    key.toLowerCase() === linearTeamKey?.toLowerCase() || name.toLowerCase() === linearTeamKey?.toLowerCase()
  ));
  const matchedProject = resolveLinearProjectOption(linearProjectId, options);
  const changeTeam = (nextValue: string) => {
    const next = nextValue.trim() || null;
    if (next === (matchedTeam?.key ?? linearTeamKey)) return;
    if (props.onTeamChange) props.onTeamChange(next);
    else onChange({ linearTeamKey: next, linearProjectId: null });
  };
  const changeProject = (nextValue: string) => {
    if (nextValue === LINEAR_PROJECT_MANUAL_VALUE) {
      setManualTeam(linearTeamKey ?? undefined);
      return;
    }
    const next = nextValue.trim() || null;
    if (!props.awaitingProject && next === (matchedProject?.id ?? linearProjectId)) return;
    onChange({ linearTeamKey, linearProjectId: next });
  };

  const teamOptions = [
    { value: "", label: "Choose team" },
    ...(options.teams ?? []).map(({ key, name }) => ({ value: key, label: key, description: name })),
  ];
  if (linearTeamKey && !matchedTeam) teamOptions.push({ value: linearTeamKey, label: linearTeamKey });
  const projectOptions = buildLinearProjectOptions({
    teamKey: linearTeamKey,
    projects: options.projects,
    savedProjectId: linearProjectId,
    resolvedProjectId: matchedProject?.id,
    repositoryMatchId: uniqueLinearProjectMatch(props.repositoryName, options)?.id,
  });
  const projectField = {
    className: linearProjectId ? "factory-linear-scope__project" : "factory-linear-scope__project factory-linear-scope__project--team",
    "aria-label": "Linear project",
    "aria-describedby": props.projectWarningId,
    value: props.awaitingProject ? LINEAR_PROJECT_PENDING_VALUE : (matchedProject?.id ?? linearProjectId ?? ""),
    placeholder: "Choose project",
    options: projectOptions,
    disabled: disabled || !linearTeamKey,
    onChange: changeProject,
    ref: projectTriggerRef,
  };

  return (
    <span className="factory-linear-scope" role="group" aria-label="Linear intake scope">
      <span className="factory-linear-scope__fields">
        {options.teams ? (
          <Select className="factory-linear-scope__team" aria-label="Linear team" ref={props.teamTriggerRef}
            value={matchedTeam?.key ?? linearTeamKey ?? ""} options={teamOptions} disabled={disabled}
            onChange={changeTeam} valueTooltip />
        ) : (
          <ScopeInput label="Linear team" placeholder="Team key" value={linearTeamKey} inputRef={props.teamTriggerRef}
            disabled={disabled} onCommit={changeTeam} />
        )}
        <span className="factory-linear-scope__sep" aria-hidden="true">/</span>
        {!typesProject ? (
          usesLinearProjectSearch(options.projects)
            ? <FactoryLinearProjectPicker {...projectField} />
            : <Select {...projectField} valueTooltip />
        ) : (
          <ScopeInput label="Linear project" placeholder="Project name, ID, or UUID" value={linearProjectId}
            manual={manualProject} inputRef={manualProject ? focusManualProject : undefined} disabled={disabled}
            onCommit={(value) => {
              if ((manualProject || props.awaitingProject) && !value.trim()) return;
              setManualTeam(undefined);
              changeProject(value);
            }} />
        )}
      </span>
      {manualProject && options.projects ? (
        <button type="button" className="button button--ghost factory-btn--sm" onClick={() => setManualTeam(undefined)}>
          Choose from list
        </button>
      ) : null}
      {/* The way out when there is no list to pick from, not while one is on its way. */}
      {typesProject && props.awaitingProject && !options.projects && !options.loadingProjects ? (
        <button type="button" className="button button--ghost factory-btn--sm" disabled={disabled}
          onClick={() => changeProject("")}>
          Whole team
        </button>
      ) : null}
      {options.retry ? (
        <span className="factory-linear-scope__offline">
          Linear lists unavailable
          <button type="button" className="button button--ghost factory-btn--sm" onClick={options.retry}>Retry</button>
        </span>
      ) : null}
    </span>
  );
}

export function uniqueLinearProjectMatch(repositoryName: string | undefined, options: FactoryLinearScopeOptions) {
  const normalize = (value: string) => value.toLowerCase().replace(/[^a-z0-9]/g, "");
  const repo = repositoryName ? normalize(repositoryName) : "";
  if (!repo) return undefined;
  const matches = options.projects?.filter(({ name, identifier }) => (
    normalize(name) === repo || (identifier && normalize(identifier) === repo)
  ));
  return matches?.length === 1 ? matches[0] : undefined;
}

function ScopeInput({ label, placeholder, value, manual, disabled, onCommit, inputRef }: {
  label: string;
  placeholder: string;
  value: string | null;
  /** The operator chose to type this value over picking it. */
  manual?: boolean;
  disabled?: boolean;
  onCommit: (value: string) => void;
  inputRef?: Ref<HTMLInputElement>;
}) {
  return (
    <input key={value} ref={inputRef} type="text"
      className={manual
        ? "factory-linear-scope__input factory-linear-scope__input--manual factory-mono"
        : "factory-linear-scope__input factory-mono"}
      aria-label={label} placeholder={placeholder} defaultValue={value ?? ""} disabled={disabled}
      maxLength={label === "Linear team" ? 64 : 128}
      onBlur={(event) => onCommit(event.currentTarget.value)}
      onKeyDown={(event) => {
        if (event.key !== "Enter") return;
        event.preventDefault();
        onCommit(event.currentTarget.value);
      }}
    />
  );
}

export function FactoryLinearStatusCounts({ counts }: { counts: FactoryLinearIssueCounts }) {
  return (
    <>
      <ul className="factory-backlog__status-counts" aria-label="Linear issue counts">
        <li><strong>{counts.todo}</strong> {counts.todo === 1 ? "issue" : "issues"} in Todo</li>
        {counts.otherStatuses.map(({ name, count }) => (
          <li key={name}><strong>{count}</strong> in {name}</li>
        ))}
      </ul>
      {counts.truncated ? <p>Counts cover the first page of Linear results.</p> : null}
    </>
  );
}
