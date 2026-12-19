import {
  AUTOMATION_WEEKDAYS, validateAutomationScheduleDefinition, type AutomationScheduleDefinition,
} from "@pwragent/shared/contracts/automations";
import { Select } from "../../components/Select";

const pad = (value: number) => String(value).padStart(2, "0");

export function scheduleFields(schedule?: AutomationScheduleDefinition) {
  const time = schedule && schedule.kind !== "interval" ? schedule.timeOfDay : undefined;
  return {
    kind: schedule?.kind ?? "interval",
    every: String(schedule?.kind === "interval" ? schedule.every : 60),
    unit: schedule?.kind === "interval" ? schedule.unit : "minutes" as const,
    days: schedule?.kind === "weekly" ? schedule.daysOfWeek : [],
    time: time ? pad(time.hour) + ":" + pad(time.minute) : "09:00",
    raw: undefined as string | undefined,
  };
}

type Fields = ReturnType<typeof scheduleFields>;

function definition(fields: Fields): AutomationScheduleDefinition {
  const { kind, every, unit, days, time } = fields;
  if (kind === "interval") return { kind, every: Number(every), unit };
  const timeOfDay = { hour: Number(time.slice(0, 2)), minute: Number(time.slice(3)) };
  return kind === "weekly" ? { kind, timeOfDay, daysOfWeek: days } : { kind, timeOfDay };
}

export function readSchedule(fields: Fields) {
  if (fields.raw !== undefined) return JSON.parse(fields.raw) as AutomationScheduleDefinition;
  if (fields.kind !== "interval" && !/^\d\d:\d\d$/.test(fields.time)) throw new Error("Enter local time as HH:mm.");
  const schedule = definition(fields);
  const result = validateAutomationScheduleDefinition(schedule);
  if (!result.ok) throw new Error(result.error);
  if (schedule.kind === "interval" && schedule.every > 8760) throw new Error("Use an interval of 8760 or less.");
  return schedule;
}

export function WorkflowScheduleFields({ fields, disabled, change }: {
  fields: Fields; disabled: boolean; change: (next: Fields) => void;
}) {
  const { kind, days, raw } = fields;
  return <>
    <div className="wf-tools">
      <Select<Fields["kind"] | "advanced"> aria-label="Schedule format" disabled={disabled}
        value={raw === undefined ? kind : "advanced"}
        options={[
          { value: "interval", label: "Repeat every" }, { value: "weekdays", label: "Weekdays" },
          { value: "weekly", label: "Weekly" }, { value: "advanced", label: "Advanced schedule" },
        ]}
        onChange={next => change(next === "advanced"
          ? { ...fields, raw: raw ?? JSON.stringify(definition(fields), null, 2) }
          : { ...fields, kind: next, raw: undefined })} />
      {raw === undefined && (kind === "interval" ? <>
        <input inputMode="numeric" aria-label="Repeat interval" disabled={disabled} value={fields.every}
          onChange={e => { if (/^\d*$/.test(e.target.value)) change({ ...fields, every: e.target.value }); }} />
        <Select aria-label="Interval unit" disabled={disabled} value={fields.unit}
          onChange={unit => change({ ...fields, unit })}
          options={[{ value: "minutes", label: "minutes" }, { value: "hours", label: "hours" }]} />
      </> : <label>Local time
        <input placeholder="HH:mm" disabled={disabled} value={fields.time} maxLength={5}
          onChange={e => change({ ...fields, time: e.target.value })} />
      </label>)}
    </div>
    {raw === undefined && kind === "weekly" && <div className="wf-tools">
      {AUTOMATION_WEEKDAYS.map(day => <button key={day} type="button" aria-pressed={days.includes(day)} disabled={disabled}
        onClick={() => change({ ...fields, days: days.includes(day) ? days.filter(d => d !== day) : [...days, day] })}>
        {day[0]!.toUpperCase() + day.slice(1)}
      </button>)}
    </div>}
    {raw !== undefined && <>
      <small>Switching back to a schedule format discards edits to this JSON.</small>
      <textarea aria-label="Automation schedule JSON" disabled={disabled} rows={6} value={raw}
        onChange={e => change({ ...fields, raw: e.target.value })} />
    </>}
  </>;
}
