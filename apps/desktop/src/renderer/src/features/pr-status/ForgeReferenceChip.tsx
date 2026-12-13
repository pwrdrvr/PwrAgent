import {
  forgeReferenceLabel,
  type ForgeIssueState,
  type ForgeIssueSummary,
  type ForgeStackLayerSummary,
  type ForgeStackSummary,
  type ParsedForgeReference,
} from "@pwragent/shared/contracts/forge-references";
import type { PrSummary } from "@pwragent/shared/contracts/navigation";
import { memo, useCallback, useEffect, useRef, type KeyboardEvent, type MouseEvent } from "react";
import { copyText } from "../../lib/copy-text";
import { elementRect, sidebarPrCardBridge, type BridgedHoverCard } from "../../lib/hover-card-bridge";
import { observeElementVisibility } from "../../lib/observe-element-visibility";
import { usePullRequestLinks } from "../../lib/pull-request-links";
import { TOOLTIP_HOVER_DELAY_MS, useViewportTooltip } from "../../lib/useViewportTooltip";
import { StackGlyph, StackTrunk } from "../stacks/StackBody";
import { PrChipFace, prChipRepoPrefix } from "./PrChipFace";
import { resolvePrChipPresentation } from "./pr-chip-state";
import { ageLabel } from "./pr-rollup";

/** Layers a stack chip draws before `+N`. */
export const STACK_CHIP_LAYER_LIMIT = 6;

type IssueTone = ForgeIssueState | "unknown";

/** The ring: open has a center, completed a check, not planned a slash, loading is dashed. */
export function IssueMark({ tone, className }: { tone: IssueTone; className: string }) {
  return (
    <svg className={className} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.75"
      strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="8" cy="8" r="6.25" strokeDasharray={tone === "unknown" ? "3 2.2" : undefined} />
      {tone === "open" ? <circle cx="8" cy="8" r="2" fill="currentColor" stroke="none" /> : null}
      {tone === "completed" || tone === "closed" ? <path d="M5.2 8.3 7.1 10.1 10.8 6.3" /> : null}
      {tone === "not_planned" ? <path d="M3.8 12.2 12.2 3.8" /> : null}
    </svg>
  );
}

function issueModifier(tone: IssueTone): string {
  switch (tone) {
    case "open": return "pr-chip--issue-open";
    case "completed":
    case "closed": return "pr-chip--issue-completed";
    case "not_planned": return "pr-chip--issue-not-planned";
    case "unknown": return "pr-chip--issue-unknown";
  }
}

function issuePhase(state: ForgeIssueState): string {
  return state === "open" ? "Open" : "Closed";
}

export function issueStatusLabel(issue: ForgeIssueSummary): string {
  if (issue.state === "open") {
    return issue.createdAt ? `Open · ${ageLabel("opened", issue.createdAt)}` : "Open";
  }
  const lead = issue.state === "completed"
    ? "Closed as completed"
    : issue.state === "not_planned"
      ? "Closed as not planned"
      : "Closed";
  return issue.closedAt ? `${lead} · ${ageLabel("", issue.closedAt).trim()}` : lead;
}

/** The PR a stack layer names, as the link store knows it when a thread polls it. */
function layerPullRequest(stack: ForgeStackSummary, layer: ForgeStackLayerSummary): PrSummary {
  return {
    provider: stack.host,
    org: stack.owner,
    repo: stack.repo,
    number: layer.number,
    url: layer.url,
    state: layer.state === "merged" ? "merged" : layer.state === "closed" ? "closed" : "unknown",
    ...(layer.title ? { title: layer.title } : {}),
    ...(layer.mergedAt ? { mergedAt: layer.mergedAt } : {}),
    ...(layer.state === "merged" ? { lifecycleState: "merged" as const } : layer.state === "closed" ? { lifecycleState: "closed" as const } : {}),
  };
}

/**
 * A layer's node tone, with the stack popover's shapes: merged is a diamond.
 * An open layer shows its PR's checks when a thread polls that PR.
 */
export function stackLayerTone(layer: ForgeStackLayerSummary, live: PrSummary | undefined): string {
  if (layer.state === "merged") return "merged";
  if (layer.state === "closed") return "closed";
  if (!live || live.state === "unknown") return "unknown";
  const presentation = resolvePrChipPresentation(live);
  return presentation.isConflicting ? "conflicting" : presentation.chipState;
}

function stackPhase(stack: ForgeStackSummary): string {
  const merged = stack.layers.filter((layer) => layer.state === "merged").length;
  if (merged === stack.layers.length) return "Merged";
  return merged ? `${merged} of ${stack.layers.length} merged` : stack.open ? "Open" : "Closed";
}

function layerStatus(layer: ForgeStackLayerSummary, live: PrSummary | undefined): string {
  if (layer.state === "merged") return layer.mergedAt ? ageLabel("merged", layer.mergedAt) : "merged";
  if (layer.state === "closed") return "closed";
  if (layer.draft) return "draft";
  const tone = stackLayerTone(layer, live);
  return tone === "passing" ? "checks passing" : tone === "failing" ? "checks failing" : tone === "pending" ? "checks running" : tone === "conflicting" ? "conflicts" : "open";
}

function IssueCard({ issue, label }: { issue: ForgeIssueSummary | undefined; label: string }) {
  const tone: IssueTone = issue?.state ?? "unknown";
  return (
    <>
      <div className="pr-status-card__header">
        <span className="pr-status-card__eyebrow">Issue</span>
        {issue ? <span className="pr-status-card__phase">{issuePhase(issue.state)}</span> : null}
      </div>
      {issue?.title ? <div className="pr-status-card__title">{issue.title}</div> : null}
      <div className="pr-status-card__identity">{label}</div>
      <div className="pr-status-card__status">
        <IssueMark tone={tone} className={`pr-status-card__mark pr-status-card__mark--issue-${tone === "closed" ? "completed" : tone.replace("_", "-")}`} />
        <span>{issue ? issueStatusLabel(issue) : "Loading"}</span>
      </div>
      {issue?.labels?.length ? (
        <ul className="pr-status-card__labels" aria-label="Labels">
          {issue.labels.map((name) => <li key={name} className="pr-status-card__label">{name}</li>)}
        </ul>
      ) : null}
    </>
  );
}

function StackCard({ stack, label, live, onOpen }: {
  stack: ForgeStackSummary | undefined;
  label: string;
  live: (layer: ForgeStackLayerSummary) => PrSummary | undefined;
  onOpen: (url: string) => void;
}) {
  const count = stack?.layers.length ?? 0;
  return (
    <>
      <div className="pr-status-card__header">
        <span className="pr-status-card__eyebrow">Stack</span>
        {stack ? <span className="pr-status-card__phase">{stackPhase(stack)}</span> : null}
      </div>
      <div className="pr-status-card__identity">
        {stack ? `${label} · ${count} ${count === 1 ? "PR" : "PRs"}${stack.trunk ? ` into ${stack.trunk}` : ""}` : label}
      </div>
      {stack ? (
        <ol className="stack-display__list" reversed>
          {stack.layers.toReversed().map((layer, index) => {
            const position = count - index;
            const pr = live(layer);
            const title = pr?.title?.trim() || layer.title || `#${layer.number}`;
            return (
              <li key={layer.number} className="stack-display__layer" data-position={position}>
                <span className="stack-display__node" data-tone={stackLayerTone(layer, pr)} aria-hidden="true" />
                <div className="stack-display__text">
                  <button type="button" tabIndex={-1} className="stack-display__title stack-display__open" title={title}
                    onClick={() => onOpen(layer.url)}>
                    {title}
                  </button>
                  <span className="stack-display__status">{`#${layer.number} · ${layerStatus(layer, pr)}`}</span>
                </div>
                <div className="stack-display__position">{`${position}/${count}`}</div>
              </li>
            );
          })}
          {stack.trunk ? <StackTrunk trunk={stack.trunk} /> : null}
        </ol>
      ) : (
        <div className="pr-status-card__status"><span>Loading</span></div>
      )}
    </>
  );
}

/**
 * An issue or GitHub stack chip: the PR chip's pill, face, enterable card and
 * copy behavior, with the kind's mark in the dot's place. `data-pr-chip` and
 * `data-pr-url` give it the PR chip's selection and copy handling in the
 * transcript, which serializes it as the authored URL.
 */
export const ForgeReferenceChip = memo(function ForgeReferenceChip(props: {
  reference: ParsedForgeReference;
  /** What main answered; undefined while loading. */
  resolution: ForgeIssueSummary | ForgeStackSummary | undefined;
  /** The kind to draw while loading. */
  loadingKind: "issue" | "stack";
  onOpen: (url: string) => void;
  onVisibilityChange?: (visible: boolean) => void;
}) {
  const { reference, resolution, onOpen } = props;
  const kind = resolution?.kind ?? props.loadingKind;
  const issue = resolution?.kind === "issue" ? resolution : undefined;
  const stack = resolution?.kind === "stack" ? resolution : undefined;
  const label = forgeReferenceLabel(reference, true);
  const repoPrefix = prChipRepoPrefix(label, true);
  const links = usePullRequestLinks();
  const live = useCallback((layer: ForgeStackLayerSummary) => {
    if (!stack) return undefined;
    const fallback = layerPullRequest(stack, layer);
    const snapshot = links?.getSnapshot(fallback);
    return snapshot === fallback ? undefined : snapshot;
  }, [links, stack]);
  // The resolved page: an issue path that named a stack opens the stack.
  const url = resolution?.url ?? reference.url;

  const triggerRef = useRef<HTMLSpanElement>(null);
  const onVisibilityChange = props.onVisibilityChange;
  useEffect(() => {
    const element = triggerRef.current;
    if (element && onVisibilityChange) return observeElementVisibility(element, onVisibilityChange);
  }, [onVisibilityChange]);

  const cardPointer = {
    onPointerEnter: () => sidebarPrCardBridge.enterCard(bridgeCardRef.current),
    onPointerLeave: () => sidebarPrCardBridge.leaveCard(bridgeCardRef.current),
  };
  const tooltip = useViewportTooltip({
    className: `pr-status-card${kind === "stack" ? " pr-status-card--stack" : ""}`,
    interactive: { ...cardPointer, bridge: true },
  });
  const bridgeCardRef = useRef<BridgedHoverCard>({ hide: tooltip.hide });
  bridgeCardRef.current.hide = tooltip.hide;
  bridgeCardRef.current.getRect = () => elementRect(tooltip.getElement());

  const card = (
    <>
      {kind === "stack"
        ? <StackCard stack={stack} label={label} live={live} onOpen={(layerUrl) => {
          tooltip.hide();
          onOpen(layerUrl);
        }} />
        : <IssueCard issue={issue} label={label} />}
      <div className="pr-status-card__actions">
        <button type="button" tabIndex={-1} className="pr-status-card__action" onClick={() => {
          tooltip.hide();
          void copyText(reference.url);
        }}>
          Copy URL
        </button>
      </div>
    </>
  );
  const latestCardRef = useRef(card);
  latestCardRef.current = card;
  const visible = tooltip.visible;
  // Push a fresh answer into an open card; compare data, not elements.
  const cardKey = resolution ? `${resolution.url}|${JSON.stringify(resolution)}` : "loading";
  const pushedKey = useRef(cardKey);
  const update = tooltip.update;
  useEffect(() => {
    const moved = pushedKey.current !== cardKey;
    pushedKey.current = cardKey;
    if (moved && visible) update(latestCardRef.current);
  }, [cardKey, visible, update]);
  useEffect(() => {
    const bridgeCard = bridgeCardRef.current;
    if (visible) sidebarPrCardBridge.shown(bridgeCard);
    else sidebarPrCardBridge.hidden(bridgeCard);
  }, [visible]);
  useEffect(() => {
    const bridgeCard = bridgeCardRef.current;
    return () => sidebarPrCardBridge.hidden(bridgeCard);
  }, []);

  const activate = (event: MouseEvent<HTMLSpanElement> | KeyboardEvent<HTMLSpanElement>) => {
    event.preventDefault();
    event.stopPropagation();
    tooltip.hide();
    event.currentTarget.blur();
    onOpen(url);
  };

  const tone: IssueTone = issue?.state ?? "unknown";
  const mark = kind === "stack"
    ? <StackGlyph className="pr-chip__mark" />
    : <IssueMark tone={tone} className="pr-chip__mark" />;
  const kindName = kind === "stack"
    ? stack ? `stack, ${stackPhase(stack).toLowerCase()}` : "stack"
    : issue ? `issue, ${issueStatusLabel(issue).split(" · ")[0]!.toLowerCase()}` : "issue";
  const layers = stack?.layers.slice(0, STACK_CHIP_LAYER_LIMIT);
  const className = ["pr-chip", kind === "stack" ? "pr-chip--stack" : issueModifier(tone)].join(" ");

  return (
    <>
      <span
        ref={triggerRef}
        role="button"
        tabIndex={0}
        aria-label={`Open ${label} (${kindName}) in browser`}
        aria-describedby={visible ? tooltip.tooltipId : undefined}
        className={className}
        data-pr-chip=""
        data-pr-url={reference.url}
        data-forge-reference={kind}
        data-hover-card-trigger=""
        draggable={false}
        onBlur={(event) => {
          const element = tooltip.getElement();
          if (!element || !element.contains(event.relatedTarget as Node | null)) tooltip.hide();
        }}
        onClick={activate}
        onDragStart={(event) => event.preventDefault()}
        onFocus={(event) => tooltip.show(event.currentTarget, card)}
        onKeyDown={(event) => {
          if (event.key === "Enter" || event.key === " ") activate(event);
        }}
        onMouseEnter={(event) => {
          const wait = sidebarPrCardBridge.enterTrigger(bridgeCardRef.current, event.currentTarget, TOOLTIP_HOVER_DELAY_MS);
          if (wait === 0) {
            tooltip.show(event.currentTarget, latestCardRef.current);
            return;
          }
          sidebarPrCardBridge.delaying(bridgeCardRef.current);
          tooltip.showAfterDelay(event.currentTarget, () => {
            sidebarPrCardBridge.takeOver(bridgeCardRef.current);
            return latestCardRef.current;
          }, wait);
        }}
        onMouseLeave={() => {
          if (visible) {
            sidebarPrCardBridge.leaveTrigger(bridgeCardRef.current);
            return;
          }
          tooltip.hide();
        }}
      >
        <PrChipFace label={label} repoPrefix={repoPrefix} pulse={false} queueBadge={undefined} watchingCi={false} mark={mark} />
        {layers?.length ? (
          <span className="pr-chip__layers" aria-hidden="true">
            {layers.map((layer) => (
              <span key={layer.number} className="stack-display__node" data-tone={stackLayerTone(layer, live(layer))} />
            ))}
            {stack!.layers.length > layers.length
              ? <span className="pr-chip__layers-more">{`+${stack!.layers.length - layers.length}`}</span>
              : null}
          </span>
        ) : null}
      </span>
      {tooltip.tooltipNode}
    </>
  );
});
