import { Select } from "../../../components/Select";
import { SegmentedControl } from "../../settings/SettingsLayout";
import { useCallback, useEffect, useId, useState } from "react";
import {
  AGENT_MEMORY_INDEX_BYTES,
  AGENT_MEMORY_NOTE_BYTES,
  AGENT_MEMORY_NOTE_ID_PATTERN,
  type AgentMemoryArgs,
  type AgentMemoryResult,
} from "@pwragent/shared/contracts/agent-memory";

type MemoryDocument = Extract<AgentMemoryResult, { revision: string }>;
type MemoryPlan = NonNullable<MemoryDocument["plan"]>;
type MemoryPreview = MemoryDocument & { plan: MemoryPlan };

/** Thread memory is the default; Role and Project are shared by other Agent threads. */
export type AgentMemoryScope = "thread" | "role" | "project";
export type AgentMemoryAccess = (operation: AgentMemoryArgs, scope: AgentMemoryScope) => Promise<AgentMemoryResult>;

const SCOPE_NAMES: Record<AgentMemoryScope, string> = { thread: "Thread", role: "Role", project: "Project" };
const SCOPES = Object.keys(SCOPE_NAMES) as AgentMemoryScope[];

/**
 * A note that opens with a pinned or locked marker is kept as written by
 * consolidation. This mirrors the owner's `protectedMemory` test, which the
 * renderer cannot import.
 */
export function readAgentMemoryNoteMarker(content: string): "pinned" | "locked" | undefined {
  const match = /^\s*<!--\s*(pinned|locked)\s*-->/iu.exec(content);
  return match ? match[1].toLowerCase() as "pinned" | "locked" : undefined;
}

/** The owner rejects a write or an apply whose revision no longer matches the stored files. */
function isStaleRevision(failure: unknown): boolean {
  return failure instanceof Error && /memory changed|stale|revision/iu.test(failure.message);
}

/** The owner names a thread with no assigned role or no project; anything else is shown as sent. */
function describeUnavailable(scope: AgentMemoryScope, message: string): string {
  if (scope === "role" && /no assigned role/iu.test(message)) return "This thread was not started from an assigned role.";
  if (scope === "project" && /no project/iu.test(message)) return "This thread is not linked to a project.";
  return message;
}

function describeFailure(failure: unknown, fallback: string): string {
  return failure instanceof Error && failure.message ? failure.message : fallback;
}

/** The owner's consolidation reasons, as the operator reads them. An unknown reason shows as sent. */
const CHANGE_REASONS: Record<string, string> = {
  duplicate: "Repeats another note",
  archived: "Not updated recently; summarized in the archive",
  redacted: "Secrets redacted",
  shortened: "Trimmed to the note size limit",
  compacted: "Repeated and overflow lines removed",
  summarized: "Archived notes summarized",
};

function formatChangeReason(reason: string): string {
  return CHANGE_REASONS[reason] ?? reason;
}

/**
 * The note or index a plan entry names, as the File picker selects it: "" for
 * the index (with or without a line number), or the note's id. A note the
 * scope does not list has no target.
 */
function planFileTarget(file: string, notes: readonly string[]): string | undefined {
  if (/^index\.md\b/u.test(file)) return "";
  const note = /^note-(.+)\.md$/u.exec(file)?.[1];
  return note && notes.includes(note) ? note : undefined;
}

function formatBytes(bytes: number): string {
  return `${bytes.toLocaleString()} B`;
}

function formatByteDelta(before: number, after: number): string {
  const delta = after - before;
  return delta === 0 ? "No size change" : `${delta < 0 ? "−" : "+"}${formatBytes(Math.abs(delta))}`;
}

export function AgentMemoryPanel({ access, canEdit, projectLabel, projectIdentity }: {
  access: AgentMemoryAccess;
  canEdit: boolean;
  /** The project this thread shares Project memory with. */
  projectLabel?: string;
  /**
   * Which project's memory the owner serves for this thread. When it changes,
   * the Project editor starts over: its content, revision, preview and draft
   * belong to the previous project and must never be saved into the next one.
   */
  projectIdentity?: string;
}) {
  const [open, setOpen] = useState(false);
  const [scope, setScope] = useState<AgentMemoryScope>("thread");
  // Each visited scope keeps its editor mounted, so a draft survives a scope switch.
  const [visited, setVisited] = useState<AgentMemoryScope[]>([]);

  const visit = (next: AgentMemoryScope) => {
    setScope(next);
    setVisited((current) => current.includes(next) ? current : [...current, next]);
  };

  const captions: Record<AgentMemoryScope, string> = {
    thread: "Only this thread reads these notes.",
    // Role memory belongs to the assigned role definition, not the Agent's display name.
    role: "Shared across runs of this assigned role.",
    project: projectLabel ? `Shared by Agent threads in ${projectLabel}.` : "Shared by Agent threads in this project.",
  };

  return (
    <>
      <button className="context-list__action" type="button" aria-expanded={open}
        onClick={() => { visit(scope); setOpen(!open); }}>
        {open ? "Hide memory" : "Memory"}
      </button>
      {visited.length ? (
        <div className="agent-memory-panel" hidden={!open}>
          <div className="agent-memory-panel__scope">
            <SegmentedControl label="Memory scope" rovingFocus value={scope} onChange={visit}
              options={SCOPES.map((value) => ({ value, label: SCOPE_NAMES[value] }))} />
            <p className="context-list__meta agent-memory-panel__caption">{captions[scope]}</p>
          </div>
          {visited.map((entry) => (
            <div key={entry} hidden={entry !== scope}>
              {/* A new project remounts only the Project editor; Thread and Role drafts stay. */}
              <MemoryEditor key={entry === "project" ? `project:${projectIdentity ?? ""}` : entry}
                access={access} scope={entry} canEdit={canEdit} open={open && entry === scope} />
            </div>
          ))}
        </div>
      ) : null}
    </>
  );
}

function MemoryEditor({ access, scope, canEdit, open }: {
  access: AgentMemoryAccess;
  scope: AgentMemoryScope;
  canEdit: boolean;
  open: boolean;
}) {
  const [notes, setNotes] = useState<string[]>([]);
  const [selected, setSelected] = useState("");
  const [newNote, setNewNote] = useState<string>();
  const [file, setFile] = useState<MemoryDocument>();
  const [draft, setDraft] = useState("");
  const [working, setBusy] = useState(true);
  const [listing, setListing] = useState(false);
  const busy = working || listing;
  const [error, setError] = useState("");
  const [unavailable, setUnavailable] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [stale, setStale] = useState<"file" | "plan" | "undo">();
  const [preview, setPreview] = useState<MemoryPreview>();
  const [showPreviewIndex, setShowPreviewIndex] = useState(false);
  const [notice, setNotice] = useState("");
  const [confirmDelete, setConfirmDelete] = useState(false);
  /** The revision that undoes the last applied consolidation, while the owner still offers it. */
  const [undoRevision, setUndoRevision] = useState<string>();
  const [confirmUndo, setConfirmUndo] = useState(false);
  const noteNameHintId = useId();
  const planHeadingId = useId();
  const previewIndexId = useId();
  const similarHeadingId = useId();
  const undoHeadingId = useId();
  const scoped = useCallback((operation: AgentMemoryArgs) => access(operation, scope), [access, scope]);
  const shared = scope !== "thread";
  const scopeName = SCOPE_NAMES[scope];
  const dirty = file !== undefined && draft !== file.content;
  const size = new TextEncoder().encode(draft).byteLength;
  const limit = selected ? AGENT_MEMORY_NOTE_BYTES : AGENT_MEMORY_INDEX_BYTES;
  const newNoteValid = newNote !== undefined && new RegExp(AGENT_MEMORY_NOTE_ID_PATTERN, "u").test(newNote);
  const marker = selected && file?.exists ? readAgentMemoryNoteMarker(file.content) : undefined;

  useEffect(() => {
    let dispose = false;
    setBusy(true);
    setUnavailable("");
    setError("");
    void scoped({ action: "read_index" }).then((index) => {
      if (dispose) return;
      if ("content" in index) {
        setFile(index);
        setDraft(index.content);
        setUndoRevision(index.undoRevision);
      }
    }).catch((failure: unknown) => {
      if (dispose) return;
      const message = describeFailure(failure, `Could not open ${scopeName} memory.`);
      if (shared) setUnavailable(describeUnavailable(scope, message));
      else setError(message);
    }).finally(() => { if (!dispose) setBusy(false); });
    return () => { dispose = true; };
  }, [scoped, scope, scopeName, shared, attempt]);

  useEffect(() => {
    if (!open || unavailable) {
      setListing(false);
      return;
    }
    let dispose = false;
    setListing(true);
    void scoped({ action: "list" }).then((list) => {
      if (!dispose && "noteIds" in list) setNotes(list.noteIds);
    }).catch((failure: unknown) => {
      if (!dispose) setError(describeFailure(failure, "Could not list Agent memory notes."));
    }).finally(() => { if (!dispose) setListing(false); });
    return () => { dispose = true; };
  }, [scoped, open, unavailable]);

  async function run(operation: () => Promise<void>, staleKind: "file" | "plan" | "undo" = "file") {
    setBusy(true);
    setError("");
    setNotice("");
    setStale(undefined);
    setConfirmDelete(false);
    setConfirmUndo(false);
    try {
      await operation();
    } catch (failure) {
      if (isStaleRevision(failure)) setStale(staleKind);
      else setError(describeFailure(failure, "Could not access Agent memory."));
    } finally {
      setBusy(false);
    }
  }

  async function select(noteId: string, reload = false) {
    await run(async () => {
      const [result, list] = await Promise.all([
        scoped(noteId ? { action: "read_note", noteId } : { action: "read_index" }),
        reload ? scoped({ action: "list" }) : undefined,
      ]);
      if (list && "noteIds" in list) setNotes(list.noteIds);
      if (!("content" in result)) return;
      if (!noteId) setUndoRevision(result.undoRevision);
      setFile(result);
      setSelected(noteId);
      setDraft(result.content);
      setNewNote(undefined);
    });
  }

  /**
   * Takes the newer revision. Edits the operator made stay in the editor to
   * save or discard; a clean editor (a refused delete) shows the newer text.
   */
  async function reloadKeepingDraft() {
    const loaded = file?.content;
    await run(async () => {
      const result = await scoped(selected ? { action: "read_note", noteId: selected } : { action: "read_index" });
      if (!("content" in result)) return;
      setFile(result);
      setDraft((current) => current === loaded ? result.content : current);
      if (!selected) setUndoRevision(result.undoRevision);
    });
  }

  async function save() {
    if (!file) return;
    await run(async () => {
      const update = { content: draft, revision: file.revision };
      const result = await scoped(selected
        ? { ...update, action: "write_note", noteId: selected }
        : { ...update, action: "write_index" });
      if (!("content" in result)) return;
      setFile(result);
      setDraft(result.content);
      setPreview(undefined);
      // Any saved edit ends what the last consolidation could undo; the owner says what remains.
      setUndoRevision(result.undoRevision);
      if (selected) setNotes((current) => current.includes(selected) ? current : [...current, selected].sort());
    });
  }

  async function remove() {
    if (!file || !selected) return;
    await run(async () => {
      const result = await scoped({ action: "delete_note", noteId: selected, revision: file.revision });
      if (!("content" in result)) return;
      setNotes((current) => current.filter((note) => note !== selected));
      setFile(result);
      setDraft("");
      setPreview(undefined);
      setUndoRevision(result.undoRevision);
    });
  }

  async function previewConsolidation() {
    await run(async () => {
      const result = await scoped({ action: "consolidate", dryRun: true });
      if (!("content" in result) || !result.plan) return;
      setPreview({ ...result, plan: result.plan });
      setShowPreviewIndex(false);
    }, "plan");
  }

  /** Shows the index a consolidation or an undo committed, then lists the notes it left. */
  async function showCommittedIndex(result: MemoryDocument, notice: string) {
    setPreview(undefined);
    setSelected("");
    setNewNote(undefined);
    setFile(result);
    setDraft(result.content);
    setUndoRevision(result.undoRevision);
    setNotice(notice);
    setNotes([]);
    try {
      const list = await scoped({ action: "list" });
      if ("noteIds" in list) setNotes(list.noteIds);
    } catch {
      setError("Could not refresh the note list. Reload to try again.");
    }
  }

  async function applyConsolidation() {
    if (!preview || dirty) return;
    await run(async () => {
      const result = await scoped({ action: "consolidate", dryRun: false, revision: preview.revision });
      if (!("content" in result)) return;
      const changed = result.plan?.changes.length ?? preview.plan.changes.length;
      await showCommittedIndex(result, `Consolidated ${changed.toLocaleString()} ${changed === 1 ? "file" : "files"}.`);
    }, "plan");
  }

  async function undoConsolidation() {
    if (!undoRevision || dirty) return;
    await run(async () => {
      try {
        const result = await scoped({ action: "rollback", revision: undoRevision });
        if (!("content" in result)) return;
        await showCommittedIndex(result, "Restored memory from before the last consolidation.");
      } catch (failure) {
        // The owner keeps no undo past a later change, so the stale one stays hidden until a reload.
        if (isStaleRevision(failure)) setUndoRevision(undefined);
        throw failure;
      }
    }, "undo");
  }

  if (unavailable) {
    return (
      <div className="agent-memory-editor" aria-busy={busy}>
        <p className="context-list__meta">{scopeName} memory is unavailable for this thread.</p>
        <p className="context-empty">{unavailable}</p>
        <div className="agent-memory-editor__actions">
          <button className="context-list__action" type="button" disabled={busy}
            onClick={() => setAttempt((count) => count + 1)}>Try again</button>
        </div>
      </div>
    );
  }

  const changes = preview?.plan.changes ?? [];
  const suggestions = preview?.plan.suggestions ?? [];
  const canUndo = canEdit && undoRevision !== undefined;
  const savedBytes = changes.reduce((total, change) => total + change.beforeBytes - change.afterBytes, 0);

  return (
    <div className="agent-memory-editor" aria-busy={busy}>
      <p className="context-list__meta">
        {canEdit
          ? "Keep progress, prior reports, and lessons here. Never store secrets."
          : "View only. Editing needs control of this thread on its machine."}
      </p>
      <div className="agent-memory-editor__actions">
        <label className="agent-memory-editor__field agent-memory-editor__file">
          File
          <Select value={selected} disabled={busy || dirty} onChange={(noteId) => void select(noteId)}
            options={[
              { value: "", label: "Index" },
              ...(selected && !notes.includes(selected) ? [{ value: selected, label: `${selected} (unsaved note)` }] : []),
              ...notes.map((note) => ({ value: note, label: note })),
            ]} />
        </label>
        {canEdit && newNote === undefined ? (
          <button type="button" className="context-list__action" disabled={busy || dirty}
            onClick={() => setNewNote("")}>New note</button>
        ) : null}
      </div>
      {canEdit && newNote !== undefined ? (
        <div className="agent-memory-editor__new">
          <div className="agent-memory-editor__actions">
            <label className="agent-memory-editor__field agent-memory-editor__file">
              Note name
              <input value={newNote} maxLength={64} disabled={busy || dirty} placeholder="release-checks"
                aria-describedby={noteNameHintId} aria-invalid={newNote !== "" && !newNoteValid}
                onChange={(event) => setNewNote(event.target.value)} />
            </label>
            <button type="button" className="context-list__action"
              disabled={busy || dirty || !newNoteValid}
              onClick={() => void select(newNote)}>Open note</button>
            <button type="button" className="context-list__action" disabled={busy}
              onClick={() => setNewNote(undefined)}>Cancel</button>
          </div>
          <p id={noteNameHintId}
            className={newNote !== "" && !newNoteValid ? "context-empty context-empty--error" : "context-list__meta"}>
            Lowercase letters, numbers, and hyphens.
          </p>
        </div>
      ) : null}
      {marker ? (
        <p className="agent-memory-editor__marker">
          <span className="agent-memory-editor__badge">{marker === "pinned" ? "Pinned" : "Locked"}</span>
          <span className="context-list__meta">
            {marker === "pinned" ? "Consolidation keeps this note." : "Consolidation never changes this note."}
          </span>
        </p>
      ) : null}
      {file ? (
        <>
          <textarea className="agent-memory-editor__text" aria-label={selected || "Index"} rows={8} value={draft} readOnly={busy || !canEdit}
            onChange={(event) => setDraft(event.target.value)} />
          <p className={size > limit ? "context-empty context-empty--error" : "context-list__meta"}>
            {size.toLocaleString()} / {limit.toLocaleString()} bytes
          </p>
          {stale === "file" ? (
            <div className="agent-memory-editor__stale" role="alert">
              <p className="agent-memory-editor__stale-title">This file changed since you opened it.</p>
              <p className="context-list__meta">
                {dirty
                  ? "Reload takes the newer version. Your edits stay here until you save or discard them."
                  : "Reload shows the newer version."}
              </p>
              <div className="agent-memory-editor__actions">
                <button className="context-list__action" type="button" disabled={busy}
                  onClick={() => void reloadKeepingDraft()}>Reload</button>
              </div>
            </div>
          ) : null}
          {canEdit ? (
            <div className="agent-memory-editor__actions">
              <button className="context-list__action" type="button" disabled={busy || !dirty || size > limit}
                onClick={() => void save()}>Save</button>
              {dirty ? <button className="context-list__action" type="button" disabled={busy}
                onClick={() => setDraft(file.content)}>Discard edits</button> : null}
              {stale === "file" ? null : (
                <button className="context-list__action" type="button" disabled={busy || dirty}
                  onClick={() => void select(selected, true)}>Reload</button>
              )}
              {selected && file.exists ? (
                <button className="context-list__action context-list__action--danger" type="button"
                  disabled={busy || dirty} onClick={() => confirmDelete ? void remove() : setConfirmDelete(true)}>
                  {confirmDelete ? "Confirm delete" : "Delete note"}
                </button>
              ) : null}
            </div>
          ) : null}
        </>
      ) : null}
      {shared && file ? (
        <section className="agent-memory-plan" aria-labelledby={planHeadingId}>
          <div className="agent-memory-plan__header">
            <h4 id={planHeadingId} className="agent-memory-plan__heading">Consolidation</h4>
            {preview ? null : (
              <button className="context-list__action" type="button" disabled={busy || dirty}
                onClick={() => void previewConsolidation()}>Preview</button>
            )}
          </div>
          {preview ? null : (
            <p className="context-list__meta">
              {dirty
                ? `Save or discard your edits to preview${canUndo ? " or undo" : ""} consolidation.`
                : `Review how ${scopeName} memory would be merged and trimmed${
                  canEdit ? " before anything changes" : ""}. Pinned and locked notes stay as written.`}
            </p>
          )}
          {canUndo && !preview && !confirmUndo ? (
            <div className="agent-memory-editor__actions">
              <button className="context-list__action" type="button" disabled={busy || dirty}
                onClick={() => setConfirmUndo(true)}>Undo last consolidation</button>
            </div>
          ) : null}
          {canUndo && !preview && confirmUndo ? (
            <div className="agent-memory-editor__confirm" role="group" aria-labelledby={undoHeadingId}>
              <p id={undoHeadingId} className="agent-memory-editor__stale-title">Undo the last consolidation?</p>
              <p className="context-list__meta">
                The index and notes go back to how they were before it ran, and notes it removed return.
              </p>
              <div className="agent-memory-editor__actions">
                <button className="context-list__action context-list__action--danger" type="button"
                  disabled={busy || dirty} onClick={() => void undoConsolidation()}>Restore</button>
                <button className="context-list__action" type="button" disabled={busy}
                  onClick={() => setConfirmUndo(false)}>Cancel</button>
              </div>
            </div>
          ) : null}
          {stale === "undo" ? (
            <div className="agent-memory-editor__stale" role="alert">
              <p className="agent-memory-editor__stale-title">Memory changed after the last consolidation.</p>
              <p className="context-list__meta">It can no longer be undone without losing those changes. Reload to see the current files.</p>
              <div className="agent-memory-editor__actions">
                <button className="context-list__action" type="button" disabled={busy || dirty}
                  onClick={() => void select("", true)}>Reload</button>
              </div>
            </div>
          ) : null}
          {stale === "plan" ? (
            <div className="agent-memory-editor__stale" role="alert">
              <p className="agent-memory-editor__stale-title">Memory changed after this preview.</p>
              <p className="context-list__meta">Preview again to review the current files.</p>
              <div className="agent-memory-editor__actions">
                <button className="context-list__action" type="button" disabled={busy}
                  onClick={() => { setPreview(undefined); void previewConsolidation(); }}>Preview again</button>
              </div>
            </div>
          ) : null}
          {preview ? (
            <>
              <p className="agent-memory-plan__summary" role="status">
                {changes.length
                  ? `${changes.length.toLocaleString()} ${changes.length === 1 ? "file" : "files"} would change${
                    savedBytes > 0 ? ` · ${formatBytes(savedBytes)} smaller` : ""}`
                  : suggestions.length ? "Nothing would change automatically." : "Already consolidated. Nothing would change."}
              </p>
              {changes.length ? (
                <ul className="agent-memory-plan__changes" aria-label="Planned changes">
                  {changes.map((change) => (
                    <li key={change.file} className="agent-memory-plan__change">
                      <div className="agent-memory-plan__change-head">
                        <span className="agent-memory-plan__file">{change.file}</span>
                        <span className="agent-memory-plan__bytes">
                          {change.afterBytes === 0
                            ? "Removed"
                            : `${formatBytes(change.beforeBytes)} → ${formatBytes(change.afterBytes)}`}
                        </span>
                      </div>
                      <p className="agent-memory-plan__reason">
                        {formatChangeReason(change.reason)}
                        <span className="agent-memory-plan__delta"> · {formatByteDelta(change.beforeBytes, change.afterBytes)}</span>
                      </p>
                    </li>
                  ))}
                </ul>
              ) : null}
              {suggestions.length ? (
                <div className="agent-memory-plan__similar">
                  <p id={similarHeadingId} className="agent-memory-plan__subheading">Similar notes kept</p>
                  <p className="context-list__meta">
                    Consolidation does not merge these. Compare them, then edit or delete one by hand.
                  </p>
                  <ul className="agent-memory-plan__changes" aria-labelledby={similarHeadingId}>
                    {suggestions.map((suggestion) => (
                      <li key={`${suggestion.file}\n${suggestion.similarTo}`} className="agent-memory-plan__change">
                        {/* One sentence, so each file is an inline target in running text. */}
                        <p className="agent-memory-plan__reason">
                          <PlanFile file={suggestion.file} target={planFileTarget(suggestion.file, notes)}
                            disabled={busy || dirty} onOpen={(noteId) => void select(noteId)} />
                          {" is similar to "}
                          <PlanFile file={suggestion.similarTo} target={planFileTarget(suggestion.similarTo, notes)}
                            disabled={busy || dirty} onOpen={(noteId) => void select(noteId)} />
                        </p>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
              <button className="context-list__action agent-memory-plan__disclosure" type="button"
                aria-expanded={showPreviewIndex} aria-controls={previewIndexId}
                onClick={() => setShowPreviewIndex(!showPreviewIndex)}>
                {showPreviewIndex ? "Hide new index" : "Show new index"}
              </button>
              <pre id={previewIndexId} className="agent-memory-plan__index" hidden={!showPreviewIndex}
                tabIndex={0} aria-label="Index after consolidation">{preview.content}</pre>
              <div className="agent-memory-editor__actions">
                {canEdit ? (
                  <button className="context-list__action agent-memory-plan__apply" type="button"
                    disabled={busy || dirty || changes.length === 0 || stale === "plan"}
                    onClick={() => void applyConsolidation()}>Apply</button>
                ) : null}
                <button className="context-list__action" type="button" disabled={busy}
                  onClick={() => { setPreview(undefined); setStale(undefined); }}>Discard preview</button>
              </div>
            </>
          ) : null}
        </section>
      ) : null}
      {notice ? <p className="context-list__meta agent-memory-editor__notice" role="status">{notice}</p> : null}
      {busy && !file ? <p className="context-list__meta" role="status">Loading memory…</p> : null}
      {error ? <p className="context-empty context-empty--error" role="alert">{error}</p> : null}
    </div>
  );
}

/** A file a plan names: a button that opens it when the scope has it, plain text otherwise. */
function PlanFile({ file, target, disabled, onOpen }: {
  file: string;
  target: string | undefined;
  disabled: boolean;
  onOpen: (noteId: string) => void;
}) {
  if (target === undefined) return <span className="agent-memory-plan__similar-file">{file}</span>;
  return (
    <button className="agent-memory-plan__similar-file agent-memory-plan__open" type="button" disabled={disabled}
      aria-label={`Open ${file}`} onClick={() => onOpen(target)}>{file}</button>
  );
}
