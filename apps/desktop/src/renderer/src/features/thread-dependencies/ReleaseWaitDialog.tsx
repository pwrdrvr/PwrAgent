import { useRef, useState } from "react";
import type { FederationTarget } from "@pwragent/shared/contracts/federation";
import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import type { DesktopApi } from "../../lib/desktop-api";
import { ipcErrorMessage } from "../../lib/open-path-failure";
import { useModalDialog } from "../../lib/useModalDialog";

/** One held prerequisite to release, on the machine that keeps its wait. */
export type ReleasableWait = {
  dependencyId: string;
  conditionIndex: number;
  backend: AppServerBackendKind;
  threadId: string;
  owner?: FederationTarget;
  /** The waiting thread's title. */
  title: string;
};

/**
 * Confirms resuming threads that wait on something the operator was asked
 * for, without doing it. It answers no request, so it is never the way to
 * act on one: focus starts on Cancel, and the text says what is skipped.
 */
export function ReleaseWaitDialog(props: {
  api: Pick<DesktopApi, "manageThreadDependencies">;
  /** What the waits are for, by name. */
  prerequisite: string;
  waits: readonly ReleasableWait[];
  onClose: () => void;
  onReleased: () => void;
}) {
  const cancelRef = useRef<HTMLButtonElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  // The waits asked about when the dialog opened. One that joins or ends
  // behind it is not released, or refused, without the operator seeing it.
  const [waits] = useState(props.waits);
  const [released, setReleased] = useState<ReadonlySet<string>>(() => new Set());
  // Releases already sent cannot be cancelled, and a refused one must be read.
  const close = (): void => {
    if (!busy) props.onClose();
  };
  const dialogRef = useModalDialog({ onClose: close, initialFocus: cancelRef });
  const several = waits.length > 1;
  const release = async (): Promise<void> => {
    setBusy(true);
    setError(undefined);
    const done = new Set(released);
    const errors: string[] = [];
    for (const wait of waits) {
      const key = `${wait.dependencyId}:${wait.conditionIndex}`;
      if (done.has(key)) continue;
      try {
        await props.api.manageThreadDependencies!({
          action: "mark_done", backend: wait.backend, threadId: wait.threadId,
          ...(wait.owner?.scope === "remote" ? { federationTarget: wait.owner } : {}),
          dependencyId: wait.dependencyId, conditionIndex: wait.conditionIndex,
          note: `Released by the operator before ${props.prerequisite} was done. Check what it left open.`.slice(0, 2000),
          brief: true,
        });
        done.add(key);
      } catch (reason) {
        errors.push(several ? `${wait.title}: ${ipcErrorMessage(reason)}` : ipcErrorMessage(reason));
      }
    }
    setReleased(done);
    setBusy(false);
    props.onReleased();
    if (errors.length) setError(errors.join("\n"));
    else props.onClose();
  };
  return (
    <div
      className="pr-detach-warning-modal"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) close();
      }}
    >
      <div
        ref={dialogRef}
        aria-labelledby="release-wait-title"
        aria-modal="true"
        className="pr-detach-warning-dialog release-wait-dialog"
        role="dialog"
      >
        <h2 id="release-wait-title">{several ? `Release ${waits.length} waits?` : "Release this wait?"}</h2>
        {several ? (
          <>
            <p>These threads stop waiting for {props.prerequisite}:</p>
            <ul className="pr-detach-warning-dialog__list release-wait-dialog__list">
              {waits.map((wait) => <li key={`${wait.dependencyId}:${wait.conditionIndex}`}>{wait.title}</li>)}
            </ul>
          </>
        ) : (
          <p>{waits[0]?.title} stops waiting for {props.prerequisite}.</p>
        )}
        <p className={several ? undefined : "release-wait-dialog__effect--spaced"}>This marks {props.prerequisite} done. It does not do what {props.prerequisite} asked you for.</p>
        {error ? <p className="release-wait-dialog__error" role="alert">{error}</p> : null}
        <div className="pr-detach-warning-dialog__actions">
          <button ref={cancelRef} type="button" aria-disabled={busy} onClick={close}>Cancel</button>
          <button type="button" aria-disabled={busy} onClick={() => { if (!busy) void release(); }}>
            {busy ? "Releasing…" : several ? `Release ${waits.length} waits` : "Release wait"}
          </button>
        </div>
      </div>
    </div>
  );
}
