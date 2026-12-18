import type { KeyboardEvent } from "react";
import {
  FACTORY_OPEN_PR_AUTHORITIES, FACTORY_OPEN_PR_AUTHORITY_LABELS, type FactoryOpenPrAuthority,
} from "@pwragent/shared/factory-workflow";

export const OPEN_PR_HELP = {
  ask: "Factory stops at Open PR and waits for you.",
  auto_draft: "Opens a draft PR when the steps before it pass. You mark it ready.",
  auto_ready: "Opens a PR ready for review when the steps before it pass.",
} satisfies Record<FactoryOpenPrAuthority, string>;

export function FactoryOpenPrAuthorityField({ value, disabled, describedBy, onChange }: {
  value: FactoryOpenPrAuthority;
  disabled?: boolean;
  describedBy?: string;
  onChange: (authority: FactoryOpenPrAuthority) => void;
}) {
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const offset = event.key === "ArrowLeft" || event.key === "ArrowUp" ? -1
      : event.key === "ArrowRight" || event.key === "ArrowDown" ? 1 : 0;
    if (!offset || disabled) return;
    event.preventDefault();
    const index = (FACTORY_OPEN_PR_AUTHORITIES.indexOf(value) + offset + FACTORY_OPEN_PR_AUTHORITIES.length)
      % FACTORY_OPEN_PR_AUTHORITIES.length;
    onChange(FACTORY_OPEN_PR_AUTHORITIES[index]!);
    event.currentTarget.querySelectorAll<HTMLButtonElement>("button")[index]?.focus();
  };

  return (
    <div className="factory-segmented factory-segmented--wide factory-openpr" role="radiogroup" aria-label="Open PR authority"
      aria-describedby={describedBy} onKeyDown={onKeyDown}>
      {FACTORY_OPEN_PR_AUTHORITIES.map((authority) => (
        <button key={authority} type="button" role="radio" aria-checked={value === authority}
          tabIndex={value === authority ? 0 : -1} aria-disabled={disabled || undefined} onClick={() => { if (!disabled) onChange(authority); }}>
          {FACTORY_OPEN_PR_AUTHORITY_LABELS[authority]}
        </button>
      ))}
    </div>
  );
}
