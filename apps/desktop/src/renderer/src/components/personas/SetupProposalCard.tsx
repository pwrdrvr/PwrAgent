import { useState } from "react";
import type { TaskThread } from "@pwragent/shared/assigned-agents";
import type { FactorySetupGrant, SetupProposal, SetupProposalDecision } from "@pwragent/shared/setup-proposal";
import { SELF_APPROVAL_WARNING, useSetupProposals } from "../../lib/useSetupProposals";
import { PendingSpinner } from "../PendingSpinner";
import { PersonaWarning } from "./PersonaLabels";
import { SetupSpendingSection, useSetupSpending } from "./SetupSpendingSection";
import "./personas.css";

export type PanelProps = {
  onOpenThread: (
    backend: TaskThread["backend"],
    threadId: string,
    turnId?: string,
    focusDelegations?: boolean,
  ) => void;
};

const labels = {
  pending: "Pending", applying: "Applying…", applied: "Applied", partial: "Partial",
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
  const expired = expiresAt <= Date.now();
  const status = expired && (proposal.status === "pending" || proposal.status === "blocked")
    ? "expired" : proposal.status;
  const unconfirmedAgent = !agent && proposal.bootstrapUncertain;
  const pending = status === "pending" || status === "blocked";
  const projectPath = plan.projectKey.replace(/^directory:/, "");
  const projectName = projectPath.split(/[\\/]/).filter(Boolean).at(-1) ?? projectPath;
  const scope = [projectPath, plan.instanceLabel || plan.instanceId, id].join("\n");
  const blocked = new Map<FactorySetupGrant, Set<string>>();
  for (const { grant, reason } of plan.prerequisites) {
    const reasons = blocked.get(grant) ?? new Set<string>();
    blocked.set(grant, reasons.add(reason));
  }
  const grants = plan.requiredGrants.filter((grant) => !blocked.has(grant) && !excluded.includes(grant));
  const fullyBlocked = status === "blocked" && !plan.requiredGrants.some((grant) => !blocked.has(grant));
  const spending = useSetupSpending(plan, grants);
  const canApprove = pending && !expired && !busy && !spending.error
    && (grants.length > 0 || spending.selected.length > 0 || !plan.requiredGrants.length);
  function approve() {
    if (canApprove && Date.now() < expiresAt) decide?.({
      id, version, action: "approve", grants: [...grants, ...spending.selected],
      ...(spending.approval ? { spending: spending.approval } : {}),
    });
  }
  function deny() {
    if ((pending || status === "stale" || status === "failed") && !busy) decide?.({ id, version, action: "deny", ...(pending && reason.trim() ? { reason: reason.trim() } : {}) });
  }
  const readback = outcome?.readback ?? [];
  const actual = status === "applied" || status === "partial" || readback.length > 0;
  const approved = new Set(proposal.approvedGrants);
  const remaining = outcome?.remaining ?? [];
  const gapsOnly = status === "partial" && remaining.length > 0
    && remaining.every((entry) => !approved.has(entry.grant));
  const displayStatus = gapsOnly ? "applied" : status;
  const changes = new Map(plan.changes.map((change) => [change.setting, change]));
  const failures = new Map<FactorySetupGrant, Set<string>>();
  const omissions = new Set<string>();
  const settingsByGrant = new Map<FactorySetupGrant, string[]>();
  for (const { grant, setting } of plan.changes) {
    const names = settingsByGrant.get(grant) ?? [];
    names.push(setting);
    settingsByGrant.set(grant, names);
  }
  function omit(grant: FactorySetupGrant, reason: string) {
    const names = settingsByGrant.get(grant);
    omissions.add(names ? names.join(", ") + " · " + reason : reason);
  }
  for (const entry of plan.prerequisites) {
    if (actual || !settingsByGrant.has(entry.grant)) omit(entry.grant, entry.reason);
  }
  for (const { grant, reason } of remaining) {
    if (status === "failed") continue;
    if (status === "partial" && approved.has(grant) && settingsByGrant.has(grant)) {
      const reasons = failures.get(grant) ?? new Set<string>();
      failures.set(grant, reasons.add(reason));
    } else {
      omit(grant, reason);
    }
  }
  const failureMessage = proposal.reason || remaining.map(item => item.reason).join(" ") || "Unable to verify setup.";
  const observed = new Map(readback.map(({ setting, value }) => [setting, value]));
  // Keep a failed setting visible even if the owner could not read its value.
  const settings = actual ? new Set(observed.keys()) : new Set(changes.keys());
  for (const change of plan.changes) {
    if (failures.has(change.grant)) settings.add(change.setting);
  }
  const raises = plan.changes.filter((item) => grants.includes(item.grant)
    && (item.grant === "open_ready_pr" || item.grant === "repair_push" || item.grant === "semi_auto"));
  return (
    <article className="transcript-request persona-card" aria-label="Setup proposal"
      data-kind="setup-proposal" data-status={displayStatus}>
      <header className="persona-row">
        <strong>Setup proposal · Configure PwrAgent on this machine</strong>
        {version > 1 && <span className="chip">v{version}</span>}
        <span className="persona-row" role="status">{status === "applying" && <PendingSpinner pairing="paired" />}
          {labels[displayStatus]}
        </span>
      </header>
      <footer className="persona-actions">
        {status === "failed" && <PersonaWarning>Couldn’t apply: {failureMessage}</PersonaWarning>}
        {proposal.selfApprovalRefused && pending && <PersonaWarning>{SELF_APPROVAL_WARNING}</PersonaWarning>}
        {pending && spending.error && <div role="status">{spending.error}</div>}
        {decide && <div className="persona-row">
          {(status === "stale" || status === "expired" || fullyBlocked) &&
            <button className="button button--primary" disabled={busy}
              onClick={() => decide({ id, version, action: "refresh" })}>Refresh proposal</button>}
          {status === "stale" && <button className="button button--secondary" disabled={busy} onClick={deny}>Deny</button>}
          {pending && <>
            {(!fullyBlocked || spending.selected.length > 0) && <button className="button button--primary" disabled={!canApprove} onClick={approve}>Approve</button>}
            {status === "blocked" && !fullyBlocked &&
              <button className="button button--secondary" disabled={busy}
                onClick={() => decide({ id, version, action: "refresh" })}>Refresh proposal</button>}
            <button className="button button--secondary" aria-expanded={expanded} aria-pressed={expanded}
              onClick={() => setExpanded(!expanded)}>Review each</button>
            <button className="button button--secondary" disabled={busy} onClick={deny}>Deny</button>
            <input aria-label="Reason for denial" maxLength={512} placeholder="Reason (optional)"
              value={reason} onChange={(event) => setReason(event.target.value)} />
          </>}
          {status === "partial" &&
            <button className="button button--primary" disabled={busy}
              onClick={() => decide({ id, version, action: "refresh" })}>Propose remaining changes</button>}
          {status === "failed" && <>
            <button className="button button--primary" disabled={busy}
              onClick={() => decide({ id, version, action: "retry" })}>Retry</button>
            <button className="button button--secondary" disabled={busy} onClick={deny}>Deny</button>
          </>}
        </div>}
      </footer>
      <div className="persona-body">
        {status === "denied" && <div>
          {[proposal.reason, !proposal.dismissedFrom && !readback.length && "No changes made."].filter(Boolean).join(" · ")}
        </div>}
        {status === "stale" && <div>Settings changed since this was proposed.</div>}
        {proposal.deliveryFailed
          ? <PersonaWarning>Couldn’t post this result to the origin thread.</PersonaWarning>
          : proposal.deliveryUncertain && (
            <PersonaWarning>This result may not have reached the origin thread. It wasn’t sent again, to avoid a duplicate.</PersonaWarning>
          )}
        {unconfirmedAgent && (
          <PersonaWarning>
            A Setup Agent may have been created but wasn’t confirmed. No second one was started.
            {status === "failed" && " Check your threads before you retry."}
          </PersonaWarning>
        )}
        <div>Who applies it · {agent ? agent.name + " · Existing Agent"
          : unconfirmedAgent ? "New Setup Agent (not confirmed)"
          : status === "failed" || proposal.dismissedFrom || status === "applying" ? "New Setup Agent"
          : status === "denied" || status === "expired" ? "New Setup Agent (not created)"
            : "New Setup Agent (created if you approve)"}</div>
        <div className="persona-row">
          <span className="tooltip-target" data-tooltip={scope} data-tooltip-format="identifier">{projectName}</span>
          {plan.repositoryKey && <span className="persona-repository">{plan.repositoryKey}</span>}
        </div>
        {pending && <div>Approve to apply these changes once. Expires {new Date(expiresAt).toLocaleString(undefined, {
          dateStyle: "short", timeStyle: "short",
        })}</div>}
        <section aria-label={actual ? "Actual settings" : "Changes"}>
          <strong>Changes</strong>
          <div className="persona-diff persona-head"><span>Setting</span><span>{actual ? "Was" : "Now"}</span>
            <span>{actual ? "Effective now" : "Proposed"}</span></div>
          {Array.from(settings, (setting) => {
            const change = changes.get(setting);
            const grant = change?.grant;
            const blocker = !actual && grant && blocked.get(grant);
            const failure = grant && failures.get(grant);
            return <div key={setting} className="persona-diff" data-blocked={Boolean(blocker)}>
              <label>
                {expanded && grant && decide && pending && !expired && <input type="checkbox"
                  aria-label={setting} checked={grants.includes(grant)} disabled={busy || blocked.has(grant)}
                  onChange={() => setExcluded((prev) => prev.includes(grant)
                    ? prev.filter((item) => item !== grant) : [...prev, grant])} />}
                <code>{setting}</code>
                {blocker && Array.from(blocker, (reason) => <span key={reason}>Blocked · {reason}</span>)}
              </label>
              <code data-column={actual ? "Was" : "Now"}>{change ? valueText(change.before) : "—"}</code>
              <code data-column={actual ? "Effective now" : "Proposed"}>{actual ? observed.has(setting) ? valueText(observed.get(setting)) : "—" : valueText(change?.after)}
                {failure && Array.from(failure, (message) => <span key={message}>Not applied · {message}</span>)}
              </code>
            </div>;
          })}
          {plan.info?.map(({ setting, value }, i) => <div className="persona-fact" key={i}>{setting} · {value}</div>)}
        </section>
        {raises.length > 0 && pending && <div><strong>You’re raising</strong>
          {raises.map(({ setting, after, grant }) => <div key={setting}>
            {grant === "open_ready_pr" && "Single ready PR · "}<code>{setting} → {valueText(after)}</code>
          </div>)}
        </div>}
        <SetupSpendingSection plan={plan} state={spending} editable={Boolean(decide) && pending && !expired} busy={busy} approved={proposal.approvedSpending} />
        <strong>Not included</strong>
        <div>Unlinked branches aren’t picked up. Only branches a thread worked on.</div>
        {Array.from(omissions, (message) => <div key={message}>{message}</div>)}
        {status !== "denied" && status !== "stale" && status !== "failed" && proposal.reason && <div>{proposal.reason}</div>}
        {error && <div role="alert">{error}</div>}
        {onOpenThread && <button className="button button--secondary"
          onClick={() => onOpenThread(origin.backend, origin.threadId)}>Open thread</button>}
      </div>
    </article>
  );
}

function SetupList({ origin, onOpenThread }: { origin?: TaskThread } & Partial<PanelProps>) {
  const { store, state, operator } = useSetupProposals();
  if (!state || !store) return onOpenThread ? <p>Approvals unavailable</p> : null;
  const rows = origin ? state.proposals?.filter((item) =>
    item.origin.backend === origin.backend && item.origin.threadId === origin.threadId)
    .sort((a, b) => b.createdAt - a.createdAt) : state.proposals;
  if (!onOpenThread && !rows?.length) return null;
  return (
    <section className={onOpenThread ? "persona-panel" : "persona-inline"}
      aria-label={onOpenThread ? "Approvals" : "Thread setup"}>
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
