import { useRef, useState } from "react";
import type { WorkflowGraph } from "@pwragent/shared/workflow-graph";
import type { WorkflowRunPreview } from "@pwragent/shared/workflow-setup";

function StepPlan({ row }: { row: WorkflowRunPreview["rows"][number] }) {
  const { script, route, prompt } = row;
  return <div className="wf-step">
    <strong>{row.node}</strong>
    {script && <>
      <p>{script.slug} · {script.scope} · v{script.version} · {script.pinned ? "Pinned" : "Latest at launch"} · QuickJS</p>
      <small>Revision <code>{script.revision}</code></small>
      <small>Source <code>{script.sourceHash}</code></small>
    </>}
    {!!row.tools?.length && <p>Tools · {row.tools.join(", ")}</p>}
    {row.service && <p>Service action · {row.service.action ?? "Resolved at run time"}
      {row.service.objectVersion !== undefined && " · Writes object state v" + row.service.objectVersion}</p>}
    {row.retry && <p>Up to {row.retry.maxAttempts} attempts · {row.retry.backoff} backoff · {row.retry.delayMs} ms initial delay</p>}
    {!!row.denied?.length && <p>Blocked by role · {row.denied.join(", ")}</p>}
    {row.tools?.includes("call_mcp_tool") && <p>Connector calls require a live Agent turn.</p>}
    {row.worker && <p>Worker · {row.worker}</p>}
    {row.selector && <p>Selector · {row.selector}</p>}
    {route && <p>Model · {[route.backend, route.model || "Provider default", route.effort, route.source].filter(Boolean).join(" · ")}</p>}
    {route?.candidates?.map((target, index) => <small key={index}>
      {index + 1}. {target} · {route.chosen === index ? "Selected" : route.skipped?.includes(index) ? "Skipped" : "Fallback"}
    </small>)}
    {row.runtimeModel && <p>Model selection depends on the worker or script at run time.</p>}
    {row.literal && <p>Prompt · Literal text</p>}
    {prompt && <>
      <p>Prompt · {prompt.key} · {prompt.scope}{prompt.skipped ? " · Suppressed" : ""}</p>
      <small>Revision <code>{prompt.version}</code></small>
    </>}
    {!!row.unavailable?.length && <p>Unavailable · {row.unavailable.join(", ")}</p>}
  </div>;
}

export function WorkflowRunPlan({ load, graph, agentName, revision, busy }: {
  load: () => Promise<WorkflowRunPreview>;
  graph: WorkflowGraph;
  agentName?: string;
  revision: number;
  busy: boolean;
}) {
  const [plan, setPlan] = useState<WorkflowRunPreview | "loading" | "error">();
  const opener = useRef<HTMLButtonElement>(null);
  const { maxCostUsd, maxIterations, maxStepsPerRun } = graph.limits;

  async function preview() {
    setPlan("loading");
    try {
      setPlan(await load());
    } catch {
      setPlan("error");
    }
  }

  return <section>
    <div className="wf-tools">
      <button type="button" ref={opener} disabled={busy} aria-disabled={plan === "loading"}
        onClick={() => { if (plan !== "loading") void preview(); }}>
        {plan === "loading" ? "Checking…" : plan ? "Refresh preview" : "Preview manual run"}
      </button>
      {typeof plan === "object" && <button type="button" disabled={busy} onClick={() => {
        setPlan(undefined);
        opener.current?.focus();
      }}>Hide preview</button>}
    </div>
    {plan === "error" && <p role="alert">Couldn’t check this run. Refresh the workflow and check Agent access.</p>}
    {typeof plan === "object" && <>
      <h3>Before you run</h3>
      <p role="status">{agentName ?? "Selected Agent"} · v{graph.version} · Saved setup {revision}</p>
      <p>These steps can run depending on the inputs and branches taken. Access and model availability are checked again at dispatch.</p>
      {plan.rows.map(row => <StepPlan key={row.node} row={row} />)}
      {plan.incomplete && <p>Check child workflow versions separately for their steps and permissions.</p>}
      <p>Step limit {maxStepsPerRun} · Iteration limit {maxIterations} · {maxCostUsd === undefined
        ? "No cost cap" : "$" + maxCostUsd + " estimated cost cap"}</p>
    </>}
  </section>;
}
