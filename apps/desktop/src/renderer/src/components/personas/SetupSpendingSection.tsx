import { useId, useLayoutEffect, useRef, useState } from "react";
import {
  codingTurnCoverage, effectiveDailyUsd, formatSpendUsd as usd, offeredSetupGrants, setupSpendingIssues,
  type FactorySetupGrant, type FactorySetupPlan, type FactorySpendingApproval, type FactorySpendingGrant,
} from "@pwragent/shared/setup-proposal";

const providers = { jev: "Jev", openai: "OpenAI" };
const sources = { repository: "Repository policy", machine: "This machine", fleet: "Fleet share", default: "PwrAgent’s default" };

/** Blank and malformed text stay invalid instead of becoming zero. */
function amount(text: string) {
  return /^(?:\d+\.?\d*|\.\d+)$/.test(text.trim()) ? Number(text) : Number.NaN;
}

/** Top to bottom on the card. Changes come first, so any other grant sorts ahead of these. */
const spendingOrder: readonly FactorySetupGrant[] = ["daily_spend", "decision_calls", "coding_turns"];

/** Spending choices start off. The operator selects each one and enters its amount. */
export function useSetupSpending(plan: FactorySetupPlan, grants: readonly FactorySetupGrant[]) {
  const [selected, setSelected] = useState<FactorySpendingGrant[]>([]);
  const [daily, setDaily] = useState(() => plan.spending ? String(plan.spending.offeredDailyUsd) : "");
  const [perCall, setPerCall] = useState(() => plan.preferences?.decisionMaxUsd?.toString() ?? "");
  const [perTurn, setPerTurn] = useState(() => plan.preferences?.turnMaxUsd?.toString() ?? "");
  const [codingUnlimited, setCodingUnlimited] = useState(
    () => plan.preferences?.codingBudgetMode === "unlimited" && plan.spending?.codingTurns.unlimitedEligible === true,
  );
  const decision = plan.spending?.decision;
  const unlimitedSelected = selected.includes("coding_turns") && codingUnlimited
    && plan.spending?.codingTurns.unlimitedEligible === true;
  const spending: FactorySpendingApproval = {
    ...(selected.includes("coding_turns")
      ? unlimitedSelected
        ? { codingBudgetMode: "unlimited" as const }
        : {
          turnMaxUsd: amount(perTurn),
          ...(plan.spending?.codingTurns.budgetMode === "unlimited" ? { codingBudgetMode: "capped" as const } : {}),
        }
      : {}),
    ...(selected.includes("daily_spend") ? { dailyUsd: amount(daily) } : {}),
    ...(selected.includes("decision_calls") && decision?.bound === "operator" ? { decisionMaxUsd: amount(perCall) } : {}),
  };
  const typed: Partial<Record<FactorySetupGrant, string>> = {
    daily_spend: daily, decision_calls: perCall,
    ...(unlimitedSelected ? {} : { coding_turns: perTurn }),
  };
  const issues = setupSpendingIssues(plan, [...grants, ...selected], spending).map((issue) => {
    const text = issue.grant && selected.some((grant) => grant === issue.grant) ? typed[issue.grant]?.trim() : undefined;
    return text && Number.isNaN(amount(text))
      ? { ...issue, message: `“${text}” isn’t an amount. Use only digits and a decimal point, like 0.35.` } : issue;
  });
  const order = (grant?: FactorySetupGrant) => grant ? spendingOrder.indexOf(grant) : -1;
  return {
    selected, daily, setDaily, perCall, setPerCall, perTurn, setPerTurn,
    codingUnlimited, setCodingUnlimited,
    toggle: (grant: FactorySpendingGrant) => setSelected((prev) => prev.includes(grant)
      ? prev.filter((item) => item !== grant) : [...prev, grant]),
    approval: selected.length ? spending : undefined,
    coverage: codingTurnCoverage(plan, [...grants, ...selected], spending),
    issues: issues.sort((a, b) => order(a.grant) - order(b.grant)),
  };
}

function keepInView(field: HTMLElement | null) {
  field?.scrollIntoView?.({ block: "nearest" });
}

/** Reads the typed amount back in dollars, so 35 entered for 35 cents shows as $35.00. The text itself never changes. */
function SpendingAmount({ grant, label, value, unit, busy, problem, caution, covers, noteId, onChange }: {
  grant: FactorySpendingGrant; label: string; value: string; unit?: string; busy: boolean;
  problem?: string; caution?: string; covers?: string; noteId: string; onChange: (value: string) => void;
}) {
  const field = useRef<HTMLDivElement>(null);
  const mounted = useRef(false);
  // Selecting a choice adds its amount below, and a message can wrap. Neither may end up behind the buttons.
  // A message that another amount causes doesn't move the operator away from the one they are typing.
  useLayoutEffect(() => {
    if (!mounted.current || field.current?.contains(document.activeElement)) keepInView(field.current);
    mounted.current = true;
  }, [problem, caution]);
  return <div ref={field} className="persona-spending__field" onFocus={() => keepInView(field.current)}>
    <label className="persona-spending__amount">
      {label}
      <input inputMode="decimal" data-setup-control={grant} value={value} disabled={busy}
        aria-invalid={problem ? true : undefined} aria-describedby={noteId}
        onChange={(event) => onChange(event.target.value)} />
    </label>
    <div id={noteId} className={problem ? "persona-spending__problem"
      : caution ? "persona-spending__needed" : "persona-spending__readback"}>
      {problem ?? caution ?? (unit && `Up to ${usd(amount(value))} per ${unit}${covers ?? ""}`)}
    </div>
  </div>;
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
  const noteId = useId();
  if (!spending) return null;
  const { decision, codingTurns, requestCeilings: ceilings } = spending;
  const confirmed = observed ? observed.get("costsConfirmed") : codingTurns.confirmed;
  const maximum = observed
    ? observed.get(observed.has("effectiveTurnMaxUsd") ? "effectiveTurnMaxUsd" : "turnMaxUsd")
    : codingTurns.maxUsd;
  const unlimitedDisabled = observed
    ? observed.get("codingDollarLimitDisabled") === true
    : codingTurns.budgetMode === "unlimited" && codingTurns.confirmed;
  const offered = offeredSetupGrants(plan);
  const selected = (grant: FactorySpendingGrant) => state.selected.includes(grant);
  const entered = selected("daily_spend") ? amount(state.daily) : spending.currentDailyUsd;
  const effective = Number.isFinite(entered) ? effectiveDailyUsd(spending, entered) : undefined;
  const narrower = spending.limits.filter((limit) => limit.usd < entered);
  const callHolds = spending.holds.filter((hold) => hold.grant === "decision_calls");
  const held = (grant: FactorySpendingGrant, label = "Unavailable") => spending.holds.filter((hold) => hold.grant === grant)
    .map(({ reason }) => <div key={reason}>{label} · {reason}</div>);
  const problem = (grant: FactorySpendingGrant) => editable
    ? state.issues.find((issue) => issue.grant === grant)?.message : undefined;
  const choice = (grant: FactorySpendingGrant, label: string) => editable && offered.includes(grant)
    ? <label className="persona-spending__choice">
      <input type="checkbox" data-setup-control={grant} checked={selected(grant)} disabled={busy}
        aria-describedby={!selected(grant) && problem(grant) ? noteId + grant : undefined}
        onChange={() => state.toggle(grant)} />{label}
    </label>
    : <span>{label}</span>;
  // An entered amount carries its own problem, beside the input.
  const needed = (grant: FactorySpendingGrant, entered = selected(grant)) => !entered && problem(grant)
    && <div id={noteId + grant} className="persona-spending__needed">{problem(grant)}</div>;
  return (
    <section className="persona-spending" aria-label="Spending">
      <strong>Spending</strong>
      <div>
        {choice("daily_spend", "Set a daily limit for this project")}
        {needed("daily_spend")}
        {editable && selected("daily_spend") && <SpendingAmount grant="daily_spend" label="Daily limit (USD)"
          value={state.daily} unit={narrower.length ? undefined : "day"} busy={busy} problem={problem("daily_spend")}
          noteId={noteId + "daily_spend"} onChange={state.setDaily} />}
        {editable && effective !== undefined && narrower.map((limit) => <div key={limit.source}>
          {sources[limit.source]} allows {usd(limit.usd)} · {usd(effective)} per day applies
        </div>)}
        <div>Current limit · {usd(spending.currentDailyUsd)}{spending.currentDailyUsd > 0 ? " per day" : " · No spending allowed"}</div>
        {approved?.dailyUsd !== undefined && <div>Approved limit · {usd(approved.dailyUsd)} per day</div>}
        <div>All approved models on this project share the limit. It resets at 00:00 UTC.</div>
        {held("daily_spend")}
      </div>
      <div>
        {decision?.enabled
          ? <span>{callHolds.length ? "Decision calls are approved but held" : "Decision calls are allowed"}</span>
          : choice("decision_calls", "Allow decision calls")}
        {editable && selected("decision_calls") && decision?.bound === "operator" && <SpendingAmount grant="decision_calls"
          label="Most one call can cost (USD)" value={state.perCall} unit="decision call" busy={busy}
          problem={problem("decision_calls")} noteId={noteId + "decision_calls"} onChange={state.setPerCall} />}
        {needed("decision_calls", selected("decision_calls") && decision?.bound === "operator")}
        {decision && <div>{providers[decision.provider]} · <code>{decision.model}</code> · Account <code>{decision.account}</code></div>}
        {decision?.replaces && <div>
          Allowed now · <code>{decision.replaces.model}</code> · Up to {usd(decision.replaces.maxUsd)} each.
          Changing the decision model ends this approval.
        </div>}
        {decision?.maxUsd !== undefined && <div>Per-call maximum · {usd(decision.maxUsd)}</div>}
        {approved?.decisionMaxUsd !== undefined && <div>Approved per-call maximum · {usd(approved.decisionMaxUsd)}</div>}
        {decision?.bound === "operator" && <div>
          Each call reserves your maximum before dispatch. When TypeSafe returns validated token usage for a priced Jev version, PwrAgent settles the reservation to the estimated cost; otherwise the full maximum stays reserved. If a call costs more, the daily limit can be exceeded.
        </div>}
        {decision && <div>A call that would pass the daily limit is held before it’s sent. No other provider is used instead.</div>}
        {decision && <div>Decision calls also assess risk for merges you’ve already approved. They don’t allow new merges.</div>}
        {held("decision_calls", decision?.enabled ? "Held" : undefined)}
        {decision?.enabled && <div>To change the maximum, turn decision calls off in Factory setup, then approve a new proposal.</div>}
      </div>
      <div>
        {offered.includes("coding_turns") && <>
          {choice("coding_turns", "Confirm coding costs for the reviewed models and accounts")}
          {needed("coding_turns")}
          {editable && selected("coding_turns") && codingTurns.unlimitedEligible && (
            <label className="persona-spending__choice">
              <input type="checkbox" data-setup-control="coding_turns_unlimited" checked={state.codingUnlimited} disabled={busy}
                onChange={(event) => state.setCodingUnlimited(event.target.checked)} />
              Disable Factory dollar budget for eligible subscription coding turns
            </label>
          )}
          {editable && selected("coding_turns") && !codingTurns.unlimitedEligible && codingTurns.unlimitedHoldReason && (
            <div>Subscription unlimited coding unavailable · {codingTurns.unlimitedHoldReason}</div>
          )}
          {editable && selected("coding_turns") && state.codingUnlimited && codingTurns.unlimitedEligible ? (
            <>
              <div>Covers verified subscription coding turns (investigation, review, repair, eligible fallback) with no invented per-turn dollar maximum.</div>
              {codingTurns.subscriptionPlans && codingTurns.subscriptionPlans.length > 0 && (
                <div>Covered plans · {codingTurns.subscriptionPlans.join(" · ")}</div>
              )}
              {codingTurns.disclosures?.map((note) => <div key={note}>{note}</div>)}
              <div>Metered calls (Jev, OpenAI Decisions) still use the daily dollar limit above. Changing models or accounts clears this confirmation.</div>
            </>
          ) : editable && selected("coding_turns") && (
            <>
              <SpendingAmount grant="coding_turns"
                label="Most one turn can cost, including retries and fallback (USD)" value={state.perTurn} unit="coding turn"
                busy={busy} problem={problem("coding_turns")} caution={state.coverage?.short}
                covers={state.coverage && ` · Covers ${state.coverage.turns} turns a day`} noteId={noteId + "coding_turns"} onChange={state.setPerTurn} />
              <div>Confirm the Jev maximum above too. Use zero for coding only if there is no marginal cost.</div>
            </>
          )}
        </>}
        {approved?.codingBudgetMode === "unlimited" && <div>Approved coding turns · Subscription unlimited (Factory coding dollar limit disabled)</div>}
        {approved?.turnMaxUsd !== undefined && <div>Approved per turn · {usd(approved.turnMaxUsd)}</div>}
        <div>Coding turns · {editable && selected("coding_turns")
          ? state.codingUnlimited && codingTurns.unlimitedEligible
            ? "Approval disables the Factory dollar cap for these verified subscription coding turns. Non-dollar ceilings and provider limits still apply."
            : "Approval confirms these costs. A running turn isn’t stopped at that amount."
          : unlimitedDisabled
          ? "Factory dollar limit disabled for eligible subscription coding turns. Metered decision calls remain under the daily limit; non-dollar ceilings and provider limits still apply."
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
