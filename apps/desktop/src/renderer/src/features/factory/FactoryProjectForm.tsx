import { useState, type FormEvent } from "react";
import type { FactoryBranchSelection, FactoryProjectOption, FactoryProjectReadRequest } from "@pwragent/shared/factory-projection";
import { parseFactoryWorkItem } from "@pwragent/shared/factory-work-item";
import { PendingSpinner } from "../../components/PendingSpinner";
import { Select } from "../../components/Select";
import { RefreshIcon } from "../../icons";
import { ProjectPicker } from "../composer/ProjectPicker";
import { FactoryObservationTime } from "./FactoryObservationTime";

export type FactorySurfaceMode = "board" | "policy" | "delivery_loop";

export type FactoryScope = Pick<FactoryProjectReadRequest, "projectKey" | "repository">;

const TRACKING_OPTIONS = [
  { value: "issue", label: "GitHub issue" },
  { value: "pull_request", label: "GitHub pull request" },
  { value: "jira", label: "Jira issue" },
  { value: "linear", label: "Linear issue" },
];

export function FactoryProjectBar(props: {
  projects: FactoryProjectOption[];
  selected?: FactoryProjectOption;
  /** The repository a read confirmed with GitHub, which names it canonically. */
  confirmed?: { owner: string; name: string };
  recents: ReadonlyMap<string, number>;
  busy: boolean;
  online: boolean;
  onSelect: (project: FactoryProjectOption) => void;
  onRefresh: () => void;
  adding?: AddProjectState;
  /** When the pull request inventory on the board was read from GitHub. */
  observedAt?: number;
  /** When the selected project is Linear-connected, offer Board | Policy | Delivery loop. */
  showSurfaceSwitch?: boolean;
  surface?: FactorySurfaceMode;
  onSelectSurface?: (surface: FactorySurfaceMode) => void;
}) {
  const directories = props.projects.map((project) => ({
    key: project.key, kind: "directory" as const, label: project.label, path: project.path,
    latestUpdatedAt: props.recents.get(project.key),
  }));
  const value = directories.find((directory) => directory.key === props.selected?.key);
  const origin = props.selected?.origin;
  return (
    <div className="factory-project-bar">
      {/* The picker's own "Add directory…" row registers a new project. */}
      <ProjectPicker value={value} directories={directories} portal defaultOpen={!props.selected} emptyLabel="Choose a project"
        disabled={props.busy || props.adding?.busy}
        onPickFromDisk={props.adding?.add} picking={props.adding?.busy} pickError={props.adding?.error}
        onSelect={(directory) => {
          const project = props.projects.find((candidate) => candidate.key === directory.key);
          if (project?.requiresRegistration) props.adding?.addPath(project.path, project.tracked === false && project.origin ? project.key : undefined);
          else if (project) props.onSelect(project);
        }} />
      {props.adding?.error ? <span className="factory-warning" role="alert">{props.adding.error}</span> : null}
      {origin ? (
        <span className="factory-origin">
          {props.confirmed ? `${props.confirmed.owner}/${props.confirmed.name}` : `${origin.owner}/${origin.repository}`}
        </span>
      ) : props.selected ? (
        <span className="factory-warning" role="status">No GitHub origin. Factory reads pull requests from origin.</span>
      ) : null}
      <span className="factory-project-bar__spacer" />
      {props.showSurfaceSwitch && props.onSelectSurface ? (
        <div className="factory-view-switch" role="group" aria-label="Factory surface">
          <button
            type="button"
            className="factory-view-switch__button"
            aria-pressed={(props.surface ?? "board") === "board"}
            onClick={() => props.onSelectSurface!("board")}
          >
            Board
          </button>
          <button
            type="button"
            className="factory-view-switch__button"
            aria-pressed={props.surface === "policy"}
            onClick={() => props.onSelectSurface!("policy")}
          >
            Policy
          </button>
          <button
            type="button"
            className="factory-view-switch__button"
            aria-pressed={props.surface === "delivery_loop"}
            onClick={() => props.onSelectSurface!("delivery_loop")}
          >
            Delivery loop
          </button>
        </div>
      ) : null}
      {/* A read reports itself inside this row, never as a banner above the
          board: the slot always holds the label's width, so refreshing or
          selecting a card cannot reflow or re-wrap the toolbar. It is mounted
          before any project is chosen, so the first read is announced too. */}
      <span className="factory-refresh-status" data-testid="factory-refresh-status">
        <span className="factory-context factory-refresh-status__sizer" aria-hidden="true">Refreshing…</span>
        <span className="factory-context" aria-live="polite" aria-atomic="true">{props.busy ? "Refreshing…" : ""}</span>
      </span>
      {props.observedAt !== undefined ? (
        <FactoryObservationTime label="Pull requests observed" value={props.observedAt} />
      ) : null}
      {origin ? (
        <button className="factory-icon-button tooltip-target" type="button" onClick={props.onRefresh}
          aria-label="Refresh pull requests" data-tooltip="Refresh pull requests"
          aria-busy={props.busy || undefined} disabled={props.busy || !props.online}>
          {props.busy ? <PendingSpinner pairing="paired" /> : <RefreshIcon size={14} />}
        </button>
      ) : null}
    </div>
  );
}

/** Registers a folder through the composer's dialog, then names the project it became. */
export type AddProjectState = { add: () => void; addPath: (path: string, projectKey?: string) => void; busy: boolean; error?: string };

export function FactoryBranchForm(props: {
  scope?: FactoryScope;
  busy: boolean;
  observedRepository?: { scope: FactoryScope; id: string };
  onRead: (scope: FactoryScope, candidate: FactoryBranchSelection) => void;
}) {
  const [tracker, setTracker] = useState("issue");
  const [trackingError, setTrackingError] = useState("");
  const scope = props.scope;
  const observed = props.observedRepository;
  const observedId = scope && observed?.scope.projectKey === scope.projectKey
    && observed.scope.repository.toLowerCase() === scope.repository.toLowerCase() ? observed.id : undefined;

  function readBranch(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!scope) return;
    const form = new FormData(event.currentTarget);
    const field = (name: string) => String(form.get(name) ?? "").trim();
    const record = tracker === "linear" ? { provider: "linear", id: field("linearId") }
      : tracker === "jira" ? { provider: "jira", siteId: field("siteId"), id: field("jiraId") }
        : { provider: "github", kind: tracker, repositoryId: field("repositoryId"), number: Number(field("number")) };
    try {
      const workItem = parseFactoryWorkItem({ workItem: record });
      setTrackingError("");
      props.onRead(scope, {
        workItem,
        branch: field("branch"),
        baseRef: field("base"),
        worktree: field("worktree") || undefined,
        reviewIds: field("reviews").split(",").map((id) => id.trim()).filter(Boolean),
      });
    } catch (error) {
      setTrackingError(error instanceof Error ? error.message : "Check the tracking record.");
    }
  }

  return (
    <form className="factory-form" onSubmit={readBranch}>
      <fieldset disabled={props.busy}>
        <div className="factory-fields">
          <div className="factory-field">
            <label id="factory-tracker-label" htmlFor="factory-tracker">Tracking record</label>
            <Select id="factory-tracker" className="settings-input" value={tracker}
              aria-labelledby="factory-tracker-label" options={TRACKING_OPTIONS}
              onChange={(value) => { setTracker(value); setTrackingError(""); }} />
          </div>
          <TrackingFields key={JSON.stringify([scope?.projectKey, scope?.repository.toLowerCase(), tracker])} tracker={tracker}
            observedId={observedId} />
          <Field name="branch" label="Branch" placeholder="fix/keyboard-focus" maxLength={255} required />
          <Field name="base" label="Base ref" placeholder="refs/remotes/origin/main" maxLength={255} required />
          <Field name="worktree" label="Worktree path (optional)" placeholder="Absolute path" maxLength={4096} />
          <Field name="reviews" label="Review IDs (optional)" placeholder="Comma-separated IDs" maxLength={2048} />
          <button className="button button--secondary" type="submit" disabled={!scope}>Read branch evidence</button>
        </div>
        {trackingError ? <p className="factory-warning" role="alert">{trackingError}</p> : null}
      </fieldset>
    </form>
  );
}

function TrackingFields({ tracker, observedId }: { tracker: string; observedId?: string }) {
  const [repositoryId, setRepositoryId] = useState<string>();
  if (tracker === "linear") {
    return <Field name="linearId" label="Linear issue ID" placeholder="Immutable issue UUID" maxLength={36} required />;
  }
  if (tracker === "jira") {
    return (
      <>
        <Field name="siteId" label="Jira site ID" placeholder="Site or cloud ID" maxLength={128} required />
        <Field name="jiraId" label="Jira issue ID" placeholder="Immutable issue ID" maxLength={32} numeric required />
      </>
    );
  }
  return (
    <>
      <label>
        GitHub repository ID
        <input className="settings-input" name="repositoryId" value={repositoryId ?? observedId ?? ""}
          onChange={(event) => setRepositoryId(event.target.value)} placeholder="Immutable repository ID" spellCheck={false}
          maxLength={256} autoComplete="off" required />
      </label>
      <Field name="number" label={tracker === "issue" ? "Issue number" : "Pull request number"}
        placeholder="42" maxLength={16} numeric required />
    </>
  );
}

function Field(props: { name: string; label: string; placeholder: string; maxLength: number; required?: boolean; numeric?: boolean }) {
  return (
    <label>
      {props.label}
      <input className="settings-input" name={props.name} placeholder={props.placeholder} maxLength={props.maxLength}
        spellCheck={false} autoComplete="off" required={props.required}
        inputMode={props.numeric ? "numeric" : undefined} pattern={props.numeric ? "[1-9][0-9]*" : undefined} />
    </label>
  );
}
