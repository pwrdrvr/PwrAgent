import { useState, type ReactNode, type RefObject } from "react";
import { useModalDialog } from "../../lib/useModalDialog";

/**
 * Settings as a sheet over the window, with the thread and sidebar dimmed
 * behind it, so it reads as a layer the operator steps out of rather than a
 * different screen. Escape, the title bar's close button and a press on the
 * dimmed app close it; `onClose` runs the unsaved-edits prompt first.
 *
 * On macOS the title-bar band above the sheet stays a window drag region
 * (`.settings-sheet__band`); everywhere else the dim is a press target.
 */
export function SettingsSheet(props: {
  layerRef: RefObject<HTMLDivElement | null>;
  onClose: () => void;
  children: ReactNode;
}) {
  const { onClose, layerRef } = props;
  // Focus enters at the sheet itself, unless Settings already put it inside:
  // the pane's open effects (⌘K's search, a revealed field) run before this
  // one, and the sheet must not take focus back from them.
  const [initialFocus] = useState(() => ({
    get current(): HTMLElement | null {
      const dialog = layerRef.current?.querySelector<HTMLElement>(":scope > [role='dialog']") ?? null;
      const active = document.activeElement;
      return dialog && active instanceof HTMLElement && dialog.contains(active) ? active : dialog;
    },
  }));
  const dialogRef = useModalDialog<HTMLDivElement>({ onClose, initialFocus });
  return (
    <div
      ref={layerRef}
      className="app-shell__settings-layer app-shell__settings-layer--sheet"
      tabIndex={-1}
      // Only a press that starts on the dim itself closes: not one inside the
      // sheet, and not one on a toast or popup portaled over it. Only the
      // primary button, and without focusing the layer: if the unsaved-edits
      // prompt keeps Settings open, focus outside the dialog leaves Escape to
      // no layer.
      onMouseDown={(event) => {
        if (event.button !== 0 || event.target !== event.currentTarget) return;
        event.preventDefault();
        onClose();
      }}
    >
      <div aria-hidden="true" className="settings-sheet__band" />
      <div
        ref={dialogRef}
        aria-label="Settings"
        aria-modal="true"
        className="settings-sheet"
        role="dialog"
        tabIndex={-1}
      >
        {props.children}
      </div>
    </div>
  );
}
