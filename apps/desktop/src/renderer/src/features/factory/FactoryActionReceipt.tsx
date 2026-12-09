import { useCallback, useEffect, useRef, useState } from "react";
import {
  appendFactoryItemAttempt,
  createRetryFactoryActionReceipt,
  FACTORY_HEALTH_THRESHOLDS_MS,
  formatFactoryAgeCompact,
  formatFailureReasonWithSafety,
  primaryActionForFailure,
  transitionFactoryActionReceipt,
  type FactoryActionReceipt as FactoryActionReceiptModel,
  type FactoryDiagnostics as FactoryDiagnosticsModel,
  type FactoryFailureCode,
  type FactoryItemAttempt,
} from "@pwragent/shared/factory-guided-setup";
import {
  CloseIcon,
  PlayIcon,
  PlugIcon,
  RefreshIcon,
  ThreadIcon,
} from "../../icons";
import { FactoryDiagnostics, FactoryStatusMark, type FactoryStatusMarkTone } from "./FactoryAuthoritySummary";
import {
  readFactoryItemAttempts,
  readSessionActionReceipts,
  writeFactoryItemAttempts,
  writeSessionActionReceipts,
  type FactoryAttemptsByItemMap,
} from "./factory-guided-setup-storage";

// ---------------------------------------------------------------------------
// useFactoryActionReceipts hook (§6.1–6.4, 0 SQLite commits)
// ---------------------------------------------------------------------------

export function useFactoryActionReceipts() {
  const [receipts, setReceipts] = useState<FactoryActionReceiptModel[]>(() => readSessionActionReceipts());
  const [attemptsByItem, setAttemptsByItem] = useState<FactoryAttemptsByItemMap>(() => readFactoryItemAttempts());
  const receiptsRef = useRef(receipts);
  receiptsRef.current = receipts;
  const retryHandlersRef = useRef(
    new Map<string, (receipt: FactoryActionReceiptModel) => Promise<void> | void>(),
  );

  const registerRetryHandler = useCallback((
    actionKey: string,
    handler: (receipt: FactoryActionReceiptModel) => Promise<void> | void,
  ) => {
    retryHandlersRef.current.set(actionKey, handler);
  }, []);

  useEffect(() => {
    writeSessionActionReceipts(receipts);
  }, [receipts]);

  useEffect(() => {
    writeFactoryItemAttempts(attemptsByItem);
  }, [attemptsByItem]);

  const recordTerminalAttempt = useCallback((receipt: FactoryActionReceiptModel) => {
    if (receipt.state !== "materialized" && receipt.state !== "failed") return;
    const itemKey = receipt.itemId ?? receipt.actionKey;
    setAttemptsByItem((prev) => {
      const existing = prev[itemKey] ?? [];
      const updated = appendFactoryItemAttempt(existing, receipt);
      return { ...prev, [itemKey]: updated };
    });
  }, []);

  const begin = useCallback((params: {
    id?: string;
    actionKey: string;
    verb: string;
    itemTitle: string;
    itemId?: string;
    at?: number;
  }): FactoryActionReceiptModel => {
    const at = params.at ?? Date.now();
    const id = params.id ?? `rcpt_${params.actionKey}_${at}`;
    const existingForKey = receiptsRef.current.find((r) => r.actionKey === params.actionKey);
    const attempt = existingForKey ? existingForKey.attempt + 1 : 1;
    const next: FactoryActionReceiptModel = {
      id,
      actionKey: params.actionKey,
      attempt,
      verb: params.verb,
      itemTitle: params.itemTitle,
      ...(params.itemId ? { itemId: params.itemId } : {}),
      state: "requested",
      requestedAt: at,
      updatedAt: at,
    };
    const updatedList = [next, ...receiptsRef.current.filter((r) => r.id !== id)];
    receiptsRef.current = updatedList;
    setReceipts(updatedList);
    return next;
  }, []);

  const ack = useCallback((id: string, ownerLabel: string, at = Date.now()) => {
    const updatedList = receiptsRef.current.map((r) =>
      r.id === id ? transitionFactoryActionReceipt(r, { type: "ack", ownerLabel, at }) : r,
    );
    receiptsRef.current = updatedList;
    setReceipts(updatedList);
  }, []);

  const markSlow = useCallback((id: string, message?: string, at = Date.now()) => {
    const updatedList = receiptsRef.current.map((r) =>
      r.id === id ? transitionFactoryActionReceipt(r, { type: "slow", message, at }) : r,
    );
    receiptsRef.current = updatedList;
    setReceipts(updatedList);
  }, []);

  const materialize = useCallback((
    id: string,
    result: { label: string; itemId?: string },
    at = Date.now(),
  ) => {
    let terminal: FactoryActionReceiptModel | undefined;
    const updatedList = receiptsRef.current.map((r) => {
      if (r.id !== id) return r;
      const updated = transitionFactoryActionReceipt(r, { type: "materialize", result, at });
      terminal = updated;
      return updated;
    });
    receiptsRef.current = updatedList;
    setReceipts(updatedList);
    if (terminal) recordTerminalAttempt(terminal);
  }, [recordTerminalAttempt]);

  const fail = useCallback((params: {
    id: string;
    failedAt: 0 | 1 | 2;
    code: FactoryFailureCode;
    reason: string;
    createdNothing: boolean;
    diagnostics?: FactoryDiagnosticsModel;
    at?: number;
  }) => {
    const at = params.at ?? Date.now();
    let terminal: FactoryActionReceiptModel | undefined;
    const updatedList = receiptsRef.current.map((r) => {
      if (r.id !== params.id) return r;
      const updated = transitionFactoryActionReceipt(r, {
        type: "fail",
        failedAt: params.failedAt,
        code: params.code,
        reason: params.reason,
        createdNothing: params.createdNothing,
        diagnostics: params.diagnostics,
        at,
      });
      terminal = updated;
      return updated;
    });
    receiptsRef.current = updatedList;
    setReceipts(updatedList);
    if (terminal) recordTerminalAttempt(terminal);
  }, [recordTerminalAttempt]);

  const retry = useCallback((previousId: string, newId?: string, at = Date.now()): FactoryActionReceiptModel | undefined => {
    const previous = receiptsRef.current.find((r) => r.id === previousId);
    if (!previous) return undefined;
    const next = createRetryFactoryActionReceipt({
      previous,
      newId: newId ?? `rcpt_${previous.actionKey}_${previous.attempt + 1}_${at}`,
      at,
    });
    const updatedList = [next, ...receiptsRef.current.filter((r) => r.id !== previousId)];
    receiptsRef.current = updatedList;
    setReceipts(updatedList);
    return next;
  }, []);

  const retryAndExecute = useCallback((previousId: string): FactoryActionReceiptModel | undefined => {
    const previous = receiptsRef.current.find((r) => r.id === previousId);
    if (!previous) return undefined;
    const handler = retryHandlersRef.current.get(previous.actionKey);
    const next = retry(previousId);
    if (!next) return undefined;
    if (handler) {
      void Promise.resolve(handler(next)).catch((cause) => {
        const message = cause instanceof Error ? cause.message : "Retry failed.";
        fail({
          id: next.id,
          failedAt: 1,
          code: /timed? ?out/i.test(message) ? "timeout" : "transient",
          reason: message,
          createdNothing: true,
        });
      });
    } else {
      fail({
        id: next.id,
        failedAt: 1,
        code: "transient",
        reason: "Action context expired after reload. Re-run the action from its item.",
        createdNothing: true,
      });
    }
    return next;
  }, [fail, retry]);

  const dismiss = useCallback((id: string) => {
    const updatedList = receiptsRef.current.filter((r) => {
      if (r.id !== id) return true;
      // Only terminal receipts may be dismissed (§6.2).
      return r.state !== "materialized" && r.state !== "failed";
    });
    receiptsRef.current = updatedList;
    setReceipts(updatedList);
  }, []);

  // Auto-transition requested receipts past receiptAckTimeoutMs (10s) to `failed`
  // and accepted receipts past receiptSlowMs (60s) to `slow` while mounted (§6.2).
  useEffect(() => {
    const hasPending = receipts.some((r) => r.state === "requested" || r.state === "accepted");
    if (!hasPending) return undefined;
    const timer = window.setInterval(() => {
      const now = Date.now();
      const timedOut: FactoryActionReceiptModel[] = [];
      let changed = false;
      const updatedList = receiptsRef.current.map((r) => {
        if (r.state === "requested" && now - r.requestedAt >= FACTORY_HEALTH_THRESHOLDS_MS.receiptAckTimeoutMs) {
          changed = true;
          const failedReceipt = transitionFactoryActionReceipt(r, {
            type: "fail",
            failedAt: 1,
            code: "timeout",
            reason: "The host did not acknowledge the action within 10s.",
            createdNothing: true,
            at: now,
          });
          timedOut.push(failedReceipt);
          return failedReceipt;
        }
        if (r.state === "accepted" && now - r.updatedAt >= FACTORY_HEALTH_THRESHOLDS_MS.receiptSlowMs) {
          changed = true;
          return transitionFactoryActionReceipt(r, { type: "slow", at: now });
        }
        return r;
      });
      if (changed) {
        receiptsRef.current = updatedList;
        setReceipts(updatedList);
      }
      for (const receipt of timedOut) {
        recordTerminalAttempt(receipt);
      }
    }, 2_000);
    return () => window.clearInterval(timer);
  }, [receipts, recordTerminalAttempt]);

  const attemptsForItem = useCallback((itemId: string): FactoryItemAttempt[] => {
    return attemptsByItem[itemId] ?? [];
  }, [attemptsByItem]);

  return {
    receipts,
    attemptsByItem,
    attemptsForItem,
    begin,
    ack,
    markSlow,
    materialize,
    fail,
    retry,
    retryAndExecute,
    registerRetryHandler,
    dismiss,
  };
}

// ---------------------------------------------------------------------------
// ActionReceipt component (§6.2, §6.4)
// ---------------------------------------------------------------------------

const RECEIPT_STEPS = ["Requested", "Accepted", "Materialized"] as const;

export interface FactoryActionReceiptProps {
  receipt: FactoryActionReceiptModel;
  selected?: boolean;
  variant?: "rail" | "pane";
  now?: number;
  onSelect?: (id: string) => void;
  onDismiss?: (id: string) => void;
  onRetry?: (receipt: FactoryActionReceiptModel) => void;
  onOpenThread?: (receipt: FactoryActionReceiptModel) => void;
  onGoToResult?: (itemId: string, receipt: FactoryActionReceiptModel) => void;
  onRefresh?: () => void;
  onCopyDiagnostics?: (text: string) => void;
  onOpenFullLog?: (logRef?: string) => void;
}

export function FactoryActionReceipt(props: FactoryActionReceiptProps) {
  const {
    receipt,
    selected = false,
    variant = "rail",
    now,
    onSelect,
    onDismiss,
    onRetry,
    onOpenThread,
    onGoToResult,
    onRefresh,
    onCopyDiagnostics,
    onOpenFullLog,
  } = props;
  const pane = variant === "pane";
  const effectiveNow = now ?? receipt.updatedAt;
  const age = formatFactoryAgeCompact(receipt.requestedAt, effectiveNow);
  const canDismiss = receipt.state === "materialized" || receipt.state === "failed";

  const reached = receipt.state === "requested"
    ? 0
    : receipt.state === "accepted" || receipt.state === "slow"
      ? 1
      : receipt.state === "failed"
        ? (receipt.failedAt ?? 2)
        : 2;

  const failureSpec = receipt.state === "failed" && receipt.failure
    ? primaryActionForFailure(receipt.failure.code, {
      createdNothing: receipt.failure.createdNothing,
    })
    : undefined;

  const displayMessage = receipt.message
    ?? (receipt.failure
      ? formatFailureReasonWithSafety({
        baseReason: receipt.failure.reason,
        createdNothing: receipt.failure.createdNothing,
      })
      : undefined);

  const renderActions = () => {
    if (receipt.state === "requested") return null;
    if (receipt.state === "accepted") {
      return onOpenThread ? (
        <button
          type="button"
          className={pane ? "button button--primary factory-btn--icon" : "button button--secondary factory-btn--sm"}
          onClick={(e) => {
            e.stopPropagation();
            onOpenThread(receipt);
          }}
        >
          {pane ? <ThreadIcon size={13} /> : null}
          Open thread
        </button>
      ) : null;
    }
    if (receipt.state === "slow") {
      return (
        <>
          {onOpenThread ? (
            <button
              type="button"
              className={pane ? "button button--primary factory-btn--icon" : "button button--secondary factory-btn--sm"}
              onClick={(e) => {
                e.stopPropagation();
                onOpenThread(receipt);
              }}
            >
              {pane ? <ThreadIcon size={13} /> : null}
              Open thread
            </button>
          ) : null}
          {onRefresh ? (
            <button
              type="button"
              className={pane ? "button button--ghost" : "button button--ghost factory-btn--sm"}
              onClick={(e) => {
                e.stopPropagation();
                onRefresh();
              }}
            >
              Refresh
            </button>
          ) : null}
        </>
      );
    }
    if (receipt.state === "failed" && failureSpec) {
      const handleSpecAction = (id: string) => {
        if (id === "retry" || id === "retry_read") onRetry?.(receipt);
        else if (id === "open_thread") onOpenThread?.(receipt);
      };
      const primaryIcon = failureSpec.primary.icon === "refresh"
        ? <RefreshIcon size={13} />
        : failureSpec.primary.icon === "plug"
          ? <PlugIcon size={13} />
          : failureSpec.primary.icon === "thread"
            ? <ThreadIcon size={13} />
            : failureSpec.primary.icon === "play"
              ? <PlayIcon size={13} />
              : null;
      return (
        <>
          <button
            type="button"
            className={pane ? "button button--primary factory-btn--icon" : "button button--secondary factory-btn--sm"}
            onClick={(e) => {
              e.stopPropagation();
              handleSpecAction(failureSpec.primary.id);
            }}
          >
            {pane ? primaryIcon : null}
            {failureSpec.primary.label}
          </button>
          {failureSpec.secondary ? (
            <button
              type="button"
              className={pane ? "button button--ghost" : "button button--ghost factory-btn--sm"}
              onClick={(e) => {
                e.stopPropagation();
                handleSpecAction(failureSpec.secondary!.id);
              }}
            >
              {failureSpec.secondary.label}
            </button>
          ) : null}
        </>
      );
    }
    if (receipt.state === "materialized" && receipt.result?.itemId && onGoToResult) {
      return (
        <button
          type="button"
          className={pane ? "button button--primary" : "button button--secondary factory-btn--sm"}
          onClick={(e) => {
            e.stopPropagation();
            onGoToResult(receipt.result!.itemId!, receipt);
          }}
        >
          {receipt.replaces ? `Open ${receipt.result.label.toLowerCase()}` : `Go to ${receipt.result.label}`}
        </button>
      );
    }
    return null;
  };

  return (
    <div
      className={[
        "factory-receipt",
        pane ? "factory-receipt--pane" : "",
        !pane && selected ? "is-selected" : "",
      ].filter(Boolean).join(" ")}
      data-state={receipt.state}
      data-testid={pane ? "factory-receipt-pane" : "factory-receipt-card"}
      role={pane ? undefined : "status"}
      aria-live={pane ? undefined : "polite"}
      onClick={!pane && onSelect ? () => onSelect(receipt.id) : undefined}
    >
      {pane ? (
        <h3 className="factory-section-heading">Progress</h3>
      ) : (
        <>
          <div className="factory-receipt__top">
            <span className="factory-receipt__verb">
              <PlayIcon size={11} />
              <span>{receipt.verb}</span>
              {receipt.attempt > 1 ? (
                <span className="factory-receipt__attempt">attempt {receipt.attempt}</span>
              ) : null}
            </span>
            <span className="factory-receipt__age">{age}</span>
            <button
              type="button"
              className="button button--ghost factory-icon-btn"
              aria-label="Dismiss receipt"
              disabled={!canDismiss}
              onClick={(e) => {
                e.stopPropagation();
                if (canDismiss) onDismiss?.(receipt.id);
              }}
            >
              <CloseIcon size={11} />
            </button>
          </div>
          <div className="factory-receipt__title">{receipt.itemTitle}</div>
        </>
      )}

      <ol className="factory-receipt__steps" aria-label="Progress">
        {RECEIPT_STEPS.map((label, index) => {
          const tone: FactoryStatusMarkTone = receipt.state === "failed" && index === reached
            ? "fail"
            : index < reached || (index === reached && receipt.state === "materialized")
              ? "done"
              : index === reached
                ? (receipt.state === "slow" ? "stale" : "current")
                : "todo";
          const stepText = index === 1 && receipt.ownerLabel
            ? `${label} by ${receipt.ownerLabel}`
            : index === 2 && receipt.result
              ? receipt.result.label
              : label;
          return (
            <li key={label} data-tone={tone}>
              <FactoryStatusMark tone={tone} />
              <span>{stepText}</span>
            </li>
          );
        })}
      </ol>

      {displayMessage ? <p className="factory-receipt__msg">{displayMessage}</p> : null}

      {receipt.replaces ? (
        <p className="factory-receipt__replaces">
          <span aria-hidden="true">↗</span>
          <span>
            Replaces attempt {receipt.replaces.attempt} · {receipt.replaces.summary}
          </span>
        </p>
      ) : null}

      <div className="factory-receipt__actions">{renderActions()}</div>

      {pane && receipt.diagnostics ? (
        <FactoryDiagnostics
          diagnostics={receipt.diagnostics}
          reason={receipt.failure?.reason ?? receipt.message}
          defaultOpen={failureSpec?.diagnosticsOpenByDefault ?? false}
          onCopy={onCopyDiagnostics}
          onOpenFullLog={onOpenFullLog}
        />
      ) : null}
    </div>
  );
}

/**
 * Stacked receipts container for the top of the Queue rail (§6.2):
 * shows newest-first with at most 3 visible; older ones fold into "N more receipts".
 */
export function FactoryReceiptStack(props: {
  receipts: readonly FactoryActionReceiptModel[];
  selectedReceiptId?: string;
  now?: number;
  onSelect: (id: string) => void;
  onDismiss: (id: string) => void;
  onRetry?: (receipt: FactoryActionReceiptModel) => void;
  onOpenThread?: (receipt: FactoryActionReceiptModel) => void;
  onGoToResult?: (itemId: string, receipt: FactoryActionReceiptModel) => void;
  onRefresh?: () => void;
}) {
  const { receipts, selectedReceiptId, now, onSelect, onDismiss, onRetry, onOpenThread, onGoToResult, onRefresh } = props;
  const [expanded, setExpanded] = useState(false);
  if (receipts.length === 0) return null;

  const visible = expanded ? receipts : receipts.slice(0, 3);
  const hiddenCount = receipts.length - visible.length;

  return (
    <div className="factory-receipt-stack" data-testid="factory-receipt-stack">
      {visible.map((receipt) => (
        <FactoryActionReceipt
          key={receipt.id}
          receipt={receipt}
          selected={receipt.id === selectedReceiptId}
          variant="rail"
          now={now}
          onSelect={onSelect}
          onDismiss={onDismiss}
          onRetry={onRetry}
          onOpenThread={onOpenThread}
          onGoToResult={onGoToResult}
          onRefresh={onRefresh}
        />
      ))}
      {hiddenCount > 0 ? (
        <button
          type="button"
          className="factory-receipt-stack__more"
          onClick={() => setExpanded(true)}
        >
          {hiddenCount} more {hiddenCount === 1 ? "receipt" : "receipts"}
        </button>
      ) : null}
    </div>
  );
}
