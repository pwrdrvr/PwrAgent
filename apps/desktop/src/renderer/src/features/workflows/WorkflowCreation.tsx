import { useEffect, useState } from "react";
import type { WorkflowGraph } from "@pwragent/shared/workflow-graph";
import type { WorkflowDesktopRequest } from "@pwragent/shared/workflow-setup";
import type { DesktopApi } from "../../lib/desktop-api";
import { Choice, TextField } from "./WorkflowFields";
import { WorkflowEditor } from "./WorkflowEditor";
import type { WorkflowEntry } from "./WorkflowCatalog";
import { exampleGraph, examples, initialGraph, kinds, type Kind } from "./workflow-authoring";
import { WorkflowRead } from "./workflow-draft";

export function WorkflowCreation({ actor, catalog, desktopApi, request, published, cancel, allowed }: {
  actor: NonNullable<WorkflowDesktopRequest["actor"]>; catalog: WorkflowEntry[]; allowed: boolean;
  desktopApi: DesktopApi; request: NonNullable<DesktopApi["workflow"]>; published: (value: WorkflowGraph) => void;
  cancel: () => void;
}) {
  const [slug, setSlug] = useState("");
  const [kind, setKind] = useState<Kind>("wait");
  const [example, setExample] = useState("");
  const [graph, setGraph] = useState<WorkflowGraph>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [write] = useState(() => new WorkflowRead());
  useEffect(() => () => write.invalidate(), [write]);
  const conflict = catalog.some(item => item.id === slug || item.slug === slug);
  const valid = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/.test(slug) && !["constructor", "prototype"].includes(slug);
  return <>
    {!allowed && <p role="alert">The original full-access Agent is unavailable. This draft cannot be published.</p>}
    {graph && !valid && <p role="alert">Start the name with a letter or number and use only letters, numbers, dashes or underscores.</p>}
    {conflict && <p role="alert">That workflow name is in use. Choose a unique name.</p>}
    {error && <p role="alert">{error}</p>}
    {!graph ? <div className="wf-copy">
      <h3>New workflow</h3>
      <TextField label="Workflow slug" value={slug} change={setSlug} />
      <small>Use up to 80 letters, numbers, dashes or underscores. Start with a letter or number.</small>
      <Choice label="Starting point" value={example} options={{ "": "From scratch", ...examples }} change={setExample} />
      {!example && <Choice label="First step" value={kind} options={kinds} change={v => setKind(v as Kind)} />}
      <div className="wf-tools">
        <button type="button" disabled={!allowed || !valid || conflict}
          onClick={() => setGraph(example ? exampleGraph(slug, example as keyof typeof examples) : initialGraph(slug, kind))}>
          Start editing
        </button>
        <button type="button" onClick={cancel}>Cancel</button>
      </div>
    </div> : <WorkflowEditor graph={graph} initialNode={graph.nodes[0]!.id} creating cancel={cancel}
      busy={busy} blockSave={!allowed || conflict || !valid} slug={slug} rename={setSlug} catalog={catalog} validate={value => request({ operation: "workflow_validate", args: { graph: value } })}
      source={allowed && desktopApi.scriptWorkbench ? { api: desktopApi.scriptWorkbench, actor } : undefined}
      publish={async (operation, args) => {
        if (!allowed || busy || conflict) return;
        setBusy(true);
        setError("");
        await write.load(request({ operation, args, actor }), value => published(value as WorkflowGraph),
          error => setError(error instanceof Error ? error.message : "Could not create workflow."));
        setBusy(false);
      }} />}
  </>;
}
