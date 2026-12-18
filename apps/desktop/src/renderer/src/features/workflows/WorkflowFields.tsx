import { createContext, useContext, useState, type ReactNode } from "react";
import { Select } from "../../components/Select";
import "./workflow-fields.css";

type Field<T> = { label: string; value: T; change: (value: T) => void; disabled?: boolean };

export function Choice({ label, value, change, disabled, options }: Field<string> & {
  options: readonly string[] | Record<string, string>;
}) {
  const items = Array.isArray(options) ? options.map(item => ({ value: item, label: item }))
    : Object.entries(options).map(([key, text]) => ({ value: key, label: text }));
  return <label className="wf-control">{label}
    <Select aria-label={label} value={value} options={items} disabled={disabled} onChange={change} />
  </label>;
}

export function TextField({ label, value, change, disabled, multiline, hint }: Field<string> & {
  multiline?: boolean; hint?: string;
}) {
  return <label className="wf-control">{label}
    {multiline ? <textarea rows={3} aria-label={label} disabled={disabled} value={value}
      onChange={event => change(event.target.value)} placeholder={hint} />
      : <input aria-label={label} disabled={disabled} value={value} onChange={event => change(event.target.value)}
        placeholder={hint} />}
  </label>;
}

export function Numeric({ label, value, change, disabled, min, max }: Field<number> & { min?: number; max?: number }) {
  return <label className="wf-control">{label}
    <input type="number" step="any" aria-label={label} min={min} max={max} disabled={disabled}
      value={Number.isFinite(value) ? value : ""} onChange={event => change(event.target.valueAsNumber)} />
  </label>;
}

export function Toggle({ label, value, change, disabled }: Field<boolean>) {
  return <button type="button" disabled={disabled} aria-pressed={value} aria-label={label}
    onClick={() => change(!value)}>{label} · {value ? "On" : "Off"}</button>;
}

export function without<T>(record: Record<string, T>, name: string) {
  const result = { ...record };
  delete result[name];
  return result;
}

// A colliding name must never replace another value. Insert a fresh key for
// each row and keep property order (and keyboard focus) stable while typing.
export function NamedFields<T>({ label, value, change, create, render, disabled, limit }: Field<Record<string, T>> & {
  create: (key: string) => T;
  render: (key: string, item: T, update: (item: T) => void) => ReactNode;
  limit?: number;
}) {
  // Object.keys sorts integer-like names first. Keep the editing order separate
  // from serialization so typing "2nd" never moves focus at the "2" keystroke.
  const [order, setOrder] = useState<{ name: string; id: number }[]>([]);
  const rows = order.filter(row => Object.hasOwn(value, row.name));
  const known = new Set(rows.map(row => row.name));
  let id = order.reduce((next, row) => Math.max(next, row.id + 1), 0);
  for (const name of Object.keys(value)) {
    if (!known.has(name)) rows.push({ name, id: id++ });
  }
  const [conflict, setConflict] = useState<number>();
  const prefix = label.toLowerCase().replace(/[^a-z0-9]+/g, "-");
  let serial = rows.length + 1;
  while (Object.hasOwn(value, prefix + serial)) serial++;
  const next = prefix + serial;
  return <>
    {rows.map(({ name, id }, index) => <div className="wf-property" key={id}>
      <div className="wf-controls">
        <TextField label={label + " name " + (index + 1)} value={name} disabled={disabled} change={key => {
          if (key !== name && Object.hasOwn(value, key)) {
            setConflict(id);
            return;
          }
          setConflict(undefined);
          setOrder(rows.map(row => row.id === id ? { id, name: key } : row));
          change(Object.fromEntries(rows.map(row => [row.id === id ? key : row.name, value[row.name]])));
        }} />
        <button type="button" disabled={disabled} onClick={() => {
          setConflict(undefined);
          setOrder(rows.filter(row => row.id !== id));
          change(without(value, name));
        }}>Remove {name || label}</button>
      </div>
      {conflict === id && <small role="alert">That name is in use. Choose another name.</small>}
      {render(name, value[name]!, updated => change({ ...value, [name]: updated }))}
    </div>)}
    <button type="button" disabled={disabled || (limit !== undefined && rows.length >= limit)}
      onClick={() => {
        setOrder([...rows, { name: next, id }]);
        change({ ...value, [next]: create(next) });
      }}>Add {label.toLowerCase()}</button>
  </>;
}

export const WorkflowReferences = createContext<(() => string[]) | undefined>(undefined);

function ReferencePicker({ label, change }: Pick<Field<unknown>, "label" | "change">) {
  const references = useContext(WorkflowReferences);
  const [open, setOpen] = useState(false);
  if (!references) return null;
  if (!open) return <button type="button" onClick={() => setOpen(true)}>Use reference</button>;
  return <Choice label={label + " reference"} value="" options={["", ...references()]}
    change={v => { if (v) change(v); setOpen(false); }} />;
}

const types = ["string", "number", "boolean", "null", "array", "object"];
export function initialValue(type: string): unknown {
  switch (type) {
    case "object": return {};
    case "array": return [];
    case "boolean": return false;
    case "number": case "integer": return 0;
    case "null": return null;
    default: return "";
  }
}

export function WorkflowValue({ label, value, change, fixed, disabled, primitive, depth = 0 }: Field<unknown> & {
  fixed?: boolean; primitive?: boolean; depth?: number;
}) {
  const type = Array.isArray(value) ? "array" : value === null ? "null" : typeof value;
  const nested = depth < 24 && !primitive;
  return <div className="wf-value">
    <div className="wf-controls">
      {!fixed && <Choice label={label + " type"} value={type} disabled={disabled}
        options={nested ? types : types.slice(0, 4)} change={kind => change(initialValue(kind))} />}
      {typeof value === "number" && <Numeric {...{ label, value, change, disabled }} />}
      {typeof value === "boolean" && <Toggle {...{ label, value, change, disabled }} />}
      {typeof value === "string" && <TextField {...{ label, value, change, disabled }} multiline />}
      {typeof value === "string" && !fixed && !primitive && !disabled && <ReferencePicker label={label} change={change} />}
    </div>
    {Array.isArray(value) ? <fieldset disabled={disabled}>
      <legend>{label}</legend>
      {value.map((item, index) => <div className="wf-property" key={index}>
        <WorkflowValue label={label + " " + (index + 1)} value={item} disabled={disabled} depth={depth + 1}
          change={v => change(value.map((original, i) => i === index ? v : original))} />
        <button type="button" onClick={() => change(value.filter((_, i) => i !== index))}>Remove item {index + 1}</button>
      </div>)}
      <button type="button" onClick={() => change([...value, ""])}>Add item</button>
    </fieldset> : type === "object" && <fieldset disabled={disabled}>
      <legend>{label}</legend>
      <NamedFields label="Field" value={value as Record<string, unknown>} change={change} disabled={disabled}
        create={() => ""} render={(key, item, update) =>
          <WorkflowValue label={label + "." + key} value={item} disabled={disabled} change={update} depth={depth + 1} />} />
    </fieldset>}
  </div>;
}
