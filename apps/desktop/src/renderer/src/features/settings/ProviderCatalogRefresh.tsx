import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import type {
  ProviderCatalogRefreshProviderState,
  ProviderCatalogRefreshState,
} from "@pwragent/shared/contracts/backend";
import type { DesktopApi } from "../../lib/desktop-api";
import { BACKEND_SUMMARIES_REFRESH_EVENT } from "../../lib/useBackendSummaries";
import type { AppNoticeToastNotice } from "../notifications/AppNoticeToast";
import { RefreshIcon } from "../../icons/RefreshIcon";
import { PendingSpinner } from "../../components/PendingSpinner";

type ProviderCatalogRefreshController = {
  available: boolean;
  running: boolean;
  state?: ProviderCatalogRefreshState;
  /** Starting or cancelling the run failed before main answered. */
  error?: string;
  start: () => void;
  cancel: () => void;
};

/**
 * Mirrors main's "Refresh all providers" run. Main owns the run, so this reads
 * it on mount — Settings reopened mid-run shows the run, not an idle button —
 * and follows its broadcasts after that.
 */
export function useProviderCatalogRefresh(
  desktopApi?: DesktopApi,
): ProviderCatalogRefreshController {
  const [state, setState] = useState<ProviderCatalogRefreshState>();
  const [error, setError] = useState<string>();
  const stateRef = useRef<ProviderCatalogRefreshState | undefined>(undefined);

  const accept = useCallback((next: ProviderCatalogRefreshState) => {
    const current = stateRef.current;
    // A snapshot can arrive after a newer one: the mount read races the
    // broadcasts, and a stale "running" would otherwise outlive its run.
    if (current && next.revision <= current.revision) {
      return;
    }
    stateRef.current = next;
    setState(next);
    if (current?.runId !== next.runId || next.status !== "running") {
      setError(undefined);
    }
    if (
      current?.runId === next.runId
      && current.status === "running"
      && next.status !== "running"
    ) {
      // Every catalog consumer re-reads; the catalog has no push channel.
      window.dispatchEvent(new Event(BACKEND_SUMMARIES_REFRESH_EVENT));
    }
  }, []);

  useEffect(() => {
    let active = true;
    const unsubscribe = desktopApi?.onProviderCatalogRefresh?.((next) => {
      if (active) {
        accept(next);
      }
    });
    void desktopApi?.readProviderCatalogRefresh?.().then(
      (response) => {
        if (active && response.state) {
          accept(response.state);
        }
      },
      () => undefined,
    );
    return () => {
      active = false;
      unsubscribe?.();
    };
  }, [accept, desktopApi]);

  const start = useCallback(() => {
    const startRefresh = desktopApi?.startProviderCatalogRefresh;
    if (!startRefresh) {
      return;
    }
    setError(undefined);
    void startRefresh().then(accept, (startError: unknown) => {
      setError(errorMessage(startError));
    });
  }, [accept, desktopApi]);

  const cancel = useCallback(() => {
    const runId = stateRef.current?.runId;
    const cancelRefresh = desktopApi?.cancelProviderCatalogRefresh;
    if (runId === undefined || !cancelRefresh) {
      return;
    }
    void cancelRefresh({ runId }).then(
      (response) => {
        if (response.state) {
          accept(response.state);
        }
      },
      (cancelError: unknown) => {
        const current = stateRef.current;
        if (current?.runId === runId && current.status === "running") {
          setError(errorMessage(cancelError));
        }
      },
    );
  }, [accept, desktopApi]);

  return {
    available: Boolean(desktopApi?.startProviderCatalogRefresh),
    running: state?.status === "running",
    ...(state ? { state } : {}),
    ...(error ? { error } : {}),
    start,
    cancel,
  };
}

function ProviderCatalogRefreshControl(props: {
  controller: ProviderCatalogRefreshController;
  disabled: boolean;
}) {
  const { controller } = props;
  return (
    <button
      className="button button--secondary provider-refresh-button"
      disabled={!controller.running && (props.disabled || !controller.available)}
      type="button"
      onClick={controller.running ? controller.cancel : controller.start}
    >
      <span aria-hidden={controller.running}>
        <RefreshIcon size={14} />
        Refresh all providers
      </span>
      {controller.running ? <span>Cancel refresh</span> : null}
    </button>
  );
}

const IDLE_HINT = "Re-read every provider's models after you install or upgrade a CLI.";

/**
 * The bar that opens the AI Providers page's Providers list, the first card
 * on the page: what the last refresh did, Refresh all providers, the page's
 * primary action (Set up an agent) and, under them, the running count,
 * failures and per-provider results. Both actions sit with the providers
 * they refresh and add to, so the page heading and the defaults sections
 * carry no buttons.
 */
export function ProviderCatalogRefreshPanel(props: {
  controller: ProviderCatalogRefreshController;
  disabled: boolean;
  catalogError?: string;
  onShowNotice?: (notice: AppNoticeToastNotice) => void;
  /** The list's primary action, after Refresh at the trailing edge. */
  action?: ReactNode;
}) {
  const { controller, onShowNotice } = props;
  const { state, running } = controller;
  const now = useNow(running);
  const answered = state?.providers.filter((provider) =>
    isFinished(provider.status),
  ).length ?? 0;
  const failed = state?.providers.filter((provider) => provider.status === "failed");
  const showProviders = running || Boolean(failed?.length)
    || state?.providers.some((provider) => provider.status === "cancelled");
  const failure = controller.error
    ?? (props.catalogError ? `Could not read the model catalog: ${props.catalogError}` : undefined)
    ?? (failed?.length ? `Refresh failed for ${failed.map((provider) => provider.label).join(", ")}.` : undefined);
  const localError = controller.error;
  const alertRef = useRef<HTMLParagraphElement>(null);
  const watchedRunRef = useRef(false);

  // A run can finish while the user is reading another part of the page.
  // Only a failure this view caused or watched a run end in earns a notice:
  // one it read on mount, from main or the catalog, waits on the page. The
  // catalog re-read that follows a run fails a render after the run ends,
  // so a watched run stays watched until a failure has been handled.
  useEffect(() => {
    if (running) {
      watchedRunRef.current = true;
      if (!localError) return;
    }
    const alert = alertRef.current;
    const pane = alert?.closest(".settings-content");
    if (!failure || !alert || !pane || !onShowNotice) return;
    if (!localError && !watchedRunRef.current) return;
    if (!running) watchedRunRef.current = false;
    const shown = alert.getBoundingClientRect();
    const view = pane.getBoundingClientRect();
    if (shown.top >= view.top && shown.bottom <= view.bottom) return;
    onShowNotice({
      id: "provider-refresh-failure",
      title: "Provider refresh",
      message: failure,
      tone: "error",
      autoDismiss: true,
    });
  }, [failure, localError, onShowNotice, running]);

  return (
    <div className="provider-catalog">
      <div className="provider-catalog__bar">
        <p className="provider-catalog__status" role="status">
          {running ? (
            <>
              <PendingSpinner pairing="paired" size="sm" />
              {`Refreshing… ${answered} of ${state?.providers.length ?? 0} done`}
            </>
          ) : state ? summarize(state) : IDLE_HINT}
        </p>
        <div className="provider-catalog__actions">
          <ProviderCatalogRefreshControl
            controller={controller}
            disabled={props.disabled}
          />
          {props.action}
        </div>
      </div>
      {failure ? (
        <p className="settings-row__error" role="alert" ref={alertRef}>{failure}</p>
      ) : null}
      {state && showProviders ? (
        <ul className="provider-refresh" aria-label="Provider refresh">
          {running && state.phase ? (
            <li className="provider-refresh__phase">{state.phase}</li>
          ) : null}
          {state.providers.map((provider) => (
            <ProviderRefreshRow
              key={provider.id}
              now={now}
              provider={provider}
            />
          ))}
        </ul>
      ) : null}
    </div>
  );
}

function ProviderRefreshRow(props: {
  now: number;
  provider: ProviderCatalogRefreshProviderState;
}) {
  const { provider } = props;
  const description = describe(provider);
  const elapsed = provider.startedAt === undefined
    ? undefined
    : (provider.finishedAt ?? props.now) - provider.startedAt;
  return (
    <li className="provider-refresh__row" data-status={provider.status}>
      <span className="provider-refresh__mark" aria-hidden="true">
        {provider.status === "running" ? (
          <PendingSpinner pairing="paired" size="sm" />
        ) : (
          <span className={`status-dot ${STATUS_DOT_CLASS[provider.status]}`} />
        )}
      </span>
      <span className="provider-refresh__name">{provider.label}</span>
      <span className="provider-refresh__detail" title={description}>
        {description}
      </span>
      <span className="provider-refresh__time">
        {elapsed === undefined ? "" : formatElapsed(elapsed)}
      </span>
    </li>
  );
}

const STATUS_DOT_CLASS: Record<
  ProviderCatalogRefreshProviderState["status"],
  string
> = {
  pending: "provider-refresh__dot--pending",
  running: "status-dot--active",
  succeeded: "status-dot--ok",
  failed: "status-dot--error",
  cancelled: "status-dot--suspended",
  skipped: "status-dot--suspended",
};

function describe(provider: ProviderCatalogRefreshProviderState): string {
  switch (provider.status) {
    case "pending":
      return "Waiting";
    case "running":
      return provider.detail ?? "Refreshing";
    case "succeeded":
      if (provider.modelCount !== undefined) {
        return `${provider.modelCount} model${provider.modelCount === 1 ? "" : "s"}`;
      }
      return provider.detail ?? "Refreshed";
    case "failed":
      return provider.error ?? "Failed";
    case "cancelled":
      return "Cancelled";
    case "skipped":
      return provider.detail ?? "Skipped";
  }
}

function summarize(state: ProviderCatalogRefreshState): string {
  const refreshed = state.providers.filter(
    (provider) => provider.status === "succeeded",
  ).length;
  const skipped = state.providers.filter(
    (provider) => provider.status === "skipped",
  );
  const duration = state.finishedAt === undefined
    ? ""
    : ` in ${formatElapsed(state.finishedAt - state.startedAt)}`;
  const summary =
    `Last refresh updated ${refreshed} provider${refreshed === 1 ? "" : "s"}${duration}.`;
  return skipped.length === 0
    ? summary
    : `${summary} Skipped ${skipped
        .map(
          (provider) =>
            `${provider.label} (${(provider.detail ?? "skipped").toLowerCase()})`,
        )
        .join(", ")}.`;
}

function isFinished(
  status: ProviderCatalogRefreshProviderState["status"],
): boolean {
  return status !== "pending" && status !== "running";
}

/** m:ss, so a provider stuck on one step reads as stuck. */
function formatElapsed(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${seconds.toString().padStart(2, "0")}`;
}

/** The current time, ticking once a second while `active`. */
function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) {
      return;
    }
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [active]);
  return now;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
