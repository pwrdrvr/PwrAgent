import { cameraCueLabel, VoiceCameraButton, VoiceCameraDock } from "./VoiceCameraButton";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { isRemoteFederationTarget } from "@pwragent/shared/contracts/federation";
import type { AppServerMcpElicitationRequestNotification, AppServerPendingRequestNotification, AppServerToolRequestUserInputNotification } from "@pwragent/shared/contracts/normalized-app-server";
import { buildPendingRequestActions, buildPendingRequestApprovalContext } from "@pwragent/shared/pending-request-response";
import {
  type NavigationLaunchpadDraft,
  type NavigationThreadSummary,
} from "@pwragent/shared/contracts/navigation";
import {
  type OperatorFocusFactory,
  type OperatorFocusSnapshot,
  type OperatorFocusView,
} from "@pwragent/shared/contracts/star-map-tools";
import type { NativeVoiceApi, NativeVoiceResponse, NativeVoiceStopCause } from "../../../../shared/native-voice";
import { CloseIcon, CopyIcon, MicIcon } from "../../icons";
import { copyText } from "../../lib/copy-text";
import type { DesktopApi } from "../../lib/desktop-api";
import { formatPrimaryAccel, isPlatformPrimaryAccel } from "../../lib/keyboard-accel";
import { useFloatingPanelRect, type FloatingPanelLimits } from "../../lib/useFloatingPanelRect";
import { tooltipHandlers, useViewportTooltip } from "../../lib/useViewportTooltip";
import { PendingApprovalCard } from "../thread-detail/PendingApprovalCard";
import { PendingMcpInteraction } from "../thread-detail/PendingMcpInteraction";
import { buildMcpElicitationResponse, createMcpElicitationState } from "../thread-detail/mcp-elicitation";
import { PendingQuestionnaire } from "../thread-detail/PendingQuestionnaire";
import {
  buildQuestionnaireResponse,
  createQuestionnaireState,
} from "../thread-detail/questionnaire";
import {
  getWindowNativeVoiceController,
  MUTED_IDLE_END_MS,
  type NativeVoiceController,
  type VoiceView,
} from "./native-voice-controller";
import {
  CUE_DELIVERY_LABEL,
  isVoiceActive,
  useNativeVoice,
  VoiceElapsed,
  VoiceFeed,
  VoiceLevelMeter,
  VoiceMicToggle,
  voiceStateLabel,
  VoiceTextInput,
} from "./NativeVoice";

export function directorVoiceShortcutLabel(): string {
  return formatPrimaryAccel("Space", { shift: true });
}

/** ⌘⇧Space on macOS, Ctrl+Shift+Space elsewhere. Live inside text fields: no editing binding uses it. */
export function isDirectorVoiceShortcut(event: KeyboardEvent): boolean {
  return event.code === "Space" && event.shiftKey && !event.altKey && isPlatformPrimaryAccel(event);
}

/**
 * Start or end Director voice. Ending thread
 * voice is left to its own controls: the shortcut must not silently end a
 * conversation the operator started somewhere else.
 */
export function toggleDirectorVoice(
  api: NativeVoiceApi,
  controller: NativeVoiceController,
  /** The control used, logged if this ends the session. */
  cause?: NativeVoiceStopCause,
): Promise<void> {
  const view = controller.getView();
  if (isVoiceActive(view)) {
    return view.mode === "director" && view.status !== "stopping" ? controller.stop(cause) : Promise.resolve();
  }
  return api.respondToNativeVoice ? controller.start(undefined, "director") : Promise.resolve();
}

/** The masthead mic: the always-visible "voice is on" indicator, in every lens. */
/**
 * The mic's hover card: what director voice reaches and a few things to say,
 * because a bare mic gives no hint that it can run the whole fleet.
 */
function DirectorVoiceCard({ live }: { live: boolean }) {
  return (
    <>
      <span className="director-voice-card__header">
        <span className="director-voice-card__title">{live ? "End director voice" : "Director voice"}</span>
        <kbd className="director-voice-card__shortcut">{directorVoiceShortcutLabel()}</kbd>
      </span>
      <span className="director-voice-card__lede">
        Talk to every thread, on this machine and each connected one.
      </span>
      <span className="director-voice-card__section">Try saying</span>
      <ul className="director-voice-card__examples">
        <li>“Summarize the threads that need my attention.”</li>
        <li>“Start a thread on my Mac mini in the docs project to fix the broken links.”</li>
        <li>“Tell this thread to rerun the failing tests.”</li>
        <li>“What is the release thread on the studio machine doing?”</li>
      </ul>
    </>
  );
}

/**
 * The composer's mic where thread voice cannot open: a new-thread launchpad,
 * a peer's thread, or another provider's. It starts director voice, which
 * reads the same focus the window publishes, so it knows which project or
 * thread the operator means.
 */
export function DirectorVoiceComposerToggle({ api, hint }: { api: NativeVoiceApi; hint: string }) {
  const { controller, view } = useNativeVoice(api);
  const live = view.mode === "director" && isVoiceActive(view);
  const elsewhere = isVoiceActive(view) && !live;
  const blocked = elsewhere || view.status === "stopping";
  return (
    <button
      type="button"
      className={`composer__toggle tooltip-target${live ? " is-active" : ""}`}
      aria-label="Voice"
      aria-pressed={live}
      aria-disabled={blocked ? true : undefined}
      data-tooltip={elsewhere
        ? "Voice is on in a thread. End it to start director voice."
        : live ? "End director voice" : hint}
      onClick={() => {
        if (!blocked) void toggleDirectorVoice(api, controller, "composer-mic");
      }}
    >
      <MicIcon size={15} aria-hidden="true" />
    </button>
  );
}

export function DirectorVoiceButton({ api }: { api: NativeVoiceApi }) {
  const { controller, view } = useNativeVoice(api);
  const tooltip = useViewportTooltip({ className: "director-voice-card" });
  const live = view.mode === "director" && isVoiceActive(view);
  const elsewhere = isVoiceActive(view) && !live;
  const content = elsewhere
    ? <span className="director-voice-card__lede">Voice is on in a thread. End it to start director voice.</span>
    : <DirectorVoiceCard live={live} />;
  return (
    <>
      <button
        aria-label="Director voice"
        aria-describedby={tooltip.visible ? tooltip.tooltipId : undefined}
        aria-pressed={live}
        aria-disabled={elsewhere ? true : undefined}
        className={`sidebar__icon-button${live ? " is-active" : ""}`}
        type="button"
        onBlur={tooltip.hide}
        onClick={() => {
          tooltip.hide();
          if (!elsewhere) void toggleDirectorVoice(api, controller, "masthead-mic");
        }}
        onFocus={(event) => tooltip.show(event.currentTarget, content)}
        onMouseEnter={(event) => tooltip.show(event.currentTarget, content)}
        onMouseLeave={tooltip.hide}
      >
        <MicIcon size={16} aria-hidden="true" />
      </button>
      {tooltip.tooltipNode}
    </>
  );
}

/** Registers the director shortcut for this window. */
export function useDirectorVoiceShortcut(api: NativeVoiceApi | undefined): void {
  useEffect(() => {
    if (!api?.respondToNativeVoice) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.repeat || !isDirectorVoiceShortcut(event)) return;
      event.preventDefault();
      void toggleDirectorVoice(api, getWindowNativeVoiceController(api), "shortcut");
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [api]);
}

export type DirectorFocusThread = Pick<NavigationThreadSummary, "id" | "source" | "title" | "federation">;
export type DirectorFocusLaunchpad = Pick<
  NavigationLaunchpadDraft,
  "directoryKey" | "directoryLabel" | "federationTarget" | "backend" | "model" | "reasoningEffort" | "executionMode" | "workMode"
>;

/**
 * What the operator is looking at. A launchpad is reported only with no
 * thread selected, and never its draft text: settings only.
 */
export function operatorFocusFor(params: {
  view: OperatorFocusView;
  lens?: string;
  thread?: DirectorFocusThread;
  launchpad?: DirectorFocusLaunchpad;
}): OperatorFocusSnapshot {
  const thread = params.thread;
  const target = thread?.federation?.ref.target;
  const instanceId = target && isRemoteFederationTarget(target) ? target.instanceId : undefined;
  const launchpad = thread ? undefined : params.launchpad;
  const launchpadTarget = launchpad?.federationTarget;
  return {
    view: params.view,
    ...(params.lens ? { lens: params.lens } : {}),
    ...(launchpad
      ? {
          launchpad: {
            projectKey: launchpad.directoryKey,
            projectLabel: launchpad.directoryLabel.slice(0, 500),
            ...(launchpadTarget && isRemoteFederationTarget(launchpadTarget)
              ? { instanceId: launchpadTarget.instanceId }
              : {}),
            backend: launchpad.backend,
            ...(launchpad.model ? { model: launchpad.model } : {}),
            ...(launchpad.reasoningEffort ? { reasoningEffort: launchpad.reasoningEffort } : {}),
            ...(launchpad.executionMode ? { executionMode: launchpad.executionMode } : {}),
            ...(launchpad.workMode ? { workMode: launchpad.workMode } : {}),
          },
        }
      : {}),
    ...(thread
      ? {
          thread: {
            backend: thread.source,
            threadId: thread.id,
            title: thread.title.slice(0, 500),
            ...(instanceId ? { instanceId } : {}),
            ...(thread.federation?.instanceLabel ? { instanceLabel: thread.federation.instanceLabel } : {}),
          },
        }
      : {}),
  };
}

/**
 * Tell main what the operator is looking at, for `read_operator_focus`.
 * Republishes on window focus so the answer follows the window in use.
 */
export function useOperatorFocusPublisher(api: NativeVoiceApi | undefined, focus: OperatorFocusSnapshot, revision = 0): void {
  const key = JSON.stringify(focus);
  const latest = useRef(focus);
  latest.current = focus;
  useEffect(() => {
    const publish = api?.publishOperatorFocus;
    if (!publish) return;
    const timer = window.setTimeout(() => { void publish(latest.current).catch(() => undefined); }, 150);
    return () => window.clearTimeout(timer);
  }, [api, key, revision]);
  useEffect(() => {
    const publish = api?.publishOperatorFocus;
    if (!publish) return;
    const onFocus = () => { void publish(latest.current).catch(() => undefined); };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [api]);
}

function DirectorRequestCard({ controller, request, sessionId }: {
  controller: NativeVoiceController;
  request: AppServerPendingRequestNotification;
  sessionId: string;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [questions, setQuestions] = useState(() => request.method === "item/tool/requestUserInput" && Array.isArray(request.params.questions)
    ? createQuestionnaireState(request as AppServerToolRequestUserInputNotification) : undefined);
  const [elicitation, setElicitation] = useState(() => request.method === "mcpServer/elicitation/request"
    ? createMcpElicitationState(request as AppServerMcpElicitationRequestNotification) : undefined);
  const respond = async (response: NativeVoiceResponse["response"]) => {
    setBusy(true);
    setError(undefined);
    try {
      await controller.respondToDirectorRequest(sessionId, request.params.requestId, response);
    } catch (error) {
      setError(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="director-voice-panel__request" role="group" aria-label="Director voice is waiting on you">
      {questions ? (
        <PendingQuestionnaire
          busy={busy}
          state={questions}
          onChange={setQuestions}
          onSubmit={(state) => respond(buildQuestionnaireResponse(state))}
        />
      ) : elicitation ? (
        <PendingMcpInteraction
          busy={busy}
          state={elicitation}
          onChange={setElicitation}
          onSubmit={(state, action) => respond(buildMcpElicitationResponse(state, action))}
        />
      ) : (
        <PendingApprovalCard
          actions={buildPendingRequestActions(request)}
          busy={busy}
          context={buildPendingRequestApprovalContext(request)}
          request={request}
          onRespond={(action) => respond(action.response)}
        />
      )}
      {error ? <p className="director-voice-panel__request-error" role="alert">{error}</p> : null}
    </div>
  );
}

const PANEL_LIMITS: FloatingPanelLimits = { minWidth: 300, minHeight: 240, topReserve: 44 };
const PANEL_EDGE = 16;
/** A docked panel's gap to the window edges and to what it docks above. */
const DOCK_EDGE = 8;
const DOCK_MAX_HEIGHT = 360;
/** Connecting this long, the panel offers Retry instead of a silent spinner. */
export const DIRECTOR_VOICE_SLOW_CONNECT_MS = 8_000;

type DirectorVoicePanelProps = {
  api: NativeVoiceApi;
  desktopApi?: Pick<DesktopApi, "copyText">;
  focus?: DirectorFocusThread;
  launchpad?: Pick<NavigationLaunchpadDraft, "directoryLabel">;
  factoryFocus?: OperatorFocusFactory;
  /**
   * Docked across the bottom of a narrow window instead of floating: full
   * width, its bottom `bottomInset` pixels above the window's bottom edge so
   * it never covers a pinned action bar. No drag and no resize.
   */
  dock?: { bottomInset: number };
  /** Opens voice settings; offered beside Retry when connecting stalls. */
  onOpenSettings?: () => void;
};

/**
 * Director voice: a panel the operator can drag by its header and resize
 * from its corner, remembered between sessions. It is a working surface, not
 * a notice. It holds the conversation, the tool receipts, the typed input,
 * and any question the Voice manager is waiting on.
 *
 * The panel outlives the session. When voice ends on its own (muted after a
 * reply, or a failure, which also arrives as an ordinary notice through
 * `useNativeVoiceNotices`), the transcript stays with the clock stopped
 * until the operator closes it or starts again. Three controls, three
 * intents: mute stops the director hearing the room, End stops the session
 * and keeps the transcript, and Close ends a live session and closes it.
 *
 * Mounted for the window's life; its geometry, tooltips and request watch
 * exist only while the panel is open.
 */
export function DirectorVoicePanel(props: DirectorVoicePanelProps) {
  const { controller, view } = useNativeVoice(props.api);
  const [shown, setShown] = useState<ShownDirectorVoice>();
  const closing = useRef(false);
  // A Retry waits for main to acknowledge the stuck session's stop before it
  // starts again. Close, or the panel going away, cancels that start.
  const pendingRetry = useRef<object | undefined>(undefined);
  useEffect(() => () => { pendingRetry.current = undefined; }, []);
  useEffect(() => controller.subscribe((next) => {
    const live = next.mode === "director" && isVoiceActive(next) && next.sessionId !== undefined;
    if (live) {
      setShown({ view: next });
      return;
    }
    const endedAt = Date.now();
    const closed = closing.current;
    closing.current = false;
    setShown((current) => {
      if (!current) return current;
      if (current.endedAt !== undefined) {
        // A cue receipt can settle after the session ended; the kept
        // transcript takes the settled state rather than "sending…".
        return next.mode === "director" && next.sessionId === current.view.sessionId
          && next.cameraCues !== undefined && next.cameraCues !== current.view.cameraCues
          ? { ...current, view: { ...current.view, cameraCues: next.cameraCues } }
          : current;
      }
      // The last live view keeps the transcript; a failure clears the
      // controller's own view before the operator has read it.
      return closed ? undefined : { view: current.view, endedAt };
    });
  }), [controller]);
  if (!shown?.view.sessionId) return null;
  return (
    <OpenDirectorVoicePanel
      {...props}
      controller={controller}
      endedAt={shown.endedAt}
      // Another session (thread voice) is open: starting again would be refused.
      otherVoiceActive={isVoiceActive(view)}
      onClose={() => {
        pendingRetry.current = undefined;
        if (shown.endedAt !== undefined) {
          setShown(undefined);
          return;
        }
        closing.current = true;
        if (view.status !== "stopping") void controller.stop("close-button");
      }}
      onEnd={() => {
        if (view.status !== "stopping") void controller.stop("end-button");
      }}
      onRetry={() => {
        const retry = {};
        pendingRetry.current = retry;
        void controller.stop("retry-button").then(() => {
          // Closed meanwhile, or a newer Retry owns the restart; and never
          // toggle off a session something else started in the meantime.
          if (pendingRetry.current !== retry) return;
          pendingRetry.current = undefined;
          if (isVoiceActive(controller.getView())) return;
          return toggleDirectorVoice(props.api, controller);
        });
      }}
      sessionId={shown.view.sessionId}
      view={shown.endedAt === undefined ? shown.view : { ...shown.view, status: "idle", muted: false }}
    />
  );
}

type ShownDirectorVoice = { view: VoiceView; endedAt?: number };

const MUTED_IDLE_END_SECONDS = Math.round(MUTED_IDLE_END_MS / 1000);

/**
 * The panel's state, on its own row under the header. The labels differ
 * widely in width; on the header row the longest one squeezed the title
 * and, at narrow widths, pushed the controls off the panel. Here only the
 * muted consequence yields, by ellipsis.
 */
function DirectorVoiceState({ action, controller, ended, view }: {
  /** End while live, Start again once ended: it acts on the session this row describes. */
  action?: ReactNode;
  controller: NativeVoiceController;
  ended: boolean;
  view: VoiceView;
}) {
  const live = !ended && view.status === "listening" && !view.muted;
  const muted = !ended && view.status === "listening" && view.muted;
  const label = ended
    ? view.endedAfterAway ? "Ended while you were away" : view.endedAfterReply ? "Ended after the reply" : "Voice ended"
    : (view.directorRetiringAfterError && view.status === "error") || (view.status === "stopping" && view.audioEndedAt) ? "Finishing Director request…"
    : live ? "Microphone live" : muted ? "Muted" : voiceStateLabel(view);
  return (
    <p
      className={live ? "director-voice-panel__state director-voice-panel__state--live" : "director-voice-panel__state"}
      role="status"
      aria-label="Voice status"
    >
      <span className="director-voice-panel__state-dot" aria-hidden="true" />
      <span className="director-voice-panel__state-label">{label}</span>
      {live ? <VoiceLevelMeter controller={controller} /> : null}
      {muted ? (
        <>
          <span className="director-voice-panel__state-sep" aria-hidden="true">·</span>
          <span className="director-voice-panel__state-detail">ends {MUTED_IDLE_END_SECONDS}s after the reply</span>
        </>
      ) : null}
      {action}
    </p>
  );
}

/** The panel's tooltips portal to the body, so they carry the panel's layer. */
const PANEL_TOOLTIP_CLASS = "viewport-tooltip director-voice-panel__tooltip";

function OpenDirectorVoicePanel({
  api, controller, desktopApi, dock, endedAt, factoryFocus, focus, launchpad, onClose, onEnd, onOpenSettings, onRetry, otherVoiceActive, sessionId, view,
}: DirectorVoicePanelProps & {
  controller: NativeVoiceController;
  endedAt?: number;
  onClose: () => void;
  /** Ends the session and keeps the panel, with its transcript. */
  onEnd: () => void;
  /** Ends a stuck session and starts a fresh one, unless the panel closes first. */
  onRetry: () => void;
  otherVoiceActive: boolean;
  sessionId: string;
  view: VoiceView;
}) {
  const request = view.pendingRequest;
  const tooltip = useViewportTooltip({ className: PANEL_TOOLTIP_CLASS });
  const { rect, moveHandleProps, resizeHandleProps } = useFloatingPanelRect({
    storageKey: "pwragent:director-voice-panel",
    limits: PANEL_LIMITS,
    // Top right, below the title strip: the notice stack owns the bottom-left
    // corner and draws over this panel, and the composer owns the bottom.
    initial: (viewport) => {
      const width = 400;
      const height = Math.min(520, viewport.height - PANEL_LIMITS.topReserve - PANEL_EDGE);
      return { x: viewport.width - width - PANEL_EDGE, y: PANEL_LIMITS.topReserve, width, height };
    },
  });
  const ended = endedAt !== undefined;
  const listening = view.status === "listening";
  const endHadFocus = useRef(false);
  const retryHadFocus = useRef(false);
  // Still checking or connecting after a while: say so and offer Retry. The
  // flag is keyed to the session, so a retried session starts unflagged.
  const connectingSession = !ended && (view.status === "checking" || view.status === "connecting") ? sessionId : undefined;
  const [slowSession, setSlowSession] = useState<string>();
  useEffect(() => {
    if (connectingSession === undefined) return undefined;
    const timer = window.setTimeout(() => setSlowSession(connectingSession), DIRECTOR_VOICE_SLOW_CONNECT_MS);
    return () => window.clearTimeout(timer);
  }, [connectingSession]);
  const slow = connectingSession !== undefined && slowSession === connectingSession;
  // What "this" means to the voice, so it describes the window, never an
  // action. It follows the window live, so it goes when the session ends.
  const looking = ended ? undefined : factoryFocus
    ? `Looking at: Factory${factoryFocus.repository ? ` · ${factoryFocus.repository}` : ""}${factoryFocus.focusedPr ? ` · PR #${factoryFocus.focusedPr.number}${factoryFocus.focusedPr.title ? ` — ${factoryFocus.focusedPr.title}` : ""}` : ` · ${factoryFocus.mode}`}`
    : focus
      ? `Looking at: ${focus.title || "Untitled thread"}${focus.federation?.instanceLabel ? ` on ${focus.federation.instanceLabel}` : ""}`
      : launchpad ? `Looking at: new thread in ${launchpad.directoryLabel}` : "Looking at: no thread";
  const transcript = [
    ...view.transcript.map((row) => ({ seq: row.seq, line: `${row.role === "user" ? "You" : "Director"}: ${row.text}` })),
    ...(view.cameraCues ?? []).map((row) => ({ seq: row.seq, line: `[camera: ${cameraCueLabel(row.cue)}, ${CUE_DELIVERY_LABEL[row.delivery]}]` })),
  ]
    .sort((left, right) => left.seq - right.seq)
    .map((row) => row.line)
    .join("\n");
  return (
    <section
      className={dock ? "director-voice-panel director-voice-panel--docked" : "director-voice-panel"}
      aria-label="Director voice"
      style={dock
        ? {
          left: DOCK_EDGE,
          right: DOCK_EDGE,
          bottom: dock.bottomInset + DOCK_EDGE,
          height: `min(${DOCK_MAX_HEIGHT}px, calc(100vh - ${dock.bottomInset + DOCK_EDGE * 2 + PANEL_LIMITS.topReserve}px))`,
        }
        : { left: rect.x, top: rect.y, width: rect.width, height: rect.height }}
    >
      <header className="director-voice-panel__head" {...(dock ? {} : moveHandleProps)}>
        <p className="director-voice-panel__title">Director voice</p>
        <VoiceElapsed since={view.liveSince} until={view.audioEndedAt ?? endedAt} />
        <div className="director-voice-panel__actions">
          {!ended ? <VoiceMicToggle controller={controller} tooltipClassName={PANEL_TOOLTIP_CLASS} view={view} /> : null}
          {!ended ? <VoiceCameraButton controller={controller} tooltipClassName={PANEL_TOOLTIP_CLASS} view={view} /> : null}
          <button
            className="app-notice-toast__icon-button"
            type="button"
            aria-label="Copy transcript"
            {...tooltipHandlers(tooltip, "Copy transcript")}
            onClick={() => {
              void copyText(["Director voice", looking, transcript].filter(Boolean).join("\n"), desktopApi);
            }}
          >
            <CopyIcon size={13} aria-hidden="true" />
          </button>
          <button
            className="app-notice-toast__icon-button"
            type="button"
            aria-label="Close director voice"
            {...tooltipHandlers(tooltip, ended ? "Close director voice" : "Close. Ends director voice.")}
            onClick={() => {
              tooltip.hide();
              onClose();
            }}
          >
            <CloseIcon size={13} aria-hidden="true" />
          </button>
        </div>
      </header>
      <DirectorVoiceState
        action={ended ? (
          otherVoiceActive ? null : (
            <button
              ref={(node) => {
                if (node && endHadFocus.current) {
                  endHadFocus.current = false;
                  node.focus();
                }
              }}
              className="button button--ghost director-voice-panel__session director-voice-panel__session--start"
              type="button"
              onClick={() => { void toggleDirectorVoice(api, controller); }}
            >
              <MicIcon size={13} aria-hidden="true" />
              Start again
            </button>
          )
        ) : (
          <button
            ref={(node) => {
              if (node && retryHadFocus.current) {
                retryHadFocus.current = false;
                node.focus();
              }
            }}
            className="button button--ghost director-voice-panel__session"
            type="button"
            aria-label="End director voice"
            // Not `disabled`: that drops focus to <body> mid-stop. Start
            // again takes focus when it replaces this button.
            aria-disabled={view.status === "stopping" ? true : undefined}
            {...tooltipHandlers(tooltip, "End the session. The transcript stays.")}
            onClick={(event) => {
              tooltip.hide();
              if (view.status === "stopping") return;
              endHadFocus.current = event.currentTarget === document.activeElement;
              onEnd();
            }}
          >
            <span className="director-voice-panel__session-stop" aria-hidden="true" />
            End
          </button>
        )}
        controller={controller}
        ended={ended}
        view={view}
      />
      {slow ? (
        <p className="director-voice-panel__slow" data-testid="director-voice-slow">
          <span className="director-voice-panel__slow-text">Still connecting.</span>
          <button
            className="button button--secondary director-voice-panel__slow-action"
            type="button"
            onClick={(event) => {
              retryHadFocus.current = event.currentTarget === document.activeElement;
              onRetry();
            }}
          >
            Retry
          </button>
          {onOpenSettings ? (
            <button className="button button--ghost director-voice-panel__slow-action" type="button" onClick={onOpenSettings}>
              Voice settings
            </button>
          ) : null}
        </p>
      ) : null}
      {looking ? (
        // One line: a long PR title ends in an ellipsis, and the whole scope
        // is in the tooltip.
        <p className="director-voice-panel__focus" {...tooltipHandlers(tooltip, looking)}>{looking}</p>
      ) : null}
      {!ended && request ? (
        <DirectorRequestCard
          key={`${sessionId}:${request.params.requestId}`}
          controller={controller}
          request={request}
          sessionId={sessionId}
        />
      ) : null}
      <div className="director-voice-panel__feed">
        <VoiceFeed view={view} scrollParent assistant="Director" desktopApi={desktopApi} />
      </div>
      {/* A sibling of the feed, never inside it: the camera holds one place
          while the transcript scrolls above it. */}
      <VoiceCameraDock
        controller={controller}
        onCopyDiagnostics={(text) => { void copyText(text, desktopApi); }}
        tooltipClassName={PANEL_TOOLTIP_CLASS}
        view={view}
      />
      {listening ? <VoiceTextInput controller={controller} recipient="director" sendLabel="Send" /> : null}
      {dock ? null : (
        <button
          className="director-voice-panel__grip"
          type="button"
          aria-label="Resize director voice"
          {...tooltipHandlers(tooltip, "Drag, or use the arrow keys, to resize")}
          {...resizeHandleProps}
        />
      )}
      {tooltip.tooltipNode}
    </section>
  );
}
