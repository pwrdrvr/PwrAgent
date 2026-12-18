import { useEffect, useId, useLayoutEffect, useRef, useState, type FocusEvent } from "react";
import type { ManagedEmbeddingAction, ManagedEmbeddingStatus } from "@pwragent/shared/managed-embeddings";
import { ProgressStrip, type ProgressStripStep } from "../../components/ProgressStrip";
import type { DesktopApi } from "../../lib/desktop-api";
import { formatDownloadMeter } from "../../lib/download-meter";
import { formatByteCount } from "../../lib/format-bytes";
import { SettingsField, SettingsSection } from "./SettingsLayout";

type Phase = ManagedEmbeddingStatus["phase"];

function busy(status: ManagedEmbeddingStatus | undefined) {
  return status?.phase === "starting" || status?.phase === "downloading"
    || status?.phase === "cancelling" || status?.phase === "activating";
}

const LINES = {
  checking: "Looking for verified files already on this Mac.",
  verifying: "Checking the files against their pinned hashes.",
  starting: "Starting the server on this Mac and sending it a test input.",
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

function chipFor(phase: Phase, selected: boolean): { label?: string; kind: "ok" | "err" | "muted" } {
  switch (phase) {
    case "ready": return { label: "Ready", kind: "ok" };
    case "failed": return { label: selected ? "Stopped" : "Setup failed", kind: "err" };
    case "downloading": return { label: "Setting up", kind: "muted" };
    case "starting": return { label: "Starting", kind: "muted" };
    case "activating": return { label: "Switching", kind: "muted" };
    case "cancelling": return { label: "Cancelling", kind: "muted" };
    default: return { label: selected ? "Stopped" : undefined, kind: "muted" };
  }
}

/**
 * Opt-in setup for the managed local embedding model: what it downloads and
 * what is in use now, explicit consent before any download, the shared
 * download strip while it runs, and Ready only once the owner's probe has
 * answered. The saved provider stays in use until then.
 */
export function ManagedEmbeddingsSettings({
  desktopApi, selected, inUseLabel, locked, lockedReason, onEnabled, onManual,
}: {
  desktopApi?: DesktopApi;
  selected: boolean;
  /** The saved provider's name, or undefined when embeddings are off. */
  inUseLabel: string | undefined;
  locked: boolean;
  /** Why the setup buttons are unavailable, printed while they are. */
  lockedReason?: string;
  onEnabled: () => void;
  onManual: () => void;
}) {
  const request = desktopApi?.managedEmbeddings;
  const [status, setStatus] = useState<ManagedEmbeddingStatus>();
  const [confirming, setConfirming] = useState(false);
  const [actionError, setActionError] = useState(false);
  const pending = useRef(false);
  const revision = useRef(0);
  const actionsRef = useRef<HTMLDivElement>(null);
  const lastFocused = useRef<HTMLElement | null>(null);
  const idBase = useId();
  const consentId = `${idBase}-consent`;
  const lockId = `${idBase}-lock`;
  const active = busy(status);

  useEffect(() => {
    if (!request) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function refresh() {
      const stamp = ++revision.current;
      let snapshot: ManagedEmbeddingStatus | null = null;
      try {
        snapshot = await request!("status");
        if (!cancelled && stamp === revision.current) setStatus(snapshot ?? undefined);
      } catch {
        if (!cancelled && stamp === revision.current) setStatus(undefined);
      }
      if (!cancelled && snapshot) timer = setTimeout(() => void refresh(), busy(snapshot) ? 350 : 3_000);
    }
    void refresh();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [request, active]);

  useEffect(() => {
    if (status?.phase === "ready" && status.selected && !selected) onEnabled();
  }, [onEnabled, selected, status?.phase, status?.selected]);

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

  const trackFocus = (event: FocusEvent<HTMLDivElement>) => {
    lastFocused.current = event.target;
  };
  const releaseFocus = (event: FocusEvent<HTMLDivElement>) => {
    const next = event.relatedTarget;
    if (next instanceof Node && !event.currentTarget.contains(next)) lastFocused.current = null;
  };

  async function act(action: ManagedEmbeddingAction) {
    if (!request || pending.current) return;
    pending.current = true;
    setActionError(false);
    const stamp = ++revision.current;
    try {
      const updated = await request(action);
      if (stamp === revision.current) setStatus(updated ?? undefined);
      // The consent stays up until the owner answers, so the setup row never
      // flashes back between the click and the first busy phase.
      if (updated) setConfirming(false);
      else setActionError(true);
    } catch {
      setActionError(true);
    } finally {
      pending.current = false;
    }
  }

  if (!status) return null;
  const total = status.model.bytes + status.runtime.bytes;
  const totalText = formatByteCount(total);
  const chip = chipFor(status.phase, status.selected);
  const stage = stageOf(status, total);
  const enabling = !status.selected || status.phase === "activating";
  const failedSelected = status.phase === "failed" && status.selected;
  const stoppedSelected = status.selected && (status.phase === "idle" || failedSelected);
  const lockDescribed = locked && lockedReason !== undefined;
  const lockProps = lockDescribed ? { "aria-describedby": lockId } : {};

  const inUse = status.selected
    ? status.phase === "ready"
      ? { value: "This model", sub: "Answered a test input on this Mac." }
      : {
          value: active ? "This model, starting" : "This model, stopped",
          sub: "Embedding requests fail until it runs again.",
        }
    : {
        value: inUseLabel ?? "Off",
        sub: active
          ? `${inUseLabel === undefined ? "Embeddings stay off" : "It stays in use"} until this model answers a test input.`
            + " Cancel or a failure leaves it as it is."
          : "Setup switches to this model only after it answers a test input on this Mac.",
      };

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
        ? formatDownloadMeter({ receivedBytes: status.downloadedBytes, totalBytes: total })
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
          : `${inUseLabel === undefined ? "Embeddings stay off" : `${inUseLabel} stays in use`} until this finishes.`
            + " Saving a change below cancels setup."}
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
          ? "Embedding requests fail until it runs again."
          : `${inUseLabel === undefined ? "Embeddings are still off" : `${inUseLabel} is still in use`}.`
            + " Files that passed their check are kept."}
      </p>
      <div className="settings-inline-actions">
        <button className="button button--primary" type="button" disabled={locked} {...lockProps}
          onClick={() => void act("enable")}>
          {failedSelected ? "Start local model" : "Try again"}
        </button>
        {failedSelected ? (
          <button className="button button--ghost" type="button" disabled={locked} {...lockProps} onClick={onManual}>
            Use a manual server
          </button>
        ) : null}
      </div>
    </ProgressStrip>
  ) : confirming ? (
    <ProgressStrip
      tone="notice"
      eyebrow={`Download ${totalText} and enable?`}
      line={"PwrAgent downloads both files once, checks them against pinned hashes, and starts a private server"
        + " on this Mac. It switches embeddings to this model only after the server answers a test input."
        + (inUseLabel === undefined ? " Embeddings stay off until then." : ` ${inUseLabel} stays in use until then.`)}
      lineId={consentId}
      reservedLines={[]}
      testId="managed-embeddings-consent"
    >
      <div className="settings-inline-actions">
        <button className="button button--primary" type="button" disabled={locked}
          aria-describedby={lockDescribed ? `${consentId} ${lockId}` : consentId}
          onClick={() => void act("enable")}>
          Download and enable
        </button>
        <button className="button button--ghost" type="button" onClick={() => setConfirming(false)}>Cancel</button>
      </div>
    </ProgressStrip>
  ) : null;

  const showLock = lockDescribed && !active;
  const idleActions = !active && !confirming && status.phase !== "failed";

  return (
    <SettingsSection
      title="Managed local model"
      sectionId="embeddings-managed-local"
      searchRequires="embeddings-managed"
      chip={chip.label}
      chipKind={chip.kind}
      description="PwrAgent downloads a pinned encoder and runs it on this Mac. Embedding text goes only to its private local server."
    >
      <div className="settings-fields">
        <SettingsField layout="value" label="Model download"
          sub={status.model.name + " · Up to " + status.model.context + " tokens per input"}
          control={<span>{formatByteCount(status.model.bytes)}</span>}
        />
        <SettingsField layout="value" label="Runtime download" sub={status.runtime.name + " for Apple Silicon"}
          control={<span>{formatByteCount(status.runtime.bytes)}</span>}
        />
        <SettingsField layout="value" label="Total download" sub="Checked against pinned hashes before it runs."
          control={<span>{totalText}</span>}
        />
        <SettingsField layout="value" label="In use now" sub={inUse.sub} control={<span>{inUse.value}</span>} />
      </div>
      <div
        aria-label="Local model setup"
        className="settings-managed-embeddings__actions"
        onBlur={releaseFocus}
        onFocus={trackFocus}
        ref={actionsRef}
        role="group"
        tabIndex={-1}
      >
        {strip || showLock || actionError ? (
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
        ) : null}
        {idleActions ? (
          <div className="settings-button-row">
            {stoppedSelected ? (
              <button className="button button--primary" type="button" disabled={locked} {...lockProps}
                onClick={() => void act("enable")}>
                Start local model
              </button>
            ) : !status.selected ? (
              <button className="button button--primary" type="button" disabled={locked} {...lockProps}
                onClick={() => setConfirming(true)}>
                Set up local embeddings
              </button>
            ) : null}
            {status.selected ? (
              <button className="button button--ghost" type="button" disabled={locked} {...lockProps} onClick={onManual}>
                Use a manual server
              </button>
            ) : null}
          </div>
        ) : null}
        {idleActions && status.selected ? (
          <p className="settings-field__help">
            {stoppedSelected
              ? `Starts the saved local model. It downloads only files that are missing, up to ${totalText}.`
              : "Switches the Provider below to Local with your own server address. Nothing changes until you save."
                + " The hosted providers are under Provider too."}
          </p>
        ) : null}
      </div>
    </SettingsSection>
  );
}
