import { useEffect, useState } from "react";
import type { TaskThread } from "@pwragent/shared/assigned-agents";
import type { FactorySetupGrant, SetupProposal, SetupProposalDecision } from "@pwragent/shared/setup-proposal";
import { useSetupProposals } from "../../lib/useSetupProposals";
import "./personas.css";

export type PanelProps = {
  onOpenThread: (backend: TaskThread["backend"], threadId: string) => void;
};

const labels = {
  pending: "Pending", applying: "Applying", applied: "Applied", partial: "Partial",
  denied: "Denied", stale: "Stale", expired: "Expired", failed: "Failed", blocked: "Missing prerequisite",
};

function valueText(value: unknown) {
  return value === undefined ? "Unset" : JSON.stringify(value);
}

export function SetupProposalCard({ proposal, busy, error, decide, onOpenThread }: {
  proposal: SetupProposal;
  busy: boolean;
  error?: string;
  decide?: (input: SetupProposalDecision) => void;
} & Partial<PanelProps>) {
  const { plan, origin, agent, id, version, expiresAt, outcome } = proposal;
  const [reason, setReason] = useState("");
  const [expanded, setExpanded] = useState(false);
  const [excluded, setExcluded] = useState<FactorySetupGrant[]>([]);
  const [expired, setExpired] = useState(() => expiresAt <= Date.now());
  const pending = proposal.status === "pending" || proposal.status === "blocked";
  useEffect(() => {
    if (!pending || expired) return;
    let timer: ReturnType<typeof setTimeout>;
    function tick() {
      const remaining = expiresAt - Date.now();
      if (remaining <= 0) setExpired(true);
      else timer = setTimeout(tick, Math.min(remaining, 2_147_483_647));
    }
    tick();
    return () => clearTimeout(timer);
  }, [pending, expired, expiresAt]);
  const status = pending && expired ? "expired" : proposal.status;
  const blocked = new Set(plan.prerequisites.map((entry) => entry.grant));
  const grants = plan.requiredGrants.filter((grant) => !blocked.has(grant) && !excluded.includes(grant));
  const canApprove = pending && !expired && !busy && grants.length > 0;
  function approve() {
    if (canApprove && Date.now() < expiresAt) decide?.({ id, version, action: "approve", grants });
  }
  function deny() {
    if (pending && !expired && !busy) decide?.({ id, version, action: "deny", ...(reason.trim() ? { reason: reason.trim() } : {}) });
  }
  const readback = outcome?.readback ?? [];
  const applied = status === "applied" && readback.length > 0;
  const before = new Map(plan.changes.map((change) => [change.setting, change.before]));
  const rows = applied ? readback.map(({ setting, value }) => ({
    setting, before: before.get(setting), after: value,
  })) : plan.changes;
  const raises = plan.changes.filter((item) =>
    item.grant === "open_ready_pr" || item.grant === "repair_push" || item.grant === "semi_auto");
  return (
    <article className="transcript-request persona-card" aria-label="Setup proposal"
      data-kind="setup-proposal" data-status={status}>
      <header className="persona-row">
        <strong>Setup proposal · Configure PwrAgnt on this machine</strong>
        {version > 1 && <span className="chip">v{version}</span>}
        <span role="status">{status === "applying" && <span className="pending-spinner" />}
          {applied ? "Applied · read back" : labels[status]}
        </span>
      </header>
      <div>Who applies it · {agent ? agent.name + " · Existing Agent" : "New Setup Agent (created if you approve)"}</div>
      <div>{plan.instanceId} · {plan.projectKey} {plan.repositoryKey && "· " + plan.repositoryKey}</div>
      {pending && <div>Approve to apply these changes once. Expires {new Date(expiresAt).toLocaleString()}</div>}
      <div>Grants · <code>{plan.requiredGrants.join(", ")}</code></div>
      <section aria-label={applied ? "Actual settings" : "Changes"}>
        <strong>{applied ? "Actual settings" : "Changes"}</strong>
        <div className="persona-diff persona-head"><span>Setting</span><span>{applied ? "Was" : "Now"}</span>
          <span>{applied ? "Effective now" : "Proposed"}</span></div>
        {rows.map(({ setting, before: previous, after }, i) => <div key={i} className="persona-diff">
          <code>{setting}</code><code>{applied && !before.has(setting) ? "—" : valueText(previous)}</code>
          <code>{valueText(after)}</code>
        </div>)}
        {plan.info?.map(({ setting, value }, i) => <div key={i}>{setting} · {value}</div>)}
      </section>
      {raises.length > 0 && pending && <div><strong>You’re raising</strong>
        {raises.map(({ setting, after, grant }) => <div key={setting}>
          {grant === "open_ready_pr" && "Single ready PR · "}<code>{setting} → {valueText(after)}</code>
        </div>)}
      </div>}
      <strong>Not included</strong>
      <div>Unlinked branches aren’t picked up. Only branches a thread worked on.</div>
      {plan.prerequisites.map(({ grant, reason }, i) => <div key={i}>{grant} · {reason}</div>)}
      <div>Merge · Observation only</div>
      {status === "denied" && <div>No changes made</div>}
      {proposal.reason && <div>{proposal.reason}</div>}
      {outcome && !applied && readback.length > 0 && <section aria-label="Actual settings">
        <strong>Actual settings</strong>
        {readback.map(({ setting, value }) => <div key={setting}><code>{setting} · {valueText(value)}</code></div>)}
      </section>}
      {outcome?.remaining.map(({ grant, reason }, i) => <div key={i}>{grant} · {reason}</div>)}
      {error && <div role="alert">{error}</div>}
      {decide && <div className="persona-row">
        {(pending || status === "stale") && status !== "expired" && <>
          <button className="button button--primary" disabled={!canApprove} onClick={approve}>Approve</button>
          <button className="button button--secondary" aria-expanded={expanded}
            onClick={() => setExpanded(!expanded)}>Review each</button>
          {expanded && <div className="persona-grants">
            {plan.requiredGrants.map((grant) => (
              <label key={grant}><input type="checkbox" checked={grants.includes(grant)}
                disabled={busy || blocked.has(grant) || !pending}
                onChange={() => setExcluded((prev) => prev.includes(grant)
                  ? prev.filter((item) => item !== grant) : [...prev, grant])} />{grant}</label>
            ))}
          </div>}
          <button className="button button--secondary" disabled={busy || !pending} onClick={deny}>Deny</button>
          {pending && <input aria-label="Reason for denial" placeholder="Reason for denial (optional)"
            value={reason} onChange={(event) => setReason(event.target.value)} />}
        </>}
        {["expired", "stale", "blocked", "partial"].includes(status) &&
          <button className="button button--secondary" disabled={busy}
            onClick={() => decide({ id, version, action: "refresh" })}>{status === "partial"
              ? "Propose remaining changes" : "Refresh proposal"}</button>}
        {status === "failed" && <button className="button button--secondary" disabled={busy}
          onClick={() => decide({ id, version, action: "retry" })}>Retry</button>}
      </div>}
      {onOpenThread && <button className="button button--secondary"
        onClick={() => onOpenThread(origin.backend, origin.threadId)}>Open thread</button>}
    </article>
  );
}

function SetupList({ origin, onOpenThread }: { origin?: TaskThread } & Partial<PanelProps>) {
  const { store, state, operator } = useSetupProposals();
  if (!state || !store) return onOpenThread ? <p>Approvals unavailable</p> : null;
  const rows = state.proposals?.filter((item) => origin
    ? item.origin.backend === origin.backend && item.origin.threadId === origin.threadId
    : onOpenThread || !["denied", "applied"].includes(item.status));
  if (!onOpenThread && !rows?.length) return null;
  return (
    <section className={onOpenThread ? "persona-panel" : "persona-inline"}
      aria-label={onOpenThread ? "Approvals" : origin ? "Thread setup" : "Attention setup"}>
      {state.error ? <div role="alert">{state.error}
        <button className="button button--secondary" onClick={store.refresh}>Reload</button>
      </div> : !rows ? "Loading approvals…" : !rows.length ? "No proposals" : null}
      {rows?.map((proposal) => (
        <SetupProposalCard key={JSON.stringify([proposal.id, proposal.version])} proposal={proposal}
          onOpenThread={onOpenThread} busy={state.busy.has(proposal.id) || Boolean(state.error)}
          error={state.errors.get(proposal.id)} decide={operator ? store.decide : undefined} />
      ))}
    </section>
  );
}

export function ThreadSetup({ origin }: { origin: TaskThread }) {
  return <SetupList origin={origin} />;
}

export function ApprovalsPanel(props: PanelProps) {
  return <SetupList {...props} />;
}
