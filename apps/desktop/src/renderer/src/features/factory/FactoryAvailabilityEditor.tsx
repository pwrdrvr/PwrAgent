import { useEffect, useRef, useState } from "react";
import {
  FACTORY_AVAILABILITY_MODES,
  type FactoryAvailabilityMode,
  type FactoryAvailabilityPlan,
  type FactoryOfflineKind,
} from "@pwragent/shared/factory-availability";
import type { FactoryFleetCommand } from "@pwragent/shared/factory-fleet";
import { Select } from "../../components/Select";
import { useSettingsDraft } from "../settings/useSettingsDraft";
import { FactoryChangedElsewhere, FactoryMachineField } from "./FactoryMachineFields";
import {
  FACTORY_CONDITION_OPTIONS,
  factoryAvailabilityDraft,
  factoryAvailabilityEdit,
  fromLocalDateTimeInput,
  readPeriodDrafts,
  toLocalDateTimeInput,
  type FactoryAvailabilityDraft,
  type FactoryPeriodDraft,
} from "./factory-machines-model";
import type { FactoryFleetSource } from "./useFactoryFleet";
import { useFactoryFleetForm } from "./useFactoryFleetForm";

const MODE_LABELS: Record<FactoryAvailabilityMode, string> = {
  available: "Available",
  draining: "Finish current work",
  unavailable: "Unavailable",
};
const MODE_HELP: Record<FactoryAvailabilityMode, string> = {
  available: "Takes new work, except in the planned times below.",
  draining: "Running tasks finish. New ones go to other machines.",
  unavailable: "Takes no work.",
};
const KIND_OPTIONS: { value: FactoryOfflineKind; label: string }[] = [
  { value: "offline", label: "Offline" },
  { value: "sleep", label: "Asleep" },
  { value: "departure", label: "Travelling" },
];
const METERED_OPTIONS: { value: FactoryAvailabilityDraft["metered"]; label: string }[] = [
  { value: "detect", label: "Detect a phone hotspot" },
  { value: "yes", label: "Always metered" },
  { value: "no", label: "Never metered" },
];

/** One machine's plan for taking work. Separate from whether it is connected. */
export function FactoryAvailabilityEditor(props: {
  instanceId: string;
  label: string;
  plan: FactoryAvailabilityPlan;
  run: FactoryFleetSource["run"];
  onBack: () => void;
}) {
  const { plan, instanceId } = props;
  const [openedAt] = useState(() => Date.now());
  const draft = useSettingsDraft(factoryAvailabilityDraft(plan, openedAt));
  const { values, set } = draft;
  const headingRef = useRef<HTMLHeadingElement>(null);
  useEffect(() => headingRef.current?.focus(), []);

  const form = useFactoryFleetForm({
    label: "Availability",
    draft,
    version: String(plan.revision),
    run: props.run,
    command: (): FactoryFleetCommand | string => {
      const edit = factoryAvailabilityEdit(values, Date.now());
      return edit.ok
        ? { action: "set_availability", instanceId, expectedRevision: plan.revision, plan: edit.plan }
        : edit.error;
    },
  });
  const periods = readPeriodDrafts(values);
  const setPeriods = (next: FactoryPeriodDraft[]) => set("periods", JSON.stringify(next));
  const setPeriod = (id: string, change: Partial<FactoryPeriodDraft>) => setPeriods(
    periods.map((period) => (period.id === id ? { ...period, ...change } : period)),
  );

  return (
    <form
      className="factory-machines__form"
      onSubmit={(event) => {
        event.preventDefault();
        void form.save();
      }}
    >
      <div className="factory-machines__actions">
        <button type="button" className="button button--ghost factory-btn--sm" onClick={props.onBack}>
          Back to machines
        </button>
      </div>
      <h3 ref={headingRef} tabIndex={-1}>Availability of {props.label}</h3>
      {form.changedElsewhere ? <FactoryChangedElsewhere onDiscard={form.discard} /> : null}
      <div className="factory-ap-field">
        <div className="factory-segmented factory-segmented--wide" role="radiogroup" aria-label="Taking work">
          {FACTORY_AVAILABILITY_MODES.map((mode) => (
            <button
              key={mode}
              type="button"
              role="radio"
              aria-checked={values.mode === mode}
              disabled={form.busy}
              onClick={() => set("mode", mode)}
            >
              {MODE_LABELS[mode]}
            </button>
          ))}
        </div>
        <span className="factory-ap-help">{MODE_HELP[values.mode]}</span>
      </div>
      {values.mode !== "available" ? (
        <FactoryMachineField label="Until (optional)" help="Then the machine is available again.">
          <input
            type="datetime-local"
            value={toLocalDateTimeInput(values.modeUntil ? Number(values.modeUntil) : undefined)}
            disabled={form.busy}
            onChange={(event) => set("modeUntil", String(fromLocalDateTimeInput(event.target.value) ?? ""))}
          />
        </FactoryMachineField>
      ) : null}
      <FactoryMachineField label="Note (optional)">
        <input
          value={values.note}
          maxLength={200}
          disabled={form.busy}
          onChange={(event) => set("note", event.target.value)}
        />
      </FactoryMachineField>
      <div className="factory-machines__grid">
        <FactoryMachineField label="On battery">
          <Select
            value={values.onBattery}
            options={FACTORY_CONDITION_OPTIONS}
            disabled={form.busy}
            onChange={(value) => set("onBattery", value)}
          />
        </FactoryMachineField>
        <FactoryMachineField label="On a metered connection">
          <Select
            value={values.onMetered}
            options={FACTORY_CONDITION_OPTIONS}
            disabled={form.busy}
            onChange={(value) => set("onMetered", value)}
          />
        </FactoryMachineField>
        <FactoryMachineField label="Is the connection metered?">
          <Select
            value={values.metered}
            options={METERED_OPTIONS}
            disabled={form.busy}
            onChange={(value) => set("metered", value)}
          />
        </FactoryMachineField>
      </div>
      <section className="factory-machines__form" aria-label="Planned times away">
        <h3>Planned times away</h3>
        <p className="factory-ap-help">Times use this computer's time zone.</p>
        {periods.map((period, index) => (
          <div
            key={period.id}
            className="factory-machines__period"
            role="group"
            aria-label={`Planned time ${index + 1}`}
          >
            <div className="factory-machines__grid">
              <FactoryMachineField label="Reason">
                <Select
                  value={period.kind}
                  options={KIND_OPTIONS}
                  disabled={form.busy}
                  onChange={(kind) => setPeriod(period.id, { kind })}
                />
              </FactoryMachineField>
              <FactoryMachineField label="Starts">
                <input
                  type="datetime-local"
                  value={toLocalDateTimeInput(period.startsAt)}
                  disabled={form.busy}
                  onChange={(event) => setPeriod(period.id, { startsAt: fromLocalDateTimeInput(event.target.value) })}
                />
              </FactoryMachineField>
              <FactoryMachineField label="Ends (optional)">
                <input
                  type="datetime-local"
                  value={toLocalDateTimeInput(period.endsAt)}
                  disabled={form.busy}
                  onChange={(event) => setPeriod(period.id, { endsAt: fromLocalDateTimeInput(event.target.value) })}
                />
              </FactoryMachineField>
              <FactoryMachineField label="Name (optional)">
                <input
                  value={period.label ?? ""}
                  maxLength={120}
                  disabled={form.busy}
                  onChange={(event) => setPeriod(period.id, { label: event.target.value || undefined })}
                />
              </FactoryMachineField>
            </div>
            <div className="factory-machines__actions">
              <button
                type="button"
                className="button button--ghost factory-btn--sm"
                disabled={form.busy}
                onClick={() => setPeriods(periods.filter((other) => other.id !== period.id))}
              >
                Remove
              </button>
            </div>
          </div>
        ))}
        <div className="factory-machines__actions">
          <button
            type="button"
            className="button button--secondary factory-btn--sm"
            disabled={form.busy}
            onClick={() => setPeriods([...periods, { id: crypto.randomUUID(), kind: "offline" }])}
          >
            Add planned time
          </button>
        </div>
        <FactoryMachineField label="Stop new work this many minutes before">
          <input
            inputMode="numeric"
            value={values.drainLead}
            disabled={form.busy}
            onChange={(event) => set("drainLead", event.target.value)}
          />
        </FactoryMachineField>
      </section>
      {form.error ? <p className="factory-machines__line factory-warning" role="alert">{form.error}</p> : null}
      {form.result?.ok ? <p className="factory-machines__line" role="status">Saved.</p> : null}
      <div className="factory-machines__actions">
        <button
          type="submit"
          className="button button--primary factory-btn--sm"
          disabled={form.busy || !draft.dirty}
        >
          {form.busy ? "Saving…" : "Save availability"}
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
