import { useState } from "react";
import type { ScriptCapabilities, ScriptRunRecord } from "@pwragent/shared/scripts";
import type { ScriptAccessReport, ScriptOwner, ScriptTarget, ScriptWorkbenchApi, WritableScope } from "@pwragent/shared/script-workbench";
import { scriptConnectorGrant } from "@pwragent/shared/script-tools";
import { Select } from "../../components/Select";
import { useScriptRead } from "./useScriptRead";
import { ScriptStepHistory } from "./ScriptStepHistory";
import { changes, effects, fields, json, publication, type Detail, type Fields } from "./workbench-model";

export type Session = { actor: ScriptOwner; api: ScriptWorkbenchApi };

export function Comparison({ from, to }: { from: Fields; to: Fields }) {
  const { source: oldSource, ...before } = from;
  const { source: newSource, ...after } = to;
  const delta = changes(oldSource, newSource);
  return <>
    <h4>Source · line {delta.line}</h4>
    {!delta.removed.length && !delta.added.length && <p>Source unchanged</p>}
    {!!delta.removed.length && <pre className="sw-minus">{delta.removed.map(line => "− " + line).join("\n")}</pre>}
    {!!delta.added.length && <pre className="sw-plus">{delta.added.map(line => "+ " + line).join("\n")}</pre>}
    {(Object.keys(before) as (keyof typeof before)[]).map(key => before[key] !== after[key] &&
      <div key={key}><b>{key}</b><pre>− {before[key]}{"\n"}+ {after[key]}</pre></div>)}
  </>;
}

export function GrantReport({ capabilities, access }: { capabilities: ScriptCapabilities; access?: ScriptAccessReport }) {
  const tools = new Set(access?.tools);
  const connections = new Map(access?.connectors.map(entry => [entry.connectionId, entry]));
  return <>
    <p>Declared effects · {access ? "Agent mode " + access.mode : "Effective grants unavailable"}</p>
    {!effects(capabilities).length && <p>No capabilities declared.</p>}
    {effects({ ...capabilities, tools: [], connectorGrants: [] }).map(effect => <div key={effect}>{effect}</div>)}
    {capabilities.tools?.filter(name => !name.startsWith("mcp__")).map(name =>
      <div className="sw-row" key={name}><code>{name}</code>
        <small>{!access ? "Unknown" : tools.has(name) ? "Allowed by role and mode · checked again at invocation" : "Unavailable"}</small>
      </div>)}
    {(!!capabilities.connectorGrants?.length || capabilities.tools?.includes("call_mcp_tool")) &&
      <p>Connector calls are unavailable in desktop runs and service actions. Earlier effects can still take place before a call fails.</p>}
    {capabilities.connectorGrants?.map(grant => {
      const server = connections.get(grant.connectionId);
      const id = scriptConnectorGrant(grant.connectionId, grant.toolName);
      return <div className="sw-row" key={id}>
        <b>External · {grant.connectionId} / {grant.toolName}</b>
        <code>{grant.schemaRevision}</code>
        <small>{!access ? "Unknown" : !server ? "Not selected or unavailable" :
          !tools.has("call_mcp_tool") || !access.operations.includes("script_run")
            || (server.grants && (!id || !server.grants.includes(id))) ? "Role denied" : "Selected · available only in a live Agent turn"}</small>
      </div>;
    })}
  </>;
}

export function SDK({ actor, api, access, declare, definitions }: Session & {
  access?: ScriptAccessReport; declare?: (name: string) => void; definitions?: string;
}) {
  const [query, setQuery] = useState("");
  const [tool, setTool] = useState("");
  const result = useScriptRead(api, tool ? { actor, op: "sdk", tool } : undefined);
  const matches = access?.tools.filter(name => name.includes(query.toLowerCase())) ?? [];
  return <aside className="sw-sdk">
    <h4>Script SDK</h4>
    <p>Discovery grants no access. Live calls recheck permissions.</p>
    {definitions && <details><summary>Base declarations</summary><pre>{definitions}</pre></details>}
    <input type="search" aria-label="Find callable tools" placeholder="Find callable tools" value={query}
      onChange={e => setQuery(e.target.value)} />
    <div className="sw-tools">
      {matches.map(name => <button key={name} aria-pressed={tool === name} onClick={() => setTool(name)}>{name}</button>)}
      {!matches.length && <p>No matching tools</p>}
    </div>
    {result?.op === "error" && <p role="alert">{result.message}</p>}
    {result?.op === "sdk" && <>
      <b>{tool}</b>
      {declare && <button onClick={() => declare(tool)}>Add to draft</button>}
      {result.tool && <>
        <p>{result.tool.description}</p>
        <code>{result.tool.usage}</code>
        <small>{result.tool.outputDescription}</small>
        <details><summary>Tool input schema</summary><pre>{json(result.tool.inputSchema)}</pre></details>
      </>}
      <pre>{result.definitions}</pre>
    </>}
  </aside>;
}

export function Metadata({ value, edit, existing, share }: {
  value: Fields; edit: (patch: Partial<Fields>) => void; existing: boolean; share?: boolean;
}) {
  return <>
    <div className="sw-flex">
      <label>Name<input value={value.name} onChange={e => edit({ name: e.target.value })} /></label>
      <label>Slug<input disabled={existing} value={value.slug} placeholder="my-script" onChange={e => edit({ slug: e.target.value })} /></label>
      <label>Scope<Select disabled={existing} value={value.scope} onChange={scope => edit({ scope })}
        options={[{ value: "agent", label: "Agent" }, { value: "profile", label: "Profile", disabled: !share }]} /></label>
      <label>Timeout (ms)<input inputMode="numeric" value={value.timeoutMs || ""}
        onChange={e => edit({ timeoutMs: Number(e.target.value) })} /></label>
    </div>
    <label>Description<input value={value.description} onChange={e => edit({ description: e.target.value })} /></label>
    <label>Input schema<textarea rows={4} spellCheck={false} value={value.schema} onChange={e => edit({ schema: e.target.value })} /></label>
    <label>Services · optional JSON<textarea rows={4} spellCheck={false} value={value.actions}
      placeholder='{"objectVersion":1,"actions":[{"name":"read","inputSchema":{"type":"object"},"outputSchema":{"type":"object"},"expose":["api"]}]}'
      onChange={e => edit({ actions: e.target.value })} /></label>
    <p>For service actions keep the top-level input schema empty. Read ctx.input.action, args and object. Return value and optional state.</p>
  </>;
}

export function Versions({ api, actor, detail, slug, scope, open, locked }: Session & {
  detail?: Detail; slug: string; scope: WritableScope; open: (target: ScriptTarget) => void; locked: boolean;
}) {
  const [before, setBefore] = useState<number>();
  const [compare, setCompare] = useState<ScriptTarget>();
  const history = useScriptRead(api, { op: "history", actor, scope, slug, beforeVersion: before });
  const other = useScriptRead(api, compare && { op: "get", actor, target: compare });
  return <>
    <h3>Published versions</h3>
    {history?.op === "error" && <p role="alert">{history.message}</p>}
    {other?.op === "error" && <p role="alert">{other.message}</p>}
    {detail && other?.op === "get" && <>
      <h4>v{other.item.version} → v{detail.item.version}</h4>
      <Comparison from={fields(other)} to={fields(detail)} />
    </>}
    {!history && <p role="status">Loading history…</p>}
    {history?.op === "history" && <>
      {history.items.map(row => <div key={row.revision} className="sw-row">
        <div className="sw-flex"><b>v{row.version}{row.active ? " · Current" : ""}</b>
          <code>{row.revision.slice(0, 12)}</code>
          <button disabled={locked} onClick={() => open(publication(row))}>Open v{row.version}</button>
          {detail && <button disabled={row.version === detail.item.version} onClick={() => setCompare(publication(row))}>Compare v{row.version}</button>}
        </div>
        {row.publication && <small>{row.publication.author} · {new Date(row.publication.createdAt).toLocaleString()}
          {row.publication.fromRevision && " · From " + row.publication.fromRevision.slice(0, 12)}</small>}
      </div>)}
      {before && <button onClick={() => setBefore(undefined)}>Newest</button>}
      {history.next && <button onClick={() => setBefore(history.next)}>Older</button>}
    </>}
  </>;
}

const money = (micros?: number) => micros === undefined ? "Unavailable" : "$" + (micros / 1e6).toFixed(6);

export function Receipt({ record }: { record: ScriptRunRecord & { savedMicros?: number } }) {
  const spend = record.decisionSpend;
  return <div className="sw-row">
    <b>{record.status} · {record.durationMs} ms</b>
    <small>{record.toolCallCount} tools · {record.decisionCallCount} decisions · {record.agentPromptCount} prompts</small>
    <code>{record.runId}</code>
    {record.parentRunId && <p>Parent run · {record.parentRunId}</p>}
    <ScriptStepHistory steps={record.steps} />
    <p>Measured decisions {money(spend?.measuredMicros)} · Estimated decisions {money(spend?.estimatedMicros)}</p>
    <p>Estimated savings {money(record.savedMicros)} · Prompt cache savings {money(spend?.promptCacheSavedMicros)}</p>
    {record.error && <p role="alert">{record.error}</p>}
    {!!record.logs.length && <pre>{record.logs.join("\n")}</pre>}
    {record.result !== undefined && <pre>{json(record.result)}</pre>}
    {!!record.routes?.length && <details><summary>Routing</summary><pre>{json(record.routes)}</pre></details>}
  </div>;
}

export function Runs({ api, actor, detail, open, locked }: Session & {
  detail: Detail; open: (target: ScriptTarget) => void; locked: boolean;
}) {
  const [revision, refresh] = useState(0);
  const runs = useScriptRead(api, { op: "runs", actor, target: publication(detail.item) }, revision);
  return <>
    <div className="sw-flex"><h3>Recent runs</h3><button onClick={() => refresh(n => n + 1)}>Refresh runs</button></div>
    <p>Latest 100 in this project · Estimated savings use the regular baseline. Cache savings are already reflected in measured spend.</p>
    {!runs && <p role="status">Loading runs…</p>}
    {runs?.op === "error" && <p role="alert">{runs.message}</p>}
    {runs?.op === "runs" && (!runs.items.length ? <p>No saved runs. Fixture tests stay local.</p>
      : runs.items.map(record => <article key={record.runId}>
        <button disabled={locked || !record.revision} onClick={() => open({
          slug: record.slug, scope: detail.item.scope, version: record.version, revision: record.revision, sourceHash: record.sourceHash,
        })}>Source v{record.version} · {record.revision?.slice(0, 12) ?? "Missing digest"}</button>
        <Receipt record={record} />
      </article>))}
  </>;
}

export function ConnectorDiscovery({ actor, api, access, declare }: Session & {
  access?: ScriptAccessReport; declare?: (grant: import("@pwragent/shared/scripts").ScriptConnectorGrant) => void;
}) {
  const [selected, setSelected] = useState("");
  const [generation, refresh] = useState(0);
  const [query, filter] = useState("");
  const response = useScriptRead(api, selected ? { actor, op: "connector", connectionId: selected } : undefined, generation);
  const results = response?.op === "connector"
    ? response.grants.filter(g => g.toolName.toLowerCase().includes(query.toLowerCase())) : [];
  return <>
    <h4>Selected connectors</h4>
    {!access ? <p>Connectors appear once script SDK access is confirmed.</p>
      : !access.connectors.length ? <p>No selected connectors available.</p> :
      <p>Find tools contacts the selected server for its catalog. No script source or inputs are sent.</p>}
    {access?.connectors.map(c => <div className="sw-row" key={c.connectionId}>
      <b>{c.name}</b><code>{c.connectionId}</code>
      <button aria-pressed={selected === c.connectionId} onClick={() => { setSelected(c.connectionId); refresh(n => n + 1); filter(""); }}>
        Find tools on {c.name}
      </button>
    </div>)}
    {selected && !response && <p role="status">Reading tools…</p>}
    {response?.op === "error" && <p role="alert">{response.message}</p>}
    {response?.op === "connector" && <>
      <label>Filter connector tools<input type="search" value={query} onChange={e => filter(e.target.value)} /></label>
      {!results.length && <p>No matching tools in the current role.</p>}
      {results.length > 50 && <p>First 50 results. Narrow the filter to see more.</p>}
      {results.slice(0, 50).map(g => <div key={g.toolName} className="sw-row">
        <b>{g.toolName}</b><code>{g.schemaRevision}</code>
        {declare && <button onClick={() => declare(g)}>Stage grant</button>}
      </div>)}
    </>}
    <p>Connector calls require a live Agent turn, an approved tool and the pinned schema revision.</p>
  </>;
}
