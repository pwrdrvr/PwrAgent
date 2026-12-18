import { useEffect, useRef, useState } from "react";
import type { ManagedEmbeddingAction, ManagedEmbeddingStatus } from "@pwragent/shared/managed-embeddings";
import type { DesktopApi } from "../../lib/desktop-api";
import { SettingsField, SettingsSection } from "./SettingsLayout";

const MEGABYTE = 1_000_000;

function megabytes(bytes: number) {
  return (bytes / MEGABYTE).toFixed(1) + " MB";
}

function busy(status: ManagedEmbeddingStatus | undefined) {
  return status?.phase === "starting" || status?.phase === "downloading"
    || status?.phase === "cancelling" || status?.phase === "activating";
}

export function ManagedEmbeddingsSettings({
  desktopApi, selected, locked, onEnabled, onManual,
}: {
  desktopApi?: DesktopApi;
  selected: boolean;
  locked: boolean;
  onEnabled: () => void;
  onManual: () => void;
}) {
  const request = desktopApi?.managedEmbeddings;
  const [status, setStatus] = useState<ManagedEmbeddingStatus>();
  const [confirming, setConfirming] = useState(false);
  const [pending, setPending] = useState(false);
  const [actionError, setActionError] = useState(false);
  const revision = useRef(0);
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

  async function act(action: ManagedEmbeddingAction) {
    if (!request) return;
    setConfirming(false);
    setActionError(false);
    setPending(true);
    const stamp = ++revision.current;
    try {
      const updated = await request(action);
      if (stamp === revision.current) setStatus(updated ?? undefined);
      if (!updated) setActionError(true);
    } catch {
      setActionError(true);
    } finally {
      setPending(false);
    }
  }

  if (!status) return null;
  const total = status.model.bytes + status.runtime.bytes;
  const label = status.phase === "ready" ? "Ready"
    : status.phase === "failed" ? "Setup failed"
      : status.phase === "downloading" ? "Downloading"
        : status.phase === "starting" ? "Starting"
          : status.phase === "activating" ? "Enabling"
            : status.phase === "cancelling" ? "Cancelling" : undefined;

  return (
    <SettingsSection
      title="Managed local model"
      sectionId="embeddings-managed-local"
      chip={label}
      chipKind={status.phase === "ready" ? "ok" : status.phase === "failed" ? "err" : "muted"}
      description="PwrAgent runs this encoder on this Mac. It sends embedding text to its private local server."
    >
      <div className="settings-fields">
        <SettingsField layout="value" label="Model download"
          sub={status.model.name + " · Up to " + status.model.context + " tokens per input"}
          control={<span>{megabytes(status.model.bytes)}</span>}
        />
        <SettingsField layout="value" label="Runtime download" sub={status.runtime.name + " for Apple Silicon"}
          control={<span>{megabytes(status.runtime.bytes)}</span>}
        />
        {status.phase === "downloading" ? (
          <div className="settings-fields" role="status">
            <progress aria-label="Local embedding download" max={total} value={status.downloadedBytes} />
            <span>{megabytes(status.downloadedBytes)} of {megabytes(total)}</span>
          </div>
        ) : active ? <p role="status">{label}…</p> : null}
        {status.error || actionError ? (
          <p className="settings-row__error" role="alert">{status.error ?? "Local setup is unavailable. Try again."}</p>
        ) : null}
      </div>
      <div className="settings-button-row">
        {active ? (
          <button className="button button--ghost" type="button"
            disabled={pending || status.phase === "cancelling" || status.phase === "activating"} onClick={() => void act("cancel")}>
            Cancel
          </button>
        ) : confirming ? (
          <>
            <button className="button button--primary" type="button" disabled={pending || locked}
              onClick={() => void act("enable")}>
              Download and enable
            </button>
            <button className="button button--ghost" type="button" onClick={() => setConfirming(false)}>Cancel</button>
          </>
        ) : status.phase !== "ready" ? (
          <button className="button button--primary" type="button" disabled={pending || locked}
            onClick={() => setConfirming(true)}>
            {status.phase === "failed" ? "Retry setup" : "Set up local embeddings"}
          </button>
        ) : null}
        {selected && !active ? (
          <button className="button button--ghost" type="button" disabled={locked} onClick={onManual}>
            Use a manual server
          </button>
        ) : null}
      </div>
      {confirming ? <p role="status">Downloads up to {megabytes(total)}. When the model is ready, it becomes the active provider.</p> : null}
    </SettingsSection>
  );
}
