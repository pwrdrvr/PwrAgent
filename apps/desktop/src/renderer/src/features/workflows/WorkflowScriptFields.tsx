import { useEffect, useState } from "react";
import type { WorkflowAction, WorkflowData } from "@pwragent/shared/workflow-graph";
import type { ScriptSummary, ScriptWorkbenchApi, ScriptOwner } from "@pwragent/shared/script-workbench";
import type { WorkflowPin } from "@pwragent/shared/workflow-setup";
import { openScriptWorkbench } from "../scripts/open-script-workbench";
import { Choice, TextField, Toggle, WorkflowValue } from "./WorkflowFields";
import { OptionalNumber, SchemaFields, update } from "./WorkflowSchemas";
import { answerSchema, pickedScript, workflowActions, type ScriptPicks } from "./workflow-authoring";
import { WorkflowRead } from "./workflow-draft";

export type ScriptSource = { api: ScriptWorkbenchApi; actor: ScriptOwner };
export type ScriptContext = ScriptSource & { picks: ScriptPicks; remember: (item: ScriptSummary) => void };
type Script = Extract<WorkflowAction, { type: "script" }>;

function PinPicker({ source, select }: { source: ScriptSource; select: (item: ScriptSummary) => void }) {
  const [read] = useState(() => new WorkflowRead());
  const [state, setState] = useState<{ items: ScriptSummary[]; next?: string; busy?: boolean; error?: string }>({ items: [] });
  useEffect(() => () => read.invalidate(), [read]);
  function load(after?: string) {
    setState({ ...state, busy: true, error: undefined });
    void read.load(source.api({ op: "list", actor: source.actor, after }), response => {
      if (response.op === "list") setState({ items: after ? [...state.items, ...response.items] : response.items, next: response.next ?? "" });
      else setState({ ...state, error: response.op === "error" ? response.message : "Script list unavailable." });
    }, () => setState({ ...state, error: "Could not load scripts." }));
  }
  return <div className="wf-tools">
    <button type="button" disabled={state.busy} onClick={() => load()}>{state.busy ? "Loading scripts…" : "Browse scripts"}</button>
    {!!state.items.length && <Choice label="Pin a script" value=""
      options={{ "": "Choose a revision", ...Object.fromEntries(state.items.map((item, index) =>
        ["item-" + index, item.slug + " · " + item.scope + " · v" + item.version + " · " + item.revision.slice(0, 10)])) }}
      change={v => { if (v) select(state.items[Number(v.slice(5))]!); }} />}
    {state.next && <button type="button" disabled={state.busy} onClick={() => load(state.next)}>Load more scripts</button>}
    {!state.busy && state.items.length === 0 && state.next === "" && <small>No scripts available.</small>}
    {state.error && <span role="alert">{state.error}</span>}
  </div>;
}

export function WorkflowScriptFields({ node, change, source }: {
  node: Script; change: (node: Script) => void; source?: ScriptContext;
}) {
  const [unavailable, setUnavailable] = useState(false);
  const picked = pickedScript(node, source?.picks);
  const available = workflowActions(picked);
  const { pin, args = {} } = node;
  const patch = (fields: Partial<Script>) => change(update(node, fields));
  const patchPin = (fields: Partial<WorkflowPin>) => { if (pin) patch({ pin: update(pin, fields) }); };
  const model = node.slug === "workflow-model" && node.inference === "bounded";
  const arg = (fields: WorkflowData) => patch({ args: update(args, fields) });
  return <>
    {source && <PinPicker source={source} select={item => {
      const { slug, revision, sourceHash, scope, version } = item;
      source.remember(item);
      patch({ slug, pin: { revision, sourceHash, scope, version } });
    }} />}
    {!!available?.length && <>
      <Choice label="Service action" value={String(args.action ?? "")} options={{ "": "Choose an action",
        ...Object.fromEntries(available.map(action => [action.name, action.name])) }}
        change={action => arg({ action: action || undefined, args: args.args ?? {} })} />
      {picked?.services?.objectVersion !== undefined && <TextField label="Object key" value={String(args.key ?? "")}
        change={key => arg({ key })} />}
      <small>Supply action parameters in Arguments under args.</small>
    </>}
    <div className="wf-controls">
      <TextField label="Script slug" value={node.slug} change={slug => patch({ slug })} />
      <Toggle label="Pin revision" value={!!pin} change={on => patch(on ? { pin: { revision: "" } }
        : { pin: undefined, inference: undefined, answerJsonSchema: undefined })} />
    </div>
    {pin && <>
      <div className="wf-controls">
        <Choice label="Script scope" value={pin.scope ?? ""}
          options={{ "": "Resolve at run time", agent: "Agent", profile: "Profile", builtin: "Built-in", repository: "Repository" }}
          change={v => patchPin({ scope: v as WorkflowPin["scope"] || undefined })} />
        <OptionalNumber label="Script version" value={pin.version} change={version => patchPin({ version })} />
        <Toggle label="Bounded inference" value={!!node.inference}
          change={on => patch(on ? { inference: "bounded" } : { inference: undefined, answerJsonSchema: undefined })} />
      </div>
      <TextField label="Revision" hint="64-character digest" value={pin.revision} change={revision => patchPin({ revision })} />
      <TextField label="Source hash" value={pin.sourceHash ?? ""} change={v => patchPin({ sourceHash: v || undefined })} />
      <button type="button" disabled={!source || !node.slug || !/^[a-f0-9]{64}$/.test(pin.revision)
        || (pin.sourceHash !== undefined && !/^[a-f0-9]{64}$/.test(pin.sourceHash))
        || (pin.version !== undefined && (!Number.isSafeInteger(pin.version) || pin.version < 1))}
        onClick={() => setUnavailable(!openScriptWorkbench({
          scriptId: node.slug, digest: pin.revision, actor: source?.actor, scope: pin.scope,
          ...(pin.version !== undefined && { version: pin.version }),
          ...(pin.sourceHash !== undefined && { sourceHash: pin.sourceHash }),
        }))}>Open pinned script</button>
      {unavailable && <p role="alert">Scripts workbench unavailable in this window.</p>}
    </>}
    {model && <>
      <TextField label="Model prompt" multiline value={String(args.prompt ?? "")} change={prompt => arg({ prompt })} />
      <div className="wf-controls">
        <TextField label="Model selector" value={String(args.selector ?? "")} change={v => arg({ selector: v || undefined })} />
        <OptionalNumber label="Maximum tokens" value={args.maxTokens as number | undefined} change={maxTokens => arg({ maxTokens })} />
      </div>
      <small>Reference input data in Arguments. The model returns .text{node.answerJsonSchema ? " and .answer" : ""}.</small>
    </>}
    {node.inference && <Toggle label="Extract structured answer" value={!!node.answerJsonSchema}
      change={on => patch({ answerJsonSchema: on ? answerSchema() : undefined })} />}
    {node.answerJsonSchema && <>
      <small>Ask for JSON matching this schema in the prompt.</small>
      <SchemaFields label="Answer" value={node.answerJsonSchema} change={answerJsonSchema => patch({ answerJsonSchema })} />
    </>}
    <WorkflowValue fixed label="Arguments" value={args} change={value => patch({ args: value as WorkflowData })} />
  </>;
}
