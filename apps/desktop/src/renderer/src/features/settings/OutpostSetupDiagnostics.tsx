import { useEffect, useId, useRef, useState } from "react";
import type { OutpostSetupDiagnostic } from "@pwragent/shared/outpost-model-proxy";
import { AlertCircleIcon, CheckIcon, InfoIcon } from "../../icons";
import { copyText } from "../../lib/copy-text";

export type OutpostUpdateFeedback = { ok: boolean; message: string };

export type OutpostSetupDiagnosticsProps = {
  diagnostics: readonly OutpostSetupDiagnostic[];
  /** Settings is saving or a proxy write is running. */
  disabled: boolean;
  /** Where the Dual-mode listener opens, for the confirmation copy. */
  dualListenAddress?: string;
  gatewayLabel?: string;
  switchingToDual: boolean;
  dualError?: string;
  onSwitchToDual: () => Promise<boolean>;
  onUpdateOutpost?: (diagnostic: OutpostSetupDiagnostic) => void;
  updatingPeerIds: ReadonlySet<string>;
  updateFeedback: Readonly<Record<string, OutpostUpdateFeedback>>;
  /** Sync now for a provider-ID conflict, once the operator removed the entry. */
  onSyncNow?: () => void;
  syncing: boolean;
  /** Opens the Migrate form to import the token an Outpost still sends. */
  onImportToken?: () => void;
  importDisabled: boolean;
};

/** Errors first, then advice, each in the order the checks found them. */
function bySeverity(diagnostics: readonly OutpostSetupDiagnostic[]): OutpostSetupDiagnostic[] {
  return [
    ...diagnostics.filter((item) => item.severity === "error"),
    ...diagnostics.filter((item) => item.severity !== "error"),
  ];
}

/**
 * What stands between the operator and working Outpost model access, as one
 * list above the proxies: a line saying what is wrong, a line saying what to
 * do, the one action that does it, and longer steps behind a disclosure.
 */
export function OutpostSetupDiagnostics(props: OutpostSetupDiagnosticsProps) {
  if (props.diagnostics.length === 0) return null;
  return (
    <div className="outpost-proxy-diagnostics" role="region" aria-label="Outpost setup diagnostics">
      <ul className="outpost-proxy-diagnostics__list">
        {bySeverity(props.diagnostics).map((item) => (
          <OutpostSetupDiagnosticItem key={item.id} item={item} {...props} />
        ))}
      </ul>
    </div>
  );
}

function OutpostSetupDiagnosticItem(props: OutpostSetupDiagnosticsProps & { item: OutpostSetupDiagnostic }) {
  const { item } = props;
  const error = item.severity === "error";
  const titleId = useId();
  const stepsId = useId();
  const [stepsOpen, setStepsOpen] = useState(false);
  const [confirmingDual, setConfirmingDual] = useState(false);
  const [copied, setCopied] = useState(false);
  const switchButtonRef = useRef<HTMLButtonElement>(null);
  const cancelButtonRef = useRef<HTMLButtonElement>(null);
  // Where focus goes when the confirmation opens or closes: the control that
  // replaced the one just pressed, never <body>.
  const focusAfterToggle = useRef<"cancel" | "switch" | undefined>(undefined);

  useEffect(() => {
    const target = focusAfterToggle.current;
    focusAfterToggle.current = undefined;
    if (target === "cancel") cancelButtonRef.current?.focus();
    if (target === "switch") switchButtonRef.current?.focus();
  }, [confirmingDual]);

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 2000);
    return () => window.clearTimeout(timer);
  }, [copied]);

  const updating = Boolean(item.peerId && props.updatingPeerIds.has(item.peerId));
  const feedback = props.updateFeedback[item.id];
  const canUpdate = item.action === "update_outpost" && Boolean(props.onUpdateOutpost);
  // Once an update is under way the Outpost restarts; a second request would
  // race the first. A failure brings the button back, with the command beside it.
  const showUpdate = canUpdate && !feedback?.ok;
  const showCommand = Boolean(item.upgradeCommand) && (!canUpdate || feedback?.ok === false);
  const showSwitch = item.action === "switch_to_dual" && !confirmingDual;
  const showSync = item.code === "provider_id_conflict" && Boolean(props.onSyncNow);
  const showImport = item.code === "unmatched_placeholder_rejection" && Boolean(props.onImportToken);
  const hasActions = showUpdate || showSwitch || showSync || showImport;

  return (
    <li
      className={[
        "outpost-proxy-diagnostic",
        error ? "outpost-proxy-diagnostic--error" : "",
        hasActions ? "outpost-proxy-diagnostic--has-actions" : "",
      ].filter(Boolean).join(" ")}
      data-outpost-diagnostic={item.code}
    >
      <span className="outpost-proxy-diagnostic__mark">
        {error
          ? <AlertCircleIcon size={16} aria-label="Needs action" />
          : <InfoIcon size={16} aria-label="Recommended" />}
      </span>
      <div className="outpost-proxy-diagnostic__body">
        <p className="outpost-proxy-diagnostic__title" id={titleId}>{item.title}</p>
        <p className="outpost-proxy-diagnostic__detail">{item.detail}</p>
        {item.remediation ? <p className="outpost-proxy-diagnostic__detail">{item.remediation}</p> : null}

        {confirmingDual ? (
          <div className="outpost-proxy-diagnostic__confirm" role="group" aria-label="Confirm Dual mode">
            <p>
              Federation restarts
              {props.dualListenAddress ? ` and starts accepting Outposts on ${props.dualListenAddress}` : ""}
              {props.gatewayLabel ? `. This machine stays connected to ${props.gatewayLabel}.` : "."}
            </p>
            <div className="settings-inline-actions">
              <button
                type="button"
                className="button button--primary"
                disabled={props.disabled || props.switchingToDual}
                onClick={() => {
                  void props.onSwitchToDual().then((ok) => {
                    if (ok) setConfirmingDual(false);
                  });
                }}
              >
                {props.switchingToDual ? "Switching…" : "Switch and restart"}
              </button>
              <button
                ref={cancelButtonRef}
                type="button"
                className="button button--secondary"
                disabled={props.switchingToDual}
                onClick={() => {
                  focusAfterToggle.current = "switch";
                  setConfirmingDual(false);
                }}
              >
                Cancel
              </button>
            </div>
            {props.dualError ? <p className="settings-error" role="alert">{props.dualError}</p> : null}
          </div>
        ) : null}

        {showCommand ? (
          <div className="outpost-proxy-command">
            <pre className="outpost-proxy-command__text">{item.upgradeCommand}</pre>
            <button
              type="button"
              className="button button--ghost"
              aria-label={`${copied ? "Copied" : "Copy"} command for ${item.peerLabel ?? "Outpost"}`}
              onClick={() => {
                void copyText(item.upgradeCommand!).then(() => setCopied(true));
              }}
            >
              {copied ? "Copied" : "Copy command"}
            </button>
          </div>
        ) : null}

        {feedback ? (
          <p
            className={feedback.ok
              ? "outpost-proxy-diagnostic__feedback outpost-proxy-diagnostic__feedback--ok"
              : "outpost-proxy-diagnostic__feedback settings-error"}
            role={feedback.ok ? "status" : "alert"}
          >
            {feedback.ok ? <CheckIcon size={14} /> : null}
            <span>{feedback.message}</span>
          </p>
        ) : null}

        {item.steps?.length ? (
          <div className="outpost-proxy-diagnostic__steps">
            <button
              type="button"
              className="outpost-proxy-diagnostic__toggle"
              aria-expanded={stepsOpen}
              aria-controls={stepsId}
              aria-describedby={titleId}
              onClick={() => setStepsOpen((current) => !current)}
            >
              <span className="outpost-proxy-diagnostic__chevron" aria-hidden="true" />
              <span>How to fix</span>
            </button>
            <ol id={stepsId} className="outpost-proxy-diagnostic__step-list" hidden={!stepsOpen}>
              {item.steps.map((step) => <li key={step}>{step}</li>)}
            </ol>
          </div>
        ) : null}
      </div>
      {hasActions ? (
        <div className="outpost-proxy-diagnostic__actions">
          {showSwitch ? (
            <button
              ref={switchButtonRef}
              type="button"
              className="button button--secondary"
              disabled={props.disabled || props.switchingToDual}
              onClick={() => {
                focusAfterToggle.current = "cancel";
                setConfirmingDual(true);
              }}
            >
              Switch to Dual mode
            </button>
          ) : null}
          {showUpdate ? (
            <button
              type="button"
              className="button button--secondary"
              aria-busy={updating || undefined}
              disabled={props.disabled || updating}
              onClick={() => props.onUpdateOutpost?.(item)}
            >
              {updating ? "Updating…" : feedback?.ok === false ? "Try again" : "Update Outpost"}
            </button>
          ) : null}
          {showSync ? (
            <button
              type="button"
              className="button button--secondary"
              disabled={props.disabled || props.syncing}
              onClick={() => props.onSyncNow?.()}
            >
              {props.syncing ? "Syncing…" : "Sync now"}
            </button>
          ) : null}
          {showImport ? (
            <button
              type="button"
              className="button button--secondary"
              disabled={props.disabled || props.importDisabled}
              onClick={() => props.onImportToken?.()}
            >
              Import token
            </button>
          ) : null}
        </div>
      ) : null}
    </li>
  );
}
