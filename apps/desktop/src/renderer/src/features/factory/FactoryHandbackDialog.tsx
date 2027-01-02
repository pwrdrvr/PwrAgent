import { useCallback, useEffect, useId, useRef, useState, type RefObject } from "react";
import type {
  FactoryLocalItem,
  FactoryPublicationHandback,
  FactoryPublicationHandbackPreview,
  FactoryPublicationHandbackRequest,
  FactoryPublicationHandbackResponse,
  FactoryPublicationHandbackStepState,
} from "@pwragent/shared/factory-workflow";
import { CloseIcon } from "../../icons";
import { useModalDialog } from "../../lib/useModalDialog";

const STEP_STATE_TEXT: Record<FactoryPublicationHandbackStepState, string> = {
  done: "Done",
  passed: "Passed",
  skipped: "Skipped by you",
  failed: "Failed",
  ux_hold: "Waiting for UX review",
  not_done: "Not done",
};

const FORGE_ACCESS_TEXT: Record<FactoryPublicationHandbackPreview["forgeAccess"], string> = {
  ask: "Ask — PwrAgent asks before opening the PR",
  auto: "Auto — follows the thread's approval mode",
  allow: "Allow — opens without another approval card",
};

export interface FactoryHandbackDialogProps {
  item: FactoryLocalItem;
  returnFocus?: RefObject<HTMLElement | null>;
  onAction: (request: FactoryPublicationHandbackRequest) => Promise<FactoryPublicationHandbackResponse>;
  onConfirmed: (handback: FactoryPublicationHandback) => void;
  onClose: () => void;
}

export function FactoryHandbackDialog(props: FactoryHandbackDialogProps) {
  const { item, returnFocus, onAction, onConfirmed, onClose } = props;
  const titleId = useId();
  const safeCancelRef = useRef<HTMLButtonElement>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [preview, setPreview] = useState<FactoryPublicationHandbackPreview>();
  const [error, setError] = useState<string>();
  const [isGithubError, setIsGithubError] = useState(false);
  const [staleDigest, setStaleDigest] = useState(false);
  const seqRef = useRef(0);

  const dialogRef = useModalDialog<HTMLDivElement>({
    onClose: () => {
      if (!saving) onClose();
    },
    initialFocus: safeCancelRef,
    returnFocus,
  });

  const loadPreview = useCallback(async () => {
    const seq = ++seqRef.current;
    // Keep focus inside the dialog before unmounting Retry/Refresh buttons and clear any stale preview.
    if (dialogRef.current && dialogRef.current.contains(document.activeElement)
      && document.activeElement !== safeCancelRef.current) {
      dialogRef.current.focus();
    }
    setPreview(undefined);
    setLoading(true);
    setError(undefined);
    setIsGithubError(false);
    setStaleDigest(false);
    try {
      const response = await onAction({
        action: "preview",
        projectKey: item.ownerProjectKey ?? item.projectKey,
        backend: item.backend,
        threadId: item.threadId,
      });
      if (seqRef.current !== seq) return;
      if (response.action === "preview") {
        if (response.ok) {
          setPreview(response.preview);
        } else {
          setPreview(undefined);
          setError(response.refusal);
          setIsGithubError(response.refusal.includes("Couldn't check GitHub"));
        }
      }
    } catch (cause) {
      if (seqRef.current !== seq) return;
      setPreview(undefined);
      const message = cause instanceof Error ? cause.message : "Could not prepare publication handback.";
      setError(message);
      setIsGithubError(message.includes("Couldn't check GitHub"));
    } finally {
      if (seqRef.current === seq) {
        setLoading(false);
        if (dialogRef.current && (document.activeElement === dialogRef.current || !dialogRef.current.contains(document.activeElement))) {
          safeCancelRef.current?.focus();
        }
      }
    }
  }, [dialogRef, item.backend, item.ownerProjectKey, item.projectKey, item.threadId, onAction]);

  useEffect(() => {
    void loadPreview();
  }, [loadPreview]);

  useEffect(() => {
    safeCancelRef.current?.focus();
  }, []);

  const handleConfirm = async () => {
    if (!preview || saving || loading) return;
    // Retain focus on the focusable dialog surface while action buttons disable during save.
    dialogRef.current?.focus();
    setSaving(true);
    setError(undefined);
    setStaleDigest(false);
    try {
      const response = await onAction({
        action: "confirm",
        projectKey: preview.projectKey,
        backend: preview.backend,
        threadId: preview.threadId,
        digest: preview.digest,
      });
      if (response.action === "confirm") {
        onConfirmed(response.handback);
      }
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : "Could not hand back publication.";
      setError(message);
      if (message.includes("Review it again")) {
        setStaleDigest(true);
        setPreview(undefined);
      }
    } finally {
      setSaving(false);
    }
  };

  const head10 = (preview?.headOid ?? item.headOid ?? "").slice(0, 10);
  const heading = preview
    ? `Hand back publication for ${preview.branch}?`
    : item.branch
      ? `Hand back publication for ${item.branch}?`
      : "Hand back publication?";

  return (
    <div
      className="factory-scrim"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !saving) onClose();
      }}
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        className="factory-golive factory-handback-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        data-testid="factory-handback-dialog"
      >
        <header className="factory-golive__head">
          <h2 id={titleId}>{heading}</h2>
          <button
            type="button"
            className="button button--ghost factory-icon-btn"
            aria-label="Close"
            disabled={saving}
            onClick={onClose}
          >
            <CloseIcon size={13} />
          </button>
        </header>

        {loading ? (
          <p className="factory-golive__lede" role="status">
            Checking the branch and GitHub…
          </p>
        ) : null}

        {error ? (
          <div className="factory-handback-dialog__error" role="alert">
            <p>{error}</p>
            <button
              type="button"
              className="button button--secondary factory-btn--sm"
              disabled={loading || saving}
              onClick={() => void loadPreview()}
            >
              {isGithubError ? "Try again" : "Refresh preview"}
            </button>
          </div>
        ) : null}

        {!loading && preview ? (
          <>
            <p className="factory-golive__lede">
              PR Late pauses for this exact branch and commit so the owning thread can push and call <code>create_pull_request</code>.
            </p>

            <dl className="factory-handback-dialog__meta">
              <div>
                <dt>Repository</dt>
                <dd><code>{preview.repository}</code></dd>
              </div>
              <div>
                <dt>Branch</dt>
                <dd><code>{preview.branch}</code> → <code>{preview.baseBranch}</code></dd>
              </div>
              <div>
                <dt>Exact commit</dt>
                <dd><code className="factory-handback-dialog__sha">{preview.headOid}</code></dd>
              </div>
              {preview.blocking ? (
                <div>
                  <dt>Blocked at {preview.blocking.stepLabel}</dt>
                  <dd>{preview.blocking.reason}</dd>
                </div>
              ) : null}
            </dl>

            <div className="factory-handback-dialog__steps-wrap">
              <strong>Recorded PR Late steps for this commit</strong>
              <ul className="factory-handback-dialog__steps">
                {preview.steps.map((step) => (
                  <li key={step.stepId}>
                    <span>{step.label}</span>
                    <span className="factory-handback-dialog__state" data-state={step.state}>
                      {STEP_STATE_TEXT[step.state]}
                    </span>
                  </li>
                ))}
              </ul>
            </div>

            <div className="factory-handback-dialog__notes">
              <p>
                Only this exact branch and commit. Any new commit, branch change, or enrollment change ends the handback automatically.
              </p>
              <p>
                Settings → Git → Agent forge tools still applies ({FORGE_ACCESS_TEXT[preview.forgeAccess]}).
                No unfinished step is marked passed, verification stays enabled, and merge stays with you.
              </p>
              {preview.heldClaim ? (
                <p>
                  The current UX hold stays recorded. Returning publication to PR Late resumes it without spending another turn.
                </p>
              ) : null}
            </div>
          </>
        ) : null}

        <footer className="factory-golive__foot">
          <button
            ref={safeCancelRef}
            type="button"
            className="button button--ghost"
            disabled={saving}
            onClick={onClose}
          >
            Cancel
          </button>
          <button
            type="button"
            className="button button--primary"
            disabled={loading || saving || !preview || staleDigest}
            data-testid="factory-handback-confirm"
            onClick={() => void handleConfirm()}
          >
            {saving ? "Handing back…" : head10 ? `Hand back for ${head10}` : "Hand back publication"}
          </button>
        </footer>
      </div>
    </div>
  );
}
