import { factorySetupGrants } from "@pwragent/shared/setup-proposal";
import type { FactoryFleetCommand, FactoryFleetView } from "@pwragent/shared/factory-fleet";
import { Select } from "../../components/Select";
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
  parseFactoryBudget,
  type FactoryWorkflowDraft,
} from "./factory-machines-model";
import type { FactoryFleetSource } from "./useFactoryFleet";
import { useFactoryFleetForm } from "./useFactoryFleetForm";

function enrollmentDraft(view: FactoryFleetView): FactoryWorkflowDraft {
  const { enrollment } = view;
  const managers = new Set(enrollment?.managers ?? []);
  const others = view.hosts.filter((host) => !host.isLocal && !host.isContainedOutpost);
  const draft: FactoryWorkflowDraft = {
    limit: enrollment ? String(enrollment.dailySpendUsd) : "",
    costs: "",
  };
  for (const id of new Set([...others.map((host) => host.instanceId), ...managers])) {
    draft[`manager:${id}`] = managers.has(id);
  }
  for (const grant of factorySetupGrants) draft[`grant:${grant}`] = enrollment?.grants.includes(grant) ?? false;
  return draft;
}

/** What the operator of this machine lets the other machines manage here. */
export function FactoryEnrollmentForm(props: { view: FactoryFleetView; run: FactoryFleetSource["run"] }) {
  const { view, run } = props;
  const { enrollment } = view;
  const draft = useSettingsDraft(enrollmentDraft(view));
  const { values, set } = draft;
  const command = (): FactoryFleetCommand | string => {
    const dailySpendUsd = parseFactoryBudget(String(values.limit));
    if (dailySpendUsd === undefined) return "Enter the daily limit in dollars. Use 0 to forbid spending.";
    return {
      action: "enroll",
      enrollment: {
        managers: factoryDraftSelection(values, "manager"),
        grants: factoryDraftGrants(values),
        dailySpendUsd,
        ...(values.costs ? { costsFromProjectKey: String(values.costs) } : {}),
      },
    };
  };
  const form = useFactoryFleetForm({
    label: "This machine",
    draft,
    version: JSON.stringify(enrollment ?? null),
    run,
    command,
  });
  const managerIds = Object.keys(values)
    .filter((key) => key.startsWith("manager:"))
    .map((key) => key.slice("manager:".length));

  return (
    <form
      className="factory-machines__form"
      onSubmit={(event) => {
        event.preventDefault();
        void form.save();
      }}
    >
      <p className="factory-machines__line">
        {enrollment
          ? "This machine takes part in shared projects. Only you can change these limits, and only here."
          : "Let your other machines set up projects here, so you do not repeat it on this one. Only you can set these limits, and only here."}
      </p>
      {form.changedElsewhere ? <FactoryChangedElsewhere onDiscard={form.discard} /> : null}
      <fieldset className="factory-machines__checks">
        <legend>Machines that may manage this one</legend>
        {managerIds.length === 0 ? (
          <p className="factory-ap-help">No other machine is connected. You can still manage this one from here.</p>
        ) : managerIds.map((id) => (
          <FactoryMachineCheck
            key={id}
            label={view.hosts.find((host) => host.instanceId === id)?.label ?? id}
            checked={values[`manager:${id}`] === true}
            disabled={form.busy}
            onChange={(on) => set(`manager:${id}`, on)}
          />
        ))}
      </fieldset>
      <FactoryGrantFields
        legend="What a project may do here"
        draft={values}
        disabled={form.busy}
        onChange={(grant, on) => set(`grant:${grant}`, on)}
      />
      <FactoryMachineField
        label="Largest daily budget for one project here (USD)"
        help={enrollment?.turnMaxUsd === undefined
          ? undefined
          : `One automatic turn can cost up to $${enrollment.turnMaxUsd.toFixed(2)}.`}
      >
        <input
          inputMode="decimal"
          value={String(values.limit)}
          disabled={form.busy}
          onChange={(event) => set("limit", event.target.value)}
        />
      </FactoryMachineField>
      <FactoryMachineField
        label="Confirmed model costs"
        help="Automatic turns need costs you confirmed in PR Late setup."
      >
        <Select
          value={String(values.costs)}
          disabled={form.busy}
          options={[
            {
              value: "",
              label: enrollment?.turnMaxUsd === undefined ? "None yet: no automatic spending" : "Keep the confirmed costs",
            },
            ...view.costSources.map((source) => ({
              value: source.projectKey,
              label: `Use the costs from ${source.label}`,
            })),
          ]}
          onChange={(value) => set("costs", value)}
        />
      </FactoryMachineField>
      {form.error ? <p className="factory-machines__line factory-warning" role="alert">{form.error}</p> : null}
      {form.result?.ok ? <p className="factory-machines__line" role="status">Saved.</p> : null}
      <div className="factory-machines__actions">
        <button
          type="submit"
          className="button button--primary factory-btn--sm"
          disabled={form.busy || !draft.dirty}
        >
          {form.busy ? "Saving…" : enrollment ? "Save limits" : "Take part"}
        </button>
        {draft.dirty && !form.busy ? (
          <button type="button" className="button button--ghost factory-btn--sm" onClick={form.discard}>
            Discard changes
          </button>
        ) : null}
        {enrollment ? (
          <button
            type="button"
            className="button button--ghost factory-btn--sm"
            disabled={form.busy}
            onClick={() => void form.submit({ action: "end_enrollment" })}
          >
            Stop taking part
          </button>
        ) : null}
      </div>
    </form>
  );
}
