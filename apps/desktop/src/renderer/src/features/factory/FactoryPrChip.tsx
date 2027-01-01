import {
  createContext,
  useCallback,
  useContext,
  useRef,
  useState,
  useSyncExternalStore,
  type MouseEvent,
} from "react";
import { buildPullRequestStatusKey, type PrSummary } from "@pwragent/shared/contracts/navigation";
import { openExternalUrl } from "../../lib/open-external-url";
import { useTranscriptPullRequest } from "../../lib/transcript-pr-status";
import { PrChip } from "../pr-status/PrChip";
import type { FactoryPrStatusStore } from "./factory-pr-status-store";
import { factoryPrKey, factoryPrSummaryFromUrl, sameFactoryPrSummary } from "./factory-pr-summary";
import "./factory-actions.css";

const NO_SUMMARIES: ReadonlyMap<string, PrSummary> = new Map();

/**
 * Per-PR external status store provided by `FactoryWindow`. Subscribing by key
 * keeps board refreshes and live `pullRequest/status/updated` events at O(1)
 * chip renders instead of broadcasting a fresh Map to every chip on the board.
 */
export const FactoryPrStatusStoreContext = createContext<FactoryPrStatusStore | undefined>(undefined);

/**
 * Legacy board PR summary map context, kept for standalone surfaces and tests
 * that wrap a view without `FactoryWindow`'s external status store.
 */
export const FactoryPrSummariesContext = createContext<ReadonlyMap<string, PrSummary>>(NO_SUMMARIES);

function useStablePrSummary(pr: PrSummary | undefined): PrSummary | undefined {
  const ref = useRef<PrSummary | undefined>(undefined);
  if (pr === undefined) {
    ref.current = undefined;
    return undefined;
  }
  if (!sameFactoryPrSummary(ref.current, pr)) {
    ref.current = pr;
  }
  return ref.current;
}

/**
 * Visibility-gated fallback for off-board PR chips (Backlog to-dos, recent
 * handoffs, off-page agent cards) that have no Factory board or live status
 * entry. Reuses the shared transcript PR status store so main serves cached
 * `prStatusRegistry` entries immediately and batches any uncached visible PRs.
 */
function FactoryOffboardPrChip(props: {
  fallback: PrSummary;
  remote?: boolean;
  onHoverChange?: (hovered: boolean) => void;
}) {
  const statusKey = buildPullRequestStatusKey(props.fallback);
  const [interest, setInterest] = useState({ key: statusKey, seen: false, visible: false });
  const onVisibilityChange = useCallback((visible: boolean) => {
    setInterest((previous) => previous.key === statusKey && previous.visible === visible ? previous : {
      key: statusKey,
      seen: (previous.key === statusKey && previous.seen) || visible,
      visible,
    });
  }, [statusKey]);
  const live = useTranscriptPullRequest(
    props.fallback,
    interest.key === statusKey ? interest : { seen: false, visible: false },
  );
  const stablePr = useStablePrSummary(live) ?? props.fallback;
  const onHoverChange = props.onHoverChange;
  return (
    <span
      className="factory-pr-chip"
      data-factory-pr-chip=""
      onClick={stopPropagation}
      onMouseEnter={onHoverChange ? () => onHoverChange(true) : undefined}
      onMouseLeave={onHoverChange ? () => onHoverChange(false) : undefined}
    >
      <PrChip
        pr={stablePr}
        showRepoPrefix={false}
        onOpen={openExternalUrl}
        remote={props.remote}
        onVisibilityChange={onVisibilityChange}
      />
    </span>
  );
}

/**
 * The shared PR chip, for a Factory surface. A surface that holds the PR's
 * status (a board row, the drawer's evidence, the delivery loop's own read,
 * the thread's PR) passes it as `summary`, so the chip agrees with the rest of
 * that surface while still receiving fresher live `pullRequest/status/updated`
 * pushes. A surface that knows only a URL (to-dos, handoffs, the agent strip)
 * reads the board/live store first and falls back to the shared visibility-gated
 * transcript PR status store only when off-board. An unparseable URL keeps the
 * plain number.
 *
 * The chip is its own control: it opens the PR, shows its status card on
 * hover and focus, and opens the PR menu on right-click, without selecting the
 * card or row it sits in. Never nest it inside another button.
 */
export function FactoryPrChip(props: {
  url: string | undefined;
  number?: number;
  title?: string;
  summary?: PrSummary;
  /** True when the item is owned by a remote federation peer (never apply local outage state). */
  remote?: boolean;
  /** Observation timestamp (epoch ms) for independent non-board surfaces such as Delivery Loop reads. */
  observedAt?: number;
  /** The pointer moved onto or off the chip: a row with its own hover card yields to the PR card. */
  onHoverChange?: (hovered: boolean) => void;
}) {
  const store = useContext(FactoryPrStatusStoreContext);
  const legacySummaries = useContext(FactoryPrSummariesContext);
  const key = factoryPrKey(props.url);
  const hasSurfaceSummary = props.summary !== undefined;
  const hasExplicitObservedAt = props.observedAt !== undefined;

  const subscribe = useCallback(
    (listener: () => void) => (store && key ? store.subscribe(key, listener) : () => {}),
    [key, store],
  );
  // When a surface supplies its own summary + explicit observedAt, only live
  // push entries need to wake this chip. When a board-backed surface passes
  // summary without observedAt, track `getSurfaceState` so a fresher board
  // refresh (committed in FactoryWindow's layout effect) also wakes the chip to
  // supersede an older live push. Otherwise subscribe to the full snapshot.
  const getSnapshot = useCallback(() => {
    if (!store || !key) return undefined;
    if (hasSurfaceSummary) {
      return hasExplicitObservedAt ? store.getLiveEntry(key) : store.getSurfaceState(key);
    }
    return store.getSnapshot(key);
  }, [hasExplicitObservedAt, hasSurfaceSummary, key, store]);
  const storeValue = useSyncExternalStore(subscribe, getSnapshot, () => undefined);

  const resolvedPr = props.summary
    ? (store && key && storeValue ? store.resolveSurfaceSummary(key, props.summary, props.observedAt) : props.summary)
    : ((storeValue as PrSummary | undefined) ?? (key ? legacySummaries.get(key) : undefined));
  const stablePr = useStablePrSummary(resolvedPr);

  if (!stablePr) {
    const fallback = props.url ? factoryPrSummaryFromUrl(props.url, props.title) : undefined;
    if (!fallback) {
      return props.number !== undefined ? <span className="factory-pr-ref">#{props.number}</span> : null;
    }
    return (
      <FactoryOffboardPrChip
        fallback={fallback}
        remote={props.remote}
        onHoverChange={props.onHoverChange}
      />
    );
  }

  const onHoverChange = props.onHoverChange;
  return (
    <span
      className="factory-pr-chip"
      data-factory-pr-chip=""
      // The chip already stops its own activation; this covers the wrapper's
      // edges so a click there never reaches the card behind it.
      onClick={stopPropagation}
      onMouseEnter={onHoverChange ? () => onHoverChange(true) : undefined}
      onMouseLeave={onHoverChange ? () => onHoverChange(false) : undefined}
    >
      <PrChip pr={stablePr} showRepoPrefix={false} onOpen={openExternalUrl} remote={props.remote} />
    </span>
  );
}

function stopPropagation(event: MouseEvent): void {
  event.stopPropagation();
}

/**
 * True when a Factory row belongs solely to a federated remote peer (never
 * apply this machine's local GitHub polling outage to its PR hover card).
 */
export function isFactoryRowRemotePeer(row: {
  pr?: { localState?: { threads: readonly { instanceId?: string }[] } };
}): boolean {
  const threads = row.pr?.localState?.threads;
  if (!threads?.length) return false;
  return threads.some((thread) => Boolean(thread.instanceId))
    && !threads.some((thread) => !thread.instanceId);
}

/**
 * Click forwarding for a card whose select button covers only its title band:
 * a click anywhere else on the card selects it, unless it landed on one of the
 * card's own controls (the PR chip, a link).
 */
export function isFactoryCardControlClick(event: MouseEvent): boolean {
  const target = event.target as Element | null;
  return Boolean(target?.closest?.("button, a, input, select, textarea, [role='button'], [data-factory-pr-chip]"));
}
