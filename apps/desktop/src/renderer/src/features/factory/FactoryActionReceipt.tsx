import { useCallback, useEffect, useRef, useState } from "react";
import {
  applyFactoryReceiptTransition,
  beginFactoryActionReceipt,
  createFactoryActionReceiptStoreState,
  dismissFactoryActionReceipt,
  formatFactoryAgeCompact,
  formatFailureReasonWithSafety,
  primaryActionForFailure,
  retryFactoryActionReceipt,
  sweepFactoryActionReceiptTimeouts,
  type FactoryActionReceipt as FactoryActionReceiptModel,
  type FactoryActionReceiptStoreState,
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
} from "./factory-guided-setup-storage";

// ---------------------------------------------------------------------------
// useFactoryActionReceipts hook (§6.1–6.4, 0 SQLite commits)
// ---------------------------------------------------------------------------

export function useFactoryActionReceipts() {
  const [store, setStore] = useState<FactoryActionReceiptStoreState>(() =>
    createFactoryActionReceiptStoreState({
      receipts: readSessionActionReceipts(),
      attemptsByItem: readFactoryItemAttempts(),
    }),
  );
  const storeRef = useRef(store);
  storeRef.current = store;
  const retryHandlersRef = useRef(
    new Map<string, (receipt: FactoryActionReceiptModel) => Promise<void> | void>(),
  );

  const pruneRetryHandlers = useCallback((nextReceipts: readonly FactoryActionReceiptModel[]) => {
    if (retryHandlersRef.current.size === 0) return;
    const activeKeys = new Set(nextReceipts.map((r) => r.actionKey));
    for (const key of retryHandlersRef.current.keys()) {
      if (!activeKeys.has(key)) {
        retryHandlersRef.current.delete(key);
      }
    }
  }, []);

  const commitStore = useCallback((next: FactoryActionReceiptStoreState) => {
    if (next === storeRef.current) return;
    storeRef.current = next;
    setStore(next);
  }, []);

  const registerRetryHandler = useCallback((
    actionKey: string,
    handler: (receipt: FactoryActionReceiptModel) => Promise<void> | void,
  ) => {
    retryHandlersRef.current.set(actionKey, handler);
  }, []);

  useEffect(() => {
    writeSessionActionReceipts(store.receipts);
  }, [store.receipts]);

  useEffect(() => {
    writeFactoryItemAttempts(store.attemptsByItem);
  }, [store.attemptsByItem]);

  const begin = useCallback((params: {
    id?: string;
    actionKey: string;
    retryPolicy?: FactoryActionReceiptModel["retryPolicy"];
    verb: string;
    itemTitle: string;
    itemId?: string;
    at?: number;
  }): FactoryActionReceiptModel => {
    const at = params.at ?? Date.now();
    const { state: nextState, receipt } = beginFactoryActionReceipt(storeRef.current, {
      ...params,
      at,
    });
    commitStore(nextState);
    pruneRetryHandlers(nextState.receipts);
    return receipt;
  }, [commitStore, pruneRetryHandlers]);

  const ack = useCallback((id: string, ownerLabel: string, at = Date.now(), message?: string) => {
    const { state: nextState, changed } = applyFactoryReceiptTransition(storeRef.current, id, {
      type: "ack",
      ownerLabel,
      ...(message !== undefined ? { message } : {}),
      at,
    });
    if (changed) commitStore(nextState);
  }, [commitStore]);

  const markSlow = useCallback((id: string, message?: string, at = Date.now()) => {
    const { state: nextState, changed } = applyFactoryReceiptTransition(storeRef.current, id, {
      type: "slow",
      message,
      at,
    });
    if (changed) commitStore(nextState);
  }, [commitStore]);

  const materialize = useCallback((
    id: string,
    result: { label: string; itemId?: string },
    at = Date.now(),
  ) => {
    const { state: nextState, changed } = applyFactoryReceiptTransition(storeRef.current, id, {
      type: "materialize",
      result,
      at,
    });
    if (changed) commitStore(nextState);
  }, [commitStore]);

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
    const { state: nextState, changed } = applyFactoryReceiptTransition(storeRef.current, params.id, {
      type: "fail",
      failedAt: params.failedAt,
      code: params.code,
      reason: params.reason,
      createdNothing: params.createdNothing,
      diagnostics: params.diagnostics,
      at,
    });
    if (changed) commitStore(nextState);
  }, [commitStore]);

  const retry = useCallback((previousId: string, newId?: string, at = Date.now()): FactoryActionReceiptModel | undefined => {
    const { state: nextState, receipt } = retryFactoryActionReceipt(storeRef.current, previousId, {
      newId,
      at,
    });
    if (!receipt) return undefined;
    commitStore(nextState);
    return receipt;
  }, [commitStore]);

  const retryAndExecute = useCallback((previousId: string): FactoryActionReceiptModel | undefined => {
    const previous = storeRef.current.receipts.find((r) => r.id === previousId);
    if (!previous || previous.state !== "failed") return undefined;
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
    const nextState = dismissFactoryActionReceipt(storeRef.current, id);
    if (nextState === storeRef.current) return;
    commitStore(nextState);
    pruneRetryHandlers(nextState.receipts);
  }, [commitStore, pruneRetryHandlers]);

  // Auto-transition requested receipts past receiptAckTimeoutMs (10s) to `failed`
  // and accepted receipts past receiptSlowMs (60s) to `slow` while mounted (§6.2).
  useEffect(() => {
    const hasPending = store.receipts.some((r) => r.state === "requested" || r.state === "accepted");
    if (!hasPending) return undefined;
    const timer = window.setInterval(() => {
      const { state: nextState, changed } = sweepFactoryActionReceiptTimeouts(storeRef.current, Date.now());
      if (changed) commitStore(nextState);
    }, 2_000);
    return () => window.clearInterval(timer);
  }, [commitStore, store.receipts]);

  const attemptsForItem = useCallback((itemId: string): FactoryItemAttempt[] => {
    return store.attemptsByItem[itemId] ?? [];
  }, [store.attemptsByItem]);

  return {
    receipts: store.receipts,
    attemptsByItem: store.attemptsByItem,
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
    if (receipt.state === "failed" && receipt.retryPolicy === "review_evidence") {
      return (
        <button
          type="button"
          className={pane ? "button button--primary" : "button button--secondary factory-btn--sm"}
          onClick={(event) => {
            event.stopPropagation();
            onRefresh?.();
            if (receipt.itemId) onGoToResult?.(receipt.itemId, receipt);
          }}
        >
          Review evidence
        </button>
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
    if (receipt.state === "materialized" && (receipt.result?.itemId || onOpenThread)) {
      return (
        <>
          {receipt.result?.itemId && onGoToResult ? (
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
          ) : null}
          {pane && onOpenThread ? (
            <button
              type="button"
              className="button button--secondary factory-btn--icon"
              onClick={(e) => {
                e.stopPropagation();
                onOpenThread(receipt);
              }}
            >
              <ThreadIcon size={13} />
              Open thread
            </button>
          ) : null}
        </>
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
