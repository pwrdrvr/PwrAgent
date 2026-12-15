import { openExternalUrl } from "../../lib/open-external-url";
import { cyberLabel, DaybreakIcon } from "../DaybreakIndicator";
import { useId, useRef, type ReactNode } from "react";
import { AlertCircleIcon, LockIcon } from "../../icons";
import { isDaybreak, isRetiredDaybreakAlias, modelCyberPrograms, type CyberAccessProgram } from "@pwragent/shared/codex-daybreak";
import type { BackendModelOption } from "@pwragent/shared/contracts/backend";

export type CyberPickerSettings = {
  program?: CyberAccessProgram;
  onSelect: (program: CyberAccessProgram, model?: string) => void;
  onReset?: () => void;
};

type ModelPicker = {
  value: string;
  label: string;
  models: readonly BackendModelOption[];
  cyber?: CyberPickerSettings;
};

export function cyberStatus(model: ModelPicker): string | undefined {
  if (!model.cyber) return undefined;
  if (isRetiredDaybreakAlias(model.value)) return "Replace alias";
  const program = model.cyber.program;
  if (!isDaybreak(program)) return undefined;
  return modelCyberPrograms(model.models.find((option) => option.id === model.value)).includes(program)
    ? cyberLabel(program) : "Daybreak unavailable";
}

export function hasCyberChoices(model: ModelPicker): boolean {
  return Boolean(model.cyber && (cyberStatus(model) || model.models.some((option) =>
    modelCyberPrograms(option).some(isDaybreak) || option.availableAccessPrograms?.daybreakAvailability === "enrollmentRequired",
  )));
}

export function CyberAccess({ model, persistent, speed, undo, reason, explain }: {
  model: ModelPicker;
  persistent?: ReactNode;
  speed?: ReactNode;
  undo?: { program: CyberAccessProgram; restore: () => void };
  reason?: CyberAccessProgram;
  explain: (program: CyberAccessProgram) => void;
}) {
  const hintId = useId();
  const row = useRef<HTMLDivElement>(null);
  const cyber = model.cyber;
  const selected = model.models.find((option) => option.id === model.value);
  const programs = modelCyberPrograms(selected);
  const alias = cyber && isRetiredDaybreakAlias(model.value)
    ? model.value.toLowerCase().includes("red") ? "daybreakRed" : "daybreakBlue"
    : undefined;
  const active = alias ?? cyber?.program;
  const locked = selected?.availableAccessPrograms?.daybreakAvailability === "enrollmentRequired";
  const offered = new Set(cyber ? model.models.flatMap(modelCyberPrograms).filter(isDaybreak) : []);
  if (isDaybreak(active)) offered.add(active);
  if (cyber && !offered.size && hasCyberChoices(model)) offered.add("daybreakBlue");
  const needsReset = !alias && active !== undefined && !programs.includes(active) && !programs.includes("standard");
  if (!persistent && !offered.size && !speed && !needsReset) return null;

  const standardOnly = !programs.some(isDaybreak);
  const hint = alias ? (
    <span>
      <b>{cyberLabel(alias)} Latest retires Dec 18.</b> Pick a model, then enable {alias === "daybreakBlue" ? "Blue" : "Red"}.
    </span>
  ) : undo ? (
    <>
      <span><b>{cyberLabel(undo.program)} off</b> for {model.label}</span>
      <button type="button" className="model-settings__toggle-action" onClick={() => {
        row.current?.querySelector<HTMLButtonElement>(`[data-program="${undo.program}"]`)?.focus();
        undo.restore();
      }}>Undo</button>
    </>
  ) : needsReset && cyber?.onReset ? (
    <>
      <span>Cyber access unavailable</span>
      <button type="button" className="model-settings__toggle-action" onClick={cyber.onReset}>Reset to automatic</button>
    </>
  ) : locked ? (
    <>
      <span>Needs Trusted Access for Cyber</span>
      <button type="button" className="model-settings__toggle-action" onClick={() => openExternalUrl("https://chatgpt.com/cyber")}>
        Request ↗
      </button>
    </>
  ) : reason ? (
    <span>
      {model.label} {standardOnly ? "runs Standard only." : "doesn’t support this option."}{" "}
      Models tagged <DaybreakIcon size={10} /> {reason === "daybreakBlue" ? "Blue" : "Red"} run {cyberLabel(reason)}.
    </span>
  ) : null;

  return (
    <>
      <div className="model-settings__toggles" ref={row}>
        {persistent}
        {cyber && [...offered].map((program) => {
          const on = active === program;
          const warning = on && !programs.includes(program);
          const next = on ? "standard" : program;
          const disabled = Boolean(alias) || !programs.includes(next);
          const label = cyberLabel(program);
          const description = alias ? "Pick a named model to replace this alias."
            : needsReset ? "Reset to automatic to clear the saved Cyber setting."
            : on && disabled ? "Choose another model to use Standard."
            : warning ? "Daybreak is unavailable. Switch it off to use Standard."
            : locked ? "Needs Trusted Access for Cyber"
            : disabled && standardOnly ? `${model.label} runs Standard only`
            : disabled ? `${model.label} does not support ${label}`
            : `Every turn in this thread requests ${label}`;
          return (
            <button
              key={program}
              type="button"
              aria-pressed={on}
              aria-disabled={disabled || undefined}
              aria-description={description}
              aria-describedby={hint ? hintId : undefined}
              className={`model-settings__persistent-toggle tooltip-target${on ? " is-on" : ""}`}
              data-program={warning ? "warning" : program}
              data-tooltip={description}
              onClick={() => {
                if (!disabled) cyber.onSelect(next);
                else if (!on) explain(program);
              }}
            >
              <span aria-hidden="true" className="model-settings__persistent-switch" />
              {warning ? <AlertCircleIcon size={11} /> : locked ? <LockIcon size={11} /> : <DaybreakIcon size={11} />}
              {label}
            </button>
          );
        })}
        {speed}
      </div>
      {hint && (offered.size > 0 || needsReset) ? (
        <div className="model-settings__toggle-hint" id={hintId} role="status" data-tone={alias ? "warning" : undefined}>
          {hint}
        </div>
      ) : null}
    </>
  );
}
