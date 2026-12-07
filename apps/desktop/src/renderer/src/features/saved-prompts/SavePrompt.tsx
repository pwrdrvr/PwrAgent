import { createContext, useCallback, useContext, useEffect, useId, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import {
  SAVED_PROMPT_NAME_MAX_LENGTH,
  sameSavedPromptProject,
  toSavedPromptName,
  type SavedPrompt,
} from "@pwragent/shared/saved-prompts";
import { Select } from "../../components/Select";
import { BookmarkIcon } from "../../icons/BookmarkIcon";
import type { DesktopApi } from "../../lib/desktop-api";
import { useModalDialog } from "../../lib/useModalDialog";

type SavePromptApi = Required<Pick<DesktopApi, "listSavedPrompts" | "saveSavedPrompt">>;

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
    ? { saveSavedPrompt: desktopApi.saveSavedPrompt, listSavedPrompts: desktopApi.listSavedPrompts }
    : undefined;
  return (
    <TranscriptSavePromptContext.Provider value={api ? open : undefined}>
      {props.children}
      {api && text !== undefined ? (
        <SavePromptDialog
          desktopApi={api}
          project={props.project}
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
      className="transcript-copy-button transcript-copy-button--message"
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

type Scope = "project" | "everywhere";

function SavePromptDialog(props: {
  desktopApi: SavePromptApi;
  project?: { label: string; path: string };
  text: string;
  onClose: () => void;
}) {
  const headingId = useId();
  const nameId = useId();
  const scopeId = useId();
  const bodyId = useId();
  const [name, setName] = useState(() => suggestSavedPromptName(props.text));
  const [scope, setScope] = useState<Scope>(props.project ? "project" : "everywhere");
  const [body, setBody] = useState(props.text);
  const [existing, setExisting] = useState<SavedPrompt[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const ref = useModalDialog({ onClose: () => { if (!busy) props.onClose(); } });

  const { listSavedPrompts } = props.desktopApi;
  const projectPath = props.project?.path;
  useEffect(() => {
    let current = true;
    void listSavedPrompts({ ...(projectPath ? { projectPath } : {}), includeRepository: false })
      .then((result) => { if (current) setExisting(result.prompts); }, () => undefined);
    return () => { current = false; };
  }, [listSavedPrompts, projectPath]);

  const slug = toSavedPromptName(name);
  const targetProject = scope === "project" ? projectPath : undefined;
  // Saving under a name this scope already has replaces that prompt.
  const replacing = existing.find((prompt) =>
    prompt.source === "personal" && prompt.name === slug && sameSavedPromptProject(prompt.projectPath, targetProject));

  const save = async () => {
    if (!slug || !body.trim()) return;
    setBusy(true);
    setError(undefined);
    try {
      await props.desktopApi.saveSavedPrompt({
        name: slug,
        body,
        ...(targetProject ? { projectPath: targetProject } : {}),
        ...(replacing ? { id: replacing.id } : {}),
      });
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
        <h2 id={headingId}>Save as prompt</h2>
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
              : replacing
                ? `Replaces your saved /${slug}.`
                : `Type /${slug} in the composer, or / then → to browse your prompts.`}
          </p>
          <label className="save-prompt-dialog__field" htmlFor={scopeId}>
            <span>Offer in</span>
            <Select<Scope>
              id={scopeId}
              className="settings-select"
              disabled={busy || !props.project}
              value={scope}
              options={[
                ...(props.project ? [{ value: "project" as const, label: `This project (${props.project.label})` }] : []),
                { value: "everywhere" as const, label: "All projects" },
              ]}
              onChange={setScope}
            />
          </label>
          <label className="save-prompt-dialog__field" htmlFor={bodyId}>
            <span>Prompt</span>
            <textarea
              id={bodyId}
              className="settings-input save-prompt-dialog__body"
              disabled={busy}
              rows={6}
              value={body}
              onChange={(event) => setBody(event.target.value)}
            />
          </label>
          {error ? <p className="settings-row__error" role="alert">{error}</p> : null}
          <div className="settings-confirm-dialog__actions">
            <button className="button button--secondary" disabled={busy} type="button" onClick={props.onClose}>Cancel</button>
            <button className="button button--primary" disabled={busy || !slug || !body.trim()} type="submit">
              {replacing ? "Replace prompt" : "Save prompt"}
            </button>
          </div>
        </form>
      </div>
    </div>,
    document.body,
  );
}
