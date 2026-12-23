import { useMemo, useState } from "react";
import { buildThreadIdentityKey } from "@pwragent/shared/contracts/navigation";
import type { ScriptScope } from "@pwragent/shared/scripts";
import type { ScriptOwner, ScriptTarget, ScriptWorkbenchApi } from "@pwragent/shared/script-workbench";
import { Select } from "../../components/Select";
import type { DesktopApi } from "../../lib/desktop-api";
import { useModalDialog } from "../../lib/useModalDialog";
import { useNavigationQueryResource } from "../../lib/useNavigationQueryResource";
import type { ScriptWorkbenchPin } from "./open-script-workbench";
import { canWrite, filterScripts, publication, scopeNames } from "./workbench-model";
import { useScriptRead } from "./useScriptRead";
import { Versions } from "./ScriptPanels";
import { ScriptEditor } from "./ScriptEditor";
import "./scripts.css";

const identity = (actor: ScriptOwner) => buildThreadIdentityKey(actor.backend, actor.threadId);
type Work = ScriptTarget | "new" | { retired: string; scope: "agent" | "profile" };

export default function ScriptWorkbench({ desktopApi, api, pin, close }: {
  desktopApi: DesktopApi; api: ScriptWorkbenchApi; pin?: ScriptWorkbenchPin; close: () => void;
}) {
  const [actor, setActor] = useState(pin?.actor);
  const [filter, setFilter] = useState("");
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [discard, setDiscard] = useState(false);
  const dismiss = () => {
    if (discard) setDiscard(false);
    else if (!busy && dirty) setDiscard(true);
    else if (!busy) close();
  };
  const dialog = useModalDialog({ onClose: dismiss });
  const inventory = useNavigationQueryResource({
    desktopApi, active: true, request: {
      protocol: 2, consumer: "settings", query: { kind: "messaging-threads", agentOnly: true, filter }, pageSize: 100,
    },
  });
  const page = inventory.state?.page;
  const owners = (page?.entries ?? []).flatMap(({ row }) => row.agent && !row.federation
    ? [{ actor: { backend: row.source, threadId: row.id }, label: row.agent.name + " · " + row.source + " · " + row.id.slice(-8),
      value: buildThreadIdentityKey(row.source, row.id) }] : []);
  if (actor && !owners.some(entry => entry.value === identity(actor))) {
    owners.push({ actor, label: actor.backend + " · " + actor.threadId.slice(-8), value: identity(actor) });
  }
  const owner = owners.find(entry => entry.value === (actor && identity(actor)));
  return <div className="sw-scrim">
    <div role="dialog" aria-modal="true" aria-labelledby="sw-title" className="sw" ref={dialog}>
      <header className="sw-bar">
        <h2 id="sw-title">Scripts</h2>
        {(filter || page?.nextCursor) && <input type="search" aria-label="Filter script owners" value={filter}
          disabled={busy || dirty || !!pin?.actor} onChange={event => setFilter(event.target.value)} />}
        <label>Owner <Select value={owner?.value ?? ""} disabled={busy || dirty || !!pin?.actor}
          options={[{ value: "", label: "Choose a local Agent" }, ...owners]}
          onChange={value => setActor(owners.find(entry => entry.value === value)?.actor)} /></label>
        <span className="sw-grow" />
        {dirty && <strong>Unpublished draft</strong>}
        <button type="button" disabled={busy} onClick={dismiss}>{pin ? "Back to workflow" : "Close"}</button>
      </header>
      {discard && <div className="sw-notice" role="alert">
        Closing discards this draft.
        <button onClick={() => setDiscard(false)}>Keep editing</button>
        <button disabled={busy} onClick={close}>Discard and close</button>
      </div>}
      {/* Inventory rows build a new actor each render. Reads key on identity, so pass the selected one. */}
      {owner && actor ? <OwnerWorkspace key={owner.value} actor={actor} owner={owner.label} api={api} pin={pin}
        locked={dirty || busy} setDirty={value => { setDirty(value); setDiscard(false); }} setBusy={setBusy} />
        : <div className="sw-empty"><h3>{page && !owners.length ? "No matching local Agents" : "Choose a script owner"}</h3>
          <p>{pin ? "Select the Agent that owns this workflow to verify the pinned revision."
            : "Choose a local Agent to browse private scripts, shared publications and read-only starters."}</p>
          {page && !owners.length && !filter && <p>Create an Agent in a local thread to get started.</p>}
        </div>}
    </div>
  </div>;
}

function OwnerWorkspace({ api, actor, owner, pin, locked, setDirty, setBusy }: {
  api: ScriptWorkbenchApi; actor: ScriptOwner; owner: string; pin?: ScriptWorkbenchPin; locked: boolean;
  setDirty: (dirty: boolean) => void; setBusy: (busy: boolean) => void;
}) {
  const invalidPin = !!pin && pin.version === undefined && !pin.digest;
  const [revoked, hide] = useState(false);
  const [target, setTarget] = useState<Work | undefined>(() => !invalidPin && pin ? {
    slug: pin.scriptId, version: pin.version, revision: pin.digest, scope: pin.scope, sourceHash: pin.sourceHash,
  } : undefined);
  const [generation, refresh] = useState(0);
  const [selection, choose] = useState(0);
  const [scope, setScope] = useState<ScriptScope>();
  const [pages, setPages] = useState<string[]>([]);
  const [query, setQuery] = useState("");
  const [retired, setRetired] = useState("");
  const list = useScriptRead(api, { op: "list", actor, scope, after: pages.at(-1) }, generation);
  const rows = useMemo(() => filterScripts(list?.op === "list" ? list.items : [], query), [list, query]);
  const detail = useScriptRead(api, target && target !== "new" && "slug" in target ? { op: "get", actor, target } : undefined, selection + generation);
  const permissions = useScriptRead(api, { op: "access", actor }, generation);
  const policy = permissions?.op === "access" ? permissions.access : undefined;
  const sdk = useScriptRead(api, policy?.operations.includes("script_sdk") ? { op: "sdk", actor } : undefined, generation);
  const open = (next?: Work, reload = false) => {
    hide(false);
    setDirty(next === "new");
    setTarget(next);
    choose(n => n + 1);
    if (reload) refresh(n => n + 1);
  };
  return <div className="sw-layout">
    <aside className="sw-catalog">
      <div className="sw-filter">
        <div className="sw-flex">
          <button className="sw-primary" disabled={locked || !policy?.operations.includes("script_upsert")} onClick={() => open("new")}>New script</button>
          <button disabled={locked} onClick={() => refresh(n => n + 1)}>Refresh</button>
        </div>
        <div className="sw-flex" role="group" aria-label="Script scope">
          {([undefined, "agent", "profile", "builtin", "repository"] as const).map(kind =>
            <button key={kind ?? "all"} aria-pressed={scope === kind} onClick={() => { setScope(kind); setPages([]); }}>
              {kind ? scopeNames[kind] : "All"}
            </button>)}
        </div>
        <input type="search" value={query} aria-label="Find scripts on this page" placeholder="Find scripts on this page"
          onChange={event => setQuery(event.target.value)} />
      </div>
      <div className="sw-rows">
        {!list && <p role="status">Loading scripts…</p>}
        {list?.op === "error" && <p role="alert">{list.message}</p>}
        {list?.op === "list" && !rows.length && <p>No scripts on this page. Try another scope or create a script.</p>}
        {rows.map(item => <button key={item.scope + item.slug} disabled={locked}
          aria-pressed={detail?.op === "get" && detail.item.scope === item.scope && detail.item.slug === item.slug}
          onClick={() => open(publication(item))}>
          <span><b>{item.name}</b> · v{item.version}</span>
          <code>{item.slug}</code>
          <small>{scopeNames[item.scope]}{!canWrite(item.scope) && " · Read-only"}
            {!!item.capabilities.tools?.length && " · " + item.capabilities.tools.length + " tools"}
            {item.services && " · Services"}</small>
        </button>)}
      </div>
      <footer>
        <div className="sw-flex">
          <small>{rows.length} shown · Page {pages.length + 1}</small>
          {!!pages.length && <button onClick={() => setPages(pages.slice(0, -1))}>Previous</button>}
          {list?.op === "list" && list.next && <button onClick={() => setPages([...pages, list.next!])}>Next</button>}
        </div>
        {(scope === "agent" || scope === "profile") && <form className="sw-flex" onSubmit={event => {
          event.preventDefault();
          if (!locked && retired) open({ retired, scope });
        }}>
          <input aria-label="Retired script slug" placeholder="Open retired slug" value={retired} onChange={e => setRetired(e.target.value)} />
          <button disabled={locked || !retired || !policy?.operations.includes("script_history")}>Open history</button>
        </form>}
      </footer>
    </aside>
    <section className="sw-content" aria-label="Script details">
      {pin && <div className="sw-notice">Workflow pin · {pin.scriptId} {pin.version === undefined ? pin.digest?.slice(0, 12) : "v" + pin.version}. Publishing leaves this pin unchanged.</div>}
      {permissions?.op === "error" && <p role="alert">{permissions.message}</p>}
      {revoked ? <p role="alert">Source hidden. Check this Agent’s current permissions.</p>
        : invalidPin && !target ? <p role="alert">This workflow step has no verifiable revision.</p>
        : target && target !== "new" && "retired" in target
          ? <div className="sw-panel"><h3>{target.retired}</h3>
            <Versions key={target.scope + target.retired} api={api} actor={actor} slug={target.retired}
              scope={target.scope} open={open} locked={locked} /></div>
        : !target ? <div className="sw-empty"><h3>Select a script</h3><p>Inspect a revision, copy a starter or test a draft.</p></div>
        : target === "new" || detail?.op === "get"
          ? <ScriptEditor key={JSON.stringify([target, generation])} api={api} actor={actor} owner={owner}
            detail={target !== "new" && detail?.op === "get" ? detail : undefined}
            sdk={sdk} policy={policy} open={open} setDirty={setDirty} setBusy={setBusy}
            revoke={() => { open(undefined, true); hide(true); }} />
          : detail?.op === "error" ? <p role="alert">{detail.message}</p> : <p role="status">Verifying revision…</p>}
    </section>
  </div>;
}
