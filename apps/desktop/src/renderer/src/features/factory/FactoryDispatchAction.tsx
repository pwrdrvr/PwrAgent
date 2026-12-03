import { Fragment, useId, type ReactNode } from "react";
import { BanIcon, EditsIcon, EyeIcon, NewThreadIcon, ReviewIcon, ServerIcon, ThreadIcon, TodoIcon } from "../../icons";
import "./factory-actions.css";
import type { FactoryDispatchCopy, FactoryDispatchEffect, FactoryDispatchEffectIcon } from "./prepare-for-merge";

function effectIcon(icon: FactoryDispatchEffectIcon): ReactNode {
  switch (icon) {
    case "thread": return <ThreadIcon size={12} />;
    case "peer": return <ServerIcon size={12} />;
    case "new_thread": return <NewThreadIcon size={12} />;
    case "edits": return <EditsIcon size={12} />;
    case "read_only": return <EyeIcon size={12} />;
    case "todo": return <TodoIcon size={12} />;
    case "review": return <ReviewIcon size={12} />;
    case "ban": return <BanIcon size={12} />;
  }
}

/**
 * One line saying what an action does before it is clicked: where it goes,
 * whether the agent may push, what it leaves behind, and that it never
 * merges. Always visible (not a hover tip), so the answer is on screen before
 * the pointer arrives and the card never shifts when it appears.
 */
export function FactoryEffectLine(props: { id?: string; effects: readonly FactoryDispatchEffect[] }) {
  return (
    <p className="factory-effects" id={props.id}>
      {props.effects.map((effect, index) => (
        <Fragment key={effect.kind}>
          {/* A bare space between clauses: the flex gap draws it, and screen
              readers keep it (they trim the clauses themselves). */}
          {index > 0 ? " " : null}
          <span className="factory-effects__item" data-kind={effect.kind}>
            <span className="factory-effects__icon" aria-hidden="true">{effectIcon(effect.icon)}</span>
            {effect.text}
            {index < props.effects.length - 1 ? <span className="factory-effects__sep">;</span> : null}
          </span>
        </Fragment>
      ))}
    </p>
  );
}

/** An agent action: its button, with its effect line right below it. */
export function FactoryDispatchAction(props: {
  copy: FactoryDispatchCopy;
  /** Replaces the label while sending or after a receipt; the effect line stays. */
  label?: string;
  tone: "primary" | "secondary";
  disabled?: boolean;
  /** Extra classes for the button, for a surface that sizes its own buttons. */
  buttonClassName?: string;
  onClick: () => void;
}) {
  const effectsId = useId();
  return (
    <div className="factory-dispatch">
      <button
        type="button"
        className={`button button--${props.tone} factory-dispatch__button${props.buttonClassName ? ` ${props.buttonClassName}` : ""}`}
        aria-describedby={effectsId}
        disabled={props.disabled}
        onClick={props.onClick}
      >
        {props.label ?? props.copy.label}
      </button>
      <FactoryEffectLine id={effectsId} effects={props.copy.effects} />
    </div>
  );
}
