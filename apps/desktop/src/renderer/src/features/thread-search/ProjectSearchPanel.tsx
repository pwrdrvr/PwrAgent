import { useEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type ReactElement } from "react";
import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import type { NavigationDirectoryRow } from "@pwragent/shared/contracts/navigation";
import {
  PROJECT_SEARCH_LIMITS,
  type ProjectSearchMatch,
  type ProjectSearchResponse,
  type ProjectSearchScope,
} from "@pwragent/shared/contracts/project-search";
import type { DesktopApplicationDiscoveryCandidate } from "@pwragent/shared/contracts/settings";
import { Select, type SelectOption } from "../../components/Select";
import { FileIcon, SearchIcon } from "../../icons";
import type { DesktopApi } from "../../lib/desktop-api";
import { formatDirectoryDisplayLabel } from "../../lib/scratch-workspace-labels";
import { tildifyPath } from "../../lib/tildify-path";
import { highlightSnippet } from "./highlight-snippet";

const THREAD_SCOPE = "thread";

type ProjectSearchSnapshot = {
  query: string;
  /** `thread`, or a project's directory key. Undefined until the operator picks one. */
  scope: string | undefined;
  semantic: boolean;
  response: ProjectSearchResponse | undefined;
};

/** Kept above the panel, so opening a result and going Back finds the list as it was. */
export type ProjectSearchState = {
  getSnapshot: () => ProjectSearchSnapshot;
  subscribe: (listener: () => void) => () => void;
  update: (patch: Partial<ProjectSearchSnapshot>) => void;
};

export function createProjectSearchState(): ProjectSearchState {
  let snapshot: ProjectSearchSnapshot = { query: "", scope: undefined, semantic: true, response: undefined };
  const listeners = new Set<() => void>();
  return {
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    update: (patch) => {
      snapshot = { ...snapshot, ...patch };
      for (const listener of listeners) listener();
    },
  };
}

export type ProjectSearchThread = { backend: AppServerBackendKind; threadId: string; title: string };

function Provenance({ match }: { match: ProjectSearchMatch }): ReactElement {
  const { exactSymbol, lexical, vector } = match.score;
  return (
    <span className="project-search-result__why">
      {exactSymbol ? <span className="project-search-result__reason">Symbol definition</span> : null}
      {lexical ? (
        <span className="project-search-result__reason tooltip-target"
          data-tooltip={`Rank ${lexical.rank} by text. Matched ${lexical.terms.join(", ")}.`}>
          Text #{lexical.rank}
        </span>
      ) : null}
      {vector ? (
        <span className="project-search-result__reason tooltip-target"
          data-tooltip={`Rank ${vector.rank} by meaning. Similarity ${vector.similarity.toFixed(2)}.`}>
          Meaning #{vector.rank}
        </span>
      ) : null}
    </span>
  );
}

function ProjectSearchResult(props: { match: ProjectSearchMatch; onOpen: () => void }): ReactElement {
  const { match } = props;
  const lines = match.excerpt.text.split("\n");
  const terms = match.symbol && match.score.exactSymbol ? match.symbol.name.split(".").at(-1)! : match.score.lexical?.terms.join(" ") ?? "";
  const copies = match.alsoIn?.length ?? 0;
  return (
    <div role="listitem">
      <button className="thread-search-result project-search-result" type="button" onClick={props.onOpen}>
        <span className="project-search-result__head">
          <FileIcon size={13} aria-hidden />
          <span className="project-search-result__path">{match.path}:{match.startLine}–{match.endLine}</span>
          {match.symbol ? (
            <span className="project-search-result__symbol">{match.symbol.kind} {match.symbol.name}</span>
          ) : null}
          <Provenance match={match} />
        </span>
        <span className="project-search-result__excerpt">
          {lines.map((line, index) => (
            <span className="project-search-result__line" key={index}>
              <span className="project-search-result__number" aria-hidden>{match.excerpt.startLine + index}</span>
              <span className="project-search-result__code">{line ? highlightSnippet(line, terms) : " "}</span>
            </span>
          ))}
        </span>
        {copies ? (
          <span className="project-search-result__copies">
            Same text in {match.alsoIn!.map((copy) => `${copy.path}:${copy.startLine}`).join(", ")}
          </span>
        ) : null}
      </button>
    </div>
  );
}

export function ProjectSearchPanel(props: {
  desktopApi?: DesktopApi;
  state: ProjectSearchState;
  /** The local thread that was open, whose folder is the first choice. */
  thread?: ProjectSearchThread;
  editorApplication?: DesktopApplicationDiscoveryCandidate;
}): ReactElement {
  const { desktopApi: api, state, thread } = props;
  const { query, scope: picked, semantic, response } = useSyncExternalStore(state.subscribe, state.getSnapshot);
  const consumerId = useId();
  const [directories, setDirectories] = useState<NavigationDirectoryRow[]>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();
  const generation = useRef(0);

  useEffect(() => {
    if (!api?.getNavigationQueryPage) return setDirectories([]);
    let cancelled = false;
    void api.getNavigationQueryPage({
      protocol: 2, consumer: "mentions", pageSize: 100, query: { kind: "directory-index", filter: "" },
    }, consumerId).then((page) => {
      if (!cancelled) setDirectories((page.directories ?? []).filter((row) => row.kind !== "unlinked" && Boolean(row.path)));
    }).catch(() => {
      if (!cancelled) setDirectories([]);
    });
    return () => {
      cancelled = true;
      void api.releaseNavigationQuery?.(consumerId);
    };
  }, [api, consumerId]);

  useEffect(() => () => {
    generation.current += 1;
    void api?.cancelProjectSearch?.().catch(() => undefined);
  }, [api]);

  const options = useMemo<SelectOption[]>(() => [
    ...(thread ? [{ value: THREAD_SCOPE, label: "This thread’s folder", description: thread.title }] : []),
    ...(directories ?? []).map((row) => ({
      value: row.key, label: formatDirectoryDisplayLabel(row) ?? row.label, description: tildifyPath(row.path!),
    })),
  ], [directories, thread]);
  // A pick outlives this panel. Its thread or project may not.
  const scope = options.some((option) => option.value === picked) ? picked! : options[0]?.value ?? "";

  const run = async (): Promise<void> => {
    if (!api?.searchProject || !query.trim() || !scope) return;
    const current = ++generation.current;
    const target: ProjectSearchScope = scope === THREAD_SCOPE && thread
      ? { kind: "thread", backend: thread.backend, threadId: thread.threadId }
      : { kind: "project", directoryKey: scope };
    setLoading(true);
    setError(undefined);
    state.update({ response: undefined });
    try {
      const result = await api.searchProject({ scope: target, query, semantic, limit: 20 });
      if (generation.current === current) state.update({ response: result });
    } catch (failure) {
      if (generation.current !== current) return;
      // Electron puts the channel and the error's class before its message.
      const message = failure instanceof Error ? failure.message : String(failure);
      setError(message.replace(/^Error invoking remote method '[^']*': (?:\w+: )?/u, ""));
    } finally {
      if (generation.current === current) setLoading(false);
    }
  };

  const open = (match: ProjectSearchMatch): void => {
    if (!response || !api) return;
    const separator = response.root.includes("\\") ? "\\" : "/";
    const targetPath = response.root + separator + match.path.split("/").join(separator);
    const failed = () => setError(`Could not open ${match.path}.`);
    if (props.editorApplication && api.openApplication) {
      void api.openApplication({
        applicationId: props.editorApplication.id, kind: "editor", targetPath, targetLine: match.excerpt.startLine,
      }).catch(failed);
      return;
    }
    void api.openPath?.({ path: targetPath }).then((result) => { if (!result.opened) failed(); }, failed);
  };

  const matches = response?.matches ?? [];
  return (
    <>
      <form className="thread-search__form" onSubmit={(event) => { event.preventDefault(); void run(); }}>
        <div className="thread-search__field">
          <span className="thread-search__field-icon" aria-hidden><SearchIcon size={16} /></span>
          <input
            autoFocus
            aria-label="Search project files"
            maxLength={PROJECT_SEARCH_LIMITS.maxQueryChars}
            placeholder="Search files · a symbol, a file name, or a question"
            value={query}
            onChange={(event) => state.update({ query: event.currentTarget.value })}
          />
        </div>
        <Select
          aria-label="Project to search"
          className="project-search__scope"
          options={options}
          placeholder={directories ? "No projects" : "Loading projects…"}
          value={scope}
          valueTooltip
          onChange={(value) => state.update({ scope: value, response: undefined })}
        />
        <button className="button button--primary thread-search__submit" type="submit" disabled={!query.trim() || !scope}>
          <SearchIcon size={15} aria-hidden />
          <span>{loading ? "Searching" : "Search"}</span>
        </button>
      </form>
      <label className="composer__checkbox project-search__semantic">
        <input type="checkbox" checked={semantic} onChange={(event) => state.update({ semantic: event.currentTarget.checked })} />
        <span>Also match by meaning, using the local embedding model</span>
      </label>

      {error ? <p className="thread-search__error" role="alert">{error}</p> : null}

      {response ? (
        <div className="thread-search-results-meta">
          <span className="thread-search-results-meta__count" role="status">
            <strong>{matches.length}</strong> {matches.length === 1 ? "result" : "results"}
            {response.truncated ? " · Showing the top matches" : ""}
          </span>
          <span className="project-search__coverage">
            {response.semantic.status === "used"
              ? `Compared ${response.semantic.passages} passages by meaning${response.semantic.complete ? "" : ", not the whole project"}`
              : response.semantic.status === "unavailable" ? response.semantic.message : ""}
            {response.coverage.scannedFiles < response.coverage.eligibleFiles
              ? ` Searched ${response.coverage.scannedFiles} of ${response.coverage.eligibleFiles} files.` : ""}
          </span>
        </div>
      ) : null}

      {matches.length ? (
        <div className="thread-search-results" role="list" aria-label="File results">
          {matches.map((match) => (
            <ProjectSearchResult key={`${match.path}:${match.startLine}-${match.endLine}`} match={match} onOpen={() => open(match)} />
          ))}
        </div>
      ) : (
        <div className="thread-search-empty">
          <span className="thread-search-empty__glyph" aria-hidden><SearchIcon size={22} /></span>
          <p className="thread-search-empty__title">
            {loading ? "Searching files…" : response ? "No files match that search" : "Search your project’s files"}
          </p>
          <p className="thread-search-empty__hint">
            {response && !loading
              ? "Try another word, or part of a symbol or file name."
              : "Skips ignored files, credentials, lockfiles and dependencies."}
          </p>
        </div>
      )}
    </>
  );
}
