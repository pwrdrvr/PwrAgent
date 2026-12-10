import { useEffect, useState, type Ref } from "react";
import type {
  FactoryAtlassianIssueCounts,
  FactoryAtlassianPrdScope,
  FactoryAtlassianScopeOptions,
  FactoryDeliveryLoopSnapshot,
  FactoryTrackerKind,
} from "@pwragent/shared/factory-delivery-loop";
import { Select } from "../../components/Select";
import { getDesktopApi } from "../../lib/desktop-api";

/**
 * Jira intake renders only on a machine with an Atlassian Rovo MCP
 * connection. Every Atlassian surface checks this first, so a machine without
 * the connection shows no Jira row, picker, or error.
 */
export function isAtlassianConfigured(snapshot: FactoryDeliveryLoopSnapshot | undefined): boolean {
  if (!snapshot) return false;
  return snapshot.availableTrackers?.atlassian ?? snapshot.atlassianConnected ?? false;
}

export interface AtlassianScopeSelection {
  atlassianSite: string | null;
  atlassianProjectKey: string | null;
}

export function atlassianScopeFromSnapshot(snapshot: FactoryDeliveryLoopSnapshot): AtlassianScopeSelection {
  return {
    atlassianSite: snapshot.config.atlassianSite ?? null,
    atlassianProjectKey: snapshot.config.atlassianProjectKey ?? null,
  };
}

/**
 * The `set_atlassian_scope` fields for an edit, or undefined when nothing
 * changed. The project is always sent with a site change: a Jira project key
 * belongs to one site, so the same key on a new site is a new choice.
 */
export function atlassianScopeChanges(
  saved: AtlassianScopeSelection,
  next: AtlassianScopeSelection,
): { atlassianSite?: string | null; atlassianProjectKey: string | null } | undefined {
  const siteChanged = next.atlassianSite !== saved.atlassianSite;
  if (!siteChanged && next.atlassianProjectKey === saved.atlassianProjectKey) return undefined;
  return {
    ...(siteChanged ? { atlassianSite: next.atlassianSite } : {}),
    atlassianProjectKey: next.atlassianProjectKey,
  };
}

type ScopeReader = (site?: string) => Promise<FactoryAtlassianScopeOptions>;
const EMPTY_OPTIONS: FactoryAtlassianScopeOptions = {};

/**
 * Site and project lists for the pickers. A failed read leaves the lists
 * empty and the fields become text inputs; nothing reports the failure, since
 * the operator can still type a site and project key.
 */
export function useAtlassianScopeOptions(
  enabled: boolean,
  site: string | null,
  readOptions?: ScopeReader,
): FactoryAtlassianScopeOptions {
  const read = readOptions ?? getDesktopApi()?.readFactoryAtlassianScopeOptions;
  const [sites, setSites] = useState<FactoryAtlassianScopeOptions["sites"]>();
  const [siteOptions, setSiteOptions] = useState<{ site: string; options: FactoryAtlassianScopeOptions }>();

  useEffect(() => {
    if (!enabled || !read) return;
    let current = true;
    void read().then(
      (result) => { if (current) setSites(result.sites); },
      () => { if (current) setSites(undefined); },
    );
    return () => { current = false; };
  }, [enabled, read]);

  useEffect(() => {
    if (!enabled || !read || !site) return;
    let current = true;
    void read(site).then(
      (result) => { if (current) setSiteOptions({ site, options: result }); },
      () => { if (current) setSiteOptions({ site, options: {} }); },
    );
    return () => { current = false; };
  }, [enabled, read, site]);

  if (!enabled) return EMPTY_OPTIONS;
  const selected = siteOptions?.site === site ? siteOptions.options : undefined;
  return {
    ...(sites ? { sites } : {}),
    ...(selected?.projects ? { projects: selected.projects } : {}),
    ...(selected?.confluenceSpaces ? { confluenceSpaces: selected.confluenceSpaces } : {}),
  };
}

function sameSite(value: string, option: { id: string; site: string }): boolean {
  const normalized = value.toLowerCase();
  return option.site.toLowerCase() === normalized || option.id.toLowerCase() === normalized;
}

export function FactoryAtlassianScopeFields(props: {
  selection: AtlassianScopeSelection;
  options: FactoryAtlassianScopeOptions;
  onChange: (scope: AtlassianScopeSelection) => void;
  disabled?: boolean;
  projectTriggerRef?: Ref<HTMLButtonElement>;
}) {
  const { selection, options, onChange, disabled } = props;
  const { atlassianSite, atlassianProjectKey } = selection;
  const matchedSite = atlassianSite ? options.sites?.find((option) => sameSite(atlassianSite, option)) : undefined;
  const matchedProject = atlassianProjectKey
    ? options.projects?.find(({ key }) => key.toLowerCase() === atlassianProjectKey.toLowerCase())
    : undefined;
  const changeSite = (value: string) => {
    const next = value.trim() || null;
    if (next === (matchedSite?.site ?? atlassianSite)) return;
    onChange({ atlassianSite: next, atlassianProjectKey: null });
  };
  const changeProject = (value: string) => {
    const next = value.trim().toUpperCase() || null;
    if (next === (matchedProject?.key ?? atlassianProjectKey)) return;
    onChange({ atlassianSite, atlassianProjectKey: next });
  };

  const siteOptions = [
    { value: "", label: "Choose site" },
    ...(options.sites ?? []).map(({ site, name }) => ({ value: site, label: site, description: name })),
  ];
  if (atlassianSite && !matchedSite) siteOptions.push({ value: atlassianSite, label: atlassianSite });
  const projectOptions = [
    { value: "", label: "Choose project" },
    ...(options.projects ?? []).map(({ key, name }) => ({ value: key, label: key, description: name })),
  ];
  if (atlassianProjectKey && !matchedProject) projectOptions.push({ value: atlassianProjectKey, label: atlassianProjectKey });
  // An empty list is no choice at all: let the operator type the value.
  const pickSite = (options.sites?.length ?? 0) > 0;
  const pickProject = (options.projects?.length ?? 0) > 0;

  return (
    <span className="factory-linear-scope factory-atlassian-scope" role="group" aria-label="Jira intake scope">
      {pickSite ? (
        <Select className="factory-atlassian-scope__site" aria-label="Atlassian site"
          value={matchedSite?.site ?? atlassianSite ?? ""} options={siteOptions} disabled={disabled}
          onChange={changeSite} valueTooltip />
      ) : (
        <ScopeInput label="Atlassian site" placeholder="example.atlassian.net" value={atlassianSite}
          maxLength={255} disabled={disabled} onCommit={changeSite} />
      )}
      {atlassianSite ? (
        <>
          <span className="factory-linear-scope__sep" aria-hidden="true">/</span>
          {pickProject ? (
            <Select className="factory-atlassian-scope__project" aria-label="Jira project" ref={props.projectTriggerRef}
              value={matchedProject?.key ?? atlassianProjectKey ?? ""} placeholder="Choose project"
              options={projectOptions} disabled={disabled} onChange={changeProject} valueTooltip />
          ) : (
            <ScopeInput label="Jira project" placeholder="Project key" value={atlassianProjectKey}
              maxLength={64} disabled={disabled} onCommit={changeProject} />
          )}
        </>
      ) : null}
    </span>
  );
}

function ScopeInput({ label, placeholder, value, maxLength, disabled, onCommit }: {
  label: string;
  placeholder: string;
  value: string | null;
  maxLength: number;
  disabled?: boolean;
  onCommit: (value: string) => void;
}) {
  return (
    <input key={value} type="text" className="factory-linear-scope__input factory-atlassian-scope__input factory-mono"
      aria-label={label} placeholder={placeholder} defaultValue={value ?? ""} disabled={disabled}
      maxLength={maxLength}
      onBlur={(event) => onCommit(event.currentTarget.value)}
      onKeyDown={(event) => {
        if (event.key !== "Enter") return;
        event.preventDefault();
        onCommit(event.currentTarget.value);
      }}
    />
  );
}

/** "Confluence PRD · 2 pages · space ENG", or nothing when the repository declares no PRD. */
export function describeAtlassianPrdScope(scope: FactoryAtlassianPrdScope | undefined): string | undefined {
  const pages = scope?.prdPages.length ?? 0;
  const space = scope?.confluenceSpace;
  if (pages === 0 && !space) return undefined;
  const parts = ["Confluence PRD"];
  if (pages > 0) parts.push(`${pages} ${pages === 1 ? "page" : "pages"}`);
  if (space) parts.push(`space ${space}`);
  return parts.join(" · ");
}

export function FactoryAtlassianPrdBadge({ scope }: { scope: FactoryAtlassianPrdScope | undefined }) {
  const label = describeAtlassianPrdScope(scope);
  if (!label) return null;
  return (
    <span className="factory-atlassian-prd" title="Builders and triage read these pages as reference material.">
      {label}
    </span>
  );
}

function statusPhrase(count: number, name: string): string {
  return /^in\s/i.test(name) ? `${count} ${name}` : `${count} in ${name}`;
}

/** "0 issues in To Do (4 in Backlog, 2 In Progress)". */
export function formatAtlassianIssueCounts(counts: FactoryAtlassianIssueCounts): string {
  const head = `${counts.todo} ${counts.todo === 1 ? "issue" : "issues"} in To Do`;
  const others = counts.otherStatuses
    .filter(({ count }) => count > 0)
    .map(({ name, count }) => statusPhrase(count, name));
  return others.length > 0 ? `${head} (${others.join(", ")})` : head;
}

export function FactoryAtlassianStatusCounts({ counts }: { counts: FactoryAtlassianIssueCounts }) {
  return (
    <>
      <p className="factory-atlassian-counts" aria-label="Jira issue counts">{formatAtlassianIssueCounts(counts)}</p>
      {counts.truncated ? <p>Counts cover the first page of Jira results.</p> : null}
    </>
  );
}

/** The Jira scope block under Setup's Jira intake row; it reads its own site and project lists. */
export function FactoryAtlassianSetupScope(props: {
  selection: AtlassianScopeSelection;
  prdScope?: FactoryAtlassianPrdScope;
  fromRepo?: boolean;
  disabled?: boolean;
  onChange: (scope: AtlassianScopeSelection) => void;
}) {
  const options = useAtlassianScopeOptions(true, props.selection.atlassianSite);
  return (
    <div className="factory-intake-source__scope">
      <FactoryAtlassianScopeFields selection={props.selection} options={options}
        onChange={props.onChange} disabled={props.disabled} />
      {props.fromRepo ? <span className="factory-context">From .pwragent/FACTORY.md</span> : null}
      <FactoryAtlassianPrdBadge scope={props.prdScope} />
    </div>
  );
}

/**
 * The trackers Setup saves from its checked intake rows. Jira keeps its saved
 * state when Setup did not offer a Jira row, so saving Setup on a machine
 * without the connection never turns off a repository's Jira intake.
 */
export function trackersToSave(
  enabledSourceIds: readonly string[],
  atlassianOffered: boolean,
  savedTrackers: readonly FactoryTrackerKind[] | undefined,
): FactoryTrackerKind[] {
  const trackers = enabledSourceIds.filter((id): id is FactoryTrackerKind => (
    id === "local" || id === "github" || id === "linear" || (atlassianOffered && id === "atlassian")
  ));
  if (!atlassianOffered && savedTrackers?.includes("atlassian")) trackers.push("atlassian");
  return trackers;
}
