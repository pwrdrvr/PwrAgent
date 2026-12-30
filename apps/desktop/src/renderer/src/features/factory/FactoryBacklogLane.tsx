import { isDreamingBuilderKey } from "../thread-todos/dreaming-builder";
import { useState } from "react";
import {
  threadTodoBlockingItems,
  threadTodoSteps,
  type ThreadTodo,
} from "@pwragent/shared/contracts/thread-todos";
import { Select, type SelectOption } from "../../components/Select";
import { formatRelativeTime } from "../navigation/thread-time";
import {
  formatBacklogContinueAfterStatus,
  todoOwnerKey,
  type BacklogStartHostOption,
} from "./factory-federation-todos";
import { threadTodoUrl } from "./prepare-for-merge";

export interface FactoryBacklogLaneProps {
  cards: readonly ThreadTodo[];
  peerLabels?: ReadonlyMap<string, string>;
  disconnectedInstanceIds?: ReadonlySet<string>;
  startHostOptions: readonly BacklogStartHostOption[];
  localInstanceId?: string;
  localMachineLabel?: string;
  busyId?: string;
  canStart: boolean;
  canDismiss: boolean;
  onStartNow: (card: ThreadTodo, targetHostKey: string) => void;
  onPromoteToBrief?: (card: ThreadTodo) => void;
  onDismiss: (card: ThreadTodo) => void;
  onOpenThread: (ref: string) => void;
}

function hostOptionsForCard(
  card: ThreadTodo,
  startHostOptions: readonly BacklogStartHostOption[],
  localInstanceId: string | undefined,
  localMachineLabel: string | undefined,
  peerLabels: ReadonlyMap<string, string> | undefined,
  stale: boolean,
): SelectOption<string>[] {
  const ownerKey = todoOwnerKey(card);
  const options: SelectOption<string>[] = [];
  const seen = new Set<string>();

  for (const option of startHostOptions) {
    // Starting a remote owner's card back onto this machine requires our local
    // Federation instance id so the owner can route the cross-instance start.
    if (option.key === "local" && ownerKey !== "local" && !localInstanceId) continue;
    if (seen.has(option.key)) continue;
    seen.add(option.key);
    options.push({ value: option.key, label: option.label });
  }

  if (ownerKey === "local" && !seen.has("local")) {
    seen.add("local");
    options.unshift({ value: "local", label: localMachineLabel ?? "This machine" });
  } else if (ownerKey !== "local" && !stale && !seen.has(ownerKey)) {
    seen.add(ownerKey);
    options.push({ value: ownerKey, label: peerLabels?.get(ownerKey) ?? ownerKey });
  }

  return options;
}

export function FactoryBacklogLane(props: FactoryBacklogLaneProps) {
  const {
    busyId,
    canDismiss,
    canStart,
    cards,
    disconnectedInstanceIds,
    localInstanceId,
    localMachineLabel,
    onDismiss,
    onOpenThread,
    onPromoteToBrief,
    onStartNow,
    peerLabels,
    startHostOptions,
  } = props;
  const [selectedHostByCardId, setSelectedHostByCardId] = useState<Record<string, string>>({});

  if (cards.length === 0) return null;

  return (
    <section className="factory-decision-group" aria-label="Project backlog">
      <div className="factory-decision-group__header">
        <h2>Project backlog (from to-dos)</h2>
        <span className="factory-card-pill" data-tone="info">{cards.length}</span>
      </div>
      <ul className="factory-decision-cards">
        {cards.map((card) => {
          const threadUrl = threadTodoUrl(card);
          const builder = isDreamingBuilderKey(card.key);
          const ownerKey = todoOwnerKey(card);
          const remoteInstanceId = card.federationTarget?.scope === "remote"
            ? card.federationTarget.instanceId
            : undefined;
          const hostLabel = remoteInstanceId
            ? (peerLabels?.get(remoteInstanceId) ?? remoteInstanceId)
            : (localMachineLabel ?? "This machine");
          const stale = Boolean(remoteInstanceId && disconnectedInstanceIds?.has(remoteInstanceId));
          const continueStatus = formatBacklogContinueAfterStatus(card);
          const blockers = threadTodoBlockingItems(card);
          const steps = threadTodoSteps(card);
          const isBusy = busyId === card.id;
          const hostOptions = hostOptionsForCard(
            card,
            startHostOptions,
            localInstanceId,
            localMachineLabel,
            peerLabels,
            stale,
          );
          const defaultHost = hostOptions.some((option) => option.value === ownerKey)
            ? ownerKey
            : (hostOptions[0]?.value ?? ownerKey);
          const pickedHost = selectedHostByCardId[card.id];
          const targetHostKey = pickedHost && hostOptions.some((option) => option.value === pickedHost)
            ? pickedHost
            : defaultHost;

          return (
            <li
              key={card.id}
              className="factory-decision-card"
              data-kind="backlog"
              data-stale={stale ? "true" : undefined}
            >
              <div className="factory-decision-card__head">
                <span className="factory-card-pill" data-tone={continueStatus.gated ? "warning" : "info"}>
                  {continueStatus.label}
                </span>
                <span className="factory-card-pill" data-tone={stale ? "warning" : "neutral"}>
                  {stale ? `Stale · ${hostLabel} offline` : hostLabel}
                </span>
                <strong className="factory-decision-card__title">{card.title}</strong>
                {card.updatedAt ? (
                  <time className="factory-context" dateTime={new Date(card.updatedAt).toISOString()}>
                    {formatRelativeTime(card.updatedAt)}
                  </time>
                ) : null}
              </div>
              {card.threadTitle ? (
                <p className="factory-context factory-backlog-origin">
                  Raised in {card.threadTitle}
                </p>
              ) : null}
              {card.detail ? <p className="factory-decision-card__detail">{card.detail}</p> : null}
              {steps.length > 0 ? (
                <ul className="factory-decision-card__steps factory-decision-card__steps--plan" aria-label="Plan checklist">
                  {steps.slice(0, 5).map((step) => (
                    <li key={step.id} data-checked={step.checked ? "true" : undefined}>
                      {step.checked ? "✓ " : "○ "}{step.text}
                    </li>
                  ))}
                  {steps.length > 5 ? (
                    <li className="factory-context">+{steps.length - 5} more steps</li>
                  ) : null}
                </ul>
              ) : null}
              {blockers.length > 0 ? (
                <p className="factory-warning">
                  {blockers.length} open {blockers.length === 1 ? "prerequisite" : "prerequisites"} — resolve in thread before starting.
                </p>
              ) : null}
              {stale ? (
                <p className="factory-context">
                  {hostLabel} is disconnected. Reconnect to start or dismiss this to-do on its owning host.
                </p>
              ) : null}
              {card.error ? <p className="factory-warning" role="alert">{card.error}</p> : null}
              <div className="factory-decision-card__actions">
                {builder && <span className="factory-context">Review in Dreaming on the owner</span>}
                {!builder && canStart && hostOptions.length > 0 ? (
                  <label className="factory-backlog-host-pick">
                    <span className="factory-context">Start on</span>
                    <Select
                      value={targetHostKey}
                      options={hostOptions}
                      disabled={Boolean(busyId) || stale || blockers.length > 0}
                      aria-label={`Start host for ${card.title}`}
                      onChange={(value) => {
                        setSelectedHostByCardId((prev) => ({ ...prev, [card.id]: value }));
                      }}
                    />
                  </label>
                ) : null}
                {!builder && canStart ? (
                  <button
                    type="button"
                    className="button button--primary"
                    disabled={Boolean(busyId) || stale || blockers.length > 0 || hostOptions.length === 0}
                    onClick={() => onStartNow(card, targetHostKey)}
                  >
                    {isBusy ? "Starting…" : "Start now"}
                  </button>
                ) : null}
                {!builder && onPromoteToBrief ? (
                  <button
                    type="button"
                    className="button button--secondary"
                    disabled={Boolean(busyId)}
                    onClick={() => onPromoteToBrief(card)}
                  >
                    Promote to project brief
                  </button>
                ) : null}
                {threadUrl ? (
                  <button
                    type="button"
                    className="button button--secondary"
                    onClick={() => onOpenThread(threadUrl)}
                  >
                    Open thread
                  </button>
                ) : null}
                {canDismiss ? (
                  <button
                    type="button"
                    className="button button--secondary"
                    disabled={Boolean(busyId) || stale}
                    onClick={() => onDismiss(card)}
                  >
                    Dismiss
                  </button>
                ) : null}
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
