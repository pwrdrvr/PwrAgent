import { useState } from "react";
import type { WorkflowGraph } from "@pwragent/shared/workflow-graph";
import { workflowForgeStockEvents, type WorkflowForgeEvent } from "@pwragent/shared/workflow-setup";

export type WorkflowEntry = Pick<WorkflowGraph, "id" | "slug" | "version"> & { builtin?: boolean };
export type WorkflowTarget = { slug: string; action: "use" | "copy" | "inspect"; event?: WorkflowForgeEvent };

export const forgeLabels: Record<WorkflowForgeEvent, string> = {
  "merge-conflict": "Merge conflict",
  "ci-failure": "CI failure",
  "pr-review": "Pull request review",
  "pr-merged": "Pull request merged",
};
const descriptions: Record<WorkflowForgeEvent, [string, string]> = {
  "merge-conflict": ["Resolve merge conflicts", "Review a conflicting pull request and decide how to repair it."],
  "ci-failure": ["Investigate failing CI", "Check failed builds and decide which failures need a fix."],
  "pr-review": ["Screen pull request reviews", "Sort incoming feedback and identify comments that need action."],
  "pr-merged": ["Continue after merge", "Resume follow-up work when a pull request merges."],
};

export function stockEvent(slug: string) {
  return Object.hasOwn(workflowForgeStockEvents, slug) ? workflowForgeStockEvents[slug] : undefined;
}

export function WorkflowCatalog({ catalog, open }: {
  catalog: WorkflowEntry[];
  open: (target: WorkflowTarget) => void;
}) {
  const stock = catalog.filter(entry => entry.builtin);
  const custom = catalog.filter(entry => !entry.builtin);
  return <>
    <h2>Workflow templates</h2>
    <p>Use a template with your own settings, or copy it to change the steps. Built-in definitions are read-only.</p>
    <div className="wf-library">
      {[...stock.filter(item => stockEvent(item.slug)), ...stock.filter(item => !stockEvent(item.slug))].map(({ slug, version }) => {
        const event = stockEvent(slug);
        const [title, description] = event ? descriptions[event] : [slug, ""];
        return <article key={slug} aria-label={slug}>
          <small>{event ? forgeLabels[event] : "Built-in"} · v{version}</small>
          <h3>{title}</h3>
          {description && <p>{description}</p>}
          <div className="wf-tools">
            <button type="button" className="wf-primary" onClick={() => open({ slug, action: "use", event })}>Use template</button>
            <button type="button" onClick={() => open({ slug, action: "copy", event })}>Copy template</button>
            <button type="button" onClick={() => open({ slug, action: "inspect", event })}>Inspect</button>
          </div>
        </article>;
      })}
    </div>
    <h3>Custom workflows</h3>
    {!custom.length && <p>Copies and workflows created by Agents appear here.</p>}
    {custom.map(({ slug, version }) => <div className="wf-tools wf-custom" key={slug}>
      <button type="button" onClick={() => open({ slug, action: "inspect" })}>{slug} · v{version}</button>
      <button type="button" onClick={() => open({ slug, action: "use" })}>Set up</button>
    </div>)}
  </>;
}

export function WorkflowCopy({ graph, busy, copy, cancel }: {
  graph: WorkflowGraph; busy: boolean; copy: (slug: string) => void; cancel: () => void;
}) {
  const [slug, setSlug] = useState(graph.slug.slice(0, 75) + "-copy");
  return <form className="wf-copy" onSubmit={event => {
    event.preventDefault();
    if (!busy && slug !== graph.slug) copy(slug);
  }}>
    <h3>Copy {graph.slug} · v{graph.version}</h3>
    <p>The new definition starts at v1 with no Agent settings or triggers.</p>
    <div className="wf-tools">
      <label>Workflow slug
        <input value={slug} onChange={event => setSlug(event.target.value)} maxLength={80}
          required pattern={"[a-zA-Z0-9][a-zA-Z0-9_\\-]*"} disabled={busy} />
      </label>
      <button type="submit" className="wf-primary" disabled={busy || !slug || slug === graph.slug}>Create copy</button>
      <button type="button" disabled={busy} onClick={cancel}>Cancel copy</button>
    </div>
    <small>Use a unique name with letters, numbers, dashes or underscores.</small>
  </form>;
}
