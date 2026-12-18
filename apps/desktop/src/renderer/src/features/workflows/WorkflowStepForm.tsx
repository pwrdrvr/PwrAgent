import { useState } from "react";
import {
  workflowRetryTools, type WorkflowAction, type WorkflowData, type WorkflowGraph, type WorkflowNode,
} from "@pwragent/shared/workflow-graph";
import { workflowEventCatalog } from "@pwragent/shared/workflow-event-catalog";
import { Choice, NamedFields, Numeric, TextField, Toggle, WorkflowValue } from "./WorkflowFields";
import { OptionalNumber, SchemaFields, update } from "./WorkflowSchemas";
import { WorkflowScriptFields, type ScriptContext } from "./WorkflowScriptFields";
import { WorkflowTurnFields } from "./WorkflowTurnFields";
import { actions, newAction } from "./workflow-authoring";
import type { WorkflowEntry } from "./WorkflowCatalog";

type Wait = Extract<WorkflowNode, { type: "wait" }>;
function WaitFields({ node, change }: { node: Wait; change: (value: Wait) => void }) {
  const patch = (fields: Partial<Wait>) => change(update(node, fields));
  const event = workflowEventCatalog.find(item => item.name === node.event);
  return <>
    <Choice label="Wait for" value={node.when} options={{
      timer: "Timer", event: "Filtered event", turn_completed: "Turn completed",
      ci_passed: "CI passed", ci_failed: "CI failed", pr_merged: "Pull request merged",
    }} change={when => patch({
      when: when as Wait["when"], event: when === "event" ? "webhook" : undefined, filter: undefined,
      turnId: when === "turn_completed" ? "" : undefined, delayMs: when === "timer" ? 1000 : undefined,
      prUrl: undefined, headSha: undefined, baseRefName: undefined, workspaceHead: undefined,
    })} />
    {node.when === "event" ? <>
      <Choice label="Event" value={node.event ?? ""} options={workflowEventCatalog.map(item => item.name)}
        change={event => patch({ event })} />
      <small>Only capability-free steps can run with event waits. Filter by exact value using dot paths.</small>
      {event && <small>{Object.entries(event.fields).map(([key, type]) => key + " (" + type + ")").join(" · ")
        || "For example, build.status equals success."}</small>}
      <NamedFields<unknown> label="Filter" value={node.filter ?? {}} limit={32} create={() => ""} change={filter => patch({ filter })}
        render={(path, value, set) => <WorkflowValue label={"Equals " + path} value={value} change={set} primitive />} />
    </> : node.when === "timer" ? <>
      <Numeric label="Delay (ms)" min={1} max={node.timeoutMs - 1} value={node.delayMs ?? 0} change={delayMs => patch({ delayMs })} />
      {Number(node.delayMs) >= node.timeoutMs && <small role="alert">Delay must be shorter than the step timeout.</small>}
    </> : node.when === "turn_completed"
      ? <TextField label="Turn ID" value={node.turnId ?? ""} change={turnId => patch({ turnId })} />
      : <>
        <TextField label="Pull request URL" value={node.prUrl ?? ""} change={v => patch({ prUrl: v || undefined })} />
        <TextField label="Head SHA" value={node.headSha ?? ""} change={v => patch({ headSha: v || undefined })} />
        {node.when === "ci_passed" && <Toggle label="Use workspace head" value={!!node.workspaceHead}
          change={workspaceHead => patch({ workspaceHead, baseRefName: undefined })} />}
        {node.workspaceHead && <TextField label="Base branch" value={node.baseRefName ?? ""}
          change={v => patch({ baseRefName: v || undefined })} />}
      </>}
  </>;
}

type Decision = Extract<WorkflowAction, { type: "decision" }>;
function DecisionFields({ node, change }: { node: Decision; change: (value: WorkflowAction) => void }) {
  const [duplicate, setDuplicate] = useState(false);
  const { args, ports } = node;
  const source = args.name !== undefined ? "name" : args.decisionId !== undefined ? "decisionId" : "definition";
  const input = args.inputs !== undefined ? "inputs" : "input";
  const patch = (fields: WorkflowData) => change({ ...node, args: update(args, fields) });
  return <>
    <div className="wf-controls">
      <Choice label="Decision source" value={source} options={{ name: "Name", decisionId: "ID", definition: "Inline definition" }}
        change={v => patch({ name: undefined, decisionId: undefined, definition: undefined, version: undefined,
          [v]: v === "definition" ? {} : "" })} />
      {source !== "definition" && <>
        <TextField label={source === "name" ? "Decision name" : "Decision ID"} value={String(args[source])}
          change={v => patch({ [source]: v })} />
        <OptionalNumber label="Decision version" value={args.version as number | undefined} change={version => patch({ version })} />
      </>}
    </div>
    {source === "definition" && <WorkflowValue fixed label="Definition" value={args.definition} change={definition => patch({ definition })} />}
    <Toggle label="Batch" value={input === "inputs"} change={on => {
      const path = on ? node.path.replace(/^answers\./, "results.0.answers.")
        : node.path.replace(/^results\.\d+\.answers\./, "answers.");
      const fields = on ? { input: undefined, inputs: [args.input] }
        : { inputs: undefined, input: Array.isArray(args.inputs) && args.inputs.length === 1 ? args.inputs[0] : "$input" };
      change({ ...node, path, args: update(args, fields) });
    }} />
    <WorkflowValue label="Decision input" value={args[input]} change={v => patch({ [input]: v })} />
    <TextField label="Result path" value={node.path} change={path => change({ ...node, path })} />
    <h3>Named ports</h3>
    {ports.map((port, i) => <div className="wf-controls" key={i}>
      <TextField label={"Port " + (i + 1)} value={port} change={v => {
        if (ports.some((item, j) => i !== j && item === v)) { setDuplicate(true); return; }
        setDuplicate(false);
        change({ ...node, ports: ports.map((item, j) => i === j ? v : item) });
      }} />
      <button type="button" disabled={ports.length === 1} onClick={() =>
        change({ ...node, ports: ports.filter((_, j) => i !== j) })}>Remove port and route</button>
    </div>)}
    {duplicate && <small role="alert">Each port needs a unique name.</small>}
    <button type="button" disabled={ports.length >= 64} onClick={() => {
      let n = ports.length + 1;
      while (ports.includes("port" + n)) n++;
      change({ ...node, ports: [...ports, "port" + n] });
    }}>Add port</button>
  </>;
}

type Context = { graph: WorkflowGraph; source?: ScriptContext; catalog: WorkflowEntry[] };
function ActionFields({ node, change, context }: {
  node: WorkflowAction; change: (value: WorkflowAction) => void; context: Context;
}) {
  switch (node.type) {
    case "script": return <WorkflowScriptFields node={node} change={change} source={context.source} />;
    case "agent_turn": return <WorkflowTurnFields node={node} change={change} graph={context.graph} />;
    case "decision": return <DecisionFields node={node} change={change} />;
    case "tool": return <>
      <TextField label="Tool name" value={node.name} change={name => change({ ...node, name })} />
      <small>The owner checks the Agent’s permissions at run time.</small>
      <WorkflowValue label="Arguments" fixed value={node.args ?? {}} change={args => change({ ...node, args: args as WorkflowData })} />
    </>;
  }
}

function RetryFields({ node, change }: { node: Extract<WorkflowNode, { type: "tool" }>; change: (value: WorkflowNode) => void }) {
  const { retry } = node;
  const allowed = workflowRetryTools.includes(node.name);
  if (!allowed && !retry) return <small>Automatic retry is available for {workflowRetryTools.join(", ")}.</small>;
  return <>
    <Toggle label="Automatic retry" value={!!retry} change={on => change(update(node, {
      retry: on ? { maxAttempts: 3, backoff: "exponential", delayMs: 1000 } : undefined,
    }))} />
    {retry && <>
      <div className="wf-controls">
        <Numeric label="Total attempts" value={retry.maxAttempts} min={2} max={10}
          change={maxAttempts => change({ ...node, retry: { ...retry, maxAttempts } })} />
        <Choice label="Backoff" options={["static", "linear", "exponential"]} value={retry.backoff}
          change={v => change({ ...node, retry: { ...retry, backoff: v as typeof retry.backoff } })} />
        <Numeric label="Retry delay (ms)" min={1} max={3600000} value={retry.delayMs}
          change={delayMs => change({ ...node, retry: { ...retry, delayMs } })} />
      </div>
      <small>All attempts share this step’s timeout. Delays are capped at one hour.</small>
    </>}
  </>;
}

export function WorkflowStepForm({ node, change, context }: {
  node: WorkflowNode; change: (value: WorkflowNode) => void; context: Context;
}) {
  switch (node.type) {
    case "approval": return <>
      <TextField label="Approval message" multiline value={node.message} change={message => change({ ...node, message })} />
      <Toggle label="Factory authority" value={node.authority === "factory"}
        change={on => change(update(node, { authority: on ? "factory" : undefined }))} />
    </>;
    case "wait": return <WaitFields node={node} change={change} />;
    case "validate": return <>
      <TextField label="Value path" value={node.path} change={path => change({ ...node, path })} />
      <SchemaFields label="Expected value" value={node.schema} change={schema => change({ ...node, schema })} />
    </>;
    case "match": return <>
      <div className="wf-controls">
        <TextField label="Value path" value={node.path} change={path => change({ ...node, path })} />
        <Choice label="Operator" value={node.op}
          options={{ eq: "Equals", ne: "Does not equal", gt: "Greater than", lt: "Less than", gte: "At least", lte: "At most" }}
          change={v => change({ ...node, op: v as typeof node.op })} />
      </div>
      <WorkflowValue label="Compare with" primitive value={node.value} change={v => change({ ...node, value: v as typeof node.value })} />
    </>;
    case "foreach": return <>
      <div className="wf-controls">
        <TextField label="Items path" value={node.items} change={items => change({ ...node, items })} />
        <Numeric label="Parallel tasks" value={node.concurrency} min={1} max={16}
          change={concurrency => change({ ...node, concurrency })} />
        <Choice label="On failure" value={node.failure} options={{ collect: "Collect · partial route", fail: "Fail · remove partial route" }}
          change={v => change({ ...node, failure: v as typeof node.failure })} />
      </div>
      <Choice label="Action per item" value={node.action.type} options={actions}
        change={v => change({ ...node, action: newAction(v as keyof typeof actions) })} />
      <small>Use $item in arguments to read the current item.</small>
      <ActionFields node={node.action} context={context} change={action => change({ ...node, action })} />
    </>;
    case "sub_workflow": return <>
      <Choice label="Pin latest child version" value="" options={{ "": "Choose a workflow",
        ...Object.fromEntries(context.catalog.filter(entry => entry.slug !== context.graph.slug)
          .map(entry => [entry.slug, entry.slug + " · v" + entry.version])) }}
        change={slug => {
          const entry = context.catalog.find(child => child.slug === slug);
          if (entry) change({ ...node, slug, version: entry.version });
        }} />
      <div className="wf-controls">
        <TextField label="Child workflow" value={node.slug} change={slug => change({ ...node, slug })} />
        <Numeric label="Child version" min={1} value={node.version} change={version => change({ ...node, version })} />
      </div>
      <WorkflowValue label="Arguments" fixed value={node.args ?? {}} change={args => change({ ...node, args: args as WorkflowData })} />
    </>;
    default: return <>
      <ActionFields node={node} context={context} change={action => change({
        id: node.id, timeoutMs: node.timeoutMs, ...(node.alias !== undefined && { alias: node.alias }),
        ...(node.retry && { retry: node.retry }), ...action,
      })} />
      {node.type === "tool" && <RetryFields node={node} change={change} />}
    </>;
  }
}
