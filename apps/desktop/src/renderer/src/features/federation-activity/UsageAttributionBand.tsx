import { usageMoney, usageMoneyEstimate, usageWhen } from "./usage-activity-presentation";
import type { UsageAttribution, UsageTally } from "./usage-attribution";

const turns = (count: number) => `${count} ${count === 1 ? "turn" : "turns"}`;

/**
 * Why the completed total and the period's own usage differ. Each figure is
 * what those turns used in the period, so they add up to the first. Hidden
 * when every turn the period touched both began and ended in it.
 */
export function UsageAttributionBand({ attribution, from, now, onShowNotCounted }: {
  attribution: UsageAttribution;
  from: number;
  now: number;
  onShowNotCounted: () => void;
}) {
  const { completed, used, carryIn, running, open, later } = attribution;
  if (!carryIn.turns && !running.turns && !open.turns && !later.turns) return null;
  // "of $273.82" only where part of the cost falls outside the period.
  const whole = (tally: UsageTally) => tally.cost - tally.used >= 5_000 ? `of ${usageMoney(tally.cost)} ` : "";
  const item = (term: string, tally: UsageTally, detail: string) => tally.turns
    ? <div className="usage-attribution__item"><dt>{term}</dt>
      <dd><strong>{usageMoneyEstimate(tally.used, tally.estimated)}</strong>{detail}</dd></div> : null;
  return <section className="usage-attribution" aria-label="Cost attribution"><dl className="usage-attribution__items">
    <div className="usage-attribution__item"><dt>Used in this period</dt>
      <dd><strong>{usageMoneyEstimate(used.cost, used.estimated)}</strong>
        {used.estimated > 0 ? `${usageMoney(used.estimated)} of it is spread evenly where usage times are missing` : "List price, by when usage was reported"}</dd></div>
    <div className="usage-attribution__item"><dt>Completed turns</dt>
      <dd><strong>{usageMoney(completed.cost)}</strong>{turns(completed.turns)} that began and ended here: the total on this page</dd></div>
    {item("Carried in", carryIn, `${whole(carryIn)}in ${turns(carryIn.turns)} from before ${usageWhen(from, now)}${whole(carryIn) && ". The rest was used before then"}`)}
    {item("Running now", running, `${whole(running)}so far in ${turns(running.turns)}`)}
    {item("No recorded end", open, `${whole(open)}in ${turns(open.turns)}, running or interrupted`)}
    {item("Finished later", later, `${whole(later)}in ${turns(later.turns)} that ended after this period`)}
  </dl>
  <button type="button" className="usage-link" onClick={onShowNotCounted}>List the turns outside the total</button></section>;
}
