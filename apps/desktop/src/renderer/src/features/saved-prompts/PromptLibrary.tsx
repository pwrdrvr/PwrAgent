import { useEffect, useId, useMemo, useRef, useState } from "react";
import type {
  PromptCommand, PromptCommandResult, PromptDefinition, PromptMode, PromptRevision, PromptScope,
} from "@pwragent/shared/prompt-template";
import { PromptRevisionDetails } from "./PromptRevisionDetails";
import { copyText } from "../../lib/copy-text";
import { Select } from "../../components/Select";
import type { DesktopApi } from "../../lib/desktop-api";
import { SettingsSection } from "../settings/SettingsLayout";
import { useSettingsDraft } from "../settings/useSettingsDraft";
import { useUnsavedSettingsChanges } from "../settings/UnsavedSettingsChanges";
import { PromptVariablesEditor } from "./PromptVariablesEditor";
import { variableDrafts, variablesFromDrafts } from "./prompt-variables";

type Command = NonNullable<DesktopApi["factoryPrompt"]>;
type Catalog = Extract<PromptCommandResult, { prompts: unknown }>;
type Preview = Extract<PromptCommandResult, { text: string }>;
type Actor = NonNullable<PromptCommand["actor"]> & { name: string };
type History = Extract<PromptCommandResult, { history: unknown }>;
const modes = [
  { value: "render", label: "Use template" },
  { value: "fallback", label: "Continue search" },
  { value: "skip", label: "Skip dispatch" },
] as const;

function message(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

export function PromptLibrary({ command, listAgents, onChange, copy }: {
  command: Command;
  listAgents: DesktopApi["listAppUpdateNoticeAgents"];
  onChange: () => void;
  copy: (name: string, button: HTMLButtonElement) => void;
}) {
  const [agents, setAgents] = useState<Actor[]>([]);
  const [agent, setAgent] = useState("");
  const [project, setProject] = useState("");
  const [scope, setScope] = useState<PromptScope>("global");
  const [name, setName] = useState("merge-resolve");
  const [keyInput, setKeyInput] = useState("");
  const [catalog, setCatalog] = useState<Catalog>();
  const [saved, setSaved] = useState<PromptDefinition>();
  const [history, setHistory] = useState<History>();
  const [cursors, setCursors] = useState<string[]>([]);
  const [copied, setCopied] = useState<string>();
  const [inspected, setInspected] = useState<Extract<PromptCommandResult, { snapshot?: unknown }>>();
  const [values, setValues] = useState("{}");
  const [event, setEvent] = useState("");
  const [preview, setPreview] = useState<Preview>();
  const [conflict, setConflict] = useState<PromptDefinition>();
  const [missingReason, setMissingReason] = useState(false);
  const reasonHint = useId();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<"delete" | PromptRevision>();
  const [refresh, setRefresh] = useState(0);
  const [variableEdits, setVariableEdits] = useState<ReturnType<typeof variableDrafts>>();
  const [reason, setReason] = useState("");
  const reasonField = useRef<HTMLInputElement>(null);
  const actor = agents.find(a => JSON.stringify([a.backend, a.threadId]) === agent);
  const call = useMemo(() => (action: PromptCommand["action"], args: Record<string, unknown>) =>
    command({ action, args, project: project || undefined,
      actor: actor && { backend: actor.backend, threadId: actor.threadId } }), [command, actor, project]);
  const savedVariables = useMemo(() => variableDrafts(saved?.variables), [saved]);
  const variables = variablesFromDrafts(variableEdits ?? savedVariables);
  const draft = useSettingsDraft({ body: saved?.body ?? "", description: saved?.description ?? "", mode: saved?.mode ?? "render" });
  const dirty = draft.dirty || !!variableEdits;
  const locked = busy || dirty || !!pending;
  const revision = saved?.scope === scope && saved.source === "personal" ? saved.version : "new";
  const readOnly = saved?.source === "repository";
  const changed = () => {
    setError("");
    setPreview(undefined);
  };
  const discard = () => {
    draft.discard();
    setVariableEdits(undefined);
    setReason("");
    setMissingReason(false);
    setConflict(undefined);
    setPending(undefined);
    setInspected(undefined);
    changed();
  };
  useEffect(() => {
    let current = true;
    void listAgents?.().then(rows => {
      if (current) setAgents(rows.map(({ backend, threadId, name }) => ({ backend, threadId, name })));
    }, e => { if (current) setError(message(e)); });
    return () => { current = false; };
  }, [listAgents]);

  useEffect(() => {
    let current = true;
    setBusy(true);
    setError("");
    setHistory(undefined);
    setCursors([]);
    setCopied(undefined);
    setSaved(undefined);
    setPreview(undefined);
    setInspected(undefined);
    setReason("");
    setMissingReason(false);
    setConflict(undefined);
    setEvent("");
    void (async () => {
      const list = await call("list", { includeShadowed: true });
      if (!current || !("prompts" in list)) return;
      setCatalog(list);
      const exact = list.prompts.find(p => p.name === name && p.scope === scope);
      const stock = list.prompts.find(p => p.name === name && p.scope === "builtin");
      const [entry, timeline] = await Promise.all([
        exact || stock ? call("get", { name, scope: exact ? scope : "global" }) : undefined,
        call("history", { name, scope }),
      ]);
      if (!current) return;
      if (entry && "body" in entry) setSaved(entry);
      if ("history" in timeline) setHistory(timeline);
    })().catch(e => { if (current) setError(message(e)); }).finally(() => { if (current) setBusy(false); });
    return () => { current = false; };
  }, [call, name, scope, refresh]);

  async function perform(work: () => Promise<void>) {
    if (busy) return false;
    setBusy(true);
    setError("");
    try {
      await work();
      return true;
    } catch (e) {
      setError(message(e));
      return false;
    } finally {
      setBusy(false);
    }
  }

  function pageHistory(pages: string[]) {
    void perform(async () => {
      const next = await call("history", { name, scope, before: pages.at(-1) });
      if ("history" in next) {
        setInspected(undefined);
        setCursors(pages);
        setHistory(next);
      }
    });
  }

  function spec() {
    if (variables.error) throw new Error(variables.error);
    return { ...draft.values, variables: variables.variables };
  }

  function save() {
    if (!reason.trim()) {
      setMissingReason(true);
      reasonField.current?.focus();
      return Promise.resolve(false);
    }
    return perform(async () => {
      const args = { name, scope, reason, expectedVersion: revision };
      try {
        if (pending === "delete") await call("delete", args);
        else if (pending) await call("restore", { ...args, version: pending.version });
        else await call("upsert", { ...args, ...spec() });
      } catch (error) {
        if (message(error).includes("Prompt changed")) {
          const current = await call("get", { name, scope }).catch(() => undefined);
          if (current && "body" in current && current.source === "personal") setConflict(current);
        }
        throw error;
      }
      discard();
      setRefresh(n => n + 1);
      onChange();
    });
  }
  useUnsavedSettingsChanges(dirty || pending ? { label: "Prompt template", save, discard } : undefined);

  function render(withDraft: boolean) {
    setPreview(undefined);
    void perform(async () => {
      let vars: unknown;
      try {
        vars = JSON.parse(values);
      } catch {
        throw new Error("Sample values must be a JSON object.");
      }
      const args = { name: name.endsWith("*") ? event.trim() : name, vars };
      if (!args.name) throw new Error("Enter an exact event key to preview this rule.");
      const result = await call("preview", withDraft ? {
        ...args, body: draft.values.body, variables: spec().variables, scope, draftKey: name, mode: draft.values.mode,
      } : args);
      if ("text" in result) setPreview(result);
    });
  }

  const names = [...new Set([name, ...catalog?.prompts.map(p => p.name) ?? []])].sort();
  const stock = catalog?.prompts.some(p => p.name === name && p.scope === "builtin");
  return (
    <SettingsSection title="Workflow prompts" sectionId="saved-prompts-stock" chip={String(names.length)}
      description="Exact keys win before broader wildcards. At each key, runs check Agent, repository, then global overrides.">
      <div className="prompt-library">
        <div className="prompt-library__fields">
          <label>Resolve for
            <Select className="settings-select" disabled={locked} value={agent}
              options={[{ value: "", label: "Global only" }, ...agents.map(a => ({
                value: JSON.stringify([a.backend, a.threadId]), label: a.name + " · " + a.backend + " · " + a.threadId.slice(-8),
              }))]} onChange={v => { setAgent(v); setProject(""); setScope("global"); setCatalog(undefined); }} />
          </label>
          {actor && <label>Project
            <Select className="settings-select" disabled={locked} value={project}
              options={[{ value: "", label: "Agent context" }, ...(catalog?.projects ?? []).map(path => ({ value: path, label: path }))]}
              onChange={setProject} />
          </label>}
          <label>Edit scope
            <Select<PromptScope> className="settings-select" disabled={locked} value={scope}
              options={[{ value: "global", label: "Global" }, { value: "repository", label: "Repository", disabled: !actor },
                { value: "agent", label: "Agent", disabled: !actor }]} onChange={setScope} />
          </label>
        </div>
        <div className="prompt-library__fields">
          <label>Prompt key
            <Select className="settings-select" disabled={locked} value={name} onChange={setName}
              options={names.map(key => ({ value: key, label: key }))} />
          </label>
          <label>Open another key
            <input className="settings-input" placeholder="pr.review.*" disabled={locked} value={keyInput}
              onChange={e => setKeyInput(e.target.value)} />
          </label>
          <button type="button" className="button button--secondary" disabled={locked || !keyInput.trim()}
            onClick={() => { setName(keyInput.trim()); setKeyInput(""); }}>Open key</button>
        </div>
        {!actor && <span>Choose an Agent to edit its prompts or those of a linked project.</span>}
        {dirty && <span>Save or discard the draft to switch prompts.</span>}
        {busy && <span role="status">Working…</span>}
        {error && <p className="settings-row__error" role="alert">{error}</p>}
        {!history && !busy && <button type="button" className="button button--secondary" onClick={() => setRefresh(n => n + 1)}>Retry</button>}
        {history && <>
          <div className="prompt-library__fields">
            <label>Action
              <Select<PromptMode> className="settings-select" value={draft.values.mode} options={[...modes]}
                disabled={busy || readOnly || !!pending} onChange={v => { draft.set("mode", v); changed(); }} />
            </label>
            <span>{readOnly ? "Read-only checkout file" : revision === "new" ? "New override" : "Editing " + revision.slice(0, 12)}</span>
            {stock && <button type="button" className="button button--secondary" disabled={locked}
              onClick={e => copy(name, e.currentTarget)}>Copy stock</button>}
          </div>
          {draft.values.mode === "render" ? <>
            <label>Description
              <input className="settings-input" disabled={busy || readOnly || !!pending} value={draft.values.description}
                onChange={e => { draft.set("description", e.target.value); changed(); }} />
            </label>
            <label>Template source
              <textarea className="settings-input" rows={5} disabled={busy || readOnly || !!pending} value={draft.values.body}
                onChange={e => { draft.set("body", e.target.value); changed(); }} />
            </label>
            <span>Use {"{{pr.number}}"} for a value or {"{{> rules}}"} to include another template.</span>
            <PromptVariablesEditor body={draft.values.body} disabled={busy || readOnly || !!pending}
              drafts={variableEdits ?? savedVariables} error={variables.error} onChange={edits => { setVariableEdits(edits); changed(); }} />
          </> : <span>{draft.values.mode === "skip" ? "Runs skip this step. No model call." : "Runs keep looking in the next scope or wildcard."}</span>}
          {name.endsWith("*") && <label>Test event key
            <input className="settings-input" value={event} disabled={busy} onChange={e => { setEvent(e.target.value); changed(); }} />
          </label>}
          <label>Sample values (JSON)
            <textarea className="settings-input" rows={2} value={values} disabled={busy} onChange={e => { setValues(e.target.value); changed(); }} />
          </label>
          <div className="prompt-library__actions">
            <button type="button" className="button button--secondary" disabled={busy} onClick={() => render(false)}>Preview effective</button>
            <button type="button" className="button button--secondary" disabled={busy || readOnly} onClick={() => render(true)}>Preview draft</button>
          </div>
          {preview && <div>
            <div role="status">{preview.errors.length ? "Preview blocked" : preview.receipt.skipped
              ? "Skipped · no model call" : "Rendered " + preview.text.length + " characters"}</div>
            {preview.receipt.selections.map(s => <div key={s.key}>{s.key} · {s.scope} · {s.version}</div>)}
            {preview.errors.map(e => <div key={e} className="settings-row__error">{e}</div>)}
            {!preview.errors.length && !preview.receipt.skipped && <>
              {preview.missing.length > 0 && <span>Empty optional values · {preview.missing.join(", ")}</span>}
              <pre>{preview.text}</pre>
              <code>SHA-256 {preview.receipt.digest}</code>
            </>}
          </div>}
          {!readOnly && <>
            {conflict && <div>
              <strong>Latest saved version · {conflict.version.slice(0, 12)}</strong>
              <pre>{conflict.body}</pre>
              <button type="button" className="button button--secondary" disabled={busy}
                onClick={() => {
                  setSaved(conflict);
                  setConflict(undefined);
                  changed();
                }}>Keep edits on latest version</button>
            </div>}
            {pending && pending !== "delete" && <span>Restore {pending.version.slice(0, 12)} as a new revision. History is kept.</span>}
            <label>Reason for change
              <input className="settings-input" ref={reasonField} disabled={busy} maxLength={512} value={reason}
                aria-invalid={missingReason} aria-describedby={missingReason ? reasonHint : undefined}
                onChange={e => { setReason(e.target.value); setMissingReason(false); }} />
            </label>
            {missingReason && <span className="settings-row__error" id={reasonHint} role="alert">Enter a reason for the change.</span>}
            <div className="prompt-library__actions">
              <button type="button" className="button button--primary" disabled={busy} onClick={() => void save()}>
                {pending === "delete" ? "Confirm reset" : pending ? "Confirm restore " + pending.version.slice(0, 12) : "Save " + scope + " override"}
              </button>
              {dirty || pending ? <button type="button" className="button button--secondary" disabled={busy} onClick={discard}>Discard</button>
                : revision !== "new" && <button type="button" className="button button--secondary" disabled={busy}
                  onClick={() => setPending("delete")}>Reset override…</button>}
              <button type="button" className="button button--secondary" disabled={locked} onClick={() => setRefresh(n => n + 1)}>Reload</button>
            </div>
            {pending === "delete" && <span>Reset removes this override. History and built-in defaults stay available.</span>}
          </>}
          <strong>History · {scope}</strong>
          {!history.history.length && <span>No changes recorded for this key.</span>}
          <ul className="saved-prompts-settings__rows">
          {history.history.map(row => <li className="prompt-library__actions" key={row.version}>
            <span>{new Date(row.timestamp).toLocaleString()} · {row.author} · {row.reason} · {row.version}
              {row.deleted ? " · Reset" : row.version === revision ? " · Current" : row.restoredFrom ? " · Restored" : ""}</span>
            <button type="button" className="button button--secondary" onClick={() => {
              void copyText(row.version).then(() => setCopied(row.version), () => setError("Select the revision to copy it."));
            }}>{copied === row.version ? "Copied" : "Copy revision"}</button>
            {!row.deleted && <button type="button" className="button button--secondary" disabled={busy}
              onClick={() => void perform(async () => {
                const entry = await call("get", { name, scope, version: row.version });
                if (!("snapshot" in entry) || !entry.snapshot || entry.version !== row.version) throw new Error("Revision unavailable.");
                setInspected(entry);
              })}>Inspect</button>}
          </li>)}
          </ul>
          {inspected?.snapshot && <div>
            <PromptRevisionDetails version={inspected.version} snapshot={inspected.snapshot} />
            {!readOnly && inspected.version !== revision && <button type="button" className="button button--secondary" disabled={locked}
              onClick={() => { setPending(inspected); reasonField.current?.focus(); }}>Restore revision…</button>}
          </div>}
          {(history.next || cursors.length > 0) && <div className="prompt-library__actions">
            <button type="button" className="button button--secondary" aria-disabled={busy || !history.next}
              onClick={() => { if (!busy && history.next) pageHistory([...cursors, history.next]); }}>Older changes</button>
            <button type="button" className="button button--secondary" aria-disabled={busy || !cursors.length}
              onClick={() => { if (!busy && cursors.length) pageHistory(cursors.slice(0, -1)); }}>Newer changes</button>
          </div>}
        </>}
      </div>
    </SettingsSection>
  );
}
