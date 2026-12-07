import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { savedPromptSummary, type SavedPrompt } from "@pwragent/shared/saved-prompts";
import type { DesktopApi } from "../../lib/desktop-api";
import { isNavigationPreviewCancelled, useNavigationSettingsPreview } from "../../lib/navigation-settings-preview";
import { useModalDialog } from "../../lib/useModalDialog";
import { SettingsPanelHead, SettingsSection, SettingsSectionStack } from "../settings/SettingsLayout";
import { SavePromptDialog } from "./SavePrompt";
import { groupSavedPrompts, type SavedPromptsProject } from "./saved-prompts-groups";

type Loaded = {
  prompts: SavedPrompt[];
  errors: { filePath: string; message: string }[];
};

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Settings › Saved Prompts: every prompt the `/` picker can offer, grouped
 * by where it is offered. Your own prompts can be edited (text, name,
 * description, project) and deleted here; a repository's are read-only and
 * change in its `.agents/prompts` folder.
 */
export function SavedPromptsSettings(props: { desktopApi?: DesktopApi }) {
  const { desktopApi } = props;
  const listSavedPrompts = desktopApi?.listSavedPrompts;
  const saveSavedPrompt = desktopApi?.saveSavedPrompt;
  const deleteSavedPrompt = desktopApi?.deleteSavedPrompt;
  const previews = useNavigationSettingsPreview(desktopApi);
  const readDirectories = previews.readDirectories;
  const [projects, setProjects] = useState<SavedPromptsProject[]>();
  const [loaded, setLoaded] = useState<Loaded>();
  const [loadError, setLoadError] = useState<string>();
  const [editing, setEditing] = useState<SavedPrompt>();
  const [deleting, setDeleting] = useState<SavedPrompt>();
  const returnFocus = useRef<HTMLButtonElement | null>(null);
  // Each of your prompts' first action button, by prompt id.
  const rowButtons = useRef(new Map<string, HTMLButtonElement>());
  // Where focus goes once the list reloads after a delete or a rename, whose
  // row (and its focused button) the reload removes: a prompt's row, else
  // the pane itself.
  const focusAfterLoad = useRef<{ id?: string; fallback: HTMLElement | null } | undefined>(undefined);

  // Project names and repository folders come from the sidebar's
  // directories. Without them, prompts still list under their paths.
  useEffect(() => {
    let current = true;
    if (!desktopApi?.getNavigationQueryPage) {
      setProjects([]);
      return;
    }
    readDirectories().then((rows) => {
      if (!current) return;
      setProjects(rows
        .filter((row) => row.kind === "directory" && row.path)
        .map((row) => ({ label: row.label, path: row.path! })));
    }, (error: unknown) => {
      if (current && !isNavigationPreviewCancelled(error)) setProjects([]);
    });
    return () => { current = false; };
  }, [desktopApi, readDirectories]);

  const load = useCallback(async () => {
    if (!listSavedPrompts || !projects) return;
    try {
      const result = await listSavedPrompts({
        allProjects: true,
        repositoryProjectPaths: projects.map((project) => project.path),
      });
      setLoaded({ prompts: result.prompts, errors: result.errors ?? [] });
      setLoadError(undefined);
    } catch (error) {
      setLoadError(errorMessage(error));
    }
  }, [listSavedPrompts, projects]);

  useEffect(() => {
    void load();
  }, [load]);

  const groups = useMemo(
    () => groupSavedPrompts(loaded?.prompts ?? [], projects ?? []),
    [loaded, projects],
  );
  const personalCount = loaded?.prompts.filter((prompt) => prompt.source === "personal").length ?? 0;

  useEffect(() => {
    const pending = focusAfterLoad.current;
    if (!pending) return;
    focusAfterLoad.current = undefined;
    // Only when focus was lost with the removed row; never take it from
    // wherever the operator has moved on to.
    const active = document.activeElement;
    if (active && active !== document.body) return;
    const button = pending.id ? rowButtons.current.get(pending.id) : undefined;
    (button?.isConnected ? button : pending.fallback)?.focus();
  }, [loaded]);

  /** The prompt whose row takes focus when `prompt`'s row goes: the next of yours, else the one before. */
  const neighborOf = (prompt: SavedPrompt): string | undefined => {
    const ids = groups.flatMap((group) => group.prompts)
      .filter((each) => each.source === "personal")
      .map((each) => each.id);
    const index = ids.indexOf(prompt.id);
    return index < 0 ? undefined : ids[index + 1] ?? ids[index - 1];
  };
  const paneOf = (element: HTMLElement | null) => element?.closest<HTMLElement>(".settings-stack") ?? null;

  return (
    <SettingsSectionStack paneId="saved-prompts" aria-label="Saved prompts">
      <SettingsPanelHead
        eyebrow="Composer"
        title="Saved Prompts"
        help="Type / in the composer, then → to pick one. Your prompts are Markdown files in the prompts folder of your PwrAgent home, shared by every profile. A project's repository prompts come from its .agents/prompts folder."
      />

      {loadError ? (
        <p className="settings-row__error" role="alert">Saved prompts could not be read. {loadError}</p>
      ) : null}
      {loaded?.errors.length ? (
        <ul className="saved-prompts-settings__errors" aria-label="Unreadable prompt files">
          {loaded.errors.map((error) => (
            <li key={error.filePath} className="settings-row__error">
              <code>{error.filePath}</code>: {error.message}
            </li>
          ))}
        </ul>
      ) : null}

      {!loaded && !loadError ? (
        <p className="settings-row__description" role="status">Reading saved prompts…</p>
      ) : null}

      {loaded && groups.length === 0 ? (
        <div className="settings-archive-empty">
          <p className="settings-archive-empty__title">No saved prompts</p>
          <p className="settings-archive-empty__detail">
            Hover a message you sent and choose Save as prompt, or choose Save draft as prompt in the composer&apos;s Thread options.
          </p>
        </div>
      ) : null}

      {groups.map((group) => (
        <SettingsSection
          key={group.key}
          title={group.label}
          sectionId={`saved-prompts-${group.key}`}
          chip={`${group.prompts.length}`}
          description={group.path ? <code className="saved-prompts-settings__path">{group.path}</code> : "Offered in every project."}
        >
          <ul className="saved-prompts-settings__rows">
            {group.prompts.map((prompt) => (
              <SavedPromptRow
                key={prompt.id}
                prompt={prompt}
                canEdit={Boolean(saveSavedPrompt)}
                canDelete={Boolean(deleteSavedPrompt)}
                firstButtonRef={(button) => {
                  if (button) rowButtons.current.set(prompt.id, button);
                }}
                onEdit={(button) => {
                  returnFocus.current = button;
                  setEditing(prompt);
                }}
                onDelete={(button) => {
                  returnFocus.current = button;
                  setDeleting(prompt);
                }}
              />
            ))}
          </ul>
        </SettingsSection>
      ))}

      {loaded && personalCount > 0 && !deleteSavedPrompt ? (
        <p className="settings-row__description">Upgrade PwrAgent to delete prompts here.</p>
      ) : null}

      {editing && listSavedPrompts && saveSavedPrompt ? (
        <SavePromptDialog
          desktopApi={{ listSavedPrompts, saveSavedPrompt, deleteSavedPrompt }}
          editing={editing}
          projects={projects ?? []}
          text={editing.body}
          onClose={() => {
            setEditing(undefined);
            returnFocus.current?.focus();
          }}
          onSaved={(saved) => {
            // A rename gives the prompt a new id, and so a new row.
            focusAfterLoad.current = { id: saved.id, fallback: paneOf(returnFocus.current) };
            void load();
          }}
        />
      ) : null}
      {deleting && deleteSavedPrompt ? (
        <DeleteSavedPromptDialog
          prompt={deleting}
          returnFocus={returnFocus}
          onCancel={() => setDeleting(undefined)}
          onDelete={async () => {
            await deleteSavedPrompt({ id: deleting.id });
            focusAfterLoad.current = { id: neighborOf(deleting), fallback: paneOf(returnFocus.current) };
            setDeleting(undefined);
            await load();
          }}
        />
      ) : null}
    </SettingsSectionStack>
  );
}

function SavedPromptRow(props: {
  prompt: SavedPrompt;
  canEdit: boolean;
  canDelete: boolean;
  /** The row's first action button, where focus lands when a neighbor's row goes. */
  firstButtonRef: (button: HTMLButtonElement | null) => void;
  onEdit: (button: HTMLButtonElement) => void;
  onDelete: (button: HTMLButtonElement) => void;
}) {
  const { prompt } = props;
  const personal = prompt.source === "personal";
  return (
    <li className="saved-prompts-settings__row">
      <span className="saved-prompts-settings__text">
        <span className="saved-prompts-settings__name">
          /{prompt.name}
          {personal ? null : <span className="saved-prompts-settings__badge">Repository</span>}
        </span>
        <span className="saved-prompts-settings__summary">{savedPromptSummary(prompt)}</span>
      </span>
      {personal ? (
        <span className="saved-prompts-settings__actions">
          {props.canEdit ? (
            <button
              ref={props.firstButtonRef}
              aria-haspopup="dialog"
              aria-label={`Edit /${prompt.name}`}
              className="button button--secondary"
              type="button"
              onClick={(event) => props.onEdit(event.currentTarget)}
            >
              Edit
            </button>
          ) : null}
          {props.canDelete ? (
            <button
              ref={props.canEdit ? undefined : props.firstButtonRef}
              aria-haspopup="dialog"
              aria-label={`Delete /${prompt.name}`}
              className="button button--secondary"
              type="button"
              onClick={(event) => props.onDelete(event.currentTarget)}
            >
              Delete
            </button>
          ) : null}
        </span>
      ) : (
        <span className="saved-prompts-settings__readonly" title={prompt.filePath}>Edit in the repository</span>
      )}
    </li>
  );
}

function DeleteSavedPromptDialog(props: {
  prompt: SavedPrompt;
  returnFocus: RefObject<HTMLButtonElement | null>;
  onCancel: () => void;
  onDelete: () => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const dialogRef = useModalDialog({
    onClose: () => {
      if (!busy) props.onCancel();
    },
    returnFocus: props.returnFocus,
  });
  return (
    <div className="settings-confirm-modal" role="presentation">
      <div
        ref={dialogRef}
        aria-labelledby="saved-prompt-delete-heading"
        aria-modal="true"
        className="settings-confirm-dialog"
        role="dialog"
      >
        <h2 id="saved-prompt-delete-heading">Delete /{props.prompt.name}?</h2>
        <p>Its file is removed from your prompts folder. Messages already sent with it stay as they are.</p>
        {error ? <p className="settings-row__error" role="alert">{error}</p> : null}
        <div className="settings-confirm-dialog__actions">
          <button className="button button--secondary" disabled={busy} type="button" onClick={props.onCancel}>
            Cancel
          </button>
          <button
            className="button button--danger"
            disabled={busy}
            type="button"
            onClick={() => {
              setBusy(true);
              setError(undefined);
              props.onDelete().catch((cause: unknown) => {
                setError(errorMessage(cause));
                setBusy(false);
              });
            }}
          >
            {busy ? "Deleting…" : "Delete Prompt"}
          </button>
        </div>
      </div>
    </div>
  );
}
