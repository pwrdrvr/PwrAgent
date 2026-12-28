import { cyberLabel, DaybreakIcon } from "../DaybreakIndicator";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { cyberProgramStanding, isDaybreak, modelCyberPrograms, type CyberAccessProgram } from "@pwragent/shared/codex-daybreak";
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
  return cyberProgramStanding(program, model.models.find((option) => option.id === model.value)) === "denied"
    ? undefined : cyberLabel(program);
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
  // A saved choice Codex has not confirmed stays visible, and can be turned
  // off, but a program nobody saved is offered only once it is confirmed.
  const saved = cyber?.program;
  const unconfirmed = isDaybreak(saved) && cyber?.onReset
    && cyberProgramStanding(saved, selected) === "unconfirmed" ? saved : undefined;
  if (unconfirmed) offered.push(unconfirmed);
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
            const requests = cyber.scope === "review"
              ? `This review requests ${cyberLabel(program)}`
              : `Every turn in this thread requests ${cyberLabel(program)}`;
            const description = program === unconfirmed
              ? `${requests}. Codex hasn’t confirmed this account’s access yet`
              : requests;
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

type ClearedAccess = {
  scope: string;
  modelId: string;
  model: string;
  program: CyberAccessProgram;
  enrollment: boolean;
};

export type AccessHold = {
  /** Codex has refused the saved program for this model, so no turn can start. */
  blocked: boolean;
  /** Tells the operator what was refused or turned off, and why. */
  notice: ReactNode;
};

// Missing or provisional catalog data neither blocks nor erases a saved
// program: the turn requests it and Codex decides. Only a definitive answer
// for this model holds the thread, and turns the program off once.
export function useAccessReset(
  scope: string,
  model: BackendModelOption | undefined,
  program: CyberAccessProgram | undefined,
  reset?: () => void,
): AccessHold {
  const lastReset = useRef<{ scope: string; modelId: string; program: CyberAccessProgram } | undefined>(undefined);
  const [cleared, setCleared] = useState<ClearedAccess>();
  const allowed = modelCyberPrograms(model);
  const blocked = program !== undefined && cyberProgramStanding(program, model) === "denied";
  const availability = model?.availableAccessPrograms?.daybreakAvailability;
  const confirmed = availability === "enrollmentRequired" || availability === "unavailableForModel"
    || (availability === "available" && Array.isArray(model?.availableAccessPrograms?.cyber));
  const modelId = model?.id;
  const label = model?.label ?? modelId ?? "this model";
  const enrollment = availability === "enrollmentRequired";
  useEffect(() => {
    if (!confirmed || !modelId) return;
    // Optimistic clears and rollbacks do not change the catalog. Rearm
    // when this owner confirms the previously rejected choice is usable.
    const attempted = lastReset.current;
    const sameModel = attempted?.scope === scope && attempted.modelId === modelId;
    if (sameModel && allowed.includes(attempted.program)) lastReset.current = undefined;
    if (!blocked || !program || !reset || (sameModel && attempted.program === program)) return;
    lastReset.current = { scope, modelId, program };
    setCleared({ scope, modelId, model: label, program, enrollment });
    reset();
  }, [allowed, blocked, confirmed, enrollment, label, modelId, program, reset, scope]);
  // The note describes one automatic change. A later choice, another model
  // or another thread makes it old news.
  const current = cleared?.scope === scope && cleared.modelId === modelId ? cleared : undefined;
  const superseded = cleared !== undefined && (!current || (program !== undefined && !blocked));
  useEffect(() => {
    if (superseded) setCleared(undefined);
  }, [superseded]);
  const notice = blocked ? (
    <AccessNotice
      delayed={Boolean(current)}
      title={`${cyberLabel(program)} unavailable`}
      detail={(enrollment
        ? `This thread uses ${cyberLabel(program)}, but the signed-in account doesn’t have access to it.`
        : `This thread uses ${cyberLabel(program)}, but ${label} doesn’t offer it.`)
        + (!reset ? "" : enrollment ? " Turn it off to send." : " Turn it off to send, or choose another model below.")}
      action={reset ? { label: `Turn off ${cyberLabel(program)}`, run: reset } : undefined}
    />
  ) : current && program === undefined ? (
    <AccessNotice
      title={`${cyberLabel(current.program)} turned off`}
      detail={current.enrollment
        ? "The signed-in account doesn’t have access to it. New turns in this thread run without it."
        : `${current.model} doesn’t offer it. New turns in this thread run without it.`}
      action={{ label: "Dismiss", run: () => setCleared(undefined) }}
    />
  ) : null;
  return { blocked, notice };
}

function AccessNotice({ title, detail, action, delayed }: {
  title: string;
  detail: string;
  action?: { label: string; run: () => void };
  /** An automatic change is on its way; show this only if it does not land. */
  delayed?: boolean;
}) {
  return (
    <div
      className={`composer__queued composer__queued--warning composer__access-notice${delayed ? " composer__access-notice--delayed" : ""}`}
      role="status"
    >
      <div className="composer__queued-copy">
        <span className="composer__queued-label">{title}</span>
        <span className="composer__queued-text composer__queued-text--wrap">{detail}</span>
      </div>
      {action ? (
        <button className="composer__secondary-action" type="button" onClick={action.run}>{action.label}</button>
      ) : null}
    </div>
  );
}
