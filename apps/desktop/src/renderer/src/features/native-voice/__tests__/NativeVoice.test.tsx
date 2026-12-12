import "@testing-library/jest-dom/vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useCallback, useState, type FormEvent } from "react";
import type { NativeVoiceApi, NativeVoiceCapability } from "../../../../../shared/native-voice";
import { NativeVoiceBar, NativeVoiceToggle, threadVoiceTarget, useNativeVoiceNotices } from "../NativeVoice";
import {
  DIRECTOR_VOICE_SLOW_CONNECT_MS, DirectorVoiceButton, DirectorVoiceComposerToggle, DirectorVoicePanel, operatorFocusFor, toggleDirectorVoice,
  useDirectorVoiceShortcut,
} from "../DirectorVoice";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import { AppNoticeToast, type AppNoticeToastNotice } from "../../notifications/AppNoticeToast";
import { getWindowNativeVoiceController, MUTED_IDLE_END_MS, MUTED_STALL_END_MS, type NativeVoiceController } from "../native-voice-controller";
import { cssWithOnlyProperties } from "../../../styles/__tests__/css-property-cascade";
import type { NativeVoiceEvent } from "../../../../../shared/native-voice";

const owners = new Set<NativeVoiceController>();
afterEach(async () => {
  cleanup();
  for (const owner of owners) await owner.stop();
  owners.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function voiceFixture() {
  const listeners = new Set<(event: NativeVoiceEvent) => void>();
  const agentListeners = new Set<(event: AgentEvent) => void>();
  const track = { stop: vi.fn(), onended: null, enabled: true };
  const stream = { getTracks: () => [track], getAudioTracks: () => [track] };
  const capture = vi.fn(async () => stream);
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
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: capture } });
  const api: NativeVoiceApi = {
    nativeVoiceCapability: vi.fn(async () => ({ available: true, camera: { available: true } })),
    startNativeVoice: vi.fn(async (request) => {
      for (const listener of listeners) listener({ type: "started", version: "v3", sessionId: request.sessionId });
    }),
    stopNativeVoice: vi.fn(async () => {}), sendNativeVoiceText: vi.fn(async () => {}),
    onNativeVoiceEvent: (listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    respondToNativeVoice: vi.fn(async () => {}),
    onAgentEvent: (listener) => { agentListeners.add(listener); return () => { agentListeners.delete(listener); }; },
  };
  const owner = getWindowNativeVoiceController(api);
  owners.add(owner);
  const emit = (event: NativeVoiceEvent) => { act(() => { for (const listener of listeners) listener(event); }); };
  const agent = (notification: { method: string; params: Record<string, unknown> }) => {
    act(() => { for (const listener of agentListeners) listener({ backend: "codex", notification } as unknown as AgentEvent); });
  };
  return { api, owner, capture, peer, track, listeners, emit, agent };
}

function Composer({ api, threadId }: { api: NativeVoiceApi; threadId?: string }) {
  return <><NativeVoiceBar api={api} threadId={threadId} /><NativeVoiceToggle api={api} threadId={threadId} /></>;
}

/** The app's notice stack in miniature: voice raises notices, the library draws them. */
function Notices({ api }: { api: NativeVoiceApi }) {
  const [notices, setNotices] = useState<AppNoticeToastNotice[]>([]);
  const show = useCallback((notice: AppNoticeToastNotice) => {
    setNotices((current) => [...current.filter((item) => item.id !== notice.id), notice]);
  }, []);
  const dismiss = useCallback((id: string) => {
    setNotices((current) => current.filter((item) => item.id !== id));
  }, []);
  useNativeVoiceNotices(api, show, dismiss);
  return <>{notices.map((notice) => <AppNoticeToast key={notice.id} notice={notice} onDismiss={() => dismiss(notice.id)} />)}</>;
}

const noticeCard = (id: string) => document.querySelector(`[data-notice-id="${id}"]`);
const directorPanel = () => screen.queryByRole("region", { name: "Director voice" });
const state = () => within(directorPanel()!).getByRole("status", { name: "Voice status" });

async function openTranscript() {
  fireEvent.click(await screen.findByRole("button", { name: "Transcript" }));
  return await screen.findByRole("textbox", { name: "Message voice" });
}

it("adds nothing beside the coding status until the operator opts in", async () => {
  let resolveCapability!: (value: NativeVoiceCapability) => void;
  const capability = new Promise<NativeVoiceCapability>((resolve) => { resolveCapability = resolve; });
  const api: NativeVoiceApi = {
    nativeVoiceCapability: vi.fn(() => capability),
    startNativeVoice: vi.fn(async () => {}),
    stopNativeVoice: vi.fn(async () => {}),
    sendNativeVoiceText: vi.fn(async () => {}),
    onNativeVoiceEvent: vi.fn(() => () => {}),
  };
  render(<><div role="status">Thinking</div><Composer api={api} threadId="sample-thread" /><Notices api={api} /></>);
  owners.add(getWindowNativeVoiceController(api));
  expect(screen.getAllByRole("status")).toHaveLength(1);
  expect(screen.queryByRole("region", { name: "Thread voice" })).not.toBeInTheDocument();
  expect(api.nativeVoiceCapability).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole("button", { name: "Voice" }));
  expect(await screen.findByRole("status", { name: "Voice status" })).toHaveTextContent("Checking voice access");
  resolveCapability({ available: false, reason: "Unsupported sample runtime." });
  // The failure is an ordinary notice with the library's own close button;
  // the voice bar steps aside rather than growing a Dismiss of its own.
  await waitFor(() => expect(noticeCard("native-voice-error")).toHaveTextContent("Unsupported sample runtime."));
  await waitFor(() => expect(screen.queryByRole("region", { name: "Thread voice" })).not.toBeInTheDocument());
  expect(screen.queryByRole("button", { name: "Dismiss" })).not.toBeInTheDocument();
  expect(api.startNativeVoice).not.toHaveBeenCalled();
  expect(getWindowNativeVoiceController(api).hasSession()).toBe(false);
  fireEvent.click(screen.getByRole("button", { name: "Dismiss notice" }));
  expect(noticeCard("native-voice-error")).toBeNull();
});

it("starts thread voice from the composer toggle and shows the microphone as live", async () => {
  const f = voiceFixture();
  render(<Composer api={f.api} threadId="sample-thread" />);
  fireEvent.click(screen.getByRole("button", { name: "Voice" }));
  await waitFor(() => expect(screen.getByRole("status", { name: "Voice status" })).toHaveTextContent("Microphone live"));
  expect(screen.getByRole("status", { name: "Voice status" })).toHaveClass("native-voice__status--live");
  expect(screen.getByRole("button", { name: "Voice" })).toHaveAttribute("aria-pressed", "true");
  expect(vi.mocked(f.api.startNativeVoice).mock.calls[0][0]).toMatchObject({ threadId: "sample-thread", mode: "thread" });

  // The session clock runs from the moment voice went live.
  expect(screen.getByRole("timer")).toHaveTextContent(/^\d+s$/);
  fireEvent.click(screen.getByRole("button", { name: "Mute microphone" }));
  expect(f.track.enabled).toBe(false);
  expect(screen.getByRole("status", { name: "Voice status" })).toHaveTextContent("Muted, ends after the reply");
  fireEvent.click(screen.getByRole("button", { name: "Unmute microphone" }));
  expect(f.track.enabled).toBe(true);
});

// "Ask, mute, listen": muting must not cut the reply off, and must not leave
// a session open (and billing) for hours after the reply.
it("ends a muted session only after its reply and its turn are done", async () => {
  const f = voiceFixture();
  render(<><Composer api={f.api} threadId="sample-thread" /><Notices api={f.api} /></>);
  fireEvent.click(screen.getByRole("button", { name: "Voice" }));
  await waitFor(() => expect(f.owner.getView().status).toBe("listening"));
  const sessionId = vi.mocked(f.api.startNativeVoice).mock.calls[0][0].sessionId;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    f.emit({ sessionId, type: "transcript", role: "user", text: "What is running?", done: true });
    f.agent({ method: "turn/started", params: { threadId: "sample-thread", turn: { id: "sample-turn" } } });
    fireEvent.click(screen.getByRole("button", { name: "Mute microphone" }));

    // A running turn and a reply mid-sentence both hold the session open.
    act(() => { vi.advanceTimersByTime(MUTED_IDLE_END_MS * 4); });
    f.emit({ sessionId, type: "transcript", role: "assistant", text: "Two threads", done: false });
    f.agent({ method: "turn/completed", params: { threadId: "sample-thread", turn: { id: "sample-turn" } } });
    act(() => { vi.advanceTimersByTime(MUTED_IDLE_END_MS * 4); });
    expect(f.api.stopNativeVoice).not.toHaveBeenCalled();

    // Another thread's turn is not this session's.
    f.emit({ sessionId, type: "transcript", role: "assistant", text: "Two threads are running.", done: true });
    f.agent({ method: "turn/started", params: { threadId: "sample-other-thread", turn: { id: "sample-other" } } });
    act(() => { vi.advanceTimersByTime(MUTED_IDLE_END_MS - 1); });
    expect(f.api.stopNativeVoice).not.toHaveBeenCalled();
    act(() => { vi.advanceTimersByTime(1); });
    expect(f.api.stopNativeVoice).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
  await waitFor(() => expect(f.owner.getView().status).toBe("idle"));
  expect(noticeCard("native-voice-ended")).toHaveTextContent("Voice ended after its reply because the microphone was muted.");
});

// A turn blocked on a question, or a reply whose last line never reports
// done, must not hold a muted session open for hours.
it("ends a muted session that stays busy past the stall ceiling", async () => {
  const f = voiceFixture();
  render(<Composer api={f.api} threadId="sample-thread" />);
  fireEvent.click(screen.getByRole("button", { name: "Voice" }));
  await waitFor(() => expect(f.owner.getView().status).toBe("listening"));
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    f.agent({ method: "turn/started", params: { threadId: "sample-thread", turn: { id: "sample-turn" } } });
    fireEvent.click(screen.getByRole("button", { name: "Mute microphone" }));
    await act(async () => { vi.advanceTimersByTime(MUTED_STALL_END_MS - 1); });
    expect(f.api.stopNativeVoice).not.toHaveBeenCalled();
    await act(async () => { vi.advanceTimersByTime(1); });
    expect(f.api.stopNativeVoice).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});

// Turns that began before voice send no turn/started; the composer says so.
it("treats a thread's already-running turn as busy when voice starts", async () => {
  const f = voiceFixture();
  render(<><NativeVoiceBar api={f.api} threadId="sample-thread" /><NativeVoiceToggle api={f.api} threadId="sample-thread" turnRunning /></>);
  fireEvent.click(screen.getByRole("button", { name: "Voice" }));
  await waitFor(() => expect(f.owner.getView().status).toBe("listening"));
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    fireEvent.click(screen.getByRole("button", { name: "Mute microphone" }));
    await act(async () => { vi.advanceTimersByTime(MUTED_IDLE_END_MS * 4); });
    expect(f.api.stopNativeVoice).not.toHaveBeenCalled();
    f.agent({ method: "turn/completed", params: { threadId: "sample-thread", turn: { id: "sample-turn" } } });
    await act(async () => { vi.advanceTimersByTime(MUTED_IDLE_END_MS); });
    expect(f.api.stopNativeVoice).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});

it("keeps an unmuted or re-unmuted session open while it is quiet", async () => {
  const f = voiceFixture();
  render(<Composer api={f.api} threadId="sample-thread" />);
  fireEvent.click(screen.getByRole("button", { name: "Voice" }));
  await waitFor(() => expect(f.owner.getView().status).toBe("listening"));
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    act(() => { vi.advanceTimersByTime(MUTED_IDLE_END_MS * 2); });
    fireEvent.click(screen.getByRole("button", { name: "Mute microphone" }));
    act(() => { vi.advanceTimersByTime(MUTED_IDLE_END_MS - 1); });
    fireEvent.click(screen.getByRole("button", { name: "Unmute microphone" }));
    act(() => { vi.advanceTimersByTime(MUTED_IDLE_END_MS * 2); });
    expect(f.api.stopNativeVoice).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

it("sends voice text by click and Enter without submitting or changing the coding draft", async () => {
  const f = voiceFixture();
  const submitCoding = vi.fn((event: FormEvent) => event.preventDefault());
  const codingKeys = vi.fn();
  render(<form onSubmit={submitCoding} onKeyDown={codingKeys}>
    <input aria-label="Coding draft" defaultValue="Sample unsent coding task" />
    <Composer api={f.api} threadId="sample-thread" />
  </form>);
  fireEvent.click(screen.getByRole("button", { name: "Voice" }));
  const input = await openTranscript();
  expect(document.querySelectorAll("form")).toHaveLength(1);
  fireEvent.change(input, { target: { value: "Sample voice message" } });
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Send to voice" })); });
  fireEvent.change(input, { target: { value: "Another voice message" } });
  await act(async () => {
    expect(fireEvent.keyDown(input, { key: "Enter" })).toBe(false);
    expect(fireEvent.keyDown(input, { key: "Enter", isComposing: true })).toBe(false);
  });
  expect(f.api.sendNativeVoiceText).toHaveBeenCalledTimes(2);
  // Codex reports transcripts only for speech; the typed lines are the operator's.
  expect(screen.getByRole("log", { name: "Voice transcript" })).toHaveTextContent("You: Sample voice messageYou: Another voice message");
  expect(submitCoding).not.toHaveBeenCalled();
  expect(codingKeys).not.toHaveBeenCalled();
  expect(screen.getByRole("textbox", { name: "Coding draft" })).toHaveValue("Sample unsent coding task");
});

it("retains a failed stop across unmount and exposes retry on a non-Codex composer", async () => {
  const f = voiceFixture();
  vi.mocked(f.api.stopNativeVoice).mockRejectedValueOnce(new Error("Sample backend stop failed."));
  const mounted = render(<Composer api={f.api} threadId="sample-first-thread" />);
  fireEvent.click(screen.getByRole("button", { name: "Voice" }));
  await waitFor(() => expect(f.owner.getView().status).toBe("listening"));
  const sessionId = vi.mocked(f.api.startNativeVoice).mock.calls[0][0].sessionId;
  mounted.unmount();
  await waitFor(() => expect(f.owner.getView().status).toBe("stop-error"));
  expect(f.track.stop).toHaveBeenCalled();
  expect(f.peer.close).toHaveBeenCalled();
  expect(f.listeners.size).toBe(0);

  // A replacement API wrapper and a thread without Codex both retain the
  // window owner. Retry targets the original token, never a fresh session.
  const nextApi = { ...f.api };
  expect(getWindowNativeVoiceController(nextApi)).toBe(f.owner);
  const next = render(<Composer api={nextApi} />);
  expect(screen.getByRole("alert")).toHaveTextContent("Sample backend stop failed.");
  expect(screen.queryByRole("button", { name: "Voice" })).not.toBeInTheDocument();
  expect(f.capture).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByRole("button", { name: "End voice" }));
  await waitFor(() => expect(screen.queryByRole("button", { name: "End voice" })).not.toBeInTheDocument());
  expect(f.api.stopNativeVoice).toHaveBeenNthCalledWith(1, { sessionId, cause: "thread-left" });
  expect(f.api.stopNativeVoice).toHaveBeenNthCalledWith(2, { sessionId, cause: "end-button" });
  expect(f.owner.hasSession()).toBe(false);
  next.rerender(<Composer api={nextApi} threadId="sample-next-thread" />);
  fireEvent.click(screen.getByRole("button", { name: "Voice" }));
  await waitFor(() => expect(f.api.startNativeVoice).toHaveBeenCalledTimes(2));
  expect(vi.mocked(f.api.startNativeVoice).mock.calls[1][0].threadId).toBe("sample-next-thread");
  expect(vi.mocked(f.api.startNativeVoice).mock.calls[1][0].sessionId).not.toBe(sessionId);
});

it("keeps director voice through navigation and shows what its tools did", async () => {
  const f = voiceFixture();
  const composer = render(<Composer api={f.api} threadId="sample-first-thread" />);
  render(<DirectorVoicePanel api={f.api} focus={{ id: "sample-first-thread", source: "codex", title: "Sample first thread" }} />);
  await act(async () => { await toggleDirectorVoice(f.api, f.owner); });
  await waitFor(() => expect(f.owner.getView().status).toBe("listening"));
  expect(vi.mocked(f.api.startNativeVoice).mock.calls[0][0]).toMatchObject({ mode: "director" });
  expect(directorPanel()).toHaveTextContent("Looking at: Sample first thread");

  // The composer's toggle cannot start a second session, and leaving the
  // thread does not end director voice.
  expect(screen.getByRole("button", { name: "Voice" })).toHaveAttribute("aria-disabled", "true");
  fireEvent.click(screen.getByRole("button", { name: "Voice" }));
  composer.rerender(<Composer api={f.api} threadId="sample-second-thread" />);
  composer.unmount();
  expect(f.api.stopNativeVoice).not.toHaveBeenCalled();
  expect(f.api.startNativeVoice).toHaveBeenCalledOnce();

  const sessionId = vi.mocked(f.api.startNativeVoice).mock.calls[0][0].sessionId;
  f.emit({ sessionId, type: "transcript", role: "user", text: "Tell the sample thread to rerun its checks.", done: true });
  f.emit({ sessionId, type: "action", tool: "send_message_to_thread", ok: true, target: "Sample second thread", outcome: "queued" });
  f.emit({ sessionId, type: "action", tool: "stop_thread", ok: false });
  const feed = screen.getByRole("log", { name: "Voice transcript" });
  expect(feed).toHaveTextContent("You: Tell the sample thread to rerun its checks.");
  // Calls with nothing said between them fold into one row, as in a thread.
  const tools = within(feed).getByRole("button", { name: "Used 2 tools · 1 failed" });
  expect(tools).toHaveAttribute("aria-expanded", "false");
  expect(feed).not.toHaveTextContent("stop_thread");
  fireEvent.click(tools);
  expect(feed).toHaveTextContent("send_message_to_thread: Sample second thread - queuedDone");
  expect(feed).toHaveTextContent("stop_threadFailed");

  // Closing a live panel ends the session too.
  fireEvent.click(screen.getByRole("button", { name: "Close director voice" }));
  await waitFor(() => expect(f.api.stopNativeVoice).toHaveBeenCalledExactlyOnceWith({ sessionId, cause: "close-button" }));
  await waitFor(() => expect(directorPanel()).toBeNull());
});

// Muted so the room's music stays out, the operator pasted a link eight
// times: Codex reports transcripts only for speech, so none of it showed.
it("shows a typed director message in the transcript, and keeps a failed one in the field with voice still on", async () => {
  const f = voiceFixture();
  render(<DirectorVoicePanel api={f.api} />);
  await act(async () => { await toggleDirectorVoice(f.api, f.owner); });
  await waitFor(() => expect(f.owner.getView().status).toBe("listening"));
  fireEvent.click(screen.getByRole("button", { name: "Mute microphone" }));
  const input = screen.getByRole("textbox", { name: "Message director" });
  fireEvent.change(input, { target: { value: "https://example.com/sample/actions/runs/1" } });
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Send" })); });
  expect(screen.getByRole("log", { name: "Voice transcript" })).toHaveTextContent("You: https://example.com/sample/actions/runs/1");
  expect(input).toHaveValue("");

  vi.mocked(f.api.sendNativeVoiceText).mockRejectedValueOnce(new Error("Error invoking remote method 'native-voice:text': Error: Request timed out."));
  fireEvent.change(input, { target: { value: "Sample second link" } });
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Send" })); });
  expect(screen.getByRole("alert")).toHaveTextContent("Not sent: Request timed out.");
  expect(input).toHaveValue("Sample second link");
  expect(input).toHaveAccessibleDescription("Not sent: Request timed out.");
  expect(screen.getByRole("log", { name: "Voice transcript" })).not.toHaveTextContent("Sample second link");
  expect(f.owner.getView().status).toBe("listening");
  expect(f.api.stopNativeVoice).not.toHaveBeenCalled();

  // Two quick sends that both fail: neither message is lost.
  let rejectFirst!: (error: Error) => void;
  vi.mocked(f.api.sendNativeVoiceText)
    .mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectFirst = reject; }))
    .mockRejectedValueOnce(new Error("Request timed out."));
  fireEvent.change(input, { target: { value: "Sample third link" } });
  fireEvent.click(screen.getByRole("button", { name: "Send" }));
  fireEvent.change(input, { target: { value: "Sample fourth link" } });
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Send" })); });
  await act(async () => { rejectFirst(new Error("Request timed out.")); });
  expect(input).toHaveValue("Sample fourth link Sample third link");
  await act(async () => { await f.owner.stop(); });
});

it("tells main which control ended director voice", async () => {
  const f = voiceFixture();
  function Shortcut() {
    useDirectorVoiceShortcut(f.api);
    return null;
  }
  render(<><DirectorVoiceButton api={f.api} /><DirectorVoicePanel api={f.api} /><Shortcut /></>);
  const sessions: string[] = [];
  for (const [end, cause] of [
    [() => fireEvent.click(screen.getByRole("button", { name: "Director voice" })), "masthead-mic"],
    [() => fireEvent.click(within(directorPanel()!).getByRole("button", { name: "End director voice" })), "end-button"],
    [() => fireEvent.keyDown(window, { code: "Space", key: " ", shiftKey: true, metaKey: true }), "shortcut"],
  ] as const) {
    if (directorPanel()) fireEvent.click(within(directorPanel()!).getByRole("button", { name: "Close director voice" }));
    await act(async () => { await toggleDirectorVoice(f.api, f.owner); });
    await waitFor(() => expect(f.owner.getView().status).toBe("listening"));
    const sessionId = vi.mocked(f.api.startNativeVoice).mock.calls.at(-1)![0].sessionId;
    sessions.push(sessionId);
    end();
    await waitFor(() => expect(f.api.stopNativeVoice).toHaveBeenLastCalledWith({ sessionId, cause }));
    await waitFor(() => expect(f.owner.getView().status).toBe("idle"));
  }
  expect(new Set(sessions).size).toBe(3);
});

// Ask, mute, listen: the session ends after the reply, and the operator
// still has the transcript to read.
it("keeps the director transcript after a muted session ends, until closed or started again", async () => {
  const f = voiceFixture();
  render(<><DirectorVoicePanel api={f.api} /><Notices api={f.api} /></>);
  await act(async () => { await toggleDirectorVoice(f.api, f.owner); });
  await waitFor(() => expect(f.owner.getView().status).toBe("listening"));
  expect(directorPanel()).toHaveTextContent("Looking at: no thread");
  const sessionId = vi.mocked(f.api.startNativeVoice).mock.calls[0][0].sessionId;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  try {
    f.emit({ sessionId, type: "transcript", role: "user", text: "Which PRs are green?", done: true });
    f.emit({ sessionId, type: "transcript", role: "assistant", text: "Two sample PRs are green.", done: true });
    fireEvent.click(screen.getByRole("button", { name: "Mute microphone" }));
    // The state has its own row, off the header with the controls.
    const state = within(directorPanel()!).getByRole("status", { name: "Voice status" });
    expect(state).toHaveTextContent("Muted·ends 30s after the reply");
    expect(state.closest("header")).toBeNull();
    act(() => { vi.advanceTimersByTime(MUTED_IDLE_END_MS); });
    await act(async () => { await vi.runOnlyPendingTimersAsync(); });
  } finally {
    vi.useRealTimers();
  }
  await waitFor(() => expect(f.owner.getView().status).toBe("idle"));
  expect(f.api.stopNativeVoice).toHaveBeenCalledExactlyOnceWith({ sessionId, cause: "muted-idle" });

  const panel = directorPanel();
  expect(panel).toHaveTextContent("Ended after the reply");
  expect(screen.getByRole("log", { name: "Voice transcript" })).toHaveTextContent("Director: Two sample PRs are green.");
  expect(screen.getByRole("timer")).toHaveAccessibleName(/^Voice was open for /);
  expect(screen.queryByRole("textbox", { name: "Message director" })).toBeNull();
  // What "this" means only matters while the voice can hear it.
  expect(panel).not.toHaveTextContent("Looking at:");
  // The panel says how it ended; no second notice repeats it.
  expect(noticeCard("native-voice-ended")).toBeNull();

  // Starting again replaces the old transcript with the new session's.
  // Start again sits where End was, on the state row.
  const startAgain = within(directorPanel()!).getByRole("button", { name: "Start again" });
  expect(startAgain.closest("[role=status]")).toBe(state());
  await act(async () => { fireEvent.click(startAgain); });
  await waitFor(() => expect(f.owner.getView().status).toBe("listening"));
  expect(f.api.startNativeVoice).toHaveBeenCalledTimes(2);
  expect(directorPanel()).toHaveTextContent("Microphone live");
  expect(screen.queryByRole("log", { name: "Voice transcript" })).toBeNull();

  fireEvent.click(screen.getByRole("button", { name: "Close director voice" }));
  await waitFor(() => expect(directorPanel()).toBeNull());
});

// Mute, End, Close: End stops the session and keeps the conversation.
it("ends director voice from End without closing the panel", async () => {
  const f = voiceFixture();
  render(<DirectorVoicePanel api={f.api} />);
  await act(async () => { await toggleDirectorVoice(f.api, f.owner); });
  await waitFor(() => expect(f.owner.getView().status).toBe("listening"));
  const sessionId = vi.mocked(f.api.startNativeVoice).mock.calls[0][0].sessionId;
  f.emit({ sessionId, type: "transcript", role: "user", text: "Pause the sample thread.", done: true });
  f.emit({ sessionId, type: "transcript", role: "assistant", text: "Paused.", done: true });
  expect(within(directorPanel()!).getByRole("textbox", { name: "Message director" })).toBeInTheDocument();
  expect(within(directorPanel()!).getByRole("button", { name: "Send" })).toBeInTheDocument();
  const end = within(directorPanel()!).getByRole("button", { name: "End director voice" });
  expect(end).toHaveTextContent("End");
  expect(end.closest("header")).toBeNull();
  act(() => end.focus());
  fireEvent.click(end);
  await waitFor(() => expect(f.api.stopNativeVoice).toHaveBeenCalledOnce());
  await waitFor(() => expect(state()).toHaveTextContent("Voice ended"));
  // Focus follows the session control rather than falling to <body>.
  expect(within(directorPanel()!).getByRole("button", { name: "Start again" })).toHaveFocus();
  expect(screen.getByRole("log", { name: "Voice transcript" })).toHaveTextContent("You: Pause the sample thread.Director: Paused.");
  // Nothing to mute or film once the session is over.
  expect(within(directorPanel()!).queryByRole("button", { name: /microphone|camera cues/ })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Close director voice" }));
  expect(directorPanel()).toBeNull();
});

it("keeps an ended director panel until the operator closes it", async () => {
  const f = voiceFixture();
  render(<DirectorVoicePanel api={f.api} launchpad={{ directoryLabel: "Sample project" }} />);
  await act(async () => { await toggleDirectorVoice(f.api, f.owner); });
  await waitFor(() => expect(f.owner.getView().status).toBe("listening"));
  // A launchpad is where the voice would start a thread, not a thread it is starting.
  expect(directorPanel()).toHaveTextContent("Looking at: new thread in Sample project");
  const sessionId = vi.mocked(f.api.startNativeVoice).mock.calls[0][0].sessionId;
  f.emit({ sessionId, type: "transcript", role: "assistant", text: "Sample answer.", done: true });
  // The service closes the session; nothing the operator did.
  f.emit({ sessionId, type: "closed" });
  await waitFor(() => expect(f.owner.getView().status).not.toBe("listening"));
  await waitFor(() => expect(directorPanel()).toHaveTextContent("Voice ended"));
  expect(directorPanel()).toHaveTextContent("Director: Sample answer.");
  fireEvent.click(screen.getByRole("button", { name: "Close director voice" }));
  expect(directorPanel()).toBeNull();
});

it("reports a Director worker startup failure without acquiring the microphone", async () => {
  const f = voiceFixture();
  vi.mocked(f.api.startNativeVoice).mockRejectedValueOnce(new Error("Sample worker failure."));
  render(<><DirectorVoicePanel api={f.api} /><Notices api={f.api} /></>);
  await act(async () => { await toggleDirectorVoice(f.api, f.owner); });
  await waitFor(() => expect(noticeCard("native-voice-error")).toHaveTextContent("Sample worker failure."));
  expect(f.capture).not.toHaveBeenCalled();
});

it("answers session-scoped input while the Director worker drains", async () => {
  const f = voiceFixture();
  render(<DirectorVoicePanel api={f.api} />);
  await act(async () => { await toggleDirectorVoice(f.api, f.owner); });
  const { sessionId } = vi.mocked(f.api.startNativeVoice).mock.calls[0][0];
  let finish!: () => void;
  vi.mocked(f.api.stopNativeVoice).mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve; }));
  fireEvent.click(screen.getByRole("button", { name: "End director voice" }));
  const request = {
    method: "item/tool/requestUserInput" as const,
    params: {
      threadId: "private-worker", turnId: "sample-turn", requestId: "sample-request",
      questions: [{
        id: "sample-question", header: "Trust directory", question: "Trust /sample/project?",
        isOther: false, isSecret: false,
        options: [{ label: "Trust directory", description: "Trust it." }, { label: "Cancel handoff", description: "Do not." }],
      }],
    },
  };
  f.emit({ sessionId: "old-session", type: "request", request });
  expect(screen.queryByRole("group", { name: "Director voice is waiting on you" })).toBeNull();
  f.emit({ sessionId, type: "request", request });
  expect(screen.getByRole("group", { name: "Director voice is waiting on you" })).toHaveTextContent("Trust /sample/project?");
  fireEvent.click(screen.getByRole("button", { name: /Trust directory/ }));
  await waitFor(() => expect(f.api.respondToNativeVoice).toHaveBeenCalledWith({
    sessionId, requestId: "sample-request", response: { answers: { "sample-question": { answers: ["Trust directory"] } } },
  }));
  f.emit({ sessionId, type: "request" });
  expect(screen.queryByRole("group", { name: "Director voice is waiting on you" })).toBeNull();
  await act(async () => finish());
});

it("shows the normal approval actions in the Director panel", async () => {
  const f = voiceFixture();
  render(<DirectorVoicePanel api={f.api} />);
  await act(async () => { await toggleDirectorVoice(f.api, f.owner); });
  const { sessionId } = vi.mocked(f.api.startNativeVoice).mock.calls[0][0];
  f.emit({
    sessionId,
    type: "request",
    request: {
      method: "item/commandExecution/requestApproval",
      params: { threadId: "private-worker", requestId: "sample-approval", command: "pwd", availableDecisions: ["accept", "decline"] },
    },
  });
  fireEvent.click(screen.getByRole("button", { name: "Approve once" }));
  await waitFor(() => expect(f.api.respondToNativeVoice).toHaveBeenCalledWith({
    sessionId, requestId: "sample-approval", response: { decision: "accept" },
  }));
});

it("resizes the director panel from its grip and remembers the size", async () => {
  window.localStorage.removeItem("pwragent:director-voice-panel");
  const f = voiceFixture();
  render(<DirectorVoicePanel api={f.api} />);
  await act(async () => { await toggleDirectorVoice(f.api, f.owner); });
  await waitFor(() => expect(f.owner.getView().status).toBe("listening"));
  const panel = directorPanel()!;
  // Top right, clear of the notice stack in the bottom-left corner.
  expect(Number.parseFloat(panel.style.left)).toBe(window.innerWidth - 400 - 16);
  expect(Number.parseFloat(panel.style.top)).toBe(44);
  const before = Number.parseFloat(panel.style.width);
  fireEvent.keyDown(screen.getByRole("button", { name: "Resize director voice" }), { key: "ArrowLeft" });
  expect(Number.parseFloat(panel.style.width)).toBe(before - 16);
  expect(JSON.parse(window.localStorage.getItem("pwragent:director-voice-panel")!)).toMatchObject({ width: before - 16 });
});

// The panel floats at its own layer and its tooltips portal to the body, so
// a tooltip left on the default viewport-tooltip layer paints under the
// panel it describes. Resolved through the real stylesheets, not a copy, cut
// to their z-index cascade: jsdom took 2 s to parse all of app.css, and every
// role query after it walked 6,000 rules.
it("draws the director panel's tooltips above the panel", async () => {
  const styles = document.createElement("style");
  styles.textContent = ["../../../styles/app.css", "../native-voice.css"]
    .map((file) => cssWithOnlyProperties(readFileSync(fileURLToPath(new URL(file, import.meta.url)), "utf8"), ["z-index"]))
    .join("\n");
  document.head.append(styles);
  try {
    const f = voiceFixture();
    // The masthead mic's hover card can drop over the panel too.
    render(<><DirectorVoiceButton api={f.api} /><DirectorVoicePanel api={f.api} /></>);
    await act(async () => { await toggleDirectorVoice(f.api, f.owner); });
    await waitFor(() => expect(f.owner.getView().status).toBe("listening"));
    expect(directorPanel()).toHaveClass("director-voice-panel");
    const panelLayer = Number(getComputedStyle(directorPanel()!).zIndex);
    expect(panelLayer).toBeGreaterThan(0);
    for (const name of ["Director voice", "Mute microphone", "Copy transcript", "End director voice", "Resize director voice"]) {
      const control = screen.getByRole("button", { name });
      fireEvent.mouseEnter(control);
      const tooltip = await screen.findByRole("tooltip");
      expect(tooltip).toHaveClass(name === "Director voice" ? "director-voice-card" : "director-voice-panel__tooltip");
      expect(tooltip.parentElement).toBe(document.body);
      expect(Number(getComputedStyle(tooltip).zIndex), name).toBeGreaterThan(panelLayer);
      fireEvent.mouseLeave(control);
      await waitFor(() => expect(screen.queryByRole("tooltip")).not.toBeInTheDocument());
    }
  } finally {
    styles.remove();
  }
});

// Thread voice opens only on a local Codex thread. Everywhere else the mic
// starts director voice rather than vanishing or going grey: a peer's thread,
// another provider's, and a new-thread launchpad, where the spoken request
// becomes the new thread's task.
it("routes the mic to director voice where thread voice cannot open", async () => {
  expect(threadVoiceTarget({ id: "sample-local", source: "codex" }, undefined)).toEqual({ threadId: "sample-local" });
  expect(threadVoiceTarget(undefined, undefined)).toEqual({});
  expect(threadVoiceTarget({ id: "sample-acp", source: "acp:grok" }, undefined).directorHint).toContain("director voice");
  expect(threadVoiceTarget(
    { id: "sample-peer", source: "codex", federation: { instanceLabel: "Sample Mac mini" } },
    undefined,
  ).directorHint).toContain("Sample Mac mini");
  const launchpad = threadVoiceTarget(undefined, { directoryLabel: "Sample project" });
  expect(launchpad.threadId).toBeUndefined();
  expect(launchpad.directorHint).toContain("Sample project");

  const f = voiceFixture();
  render(<DirectorVoiceComposerToggle api={f.api} hint={launchpad.directorHint!} />);
  const toggle = screen.getByRole("button", { name: "Voice" });
  expect(toggle).toHaveAttribute("data-tooltip", expect.stringContaining("new thread"));
  fireEvent.click(toggle);
  await waitFor(() => expect(f.owner.getView().status).toBe("listening"));
  expect(vi.mocked(f.api.startNativeVoice).mock.calls[0][0]).toMatchObject({ mode: "director" });
  expect(toggle).toHaveAttribute("aria-pressed", "true");
});

it("publishes a launchpad's project and settings, never its draft, and only with no thread selected", () => {
  const launchpad = {
    directoryKey: "dir:/sample/project",
    directoryLabel: "Sample project",
    federationTarget: { scope: "remote" as const, instanceId: "sample-peer" },
    backend: "codex" as const,
    model: "sample-model",
    reasoningEffort: "medium",
    executionMode: "default" as const,
    workMode: "worktree" as const,
    prompt: "Sample unsent draft",
  };
  const focus = operatorFocusFor({ view: "thread", launchpad });
  expect(focus.launchpad).toEqual({
    projectKey: "dir:/sample/project",
    projectLabel: "Sample project",
    instanceId: "sample-peer",
    backend: "codex",
    model: "sample-model",
    reasoningEffort: "medium",
    executionMode: "default",
    workMode: "worktree",
  });
  expect(JSON.stringify(focus)).not.toContain("Sample unsent draft");
  expect(operatorFocusFor({
    view: "thread",
    launchpad,
    thread: { id: "sample-thread", source: "codex", title: "Sample thread" },
  }).launchpad).toBeUndefined();
});

it("places the camera beside the Director panel mic, outside the thread-list toolbar", async () => {
  const f = voiceFixture();
  const toolbar = render(<DirectorVoiceButton api={f.api} />);
  render(<DirectorVoicePanel api={f.api} />);
  await act(async () => { await toggleDirectorVoice(f.api, f.owner); });
  await waitFor(() => expect(f.owner.getView().status).toBe("listening"));
  const camera = within(directorPanel()!).getByRole("button", { name: "Turn on camera cues" });
  expect(camera.closest("header")).toBeInTheDocument();
  expect(camera.previousElementSibling).toHaveAttribute("aria-label", "Mute microphone");
  expect(within(toolbar.container).queryByRole("button", { name: /camera cues/ })).not.toBeInTheDocument();
});

// A burst of reads used to stack one receipt per call and push the
// conversation out of the panel. Each run of calls is one row now, and the
// row it expands to opens each call to show what it was asked.
it("folds a run of director tool calls into one row that opens to each call's arguments", async () => {
  const f = voiceFixture();
  render(<DirectorVoicePanel api={f.api} />);
  await act(async () => { await toggleDirectorVoice(f.api, f.owner); });
  await waitFor(() => expect(f.owner.getView().status).toBe("listening"));
  const sessionId = vi.mocked(f.api.startNativeVoice).mock.calls[0][0].sessionId;
  f.emit({ sessionId, type: "transcript", role: "user", text: "What changed overnight?", done: true });
  f.emit({ sessionId, type: "action", tool: "search_threads", ok: true, namespace: "pwragent", arguments: { query: "overnight" }, output: "{\"threads\":[]}" });
  for (const id of ["one", "two", "three"]) {
    f.emit({ sessionId, type: "action", tool: "read_thread", ok: true, target: `Sample thread ${id}`, namespace: "pwragent", arguments: { threadId: `sample-${id}` } });
  }
  f.emit({ sessionId, type: "transcript", role: "assistant", text: "Three threads moved.", done: true });
  f.emit({
    sessionId, type: "action", tool: "read_thread", ok: true, target: "Sample thread four", namespace: "pwragent",
    arguments: { threadId: "sample-four" }, output: JSON.stringify({ threadId: "sample-four", title: "Sample thread four", messages: [] }),
  });

  const feed = screen.getByRole("log", { name: "Voice transcript" });
  // The reply splits the runs: four calls before it, one after.
  const run = within(feed).getByRole("button", { name: "Used 4 tools" });
  // A lone thread read draws as it does in a thread: the thread it read.
  expect(within(feed).getByRole("button", { name: "Read thread" })).toBeInTheDocument();
  expect(feed).toHaveTextContent("#Sample thread four");
  expect(feed.textContent!.indexOf("Used 4 tools")).toBeLessThan(feed.textContent!.indexOf("Director: Three threads moved."));

  fireEvent.click(run);
  const read = within(feed).getByRole("button", { name: "read_thread: Sample thread two" });
  expect(feed).not.toHaveTextContent("sample-two");
  fireEvent.click(read);
  expect(feed).toHaveTextContent("pwragent/read_thread");
  expect(feed).toHaveTextContent("\"threadId\": \"sample-two\"");

  // A call that joins an open run keeps it open.
  f.emit({ sessionId, type: "action", tool: "read_thread", ok: true, target: "Sample thread five" });
  expect(within(feed).getByRole("button", { name: "Used 2 tools" })).toHaveAttribute("aria-expanded", "false");
  expect(run).toHaveAttribute("aria-expanded", "true");
});

it.each([false, true])("keeps approval actionable during an audio failure (request arrives later: %s)", async (late) => {
  const f = voiceFixture();
  render(<><DirectorVoicePanel api={f.api} /><Notices api={f.api} /></>);
  await act(async () => { await toggleDirectorVoice(f.api, f.owner); });
  const { sessionId } = vi.mocked(f.api.startNativeVoice).mock.calls[0][0];
  let retire!: () => void;
  vi.mocked(f.api.stopNativeVoice).mockImplementationOnce(() => new Promise<void>((resolve) => { retire = resolve; }));
  const approval = () => f.emit({
    sessionId, type: "request", request: {
      method: "item/commandExecution/requestApproval",
      params: { threadId: sessionId, requestId: "approval", command: "pwd", availableDecisions: ["accept", "decline"] },
    },
  });
  if (!late) approval();
  f.emit({ sessionId, type: "error", message: "Audio unavailable" });
  if (late) approval();
  try {
    fireEvent.click(screen.getByRole("button", { name: "Approve once" }));
    await waitFor(() => expect(f.api.respondToNativeVoice).toHaveBeenCalledWith({
      sessionId, requestId: "approval", response: { decision: "accept" },
    }));
    expect(screen.queryByRole("button", { name: "Start again" })).toBeNull();
  } finally {
    await act(async () => retire());
  }
  expect(screen.getByRole("button", { name: "Start again" })).toBeVisible();
});

// Rule (PWR-549 P2-10): a director session still connecting after 8s offers
// Retry and Voice settings instead of an empty panel; Retry ends the stuck
// session as "retry-button" and starts a fresh one.
it("offers Retry and Voice settings once director voice has been connecting for 8s", async () => {
  const f = voiceFixture();
  // Main never answers the first start, so the session stays connecting.
  vi.mocked(f.api.startNativeVoice).mockImplementationOnce(() => new Promise(() => {}));
  const onOpenSettings = vi.fn();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    render(<DirectorVoicePanel api={f.api} onOpenSettings={onOpenSettings} />);
    await act(async () => {
      void toggleDirectorVoice(f.api, f.owner);
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(["checking", "connecting"]).toContain(f.owner.getView().status);
    const panel = directorPanel()!;
    await act(async () => { await vi.advanceTimersByTimeAsync(DIRECTOR_VOICE_SLOW_CONNECT_MS - 1); });
    expect(within(panel).queryByRole("button", { name: "Retry" })).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(within(panel).getByTestId("director-voice-slow")).toHaveTextContent("Still connecting.");
    fireEvent.click(within(panel).getByRole("button", { name: "Voice settings" }));
    expect(onOpenSettings).toHaveBeenCalledOnce();

    const stuck = vi.mocked(f.api.startNativeVoice).mock.calls[0][0].sessionId;
    await act(async () => {
      fireEvent.click(within(panel).getByRole("button", { name: "Retry" }));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(f.api.stopNativeVoice).toHaveBeenCalledWith({ sessionId: stuck, cause: "retry-button" });
    expect(f.api.startNativeVoice).toHaveBeenCalledTimes(2);
    expect(vi.mocked(f.api.startNativeVoice).mock.calls[1][0].sessionId).not.toBe(stuck);
  } finally {
    vi.useRealTimers();
  }
});

// Rule (PWR-549 P2-10): Close is final. Closing the panel while a Retry is
// still waiting for main to acknowledge the stuck session's stop cancels the
// Retry: no fresh session starts and the panel stays closed.
it("cancels a pending Retry when the panel is closed before the stop is acknowledged", async () => {
  const f = voiceFixture();
  vi.mocked(f.api.startNativeVoice).mockImplementationOnce(() => new Promise(() => {}));
  let acknowledgeStop!: () => void;
  vi.mocked(f.api.stopNativeVoice).mockImplementationOnce(() => new Promise<void>((resolve) => { acknowledgeStop = resolve; }));
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    render(<DirectorVoicePanel api={f.api} />);
    await act(async () => {
      void toggleDirectorVoice(f.api, f.owner);
      await vi.advanceTimersByTimeAsync(0);
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(DIRECTOR_VOICE_SLOW_CONNECT_MS); });
    const panel = directorPanel()!;
    await act(async () => {
      fireEvent.click(within(panel).getByRole("button", { name: "Retry" }));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(f.api.stopNativeVoice).toHaveBeenCalledOnce();
    fireEvent.click(within(panel).getByRole("button", { name: "Close director voice" }));
    await act(async () => {
      acknowledgeStop();
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(f.api.startNativeVoice).toHaveBeenCalledOnce();
    expect(directorPanel()).toBeNull();
    expect(f.owner.getView().status).toBe("idle");
  } finally {
    vi.useRealTimers();
  }
});
