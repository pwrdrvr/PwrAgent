import { cyberLabel, DaybreakIcon } from "../DaybreakIndicator";
import { useEffect, useLayoutEffect, useRef, type ReactNode } from "react";
import { isDaybreak, modelCyberPrograms, type CyberAccessProgram } from "@pwragent/shared/codex-daybreak";
import type { BackendModelOption } from "@pwragent/shared/contracts/backend";

export type CyberPickerSettings = {
  program?: CyberAccessProgram;
  onSelect: (program: CyberAccessProgram, model?: string) => void;
  onReset?: () => void;
  /** What the choice covers; a thread's turns unless named. */
  scope?: "review";
};

type ModelPicker = {
  value: string;
  label: string;
  models: readonly BackendModelOption[];
  cyber?: CyberPickerSettings;
  showCyberAvailability?: boolean;
};

export function cyberStatus(model: ModelPicker): string | undefined {
  const program = model.cyber?.program;
  if (!isDaybreak(program)) return undefined;
  return modelCyberPrograms(model.models.find((option) => option.id === model.value)).includes(program)
    ? cyberLabel(program) : undefined;
}

export function hasCyberChoices(model: ModelPicker): boolean {
  return Boolean((model.cyber || model.showCyberAvailability) && model.models.some((option) => modelCyberPrograms(option).some(isDaybreak)));
}

export function CyberAccess({ model, persistent, speed, undo }: {
  model: ModelPicker;
  persistent?: ReactNode;
  speed?: ReactNode;
  undo?: { program: CyberAccessProgram; restore: () => void };
}) {
  const row = useRef<HTMLDivElement>(null);
  const restoreFocus = useRef<CyberAccessProgram | undefined>(undefined);
  useLayoutEffect(() => {
    if (!restoreFocus.current || undo) return;
    row.current?.querySelector<HTMLButtonElement>(`[data-program="${restoreFocus.current}"]`)?.focus();
    restoreFocus.current = undefined;
  }, [undo, model.value]);
  const cyber = model.cyber;
  const selected = model.models.find((option) => option.id === model.value);
  const programs = modelCyberPrograms(selected);
  const offered = cyber ? programs.filter(isDaybreak) : [];
  const showRow = persistent || offered.length > 0 || speed;
  if (!showRow && !undo) return null;

  return (
    <>
      {showRow ? (
        <div className="model-settings__toggles" ref={row}>
          {persistent}
          {cyber && offered.map((program) => {
            const on = cyber.program === program;
            const next = on ? "standard" : program;
            const description = cyber.scope === "review"
              ? `This review requests ${cyberLabel(program)}`
              : `Every turn in this thread requests ${cyberLabel(program)}`;
            return (
              <button
                key={program}
                type="button"
                aria-pressed={on}
                aria-description={description}
                className={`model-settings__persistent-toggle tooltip-target${on ? " is-on" : ""}`}
                data-program={program}
                data-tooltip={description}
                onClick={() => {
                  if (programs.includes(next)) cyber.onSelect(next);
                  else cyber.onReset?.();
                }}
              >
                <DaybreakIcon size={11} />
                {cyberLabel(program)}
              </button>
            );
          })}
          {speed}
        </div>
      ) : null}
      {undo ? (
        <div className="model-settings__toggle-hint" role="status">
          <span><b>{cyberLabel(undo.program)} off</b> for {model.label}</span>
          <button type="button" className="model-settings__toggle-action" onClick={() => {
            restoreFocus.current = undo.program;
            undo.restore();
          }}>Undo</button>
        </div>
      ) : null}
    </>
  );
}

// Missing or provisional catalog data must block a stale selection without
// erasing it. Only a definitive response for this model permits a reset.
export function useAccessReset(
  scope: string,
  model: BackendModelOption | undefined,
  program: CyberAccessProgram | undefined,
  reset?: () => void,
) {
  const lastReset = useRef<{ scope: string; modelId: string; program: CyberAccessProgram } | undefined>(undefined);
  const allowed = modelCyberPrograms(model);
  const blocked = program !== undefined && !allowed.includes(program);
  const availability = model?.availableAccessPrograms?.daybreakAvailability;
  const confirmed = availability === "enrollmentRequired" || availability === "unavailableForModel"
    || (availability === "available" && Array.isArray(model?.availableAccessPrograms?.cyber));
  const modelId = model?.id;
  useEffect(() => {
    if (!confirmed || !modelId) return;
    // Optimistic clears and rollbacks do not change the catalog. Rearm
    // when this owner confirms the previously rejected choice is usable.
    const attempted = lastReset.current;
    const sameModel = attempted?.scope === scope && attempted.modelId === modelId;
    if (sameModel && allowed.includes(attempted.program)) lastReset.current = undefined;
    if (!blocked || !program || !reset || (sameModel && attempted.program === program)) return;
    lastReset.current = { scope, modelId, program };
    reset();
  }, [allowed, blocked, confirmed, modelId, program, reset, scope]);
  return blocked;
}
