import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type FocusEvent } from "react";
import type { ManagedEmbeddingAction, ManagedEmbeddingStatus } from "@pwragent/shared/managed-embeddings";
import { ProgressStrip, type ProgressStripStep } from "../../components/ProgressStrip";
import type { DesktopApi } from "../../lib/desktop-api";

export function formatDownloadSize(bytes: number): string {
  return `${(bytes / 1_000_000).toFixed(1)} MB`;
}

/** The one managed model the picker offers. */
export const MANAGED_EMBEDDING_LABEL = "BGE Small · On this device";

export function managedEmbeddingBusy(status: ManagedEmbeddingStatus | undefined): boolean {
  return status?.phase === "starting" || status?.phase === "downloading"
    || status?.phase === "cancelling" || status?.phase === "activating";
}

export function managedEmbeddingTotal(status: ManagedEmbeddingStatus): number {
  return status.model.bytes + status.runtime.bytes;
}

const LINES = {
  checking: "Looking for verified files already on this device.",
  verifying: "Checking the files against their pinned hashes.",
  starting: "Starting the server on this device and sending it a test input.",
  activating: "Saving the local model as your embeddings provider.",
  cancelling: "Stopping the download. Nothing changes.",
} as const;

const RESERVED_LINES = Object.values(LINES);

type Stage = "checking" | "downloading" | "verifying" | "starting" | "activating" | "cancelling";

/** The owner reports one `downloading` phase from the first file check to the
 *  last hash: no bytes yet is a check of files already here, every byte is
 *  the unpack and verify. */
function stageOf(status: ManagedEmbeddingStatus, total: number): Stage | undefined {
  if (status.phase === "downloading") {
    if (status.downloadedBytes <= 0) return "checking";
    return status.downloadedBytes >= total ? "verifying" : "downloading";
  }
  if (status.phase === "starting" || status.phase === "activating" || status.phase === "cancelling") {
    return status.phase;
  }
  return undefined;
}

const EYEBROW: Record<Stage, string> = {
  checking: "Checking files",
  downloading: "Downloading",
  verifying: "Verifying",
  starting: "Starting",
  activating: "Switching",
  cancelling: "Cancelling",
};

const STEP_LABELS = { download: "Download", verify: "Verify", start: "Start", enable: "Enable" } as const;

function stripSteps(stage: Stage, downloaded: boolean, enabling: boolean): ProgressStripStep[] {
  const at = stage === "checking" || stage === "downloading" ? 0
    : stage === "verifying" ? 1
      : stage === "starting" ? 2
        : stage === "activating" ? 3
          : downloaded ? 1 : 0;
  return (["download", "verify", "start", "enable"] as const)
    .filter((key) => key !== "enable" || enabling)
    .map((key, index) => ({
      key,
      label: STEP_LABELS[key],
      state: index < at ? "done" : index === at ? "now" : "todo",
    }));
}

export type ManagedEmbeddings = {
  /** The owner's status, or undefined where it runs no managed model. */
  status: ManagedEmbeddingStatus | undefined;
  /** True when the last enable or cancel got no answer. */
  actionError: boolean;
  act: (action: ManagedEmbeddingAction) => Promise<void>;
};

/**
 * The owner's managed model status: polled quickly while it works and slowly
 * otherwise. Reading status never starts anything; only `act("enable")`
 * downloads or starts the model.
 */
export function useManagedEmbeddings(request: DesktopApi["managedEmbeddings"] | undefined): ManagedEmbeddings {
  const [status, setStatus] = useState<ManagedEmbeddingStatus>();
  const [actionError, setActionError] = useState(false);
  const pending = useRef(false);
  const revision = useRef(0);
  const active = managedEmbeddingBusy(status);

  useEffect(() => {
    if (!request) return;
    let cancelled = false;
    let retryDelay = 1_000;
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function refresh() {
      const stamp = ++revision.current;
      let snapshot: ManagedEmbeddingStatus | null;
      try {
        snapshot = await request!("status");
        if (!cancelled && stamp === revision.current) setStatus(snapshot ?? undefined);
        retryDelay = 1_000;
      } catch {
        // Only a successful null response indicates an unsupported owner.
        // Keep the last known controls while the connection recovers.
        if (!cancelled) timer = setTimeout(() => void refresh(), retryDelay);
        retryDelay = Math.min(30_000, retryDelay * 2);
        return;
      }
      if (!cancelled && snapshot) timer = setTimeout(() => void refresh(), managedEmbeddingBusy(snapshot) ? 350 : 3_000);
    }
    void refresh();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [request, active]);

  const act = useCallback(async (action: ManagedEmbeddingAction) => {
    if (!request || pending.current) return;
    pending.current = true;
    setActionError(false);
    const stamp = ++revision.current;
    try {
      const updated = await request(action);
      if (stamp === revision.current) setStatus(updated ?? undefined);
      if (!updated) setActionError(true);
    } catch {
      setActionError(true);
    } finally {
      pending.current = false;
    }
  }, [request]);

  return { status, actionError, act };
}

/**
 * What choosing the managed model leads to, in the one place under the
 * Embedding model picker: the download consent, then progress with Cancel,
 * a failure with Try again, and afterwards Ready or Stopped with Start. The
 * saved provider stays in use until the owner's probe has answered.
 */
export function ManagedEmbeddingPanel({
  managed, inUseLabel, locked, lockedReason, onDismiss,
}: {
  managed: ManagedEmbeddings;
  /** The saved provider's name, or undefined when embeddings are off. */
  inUseLabel: string | undefined;
  locked: boolean;
  /** Why the actions are unavailable, printed while they are. */
  lockedReason?: string;
  /** Leaves the consent and returns the picker to the saved choice. */
  onDismiss: () => void;
}) {
  const { status, actionError, act } = managed;
  const actionsRef = useRef<HTMLDivElement>(null);
  const lastFocused = useRef<HTMLElement | null>(null);
  const idBase = useId();
  const consentId = `${idBase}-consent`;
  const keepsId = `${idBase}-keeps`;
  const lockId = `${idBase}-lock`;

  // Every phase swaps the buttons under the keyboard. When the focused button
  // leaves or is disabled and focus falls to the page, focus moves to the
  // next action this phase offers, or to the action group while there is
  // none, rather than to the top of the window.
  useLayoutEffect(() => {
    const container = actionsRef.current;
    const last = lastFocused.current;
    if (!container || !last) return;
    const focused = document.activeElement;
    const dropped = focused === null || focused === document.body;
    const gone = !last.isConnected || (last instanceof HTMLButtonElement && last.disabled);
    if (!(dropped && gone) && focused !== container) return;
    const next = container.querySelector<HTMLElement>(".button--primary:not(:disabled)")
      ?? container.querySelector<HTMLElement>("button:not(:disabled)");
    if (next) next.focus();
    else if (focused !== container) container.focus();
  });

  if (!status) return null;
  const trackFocus = (event: FocusEvent<HTMLDivElement>) => {
    lastFocused.current = event.target;
  };
  const releaseFocus = (event: FocusEvent<HTMLDivElement>) => {
    const next = event.relatedTarget;
    if (next instanceof Node && !event.currentTarget.contains(next)) lastFocused.current = null;
  };

  const total = managedEmbeddingTotal(status);
  const totalText = formatDownloadSize(total);
  const stage = stageOf(status, total);
  const enabling = !status.selected || status.phase === "activating";
  const failedSelected = status.phase === "failed" && status.selected;
  const lockDescribed = locked && lockedReason !== undefined;
  const lockProps = lockDescribed ? { "aria-describedby": lockId } : {};
  const keeps = inUseLabel === undefined ? "Embeddings stay off" : `${inUseLabel} stays in use`;
  const percent = stage === "downloading"
    ? Math.min(99, Math.floor((status.downloadedBytes / total) * 100))
    : undefined;

  const strip = stage ? (
    <ProgressStrip
      tone="busy"
      eyebrow={(
        <>
          {EYEBROW[stage]}
          {percent === undefined ? null : <span aria-hidden="true">{` · ${percent}%`}</span>}
        </>
      )}
      line={stage === "downloading"
        ? `${formatDownloadSize(status.downloadedBytes)} of ${totalText}`
        : LINES[stage]}
      lineIsMeter={stage === "downloading"}
      reservedLines={RESERVED_LINES}
      track={{ percent, label: percent === undefined ? EYEBROW[stage] : `Download ${percent}%` }}
      steps={stripSteps(stage, status.downloadedBytes >= total, enabling)}
      testId="managed-embeddings-progress"
    >
      <p className="progress-strip__message">
        {status.selected
          ? "Embedding requests fail until the server answers."
          : `${keeps} until this model answers a test input.`}
      </p>
      {status.phase === "downloading" || status.phase === "starting" ? (
        <div className="settings-inline-actions">
          <button className="button button--ghost" type="button" onClick={() => void act("cancel")}>
            Cancel
          </button>
        </div>
      ) : null}
    </ProgressStrip>
  ) : status.phase === "failed" ? (
    <ProgressStrip
      tone="error"
      eyebrow={failedSelected ? "Server stopped" : "Setup failed"}
      line={status.error ?? "Local embedding setup failed."}
      reservedLines={[]}
      testId="managed-embeddings-progress"
    >
      <p className="progress-strip__message">
        {failedSelected
          ? `Embedding requests fail until it runs again. Starting may download both files again, up to ${totalText}.`
          : `${inUseLabel === undefined ? "Embeddings are still off" : `${inUseLabel} is still in use`}.`
            + ` Retrying may download both files again, up to ${totalText}.`}
      </p>
      <div className="settings-inline-actions">
        <button className="button button--primary" type="button" disabled={locked} {...lockProps}
          onClick={() => void act("enable")}>
          {failedSelected ? "Start local model" : "Try again"}
        </button>
      </div>
    </ProgressStrip>
  ) : !status.selected ? (
    <ProgressStrip
      tone="notice"
      eyebrow={`Download ${totalText} and enable?`}
      line={`${formatDownloadSize(status.model.bytes)} model + ${formatDownloadSize(status.runtime.bytes)} runtime,`
        + " checked against pinned hashes, then run by a private server on this device. No API key or API charges."}
      lineId={consentId}
      reservedLines={[]}
      testId="managed-embeddings-consent"
    >
      <p className="progress-strip__message" id={keepsId}>
        {`${keeps} until this model answers a test input.`}
      </p>
      <div className="settings-inline-actions">
        <button className="button button--primary" type="button" disabled={locked}
          aria-describedby={[consentId, keepsId, lockDescribed ? lockId : undefined].filter(Boolean).join(" ")}
          onClick={() => void act("enable")}>
          Download and enable
        </button>
        <button className="button button--ghost" type="button" onClick={onDismiss}>Cancel</button>
      </div>
    </ProgressStrip>
  ) : status.phase === "ready" ? (
    <ProgressStrip
      tone="ok"
      eyebrow="Ready"
      line={`${status.model.name} answered a test input. Text goes only to its private server on this device.`}
      reservedLines={[]}
      testId="managed-embeddings-ready"
    />
  ) : (
    <ProgressStrip
      tone="notice"
      eyebrow="Stopped"
      line={`Embedding requests fail until it runs again. Starting may download both files again, up to ${totalText}.`}
      reservedLines={[]}
      testId="managed-embeddings-stopped"
    >
      <div className="settings-inline-actions">
        <button className="button button--primary" type="button" disabled={locked} {...lockProps}
          onClick={() => void act("enable")}>
          Start local model
        </button>
      </div>
    </ProgressStrip>
  );

  const showLock = lockDescribed && !stage && status.phase !== "ready";

  return (
    <div
      aria-label="Local model setup"
      className="settings-managed-embeddings__actions"
      onBlur={releaseFocus}
      onFocus={trackFocus}
      ref={actionsRef}
      role="group"
      tabIndex={-1}
    >
      <div className="settings-managed-embeddings__strip">
        {strip}
        {actionError ? (
          <p className="settings-row__error" role="alert">Local setup is unavailable. Try again.</p>
        ) : null}
        {showLock ? (
          <p className="settings-lock" id={lockId}>
            <span aria-hidden="true" className="settings-lock__mark">Locked</span>
            <span>{lockedReason}</span>
          </p>
        ) : null}
      </div>
    </div>
  );
}
