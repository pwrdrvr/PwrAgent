import { openExternalUrl } from "../../lib/open-external-url";
import { cyberLabel, DaybreakIcon } from "../DaybreakIndicator";
import { useId, useRef, useState } from "react";
import { isDaybreak, isRetiredDaybreakAlias, modelCyberPrograms, type CyberAccessProgram } from "@pwragent/shared/codex-daybreak";
import type { BackendModelOption } from "@pwragent/shared/contracts/backend";

export type CyberPickerSettings = {
  program?: CyberAccessProgram;
  onSelect: (program: CyberAccessProgram, model?: string) => void;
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

export function CyberAccess({ model, undo, clearUndo }: {
  model: ModelPicker;
  undo?: { program: CyberAccessProgram; restore: () => void };
  clearUndo: () => void;
}) {
  const noteId = useId();
  const section = useRef<HTMLElement>(null);
  const [explanation, setExplanation] = useState<{ model: string; program: CyberAccessProgram }>();
  const reason = explanation?.model === model.value ? explanation.program : undefined;
  const [expanded, setExpanded] = useState(false);
  const cyber = model.cyber;
  if (!cyber || !hasCyberChoices(model)) return null;
  const selected = model.models.find((option) => option.id === model.value);
  const programs = modelCyberPrograms(selected);
  const retired = isRetiredDaybreakAlias(model.value);
  const active = cyber.program ?? "standard";
  const stale = isDaybreak(active) && !programs.includes(active);
  const choices = model.models.flatMap((option) => modelCyberPrograms(option).filter(isDaybreak)
    .map((program) => ({ option, program })));
  const offered = [...new Set(choices.map(({ program }) => program))];
  if (!offered.length && selected?.availableAccessPrograms?.daybreakAvailability === "enrollmentRequired") {
    offered.push("daybreakBlue");
  }
  if (isDaybreak(active) && !offered.includes(active)) offered.push(active);
  const options: CyberAccessProgram[] = ["standard", ...offered];
  const unavailable = !programs.some(isDaybreak);
  const enrollment = selected?.availableAccessPrograms?.daybreakAvailability === "enrollmentRequired";
  const heading = retired ? "Replace alias" : stale ? "Unavailable" : cyberLabel(active);
  const showNote = retired || stale || reason !== undefined || enrollment;
  const desired = retired ? (model.value.toLowerCase().includes("red") ? "daybreakRed" : "daybreakBlue") : reason;
  const suggestions = choices.filter(({ program }) => !isDaybreak(desired) || program === desired);
  const choose = (program: CyberAccessProgram) => {
    clearUndo();
    if (!programs.includes(program)) {
      setExplanation({ model: model.value, program });
      return;
    }
    setExplanation(undefined);
    if (program !== active) cyber.onSelect(program);
  };
  // Suggestions and Undo disappear after a successful selection. Keep
  // focus on the surviving radio so Escape returns to the trigger.
  const focusProgram = (program: CyberAccessProgram) => {
    section.current?.querySelector<HTMLButtonElement>(`[role="radio"][data-program="${program}"]`)?.focus();
    setExplanation(undefined);
    setExpanded(false);
  };
  const suggest = (option: BackendModelOption, program: CyberAccessProgram) => (
    <button
      className="model-settings__access-pick"
      aria-label={`Switch to ${option.label ?? option.id} with ${cyberLabel(program)}`}
      data-program={program}
      key={option.id + program}
      type="button"
      onClick={() => {
        focusProgram(program);
        cyber.onSelect(program, option.id);
      }}
    >
      <DaybreakIcon />
      {option.label ?? option.id}{offered.length > 1 ? " · " + cyberLabel(program).split(" ")[1] : ""}
    </button>
  );
  return (
    <section ref={section} aria-label="Cyber access" className="model-settings__section model-settings__cyber">
      <div className="model-settings__label">
        Cyber access
        <span className="model-settings__label-value" data-program={retired || stale ? "warning" : active}>{heading}</span>
      </div>
      {!retired && (
        <div
          aria-label="Cyber access"
          className="model-settings__access"
          role="radiogroup"
          onKeyDown={(event) => {
            const step = event.key === "ArrowRight" || event.key === "ArrowDown" ? 1
              : event.key === "ArrowLeft" || event.key === "ArrowUp" ? -1 : 0;
            if (!step) return;
            event.preventDefault();
            const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>("button")];
            const index = buttons.findIndex((button) => button === event.target);
            const next = (index + step + buttons.length) % buttons.length;
            buttons[next]?.focus();
            choose(options[next]!);
          }}
        >
          {options.map((program) => {
            const supported = programs.includes(program);
            const on = program === active && !stale && (supported || program === "standard" && unavailable);
            return (
              <button
                aria-disabled={!supported || undefined}
                aria-checked={on}
                aria-describedby={showNote && !undo ? noteId : undefined}
                role="radio"
                tabIndex={program === active ? 0 : -1}
                className="model-settings__access-option"
                data-program={program}
                key={program}
                type="button"
                onClick={() => choose(program)}
              >
                {isDaybreak(program) ? <DaybreakIcon /> : null}
                {cyberLabel(program)}
              </button>
            );
          })}
        </div>
      )}
      {undo ? (
        <div className="model-settings__notice" role="status">
          {cyberLabel(undo.program)} is off. {model.label} now uses Standard.
          <button type="button" className="model-settings__notice-action" onClick={() => {
            focusProgram(undo.program);
            undo.restore();
          }}>Undo</button>
        </div>
      ) : showNote ? (
        <div className="model-settings__access-note" role="status" id={noteId} data-warning={retired || stale || undefined}>
          {retired ? "Choose a named model to keep Daybreak."
            : enrollment ? (
              <>Daybreak requires enrollment for this account.{" "}
                <button type="button" className="model-settings__notice-action" onClick={() => openExternalUrl("https://chatgpt.com/cyber")}>
                  Trusted Access for Cyber ↗
                </button>
              </>
            )
            : stale ? "Daybreak is unavailable. Choose a supported model or Standard."
            : reason === "standard" ? "Choose another model to use Standard."
            : <><b>{model.label}</b> {unavailable ? "runs Standard only." : "doesn’t support this option."} Switch to a model with {cyberLabel(reason ?? "daybreakBlue")}.</>}
          {suggestions.length > 0 && reason !== "standard" ? (
            <div className="model-settings__access-suggest">
              {suggestions.slice(0, expanded ? suggestions.length : 3).map(({ option, program }) => suggest(option, program))}
              {suggestions.length > 3 && (
                <button type="button" className="model-settings__access-pick" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
                  {expanded ? "Less" : (suggestions.length - 3) + " more"}
                </button>
              )}
            </div>
          ) : null}
        </div>
      ) : isDaybreak(active) ? (
        <p className="model-settings__access-note model-settings__access-note--plain">
          Every turn in this thread requests {cyberLabel(active)} until you switch it off.
        </p>
      ) : null}
    </section>
  );
}
