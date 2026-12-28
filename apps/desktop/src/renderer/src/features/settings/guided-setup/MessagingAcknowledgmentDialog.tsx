import { useId, useState } from "react";
import { createPortal } from "react-dom";
import { useModalDialog } from "../../../lib/useModalDialog";
import { CloseIcon } from "./guided-setup-icons";
import { MessagingSafetyNotice } from "./MessagingSafetyNotice";
import "./guided-setup.css";

/**
 * The safety principles, asked for at the moment a switch outside Settings
 * needs them. Ticking the box and confirming finishes what the switch
 * started, so the operator never has to find the page and come back.
 */
export default function MessagingAcknowledgmentDialog(props: {
  platformName: string;
  /** Saves the record and the switch together. Rejects with a message to show. */
  onConfirm: () => Promise<void>;
  onClose: () => void;
}) {
  const [ticked, setTicked] = useState(false);
  const [flashNonce, setFlashNonce] = useState(0);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const hintId = useId();
  const close = () => {
    if (!saving) props.onClose();
  };
  const dialogRef = useModalDialog({ onClose: close, initialFocus: "dialog" });
  const title = `Turn on ${props.platformName}`;

  const confirm = async (): Promise<void> => {
    if (saving) return;
    if (!ticked) {
      setFlashNonce((nonce) => nonce + 1);
      return;
    }
    setSaving(true);
    setError(undefined);
    try {
      await props.onConfirm();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      setSaving(false);
    }
  };

  return createPortal(
    <div
      ref={dialogRef}
      className="guided-setup-overlay"
      role="dialog"
      aria-modal="true"
      aria-label={title}
      tabIndex={-1}
    >
      <div className="guided-setup-overlay__scrim" />
      <div className="guided-setup guided-setup--confirm">
        <header className="guided-setup__titlebar">
          <span className="guided-setup__eyebrow">Messaging</span>
          <span className="guided-setup__sep">/</span>
          <span className="guided-setup__crumb">{title}</span>
          <span className="guided-setup__spacer" />
          <button
            type="button"
            className="guided-setup__close"
            aria-label="Close"
            disabled={saving}
            onClick={close}
          >
            <CloseIcon />
          </button>
        </header>
        <div className="guided-setup__body">
          <MessagingSafetyNotice
            acknowledged={ticked}
            onAcknowledgedChange={setTicked}
            flashNonce={flashNonce}
            hintId={hintId}
            headingLevel="h2"
          />
        </div>
        <footer className="guided-setup__footer">
          <button
            type="button"
            className="guided-setup__btn guided-setup__btn--ghost"
            disabled={saving}
            onClick={close}
          >
            Cancel
          </button>
          <span className="guided-setup__spacer" />
          {error ? (
            <span className="guided-setup__field-error" role="alert">
              {error}
            </span>
          ) : null}
          <button
            type="button"
            className={`guided-setup__btn guided-setup__btn--primary${!ticked || saving ? " is-soft-disabled" : ""}`}
            aria-disabled={!ticked || saving || undefined}
            aria-describedby={!ticked ? hintId : undefined}
            onClick={() => void confirm()}
          >
            {saving ? "Turning on…" : title}
          </button>
        </footer>
      </div>
    </div>,
    document.body,
  );
}
