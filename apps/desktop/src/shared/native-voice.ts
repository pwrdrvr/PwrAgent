import type { AppServerPendingRequestNotification } from "@pwragent/shared/contracts/normalized-app-server";
import type {
  VoiceCameraRequest, VoiceCameraFrame, VoiceCameraObservation, VoiceCameraCue, VoiceCameraSkipped,
  VoiceCameraRepeatCheck, VoiceCameraRepeatVerdict,
} from "./native-voice-camera";
import type { AgentEvent, SubmitServerRequestRequest } from "@pwragent/shared/contracts/agent";
import type { OperatorFocusSnapshot } from "@pwragent/shared/contracts/star-map-tools";

/** Window-local voice ownership. No credentials or service URLs cross IPC. */
export const NATIVE_VOICE_CAPABILITY_CHANNEL = "native-voice:capability";
export const NATIVE_VOICE_START_CHANNEL = "native-voice:start";
export const NATIVE_VOICE_STOP_CHANNEL = "native-voice:stop";
export const NATIVE_VOICE_TEXT_CHANNEL = "native-voice:text";
export const NATIVE_VOICE_EVENT_CHANNEL = "native-voice:event";
/** Agent name stored on legacy Voice manager threads. */
export const VOICE_MANAGER_AGENT_NAME = "Voice manager";
export const NATIVE_VOICE_RESPOND_CHANNEL = "native-voice:respond";
/** Main window → main: what the operator is looking at, for `read_operator_focus`. */
export const OPERATOR_FOCUS_PUBLISH_CHANNEL = "operator-focus:publish";

/**
 * `thread` talks to the thread whose composer started it and ends when the
 * operator leaves that thread. `director` uses a private worker and survives navigation.
 */
export type NativeVoiceMode = "thread" | "director";

export type NativeVoiceCapability = {
  available: boolean;
  reason?: string;
  /** Whether Settings lets this session send camera frames to a decision model. */
  camera?: { available: boolean; reason?: string };
};
export type NativeVoiceStart = { sessionId: string; sdp: string } & (
  | { mode?: "thread"; threadId: string }
  | { mode: "director"; threadId?: never }
);
export type NativeVoiceTarget = { sessionId: string };
/**
 * What ended a session, as the renderer saw it. Main logs it beside the stop,
 * so "voice ended" always names a control, a rule, or a failure.
 */
export const NATIVE_VOICE_STOP_CAUSES = [
  "end-button", "close-button", "retry-button", "masthead-mic", "composer-mic", "shortcut",
  "thread-left", "muted-idle", "away", "failure", "backend-closed", "window-closed",
] as const;
export type NativeVoiceStopCause = typeof NATIVE_VOICE_STOP_CAUSES[number];
export type NativeVoiceStop = NativeVoiceTarget & { cause?: NativeVoiceStopCause };
export function isNativeVoiceStopCause(value: unknown): value is NativeVoiceStopCause {
  return NATIVE_VOICE_STOP_CAUSES.some((cause) => cause === value);
}
export type NativeVoiceResponse = NativeVoiceTarget & Pick<SubmitServerRequestRequest, "requestId" | "response">;
export type NativeVoiceText = NativeVoiceTarget & { text: string };
export type { NativeVoiceAction } from "@pwragent/shared/native-voice-action";
import type { NativeVoiceAction } from "@pwragent/shared/native-voice-action";
export type NativeVoiceEvent = { sessionId: string } & (
  | { type: "sdp"; sdp: string }
  | { type: "started"; version: string }
  | { type: "transcript"; role: string; text: string; done: boolean }
  | ({ type: "action" } & NativeVoiceAction)
  | { type: "turn"; active: boolean }
  | { type: "request"; request?: AppServerPendingRequestNotification }
  | { type: "draining" }
  | { type: "closed"; reason?: string }
  | { type: "error"; message: string }
);
export type NativeVoiceApi = {
  nativeVoiceCapability: () => Promise<NativeVoiceCapability>;
  startNativeVoice: (request: NativeVoiceStart) => Promise<void>;
  stopNativeVoice: (request: NativeVoiceStop) => Promise<void>;
  sendNativeVoiceText: (request: NativeVoiceText) => Promise<void>;
  onNativeVoiceEvent: (callback: (event: NativeVoiceEvent) => void) => () => void;
  sendNativeVoiceCameraCue?: (request: VoiceCameraCue) => Promise<void>;
  setNativeVoiceCamera?: (request: VoiceCameraRequest) => Promise<void>;
  analyzeNativeVoiceCamera?: (request: VoiceCameraFrame) => Promise<VoiceCameraObservation | VoiceCameraSkipped | undefined>;
  /** Before a gesture already sent is sent again, ask Clef whether the voice has moved on since. */
  checkNativeVoiceCameraRepeat?: (request: VoiceCameraRepeatCheck) => Promise<VoiceCameraRepeatVerdict | VoiceCameraSkipped | undefined>;
  respondToNativeVoice?: (request: NativeVoiceResponse) => Promise<void>;
  publishOperatorFocus?: (focus: OperatorFocusSnapshot) => Promise<void>;
  /**
   * The window's backend event stream. Voice reads only the turn lifecycle
   * of its own thread, to know when a muted session has finished its reply.
   */
  onAgentEvent?: (callback: (event: AgentEvent) => void) => () => void;
};
