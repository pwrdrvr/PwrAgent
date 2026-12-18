import {
  useEffect,
  useId,
  useRef,
  useState,
  type KeyboardEvent,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import type {
  MoveProjectPreflightRequest,
  MoveProjectPreflightResponse,
  MoveProjectRequest,
  MoveProjectResponse,
  NavigationDirectoryGitStatus,
} from "@pwragent/shared/contracts/navigation";
import { AlertCircleIcon, CheckIcon, FolderIcon } from "../../icons";
import { expandTildePath, tildifyPath } from "../../lib/tildify-path";
import { useModalDialog } from "../../lib/useModalDialog";

/** The project being moved: a Directories row, a composer reference, or a card's. */
export type MoveProjectTarget = {
  key: string;
  label: string;
  path?: string;
  repositoryKey?: string;
  gitStatus?: Pick<NavigationDirectoryGitStatus, "directoryMissing" | "originRepository">;
};

export type MoveProjectMode = MoveProjectRequest["mode"];

/** How long typing in the destination rests before it is checked again. */
export const MOVE_PROJECT_PREFLIGHT_DEBOUNCE_MS = 250;

type Props = {
  target: MoveProjectTarget & { path: string };
  preflight: (request: MoveProjectPreflightRequest) => Promise<MoveProjectPreflightResponse>;
  move: (request: MoveProjectRequest) => Promise<MoveProjectResponse>;
  /** The folder picker; absent where none can open (a remote window). */
  pickFolder?: () => Promise<string | undefined>;
  returnFocus?: RefObject<HTMLElement | null>;
  onClose: () => void;
  /** The move or relink finished; the dialog stays open on its receipt. */
  onMoved?: (response: MoveProjectResponse) => void;
};

/** A missing checkout can only be relinked; one still on disk is usually moved. */
export function defaultMoveProjectMode(sourceExists: boolean): MoveProjectMode {
  return sourceExists ? "move" : "relink";
}

/** A typed destination the owner can take: absolute, or under `~`. */
export function isUsableDestination(value: string): boolean {
  const trimmed = value.trim();
  return trimmed.startsWith("/")
    || trimmed === "~"
    || trimmed.startsWith("~/")
    || trimmed.startsWith("~\\")
    || /^[A-Za-z]:[\\/]/.test(trimmed)
    || trimmed.startsWith("\\\\");
}

function basename(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, "");
  return trimmed.slice(Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\")) + 1) || trimmed;
}

function joinChild(parent: string, child: string): string {
  const separator = /^[A-Za-z]:\\|^\\\\/.test(parent) ? "\\" : "/";
  return `${parent.replace(/[\\/]+$/, "")}${separator}${child}`;
}

function count(value: number, one: string, many: string): string {
  return value === 1 ? one : many;
}

type ImpactRow = { count: number; text: string };

function impactRows(preflight: MoveProjectPreflightResponse): ImpactRow[] {
  const active = preflight.activeMainCheckoutThreadCount;
  const worktrees = preflight.linkedWorktreePaths.length;
  const settled = preflight.settledThreadCount;
  const snapshots = preflight.archivedOrHibernatedSnapshotCount;
  return [
    {
      count: active,
      text: count(active, "thread in the main checkout follows the project", "threads in the main checkout follow the project"),
    },
    { count: worktrees, text: count(worktrees, "linked worktree is repaired", "linked worktrees are repaired") },
    {
      count: settled,
      text: count(settled, "settled thread follows through a redirect", "settled threads follow through a redirect"),
    },
    {
      count: snapshots,
      text: count(snapshots, "archived or hibernated snapshot is updated", "archived or hibernated snapshots are updated"),
    },
  ];
}

function resultLines(result: MoveProjectResponse): string[] {
  const lines: string[] = [];
  const moved = result.movedMainCheckoutThreads;
  if (moved > 0) lines.push(`${moved} ${count(moved, "thread follows", "threads follow")} the project`);
  const repaired = result.repairedWorktreePaths.length;
  if (repaired > 0) lines.push(`${repaired} ${count(repaired, "worktree", "worktrees")} repaired`);
  if (result.updatedSnapshots > 0) {
    lines.push(`${result.updatedSnapshots} ${count(result.updatedSnapshots, "snapshot", "snapshots")} updated`);
  }
  for (const skipped of result.skippedThreads) {
    lines.push(`Skipped ${skipped.title ? `“${skipped.title}”` : "a thread"}: ${skipped.reason}`);
  }
  lines.push(...result.warnings);
  return lines;
}

/**
 * Move or Relink Project. Move takes a checkout that is still on disk to a
 * new path and repairs its worktrees; Relink points a project whose folder
 * already moved (or vanished) at the folder that has it now. Every change of
 * mode or destination asks the owner again what the change would touch and
 * what blocks it, and the primary action stays off until that answer is in
 * and clear.
 */
export function MoveProjectDialog(props: Props) {
  const titleId = useId();
  const hintId = useId();
  const destinationId = useId();
  const destinationHintId = useId();
  const suggestedId = useId();
  const impactId = useId();
  const sourcePath = props.target.path;
  const knownMissing = props.target.gitStatus?.directoryMissing === true;
  const [mode, setMode] = useState<MoveProjectMode>(defaultMoveProjectMode(!knownMissing));
  // Until the operator picks a mode, the first preflight may correct the
  // default: a folder the status poll has not yet seen vanish is relinked.
  const modeChosenRef = useRef(false);
  const [destination, setDestination] = useState("");
  const [checked, setChecked] = useState<{
    key: string;
    response?: MoveProjectPreflightResponse;
    error?: string;
  }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [result, setResult] = useState<MoveProjectResponse>();
  const inputRef = useRef<HTMLInputElement>(null);
  const doneRef = useRef<HTMLButtonElement>(null);
  const dialogRef = useModalDialog<HTMLElement>({
    onClose: () => {
      if (!busy) props.onClose();
    },
    returnFocus: props.returnFocus,
    initialFocus: inputRef,
  });

  const trimmed = destination.trim();
  const usable = isUsableDestination(trimmed);
  const targetPath = usable ? expandTildePath(trimmed) : undefined;
  const requestKey = `${mode}\u0000${targetPath ?? ""}`;
  const preflightRef = useRef(props.preflight);
  preflightRef.current = props.preflight;
  // The dialog's first check runs at once; later ones wait for typing to rest.
  const checkedOnceRef = useRef(false);

  useEffect(() => {
    if (result) return;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void preflightRef.current({
        sourcePath,
        mode,
        ...(targetPath ? { targetPath } : {}),
      }).then(
        (response) => {
          if (cancelled) return;
          setChecked({ key: requestKey, response });
          if (!modeChosenRef.current && !targetPath) {
            const preferred = defaultMoveProjectMode(response.sourceExists);
            if (preferred !== mode) {
              modeChosenRef.current = true;
              setMode(preferred);
            }
          }
        },
        (failure: unknown) => {
          if (cancelled) return;
          setChecked({ key: requestKey, error: failure instanceof Error ? failure.message : String(failure) });
        },
      );
    }, checkedOnceRef.current ? MOVE_PROJECT_PREFLIGHT_DEBOUNCE_MS : 0);
    checkedOnceRef.current = true;
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [mode, requestKey, result, sourcePath, targetPath]);

  useEffect(() => {
    if (result) doneRef.current?.focus();
  }, [result]);

  const current = checked?.key === requestKey ? checked : undefined;
  // The latest answer, even one for the previous input, keeps the impact
  // list in place while the new one is on its way.
  const preflight = checked?.response;
  const blockers = current?.response?.blockers ?? [];
  const canSubmit = Boolean(
    targetPath && current?.response?.canProceed && !busy && !result,
  );
  const sourceExists = preflight?.sourceExists ?? !knownMissing;
  const repositoryKey = preflight?.repositoryKey
    ?? props.target.gitStatus?.originRepository
    ?? props.target.repositoryKey;
  const suggestions = preflight?.suggestedTargets ?? [];

  const chooseMode = (next: MoveProjectMode) => {
    modeChosenRef.current = true;
    setMode(next);
    setError(undefined);
  };
  const onModeKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key)) return;
    event.preventDefault();
    const next = mode === "move" ? "relink" : "move";
    chooseMode(next);
    event.currentTarget.querySelector<HTMLElement>(`[data-mode="${next}"]`)?.focus();
  };

  const submit = async () => {
    if (!targetPath || !canSubmit) return;
    setBusy(true);
    setError(undefined);
    try {
      const response = await props.move({ sourcePath, targetPath, mode });
      setResult(response);
      props.onMoved?.(response);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setBusy(false);
    }
  };

  const pickFolder = props.pickFolder;
  const choose = pickFolder
    ? async () => {
      setError(undefined);
      try {
        const picked = await pickFolder();
        if (!picked) return;
        // Move takes the project into the chosen folder; Relink points at it.
        setDestination(tildifyPath(mode === "move" ? joinChild(picked, basename(sourcePath)) : picked));
        inputRef.current?.focus();
      } catch (failure) {
        setError(failure instanceof Error ? failure.message : String(failure));
      }
    }
    : undefined;

  return createPortal(
    <div className="rename-thread-backdrop" role="presentation">
      <section
        ref={dialogRef}
        aria-busy={busy || undefined}
        aria-describedby={hintId}
        aria-labelledby={titleId}
        aria-modal="true"
        className="rename-thread-dialog move-project-dialog"
        role="dialog"
        tabIndex={-1}
      >
        <header className="move-project-dialog__header">
          <h2 id={titleId}>{sourceExists ? "Move Project" : "Locate Project"}</h2>
          {repositoryKey ? (
            <p className="move-project-dialog__identity">{repositoryKey}</p>
          ) : null}
        </header>
        <div
          id={hintId}
          className="move-project-dialog__source"
          data-missing={sourceExists ? undefined : ""}
        >
          {sourceExists
            ? <FolderIcon size={16} aria-hidden="true" />
            : <AlertCircleIcon size={16} aria-hidden="true" />}
          <span className="move-project-dialog__source-path">
            {props.target.label}: {tildifyPath(sourcePath)}
          </span>
          <span className="move-project-dialog__source-state">
            {sourceExists ? "On disk" : "Not found"}
          </span>
        </div>
        {result ? (
          <div className="move-project-dialog__result" role="status">
            <span className="move-project-dialog__result-title">
              <CheckIcon size={14} aria-hidden="true" />
              {result.mode === "move" ? "Moved" : "Updated"} to {tildifyPath(result.targetPath)}
            </span>
            {resultLines(result).length > 0 ? (
              <ul>
                {resultLines(result).map((line) => <li key={line}>{line}</li>)}
              </ul>
            ) : null}
          </div>
        ) : (
          <>
            <div
              aria-label="Project location mode"
              className="move-project-dialog__modes workspace-handoff-dialog__strategy-list"
              role="radiogroup"
              onKeyDown={onModeKeyDown}
            >
              <button
                aria-checked={mode === "move"}
                className="workspace-handoff-dialog__strategy"
                data-mode="move"
                disabled={busy}
                role="radio"
                tabIndex={mode === "move" ? 0 : -1}
                type="button"
                onClick={() => chooseMode("move")}
              >
                <span className="workspace-handoff-dialog__strategy-title">Move folder</span>
                <span>Move files on disk to a new path and repair worktrees.</span>
              </button>
              <button
                aria-checked={mode === "relink"}
                className="workspace-handoff-dialog__strategy"
                data-mode="relink"
                disabled={busy}
                role="radio"
                tabIndex={mode === "relink" ? 0 : -1}
                type="button"
                onClick={() => chooseMode("relink")}
              >
                <span className="workspace-handoff-dialog__strategy-title">Already moved</span>
                <span>Leave files where they are and point this project at an existing folder.</span>
              </button>
            </div>
            <fieldset className="move-project-dialog__body" disabled={busy}>
              <div className="move-project-dialog__field">
                <label className="move-project-dialog__field-label" htmlFor={destinationId}>
                  {mode === "move" ? "New location" : "Existing folder"}
                </label>
                <div className="move-project-dialog__destination">
                  <input
                    ref={inputRef}
                    aria-describedby={destinationHintId}
                    autoComplete="off"
                    className="workspace-handoff-dialog__text-input"
                    id={destinationId}
                    placeholder={mode === "move" ? `~/code/${basename(sourcePath)}` : "~/path/to/checkout"}
                    spellCheck={false}
                    type="text"
                    value={destination}
                    onChange={(event) => {
                      setDestination(event.target.value);
                      setError(undefined);
                    }}
                    onKeyDown={(event) => {
                      if (event.key === "Enter" && canSubmit) {
                        event.preventDefault();
                        void submit();
                      }
                    }}
                  />
                  {choose ? (
                    <button
                      className="button button--secondary move-project-dialog__choose"
                      type="button"
                      onClick={() => void choose()}
                    >
                      Choose Folder…
                    </button>
                  ) : null}
                </div>
                <p id={destinationHintId} className="move-project-dialog__checking">
                  {trimmed && !usable
                    ? "Enter a full path, starting with / or ~."
                    : mode === "move"
                      ? "The folder moves to this path. Choose Folder… places it inside the folder you pick."
                      : "Pick the existing folder on disk that holds this project now."}
                </p>
              </div>
              {suggestions.length > 0 ? (
                <section className="move-project-dialog__field" aria-labelledby={suggestedId}>
                  <h3 id={suggestedId} className="move-project-dialog__section-title">Suggested</h3>
                  <ul className="move-project-dialog__suggestions">
                    {suggestions.map((suggestion) => {
                      const shown = tildifyPath(suggestion.path);
                      const sameRemote = Boolean(
                        repositoryKey
                        && suggestion.repositoryKey?.toLowerCase() === repositoryKey.toLowerCase(),
                      );
                      return (
                        <li key={suggestion.path}>
                          <button
                            aria-label={`Use ${shown}`}
                            aria-pressed={targetPath === suggestion.path}
                            className="move-project-dialog__suggestion"
                            type="button"
                            onClick={() => {
                              // A suggestion is a checkout already on disk:
                              // only a relink can point at it.
                              chooseMode("relink");
                              setDestination(shown);
                            }}
                          >
                            <FolderIcon size={16} aria-hidden="true" />
                            <span className="move-project-dialog__suggestion-path">{shown}</span>
                            <span className="move-project-dialog__suggestion-repo">
                              {sameRemote ? "Same remote" : "Same name"}
                            </span>
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                </section>
              ) : null}
              {preflight ? (
                <section className="move-project-dialog__field" aria-labelledby={impactId}>
                  <h3 id={impactId} className="move-project-dialog__section-title">What changes</h3>
                  <ul className="move-project-dialog__impact">
                    {impactRows(preflight).map((row) => (
                      <li key={row.text} data-zero={row.count === 0 ? "" : undefined}>
                        <span className="move-project-dialog__impact-count">{row.count}</span>
                        <span>{row.text}</span>
                      </li>
                    ))}
                  </ul>
                </section>
              ) : (
                <p className="move-project-dialog__checking" role="status">Checking the project…</p>
              )}
              <div aria-live="polite">
                {blockers.length > 0 ? (
                  <ul className="move-project-dialog__blockers" aria-label="Blocked">
                    {blockers.map((blocker) => (
                      <li key={`${blocker.code}:${blocker.threadId ?? ""}`}>
                        <AlertCircleIcon size={14} aria-hidden="true" />
                        <span>{blocker.message}</span>
                      </li>
                    ))}
                  </ul>
                ) : null}
              </div>
            </fieldset>
          </>
        )}
        {error || current?.error ? (
          <p className="rename-thread-dialog__error" role="alert">{error ?? current?.error}</p>
        ) : null}
        <div className="rename-thread-dialog__actions">
          {result ? (
            <button ref={doneRef} className="button button--primary" type="button" onClick={props.onClose}>
              Done
            </button>
          ) : (
            <>
              <button className="button button--secondary" type="button" disabled={busy} onClick={props.onClose}>
                Cancel
              </button>
              <button
                className="button button--primary"
                type="button"
                disabled={!canSubmit}
                onClick={() => void submit()}
              >
                {busy
                  ? mode === "move" ? "Moving…" : "Updating…"
                  : mode === "move" ? "Move Project" : "Update Location"}
              </button>
            </>
          )}
        </div>
      </section>
    </div>,
    document.body,
  );
}
