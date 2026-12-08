import {
  Fragment,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactElement,
} from "react";
import { createPortal } from "react-dom";
import { isSubthreadLaunchpadKey, type NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { isWindowsFilesystemPath } from "@pwragent/shared/path-display";
import { parseThreadJumpQuery } from "@pwragent/shared/thread-jump-match";
import { textMatchesJumpQuery } from "@pwragent/shared/jump-search-text";
import { FolderIcon, SearchIcon, SettingsIcon } from "../../icons";
import { getDesktopApi } from "../../lib/desktop-api";
import { useModalDialog } from "../../lib/useModalDialog";
import { threadSummaryIdentityKey } from "../../lib/federated-thread-events";
import { insertProjectMention, projectMentionAtCursor } from "../thread-search/ProjectSearchInput";
import { InstanceChip } from "../federation/InstanceGlyph";
import { JumpPaletteRowTime, JumpPaletteThreadRow } from "./JumpPaletteThreadRow";
import { JUMP_MAX_RESULTS, useThreadJumpSearch } from "./useThreadJumpSearch";
import { useJumpPaletteSettings, type JumpPaletteSettingsSource } from "./useJumpPaletteSettings";
import type { SettingsSearchItem } from "../settings/settings-search";
import type { NavigationDirectoryView } from "../../lib/navigation-loaded-rows";
import { useNavigationQueryResource } from "../../lib/useNavigationQueryResource";
import { readRendererFederationLabel, readRendererFederationTarget } from "../../lib/federation-window";
import { formatDirectoryDisplayLabel } from "../../lib/scratch-workspace-labels";

/** Provider history can include foreign paths without a federation owner. */
function foreignProjectPlatform(path: string | undefined, platform: string | undefined): string | undefined {
  if (!path || !platform) return undefined;
  const windowsPath = isWindowsFilesystemPath(path);
  if (platform !== "win32" && windowsPath) return "Windows";
  if (platform === "win32" && !windowsPath && path.startsWith("/")) return "Unix";
  return undefined;
}

type JumpResult = { kind: "project"; directory: NavigationDirectoryView }
  | { kind: "thread"; thread: NavigationThreadSummary }
  | { kind: "setting"; item: SettingsSearchItem }
  /** Every Settings match, in Settings search: the row after the first few. */
  | { kind: "settings-all"; total: number };

function jumpResultKey(row: JumpResult): string {
  switch (row.kind) {
    case "project": return `project:${row.directory.key}`;
    case "thread": return threadSummaryIdentityKey(row.thread);
    case "setting": return `setting:${row.item.id}`;
    case "settings-all": return "settings-all";
  }
}

type SidebarSearchPopupProps = {
  threads: readonly NavigationThreadSummary[];
  thinkingThreadKeys?: Record<string, boolean>;
  projects?: readonly NavigationDirectoryView[];
  onJumpToProject?: (directory: NavigationDirectoryView) => void;
  onJumpToThread: (thread: NavigationThreadSummary) => void;
  /**
   * Selecting a result owned by another instance. Falls back to
   * `onJumpToThread` when not provided.
   */
  onJumpToRemoteThread?: (thread: NavigationThreadSummary) => void;
  onClose: () => void;
  /**
   * Runs the typed query in the full search screen, which also reads message
   * content. Given, the palette advertises it: ⌘↵ at any time, ↵ when nothing
   * here matches, and a button in each place. The Star Map leaves it out.
   */
  onSearchAllThreads?: (query: string) => void;
  /**
   * What picking a result does here, for the dialog's accessible name and
   * the field's own label. The Star Map opens the same palette to fly its
   * camera to a card rather than to scroll a list, and "Jump to thread"
   * would describe an action that surface does not have.
   */
  label?: string;
  placeholder?: string;
  /**
   * Given, a typed query also lists matching Settings entries, as Settings
   * search finds them, after the threads and projects.
   */
  settings?: JumpPaletteSettingsSource;
};

/**
 * Quick-jump palette (⌘K, or ⌘F while the sidebar is focused). An empty query
 * shows the ten most recently active threads. Local threads filter instantly
 * from the in-memory thread set by title, PR number, branch,
 * and linked directory; connected federation peers are queried asynchronously
 * (debounced) and append below the local hits with an instance chip. ↑/↓ move
 * the active row across both sections, Enter (or click) jumps, Escape closes.
 *
 * It renders through a PORTAL onto `document.body`, and that is load-bearing
 * twice over. `.sidebar` declares `container: sidebar / inline-size`, and an
 * element with a `container-type` is a containing block for fixed-position
 * descendants — a scrim left inside the rail would size itself to the ~300px
 * sidebar rather than the window, and the rail's `overflow: hidden` would clip
 * it besides. The portal also survives `⌘B`, which hides the sidebar with
 * `display: none` while leaving this component mounted, so the palette no
 * longer needs the sidebar revealed underneath it to be visible at all.
 */
export function SidebarSearchPopup(props: SidebarSearchPopupProps): ReactElement {
  const label = props.label ?? (props.onJumpToProject ? "Jump to thread or project" : "Jump to thread");
  const [query, setQuery] = useState("");
  const [cursor, setCursor] = useState(0);
  // The row the operator chose with an arrow or the pointer. Rows can be
  // replaced under it (owner results, the recent-threads page), and Enter
  // must synchronously open the row currently highlighted on screen.
  const [selectionCursor, setSelectionCursor] = useState<{
    query: string;
    index: number;
    chosenKey?: string;
  }>({ query: "", index: 0 });
  // Chromium re-runs hover when rows appear under a still pointer. Only a
  // move to new coordinates is the operator pointing at a row.
  const lastPointer = useRef<{ x: number; y: number } | undefined>(undefined);
  const inputRef = useRef<HTMLInputElement>(null);
  const pendingCursor = useRef<number | undefined>(undefined);
  const listRef = useRef<HTMLUListElement>(null);
  const idPrefix = useId();
  const listId = `${idPrefix}-results`;
  const rowId = (index: number): string => `${idPrefix}-row-${index}`;
  const searchAllId = `${idPrefix}-search-all`;
  // A layer and a trap like any dialog, so Escape and Tab have one owner
  // when ⌘K opens this over a dialog, and focus goes back on close. The
  // Tab order inside stays this component's own: see handleKeyDown.
  const panelRef = useModalDialog({
    onClose: props.onClose,
    initialFocus: inputRef,
    ownTabOrder: true,
  });

  const trimmed = query.trim();
  const parsedQuery = useMemo(() => parseThreadJumpQuery(trimmed), [trimmed]);
  // While the caret is in an `@…` token, the list completes it with projects,
  // as thread search's field does; picking one narrows the threads below.
  const mention = useMemo(() => projectMentionAtCursor(query, cursor), [query, cursor]);
  // A completed mention is a filter, not a project to jump to.
  const projectRowsWanted = Boolean(props.onJumpToProject) && parsedQuery.projects.length === 0;
  const projectFilter = mention
    ? mention.query.trim().toLowerCase()
    : trimmed && projectRowsWanted ? trimmed : undefined;
  const threadQuery = mention ? "" : trimmed;
  const federationTarget = readRendererFederationTarget();
  const ownerInstanceId = federationTarget?.instanceId;
  const platform = getDesktopApi()?.platform;
  const {
    jumpText,
    results,
    remoteRows,
    ownerSearch,
    recentThreads,
    remote: {
      available: remoteSearchAvailable,
      completedPeerCount: remoteCompletedPeerCount,
      loading: remoteLoading,
      notes: remoteNotes,
      totalPeerCount: remoteTotalPeerCount,
    },
  } = useThreadJumpSearch({ query, threadQuery, threads: props.threads, desktopApi: getDesktopApi() });

  const projectSearch = useNavigationQueryResource({
    desktopApi: getDesktopApi(),
    request: projectFilter !== undefined ? {
      protocol: 2, consumer: "search", inventory: "owner",
      federationTarget,
      query: { kind: "directory-index", filter: projectFilter }, pageSize: 100,
    } : undefined,
  });
  const rankedProjects = useMemo(() => {
    if (projectFilter === undefined) return [];
    const query = projectFilter.toLowerCase();
    const candidates = new Map((props.projects ?? []).map((directory) => [directory.key, directory]));
    if (projectSearch.state?.request.query.kind === "directory-index"
      && projectSearch.state.request.query.filter === projectFilter) {
      for (const directory of projectSearch.state.page?.directories ?? []) candidates.set(directory.key, directory);
    }
    const displayLabel = (directory: NavigationDirectoryView): string =>
      formatDirectoryDisplayLabel(directory) ?? directory.label;
    const rank = (directory: NavigationDirectoryView): number => {
      const names = [displayLabel(directory), directory.path?.split(/[\\/]/).filter(Boolean).at(-1) ?? ""].map((name) => name.toLowerCase());
      return names.includes(query) ? 0 : names.some((name) => name.startsWith(query)) ? 1 : 2;
    };
    return [...candidates.values()].filter((directory) =>
      (directory.kind === "directory" || directory.kind === "workspace")
      && directory.localAvailability !== "unconfigured"
      && !isSubthreadLaunchpadKey(directory.key)
      && (!query || [displayLabel(directory), directory.path].some((text) => textMatchesJumpQuery(text, query))))
      .sort((left, right) =>
        (ownerInstanceId ? 0 : Number(Boolean(foreignProjectPlatform(left.path, platform)))
          - Number(Boolean(foreignProjectPlatform(right.path, platform))))
        || rank(left) - rank(right)
        || displayLabel(left).localeCompare(displayLabel(right)))
      .slice(0, JUMP_MAX_RESULTS)
      // A foreign-platform path keeps its place behind every local project,
      // so it never leads, however exactly it is named.
      .map((directory) => ({ directory, exact: rank(directory) === 0
        && (Boolean(ownerInstanceId) || !foreignProjectPlatform(directory.path, platform)) }));
  }, [projectFilter, props.projects, projectSearch.state, ownerInstanceId, platform]);

  // Only a project named by the whole query leads the threads. The first row
  // is the one Enter opens, and a prefix or path match is usually incidental:
  // `pwr` matches every repository under ~/pwrdrvr, so leading with those sent
  // a thread search to a project launchpad, and the sidebar to Directories.
  // While an `@` mention completes, the list holds projects alone.
  const leadProjects = useMemo(
    () => rankedProjects.filter(({ exact }) => mention || exact).map(({ directory }) => directory),
    [mention, rankedProjects],
  );
  // Held back while the owner search may still add threads and none have
  // arrived. A thread outside the loaded rows (any thread the current lens
  // does not hold) is found only by that search, so until it answers the
  // trailing projects would be the first rows, and the ones Enter opens.
  const holdTrailingProjects = results.length === 0 && ownerSearch.loading;
  const trailingProjects = useMemo(
    () => mention || holdTrailingProjects ? []
      : rankedProjects.filter(({ exact }) => !exact).map(({ directory }) => directory),
    [holdTrailingProjects, mention, rankedProjects],
  );
  const projectCount = leadProjects.length + trailingProjects.length;

  // Settings answer a typed query that is not narrowing to a project. They
  // follow the threads and projects, so like the trailing projects they wait
  // for the thread search rather than become the row Enter opens before it
  // answers. Peer threads, which arrive last, append below them.
  const settingsQuery = props.settings && !mention && parsedQuery.projects.length === 0 ? trimmed : "";
  const settingsSearch = useJumpPaletteSettings({
    source: props.settings,
    query: settingsQuery,
    desktopApi: getDesktopApi(),
  });
  const settingRows = useMemo((): JumpResult[] => {
    if (holdTrailingProjects || settingsSearch.results.length === 0) return [];
    return [
      ...settingsSearch.results.map((item): JumpResult => ({ kind: "setting", item })),
      ...(settingsSearch.total > settingsSearch.results.length
        ? [{ kind: "settings-all", total: settingsSearch.total } as const]
        : []),
    ];
  }, [holdTrailingProjects, settingsSearch]);

  const combinedRows = useMemo(
    (): JumpResult[] => [
      ...leadProjects.map((directory): JumpResult => ({ kind: "project", directory })),
      ...results.map((thread): JumpResult => ({ kind: "thread", thread })),
      ...trailingProjects.map((directory): JumpResult => ({ kind: "project", directory })),
      ...settingRows,
      ...remoteRows.map((thread): JumpResult => ({ kind: "thread", thread })),
    ],
    [leadProjects, results, trailingProjects, settingRows, remoteRows],
  );
  // The "every match" row is a way into Settings search, not a result.
  const resultCount = combinedRows.length - (settingRows.at(-1)?.kind === "settings-all" ? 1 : 0);

  const combinedRowKeys = useMemo(
    () => combinedRows.map(jumpResultKey),
    [combinedRows],
  );
  const activeCursor = selectionCursor.query === query
    ? selectionCursor
    : { query, index: 0 };
  const chosenRowIndex = activeCursor.chosenKey === undefined
    ? -1
    : combinedRowKeys.indexOf(activeCursor.chosenKey);
  const activeIndex = combinedRows.length === 0
    ? 0
    : chosenRowIndex >= 0
      ? chosenRowIndex
      : Math.min(activeCursor.index, combinedRows.length - 1);

  const pickRow = (index: number): void => {
    const key = combinedRowKeys[index];
    setSelectionCursor({ query, index, ...(key !== undefined ? { chosenKey: key } : {}) });
  };

  const pointAtRow = (event: ReactMouseEvent<HTMLElement>, index: number): void => {
    const previous = lastPointer.current;
    lastPointer.current = { x: event.clientX, y: event.clientY };
    if (!previous || (previous.x === event.clientX && previous.y === event.clientY)) return;
    if (index !== activeIndex) pickRow(index);
  };

  useLayoutEffect(() => {
    if (pendingCursor.current === undefined) return;
    inputRef.current?.setSelectionRange(pendingCursor.current, pendingCursor.current);
    pendingCursor.current = undefined;
  }, [query]);

  const completeMention = (directory: NavigationDirectoryView): void => {
    if (!mention) return;
    const next = insertProjectMention(query, mention, directory);
    pendingCursor.current = next.cursor;
    setCursor(next.cursor);
    setQuery(next.value);
  };

  const chooseProject = (directory: NavigationDirectoryView): void => {
    if (mention) {
      completeMention(directory);
      return;
    }
    props.onJumpToProject?.(directory);
    props.onClose();
  };

  // Settle the stored cursor after rows change: keep the chosen row's new
  // index if it survived, and forget a disappeared chosen key so a later
  // reappearance cannot teleport the highlight off the row now on screen.
  useEffect(() => {
    setSelectionCursor((current) => {
      if (current.query !== query) {
        return { query, index: 0 };
      }
      const nextChosen = current.chosenKey === undefined
        ? undefined
        : combinedRowKeys.includes(current.chosenKey)
          ? current.chosenKey
          : combinedRowKeys[activeIndex];
      if (current.index === activeIndex && current.chosenKey === nextChosen) {
        return current;
      }
      return {
        query,
        index: activeIndex,
        ...(nextChosen !== undefined ? { chosenKey: nextChosen } : {}),
      };
    });
  }, [activeIndex, combinedRowKeys, query]);

  // Keyboard steering is the point of this surface, so the active row has to
  // stay on screen once the list scrolls past its own height.
  useEffect(() => {
    const row = listRef.current?.querySelector(".jump-palette__row.is-active");
    // jsdom has no layout and so no scrollIntoView; guard the same way
    // ThreadRow's reveal effect does.
    if (typeof row?.scrollIntoView !== "function") {
      return;
    }
    row.scrollIntoView({ block: "nearest" });
  }, [activeIndex, combinedRows.length]);

  const openSetting = (item: SettingsSearchItem): void => {
    props.settings?.onOpen(item.target);
    props.onClose();
  };

  const openSettingsSearch = (): void => {
    props.settings?.onSearch(trimmed);
    props.onClose();
  };

  const jump = (thread: NavigationThreadSummary): void => {
    const remote = Boolean(thread.federation);
    if (remote && props.onJumpToRemoteThread) {
      props.onJumpToRemoteThread(thread);
    } else {
      props.onJumpToThread(thread);
    }
    props.onClose();
  };

  // The palette matches titles, PR numbers, branches and projects. The search
  // screen also reads message content, so it is where a query goes next.
  // Nothing matched, and nothing is still searching that could.
  const showEmpty =
    Boolean(trimmed)
    && combinedRows.length === 0
    && (Boolean(mention) || !remoteLoading)
    && !projectSearch.loading
    && !holdTrailingProjects;
  const canSearchAll = Boolean(props.onSearchAllThreads) && Boolean(trimmed) && !mention;
  // Plain ↵ searches everything only once the quick search has settled on
  // nothing. While a search may still add a row, ↵ waits for it as before.
  const enterSearchesAll = canSearchAll && showEmpty;
  const searchAll = (): void => {
    if (!canSearchAll) return;
    props.onSearchAllThreads?.(trimmed);
    props.onClose();
  };
  const searchAllChord = platform === "darwin" ? "⌘↵" : "Ctrl+↵";

  const openPullRequest = (url: string): void => {
    window.open(url, "_blank", "noopener,noreferrer");
    props.onClose();
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    const active = combinedRows[activeIndex];
    if (
      event.key === "Tab"
      && mention
      && active?.kind === "project"
      && event.target === inputRef.current
    ) {
      event.preventDefault();
      completeMention(active.directory);
      return;
    }
    if (event.key === "Tab") {
      event.preventDefault();
      const target = event.target instanceof HTMLElement
        ? event.target
        : undefined;
      const targetRow = target?.closest<HTMLElement>('[role="row"]');
      const activeRow = listRef.current?.querySelector<HTMLElement>(
        '[role="row"][aria-selected="true"]',
      );
      const row = targetRow ?? activeRow;
      const chips = Array.from(
        row?.querySelectorAll<HTMLElement>("[data-pr-chip]") ?? [],
      );

      // The field owns grid steering through aria-activedescendant. Tab
      // temporarily enters the active row's PR actions; once the row's chips
      // are exhausted, focus returns to the field instead of escaping the
      // modal into the dimmed app.
      if (target === inputRef.current) {
        const chip = event.shiftKey ? chips.at(-1) : chips[0];
        (chip ?? inputRef.current)?.focus();
        return;
      }

      const chipIndex = target ? chips.indexOf(target) : -1;
      const nextIndex = chipIndex + (event.shiftKey ? -1 : 1);
      const nextChip = chipIndex >= 0 ? chips[nextIndex] : undefined;
      (nextChip ?? inputRef.current)?.focus();
      return;
    }
    // Arrow and Enter steer the aria-activedescendant list only while the
    // field owns focus. A focused PR chip handles its own activation keys.
    if (
      event.target !== inputRef.current
      && document.activeElement !== inputRef.current
    ) {
      return;
    }
    // The arrows wrap, so the bottom row is one ArrowUp away from the top.
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const count = combinedRows.length;
      if (count === 0) return;
      const step = event.key === "ArrowDown" ? 1 : -1;
      pickRow((activeIndex + step + count) % count);
      return;
    }
    if (event.key === "Enter") {
      if (event.nativeEvent.isComposing) return;
      event.preventDefault();
      // ⌘↵ always searches everything; plain ↵ does when nothing matched.
      if (event.metaKey || event.ctrlKey || enterSearchesAll) {
        searchAll();
      } else if (!active) {
        return;
      } else if (active.kind === "project") {
        chooseProject(active.directory);
      } else if (active.kind === "setting") {
        openSetting(active.item);
      } else if (active.kind === "settings-all") {
        openSettingsSearch();
      } else {
        jump(active.thread);
      }
    }
  };

  const renderRow = (
    thread: NavigationThreadSummary,
    index: number,
  ): ReactElement => (
    <JumpPaletteThreadRow
      key={threadSummaryIdentityKey(thread)}
      thread={thread}
      thinkingThreadKeys={props.thinkingThreadKeys}
      id={rowId(index)}
      active={index === activeIndex}
      query={jumpText}
      onPoint={(event) => pointAtRow(event, index)}
      onChoose={() => jump(thread)}
      onOpenPullRequest={openPullRequest}
    />
  );

  // The divider only earns its place once there are rows under it. In-flight
  // peer latency is the footer's job now, so a loading state no longer leaves
  // a section header standing over nothing.
  const showRemoteSection =
    Boolean(trimmed) && remoteSearchAvailable && remoteRows.length > 0;
  // The grid is only in the DOM once it has rows, so `aria-controls` has to
  // come and go with it — a dangling idref is an invalid attribute value, not
  // a harmless one.
  const listVisible = projectCount > 0 || results.length > 0 || settingRows.length > 0 || showRemoteSection;
  // Trailing projects sit under their own divider once anything precedes them,
  // as peer threads do under "Other instances", and so do Settings.
  const showProjectSection = trailingProjects.length > 0 && leadProjects.length + results.length > 0;
  const showSettingsSection = settingRows.length > 0 && projectCount + results.length > 0;
  const settingsStart = projectCount + results.length;
  const remoteStart = settingsStart + settingRows.length;
  const renderSettingRow = (row: JumpResult, offset: number): ReactElement | null => {
    const index = settingsStart + offset;
    const id = rowId(index);
    if (row.kind === "settings-all") {
      return (
        // A row like the rest, so the arrows reach it; it opens Settings
        // searching for the query, where every match is listed.
        <li
          key="settings-all"
          role="row"
          aria-selected={index === activeIndex}
          className={`jump-palette__row${index === activeIndex ? " is-active" : ""}`}
          onMouseMove={(event) => pointAtRow(event, index)}
          onClick={openSettingsSearch}
        >
          <SearchIcon size={14} aria-hidden />
          <span id={id} role="gridcell" className="jump-palette__row-title jump-palette__row-title--quiet">
            Show all {row.total} Settings matches
          </span>
        </li>
      );
    }
    if (row.kind !== "setting") return null;
    const { item } = row;
    return (
      // A grid row like the project rows: the title cell is the field's
      // aria-activedescendant, described by the cell with where it lives.
      <li
        key={`setting:${item.id}`}
        role="row"
        aria-selected={index === activeIndex}
        className={`jump-palette__row${index === activeIndex ? " is-active" : ""}`}
        onMouseMove={(event) => pointAtRow(event, index)}
        onClick={() => openSetting(item)}
      >
        <SettingsIcon size={14} aria-hidden />
        <span id={id} role="gridcell" aria-describedby={`${id}-meta`} className="jump-palette__row-title">
          {item.label}
        </span>
        <span id={`${id}-meta`} role="gridcell" className="jump-palette__row-meta">
          {/* Spaces between the parts, so the description reads as words. */}
          {item.unavailableReason ? (
            <>
              <span className="jump-palette__row-reason">{item.unavailableReason}</span>
              {" "}
            </>
          ) : null}
          <span className="jump-palette__row-path">
            {item.path.map((segment, segmentIndex) => (
              <Fragment key={segmentIndex}>
                {segmentIndex > 0 ? (
                  <>
                    {" "}
                    <span aria-hidden="true">›</span>
                    {" "}
                  </>
                ) : null}
                {segment}
              </Fragment>
            ))}
          </span>
          {" "}
          <span className="jump-palette__row-repo">Settings</span>
        </span>
      </li>
    );
  };
  const renderProjectRow = (directory: NavigationDirectoryView, index: number): ReactElement => (
    // A grid row like the thread rows (see JumpPaletteThreadRow): the title
    // cell is the field's aria-activedescendant, the rest is one meta cell.
    <li
      key={`project:${directory.key}`}
      role="row"
      aria-selected={index === activeIndex}
      className={`jump-palette__row${index === activeIndex ? " is-active" : ""}`}
      onMouseMove={(event) => pointAtRow(event, index)}
      onClick={() => chooseProject(directory)}
      title={directory.path}
    >
      <FolderIcon size={14} aria-hidden />
      <span id={rowId(index)} role="gridcell" aria-describedby={`${rowId(index)}-meta`}
        className="jump-palette__row-title">
        {formatDirectoryDisplayLabel(directory) ?? directory.label}
      </span>
      <span id={`${rowId(index)}-meta`} role="gridcell" className="jump-palette__row-meta">
        {ownerInstanceId ? (
          <InstanceChip instanceId={ownerInstanceId}
            label={readRendererFederationLabel() ?? ownerInstanceId} />
        ) : foreignProjectPlatform(directory.path, platform) ? (
          <span className="chip chip--instance tooltip-target"
            data-tooltip="This path belongs to another operating system.">
            Other machine · {foreignProjectPlatform(directory.path, platform)}
          </span>
        ) : null}
        <span className="jump-palette__row-branch">{directory.path}</span>
        <span className="jump-palette__row-repo">{mention ? "Filter" : "Project"}</span>
        {directory.latestUpdatedAt ? <JumpPaletteRowTime timestamp={directory.latestUpdatedAt} /> : null}
      </span>
    </li>
  );

  return createPortal(
    <div
      className="jump-palette"
      onPointerDown={(event: ReactPointerEvent<HTMLDivElement>) => {
        // Scrim press only. A drag that starts inside the panel and releases
        // out here must not count as a dismissal.
        if (event.target === event.currentTarget) {
          props.onClose();
        }
      }}
    >
      <div
        ref={panelRef}
        className="jump-palette__panel"
        role="dialog"
        aria-modal="true"
        aria-label={label}
        // Bound on the panel, not the field: pressing any non-focusable chrome
        // in here (the footer legend, the padding around the input) moves focus
        // to <body> in Chromium, and a handler on the input alone would leave
        // the palette in a dead state where ↑↓ and typing do nothing. (Escape
        // is the modal layer's, which answers from <body> too.) Keydown
        // bubbles from the field either way.
        onKeyDown={handleKeyDown}
        // And keep the caret there in the first place. Suppressing the default
        // focus move on every press but the field's own costs nothing — click
        // still fires, so rows activate normally — and means no press inside
        // the palette can strand the keyboard.
        onMouseDown={(event: ReactMouseEvent<HTMLDivElement>) => {
          if (event.target === inputRef.current) {
            return;
          }
          event.preventDefault();
          inputRef.current?.focus();
        }}
      >
        <div className="jump-palette__field">
          <span className="jump-palette__icon" aria-hidden>
            <SearchIcon size={16} />
          </span>
          <input
            ref={inputRef}
            className="jump-palette__input"
            role="combobox"
            aria-label={label}
            aria-expanded={listVisible}
            aria-haspopup="grid"
            aria-autocomplete="list"
            aria-controls={listVisible ? listId : undefined}
            aria-activedescendant={
              listVisible ? rowId(activeIndex) : undefined
            }
            // The search-all buttons stay out of the Tab order, so the field
            // names the key that runs it: "↵ search all" or "⌘↵ search all".
            aria-describedby={canSearchAll ? searchAllId : undefined}
            aria-keyshortcuts={canSearchAll
              ? enterSearchesAll ? "Enter" : "Meta+Enter Control+Enter"
              : undefined}
            autoComplete="off"
            spellCheck={false}
            placeholder={props.placeholder ?? `${label}, PR #, branch · @project to narrow`}
            value={query}
            onChange={(event) => {
              setCursor(event.target.selectionStart ?? event.target.value.length);
              setQuery(event.target.value);
            }}
            onSelect={(event) => setCursor(event.currentTarget.selectionStart ?? query.length)}
          />
          <span className="jump-palette__esc" aria-hidden>
            esc
          </span>
        </div>
        {listVisible ? (
          <ul
            className="jump-palette__results"
            id={listId}
            ref={listRef}
            role="grid"
            aria-label={mention ? "Projects"
              : settingRows.length > 0
                ? props.onJumpToProject ? "Threads, projects, and settings" : "Threads and settings"
                : props.onJumpToProject ? "Threads and projects" : "Threads"}
          >
            {leadProjects.map((directory, index) => renderProjectRow(directory, index))}
            {results.map((thread, index) => renderRow(thread, leadProjects.length + index))}
            {showProjectSection ? (
              <li
                aria-hidden="true"
                className="jump-palette__section-divider"
                role="presentation"
              >
                Projects
              </li>
            ) : null}
            {trailingProjects.map((directory, index) =>
              renderProjectRow(directory, leadProjects.length + results.length + index),
            )}
            {showRemoteSection ? (
              <li
                aria-hidden="true"
                className="jump-palette__section-divider"
                role="presentation"
              >
                Other instances
              </li>
            ) : null}
            {showSettingsSection ? (
              <li
                aria-hidden="true"
                className="jump-palette__section-divider"
                role="presentation"
              >
                Settings
              </li>
            ) : null}
            {settingRows.map(renderSettingRow)}
            {remoteRows.map((thread, index) => renderRow(thread, remoteStart + index))}
          </ul>
        ) : showEmpty ? (
          <div className="jump-palette__empty">
            <p role="status">{mention
              ? projectSearch.state?.error ? "Projects unavailable" : "No matching projects"
              : props.settings
                ? props.onJumpToProject ? "No threads, projects, or settings match" : "No threads or settings match"
                : props.onJumpToProject ? "No threads or projects match" : "No threads match"}</p>
            {canSearchAll ? (
              <button type="button" tabIndex={-1} className="jump-palette__search-all" onClick={searchAll}>
                <SearchIcon size={14} aria-hidden />
                <span className="jump-palette__search-all-label">
                  Search message content for “{trimmed}”
                </span>
                <kbd aria-hidden>↵</kbd>
              </button>
            ) : null}
          </div>
        ) : null}
        <div className="jump-palette__foot">
          <span>↑↓ navigate</span>
          {/* With no row to open, ↵ is the search-all key, and says so. */}
          {enterSearchesAll
            ? null
            : <span>{mention ? "↵ narrow to project" : "↵ open"}</span>}
          {canSearchAll ? (
            <button
              type="button"
              tabIndex={-1}
              id={searchAllId}
              className="jump-palette__foot-action tooltip-target"
              data-tooltip="Search titles and message content in the search screen"
              onClick={searchAll}
            >
              {enterSearchesAll ? "↵" : searchAllChord} search all
            </button>
          ) : null}
          <span>esc close</span>
          <span className="jump-palette__foot-spacer" />
          {/* Peer latency lives in the footer rather than as a list row: a
              status line that grows and vanishes between keystrokes would push
              results under the operator's cursor mid-selection. */}
          {ownerSearch.error ? <span className="jump-palette__foot-remote" title={ownerSearch.error} role="status">
            {ownerSearch.error}
          </span> : null}
          {projectSearch.state?.error ? <span className="jump-palette__foot-remote" role="status">
            Project search unavailable
          </span> : null}
          {!trimmed && recentThreads.state?.error ? <span className="jump-palette__foot-remote" role="status">
            Recent threads unavailable
          </span> : null}
          {remoteLoading || ownerSearch.loading || projectSearch.loading || (!trimmed && recentThreads.loading) ? (
            <span className="jump-palette__foot-remote">
              {!trimmed ? "Loading recent threads…" : remoteLoading ? "Searching other instances…" : projectSearch.loading ? "Searching projects…" : "Searching threads…"}
              {remoteTotalPeerCount > 0
                ? ` ${remoteCompletedPeerCount}/${remoteTotalPeerCount}`
                : ""}
            </span>
          ) : remoteNotes.length ? (
            <span className="jump-palette__foot-remote" title={remoteNotes.join("\n")} role="status">
              Some instances could not be searched
            </span>
          ) : null}
          {trimmed ? (
            <span className="jump-palette__foot-count">
              {resultCount}
              {resultCount === 1 ? " result" : " results"}
            </span>
          ) : null}
        </div>
      </div>
    </div>,
    document.body,
  );
}
