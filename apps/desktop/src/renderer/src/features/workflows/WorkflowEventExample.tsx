import { useState } from "react";
import type { WorkflowEventSample } from "@pwragent/shared/workflow-event-catalog";
import type { WorkflowEventRule, WorkflowPreview } from "@pwragent/shared/workflow-setup";
import { NamedFields, TextField } from "./WorkflowFields";
import { BoundedWorkflowValue } from "./BoundedWorkflowValue";
import { checkEventDraft } from "./workflow-event-draft";

export function WorkflowEventExample({ sample, update, disabled, test, rows, result }: {
  sample: WorkflowEventSample; update: (value?: WorkflowEventSample) => void;
  disabled: boolean; test: () => void; rows: WorkflowEventRule[]; result?: WorkflowPreview["eventTest"];
}) {
  const [paste, setPaste] = useState<string>();
  const [invalid, setInvalid] = useState(false);
  const winner = result?.matched && result.index !== undefined ? rows[result.index] : undefined;
  let safe = true;
  try { checkEventDraft([], sample); } catch { safe = false; }
  return <div className="wf-example">
    <h4>Test {sample.eventName}</h4>
    <p>Test all rules in order. No run starts, delivery ID is recorded or cooldown is spent.
      Use sample data only. The owner checks filters and inputs without verifying a signature.</p>
    {paste === undefined ? <>
      <BoundedWorkflowValue label="Example payload" fixed value={sample.payload} disabled={disabled}
        change={payload => update({ ...sample, payload: payload as WorkflowEventSample["payload"] })} />
      <NamedFields label="Example header" value={sample.headers ?? {}} disabled={disabled}
        create={() => ""} change={headers => update({ ...sample, headers })} render={(key, value, change) =>
          <TextField label={"Example " + key} {...{ disabled, value, change }} />} />
      <button type="button" disabled={disabled} onClick={() => setPaste("")}>Paste example payload</button>
      {safe ? <details><summary>Signed request body</summary><pre>{JSON.stringify(sample, null, 2)}</pre></details>
        : <p role="alert">Remove credentials and complete all values.</p>}
    </> : <>
      <textarea aria-label="Example payload JSON" value={paste} rows={5} disabled={disabled}
        onChange={e => { setInvalid(false); setPaste(e.target.value); }} />
      {invalid && <p role="alert">Use a JSON object without credentials or signature headers.</p>}
      <button type="button" disabled={disabled} onClick={() => {
        try {
          const payload = JSON.parse(paste);
          if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw new Error();
          checkEventDraft([], { ...sample, payload });
          update({ ...sample, payload });
          setPaste(undefined);
        } catch { setInvalid(true); }
      }}>Use payload</button>
      <button type="button" onClick={() => { setPaste(undefined); setInvalid(false); }}>Cancel paste</button>
    </>}
    <div className="wf-tools">
      <button type="button" disabled={disabled || !safe || paste !== undefined} onClick={test}>Test preview</button>
      <button type="button" disabled={disabled} onClick={() => update()}>Close example</button>
    </div>
    {result && paste === undefined && <p role="status">{winner
      ? "Rule " + (result.index! + 1) + " would start the workflow · " + ((winner.cooldownMs ?? 0) / 1000)
        + " s cooldown" + (result.inputs?.length ? " · Inputs " + result.inputs.join(", ") : "")
      : "No enabled rule matched. Check the source, required fields, filters and mappings."}</p>}
  </div>;
}
