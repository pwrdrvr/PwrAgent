import { type FocusEvent, memo, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { TaskThread } from "@pwragent/shared/assigned-agents";
import type { FederationRemoteTarget } from "@pwragent/shared/contracts/federation";
import {
  type FactorySetupGrant, missingSetupInputs, offeredSetupGrants, replaceableSetupWorker, setupNeedsInput, setupNextStep,
  setupProposalOwnerLabel, type SetupProposal, type SetupProposalDecisionInput,
} from "@pwragent/shared/setup-proposal";
import { ChevronRightIcon, CloseIcon } from "../../icons";
import { SELF_APPROVAL_WARNING, setupProposalStoreKey, useSetupProposals } from "../../lib/useSetupProposals";
import { PendingSpinner } from "../PendingSpinner";
import { PersonaWarning } from "./PersonaLabels";
import { type OpenSetupSettings, SetupInputs, useSetupRemedies } from "./SetupRemedies";
import { DISMISS_TOOLTIP } from "./dismissed-receipts";
import {
  setupKeptSummary, setupOperatorReason, setupProjectName, setupReceiptKey, setupSettled, threadSetupRows, useDismissedSetupReceipts,
} from "./setup-receipts";
import {
  computeSetupTiming, formatSetupLocalDeadline, formatSetupRemainingTime, setupRefreshCapExplanation,
} from "./setup-timing";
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

export const setupStatusLabels = {
  pending: "Pending", applying: "Applying…", applied: "Applied", partial: "Partial",
  denied: "Denied", stale: "Stale", expired: "Expired", failed: "Failed", blocked: "Missing prerequisite",
  closed: "Closed", needs_input: "Needs input",
};

/** An earlier approval stands, so a refusal covers only what was left. */
export function setupStatusLabel(status: keyof typeof setupStatusLabels, kept?: SetupProposal["applied"]) {
  return status === "denied" && kept ? "Rest denied" : setupStatusLabels[status];
}

const optInLabels: Partial<Record<FactorySetupGrant, string>> = {
  auto_merge_low: "Merge low-risk PRs automatically",
};

const issueLinks: Partial<Record<FactorySetupGrant, string>> = {
  daily_spend: "Go to daily limit", decision_calls: "Go to decision calls", coding_turns: "Go to coding costs",
};

function valueText(value: unknown) {
  return value === undefined ? "Unset" : JSON.stringify(value);
}

/** A summary written in words, such as the model plan. It wraps, because a clipped one can't be read by keyboard. */
function isProse(value: unknown) {
  return typeof value === "string" && value.includes(" ") || undefined;
}

/** Viewer-local presentation. None of it reaches the owner. */
type Receipt = { expanded: boolean; onToggle: () => void; onDismiss?: () => void };

export function SetupProposalCard({ proposal, busy, error, decide, receipt, observedAt, onOpenSettings, onOpenThread, onOpenAgent }: {
  proposal: SetupProposal;
  busy: boolean;
  error?: string;
  decide?: (input: SetupProposalDecisionInput) => void | Promise<void>;
  receipt?: Receipt;
  observedAt?: number;
  onOpenSettings?: OpenSetupSettings;
  onOpenAgent?: (agent: TaskThread) => void;
} & Partial<PanelProps>) {
  const { plan, origin, agent, id, version, outcome, federationTarget } = proposal;
  const [reason, setReason] = useState("");
  const [expanded, setExpanded] = useState(false);
  const [excluded, setExcluded] = useState<FactorySetupGrant[]>([]);
  const [optedIn, setOptedIn] = useState<FactorySetupGrant[]>([]);
  const [checked, setChecked] = useState(false);
  // A new object for each request, so asking twice for the same control focuses it again.
  const [target, setTarget] = useState<{ grant?: FactorySetupGrant }>();
  const body = useRef<HTMLDivElement>(null);
  const cardId = useId();
  useLayoutEffect(() => {
    if (!target) return;
    const { grant } = target;
    const find = (selector: string) => body.current?.querySelector<HTMLInputElement>(selector + ":enabled");
    const control = grant ? `input[data-setup-control="${grant}"]` : ".persona-diff input";
    // The amount, once its choice is on. Focus also scrolls it to the middle of the card.
    (find(control + ":not([type=checkbox])") ?? find(control))?.focus();
  }, [target]);
  const [clockTick, setClockTick] = useState(0);
  const viewerNow = Date.now();
  const timing = computeSetupTiming(proposal, viewerNow, observedAt);
  const expired = timing.expired;
  const status = expired && (proposal.status === "pending" || proposal.status === "blocked")
    ? "expired" : proposal.status;
  const unconfirmedAgent = !agent && proposal.bootstrapUncertain;
  const pending = status === "pending" || status === "blocked";
  const remote = federationTarget !== undefined;
  const ownerName = setupProposalOwnerLabel(proposal);
  const projectPath = plan.projectKey.replace(/^directory:/, "");
  const projectName = setupProjectName(proposal);
  const scope = [projectPath, ownerName, id].join("\n");
  const localDeadline = formatSetupLocalDeadline(timing.localDeadlineMs);
  const remainingText = formatSetupRemainingTime(timing.remainingMs);
  const refreshNote = setupRefreshCapExplanation(plan);
  const blocked = new Map<FactorySetupGrant, Set<string>>();
  for (const { grant, reason } of plan.prerequisites) {
    const reasons = blocked.get(grant) ?? new Set<string>();
    blocked.set(grant, reasons.add(reason));
  }
  const grants = plan.requiredGrants.filter((grant) => !blocked.has(grant) && !excluded.includes(grant));
  const needsInput = pending && setupNeedsInput(plan);
  useEffect(() => {
    if (!pending || needsInput || expired) return;
    const stepMs = timing.remainingMs <= 65_000 ? 5_000 : 15_000;
    const timer = setTimeout(() => setClockTick((value) => value + 1), Math.min(stepMs, Math.max(1_000, timing.remainingMs)));
    return () => clearTimeout(timer);
  }, [clockTick, expired, needsInput, pending, timing.remainingMs]);
  // Spending has its own section, because the operator also enters its amounts.
  const optIns = pending ? (plan.optIns ?? []).filter(({ grant }) => optInLabels[grant]) : [];
  const requested = [...grants, ...optIns.map(({ grant }) => grant).filter((grant) => optedIn.includes(grant))];
  const spending = useSetupSpending(plan, requested);
  const approvals = [...requested, ...spending.selected];
  const reviewable = plan.changes.filter(({ grant }) => plan.requiredGrants.includes(grant) && !blocked.has(grant));
  const included = reviewable.filter(({ grant }) => grants.includes(grant));
  const issue = !pending || !decide ? undefined : spending.issues[0]
    ?? (!approvals.length && excluded.length > 0 ? { grant: excluded[0], message: "Select at least one change to approve." } : undefined)
    // Approval stays available. The operator may want a limit that spreads one branch over several days.
    ?? (spending.coverage?.short ? { grant: "coding_turns" as const, message: spending.coverage.short } : undefined);
  const issueControl = issue?.grant && (offeredSetupGrants(plan).includes(issue.grant)
    || reviewable.some(({ grant }) => grant === issue.grant)) ? issue.grant : undefined;
  function reveal(grant?: FactorySetupGrant) {
    if (!grant || reviewable.some((change) => change.grant === grant)) setExpanded(true);
    setTarget({ grant });
  }
  const canApprove = pending && !expired && !busy && !spending.issues.length
    && (approvals.length > 0 || !plan.requiredGrants.length && !needsInput);
  const targetField = federationTarget ? { federationTarget } : {};
  function approve() {
    if (canApprove && !computeSetupTiming(proposal, Date.now(), observedAt).expired) void decide?.({
      id, version, action: "approve", grants: approvals,
      ...(spending.approval ? { spending: spending.approval } : {}),
      ...targetField,
    });
  }
  function deny() {
    if ((pending || status === "stale" || status === "failed" || status === "partial") && !busy) {
      void decide?.({
        id, version, action: "deny",
        ...(pending && reason.trim() ? { reason: reason.trim() } : {}),
        ...targetField,
      });
    }
  }
  async function refresh() {
    if (busy) return;
    setChecked(false);
    // A changed request arrives as another version, which replaces this card.
    await decide?.({ id, version, action: "refresh", ...targetField });
    setChecked(true);
  }
  const readback = outcome?.readback ?? [];
  const actual = status === "applied" || status === "partial" || readback.length > 0;
  const approved = new Set(proposal.approvedGrants);
  const remaining = outcome?.remaining ?? [];
  const gapsOnly = status === "partial" && remaining.length > 0
    && remaining.every((entry) => !approved.has(entry.grant));
  const resolving = needsInput || status === "partial" && setupNextStep({ ...proposal, status }) === "resolve_blockers";
  const displayStatus = proposal.closedAt !== undefined ? "closed" : needsInput ? "needs_input"
    : gapsOnly ? "applied" : status;
  const inputs = needsInput || status === "blocked" ? missingSetupInputs(plan)
    : resolving ? remaining : [];
  const { remedies, dialog } = useSetupRemedies({
    proposal, blockers: decide && !remote ? inputs : [], onOpenSettings: remote ? undefined : onOpenSettings, onSaved: () => void refresh(),
  });
  const kept = proposal.applied;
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
  const collapsed = receipt !== undefined && !receipt.expanded;
  const operatorReason = setupOperatorReason(proposal);
  const summary = [
    status === "denied" && operatorReason,
    status === "denied" && !proposal.dismissedFrom && !readback.length && !kept && "No changes made.",
    status === "expired" && `Expired ${localDeadline}.`,
    status === "expired" && !proposal.approvedGrants.length && !kept && "Nothing was applied.",
    status === "stale" && "Settings changed since this was proposed.",
    (status === "applied" || status === "partial") && "Approved changes are in effect.",
    status === "partial" && remaining.length > 0 && "Some settings weren’t applied.",
    setupKeptSummary(proposal),
  ].filter(Boolean).join(" · ");
  const failure = status === "failed" && <PersonaWarning>Couldn’t apply: {failureMessage}</PersonaWarning>;
  const warnings = <>
    {proposal.deliveryFailed
      ? <PersonaWarning>Couldn’t post this result to the origin thread.</PersonaWarning>
      : proposal.deliveryUncertain && (
        <PersonaWarning>
          This result may not have reached the origin thread.{!collapsed && " It wasn’t sent again, to avoid a duplicate."}
        </PersonaWarning>
      )}
    {unconfirmedAgent && (
      <PersonaWarning>
        A Setup Agent may have been created but wasn’t confirmed. No second one was started.
        {status === "failed" && " Check your threads before you retry."}
      </PersonaWarning>
    )}
  </>;
  const replacedAgent = !agent && proposal.worker && replaceableSetupWorker(proposal.worker) ? proposal.worker : undefined;
  const raises = plan.changes.filter((item) => grants.includes(item.grant)
    && (item.grant === "open_ready_pr" || item.grant === "repair_push" || item.grant === "semi_auto"));
  return (
    <article className="transcript-request persona-card" aria-label="Setup proposal"
      data-kind="setup-proposal" data-status={displayStatus} data-collapsed={collapsed || undefined} tabIndex={-1}>
      <header className="persona-row">
        <strong>{collapsed
          ? (remote ? `Setup · ${projectName} · ${ownerName}` : "Setup · " + projectName)
          : (remote
              ? `Setup proposal · Configure PwrAgent on ${ownerName}`
              : "Setup proposal · Configure PwrAgent on this machine")}</strong>
        {version > 1 && !collapsed && <span className="chip">v{version}</span>}
        <span className="persona-row" role="status">{status === "applying" && <PendingSpinner pairing="paired" />}
          {setupStatusLabel(displayStatus, kept)}
        </span>
        {receipt && <button type="button" className="button button--ghost" data-setup-toggle aria-expanded={receipt.expanded}
          onClick={receipt.onToggle}>Details</button>}
        {receipt?.onDismiss && <button type="button" className="button button--ghost persona-icon-button tooltip-target"
          data-tooltip={DISMISS_TOOLTIP} aria-label="Dismiss setup proposal" onClick={receipt.onDismiss}><CloseIcon size={14} /></button>}
      </header>
      {collapsed ? <div className="persona-receipt">
        {summary && <div>{summary}</div>}
        {failure}
        {warnings}
        {error && <div role="alert">{error}</div>}
      </div> : <>
      <footer className="persona-actions">
        {failure}
        {error && <div role="alert">{error}</div>}
        {proposal.selfApprovalRefused && pending && <PersonaWarning>{SELF_APPROVAL_WARNING}</PersonaWarning>}
        {issue && <div className="persona-warning-row persona-issue">
          <span id={cardId + "issue"} role="status">{issue.message}</span>
          {issueControl && <button type="button" className="button button--secondary" disabled={busy}
            onClick={() => reveal(issueControl)}>{issueLinks[issueControl] ?? "Go to changes"}</button>}
        </div>}
        {decide && <div className="persona-row">
          {(status === "stale" || status === "expired") &&
            <button className="button button--primary" disabled={busy}
              onClick={() => void refresh()}>Refresh proposal</button>}
          {status === "stale" && <button className="button button--secondary" disabled={busy} onClick={deny}>Deny</button>}
          {pending && (!needsInput || approvals.length > 0) && <button className="button button--primary" disabled={!canApprove}
            aria-describedby={issue ? cardId + "issue" : undefined} onClick={approve}>Approve</button>}
          {pending && !needsInput && <>
            {(status === "blocked" || replacedAgent) &&
              <button className="button button--secondary" disabled={busy}
                onClick={() => void refresh()}>{replacedAgent ? "Check again" : "Refresh proposal"}</button>}
            {reviewable.length > 0 && <button className="button button--secondary persona-review" aria-expanded={expanded}
              aria-controls={cardId + "changes"} onClick={() => expanded ? setExpanded(false) : reveal()}>
              <ChevronRightIcon className="persona-task-chevron" size={12} />Review each</button>}
            <button className="button button--secondary" disabled={busy} onClick={deny}>Deny</button>
            <input aria-label="Reason for denial" maxLength={512} placeholder="Reason (optional)"
              value={reason} onChange={(event) => setReason(event.target.value)} />
          </>}
          {resolving && remedies.map((entry, i) => (
            <button key={entry.remedy} disabled={busy} onClick={entry.open}
              className={"button " + (i || approvals.length ? "button--secondary" : "button--primary")}>{entry.label}</button>
          ))}
          {(resolving || status === "partial") &&
            <button className={"button " + (resolving && (remedies.length || approvals.length) ? "button--secondary" : "button--primary")}
              disabled={busy} onClick={() => void refresh()}>
              {status === "partial" && !resolving ? "Propose remaining changes" : "Check again"}</button>}
          {status === "denied" && proposal.closedAt !== undefined &&
            <button className="button button--secondary" disabled={busy} onClick={() => void refresh()}>Check again</button>}
          {(needsInput || status === "partial" && proposal.closedAt === undefined) &&
            <button className="button button--secondary" disabled={busy} onClick={deny}>Close</button>}
          {status === "failed" && <>
            <button className="button button--primary" disabled={busy}
              onClick={() => void decide({ id, version, action: "retry", ...targetField })}>Retry</button>
            <button className="button button--secondary" disabled={busy} onClick={deny}>Deny</button>
          </>}
        </div>}
        <div aria-live="polite" className="persona-checked">
          {checked && !busy && !error && (resolving || pending && replacedAgent) && "Nothing has changed since the last check."}
        </div>
      </footer>
      <div className="persona-body" ref={body}>
        {status === "denied" && <div>
          {[operatorReason, setupKeptSummary(proposal) ?? (!proposal.dismissedFrom && !readback.length && "No changes made.")]
            .filter(Boolean).join(" · ")}
        </div>}
        {status === "stale" && <div>Settings changed since this was proposed.</div>}
        {warnings}
        {pending && replacedAgent && <PersonaWarning>{replacedAgent.message}</PersonaWarning>}
        {inputs.length > 0 && <SetupInputs blockers={inputs} />}
        {remote && inputs.length > 0 && <div>Update missing settings on {ownerName}, then choose Check again.</div>}
        <div>Who applies it · {agent ? agent.name + " · Existing Agent"
          : unconfirmedAgent ? "New Setup Agent (not confirmed)"
          : status === "failed" && proposal.worker ? "Setup Agent (can’t be used)"
          : status === "failed" || proposal.dismissedFrom || status === "applying" ? "New Setup Agent"
          : status === "denied" || status === "expired" || needsInput ? "New Setup Agent (not created)"
            : replacedAgent ? "New Setup Agent (replaces the current one if you approve)"
              : "New Setup Agent (created if you approve)"}</div>
        {receipt && agent && onOpenAgent && <div className="persona-row">
          <button type="button" className="button button--secondary" onClick={() => onOpenAgent(agent)}>Open {agent.name}</button>
        </div>}
        <div className="persona-row">
          <span className="tooltip-target" data-tooltip={scope} data-tooltip-format="identifier">{projectName}</span>
          {ownerName && <span className="chip">Owner · {ownerName}</span>}
          {plan.repositoryKey && <span className="persona-repository">{plan.repositoryKey}</span>}
        </div>
        {!resolving && status === "blocked" && remedies.length > 0 && <div className="persona-row">
          {remedies.map((entry) => <button key={entry.remedy} className="button button--secondary" disabled={busy}
            onClick={entry.open}>{entry.label}</button>)}
        </div>}
        {kept && <section aria-label="Already applied">
          <strong>Already applied in v{kept.version}</strong>
          {kept.readback.filter(({ setting }) => !changes.has(setting)).map(({ setting, value }) =>
            <div className="persona-fact" key={setting}><code>{setting}</code> · <code>{valueText(value)}</code></div>)}
        </section>}
        {pending && !needsInput && <div>
          Approve to apply these changes once. Local deadline: {localDeadline} ({remainingText}).
          {" "}Next: approve or deny before the deadline.
          {timing.clockSkewDetected && ` Adjusted for clock difference with ${ownerName}.`}
        </div>}
        {pending && !needsInput && version > 1 && <div>
          Refreshed v{version} for review. {refreshNote}
        </div>}
        {status === "expired" && <div>
          Expired at {localDeadline} ({timing.windowMinutes}-minute review window ended; not dismissed or denied).
          {" "}{!proposal.approvedGrants.length && !kept ? "Nothing was applied." : "Nothing new was applied."}
          {" "}Next: choose Refresh proposal to create a fresh version for review. {refreshNote}
        </div>}
        <section id={cardId + "changes"} aria-label={actual ? "Actual settings" : "Changes"}>
          <strong>Changes</strong>
          {pending && decide && (expanded || excluded.length > 0) && <div className="persona-muted">
            {included.length} of {reviewable.length} selected{expanded && ". Clear any change you don’t want to approve."}
          </div>}
          <div className="persona-diff persona-head"><span>Setting</span><span>{actual ? "Was" : "Now"}</span>
            <span>{actual ? "Effective now" : "Proposed"}</span></div>
          {Array.from(settings, (setting) => {
            const change = changes.get(setting);
            const grant = change?.grant;
            const blocker = !actual && grant && blocked.get(grant);
            const failure = grant && failures.get(grant);
            const left = !actual && pending && grant && excluded.includes(grant);
            return <div key={setting} className="persona-diff" data-blocked={Boolean(blocker || left)}>
              <label>
                {expanded && grant && decide && pending && !expired && <input type="checkbox"
                  data-setup-control={grant} aria-label={setting} checked={grants.includes(grant)} disabled={busy || blocked.has(grant)}
                  onChange={() => setExcluded((prev) => prev.includes(grant)
                    ? prev.filter((item) => item !== grant) : [...prev, grant])} />}
                <code>{setting}</code>
                {left && <span>Not selected</span>}
                {blocker && !needsInput && Array.from(blocker, (reason) => <span key={reason}>Blocked · {reason}</span>)}
              </label>
              <code data-column={actual ? "Was" : "Now"} data-prose={isProse(change?.before)}>{change ? valueText(change.before) : "—"}</code>
              <code data-column={actual ? "Effective now" : "Proposed"}
                data-prose={isProse(actual ? observed.get(setting) : change?.after)}>{actual ? observed.has(setting) ? valueText(observed.get(setting)) : "—" : valueText(change?.after)}
                {failure && Array.from(failure, (message) => <span key={message}>Not applied · {message}</span>)}
              </code>
            </div>;
          })}
          {plan.info?.map(({ setting, value }, i) => <div className="persona-fact" key={i}>{setting} · {value}</div>)}
        </section>
        {optIns.length > 0 && <section aria-label="Separate choices">
          <strong>Separate choices</strong>
          {optIns.map(({ grant, setting, before, after }) => <label key={grant + setting} className="persona-opt-in">
            <input type="checkbox" checked={optedIn.includes(grant)} disabled={busy || !decide}
              onChange={() => setOptedIn((prev) => prev.includes(grant)
                ? prev.filter((item) => item !== grant) : [...prev, grant])} />
            <span>{optInLabels[grant]}<br />
              <code>{setting}: {valueText(before)} → {valueText(after)}</code></span>
          </label>)}
        </section>}
        {raises.length > 0 && pending && <div><strong>You’re raising</strong>
          {raises.map(({ setting, after, grant }) => <div key={setting}>
            {grant === "open_ready_pr" && "Single ready PR · "}<code>{setting} → {valueText(after)}</code>
          </div>)}
        </div>}
        <SetupSpendingSection plan={plan} state={spending} editable={Boolean(decide) && pending && !expired}
          busy={busy} approved={proposal.approvedSpending} observed={actual ? observed : undefined} />
        <strong>Not included</strong>
        <div>Unlinked branches aren’t picked up. Only branches a thread worked on.</div>
        {Array.from(omissions, (message) => <div key={message}>{message}</div>)}
        {status !== "denied" && status !== "stale" && status !== "failed" && proposal.reason && <div>{proposal.reason}</div>}
        {onOpenThread && <button className="button button--secondary"
          onClick={() => onOpenThread(origin.backend, origin.threadId)}>Open thread</button>}
      </div>
      </>}
      {dialog}
    </article>
  );
}

type ThreadProps = {
  ownerTarget?: FederationRemoteTarget;
  onOpenSettings?: OpenSetupSettings; onFocusComposer?: () => void; onOpenAgent?: (agent: TaskThread) => void;
};

function SetupList({ origin, ownerTarget, onOpenThread, onOpenSettings, onOpenAgent, onFocusComposer }: {
  origin?: TaskThread;
} & Partial<PanelProps> & ThreadProps) {
  const { store, state, operator } = useSetupProposals();
  const { dismissed, dismiss } = useDismissedSetupReceipts();
  const [toggled, setToggled] = useState<ReadonlySet<string>>(new Set());
  const list = useRef<HTMLElement>(null);
  // The proposal whose control last had focus, while the operator is still there.
  const focused = useRef<{ id: string; element: HTMLElement } | undefined>(undefined);
  useLayoutEffect(() => {
    const last = focused.current;
    if (!last || document.activeElement !== document.body || state?.busy.has(last.id)) return;
    // Deciding, dismissing or replacing a card removes the control that had focus.
    if (last.element.isConnected && !last.element.matches(":disabled")) {
      last.element.focus();
      return;
    }
    const cards = Array.from(list.current?.querySelectorAll<HTMLElement>("[data-setup-id]") ?? []);
    const card = cards.find((entry) => entry.dataset.setupId === last.id) ?? cards[0];
    const target = card?.querySelector<HTMLElement>("[data-setup-toggle]") ?? card?.querySelector<HTMLElement>("article");
    focused.current = undefined;
    if (target) target.focus();
    else onFocusComposer?.();
  });
  function track(id: string, event: FocusEvent<HTMLElement>) {
    // A portaled dialog bubbles here through React, but it restores its own focus.
    if (event.target instanceof HTMLElement && event.currentTarget.contains(event.target)) {
      focused.current = { id, element: event.target };
    }
  }
  function release(event: FocusEvent<HTMLElement>) {
    // Leaving on purpose moves focus or blurs a control that still works.
    if (event.relatedTarget || event.target.isConnected && !event.target.matches(":disabled") && document.hasFocus()) {
      focused.current = undefined;
    }
  }
  if (!state || !store) return onOpenThread ? <p>Approvals unavailable</p> : null;
  const rows = origin && state.proposals ? threadSetupRows(state.proposals, origin, dismissed, ownerTarget) : state.proposals;
  function receipt(proposal: SetupProposal): Receipt | undefined {
    const { status } = proposal;
    if (!origin || status === "pending" || status === "blocked" || status === "applying") return;
    const key = setupReceiptKey(proposal);
    const settled = setupSettled(proposal);
    return {
      // A settled result starts compact. One that still needs the operator starts open.
      expanded: settled === toggled.has(key),
      onToggle: () => setToggled((prev) => {
        const next = new Set(prev);
        if (!next.delete(key)) next.add(key);
        return next;
      }),
      ...(settled ? { onDismiss: () => dismiss(key) } : {}),
    };
  }
  // A failed read matters here only if this thread may have a request.
  if (!onOpenThread && !rows?.length && (rows || !state.error)) return null;
  return (
    <section ref={list} className={onOpenThread ? "persona-panel" : "persona-inline"}
      aria-label={onOpenThread ? "Approvals" : "Thread setup"}>
      {state.error ? <div role="alert">{state.error}
        <button className="button button--secondary" onClick={store.refresh}>Reload</button>
      </div> : !rows ? "Loading approvals…" : !rows.length ? "No proposals" : null}
      {rows?.map((proposal) => {
        const storeKey = setupProposalStoreKey(proposal.id, proposal.federationTarget);
        return (
          <div key={storeKey} data-setup-id={storeKey} onFocus={(event) => track(storeKey, event)} onBlur={release}>
            <SetupProposalCard key={proposal.version} proposal={proposal} observedAt={state.observedAt}
              onOpenThread={onOpenThread} onOpenSettings={onOpenSettings} onOpenAgent={onOpenAgent} receipt={receipt(proposal)}
              busy={state.busy.has(storeKey) || Boolean(state.error)}
              error={state.errors.get(storeKey)} decide={operator ? store.decide : undefined} />
          </div>
        );
      })}
    </section>
  );
}

type ThreadSetupProps = { origin: TaskThread } & ThreadProps;

// The thread view renders for every streamed update. These cards only change
// with their proposals, which arrive through the store.
export const ThreadSetup = memo(function ThreadSetup(props: ThreadSetupProps) {
  return <SetupList {...props} />;
}, (prev, next) => prev.origin.backend === next.origin.backend && prev.origin.threadId === next.origin.threadId
  && prev.ownerTarget?.instanceId === next.ownerTarget?.instanceId
  && prev.onOpenSettings === next.onOpenSettings && prev.onOpenAgent === next.onOpenAgent
  && prev.onFocusComposer === next.onFocusComposer);

export function ApprovalsPanel(props: PanelProps) {
  return <SetupList {...props} />;
}
