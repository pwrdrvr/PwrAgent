import { createContext, useContext, useMemo, type ComponentProps, type ContextType } from "react";
import type { NavigationThreadSummary, PrSummary } from "@pwragent/shared/contracts/navigation";
import type { StackLayer, StackSummary } from "@pwragent/shared/stacks/stack-status";
import { ThreadIcon } from "../../icons";
import { PrChipFace } from "../pr-status/PrChipFace";
import { prNumberLabel, prStackTimeLabel } from "../pr-status/pr-rollup";
import { isPrDetailsUnloaded } from "@pwragent/shared/pull-request-rollup";
import {
  prChipModifierClasses,
  prStatusLabel,
  resolveLifecycleState,
  resolvePrChipPresentation,
  resolvePrChipQueueBadge,
} from "../pr-status/pr-chip-state";
import type { PopoverRowCard } from "../pr-status/usePopoverRowCard";
import { describeStackLayerHealth, knownPrStatus, reconcileStackMerge, stackLayerReadiness, stackRepository, stackThreadKey } from "./stack-pr-data";

export const StackNavigationContext = createContext<{
  findThread: (owner: NavigationThreadSummary, key: string) => NavigationThreadSummary | undefined;
  openThread: (owner: NavigationThreadSummary, key: string) => void;
} | undefined>(undefined);

export function StackGlyph(props: ComponentProps<"svg">) {
  return (
    <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor"
      strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" {...props} aria-hidden="true">
      <path d="m2 5.5 6-3.5 6 3.5L8 9 2 5.5Zm0 3.2 6 3.5 6-3.5M2 12l6 3.5 6-3.5" />
    </svg>
  );
}

export function StackHeading({ count, trunk, inferred, grouped }: {
  count: number;
  trunk?: string;
  inferred: boolean;
  grouped?: boolean;
}) {
  return (
    <div className="stack-display__head">
      <span className="stack-display__caption"><StackGlyph /> Stack</span>
      <span className="stack-display__summary" title={trunk}>
        {grouped ? `· ${count}` : `${count} PRs`}{trunk ? ` into ${trunk}` : ""}
      </span>
      {!grouped ? <span className="stack-display__source">{inferred ? "from PR bases" : "gh stack"}</span> : null}
    </div>
  );
}

export function StackNode({ pr, kind }: { pr?: PrSummary; kind?: "trunk" | "branch" }) {
  const presentation = pr && resolvePrChipPresentation(pr);
  const tone = kind ?? (presentation?.isConflicting ? "conflicting" : presentation?.chipState ?? "unknown");
  return <span className="stack-display__node" data-tone={tone} aria-hidden="true" />;
}

export function StackLayerMeta({ prefix, pr, status, health, className = "stack-display__status" }: {
  prefix: string;
  pr?: PrSummary;
  status?: string;
  health?: string;
  className?: string;
}) {
  const readiness = stackLayerReadiness(pr, status, health);
  const lead = readiness ? `${prefix} · ${readiness}` : prefix;
  return (
    <span className={className}>
      {lead}
      {health ? <> · <span className="stack-display__warning">{health}</span></> : null}
    </span>
  );
}

export function StackTrunk({ trunk }: { trunk: string }) {
  return (
    <li className="stack-display__trunk" title={trunk}>
      <StackNode kind="trunk" />
      <span>{trunk}</span>
    </li>
  );
}

/** Only the matching repository's PR can supply the layer's live snapshot. */
function readLayerPr(stack: StackSummary, layer: StackLayer, candidates: readonly PrSummary[]) {
  const snapshot = layer.pullRequest;
  if (!snapshot) return undefined;
  const live = candidates.find((pr) => pr.number === snapshot.number && stackRepository(pr) === stack.repository);
  if (live && (!isPrDetailsUnloaded(live) || !snapshot.lifecycleState)) return reconcileStackMerge(live, snapshot);
  const [provider, repository] = stack.repository.split(":");
  const [org, repo] = repository?.split("/") ?? [];
  if (!provider || !org || !repo) return undefined;
  return {
    ...snapshot, provider, org, repo, state: snapshot.state ?? "unknown",
    title: live?.title ?? snapshot.title,
    url: live?.url ?? snapshot.url ?? (provider === "github.com" ? `https://github.com/${org}/${repo}/pull/${snapshot.number}` : ""),
  } satisfies PrSummary;
}

/**
 * The layer's PR chip, as the `+N PRs` list draws it. It is a pointer
 * shortcut beside the row's button, not a second control: the row's button
 * opens the PR, and resting on the row shows its card. A layer held by a
 * lower one wears no state of its own, as in the list: the stack's lead
 * chip speaks for it.
 */
function LayerChip({ pr, held, watchingCi }: { pr: PrSummary; held: boolean; watchingCi: boolean }) {
  const presentation = held ? undefined : resolvePrChipPresentation(pr);
  return (
    <span aria-hidden="true" className={[
      "pr-chip",
      "stack-display__chip",
      ...(presentation ? prChipModifierClasses(presentation) : []),
    ].join(" ")}>
      <PrChipFace label={prNumberLabel(pr, false)} repoPrefix="" pulse={presentation?.hasFailingChecksStillRunning === true}
        queueBadge={held ? undefined : resolvePrChipQueueBadge(pr)} watchingCi={!held && watchingCi} hideDot
        draft={presentation?.isDraft === true} />
    </span>
  );
}

function layerStatus(pr: PrSummary | undefined) {
  if (!pr) return undefined;
  if (resolveLifecycleState(pr) === "merged") return prStackTimeLabel(pr) ?? "merged";
  return knownPrStatus(prStatusLabel(pr));
}

/** Each layer's PR, and the other thread that holds it, if any, in layer order. */
function stackLayerRows(stack: StackSummary, thread: NavigationThreadSummary, navigation?: StackNavigation) {
  const thisThreadKey = stackThreadKey(thread);
  return stack.layers.map((layer) => {
    const other = layer.thread?.key !== thisThreadKey ? layer.thread : undefined;
    const owner = other && navigation?.findThread(thread, other.key);
    return { other, owner, pr: readLayerPr(stack, layer, [...(owner?.prs ?? []), ...(thread.prs ?? [])]) };
  });
}

export type StackLayerRow = ReturnType<typeof stackLayerRows>[number];

/**
 * The layers' rows, read once per stack, thread and navigation snapshot.
 * Hovering a layer redraws the popover; it must not look its threads up again.
 */
export function useStackLayerRows(stack: StackSummary | undefined, thread: NavigationThreadSummary) {
  const navigation = useContext(StackNavigationContext);
  return useMemo(() => stack ? stackLayerRows(stack, thread, navigation) : [], [stack, thread, navigation]);
}

type StackNavigation = NonNullable<ContextType<typeof StackNavigationContext>>;

export function StackBody({ stack, thread, currentPr, onOpen, onThreadOpen, rowCard, watchingCi, layerRows }: {
  stack: StackSummary;
  thread: NavigationThreadSummary;
  /** Set for one PR's popover, absent when the rail marks every attached layer. */
  currentPr?: PrSummary;
  onOpen: (url: string) => void;
  onThreadOpen?: () => void;
  /**
   * The popover's layers wear their PR chips, and resting on a layer or
   * focusing it shows its PR's card. The position then leads the metadata,
   * as it does in the `+N PRs` list.
   */
  rowCard?: PopoverRowCard;
  /** Whether a layer's PR has a CI watch, which its chip shows. */
  watchingCi?: (pr: PrSummary) => boolean;
  /** `useStackLayerRows` for this stack, when the caller has read them already. */
  layerRows?: readonly StackLayerRow[];
}) {
  const navigation = useContext(StackNavigationContext);
  const thisThreadKey = stackThreadKey(thread);
  const ownRows = useStackLayerRows(layerRows ? undefined : stack, thread);
  const rows = layerRows ?? ownRows;
  return (
    <>
      <StackHeading count={stack.layers.length} trunk={stack.trunk} inferred={stack.inferred} />
      {/* A scrolled list moves the row out from under its card. */}
      <ol className="stack-display__list" reversed onScroll={rowCard ? () => {
        rowCard.forgetCrossedRow();
        rowCard.hide();
      } : undefined}>
        {stack.layers.toReversed().map((layer, index) => {
          const layerPosition = stack.layers.length - index;
          const { other, owner, pr } = rows[layerPosition - 1]!;
          const current = !currentPr
            ? layer.thread?.key === thisThreadKey || thread.prs?.some((pr) =>
              pr.number === layer.pullRequest?.number && stackRepository(pr) === stack.repository)
            : stackRepository(currentPr) === stack.repository && currentPr.number === layer.pullRequest?.number;
          const title = pr?.title?.trim() || layer.pullRequest?.title?.trim() || layer.branch;
          const position = `${layerPosition}/${stack.layers.length}`;
          const number = layer.pullRequest ? `#${layer.pullRequest.number}` : "no PR yet";
          const prefix = !rowCard ? number : pr ? position : `${position} · ${number}`;
          const open = pr && resolveLifecycleState(pr) !== "merged";
          const chip = rowCard && pr ? <LayerChip pr={pr} held={Boolean(open && layer.heldBy)}
            watchingCi={Boolean(open && watchingCi?.(pr))} /> : null;
          const { label: health, stale } = describeStackLayerHealth(layer, pr);
          const url = pr?.url;
          return (
            <li key={layerPosition} className="stack-display__layer" data-position={layerPosition}
              data-stale={stale || undefined} data-current={current || undefined}
              onMouseEnter={chip ? (event) => rowCard!.enterRow(pr!, event.currentTarget, { x: event.clientX, y: event.clientY }) : undefined}
              onMouseLeave={chip ? (event) => rowCard!.leaveRow(event.currentTarget) : undefined}>
              <StackNode pr={pr} kind={layer.pullRequest ? undefined : "branch"} />
              <div className="stack-display__text">
                {url ? (
                  <button type="button" className="stack-display__title stack-display__open" title={title}
                    aria-describedby={chip ? rowCard!.describedBy(url) : undefined}
                    onFocus={chip ? (event) => rowCard!.showRowCard(pr!, event.currentTarget.closest("li")!, true) : undefined}
                    onBlur={chip ? (event) => rowCard!.blurRow(event.relatedTarget) : undefined}
                    onClick={() => onOpen(url)}>
                    {title}
                  </button>
                ) : <span className="stack-display__title" title={title}>{title}</span>}
                <StackLayerMeta prefix={prefix} pr={pr} status={layerStatus(pr)} health={health} />
                {other && navigation ? (
                  <button type="button" className="stack-display__thread" title={owner?.title ?? other.title}
                    onClick={() => {
                      onThreadOpen?.();
                      navigation.openThread(thread, other.key);
                    }}>
                    <ThreadIcon size={11} /> <span>{owner?.title ?? other.title}</span>
                  </button>
                ) : null}
              </div>
              <div className="stack-display__position">
                {current && currentPr ? <span className="stack-display__current">This PR</span> : null}
                {rowCard ? chip : position}
              </div>
            </li>
          );
        })}
        <StackTrunk trunk={stack.trunk} />
      </ol>
    </>
  );
}

export function StackRailCard(props: Omit<ComponentProps<typeof StackBody>, "currentPr">) {
  return <li className="rail-card stack-rail-card"><StackBody {...props} /></li>;
}
