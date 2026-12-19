import { useContext, useEffect, useState } from "react";
import type { ForgeRoute, ForgeRoutingSummary as Summary, MigrationEvidence } from "@pwragent/shared/forge-routing";
import { Select } from "../../components/Select";
import { useNavigationQueryResource } from "../../lib/useNavigationQueryResource";
import type { WorkflowProjects } from "../workflows/WorkflowProjects";
import { WorkflowNavigation, type WorkflowSetupTarget } from "../workflows/workflow-navigation";
import { WorkflowRead } from "../workflows/workflow-draft";
import "./forge-routing.css";

const labels = {
  "ci-failure": "Failed CI", "merge-conflict": "Merge conflicts",
  "pr-review": "PR feedback", "pr-merged": "Merged PRs",
};
const actions = { thread: "Auto-fix thread", workflow: "Workflow", none: "No action", unavailable: "Unavailable" };

type Props = WorkflowProjects & {
  fixed?: boolean;
  revision?: string;
  blocked?: boolean;
  onLeave?: () => void;
};

function PreviousCheck({ result }: { result: MigrationEvidence }) {
  if (result.status === "passed") return <>Previously passed for <code>{result.candidate}</code> only.</>;
  if (result.status === "stale" || result.status === "changed") return <>The previous result was stale.</>;
  return <>The previous check {result.status === "missing" ? "was missing" : "failed"}.</>;
}

function Route({ row, open, blocked }: {
  row: ForgeRoute; open: (target: WorkflowSetupTarget) => void; blocked?: boolean;
}) {
  const { workflow, action, thread, event, migration } = row;
  const scope = workflow?.scope === "only"
    ? row.overridesDefault ? "Project override wins over the default." : "Only selected projects."
    : workflow?.scope === "except" ? "Default applies outside excluded projects." : "Default for all projects.";
  const identity = workflow && workflow.slug + " v" + workflow.version + " · " + workflow.name;
  const detail = action === "workflow" ? identity : action === "thread" && thread ? thread.title || thread.threadId : row.reason;
  return <details className="forge-route">
    <summary>
      <span><strong>{labels[event]}</strong>{" "}<span className="forge-route__action">{actions[action]}</span></span>
      {detail && <span className="forge-route__detail">{detail}</span>}
      {action === "none" && identity && <span className="forge-route__detail">Configured · {identity}</span>}
      {migration && !migration.installed && <span className="forge-route__warning">Migration checker missing · Push blocked</span>}
    </summary>
    <div className="forge-route__checks">
      {row.excluded && <span>The default excludes this project.</span>}
      {workflow && <>
        <span>{scope} {action === "thread" && <>Saved binding · {identity}</>}</span>
        <code>{workflow.actor.backend} · {workflow.actor.threadId} · revision {workflow.revision}</code>
      </>}
      {row.reason && row.reason !== detail && <span>{row.reason}</span>}
      {thread && <span>Oldest eligible Auto-fix thread · {thread.backend} · {thread.threadId}</span>}
      {action === "workflow" && event === "merge-conflict" && <span>If resolution fails, Auto-fix wakes the PR thread.</span>}
      {event === "ci-failure" && <span>CI must finish. A simultaneous merge conflict takes priority over the CI workflow.</span>}
      {(event === "pr-review" || event === "pr-merged") && <span>Auto-fix is optional. There is no thread fallback.
        {workflow && " Only new events since " + new Date(workflow.since).toLocaleString() + "."}</span>}
      {migration && <span>{migration.installed ? "Migration checker installed." : "Install checks/database-migration in the active profile."}{" "}
        {migration.previous && <><PreviousCheck result={migration.previous} />{" "}</>}
        Each push requires a fresh pass for the exact rebased commit.</span>}
      {workflow && <button type="button" className="button button--secondary" aria-disabled={blocked || undefined}
        onClick={() => {
          if (!blocked) open({ actor: workflow.actor, slug: workflow.slug, version: workflow.version });
        }}>Open setup</button>}
    </div>
  </details>;
}

function Answer({ project, desktopApi, revision, blocked, onLeave }: Props & { project: string }) {
  const navigate = useContext(WorkflowNavigation);
  const [read] = useState(() => new WorkflowRead());
  const [selected, select] = useState<string>();
  const [pullRequests, setPullRequests] = useState<string[]>([]);
  const [count, refresh] = useState(0);
  const [result, setResult] = useState<Summary | null>();
  const request = desktopApi.workflow;
  useEffect(() => {
    if (!request || !navigate) return;
    setResult(undefined);
    void read.load(request({ operation: "workflow_forge_routing", args: { project, prKey: selected } }), value => {
      const summary = value as Summary;
      if (summary?.project !== project || (selected && selected !== summary.prKey)) return setResult(null);
      setPullRequests(summary.pullRequests);
      setResult(summary);
    }, () => setResult(null));
    return () => read.invalidate();
  }, [project, selected, request, navigate, read, count, revision]);
  if (!request || !navigate) return <span>Routing unavailable. Open this project on its owner.</span>;
  return <>
    <div className="forge-routing__line">
      <code>{project}</code>
      <button type="button" className="button button--secondary" disabled={result === undefined}
        onClick={() => {
          if (result === null && selected) select(undefined);
          else refresh(n => n + 1);
        }}>Check again</button>
    </div>
    {result !== null && pullRequests.length > 1 &&
      <Select aria-label="Routing pull request" className="settings-select" value={selected ?? result?.prKey ?? pullRequests[0]}
        options={pullRequests.map(value => ({ label: value, value }))} onChange={select} />}
    {result === undefined ? <span role="status">Checking saved settings…</span> : result === null
      ? <span role="alert">Routing unavailable. Check your access and the PR attachment.</span>
      : <>
        {result.prKey && pullRequests.length === 1 && <code>{result.prKey}</code>}
        <span role="status">Polling {result.polling ? "on" : "off"} · Auto-fix {result.autoFix ? result.budgetPaused ? "paused" : "on" : "off"}
          {" · "}Workflow events {result.eventsEnabled ? "on" : "off"} · Project {result.paused ? "paused" : "active"}</span>
        {blocked && <span>Showing saved settings. Save or undo changes before opening setup.</span>}
        {result.routes.map(row => <Route key={row.event} row={row} blocked={blocked} open={target => {
          onLeave?.();
          navigate(project, undefined, target);
        }} />)}
        {result.legacy && result.routes.some(row => row.event === "merge-conflict" && !row.workflow && row.action !== "unavailable")
          && <span>The legacy Git setting cannot start a rebase. Its limits seed the first setup for {result.legacy}.</span>}
      </>}
  </>;
}

function Projects(props: Props) {
  const [filter, search] = useState("");
  const [selected, select] = useState<string>();
  const { desktopApi, directories } = props;
  const { state, loading, loadMore } = useNavigationQueryResource({
    desktopApi,
    request: desktopApi.getNavigationQueryPage ? {
      protocol: 2, consumer: "settings", pageSize: 50, query: { kind: "directory-index", filter },
    } : undefined,
  });
  const paths = new Set<string>();
  const project = selected ?? props.project;
  if (project) paths.add(project);
  const source = desktopApi.getNavigationQueryPage ? state?.page?.directories : directories;
  for (const row of source ?? []) {
    if (row.kind === "directory" && row.path && !row.localAvailability
      && (desktopApi.getNavigationQueryPage || row.path.toLowerCase().includes(filter.toLowerCase()))) paths.add(row.path);
  }
  return <>
    <div className="forge-routing__line">
      {(filter || state?.page?.nextCursor || paths.size > 10) && <input type="search" aria-label="Filter routing projects"
        className="settings-input" placeholder="Filter projects" value={filter} onChange={event => search(event.target.value)} />}
      <Select aria-label="Routing project" className="settings-select" value={project ?? ""}
        options={[{ value: "", label: "Choose a project" }, ...[...paths].map(value => ({ value, label: value }))]}
        onChange={value => select(value)} />
      {state?.page?.nextCursor && <button type="button" className="button button--secondary" disabled={loading}
        onClick={() => void loadMore()}>More projects</button>}
    </div>
    {state?.error && <span role="alert">Projects unavailable.</span>}
    {project && <Answer {...props} key={project} project={project} />}
  </>;
}

export function ForgeRoutingSummary(props: Props) {
  const navigate = useContext(WorkflowNavigation);
  return <div className="forge-routing">
    <strong>Who handles each event?</strong>
    <span>Saved settings only. Paused workflows are skipped. The owner checks eligibility again at dispatch.</span>
    {!navigate || !props.desktopApi.workflow ? <span>Routing unavailable. Open this project on its owner.</span>
      : props.fixed && props.project ? <Answer {...props} key={props.project} project={props.project} />
      : <Projects {...props} />}
  </div>;
}
