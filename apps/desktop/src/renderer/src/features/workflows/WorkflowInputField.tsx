import type { WorkflowGraph } from "@pwragent/shared/workflow-graph";
import { Select } from "../../components/Select";
import { BoundedWorkflowValue } from "./BoundedWorkflowValue";

export function WorkflowInputField({ label, type, disabled, value, change }: {
  label: string; type: WorkflowGraph["inputs"][string]; disabled: boolean; value: unknown;
  change: (value: unknown) => void;
}) {
  if (type === "array" || type === "object") {
    const empty = type === "array" ? [] : {};
    if (value != null && (typeof value !== "object" || Array.isArray(value) !== (type === "array"))) {
      return <div>
        <small>The previous value for {label} is incompatible with this {type} input.</small>
        <button type="button" disabled={disabled} onClick={() => change(empty)}>Replace with empty {type}</button>
      </div>;
    }
    return <div>
      {value == null && <button type="button" disabled={disabled} onClick={() => change(empty)}>Use empty {type}</button>}
      <BoundedWorkflowValue fixed disabled={disabled} label={label} value={value ?? empty} change={change} />
    </div>;
  }
  if (type === "boolean") return <Select aria-label={label} value={String(value ?? "")} disabled={disabled}
    options={[{ value: "", label: "Choose a value" }, { value: "true", label: "true" }, { value: "false", label: "false" }]}
    onChange={next => change(next === "" ? null : next === "true")} />;
  return <input aria-label={label} type={type === "number" ? "number" : "text"} disabled={disabled}
    step={type === "number" ? "any" : undefined} value={String(value ?? "")}
    onChange={e => change(type === "string" ? e.target.value : e.target.value === "" ? null : Number(e.target.value))} />;
}
