import { useLayoutEffect, useRef, type ReactNode, type RefObject } from "react";
import { CloseIcon } from "../../icons";
import { useModalDialog } from "../../lib/useModalDialog";

export function FactorySlideover(props: {
  title: string;
  titleId: string;
  returnFocus?: RefObject<HTMLElement | null>;
  testId?: string;
  headerTabs?: ReactNode;
  footer?: ReactNode;
  onClose: () => void;
  children: ReactNode;
}) {
  const { title, titleId, testId, headerTabs, footer, onClose, children } = props;
  const dialogRef = useModalDialog<HTMLDivElement>({ onClose, returnFocus: props.returnFocus });
  const previousTitle = useRef(titleId);
  const closeButton = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (previousTitle.current !== titleId) {
      previousTitle.current = titleId;
      closeButton.current?.focus();
    }
  }, [titleId]);

  return (
    <div
      className="factory-scrim"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        ref={dialogRef}
        className="factory-slideover"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        data-testid={testId}
      >
        <header className="factory-slideover__head">
          <h2 id={titleId}>{title}</h2>
          <button
            ref={closeButton}
            type="button"
            className="button button--ghost factory-icon-btn"
            aria-label="Close"
            onClick={onClose}
          >
            <CloseIcon size={15} />
          </button>
        </header>
        {headerTabs ? <div className="factory-slideover__tabs">{headerTabs}</div> : null}
        <div key={titleId} className="factory-slideover__body">{children}</div>
        {footer ? <footer className="factory-sheet__foot">{footer}</footer> : null}
      </div>
    </div>
  );
}

const SHORTCUT_GROUPS: readonly { group: string; rows: readonly [readonly string[], string][] }[] = [
  {
    group: "Move",
    rows: [
      [["j", "↓"], "Next item"],
      [["k", "↑"], "Previous item"],
      [["1", "2", "3", "4"], "Queue · Board · Backlog · Dreaming"],
      [["t"], "Board: Kanban ↔ Timeline"],
      [["p"], "Project scope"],
    ],
  },
  {
    group: "Decide",
    rows: [
      [["m"], "Merge (press twice)"],
      [["⇧", "M"], "Merge all ready…"],
      [["r"], "Start managed review"],
      [["f"], "Fix, or give feedback"],
      [["⏎"], "Run the primary action"],
      [["s"], "Snooze until head changes"],
    ],
  },
  {
    group: "Open",
    rows: [
      [["o"], "Open owning thread"],
      [["g"], "Open on GitHub"],
      [["c"], "Copy PR link"],
      [["n"], "New brief"],
      [["Esc"], "Close / disarm"],
      [["?"], "This sheet"],
    ],
  },
];

export function FactoryShortcutsSheet(props: { onClose: () => void }) {
  const dialogRef = useModalDialog<HTMLElement>({ onClose: props.onClose });

  return (
    <div
      className="factory-scrim"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) props.onClose();
      }}
    >
      <section
        ref={dialogRef}
        className="factory-sheet factory-shortcuts-sheet"
        role="dialog"
        aria-modal="true"
        aria-labelledby="factory-shortcuts-title"
        data-testid="factory-shortcuts-sheet"
      >
        <header className="factory-sheet__head">
          <h2 id="factory-shortcuts-title">Keyboard</h2>
          <span className="factory-sheet__hint">Off while typing in a field</span>
          <button
            type="button"
            className="button button--ghost factory-icon-btn"
            aria-label="Close"
            onClick={props.onClose}
          >
            <CloseIcon size={15} />
          </button>
        </header>
        <div className="factory-shortcuts-grid">
          {SHORTCUT_GROUPS.map(({ group, rows }) => (
            <div key={group} className="factory-shortcuts-group">
              <h3>{group}</h3>
              {rows.map(([keys, description]) => (
                <div key={description} className="factory-shortcuts-row">
                  <span>{description}</span>
                  <span className="factory-shortcuts-keys">
                    {keys.map((key) => <span key={key} className="factory-kbd">{key}</span>)}
                  </span>
                </div>
              ))}
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}

export function FactoryModalSheet(props: {
  title: string;
  titleId: string;
  returnFocus?: RefObject<HTMLElement | null>;
  testId?: string;
  hint?: string;
  onClose: () => void;
  children: ReactNode;
}) {
  const { title, titleId, testId, hint, onClose, children } = props;
  const dialogRef = useModalDialog<HTMLElement>({ onClose });

  return (
    <div
      className="factory-scrim"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <section
        ref={dialogRef}
        className="factory-sheet factory-prepare-sheet"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        data-testid={testId}
      >
        <header className="factory-sheet__head">
          <h2 id={titleId}>{title}</h2>
          {hint ? <span className="factory-sheet__hint">{hint}</span> : null}
          <button
            type="button"
            className="button button--ghost factory-icon-btn"
            aria-label="Close"
            onClick={onClose}
          >
            <CloseIcon size={15} />
          </button>
        </header>
        <div className="factory-prepare-sheet__body">{children}</div>
      </section>
    </div>
  );
}
