import { useId, useRef, useState } from "react";
import type { PrSummary } from "@pwragent/shared/contracts/navigation";
import { buildThreadUrl } from "@pwragent/shared/contracts/thread-link";
import { canonicalRepositoryKeyFromPrUrl } from "@pwragent/shared/factory-federation";
import { normalizeFactoryPrUrl } from "@pwragent/shared/factory-walkthrough";
import { Select } from "../../components/Select";
import { NewThreadIcon, ServerIcon, ThreadIcon } from "../../icons";
import { factoryCardStatus, type FactoryCardTone, type FactoryRow } from "./factory-board";
import type { factoryTaskStarter } from "./factory-start-task";
import {
  rememberFactoryHandoffs,
  type FactoryHandoffDelivery,
  type FactoryPrHandoffInput,
} from "./factory-handoffs";
import { factoryPrSummary } from "./factory-pr-summary";
import { FactoryEffectLine } from "./FactoryDispatchAction";
import { FactoryPrChip } from "./FactoryPrChip";
import {
  FACTORY_NEW_THREAD_TARGET_LABEL,
  factoryBatchDispatchCopy,
  factoryThreadTargetUrl,
  formatFactoryError,
  formatFactoryThreadTargetLabel,
  isFactoryThreadOffline,
  parseFactoryThreadTarget,
  prepareForFinalMerge,
  preparationMessage,
  type FactoryDispatchTarget,
  type FactoryThreadTarget,
  type SubmitPreparation,
} from "./prepare-for-merge";

import "./factory-preparation.css";

type Entry = { selected?: boolean; feedback?: string; error?: string; threadRef?: string; createdTarget?: FactoryThreadTarget };
type Receipt = { receipt: string; delivery: FactoryHandoffDelivery; threadRef: string; error?: string };
type BatchOutcome = {
  total: number;
  sent: number;
  started: number;
  queued: number;
  newWorktrees: number;
  attention: number;
  failedNumbers: number[];
};

export interface PreparationThreadOption {
  threadRef: string;
  label: string;
  target: FactoryThreadTarget;
  hostLabel?: string;
  offline?: boolean;
}

export interface PreparationItem {
  key: string;
  revisionKey?: string;
  projectKey?: string;
  pr: { number: number; url: string; title: string };
  /** The PR's status for its chip, when the caller has it. */
  prSummary?: PrSummary;
  target?: FactoryThreadTarget;
  threadOptions?: PreparationThreadOption[];
  hostLabel?: string;
  targetLabel?: string;
  reason?: string;
  defaultSkipReason?: string;
  status?: string;
  statusLabel?: string;
  statusTone?: FactoryCardTone;
  createThread?: boolean;
}

function defaultSkipReasonForRow(row: FactoryRow): string | undefined {
  const pr = row.pr;
  if (!pr) return undefined;
  if (pr.draft) return "Draft";
  const mq = pr.localState?.mergeQueueState;
  if (mq === "queued" || mq === "group_checks_running" || mq === "merging" || row.run?.queuedInMergeQueue) {
    return "In merge queue";
  }
  if (pr.localState?.snoozed && !pr.localState.agentRunning && row.run?.status !== "active") {
    return "Snoozed";
  }
  if (pr.localState?.agentRunning || row.run?.status === "active") {
    const remoteRunning = pr.localState?.threads.find((thread) => thread.running && thread.instanceId);
    if (remoteRunning && !pr.localState?.threads.some((thread) => thread.running && !thread.instanceId)) {
      return `Running on ${remoteRunning.instanceLabel ?? remoteRunning.instanceId}`;
    }
    return "Agent running";
  }
  return undefined;
}

export function boardPreparationItems(rows: FactoryRow[], canStart: boolean, projectKey?: string): PreparationItem[] {
  return rows.flatMap((row) => {
    const pr = row.pr;
    if (!pr || pr.lifecycle !== "open") return [];
    const threads = pr.localState?.threads ?? [];
    const parsedOptions: PreparationThreadOption[] = [];
    for (const thread of threads) {
      const parsed = parseFactoryThreadTarget(thread.threadRef);
      if (!parsed) continue;
      const offline = isFactoryThreadOffline(thread);
      const hostLabel = thread.instanceLabel ?? thread.instanceId;
      const baseName = thread.title?.trim()
        ? (thread.title.trim().length > 26 ? `${thread.title.trim().slice(0, 24)}…` : thread.title.trim())
        : (parsed.threadId.length > 18 ? `${parsed.threadId.slice(0, 16)}…` : parsed.threadId);
      const stateTag = offline
        ? "offline"
        : thread.running ? "running" : thread.settled ? "settled" : thread.snoozed ? "snoozed" : "idle";
      parsedOptions.push({
        threadRef: thread.threadRef,
        label: hostLabel ? `${baseName} · ${hostLabel} (${stateTag})` : `${baseName} (${stateTag})`,
        target: parsed,
        ...(hostLabel ? { hostLabel } : {}),
        ...(offline ? { offline: true } : {}),
      });
    }
    const onlineOptions = parsedOptions.filter((option) => !option.offline);
    const preferredThreads = onlineOptions.length > 0 ? onlineOptions : parsedOptions;
    const singleRef = row.linkedThread?.threadRef ?? (threads.length === 1 ? threads[0]?.threadRef : undefined);
    const singleThread = singleRef ? threads.find((candidate) => candidate.threadRef === singleRef) : undefined;
    const singleOffline = singleThread ? isFactoryThreadOffline(singleThread) : false;
    const singleTarget = singleOffline ? undefined : parseFactoryThreadTarget(singleRef);
    const hasPicker = !singleTarget && onlineOptions.length > 1;
    const defaultOption = preferredThreads[0];
    const target = singleTarget ?? (onlineOptions.length > 0 ? onlineOptions[0]!.target : undefined);
    // Never offer a duplicate local worktree when any local or federated peer
    // already owns an attached thread for this PR.
    const hasAnyOwnerThread = Boolean(singleRef || threads.length > 0);
    const createThread = canStart && !hasAnyOwnerThread && pr.firstParty;
    const offlineHost = !target && parsedOptions.length > 0
      ? (parsedOptions[0]!.hostLabel ?? "Remote peer")
      : undefined;
    const reason = !pr.firstParty ? "External contribution"
      : target || createThread ? undefined
        : offlineHost ? `${offlineHost} is offline`
          : threads.length > 1 ? "Choose a thread from the sidebar" : "Attach this PR to a thread to prepare it";
    const targetRef = target ? factoryThreadTargetUrl(target) : undefined;
    const targetThread = targetRef
      ? threads.find((candidate) => {
          const parsed = parseFactoryThreadTarget(candidate.threadRef);
          return parsed ? factoryThreadTargetUrl(parsed) === targetRef : candidate.threadRef === targetRef;
        })
      : undefined;
    const ownerSummary = targetThread ?? singleThread ?? threads[0];
    const targetLabel = createThread
      ? FACTORY_NEW_THREAD_TARGET_LABEL
      : ownerSummary
        ? formatFactoryThreadTargetLabel(ownerSummary)
        : `Messages its thread · ${defaultOption?.hostLabel ?? "this machine"}`;
    const hostLabel = ownerSummary
      ? (ownerSummary.instanceLabel ?? ownerSummary.instanceId)
      : defaultOption?.hostLabel;
    const cardStatus = factoryCardStatus(row);
    const prKey = normalizeFactoryPrUrl(pr.url) ?? pr.url.toLowerCase();
    return [{
      key: prKey,
      revisionKey: JSON.stringify([prKey, pr.revision?.headOid]),
      pr,
      prSummary: factoryPrSummary(pr, row.evidence),
      target,
      ...(hasPicker ? { threadOptions: onlineOptions } : {}),
      ...(hostLabel ? { hostLabel } : {}),
      targetLabel,
      reason,
      defaultSkipReason: reason ? undefined : defaultSkipReasonForRow(row),
      createThread,
      projectKey,
      status: row.reason,
      statusLabel: cardStatus.label,
      statusTone: cardStatus.tone,
    }];
  });
}

/** Where preparing this item sends it, for the batch effect line. */
function dispatchTargetOf(item: {
  createThread?: boolean;
  entry?: Entry;
  resolvedTarget?: FactoryThreadTarget;
  resolvedHostLabel?: string;
}): FactoryDispatchTarget {
  if (item.createThread && !item.entry?.createdTarget) return { kind: "new_thread" };
  const remote = item.resolvedTarget?.federationTarget?.scope === "remote";
  return { kind: "thread", ...(remote && item.resolvedHostLabel ? { hostLabel: item.resolvedHostLabel } : {}) };
}

export function FactoryPreparation(props: {
  items: PreparationItem[];
  submit: SubmitPreparation;
  preselected?: boolean;
  starter?: () => ReturnType<typeof factoryTaskStarter>;
  openThread?: (ref: string) => Promise<void>;
  onOpenDecisions?: () => void;
  onDispatched?: () => void;
}) {
  const [entries, setEntries] = useState<Record<string, Entry>>(() => props.preselected
    ? Object.fromEntries(props.items.filter((item) => !item.reason).map(({ key }) => [key, { selected: true }]))
    : {});
  const sending = useRef(false);
  const rowIdPrefix = useId();
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<{ done: number; total: number }>();
  const [outcome, setOutcome] = useState<BatchOutcome>();
  const [receipts, setReceipts] = useState<Record<string, Receipt>>({});
  const items = props.items.map((item) => {
    const entry = entries[item.key];
    const pickedOption = item.threadOptions?.find((option) => option.threadRef === entry?.threadRef) ?? item.threadOptions?.[0];
    return {
      ...item,
      resolvedTarget: pickedOption?.target ?? item.target,
      resolvedThreadRef: pickedOption?.threadRef,
      resolvedHostLabel: pickedOption?.hostLabel ?? item.hostLabel,
      entry,
      accepted: receipts[item.revisionKey ?? item.key],
    };
  });
  const eligible = items.filter((item) => !item.reason && !item.accepted);
  const recommended = eligible.filter((item) => !item.defaultSkipReason);
  const skippedDefault = eligible.filter((item) => Boolean(item.defaultSkipReason));
  const defaultBatch = recommended.length > 0 ? recommended : eligible;
  const selected = eligible.filter((item) => item.entry?.selected);
  const failedSelected = selected.filter((item) => Boolean(item.entry?.error));
  const allDefaultSelected = defaultBatch.length > 0 && defaultBatch.every((item) => Boolean(item.entry?.selected));
  const allEligibleSelected = eligible.length > 0 && selected.length === eligible.length;
  const batchCopy = factoryBatchDispatchCopy(selected.map(dispatchTargetOf));
  const batchEffectsId = useId();

  function update(key: string, patch: Entry) {
    setEntries((prev) => ({ ...prev, [key]: { ...prev[key], ...patch } }));
  }

  async function dispatch(batch = selected) {
    if (sending.current || !batch.length) return;
    sending.current = true;
    setBusy(true);
    setOutcome(undefined);
    const total = batch.length;
    let done = 0;
    setProgress({ done: 0, total });
    const summary: BatchOutcome = {
      total,
      sent: 0,
      started: 0,
      queued: 0,
      newWorktrees: 0,
      attention: 0,
      failedNumbers: [],
    };
    const pendingHandoffs: FactoryPrHandoffInput[] = [];
    try {
      // All new threads in one handoff share one read of this project's settings.
      let starter: ReturnType<typeof factoryTaskStarter> | undefined;
      await Promise.all(batch.map(async ({ key, revisionKey = key, resolvedTarget, resolvedHostLabel, pr, entry, createThread, projectKey }) => {
        const hasFeedback = Boolean(entry?.feedback?.trim());
        const retryTarget = entry?.createdTarget;
        const repositoryKey = canonicalRepositoryKeyFromPrUrl(pr.url);
        function accepted(result: Receipt, instanceId?: string, instanceLabel?: string) {
          pendingHandoffs.push({
            projectKey,
            ...(repositoryKey ? { repositoryKey } : {}),
            ...(instanceId ? { instanceId } : {}),
            ...(instanceLabel ? { instanceLabel } : {}),
            pr,
            threadRef: result.threadRef,
            meta: { delivery: result.delivery, hasFeedback },
          });
          setReceipts((prev) => ({ ...prev, [revisionKey]: result }));
          update(key, { selected: false, error: undefined, createdTarget: undefined });
          summary.sent += 1;
          if (result.delivery === "new_worktree") summary.newWorktrees += 1;
          else if (result.delivery === "attention") summary.attention += 1;
          else if (result.delivery === "started") summary.started += 1;
          else summary.queued += 1;
        }
        try {
          if (createThread && !retryTarget && props.starter) {
            starter ??= props.starter();
            const start = await starter;
            const result = await start(preparationMessage(pr.url, entry?.feedback), true);
            const threadRef = buildThreadUrl(result);
            const startupProblem = result.codexEnvironmentStartupFailure?.message
              ?? result.codexSkillProfilePersistenceFailure?.message;
            if (!startupProblem && result.turnStartFailure) {
              const target = { backend: result.backend, threadId: result.threadId };
              pendingHandoffs.push({
                projectKey,
                ...(repositoryKey ? { repositoryKey } : {}),
                pr,
                threadRef,
                meta: { delivery: "attention", hasFeedback },
              });
              summary.failedNumbers.push(pr.number);
              update(key, {
                selected: true,
                createdTarget: target,
                error: formatFactoryError(result.turnStartFailure.message, "Could not start turn in new worktree."),
              });
              return;
            }
            accepted({
              threadRef,
              error: startupProblem ? formatFactoryError(startupProblem, startupProblem) : undefined,
              delivery: startupProblem ? "attention" : "new_worktree",
              receipt: startupProblem ? "Thread needs attention" : "Started in new worktree",
            });
            return;
          }
          const target = retryTarget ?? resolvedTarget;
          if (!target) throw new Error("Choose an owning thread for this pull request.");
          const result = await prepareForFinalMerge(props.submit, target, pr.url, entry?.feedback);
          const started = result.queueStatus === "started";
          const remoteInstanceId = target.federationTarget?.scope === "remote" ? target.federationTarget.instanceId : undefined;
          const hostSuffix = remoteInstanceId && resolvedHostLabel ? ` on ${resolvedHostLabel}` : "";
          accepted({
            threadRef: factoryThreadTargetUrl(target),
            delivery: started ? "started" : "queued",
            receipt: started ? `Started in thread${hostSuffix}` : `Queued in thread${hostSuffix}`,
          }, remoteInstanceId, resolvedHostLabel);
        } catch (error) {
          summary.failedNumbers.push(pr.number);
          update(key, { error: formatFactoryError(error, "Could not send to thread.") });
        } finally {
          done += 1;
          setProgress({ done, total });
        }
      }));
      if (pendingHandoffs.length > 0) {
        await rememberFactoryHandoffs(pendingHandoffs);
      }
      summary.failedNumbers.sort((a, b) => a - b);
      setOutcome(summary);
      if (summary.sent > 0) props.onDispatched?.();
    } finally {
      sending.current = false;
      setBusy(false);
      setProgress(undefined);
    }
  }

  function describeOutcome(summary: BatchOutcome): string {
    const parts: string[] = [];
    if (summary.started > 0) parts.push(`${summary.started} started in thread`);
    if (summary.queued > 0) parts.push(`${summary.queued} queued in thread`);
    if (summary.newWorktrees > 0) parts.push(`${summary.newWorktrees} in new ${summary.newWorktrees === 1 ? "worktree" : "worktrees"}`);
    if (summary.attention > 0) parts.push(`${summary.attention} needing attention`);
    const breakdown = parts.length ? ` (${parts.join(", ")})` : "";
    if (summary.failedNumbers.length === 0) {
      return `Sent ${summary.sent} ${summary.sent === 1 ? "PR" : "PRs"}${breakdown}. Work runs in the background — check Project to-dos when you return.`;
    }
    const failedList = summary.failedNumbers.map((num) => `#${num}`).join(", ");
    return `${summary.sent} of ${summary.total} sent${breakdown} · ${summary.failedNumbers.length} failed (${failedList}). Failed items stay selected with your feedback preserved.`;
  }

  return (
    <section className="factory-preparation" aria-label="Prepare pull requests">
      <p className="factory-preparation-intro">
        Each selected pull request goes to an agent: its own thread when it has one, otherwise a new thread in a new worktree on this machine. The agent may commit and push fixes to the PR branch, runs checks and an independent review, then raises a merge to-do in Project to-dos. Nothing merges until you merge it.
      </p>
      {outcome ? (
        <div
          className="factory-preparation-summary"
          data-tone={outcome.failedNumbers.length > 0 ? "warning" : "success"}
          role={outcome.failedNumbers.length > 0 ? "alert" : "status"}
        >
          <span>{describeOutcome(outcome)}</span>
          <div className="factory-preparation-summary__actions">
            {outcome.failedNumbers.length > 0 && failedSelected.length > 0 ? (
              <button
                type="button"
                className="button button--primary"
                disabled={busy}
                onClick={() => void dispatch(failedSelected)}
              >
                Retry {failedSelected.length} failed
              </button>
            ) : null}
            {outcome.sent > 0 && props.onOpenDecisions ? (
              <button type="button" className="button button--secondary" onClick={props.onOpenDecisions}>
                View Project to-dos
              </button>
            ) : null}
          </div>
        </div>
      ) : null}
      <fieldset disabled={busy}>
        <div className="factory-preparation-controls">
          <button
            className="button button--secondary"
            type="button"
            disabled={!eligible.length}
            onClick={() => {
              setEntries((prev) => {
                const next = { ...prev };
                if (allDefaultSelected) {
                  for (const { key } of eligible) next[key] = { ...next[key], selected: false };
                } else {
                  for (const { key } of eligible) next[key] = { ...next[key], selected: false };
                  for (const { key } of defaultBatch) next[key] = { ...next[key], selected: true };
                }
                return next;
              });
            }}
          >
            {allDefaultSelected ? "Clear selection" : "Select eligible"}
          </button>
          {skippedDefault.length > 0 && recommended.length > 0 && !allEligibleSelected ? (
            <button
              className="button button--secondary"
              type="button"
              onClick={() => {
                setEntries((prev) => {
                  const next = { ...prev };
                  for (const { key } of eligible) next[key] = { ...next[key], selected: true };
                  return next;
                });
              }}
            >
              Select all {eligible.length}
            </button>
          ) : null}
          <button
            className="button button--primary"
            type="button"
            disabled={!selected.length}
            aria-describedby={batchEffectsId}
            onClick={() => void dispatch()}
          >
            {busy
              ? progress ? `Sending ${progress.done} of ${progress.total}…` : "Sending…"
              : selected.length ? batchCopy.label : "Make merge-ready"}
          </button>
          {skippedDefault.length > 0 && recommended.length > 0 ? (
            <span className="factory-context factory-preparation-hint">
              Select eligible skips {skippedDefault.length} ({[...new Set(skippedDefault.map((item) => item.defaultSkipReason))].join(", ")})
            </span>
          ) : null}
        </div>
        <FactoryEffectLine id={batchEffectsId} effects={batchCopy.effects} />
        <div className="factory-preparation-list">
          {items.map(({
            key, reason, pr, prSummary, entry, createThread, accepted, status, statusLabel, statusTone,
            threadOptions, resolvedThreadRef, resolvedHostLabel, targetLabel,
          }) => {
            const checked = Boolean(entry?.selected && !accepted);
            const hasError = Boolean(entry?.error || accepted?.error);
            return (
              <div
                key={key}
                className="factory-preparation-item"
                data-selected={checked || undefined}
                data-accepted={Boolean(accepted) || undefined}
                data-error={hasError || undefined}
                data-disabled={Boolean(reason) || undefined}
              >
                <div className="factory-preparation-row">
                  <div className="factory-preparation-pr">
                    {/* The chip sits beside the label, not in it: a click on it opens the PR and never toggles the checkbox. */}
                    <div className="factory-preparation-label">
                      <input
                        id={`${rowIdPrefix}-${key}`}
                        type="checkbox"
                        aria-label={`#${pr.number} ${pr.title}`}
                        checked={checked}
                        disabled={Boolean(reason || accepted)}
                        onChange={(event) => update(key, { selected: event.target.checked, error: undefined })}
                      />
                      <FactoryPrChip url={pr.url} number={pr.number} title={pr.title} fallback={prSummary} />
                      <label className="factory-preparation-title" htmlFor={`${rowIdPrefix}-${key}`}>{pr.title}</label>
                    </div>
                    <div className="factory-preparation-meta">
                      {statusLabel && !reason ? (
                        <span className="factory-card-pill" data-tone={statusTone ?? "neutral"}>{statusLabel}</span>
                      ) : null}
                      {status && !reason ? <span className="factory-context">{status}</span> : null}
                    </div>
                  </div>
                  <div className="factory-preparation-right">
                    {threadOptions && !accepted ? (
                      <div className="factory-preparation-thread-pick">
                        <Select
                          className="settings-input"
                          aria-label={`Thread for #${pr.number}`}
                          value={resolvedThreadRef ?? threadOptions[0]!.threadRef}
                          options={threadOptions.map((option) => ({ value: option.threadRef, label: option.label }))}
                          onChange={(value) => update(key, { threadRef: value })}
                        />
                      </div>
                    ) : createThread && !accepted ? (
                      <span className="factory-preparation-target">
                        <NewThreadIcon size={12} aria-hidden="true" />
                        {FACTORY_NEW_THREAD_TARGET_LABEL}
                      </span>
                    ) : !reason && !accepted ? (
                      <span className="factory-preparation-target">
                        {resolvedHostLabel ? <ServerIcon size={12} aria-hidden="true" /> : <ThreadIcon size={12} aria-hidden="true" />}
                        {targetLabel ?? `Messages its thread · ${resolvedHostLabel ?? "this machine"}`}
                      </span>
                    ) : null}
                    {accepted ? (
                      <span
                        className="factory-card-pill"
                        data-tone={accepted.delivery === "attention" ? "warning" : accepted.delivery === "queued" ? "info" : "success"}
                        role="status"
                      >
                        {accepted.receipt}
                      </span>
                    ) : reason ? (
                      <span className="factory-context" role="status">{reason}</span>
                    ) : null}
                    {accepted && props.openThread ? (
                      <button
                        type="button"
                        className="button button--secondary"
                        onClick={() => {
                          void props.openThread!(accepted.threadRef).catch((cause: unknown) =>
                            update(key, { error: formatFactoryError(cause, "Could not open thread.") }));
                        }}
                      >
                        Open thread
                      </button>
                    ) : null}
                  </div>
                </div>
                {checked ? (
                  <div className="factory-preparation-feedback">
                    <input
                      className="settings-input"
                      aria-label={`Feedback for #${pr.number}`}
                      placeholder={`Optional feedback for #${pr.number} (only sent to this PR)…`}
                      value={entry?.feedback ?? ""}
                      onChange={(event) => update(key, { feedback: event.target.value })}
                    />
                  </div>
                ) : null}
                {hasError ? (
                  <div className="factory-preparation-error factory-warning" role="alert">
                    {entry?.error ?? accepted?.error}
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      </fieldset>
    </section>
  );
}
