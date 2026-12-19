import { useState } from "react";
import { WorkflowValue, without } from "./WorkflowFields";

type Props = Parameters<typeof WorkflowValue>[0];

// Bound the total number of recursive editors, including wide nested values.
// Stop counting as soon as we know the compact editor is needed.
function fitsInline(value: unknown) {
  let remaining = 48;
  function visit(item: unknown): boolean {
    if (--remaining < 0) return false;
    if (!item || typeof item !== "object") return true;
    if (Array.isArray(item)) return item.length <= remaining && item.every(visit);
    for (const key in item) {
      if (Object.hasOwn(item, key) && !visit((item as Record<string, unknown>)[key])) return false;
    }
    return true;
  }
  return visit(value);
}

export function BoundedWorkflowValue(props: Props) {
  const { value } = props;
  if (!value || typeof value !== "object" || fitsInline(value)) return <WorkflowValue {...props} />;
  return <LargeValue {...props} value={value as Record<string, unknown> | unknown[]} />;
}

function LargeValue({ label, value, disabled, change, depth = 0 }: Props & { value: Record<string, unknown> | unknown[] }) {
  const [position, setPosition] = useState<string>();
  const array = Array.isArray(value);
  const keys = array ? undefined : Object.keys(value);
  const size = array ? value.length : keys!.length;
  const index = Number(position) - 1;
  const key = keys?.[index];
  const current = Number.isInteger(index) && index >= 0 && index < size;
  return <fieldset disabled={disabled}>
    <legend>{label} · {size} {array ? "items" : "fields"}</legend>
    {position === undefined ? <button type="button" onClick={() => setPosition("1")}>Edit {label}</button> : <>
      <div className="wf-controls">
        <label>{array ? "Item number" : "Field number"}
          <input type="number" min={1} max={size} value={position} onChange={e => setPosition(e.target.value)} />
        </label>
        <button type="button" disabled={!current || index === 0} onClick={() => setPosition(String(index))}>Previous</button>
        <button type="button" disabled={!current || index === size - 1} onClick={() => setPosition(String(index + 2))}>Next</button>
        <button type="button" onClick={() => setPosition(undefined)}>Close editor</button>
      </div>
      {current && <>
        {!array && <label>Field name
          <input value={key} onChange={e => {
            const next = e.target.value;
            if (Object.hasOwn(value, next)) return;
            const renamed = Object.fromEntries(keys!.map(name => [name === key ? next : name, value[name]]));
            setPosition(String(Object.keys(renamed).indexOf(next) + 1));
            change(renamed);
          }} />
        </label>}
        <BoundedWorkflowValue key={index} disabled={disabled} depth={depth + 1}
          label={array ? label + " " + (index + 1) : label + "." + key}
          value={array ? value[index] : value[key!]} change={next => {
            if (array) change(value.with(index, next));
            else change({ ...value, [key!]: next });
          }} />
        <button type="button" onClick={() => {
          change(array ? value.toSpliced(index, 1) : without(value, key!));
          setPosition(String(Math.min(index + 1, size - 1)));
        }}>{array ? "Remove item" : "Remove field"}</button>
      </>}
      <button type="button" onClick={() => {
        if (array) change([...value, ""]);
        else {
          let n = size + 1;
          while (Object.hasOwn(value, "field" + n)) n++;
          change({ ...value, ["field" + n]: "" });
        }
        setPosition(String(size + 1));
      }}>{array ? "Add item" : "Add field"}</button>
    </>}
  </fieldset>;
}
