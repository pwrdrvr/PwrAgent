import type { CSSProperties, Ref } from "react";
import { usageCarryInText, usageMoney, usageMoneyEstimate, type UsageBucket, type UsageBucketMember, type UsagePlacement } from "./usage-activity-presentation";

/** A thread, model, provider or instance as the chart names it, with what clicking its name does. */
export type UsageChartMember = {
  title: string; onOpen?: () => void; onFilter?: () => void; filtered?: boolean;
  /** Tooltips for a filter whose reach is wider than the thread list. */
  filterTitle?: string; clearTitle?: string;
};
/** A segment of a bar: a series index, or the Other segment. */
export type UsageSliceSegment = number | "other";

const count = (value: number, noun: string) => `${value} ${noun}${value === 1 ? "" : "s"}`;

/**
 * What is in one bar: its time, total and turns, then a row per segment in
 * stack order, top to bottom. Hovered, Other is one counted row; pinned, it
 * lists its members and each name opens its thread or toggles its filter.
 */
export function UsageSliceCard({ ref, id, bucket, label, noun, placement, pinned, hot, onHot, member, onUnpin, style }: {
  ref?: Ref<HTMLDivElement>;
  id: string;
  bucket: UsageBucket;
  label: string;
  /** The dimension in the singular: "thread", "model", … */
  noun: string;
  placement: UsagePlacement;
  pinned: boolean;
  hot?: UsageSliceSegment;
  onHot: (segment: UsageSliceSegment | undefined) => void;
  member: (key: string) => UsageChartMember;
  onUnpin: () => void;
  style: CSSProperties;
}) {
  // The stack draws Other at the baseline and series 0 just above it, so the
  // highest series is the top segment.
  const charted = bucket.members.filter((item) => item.series !== undefined).sort((a, b) => b.series! - a.series!);
  const others = bucket.members.filter((item) => item.series === undefined);
  const used = placement === "used";
  const carryIn = usageCarryInText(bucket);
  // Carry-in comes before the instance, which is what a long line cuts off.
  const detail = (item: UsageBucketMember, title: string) => [
    ...item.threads > 1 ? [count(item.threads, "thread")] : [],
    count(item.rows, "turn"),
    usageCarryInText(item),
    ...item.threads > 1 ? [] : item.owners.filter((owner) => owner !== title),
  ].filter(Boolean).join(" · ");
  const amount = (item: { cost: number; estimated: number }) => used ? usageMoneyEstimate(item.cost, item.estimated) : usageMoney(item.cost);
  const row = (item: UsageBucketMember) => {
    const segment = item.series ?? "other";
    const named = member(item.key);
    const action = pinned ? named.onOpen ?? named.onFilter : undefined;
    return <li key={item.key} className={`usage-slice-card__row${hot === segment ? " is-hot" : ""}`}
      onMouseEnter={() => onHot(segment)} onMouseLeave={() => onHot(undefined)}>
      <i className={`usage-series--${segment}`} aria-hidden="true" />
      <span className="usage-slice-card__name">
        {action
          ? <button type="button" className="usage-slice-card__action" onClick={action}
            aria-label={named.onOpen ? `Open ${named.title}` : undefined}
            aria-pressed={named.onOpen ? undefined : named.filtered ?? false}>{named.title}{named.onOpen ? " ↗" : null}</button>
          : <span className="usage-slice-card__title">{named.title}</span>}
        <small>{detail(item, named.title)}</small></span>
      <b>{amount(item)}</b>
    </li>;
  };
  return <div ref={ref} id={id} className={`usage-slice-card${pinned ? " is-pinned" : ""}`} style={style}
    role={pinned ? "group" : undefined} aria-label={pinned ? `${label} slice` : undefined}>
    <div className="usage-slice-card__head"><span>{label}</span><strong>{amount(bucket)}</strong></div>
    <p className="usage-slice-card__sub">{bucket.rows
      ? `${count(bucket.rows, used ? "turn" : "completed turn")} · ${count(bucket.members.length, noun)}`
      : used ? "No usage reported" : "No completed turns"}</p>
    {carryIn ? <p className="usage-slice-card__sub">{carryIn}, by turns that began before this bar</p> : null}
    {bucket.members.length ? <ul className="usage-slice-card__rows">
      {charted.map(row)}
      {pinned ? others.map(row) : others.length ? <li className={`usage-slice-card__row is-other${hot === "other" ? " is-hot" : ""}`}
        onMouseEnter={() => onHot("other")} onMouseLeave={() => onHot(undefined)}>
        <i className="usage-series--other" aria-hidden="true" />
        <span className="usage-slice-card__name"><span className="usage-slice-card__title">{count(others.length, `other ${noun}`)}</span>
          <small>{count(others.reduce((total, item) => total + item.rows, 0), "turn")}</small></span>
        <b>{amount({ cost: bucket.other, estimated: others.reduce((total, item) => total + item.estimated, 0) })}</b>
      </li> : null}
    </ul> : null}
    <div className="usage-slice-card__foot">{pinned
      ? <><kbd>←</kbd><kbd>→</kbd><span>slices</span><span className="usage-slice-card__spacer" />
        <button type="button" className="usage-link" aria-label="Unpin slice" onClick={onUnpin}>Clear</button></>
      : <span>Click to pin and filter</span>}</div>
  </div>;
}
