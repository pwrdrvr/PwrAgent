import type { WorkflowGraph, WorkflowJsonSchema } from "@pwragent/shared/workflow-graph";
import type { WorkflowField } from "@pwragent/shared/workflow-setup";
import { Choice, initialValue, NamedFields, Numeric, TextField, Toggle, WorkflowValue } from "./WorkflowFields";

export function update<T extends object>(value: T, fields: Partial<T>): T {
  const result = { ...value, ...fields };
  for (const key of Object.keys(fields) as (keyof T)[]) {
    if (result[key] === undefined) delete result[key];
  }
  return result;
}

export function OptionalNumber({ label, value, change }: {
  label: string; value?: number; change: (value?: number) => void;
}) {
  return <label className="wf-control">{label}
    <input type="number" step="any" aria-label={label} value={value ?? ""} placeholder="Optional"
      onChange={event => change(event.target.value === "" ? undefined : event.target.valueAsNumber)} />
  </label>;
}

export function TypeFields({ label, value, change }: {
  label: string; value: WorkflowGraph["inputs"]; change: (value: WorkflowGraph["inputs"]) => void;
}) {
  return <NamedFields<WorkflowGraph["inputs"][string]> label={label} value={value} change={change} create={() => "string" as const}
    render={(key, item, set) => <Choice label={key + " type"} value={item}
      options={["string", "number", "boolean", "array", "object"]} change={v => set(v as typeof item)} />} />;
}

function SetupDefinition({ field, change }: { field: WorkflowField; change: (value: WorkflowField) => void }) {
  const { type } = field;
  const patch = (fields: Partial<WorkflowField>) => change(update(field, fields));
  return <>
    <div className="wf-controls">
      <Choice label="Setting type" value={type}
        options={["string", "integer", "number", "boolean", "choice", "scriptRef", "agentRef", "apiKeyRef"]}
        change={next => change({
          type: next as WorkflowField["type"], label: field.label, required: !!field.required,
          ...(field.description && { description: field.description }), ...(next === "choice" && { choices: ["option"] }),
        })} />
      <TextField label="Label" value={field.label} change={label => patch({ label })} />
      <Toggle label="Required" value={!!field.required} change={required => patch({ required })} />
    </div>
    <TextField label="Description" value={field.description ?? ""} change={v => patch({ description: v || undefined })} />
    <div className="wf-controls">
      {type === "string" && <Choice label="Format" value={field.format ?? ""}
        options={{ "": "Plain text", prompt: "Prompt name", selector: "Model selector" }}
        change={v => patch({ format: (v || undefined) as WorkflowField["format"] })} />}
      {["string", "integer", "number"].includes(type) && <>
        <OptionalNumber label={type === "string" ? "Minimum length" : "Minimum"} value={field.min} change={min => patch({ min })} />
        <OptionalNumber label={type === "string" ? "Maximum length" : "Maximum"} value={field.max} change={max => patch({ max })} />
      </>}
      {type === "choice" && <TextField label="Choices, one per line" value={field.choices?.join("\n") ?? ""} multiline
        change={v => patch({ choices: v.split("\n") })} />}
      <Toggle label="Default value" value={field.default !== undefined} change={enabled =>
        patch({ default: enabled ? (type === "choice" ? field.choices?.[0] : initialValue(type)) as WorkflowField["default"] : undefined })} />
      {field.default !== undefined && <WorkflowValue fixed label="Default" value={field.default}
        change={v => patch({ default: v as WorkflowField["default"] })} />}
    </div>
  </>;
}

export function GraphSettings({ graph, change }: { graph: WorkflowGraph; change: (value: WorkflowGraph) => void }) {
  const { limits } = graph;
  return <details>
    <summary>Inputs ({Object.keys(graph.inputs).length}) · Setup ({Object.keys(graph.setup ?? {}).length}) · Run limits</summary>
    <h3>Run inputs</h3>
    <TypeFields label="Input" value={graph.inputs} change={inputs => change({ ...graph, inputs })} />
    <h3>Agent setup fields</h3>
    <small>Use reference IDs for credentials. Values are configured separately in Setup.</small>
    <NamedFields<WorkflowField> label="Setting" value={graph.setup ?? {}} limit={64} change={setup => change({ ...graph, setup })}
      create={key => ({ type: "string", label: key })} render={(_, field, set) => <SetupDefinition field={field} change={set} />} />
    <h3>Run limits</h3>
    <div className="wf-controls">
      <Numeric label="Iterations" min={1} max={1000} value={limits.maxIterations}
        change={maxIterations => change({ ...graph, limits: { ...limits, maxIterations } })} />
      <Numeric label="Steps per run" min={1} max={10000} value={limits.maxStepsPerRun}
        change={maxStepsPerRun => change({ ...graph, limits: { ...limits, maxStepsPerRun } })} />
      <OptionalNumber label="Cost limit (USD)" value={limits.maxCostUsd}
        change={maxCostUsd => change({ ...graph, limits: update(limits, { maxCostUsd }) })} />
    </div>
  </details>;
}

type Schema = WorkflowJsonSchema;
type SchemaProps = { label: string; value: Schema; change: (value: Schema) => void; depth?: number };
const scalars = ["string", "number", "integer", "boolean", "null"];

export function SchemaFields({ label, value, change, depth = 0 }: SchemaProps) {
  const patch = (fields: Partial<Schema>) => change(update(value, fields));
  const { type, properties = {}, required = [] } = value;
  const bounds = type === "string" ? ["minLength", "maxLength"] as const
    : type === "array" ? ["minItems", "maxItems"] as const
    : type === "integer" || type === "number" ? ["minimum", "maximum"] as const : [];
  return <fieldset>
    <legend>{label}</legend>
    <div className="wf-controls">
      <Choice label={label + " type"} value={type} options={depth < 8 ? ["object", "array", ...scalars] : scalars}
        change={v => change({ type: v as Schema["type"] })} />
      {bounds.map(name => <OptionalNumber key={name} label={name} value={value[name]} change={v => patch({ [name]: v })} />)}
      {type === "object" && <Toggle label="Allow extra fields" value={value.additionalProperties !== false}
        change={additionalProperties => patch({ additionalProperties })} />}
      {type === "array" && depth < 8 && <Toggle label="Validate items" value={!!value.items}
        change={on => patch({ items: on ? { type: "string" } : undefined })} />}
    </div>
    {value.items && <SchemaFields label="Item" value={value.items} change={items => patch({ items })} depth={depth + 1} />}
    {type === "object" && depth < 8 && <NamedFields<Schema> label="Property" value={properties} limit={64}
      create={() => ({ type: "string" })} change={next => {
        // A renamed key retains its required flag. Deletion removes it.
        const fresh = Object.keys(next).find(key => !Object.hasOwn(properties, key));
        patch({ properties: next, required: required.flatMap(key => Object.hasOwn(next, key) ? [key] : fresh !== undefined ? [fresh] : []) });
      }} render={(name, field, set) => <>
        <Toggle label={"Require " + name} value={required.includes(name)}
          change={on => patch({ required: on ? [...required, name] : required.filter(k => k !== name) })} />
        <SchemaFields label={name} value={field} change={set} depth={depth + 1} />
      </>} />}
    {scalars.includes(type) && <>
      {value.enum?.map((option, i, options) => <div key={i} className="wf-controls">
        <WorkflowValue label={"Allowed value " + (i + 1)} fixed value={option} change={v => patch({
          enum: options.map((item, j) => i === j ? v as typeof item : item),
        })} />
        <button type="button" onClick={() => patch({ enum: options.length > 1 ? options.filter((_, j) => i !== j) : undefined })}>
          Remove value {i + 1}
        </button>
      </div>)}
      <button type="button" disabled={(value.enum?.length ?? 0) >= 64} onClick={() =>
        patch({ enum: [...(value.enum ?? []), initialValue(type) as string | number | boolean | null] })}>Add allowed value</button>
    </>}
  </fieldset>;
}
