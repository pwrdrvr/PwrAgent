import type { WorkflowCatalogRule, WorkflowEventFields } from "@pwragent/shared/workflow-event-catalog";
import type { WorkflowEventRule } from "@pwragent/shared/workflow-setup";
import { Select } from "../../components/Select";
import { NamedFields, TextField, without } from "./WorkflowFields";
import { BoundedWorkflowValue } from "./BoundedWorkflowValue";
import { WorkflowInputField } from "./WorkflowInputField";
import { catalog, eventTypes, messageInputs } from "./workflow-event-draft";

function nonempty<T extends object>(value: T) {
  return Object.keys(value).length ? value : undefined;
}

export function EventInputs({ rule, inputs, change, disabled }: {
  rule: WorkflowEventRule; inputs: WorkflowEventFields; disabled: boolean; change: (next: WorkflowEventRule) => void;
}) {
  const paths = rule.kind === "event" ? rule.mapping ?? {} : {};
  const fields = rule.kind === "event"
    ? rule.eventName === "webhook" ? rule.schema : catalog.get(rule.eventName)?.fields : undefined;
  const choices = new Map<string, { label: string; value: string }[]>();
  for (const [name, type] of Object.entries(fields ?? {})) {
    const options = choices.get(type) ?? [];
    options.push({ label: name, value: name });
    choices.set(type, options);
  }
  const extra = [...new Set([...Object.keys(rule.input), ...Object.keys(paths)])].filter(key => !Object.hasOwn(inputs, key));
  return <>
    {Object.keys(inputs).length > 0 && <h4>Workflow inputs</h4>}
    {Object.entries(inputs).map(([key, type]) => {
      if (rule.kind === "inbound_message" && messageInputs.has(key)) return <small key={key}>{key} · Supplied by the message</small>;
      const mapped = Object.hasOwn(paths, key);
      const sources = choices.get(type) ?? [];
      const path = paths[key] ?? "";
      return <div className="wf-event-input" key={key}>
        <strong>{key} · {type}</strong>
        {rule.kind === "event" && <Select aria-label={"Source for " + key} disabled={disabled} value={mapped ? "path" : "fixed"}
          options={[{ label: "Fixed value", value: "fixed" }, { label: "Payload path", value: "path" }]}
          onChange={source => {
            if (mapped === (source === "path")) return;
            change({ ...rule, input: without(rule.input, key),
              mapping: source === "path" ? { ...paths, [key]: "" } : nonempty(without(paths, key)) });
          }} />}
        {mapped && rule.kind === "event" ? <>
          {sources.length > 0 && <Select aria-label={"Choose field for " + key} disabled={disabled}
            value={fields?.[path] === type ? path : ""} placeholder="Choose field"
            options={sources}
            onChange={name => change({ ...rule, mapping: { ...paths, [key]: name } })} />}
          <TextField label={"Payload path for " + key} value={path} hint="issue.title" disabled={disabled}
            change={value => change({ ...rule, mapping: { ...paths, [key]: value } })} />
        </> : <WorkflowInputField label={"Fixed " + key} type={type} value={rule.input[key]} disabled={disabled}
          change={value => change({ ...rule, input: { ...rule.input, [key]: value } })} />}
      </div>;
    })}
    {extra.map(key => <button key={key} type="button" disabled={disabled}
      onClick={() => change({ ...rule, input: without(rule.input, key),
        ...(rule.kind === "event" && { mapping: nonempty(without(paths, key)) }) })}>Remove obsolete input {key}</button>)}
  </>;
}

const filters = {
  repo: "Repository", project: "Project", status: "Status", label: "Label", assignee: "Assignee", appId: "App ID", model: "Model",
};

export function CatalogFields({ rule, disabled, change }: {
  rule: WorkflowCatalogRule; disabled: boolean; change: (next: WorkflowCatalogRule) => void;
}) {
  const definition = catalog.get(rule.eventName);
  const fields = definition?.fields ?? {};
  const match = rule.match ?? {};
  const filter = rule.filter ?? {};
  function alternatives(patch: NonNullable<WorkflowCatalogRule["filter"]>) {
    const next = { ...filter, ...patch };
    change({ ...rule, filter: next.body || next.headers ? next : undefined });
  }
  const webhook = rule.eventName === "webhook";
  const allowed = (Object.keys(filters) as (keyof typeof filters)[]).filter(key => {
    if (Object.hasOwn(match, key)) return true;
    if (key === "appId" || key === "model") return rule.eventName.startsWith("app.row.");
    if (key === "status" && rule.eventName === "swarm:task.updated") return false;
    if (key === "label") return fields.label || fields.labels;
    if (key === "assignee") return fields.assignee || fields.assignees || fields.assigned_to;
    return fields[key];
  });
  return <>
    {webhook ? <>
      <h4>Required payload fields</h4>
      <small>Use dot paths for nested fields, such as issue.title. Leave empty to accept any object.</small>
      <NamedFields<WorkflowEventFields[string]> limit={32} label="Payload field" disabled={disabled} value={rule.schema ?? {}}
        create={() => "string"} change={schema => change({ ...rule, schema: nonempty(schema) })}
        render={(key, type, update) => <Select aria-label={"Type of " + key} disabled={disabled} value={type}
          options={eventTypes.map(value => ({ label: value, value }))} onChange={update} />} />
    </> : <details>
      <summary>Payload fields · required {definition?.required.join(", ")}</summary>
      {Object.entries(fields).map(([name, type]) => <small key={name}><code>{name}</code> · {type}
        {definition?.required.includes(name) && " · required"}</small>)}
    </details>}
    <h4>Match all filters</h4>
    <div className="wf-controls">
      {allowed.map(key => {
        return <TextField key={key} label={filters[key]} value={match[key] ?? ""} disabled={disabled}
          hint={key === "appId" && rule.eventName.startsWith("app.row.") ? "Required" : "Any"}
          change={v => change({ ...rule, match: nonempty(v ? { ...match, [key]: v } : without(match, key)) })} />;
      })}
      {(fields.changed || match.changed) && <TextField label="Any changed field" hint="One per line" multiline disabled={disabled}
        value={match.changed?.join("\n") ?? ""} change={v => change({ ...rule,
          match: nonempty(v ? { ...match, changed: v.split("\n") } : without(match, "changed")) })} />}
    </div>
    {allowed.length > 0 && <small>Text matches ignore case except for app IDs and models.</small>}
    <small>Header names ignore case. Values and body paths match exactly. Keep credentials out of filters and examples.</small>
    <NamedFields limit={32} label="Header filter" disabled={disabled} value={rule.headers ?? {}} create={() => ""}
      change={headers => change({ ...rule, headers: nonempty(headers) })} render={(key, value, update) =>
        <TextField label={"Header value for " + key} disabled={disabled} value={value} change={update} />} />
    <NamedFields<unknown> limit={32} label="Body filter" disabled={disabled} value={match.where ?? {}} create={() => ""}
      change={where => change({ ...rule, match: nonempty(nonempty(where) ? { ...match, where } : without(match, "where")) })}
      render={(key, value, update) =>
        <BoundedWorkflowValue label={"Equals " + key} disabled={disabled} value={value} change={update} />} />
    <details>
      <summary>Match any of several values{rule.filter && " · active"}</summary>
      <small>Each field must match one of its alternatives. Use one header value per line.</small>
      <NamedFields label="Header alternatives" value={filter.headers ?? {}} disabled={disabled} limit={32}
        create={() => [""]} change={headers => alternatives({ headers: nonempty(headers) })}
        render={(name, value, update) => <TextField multiline disabled={disabled} label={"Header choices for " + name}
          value={Array.isArray(value) ? value.join("\n") : value} change={text => update(text.split("\n"))} />} />
      <NamedFields label="Body alternatives" value={filter.body ?? {}} disabled={disabled} limit={32}
        create={() => [""]} change={body => alternatives({ body: nonempty(body) })}
        render={(name, value, update) => {
          const choices = Array.isArray(value) ? value : [value];
          return <>
            {choices.map((choice, index) => <div key={index} className="wf-controls">
              <BoundedWorkflowValue primitive label={name + " option " + (index + 1)} value={choice} disabled={disabled}
                change={next => update(choices.map((v, i) => i === index ? next as typeof choice : v))} />
              <button type="button" disabled={disabled || choices.length === 1}
                onClick={() => update(choices.filter((_, i) => i !== index))}>Remove option {index + 1}</button>
            </div>)}
            <button type="button" disabled={disabled || choices.length >= 32}
              onClick={() => update([...choices, ""])}>Add option for {name}</button>
          </>;
        }} />
    </details>
  </>;
}
