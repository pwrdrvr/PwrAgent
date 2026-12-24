import { useState } from "react";
import {
  effectiveDailyUsd, formatSpendUsd as usd, offeredSetupGrants, setupSpendingError,
  type FactorySetupGrant, type FactorySetupPlan, type FactorySpendingApproval, type FactorySpendingGrant,
} from "@pwragent/shared/setup-proposal";

const providers = { jev: "Jev", openai: "OpenAI" };
const sources = { repository: "Repository policy", machine: "This machine", fleet: "Fleet share", default: "PwrAgent’s default" };

/** Blank and malformed text stay invalid instead of becoming zero. */
function amount(text: string) {
  return /^(?:\d+\.?\d*|\.\d+)$/.test(text.trim()) ? Number(text) : Number.NaN;
}

/** Spending choices start off. The operator selects each one and enters its amount. */
export function useSetupSpending(plan: FactorySetupPlan, grants: readonly FactorySetupGrant[]) {
  const [selected, setSelected] = useState<FactorySpendingGrant[]>([]);
  const [daily, setDaily] = useState(() => plan.spending ? String(plan.spending.offeredDailyUsd) : "");
  const [perCall, setPerCall] = useState(() => plan.preferences?.decisionMaxUsd?.toString() ?? "");
  const [perTurn, setPerTurn] = useState(() => plan.preferences?.turnMaxUsd?.toString() ?? "");
  const decision = plan.spending?.decision;
  const spending: FactorySpendingApproval = {
    ...(selected.includes("coding_turns") ? { turnMaxUsd: amount(perTurn) } : {}),
    ...(selected.includes("daily_spend") ? { dailyUsd: amount(daily) } : {}),
    ...(selected.includes("decision_calls") && decision?.bound === "operator" ? { decisionMaxUsd: amount(perCall) } : {}),
  };
  return {
    selected, daily, setDaily, perCall, setPerCall, perTurn, setPerTurn,
    toggle: (grant: FactorySpendingGrant) => setSelected((prev) => prev.includes(grant)
      ? prev.filter((item) => item !== grant) : [...prev, grant]),
    approval: selected.length ? spending : undefined,
    error: setupSpendingError(plan, [...grants, ...selected], spending),
  };
}

export function SetupSpendingSection({ plan, state, editable, busy, approved, observed }: {
  plan: FactorySetupPlan;
  state: ReturnType<typeof useSetupSpending>;
  editable: boolean;
  busy: boolean;
  approved?: FactorySpendingApproval;
  observed?: ReadonlyMap<string, unknown>;
}) {
  const { spending } = plan;
  if (!spending) return null;
  const { decision, codingTurns, requestCeilings: ceilings } = spending;
  const confirmed = observed ? observed.get("costsConfirmed") : codingTurns.confirmed;
  const maximum = observed
    ? observed.get(observed.has("effectiveTurnMaxUsd") ? "effectiveTurnMaxUsd" : "turnMaxUsd")
    : codingTurns.maxUsd;
  const offered = offeredSetupGrants(plan);
  const selected = (grant: FactorySpendingGrant) => state.selected.includes(grant);
  const entered = selected("daily_spend") ? amount(state.daily) : spending.currentDailyUsd;
  const effective = Number.isFinite(entered) ? effectiveDailyUsd(spending, entered) : undefined;
  const narrower = spending.limits.filter((limit) => limit.usd < entered);
  const callHolds = spending.holds.filter((hold) => hold.grant === "decision_calls");
  const held = (grant: FactorySpendingGrant, label = "Unavailable") => spending.holds.filter((hold) => hold.grant === grant)
    .map(({ reason }) => <div key={reason}>{label} · {reason}</div>);
  const choice = (grant: FactorySpendingGrant, label: string) => editable && offered.includes(grant)
    ? <label className="persona-spending__choice">
      <input type="checkbox" checked={selected(grant)} disabled={busy} onChange={() => state.toggle(grant)} />{label}
    </label>
    : <span>{label}</span>;
  return (
    <section className="persona-spending" aria-label="Spending">
      <strong>Spending</strong>
      <div>
        {choice("daily_spend", "Set a daily limit for this project")}
        {editable && selected("daily_spend") && <label className="persona-spending__amount">
          Daily limit (USD)
          <input inputMode="decimal" value={state.daily} disabled={busy} onChange={(event) => state.setDaily(event.target.value)} />
        </label>}
        <div>Current limit · {usd(spending.currentDailyUsd)}{spending.currentDailyUsd > 0 ? " per day" : " · No spending allowed"}</div>
        {approved?.dailyUsd !== undefined && <div>Approved limit · {usd(approved.dailyUsd)} per day</div>}
        {editable && effective !== undefined && narrower.map((limit) => <div key={limit.source}>
          {sources[limit.source]} allows {usd(limit.usd)} · {usd(effective)} per day applies
        </div>)}
        <div>All approved models on this project share the limit. It resets at 00:00 UTC.</div>
        {held("daily_spend")}
      </div>
      <div>
        {decision?.enabled
          ? <span>{callHolds.length ? "Decision calls are approved but held" : "Decision calls are allowed"}</span>
          : choice("decision_calls", "Allow decision calls")}
        {decision && <div>{providers[decision.provider]} · <code>{decision.model}</code> · Account <code>{decision.account}</code></div>}
        {decision?.replaces && <div>
          Allowed now · <code>{decision.replaces.model}</code> · Up to {usd(decision.replaces.maxUsd)} each.
          Changing the decision model ends this approval.
        </div>}
        {editable && selected("decision_calls") && decision?.bound === "operator" && <label className="persona-spending__amount">
          Most one call can cost (USD)
          <input inputMode="decimal" value={state.perCall} disabled={busy} onChange={(event) => state.setPerCall(event.target.value)} />
        </label>}
        {decision?.maxUsd !== undefined && <div>Per-call maximum · {usd(decision.maxUsd)}</div>}
        {approved?.decisionMaxUsd !== undefined && <div>Approved per-call maximum · {usd(approved.decisionMaxUsd)}</div>}
        {decision?.bound === "operator" && <div>
          Jev doesn’t report what a call costs, so each call counts at your maximum. If a call costs more, the daily limit can be exceeded.
        </div>}
        {decision && <div>A call that would pass the daily limit is held before it’s sent. No other provider is used instead.</div>}
        {decision && <div>Decision calls also assess risk for merges you’ve already approved. They don’t allow new merges.</div>}
        {held("decision_calls", decision?.enabled ? "Held" : undefined)}
        {decision?.enabled && <div>To change the maximum, turn decision calls off in Factory setup, then approve a new proposal.</div>}
      </div>
      <div>
        {offered.includes("coding_turns") && <>
          {choice("coding_turns", "Confirm coding costs for the reviewed models and accounts")}
          {editable && selected("coding_turns") && <label className="persona-spending__amount">
            Most one turn can cost, including retries and fallback (USD)
            <input inputMode="decimal" value={state.perTurn} disabled={busy} onChange={(event) => state.setPerTurn(event.target.value)} />
          </label>}
          <div>Confirm the Jev maximum above too. Use zero for coding only if there is no marginal cost.</div>
        </>}
        {approved?.turnMaxUsd !== undefined && <div>Approved per turn · {usd(approved.turnMaxUsd)}</div>}
        <div>Coding turns · {editable && selected("coding_turns")
          ? "Approval confirms these costs. A running turn isn’t stopped at that amount."
          : confirmed === true && typeof maximum === "number"
          ? "Costs confirmed. They share this limit, up to " + usd(maximum) + " counted per turn. A running turn isn’t stopped at that amount."
          : confirmed === false || maximum === null
          ? "Costs not confirmed. They stay held."
          : "The owner couldn’t verify coding costs."}</div>
        <div>Up to {ceilings.threadsPerProjectDay} threads per day, each with {ceilings.turnsPerThreadDay} turns
          and {ceilings.decisionsPerThreadDay} decision calls.</div>
        <div>Limits set in your provider account aren’t visible here and may stop calls sooner.</div>
      </div>
    </section>
  );
}
