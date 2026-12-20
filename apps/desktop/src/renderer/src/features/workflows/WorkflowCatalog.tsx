import { useEffect, useState } from "react";
import type { WorkflowGraph } from "@pwragent/shared/workflow-graph";
import type { DesktopApi } from "../../lib/desktop-api";
import {
  workflowForgeStockEvents, type WorkflowDesktopRequest, type WorkflowForgeEvent, type WorkflowPreview,
} from "@pwragent/shared/workflow-setup";

export type WorkflowEntry = Pick<WorkflowGraph, "id" | "slug" | "version"> & { builtin?: boolean };
export type WorkflowTarget = { runId?: string; slug: string; action: "use" | "copy" | "inspect" | "triggers"; event?: WorkflowForgeEvent };

export const forgeLabels: Record<WorkflowForgeEvent, string> = {
  "merge-conflict": "Merge conflict",
  "ci-failure": "CI failure",
  "pr-review": "Pull request review",
  "pr-merged": "Pull request merged",
};
const descriptions: Record<WorkflowForgeEvent, [string, string]> = {
  "merge-conflict": ["Resolve merge conflicts", "Auto-fix tries a rebase first. A verified push leaves a receipt. If resolution fails, the thread takes over."],
  "ci-failure": ["Investigate failing CI", "Compare failures with recent base builds. For nonconflicting PRs, Auto-fix PR uses the bound workflow instead of starting a repair turn."],
  "pr-review": ["Screen pull request reviews", "Screen untrusted feedback by topic. Screening never authorizes a repair or a reply."],
  "pr-merged": ["Continue after merge", "Draft a follow-up after a verified merge. The proposal runs no actions."],
};

export function stockEvent(slug: string) {
  return Object.hasOwn(workflowForgeStockEvents, slug) ? workflowForgeStockEvents[slug] : undefined;
}

function bindingSummary(setup: WorkflowPreview, project?: string) {
  if (setup.priorBinding) return "Trigger on v" + setup.activeVersion;
  const binding = setup.binding;
  if (!binding) return setup.availability.forge ? "Not set up" : "Unavailable";
  if (!binding.enabled) return "Paused";
  if (binding.kind !== "forge") return binding.kind === "schedule" ? "Scheduled" : "Turn completed";
  const count = binding.projects.length;
  const scope = binding.scope === "all" ? "All projects" : (binding.scope === "except" ? "All except " : "")
    + count + (count === 1 ? " project" : " projects");
  if (!project) return "Enabled · " + scope;
  const included = binding.scope === "all" || (binding.scope === "only") === binding.projects.includes(project);
  return "Enabled · " + (included ? "Includes this project" : "Excludes this project");
}

export function WorkflowCatalog({ catalog, open, actor, request, project, canCopy }: {
  actor: WorkflowDesktopRequest["actor"];
  request: NonNullable<DesktopApi["workflow"]>;
  project?: string;
  catalog: WorkflowEntry[];
  canCopy: boolean;
  open: (target: WorkflowTarget) => void;
}) {
  const [status, setStatus] = useState<Record<string, WorkflowPreview | null>>({});
  const backend = actor?.backend;
  const threadId = actor?.threadId;
  useEffect(() => {
    if (!backend || !threadId) return;
    let live = true;
    // Bound setup reads to the four stock event types, independent of how many
    // custom workflows the profile contains.
    for (const { slug, version, builtin } of catalog) {
      if (!builtin || !stockEvent(slug)) continue;
      const set = (value: WorkflowPreview | null) => {
        if (live) setStatus(old => ({ ...old, [slug]: value }));
      };
      void request({ operation: "workflow_setup", actor: { backend, threadId }, args: { slug, version, action: "read" } })
        .then(value => set(value as WorkflowPreview), () => set(null));
    }
    return () => { live = false; };
  }, [backend, threadId, request, catalog]);
  const stock = catalog.filter(entry => entry.builtin);
  const custom = catalog.filter(entry => !entry.builtin);
  return <>
    <h2>Workflow templates</h2>
    <p>Use a template with your own settings, or copy it to change the steps. Built-in definitions are read-only.</p>
    <div className="wf-library">
      {[...stock.filter(item => stockEvent(item.slug)), ...stock.filter(item => !stockEvent(item.slug))].map(({ slug, version }) => {
        const event = stockEvent(slug);
        const setup = status[slug];
        const action = setup?.priorBinding ? "Move trigger to v" + version : setup?.binding ? "Edit setup" : "Use template";
        const [title, description] = event ? descriptions[event] : [slug, ""];
        return <article key={slug} aria-label={slug}>
          <div className="wf-meta">
            <small>{event ? forgeLabels[event] : "Built-in"} · v{version}</small>
            {actor && event && <strong>{setup ? bindingSummary(setup, project)
              : setup === null ? "Setup unavailable" : "Checking…"}</strong>}
          </div>
          <h3>{title}</h3>
          {description && <><p>{description}</p><code>{slug}</code></>}
          <div className="wf-tools">
            <button type="button" className="wf-primary" onClick={() => open({
              slug, action: setup?.priorBinding && !setup.priorForge ? "triggers" : "use", event,
            })}>{action}</button>
            <button type="button" disabled={!canCopy} onClick={() => open({ slug, action: "copy", event })}>Copy template</button>
            <button type="button" onClick={() => open({ slug, action: "inspect", event })}>Inspect</button>
          </div>
        </article>;
      })}
    </div>
    <h3>Custom workflows</h3>
    {!custom.length && <p>Create a workflow or copy a template to edit the steps.</p>}
    {custom.map(({ slug, version }) => <article className="wf-tools wf-custom" aria-label={slug} key={slug}>
      <button type="button" onClick={() => open({ slug, action: "inspect" })}>{slug} · v{version}</button>
      <button type="button" onClick={() => open({ slug, action: "use" })}>Set up</button>
    </article>)}
  </>;
}

export function WorkflowCopy({ graph, busy, blocked, copy, cancel, catalog }: {
  blocked?: boolean;
  catalog: WorkflowEntry[];
  graph: WorkflowGraph; busy: boolean; copy: (slug: string) => void; cancel: () => void;
}) {
  const [slug, setSlug] = useState(graph.slug.slice(0, 75) + "-copy");
  const conflict = catalog.some(item => item.slug === slug || item.id === slug);
  const valid = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/.test(slug) && !["constructor", "prototype"].includes(slug);
  return <form className="wf-copy" onSubmit={event => {
    event.preventDefault();
    if (!busy && !blocked && !conflict && valid) copy(slug);
  }}>
    <h3>Copy {graph.slug} · v{graph.version}</h3>
    <p>The new definition starts at v1 with no Agent settings or triggers.</p>
    <div className="wf-tools">
      <label>Workflow slug
        <input value={slug} onChange={event => setSlug(event.target.value)} maxLength={80}
          required pattern={"[a-zA-Z0-9][a-zA-Z0-9_\\-]*"} disabled={busy} />
      </label>
      <button type="submit" className="wf-primary" disabled={busy || blocked || !valid || conflict}>Create copy</button>
      <button type="button" disabled={busy} onClick={cancel}>Cancel copy</button>
    </div>
    {conflict && <p role="alert">That name is already in use.</p>}
    <small>Use a unique name with letters, numbers, dashes or underscores.</small>
  </form>;
}
