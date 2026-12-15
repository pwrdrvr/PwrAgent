import { createContext, useCallback, useContext, useEffect, useId, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import {
  SAVED_PROMPT_DESCRIPTION_MAX_LENGTH,
  SAVED_PROMPT_NAME_MAX_LENGTH,
  sameSavedPromptProject,
  toSavedPromptName,
  type SavedPrompt,
} from "@pwragent/shared/saved-prompts";
import { Select } from "../../components/Select";
import { BookmarkIcon } from "../../icons/BookmarkIcon";
import type { DesktopApi } from "../../lib/desktop-api";
import { useModalDialog } from "../../lib/useModalDialog";

export type SavePromptApi = Required<Pick<DesktopApi, "listSavedPrompts" | "saveSavedPrompt">>
  & Pick<DesktopApi, "deleteSavedPrompt">;

/** Opens Save as prompt for a message's text; absent where saving is unavailable. */
export const TranscriptSavePromptContext = createContext<((text: string) => void) | undefined>(undefined);

/**
 * Lets the transcript's messages offer Save as prompt for the thread's
 * project, and shows the dialog. The project is the thread's linked
 * repository checkout, the same one the composer's `/` picker reads.
 */
export function SavePromptHost(props: {
  children: ReactNode;
  desktopApi?: Partial<SavePromptApi>;
  project?: { label: string; path: string };
}) {
  const [text, setText] = useState<string>();
  const open = useCallback((value: string) => setText(value), []);
  const { desktopApi } = props;
  const api = desktopApi?.saveSavedPrompt && desktopApi.listSavedPrompts
    ? {
      saveSavedPrompt: desktopApi.saveSavedPrompt,
      listSavedPrompts: desktopApi.listSavedPrompts,
      deleteSavedPrompt: desktopApi.deleteSavedPrompt,
    }
    : undefined;
  return (
    <TranscriptSavePromptContext.Provider value={api ? open : undefined}>
      {props.children}
      {api && text !== undefined ? (
        <SavePromptDialog
          desktopApi={api}
          projects={props.project ? [props.project] : []}
          text={text}
          onClose={() => setText(undefined)}
        />
      ) : null}
    </TranscriptSavePromptContext.Provider>
  );
}

/** The transcript row button for a message on your side. */
export function SavePromptButton(props: { text: string }) {
  const open = useContext(TranscriptSavePromptContext);
  if (!open || !props.text.trim()) return null;
  return (
    <button
      aria-haspopup="dialog"
      aria-label="Save as prompt"
      className="transcript-copy-button transcript-copy-button--message transcript-save-prompt-button"
      title="Save as prompt"
      type="button"
      onClick={(event) => {
        event.preventDefault();
        event.stopPropagation();
        open(props.text);
      }}
    >
      <BookmarkIcon size={14} />
    </button>
  );
}

/** A name from the prompt's first few words, for the operator to change. */
export function suggestSavedPromptName(text: string): string {
  const words = text
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .split(/\s+/)
    .map((word) => word.replace(/^[$@#/]+/, ""))
    .filter(Boolean)
    .slice(0, 4)
    .join(" ");
  return toSavedPromptName(words) || "prompt";
}

/** The Offer in value for a prompt offered in every project. Paths are absolute, so never this. */
const EVERYWHERE = "everywhere";

function projectBaseName(projectPath: string): string {
  return projectPath.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || projectPath;
}

/**
 * Save a new prompt, or edit one of yours: its name, description, project
 * and text. Saving under a name its project already has replaces that
 * prompt, so one name never means two prompts in one place.
 */
export function SavePromptDialog(props: {
  desktopApi: SavePromptApi;
  /** Projects the prompt can be offered in; a new prompt starts in the first. */
  projects: readonly { label: string; path: string }[];
  text: string;
  /** The prompt being edited; absent saves a new one. */
  editing?: SavedPrompt;
  onClose: () => void;
  onSaved?: (prompt: SavedPrompt) => void;
}) {
  const headingId = useId();
  const nameId = useId();
  const descriptionId = useId();
  const scopeId = useId();
  const bodyId = useId();
  const { editing } = props;
  const [name, setName] = useState(() => editing?.name ?? suggestSavedPromptName(props.text));
  const [description, setDescription] = useState(editing?.description ?? "");
  const [scope, setScope] = useState<string>(() =>
    editing ? editing.projectPath ?? EVERYWHERE : props.projects[0]?.path ?? EVERYWHERE);
  const [body, setBody] = useState(props.text);
  // Undefined until listed: saving earlier would skip the same-name check.
  const [existing, setExisting] = useState<SavedPrompt[]>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const ref = useModalDialog({ onClose: () => { if (!busy) props.onClose(); } });

  const { listSavedPrompts } = props.desktopApi;
  useEffect(() => {
    let current = true;
    void listSavedPrompts({ allProjects: true })
      .then((result) => { if (current) setExisting(result.prompts); }, () => { if (current) setExisting([]); });
    return () => { current = false; };
  }, [listSavedPrompts]);

  // An edited prompt keeps its project in the list even when that project
  // is no longer in the sidebar.
  const projects = editing?.projectPath && !props.projects.some((project) =>
    sameSavedPromptProject(project.path, editing.projectPath))
    ? [...props.projects, { label: projectBaseName(editing.projectPath), path: editing.projectPath }]
    : props.projects;
  const slug = toSavedPromptName(name);
  const targetProject = scope === EVERYWHERE ? undefined : scope;
  // Saving under a name this scope already has replaces that prompt.
  const replacing = existing?.find((prompt) =>
    prompt.source === "personal"
    && prompt.id !== editing?.id
    && prompt.name === slug
    && sameSavedPromptProject(prompt.projectPath, targetProject));
  // Editing into another prompt's name deletes that one after saving.
  const blocked = Boolean(editing && replacing && !props.desktopApi.deleteSavedPrompt);

  const save = async () => {
    if (!slug || !body.trim() || blocked || !existing) return;
    setBusy(true);
    setError(undefined);
    try {
      const saved = await props.desktopApi.saveSavedPrompt({
        name: slug,
        ...(editing?.variables ? { variables: editing.variables } : {}),
        body,
        ...(description.trim() ? { description } : {}),
        ...(targetProject ? { projectPath: targetProject } : {}),
        ...(editing ? { id: editing.id } : replacing ? { id: replacing.id } : {}),
      });
      if (editing && replacing) await props.desktopApi.deleteSavedPrompt?.({ id: replacing.id });
      props.onSaved?.(saved);
      props.onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  return createPortal(
    <div className="settings-confirm-modal" role="presentation">
      <div
        className="settings-confirm-dialog save-prompt-dialog"
        ref={ref}
        role="dialog"
        aria-modal="true"
        aria-labelledby={headingId}
        tabIndex={-1}
      >
        <h2 id={headingId}>{editing ? `Edit /${editing.name}` : "Save as prompt"}</h2>
        <form onSubmit={(event) => { event.preventDefault(); void save(); }}>
          <label className="save-prompt-dialog__field" htmlFor={nameId}>
            <span>Name</span>
            <input
              id={nameId}
              aria-describedby={`${nameId}-hint`}
              className="settings-input"
              disabled={busy}
              maxLength={SAVED_PROMPT_NAME_MAX_LENGTH * 2}
              required
              value={name}
              onChange={(event) => setName(event.target.value)}
            />
          </label>
          <p className="save-prompt-dialog__hint" id={`${nameId}-hint`}>
            {!slug
              ? "Use at least one letter or digit."
              : blocked
                ? `You already have /${slug} there. Choose another name.`
                : replacing
                  ? `Replaces your saved /${slug}.`
                  : `Type /${slug} in the composer, or / then → to browse your prompts.`}
          </p>
          <label className="save-prompt-dialog__field" htmlFor={descriptionId}>
            <span>Description</span>
            <input
              id={descriptionId}
              className="settings-input"
              disabled={busy}
              maxLength={SAVED_PROMPT_DESCRIPTION_MAX_LENGTH}
              placeholder="Optional. Shown beside the name in the / picker."
              value={description}
              onChange={(event) => setDescription(event.target.value)}
            />
          </label>
          <label className="save-prompt-dialog__field" htmlFor={scopeId}>
            <span>Offer in</span>
            <Select<string>
              id={scopeId}
              className="settings-select"
              disabled={busy || projects.length === 0}
              value={scope}
              options={[
                ...projects.map((project) => ({
                  value: project.path,
                  label: !editing && projects.length === 1 ? `This project (${project.label})` : project.label,
                })),
                { value: EVERYWHERE, label: "All projects" },
              ]}
              onChange={setScope}
            />
          </label>
          <label className="save-prompt-dialog__field" htmlFor={bodyId}>
            <span>Prompt</span>
            <textarea
              id={bodyId}
              aria-describedby={`${bodyId}-hint`}
              className="settings-input save-prompt-dialog__body"
              disabled={busy}
              rows={6}
              value={body}
              onChange={(event) => setBody(event.target.value)}
            />
          </label>
          <p className="save-prompt-dialog__hint" id={`${bodyId}-hint`}>
            Write {"{{name}}"} for a field to fill in. Picking the prompt selects the first; Tab moves to the next.
          </p>
          {error ? <p className="settings-row__error" role="alert">{error}</p> : null}
          <div className="settings-confirm-dialog__actions">
            <button className="button button--secondary" disabled={busy} type="button" onClick={props.onClose}>Cancel</button>
            <button className="button button--primary" disabled={busy || blocked || !existing || !slug || !body.trim()} type="submit">
              {editing ? "Save changes" : replacing ? "Replace prompt" : "Save prompt"}
            </button>
          </div>
        </form>
      </div>
    </div>,
    document.body,
  );
}
