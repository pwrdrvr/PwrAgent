import { useId, type ReactNode } from "react";
import type { FactorySetupGrant } from "@pwragent/shared/setup-proposal";
import { FACTORY_GRANT_LABELS, FACTORY_GRANT_ORDER, type FactoryWorkflowDraft } from "./factory-machines-model";

export function FactoryMachineCheck(props: {
  label: string;
  help?: string;
  checked: boolean;
  disabled?: boolean;
  onChange: (checked: boolean) => void;
}) {
  const id = useId();
  return (
    <div className="factory-machines__check">
      <button
        type="button"
        role="switch"
        className="factory-switch"
        aria-checked={props.checked}
        aria-labelledby={`${id}-label`}
        aria-describedby={props.help ? `${id}-help` : undefined}
        disabled={props.disabled}
        onClick={() => props.onChange(!props.checked)}
      />
      <span>
        <span id={`${id}-label`}>{props.label}</span>
        {props.help ? <span id={`${id}-help`} className="factory-ap-help">{props.help}</span> : null}
      </span>
    </div>
  );
}

export function FactoryGrantFields(props: {
  legend: string;
  draft: FactoryWorkflowDraft;
  disabled: boolean;
  onChange: (grant: FactorySetupGrant, on: boolean) => void;
}) {
  return (
    <fieldset className="factory-machines__checks">
      <legend>{props.legend}</legend>
      {FACTORY_GRANT_ORDER.map((grant) => (
        <FactoryMachineCheck
          key={grant}
          label={FACTORY_GRANT_LABELS[grant]}
          checked={props.draft[`grant:${grant}`] === true}
          disabled={props.disabled}
          onChange={(on) => props.onChange(grant, on)}
        />
      ))}
    </fieldset>
  );
}

export function FactoryMachineField(props: { label: string; help?: string; children: ReactNode }) {
  return (
    <div className="factory-ap-field">
      <label>
        <span className="factory-ap-field__label">{props.label}</span>
        {props.children}
      </label>
      {props.help ? <span className="factory-ap-help">{props.help}</span> : null}
    </div>
  );
}

/** Says that the saved version moved while the operator was editing. */
export function FactoryChangedElsewhere(props: { onDiscard: () => void }) {
  return (
    <p className="factory-machines__line factory-warning" role="status">
      Someone changed this while you were editing. Your edits are kept and the other fields show the new values.{" "}
      <button type="button" className="factory-link-btn" onClick={props.onDiscard}>Discard my edits</button>
    </p>
  );
}
