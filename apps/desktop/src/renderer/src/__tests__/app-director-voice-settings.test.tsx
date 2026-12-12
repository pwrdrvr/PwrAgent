import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { DesktopSettingsSnapshot } from "@pwragent/shared/contracts/settings";
import type { NativeVoiceApi, NativeVoiceEvent } from "../../../shared/native-voice";
import type { DesktopApi } from "../lib/desktop-api";
import { DIRECTOR_VOICE_SLOW_CONNECT_MS } from "../features/native-voice/DirectorVoice";
import { App } from "../App";

type SettingsProps = { initialSection?: string; initialSubsection?: string };

const settingsProps: SettingsProps[] = [];

// The real screen needs a full settings snapshot. What this file pins is the
// route App hands Settings when the voice panel asks for its settings.
vi.mock("../features/settings/SettingsScreen", () => ({
  SettingsScreen: (props: SettingsProps) => {
    settingsProps.push(props);
    return <div data-testid="settings-screen">{props.initialSection ?? "general"}</div>;
  },
}));

afterEach(() => {
  cleanup();
  settingsProps.length = 0;
  vi.unstubAllGlobals();
  delete (navigator as { mediaDevices?: unknown }).mediaDevices;
  delete (window as Window & { pwragent?: DesktopApi }).pwragent;
});

function installDesktopApi(): DesktopApi & NativeVoiceApi {
  const listeners = new Set<(event: NativeVoiceEvent) => void>();
  const track = { stop: vi.fn(), onended: null, enabled: true };
  const stream = { getTracks: () => [track], getAudioTracks: () => [track] };
  const peer = {
    connectionState: "connected", iceGatheringState: "complete", localDescription: { sdp: "v=0\r\nsample" },
    addTransceiver: () => ({ sender: { replaceTrack: vi.fn(async () => {}) } }), createDataChannel: vi.fn(),
    createOffer: vi.fn(async () => ({ type: "offer", sdp: "v=0\r\nsample" })),
    setLocalDescription: vi.fn(async () => {}), close: vi.fn(), ontrack: null, onconnectionstatechange: null,
  };
  const audio = { srcObject: null, pause: vi.fn(), removeAttribute: vi.fn(), autoplay: false };
  vi.stubGlobal("MediaStream", class MediaStream {});
  vi.stubGlobal("RTCPeerConnection", class Peer { constructor() { return peer; } });
  vi.stubGlobal("Audio", class Audio { constructor() { return audio; } });
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: { getUserMedia: vi.fn(async () => stream) },
  });
  const api = {
    platform: "darwin",
    readSettings: async () => ({
      snapshot: {
        general: {
          appearance: {
            theme: { value: "system", source: "default" },
            darkTheme: { value: "tangerine-dark", source: "default" },
            lightTheme: { value: "tangerine-light", source: "default" },
            themedDockIcon: { value: true, source: "default" },
            terminalMinimumContrast: { value: false, source: "default" },
            calmMotion: { value: false, source: "default" },
            density: { value: "mission-control", source: "default" },
            sidebarTextSize: { value: "md", source: "default" },
            transcriptTextSize: { value: "md", source: "default" },
          },
        },
        onboarding: { completed: { value: true, source: "default" } },
        imageUploads: { pastedImageMaxPatches: { value: 1536, source: "default" } },
        experimental: { fullAccessRiskWarningDismissed: { value: false, source: "default" } },
      } as DesktopSettingsSnapshot,
    }),
    onAgentEvent: () => () => undefined,
    nativeVoiceCapability: vi.fn(async () => ({ available: true, camera: { available: true } })),
    // Main never answers, so the session stays connecting.
    startNativeVoice: vi.fn(() => new Promise<void>(() => {})),
    stopNativeVoice: vi.fn(async () => {}),
    sendNativeVoiceText: vi.fn(async () => {}),
    onNativeVoiceEvent: (listener: (event: NativeVoiceEvent) => void) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    respondToNativeVoice: vi.fn(async () => {}),
  } as unknown as DesktopApi & NativeVoiceApi;
  Object.defineProperty(window, "pwragent", { configurable: true, value: api });
  return api;
}

// PWR-549's slow-connect state offers "Voice settings" only when the window
// passes the panel a way to open them; the main window opens AI Providers →
// Codex, where the sign-in and runtime realtime voice depends on live.
it("opens AI Providers → Codex from the main window's stalled director voice", async () => {
  const api = installDesktopApi();
  render(<App />);
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    // ⌘⇧Space, the operator's way in.
    await act(async () => {
      fireEvent.keyDown(window, { code: "Space", key: " ", metaKey: true, shiftKey: true });
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(api.startNativeVoice).toHaveBeenCalledOnce();
    const panel = screen.getByRole("region", { name: "Director voice" });
    await act(async () => { await vi.advanceTimersByTimeAsync(DIRECTOR_VOICE_SLOW_CONNECT_MS - 1); });
    expect(within(panel).queryByRole("button", { name: "Voice settings" })).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(within(panel).getByTestId("director-voice-slow")).toHaveTextContent("Still connecting.");
    await act(async () => {
      fireEvent.click(within(panel).getByRole("button", { name: "Voice settings" }));
      await vi.advanceTimersByTimeAsync(0);
    });
    await act(async () => {
      fireEvent.click(within(panel).getByRole("button", { name: "Close director voice" }));
      await vi.advanceTimersByTimeAsync(0);
    });
  } finally {
    vi.useRealTimers();
  }

  expect(await screen.findByTestId("settings-screen")).toHaveTextContent("models");
  expect(settingsProps.at(-1)).toMatchObject({ initialSection: "models", initialSubsection: "codex" });
});
