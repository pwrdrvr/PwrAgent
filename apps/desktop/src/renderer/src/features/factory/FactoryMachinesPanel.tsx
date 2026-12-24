import { useMemo, useState } from "react";
import {
  MAX_FACTORY_FLEET_REPOSITORIES,
  type FactoryFleetCommand,
  type FactoryFleetCommandResult,
  type FactoryFleetHostView,
  type FactoryFleetProjectView,
} from "@pwragent/shared/factory-fleet";
import { Select } from "../../components/Select";
import type { ConfirmSettingsLeave } from "../settings/UnsavedSettingsChanges";
import { FactoryAvailabilityEditor } from "./FactoryAvailabilityEditor";
import { FactoryEnrollmentForm } from "./FactoryEnrollmentForm";
import { FactoryTabs } from "./FactoryPrimitives";
import { FactorySlideover } from "./FactorySlideover";
import { FactoryWorkflowForm } from "./FactoryWorkflowForm";
import {
  FACTORY_GRANT_LABELS,
  factoryMachineSiblings,
  factoryMachineState,
} from "./factory-machines-model";
import { useFactoryFleet } from "./useFactoryFleet";
import "./factory-machines.css";

type MachinesTab = "machines" | "workflow" | "local";
const TABS: { value: MachinesTab; label: string }[] = [
  { value: "machines", label: "Machines" },
  { value: "workflow", label: "Project workflow" },
  { value: "local", label: "This machine" },
];

export type FactoryMachinesProject = { repositoryKey: string; projectKey: string; label: string };

function MachineRow(props: {
  host: FactoryFleetHostView;
  hosts: readonly FactoryFleetHostView[];
  project?: FactoryFleetProjectView;
  readAt: number;
  onAvailability: () => void;
}) {
  const { host, project } = props;
  const state = factoryMachineState(host, props.readAt);
  const siblings = factoryMachineSiblings(host, props.hosts);
  const status = host.status?.projects.find((entry) => entry.repositoryKey === project?.repositoryKey);
  const isMember = project?.desired?.members.includes(host.instanceId) ?? false;
  const canEdit = host.status !== undefined && host.reach !== "disconnected"
    && (host.isLocal || host.status.enrollment !== undefined);
  const facts = [
    isMember
      ? `Runs this project${status ? ` · $${status.spend.usedUsd.toFixed(2)} of $${status.spend.limitUsd.toFixed(2)} used today` : ""}.`
      : project?.desired ? "Does not run this project." : undefined,
    isMember && status?.settings && status.settings.applied.length > 0
      ? `In force: ${status.settings.applied.map((grant) => FACTORY_GRANT_LABELS[grant]).join(", ")}.`
      : undefined,
    siblings.length > 0 ? `Same computer as ${siblings.join(" and ")}. Its memory counts once.` : undefined,
    !canEdit && host.status && !host.isLocal && host.reach === "ready"
      ? "Its owner has not let this machine manage it."
      : undefined,
  ].filter((fact) => fact !== undefined);

  return (
    <li className="factory-machine" data-testid={`factory-machine-${host.instanceId}`}>
      <div className="factory-machine__head">
        <span className="factory-machine__name">{host.label}</span>
        {host.isLocal ? <span className="factory-ap-source-pill">This machine</span> : null}
        {project?.coordinator?.instanceId === host.instanceId ? (
          <span className="factory-ap-source-pill" data-role="primary">Coordinator</span>
        ) : null}
        {host.isContainedOutpost ? <span className="factory-ap-source-pill">Contained Outpost</span> : null}
        {canEdit ? (
          <button
            type="button"
            className="button button--secondary factory-btn--sm"
            aria-label={`Change availability of ${host.label}`}
            onClick={props.onAvailability}
          >
            Availability
          </button>
        ) : null}
      </div>
      <div className="factory-machine__state" data-tone={state.tone}>{state.label}</div>
      {state.detail ? <p className="factory-machines__line">{state.detail}</p> : null}
      {facts.map((fact) => <p key={fact} className="factory-machines__line">{fact}</p>)}
      {status?.error ? <p className="factory-machines__line factory-warning">{status.error}</p> : null}
      {isMember && status?.settings && status.settings.remaining.length > 0 ? (
        <ul className="factory-machines__blockers" aria-label={`Not in force on ${host.label}`}>
          {status.settings.remaining.map((blocker) => (
            <li key={blocker.grant} className="factory-machines__line factory-warning">
              {FACTORY_GRANT_LABELS[blocker.grant]}: {blocker.reason}
            </li>
          ))}
        </ul>
      ) : null}
    </li>
  );
}

/** Every machine that can work on the operator's projects, and what each may do. */
export function FactoryMachinesPanel(props: {
  send: (command: FactoryFleetCommand) => Promise<FactoryFleetCommandResult>;
  projects: readonly FactoryMachinesProject[];
  initialRepositoryKey?: string;
  confirmLeave: ConfirmSettingsLeave;
  onClose: () => void;
  /** Opens the project's Autopilot settings, where the coordinator is chosen. */
  onChangeCoordinator?: (projectKey: string) => void;
}) {
  const { send, projects, confirmLeave, onChangeCoordinator } = props;
  const [tab, setTab] = useState<MachinesTab>("machines");
  const [editing, setEditing] = useState<string>();
  const [selectedKey, setSelectedKey] = useState(props.initialRepositoryKey);
  const repositoryKey = projects.some((project) => project.repositoryKey === selectedKey)
    ? selectedKey
    : projects[0]?.repositoryKey;
  // One read covers a limited number of projects, and the selected one always has to be among them.
  const repositoryKeys = useMemo(() => {
    const keys = projects.map((project) => project.repositoryKey);
    return !repositoryKey || keys.indexOf(repositoryKey) < MAX_FACTORY_FLEET_REPOSITORIES
      ? keys
      : [repositoryKey, ...keys.filter((key) => key !== repositoryKey)];
  }, [projects, repositoryKey]);
  const fleet = useFactoryFleet(send, repositoryKeys);
  const { view } = fleet;
  const projectKey = projects.find((entry) => entry.repositoryKey === repositoryKey)?.projectKey;
  const project = view?.projects.find((entry) => entry.repositoryKey === repositoryKey);
  const editedHost = view?.hosts.find((host) => host.instanceId === editing);
  const editedPlan = editedHost?.status?.availability.plan;

  const projectSelect = projects.length > 1 && repositoryKey ? (
    <div className="factory-ap-field">
      <label>
        <span className="factory-ap-field__label">Project</span>
        <Select
          value={repositoryKey}
          options={projects.map((entry) => ({ value: entry.repositoryKey, label: entry.label }))}
          onChange={(value) => confirmLeave(() => setSelectedKey(value))}
        />
      </label>
    </div>
  ) : null;

  let body;
  if (!view) {
    body = fleet.error ? null : <p className="factory-machines__line" role="status">Reading the machines…</p>;
  } else if (tab === "local") {
    body = <FactoryEnrollmentForm view={view} run={fleet.run} />;
  } else if (tab === "workflow") {
    body = (
      <>
        {projectSelect}
        {project ? (
          <FactoryWorkflowForm key={project.repositoryKey} project={project} hosts={view.hosts} run={fleet.run} />
        ) : (
          <p className="factory-machines__line">
            {repositoryKey && fleet.loading
              ? "Reading the machines…"
              : "Track a project with a GitHub or GitLab remote to run it on several machines."}
          </p>
        )}
      </>
    );
  } else if (editedHost && editedPlan) {
    body = (
      <FactoryAvailabilityEditor
        key={editedHost.instanceId}
        instanceId={editedHost.instanceId}
        label={editedHost.label}
        plan={editedPlan}
        run={fleet.run}
        onBack={() => confirmLeave(() => setEditing(undefined))}
      />
    );
  } else {
    const budget = project?.desired ? project.budget : undefined;
    const staleHosts = budget?.staleHosts.map(
      (id) => view.hosts.find((host) => host.instanceId === id)?.label ?? id,
    ) ?? [];
    body = (
      <>
        {projectSelect}
        {project ? (
          <section className="factory-ap-field" aria-label="Coordinator and budget">
            <p className="factory-machines__line">
              {project.coordinator?.detail ?? "No machine coordinates this project yet."}{" "}
              {onChangeCoordinator && projectKey ? (
                <button
                  type="button"
                  className="factory-link-btn"
                  onClick={() => onChangeCoordinator(projectKey)}
                >
                  Change coordinator
                </button>
              ) : null}
            </p>
            {budget ? (
              <p className="factory-machines__line factory-num">
                ${budget.usedUsd.toFixed(2)} of ${budget.dailyBudgetUsd.toFixed(2)} used today
                {" · "}${budget.sharedUsd.toFixed(2)} given to machines
              </p>
            ) : null}
            {staleHosts.length > 0 ? (
              <p className="factory-machines__line factory-warning">
                Spending on {staleHosts.join(" and ")} is from an earlier read.
              </p>
            ) : null}
          </section>
        ) : null}
        <ul className="factory-machines__list" aria-label="Machines">
          {view.hosts.map((host) => (
            <MachineRow
              key={host.instanceId}
              host={host}
              hosts={view.hosts}
              project={project}
              readAt={view.readAt}
              onAvailability={() => setEditing(host.instanceId)}
            />
          ))}
        </ul>
        {view.hosts.every((host) => host.isLocal) ? (
          <p className="factory-machines__line">
            No other machine is connected. Add one under Settings › Federation to share this work.
          </p>
        ) : null}
        <div className="factory-machines__actions">
          <button
            type="button"
            className="button button--secondary factory-btn--sm"
            disabled={fleet.loading}
            onClick={() => void fleet.refresh()}
          >
            {fleet.loading ? "Reading…" : "Refresh"}
          </button>
        </div>
      </>
    );
  }

  return (
    <FactorySlideover
      title="Machines"
      titleId="factory-machines-title"
      testId="factory-machines-slideover"
      onClose={props.onClose}
      headerTabs={(
        <FactoryTabs
          idPrefix="factory-machines"
          ariaLabel="Machines"
          tabs={TABS}
          value={tab}
          onChange={(next) => {
            if (next === tab) return;
            confirmLeave(() => {
              setEditing(undefined);
              setTab(next);
            });
          }}
        />
      )}
    >
      <div
        className="factory-machines"
        role="tabpanel"
        id={`factory-machines-panel-${tab}`}
        aria-labelledby={`factory-machines-tab-${tab}`}
      >
        {fleet.error ? (
          <div className="factory-machines__actions" role="alert">
            <p className="factory-machines__line factory-warning">{fleet.error}</p>
            <button type="button" className="button button--secondary factory-btn--sm" onClick={() => void fleet.refresh()}>
              Try again
            </button>
          </div>
        ) : null}
        {body}
      </div>
    </FactorySlideover>
  );
}
