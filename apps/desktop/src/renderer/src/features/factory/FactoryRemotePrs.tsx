import { useEffect, useId, useMemo, useRef, useState, type FormEvent } from "react";
import type { FactoryPrImportPolicy } from "@pwragent/shared/factory-autopilot";
import type {
  FactoryPrScopeCategory,
  FactoryRemotePrAuthorFilter,
  FactoryRemotePrSearchRequest,
  FactoryRemotePrSearchResult,
  FactoryRemotePrSearchRow,
  FactoryRemotePullRequest,
} from "@pwragent/shared/factory-projection";
import { Select, type SelectOption } from "../../components/Select";
import { formatRelativeTime } from "../navigation/thread-time";
import { FactorySlideover } from "./FactorySlideover";

export const FACTORY_PR_IMPORT_OPTIONS: readonly {
  value: FactoryPrImportPolicy;
  label: string;
  help: string;
}[] = [
  {
    value: "linked",
    label: "Thread-linked",
    help: "Pull requests attached to a PwrAgent thread, here or on a connected machine. Import anything else by hand.",
  },
  {
    value: "mine",
    label: "Mine",
    help: "Also every open pull request you opened on GitHub. Teammates and bots stay remote.",
  },
  {
    value: "all",
    label: "All open",
    help: "Every open pull request, bots included. For repositories you run on your own.",
  },
];

/** The per-project choice of which open PRs become Factory items without an import. */
export function FactoryPrImportControl(props: {
  value: FactoryPrImportPolicy;
  disabled?: boolean;
  onChange: (value: FactoryPrImportPolicy) => void;
}) {
  const labelId = useId();
  const current = FACTORY_PR_IMPORT_OPTIONS.find((option) => option.value === props.value) ?? FACTORY_PR_IMPORT_OPTIONS[0]!;
  return (
    <div className="factory-ap-field" data-testid="factory-pr-import">
      <span className="factory-ap-field__label" id={labelId}>Import pull requests</span>
      <div className="factory-segmented factory-segmented--wide" role="radiogroup" aria-labelledby={labelId}>
        {FACTORY_PR_IMPORT_OPTIONS.map((option) => (
          <button
            key={option.value}
            type="button"
            role="radio"
            aria-checked={props.value === option.value}
            disabled={props.disabled}
            onClick={() => {
              if (props.value !== option.value) props.onChange(option.value);
            }}
          >
            {option.label}
          </button>
        ))}
      </div>
      <div className="factory-ap-help">{current.help}</div>
    </div>
  );
}

type RemoteFilter = Exclude<FactoryRemotePrAuthorFilter, "any"> | "all";

const FILTERS: readonly { value: RemoteFilter; label: string }[] = [
  { value: "mine", label: "Mine" },
  { value: "others", label: "Others" },
  { value: "bots", label: "Bots" },
  { value: "all", label: "All" },
];

function matchesFilter(category: FactoryPrScopeCategory, filter: RemoteFilter): boolean {
  switch (filter) {
    case "mine":
      return category === "viewer_authored";
    case "others":
      return category === "other_author" || category === "unattributed";
    case "bots":
      return category === "bot";
    case "all":
      return true;
  }
}

export interface FactoryRemotePrProject {
  key: string;
  label: string;
  /** `owner/name` of the GitHub origin. */
  repository: string;
  repositoryId?: string;
  remote: readonly FactoryRemotePullRequest[];
  prImport: FactoryPrImportPolicy;
}

type Row = FactoryRemotePullRequest | FactoryRemotePrSearchRow;

export interface FactoryRemotePrImportOutcome {
  importedNumbers?: readonly number[];
  error?: string;
}

/**
 * The explicit remote PR workflow: browse open PRs that are not Factory items,
 * look one up by number, URL, or title, and import the ones you want. Nothing
 * here is persisted until Import.
 */
export function FactoryRemotePrsSheet(props: {
  projects: readonly FactoryRemotePrProject[];
  initialProjectKey?: string;
  search?: (request: FactoryRemotePrSearchRequest) => Promise<FactoryRemotePrSearchResult>;
  onImport?: (
    projectKey: string,
    rows: readonly Row[],
    repositoryId?: string,
  ) => Promise<FactoryRemotePrImportOutcome | void>;
  onChangePrImport?: (projectKey: string, policy: FactoryPrImportPolicy) => Promise<void> | void;
  policyBusy?: boolean;
  onClose: () => void;
}) {
  const { projects, search, onImport, onChangePrImport, onClose } = props;
  const projectSelectId = useId();
  const searchId = useId();
  const [projectKey, setProjectKey] = useState(() => (
    projects.find((project) => project.key === props.initialProjectKey)?.key ?? projects[0]?.key ?? ""
  ));
  const project = projects.find((entry) => entry.key === projectKey) ?? projects[0];
  const activeProjectKey = project?.key ?? "";
  const [filter, setFilter] = useState<RemoteFilter>("mine");
  const [query, setQuery] = useState("");
  const [searchedQuery, setSearchedQuery] = useState("");
  const [result, setResult] = useState<FactoryRemotePrSearchResult | undefined>(undefined);
  const [searching, setSearching] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const [importing, setImporting] = useState<ReadonlySet<number>>(() => new Set());
  const [imported, setImported] = useState<ReadonlySet<number>>(() => new Set());
  const searchSeq = useRef(0);
  const projectGeneration = useRef(0);

  useEffect(() => {
    setProjectKey((current) => (activeProjectKey && current !== activeProjectKey ? activeProjectKey : current));
    searchSeq.current += 1;
    projectGeneration.current += 1;
    setQuery("");
    setSearchedQuery("");
    setResult(undefined);
    setSearching(false);
    setError(undefined);
    setImporting(new Set());
    setImported(new Set());
  }, [activeProjectKey]);

  const projectOptions = useMemo<SelectOption<string>[]>(
    () => projects.map((entry) => ({ value: entry.key, label: entry.label })),
    [projects],
  );

  const activeResult = result && result.projectKey === activeProjectKey ? result : undefined;
  const listed: readonly Row[] = activeResult?.pullRequests ?? project?.remote ?? [];
  const counts = useMemo(() => {
    const next: Record<RemoteFilter, number> = { mine: 0, others: 0, bots: 0, all: 0 };
    for (const row of listed) {
      for (const entry of FILTERS) if (matchesFilter(row.category, entry.value)) next[entry.value] += 1;
    }
    return next;
  }, [listed]);
  const rows = listed.filter((row) => matchesFilter(row.category, filter));
  const importable = rows.filter((row) => !("importReason" in row && row.importReason) && !imported.has(row.number));

  const runSearch = async (event?: FormEvent) => {
    event?.preventDefault();
    if (!search || !project) return;
    const trimmed = query.trim();
    if (!trimmed) {
      searchSeq.current += 1;
      setResult(undefined);
      setError(undefined);
      return;
    }
    const seq = ++searchSeq.current;
    setSearching(true);
    setError(undefined);
    try {
      const next = await search({
        projectKey: project.key,
        repository: project.repository.split("/")[1] ?? project.repository,
        query: trimmed,
        // Filter the matches here so switching Mine / Others / Bots never re-queries GitHub.
        author: "any",
      });
      if (seq !== searchSeq.current) return;
      setSearchedQuery(trimmed);
      setResult(next);
      // A number or URL names one PR; also switch to All when text search finds
      // PRs outside the active author tab so matches are never hidden behind "0".
      const isDirectLookup = /^#?\d+$/.test(trimmed) || /\/pull\/\d+/.test(trimmed);
      const hasMatchInActiveTab = next.pullRequests.some((row) => matchesFilter(row.category, filter));
      if (isDirectLookup || (next.pullRequests.length > 0 && !hasMatchInActiveTab)) {
        setFilter("all");
      }
    } catch (cause) {
      if (seq !== searchSeq.current) return;
      setError(cause instanceof Error ? cause.message : "Could not search pull requests.");
    } finally {
      if (seq === searchSeq.current) setSearching(false);
    }
  };

  const importRows = async (targets: readonly Row[]) => {
    if (!onImport || !project || targets.length === 0) return;
    const generation = projectGeneration.current;
    const numbers = targets.map((row) => row.number);
    setImporting((prev) => new Set([...prev, ...numbers]));
    setError(undefined);
    try {
      const outcome = await onImport(project.key, targets, activeResult?.repository.id ?? project.repositoryId);
      if (generation !== projectGeneration.current) return;
      const doneNumbers = outcome && Array.isArray(outcome.importedNumbers)
        ? outcome.importedNumbers
        : numbers;
      if (doneNumbers.length > 0) {
        setImported((prev) => new Set([...prev, ...doneNumbers]));
      }
      if (outcome?.error) {
        setError(outcome.error);
      }
    } catch (cause) {
      if (generation !== projectGeneration.current) return;
      setError(cause instanceof Error ? cause.message : "Could not import that pull request.");
    } finally {
      if (generation === projectGeneration.current) {
        setImporting((prev) => {
          const next = new Set(prev);
          for (const number of numbers) next.delete(number);
          return next;
        });
      }
    }
  };

  const filterLabel = FILTERS.find((entry) => entry.value === filter)?.label.toLowerCase() ?? "";
  const emptyText = activeResult
    ? activeResult.notice ?? (
      activeResult.pullRequests.length > 0
        ? `No ${filterLabel === "all" ? "" : `${filterLabel} `}pull requests match “${searchedQuery}”.`
        : searchedQuery
          ? `No open pull requests match “${searchedQuery}”.`
          : "No open pull requests."
    )
    : filter === "mine"
      ? "None of your open pull requests are waiting outside Factory."
      : `No ${filterLabel === "all" ? "" : `${filterLabel} `}pull requests outside Factory in the newest page.`;

  return (
    <FactorySlideover
      title="Remote pull requests"
      titleId="factory-remote-prs-title"
      testId="factory-remote-prs"
      onClose={onClose}
      footer={onImport && filter === "mine" && importable.length > 1 ? (
        <>
          <span>Imported pull requests stay in Factory until they merge or close.</span>
          <span className="factory-sheet__spacer" />
          <button
            type="button"
            className="button button--primary factory-btn--sm"
            data-testid="factory-remote-prs-import-mine"
            disabled={importing.size > 0}
            onClick={() => void importRows(importable)}
          >
            Import {importable.length} of mine
          </button>
        </>
      ) : undefined}
    >
      {project ? (
        <>
          {projects.length > 1 ? (
            <div className="factory-slideover__field">
              <label htmlFor={projectSelectId}>Project</label>
              <Select
                id={projectSelectId}
                className="settings-input"
                aria-label="Project"
                value={project.key}
                options={projectOptions}
                onChange={setProjectKey}
              />
            </div>
          ) : null}

          {onChangePrImport ? (
            <FactoryPrImportControl
              value={project.prImport}
              disabled={props.policyBusy}
              onChange={(next) => void onChangePrImport(project.key, next)}
            />
          ) : null}

          <form className="factory-remote-prs__search" role="search" onSubmit={(event) => void runSearch(event)}>
            <label className="factory-sr" htmlFor={searchId}>Find a pull request in {project.repository}</label>
            <input
              id={searchId}
              type="search"
              className="factory-remote-prs__input"
              value={query}
              placeholder="#123, a PR link, or words from the title"
              data-testid="factory-remote-prs-query"
              onChange={(event) => {
                setQuery(event.target.value);
                if (!event.target.value.trim() && (result || searching)) {
                  searchSeq.current += 1;
                  setSearching(false);
                  setSearchedQuery("");
                  setResult(undefined);
                  setError(undefined);
                }
              }}
            />
            <button
              type="submit"
              className="button button--secondary factory-btn--sm"
              disabled={!search || searching || !query.trim()}
              aria-busy={searching ? "true" : undefined}
            >
              {searching ? "Searching…" : "Find"}
            </button>
          </form>

          <div className="factory-segmented factory-segmented--sm" role="group" aria-label="Author">
            {FILTERS.map((entry) => (
              <button
                key={entry.value}
                type="button"
                aria-pressed={filter === entry.value}
                onClick={() => setFilter(entry.value)}
              >
                {entry.label}{" "}
                <span className="factory-segmented__count factory-num">{counts[entry.value]}</span>
              </button>
            ))}
          </div>

          {error ? <p className="factory-banner" role="alert">{error}</p> : null}

          <p className="factory-remote-prs__source">
            {activeResult
              ? `${activeResult.pullRequests.length}${activeResult.truncated ? "+" : ""} found in ${project.repository}`
              : `Newest open pull requests in ${project.repository} that are not in Factory`}
          </p>

          {rows.length > 0 ? (
            <ul className="factory-remote-prs__list" data-testid="factory-remote-prs-list">
              {rows.map((row) => {
                const reason = "importReason" in row ? row.importReason : undefined;
                const done = Boolean(reason) || imported.has(row.number);
                const busy = importing.has(row.number);
                const age = row.updatedAt !== undefined ? formatRelativeTime(row.updatedAt) : undefined;
                return (
                  <li key={row.number} className="factory-remote-pr" data-testid="factory-remote-pr">
                    <span className="factory-remote-pr__num factory-mono">#{row.number}</span>
                    <span className="factory-remote-pr__body">
                      <span className="factory-remote-pr__title">{row.title || `Pull request #${row.number}`}</span>
                      <span className="factory-remote-pr__meta">
                        {[
                          row.author ? (row.category === "viewer_authored" ? "You" : row.author) : undefined,
                          row.draft ? "Draft" : undefined,
                          age === undefined ? undefined
                            : age === "now" ? "updated just now"
                              : /^\d+[mhd]$/.test(age) ? `updated ${age} ago` : `updated ${age}`,
                        ].filter(Boolean).join(" · ")}
                      </span>
                    </span>
                    {done ? (
                      <span className="factory-remote-pr__state">In Factory</span>
                    ) : onImport ? (
                      <button
                        type="button"
                        className="button button--secondary factory-btn--sm"
                        aria-label={busy ? `Importing #${row.number} ${row.title}` : `Import #${row.number} ${row.title}`}
                        aria-disabled={busy ? "true" : undefined}
                        aria-busy={busy ? "true" : undefined}
                        data-testid="factory-remote-pr-import"
                        onClick={() => {
                          if (!busy) void importRows([row]);
                        }}
                      >
                        {busy ? "Importing…" : "Import"}
                      </button>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          ) : (
            <p className="factory-remote-prs__empty" data-testid="factory-remote-prs-empty">{emptyText}</p>
          )}
        </>
      ) : (
        <p className="factory-remote-prs__empty">Track a GitHub project to browse its pull requests.</p>
      )}
    </FactorySlideover>
  );
}
