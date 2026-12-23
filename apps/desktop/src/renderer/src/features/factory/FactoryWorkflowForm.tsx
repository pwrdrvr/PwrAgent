import {
  factoryFleetWorkflowKey,
  type FactoryFleetCommand,
  type FactoryFleetHostView,
  type FactoryFleetProjectView,
} from "@pwragent/shared/factory-fleet";
import { useSettingsDraft } from "../settings/useSettingsDraft";
import {
  FactoryChangedElsewhere,
  FactoryGrantFields,
  FactoryMachineCheck,
  FactoryMachineField,
} from "./FactoryMachineFields";
import {
  factoryDraftGrants,
  factoryDraftSelection,
  factoryWorkflowDraft,
  parseFactoryBudget,
} from "./factory-machines-model";
import type { FactoryFleetSource } from "./useFactoryFleet";
import { useFactoryFleetForm } from "./useFactoryFleetForm";

/** What one project should run on every machine that takes part in it. */
export function FactoryWorkflowForm(props: {
  project: FactoryFleetProjectView;
  hosts: readonly FactoryFleetHostView[];
  run: FactoryFleetSource["run"];
}) {
  const { project, hosts, run } = props;
  const { desired, repositoryKey } = project;
  const draft = useSettingsDraft(factoryWorkflowDraft(desired, hosts));
  const { values, set } = draft;
  const members = factoryDraftSelection(values, "member");

  const command = (forget?: string[]): FactoryFleetCommand | string => {
    const dailyBudgetUsd = parseFactoryBudget(String(values.budget));
    if (dailyBudgetUsd === undefined) return "Enter the daily budget in dollars. Use 0 to forbid spending.";
    return {
      action: "set_workflow",
      workflow: {
        repositoryKey,
        members,
        grants: factoryDraftGrants(values),
        dailyBudgetUsd,
        ...(desired ? { expectedKey: factoryFleetWorkflowKey(desired) } : {}),
        ...(forget ? { forget } : {}),
      },
    };
  };
  const form = useFactoryFleetForm({
    label: "Project workflow",
    draft,
    version: desired ? factoryFleetWorkflowKey(desired) : "",
    run,
    command,
  });
  const refused = form.result?.hosts?.filter((host) => !host.ok) ?? [];
  // A failed save lists the machines that left the project but did not confirm.
  const silentLeavers = form.result && !form.result.ok
    ? refused.filter((host) => desired?.members.includes(host.instanceId) && !members.includes(host.instanceId))
    : [];
  const unknownMembers = Object.keys(values)
    .filter((key) => key.startsWith("member:"))
    .map((key) => key.slice("member:".length))
    .filter((id) => !hosts.some((host) => host.instanceId === id));

  return (
    <form
      className="factory-machines__form"
      onSubmit={(event) => {
        event.preventDefault();
        void form.save();
      }}
    >
      <p className="factory-machines__line">
        {desired
          ? "Each machine applies this to its own checkout, as far as its owner allows."
          : "This project has no shared workflow yet. Choose the machines that run it and what they may do."}
      </p>
      {form.changedElsewhere ? <FactoryChangedElsewhere onDiscard={form.discard} /> : null}
      <fieldset className="factory-machines__checks">
        <legend>Machines that run this project</legend>
        {hosts.map((host) => (
          <FactoryMachineCheck
            key={host.instanceId}
            label={host.isLocal ? `${host.label} (this machine)` : host.label}
            help={host.isContainedOutpost
              ? "A Contained Outpost only takes isolated work. It never runs the project's workflow."
              : host.reach === "ready" ? undefined : host.reachDetail}
            checked={values[`member:${host.instanceId}`] === true}
            disabled={form.busy || (host.isContainedOutpost && values[`member:${host.instanceId}`] !== true)}
            onChange={(on) => set(`member:${host.instanceId}`, on)}
          />
        ))}
        {unknownMembers.map((id) => (
          <FactoryMachineCheck
            key={id}
            label={id}
            help="This machine is no longer in your Federation."
            checked={values[`member:${id}`] === true}
            disabled={form.busy}
            onChange={(on) => set(`member:${id}`, on)}
          />
        ))}
      </fieldset>
      <FactoryGrantFields
        legend="What they may do"
        draft={values}
        disabled={form.busy}
        onChange={(grant, on) => set(`grant:${grant}`, on)}
      />
      <FactoryMachineField
        label="Daily budget for the whole project (USD)"
        help="The coordinator divides it between the machines. Together they never spend more."
      >
        <input
          inputMode="decimal"
          value={String(values.budget)}
          disabled={form.busy}
          onChange={(event) => set("budget", event.target.value)}
        />
      </FactoryMachineField>
      {form.error ? <p className="factory-machines__line factory-warning" role="alert">{form.error}</p> : null}
      {form.result?.ok ? (
        <p className="factory-machines__line" role="status">
          {refused.length === 0
            ? "Saved. Every machine has the new workflow."
            : "Saved. The machines below get it when they can."}
        </p>
      ) : null}
      {refused.length > 0 ? (
        <ul className="factory-machines__blockers" aria-label="Machines without the new workflow">
          {refused.map((host) => (
            <li key={host.instanceId} className="factory-machines__line">
              <strong>{host.label}</strong>: {host.detail ?? "It did not answer."}
            </li>
          ))}
        </ul>
      ) : null}
      {silentLeavers.length > 0 ? (
        <div className="factory-machines__actions">
          <p className="factory-machines__line">
            You can remove {silentLeavers.map((host) => host.label).join(" and ")} without an answer. It may
            still spend its part of today's budget until it reconnects.
          </p>
          <button
            type="button"
            className="button button--secondary factory-btn--sm"
            disabled={form.busy}
            onClick={() => {
              const next = command(silentLeavers.map((host) => host.instanceId));
              if (typeof next !== "string") void form.submit(next);
            }}
          >
            Remove without an answer
          </button>
        </div>
      ) : null}
      <div className="factory-machines__actions">
        <button
          type="submit"
          className="button button--primary factory-btn--sm"
          disabled={form.busy || !draft.dirty}
        >
          {form.busy ? "Saving…" : "Save workflow"}
        </button>
        {draft.dirty && !form.busy ? (
          <button type="button" className="button button--ghost factory-btn--sm" onClick={form.discard}>
            Discard changes
          </button>
        ) : null}
      </div>
    </form>
  );
}
