import type { PrSummary } from "@pwragent/shared/contracts/navigation";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { flushSync } from "react-dom";
import { PopoutIcon } from "../../icons";
import { useDesktopApi } from "../../lib/desktop-api";
import { isFederationViewerWindow } from "../../lib/federation-window";
import { observeElementVisibility } from "../../lib/observe-element-visibility";
import { openExternalUrl } from "../../lib/open-external-url";
import {
  getPullRequestArtifactsStore,
  pullRequestArtifactsStoreKey,
  resolvePullRequestArtifactItem,
  type PullRequestArtifactsListSnapshot,
} from "../../lib/pull-request-artifacts-store";
import { useTranscriptPullRequestState } from "../../lib/transcript-pr-status";
import { ChipContextMenu, type ChipContextMenuPosition } from "../chrome/ChipContextMenu";
import { renderArtifactMark, type ArtifactMarkKind } from "../pr-status/PrArtifactChipFace";
import {
  buildArtifactContextMenuItems,
  describeArtifactFormat,
  describeArtifactFreshness,
  formatArtifactAge,
  latestArtifactTimestamp,
  resolveArtifactOpenUrl,
} from "../pr-status/pr-artifact-format";
import {
  useArtifactShelfMentions,
  useArtifactShelfStore,
  type RegisteredArtifactMention,
} from "../pr-status/pr-artifact-shelf-context";

const SHELF_MAX_COLLAPSED = 3;
const LINK_ONLY_SNAPSHOT: PullRequestArtifactsListSnapshot = { status: "link_only" };

/**
 * Bottom-of-message metadata-only preview shelf for GitHub PR Artifacts linked
 * in a completed assistant message.
 *
 * - Never renders artifact HTML or Markdown bodies (glyph tile + metadata only).
 * - Never renders in remote Federation viewer windows.
 * - Drops items confirmed missing (`hasMore === false`), and omits a tab card
 *   whenever the message links at least one surviving item of the same PR.
 * - Caps visible cards at 3 with an in-place `Show N more` toggle.
 */
export function ArtifactPreviewShelf(props: {
  onOpen?: (url: string) => void;
  /** Injected by tests so relative timestamps are deterministic. */
  now?: number;
}) {
  const openUrl = props.onOpen ?? openExternalUrl;
  const shelfStore = useArtifactShelfStore();
  const mentions = useArtifactShelfMentions(shelfStore);
  const api = useDesktopApi();
  const remoteViewer = isFederationViewerWindow();
  const artifactsStore = useMemo(() => getPullRequestArtifactsStore(api), [api]);

  const [expanded, setExpanded] = useState(false);
  const [visible, setVisible] = useState(false);
  const [seen, setSeen] = useState(false);
  const shelfRef = useRef<HTMLDivElement>(null);

  const uniquePrs = useMemo(() => {
    const map = new Map<string, RegisteredArtifactMention["link"]["pr"]>();
    for (const mention of mentions) {
      const storeKey = pullRequestArtifactsStoreKey(mention.link.pr);
      if (storeKey && !map.has(storeKey)) {
        map.set(storeKey, mention.link.pr);
      }
    }
    return map;
  }, [mentions]);

  const subscribe = useCallback((listener: () => void) => {
    if (!artifactsStore || uniquePrs.size === 0) return () => {};
    const unsubscribes: Array<() => void> = [];
    for (const [storeKey, pr] of uniquePrs) {
      unsubscribes.push(artifactsStore.subscribe(storeKey, pr, listener));
    }
    return () => {
      for (const unsubscribe of unsubscribes) {
        unsubscribe();
      }
    };
  }, [artifactsStore, uniquePrs]);

  const snapshotVersionRef = useRef(0);
  const lastSnapshotsRef = useRef<Map<string, PullRequestArtifactsListSnapshot>>(new Map());

  const getStoreVersion = useCallback(() => {
    if (!artifactsStore || uniquePrs.size === 0) return 0;
    const prev = lastSnapshotsRef.current;
    let changed = prev.size !== uniquePrs.size;
    if (!changed) {
      for (const storeKey of uniquePrs.keys()) {
        if (prev.get(storeKey) !== artifactsStore.getSnapshot(storeKey)) {
          changed = true;
          break;
        }
      }
    }
    if (changed) {
      const next = new Map<string, PullRequestArtifactsListSnapshot>();
      for (const storeKey of uniquePrs.keys()) {
        next.set(storeKey, artifactsStore.getSnapshot(storeKey));
      }
      lastSnapshotsRef.current = next;
      snapshotVersionRef.current += 1;
    }
    return snapshotVersionRef.current;
  }, [artifactsStore, uniquePrs]);

  useSyncExternalStore(subscribe, getStoreVersion, () => 0);

  const getSnapshotFor = (mention: RegisteredArtifactMention): PullRequestArtifactsListSnapshot => {
    if (!artifactsStore) return LINK_ONLY_SNAPSHOT;
    const storeKey = pullRequestArtifactsStoreKey(mention.link.pr);
    return storeKey ? artifactsStore.getSnapshot(storeKey) : LINK_ONLY_SNAPSHOT;
  };

  // First filter out confirmed-missing items, then keep a tab mention only when
  // no surviving item mention exists for the same PR.
  const survivingItems = new Set<RegisteredArtifactMention>();
  const prKeysWithItems = new Set<string>();
  for (const mention of mentions) {
    if (mention.link.kind !== "item") continue;
    const resolved = resolvePullRequestArtifactItem(getSnapshotFor(mention), mention.link.artifactNumber);
    if (resolved.status === "missing") continue;
    survivingItems.add(mention);
    prKeysWithItems.add(mention.prKey);
  }

  const surviving: RegisteredArtifactMention[] = [];
  for (const mention of mentions) {
    if (mention.link.kind === "item") {
      if (survivingItems.has(mention)) {
        surviving.push(mention);
      }
    } else if (!prKeysWithItems.has(mention.prKey)) {
      surviving.push(mention);
    }
  }

  const shelfRendered = !remoteViewer && surviving.length > 0;

  useEffect(() => {
    if (!shelfRendered) {
      setVisible(false);
      return;
    }
    const element = shelfRef.current;
    if (!element) return;
    return observeElementVisibility(element, (isVisible) => {
      setVisible(isVisible);
      if (isVisible) setSeen(true);
    });
  }, [shelfRendered]);

  useEffect(() => {
    if (!artifactsStore || (!seen && !visible)) return;
    for (const [storeKey, pr] of uniquePrs) {
      artifactsStore.ensureFetched(storeKey, pr);
    }
  }, [artifactsStore, seen, uniquePrs, visible]);

  if (!shelfRendered) {
    return null;
  }

  // Distinct PR numbers in first-mention order.
  const prNumbers: number[] = [];
  const seenPrKeys = new Set<string>();
  for (const mention of surviving) {
    if (seenPrKeys.has(mention.prKey)) continue;
    seenPrKeys.add(mention.prKey);
    prNumbers.push(mention.link.pr.number);
  }

  const over = surviving.length > SHELF_MAX_COLLAPSED && !expanded;
  const shown = over ? surviving.slice(0, SHELF_MAX_COLLAPSED) : surviving;
  const remaining = surviving.length - shown.length;
  const gridCount = over ? SHELF_MAX_COLLAPSED + 1 : shown.length;

  return (
    <div
      ref={shelfRef}
      className="artifact-shelf"
      role="group"
      aria-label="Artifacts linked in this message"
    >
      <div className="artifact-shelf__head">
        <span>PR Artifacts</span>
        <span className="artifact-shelf__count">{`${surviving.length} · ${prNumbers.map((num) => `#${num}`).join(", ")}`}</span>
      </div>
      <div className="artifact-shelf__grid" data-count={gridCount}>
        {shown.map((mention) => (
          <ArtifactShelfCard
            key={mention.key}
            mention={mention}
            listSnapshot={getSnapshotFor(mention)}
            visible={visible}
            seen={seen}
            onOpen={openUrl}
            now={props.now}
          />
        ))}
        {over ? (
          <button
            type="button"
            className="artifact-card artifact-card--more"
            aria-expanded="false"
            onClick={() => {
              // The button goes away as the shelf expands; hand focus to the
              // first card it revealed rather than letting it fall to <body>.
              flushSync(() => setExpanded(true));
              const cards = shelfRef.current?.querySelectorAll<HTMLElement>(".artifact-card");
              cards?.[SHELF_MAX_COLLAPSED]?.focus({ preventScroll: true });
            }}
          >
            {`Show ${remaining} more`}
          </button>
        ) : null}
      </div>
    </div>
  );
}

function ArtifactShelfCard(props: {
  mention: RegisteredArtifactMention;
  listSnapshot: PullRequestArtifactsListSnapshot;
  visible: boolean;
  seen: boolean;
  onOpen: (url: string) => void;
  now?: number;
}) {
  const { mention, listSnapshot, visible, seen, onOpen, now } = props;
  const { link, authoredLabel } = mention;
  const shelfStore = useArtifactShelfStore();
  const buttonRef = useRef<HTMLButtonElement>(null);
  const hoverSourceRef = useRef({});
  const [contextMenuPosition, setContextMenuPosition] = useState<ChipContextMenuPosition>();

  const prFallback: PrSummary = useMemo(() => ({
    provider: link.pr.provider,
    org: link.pr.org,
    repo: link.pr.repo,
    number: link.pr.number,
    state: "unknown",
    url: link.pr.url,
  }), [link.pr.number, link.pr.org, link.pr.provider, link.pr.repo, link.pr.url]);

  const { pr } = useTranscriptPullRequestState(prFallback, { seen, visible });

  useEffect(() => {
    const element = buttonRef.current;
    if (!element || !shelfStore) return;
    return shelfStore.registerElement(mention.key, element);
  }, [mention.key, shelfStore]);

  useEffect(() => {
    const source = hoverSourceRef.current;
    return () => {
      shelfStore?.setLinked(mention.key, source, false);
    };
  }, [mention.key, shelfStore]);

  const itemResolution = link.kind === "item"
    ? resolvePullRequestArtifactItem(listSnapshot, link.artifactNumber)
    : undefined;
  const resolvedOpenUrl = resolveArtifactOpenUrl(
    link,
    itemResolution?.status === "ready" ? itemResolution.item : undefined,
  );

  const handleContextMenu = (event: React.MouseEvent<HTMLButtonElement>): void => {
    event.preventDefault();
    event.stopPropagation();
    const rect = event.currentTarget.getBoundingClientRect();
    setContextMenuPosition({
      x: event.clientX,
      y: event.clientY,
      anchorTop: rect.top,
    });
  };

  let dataState: "loading" | "ready" | "error" = "loading";
  let markKind: ArtifactMarkKind = link.kind === "tab" ? "tab" : "pending";
  let badgeLabel: string | undefined;
  let contextText: string;
  let nameText: string;
  let srSuffix = "Opens in browser";
  let isBusy = false;
  let metaContent: React.ReactNode = null;

  if (link.kind === "tab") {
    markKind = "tab";
    badgeLabel = "Tab";
    contextText = `${link.pr.org}/${link.pr.repo}#${link.pr.number}`;
    if (listSnapshot.status === "ready") {
      dataState = "ready";
      const total = listSnapshot.artifacts.length;
      const countText = `${total}${listSnapshot.hasMore ? "+" : ""}`;
      nameText = total === 0
        ? "No artifacts yet"
        : `${countText} ${total === 1 && !listSnapshot.hasMore ? "artifact" : "artifacts"}`;
      const latestIso = latestArtifactTimestamp(listSnapshot.artifacts);
      const latestAge = formatArtifactAge(latestIso, now);
      metaContent = latestAge ? (
        <span className="artifact-card__meta" title={latestAge.title}>
          {`Latest updated ${latestAge.relative}`}
        </span>
      ) : null;
    } else if (listSnapshot.status === "signed_out") {
      dataState = "error";
      nameText = authoredLabel || "Artifacts";
      metaContent = (
        <span className="artifact-card__err">Sign in to GitHub to load details · Open on GitHub</span>
      );
    } else if (listSnapshot.status === "error") {
      dataState = "error";
      nameText = authoredLabel || "Artifacts";
      metaContent = (
        <span className="artifact-card__err">Details unavailable · Open on GitHub</span>
      );
    } else {
      dataState = "loading";
      isBusy = true;
      nameText = authoredLabel || "Artifacts";
      srSuffix = "Loading details. Opens in browser";
      metaContent = <span className="pr-artifact-card__skel" style={{ width: "60%" }} />;
    }
  } else {
    contextText = `#${link.pr.number}`;
    const resolved = itemResolution!;
    const fallbackName = authoredLabel || `Artifact #${link.artifactNumber}`;

    if (resolved.status === "ready") {
      dataState = "ready";
      const item = resolved.item;
      const format = describeArtifactFormat(item.type);
      markKind = format?.kind ?? "pending";
      badgeLabel = format?.badge;
      nameText = item.name;
      const freshness = describeArtifactFreshness(item.commitOid, pr.headSha);
      const age = formatArtifactAge(item.updatedAt ?? item.createdAt, now);
      const creatorAndAge = [
        item.creator ? `@${item.creator}` : undefined,
        age?.relative,
      ].filter(Boolean).join(" · ");

      metaContent = (
        <span className="artifact-card__meta">
          {freshness.shortSha ? (
            <>
              <span className="pr-artifact-card__sha">{freshness.shortSha}</span>
              {" "}
            </>
          ) : null}
          {freshness.label ? (
            <>
              <span
                className={[
                  "pr-artifact-fresh",
                  freshness.kind === "current" ? "pr-artifact-fresh--current" : undefined,
                  freshness.kind === "stale" ? "pr-artifact-fresh--stale" : undefined,
                ].filter(Boolean).join(" ")}
              >
                <span className="pr-artifact-fresh__dot" aria-hidden="true" />
                <span>{freshness.label}</span>
              </span>
              {" "}
            </>
          ) : null}
          {creatorAndAge ? (
            <span title={age?.title}>{creatorAndAge}</span>
          ) : null}
        </span>
      );
    } else if (resolved.status === "signed_out") {
      dataState = "error";
      markKind = "pending";
      nameText = fallbackName;
      metaContent = (
        <span className="artifact-card__err">Sign in to GitHub to load details · Open on GitHub</span>
      );
    } else if (resolved.status === "error") {
      dataState = "error";
      markKind = "pending";
      nameText = fallbackName;
      metaContent = (
        <span className="artifact-card__err">Details unavailable · Open on GitHub</span>
      );
    } else {
      dataState = "loading";
      markKind = "pending";
      isBusy = true;
      nameText = fallbackName;
      srSuffix = "Loading details. Opens in browser";
      metaContent = <span className="pr-artifact-card__skel" style={{ width: "60%" }} />;
    }
  }

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        className="artifact-card"
        data-state={dataState}
        data-artifact-key={mention.key}
        aria-busy={isBusy || undefined}
        onClick={() => onOpen(resolvedOpenUrl)}
        onContextMenu={handleContextMenu}
        onMouseEnter={() => shelfStore?.setLinked(mention.key, hoverSourceRef.current, true)}
        onMouseLeave={() => shelfStore?.setLinked(mention.key, hoverSourceRef.current, false)}
      >
        <span className="artifact-card__thumb" aria-hidden="true">
          {renderArtifactMark(markKind, 18)}
        </span>
        <span className="artifact-card__body">
          <span className="artifact-card__top">
            {badgeLabel ? (
              <>
                <span className="pr-artifact-format">{badgeLabel}</span>
                {" "}
              </>
            ) : null}
            <span className="artifact-card__ctx">{contextText}</span>
          </span>
          {" "}
          <span className="artifact-card__name" title={nameText}>
            {nameText}
          </span>
          {" "}
          {metaContent}
          <span className="artifact-card__sr">{` ${srSuffix}`}</span>
        </span>
        <span className="artifact-card__open" aria-hidden="true">
          <PopoutIcon size={12} aria-hidden="true" />
        </span>
      </button>
      {contextMenuPosition && buttonRef.current ? (
        <ChipContextMenu
          items={buildArtifactContextMenuItems(link, resolvedOpenUrl, onOpen)}
          onClose={() => setContextMenuPosition(undefined)}
          position={contextMenuPosition}
          returnFocusTo={buttonRef.current}
        />
      ) : null}
    </>
  );
}
