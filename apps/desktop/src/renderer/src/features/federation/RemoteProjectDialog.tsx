import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type RefObject } from "react";
import { createPortal } from "react-dom";
import { REMOTE_PROJECT_CLONE_CANCELLED_MESSAGE, type InvokeRemoteProject, type RegisteredRemoteProject, type RemoteProjectLocation, type RemoteProjectRequests } from "@pwragent/shared/contracts/remote-projects";
import { Select } from "../../components/Select";
import { ArrowUpIcon, CheckIcon, ChevronRightIcon, CloseIcon, FolderIcon } from "../../icons";
import { useModalDialog } from "../../lib/useModalDialog";
import "./remote-project-dialog.css";

type Mode = "clone" | "register";
type BrowseState =
  | { state: "loading" }
  | { state: "ready"; folders: string[]; truncated: boolean }
  | { state: "failed"; message: string };

function folderLabel(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;
}

function folderPath(root: string, segments: readonly string[]): string {
  return [root, ...segments].join(root.includes("\\") ? "\\" : "/");
}

function repositoryName(url: string): string {
  try { return folderLabel(new URL(url).pathname).replace(/\.git$/i, ""); }
  catch { return ""; }
}

function errorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : "The owning instance could not complete the request.";
  return message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, "");
}

export function RemoteProjectDialog({ instanceId, machine, invoke, returnFocus, onClose, onStartChat }: {
  instanceId: string;
  machine: string;
  invoke: InvokeRemoteProject;
  returnFocus?: RefObject<HTMLElement | null>;
  onClose: () => void;
  onStartChat: (project: RegisteredRemoteProject) => void;
}) {
  const id = useId();
  const [mode, setMode] = useState<Mode>("clone");
  const [roots, setRoots] = useState<string[]>();
  const [root, setRoot] = useState("");
  const [segments, setSegments] = useState<string[]>([]);
  const [selected, setSelected] = useState<string>();
  const [filter, setFilter] = useState("");
  const [browse, setBrowse] = useState<BrowseState>({ state: "loading" });
  const [url, setUrl] = useState("");
  const [branch, setBranch] = useState("");
  const [name, setName] = useState("");
  const [loadError, setLoadError] = useState<string>();
  const [submitError, setSubmitError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [added, setAdded] = useState<RegisteredRemoteProject>();
  const operation = useRef(false);
  const cloneReceipt = useRef<{ payload: string; id: string } | undefined>(undefined);
  const urlField = useRef<HTMLInputElement>(null);
  const cancelButton = useRef<HTMLButtonElement>(null);
  const outcome = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const typeahead = useRef({ at: 0, query: "" });
  const close = () => {
    if (!operation.current) onClose();
    else if (mode === "clone") cancelButton.current?.focus();
  };
  const dialog = useModalDialog({
    onClose: close,
    returnFocus,
    initialFocus: "dialog",
  });

  useEffect(() => {
    let current = true;
    void invoke(instanceId, { action: "listRoots" }).then((response) => {
      if (!current || response.action !== "listRoots") return;
      setRoots(response.roots);
      setRoot(response.roots[0] ?? "");
    }).catch((error: unknown) => { if (current) setLoadError(errorMessage(error)); });
    return () => { current = false; };
  }, [instanceId, invoke]);

  useEffect(() => {
    if (roots?.length) urlField.current?.focus();
  }, [roots]);

  useEffect(() => {
    if (loadError || submitError || added) outcome.current?.focus();
  }, [loadError, submitError, added]);

  useEffect(() => {
    if (mode !== "register" || !root) return;
    let current = true;
    const timer = window.setTimeout(() => {
      void invoke(instanceId, { action: "browse", location: { root, segments }, ...(filter ? { filter } : {}) })
        .then((result) => {
          if (current && result.action === "browse") setBrowse({ state: "ready", folders: result.folders, truncated: result.truncated });
        })
        .catch((error: unknown) => {
          if (current) setBrowse({ state: "failed", message: errorMessage(error) });
        });
    }, filter ? 150 : 0);
    return () => { current = false; window.clearTimeout(timer); };
  }, [filter, instanceId, invoke, mode, root, segments]);

  const rootOptions = useMemo(() => (roots ?? []).map((path) => ({
    value: path, label: folderLabel(path), description: path, leading: <FolderIcon size={14} />,
    group: `Allowed on ${machine}`,
  })), [machine, roots]);
  const folders = browse.state === "ready" ? browse.folders : [];
  const currentSelection = selected !== undefined && folders.includes(selected) ? selected : undefined;
  const location: RemoteProjectLocation = { root, segments: currentSelection ? [...segments, currentSelection] : segments };
  const currentName = folderLabel(folderPath(root, location.segments));
  const checkoutName = name.trim() || repositoryName(url.trim());
  const activeIndex = currentSelection === undefined ? -1 : folders.indexOf(currentSelection);
  const canSubmit = Boolean(root && !busy && (mode === "clone" || browse.state === "ready"));
  const failed = loadError !== undefined || (roots !== undefined && roots.length === 0);

  const changeLocation = (next: string[], select?: string) => {
    setBrowse({ state: "loading" });
    setSegments(next);
    setSelected(select);
    setFilter("");
    setSubmitError(undefined);
  };

  const changeMode = (next: Mode) => {
    if (busy || next === mode) return;
    setMode(next);
    setBrowse({ state: "loading" });
    setSubmitError(undefined);
  };

  const forgetCloneReceipt = (requestId: string) => {
    if (cloneReceipt.current?.id === requestId) cloneReceipt.current = undefined;
  };

  const submit = async () => {
    if (!canSubmit || operation.current || failed || added) return;
    if (mode === "clone" && !url.trim()) {
      setSubmitError("Enter a repository URL.");
      urlField.current?.focus();
      return;
    }
    operation.current = true;
    setBusy(true);
    setSubmitError(undefined);
    let request: RemoteProjectRequests["clone"] | RemoteProjectRequests["register"] | undefined;
    try {
      if (mode === "clone") {
        const fields = {
          root, url: url.trim(),
          ...(branch.trim() ? { branch: branch.trim() } : {}),
          ...(name.trim() ? { folderName: name.trim() } : {}),
        };
        const payload = JSON.stringify(fields);
        if (cloneReceipt.current?.payload !== payload) cloneReceipt.current = { payload, id: crypto.randomUUID() };
        request = { action: "clone", requestId: cloneReceipt.current.id, ...fields };
      } else {
        request = { action: "register", location };
      }
      const response = await invoke(instanceId, request);
      if (response.action === "clone" || response.action === "register") setAdded(response.project);
    } catch (error) {
      const message = errorMessage(error);
      if (request?.action === "clone" && message.endsWith(REMOTE_PROJECT_CLONE_CANCELLED_MESSAGE)) {
        forgetCloneReceipt(request.requestId);
      }
      setSubmitError(message);
    } finally {
      operation.current = false;
      setBusy(false);
      setCancelling(false);
    }
  };

  const moveSelection = (index: number) => {
    const next = Math.max(0, Math.min(index, folders.length - 1));
    setSelected(folders[next]);
    list.current?.querySelectorAll('[role="option"]')[next]?.scrollIntoView({ block: "nearest" });
  };

  const handleFolderKey = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.target !== event.currentTarget || event.metaKey || event.ctrlKey || event.altKey || busy) return;
    switch (event.key) {
      case "ArrowDown": moveSelection(activeIndex + 1); break;
      case "ArrowUp": moveSelection(activeIndex - 1); break;
      case "Home": moveSelection(0); break;
      case "End": moveSelection(folders.length - 1); break;
      case "ArrowRight":
      case "Enter":
        if (currentSelection) changeLocation([...segments, currentSelection]);
        break;
      case "Backspace":
      case "ArrowLeft":
        if (segments.length) changeLocation(segments.slice(0, -1), segments.at(-1));
        break;
      default: {
        if (event.key.length !== 1) return;
        const now = Date.now();
        const previous = now - typeahead.current.at < 700 ? typeahead.current.query : "";
        const query = previous + event.key.toLowerCase();
        typeahead.current = { at: now, query };
        const match = folders.findIndex((folder) => folder.toLowerCase().startsWith(query));
        if (match >= 0) moveSelection(match);
      }
    }
    event.preventDefault();
  };

  const rootSwitcher = (label: string) => (
    <Select aria-label={label} value={root} options={rootOptions} className="remote-project__root"
      valueTooltip disabled={busy} onChange={(next) => { setRoot(next); changeLocation([]); }} />
  );
  const ownerTitle = `Add a project on ${machine}`;
  const showUseFolder = mode === "clone" && submitError?.includes("already exists") && checkoutName;
  const cancel = async () => {
    const requestId = cloneReceipt.current?.id;
    if (!busy) { close(); return; }
    if (mode !== "clone" || !requestId || cancelling) return;
    setCancelling(true);
    try {
      const response = await invoke(instanceId, { action: "cancelClone", requestId });
      if (cloneReceipt.current?.id !== requestId) return;
      if (response.action === "cancelClone" && response.requested) forgetCloneReceipt(requestId);
      else setCancelling(false);
    } catch (error) {
      if (!operation.current || cloneReceipt.current?.id !== requestId) return;
      setCancelling(false);
      setSubmitError(errorMessage(error));
    }
  };
  return createPortal(
    <div className="workspace-handoff-modal remote-project-overlay">
      <div className="workspace-handoff-dialog remote-project" ref={dialog} role="dialog" tabIndex={-1}
        aria-modal="true" aria-labelledby={`${id}-title`} onKeyDown={(event) => {
          if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) { event.preventDefault(); void submit(); }
        }}>
        <header className="remote-project__header">
          <div>
            <div className="remote-project__owner">{machine}</div>
            <h2 id={`${id}-title`}>{ownerTitle}</h2>
            {!failed && !added ? <p>The project stays on {machine}. Threads you start in it run there.</p> : null}
          </div>
          <button className="button remote-project__close" type="button" aria-label="Close" aria-disabled={busy && mode !== "clone"} onClick={close}>
            <CloseIcon size={14} />
          </button>
        </header>
        <div className="remote-project__body">
          {added ? (
            <div ref={outcome} tabIndex={-1} role="status" className="remote-project__success">
              <strong><CheckIcon size={16} /> {added.directoryLabel} is a project on {machine}</strong>
              <code>{added.directoryPath}</code>
              {mode === "clone" ? <p>Repositories that use Git LFS keep their large files as pointers until fetched on {machine}.</p> : null}
            </div>
          ) : failed ? (
            <div ref={outcome} tabIndex={-1} role="alert" className="remote-project__error">
              <strong>{loadError ? `You can’t add projects on ${machine}` : "No project roots are available"}</strong>
              <p>{loadError ?? `Ask the owner of ${machine} to configure a project root.`}</p>
            </div>
          ) : roots === undefined ? (
            <p role="status">Loading allowed roots…</p>
          ) : (
            <>
              <div role="radiogroup" aria-label="Project source" className="remote-project__modes">
                {(["clone", "register"] as const).map((choice) => (
                  <label className="remote-project__mode" key={choice} data-selected={mode === choice}>
                    <input type="radio" name={`${id}-mode`} checked={mode === choice} disabled={busy && mode !== choice}
                      onChange={() => changeMode(choice)} />
                    {choice === "clone" ? <ArrowUpIcon className="remote-project__clone-icon" size={16} /> : <FolderIcon size={16} />}
                    <span><strong>{choice === "clone" ? "Clone repository" : "Existing folder"}</strong>
                      <small>{choice === "clone" ? "Clone a Git repository into an allowed folder" : `Pick a folder already on ${machine}`}</small>
                    </span>
                  </label>
                ))}
              </div>
              {mode === "clone" ? (
                <div className="remote-project__fields">
                  <label>Repository URL
                    <input ref={urlField} value={url} onChange={(event) => { setUrl(event.target.value); setSubmitError(undefined); }}
                      type="url" placeholder="https://git.example.com/team/repo.git" maxLength={2048}
                      readOnly={busy} aria-describedby={`${id}-url-hint`} />
                  </label>
                  <p id={`${id}-url-hint`}>Use an HTTPS URL. {machine} clones it with its own Git and credentials.</p>
                  <div className="remote-project__pair">
                    <label><span>Branch <small>Optional</small></span>
                      <input value={branch} onChange={(event) => setBranch(event.target.value)} maxLength={255}
                        placeholder="Default branch" readOnly={busy} />
                    </label>
                    <label><span>Folder name <small>Optional</small></span>
                      <input value={name} onChange={(event) => setName(event.target.value)} maxLength={255}
                        placeholder={repositoryName(url) || "Repository name"} readOnly={busy} />
                    </label>
                  </div>
                  <div className="remote-project__destination">
                    <span className="remote-project__label">Clone into</span>
                    <div className="remote-project__destination-row">
                      {rootSwitcher("Clone into")}
                      <span aria-live="polite">{checkoutName ? <>Creates <code>{folderPath(root, [checkoutName])}</code></> : <code>{root}</code>}</span>
                    </div>
                  </div>
                </div>
              ) : (
                <div className="remote-project__browser">
                  <div className="remote-project__label">Folder on {machine}</div>
                  <div className="remote-project__folder-panel">
                    <nav className="remote-project__crumbs" aria-label="Folder path">
                      {rootSwitcher("Allowed project root")}
                      {segments.length === 0 ? <code aria-current="location">{root}</code> : (
                        <button type="button" className="remote-project__text-button" disabled={busy}
                          aria-label={`Back to ${folderLabel(root)}`} title={root} onClick={() => {
                            list.current?.focus();
                            changeLocation([], segments[0]);
                          }}>{folderLabel(root)}</button>
                      )}
                      {segments.map((segment, index) => (
                        <span key={index} className="remote-project__crumb">
                          <ChevronRightIcon size={12} />
                          {index === segments.length - 1 ? <code aria-current="location">{segment}</code> : (
                            <button type="button" className="remote-project__text-button" disabled={busy}
                              onClick={() => changeLocation(segments.slice(0, index + 1), segments[index + 1])}>{segment}</button>
                          )}
                        </span>
                      ))}
                    </nav>
                    <input className="remote-project__filter" value={filter} maxLength={255}
                      placeholder={`Filter folders in ${segments.at(-1) ?? folderLabel(root)}`}
                      aria-label="Filter folders" readOnly={busy}
                      onChange={(event) => { setFilter(event.target.value); setBrowse({ state: "loading" }); setSelected(undefined); }}
                      onKeyDown={(event) => { if (event.key === "ArrowDown") { event.preventDefault(); list.current?.focus(); } }} />
                    <div className="remote-project__folders" role={folders.length ? "listbox" : "group"} tabIndex={0} ref={list}
                      aria-label={folders.length ? "Folders" : "Folder browser"} aria-busy={browse.state === "loading"}
                      aria-activedescendant={activeIndex >= 0 ? `${id}-folder-${activeIndex}` : undefined}
                      onKeyDown={handleFolderKey} onFocus={() => { if (activeIndex < 0 && filter && folders.length) moveSelection(0); }}>
                      {folders.map((folder, index) => (
                        <div key={folder} id={`${id}-folder-${index}`} role="option" aria-selected={folder === currentSelection}
                          onClick={() => { if (!busy) { list.current?.focus(); setSelected(folder); } }}
                          onDoubleClick={() => { if (!busy) changeLocation([...segments, folder]); }}>
                          <FolderIcon size={15} /><span>{folder}</span><ChevronRightIcon size={13} />
                        </div>
                      ))}
                      {browse.state === "failed" ? (
                        <div className="remote-project__folder-state" role="alert">
                          <strong>{machine} can’t read {segments.at(-1) ?? folderLabel(root)}</strong>
                          <p>{browse.message}</p>
                          {segments.length ? <button className="button" type="button" onClick={() => {
                            list.current?.focus();
                            changeLocation(segments.slice(0, -1), segments.at(-1));
                          }}>Go back</button> : null}
                        </div>
                      ) : null}
                      {browse.state === "loading" ? <p className="remote-project__folder-state" role="status">Loading folders on {machine}…</p>
                        : browse.state === "ready" && folders.length === 0 ? <p className="remote-project__folder-state" role="status">{filter ? "No matching folders in this listing." : "This folder has no subfolders."}</p> : null}
                    </div>
                    {browse.state === "ready" && browse.truncated ? (
                      <div className="remote-project__folder-state">
                        <p>This listing is limited. Filter the results or open a folder by its exact name.</p>
                        {filter ? <button type="button" className="remote-project__text-button" disabled={busy} onClick={() => {
                          list.current?.focus();
                          changeLocation([...segments, filter]);
                        }}>Open folder named {filter}</button> : null}
                      </div>
                    ) : null}
                  </div>
                </div>
              )}
              {busy ? <div className="remote-project__progress" role="status">
                {mode === "clone" ? `Cloning on ${machine}…` : `Adding the folder on ${machine}…`}
                <progress aria-label={mode === "clone" ? "Cloning repository" : "Adding project"} />
              </div> : null}
              {submitError ? <div ref={outcome} tabIndex={-1} role="alert" className="remote-project__error">
                <strong>{submitError}</strong>
                {showUseFolder ? <button type="button" className="remote-project__text-button" onClick={() => {
                  changeMode("register"); changeLocation([checkoutName]);
                }}>Add the existing folder</button> : null}
              </div> : null}
            </>
          )}
        </div>
        <footer className="remote-project__footer">
          {!failed && !added && mode === "register" && root ? (
            <div className="remote-project__selection"><span>Project folder</span><code>{folderPath(root, location.segments)}</code></div>
          ) : null}
          <div className="remote-project__actions">
            <button className="button" type="button" ref={cancelButton} aria-disabled={cancelling || (busy && mode !== "clone")}
              onClick={() => { void cancel(); }}>{added ? "Done" : failed ? "Close"
                : cancelling ? "Cancelling…" : busy && mode === "clone" ? "Cancel clone" : "Cancel"}</button>
            {added ? <button className="button button--primary" type="button" onClick={() => onStartChat(added)}>Start chat in {added.directoryLabel}</button>
              : !failed ? <button className="button button--primary" type="button" aria-disabled={!canSubmit}
                onClick={() => { void submit(); }}>{busy ? (mode === "clone" ? "Cloning…" : "Adding…")
                  : mode === "clone" ? "Clone and add project" : `Add ${currentName || "folder"}`}</button> : null}
          </div>
        </footer>
      </div>
    </div>,
    document.body,
  );
}
