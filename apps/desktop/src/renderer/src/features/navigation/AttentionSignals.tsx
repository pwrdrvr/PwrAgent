import { useMemo, useRef, type ReactNode } from "react";
import {
  NAVIGATION_GIT_FILTER_KINDS,
  type NavigationAttentionScope,
  type NavigationGitFilterKind,
  type NavigationGitStateCounts,
  type NavigationThreadFilter,
} from "@pwragent/shared/contracts/navigation";
import { isNavigationReactionFilterActive } from "@pwragent/shared/navigation-reaction-filter";
import {
  navigationThreadFilterGitMode,
  navigationThreadFilterStateMode,
  type NavigationDirectoryStateKind,
} from "@pwragent/shared/navigation-thread-filter";
import { isTriActive, type NavigationTriState } from "@pwragent/shared/navigation-tri-filter";
import { SignalCount } from "../../components/SignalCount";
import {
  BanIcon,
  ContinueAfterIcon,
  HelpCircleIcon,
  PauseIcon,
  PlanIcon,
  ShieldIcon,
  UncommittedChangesIcon,
  UnpushedCommitsIcon,
} from "../../icons";
import { useViewportTooltip } from "../../lib/useViewportTooltip";
import { ThinkingScanner } from "../thread-detail/ThinkingScanner";
import {
  keepFocusOnTrigger,
  LensCardBody,
  type LensCardReactions,
  usePushOpenCard,
  useStableReactionFacets,
} from "./LensCard";
import {
  formatActiveThreadCount,
  formatLocalActiveThreadCount,
  formatRemoteActiveThreadCount,
} from "./ThreadRowStatus";

/**
 * The Attention readouts, shared by every surface that reports them.
 *
 * The sidebar's Attention tab and the Star Map's Attention chip draw the SAME
 * numbers — turns here, turns elsewhere, threads to look at — and an operator
 * glancing between the two windows must not have to work out whether two
 * slightly different oranges, or two different stackings, mean two different
 * things. So the indicators, the zero state, the stacked turn column and the
 * hover card that explains them live here once, and both controls render
 * these rather than each keeping a copy that drifts (the map's copy HAD
 * drifted: its turns sat in a row instead of the tab's column, and its signal
 * row lost its layout rule to a CSS splice).
 *
 * Class names stay the tab's (`lens-switch__*`): they carry the colour and
 * zero tokens, and `.attention-card__row` already reused them outside the
 * switch for exactly this reason. See "Reuse existing chrome tokens" in
 * CLAUDE.md — sharing the class is the strongest form of copying the tokens.
 */

/**
 * The sweeping bar next to a turn count, or its idle stand-in.
 *
 * At zero this is a static element, NOT a greyed-out `ThinkingScanner`.
 * Killing the sweep with CSS on a mounted scanner is a desync trap: `data-zero`
 * lives on the parent span, so React would keep the same scanner element across
 * the flip, its ref would never re-run, and the restarted animation would never
 * be re-pinned to the shared epoch — leaving this readout drifting against
 * every other scanner on screen. Swapping the element type guarantees a mount,
 * so `syncThinkingScannerAnimation` runs and the beam comes back in phase. See
 * ThinkingScanner.tsx and PR #1187.
 *
 * The remote readout's beam is neutral rather than accent, but it is the same
 * untouched component tinted by its parent's tokens — a peer's turn is running
 * for real, so it sweeps for real, on the same epoch as the rest.
 */
function AttentionTurnScanner(props: { count: number }) {
  return props.count === 0 ? (
    <span className="signal-count__dormant-scanner" />
  ) : (
    <ThinkingScanner compact />
  );
}

/**
 * The turn readouts, stacked: the accent scanner counts turns on this
 * machine, the neutral one under it counts turns on other instances.
 *
 * One column so the second readout stacks under the first instead of widening
 * the control. The Attention tab already floors the lens switch's narrowest
 * track (see `.lens-switch`), and a third readout laid out across would take
 * that room from the four icon tabs; on the map the band has the same problem
 * with its chips. A single row is the common case and reads exactly as a bare
 * readout would — a one-item column is its own content box, so nothing moves.
 *
 * `activeRemote` undefined means the remote readout is not on — no federated
 * work has run recently — and the column reads exactly as it does on an
 * instance that has never federated. The caller owns that decision (the tab
 * lingers it for half a minute, the map ties it to fronting a peer) because
 * only the caller knows what "recently" means on its surface.
 */
export function AttentionTurnReadouts(props: {
  activeLocal: number;
  activeRemote?: number;
  unknownLocal?: boolean;
  unknownRemote?: boolean;
}) {
  return (
    <span aria-hidden="true" className="signal-count-stack">
      <SignalCount
        count={props.activeLocal}
        unknown={props.unknownLocal}
        data={{ "data-attention-active-count": props.unknownLocal ? undefined : props.activeLocal }}
        indicator={<AttentionTurnScanner count={props.unknownLocal ? 0 : props.activeLocal} />}
        tone="active"
      />
      {/* Drawn as nothing in the flex column; keeps the two digits two words
          for a reader that joins the text, as axe's label-in-name check does. */}
      {props.activeRemote === undefined ? null : " "}
      {props.activeRemote === undefined ? null : (
        <SignalCount
          count={props.activeRemote}
          unknown={props.unknownRemote}
          data={{ "data-attention-remote-active-count": props.unknownRemote ? undefined : props.activeRemote }}
          indicator={<AttentionTurnScanner count={props.unknownRemote ? 0 : props.activeRemote} />}
          tone="remote-active"
        />
      )}
    </span>
  );
}

/** The orange cookie and its count: threads waiting to be looked at. */
export function AttentionReviewReadout(props: { count: number; unknown?: boolean }) {
  return (
    <SignalCount
      ariaHidden
      count={props.count}
      unknown={props.unknown}
      data={{ "data-attention-review-count": props.unknown ? undefined : props.count }}
      indicator={<span className="thread-row__status-cookie" />}
      tone="idle"
    />
  );
}

/** What each kind of Attention member is called, on the card and wherever a
 *  lens narrowed to it is named (the scope strip, the tab's name). */
export const ATTENTION_SCOPE_LABELS: Record<NavigationAttentionScope, string> = {
  active: "In progress",
  "active-local": "In progress here",
  "active-remote": "In progress elsewhere",
  review: "To review",
  approval: "Approval needed",
  input: "Input needed",
  question: "Question",
  failed: "Failed",
  held: "Held",
  delivery: "Delivery to review",
  blocked: "Waiting on you",
  waiting: "Waiting",
};

/**
 * A card row's second line, where the label alone does not say why the row
 * matters. Turn rows carry their quitting consequence instead.
 */
const ATTENTION_SCOPE_NOTES: Partial<Record<NavigationAttentionScope, string>> = {
  held: "A message waits for Retry or Delete",
  delivery: "Delivery could not be confirmed",
  blocked: "A prerequisite needs you before it can finish",
  waiting: "Continues after other work",
};

export type AttentionIndicatorKind =
  | "turn"
  | "remote-turn"
  | "review"
  | "approval"
  | "input"
  | "question"
  | "failed"
  | "held"
  | "delivery"
  | "blocked"
  | "waiting";

/** The mark a scope's readout wears: scanner, cookie, or conditional wait/failure icon. */
export function attentionScopeIndicator(scope: NavigationAttentionScope): AttentionIndicatorKind {
  switch (scope) {
    case "review":
      return "review";
    case "active-remote":
      return "remote-turn";
    case "approval":
      return "approval";
    case "input":
      return "input";
    case "question":
      return "question";
    case "failed":
      return "failed";
    case "held":
      return "held";
    case "delivery":
      return "delivery";
    case "blocked":
      return "blocked";
    case "waiting":
      return "waiting";
    default:
      return "turn";
  }
}

function attentionIndicatorTone(kind: AttentionIndicatorKind): string {
  switch (kind) {
    case "review":
      return "idle";
    case "remote-turn":
      return "remote-active";
    case "approval":
      return "approval";
    case "input":
      return "input";
    case "question":
      return "question";
    case "failed":
      return "failed";
    case "held":
      return "held";
    case "delivery":
      return "delivery";
    case "blocked":
      return "blocked";
    case "waiting":
      return "waiting";
    default:
      return "active";
  }
}

/**
 * One count's indicator outside the tab: the card's rows and the scope strip.
 * A turn indicator is a dormant track at zero, never a sweeping beam beside
 * a 0 (see `AttentionTurnScanner`).
 */
export function AttentionIndicator(props: { kind: AttentionIndicatorKind; count: number; unknown?: boolean }) {
  const zero = props.unknown || props.count === 0;
  let glyph: ReactNode;
  switch (props.kind) {
    case "review":
      glyph = <span className="thread-row__status-cookie" />;
      break;
    case "approval":
      glyph = <ShieldIcon size={12} />;
      break;
    case "input":
      glyph = <PlanIcon size={12} />;
      break;
    case "question":
      glyph = <HelpCircleIcon size={12} />;
      break;
    case "failed":
      glyph = <BanIcon size={12} />;
      break;
    case "held":
      glyph = <PauseIcon size={12} strokeWidth={2.5} />;
      break;
    case "delivery":
    case "blocked":
    case "waiting":
      glyph = <ContinueAfterIcon size={12} />;
      break;
    default:
      glyph = <AttentionTurnScanner count={zero ? 0 : props.count} />;
      break;
  }
  return (
    <span
      aria-hidden="true"
      className={`signal-count signal-count--${attentionIndicatorTone(props.kind)}`}
      data-zero={zero ? "true" : undefined}
    >
      {glyph}
    </span>
  );
}

export const GIT_FILTER_LABELS: Record<NavigationGitFilterKind, string> = {
  uncommitted: "Uncommitted changes",
  unpushed: "Unpushed commits",
};

export const GIT_FILTER_SHORT_LABELS: Record<NavigationGitFilterKind, string> = {
  uncommitted: "Uncommitted",
  unpushed: "Unpushed",
};

export function GitFilterIndicator(props: { kind: NavigationGitFilterKind; count: number; unknown?: boolean }) {
  const zero = props.unknown || props.count === 0;
  return (
    <span
      aria-hidden="true"
      className="signal-count signal-count--git"
      data-zero={zero ? "true" : undefined}
    >
      {props.kind === "uncommitted" ? <UncommittedChangesIcon size={12} /> : <UnpushedCommitsIcon size={12} />}
    </span>
  );
}

/**
 * Tri-state filter row for the Directories card and keyboard filter dialog.
 * Cycles neutral -> include -> exclude -> neutral without closing the card.
 */
function TriStateFilterRow(props: {
  facetLabel: string;
  label: string;
  note?: string;
  count: number;
  countSuffix?: string;
  unknown?: boolean;
  state: NavigationTriState;
  indicator: ReactNode;
  interactive?: boolean;
  onCycle?: () => void;
}) {
  const { state, count, unknown, label, facetLabel } = props;
  const zero = (unknown || count === 0) && state === "neutral";
  const countText = unknown ? "Unavailable" : `${count}${props.countSuffix ?? ""}`;
  const nextHint = state === "neutral" ? "+" : state === "include" ? "−" : "×";
  const content = (
    <>
      <span className="tri-filter-row__indicator">{props.indicator}</span>
      <span className="attention-card__row-text">
        <span className="attention-card__row-label">
          {state === "exclude" ? (
            <span className="tri-filter-row__exclude-mark" aria-hidden="true">− </span>
          ) : null}
          {label}
        </span>
        {props.note ? (
          <span className="attention-card__row-note">{props.note}</span>
        ) : null}
      </span>
      <span className="tri-filter-row__next" aria-hidden="true">{zero ? "" : nextHint}</span>
      <span className="attention-card__row-value">{countText}</span>
    </>
  );
  if (props.onCycle && !zero) {
    const inert = !props.interactive;
    const threads = unknown
      ? "count unavailable"
      : `${count}${props.countSuffix ? " or more" : ""} ${count === 1 && !props.countSuffix ? "thread" : "threads"}`;
    const stateDesc = state === "include"
      ? "showing only these"
      : state === "exclude"
        ? "hidden"
        : "not filtered";
    const nextDesc = state === "include"
      ? "hide these instead"
      : state === "exclude"
        ? "stop filtering on this"
        : "show only these";
    const ariaLabel = `${facetLabel} ${label}: ${threads}, ${stateDesc}. Click to ${nextDesc}.`;
    return (
      <button
        type="button"
        tabIndex={inert ? -1 : 0}
        className={`attention-card__row attention-card__row--pick tri-filter-row tri-filter-row--${state}${state === "include" ? " is-selected" : ""}`}
        data-tri-state={state}
        // Tri-state, so `aria-pressed` cannot describe it ("mixed" reads as
        // half pressed, not hidden). The name carries the state and next click.
        aria-label={ariaLabel}
        onMouseDown={inert ? keepFocusOnTrigger : undefined}
        onClick={props.onCycle}
      >
        {content}
      </button>
    );
  }
  return (
    <div
      className="attention-card__row attention-card__row--pick tri-filter-row"
      data-zero="true"
      data-tri-state="neutral"
    >
      {content}
    </div>
  );
}

/**
 * One line of the Attention hover card: the control's own indicator, what it
 * counts, and the count. Repeating the indicator is what ties a row to the
 * readout the operator just hovered — a card of bare labels would make them
 * re-derive which number is which.
 */
function AttentionCardRow(props: {
  count: number;
  unknown?: boolean;
  indicator: AttentionIndicatorKind;
  label: string;
  /** What quitting does to this row's work. Omitted when nothing is at stake. */
  note?: string;
  /**
   * Narrows the surface to this row's kind. A row with nothing in it (or an
   * unknown count) stays a label: picking it could only show an empty list.
   */
  onPick?: () => void;
  /** This row's kind is the one the surface is narrowed to. */
  selected?: boolean;
}) {
  const zero = props.unknown || props.count === 0;
  const content = (
    <>
      <AttentionIndicator kind={props.indicator} count={props.count} unknown={props.unknown} />
      <span className="attention-card__row-text">
        <span className="attention-card__row-label">{props.label}</span>
        {props.note ? (
          <span className="attention-card__row-note">{props.note}</span>
        ) : null}
      </span>
      <span className="attention-card__row-value">{props.unknown ? "Unavailable" : props.count}</span>
    </>
  );
  if (props.onPick && !zero) {
    // Out of the Tab order like every enterable card's controls: the scope
    // strip's Show all and the tab itself are the keyboard's way back.
    return (
      <button
        type="button"
        tabIndex={-1}
        className={`attention-card__row attention-card__row--pick${props.selected ? " is-selected" : ""}`}
        aria-current={props.selected ? "true" : undefined}
        onMouseDown={keepFocusOnTrigger}
        onClick={props.onPick}
      >
        {content}
      </button>
    );
  }
  return (
    <div
      className={`attention-card__row${props.onPick ? " attention-card__row--pick" : ""}`}
      data-zero={zero ? "true" : undefined}
    >
      {content}
    </div>
  );
}

export type AttentionCardCounts = {
  unknownLocal?: boolean;
  unknownRemote?: boolean;
  unknownReview?: boolean;
  /** Turns on this machine (or all turns, where the split is off). */
  activeLocal: number;
  /**
   * Turns on other instances. `undefined` means the split is off and the
   * card names no machine — "In progress" is the whole truth on an
   * unfederated instance, and naming the machine would raise a question
   * the operator does not have.
   */
  activeRemote?: number;
  /** Threads waiting to be looked at — "to review" or "unread", per surface. */
  review: number;
  /** Attention threads waiting on an approval (including MCP approval). Menu-only when > 0. */
  approval?: number;
  /** Attention threads waiting on structured input (questionnaires or MCP input). Menu-only when > 0. */
  input?: number;
  /** Attention threads with an open async operator question. Menu-only when > 0. */
  question?: number;
  /** Attention threads with an unread turn failure. Menu-only when > 0. */
  failed?: number;
  /** Attention threads holding a message that waits on the operator. Menu-only when > 0. */
  held?: number;
  /** Attention threads with a Continue After delivery to review. Menu-only when > 0. */
  delivery?: number;
  /** Attention threads with a Continue After prerequisite held on the operator. Menu-only when > 0. */
  blocked?: number;
  /** Attention threads with an active Continue After registration. Menu-only when > 0. */
  waiting?: number;
};

export type AttentionCardOptions = {
  /** What the control is called: the eyebrow and the first accessible term. */
  title: string;
  /** One line under the eyebrow saying what the control reports. */
  caption: string;
  /** The third row's label — the tab says "To review", the map "Unread". */
  reviewLabel: string;
  /**
   * An optional closing line. The map's chip uses it to say what a click
   * does now that the chip shows no word — without it a sighted operator
   * has only the chip's fill to learn it is a filter.
   */
  footer?: string;
  /**
   * Makes each counted row a way to narrow the surface to that kind of
   * thread, and the footer a way back to all of them. The sidebar's tab
   * passes it; the map's chip does not, and its card stays a readout.
   */
  scopes?: {
    selected?: NavigationAttentionScope;
    onSelect: (scope: NavigationAttentionScope | undefined) => void;
  };
  /**
   * The emoji Attention's members carry, as tri-state chips that narrow the
   * surface. The sidebar's tab and the Star Map's Attention chip both pass it;
   * the section is drawn only when some member carries an emoji or a selection
   * is active.
   */
  reactions?: LensCardReactions;
};

/** The card rows shown only while non-zero, in the card's order. */
const ATTENTION_CONDITIONAL_SCOPES = [
  "approval",
  "input",
  "held",
  "delivery",
  "blocked",
  "question",
  "failed",
  "waiting",
] as const satisfies readonly NavigationAttentionScope[];

type AttentionConditionalScope = (typeof ATTENTION_CONDITIONAL_SCOPES)[number];

/**
 * The scope a turn row narrows to. "In progress" without the split is every
 * turn; with it, the first row is this machine's alone.
 */
function turnRowScope(split: boolean): NavigationAttentionScope {
  return split ? "active-local" : "active";
}

/**
 * The hover card's content. A card, not a text tooltip: every other lens tab
 * or chip explains itself in one line; this one reports two or three counts,
 * each with its own indicator and — once a peer is running work — a
 * consequence. Run through `.viewport-tooltip` that became four stacked
 * sentences with em-dashes doing the structural work. See "Structured hover
 * cards" in AGENTS.md.
 */
function AttentionCard(props: AttentionCardCounts & AttentionCardOptions) {
  const activeRemote = props.activeRemote;
  const scopes = props.scopes;
  const split = activeRemote !== undefined;
  const localScope = turnRowScope(split);
  const pick = (scope: NavigationAttentionScope) => scopes ? () => scopes.onSelect(scope) : undefined;
  // "Here" and "everything" are one list once no peer work is running, so a
  // lens narrowed to either marks the one turn row the card still has.
  const isSelected = (scope: NavigationAttentionScope) => scopes?.selected === scope
    || (scope === "active" && scopes?.selected === "active-local");
  // What waits on the operator first, then Waiting, which only informs:
  // those threads resume by themselves.
  const conditionalRows: Array<{ scope: AttentionConditionalScope; count: number }> = [];
  for (const scope of ATTENTION_CONDITIONAL_SCOPES) {
    const count = props[scope];
    if (count && count > 0) conditionalRows.push({ scope, count });
  }
  return (
    <LensCardBody
      title={props.title}
      caption={props.caption}
      reactions={props.reactions}
      footer={props.footer}
      onFooter={scopes ? () => {
        // All of Attention: no scope and no emoji selection.
        if (isNavigationReactionFilterActive(props.reactions?.filter)) props.reactions?.onChange(undefined);
        scopes.onSelect(undefined);
      } : undefined}
    >
      <div className={`attention-card__section${scopes ? " attention-card__section--pick" : ""}`}>
        <AttentionCardRow
          count={props.activeLocal}
          unknown={props.unknownLocal}
          onPick={pick(localScope)}
          selected={isSelected(localScope)}
          indicator="turn"
          // Only qualify the row once there is something to tell it apart
          // from.
          label={ATTENTION_SCOPE_LABELS[localScope]}
          note={
            activeRemote === undefined ? undefined : "Quitting interrupts these"
          }
        />
        {activeRemote === undefined ? null : (
          <AttentionCardRow
            count={activeRemote}
            unknown={props.unknownRemote}
            onPick={pick("active-remote")}
            selected={isSelected("active-remote")}
            indicator="remote-turn"
            label={ATTENTION_SCOPE_LABELS["active-remote"]}
            note="Quitting leaves these running"
          />
        )}
        <AttentionCardRow
          count={props.review}
          unknown={props.unknownReview}
          onPick={pick("review")}
          selected={isSelected("review")}
          indicator="review"
          label={props.reviewLabel}
        />
      </div>
      {conditionalRows.length > 0 ? (
        <div className={`attention-card__section${scopes ? " attention-card__section--pick" : ""}`}>
          {conditionalRows.map(({ scope, count }) => (
            <AttentionCardRow
              key={scope}
              count={count}
              onPick={pick(scope)}
              selected={isSelected(scope)}
              indicator={attentionScopeIndicator(scope)}
              label={ATTENTION_SCOPE_LABELS[scope]}
              note={ATTENTION_SCOPE_NOTES[scope]}
            />
          ))}
        </div>
      ) : null}
    </LensCardBody>
  );
}

export type DirectoriesTriStateCardProps = {
  counts: AttentionCardCounts;
  gitCounts?: NavigationGitStateCounts;
  /** True when at least one peer in All Machines omits counts (appends `+`). */
  partialCounts?: boolean;
  /** Optional note shown under Emoji (e.g. offline/v1 peers in All Machines). */
  note?: string;
  title: string;
  caption: string;
  footer?: string;
  filter?: NavigationThreadFilter;
  /** True in keyboard dialog mode so controls enter the Tab order. */
  interactive?: boolean;
  onCycleState?: (kind: NavigationDirectoryStateKind) => void;
  onCycleGit?: (kind: NavigationGitFilterKind) => void;
  onClearStates?: () => void;
  onClearGit?: () => void;
  onClearAll?: () => void;
  reactions?: LensCardReactions;
};

/**
 * Directories card body with additive tri-state State, Working tree, and Emoji
 * facets. Shared identically by the hover card (`interactive: false`) and the
 * keyboard dialog (`interactive: true`).
 */
export function DirectoriesTriStateCard(props: DirectoriesTriStateCardProps) {
  const { counts, gitCounts, filter, interactive } = props;
  const inert = !interactive;
  const suffix = props.partialCounts ? "+" : undefined;
  const statesActive = isTriActive(filter?.states);
  const gitActive = isTriActive(filter?.git);
  const pickable = Boolean(props.onCycleState);

  const conditionalRows: Array<{ scope: AttentionConditionalScope; count: number; state: NavigationTriState }> = [];
  for (const scope of ATTENTION_CONDITIONAL_SCOPES) {
    const count = counts[scope] ?? 0;
    const state = navigationThreadFilterStateMode(filter, scope);
    if (count > 0 || state !== "neutral") {
      conditionalRows.push({ scope, count, state });
    }
  }

  return (
    <LensCardBody
      title={props.title}
      caption={props.caption}
      reactions={props.reactions}
      reactionsAnyOfHint
      note={props.note}
      interactive={interactive}
      footer={props.footer}
      onFooter={props.onClearAll}
    >
      <div
        className={`attention-card__section${pickable ? " attention-card__section--pick" : ""} tri-filter-section`}
        role="group"
        aria-label="State: any of"
      >
        <div className="tri-filter-section__header">
          <span className="tri-filter-section__label">
            State <span className="tri-filter-section__hint">any of</span>
          </span>
          {statesActive && props.onClearStates ? (
            <button
              type="button"
              tabIndex={inert ? -1 : 0}
              className="emoji-filter__clear"
              onMouseDown={inert ? keepFocusOnTrigger : undefined}
              onClick={props.onClearStates}
            >
              Clear
            </button>
          ) : null}
        </div>
        <TriStateFilterRow
          facetLabel="State"
          label={ATTENTION_SCOPE_LABELS.active}
          count={counts.activeLocal}
          countSuffix={suffix}
          unknown={counts.unknownLocal}
          state={navigationThreadFilterStateMode(filter, "active")}
          indicator={<AttentionIndicator kind="turn" count={counts.activeLocal} unknown={counts.unknownLocal} />}
          interactive={interactive}
          onCycle={props.onCycleState ? () => props.onCycleState?.("active") : undefined}
        />
        <TriStateFilterRow
          facetLabel="State"
          label={ATTENTION_SCOPE_LABELS.review}
          count={counts.review}
          countSuffix={suffix}
          unknown={counts.unknownReview}
          state={navigationThreadFilterStateMode(filter, "review")}
          indicator={<AttentionIndicator kind="review" count={counts.review} unknown={counts.unknownReview} />}
          interactive={interactive}
          onCycle={props.onCycleState ? () => props.onCycleState?.("review") : undefined}
        />
        {conditionalRows.length > 0 ? (
          <div className="tri-filter-section__divider" aria-hidden="true" />
        ) : null}
        {conditionalRows.map(({ scope, count, state }) => (
          <TriStateFilterRow
            key={scope}
            facetLabel="State"
            label={ATTENTION_SCOPE_LABELS[scope]}
            note={ATTENTION_SCOPE_NOTES[scope]}
            count={count}
            countSuffix={suffix}
            state={state}
            indicator={<AttentionIndicator kind={attentionScopeIndicator(scope)} count={count} />}
            interactive={interactive}
            onCycle={props.onCycleState ? () => props.onCycleState?.(scope) : undefined}
          />
        ))}
      </div>

      <div
        className={`attention-card__section${props.onCycleGit ? " attention-card__section--pick" : ""} tri-filter-section`}
        role="group"
        aria-label="Working tree: any of"
      >
        <div className="tri-filter-section__header">
          <span className="tri-filter-section__label">
            Working tree <span className="tri-filter-section__hint">any of</span>
          </span>
          {gitActive && props.onClearGit ? (
            <button
              type="button"
              tabIndex={inert ? -1 : 0}
              className="emoji-filter__clear"
              onMouseDown={inert ? keepFocusOnTrigger : undefined}
              onClick={props.onClearGit}
            >
              Clear
            </button>
          ) : null}
        </div>
        {NAVIGATION_GIT_FILTER_KINDS.map((kind) => {
          const count = gitCounts?.[kind] ?? 0;
          const unknown = Boolean(props.onCycleGit && !gitCounts);
          return (
            <TriStateFilterRow
              key={kind}
              facetLabel="Working tree"
              label={GIT_FILTER_LABELS[kind]}
              count={count}
              countSuffix={suffix}
              unknown={unknown}
              state={navigationThreadFilterGitMode(filter, kind)}
              indicator={<GitFilterIndicator kind={kind} count={count} unknown={unknown} />}
              interactive={interactive}
              onCycle={props.onCycleGit ? () => props.onCycleGit?.(kind) : undefined}
            />
          );
        })}
        {gitCounts && gitCounts.unknown > 0 ? (
          <div className="attention-card__footnote">
            {gitCounts.unknown} without Git status never match a Working tree row.
          </div>
        ) : null}
      </div>
    </LensCardBody>
  );
}

/**
 * The counts spelled out for an accessible name: "1 active thread on this
 * machine, 2 active threads on other instances, 3 threads to review". The
 * machine is named only when the split is on, for the same reason the card
 * only names it then.
 */
export function describeAttentionCounts(
  counts: AttentionCardCounts,
  formatReviewCount: (count: number) => string,
  unknownReviewLabel = "Review count unavailable",
): string {
  return [
    ...(counts.activeRemote === undefined
      ? [counts.unknownLocal ? "Active thread count unavailable" : formatActiveThreadCount(counts.activeLocal)]
      : [
        counts.unknownLocal ? "Active thread count on this machine unavailable" : formatLocalActiveThreadCount(counts.activeLocal),
        counts.unknownRemote ? "Active thread count on other instances unavailable" : formatRemoteActiveThreadCount(counts.activeRemote),
      ]),
    counts.unknownReview ? unknownReviewLabel : formatReviewCount(counts.review),
  ].join(", ");
}

/**
 * The Attention card's element, built only when its data moves: not on every
 * render of a host that re-renders per streamed item (the tab) or per pan
 * frame (the map chip). The element is inert until hover, and its identity is
 * what decides whether an open card is pushed fresh content.
 */
export function useAttentionCardElement(props: AttentionCardCounts & AttentionCardOptions): ReactNode {
  const {
    activeLocal,
    activeRemote,
    review,
    approval,
    input,
    question,
    failed,
    held,
    delivery,
    blocked,
    waiting,
    unknownLocal,
    unknownRemote,
    unknownReview,
    title,
    caption,
    reviewLabel,
    footer,
  } = props;
  const selectedScope = props.scopes?.selected;
  // Held by ref so a host that passes a fresh callback each render does not
  // rebuild the card (and push it into an open portal) on every render.
  const onSelectScopeRef = useRef(props.scopes?.onSelect);
  onSelectScopeRef.current = props.scopes?.onSelect;
  const reactionFacets = useStableReactionFacets(props.reactions?.facets);
  const reactionFilter = props.reactions?.filter;
  const onReactionChangeRef = useRef(props.reactions?.onChange);
  onReactionChangeRef.current = props.reactions?.onChange;
  const hasReactions = props.reactions !== undefined;
  const pickable = props.scopes !== undefined;
  return useMemo(
    () => (
      <AttentionCard
        activeLocal={activeLocal}
        activeRemote={activeRemote}
        review={review}
        approval={approval}
        input={input}
        question={question}
        failed={failed}
        held={held}
        delivery={delivery}
        blocked={blocked}
        waiting={waiting}
        unknownLocal={unknownLocal}
        unknownRemote={unknownRemote}
        unknownReview={unknownReview}
        title={title}
        caption={caption}
        reviewLabel={reviewLabel}
        footer={footer}
        scopes={pickable ? {
          selected: selectedScope,
          onSelect: (scope) => onSelectScopeRef.current?.(scope),
        } : undefined}
        reactions={hasReactions ? {
          facets: reactionFacets ?? [],
          filter: reactionFilter,
          onChange: (filter) => onReactionChangeRef.current?.(filter),
        } : undefined}
      />
    ),
    [
      activeLocal,
      activeRemote,
      review,
      approval,
      input,
      question,
      failed,
      held,
      delivery,
      blocked,
      waiting,
      unknownLocal,
      unknownRemote,
      unknownReview,
      title,
      caption,
      reviewLabel,
      footer,
      pickable,
      selectedScope,
      hasReactions,
      reactionFacets,
      reactionFilter,
    ],
  );
}

/**
 * The Attention hover card, wired to a trigger: the Star Map's Attention
 * chip. (The sidebar's tab opens it as a lens card, `useLensTabCard`.)
 *
 * Returns the tooltip handle (show/hide/node/id) and the card element to hand
 * `show`. Creating the element is not rendering it: it stays an inert object
 * until `show` hands it to the portal on hover or focus.
 *
 * Turns start and end while the pointer rests on the trigger, so fresh
 * numbers are pushed into an already-open card rather than freezing it at
 * hover-time values — the same thing `PrChip` does for a live PR status.
 * Freezing is not cosmetic here: the card would keep claiming there is no
 * peer work after a peer starts a turn, on the one surface that exists to
 * answer "can I quit now?".
 */
export function useAttentionHoverCard(
  props: AttentionCardCounts & AttentionCardOptions & {
    /**
     * The portal element's class. `attention-card` at the sidebar's layer;
     * a surface inside a window that opens its own stacking context appends
     * that window's escape class to lift the card above it — the Star Map's
     * chip passes `attention-card star-map-card__tooltip`, the same escape
     * its thread-card tooltips use.
     */
    className?: string;
    /** An enterable card: see `useViewportTooltip`'s `interactive`. */
    interactive?: Parameters<typeof useViewportTooltip>[0]["interactive"];
  },
): {
  card: ReactNode;
  tooltip: ReturnType<typeof useViewportTooltip>;
} {
  const tooltip = useViewportTooltip({
    className: props.className ?? "attention-card",
    interactive: props.interactive,
  });
  const card = useAttentionCardElement(props);
  usePushOpenCard(tooltip, card);
  return { card, tooltip };
}
