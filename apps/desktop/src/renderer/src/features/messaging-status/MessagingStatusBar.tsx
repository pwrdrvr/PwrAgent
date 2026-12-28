import { lazy, Suspense, useEffect, useId, useMemo, useRef, useState } from "react";
import {
  isMessagingAcknowledgmentRequired,
  type DesktopSettingsConfigPatch,
  type DesktopMessagingSettingsProjection,
} from "@pwragent/shared/contracts/settings";
import type {
  MessagingChannelKind,
  MessagingDegradationReason,
  MessagingPlatformActivitySummary,
  MessagingPlatformHealth,
  MessagingPlatformStatus,
  MessagingReconnectingDegradationReason,
} from "@pwragent/shared/contracts/messaging";
import {
  formatMessagingPlatformName,
  MESSAGING_PLATFORM_ICONS,
} from "../../lib/messaging-platform-branding";
import { ipcErrorMessage } from "../../lib/open-path-failure";
import { PathWrappingText } from "../../lib/path-wrapping-text";
import { useDismissableLayer } from "../../lib/useDismissableLayer";
import { useViewportTooltip } from "../../lib/useViewportTooltip";
import { useHoverTransitionGrace } from "../../lib/useHoverTransitionGrace";
import { readRendererFederationTarget } from "../../lib/federation-window";
import { useFederationPeerConnectivity } from "../../lib/useFederationPeerConnectivity";
import { messagingAcknowledgmentPatch } from "../settings/guided-setup/messaging-acknowledgment";
import { SettingsIcon } from "../../icons/SettingsIcon";
import { useMessagingPlatformStatuses } from "./useMessagingPlatformStatuses";
import { plannedReconnect } from "../../lib/messaging-platform-reconnect";
import type { DesktopApi } from "../../lib/desktop-api";
import { statusPulseRef } from "../../lib/status-pulse";

// Only an operator who never acknowledged sees it, so it stays out of the
// main window's first load.
const MessagingAcknowledgmentDialog = lazy(
  () => import("../settings/guided-setup/MessagingAcknowledgmentDialog"),
);

const HEALTH_LABEL: Record<MessagingPlatformHealth, string> = {
  enabled: "Enabled",
  degraded: "Degraded",
  suspended: "Suspended",
  errored: "Errored",
  unknown: "Connecting",
};

type DisplayPlatformStatus = MessagingPlatformStatus & {
  /** Settings alone cannot establish that an adapter is connecting. */
  runtimeStatusMissing?: boolean;
};

type ConfigurableMessagingPlatform = Extract<
  MessagingChannelKind,
  "discord" | "feishu" | "line" | "mattermost" | "slack" | "telegram"
>;

const CONFIGURABLE_MESSAGING_PLATFORMS = [
  "telegram",
  "discord",
  "mattermost",
  "slack",
  "feishu",
  "line",
] as const satisfies readonly ConfigurableMessagingPlatform[];

type PlatformActivitySummary = {
  lastRequestAt?: number;
  lastResponseAt?: number;
};

/**
 * Right-of-header status indicators for each *configured* messaging
 * platform. Health controls the dot color (green/gray/red); a recent
 * activity timestamp adds the slow-blink animation. Platforms without a
 * dedicated icon (custom adapters, future channels) get a small text
 * pill instead so we never silently drop a configured platform.
 *
 * Renders nothing when no platforms are configured — keeps the header
 * tight for users who don't use messaging.
 */
export function MessagingStatusBar(props: {
  desktopApi?: DesktopApi;
  /**
   * Called when the user clicks a platform chip. Parent navigates to
   * the Messaging Activity screen so the user can audit traffic for
   * that platform. Receives the chosen platform so the parent could
   * scope the screen to it in the future.
   */
  onOpenActivity?: (platform?: MessagingChannelKind) => void;
  /** Opens Settings directly to the Messaging section. */
  onOpenSettings?: () => void;
}) {
  // Remote federation windows render the OWNING instance's messaging
  // state, read over federation, in read-only form: status chips and the
  // popover rows, but no toggles, no Settings link, and no Activity
  // shortcut (those act on LOCAL runtime/config). Every local-state
  // effect below is starved of the api so no local settings or activity
  // polling runs in a remote window.
  const federationTarget = useMemo(() => readRendererFederationTarget(), []);
  const isFederationWindow = Boolean(federationTarget);
  const desktopApi = isFederationWindow ? undefined : props.desktopApi;
  const peerConnectivity = useFederationPeerConnectivity({
    desktopApi: props.desktopApi,
    target: federationTarget,
  });
  const { statuses, activeAtByPlatform } = useMessagingPlatformStatuses(
    props.desktopApi,
    federationTarget,
    !peerConnectivity.connected,
  );
  const [open, setOpen] = useState(false);
  const [pinned, setPinned] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const [togglePending, setTogglePending] = useState(false);
  const [toggleError, setToggleError] = useState<string | null>(null);
  const [platformTogglePending, setPlatformTogglePending] = useState<
    Partial<Record<ConfigurableMessagingPlatform, boolean>>
  >({});
  const [platformToggleError, setPlatformToggleError] = useState<string | null>(
    null,
  );
  // The platform whose switch is waiting on the safety principles.
  const [acknowledging, setAcknowledging] =
    useState<ConfigurableMessagingPlatform | null>(null);
  const [sessionOverride, setSessionOverride] = useState<boolean | null>(null);
  const [settingsSnapshot, setSettingsSnapshot] =
    useState<DesktopMessagingSettingsProjection | null>(null);
  const [activityByPlatform, setActivityByPlatform] = useState<
    Partial<Record<MessagingChannelKind, PlatformActivitySummary>>
  >({});
  const rootRef = useRef<HTMLDivElement | null>(null);
  const controllerRef = useRef<HTMLButtonElement | null>(null);
  const popoverId = useId();
  const {
    hide: hideSettingsTooltip,
    show: showSettingsTooltip,
    tooltipNode: settingsTooltipNode,
  } = useViewportTooltip({
    className: "viewport-tooltip messaging-status-tooltip",
  });
  const {
    cancelHoverDismiss,
    dismissAfterGrace,
    dismissImmediately,
  } = useHoverTransitionGrace(() => {
    hideSettingsTooltip();
    setOpen(false);
  });

  const runtimeMessagingEnabled =
    settingsSnapshot?.runtime?.disabled !== undefined
      ? !settingsSnapshot.runtime.disabled
      : null;
  const displayStatuses = useMemo(
    () => withConfiguredSettingsStatuses(statuses, settingsSnapshot),
    [settingsSnapshot, statuses],
  );
  // Re-read settings when a platform's health moves, not whenever the
  // status array is replaced. The initial snapshot and remote polls hand
  // back new arrays with the same health; re-reading on those only races
  // the mount read.
  const statusHealthKey = statuses
    .map((status) => `${status.platform}:${status.health}:${status.changedAt}`)
    .join("|");
  const messagingOn = sessionOverride
    ?? runtimeMessagingEnabled
    ?? inferMessagingEnabled(displayStatuses);
  const forcedOffLabel = settingsSnapshot?.runtime.disabledReasonKind === "lease_held"
    ? "Active elsewhere"
    : "Off";
  const disabledReason = settingsSnapshot?.runtime.disabledReason;
  const activePlatforms = displayStatuses.filter((status) =>
    hasRecentActivity(status, activeAtByPlatform[status.platform])
  );
  const hasDegradation = displayStatuses.some(
    (status) => (status.degradationReasons ?? []).length > 0,
  );
  const summary = !messagingOn && disabledReason
    ? disabledReason
    : buildStatusSummary(displayStatuses, messagingOn, activePlatforms.length);
  const controllerText = messagingOn ? "Msg" : "Off";
  const controllerLabel = displayStatuses
    .map(
      (status) =>
        `${formatMessagingPlatformName(status.platform)}: ${!messagingOn ? forcedOffLabel : platformHealthLabel(status)}`,
    )
    .join("; ");
  const showActivityFooter =
    !isFederationWindow
    && Boolean(props.onOpenActivity);

  useEffect(() => {
    if (open) return;
    // An error the operator has seen says nothing about the next visit.
    setToggleError(null);
    setPlatformToggleError(null);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const intervalId = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(intervalId);
  }, [open]);

  useEffect(() => {
    if (
      !desktopApi?.getMessagingPlatformStatuses
      || !desktopApi?.readMessagingSettings
    ) {
      return;
    }
    let cancelled = false;
    void desktopApi.readMessagingSettings().then((response) => {
      if (!cancelled) setSettingsSnapshot(response.snapshot);
    }).catch(() => {
      // Settings screen owns user-facing errors; keep this controller quiet.
    });
    return () => {
      cancelled = true;
    };
  }, [desktopApi, statusHealthKey]);

  useEffect(() => {
    if (
      !open
      || !desktopApi?.getMessagingPlatformStatuses
      || !desktopApi?.readMessagingSettings
    ) {
      return;
    }
    let cancelled = false;
    void desktopApi.readMessagingSettings().then((response) => {
      if (!cancelled) setSettingsSnapshot(response.snapshot);
    }).catch(() => {
      // Settings screen owns user-facing errors; keep this controller quiet.
    });
    return () => {
      cancelled = true;
    };
  }, [open, desktopApi]);

  useEffect(() => {
    if (!open || !desktopApi?.getMessagingActivitySummary) return;
    let cancelled = false;
    const refresh = async (): Promise<void> => {
      try {
        const response = await desktopApi!.getMessagingActivitySummary!();
        if (!cancelled) {
          setActivityByPlatform(summarizeActivityByPlatform(response.summaries));
        }
      } catch {
        // Activity is best-effort; the full Activity window surfaces errors.
      }
    };
    void refresh();
    const intervalId = window.setInterval(() => {
      void refresh();
    }, 5_000);
    return () => {
      cancelled = true;
      window.clearInterval(intervalId);
    };
  }, [open, desktopApi]);

  useEffect(() => {
    const observed =
      runtimeMessagingEnabled ?? inferMessagingEnabled(displayStatuses);
    setSessionOverride((current) => (current === observed ? null : current));
  }, [displayStatuses, runtimeMessagingEnabled]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (rootRef.current?.contains(event.target as Node)) return;
      dismissImmediately();
      setPinned(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
    };
  }, [dismissImmediately, open]);
  // Escape closes the popover. A layer, so inside the Settings sheet it takes
  // the key while it holds focus, and a hover-open popover still closes on an
  // Escape that nothing else claims.
  useDismissableLayer({
    open,
    surfaceRef: rootRef,
    dismissOnExternalFocus: true,
    onDismiss: () => {
      dismissImmediately();
      setPinned(false);
    },
  });

  const handleToggleMessaging = async (): Promise<void> => {
    if (!desktopApi?.setMessagingEnabled) {
      setToggleError("Messaging can only be toggled from the desktop app.");
      return;
    }
    const nextEnabled = !messagingOn;
    setTogglePending(true);
    setToggleError(null);
    setSessionOverride(nextEnabled);
    try {
      const result = await desktopApi.setMessagingEnabled({
        enabled: nextEnabled,
      });
      setSessionOverride(result.enabled);
      if (nextEnabled && !result.enabled) {
        setToggleError(
          result.disabledReason
            ?? result.overrideReason
            ?? "Messaging could not be started.",
        );
      }
    } catch (error) {
      setSessionOverride(null);
      setToggleError(
        error instanceof Error ? ipcErrorMessage(error) : "Messaging toggle failed.",
      );
    } finally {
      setTogglePending(false);
    }
  };

  /** Saves a switch, with the acknowledgement it needed when there is one. */
  const writePlatformEnabled = async (
    platform: ConfigurableMessagingPlatform,
    enabled: boolean,
    acknowledgment?: DesktopSettingsConfigPatch,
  ): Promise<void> => {
    if (!desktopApi?.writeSettingsConfig) throw new Error("Settings are unavailable.");
    await desktopApi.writeSettingsConfig({
      patch: { ...acknowledgment, ...platformEnabledPatch(platform, enabled) },
    });
    try {
      const response = await desktopApi.readMessagingSettings?.();
      if (response) setSettingsSnapshot(response.snapshot);
    } catch {
      // The switch is saved. The next open or health change reads it again.
    }
  };

  const handleAcknowledgeAndEnable = async (
    platform: ConfigurableMessagingPlatform,
  ): Promise<void> => {
    const alreadyOn = CONFIGURABLE_MESSAGING_PLATFORMS.filter((entry) =>
      platformEnabledFromSnapshot(settingsSnapshot, entry));
    try {
      await writePlatformEnabled(
        platform,
        true,
        messagingAcknowledgmentPatch([...alreadyOn, platform]),
      );
    } catch (error) {
      throw new Error(ipcErrorMessage(error), { cause: error });
    }
    setAcknowledging(null);
    // Back where the switch was, so the connection result is in view.
    setOpen(true);
    setPinned(true);
  };

  const handleTogglePlatform = async (
    platform: ConfigurableMessagingPlatform,
    enabled: boolean,
  ): Promise<void> => {
    if (!messagingOn) {
      setPlatformToggleError("Turn messaging on before changing a platform.");
      return;
    }
    if (!desktopApi?.writeSettingsConfig) {
      setPlatformToggleError("Settings are unavailable.");
      return;
    }
    setPlatformToggleError(null);
    setPlatformTogglePending((current) => ({
      ...current,
      [platform]: true,
    }));
    try {
      await writePlatformEnabled(platform, enabled);
    } catch (error) {
      if (enabled && isMessagingAcknowledgmentRequired(error)) {
        // The switch lost focus when it went pending and is about to unmount.
        // The dialog hands focus back to whatever holds it now.
        controllerRef.current?.focus();
        dismissImmediately();
        setPinned(false);
        setAcknowledging(platform);
        return;
      }
      setPlatformToggleError(
        error instanceof Error
          ? ipcErrorMessage(error)
          : `Could not update ${formatMessagingPlatformName(platform)}.`,
      );
    } finally {
      setPlatformTogglePending((current) => {
        const next = { ...current };
        delete next[platform];
        return next;
      });
    }
  };

  if (displayStatuses.length === 0) {
    return null;
  }

  const statusBar = (
    <div
      ref={rootRef}
      className="messaging-status-bar"
      role="group"
      aria-label="Messaging platform status"
      onPointerEnter={() => {
        cancelHoverDismiss();
        setOpen(true);
      }}
      onPointerLeave={() => {
        if (!pinned) {
          dismissAfterGrace();
        }
      }}
    >
      <button
        ref={controllerRef}
        type="button"
        className={`messaging-status-controller${
          messagingOn ? "" : " is-off"
        }${hasDegradation ? " has-warning" : ""}`}
        aria-controls={open ? popoverId : undefined}
        aria-expanded={open}
        aria-label={`${controllerText}. ${controllerLabel}. ${summary}. Click to ${
          pinned ? "close" : "pin"
        } messaging status.`}
        onClick={() => {
          if (pinned) {
            dismissImmediately();
            setPinned(false);
            return;
          }
          cancelHoverDismiss();
          setOpen(true);
          setPinned(true);
        }}
      >
        <span className="messaging-status-controller__label">
          {controllerText}
        </span>
        <span className="messaging-status-controller__platforms">
          {displayStatuses.map((status) => (
            <PlatformGlyph
              key={status.platform}
              status={status}
              active={hasRecentActivity(status, activeAtByPlatform[status.platform])}
              forcedOff={!messagingOn}
            />
          ))}
        </span>
      </button>
      {open ? (
        <div
          id={popoverId}
          className="messaging-status-popover"
          role="dialog"
          aria-label="Messaging platforms"
          onPointerEnter={cancelHoverDismiss}
        >
          <div className="messaging-status-popover__panel">
            <div className="messaging-status-popover__head">
              <div>
                <div className="messaging-status-popover__title">
                  Messaging platforms
                </div>
                <div className="messaging-status-popover__summary">
                  {summary}
                </div>
              </div>
              <div className="messaging-status-popover__head-actions">
                {!isFederationWindow && props.onOpenSettings ? (
                  <button
                    type="button"
                    className="messaging-status-popover__settings"
                    aria-label="Open Messaging Settings"
                    onBlur={hideSettingsTooltip}
                    onClick={() => {
                      dismissImmediately();
                      setPinned(false);
                      props.onOpenSettings?.();
                    }}
                    onFocus={(event) =>
                      showSettingsTooltip(
                        event.currentTarget,
                        "Open Messaging Settings",
                      )
                    }
                    onMouseEnter={(event) =>
                      showSettingsTooltip(
                        event.currentTarget,
                        "Open Messaging Settings",
                      )
                    }
                    onMouseLeave={hideSettingsTooltip}
                  >
                    <SettingsIcon size={16} />
                  </button>
                ) : null}
                {!isFederationWindow ? (
                  <button
                    type="button"
                    className={`settings-switch messaging-status-popover__switch${
                      messagingOn ? " is-on" : ""
                    }`}
                    aria-pressed={messagingOn}
                    disabled={togglePending}
                    onClick={() => {
                      void handleToggleMessaging();
                    }}
                  >
                    <span aria-hidden="true" className="settings-switch__track">
                      <span className="settings-switch__thumb" />
                    </span>
                    <span>{togglePending ? "..." : messagingOn ? "On" : "Off"}</span>
                  </button>
                ) : null}
              </div>
            </div>
            <div
              className={`messaging-status-popover__rows${
                showActivityFooter
                  ? ""
                  : " messaging-status-popover__rows--without-footer"
              }`}
            >
              {displayStatuses.map((status) => (
                <PlatformStatusRow
                  key={status.platform}
                  status={status}
                  active={hasRecentActivity(status, activeAtByPlatform[status.platform])}
                  activity={activityByPlatform[status.platform]}
                  forcedOff={!messagingOn}
                  forcedOffLabel={forcedOffLabel}
                  disabledReason={disabledReason}
                  platformEnabled={platformEnabledFromSnapshot(
                    settingsSnapshot,
                    status.platform,
                  )}
                  platformTogglePending={
                    configurablePlatform(status.platform)
                      ? platformTogglePending[status.platform] === true
                      : false
                  }
                  platformToggleDisabled={!messagingOn}
                  readOnly={isFederationWindow}
                  now={now}
                  onTogglePlatform={handleTogglePlatform}
                />
              ))}
            </div>
            {toggleError || platformToggleError ? (
              <p className="messaging-status-popover__error" role="alert">
                {toggleError ?? platformToggleError}
              </p>
            ) : null}
            {showActivityFooter ? (
              <button
                type="button"
                className="messaging-status-popover__activity"
                onClick={() => {
                  dismissImmediately();
                  setPinned(false);
                  props.onOpenActivity?.();
                }}
              >
                Open Messaging Activity
              </button>
            ) : null}
          </div>
        </div>
      ) : null}
      {settingsTooltipNode}
    </div>
  );

  return (
    <>
      {statusBar}
      {/* Beside the bar, not inside it: a portal's pointer events would
          otherwise reach the bar's hover handlers and reopen the popover. */}
      {acknowledging ? (
        <Suspense fallback={null}>
          <MessagingAcknowledgmentDialog
            platformName={formatMessagingPlatformName(acknowledging)}
            onConfirm={() => handleAcknowledgeAndEnable(acknowledging)}
            onClose={() => setAcknowledging(null)}
          />
        </Suspense>
      ) : null}
    </>
  );
}

function PlatformGlyph(props: {
  status: DisplayPlatformStatus;
  active: boolean;
  forcedOff?: boolean;
}) {
  const { status, active, forcedOff = false } = props;
  const Icon = MESSAGING_PLATFORM_ICONS[status.platform];
  const effectiveHealth = forcedOff
    ? "suspended"
    : plannedReconnect(status) ? "degraded" : status.health;
  const blink = !forcedOff && (active || isConnecting(status));
  return (
    <span
      className={`messaging-status-chip messaging-status-chip--${effectiveHealth}${
        active && !forcedOff ? " is-active" : ""
      }`}
      title={formatMessagingPlatformName(status.platform)}
      aria-hidden="true"
    >
      {Icon ? (
        <Icon size={14} />
      ) : (
        <span className="messaging-status-chip__fallback">
          {status.platform.slice(0, 2)}
        </span>
      )}
      <span
        className={`status-dot status-dot--${dotTone(effectiveHealth)}${
          blink ? " status-dot--blink" : ""
        }`}
        aria-hidden="true"
        ref={blink ? statusPulseRef : undefined}
      />
    </span>
  );
}

function PlatformStatusRow(props: {
  status: DisplayPlatformStatus;
  active: boolean;
  activity?: PlatformActivitySummary;
  forcedOff: boolean;
  forcedOffLabel: string;
  disabledReason?: string;
  platformEnabled?: boolean;
  platformToggleDisabled: boolean;
  platformTogglePending: boolean;
  /** Remote federation windows show the peer's state without controls. */
  readOnly?: boolean;
  now: number;
  onTogglePlatform: (
    platform: ConfigurableMessagingPlatform,
    enabled: boolean,
  ) => void | Promise<void>;
}) {
  const { status, active, forcedOff, now } = props;
  const configurable =
    !props.readOnly && configurablePlatform(status.platform)
      ? status.platform
      : undefined;
  const platformEnabled = props.platformEnabled ?? status.health !== "suspended";
  const statusLabel = forcedOff
    ? props.forcedOffLabel
    : platformEnabled === false ? "Off" : platformHealthLabel(status);
  const stateHealth = forcedOff || platformEnabled === false
    ? "suspended"
    : plannedReconnect(status) ? "degraded" : status.health;
  const subline = forcedOff
    ? props.disabledReason ?? "Globally disabled"
    : formatPlatformSubline(status, now);
  const labelLines = [
    `${formatMessagingPlatformName(status.platform)}: ${statusLabel}`,
    status.account && status.account !== subline
      ? `Bot: ${status.account}`
      : undefined,
    status.detail && status.detail !== subline
      ? `Account detail: ${status.detail}`
      : undefined,
    ...formatPlatformActivity(props.activity, now),
    status.reason !== subline ? status.reason : undefined,
    ...formatPlatformReasons(status, now),
  ]
    .filter((line): line is string => Boolean(line));

  return (
    <div className="messaging-status-popover__row">
      <PlatformGlyph status={status} active={active} forcedOff={forcedOff} />
      <div className="messaging-status-popover__row-main">
        <div className="messaging-status-popover__row-title">
          {formatMessagingPlatformName(status.platform)}
        </div>
        <div className="messaging-status-popover__row-sub">
          <PathWrappingText text={subline} />
        </div>
        {labelLines.length > 1 ? (
          <div className="messaging-status-popover__details">
            {labelLines.slice(1).map((line) => (
              <span key={line}><PathWrappingText text={line} /></span>
            ))}
          </div>
        ) : null}
      </div>
      <div className="messaging-status-popover__row-actions">
        <span
          className={`messaging-status-popover__state messaging-status-popover__state--${stateHealth}`}
        >
          {statusLabel}
        </span>
        {configurable ? (
          <button
            type="button"
            className={`settings-switch messaging-status-popover__platform-switch${
              platformEnabled ? " is-on" : ""
            }`}
            aria-label={`${platformEnabled ? "Disable" : "Enable"} ${formatMessagingPlatformName(status.platform)}`}
            aria-pressed={platformEnabled}
            disabled={props.platformTogglePending || props.platformToggleDisabled}
            onClick={() => {
              void props.onTogglePlatform(configurable, !platformEnabled);
            }}
          >
            <span aria-hidden="true" className="settings-switch__track">
              <span className="settings-switch__thumb" />
            </span>
            <span>
              {props.platformTogglePending
                ? "..."
                : platformEnabled
                  ? "On"
                  : "Off"}
            </span>
          </button>
        ) : null}
      </div>
    </div>
  );
}

function withConfiguredSettingsStatuses(
  runtimeStatuses: readonly MessagingPlatformStatus[],
  snapshot: DesktopMessagingSettingsProjection | null,
): DisplayPlatformStatus[] {
  if (!snapshot) return [...runtimeStatuses];
  const seen = new Set(runtimeStatuses.map((status) => status.platform));
  const configuredFromSettings = CONFIGURABLE_MESSAGING_PLATFORMS
    .filter((platform) => !seen.has(platform))
    .filter((platform) => platformConfiguredFromSnapshot(snapshot, platform))
    .map((platform): DisplayPlatformStatus => ({
      platform,
      health: platformEnabledFromSnapshot(snapshot, platform)
        ? snapshot.runtime.disabledReasonKind === "startup_error"
          ? "errored"
          : snapshot.runtime.disabled || snapshot.runtime.disabledReasonKind
            ? "suspended"
            : "unknown"
        : "suspended",
      runtimeStatusMissing: true,
      reason: snapshot.runtime.disabledReason,
      changedAt: snapshot.fetchedAt ?? Date.now(),
      ...platformIdentityFromSnapshot(snapshot, platform),
    }));
  return [...runtimeStatuses, ...configuredFromSettings];
}

function platformConfiguredFromSnapshot(
  snapshot: DesktopMessagingSettingsProjection,
  platform: ConfigurableMessagingPlatform,
): boolean {
  switch (platform) {
    case "telegram":
      return snapshot.messaging?.telegram?.botToken?.configured === true;
    case "discord":
      return snapshot.messaging?.discord?.botToken?.configured === true;
    case "mattermost":
      return snapshot.messaging?.mattermost?.botToken?.configured === true;
    case "slack":
      return snapshot.messaging?.slack?.botToken?.configured === true;
    case "feishu":
      return snapshot.messaging?.feishu?.appSecret?.configured === true;
    case "line":
      return snapshot.messaging?.line?.channelAccessToken?.configured === true;
  }
}

function platformIdentityFromSnapshot(
  snapshot: DesktopMessagingSettingsProjection,
  platform: ConfigurableMessagingPlatform,
): Pick<MessagingPlatformStatus, "account" | "detail"> {
  switch (platform) {
    case "line":
      return snapshot.messaging?.line?.botUserId?.value
        ? { account: snapshot.messaging.line.botUserId.value }
        : {};
    case "feishu":
      return snapshot.messaging?.feishu?.tenantUrl?.value
        ? { detail: snapshot.messaging.feishu.tenantUrl.value }
        : {};
    default:
      return {};
  }
}

function configurablePlatform(
  platform: MessagingChannelKind,
): platform is ConfigurableMessagingPlatform {
  return CONFIGURABLE_MESSAGING_PLATFORMS.some((entry) => entry === platform);
}

function platformEnabledFromSnapshot(
  snapshot: DesktopMessagingSettingsProjection | null,
  platform: MessagingChannelKind,
): boolean | undefined {
  if (!snapshot || !configurablePlatform(platform)) return undefined;
  return snapshot.messaging?.[platform]?.enabled?.value;
}

function platformEnabledPatch(
  platform: ConfigurableMessagingPlatform,
  enabled: boolean,
): DesktopSettingsConfigPatch {
  return { messaging: { [platform]: { enabled } } };
}

function summarizeActivityByPlatform(
  summaries: readonly MessagingPlatformActivitySummary[],
): Partial<Record<MessagingChannelKind, PlatformActivitySummary>> {
  const next: Partial<Record<MessagingChannelKind, PlatformActivitySummary>> = {};
  for (const summary of summaries) {
    next[summary.platform] = {
      lastRequestAt: summary.lastRequestAt,
      lastResponseAt: summary.lastResponseAt,
    };
  }
  return next;
}

function formatPlatformActivity(
  activity: PlatformActivitySummary | undefined,
  now: number,
): string[] {
  if (!activity) return [];
  return [
    `Last request: ${
      activity.lastRequestAt !== undefined
        ? formatRelativeTime(activity.lastRequestAt, now)
        : "none yet"
    }`,
    `Last response: ${
      activity.lastResponseAt !== undefined
        ? formatRelativeTime(activity.lastResponseAt, now)
        : "none yet"
    }`,
  ];
}

function hasRecentActivity(
  status: MessagingPlatformStatus,
  observedAt: number | undefined,
): boolean {
  // Suspended/errored platforms shouldn't blink even if a stale activity
  // timestamp is hanging around — the dot is a status indicator first.
  if (status.health !== "enabled" && status.health !== "degraded") return false;
  return Boolean(observedAt);
}

function isConnecting(status: DisplayPlatformStatus): boolean {
  return status.health === "unknown" && !status.runtimeStatusMissing;
}

function platformHealthLabel(status: DisplayPlatformStatus): string {
  if (plannedReconnect(status)) return "Reconnecting";
  return status.health === "unknown" && status.runtimeStatusMissing
    ? "Status unavailable"
    : HEALTH_LABEL[status.health];
}

function dotTone(
  health: MessagingPlatformHealth,
): "ok" | "warning" | "error" | "suspended" {
  switch (health) {
    case "enabled":
      return "ok";
    case "degraded":
      return "warning";
    case "suspended":
      return "suspended";
    case "errored":
      return "error";
    case "unknown":
      return "suspended";
  }
}

function inferMessagingEnabled(
  statuses: readonly MessagingPlatformStatus[],
): boolean {
  return statuses.some((status) => status.health !== "suspended");
}

function buildStatusSummary(
  statuses: readonly DisplayPlatformStatus[],
  messagingOn: boolean,
  activeCount: number,
): string {
  const counts = statuses.reduce<Record<MessagingPlatformHealth, number>>(
    (acc, status) => {
      acc[status.health] += 1;
      return acc;
    },
    { degraded: 0, enabled: 0, errored: 0, suspended: 0, unknown: 0 },
  );
  if (!messagingOn) {
    return `${statuses.length} configured platform${statuses.length === 1 ? "" : "s"} off`;
  }
  const reconnecting = statuses.filter((status) => plannedReconnect(status)).length;
  const errored = counts.errored - reconnecting;
  const parts = [
    counts.enabled > 0 ? `${counts.enabled} online` : undefined,
    counts.degraded > 0 ? `${counts.degraded} degraded` : undefined,
    reconnecting > 0 ? `${reconnecting} reconnecting` : undefined,
    errored > 0 ? `${errored} errored` : undefined,
    counts.suspended > 0 ? `${counts.suspended} suspended` : undefined,
    statuses.some(isConnecting) ? "Connecting" : undefined,
    statuses.some((status) => status.health === "unknown" && status.runtimeStatusMissing)
      ? "Status unavailable"
      : undefined,
    activeCount > 0 ? `${activeCount} active` : undefined,
  ].filter((part): part is string => Boolean(part));
  return parts.length > 0 ? parts.join(", ") : "Status unavailable";
}

function formatPlatformSubline(
  status: DisplayPlatformStatus,
  now: number,
): string {
  if (status.health === "enabled") {
    return status.lastActivityAt
      ? `Last activity ${formatRelativeTime(status.lastActivityAt, now)}`
      : status.detail ?? status.account ?? "Listening";
  }
  if (status.health === "degraded") {
    const firstReason = status.degradationReasons?.[0];
    return firstReason
      ? formatDegradationReason(firstReason, now)
      : status.reason ?? "Temporarily constrained";
  }
  const reconnect = plannedReconnect(status);
  if (reconnect) return formatPlannedReconnect(reconnect, now);
  if (status.health === "errored") {
    return status.reason ?? "Connection error";
  }
  if (status.health === "suspended") {
    return status.reason ?? "Configured, currently suspended";
  }
  return status.runtimeStatusMissing ? "No runtime status reported" : "Connecting";
}

/** The reasons below a platform's first line, which names a planned retry. */
function formatPlatformReasons(status: DisplayPlatformStatus, now: number): string[] {
  const reconnect = plannedReconnect(status);
  const reasons = (status.degradationReasons ?? []).filter((reason) => reason !== reconnect);
  return [
    ...(reconnect
      ? [`Down since ${formatClockTime(reconnect.startedAt)}${formatAttempt(reconnect.attemptCount)}`]
      : []),
    ...formatDegradationReasons(reasons, now),
  ];
}

function formatPlannedReconnect(
  reason: MessagingReconnectingDegradationReason,
  now: number,
): string {
  // Another machine's status names no time: its clock is not this one.
  if (reason.nextAttemptAt === undefined) return "Reconnecting";
  return reason.nextAttemptAt > now
    ? `Reconnecting, next try in ${formatRemaining(reason.nextAttemptAt, now)}`
    : "Reconnecting now";
}

function formatDegradationReasons(
  reasons: readonly MessagingDegradationReason[],
  now = Date.now(),
): string[] {
  return reasons.map((reason) => formatDegradationReason(reason, now));
}

function formatDegradationReason(
  reason: MessagingDegradationReason,
  now: number,
): string {
  const scopeLabel = reason.scope?.label ? ` (${reason.scope.label})` : "";
  const started = `since ${formatClockTime(reason.startedAt)}`;
  const remaining = "expiresAt" in reason && reason.expiresAt
    ? `, ${formatRemaining(reason.expiresAt, now)} remaining`
    : "";
  switch (reason.kind) {
    case "rate-limited":
      return `Rate limited${scopeLabel}; ${started}${remaining}${formatRetry(reason.retryAfterMs)}`;
    case "reconnecting":
      return `Reconnecting${formatAttempt(reason.attemptCount)}; ${started}${reason.lastFailureReason ? `: ${reason.lastFailureReason}` : ""}`;
    case "missing-permission":
      return `Missing permission${reason.permission ? `: ${reason.permission}` : ""}; ${started}`;
    case "warning":
      return `${reason.message ?? `Warning${scopeLabel}`}; ${started}${remaining}`;
  }
}

function formatRetry(retryAfterMs: number | undefined): string {
  if (retryAfterMs === undefined) return "";
  const seconds = Math.max(1, Math.ceil(retryAfterMs / 1000));
  return `; retrying in ${seconds}s`;
}

function formatAttempt(attemptCount: number | undefined): string {
  return attemptCount === undefined ? "" : ` (attempt ${attemptCount})`;
}

function formatClockTime(at: number): string {
  return new Intl.DateTimeFormat(undefined, {
    hour: "numeric",
    minute: "2-digit",
  }).format(new Date(at));
}

function formatRelativeTime(at: number, now: number): string {
  const seconds = Math.max(1, Math.round((now - at) / 1000));
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  return `${hours}h ago`;
}

function formatRemaining(expiresAt: number, now: number): string {
  const seconds = Math.max(0, Math.ceil((expiresAt - now) / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.ceil(seconds / 60);
  return `${minutes}m`;
}
