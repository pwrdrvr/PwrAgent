import { useCallback, useEffect, useRef, useState } from "react";
import { parseOpenAIDecisionInputSchema, validateOpenAIDecisionInput } from "@pwragent/shared/openai-decisions";
import { scriptConnectorGrant } from "@pwragent/shared/script-tools";
import type { ScriptRunRecord, ScriptConnectorGrant } from "@pwragent/shared/scripts";
import type { ScriptOperationAccess, ScriptTarget, ScriptWorkbenchRequest, ScriptWorkbenchResponse, WritableScope } from "@pwragent/shared/script-workbench";
import { Select } from "../../components/Select";
import { canWrite, counterExample, definition, fields, json, parseObject, publication, scopeNames, type Detail, type Fields } from "./workbench-model";
import { Comparison, ConnectorDiscovery, GrantReport, Metadata, Receipt, Runs, SDK, Versions, type Session } from "./ScriptPanels";
import { Confirm, Services } from "./ScriptServices";
import { offline, useScriptRead } from "./useScriptRead";

type Props = Session & {
  detail?: Detail; owner: string; sdk?: ScriptWorkbenchResponse;
  policy?: ScriptOperationAccess; revoke: () => void;
  setBusy: (busy: boolean) => void; setDirty: (dirty: boolean) => void;
  open: (target?: ScriptTarget, refresh?: boolean) => void;
};
type Review = "Publish" | "Run" | "Restore" | "Retire" | "Copy" | "Discard";
const baseTabs = ["Source", "Permissions", "Test"];

export function ScriptEditor({ detail, api, actor, owner, sdk, policy, setBusy, setDirty, open, revoke }: Props) {
  const item = detail?.item;
  const [tab, select] = useState("Source");
  const [editing, setEditing] = useState(!detail);
  const [form, setForm] = useState(() => fields(detail));
  const [review, setReview] = useState<Review>();
  const [copySlug, setCopySlug] = useState("");
  const [copyScope, setCopyScope] = useState<WritableScope>("agent");
  const [input, setInput] = useState("{}");
  const [fixtures, setFixtures] = useState("{}");
  const [receipt, showReceipt] = useState<{ record: ScriptRunRecord; kind: "test" | "run" }>();
  const [notice, report] = useState("");
  const [error, fail] = useState("");
  const [busy, wait] = useState(false);
  const [conflict, setConflict] = useState<string>();
  const stale = conflict === JSON.stringify([form.scope, form.slug]);
  const [denied, setDenied] = useState(false);
  const pending = useRef(false);
  const access = sdk?.op === "sdk" ? sdk.access : undefined;
  const checked = useCallback(async (request: ScriptWorkbenchRequest) => {
    const response = await api(request).catch(() => offline);
    if (response.op === "error" && response.code === "denied" && item) {
      const recheck = await api({ op: "get", actor, target: publication(item) }).catch(() => offline);
      if (recheck.op !== "get") setDenied(true);
    }
    return response;
  }, [api, actor, item]);
  useEffect(() => {
    if (denied) revoke();
  }, [denied, revoke]);
  const head = useScriptRead(checked, stale && item ? { op: "get", actor, target: { slug: item.slug, scope: item.scope } } : undefined);
  const writable = item && canWrite(item.scope);
  const may = (operation: string) => !!policy?.operations.includes(operation);
  const current = detail && detail.head === item?.version;
  const tabs = [...baseTabs, ...(item ? ["Runs"] : []), ...(writable ? ["Versions"] : []),
    ...(writable && current && !editing ? ["Services"] : [])];
  const session = { actor, api: checked };
  function lock(value: boolean) {
    pending.current = value;
    wait(value);
    setBusy(value);
  }
  function reset() {
    fail("");
    report("");
    showReceipt(undefined);
  }
  function edit(change: Partial<Fields>) {
    reset();
    setForm({ ...form, ...change });
    setDirty(true);
  }
  function declare(name: string) {
    try {
      const c = definition(form).capabilities;
      edit({ grants: json(name === "decisions_invoke" ? { ...c, decisions: true }
        : { ...c, tools: [...new Set([...(c.tools ?? []), name])] }) });
      select("Permissions");
    } catch (err) { fail(String(err)); }
  }
  function stageConnector(grant: ScriptConnectorGrant) {
    try {
      const c = definition(form).capabilities;
      const name = scriptConnectorGrant(grant.connectionId, grant.toolName);
      if (!name) throw Error("Unsupported connector tool name.");
      const rest = c.connectorGrants?.filter(g => g.connectionId !== grant.connectionId || g.toolName !== grant.toolName) ?? [];
      edit({ grants: json({ ...c, tools: [...new Set([...(c.tools ?? []), "call_mcp_tool", name])], connectorGrants: [...rest, grant] }) });
      report("Staged " + grant.toolName + ". Use its schema revision in the tool call.");
    } catch (err) { fail(String(err)); }
  }
  async function submit(request: ScriptWorkbenchRequest) {
    if (pending.current) return;
    lock(true);
    fail("");
    report("");
    const response = await checked(request);
    lock(false);
    switch (response.op) {
      case "error":
        if (response.code === "stale" && request.op === "publish") setConflict(JSON.stringify([request.scope, request.draft.slug]));
        fail(response.message);
        return;
      case "validate": report("Valid · source " + response.sourceHash.slice(0, 12)); return;
      case "test":
      case "run":
        showReceipt({ record: response.record, kind: response.op });
        report((response.op === "test" ? "Fixture " : "Live run ") + response.record.status);
        return;
      case "delete": if (item) open(publication(item), true); return;
      case "publish":
      case "restore":
      case "copy": open(publication(response.item), true); return;
    }
  }
  function checkedInput() {
    const args = parseObject(input, "Input");
    const schema = parseObject(form.schema, "Input schema");
    if (Object.keys(schema).length) {
      const check = parseOpenAIDecisionInputSchema(schema);
      if (!check.ok) throw Error(check.message);
      const validated = validateOpenAIDecisionInput(check.value, args);
      if (!validated.ok) throw Error(validated.message);
    }
    return args;
  }
  function act(action: Review | "Validate" | "Test") {
    setReview(undefined);
    fail("");
    try {
      if (action === "Discard") {
        setDirty(false);
        if (!detail || !item) open();
        else if (stale) {
          // This revision lost the race, so editing it again could only conflict. Open the compared one.
          // An exact revision stays readable if the script is retired meanwhile.
          open(publication(head?.op === "get" ? head.item : item), true);
        } else {
          setEditing(false);
          setForm(fields(detail));
          setConflict(undefined);
          reset();
          select("Source");
        }
      } else if (action === "Validate") {
        void submit({ op: "validate", actor, draft: definition(form) });
      } else if (action === "Test") {
        showReceipt(undefined);
        void submit({ op: "test", actor, draft: definition(form), input: checkedInput(),
          fixtures: parseObject(fixtures, "Fixtures") });
      } else if (action === "Publish") {
        void submit({ op: "publish", actor, draft: definition(form), scope: form.scope, expectedVersion: item?.version ?? 0 });
      } else if (item && detail) {
        const target = publication(item);
        switch (action) {
          case "Retire": void submit({ op: "delete", actor, target }); break;
          case "Restore": void submit({ op: "restore", actor, target, expectedVersion: detail.head }); break;
          case "Copy": void submit({ op: "copy", actor, target, targetSlug: copySlug, targetScope: copyScope }); break;
          case "Run":
            showReceipt(undefined);
            void submit({ op: "run", actor, target, input: checkedInput() });
        }
      }
    } catch (err) { fail(String(err)); }
  }
  function propose(action: Review) {
    try {
      if (action === "Publish") definition(form);
      if (action === "Run") checkedInput();
      setReview(action);
    } catch (err) { fail(String(err)); }
  }
  if (denied) return null;
  const immutable = detail && item && !editing;
  const canRun = immutable && !item.services && !detail.quarantined && detail.head > 0 && may("script_run");
  let capabilities;
  try { capabilities = definition(form).capabilities; } catch { /* Editable JSON can be incomplete. */ }
  return <>
    <div className="sw-heading">
      <div className="sw-flex">
        <h3 className="sw-grow">{item?.name ?? "New script"}</h3>
        {immutable && !!detail.head && <button disabled={busy || !may("script_copy") || !may("script_upsert")} onClick={() => propose("Copy")}>Copy</button>}
        {immutable && writable && current && <button disabled={busy || !may("script_upsert")} className="sw-primary"
          onClick={() => { setEditing(true); select("Source"); setDirty(true); reset(); }}>Edit</button>}
        {editing && <>
          <button disabled={busy} onClick={() => propose("Discard")}>Discard</button>
          <button disabled={busy || !may("script_test")} onClick={() => act("Validate")}>Validate</button>
          <button disabled={busy || stale || !may("script_upsert")} className="sw-primary" onClick={() => propose("Publish")}>Review publish</button>
        </>}
      </div>
      {detail && item && <>
        <code>{item.slug} · {scopeNames[item.scope]} · v{item.version} · {item.revision.slice(0, 12)}</code>
        <small>{item.publication ? item.publication.author + " · " + new Date(item.publication.createdAt).toLocaleString() : "Read-only"}
          {!current && (detail.head ? " · Current v" + detail.head : " · Retired")}</small>
        {!current && !!detail.head && <button disabled={busy} onClick={() => open({ slug: item.slug, scope: item.scope })}>View current version</button>}
        {detail.quarantined && <p role="alert">Quarantined · This revision cannot run live. Inspect the source or restore a trusted version.</p>}
      </>}
      {busy && <p role="status">Waiting for the owner…</p>}
      {notice && <p role="status">{notice}</p>}
      {error && <p role="alert">{error}</p>}
      {stale && !item && <p>Choose a different slug or scope to publish this draft.</p>}
      {stale && head?.op === "error" && <p role="alert">Could not read a current version to compare. The script may be retired.</p>}
      {stale && head?.op === "get" && <details open><summary>Compare current v{head.item.version} with this draft</summary>
        <Comparison from={fields(head)} to={form} /><p>Keep editing or discard this draft to reopen the current version.</p>
      </details>}
      <div role="tablist" aria-label="Script panels" className="sw-tabs">
        {tabs.map((name, i) => <button key={name} id={"sw-tab-" + name} role="tab" aria-selected={tab === name}
          aria-controls="sw-panel" tabIndex={tab === name ? 0 : -1} disabled={busy} onClick={() => select(name)}
          onKeyDown={event => {
            const next = event.key === "ArrowRight" ? i + 1 : event.key === "ArrowLeft" ? i - 1
              : event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1 : undefined;
            if (next === undefined) return;
            event.preventDefault();
            const nextTab = tabs[(next + tabs.length) % tabs.length];
            select(nextTab);
            document.getElementById("sw-tab-" + nextTab)?.focus();
          }}>{name}</button>)}
      </div>
    </div>
    <div id="sw-panel" role="tabpanel" aria-labelledby={"sw-tab-" + tab} className="sw-panel" tabIndex={0}>
      <fieldset disabled={busy}>
        {tab === "Source" && <div className="sw-source">
          <div>
            {!item && form.source === fields().source && !form.actions && form.schema === "{}" &&
              <button onClick={() => edit(counterExample)}>Use counter service example</button>}
            {editing ? <Metadata value={form} edit={edit} existing={!!item} share={policy?.canShare} /> :
              <><p>{item?.description}</p><small>Source hash</small><code>{item?.sourceHash}</code>
                <details><summary>Manifest and immutable revision</summary><pre>{json(item)}</pre></details></>}
            <label>JavaScript source<textarea className="sw-code" readOnly={!editing} value={form.source} spellCheck={false}
              onChange={event => edit({ source: event.target.value })} /></label>
          </div>
          <SDK {...session} definitions={sdk?.op === "sdk" ? sdk.definitions : undefined} access={access} declare={editing ? declare : undefined} />
        </div>}
        {tab === "Permissions" && <>
          {editing && <label>Capabilities JSON<textarea spellCheck={false} rows={8} value={form.grants}
            onChange={event => edit({ grants: event.target.value })} /></label>}
          {policy && <details><summary>Effective script operations</summary>
            <p>{policy.operations.join(", ")}</p>
            <p>{policy.canShare ? "Profile publication available." : "Profile publication requires an unrestricted Full Access Agent."}</p>
          </details>}
          {capabilities && <GrantReport capabilities={capabilities} access={access} />}
          <ConnectorDiscovery {...session} access={access} declare={editing ? stageConnector : undefined} />
          <SDK {...session} definitions={sdk?.op === "sdk" ? sdk.definitions : undefined} access={access} declare={editing ? declare : undefined} />
        </>}
        {tab === "Test" && <>
          <p>Fixture tests use scratch state and mocks. No live tools, model calls or recorded runs.</p>
          <details><summary>Input schema</summary><pre>{form.schema}</pre></details>
          <label>Input JSON<textarea spellCheck={false} rows={5} value={input} onChange={e => { setInput(e.target.value); reset(); }} /></label>
          <label>Fixtures JSON<textarea spellCheck={false} rows={4} value={fixtures} onChange={e => { setFixtures(e.target.value); reset(); }} /></label>
          <p>Supply mockTools by tool name, mockDecisions by decision ID, and mockPrompt as text.</p>
          <div className="sw-flex">
            <button className="sw-primary" disabled={!may("script_test")} onClick={() => act("Test")}>Test fixture</button>
            {immutable && !item.services && <button disabled={!canRun} onClick={() => propose("Run")}>Review live run</button>}
          </div>
          {item?.services && <p>Use Services to run a live action with its schema and state.</p>}
          {sdk?.op === "error" && <p role="alert">{sdk.message}</p>}
          {receipt && <><h4>{receipt.kind === "run" ? "Live receipt" : "Fixture result"}</h4><Receipt record={receipt.record} /></>}
        </>}
        {tab === "Runs" && detail && <Runs {...session} detail={detail} open={open} locked={editing} />}
        {tab === "Versions" && detail && item && canWrite(item.scope) && <>
          <div className="sw-flex">
            {!current && <button disabled={editing || !may("script_restore") || !may("script_upsert")} onClick={() => propose("Restore")}>Restore v{item.version}</button>}
            {current && <button disabled={editing || !may("script_delete")} onClick={() => propose("Retire")}>Retire script</button>}
          </div>
          <Versions {...session} detail={detail} slug={item.slug} scope={item.scope} open={open} locked={editing} />
        </>}
        {tab === "Services" && detail && item && canWrite(item.scope) && <Services {...session} owner={owner}
          detail={detail} scope={item.scope} access={access} policy={policy} lock={lock} />}
      </fieldset>
    </div>
    {review && <Confirm title={review + " " + (item?.slug ?? form.slug)} label={review}
      cancel={() => setReview(undefined)} confirm={() => act(review)}>
      <p>{owner} · {scopeNames[item?.scope ?? form.scope]}</p>
      {item && review !== "Run" && <code>v{item.version} · {item.revision}</code>}
      {review === "Discard" && <p>Discard the unpublished source and permission changes?</p>}
      {review === "Publish" && <>
        <p>Publish a new immutable revision. Workflow pins stay unchanged.</p>
        {item?.services && <p>Publishing revokes existing endpoint tokens. Create new endpoints for this version.</p>}
        {form.scope === "profile" && <p>All Agents in this profile can read this script and its source.</p>}
        <p>Last fixture · {receipt?.kind === "test" ? receipt.record.status : "Not run"}</p>
        {capabilities && <GrantReport capabilities={capabilities} access={access} />}
        <Comparison from={detail ? fields(detail) : { ...fields(), source: "" }} to={form} />
      </>}
      {review === "Copy" && <>
        <p>Publish a separate script with the same source, services and permissions.</p>
        {copyScope === "profile" && <p>All Agents in this profile can read the copied source.</p>}
        <label>New slug<input value={copySlug} onChange={e => setCopySlug(e.target.value)} /></label>
        <label>Target scope<Select value={copyScope} onChange={setCopyScope} options={[
          { value: "agent", label: "Agent" }, { value: "profile", label: "Profile", disabled: !policy?.canShare },
        ]} /></label>
      </>}
      {review === "Run" && item && <>
        <code>v{item.version} · {item.revision}</code><code>Source · {item.sourceHash}</code>
        <p>Live · Owner backend {actor.backend}. The inference adapter, model and cost are resolved at runtime. Tools can modify external systems. State changes persist. Fixtures are ignored.</p>
        <GrantReport capabilities={item.capabilities} access={access} />
        <pre>{input}</pre>
      </>}
      {review === "Retire" && <p>Remove v{item?.version} from the catalog and revoke its endpoint tokens. History stays available. Pinned runs will fail until restored.</p>}
      {review === "Restore" && item && <GrantReport capabilities={item.capabilities} access={access} />}
      {review === "Restore" && <p>Publish v{item?.version} as a new version. This revokes all current endpoint tokens immediately. Existing pins stay unchanged.</p>}
    </Confirm>}
  </>;
}
