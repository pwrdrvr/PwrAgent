import { createContext, useContext, type MouseEvent } from "react";
import type { PrSummary } from "@pwragent/shared/contracts/navigation";
import { openExternalUrl } from "../../lib/open-external-url";
import { PrChip } from "../pr-status/PrChip";
import { factoryPrKey, factoryPrSummaryFromUrl } from "./factory-pr-summary";
import "./factory-actions.css";

const NO_SUMMARIES: ReadonlyMap<string, PrSummary> = new Map();

/**
 * The board's PR summaries, keyed by normalized URL. Factory's window provides
 * it once, so a PR shows the same status on every Factory surface.
 */
export const FactoryPrSummariesContext = createContext<ReadonlyMap<string, PrSummary>>(NO_SUMMARIES);

/**
 * The shared PR chip, for a Factory surface. A surface that holds the PR's
 * status (a board row, the drawer's evidence, the delivery loop's own read,
 * the thread's PR) passes it as `summary`, so the chip agrees with the rest of
 * that surface. A surface that knows only a URL (to-dos, handoffs, the agent
 * strip) gets the board's summary; failing that the chip still opens the PR,
 * with its status unknown. An unparseable URL keeps the plain number.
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
  /** The pointer moved onto or off the chip: a row with its own hover card yields to the PR card. */
  onHoverChange?: (hovered: boolean) => void;
}) {
  const summaries = useContext(FactoryPrSummariesContext);
  const key = factoryPrKey(props.url);
  const pr = props.summary
    ?? (key ? summaries.get(key) : undefined)
    ?? (props.url ? factoryPrSummaryFromUrl(props.url, props.title) : undefined);
  if (!pr) {
    return props.number !== undefined ? <span className="factory-pr-ref">#{props.number}</span> : null;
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
      <PrChip pr={pr} showRepoPrefix={false} onOpen={openExternalUrl} />
    </span>
  );
}

function stopPropagation(event: MouseEvent): void {
  event.stopPropagation();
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
