import { ANIMATED_GIF_BASE64, ANIMATED_WEBP_BASE64 } from "../../../test/fixtures/animated-images";
import { StrictMode, type ReactElement } from "react";
import { buildThreadComposerScopeKey } from "../../composer/useComposerDraftStore";
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import fc from "fast-check";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { setFollowUpBehaviorForTests } from "../../../test/follow-up-behavior";
import { NATIVE_REVIEW_STEER_REFUSAL, type AgentEvent } from "@pwragent/shared/contracts/agent";
import { buildPendingTurnId } from "@pwragent/shared/turn-placeholder";
import type { AppServerReadThreadResponse, ThreadExecutionMode } from "@pwragent/shared/contracts/normalized-app-server";
import type { BackendCapabilities } from "@pwragent/shared/contracts/backend";
import type { CelestialIconId } from "@pwragent/shared/contracts/celestial";
import type {
  NavigationThreadSummary,
  NavigationQueryRequest,
  NavigationQueryPage,
  ThreadQueuedTurnSummary,
} from "@pwragent/shared/contracts/navigation";
import type { DesktopApi } from "../../../lib/desktop-api";
import { normalizeImageFile } from "../../../lib/image-normalization";
import {
  CURRENT_CODEX_MODEL_LABELS,
  SUPERSEDED_CODEX_MODEL_LABELS,
  codexCatalogModels,
  codexCatalogWithChoiceArbitrary,
  expectModelSettingsToList,
  expectedModelDropdown,
} from "../../../test/model-catalog";
import {
  chooseModelSettingsOption,
  chooseSpeed,
  modelSettingsOptionNames,
  modelSettingsPill,
  openModelSettings,
} from "../../../test/model-settings";
import { ThreadLinkProvider } from "../../../lib/thread-links";
import {
  accessTrigger,
  allowAccessStop,
  chooseAccessStop,
  openAccessPicker,
  queryAccessTriggers,
} from "../../../test/access-picker";
import { transcriptWindowIn } from "../../thread-detail/transcript-window-navigation";
import { StarMapChatCard } from "../StarMapChatCard";
import {
  useComposerDraftStore,
  type ComposerDraftStore,
} from "../../composer/useComposerDraftStore";
import { resetComposerMentionSourcesCache } from "../../composer/useComposerMentionSources";
import { resetFullAccessRiskWarningCache } from "../../../lib/useExecutionModeSelection";
import { isStarMapTypingTarget } from "../star-map-keyboard";
import { shouldPanOnWheel, shouldStartCanvasPan } from "../star-map-orbit";
import {
  DEFAULT_INITIAL_THREAD_HISTORY_TURN_LIMIT,
  DEFAULT_RENDERED_TRANSCRIPT_ENTRY_LIMIT,
} from "../../../lib/thread-history-limits";

// The operator chose Queue, so the accelerator steers.
beforeEach(() => setFollowUpBehaviorForTests("queue"));

vi.mock("../../../lib/image-normalization", () => ({
  normalizeImageFile: vi.fn(async (file: File) => ({
    conversionPath: "renderer" as const,
    dataUrl: "data:image/png;base64,c3Rhci1tYXA=",
    height: 24,
    mimeType: "image/png" as const,
    original: {
      height: 24,
      mimeType: file.type,
      name: file.name,
      size: file.size,
      width: 32,
    },
    size: file.size,
    width: 32,
  })),
}));

const RECT = { left: 40, top: 40, width: 420, height: 520 };

function deferred<T>(): {
  promise: Promise<T>;
  reject: (reason: unknown) => void;
  resolve: (value: T) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, reject, resolve };
}

/**
 * A thread owned by a peer. The federation ref is the whole point: the
 * card must route both reads and writes to that instance without the
 * thread ever being pinned or merged into the local snapshot.
 */
function remoteThread(
  overrides: Partial<NavigationThreadSummary> = {},
): NavigationThreadSummary {
  return {
    id: "t-remote",
    title: "Remote work",
    titleSource: "generated",
    linkedDirectories: [],
    source: "codex",
    inbox: { inInbox: false },
    updatedAt: 1,
    federation: {
      instanceLabel: "Studio Mac",
      ref: {
        backend: "codex",
        threadId: "t-remote",
        target: { scope: "remote", instanceId: "pwr_peer" },
      },
    },
    ...overrides,
  } as unknown as NavigationThreadSummary;
}

function localThread(
  overrides: Partial<NavigationThreadSummary> = {},
): NavigationThreadSummary {
  return {
    id: "t-local",
    title: "Local work",
    titleSource: "generated",
    linkedDirectories: [],
    source: "codex",
    inbox: { inInbox: false },
    updatedAt: 1,
    ...overrides,
  } as unknown as NavigationThreadSummary;
}

const fixtureThreads = new WeakMap<DesktopApi, Map<string, NavigationThreadSummary>>();

function buildApi(overrides: Partial<DesktopApi> = {}): DesktopApi {
  const api = {
    getNavigationSelectedDetail: vi.fn(async (request: Parameters<NonNullable<DesktopApi["getNavigationSelectedDetail"]>>[0]) => ({
      protocol: 2, ref: request.ref, revision: "detail", identity: "present", readiness: "ready",
      thread: fixtureThreads.get(api)?.get(JSON.stringify([request.ref.backend, request.ref.threadId])) ?? remoteThread({ id: request.ref.threadId, source: request.ref.backend }),
    })),
    getNavigationQueueProjection: vi.fn(async (request: Parameters<NonNullable<DesktopApi["getNavigationQueueProjection"]>>[0]) => ({
      protocol: 2, ref: request.ref, revision: "fifo", readiness: "ready", complete: true, entries: [],
    })),
    readThread: vi.fn<NonNullable<DesktopApi["readThread"]>>(async ({ backend, threadId }) => ({
      backend: backend ?? "codex",
      threadId,
      fetchedAt: 1,
      replay: { entries: [], messages: [], pagination: { supportsPagination: false, hasPreviousPage: false } },
    })),
    startTurn: vi.fn(async () => ({
      backend: "codex",
      threadId: "t",
      turnId: "turn-1",
    })),
    onAgentEvent: vi.fn(() => () => undefined),
    ...overrides,
  } as unknown as DesktopApi;
  return api;
}

function reviewCapabilities(startReview: boolean): BackendCapabilities {
  return {
    approvalRequests: true,
    createThread: true,
    interruptTurn: true,
    listThreads: true,
    multiDirectoryThreads: true,
    readThread: true,
    renameThread: true,
    resumeThread: true,
    startReview,
    startTurn: true,
    steerTurn: false,
    toolUse: true,
    transcriptPagination: false,
  };
}

function reviewCapableApi(
  backend: "codex" | "acp:grok",
  overrides: Partial<DesktopApi> = {},
): DesktopApi {
  return buildApi({
    ...(backend.startsWith("acp:")
      ? {
          listBackends: vi.fn(async () => ({
            fetchedAt: 1,
            backends: [
              {
                available: true,
                capabilities: reviewCapabilities(true),
                executionModes: [],
                kind: backend,
                label: "Grok",
                methods: [],
              },
            ],
          })),
        }
      : {}),
    ...overrides,
  });
}

type CardParams = {
  composerDraftStore?: ComposerDraftStore;
  desktopApi: DesktopApi;
  instanceIcon?: string;
  instanceLabel?: string;
  onUserRepliedToThread?: (
    thread: NavigationThreadSummary,
  ) => void | Promise<void>;
  pastedImageMaxPatches?: number;
  thread: NavigationThreadSummary;
};

function registerFixtureThread(api: DesktopApi, thread: NavigationThreadSummary): NavigationThreadSummary {
  const rows = fixtureThreads.get(api) ?? new Map<string, NavigationThreadSummary>();
  rows.set(JSON.stringify([thread.source, thread.id]), thread);
  fixtureThreads.set(api, rows);
  return thread;
}

function card(params: CardParams) {
  registerFixtureThread(params.desktopApi, params.thread);
  return (
    <StarMapChatCard
      cardKey="card-1"
      composerDraftStore={params.composerDraftStore}
      desktopApi={params.desktopApi}
      /* Cast the VALUE, not the prop: the unknown-id case needs to pass
         an id this build does not know, but the prop's own type must stay
         checked so a future change to it still fails here. */
      instanceIcon={params.instanceIcon as CelestialIconId | undefined}
      instanceLabel={params.instanceLabel}
      onClose={() => undefined}
      onOpenFull={() => undefined}
      onUserRepliedToThread={params.onUserRepliedToThread}
      onRaise={() => undefined}
      onRectChange={() => undefined}
      pastedImageMaxPatches={params.pastedImageMaxPatches}
      rect={RECT}
      thread={params.thread}
      scale={1}
      bounds={{ width: 4000, height: 3000 }}
      onToggleContext={() => undefined}
      onToggleTerminal={() => undefined}
      zIndex={40}
    />
  );
}

function renderCard(params: CardParams) {
  const view = render(card(params));
  return view;
}

async function renderSettled(ui: ReactElement) {
  let view!: ReturnType<typeof render>;
  await act(async () => {
    view = render(ui);
  });
  return view;
}

async function renderCardSettled(params: CardParams) {
  return await renderSettled(card(params));
}

/**
 * The composer is a Tiptap editor, not a textarea. It exposes a `value`
 * setter on its contenteditable node exactly so a controlled-input idiom
 * still drives it, which is what `fireEvent.change` reaches here.
 */
async function findReadyTextbox(options: { name: string | RegExp }) {
  const element = await screen.findByRole("textbox", options);
  await waitFor(() => expect(element.getAttribute("contenteditable")).toBe("true"));
  return element;
}

/**
 * A backend queue that keeps the turn `startTurn` admits. The card re-reads
 * the queue projection 250 ms after any queue change and drops an owned row
 * the backend no longer lists, so a fake that admits a queued turn and then
 * reports an empty queue removes the row whenever a test outlives that
 * debounce. `readsSinceAdmission` lets a test wait for that read instead.
 */
function admittingQueue(threadId: string, queueEntryId: string) {
  const entries: ThreadQueuedTurnSummary[] = [];
  const projectionReads = new Set<() => void>();
  let readsSinceAdmission = 0;
  let revision = 0;
  return {
    startTurn: vi.fn(async (request: { input?: Array<{ type: string; text?: string }> }) => {
      entries.push({
        queueEntryId, origin: "manual", createdAt: 123, position: entries.length,
        displayText: request.input?.find((item) => item.type === "text")?.text ?? "",
      });
      revision += 1;
      return {
        backend: "codex" as const,
        threadId,
        turnId: "turn-queued",
        queueStatus: "queued" as const,
        queueEntryId,
        queueEntryCreatedAt: 123,
      };
    }),
    getNavigationQueueProjection: vi.fn(async (request: Parameters<NonNullable<DesktopApi["getNavigationQueueProjection"]>>[0]) => {
      if (entries.length) readsSinceAdmission += 1;
      for (const resolve of projectionReads) resolve();
      projectionReads.clear();
      return {
        protocol: 2 as const, ref: request.ref, revision: `fifo:${revision}`, readiness: "ready" as const, complete: true, entries: [...entries],
      };
    }),
    setQueuedTurnPaused: vi.fn(async (request: { queueEntryId: string; paused: boolean }) => {
      const index = entries.findIndex((candidate) => candidate.queueEntryId === request.queueEntryId);
      if (index >= 0) {
        entries[index] = { ...entries[index]!, paused: request.paused };
        revision += 1;
      }
      return { queueEntryId: request.queueEntryId, disposition: "updated" as const, paused: request.paused };
    }),
    readsSinceAdmission: () => readsSinceAdmission,
    nextProjectionRead: () => new Promise<void>((resolve) => projectionReads.add(resolve)),
    /**
     * The test's owner answers, with the listed queue following them the way
     * the owner's FIFO does: a cancelled entry leaves it and a pause sticks.
     * Without this the next projection read contradicts the answer the row
     * already shows, and puts a deleted row back or resumes a paused one.
     */
    answering(overrides: Partial<DesktopApi>): Partial<DesktopApi> {
      const { cancelQueuedTurn, setQueuedTurnPaused } = overrides;
      return {
        ...overrides,
        ...(cancelQueuedTurn ? {
          cancelQueuedTurn: async (request: Parameters<NonNullable<DesktopApi["cancelQueuedTurn"]>>[0]) => {
            const response = await cancelQueuedTurn(request);
            if (response.disposition === "cancelled") {
              const index = entries.findIndex((entry) => entry.queueEntryId === response.queueEntryId);
              if (index >= 0) {
                entries.splice(index, 1);
                revision += 1;
              }
            }
            return response;
          },
        } : {}),
        ...(setQueuedTurnPaused ? {
          setQueuedTurnPaused: async (request: Parameters<NonNullable<DesktopApi["setQueuedTurnPaused"]>>[0]) => {
            const response = await setQueuedTurnPaused(request);
            const index = entries.findIndex((candidate) => candidate.queueEntryId === response.queueEntryId);
            if (index >= 0 && response.disposition === "updated") {
              const entry = { ...entries[index]! };
              if (response.paused) entry.paused = true;
              else delete entry.paused;
              entries[index] = entry;
              revision += 1;
            }
            return response;
          },
        } : {}),
      };
    },
  };
}

/** Wait for the projection read that follows a queued send, and its reconcile. */
async function settleQueueProjection(queue: ReturnType<typeof admittingQueue>) {
  await waitFor(() => expect(queue.readsSinceAdmission()).toBeGreaterThan(0));
  await act(async () => {});
}

async function typeAndSend(title: string, text: string) {
  const input = await findReadyTextbox( { name: `Message ${title}` });
  await waitFor(() => expect(input.getAttribute("contenteditable")).toBe("true"));
  await act(async () => {
    fireEvent.change(input, { target: { value: text } });
    fireEvent.keyDown(input, { key: "Enter" });
  });
  return input as HTMLElement & { value: string };
}

/**
 * A live turn's secondary path: Enter queues, so steering is the chord.
 * With no desktop platform in jsdom the chord accepts either modifier.
 */
async function typeAndSteer(title: string, text: string) {
  // Queue is the label only a busy card wears; pressing the chord before
  // the card knows the turn is running would be an ordinary send.
  await screen.findByRole("button", { name: "Queue" });
  const input = await findReadyTextbox( { name: `Message ${title}` });
  await waitFor(() => expect(input.getAttribute("contenteditable")).toBe("true"));
  await act(async () => {
    fireEvent.change(input, { target: { value: text } });
    fireEvent.keyDown(input, { key: "Enter", metaKey: true });
  });
  return input as HTMLElement & { value: string };
}

function transferImage(
  input: HTMLElement,
  file: File,
  event: "drop" | "paste",
): void {
  const transfer = {
    files: [file],
    getData: () => "",
    items: [
      {
        getAsFile: () => file,
        kind: "file",
        type: file.type,
      },
    ],
    types: ["Files"],
  };
  if (event === "paste") {
    fireEvent.paste(input, { clipboardData: transfer });
  } else {
    fireEvent.drop(input, { dataTransfer: transfer });
  }
}

/**
 * Text queries match the composer's own content, so a draft would satisfy a
 * "this reached the transcript" assertion on its own.
 */
const IGNORE_COMPOSER = ".composer-tiptap-input, .composer-tiptap-input *";

describe("StarMapChatCard gesture persistence", () => {
  it("raises in memory and commits once when dragging a non-top card", async () => {
    const onRaise = vi.fn(() => true);
    const onRectChange = vi.fn();
    const onRectCommit = vi.fn();
    const { container } = await renderSettled(
      <StarMapChatCard
        cardKey="card-1"
        desktopApi={buildApi()}
        onClose={() => undefined}
        onOpenFull={() => undefined}
        onRaise={onRaise}
        onRectChange={onRectChange}
        onRectCommit={onRectCommit}
        rect={RECT}
        thread={localThread()}
        scale={1}
        bounds={{ width: 4000, height: 3000 }}
        onToggleContext={() => undefined}
        onToggleTerminal={() => undefined}
        zIndex={40}
      />,
    );
    const header = container.querySelector(".star-map-chat-card__bar");
    expect(header).not.toBeNull();

    fireEvent.pointerDown(header as Element, {
      button: 0,
      clientX: 100,
      clientY: 100,
      pointerId: 1,
    });
    fireEvent.pointerMove(header as Element, {
      buttons: 1,
      clientX: 125,
      clientY: 120,
      pointerId: 1,
    });
    fireEvent.pointerUp(header as Element, {
      clientX: 125,
      clientY: 120,
      pointerId: 1,
    });

    expect(onRaise).toHaveBeenCalledTimes(1);
    expect(onRaise).toHaveBeenCalledWith("card-1", false);
    expect(onRectChange).toHaveBeenCalledTimes(1);
    expect(onRectCommit).toHaveBeenCalledTimes(1);
  });

  /**
   * The release can go missing: the capturing node reorders out from
   * under the capture, or the OS takes the pointer. What was left behind
   * was a card that followed the mouse with no button held — grab it,
   * let go, move away, and it kept jumping after the cursor.
   */
  it("ends a drag whose pointerup never arrived", async () => {
    const onRectChange = vi.fn();
    const onRectCommit = vi.fn();
    const { container } = await renderSettled(
      <StarMapChatCard
        cardKey="card-1"
        desktopApi={buildApi()}
        onClose={() => undefined}
        onOpenFull={() => undefined}
        onRaise={() => false}
        onRectChange={onRectChange}
        onRectCommit={onRectCommit}
        rect={RECT}
        thread={localThread()}
        scale={1}
        bounds={{ width: 4000, height: 3000 }}
        onToggleContext={() => undefined}
        onToggleTerminal={() => undefined}
        zIndex={40}
      />,
    );
    const header = container.querySelector(".star-map-chat-card__bar") as Element;

    fireEvent.pointerDown(header, {
      button: 0,
      clientX: 100,
      clientY: 100,
      pointerId: 1,
    });
    fireEvent.pointerMove(header, {
      buttons: 1,
      clientX: 150,
      clientY: 140,
      pointerId: 1,
    });
    expect(onRectChange).toHaveBeenCalledTimes(1);

    // No pointerup. The next move carries no button, which is the only
    // evidence the card gets that the gesture is over.
    fireEvent.pointerMove(header, {
      buttons: 0,
      clientX: 900,
      clientY: 800,
      pointerId: 1,
    });
    expect(onRectCommit).toHaveBeenCalledTimes(1);
    expect(onRectChange).toHaveBeenCalledTimes(1);

    // ...and the card stays put for every move after it.
    fireEvent.pointerMove(header, {
      buttons: 0,
      clientX: 1200,
      clientY: 300,
      pointerId: 1,
    });
    expect(onRectChange).toHaveBeenCalledTimes(1);
    expect(onRectCommit).toHaveBeenCalledTimes(1);
  });

  it("ends a drag when the pointer capture is taken away", async () => {
    const onRectChange = vi.fn();
    const onRectCommit = vi.fn();
    const { container } = await renderSettled(
      <StarMapChatCard
        cardKey="card-1"
        desktopApi={buildApi()}
        onClose={() => undefined}
        onOpenFull={() => undefined}
        onRaise={() => false}
        onRectChange={onRectChange}
        onRectCommit={onRectCommit}
        rect={RECT}
        thread={localThread()}
        scale={1}
        bounds={{ width: 4000, height: 3000 }}
        onToggleContext={() => undefined}
        onToggleTerminal={() => undefined}
        zIndex={40}
      />,
    );
    const header = container.querySelector(".star-map-chat-card__bar") as Element;

    fireEvent.pointerDown(header, {
      button: 0,
      clientX: 100,
      clientY: 100,
      pointerId: 1,
    });
    fireEvent.pointerMove(header, {
      buttons: 1,
      clientX: 150,
      clientY: 140,
      pointerId: 1,
    });
    fireEvent.lostPointerCapture(header, { pointerId: 1 });
    expect(onRectCommit).toHaveBeenCalledTimes(1);

    fireEvent.pointerMove(header, {
      buttons: 1,
      clientX: 900,
      clientY: 800,
      pointerId: 1,
    });
    expect(onRectChange).toHaveBeenCalledTimes(1);
  });
});

describe("StarMapChatCard transcript loading", () => {
  it("keeps a peer's approval pending until the owning instance accepts the response", async () => {
    const thread = remoteThread();
    const request = { threadId: thread.id, turnId: "turn-1", requestId: "approval-1" };
    const response = { backend: "codex" as const, ...request };
    const submitServerRequest = vi.fn<NonNullable<DesktopApi["submitServerRequest"]>>()
      .mockRejectedValueOnce(new Error("Pending request control denied"))
      .mockResolvedValueOnce(response);
    const desktopApi = buildApi({
      readThread: vi.fn(async (): Promise<AppServerReadThreadResponse> => ({
        ...response,
        fetchedAt: 1,
        replay: { entries: [], messages: [], pagination: { supportsPagination: false, hasPreviousPage: false } },
        pendingRequest: {
          method: "item/commandExecution/requestApproval",
          params: { ...request, command: "ls demo" },
        },
      })),
      submitServerRequest,
    });
    renderCard({ desktopApi, thread });

    const approval = await screen.findByRole("group", { name: "Pending approval" });
    const approve = within(approval).getByRole("button", { name: "Approve once" });
    fireEvent.click(approve);
    await screen.findByText("Pending request control denied");
    expect(approval.isConnected).toBe(true);
    expect(submitServerRequest).toHaveBeenCalledExactlyOnceWith({
      ...response,
      federationTarget: thread.federation?.ref.target,
      response: { decision: "accept" },
    });

    fireEvent.click(approve);
    await waitFor(() => expect(approval.isConnected).toBe(false));
    expect(submitServerRequest).toHaveBeenCalledTimes(2);
  });

  it("retries the transcript in the same remote card without submitting a turn", async () => {
    const thread = remoteThread();
    const readThread = vi.fn<NonNullable<DesktopApi["readThread"]>>()
      .mockRejectedValueOnce(new Error("PWF3 request failed (1030)"))
      .mockResolvedValue({
        backend: "codex", threadId: thread.id, fetchedAt: 1,
        replay: { entries: [{ type: "message", id: "seen", role: "user", text: "Card recovered" }], messages: [],
          pagination: { supportsPagination: false, hasPreviousPage: false } },
      });
    const desktopApi = buildApi({ readThread });
    renderCard({ desktopApi, thread });
    expect((await screen.findByRole("alert")).textContent).toBe("Couldn’t load this conversation.");
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await screen.findByText("Card recovered");
    expect(readThread).toHaveBeenCalledTimes(2);
    expect(readThread.mock.calls[1]).toEqual(readThread.mock.calls[0]);
    expect(readThread.mock.calls[1]![0].federationTarget).toEqual(thread.federation!.ref.target);
    expect(desktopApi.startTurn).not.toHaveBeenCalled();
  });

  it.each([true, false])("reads a restored remote card once during Strict Mode mount replay (subscriptions: %s)", async (subscriptions) => {
    const restoredThread = (updatedAt = 1): NavigationThreadSummary => {
      const thread = remoteThread({ updatedAt });
      return { ...thread, federation: { ...thread.federation!,
        capabilities: subscriptions ? ["thread_detail", "event_subscriptions"] : ["thread_detail"],
      } };
    };
    const pending = deferred<AppServerReadThreadResponse>();
    const response: AppServerReadThreadResponse = {
      backend: "codex",
      fetchedAt: 1,
      threadId: "t-remote",
      replay: {
        entries: [], messages: [],
        pagination: { supportsPagination: false, hasPreviousPage: false },
      },
    };
    const desktopApi = buildApi({
      readThread: vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValue(response),
    });
    const view = render(<StrictMode>{card({ desktopApi, thread: restoredThread() })}</StrictMode>);
    await act(async () => {});
    expect(desktopApi.readThread).toHaveBeenCalledTimes(1);
    await act(async () => pending.resolve(response));
    expect(desktopApi.readThread).toHaveBeenCalledTimes(1);

    // Only subscribed peers can rely on their stream after the initial read.
    view.rerender(<StrictMode>{card({ desktopApi, thread: restoredThread(2) })}</StrictMode>);
    await act(async () => {});
    expect(desktopApi.readThread).toHaveBeenCalledTimes(subscriptions ? 1 : 2);
    view.unmount();
    render(<StrictMode>{card({ desktopApi, thread: restoredThread(2) })}</StrictMode>);
    await act(async () => {});
    expect(desktopApi.readThread).toHaveBeenCalledTimes(subscriptions ? 2 : 3);
  });

  it("asks for the last few turns rather than the whole thread", async () => {
    const desktopApi = buildApi();
    renderCard({ desktopApi, thread: remoteThread() });

    // No limit means `readThread` replays from the thread's first message.
    // On a 135 MB thread that is the entire transcript over the bridge.
    await waitFor(() => {
      expect(desktopApi.readThread).toHaveBeenCalledWith(
        expect.objectContaining({
          limit: DEFAULT_INITIAL_THREAD_HISTORY_TURN_LIMIT,
        }),
      );
    });
  });

  it("opens a window-level image gallery and preserves the native image menu", async () => {
    const desktopApi = buildApi({
      readThread: vi.fn(async () => ({
        backend: "codex",
        threadId: "t",
        replay: {
          messages: [],
          pagination: { supportsPagination: false, hasPreviousPage: false },
          entries: [{
            type: "message",
            id: "images",
            role: "assistant",
            text: "Two images",
            parts: [
              { type: "image", url: "https://example.com/one.png", alt: "First image" },
              { type: "image", url: "https://example.com/two.png", alt: "Second image" },
            ],
          }],
        },
      })),
    } as unknown as Partial<DesktopApi>);
    renderCard({ desktopApi, thread: remoteThread() });
    const first = await screen.findByRole("button", { name: "Expand transcript image 1" });
    const preview = within(first).getByRole("img");
    expect(fireEvent.mouseDown(preview, { button: 2 })).toBe(false);
    expect(fireEvent.contextMenu(preview)).toBe(true);
    expect(screen.queryByRole("dialog", { name: "Expanded image" })).toBeNull();

    first.focus();
    fireEvent.click(first);
    const dialog = screen.getByRole("dialog", { name: "Expanded image" });
    expect(dialog.parentElement).toBe(document.body);
    expect(document.activeElement).toBe(dialog);
    expect(isStarMapTypingTarget(dialog)).toBe(true);
    expect(within(dialog).getByRole("img").getAttribute("src")).toContain("one.png");
    // `aria-disabled`, not `disabled`: a disabled button fires no pointer
    // events and so could never raise its own tooltip.
    expect(within(dialog).getByRole("button", { name: "Previous image" })
      .getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(within(dialog).getByRole("button", { name: "Next image" }));
    expect(within(dialog).getByRole("img").getAttribute("src")).toContain("two.png");
    expect(within(dialog).getByRole("button", { name: "Next image" })
      .getAttribute("aria-disabled")).toBe("true");
    fireEvent.keyDown(dialog, { key: "ArrowLeft" });
    expect(within(dialog).getByRole("img").getAttribute("src")).toContain("one.png");
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Expanded image" })).toBeNull();
    expect(document.activeElement).toBe(first);
  });

  it("mounts only the newest entries of a long transcript", async () => {
    const entries = Array.from({ length: 200 }, (_, index) => ({
      type: "message" as const,
      id: `m-${index}`,
      role: "assistant" as const,
      text: `entry ${index}`,
    }));
    const desktopApi = buildApi({
      readThread: vi.fn(async () => ({
        backend: "codex",
        threadId: "t",
        replay: {
          entries,
          messages: [],
          pagination: { supportsPagination: false, hasPreviousPage: false },
        },
      })),
    } as unknown as Partial<DesktopApi>);
    const { container } = renderCard({ desktopApi, thread: remoteThread() });

    // The tail is mounted; the head is held back until the operator scrolls
    // for it. Rendering all 200 is what makes a big thread unresponsive.
    await waitFor(() => {
      expect(screen.getByText("entry 199")).toBeTruthy();
    });
    expect(screen.queryByText("entry 0")).toBeNull();
    const rows = transcriptWindowIn(container)?.rows;
    expect(rows).toHaveLength(DEFAULT_RENDERED_TRANSCRIPT_ENTRY_LIMIT);
    expect(rows?.[0]?.entryId).toBe(`m-${200 - DEFAULT_RENDERED_TRANSCRIPT_ENTRY_LIMIT}`);
    expect(container.querySelectorAll(".transcript-message").length).toBeLessThan(DEFAULT_RENDERED_TRANSCRIPT_ENTRY_LIMIT);
  });
});

describe("StarMapChatCard sub-agents", () => {
  it("surfaces a running monitor above the compact composer", async () => {
    const desktopApi = buildApi();
    await renderCardSettled({
      desktopApi,
      thread: localThread({
        subAgents: [
          {
            monitorId: "monitor-1",
            task: "Watch the production rollout",
            displayTitle: "Production rollout",
            status: "running",
            createdAt: Date.now(),
            updatedAt: Date.now(),
            backend: "codex",
            monitorThreadId: "monitor-thread",
            monitorTurnId: "monitor-turn",
          },
        ],
      }),
    });

    const strip = screen.getByRole("region", { name: "Active sub-agents" });
    expect(strip.textContent).toContain("Production rollout");
    expect(strip.compareDocumentPosition(screen.getByRole("textbox")))
      .toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  });

  it("stops a remote monitor on its owning instance", async () => {
    const stopSubAgent = vi.fn(async () => ({
      backend: "codex" as const,
      threadId: "t-remote",
      monitorId: "monitor-remote",
      stoppedAt: Date.now(),
    }));
    const desktopApi = buildApi({ stopSubAgent });
    renderCard({
      desktopApi,
      thread: remoteThread({
        subAgents: [
          {
            monitorId: "monitor-remote",
            task: "Watch the peer rollout",
            status: "running",
            createdAt: Date.now(),
            updatedAt: Date.now(),
            backend: "codex",
            monitorThreadId: "monitor-thread",
            monitorTurnId: "monitor-turn",
          },
        ],
      }),
    });

    fireEvent.click(
      screen.getByRole("button", {
        name: "Stop sub-agent: the peer rollout",
      }),
    );

    await waitFor(() => {
      expect(stopSubAgent).toHaveBeenCalledWith({
        backend: "codex",
        federationTarget: { scope: "remote", instanceId: "pwr_peer" },
        threadId: "t-remote",
        monitorId: "monitor-remote",
      });
    });
  });
});

describe("StarMapChatCard federation routing", () => {
  // The thread view reads a peer transcript's bare links on that peer. The
  // card renders the same transcript, so it must read them the same way,
  // and a link naming this viewer still opens locally.
  it("reads the transcript's thread links in the owning peer's frame", async () => {
    const linkedId = "019f5d79-a595-73f2-84d9-a0976762c303";
    const desktopApi = buildApi({
      readThread: vi.fn(async () => ({
        backend: "codex",
        fetchedAt: 1,
        threadId: "t-remote",
        replay: {
          entries: [
            { type: "message", id: "owner-bare", role: "assistant", createdAt: 1,
              text: `See [Peer fixture](pwragent://thread/${linkedId}?backend=codex)` },
            { type: "message", id: "owner-viewer", role: "user", createdAt: 2,
              text: `[Viewer fixture](pwragent://thread/${linkedId}?backend=claude&instanceId=pwr_viewer) try that one` },
          ],
          messages: [],
          pagination: { supportsPagination: false, hasPreviousPage: false },
        },
      })) as unknown as DesktopApi["readThread"],
    });
    const onShowThread = vi.fn();
    render(
      <ThreadLinkProvider localInstanceId="pwr_viewer" onShowThread={onShowThread} threads={[]}>
        {card({ desktopApi, thread: remoteThread() })}
      </ThreadLinkProvider>,
    );

    fireEvent.click(await screen.findByRole("button", { name: "Open thread Peer fixture" }));
    expect(onShowThread).toHaveBeenLastCalledWith({
      backend: "codex", instanceId: "pwr_peer", threadId: linkedId,
    });
    expect(screen.getAllByRole("button", { name: "Open remote viewer for pwr_peer" })).toHaveLength(1);

    fireEvent.click(screen.getByRole("button", { name: "Open thread Viewer fixture" }));
    expect(onShowThread).toHaveBeenLastCalledWith({ backend: "claude", threadId: linkedId });
    expect(screen.getAllByRole("button", { name: /^Open remote viewer/ })).toHaveLength(1);
  });

  it("hydrates a peer's thread against that peer", async () => {
    const desktopApi = buildApi();
    renderCard({ desktopApi, thread: remoteThread() });

    await waitFor(() => {
      expect(desktopApi.readThread).toHaveBeenCalledWith(
        expect.objectContaining({
          threadId: "t-remote",
          federationTarget: { scope: "remote", instanceId: "pwr_peer" },
        }),
      );
    });
  });

  it("starts a turn on the owning peer and clears the sent draft", async () => {
    const desktopApi = buildApi();
    const onUserRepliedToThread = vi.fn();
    const thread = remoteThread({
      inbox: { inInbox: true, reason: "updated-since-seen" },
    });
    renderCard({ desktopApi, onUserRepliedToThread, thread });
    const input = await typeAndSend("Remote work", "ship it");

    await waitFor(() => {
      expect(desktopApi.startTurn).toHaveBeenCalledWith(
        expect.objectContaining({
          backend: "codex",
          threadId: "t-remote",
          federationTarget: { scope: "remote", instanceId: "pwr_peer" },
          input: [{ type: "text", text: "ship it" }],
        }),
      );
    });
    await waitFor(() => {
      expect(input.value).toBe("");
    });
    expect(onUserRepliedToThread).toHaveBeenCalledWith(thread);
  });

  it("leaves a local thread's target to the window's own scope", async () => {
    const desktopApi = buildApi();
    renderCard({ desktopApi, thread: localThread() });
    await typeAndSend("Local work", "hello");

    await waitFor(() => {
      expect(desktopApi.startTurn).toHaveBeenCalled();
    });
    const request = (desktopApi.startTurn as ReturnType<typeof vi.fn>).mock
      .calls[0][0];
    expect(request.threadId).toBe("t-local");
    // No per-thread ref, so nothing overrides the renderer's own target.
    expect(request.federationTarget).toBeUndefined();
  });

  it("pastes a PNG into the outgoing turn", async () => {
    const desktopApi = buildApi();
    renderCard({ desktopApi, thread: localThread() });
    const input = await findReadyTextbox( { name: "Message Local work" });
    const image = new File(["star-map"], "star-map.png", {
      type: "image/png",
    });

    fireEvent.paste(input, {
      clipboardData: {
        files: [image],
        getData: () => "",
        items: [
          {
            getAsFile: () => image,
            kind: "file",
            type: "image/png",
          },
        ],
        types: ["Files"],
      },
    });
    await screen.findByRole("img", { name: "star-map.png" });
    fireEvent.change(input, { target: { value: "What is wrong here?" } });
    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() => {
      expect(desktopApi.startTurn).toHaveBeenCalledWith(
        expect.objectContaining({
          input: [
            { type: "text", text: "What is wrong here?" },
            {
              type: "image",
              name: "star-map.png",
              url: "data:image/png;base64,c3Rhci1tYXA=",
            },
          ],
        }),
      );
    });
  });

  it("keeps image paste enabled for a remote thread with no negative capability", async () => {
    const desktopApi = buildApi();
    renderCard({ desktopApi, thread: remoteThread() });
    const input = await findReadyTextbox( { name: "Message Remote work" });
    const image = new File(["remote"], "remote.png", {
      type: "image/png",
    });

    transferImage(input, image, "paste");
    await screen.findByRole("img", { name: "remote.png" });
    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() => {
      expect(desktopApi.startTurn).toHaveBeenCalledWith(
        expect.objectContaining({
          federationTarget: { scope: "remote", instanceId: "pwr_peer" },
          input: [
            {
              type: "image",
              name: "remote.png",
              url: "data:image/png;base64,c3Rhci1tYXA=",
            },
          ],
        }),
      );
    });
  });

  it("rejects images for a Codex model that reports supportsImage false", async () => {
    vi.mocked(normalizeImageFile).mockClear();
    const desktopApi = buildApi({
      listBackends: vi.fn(async () => ({
        fetchedAt: 1,
        backends: [
          {
            available: true,
            capabilities: reviewCapabilities(false),
            executionModes: [],
            kind: "codex" as const,
            label: "Codex",
            launchpadOptions: {
              models: [
                {
                  id: "gpt-5.3-codex-spark",
                  label: "GPT-5.3-Codex-Spark",
                  supportsImage: false,
                },
              ],
            },
            methods: [],
          },
        ],
      })),
    });
    renderCard({
      desktopApi,
      thread: localThread({ model: "gpt-5.3-codex-spark" }),
    });
    await waitFor(() => expect(desktopApi.listBackends).toHaveBeenCalled());
    const input = await findReadyTextbox( { name: "Message Local work" });
    const image = new File(["spark"], "spark.png", { type: "image/png" });

    transferImage(input, image, "paste");

    expect((await screen.findByRole("alert")).textContent).toContain(
      "GPT-5.3-Codex-Spark doesn't support image attachments.",
    );
    expect(normalizeImageFile).not.toHaveBeenCalled();
    expect(screen.queryByLabelText("Pasted images")).toBeNull();
  });

  it("rejects images when an ACP runtime reports prompt.image false", async () => {
    vi.mocked(normalizeImageFile).mockClear();
    const desktopApi = buildApi({
      listBackends: vi.fn(async () => ({
        fetchedAt: 1,
        backends: [
          {
            acp: {
              registryId: "grok",
              distributionKinds: ["binary" as const],
              installStatus: "installed" as const,
              authStatus: "authenticated" as const,
              verificationStatus: "verified" as const,
              runtime: {
                schemaVersion: 1 as const,
                status: "discovered" as const,
                agentCapabilities: { prompt: { image: false } },
              },
            },
            available: true,
            capabilities: reviewCapabilities(false),
            executionModes: [],
            kind: "acp:grok" as const,
            label: "Grok",
            methods: [],
          },
        ],
      })),
    });
    renderCard({
      desktopApi,
      thread: localThread({ source: "acp:grok", model: "grok-4" }),
    });
    await waitFor(() => expect(desktopApi.listBackends).toHaveBeenCalled());
    const input = await findReadyTextbox( { name: "Message Local work" });
    const image = new File(["grok"], "grok.png", { type: "image/png" });

    transferImage(input, image, "drop");

    expect((await screen.findByRole("alert")).textContent).toContain(
      "grok-4 doesn't support image attachments.",
    );
    expect(normalizeImageFile).not.toHaveBeenCalled();
    expect(screen.queryByLabelText("Pasted images")).toBeNull();
  });

  it("uses the configured image patch budget when normalizing", async () => {
    vi.mocked(normalizeImageFile).mockClear();
    const desktopApi = buildApi();
    renderCard({
      desktopApi,
      pastedImageMaxPatches: 321,
      thread: localThread(),
    });
    const input = await findReadyTextbox( { name: "Message Local work" });
    const image = new File(["star-map"], "star-map.png", {
      type: "image/png",
    });

    fireEvent.paste(input, {
      clipboardData: {
        files: [image],
        getData: () => "",
        items: [
          {
            getAsFile: () => image,
            kind: "file",
            type: "image/png",
          },
        ],
        types: ["Files"],
      },
    });

    await screen.findByRole("img", { name: "star-map.png" });
    expect(normalizeImageFile).toHaveBeenCalledWith(
      image,
      expect.objectContaining({ maxPatchCount: 321 }),
    );
  });

  it.each([
    ["gif", ANIMATED_GIF_BASE64],
    ["webp", ANIMATED_WEBP_BASE64],
  ])("preserves pasted animated %s bytes through the compact composer", async (extension, base64) => {
    vi.mocked(normalizeImageFile).mockClear();
    const mimeType = `image/${extension}`;
    const desktopApi = buildApi();
    renderCard({ desktopApi, thread: localThread() });
    const input = await findReadyTextbox( { name: "Message Local work" });
    const image = new File([Uint8Array.from(atob(base64), (char) => char.charCodeAt(0))], `animated.${extension}`, {
      type: mimeType,
    });

    fireEvent.paste(input, {
      clipboardData: {
        files: [image],
        getData: () => "",
        items: [
          {
            getAsFile: () => image,
            kind: "file",
            type: mimeType,
          },
        ],
        types: ["Files"],
      },
    });
    await screen.findByRole("img", { name: `animated.${extension}` });
    expect(normalizeImageFile).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() => {
      expect(desktopApi.startTurn).toHaveBeenCalledWith(
        expect.objectContaining({
          input: [
            {
              type: "image",
              name: `animated.${extension}`,
              url: `data:${mimeType};base64,${base64}`,
            },
          ],
        }),
      );
    });
  });

  it("sends a pasted PDF through the existing local-file turn path", async () => {
    const desktopApi = buildApi({
      getPathForFile: vi.fn(() => "/tmp/brief.pdf"),
    });
    renderCard({ desktopApi, thread: localThread() });
    const input = await findReadyTextbox( { name: "Message Local work" });
    const pdf = new File(["%PDF-1.7"], "brief.pdf", {
      type: "application/pdf",
    });

    fireEvent.paste(input, {
      clipboardData: {
        files: [pdf],
        getData: () => "",
        items: [
          {
            getAsFile: () => pdf,
            kind: "file",
            type: "application/pdf",
          },
        ],
        types: ["Files"],
      },
    });
    expect(await screen.findByText("brief.pdf")).toBeTruthy();
    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() => {
      expect(desktopApi.startTurn).toHaveBeenCalledWith(
        expect.objectContaining({
          input: [
            {
              type: "text",
              text: "[@brief.pdf](/tmp/brief.pdf)",
            },
            {
              name: "brief.pdf",
              path: "/tmp/brief.pdf",
              type: "localFile",
            },
          ],
        }),
      );
    });
  });

  it("does not attach a local PDF to a remote thread", async () => {
    const getPathForFile = vi.fn(() => "/tmp/brief.pdf");
    const desktopApi = buildApi({ getPathForFile });
    renderCard({ desktopApi, thread: remoteThread() });
    const input = await findReadyTextbox( { name: "Message Remote work" });
    const pdf = new File(["%PDF-1.7"], "brief.pdf", {
      type: "application/pdf",
    });

    fireEvent.paste(input, {
      clipboardData: {
        files: [pdf],
        getData: () => "",
        items: [
          {
            getAsFile: () => pdf,
            kind: "file",
            type: "application/pdf",
          },
        ],
        types: ["Files"],
      },
    });

    expect((await screen.findByRole("alert")).textContent).toMatch(
      /another instance/,
    );
    expect(getPathForFile).not.toHaveBeenCalled();
    expect(screen.queryByLabelText("Attached files")).toBeNull();
  });
});

describe("StarMapChatCard slash commands", () => {
  it.each([
    ["Codex", "codex", "compact"],
    ["ACP", "acp:grok", "session-info"],
  ] as const)("loads and offers %s provider commands", async (
    _provider,
    backend,
    command,
  ) => {
    const listSkills = vi.fn(async () => ({
      backend,
      fetchedAt: 1,
      data: [
        {
          commands: [
            {
              name: command,
              description: `Run ${command}`,
              backend,
              scope: "session" as const,
              source: "provider" as const,
            },
          ],
          skills: [],
        },
      ],
    }));
    const desktopApi = buildApi({ listSkills });
    const thread = localThread({ source: backend });
    renderCard({ desktopApi, thread });

    fireEvent.change(
      screen.getByRole("textbox", { name: "Message Local work" }),
      { target: { value: `/${command.slice(0, 3)}` } },
    );

    await waitFor(() => {
      expect(listSkills).toHaveBeenCalledWith(
        expect.objectContaining({ backend, threadId: "t-local" }),
      );
    });
    expect(
      await screen.findByRole("option", { name: new RegExp(`/${command}`, "i") }),
    ).toBeTruthy();
  });

  it.each([
    { kind: "acp:grok" as const, label: "Grok", capabilities: reviewCapabilities(false) },
    // Claude runs no reviews and has no reviewer picker here. Offering
    // /review sent the review to Claude, which the owner rejects.
    {
      kind: "claude" as const,
      label: "Claude",
      capabilities: { ...reviewCapabilities(false), startReview: undefined, reviewRunMode: true },
    },
  ])("does not offer or intercept review for $label, which cannot run it", async ({ kind, label, capabilities }) => {
    const startReview = vi.fn();
    const startTurn = vi.fn(async () => ({
      backend: kind,
      threadId: "t-local",
      turnId: "turn-1",
    }));
    const desktopApi = buildApi({
      listBackends: vi.fn(async () => ({
        fetchedAt: 1,
        backends: [
          {
            available: true,
            capabilities,
            executionModes: [],
            kind,
            label,
            methods: [],
          },
        ],
      })),
      startReview,
      startTurn,
    });
    renderCard({
      desktopApi,
      thread: localThread({ source: kind }),
    });
    await waitFor(() => {
      expect(desktopApi.listBackends).toHaveBeenCalled();
    });
    const input = await findReadyTextbox( { name: "Message Local work" });
    fireEvent.change(input, { target: { value: "/" } });
    expect(screen.queryByRole("option", { name: /\/review/i })).toBeNull();

    fireEvent.change(input, { target: { value: "/review" } });
    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() => {
      expect(startTurn).toHaveBeenCalledWith(
        expect.objectContaining({
          backend: kind,
          input: [{ type: "text", text: "/review" }],
        }),
      );
    });
    expect(startReview).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("keeps an attached image when /review is rejected", async () => {
    const startReview = vi.fn();
    const desktopApi = buildApi({ startReview });
    renderCard({ desktopApi, thread: localThread() });
    const input = await findReadyTextbox( { name: "Message Local work" });
    const image = new File(["star-map"], "review.png", {
      type: "image/png",
    });

    fireEvent.paste(input, {
      clipboardData: {
        files: [image],
        getData: () => "",
        items: [
          {
            getAsFile: () => image,
            kind: "file",
            type: "image/png",
          },
        ],
        types: ["Files"],
      },
    });
    await screen.findByRole("img", { name: "review.png" });
    fireEvent.change(input, { target: { value: "/" } });
    expect(screen.queryByRole("option", { name: /\/review/i })).toBeNull();
    fireEvent.change(input, { target: { value: "/review" } });
    fireEvent.keyDown(input, { key: "Enter" });

    expect((await screen.findByRole("alert")).textContent).toMatch(
      /\/review does not accept attachments/i,
    );
    expect(screen.getByRole("img", { name: "review.png" })).toBeTruthy();
    expect(startReview).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it.each(["codex", "acp:grok"] as const)(
    "opens the review setup on the first Enter for %s",
    async (backend) => {
      const startReview = vi.fn(async () => ({
        backend,
        threadId: "t-local",
        reviewThreadId: "review-1",
        turnId: "turn-review-1",
      }));
      const desktopApi = reviewCapableApi(backend, { startReview });
      renderCard({
        desktopApi,
        thread: localThread({ source: backend }),
      });
      const input = await findReadyTextbox( {
        name: "Message Local work",
      });
      if (backend.startsWith("acp:")) {
        fireEvent.change(input, { target: { value: "/" } });
        await screen.findByRole("option", { name: /\/review/i });
      }
      fireEvent.change(input, { target: { value: "/review" } });
      fireEvent.keyDown(input, { key: "Enter" });

      expect(
        await screen.findByRole("dialog", {
          name: "Start review for Local work",
        }),
      ).toBeTruthy();
      expect(input.getAttribute("contenteditable")).toBe("false");
      expect(startReview).not.toHaveBeenCalled();
      expect(desktopApi.startTurn).not.toHaveBeenCalled();
    },
  );

  it.each(["codex", "acp:grok"] as const)(
    "opens highlighted /review from a bare slash on the first Enter for %s",
    async (backend) => {
      const desktopApi = reviewCapableApi(backend, {
        startReview: vi.fn(),
      });
      renderCard({
        desktopApi,
        thread: localThread({ source: backend }),
      });
      const input = await findReadyTextbox( {
        name: "Message Local work",
      });
      fireEvent.change(input, { target: { value: "/" } });
      expect(
        (await screen.findByRole("option", { name: /\/review/i })).getAttribute(
          "aria-selected",
        ),
      ).toBe("true");

      fireEvent.keyDown(input, { key: "Enter" });

      expect(
        await screen.findByRole("dialog", {
          name: "Start review for Local work",
        }),
      ).toBeTruthy();
      expect(desktopApi.startReview).not.toHaveBeenCalled();
      expect(desktopApi.startTurn).not.toHaveBeenCalled();
    },
  );

  it.each(["codex", "acp:grok"] as const)(
    "submits the configured review through the %s review API",
    async (backend) => {
      const startReview = vi.fn(async () => ({
        backend,
        threadId: "t-local",
        reviewThreadId: "review-1",
        turnId: "turn-review-1",
      }));
      const desktopApi = reviewCapableApi(backend, { startReview,
        listBackends: async () => ({ fetchedAt: 1, backends: [{
          kind: backend, label: backend, available: true, methods: [], executionModes: [],
          capabilities: { ...reviewCapabilities(true), reviewRunMode: true, reviewRunner: true,
            reviewCodexSubAgent: backend === "codex" },
        }] }),
      });
      const onUserRepliedToThread = vi.fn();
      renderCard({
        desktopApi,
        onUserRepliedToThread,
        thread: localThread({ source: backend }),
      });
      const input = await findReadyTextbox( {
        name: "Message Local work",
      });
      if (backend.startsWith("acp:")) {
        fireEvent.change(input, { target: { value: "/" } });
        await screen.findByRole("option", { name: /\/review/i });
      }
      fireEvent.change(input, { target: { value: "/review" } });
      fireEvent.click(screen.getByRole("button", { name: "Send" }));
      const dialog = await screen.findByRole("dialog", {
        name: "Start review for Local work",
      });
      fireEvent.click(
        within(dialog).getByRole("button", { name: /Current changes/ }),
      );
      const mode = within(dialog).getByRole("button", { name: /^Review run mode(?::|$)/ });
      if (backend === "codex") {
        fireEvent.click(mode);
        fireEvent.click(within(dialog).getByRole("option", { name: "PwrAgent Sub Agent" }));
      } else {
        expect(mode.hasAttribute("disabled")).toBe(true);
        expect(mode.textContent).toContain("PwrAgent Sub Agent");
      }
      fireEvent.click(
        within(dialog).getByRole("button", { name: "Start review" }),
      );

      await waitFor(() => {
        expect(startReview).toHaveBeenCalledWith({
          backend,
          threadId: "t-local",
          target: { type: "uncommittedChanges" },
          delivery: "inline",
          runMode: "pwragent-sub-agent",
        });
      });
      await waitFor(() => {
        expect(
          screen.queryByRole("dialog", {
            name: "Start review for Local work",
          }),
        ).toBeNull();
      });
      expect(onUserRepliedToThread).not.toHaveBeenCalled();
    },
  );

  it("keeps the next step and review choices after an owner refusal", async () => {
    const startReview = vi.fn(async () => { throw new Error("Route changed"); });
    const desktopApi = reviewCapableApi("codex", { startReview });
    renderCard({ desktopApi, thread: localThread() });
    const input = await findReadyTextbox({ name: "Message Local work" });
    fireEvent.change(input, { target: { value: "/review" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    const dialog = await screen.findByRole("dialog", { name: "Start review for Local work" });
    fireEvent.click(within(dialog).getByRole("button", { name: /Current changes/ }));
    const field = within(dialog).getByRole("textbox", { name: "Then, after the review" });
    fireEvent.change(field, { target: { value: "Make a PR" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Start review" }));
    expect(field.closest("footer")?.contains(await within(dialog).findByText("Route changed"))).toBe(true);
    expect((field as HTMLTextAreaElement).value).toBe("Make a PR");
    expect(startReview).toHaveBeenCalledWith(expect.objectContaining({
      continuation: "Make a PR", target: { type: "uncommittedChanges" },
    }));
  });

  it("locks only the chat card that owns the review setup", async () => {
    const firstApi = buildApi({ startReview: vi.fn() });
    const secondApi = buildApi();
    render(
      <>
        {card({ desktopApi: firstApi, thread: localThread() })}
        <StarMapChatCard
          cardKey="card-2"
          desktopApi={secondApi}
          onClose={() => undefined}
          onOpenFull={() => undefined}
          onRaise={() => undefined}
          onRectChange={() => undefined}
          rect={{ ...RECT, left: 500 }}
          thread={registerFixtureThread(secondApi, localThread({ id: "t-second", title: "Other work" }))}
          scale={1}
          bounds={{ width: 4000, height: 3000 }}
          onToggleContext={() => undefined}
          onToggleTerminal={() => undefined}
          zIndex={41}
        />
      </>,
    );
    const firstInput = await findReadyTextbox( {
      name: "Message Local work",
    });
    const secondInput = await findReadyTextbox( {
      name: "Message Other work",
    });
    fireEvent.change(firstInput, { target: { value: "/review" } });
    fireEvent.keyDown(firstInput, { key: "Enter" });
    await screen.findByRole("dialog", { name: "Start review for Local work" });

    expect(firstInput.getAttribute("contenteditable")).toBe("false");
    expect(secondInput.getAttribute("contenteditable")).toBe("true");
    fireEvent.change(secondInput, { target: { value: "still interactive" } });
    fireEvent.keyDown(secondInput, { key: "Enter" });
    await waitFor(() => {
      expect(secondApi.startTurn).toHaveBeenCalledWith(
        expect.objectContaining({
          threadId: "t-second",
          input: [{ type: "text", text: "still interactive" }],
        }),
      );
    });
  });

  it("cancels the review setup and re-enables its composer", async () => {
    const desktopApi = buildApi({ startReview: vi.fn() });
    renderCard({ desktopApi, thread: localThread() });
    const input = await findReadyTextbox( { name: "Message Local work" });
    fireEvent.change(input, { target: { value: "/review" } });
    fireEvent.keyDown(input, { key: "Enter" });
    const dialog = await screen.findByRole("dialog", {
      name: "Start review for Local work",
    });
    // Tiptap can emit its pre-disable document once more while editability
    // synchronizes. Cancel must still leave the same clean composer state as
    // the main window, not resurrect the command and its autocomplete.
    fireEvent.change(input, { target: { value: "/review" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));

    await waitFor(() => {
      expect(
        screen.queryByRole("dialog", { name: "Start review for Local work" }),
      ).toBeNull();
    });
    const restoredInput = screen.getByRole("textbox", {
      name: "Message Local work",
    }) as HTMLElement & { value: string };
    expect(restoredInput.getAttribute("contenteditable")).toBe("true");
    expect(restoredInput.value).toBe("");
    expect(screen.queryByRole("listbox", { name: "Commands" })).toBeNull();
    expect(desktopApi.startReview).not.toHaveBeenCalled();
  });

  it("cancels review setup on Escape even if the disabled editor kept focus", async () => {
    const desktopApi = buildApi({ startReview: vi.fn() });
    renderCard({ desktopApi, thread: localThread() });
    const input = await findReadyTextbox( { name: "Message Local work" });
    fireEvent.change(input, { target: { value: "/review" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await screen.findByRole("dialog", { name: "Start review for Local work" });

    fireEvent.keyDown(input, { key: "Escape" });

    await waitFor(() => {
      expect(
        screen.queryByRole("dialog", { name: "Start review for Local work" }),
      ).toBeNull();
    });
    const restoredInput = screen.getByRole("textbox", {
      name: "Message Local work",
    }) as HTMLElement & { value: string };
    expect(restoredInput.value).toBe("");
    expect(screen.queryByRole("listbox", { name: "Commands" })).toBeNull();
    expect(desktopApi.startReview).not.toHaveBeenCalled();
  });

  it("starts the selected review on Enter even if the disabled editor kept focus", async () => {
    const startReview = vi.fn(async () => ({
      backend: "codex" as const,
      threadId: "t-local",
      reviewThreadId: "review-1",
      turnId: "turn-review-1",
    }));
    const desktopApi = buildApi({ startReview });
    renderCard({ desktopApi, thread: localThread() });
    const input = await findReadyTextbox( { name: "Message Local work" });
    fireEvent.change(input, { target: { value: "/review" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await screen.findByRole("dialog", { name: "Start review for Local work" });

    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() => {
      expect(startReview).toHaveBeenCalledWith({
        backend: "codex",
        threadId: "t-local",
        target: { type: "baseBranch", branch: "main" },
        delivery: "inline",
      });
    });
    expect(
      screen.queryByRole("dialog", { name: "Start review for Local work" }),
    ).toBeNull();
  });

  it("starts the focused review target on Enter", async () => {
    const startReview = vi.fn(async () => ({
      backend: "codex" as const,
      threadId: "t-local",
      reviewThreadId: "review-1",
      turnId: "turn-review-1",
    }));
    const desktopApi = buildApi({ startReview });
    renderCard({ desktopApi, thread: localThread() });
    const input = await findReadyTextbox( { name: "Message Local work" });
    fireEvent.change(input, { target: { value: "/review" } });
    fireEvent.keyDown(input, { key: "Enter" });
    const dialog = await screen.findByRole("dialog", {
      name: "Start review for Local work",
    });

    fireEvent.keyDown(
      within(dialog).getByRole("button", { name: /Current changes/ }),
      { key: "Enter" },
    );

    await waitFor(() => {
      expect(startReview).toHaveBeenCalledWith({
        backend: "codex",
        threadId: "t-local",
        target: { type: "uncommittedChanges" },
        delivery: "inline",
      });
    });
    expect(
      screen.queryByRole("dialog", { name: "Start review for Local work" }),
    ).toBeNull();
  });

  it("closes review setup as soon as Start review is accepted", async () => {
    let resolveStart: (() => void) | undefined;
    const startReview = vi.fn(
      () => new Promise<never>((resolve) => {
        resolveStart = () => resolve(undefined as never);
      }),
    );
    const desktopApi = buildApi({ startReview });
    renderCard({ desktopApi, thread: localThread() });
    const input = await findReadyTextbox( { name: "Message Local work" });
    fireEvent.change(input, { target: { value: "/review" } });
    fireEvent.keyDown(input, { key: "Enter" });
    const dialog = await screen.findByRole("dialog", {
      name: "Start review for Local work",
    });
    fireEvent.click(
      within(dialog).getByRole("button", { name: /Current changes/ }),
    );
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Start review" }),
    );

    expect(startReview).toHaveBeenCalledTimes(1);
    expect(
      screen.queryByRole("dialog", { name: "Start review for Local work" }),
    ).toBeNull();
    await act(async () => {
      resolveStart?.();
    });
  });

  it("closes review setup without disabling the card's terminal control", async () => {
    const onToggleTerminal = vi.fn();
    const desktopApi = buildApi({ startReview: vi.fn() });
    render(
      <StarMapChatCard
        cardKey="card-1"
        desktopApi={desktopApi}
        onClose={() => undefined}
        onOpenFull={() => undefined}
        onRaise={() => undefined}
        onRectChange={() => undefined}
        rect={RECT}
        thread={registerFixtureThread(desktopApi, localThread())}
        scale={1}
        bounds={{ width: 4000, height: 3000 }}
        onToggleContext={() => undefined}
        onToggleTerminal={onToggleTerminal}
        zIndex={40}
      />,
    );
    const input = await findReadyTextbox( { name: "Message Local work" });
    fireEvent.change(input, { target: { value: "/review" } });
    fireEvent.keyDown(input, { key: "Enter" });
    const dialog = await screen.findByRole("dialog", {
      name: "Start review for Local work",
    });

    fireEvent.click(screen.getByRole("button", { name: /Open terminal/ }));
    expect(onToggleTerminal).toHaveBeenCalledWith("card-1");
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Close review setup" }),
    );
    expect(
      screen.queryByRole("dialog", { name: "Start review for Local work" }),
    ).toBeNull();
    expect(
      screen
        .getByRole("textbox", { name: "Message Local work" })
        .getAttribute("contenteditable"),
    ).toBe("true");
  });

  it.each([false, true])(
    "routes Codex /compact on the first Enter with provider commands loaded=%s",
    async (commandsLoaded) => {
      const compactThread = vi.fn(async () => ({
        backend: "codex" as const,
        threadId: "t-local",
        turnId: "turn-compact-1",
      }));
      const desktopApi = buildApi({
        compactThread,
        ...(commandsLoaded
          ? {
              listSkills: vi.fn(async () => ({
                backend: "codex" as const,
                fetchedAt: 1,
                data: [
                  {
                    commands: [
                      {
                        backend: "codex" as const,
                        description: "Compact the thread",
                        name: "compact",
                        scope: "session" as const,
                        source: "provider" as const,
                      },
                    ],
                    skills: [],
                  },
                ],
              })),
            }
          : {}),
      });
      const onUserRepliedToThread = vi.fn();
      renderCard({
        desktopApi,
        onUserRepliedToThread,
        thread: localThread(),
      });
      const input = await findReadyTextbox( {
        name: "Message Local work",
      });
      fireEvent.change(input, { target: { value: "/compact" } });
      if (commandsLoaded) {
        await screen.findByRole("option", { name: /\/compact/i });
      }
      fireEvent.keyDown(input, { key: "Enter" });

      await waitFor(() => {
        expect(compactThread).toHaveBeenCalledWith({
          backend: "codex",
          threadId: "t-local",
        });
      });
      expect(desktopApi.startTurn).not.toHaveBeenCalled();
      expect(onUserRepliedToThread).not.toHaveBeenCalled();
    },
  );

  it("keeps an attached file when /compact is rejected", async () => {
    const compactThread = vi.fn();
    const desktopApi = buildApi({
      compactThread,
      getPathForFile: vi.fn(() => "/tmp/brief.pdf"),
      listSkills: vi.fn(async () => ({
        backend: "codex" as const,
        fetchedAt: 1,
        data: [
          {
            commands: [
              {
                backend: "codex" as const,
                description: "Compact the thread",
                name: "compact",
                scope: "session" as const,
                source: "provider" as const,
              },
            ],
            skills: [],
          },
        ],
      })),
    });
    renderCard({ desktopApi, thread: localThread() });
    const input = await findReadyTextbox( { name: "Message Local work" });
    const pdf = new File(["%PDF-1.7"], "brief.pdf", {
      type: "application/pdf",
    });

    fireEvent.paste(input, {
      clipboardData: {
        files: [pdf],
        getData: () => "",
        items: [
          {
            getAsFile: () => pdf,
            kind: "file",
            type: "application/pdf",
          },
        ],
        types: ["Files"],
      },
    });
    expect(await screen.findByText("brief.pdf")).toBeTruthy();
    fireEvent.change(input, { target: { value: "/" } });
    await waitFor(() => {
      expect(desktopApi.listSkills).toHaveBeenCalled();
    });
    expect(screen.queryByRole("option", { name: /\/compact/i })).toBeNull();
    fireEvent.change(input, { target: { value: "/compact" } });
    fireEvent.keyDown(input, { key: "Enter" });

    expect((await screen.findByRole("alert")).textContent).toMatch(
      /\/compact does not accept attachments/i,
    );
    expect(screen.getByText("brief.pdf")).toBeTruthy();
    expect(compactThread).not.toHaveBeenCalled();
  });

  it("keeps ACP provider commands available with attachments", async () => {
    const startTurn = vi.fn(async () => ({
      backend: "acp:grok" as const,
      threadId: "t-local",
      turnId: "turn-acp-1",
    }));
    const desktopApi = buildApi({
      listSkills: vi.fn(async () => ({
        backend: "acp:grok" as const,
        fetchedAt: 1,
        data: [
          {
            commands: [
              {
                backend: "acp:grok" as const,
                description: "Show session details",
                name: "session-info",
                scope: "session" as const,
                source: "provider" as const,
              },
            ],
            skills: [],
          },
        ],
      })),
      startTurn,
    });
    renderCard({
      desktopApi,
      thread: localThread({ source: "acp:grok" }),
    });
    const input = await findReadyTextbox( { name: "Message Local work" });
    const image = new File(["star-map"], "context.png", {
      type: "image/png",
    });

    fireEvent.paste(input, {
      clipboardData: {
        files: [image],
        getData: () => "",
        items: [
          {
            getAsFile: () => image,
            kind: "file",
            type: "image/png",
          },
        ],
        types: ["Files"],
      },
    });
    await screen.findByRole("img", { name: "context.png" });
    fireEvent.change(input, { target: { value: "/ses" } });
    expect(
      await screen.findByRole("option", { name: /\/session-info/i }),
    ).toBeTruthy();
    fireEvent.change(input, { target: { value: "/session-info" } });
    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() => {
      expect(startTurn).toHaveBeenCalledWith(
        expect.objectContaining({
          backend: "acp:grok",
          input: [
            { type: "text", text: "/session-info" },
            expect.objectContaining({ name: "context.png", type: "image" }),
          ],
        }),
      );
    });
  });

  it("sends an ACP-native slash command to the ACP session", async () => {
    const startTurn = vi.fn(async () => ({
      backend: "acp:grok" as const,
      threadId: "t-local",
      turnId: "turn-acp-1",
    }));
    const desktopApi = buildApi({ startTurn });
    renderCard({
      desktopApi,
      thread: localThread({ source: "acp:grok" }),
    });
    const input = await findReadyTextbox( { name: "Message Local work" });
    fireEvent.change(input, { target: { value: "/session-info" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));

    await waitFor(() => {
      expect(startTurn).toHaveBeenCalledWith(
        expect.objectContaining({
          backend: "acp:grok",
          threadId: "t-local",
          input: [{ type: "text", text: "/session-info" }],
        }),
      );
    });
  });
});

describe("StarMapChatCard start-turn queue handling", () => {
  it("retains the backend-acknowledged queue entry visibly", async () => {
    const queue = admittingQueue("t-local", "queue-owner-1");
    const { startTurn } = queue;
    const { result } = renderHook(() => useComposerDraftStore());
    const desktopApi = buildApi({
      startTurn,
      getNavigationQueueProjection: queue.getNavigationQueueProjection,
    } as unknown as Partial<DesktopApi>);
    renderCard({
      composerDraftStore: result.current,
      desktopApi,
      thread: localThread(),
    });

    await typeAndSend("Local work", "wait your turn");

    await waitFor(() => {
      expect(screen.getByLabelText("Queued message").textContent).toBe(
        "Nextwait your turn",
      );
    });
    expect(startTurn).toHaveBeenCalledWith(
      expect.objectContaining({
        queueEntryId: expect.stringMatching(/^queued-turn-/),
      }),
    );
    expect(
      result.current.getQueuedTurns(buildThreadComposerScopeKey("codex", "t-local")),
    ).toEqual([
      expect.objectContaining({
        backendQueuePending: false,
        queueEntryId: "queue-owner-1",
        queueEntryCreatedAt: 123,
        text: "wait your turn",
      }),
    ]);
  });

  /**
   * One queued row whose owner keeps listing it. The projection read that
   * follows the send drops a row its owner does not list, so each test starts
   * after that read rather than racing it.
   */
  async function queueOne(
    overrides: Partial<DesktopApi> = {},
    queue = admittingQueue("t-local", "queue-owner-1"),
  ) {
    const { result } = renderHook(() => useComposerDraftStore());
    const desktopApi = buildApi({
      startTurn: queue.startTurn,
      getNavigationQueueProjection: queue.getNavigationQueueProjection,
      setQueuedTurnPaused: queue.setQueuedTurnPaused,
      // `messages` too, so the transcript renders the optimistic bubble.
      readThread: vi.fn(async () => ({
        backend: "codex",
        threadId: "t-local",
        replay: { entries: [], messages: [], pagination: { supportsPagination: false, hasPreviousPage: false } },
      })),
      ...queue.answering(overrides),
    } as unknown as Partial<DesktopApi>);
    renderCard({
      composerDraftStore: result.current,
      desktopApi,
      thread: localThread(),
    });
    const input = await typeAndSend("Local work", "wait your turn");
    await settleQueueProjection(queue);
    const row = await screen.findByLabelText("Queued message");
    await waitFor(() => {
      expect(
        (within(row).getByRole("button", { name: "Delete" }) as HTMLButtonElement)
          .disabled,
      ).toBe(false);
    });
    return { desktopApi, input, row, store: result.current };
  }

  it("deletes a queued message through the owner and retires its transcript copy", async () => {
    const cancelQueuedTurn = vi.fn(async () => ({
      queueEntryId: "queue-owner-1",
      cancelled: true,
      disposition: "cancelled" as const,
    }));
    const { row, store } = await queueOne({ cancelQueuedTurn });
    // The optimistic transcript bubble and the row both show the text.
    expect(screen.getAllByText("wait your turn").length).toBeGreaterThan(1);

    await act(async () => {
      fireEvent.click(within(row).getByRole("button", { name: "Delete" }));
    });

    expect(cancelQueuedTurn).toHaveBeenCalledWith(
      expect.objectContaining({ queueEntryId: "queue-owner-1" }),
    );
    await waitFor(() => {
      expect(screen.queryByLabelText("Queued message")).toBeNull();
    });
    expect(screen.queryByText("wait your turn")).toBeNull();
    expect(
      store.getQueuedTurns(buildThreadComposerScopeKey("codex", "t-local")),
    ).toEqual([]);
  });

  it("pauses a queued message through the owner and resumes it", async () => {
    const queue = admittingQueue("t-local", "queue-owner-1");
    const { setQueuedTurnPaused } = queue;
    const { row, store } = await queueOne({}, queue);
    const scopeKey = buildThreadComposerScopeKey("codex", "t-local");
    await settleQueueProjection(queue);

    const pausedProjection = queue.nextProjectionRead();
    await act(async () => {
      fireEvent.click(within(row).getByRole("button", { name: "Pause" }));
      await pausedProjection;
    });

    expect(setQueuedTurnPaused).toHaveBeenCalledWith(
      expect.objectContaining({ queueEntryId: "queue-owner-1", paused: true }),
    );
    const paused = await screen.findByLabelText("Paused queued message");
    expect(paused.classList.contains("composer__queued--paused")).toBe(true);
    expect(paused.querySelector(".composer__queued-label")?.textContent).toBe("Paused");
    expect(store.getQueuedTurns(scopeKey)[0]).toMatchObject({ paused: true });

    const resumedProjection = queue.nextProjectionRead();
    await act(async () => {
      fireEvent.click(within(paused).getByRole("button", { name: "Resume" }));
      await resumedProjection;
    });

    expect(setQueuedTurnPaused).toHaveBeenLastCalledWith(
      expect.objectContaining({ queueEntryId: "queue-owner-1", paused: false }),
    );
    expect((await screen.findByLabelText("Queued message")).classList.contains("composer__queued--paused")).toBe(false);
    expect(store.getQueuedTurns(scopeKey)[0]).not.toHaveProperty("paused");
  });

  it("keeps a queued message the owner already started", async () => {
    const cancelQueuedTurn = vi.fn(async () => ({
      queueEntryId: "queue-owner-1",
      cancelled: false,
      disposition: "not_found" as const,
    }));
    const { row } = await queueOne({ cancelQueuedTurn });

    await act(async () => {
      fireEvent.click(within(row).getByRole("button", { name: "Delete" }));
    });

    expect((await screen.findByRole("alert")).textContent).toContain(
      "The queued turn is no longer waiting.",
    );
    expect(screen.queryByLabelText("Queued message")).not.toBeNull();
  });

  it("opens a queued message's full text from the row's chevron", async () => {
    const readQueuedTurn = vi.fn(async () => ({
      queueEntryId: "queue-owner-1",
      contentHash: "hash-1",
      input: [{ type: "text" as const, text: "wait your turn, in full" }],
    }));
    const { row } = await queueOne({ readQueuedTurn });
    const chevron = within(row).getByRole("button", { name: "View full message" });
    expect(chevron.getAttribute("aria-expanded")).toBe("false");

    await act(async () => {
      fireEvent.click(chevron);
    });

    expect(readQueuedTurn).toHaveBeenCalledWith(expect.objectContaining({
      backend: "codex",
      threadId: "t-local",
      queueEntryId: "queue-owner-1",
    }));
    const region = await within(row).findByRole("region", {
      name: "Full queued message",
    });
    await waitFor(() => {
      expect(region.textContent).toContain("wait your turn, in full");
    });
    const hide = within(row).getByRole("button", { name: "Hide message" });
    expect(hide.getAttribute("aria-expanded")).toBe("true");

    await act(async () => {
      fireEvent.click(hide);
    });
    expect(within(row).queryByRole("region")).toBeNull();
  });

  it("takes a queued message back into the composer, after the current draft", async () => {
    const readQueuedTurn = vi.fn(async () => ({
      queueEntryId: "queue-owner-1",
      contentHash: "hash-1",
      input: [{ type: "text" as const, text: "wait your turn, in full" }],
    }));
    const cancelQueuedTurn = vi.fn(async () => ({
      queueEntryId: "queue-owner-1",
      cancelled: true,
      disposition: "cancelled" as const,
    }));
    const { input, row } = await queueOne({ cancelQueuedTurn, readQueuedTurn });
    await act(async () => {
      fireEvent.change(input, { target: { value: "half-typed note" } });
    });

    await act(async () => {
      fireEvent.click(within(row).getByRole("button", { name: "Edit" }));
    });

    expect(readQueuedTurn).toHaveBeenCalledWith(expect.objectContaining({
      backend: "codex",
      threadId: "t-local",
      queueEntryId: "queue-owner-1",
      forEdit: true,
    }));
    // The cancel is pinned to the content that was read, so a message that
    // changed in between stays queued instead of being edited stale.
    expect(cancelQueuedTurn).toHaveBeenCalledWith(expect.objectContaining({
      queueEntryId: "queue-owner-1",
      expectedContentHash: "hash-1",
    }));
    await waitFor(() => {
      expect(input.value).toBe("half-typed note\n\nwait your turn, in full");
    });
    expect(screen.queryByLabelText("Queued message")).toBeNull();
  });

  /**
   * The first cancel is held open, so a second click lands while the row is
   * still on screen. Each later cancel answers the way the owner does once
   * the entry is gone.
   */
  function heldCancel() {
    const firstCancel =
      deferred<Awaited<ReturnType<NonNullable<DesktopApi["cancelQueuedTurn"]>>>>();
    const cancelQueuedTurn = vi.fn()
      .mockImplementationOnce(() => firstCancel.promise)
      .mockImplementation(async () => ({
        queueEntryId: "queue-owner-1",
        cancelled: false,
        disposition: "not_found" as const,
      }));
    return { cancelQueuedTurn, firstCancel };
  }

  it("takes a double-clicked Edit back into the composer once", async () => {
    const readQueuedTurn = vi.fn(async () => ({
      queueEntryId: "queue-owner-1",
      contentHash: "hash-1",
      input: [{ type: "text" as const, text: "wait your turn, in full" }],
    }));
    const { cancelQueuedTurn, firstCancel } = heldCancel();
    const { input, row } = await queueOne({ cancelQueuedTurn, readQueuedTurn });
    const edit = within(row).getByRole("button", { name: "Edit" }) as HTMLButtonElement;

    // One act: the second click reaches the button before React re-renders
    // it disabled, which is what a fast double-click does.
    await act(async () => {
      fireEvent.click(edit);
      fireEvent.click(edit);
    });
    expect(edit.disabled).toBe(true);
    expect(
      (within(row).getByRole("button", { name: "Delete" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);

    await act(async () => {
      firstCancel.resolve({
        queueEntryId: "queue-owner-1",
        cancelled: true,
        disposition: "cancelled",
      });
    });

    await waitFor(() => {
      expect(input.value).toBe("wait your turn, in full");
    });
    expect(readQueuedTurn).toHaveBeenCalledTimes(1);
    expect(cancelQueuedTurn).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByLabelText("Queued message")).toBeNull();
  });

  it("deletes a double-clicked queued message once", async () => {
    const { cancelQueuedTurn, firstCancel } = heldCancel();
    const { row } = await queueOne({ cancelQueuedTurn });
    const remove = within(row).getByRole("button", { name: "Delete" }) as HTMLButtonElement;

    await act(async () => {
      fireEvent.click(remove);
      fireEvent.click(remove);
    });
    expect(remove.disabled).toBe(true);

    await act(async () => {
      firstCancel.resolve({
        queueEntryId: "queue-owner-1",
        cancelled: true,
        disposition: "cancelled",
      });
    });

    await waitFor(() => {
      expect(screen.queryByLabelText("Queued message")).toBeNull();
    });
    expect(cancelQueuedTurn).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("re-enables a row's actions when its cancel fails", async () => {
    const cancelQueuedTurn = vi.fn(async () => ({
      queueEntryId: "queue-owner-1",
      cancelled: false,
      disposition: "content_changed" as const,
    }));
    const { row } = await queueOne({ cancelQueuedTurn });

    await act(async () => {
      fireEvent.click(within(row).getByRole("button", { name: "Delete" }));
    });

    expect((await screen.findByRole("alert")).textContent).toContain(
      "The queued message changed.",
    );
    expect(
      (within(row).getByRole("button", { name: "Delete" }) as HTMLButtonElement)
        .disabled,
    ).toBe(false);
  });

  it("clears a remote queue entry only for its owning peer's lifecycle event", async () => {
    const listeners: Array<(event: AgentEvent) => void> = [];
    const onAgentEvent = vi.fn((listener: (event: AgentEvent) => void) => {
      listeners.push(listener);
      return () => undefined;
    });
    const queue = admittingQueue("t-remote", "queue-owner-remote");
    const { result } = renderHook(() => useComposerDraftStore());
    const desktopApi = buildApi({
      onAgentEvent,
      startTurn: queue.startTurn,
      getNavigationQueueProjection: queue.getNavigationQueueProjection,
    } as unknown as Partial<DesktopApi>);
    renderCard({
      composerDraftStore: result.current,
      desktopApi,
      thread: remoteThread(),
    });
    await typeAndSend("Remote work", "remote queue");
    await screen.findByLabelText("Queued message");
    await settleQueueProjection(queue);
    expect(screen.getByLabelText("Queued message")).toBeTruthy();

    act(() => {
      for (const listener of listeners) {
        listener({
          backend: "codex",
          federationTarget: { scope: "local" },
          notification: {
            method: "thread/turnQueue/updated",
            params: {
              queueEntryId: "queue-owner-remote",
              status: "started",
              threadId: "t-remote",
            },
          },
        } as AgentEvent);
      }
    });
    expect(screen.getByLabelText("Queued message")).toBeTruthy();

    act(() => {
      for (const listener of listeners) {
        listener({
          backend: "codex",
          federationTarget: { scope: "remote", instanceId: "pwr_peer" },
          notification: {
            method: "thread/turnQueue/updated",
            params: {
              queueEntryId: "queue-owner-remote",
              status: "started",
              threadId: "t-remote",
            },
          },
        } as AgentEvent);
      }
    });
    await waitFor(() => {
      expect(screen.queryByLabelText("Queued message")).toBeNull();
    });
  });

  it("takes a generated title and drops it when the owner replaces the input", async () => {
    const listeners: Array<(event: AgentEvent) => void> = [];
    const onAgentEvent = vi.fn((listener: (event: AgentEvent) => void) => {
      listeners.push(listener);
      return () => undefined;
    });
    const queue = admittingQueue("t-local", "queue-owner-titled");
    const { result } = renderHook(() => useComposerDraftStore());
    const desktopApi = buildApi({
      onAgentEvent,
      startTurn: queue.startTurn,
      getNavigationQueueProjection: queue.getNavigationQueueProjection,
    } as unknown as Partial<DesktopApi>);
    renderCard({
      composerDraftStore: result.current,
      desktopApi,
      thread: localThread(),
    });
    await typeAndSend("Local work", "a long queued message");
    await screen.findByLabelText("Queued message");
    await settleQueueProjection(queue);
    const row = screen.getByLabelText("Queued message");
    const emit = (params: Record<string, unknown>): void => {
      act(() => {
        for (const listener of listeners) {
          listener({
            backend: "codex",
            notification: {
              method: "thread/turnQueue/updated",
              params: {
                queueEntryId: "queue-owner-titled",
                status: "queued",
                threadId: "t-local",
                ...params,
              },
            },
          } as AgentEvent);
        }
      });
    };
    const text = (): string =>
      row.querySelector(".composer__queued-text")?.textContent ?? "";

    emit({ displayText: "a long queued message", title: "Queued work" });
    await waitFor(() => expect(text()).toBe("Queued work"));

    emit({ displayText: "the replaced message", inputUpdated: true });
    await waitFor(() => expect(text()).toBe("the replaced message"));
  });
});

describe("StarMapChatCard send failures", () => {
  it("keeps a new draft but does not start twice while admission is pending", async () => {
    const admission = deferred<{
      backend: "codex";
      threadId: string;
      turnId: string;
    }>();
    const startTurn = vi.fn(() => admission.promise);
    const desktopApi = buildApi({ startTurn });
    const { result } = renderHook(() => useComposerDraftStore());
    renderCard({
      composerDraftStore: result.current,
      desktopApi,
      thread: localThread(),
    });
    const input = await findReadyTextbox( {
      name: "Message Local work",
    }) as HTMLElement & { value: string };
    fireEvent.change(input, { target: { value: "first message" } });
    const sendButton = screen.getByRole("button", { name: "Send" });

    // Two native activations can land before React has painted the busy
    // state derived from the first optimistic message. Admission itself is
    // the concurrency boundary, so the card must guard it synchronously.
    act(() => {
      sendButton.click();
      sendButton.click();
    });

    await waitFor(() => {
      expect(startTurn).toHaveBeenCalledTimes(1);
    });
    expect(screen.getByLabelText("Queued message").textContent).toBe(
      "Sending…first message",
    );
    fireEvent.change(input, { target: { value: "new draft" } });
    fireEvent.keyDown(input, { key: "Enter" });

    expect(startTurn).toHaveBeenCalledTimes(1);
    await waitFor(() => {
      expect(input.value).toBe("new draft");
    });

    act(() => {
      admission.resolve({
        backend: "codex",
        threadId: "t-local",
        turnId: "turn-1",
      });
    });
    await waitFor(() => {
      expect(screen.queryByLabelText("Queued message")).toBeNull();
    });
    expect(input.value).toBe("new draft");
  });

  it("keeps newer edits visible and parks the failed submission for recovery", async () => {
    const admission = deferred<{
      backend: "codex";
      threadId: string;
      turnId: string;
    }>();
    const { result } = renderHook(() => useComposerDraftStore());
    const composerDraftStore = result.current;
    const desktopApi = buildApi({
      startTurn: vi.fn(() => admission.promise),
    });
    renderCard({ composerDraftStore, desktopApi, thread: localThread() });
    const input = await typeAndSend("Local work", "failed submission");

    fireEvent.change(input, { target: { value: "newer edit" } });
    admission.reject(new Error("admission failed"));

    await waitFor(() => {
      expect(input.value).toBe("newer edit");
    });
    expect(
      composerDraftStore.popDraft(buildThreadComposerScopeKey("codex", "t-local")),
    ).toEqual(expect.objectContaining({ draft: "failed submission" }));
    expect((await screen.findByRole("alert")).textContent).toMatch(
      /admission failed/,
    );
    expect(screen.queryByLabelText("Queued message")).toBeNull();
  });

  it("restores the draft and rolls back its optimistic message when the peer refuses", async () => {
    const onUserRepliedToThread = vi.fn();
    const desktopApi = buildApi({
      startTurn: vi.fn(async () => {
        throw new Error("peer is offline");
      }),
    } as unknown as Partial<DesktopApi>);
    renderCard({ desktopApi, onUserRepliedToThread, thread: remoteThread() });
    const input = await typeAndSend("Remote work", "do not lose me");

    // A send that never reached the backend must not cost the operator
    // what they typed.
    await waitFor(() => {
      expect(input.value).toBe("do not lose me");
    });
    // The transcript must not keep a message for a turn that never ran.
    // The composer is excluded because the restored draft lives there.
    await waitFor(() => {
      expect(
        screen.queryByText("do not lose me", { ignore: IGNORE_COMPOSER }),
      ).toBeNull();
    });
    expect((await screen.findByRole("alert")).textContent).toMatch(
      /peer is offline/,
    );
    expect(onUserRepliedToThread).not.toHaveBeenCalled();
  });

  it("shows the message optimistically while the turn is in flight", async () => {
    // Baseline for the rollback test below: without this, "the message is
    // gone after a failure" could pass simply because it never appeared.
    const onUserRepliedToThread = vi.fn();
    const desktopApi = buildApi({
      startTurn: vi.fn(() => new Promise(() => undefined)),
    } as unknown as Partial<DesktopApi>);
    renderCard({ desktopApi, onUserRepliedToThread, thread: remoteThread() });
    await typeAndSend("Remote work", "in flight");

    expect(
      await screen.findByText("in flight", { ignore: IGNORE_COMPOSER }),
    ).toBeTruthy();
    expect(onUserRepliedToThread).not.toHaveBeenCalled();
  });
});

describe("satellite toggles", () => {
  async function renderToggleCard(props?: {
    contextOpen?: boolean;
    terminalOpen?: boolean;
    onToggleContext?: (cardKey: string) => void;
    onToggleTerminal?: (cardKey: string) => void;
  }) {
    return await renderSettled(
      <StarMapChatCard
        cardKey="card-1"
        desktopApi={buildApi()}
        onClose={() => undefined}
        onOpenFull={() => undefined}
        onRaise={() => undefined}
        onRectChange={() => undefined}
        rect={RECT}
        scale={1}
        bounds={{ width: 4000, height: 3000 }}
        thread={localThread()}
        contextOpen={props?.contextOpen}
        terminalOpen={props?.terminalOpen}
        onToggleContext={props?.onToggleContext ?? (() => undefined)}
        onToggleTerminal={props?.onToggleTerminal ?? (() => undefined)}
        zIndex={40}
      />,
    );
  }

  it("asks the controller for the context satellite, and reflects it", async () => {
    const onToggleContext = vi.fn();
    await renderToggleCard({ onToggleContext });
    const toggle = screen.getByRole("button", { name: /Show thread context/ });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(toggle);
    expect(onToggleContext).toHaveBeenCalledWith("card-1");
  });

  it("names the open state once the satellite is up", async () => {
    await renderToggleCard({ contextOpen: true, terminalOpen: true });
    expect(
      screen
        .getByRole("button", { name: /Hide thread context/ })
        .getAttribute("aria-expanded"),
    ).toBe("true");
    expect(
      screen
        .getByRole("button", { name: /Close terminal/ })
        .getAttribute("aria-expanded"),
    ).toBe("true");
  });

  it("asks the controller for the terminal satellite", async () => {
    const onToggleTerminal = vi.fn();
    await renderToggleCard({ onToggleTerminal });
    fireEvent.click(screen.getByRole("button", { name: /Open terminal/ }));
    expect(onToggleTerminal).toHaveBeenCalledWith("card-1");
  });

  it("keeps the satellites OUT of the card: no rail pane inside", async () => {
    // The first cut rendered ThreadContextPanel inside the card, which
    // popped over the transcript instead of docking beside it. Satellites
    // are the screen's to render; the card only carries the toggles.
    const { container } = await renderToggleCard({ contextOpen: true });
    expect(container.querySelector(".context-rail")).toBeNull();
  });
});

/**
 * A card over a running turn. Queue, the primary, hands the message to the
 * owner's turn queue, which holds it behind the running turn; the steer
 * chord hands it
 * to the running turn itself. Neither starts a second conversation.
 */
describe("StarMapChatCard sending into a live turn", () => {
  /**
   * The session hook takes "is a turn running" from the navigation snapshot
   * as well as the thread read, and resyncs from the snapshot — so a card is
   * only busy when both say so.
   */
  const BUSY = { threadStatus: "active" } as Partial<NavigationThreadSummary>;

  function busyApi(overrides: Partial<DesktopApi> = {}, turnId = "turn-live"): DesktopApi {
    return buildApi({
      readThread: vi.fn(async () => ({
        backend: "codex",
        threadId: "t-local",
        // A window that opens a thread mid-turn only learns the turn is
        // running from the hydrated snapshot, and it adopts one only when
        // the thread itself reports active.
        threadStatus: "active",
        replay: {
          entries: [
            {
              type: "message",
              id: "m-live",
              role: "assistant",
              text: "working on it",
              parts: [{ type: "text", text: "working on it" }],
              createdAt: 1,
              turn: { id: turnId, status: "in_progress" },
            },
          ],
          messages: [],
          pagination: { supportsPagination: false, hasPreviousPage: false },
        },
      })),
      steerTurn: vi.fn(async () => ({
        backend: "codex",
        threadId: "t-local",
        turnId: "turn-live",
        disposition: "steered" as const,
      })),
      ...overrides,
    } as unknown as Partial<DesktopApi>);
  }

  it("steers the running turn on the chord instead of starting a second one", async () => {
    const desktopApi = busyApi();
    const onUserRepliedToThread = vi.fn();
    const thread = localThread(BUSY);
    renderCard({ desktopApi, onUserRepliedToThread, thread });
    await typeAndSteer("Local work", "also check the logs");

    await waitFor(() => {
      expect(desktopApi.steerTurn).toHaveBeenCalledWith(
        expect.objectContaining({
          backend: "codex",
          expectedTurnId: "turn-live",
          input: [{ type: "text", text: "also check the logs" }],
          threadId: "t-local",
        }),
      );
    });
    expect(desktopApi.startTurn).not.toHaveBeenCalled();
    expect(
      await screen.findByText("Steered into the running turn."),
    ).toBeTruthy();
    expect(onUserRepliedToThread).toHaveBeenCalledWith(thread);
  });

  it("says so when the backend held the message for the next turn", async () => {
    const onUserRepliedToThread = vi.fn();
    const desktopApi = busyApi({
      steerTurn: vi.fn(async () => ({
        backend: "codex",
        threadId: "t-local",
        turnId: "turn-live",
        disposition: "queued",
      })),
    } as unknown as Partial<DesktopApi>);
    const thread = localThread(BUSY);
    renderCard({ desktopApi, onUserRepliedToThread, thread });
    await typeAndSteer("Local work", "and then deploy");

    // Steered and queued are both accepted sends that land in different
    // places, and only the backend knows which happened.
    expect(await screen.findByText("Queued for the next turn.")).toBeTruthy();
    expect(onUserRepliedToThread).toHaveBeenCalledWith(thread);
  });

  it("gives the text back when the backend refuses to steer", async () => {
    const onUserRepliedToThread = vi.fn();
    const desktopApi = busyApi({
      steerTurn: vi.fn(async () => {
        throw new Error("Selected backend does not support turn/steer");
      }),
    } as unknown as Partial<DesktopApi>);
    renderCard({
      desktopApi,
      onUserRepliedToThread,
      thread: localThread(BUSY),
    });
    const input = await typeAndSteer("Local work", "do not lose me");

    await waitFor(() => {
      expect(input.value).toBe("do not lose me");
    });
    expect((await screen.findByRole("alert")).textContent).toMatch(
      /does not support turn\/steer/,
    );
    await waitFor(() => {
      expect(
        screen.queryByText("do not lose me", { ignore: IGNORE_COMPOSER }),
      ).toBeNull();
    });
    expect(onUserRepliedToThread).not.toHaveBeenCalled();
  });

  it("keeps a peer's steer pointed at that peer", async () => {
    const desktopApi = busyApi();
    renderCard({ desktopApi, thread: remoteThread(BUSY) });
    await typeAndSteer("Remote work", "over there");

    await waitFor(() => {
      expect(desktopApi.steerTurn).toHaveBeenCalledWith(
        expect.objectContaining({
          federationTarget: { scope: "remote", instanceId: "pwr_peer" },
        }),
      );
    });
  });

  it("refuses to steer before the running turn is identified", async () => {
    // A thread reports busy from the navigation snapshot before any turn id
    // is hydrated — a peer's or a messaging adapter's turn does exactly
    // this. The operator asked to land inside that turn, so quietly
    // queueing behind it instead would not be what they asked for.
    const desktopApi = busyApi({
      readThread: vi.fn(async () => ({
        backend: "codex",
        threadId: "t-local",
        replay: {
          entries: [],
          messages: [],
          pagination: { supportsPagination: false, hasPreviousPage: false },
        },
      })),
    } as unknown as Partial<DesktopApi>);
    renderCard({ desktopApi, thread: localThread(BUSY) });
    const input = await typeAndSteer("Local work", "do not double-turn");

    expect((await screen.findByRole("alert")).textContent).toMatch(
      /Still identifying the running turn/,
    );
    expect(desktopApi.startTurn).not.toHaveBeenCalled();
    expect(desktopApi.steerTurn).not.toHaveBeenCalled();
    // Nothing reached the backend, so the operator keeps what they typed.
    await waitFor(() => {
      expect(input.value).toBe("do not double-turn");
    });
  });

  it("drops the landing notice once that turn is over", async () => {
    // The notice describes a turn. Left alone it would sit on an idle card
    // for hours still claiming something is in flight.
    // The card has more than one agent-event subscriber (the thread
    // session and the lazy skill list), so the fake has to fan out rather
    // than remember the last listener to register.
    const listeners: Array<(event: unknown) => void> = [];
    const emit = (event: unknown): void => {
      for (const listener of listeners) listener(event);
    };
    const desktopApi = busyApi({
      onAgentEvent: vi.fn((listener: (event: unknown) => void) => {
        listeners.push(listener);
        return () => undefined;
      }),
    } as unknown as Partial<DesktopApi>);
    renderCard({ desktopApi, thread: localThread(BUSY) });
    await typeAndSteer("Local work", "also check the logs");
    expect(
      await screen.findByText("Steered into the running turn."),
    ).toBeTruthy();

    act(() => {
      emit({
        backend: "codex",
        notification: {
          method: "turn/completed",
          params: { threadId: "t-local", turnId: "turn-live" },
        },
      });
    });

    await waitFor(() => {
      expect(screen.queryByText("Steered into the running turn.")).toBeNull();
    });
  });

  // The card steers optimistically and lets the provider refuse. Plain Enter
  // must not land in that refusal on every message.
  it.each([
    ["steers when the provider can", true, "turn-live"],
    ["queues when the provider cannot", false, "turn-live"],
    ["queues until the provider names the turn", true, buildPendingTurnId("t-local")],
  ])("Follow-up behavior Steer: Enter %s", async (_name, supported, turnId) => {
    const steerTurn = supported && turnId === "turn-live";
    setFollowUpBehaviorForTests("steer");
    try {
      const queue = admittingQueue("t-local", "queue-steer-default");
      const desktopApi = busyApi({
        startTurn: queue.startTurn,
        getNavigationQueueProjection: queue.getNavigationQueueProjection,
        listBackends: vi.fn(async () => ({
          fetchedAt: 1,
          backends: [{
            available: true,
            capabilities: { ...reviewCapabilities(true), steerTurn: supported },
            executionModes: [],
            kind: "codex",
            label: "Codex",
            methods: [],
          }],
        })),
      } as unknown as Partial<DesktopApi>, turnId);
      renderCard({ desktopApi, thread: localThread(BUSY) });
      const button = await screen.findByRole("button", { name: steerTurn ? "Steer" : "Queue" });
      const input = screen.getByRole("textbox", { name: "Message Local work" });
      fireEvent.change(input, { target: { value: "also check the logs" } });
      await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false));
      await act(async () => { fireEvent.keyDown(input, { key: "Enter" }); });

      await waitFor(() => {
        expect(steerTurn ? desktopApi.steerTurn : queue.startTurn).toHaveBeenCalledTimes(1);
      });
      expect(steerTurn ? queue.startTurn : desktopApi.steerTurn).not.toHaveBeenCalled();
    } finally {
      setFollowUpBehaviorForTests("queue");
    }
  });

  it("queues a steer that a native review refuses, and says so", async () => {
    setFollowUpBehaviorForTests("steer");
    try {
      const queue = admittingQueue("t-local", "queue-native-review");
      const desktopApi = busyApi({
        startTurn: queue.startTurn,
        getNavigationQueueProjection: queue.getNavigationQueueProjection,
        // Electron wraps a rejection from main.
        steerTurn: vi.fn(async () => {
          throw new Error(`Error invoking remote method 'agent:steer-turn': Error: ${NATIVE_REVIEW_STEER_REFUSAL}`);
        }),
      } as unknown as Partial<DesktopApi>);
      renderCard({ desktopApi, thread: localThread(BUSY) });
      const button = await screen.findByRole("button", { name: "Steer" });
      const input = screen.getByRole("textbox", { name: "Message Local work" }) as HTMLTextAreaElement;
      fireEvent.change(input, { target: { value: "also check the logs" } });
      await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false));
      await act(async () => { fireEvent.keyDown(input, { key: "Enter" }); });

      await waitFor(() => expect(queue.startTurn).toHaveBeenCalledTimes(1));
      expect(desktopApi.steerTurn).toHaveBeenCalledTimes(1);
      expect(await screen.findByText(/This type of Codex review can't take messages mid-turn/)).toBeTruthy();
      expect(screen.queryByRole("alert")).toBeNull();
      expect(input.value).toBe("");
    } finally {
      setFollowUpBehaviorForTests("queue");
    }
  });

  it("ignores the steer chord, but not Queue, when the bridge cannot steer", async () => {
    const desktopApi = busyApi({ steerTurn: undefined });
    renderCard({ desktopApi, thread: localThread(BUSY) });
    const input = await typeAndSteer("Local work", "no route for this");

    // Asked to steer, so it must not quietly queue instead; the text stays.
    expect(desktopApi.startTurn).not.toHaveBeenCalled();
    expect(input.value).toBe("no route for this");
    // The owner's turn queue does not need steering.
    expect(
      (screen.getByRole("button", { name: "Queue" }) as HTMLButtonElement)
        .disabled,
    ).toBe(false);
  });

  /**
   * An owner that queues the turn and keeps listing it. The projection read
   * that follows a send drops a row the owner does not list.
   */
  function queuingOwner(threadId = "t-local") {
    const queue = admittingQueue(threadId, "queue-owner-live");
    return {
      startTurn: queue.startTurn,
      api: {
        startTurn: queue.startTurn,
        getNavigationQueueProjection: queue.getNavigationQueueProjection,
      } as unknown as Partial<DesktopApi>,
    };
  }

  it("queues behind the running turn on Enter", async () => {
    const { startTurn, api } = queuingOwner();
    const desktopApi = busyApi(api);
    const onUserRepliedToThread = vi.fn();
    const thread = localThread(BUSY);
    const { result } = renderHook(() => useComposerDraftStore());
    renderCard({
      composerDraftStore: result.current,
      desktopApi,
      onUserRepliedToThread,
      thread,
    });
    await screen.findByRole("button", { name: "Queue" });
    await typeAndSend("Local work", "after this, deploy");

    await waitFor(() => {
      expect(startTurn).toHaveBeenCalledWith(
        expect.objectContaining({
          backend: "codex",
          input: [{ type: "text", text: "after this, deploy" }],
          queueEntryId: expect.stringMatching(/^queued-turn-/),
          threadId: "t-local",
        }),
      );
    });
    expect(desktopApi.steerTurn).not.toHaveBeenCalled();
    const row = await screen.findByLabelText("Queued message");
    expect(row.textContent).toContain("after this, deploy");
    expect(
      result.current.getQueuedTurns(buildThreadComposerScopeKey("codex", "t-local")),
    ).toEqual([
      expect.objectContaining({
        backendQueuePending: false,
        queueEntryId: "queue-owner-live",
        text: "after this, deploy",
      }),
    ]);
    // The band row is the receipt; a steer notice would claim otherwise.
    expect(screen.queryByText("Steered into the running turn.")).toBeNull();
    expect(onUserRepliedToThread).toHaveBeenCalledWith(thread);
  });

  it("keeps a queued copy apart from a running prompt with the same text", async () => {
    // The running turn's own prompt is "continue". Queueing "continue" again
    // is a second message, not that one, so it keeps its own transcript copy.
    const { api } = queuingOwner();
    const desktopApi = busyApi({
      readThread: vi.fn(async () => ({
        backend: "codex",
        threadId: "t-local",
        threadStatus: "active",
        replay: {
          entries: [
            {
              type: "message",
              id: "m-prompt",
              role: "user",
              text: "continue",
              parts: [{ type: "text", text: "continue" }],
              createdAt: 1,
              turn: { id: "turn-live", status: "in_progress" },
            },
            {
              type: "message",
              id: "m-live",
              role: "assistant",
              text: "working on it",
              parts: [{ type: "text", text: "working on it" }],
              createdAt: 2,
              turn: { id: "turn-live", status: "in_progress" },
            },
          ],
          messages: [],
          pagination: { supportsPagination: false, hasPreviousPage: false },
        },
      })),
      ...api,
    } as unknown as Partial<DesktopApi>);
    const { result } = renderHook(() => useComposerDraftStore());
    renderCard({
      composerDraftStore: result.current,
      desktopApi,
      thread: localThread(BUSY),
    });
    await screen.findByText("working on it");
    await screen.findByRole("button", { name: "Queue" });
    await typeAndSend("Local work", "continue");

    await screen.findByLabelText("Queued message");
    await waitFor(() => {
      expect(
        screen.getAllByText("continue", { ignore: IGNORE_COMPOSER }).length,
      ).toBe(3);
    });
  });

  it("queues from the Queue button too", async () => {
    const { startTurn, api } = queuingOwner();
    const desktopApi = busyApi(api);
    const { result } = renderHook(() => useComposerDraftStore());
    renderCard({
      composerDraftStore: result.current,
      desktopApi,
      thread: localThread(BUSY),
    });
    const queue = (await screen.findByRole("button", {
      name: "Queue",
    })) as HTMLButtonElement;
    const input = await findReadyTextbox( { name: "Message Local work" });
    fireEvent.change(input, { target: { value: "after this, deploy" } });
    await waitFor(() => expect(queue.disabled).toBe(false));
    await act(async () => {
      fireEvent.click(queue);
    });

    await screen.findByLabelText("Queued message");
    expect(startTurn).toHaveBeenCalledTimes(1);
    expect(desktopApi.steerTurn).not.toHaveBeenCalled();
  });

  it("queues before the running turn is identified", async () => {
    // Unlike a steer, Queue never aims at a turn id: the owner decides what
    // the message waits behind.
    const { startTurn, api } = queuingOwner();
    const desktopApi = busyApi({
      readThread: vi.fn(async () => ({
        backend: "codex",
        threadId: "t-local",
        replay: {
          entries: [],
          messages: [],
          pagination: { supportsPagination: false, hasPreviousPage: false },
        },
      })),
      ...api,
    } as unknown as Partial<DesktopApi>);
    const { result } = renderHook(() => useComposerDraftStore());
    renderCard({
      composerDraftStore: result.current,
      desktopApi,
      thread: localThread(BUSY),
    });
    await screen.findByRole("button", { name: "Queue" });
    await typeAndSend("Local work", "whenever you are free");

    await screen.findByLabelText("Queued message");
    expect(startTurn).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("says why when the bridge cannot queue", async () => {
    const desktopApi = busyApi({ startTurn: undefined } as unknown as Partial<DesktopApi>);
    renderCard({ desktopApi, thread: localThread(BUSY) });
    await screen.findByRole("button", { name: "Queue" });
    const input = await typeAndSend("Local work", "nowhere to go");

    expect((await screen.findByRole("alert")).textContent).toBe(
      "Sending is not available for this thread.",
    );
    // Nothing reached the backend, so the operator keeps what they typed.
    await waitFor(() => {
      expect(input.value).toBe("nowhere to go");
    });
    expect(desktopApi.steerTurn).not.toHaveBeenCalled();
  });

  it("queues a peer's message with that peer", async () => {
    const { startTurn, api } = queuingOwner("t-remote");
    const desktopApi = busyApi(api);
    const { result } = renderHook(() => useComposerDraftStore());
    renderCard({
      composerDraftStore: result.current,
      desktopApi,
      thread: remoteThread(BUSY),
    });
    await screen.findByRole("button", { name: "Queue" });
    await typeAndSend("Remote work", "over there, later");

    await waitFor(() => {
      expect(startTurn).toHaveBeenCalledWith(
        expect.objectContaining({
          federationTarget: { scope: "remote", instanceId: "pwr_peer" },
          threadId: "t-remote",
        }),
      );
    });
    await screen.findByLabelText("Queued message");
    expect(desktopApi.steerTurn).not.toHaveBeenCalled();
  });
});

describe("StarMapChatCard mentions", () => {
  beforeEach(() => {
    // The directory/thread population is cached across cards on purpose;
    // that cache must not leak between specs.
    resetComposerMentionSourcesCache();
  });

  const SNAPSHOT = {
    directories: [
      {
        key: "d-app",
        kind: "repo",
        label: "app",
        latestUpdatedAt: 2,
        path: "/Users/dev/app",
      },
    ],
    threads: [
      localThread(),
      localThread({ id: "t-other", title: "Rewrite the parser" }),
    ],
  };

  function mentionPage(request: NavigationQueryRequest, population = SNAPSHOT): NavigationQueryPage {
    return {
      protocol: 2,
      queryKey: JSON.stringify(request.query),
      generation: "fixture",
      ownerEpoch: "fixture",
      countsRevision: "fixture",
      coverage: { state: "complete" },
      counts: { total: population.threads.length, active: 0, unread: 0, review: 0 },
      complete: true,
      directories: request.query.kind === "directory-index"
        ? population.directories.map((directory) => ({
            key: directory.key,
            kind: "directory",
            label: directory.label,
            path: directory.path,
            latestUpdatedAt: directory.latestUpdatedAt,
            counts: { total: 0, active: 0, unread: 0, review: 0 },
            pinnedRootCount: 0,
            unpinnedRootCount: 0,
            launchpadPresent: false,
          }))
        : [],
      entries: request.query.kind === "directory-index" ? [] : population.threads.map((thread) => ({
        row: {
          ref: { backend: thread.source, threadId: thread.id },
          rowRevision: "fixture",
          id: thread.id,
          source: thread.source,
          title: thread.title,
          titleSource: thread.titleSource,
          linkedDirectories: thread.linkedDirectories,
          inbox: thread.inbox,
          prs: thread.prs,
          gitBranch: thread.gitBranch,
          ordinaryChildCount: 0,
          nativeSubAgentGroupPresent: false,
          queueCount: 0,
          queueState: "unknown",
        },
        orderKey: thread.id,
        placement: { kind: "root" },
      })),
    };
  }

  function mentionApi(overrides: Partial<DesktopApi> = {}): DesktopApi {
    return buildApi({
      getNavigationSnapshot: vi.fn(() => { throw new Error("Deprecated collection read"); }),
      getNavigationQueryPage: vi.fn(async (request) => mentionPage(request)),
      listSkills: vi.fn(async () => ({
        backend: "codex",
        fetchedAt: 1,
        data: [
          {
            cwd: "/Users/dev/app",
            skills: [{ name: "deploy", path: "/skills/deploy.md" }],
          },
        ],
      })),
      ...overrides,
    } as unknown as Partial<DesktopApi>);
  }

  function composer() {
    return screen.getByRole("textbox", { name: "Message Local work" });
  }

  it("loads skills only once the operator types $", async () => {
    // A card the operator only reads must not pay for a skill list.
    const desktopApi = mentionApi();
    renderCard({ desktopApi, thread: localThread() });
    await screen.findByRole("button", { name: "Send" });
    expect(desktopApi.listSkills).not.toHaveBeenCalled();

    fireEvent.change(composer(), { target: { value: "run $dep" } });
    await waitFor(() => {
      expect(desktopApi.listSkills).toHaveBeenCalled();
    });
    expect(
      (await screen.findByRole("option")).textContent,
    ).toContain("$deploy");
  });

  it("shows a remote owner's home-relative match when the viewer has a different home", async () => {
    const bootstrap = window as typeof window & { __pwragentHomeDir?: string };
    const previousHome = bootstrap.__pwragentHomeDir;
    bootstrap.__pwragentHomeDir = "/Users/viewer";
    try {
      const desktopApi = mentionApi({ getNavigationQueryPage: vi.fn(async (request) => ({
        ...mentionPage(request),
        ...(request.query.kind === "directory-index" ? { directoryMatch: "mention" as const } : {}),
      })) });
      const thread = remoteThread();
      renderCard({ desktopApi, thread });
      const input = await findReadyTextbox({ name: "Message Remote work" });
      expect(desktopApi.getNavigationQueryPage).not.toHaveBeenCalled();
      fireEvent.change(input, { target: { value: "check @~/app" } });
      await screen.findByRole("option", { name: /\/Users\/dev\/app$/ });
      expect(desktopApi.getNavigationQueryPage).toHaveBeenCalledWith(expect.objectContaining({
        federationTarget: thread.federation!.ref.target,
        query: { kind: "directory-index", match: "mention", filter: "~/app" },
      }), expect.any(String));
    } finally {
      bootstrap.__pwragentHomeDir = previousHome;
    }
  });

  it("offers tracked directories on @ and links them as markdown", async () => {
    const desktopApi = mentionApi();
    renderCard({ desktopApi, thread: localThread() });
    await screen.findByRole("button", { name: "Send" });
    expect(desktopApi.getNavigationSnapshot).not.toHaveBeenCalled();

    fireEvent.change(composer(), { target: { value: "check @ap" } });
    const option = await screen.findByRole("option");
    expect(option.textContent).toContain("app");

    fireEvent.click(option);
    fireEvent.keyDown(composer(), { key: "Enter" });
    await waitFor(() => {
      expect(desktopApi.startTurn).toHaveBeenCalledWith(
        expect.objectContaining({
          input: [
            { type: "text", text: "check [@app](/Users/dev/app)" },
          ],
        }),
      );
    });
  });

  it("requests bounded owner matches for each picker query", async () => {
    // Load-bearing, and not only for caching: the sources memo changes
    // identity when the fetch lands, which re-runs the effect that asked
    // for it. Without the cache's staleness guard that is a fetch loop,
    // and it would run at typing speed rather than showing up as an error.
    const desktopApi = mentionApi();
    renderCard({ desktopApi, thread: localThread() });
    await screen.findByRole("button", { name: "Send" });

    for (const value of ["look in @", "look in @a", "look in @ap"]) {
      fireEvent.change(composer(), { target: { value } });
      await screen.findByRole("option");
    }
    expect(desktopApi.getNavigationSnapshot).not.toHaveBeenCalled();
    await waitFor(() => expect(desktopApi.getNavigationQueryPage).toHaveBeenCalledTimes(6));
  });

  it("refreshes a fresh mention cache after project registration", async () => {
    let notifyNavigationChanged: (() => void) | undefined;
    let registered = false;
    const getNavigationQueryPage = vi.fn(async (request: NavigationQueryRequest) =>
      mentionPage(request, !registered ? SNAPSHOT : {
        ...SNAPSHOT,
        directories: [
          ...SNAPSHOT.directories,
          {
            key: "d-new-project",
            kind: "repo",
            label: "new-project",
            latestUpdatedAt: 3,
            path: "/Users/dev/new-project",
          },
        ],
      }));
    const onNavigationMentionSourcesChanged = vi.fn(
      (callback: () => void) => {
        notifyNavigationChanged = callback;
        return () => undefined;
      },
    );
    const desktopApi = mentionApi({
      getNavigationQueryPage,
      onNavigationMentionSourcesChanged,
    });
    renderCard({ desktopApi, thread: localThread() });
    await screen.findByRole("button", { name: "Send" });
    expect(onNavigationMentionSourcesChanged).toHaveBeenCalledOnce();

    fireEvent.change(composer(), { target: { value: "check @ap" } });
    expect((await screen.findByRole("option")).textContent).toContain("app");
    fireEvent.change(composer(), { target: { value: "check " } });

    registered = true;
    act(() => notifyNavigationChanged?.());
    expect(getNavigationQueryPage).toHaveBeenCalledTimes(2);
    fireEvent.change(composer(), { target: { value: "check @new" } });

    await waitFor(() => {
      expect(screen.getByRole("option").textContent).toContain("new-project");
    });
  });

  it("preserves local threads and PRs alongside peer matches in a remote card's # picker", async () => {
    const local = localThread({ title: "Local reference work 123", prs: [{
      provider: "github.com", org: "example", repo: "demo", number: 123, state: "passing",
      title: "Local reference PR", url: "https://github.com/example/demo/pull/123",
    }] });
    const remote = remoteThread({ title: "Remote reference work 123" });
    const current = remoteThread({ id: "current", federation: {
      instanceLabel: "Studio Mac", ref: { backend: "codex", threadId: "current",
        target: { scope: "remote", instanceId: "pwr_peer" } },
    } });
    const desktopApi = mentionApi({
      getNavigationQueryPage: vi.fn(async (request) => mentionPage(request, {
        ...SNAPSHOT, threads: request.federationTarget?.scope === "remote" ? [remote] : [local],
      })),
      jumpSearchRemoteThreads: vi.fn(async () => ({ results: [remote] })),
    });
    renderCard({ desktopApi, thread: current });
    const input = await findReadyTextbox({ name: "Message Remote work" });
    expect(desktopApi.getNavigationQueryPage).not.toHaveBeenCalled();
    expect(desktopApi.jumpSearchRemoteThreads).not.toHaveBeenCalled();
    fireEvent.change(input, { target: { value: "See #123" } });
    await screen.findByRole("option", { name: /Remote reference work/ });
    const localOption = await screen.findByRole("option", { name: /Local reference work/ });
    expect(screen.getByRole("option", { name: /Local reference PR/ })).not.toBeNull();
    expect(desktopApi.jumpSearchRemoteThreads).toHaveBeenCalledTimes(1);
    fireEvent.click(localOption);
    expect(within(input).getByText("#Local reference work 123").closest("[data-mention-kind]")?.getAttribute("data-mention-kind")).toBe("thread");
  });

  it("never offers the thread the card is already on", async () => {
    // On a bare `#` the current thread would otherwise take the first row,
    // and referencing it tells the agent nothing it does not have.
    const desktopApi = mentionApi();
    renderCard({ desktopApi, thread: localThread() });
    await screen.findByRole("button", { name: "Send" });

    fireEvent.change(composer(), { target: { value: "see #" } });
    const options = await screen.findAllByRole("option");
    const labels = options.map((option) => option.textContent ?? "");
    expect(labels.some((label) => label.includes("Rewrite the parser"))).toBe(
      true,
    );
    expect(labels.some((label) => label.includes("Local work"))).toBe(false);
  });

  it("keeps an open picker inside the card's gesture guards", async () => {
    // The popover renders in the card rather than through a body portal
    // precisely so these three selectors still cover it. A portalled list
    // would send arrow keys and wheel events straight to the camera.
    const desktopApi = mentionApi();
    renderCard({ desktopApi, thread: localThread() });
    await screen.findByRole("button", { name: "Send" });

    fireEvent.change(composer(), { target: { value: "check @ap" } });
    const option = await screen.findByRole("option");
    expect(option.closest(".star-map-chat-card")).not.toBeNull();
    expect(isStarMapTypingTarget(option)).toBe(true);
    expect(shouldPanOnWheel(option)).toBe(false);
    expect(shouldStartCanvasPan(option)).toBe(false);
  });
});

describe("StarMapChatCard settings menu", () => {
  beforeEach(() => {
    resetComposerMentionSourcesCache();
    // The dismissed-forever preference is cached window-wide so N cards
    // share one settings read; that cache outlives a render tree.
    resetFullAccessRiskWarningCache();
  });

  function settingsApi(overrides: Partial<DesktopApi> = {}): DesktopApi {
    return buildApi({
      listBackends: vi.fn(async () => ({
        fetchedAt: 1,
        backends: [
          {
            kind: "codex",
            label: "Codex",
            available: true,
            methods: [],
            capabilities: {},
            executionModes: [
              { mode: "default", label: "Default Access", available: true },
              { mode: "auto", label: "Auto", available: true },
              { mode: "full-access", label: "Full Access", available: true },
            ],
            launchpadOptions: {
              models: [
                { id: "gpt-5-codex", supportsFast: true },
                {
                  id: "gpt-5-spark",
                  supportsFast: false,
                  supportsImage: false,
                },
              ],
              reasoningEfforts: ["low", "medium", "high"],
              supportsFastMode: true,
            },
          },
        ],
      })),
      setThreadExecutionMode: vi.fn(async () => ({})),
      setThreadModelSettings: vi.fn(async () => ({})),
      ...overrides,
    } as unknown as Partial<DesktopApi>);
  }

  async function openSettingsMenu() {
    fireEvent.click(
      await screen.findByRole("button", { name: /^Thread settings/ }),
    );
  }

  /** Open the model pill once the catalog has listed `model`. */
  async function openModelPanel(model: string): Promise<HTMLElement> {
    await screen.findByRole("button", { name: /^Model settings/ });
    const panel = openModelSettings();
    await within(panel).findByRole("option", { name: model });
    return panel;
  }

  it("describes the backend once on mount with the card's target", async () => {
    const desktopApi = settingsApi();
    renderCard({ desktopApi, thread: remoteThread({ model: "gpt-5-codex" }) });
    await screen.findByRole("button", { name: "Send" });
    await waitFor(() => {
      expect(desktopApi.listBackends).toHaveBeenCalledTimes(1);
    });
    expect(desktopApi.listBackends).toHaveBeenCalledWith({
      includeUnavailable: true,
      federationTarget: { scope: "remote", instanceId: "pwr_peer" },
    });

    // Opening and reopening reuse the loaded options rather than describing
    // again. Image capability gating needs the same summary before the first
    // paste, not only after the settings door has opened.
    await openSettingsMenu();
    fireEvent.keyDown(document, { key: "Escape" });
    await openSettingsMenu();
    expect(desktopApi.listBackends).toHaveBeenCalledTimes(1);
  });

  it("changes the model through the model pill, on the thread's own target", async () => {
    const desktopApi = settingsApi();
    renderCard({ desktopApi, thread: remoteThread({ model: "gpt-5-codex" }) });
    await openModelPanel("gpt-5-spark");
    chooseModelSettingsOption("Model", "gpt-5-spark");
    await waitFor(() => {
      expect(desktopApi.setThreadModelSettings).toHaveBeenCalledWith(
        expect.objectContaining({
          backend: "codex",
          federationTarget: { scope: "remote", instanceId: "pwr_peer" },
          model: "gpt-5-spark",
          threadId: "t-remote",
        }),
      );
    });
  });

  it("picks a model with Daybreak on from its badge, as the composer does", async () => {
    const desktopApi = settingsApi({
      listBackends: vi.fn(async () => ({
        fetchedAt: 1,
        backends: [{
          kind: "codex",
          label: "Codex",
          available: true,
          methods: [],
          capabilities: {},
          executionModes: [],
          launchpadOptions: {
            models: [
              { id: "gpt-5-codex", availableAccessPrograms: { daybreakAvailability: "available", cyber: ["standard"] } },
              { id: "gpt-5-blue", availableAccessPrograms: { daybreakAvailability: "available", cyber: ["standard", "daybreakBlue"] } },
            ],
          },
        }],
      })),
    } as unknown as Partial<DesktopApi>);
    renderCard({ desktopApi, thread: remoteThread({ model: "gpt-5-codex" }) });
    await screen.findByRole("button", { name: /^Model settings/ });
    const panel = openModelSettings();
    const option = await within(panel).findByRole("option", { name: /gpt-5-blue/ });
    expect(within(panel).queryByRole("button", { name: "Daybreak Blue" })).toBeNull();
    fireEvent.click(option.querySelector('[data-trailing-pick="daybreakBlue"]')!);
    await waitFor(() => {
      expect(desktopApi.setThreadModelSettings).toHaveBeenCalledWith(
        expect.objectContaining({ model: "gpt-5-blue", cyberAccessProgram: "daybreakBlue", threadId: "t-remote" }),
      );
    });
  });

  it("lists models the way the composer does: current first, superseded under Other", async () => {
    const desktopApi = settingsApi({
      listBackends: vi.fn(async () => ({
        fetchedAt: 1,
        backends: [{
          kind: "codex",
          label: "Codex",
          available: true,
          methods: [],
          capabilities: {},
          executionModes: [],
          launchpadOptions: { models: codexCatalogModels() },
        }],
      })),
    } as unknown as Partial<DesktopApi>);
    renderCard({ desktopApi, thread: localThread({ model: "gpt-6.1-sol" }) });
    const panel = await openModelPanel("GPT-6.1-Sol");

    // An existing Codex thread keeps its provider, so the provider's model
    // is not offered here, as in the full composer.
    expect(modelSettingsOptionNames("Model")).toEqual(CURRENT_CODEX_MODEL_LABELS);
    fireEvent.click(within(panel).getByRole("button", { name: "Other" }));
    const other = within(panel).getByRole("listbox", { name: "Model: Other" });
    expect(within(other).getAllByRole("option").map((option) =>
      option.querySelector(".model-settings__option-label")?.textContent))
      .toEqual(SUPERSEDED_CODEX_MODEL_LABELS);
    chooseModelSettingsOption("Model", "GPT-5.6-Sol");
    await waitFor(() => {
      expect(desktopApi.setThreadModelSettings).toHaveBeenCalledWith(
        expect.objectContaining({ model: "gpt-5.6-sol" }),
      );
    });
  });

  it("lists any Codex catalog for this thread by the shared model menu rule", async () => {
    await fc.assert(fc.asyncProperty(codexCatalogWithChoiceArbitrary, async ([models, threadModel]) => {
      const desktopApi = settingsApi({
        listBackends: vi.fn(async () => ({
          fetchedAt: 1,
          backends: [{
            kind: "codex",
            label: "Codex",
            available: true,
            methods: [],
            capabilities: {},
            executionModes: [],
            launchpadOptions: { models },
          }],
        })),
      } as unknown as Partial<DesktopApi>);
      const expected = expectedModelDropdown({
        kind: "codex",
        models,
        thread: { model: threadModel.id },
        otherInline: true,
      });
      try {
        renderCard({ desktopApi, thread: localThread({ model: threadModel.id }) });
        await screen.findByRole("button", { name: /^Model settings/ });
        const panel = openModelSettings();
        // Until the describe lands the list holds only the thread's model.
        await waitFor(() => {
          expect(within(panel).queryByText("Loading models…")).toBeNull();
        });
        expectModelSettingsToList(panel, expected);
      } finally {
        cleanup();
      }
    }), { numRuns: 10 });
  });

  it("updates image gating immediately after an optimistic model change", async () => {
    vi.mocked(normalizeImageFile).mockClear();
    const desktopApi = settingsApi();
    renderCard({ desktopApi, thread: localThread({ model: "gpt-5-codex" }) });
    await openModelPanel("gpt-5-spark");
    chooseModelSettingsOption("Model", "gpt-5-spark");
    await waitFor(() => {
      expect(modelSettingsPill().getAttribute("data-model")).toBe("gpt-5-spark");
    });
    const input = await findReadyTextbox( { name: "Message Local work" });
    const image = new File(["spark"], "spark.png", { type: "image/png" });

    transferImage(input, image, "paste");

    expect((await screen.findByRole("alert")).textContent).toContain(
      "gpt-5-spark doesn't support image attachments.",
    );
    expect(normalizeImageFile).not.toHaveBeenCalled();
  });

  /**
   * The Full Access confirmation is the shared renderer gate, not the
   * composer's own state: this chip escalated a thread in one un-gated
   * click for as long as the dialog lived inside `Composer`. The strip's
   * access picker now confirms inline, as the composer's does, asking the
   * gate whether to and committing through it.
   */
  async function chooseAccessMode(value: ThreadExecutionMode): Promise<void> {
    await screen.findByRole("button", { name: /^Access: / });
    chooseAccessStop(value);
  }

  /** Settings reads resolve a tick after mount; the gate reads false until then. */
  async function settleDismissedRead(desktopApi: DesktopApi): Promise<void> {
    await waitFor(() => {
      expect(desktopApi.readFullAccessPolicy).toHaveBeenCalled();
    });
    await act(async () => {
      await Promise.resolve();
    });
  }

  function settingsSnapshotApi(
    fullAccessRiskWarningDismissed: boolean,
    overrides: Partial<DesktopApi> = {},
  ): DesktopApi {
    return settingsApi({
      readFullAccessPolicy: vi.fn(async () => ({
        fullAccessRiskWarningDismissed,
      })),
      ...overrides,
    } as unknown as Partial<DesktopApi>);
  }

  it("confirms the first escalation to Full Access inline before applying it", async () => {
    const desktopApi = settingsApi();
    renderCard({
      desktopApi,
      thread: localThread({ executionMode: "default", model: "gpt-5-codex" }),
    });
    await chooseAccessMode("full-access");

    const panel = openAccessPicker();
    expect(panel.textContent).toContain("reach the network");
    expect(
      screen.queryByRole("dialog", { name: "Enable Full Access?" }),
    ).toBeNull();
    expect(desktopApi.setThreadExecutionMode).not.toHaveBeenCalled();
    // The level holds until Allow.
    expect(accessTrigger().getAttribute("aria-label")).toBe("Access: Default Access");

    allowAccessStop();
    await waitFor(() => {
      expect(desktopApi.setThreadExecutionMode).toHaveBeenCalledWith({
        backend: "codex",
        executionMode: "full-access",
        federationTarget: undefined,
        threadId: "t-local",
      });
    });
  });

  it("keeps the model panel's input off the map behind it", async () => {
    // The panel portals out of the card's DOM but not its React tree, so a
    // press on the effort bar reached the map's canvas pan: the bar is not
    // a button and the panel is outside every `.star-map-*` container.
    const onPointerDown = vi.fn();
    const onKeyDown = vi.fn();
    render(
      <div onKeyDown={onKeyDown} onPointerDown={onPointerDown}>
        {card({ desktopApi: settingsApi(), thread: localThread({ model: "gpt-5-codex" }) })}
      </div>,
    );
    const panel = await openModelPanel("gpt-5-spark");
    const track = within(panel).getByRole("slider", { name: "Effort" });
    expect(shouldStartCanvasPan(track)).toBe(true);
    onPointerDown.mockClear();
    onKeyDown.mockClear();

    fireEvent.pointerDown(track, { button: 0, pointerId: 1 });
    fireEvent.pointerUp(track, { button: 0, pointerId: 1 });
    fireEvent.keyDown(panel, { key: "a" });

    expect(onPointerDown).not.toHaveBeenCalled();
    expect(onKeyDown).not.toHaveBeenCalled();
    // The pill itself still reaches the card, which raises on press.
    fireEvent.pointerDown(modelSettingsPill(), { button: 0 });
    expect(onPointerDown).toHaveBeenCalledTimes(1);
  });

  it("keeps the access panel's input off the map behind it", async () => {
    // Like the model pill's, the access panel portals out of the card's DOM
    // but not out of its React tree, and the Star Map's ancestors pan the
    // canvas on pointerdown and unwind the selection on Escape.
    const onPointerDown = vi.fn();
    const onKeyDown = vi.fn();
    const desktopApi = settingsApi();
    render(
      <div onKeyDown={onKeyDown} onPointerDown={onPointerDown}>
        {card({
          desktopApi,
          thread: localThread({
            executionMode: "default",
            model: "gpt-5-codex",
          }),
        })}
      </div>,
    );
    await chooseAccessMode("full-access");
    const panel = openAccessPicker();
    const track = within(panel).getByRole("slider", { name: "Access level" });
    expect(shouldStartCanvasPan(track)).toBe(true);
    onPointerDown.mockClear();
    onKeyDown.mockClear();

    // Allow first: a press on the bar chooses a stop, which drops the
    // pending Full Access and its Allow.
    fireEvent.pointerDown(within(panel).getByRole("button", { name: /^Allow / }), { button: 0 });
    fireEvent.pointerDown(track, { button: 0, pointerId: 1 });
    fireEvent.pointerUp(track, { button: 0, pointerId: 1 });
    fireEvent.keyDown(panel, { key: "a" });

    expect(onPointerDown).not.toHaveBeenCalled();
    expect(onKeyDown).not.toHaveBeenCalled();
    // The trigger itself still reaches the card, which raises on press.
    fireEvent.pointerDown(accessTrigger(), { button: 0 });
    expect(onPointerDown).toHaveBeenCalledTimes(1);
  });

  it("leaves the thread on Default Access when the confirmation is cancelled", async () => {
    const desktopApi = settingsApi();
    renderCard({
      desktopApi,
      thread: localThread({ executionMode: "default", model: "gpt-5-codex" }),
    });
    await chooseAccessMode("full-access");

    const panel = openAccessPicker();
    fireEvent.click(within(panel).getByRole("button", { name: "Cancel" }));

    expect(within(panel).queryByRole("button", { name: /^Allow / })).toBeNull();
    expect(desktopApi.setThreadExecutionMode).not.toHaveBeenCalled();
    // The trigger carries the level in its accessible name, so this is the
    // operator's own view of the thread still being on Default Access.
    expect(accessTrigger().getAttribute("aria-label")).toBe("Access: Default Access");
  });

  it("skips the confirmation once the operator dismissed it on this desktop", async () => {
    const desktopApi = settingsSnapshotApi(true);
    renderCard({
      desktopApi,
      thread: localThread({ executionMode: "default", model: "gpt-5-codex" }),
    });
    await settleDismissedRead(desktopApi);
    await chooseAccessMode("full-access");

    expect(screen.queryByRole("button", { name: /^Allow / })).toBeNull();
    expect(
      screen.queryByRole("dialog", { name: "Enable Full Access?" }),
    ).toBeNull();
    await waitFor(() => {
      expect(desktopApi.setThreadExecutionMode).toHaveBeenCalledWith({
        backend: "codex",
        executionMode: "full-access",
        federationTarget: undefined,
        threadId: "t-local",
      });
    });
  });

  it("allows one escalation without dismissing the warning for later ones", async () => {
    // The inline confirmation has no "Do not warn me again": Allow confirms
    // this change only, and the preference stays where it was.
    const writeSettingsConfig = vi.fn();
    const desktopApi = settingsSnapshotApi(false, {
      writeSettingsConfig,
    } as unknown as Partial<DesktopApi>);
    renderCard({
      desktopApi,
      thread: localThread({ executionMode: "default", model: "gpt-5-codex" }),
    });
    await settleDismissedRead(desktopApi);
    await chooseAccessMode("full-access");
    allowAccessStop();

    await waitFor(() => {
      expect(desktopApi.setThreadExecutionMode).toHaveBeenCalledWith(
        expect.objectContaining({ executionMode: "full-access" }),
      );
    });
    expect(writeSettingsConfig).not.toHaveBeenCalled();
  });

  it("drops back to Default Access without a confirmation", async () => {
    // The gate is an escalation gate; de-escalating is never risky and
    // must stay one click.
    const desktopApi = settingsApi();
    renderCard({
      desktopApi,
      thread: localThread({
        executionMode: "full-access",
        model: "gpt-5-codex",
      }),
    });
    await chooseAccessMode("default");

    expect(screen.queryByRole("button", { name: /^Allow / })).toBeNull();
    expect(
      screen.queryByRole("dialog", { name: "Enable Full Access?" }),
    ).toBeNull();
    await waitFor(() => {
      expect(desktopApi.setThreadExecutionMode).toHaveBeenCalledWith({
        backend: "codex",
        executionMode: "default",
        federationTarget: undefined,
        threadId: "t-local",
      });
    });
  });

  it("keeps Full Access selected until the server applies Auto", async () => {
    const desktopApi = settingsApi();
    renderCard({
      desktopApi,
      thread: localThread({
        executionMode: "full-access",
        model: "gpt-5-codex",
      }),
    });
    await chooseAccessMode("auto");

    await waitFor(() => {
      expect(desktopApi.setThreadExecutionMode).toHaveBeenCalledWith(
        expect.objectContaining({ executionMode: "auto" }),
      );
    });
    expect(accessTrigger().getAttribute("aria-label")).toBe("Access: Full Access");
    expect(accessTrigger().getAttribute("value")).toBe("full-access");
  });

  it("hides Access when the backend describes only one available mode", async () => {
    // The ACP shape: the registry describes no full-access mode, and
    // setThreadExecutionMode would be an acknowledged no-op — so the menu
    // must not offer a working-looking Full Access row.
    const desktopApi = settingsApi({
      listBackends: vi.fn(async () => ({
        fetchedAt: 1,
        backends: [
          {
            kind: "codex",
            label: "Codex",
            available: true,
            methods: [],
            capabilities: {},
            executionModes: [
              { mode: "default", label: "Default Access", available: true },
              { mode: "full-access", label: "Full Access", available: false },
            ],
            launchpadOptions: {
              models: [{ id: "gpt-5-codex", supportsFast: true }],
              reasoningEfforts: ["low", "high"],
              supportsFastMode: true,
            },
          },
        ],
      })),
    } as unknown as Partial<DesktopApi>);
    renderCard({ desktopApi, thread: localThread({ model: "gpt-5-codex" }) });

    // The pill's Speed row only renders once the describe landed, so its
    // presence proves Access's absence is a decision, not a race.
    await screen.findByRole("button", { name: /^Model settings/ });
    await waitFor(() => {
      expect(within(openModelSettings()).queryByRole("button", { name: "Fast" })).toBeTruthy();
    });
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    expect(queryAccessTriggers()).toEqual([]);
  });

  it("locks Fast where the account may not use it", async () => {
    const listBackends = vi.fn(async () => ({
      fetchedAt: 1,
      backends: [
        {
          kind: "codex",
          label: "Codex",
          available: true,
          codexFastAllowed: false,
          methods: [],
          capabilities: {},
          executionModes: [{ mode: "default", label: "Default Access", available: true }],
          launchpadOptions: {
            models: [{ id: "gpt-5-codex", supportsFast: true, reasoningEfforts: ["low", "high"] }],
            reasoningEfforts: ["low", "high"],
            supportsFastMode: true,
          },
        },
      ],
    }));
    const desktopApi = settingsApi({ listBackends } as unknown as Partial<DesktopApi>);
    renderCard({ desktopApi, thread: localThread({ fastMode: false, model: "gpt-5-codex" }) });
    await screen.findByRole("button", { name: /^Model settings/ });
    await waitFor(() => expect(listBackends).toHaveBeenCalled());
    await waitFor(() => {
      expect(within(openModelSettings()).getByRole("slider")).toBeTruthy();
    });
    expect(within(openModelSettings()).getByRole("button", { name: "Fast" }).getAttribute("aria-disabled")).toBe("true");
  });

  it("toggles fast mode for a model that supports it", async () => {
    const desktopApi = settingsApi();
    renderCard({
      desktopApi,
      thread: localThread({ fastMode: false, model: "gpt-5-codex" }),
    });
    await screen.findByRole("button", { name: /^Model settings/ });
    await waitFor(() => {
      expect(within(openModelSettings()).queryByRole("button", { name: "Fast" })).toBeTruthy();
    });
    chooseSpeed("Fast");
    await waitFor(() => {
      expect(desktopApi.setThreadModelSettings).toHaveBeenCalledWith(
        expect.objectContaining({
          backend: "codex",
          fastMode: true,
          model: "gpt-5-codex",
          threadId: "t-local",
        }),
      );
    });
  });
});

describe("StarMapChatCard title bar", () => {
  it("carries the instance as its celestial mark, not as bar text", async () => {
    // The bar has one scarce resource: horizontal room the thread title
    // needs. A full hostname plus directory ("Harold-MBP-M2-Max / work")
    // spent more of it than the title did, so the machine reads as the
    // same mark the map already gives it and the name moves to the
    // accessible name and the hover tooltip. Assert BOTH halves: the
    // name must be gone from the bar's text, and still reachable by
    // name — dropping it entirely would trade a cramped title for an
    // unidentifiable card.
    await renderCardSettled({
      desktopApi: buildApi(),
      instanceIcon: "moon",
      instanceLabel: "Studio Mac",
      thread: remoteThread(),
    });

    const banner = screen.getByRole("banner", { hidden: true });
    expect(banner.textContent).not.toContain("Studio Mac");
    expect(
      screen.getByRole("img", { name: "Instance: Studio Mac" }),
    ).toBeTruthy();
  });

  it("keeps the name visible when no celestial mark can render", () => {
    // Two ways to have a label and no usable icon: the assignment
    // snapshot has not landed yet (undefined), or a peer on a newer
    // build named an id this build does not know — the celestial
    // contract makes that "unassigned" and CelestialIcon renders null
    // for it. Either way the slot must fall back to the name rather
    // than going blank.
    for (const instanceIcon of [undefined, "quasar"]) {
      const view = renderCard({
        desktopApi: buildApi(),
        instanceIcon,
        instanceLabel: "Studio Mac",
        thread: remoteThread(),
      });

      const banner = screen.getByRole("banner", { hidden: true });
      expect(banner.textContent).toContain("Studio Mac");
      view.unmount();
    }
  });

  it("gathers the card's controls into one group, close kept apart", async () => {
    // Three lone glyphs drifting across the bar read as unrelated; the
    // group is what makes them one row of controls. Close stays outside
    // it — a destructive control should not sit flush against the ones
    // the hand reaches for repeatedly.
    await renderCardSettled({
      desktopApi: buildApi(),
      instanceIcon: "moon",
      instanceLabel: "Studio Mac",
      thread: remoteThread(),
    });

    const actions = document.querySelector(".star-map-chat-card__actions");
    expect(actions).toBeTruthy();
    const grouped = [...(actions?.querySelectorAll("button") ?? [])].map(
      (button) => button.getAttribute("aria-label"),
    );
    expect(grouped).toEqual([
      "Show thread context for Remote work",
      "Open terminal for Remote work",
      "Open Remote work in the full thread view",
    ]);
    expect(actions?.querySelector(".star-map-chat-card__close")).toBeNull();
  });
});

describe("StarMapChatCard title bar tooltips", () => {
  function hoverTooltipText(control: Element): string | undefined {
    fireEvent.mouseEnter(control);
    return document.querySelector('[role="tooltip"]')?.textContent ?? undefined;
  }

  it("gives every bar control a hover tooltip, not just some of them", async () => {
    // The bar lost its words: the instance is an icon, Open is ↗, and the
    // toggles were always glyphs. A tooltip on only one of them reads as
    // the others being broken — which is exactly how it shipped and how
    // it got caught. This asserts the SET, so the next glyph added here
    // cannot land without one.
    await renderCardSettled({
      desktopApi: buildApi(),
      instanceIcon: "moon",
      instanceLabel: "Studio Mac",
      thread: remoteThread(),
    });

    const bar = screen.getByRole("banner", { hidden: true });
    const controls = [
      ...bar.querySelectorAll("button, .star-map-chat-card__instance"),
    ];
    expect(controls.length).toBe(5);
    for (const control of controls) {
      expect(hoverTooltipText(control)).toBeTruthy();
      fireEvent.mouseLeave(control);
    }
  });

  it("says what a toggle will do, and keeps saying it after the click", () => {
    // A toggle's tooltip names the ACTION, which is the opposite of the
    // state it is in. The pointer does not leave on click, so a label
    // left un-flipped would sit there offering the thing just done.
    const view = renderCard({
      desktopApi: buildApi(),
      instanceLabel: "Studio Mac",
      thread: remoteThread(),
    });

    const terminal = screen.getByRole("button", {
      name: "Open terminal for Remote work",
    });
    expect(hoverTooltipText(terminal)).toBe("Open terminal");
    fireEvent.click(terminal);
    expect(document.querySelector('[role="tooltip"]')?.textContent).toBe(
      "Close terminal",
    );
    view.unmount();
  });

  it("leaves a tooltip another control owns alone when a toggle fires", async () => {
    // A toggle re-labels its own tooltip after the click. `update` writes
    // to whatever tooltip is on screen, so without an owner check a
    // keyboard activation — pointer still resting on the title, focus
    // moved by Tab — rewrote the TITLE's tooltip in place.
    await renderCardSettled({
      desktopApi: buildApi(),
      instanceLabel: "Studio Mac",
      thread: remoteThread(),
    });

    const title = document.querySelector(".star-map-chat-card__title");
    expect(hoverTooltipText(title as Element)).toBe("Remote work");
    fireEvent.click(
      screen.getByRole("button", { name: "Show thread context for Remote work" }),
    );
    expect(document.querySelector('[role="tooltip"]')?.textContent).toBe(
      "Remote work",
    );
  });

  it("tells a peer card where ↗ lands even with no label for that peer", async () => {
    // The label is decoration; the destination is not. StarMapScreen
    // reads the label straight out of `displayLabelById`, so an unlinked
    // peer leaves it undefined — and the sentence used to collapse to
    // "the main window" while ↗ opened a federation window.
    await renderCardSettled({
      desktopApi: buildApi(),
      thread: remoteThread(),
    });

    expect(
      hoverTooltipText(
        screen.getByRole("button", {
          name: "Open Remote work in the full thread view",
        }),
      ),
    ).toBe("Open in a window connected to that instance");
  });

  it("names the peer in the ↗ tooltip, since the bar only shows its icon", async () => {
    // ↗ does not land in the same place for every card, and the machine
    // is no longer written out beside it.
    await renderCardSettled({
      desktopApi: buildApi(),
      instanceIcon: "moon",
      instanceLabel: "Studio Mac",
      thread: remoteThread(),
    });

    expect(
      hoverTooltipText(
        screen.getByRole("button", {
          name: "Open Remote work in the full thread view",
        }),
      ),
    ).toBe("Open in a window connected to Studio Mac");
  });
});

describe("Star Map exact detail and FIFO authority", () => {
  it("keeps a visible row read-only until exact configuration and every FIFO page arrive", async () => {
    const detail = deferred<Awaited<ReturnType<NonNullable<DesktopApi["getNavigationSelectedDetail"]>>>>();
    const queue = deferred<Awaited<ReturnType<NonNullable<DesktopApi["getNavigationQueueProjection"]>>>>();
    const ref = { backend: "codex" as const, threadId: "t-remote", ownerInstanceId: "pwr_peer" };
    const desktopApi = buildApi({
      getNavigationSelectedDetail: vi.fn(() => detail.promise),
      getNavigationQueueProjection: vi.fn()
        .mockResolvedValueOnce({ protocol: 2, ref, revision: "fifo", readiness: "ready", complete: false, entries: [], nextCursor: "next" })
        .mockReturnValueOnce(queue.promise),
    });
    renderCard({ desktopApi, thread: remoteThread({ model: "stale-row-model" }) });
    const editor = screen.getByRole("textbox", { name: "Message Remote work" });
    expect(editor.getAttribute("contenteditable")).toBe("false");
    await act(async () => detail.resolve({ protocol: 2, ref, revision: "detail", readiness: "ready", identity: "present",
      collections: [{ name: "environmentActionRuns", count: 10, revision: "logs" }],
      thread: remoteThread({ model: "owner-model" }),
    }));
    expect(editor.getAttribute("contenteditable")).toBe("false");
    expect(desktopApi.startTurn).not.toHaveBeenCalled();
    await act(async () => queue.resolve({ protocol: 2, ref, revision: "fifo", readiness: "ready", complete: true, entries: [] }));
    await waitFor(() => expect(editor.getAttribute("contenteditable")).toBe("true"));
    expect(modelSettingsPill().textContent).toContain("owner-model");
    expect(vi.mocked(desktopApi.getNavigationSelectedDetail!).mock.calls.filter(([request]) => request.collection)).toHaveLength(0);
    await typeAndSend("Remote work", "ready now");
    await waitFor(() => expect(desktopApi.startTurn).toHaveBeenCalledTimes(1));
  });

  it("requires an upgrade when a bridge only has row and transcript reads", async () => {
    const desktopApi = buildApi({ getNavigationSelectedDetail: undefined, getNavigationQueueProjection: undefined });
    renderCard({ desktopApi, thread: remoteThread() });
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("Upgrade this instance"));
    expect(screen.getByRole("textbox", { name: "Message Remote work" }).getAttribute("contenteditable")).toBe("false");
    expect(desktopApi.startTurn).not.toHaveBeenCalled();
  });
});
