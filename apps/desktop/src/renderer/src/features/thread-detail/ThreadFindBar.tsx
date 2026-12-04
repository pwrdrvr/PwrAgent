import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent,
  type ReactElement,
  type RefObject,
} from "react";
import { CloseIcon, SearchIcon } from "../../icons";
import { MountedTranscriptSearch, transcriptMatchRange } from "./mounted-transcript-search";
import { subscribeTranscriptWindow, transcriptWindowIn, type TranscriptSearchResults } from "./transcript-window-navigation";
import { detachTranscriptBottomGlue } from "./transcript-scroll-fit";

const HIGHLIGHT_ALL = "thread-find";
const HIGHLIGHT_ACTIVE = "thread-find-active";

// Safety cap on automatic older-history search. `hasMoreHistory` normally
// stops it once the thread is fully loaded; this guards the pathological case
// where matched text never renders in the DOM (e.g. markdown reflowed it across
// nodes) so a deep link or manually entered query cannot page forever.
const MAX_AUTO_LOADS = 60;

// How many animation frames (~2.5s at 60fps) the deep-link landing keeps the
// match pinned to center while a heavy thread finishes reflowing after load.
const HOLD_CENTERED_FRAMES = 150;

type ThreadFindBarProps = {
  /** The element whose text content is searched (the transcript). */
  containerRef: RefObject<HTMLElement | null>;
  /**
   * Re-run matching whenever this changes (thread switch, new messages), so
   * highlights track live transcript content.
   */
  refreshKey?: unknown;
  /**
   * When opened from a search result, pre-fill the input with this query and
   * auto-load older history until it's found (deep-link to the match).
   */
  initialQuery?: string;
  /**
   * Turn id of the matched message, when the search result carried one. The
   * authoritative deep-link target: auto-load until this turn's `data-turn-id`
   * anchor renders, then scroll to it (the text highlight is a bonus that can
   * miss if markdown reflowed the snippet across nodes).
   */
  turnId?: string;
  /**
   * Bumped by the ⌘F owner on every press. A second ⌘F with the bar already
   * open pulls focus back into the field — the operator clicked into the
   * transcript, then reached for find again and expects to type.
   */
  focusNonce?: number;
  /** Whether older transcript pages remain (drives the deep-link auto-load). */
  hasMoreHistory?: boolean;
  /** Whether an older-page load is in flight. */
  loadingMore?: boolean;
  /** Load one older transcript page. */
  onLoadOlder?: () => Promise<void> | void;
  onClose: () => void;
};

/**
 * Whether this renderer supports the CSS Custom Highlight API. We highlight
 * matches with Ranges + `::highlight(...)` rather than mutating the
 * React-rendered transcript DOM. Electron's Chromium supports it; the guard
 * keeps the bar from throwing in any environment that doesn't.
 */
function highlightsSupported(): boolean {
  return (
    typeof CSS !== "undefined" &&
    "highlights" in CSS &&
    typeof Highlight !== "undefined"
  );
}

function clearHighlights(): void {
  if (!highlightsSupported()) {
    return;
  }
  CSS.highlights.delete(HIGHLIGHT_ALL);
  CSS.highlights.delete(HIGHLIGHT_ACTIVE);
}

type FindMatch = { range?: Range; rowId?: string; occurrence?: number };

type FindResults = {
  pending?: boolean;
  length: number;
  at: (ordinal: number) => FindMatch | undefined;
  firstInTurn?: TranscriptSearchResults["firstInTurn"];
};

const emptyResults: FindResults = { length: 0, at: () => undefined };

export function ThreadFindBar(props: ThreadFindBarProps): ReactElement {
  const [query, setQuery] = useState("");
  const [{ matches, matchedQuery }, setMatches] = useState<{ matches: FindResults; matchedQuery: string }>({
    matches: emptyResults, matchedQuery: "",
  });
  // Whether the deep-link target is on screen yet: the matched turn's
  // `data-turn-id` anchor has rendered, or a text match was found. Drives the
  // auto-load loop and the landing scroll so a turn that reflowed its snippet
  // text still stops paging and scrolls into view.
  const [targetFound, setTargetFound] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const [searchRevision, setSearchRevision] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  // The search-seeded query we're auto-loading toward (deep-link), plus how
  // many older pages the current query has requested and whether the seeded
  // query has landed.
  const seededRef = useRef<string | undefined>(undefined);
  const autoLoadsRef = useRef(0);
  const landedSeedRef = useRef<string | undefined>(undefined);
  // Armed only when the operator asks to be taken somewhere — typing a query,
  // or stepping between matches. Consumed by the paint effect below, which is
  // the sole owner of the manual scroll. Nothing else may move the transcript:
  // new messages and older pages can change the results, and scrolling
  // on that alone yanked the viewport back to a stale
  // match while the operator was reading elsewhere.
  const [scrollIntent, setScrollIntent] = useState<{ query: string; index: number }>();
  const handledIntent = useRef<typeof scrollIntent>(undefined);
  const searchGeneration = useRef(0);
  // The query the current `matches` were collected for, so the recompute below
  // can tell "the operator retyped" from "the transcript moved under us".
  const collectedQueryRef = useRef(query);
  const partialSelection = useRef<{ query: string; rowId: string; occurrence: number }>(undefined);
  // Updated synchronously by the matching effect before the paging effect
  // runs. Reading this ref avoids requesting an older page for a query that
  // already matched the visible DOM but whose `targetFound` state update has
  // not committed yet.
  const targetFoundRef = useRef(false);
  const onCloseRef = useRef(props.onClose);
  useEffect(() => {
    onCloseRef.current = props.onClose;
  });

  // Focus + select on mount, and again on each ⌘F while already open.
  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, [props.focusNonce]);

  // Escape dismisses the bar from anywhere in the window, not just from the
  // field: the operator ⌘Fs, clicks into the transcript to read, then hits
  // Escape expecting find to go away.
  //
  // The `defaultPrevented` guard yields to surfaces that claim the key — the
  // field's own handler below, the thread-jump popup, and every modal dialog
  // (`useModalDialog` claims it) — but note that others (the sidebar's context
  // menus) close on Escape WITHOUT calling preventDefault. One press will close
  // both them and this bar. That's accepted: find is transient chrome, and
  // dismissing it alongside a menu is not a surprise. Don't read this guard as
  // a repo-wide convention — it isn't one.
  useEffect(() => {
    // `KeyboardEvent` is React's synthetic type in this file (see the import);
    // a window listener gets the DOM one.
    const closeOnEscape = (event: globalThis.KeyboardEvent): void => {
      if (event.key !== "Escape" || event.defaultPrevented) {
        return;
      }
      onCloseRef.current();
    };
    window.addEventListener("keydown", closeOnEscape);
    return () => window.removeEventListener("keydown", closeOnEscape);
  }, []);

  // Adopt a search-seeded query (deep-link from a search result) once per
  // distinct seed, re-arming the auto-load budget.
  useEffect(() => {
    const seed = props.initialQuery?.trim();
    if (seed && seed !== seededRef.current) {
      seededRef.current = seed;
      autoLoadsRef.current = 0;
      landedSeedRef.current = undefined;
      setQuery(seed);
    }
  }, [props.initialQuery]);

  const subscribeWindow = useCallback((listener: () => void) =>
    subscribeTranscriptWindow(props.containerRef.current, listener), [props.containerRef]);
  const readWindow = useCallback(() => transcriptWindowIn(props.containerRef.current)?.search, [props.containerRef]);
  const windowSearch = useSyncExternalStore(subscribeWindow, readWindow);

  // Recompute matches when the query or the underlying transcript changes.
  useEffect(() => {
    const container = props.containerRef.current;
    if (!container || !query || !highlightsSupported()) {
      clearHighlights();
      collectedQueryRef.current = query;
      setActiveIndex(0);
      setMatches({ matches: emptyResults, matchedQuery: query });
      setTargetFound(false);
      targetFoundRef.current = false;
      return;
    }
    searchGeneration.current++;
    let indexed: TranscriptSearchResults | undefined;
    let live = true;
    const highlight = new Highlight();
    CSS.highlights.set(HIGHLIGHT_ALL, highlight);
    let mounted: MountedTranscriptSearch | undefined;
    const refresh = () => {
      if (!live) return;
      const index = indexed;
      const result: FindResults = {
        pending: index && !index.complete,
        length: index ? index.length + index.tailCount : mounted?.count("") ?? 0,
        firstInTurn: index?.firstInTurn,
        at(ordinal) {
          const hit = index?.at(ordinal);
          if (hit) return { ...hit, range: index?.range(hit.rowId, hit.occurrence) };
          const range = index ? index.tailRange(ordinal - index.length) : mounted?.range("", ordinal);
          return range && { range };
        },
      };
      setMatches({ matches: result, matchedQuery: query });
      if (collectedQueryRef.current !== query) {
        collectedQueryRef.current = query;
        setActiveIndex(0);
      } else {
        const selected = partialSelection.current;
        const ordinal = selected?.query === query ? indexed?.ordinalOf(selected) : undefined;
        setActiveIndex(current => ordinal ?? (current < result.length ? current : 0));
      }
      const anchorPresent = props.turnId && query === seededRef.current && (
        indexed?.hasTurn(props.turnId)
        || container.querySelector(`[data-turn-id="${CSS.escape(props.turnId)}"]`)
      );
      const found = Boolean(anchorPresent || result.length);
      targetFoundRef.current = found || Boolean(result.pending);
      setTargetFound(found);
    };
    if (!windowSearch) {
      let frame: number | undefined;
      mounted = new MountedTranscriptSearch(container, query, highlight, () => "", () => {
        if (frame === undefined) frame = requestAnimationFrame(() => { frame = undefined; refresh(); });
      });
      refresh();
      return () => {
        live = false;
        if (frame !== undefined) cancelAnimationFrame(frame);
        mounted?.disconnect();
      };
    }
    // Start paging only after the index has exhausted the loaded history.
    targetFoundRef.current = true;
    CSS.highlights.delete(HIGHLIGHT_ACTIVE);
    setMatches(current => current.matchedQuery === query ? current : {
      matches: { ...emptyResults, pending: true }, matchedQuery: query,
    });
    windowSearch({ query, container, highlight, report: counts => {
      if (!live) return;
      const becameComplete = counts.complete && !indexed?.complete;
      indexed = counts;
      refresh();
      // A completed empty index must re-arm pagination even when the
      // preceding query also had zero hits.
      if (becameComplete && !targetFoundRef.current) setSearchRevision(n => n + 1);
    } });
    return () => {
      live = false;
      searchGeneration.current++;
      windowSearch();
    };
  }, [query, props.refreshKey, props.containerRef, props.turnId, windowSearch]);

  // The mounted index paints passive ranges. Move the active highlight as
  // counts change, and consume a scroll intent only when its query and
  // ordinal have committed together.
  useEffect(() => {
    if (!highlightsSupported()) {
      return;
    }
    const scrollRequested = scrollIntent && scrollIntent !== handledIntent.current
      && scrollIntent.query === matchedQuery && scrollIntent.index === activeIndex;

    const active = matches.at(activeIndex);
    partialSelection.current = matches.pending && active?.rowId
      ? { query: matchedQuery, rowId: active.rowId, occurrence: active.occurrence ?? 0 } : undefined;
    if (!active) {
      if (CSS.highlights.has(HIGHLIGHT_ACTIVE)) CSS.highlights.delete(HIGHLIGHT_ACTIVE);
      return;
    }
    // Navigation can mount the active row in this commit, but the mounted index
    // sees its text only when the MutationObserver delivers. A count report in
    // the same flush must not clear the landing's paint, so resolve that one
    // occurrence from the live row until the index catches up.
    const indexed = active.range?.startContainer.isConnected ? active.range : undefined;
    const container = props.containerRef.current;
    const row = !indexed && active.rowId ? container?.ownerDocument.getElementById(active.rowId) : undefined;
    const range = indexed
      ?? (row && container?.contains(row) ? transcriptMatchRange(row, matchedQuery, active.occurrence) : undefined);
    const paint = (match: Range) => {
      if (!CSS.highlights.get(HIGHLIGHT_ACTIVE)?.has(match)) {
        CSS.highlights.set(HIGHLIGHT_ACTIVE, new Highlight(match));
      }
    };
    if (range) paint(range);
    else if (CSS.highlights.has(HIGHLIGHT_ACTIVE)) CSS.highlights.delete(HIGHLIGHT_ACTIVE);
    if (!scrollRequested) return;
    handledIntent.current = scrollIntent;
    const generation = searchGeneration.current;
    const stillRequested = () => generation === searchGeneration.current && handledIntent.current === scrollIntent;
    const scroll = (match?: Range) => {
      if (!match) return;
      const anchor = match.startContainer.parentElement;
      if (!anchor) return;
      paint(match);
      detachTranscriptBottomGlue(anchor);
      anchor.scrollIntoView({ block: "center", behavior: "smooth" });
    };
    if (range) scroll(range);
    else if (active.rowId) {
      transcriptWindowIn(props.containerRef.current)?.reveal(active.rowId, row => {
        if (!stillRequested()) return;
        // Reveal can land during layout, before the observer sees the mount.
        // Resolve that occurrence once for the explicit navigation.
        const current = matches.at(activeIndex)?.range;
        scroll(current && row.contains(current.startContainer)
          ? current : transcriptMatchRange(row, matchedQuery, active.occurrence));
      });
    }
  }, [matches, matchedQuery, activeIndex, scrollIntent, props.containerRef]);

  // Drop highlights when the bar unmounts (closed).
  useEffect(() => clearHighlights, []);

  // While a seeded or manually entered query has no visible match, page in
  // older history until one appears (or we run out / hit the cap). Each load
  // grows the transcript, bumping refreshKey, which re-collects matches and
  // re-runs this. A visible manual match stops immediately; ordinary find does
  // not inflate the DOM merely to count additional off-screen matches.
  const searchOlderActive = query !== "";
  useEffect(() => {
    if (
      !searchOlderActive ||
      targetFoundRef.current ||
      props.loadingMore ||
      !props.hasMoreHistory ||
      autoLoadsRef.current >= MAX_AUTO_LOADS
    ) {
      return;
    }
    autoLoadsRef.current += 1;
    void props.onLoadOlder?.();
    // props intentionally excluded from deps: the effect re-runs as the
    // transcript/pagination state changes, and reads the latest callbacks.
  }, [
    props.hasMoreHistory,
    props.loadingMore,
    props.refreshKey,
    query,
    searchOlderActive,
    searchRevision,
    targetFound,
  ]);

  // Once the seeded deep-link match is found AND older-page loading has
  // settled, scroll it into view — once per seed, and held centered past the
  // transcript's own post-load scroll restoration (which otherwise snaps the
  // view back). The generic scroll effect above handles manual ⌘F + match
  // cycling; this one owns the deep-link landing.
  useEffect(() => {
    const seed = seededRef.current;
    if (
      !seed ||
      query !== seed ||
      !targetFound ||
      props.loadingMore ||
      landedSeedRef.current === seed
    ) {
      return;
    }
    const container = props.containerRef.current;
    // Resolve the scroll target, caching the confirmed text match so we don't
    // re-walk the turn every frame. A turn spans several transcript items
    // sharing one `data-turn-id` (user prompt + assistant reply + activities),
    // so we can't take the first — we scope the text search to each item and
    // pick the one actually containing the match (the assistant reply). The
    // matched text usually renders a frame or two after the turn anchor, so we
    // keep re-resolving until it appears; once found we reuse it while it stays
    // connected, re-resolving only if a re-render detaches the node.
    const turnId = props.turnId;
    const fallbackAnchor = ((): Element | null => {
      const active = matches.at(activeIndex)?.range;
      if (active?.startContainer instanceof Element) {
        return active.startContainer;
      }
      return active?.startContainer.parentElement ?? null;
    })();
    const navigation = transcriptWindowIn(container);
    const seedMatch = turnId && navigation ? matches.firstInTurn?.(turnId) : matches.at(activeIndex);
    const seedRowId = seedMatch?.rowId
      ?? navigation?.rows.findLast(row => row.turnId === turnId)?.id;
    let virtualAnchor: Element | null = null;
    if (navigation && seedRowId) {
      navigation.reveal(seedRowId, row => {
        virtualAnchor = transcriptMatchRange(row, seed, seedMatch?.occurrence)?.startContainer.parentElement
          ?? row.firstElementChild ?? row;
      });
    }
    let cached: Element | null = null;
    let cachedIsMatch = false;
    const resolveTarget = (): Element | null => {
      if (virtualAnchor?.isConnected) return virtualAnchor;
      if (seedRowId && !virtualAnchor) return null;
      if (cached && cachedIsMatch && cached.isConnected) {
        return cached;
      }
      if (turnId && container) {
        const items = container.querySelectorAll(
          `[data-turn-id="${CSS.escape(turnId)}"]`,
        );
        for (const item of items) {
          const node = transcriptMatchRange(item, seed)
            ?.startContainer;
          if (node) {
            cached = node instanceof Element ? node : node.parentElement;
            cachedIsMatch = true;
            return cached;
          }
        }
        // No text hit in the turn yet (still rendering, or the snippet isn't
        // plain text e.g. a PR-number deep-link): aim at the last item — the
        // assistant reply — not the user prompt up top. Not cached as a match,
        // so later frames keep looking for the real hit.
        const last = items[items.length - 1];
        cached = last?.querySelector("*") ?? last ?? fallbackAnchor;
        cachedIsMatch = false;
        return cached;
      }
      cached = fallbackAnchor;
      cachedIsMatch = false;
      return cached;
    };
    const initialTarget = resolveTarget();
    if (!initialTarget && !seedRowId) {
      return;
    }
    landedSeedRef.current = seed;
    // Cancel any already-queued bottom-follow frame before the landing loop's
    // first RAF fires, so TranscriptList cannot snap back ahead of `tick`.
    detachTranscriptBottomGlue(initialTarget);
    // Hold the match centered across the whole settling window. A heavily
    // paginated thread keeps reflowing in bursts for a couple seconds after the
    // match renders — older pages just prepended, collapsed turn groups and
    // lazily loaded edit rows resize, and the transcript's own scroll
    // restoration tugs back — so a one-shot scroll lands then drifts off as
    // later content prepends above. Re-center every frame for the window
    // instead; once content truly stops moving, re-centering an already-
    // centered anchor is a no-op. Bail the instant the operator takes over — a
    // deep-link landing shouldn't fight someone who's already driving. Wheel
    // alone missed the ways people actually take over mid-landing (dragging the
    // scrollbar, clicking into the transcript), which left the loop re-centering
    // under them for the rest of the window.
    const TAKEOVER_EVENTS = ["wheel", "pointerdown", "touchstart"] as const;
    const deadline = HOLD_CENTERED_FRAMES;
    let frame = 0;
    let rafId = 0;
    let takenOver = false;
    const onUserScroll = (): void => {
      takenOver = true;
    };
    const stop = (): void => {
      cancelAnimationFrame(rafId);
      for (const name of TAKEOVER_EVENTS) {
        container?.removeEventListener(name, onUserScroll);
      }
    };
    for (const name of TAKEOVER_EVENTS) {
      container?.addEventListener(name, onUserScroll, { passive: true });
    }
    const tick = (): void => {
      if (takenOver || frame >= deadline) {
        stop();
        return;
      }
      const target = resolveTarget();
      if (target) {
        detachTranscriptBottomGlue(target);
        target.scrollIntoView({ block: "center", behavior: "auto" });
      }
      frame += 1;
      rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);
    // Tear down on unmount (bar closed) so the loop can't keep scrolling the
    // transcript or leak its wheel listener past close. `matches`/`activeIndex`
    // are intentionally excluded from deps: they change as the thread settles,
    // and re-running mid-hold would tear the loop down early (the landedSeedRef
    // guard already blocks a second landing). `fallbackAnchor` reads them once,
    // at landing — when the match is freshest.
    return stop;
  }, [props.loadingMore, query, targetFound, props.turnId, props.containerRef]);

  const step = useCallback(
    (delta: number) => {
      if (matches.length === 0) {
        return;
      }
      const index = (activeIndex + delta + matches.length) % matches.length;
      const hit = matches.at(index);
      partialSelection.current = matches.pending && hit?.rowId
        ? { query, rowId: hit.rowId, occurrence: hit.occurrence ?? 0 } : undefined;
      setScrollIntent({ query, index });
      setActiveIndex(index);
    },
    [activeIndex, matches, query],
  );

  // Typing is the operator asking to be taken to a match, so it arms the scroll.
  // The active index is reset where the new matches land (see above).
  const changeQuery = useCallback((next: string) => {
    setScrollIntent({ query: next, index: 0 });
    autoLoadsRef.current = 0;
    setQuery(next);
  }, []);

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.key === "Escape") {
      event.preventDefault();
      props.onClose();
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      step(event.shiftKey ? -1 : 1);
    }
  };

  const count = matches.length;
  const searchingOlder =
    query !== "" &&
    !targetFound &&
    (props.loadingMore || props.hasMoreHistory);
  const status =
    query === ""
      ? ""
      : count > 0
        ? `${activeIndex + 1} of ${count}`
        : matches.pending
          ? "Searching…"
          : searchingOlder
            ? "Searching older messages…"
            : "No matches";

  return (
    <div className="thread-find" role="search" aria-label="Find in thread">
      <span className="thread-find__icon" aria-hidden>
        <SearchIcon size={14} />
      </span>
      <input
        ref={inputRef}
        className="thread-find__input"
        aria-label="Find in thread"
        placeholder="Find in thread"
        value={query}
        onChange={(event) => changeQuery(event.target.value)}
        onKeyDown={handleKeyDown}
      />
      <span className="thread-find__count" aria-live="polite">
        {status}
      </span>
      <button
        className="thread-find__nav"
        type="button"
        aria-label="Previous match"
        disabled={count === 0}
        onClick={() => step(-1)}
      >
        <ChevronGlyph direction="up" />
      </button>
      <button
        className="thread-find__nav"
        type="button"
        aria-label="Next match"
        disabled={count === 0}
        onClick={() => step(1)}
      >
        <ChevronGlyph direction="down" />
      </button>
      <button
        className="thread-find__close"
        type="button"
        aria-label="Close find"
        onClick={props.onClose}
      >
        <CloseIcon size={14} aria-hidden />
      </button>
    </div>
  );
}

function ChevronGlyph(props: { direction: "up" | "down" }): ReactElement {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {props.direction === "up" ? <path d="m6 14 6-6 6 6" /> : <path d="m6 10 6 6 6-6" />}
    </svg>
  );
}
