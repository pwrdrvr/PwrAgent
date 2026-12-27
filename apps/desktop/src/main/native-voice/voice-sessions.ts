import { getDesktopBackendRegistry } from "../app-server/backend-registry";
import { NativeVoiceSessionManager } from "../codex-app-server/native-voice-session";
import { microphoneUse } from "./microphone-use";

/**
 * The one live voice session of this process. Windows here and phones that
 * are paired with this computer share it, so whoever is first keeps it.
 */
export const voiceSessions = new NativeVoiceSessionManager(
  (threadId) => getDesktopBackendRegistry().acquireNativeVoiceBackend(threadId),
  (emit) => getDesktopBackendRegistry().acquireDirectorVoiceBackend(emit),
);

export const nativeVoiceBusy = (): boolean => voiceSessions.active;
export const voiceServiceBusy = (): boolean => voiceSessions.active || microphoneUse.dictation;
