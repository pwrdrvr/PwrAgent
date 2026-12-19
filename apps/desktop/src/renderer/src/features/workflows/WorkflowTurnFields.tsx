import type { FactoryModel, FactorySelection } from "@pwragent/shared/turn-routing";
import type { WorkflowAction, WorkflowData, WorkflowGraph } from "@pwragent/shared/workflow-graph";
import { Choice, Numeric, TextField, Toggle, WorkflowValue } from "./WorkflowFields";
import { SchemaFields, TypeFields, update } from "./WorkflowSchemas";
import { answerSchema } from "./workflow-authoring";

type Turn = Extract<WorkflowAction, { type: "agent_turn" }>;
const freshModel = (): FactoryModel => ({ backend: "codex", model: "" });

function ModelFields({ value, change }: { value: FactoryModel; change: (model: FactoryModel) => void }) {
  const patch = (fields: Partial<FactoryModel>) => change(update(value, fields));
  return <div className="wf-controls">
    <TextField label="Backend" hint="codex, claude or acp:…" value={value.backend}
      change={v => patch({ backend: v as FactoryModel["backend"] })} />
    <TextField label="Model" value={value.model} change={model => patch({ model })} />
    <TextField label="Reasoning effort" value={value.reasoningEffort ?? ""}
      change={v => patch({ reasoningEffort: v || undefined })} />
    <Choice label="Speed" value={value.fastMode === undefined ? "tier" : String(value.fastMode)}
      options={{ tier: "Default or service tier", true: "Fast", false: "Standard" }}
      change={v => patch({ fastMode: v === "tier" ? undefined : v === "true", serviceTier: undefined })} />
    {value.fastMode === undefined && <TextField label="Service tier" value={value.serviceTier ?? ""}
      change={v => patch({ serviceTier: v || undefined })} />}
  </div>;
}

function SelectionFields({ value, change }: { value: FactorySelection; change: (selection: FactorySelection) => void }) {
  const { worker, model } = value;
  const patch = (fields: Partial<FactorySelection>) => change(update(value, fields));
  return <>
    <div className="wf-controls">
      <Choice label="Worker" value={worker?.kind ?? ""}
        options={{ "": "Inherit", worker: "Named Agent", role: "Role", unassigned: "Unassigned" }}
        change={kind => patch({ worker: kind === "worker" ? { kind, agent: "" } : kind === "role" ? { kind, role: "" }
          : kind === "unassigned" ? { kind } : undefined })} />
      {worker?.kind === "role" && <TextField label="Role" value={worker.role} change={role => patch({ worker: { kind: "role", role } })} />}
      {worker?.kind === "worker" && <TextField label="Worker Agent" value={worker.agent}
        change={agent => patch({ worker: { kind: "worker", agent } })} />}
      <Choice label="Model selection" value={model?.kind ?? ""}
        options={{ "": "Inherit", profile: "Profile", concrete: "Specific model", group: "Ordered group" }}
        change={kind => patch({ model: kind === "profile" ? { kind, name: "" }
          : kind === "concrete" ? { kind, target: freshModel() }
          : kind === "group" ? { kind, members: [freshModel()] } : undefined })} />
      {model?.kind === "profile" && <TextField label="Profile name" value={model.name}
        change={name => patch({ model: { kind: "profile", name } })} />}
    </div>
    {model?.kind === "concrete" && <ModelFields value={model.target}
      change={target => patch({ model: { kind: "concrete", target } })} />}
    {model?.kind === "group" && <>
      {model.members.map((member, i, members) => <fieldset key={i}>
        <legend>Model {i + 1}</legend>
        <ModelFields value={member} change={next =>
          patch({ model: { kind: "group", members: members.map((m, j) => i === j ? next : m) } })} />
        <button type="button" disabled={!i} onClick={() => {
          const reordered = [...members];
          reordered.splice(i, 1);
          reordered.splice(i - 1, 0, member);
          patch({ model: { kind: "group", members: reordered } });
        }}>Move up</button>
        <button type="button" disabled={members.length === 1}
          onClick={() => patch({ model: { kind: "group", members: members.filter((_, j) => i !== j) } })}>Remove model</button>
      </fieldset>)}
      <button type="button" disabled={model.members.length >= 16}
        onClick={() => patch({ model: { kind: "group", members: [...model.members, freshModel()] } })}>Add model</button>
    </>}
    <TextField label="Selection reason" value={value.reason ?? ""} change={v => patch({ reason: v || undefined })} />
  </>;
}

export function WorkflowTurnFields({ node, graph, change }: {
  node: Turn; graph: WorkflowGraph; change: (action: WorkflowAction) => void;
}) {
  // Switching a union variant must remove the incompatible keys while
  // retaining outer step metadata and any independent answer configuration.
  const patch = (fields: WorkflowData) => change(update(node, fields));
  const route = node.selection ? "selection" : node.target ? "target" : "direct";
  const bindings = node.setupBindings ?? {};
  function binding(name: "template" | "selector") {
    const options = Object.entries(graph.setup ?? {}).filter(([, field]) =>
      field.format === (name === "template" ? "prompt" : "selector") && (field.required || field.default !== undefined));
    if (!options.length && !bindings[name]) return null;
    return <Choice label={"Setup override for " + name} value={bindings[name] ?? ""}
      options={{ "": "None", ...Object.fromEntries(options.map(([key, field]) => [key, field.label + " · " + key])) }}
      change={v => patch({ setupBindings: update(bindings, { [name]: v || undefined }) })} />;
  }
  return <>
    <div className="wf-controls">
      <Choice label="Prompt source" value={node.prompt !== undefined ? "literal" : "template"}
        options={{ literal: "Write a prompt", template: "Saved template" }}
        change={v => patch(v === "literal" ? { template: undefined, vars: undefined, prompt: "",
          setupBindings: update(bindings, { template: undefined }) } : { prompt: undefined, template: "" })} />
      <Numeric label="Estimated cost (USD)" value={node.costUsd} change={costUsd => patch({ costUsd })} />
    </div>
    {node.prompt !== undefined ? <TextField label="Prompt" multiline value={node.prompt} change={prompt => patch({ prompt })} />
      : <>
        <TextField label="Prompt template" value={node.template ?? ""} change={template => patch({ template })} />
        {binding("template")}
        <WorkflowValue fixed label="Prompt variables" value={node.vars ?? {}} change={vars => patch({ vars })} />
      </>}
    <h3>Assignment</h3>
    <Choice label="Route turn by" value={route} options={{ selection: "Factory selection", target: "Agent", direct: "Backend and model" }}
      change={v => patch({
        target: undefined, selection: undefined, backend: undefined, model: undefined, role: undefined,
        reasoningEffort: undefined, serviceTier: undefined, selector: undefined,
        setupBindings: update(bindings, { selector: undefined }),
        ...(v === "target" ? { target: { agent: "" } } : v === "selection" ? { selection: {} }
          : { ...freshModel(), role: "worker", reasoningEffort: "medium" }),
      })} />
    {node.selection ? <SelectionFields value={node.selection} change={selection => patch({ selection })} />
      : node.target ? <TextField label="Target Agent" value={node.target.agent} change={agent => patch({ target: { agent } })} />
      : <>
        <div className="wf-controls">
          {(["backend", "model", "role", "reasoningEffort", "selector", "serviceTier"] as const).map((key, i) =>
            <TextField key={key} label={["Backend", "Model", "Role", "Reasoning effort", "Model selector", "Service tier"][i]!}
              value={node[key] ?? ""} change={v => patch({ [key]: v || (i >= 4 ? undefined : ""),
                ...(key === "selector" && !v && { setupBindings: update(bindings, { selector: undefined }) }) })} />)}
        </div>
        {node.selector && binding("selector")}
      </>}
    <h3>Output</h3>
    <div className="wf-controls">
      <Toggle label="Wait for completion" value={node.waitForCompletion !== false} disabled={!!node.answerSchema || !!node.answerJsonSchema}
        change={waitForCompletion => patch({ waitForCompletion })} />
      <Choice label="Answer format" value={node.answerSchema ? "fields" : node.answerJsonSchema ? "schema" : ""}
        options={{ "": "Text", fields: "Typed fields", schema: "Nested schema" }}
        change={kind => patch({ answerSchema: kind === "fields" ? { summary: "string" } : undefined,
          answerJsonSchema: kind === "schema" ? answerSchema() : undefined, ...(kind && { waitForCompletion: true }) })} />
    </div>
    {node.answerSchema && <TypeFields label="Answer field" value={node.answerSchema} change={answerSchema => patch({ answerSchema })} />}
    {node.answerJsonSchema && <SchemaFields label="Answer" value={node.answerJsonSchema} change={answerJsonSchema => patch({ answerJsonSchema })} />}
    {(node.answerSchema || node.answerJsonSchema) && <small>Ask for JSON matching these fields. Read the validated value from .answer.</small>}
  </>;
}
