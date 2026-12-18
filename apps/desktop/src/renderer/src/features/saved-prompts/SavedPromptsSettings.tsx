import { PromptLibrary } from "./PromptLibrary";
import { useCallback, useEffect, useId, useMemo, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import type { BackendSummary } from "@pwragent/shared/contracts/backend";
import { savedPromptSummary, type SavedPrompt } from "@pwragent/shared/saved-prompts";
import type { DesktopApi } from "../../lib/desktop-api";
import { isNavigationPreviewCancelled, useNavigationSettingsPreview } from "../../lib/navigation-settings-preview";
import { useModalDialog } from "../../lib/useModalDialog";
import { SettingsPanelHead, SettingsSection, SettingsSectionStack } from "../settings/SettingsLayout";
import { ModelSelectorsSettings } from "./ModelSelectorsSettings";
import { PromptPreview } from "./PromptVariablesEditor";
import { SavePromptDialog } from "./SavePrompt";
import { groupSavedPrompts, type SavedPromptsProject } from "./saved-prompts-groups";
import { isStockOverride, stockPromptRows, type StockPrompt, type StockPromptRow } from "./stock-prompts";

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
 *
 * Below them, the stock prompts Forge workflows run, each of which one of
 * your prompts can replace, and the model selectors those workflows and
 * scripts ask for.
 */
export function SavedPromptsSettings(props: { desktopApi?: DesktopApi; backends?: readonly BackendSummary[] }) {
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
  const [restoring, setRestoring] = useState<SavedPrompt>();
  const [customizing, setCustomizing] = useState<{ stock: StockPrompt; copy: boolean }>();
  const [previewing, setPreviewing] = useState<StockPromptRow>();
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

  // An override is listed with the stock prompt it replaces, not twice.
  const groups = useMemo(
    () => groupSavedPrompts((loaded?.prompts ?? []).filter((prompt) => !isStockOverride(prompt)), projects ?? []),
    [loaded, projects],
  );
  const stockRows = useMemo(() => stockPromptRows(loaded?.prompts ?? []), [loaded]);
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
        help="Type / in the composer, then → to pick one. Your prompts are Markdown files in the prompts folder of your PwrAgent home, shared by every profile. A project's repository prompts come from its .agents/prompts folder. Stock prompts and model selectors are what Forge workflows and scripts run."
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

      {/* Stock prompts ship with PwrAgent, so they show while personal
          prompts load; Customize and Restore wait for the list that says
          which ones are overridden. */}
      {desktopApi?.factoryPrompt ? (
        <PromptLibrary command={desktopApi.factoryPrompt} listAgents={desktopApi.listAppUpdateNoticeAgents}
          onChange={() => void load()} copy={(name, button) => {
            const row = stockRows.find(item => item.stock.name === name);
            if (!row) return;
            returnFocus.current = button;
            setCustomizing({ stock: row.stock, copy: true });
          }} />
      ) : <SettingsSection
        title="Stock prompts"
        sectionId="saved-prompts-stock"
        chip={`${stockRows.length}`}
        description="Customize a prompt for every project. Restore the stock version by deleting your override. Repository prompts cannot override these instructions."
      >
        <ul className="saved-prompts-settings__rows">
          {stockRows.map((row) => (
            <StockPromptRowView
              key={row.stock.name}
              canDelete={Boolean(loaded && deleteSavedPrompt)}
              canSave={Boolean(loaded && saveSavedPrompt)}
              firstButtonRef={(button) => {
                if (button) rowButtons.current.set(`stock:${row.stock.name}`, button);
              }}
              row={row}
              onCopy={(button) => {
                returnFocus.current = button;
                setCustomizing({ stock: row.stock, copy: true });
              }}
              onCustomize={(button) => {
                returnFocus.current = button;
                if (row.override) setEditing(row.override);
                else setCustomizing({ stock: row.stock, copy: false });
              }}
              onPreview={(button) => {
                returnFocus.current = button;
                setPreviewing(row);
              }}
              onRestore={(button) => {
                returnFocus.current = button;
                setRestoring(row.override);
              }}
            />
          ))}
        </ul>
      </SettingsSection>}

      <ModelSelectorsSettings backends={props.backends} factoryRouting={desktopApi?.factoryRouting} />

      {loaded && personalCount > 0 && !deleteSavedPrompt ? (
        <p className="settings-row__description">Upgrade PwrAgent to delete prompts here.</p>
      ) : null}

      {editing && listSavedPrompts && saveSavedPrompt ? (
        <SavePromptDialog
          desktopApi={{ listSavedPrompts, saveSavedPrompt, deleteSavedPrompt }}
          editing={editing}
          projects={projects ?? []}
          stockOverride={isStockOverride(editing) ? editing.name : undefined}
          text={editing.body}
          onClose={() => {
            setEditing(undefined);
            returnFocus.current?.focus();
          }}
          onSaved={(saved) => {
            // A rename gives the prompt a new id, and so a new row. An
            // override's row is its stock prompt's.
            focusAfterLoad.current = {
              id: isStockOverride(saved) ? `stock:${saved.name}` : saved.id,
              fallback: paneOf(returnFocus.current),
            };
            void load();
          }}
        />
      ) : null}
      {customizing && listSavedPrompts && saveSavedPrompt ? (
        <SavePromptDialog
          desktopApi={{ listSavedPrompts, saveSavedPrompt, deleteSavedPrompt }}
          description={customizing.stock.description}
          name={customizing.copy ? `${customizing.stock.name}-copy` : undefined}
          projects={projects ?? []}
          stockOverride={customizing.copy ? undefined : customizing.stock.name}
          text={customizing.stock.body}
          variables={customizing.stock.variables}
          onClose={() => {
            setCustomizing(undefined);
            returnFocus.current?.focus();
          }}
          onSaved={(saved) => {
            focusAfterLoad.current = {
              id: customizing.copy ? saved.id : `stock:${customizing.stock.name}`,
              fallback: paneOf(returnFocus.current),
            };
            void load();
          }}
        />
      ) : null}
      {previewing ? (
        <StockPromptDialog
          returnFocus={returnFocus}
          row={previewing}
          onClose={() => setPreviewing(undefined)}
        />
      ) : null}
      {restoring && deleteSavedPrompt ? (
        <DeleteSavedPromptDialog
          confirmLabel="Restore Stock"
          detail="Your version's file is removed from your prompts folder, and Forge workflows run the stock prompt again."
          heading={`Restore stock /${restoring.name}?`}
          prompt={restoring}
          returnFocus={returnFocus}
          onCancel={() => setRestoring(undefined)}
          onDelete={async () => {
            await deleteSavedPrompt({ id: restoring.id, expectedVersion: restoring.version });
            focusAfterLoad.current = { id: `stock:${restoring.name}`, fallback: paneOf(returnFocus.current) };
            setRestoring(undefined);
            await load();
          }}
        />
      ) : null}
      {deleting && deleteSavedPrompt ? (
        <DeleteSavedPromptDialog
          prompt={deleting}
          returnFocus={returnFocus}
          onCancel={() => setDeleting(undefined)}
          onDelete={async () => {
            await deleteSavedPrompt({ id: deleting.id, expectedVersion: deleting.version });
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
  heading?: string;
  detail?: string;
  confirmLabel?: string;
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
        <h2 id="saved-prompt-delete-heading">{props.heading ?? `Delete /${props.prompt.name}?`}</h2>
        <p>{props.detail ?? "Its file is removed from your prompts folder. Messages already sent with it stay as they are."}</p>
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
            {busy ? "Deleting…" : props.confirmLabel ?? "Delete Prompt"}
          </button>
        </div>
      </div>
    </div>
  );
}

function StockPromptRowView(props: {
  row: StockPromptRow;
  canSave: boolean;
  canDelete: boolean;
  firstButtonRef: (button: HTMLButtonElement | null) => void;
  onPreview: (button: HTMLButtonElement) => void;
  onCustomize: (button: HTMLButtonElement) => void;
  onCopy: (button: HTMLButtonElement) => void;
  onRestore: (button: HTMLButtonElement) => void;
}) {
  const { stock, override } = props.row;
  return (
    <li className="saved-prompts-settings__row">
      <span className="saved-prompts-settings__text">
        <span className="saved-prompts-settings__name">
          /{stock.name}
          {override ? (
            <span className="saved-prompts-settings__badge saved-prompts-settings__badge--override">Customized</span>
          ) : (
            <span className="saved-prompts-settings__badge">Stock</span>
          )}
        </span>
        <span className="saved-prompts-settings__summary">
          {override ? `Your version runs. ${savedPromptSummary(override)}` : stock.description}
        </span>
      </span>
      <span className="saved-prompts-settings__actions">
        <button
          ref={props.firstButtonRef}
          aria-haspopup="dialog"
          aria-label={`Preview stock /${stock.name}`}
          className="button button--secondary"
          type="button"
          onClick={(event) => props.onPreview(event.currentTarget)}
        >
          Preview
        </button>
        {props.canSave ? (
          <button
            aria-haspopup="dialog"
            aria-label={override ? `Edit your /${stock.name}` : `Customize /${stock.name}`}
            className="button button--secondary"
            type="button"
            onClick={(event) => props.onCustomize(event.currentTarget)}
          >
            {override ? "Edit" : "Customize"}
          </button>
        ) : null}
        {override && props.canDelete ? (
          <button
            aria-haspopup="dialog"
            aria-label={`Restore stock /${stock.name}`}
            className="button button--secondary"
            type="button"
            onClick={(event) => props.onRestore(event.currentTarget)}
          >
            Restore
          </button>
        ) : null}
        {!override && props.canSave ? (
          <button
            aria-haspopup="dialog"
            aria-label={`Copy /${stock.name} as a new prompt`}
            className="button button--secondary"
            type="button"
            onClick={(event) => props.onCopy(event.currentTarget)}
          >
            Copy
          </button>
        ) : null}
      </span>
    </li>
  );
}

/** A stock prompt as shipped, filled with test values. */
function StockPromptDialog(props: {
  row: StockPromptRow;
  returnFocus: RefObject<HTMLButtonElement | null>;
  onClose: () => void;
}) {
  const headingId = useId();
  const { stock, override } = props.row;
  const dialogRef = useModalDialog({ onClose: props.onClose, returnFocus: props.returnFocus });
  return createPortal(
    <div className="settings-confirm-modal" role="presentation">
      <div
        ref={dialogRef}
        aria-labelledby={headingId}
        aria-modal="true"
        className="settings-confirm-dialog save-prompt-dialog"
        role="dialog"
        tabIndex={-1}
      >
        <h2 id={headingId}>Stock /{stock.name}</h2>
        <p>
          {stock.description}
          {override ? " Your customized version runs in its place." : null}
        </p>
        <PromptPreview body={stock.body} variables={stock.variables} />
        <div className="settings-confirm-dialog__actions">
          <button className="button button--secondary" type="button" onClick={props.onClose}>Close</button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
