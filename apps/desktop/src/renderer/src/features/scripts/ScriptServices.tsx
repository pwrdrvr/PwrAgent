import { useState } from "react";
import type { ScriptServiceRequest, ScriptServiceResponse } from "@pwragent/shared/script-services";
import type { ScriptAccessReport, ScriptOperationAccess, WritableScope } from "@pwragent/shared/script-workbench";
import { Select } from "../../components/Select";
import { useModalDialog } from "../../lib/useModalDialog";
import { GrantReport, type Session } from "./ScriptPanels";
import { json, parseObject, type Detail } from "./workbench-model";
import { offline, useScriptRead } from "./useScriptRead";

export function Confirm({ title, children, confirm, cancel, label }: {
  title: string; children: React.ReactNode; confirm: () => void; cancel: () => void; label: string;
}) {
  const ref = useModalDialog({ onClose: cancel, initialFocus: "dialog" });
  return <div className="sw-cover">
    <div className="sw-confirm" tabIndex={-1} role="dialog" aria-modal="true" aria-labelledby="sw-confirm" ref={ref}>
      <h3 id="sw-confirm">{title}</h3>
      {children}
      <div className="sw-flex"><button onClick={cancel}>Cancel</button>
        <button className="sw-primary" onClick={confirm}>{label}</button></div>
    </div>
  </div>;
}

type ServiceAction = Exclude<ScriptServiceRequest, { op: "list" }>;

export function Services({ api, actor, owner, detail, scope, access, policy, lock }: Session & {
  owner: string; detail: Detail; scope: WritableScope; access?: ScriptAccessReport;
  lock: (busy: boolean) => void; policy?: ScriptOperationAccess;
}) {
  const { slug, revision, services } = detail.item;
  const target = { slug, revision, scope };
  const actions = services?.actions ?? [];
  const [action, choose] = useState(actions[0]?.name ?? "");
  const [key, setKey] = useState("");
  const [args, setArgs] = useState("{}");
  const [after, page] = useState<string>();
  const [refresh, reload] = useState(0);
  const [confirmation, confirm] = useState<{ workspace: string; request: ServiceAction }>();
  const pending = confirmation?.request;
  const [result, show] = useState<ScriptServiceResponse>();
  const [error, report] = useState("");
  const canRead = policy?.operations.includes("script_get") && policy.operations.includes("script_run");
  const data = useScriptRead(api, canRead ? { actor, op: "services", request: { ...target, op: "list", after } } : undefined, refresh);
  const workspace = data?.op === "services" ? data.workspace : undefined;
  const list = data?.op === "services" && data.result.op === "list" ? data.result : undefined;
  const selected = actions.find(entry => entry.name === action);
  const missingDelete = !policy?.operations.includes("script_delete");
  const object = services?.objectVersion !== undefined;
  const method = { action, ...(object && { key }) };
  function review(request?: ServiceAction) {
    confirm(request && workspace ? { request, workspace } : undefined);
  }
  async function send(request: ServiceAction, expectedWorkspace = workspace) {
    if (!expectedWorkspace) return;
    review(undefined);
    lock(true);
    show(undefined);
    report("");
    const response = await api({ actor, op: "services", workspace: expectedWorkspace, request }).catch(() => offline);
    lock(false);
    if (response.op === "error") {
      report(response.message);
    } else if (response.op === "services") {
      show(response.result);
      if (request.op !== "inspect") reload(n => n + 1);
    }
  }
  return <>
    <h3>API and objects</h3>
    <p>Inspecting state and calling actions require script_get and script_run. Creating or rotating a token requires unrestricted Full Access.</p>
    {!canRead ? <p role="alert">Service access unavailable for this Agent.</p>
      : !data && <p role="status">Reading services…</p>}
    {data?.op === "error" && <p role="alert">{data.message}</p>}
    {error && <p role="alert">{error}</p>}
    {/* The only copy of a new token. A list that fails to reload hides it only on a refusal. */}
    {!(data?.op === "error" && data.code === "denied") && result && <section className="sw-notice" role="status">
      {"token" in result ? <>
        <strong>Save this bearer token now. It appears only once.</strong>
        <code>{result.api.url}</code><code>{result.token}</code>
      </> : result.op === "inspect" ? <pre>{result.object ? json(result.object) : "No saved object"}</pre>
        : result.op === "call" ? <pre>{json(result.value)}</pre> : <b>Completed · {result.op}</b>}
      <button onClick={() => show(undefined)}>Dismiss</button>
    </section>}
    {selected ? <>
      <div className="sw-flex">
        <label>Action<Select options={actions.map(({ name }) => ({ label: name, value: name }))} value={action} onChange={choose} /></label>
        {object && <label>Object key<input value={key} onChange={e => setKey(e.target.value)} /></label>}
      </div>
      <p>{selected.description} · Exposed to {selected.expose?.join(", ") || "owner only"}</p>
      <details><summary>Input and output schema</summary><pre>{json(selected)}</pre></details>
      <label>Action arguments<textarea rows={4} value={args} onChange={e => setArgs(e.target.value)} /></label>
      <div className="sw-flex">
        <button disabled={!workspace || detail.quarantined || (object && !key)} onClick={() => {
          try { review({ ...target, ...method, op: "call", args: parseObject(args, "Arguments") }); }
          catch (err) { report(String(err)); }
        }}>Review action</button>
        {selected.expose?.includes("api") && <button disabled={!workspace || detail.quarantined || !policy?.canShare || (object && !key)}
          onClick={() => review({ ...target, ...method, op: "create" })}>Create endpoint</button>}
      </div>
    </> : <p>Declare actions in the script metadata to make methods available.</p>}
    <h4>Endpoints</h4>
    {list && !list.apis.length && <p>No endpoints</p>}
    {list?.apis.map(entry => <div className="sw-row" key={entry.id}>
      <b>{entry.action} · {entry.key} {entry.enabled ? "Enabled" : "Disabled"}</b>
      <code>{entry.url}</code><small>{entry.revision} · {new Date(entry.createdAt).toLocaleString()}</small>
      <div className="sw-flex">
        {entry.enabled && <>
          <button disabled={!policy?.canShare || revision !== entry.revision}
            onClick={() => review({ ...target, op: "rotate", id: entry.id })}>Rotate token</button>
          <button onClick={() => review({ ...target, op: "disable", id: entry.id })}>Disable</button>
        </>}
        <button onClick={() => review({ ...target, op: "delete", id: entry.id })}>Delete endpoint</button>
      </div>
    </div>)}
    <h4>Objects</h4>
    {missingDelete && !!list?.objects.length && <p>This Agent needs script_delete to destroy an object.</p>}
    {list && !list.objects.length && <p>No saved objects</p>}
    {list?.objects.map(row => <div key={row.key} className="sw-row">
      <b>{row.key} · v{row.version}</b><small>{row.bytes} bytes · {new Date(row.updatedAt).toLocaleString()}</small>
      <div className="sw-flex">
        <button onClick={() => void send({ ...target, op: "inspect", key: row.key })}>Inspect</button>
        <button disabled={missingDelete} onClick={() => review({ ...target, op: "destroy", key: row.key })}>Destroy object</button>
      </div>
    </div>)}
    {after && <button onClick={() => page(undefined)}>First page</button>}
    {list?.next && <button onClick={() => page(list.next)}>More objects</button>}
    {pending && <Confirm title={"Confirm " + pending.op} cancel={() => review(undefined)}
      confirm={() => void send(pending, confirmation.workspace)} label={pending.op === "call" ? "Run" : "Confirm " + pending.op}>
      <p>{owner} · v{detail.item.version}</p>
      <pre>{json(pending)}</pre>
      {pending.op === "destroy" && <p>This permanently removes state and disables endpoints for this key.</p>}
      {pending.op === "rotate" && <p>The existing token stops working immediately.</p>}
      {(pending.op === "call" || pending.op === "create") && <>
        <code>Source · {detail.item.sourceHash}</code>
        <p>Owner backend {actor.backend}. The inference adapter, model and cost are resolved at runtime.</p>
        <p>{pending.op === "create" ? "A local bearer endpoint can execute this action." : "This action runs live."}
          {" "}It can change state and call external services.</p>
        <GrantReport capabilities={detail.item.capabilities} access={access} />
      </>}
    </Confirm>}
  </>;
}
