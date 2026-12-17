import { useState } from "react";
import type { NavigationDirectorySummary } from "@pwragent/shared/contracts/navigation";
import type { DesktopApi } from "../../lib/desktop-api";
import { useNavigationQueryResource } from "../../lib/useNavigationQueryResource";

export type WorkflowProjects = {
  desktopApi: DesktopApi;
  directories?: Pick<NavigationDirectorySummary, "kind" | "path" | "label" | "localAvailability">[];
  project?: string;
};

export function ProjectPicker({ desktopApi, directories, selected, change, disabled, excluded }: WorkflowProjects & {
  excluded: boolean; selected: string[]; change: (paths: string[]) => void; disabled: boolean;
}) {
  const [filter, setFilter] = useState("");
  const { state, loading, loadMore, refresh } = useNavigationQueryResource({
    desktopApi,
    request: desktopApi.getNavigationQueryPage ? {
      protocol: 2, consumer: "settings", pageSize: 50, query: { kind: "directory-index", filter },
    } : undefined,
  });
  const choices = new Map<string, string>();
  const source = desktopApi.getNavigationQueryPage ? state?.page?.directories : directories;
  for (const row of source ?? []) {
    if (row.kind !== "directory" || !row.path || row.localAvailability === "unconfigured") continue;
    if (!desktopApi.getNavigationQueryPage && !(row.path + " " + row.label).toLowerCase().includes(filter.toLowerCase())) continue;
    choices.set(row.path, row.label);
  }
  const selection = new Set(selected);
  return <div className="wf-projects">
    <div className="wf-tools">
      <input type="search" aria-label="Find projects" placeholder="Find projects" value={filter}
        onChange={event => setFilter(event.target.value)} />
      <strong>{selected.length} {excluded ? "excluded" : "selected"}</strong>
      {!!selected.length && <button type="button" disabled={disabled} onClick={() => change([])}>Clear selection</button>}
    </div>
    {state?.error && <p role="alert">{state.error} <button type="button" onClick={() => void refresh()}>Retry projects</button></p>}
    {selected.some(path => !choices.has(path)) && <div className="wf-tools">
      {selected.filter(path => !choices.has(path)).map(path => <button type="button" key={path} aria-label={"Remove " + path}
        disabled={disabled} onClick={() => change(selected.filter(item => item !== path))}>{path} ×</button>)}
    </div>}
    <div className="wf-project-list">
      {[...choices].map(([path, label]) => <button type="button" key={path} aria-pressed={selection.has(path)}
        aria-label={path} disabled={disabled} onClick={() => change(selection.has(path)
          ? selected.filter(item => item !== path) : [...selected, path])}>
        <span>{label}</span> <code>{path}</code>
        <strong>{selection.has(path) ? excluded ? "Excluded" : "Selected" : excluded ? "Exclude" : "Select"}</strong>
      </button>)}
      {loading && <p role="status">Loading projects…</p>}
      {!loading && !choices.size && !state?.error && <p>{filter ? "No matching projects." : "Link a local project to select it here."}</p>}
      {state?.page?.nextCursor && <button type="button" disabled={loading} onClick={() => void loadMore()}>More projects</button>}
    </div>
  </div>;
}
