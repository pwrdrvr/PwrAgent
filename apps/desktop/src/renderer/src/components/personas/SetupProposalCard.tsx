import { useEffect, useState } from "react";
import type { TaskThread } from "@pwragent/shared/assigned-agents";
import type { FactorySetupGrant, SetupProposal, SetupProposalDecision } from "@pwragent/shared/setup-proposal";
import { useSetupProposals } from "./useSetupProposals";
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
    if (pending && !expired && !busy) decide?.({ id, version, action: "deny" });
  }
  return (
    <article className="persona-card" aria-label="Setup proposal" onKeyDown={(event) => {
      if (!decide || !pending || !(event.metaKey || event.ctrlKey)
        || !["Enter", "Backspace"].includes(event.key)) return;
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) {
        if (event.key === "Enter") approve();
        else deny();
      }
    }}>
      <header className="persona-row"><strong>Setup proposal · v{version}</strong>
        <span role="status">{labels[status]}</span>
      </header>
      <div>{agent ? agent.name : "Create Agent"} · {plan.instanceId} · {plan.projectKey}</div>
      {plan.repositoryKey && <div>Repository · {plan.repositoryKey}</div>}
      <div>Expires {new Date(expiresAt).toLocaleString()} · Merge observation only</div>
      <div>Grants · {plan.requiredGrants.join(", ")}</div>
      {plan.changes.map((change, i) => (
        <div key={i}><code>{change.setting} · {valueText(change.before)} → {valueText(change.after)}</code> ({change.grant})</div>
      ))}
      {plan.prerequisites.map(({ grant, reason }, i) => <div key={i}>Blocked · {grant} · {reason}</div>)}
      {proposal.reason && <div>{proposal.reason}</div>}
      {outcome && <section aria-label="Actual settings">
        <strong>Actual settings</strong>
        {outcome.readback.map(({ setting, value }, i) => <div key={i}><code>{setting} · {valueText(value)}</code></div>)}
        {outcome.remaining.map(({ grant, reason }, i) => <div key={i}>{grant} · {reason}</div>)}
      </section>}
      {error && <div role="alert">{error}</div>}
      {decide && <div className="persona-row">
        {(pending || status === "stale") && status !== "expired" && <>
          <button className="button button--primary" disabled={!canApprove} onClick={approve}
            aria-keyshortcuts="Meta+Enter Control+Enter">Approve</button>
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
          <button className="button button--secondary" disabled={busy || !pending} onClick={deny}
            aria-keyshortcuts="Meta+Backspace Control+Backspace">Deny</button>
        </>}
        {["expired", "stale", "blocked", "partial"].includes(status) &&
          <button className="button button--secondary" disabled={busy}
            onClick={() => decide({ id, version, action: "refresh" })}>Refresh</button>}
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

export function SetupAttentionMirror() {
  return <SetupList />;
}

export function ThreadSetup({ origin }: { origin: TaskThread }) {
  return <SetupList origin={origin} />;
}

export function ApprovalsPanel(props: PanelProps) {
  return <SetupList {...props} />;
}
