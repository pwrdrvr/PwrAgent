import { migrateHotCpuCaptureRules } from "@pwragent/shared/hot-cpu-rules";
import { probe } from "../test/phase-probes";
import { settleFakeTimers } from "../test/settle-fake-timers";
import "@testing-library/jest-dom/vitest";
import { navigationOwnerApiFixture } from "../test/navigation-owner-api-fixture";
import { getDesktopApi, type DesktopApi } from "../lib/desktop-api";
import { Composer } from "../features/composer/Composer";
import { buildThreadComposerScopeKey, useComposerDraftStore } from "../features/composer/useComposerDraftStore";
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within
} from "../test/phase-probes";
import { resolveNewThreadBackend } from "@pwragent/shared/backend-selection";
import type {
  AgentEvent,
  EnsureDirectoryLaunchpadRequest,
  StartTurnRequest,
  StartTurnResponse,
} from "@pwragent/shared/contracts/agent";
import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import type { BackendSummary } from "@pwragent/shared/contracts/backend";
import type { CreateScheduledThreadActionRequest } from "@pwragent/shared/contracts/scheduled-thread-actions";
import type { DesktopSettingsSnapshot } from "@pwragent/shared/contracts/settings";
import type { FederationPeerSummary, FederationTarget } from "@pwragent/shared/contracts/federation";
import type {
  NavigationSnapshot,
  NavigationLaunchpadDraft,
  NavigationSelectedDetailRequest,
} from "@pwragent/shared/contracts/navigation";
import { afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import {
  App,
  resolveNormalAppEnabled,
} from "../App";


function ownerApi(value: object): DesktopApi {
  const api = value as DesktopApi;
  if (!api.getNavigationSnapshot && !api.getNavigationSnapshotTransport) return api;
  const owners = new Map<string, DesktopApi>();
  const owner = (target?: FederationTarget): DesktopApi => {
    const key = target?.scope === "remote" ? target.instanceId : "local";
    let fixture = owners.get(key);
    if (!fixture) {
      fixture = navigationOwnerApiFixture({ ...api,
        readPopulation: api.getNavigationSnapshot && (async () => {
          const population = await api.getNavigationSnapshot!({
            ...(target?.scope === "remote" ? { federationTarget: target } : {}),
          });
          return target?.scope === "remote" ? { ...population, federationTarget: target } : population;
        }),
        readPopulationTransport: api.getNavigationSnapshotTransport,
      });
      owners.set(key, fixture);
    }
    return fixture;
  };
  return { ...owner(),
    getNavigationQueryPage: (request) => owner(request.federationTarget).getNavigationQueryPage!(request),
    getNavigationSelectedDetail: (request) => owner(request.federationTarget).getNavigationSelectedDetail!(request),
    getNavigationQueueProjection: (request) => owner(request.federationTarget).getNavigationQueueProjection!(request),
    getNavigationLaunchpadConfig: (request) => owner(request.federationTarget).getNavigationLaunchpadConfig!(request),
  };
}

// `App` code-splits the thread detail tree behind `import()`. Vite transforms
// that whole subtree the first time a test opens a thread, and awaited inside a
// test body the cost lands in its 5s `testTimeout` — so the first test to reach
// a transcript was sharing a budget with the compiler. Pay it during collection
// instead; `App` then resolves the same module from cache.
//
// At module scope rather than in `beforeAll` on purpose. The renderer project
// sets no `hookTimeout` (only `desktop-main` does), so a hook here would carry
// vitest's 10s default, and a transform that blew it would fail all 48 tests in
// this file instead of the one that was slow. Collection is not bounded that
// way. `star-map-edge-arrow-render-cost.test.tsx` warms its import the same way.
await import("../features/thread-detail/ThreadView");

beforeAll(() => {
  const emptyRect = {
    bottom: 0,
    height: 0,
    left: 0,
    right: 0,
    toJSON: () => ({}),
    top: 0,
    width: 0,
    x: 0,
    y: 0,
  } as DOMRect;
  const textPrototype = Text.prototype as Text & {
    getClientRects?: () => DOMRect[];
    getBoundingClientRect?: () => DOMRect;
  };
  textPrototype.getClientRects ??= () => [];
  textPrototype.getBoundingClientRect ??= () => emptyRect;
  Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect ??= () => emptyRect;
});

function pasteComposerText(textbox: HTMLElement, value: string): void {
  fireEvent.paste(textbox, {
    clipboardData: {
      files: [],
      getData: (type: string) => (type === "text/plain" ? value : ""),
      items: [],
      types: ["text/plain"],
    },
  });
}

function getComposerValueHost(textbox: HTMLElement): HTMLElement {
  return (
    textbox.closest<HTMLElement>('[data-testid="composer-tiptap-input"]') ??
    textbox
  );
}

// Settle immediate fixture IPC promises before starting DOM polling. Role
// queries over a half-mounted shell otherwise compete with the work that
// makes the heading/composer ready, especially under CPU pressure.
async function renderApp(): Promise<ReturnType<typeof render>> {
  let view!: ReturnType<typeof render>;
  await probe("setup-render", () => act(async () => {
    view = render(<App />);
  }));
  return view;
}

/** The new-thread machine picker, which sits in the title rail. */
function machinePicker(): HTMLElement {
  return screen.getByRole("button", { name: /^Machine(?::|$)/ });
}

function findMachinePicker(): Promise<HTMLElement> {
  return screen.findByRole("button", { name: /^Machine(?::|$)/ });
}

async function clickButton(name: string | RegExp, getContainer?: () => HTMLElement): Promise<void> {
  const getButton = () => {
    const scope = getContainer ? within(getContainer()) : screen;
    return scope.getByRole("button", { name });
  };
  const button = await waitFor(() => {
    const button = getButton();
    expect(button).toBeEnabled();
    return button;
  });
  await act(async () => {
    fireEvent.click(button.isConnected ? button : getButton());
    await Promise.resolve();
    await Promise.resolve();
    await probe("timer", () => new Promise((resolve) => setTimeout(resolve, 0)));
  });
}

async function flushReactUpdates(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await probe("timer", () => new Promise((resolve) => setTimeout(resolve, 0)));
  });
}

async function renderThreadApp(signal?: AbortSignal): Promise<void> {
  const api = (window as Window & { pwragent?: DesktopApi }).pwragent!;
  const record = api.recordStartupProfileEvent;
  let ready!: () => void;
  let failed!: (error: Error) => void;
  let completed!: () => void;
  const imported = new Promise<void>((resolve, reject) => { ready = resolve; failed = reject; });
  const completion = new Promise<void>((resolve) => { completed = resolve; });
  void imported.catch(() => undefined);
  let importStarted = false;
  let cancelled = false;
  let finished = false;
  let cancelPhase: (() => void) | undefined;
  let view: ReturnType<typeof render> | undefined;
  const cancelledError = new Error("Renderer startup was cancelled.");
  const cancel = () => {
    cancelled = true;
    cancelPhase?.();
    failed(cancelledError);
  };
  api.recordStartupProfileEvent = (type, detail) => {
    if (type === "thread-view-import:start") importStarted = true;
    if (type === "thread-view-import:end") ready();
    if (type === "thread-view-import:error") failed(new Error(String(detail?.error)));
    record?.(type, detail);
  };
  signal?.addEventListener("abort", cancel, { once: true });
  if (signal?.aborted) cancel();
  onTestFinished(async () => {
    if (!finished) cancel();
    await completion;
    api.recordStartupProfileEvent = record;
  });
  try {
    if (cancelled) throw cancelledError;
    view = await renderApp();
    // Commit each deferred paint/task separately. Wait for the import's
    // admission event before awaiting its completion inside act.
    while (!importStarted && !cancelled) {
      await act(async () => {
        await new Promise<void>((resolve) => {
          let timer: ReturnType<typeof setTimeout> | undefined;
          const done = () => { cancelPhase = undefined; resolve(); };
          const frame = requestAnimationFrame(() => { timer = setTimeout(done, 0); });
          cancelPhase = () => {
            cancelAnimationFrame(frame);
            if (timer !== undefined) clearTimeout(timer);
            done();
          };
        });
      });
    }
    if (cancelled) throw cancelledError;
    await act(async () => { await imported; });
  } finally {
    cancelPhase?.();
    signal?.removeEventListener("abort", cancel);
    if (cancelled) view?.unmount();
    finished = true;
    completed();
  }
}

function createDeferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((promiseResolve, promiseReject) => {
    resolve = promiseResolve;
    reject = promiseReject;
  });
  return { promise, resolve, reject };
}

describe("resolveNormalAppEnabled", () => {
  it("lets a refreshed completed snapshot supersede stale bootstrap state", () => {
    expect(resolveNormalAppEnabled({
      bootstrapCompleted: false,
      bootstrapFailed: false,
      bootstrapLoaded: true,
      hasBootstrapReader: true,
      hasSettingsReader: true,
      settingsCompleted: true,
      settingsLoaded: true,
    })).toBe(true);
  });

  it("uses bootstrap state only until the settings snapshot arrives", () => {
    expect(resolveNormalAppEnabled({
      bootstrapCompleted: true,
      bootstrapFailed: false,
      bootstrapLoaded: true,
      hasBootstrapReader: true,
      hasSettingsReader: true,
      settingsCompleted: false,
      settingsLoaded: true,
    })).toBe(false);
  });
});

function backendToastEvents(
  federationTarget?: AgentEvent["federationTarget"],
): AgentEvent[] {
  const target = federationTarget ? { federationTarget } : {};
  return [
    {
      backend: "codex",
      ...target,
      notification: {
        method: "turn/failed",
        params: {
          threadId: "turn-failure-thread",
          turnId: "failed-turn",
          turn: {
            id: "failed-turn",
            status: "failed",
            error: { message: "Scoped turn failure" },
          },
        },
      },
    },
    {
      backend: "codex",
      ...target,
      notification: {
        method: "thread/codexInvalidIdRecovery/updated",
        params: {
          threadId: "recovery-thread",
          turnId: "recovery-turn",
          status: "failed",
          failureMessage: "Scoped invalid message ID",
          recoveryError: "Scoped recovery failure",
        },
      },
    },
    {
      backend: "codex",
      ...target,
      notification: {
        method: "thread/status/changed",
        params: {
          threadId: "system-error-thread",
          status: { type: "systemError" },
        },
      },
    },
  ];
}

describe("App", () => {
  beforeEach(() => {
    probe("setup", () => vi.spyOn(document, "hasFocus").mockReturnValue(true));
  });

  afterEach(async () => {
    await flushReactUpdates();
    cleanup();
    delete (window as typeof window & {
      __pwragentFederationTarget?: unknown;
    }).__pwragentFederationTarget;
    delete (window as typeof window & {
      __pwragentFederationLabel?: unknown;
    }).__pwragentFederationLabel;
  });

  it("cancels pending startup work without leaving an act scope open", async () => {
    const controller = new AbortController();
    Object.defineProperty(window, "pwragent", {
      configurable: true,
      value: ownerApi({ readSettings: () => new Promise<never>(() => {
        requestAnimationFrame(() => controller.abort());
      }) }),
    });

    await expect(renderThreadApp(controller.signal)).rejects.toThrow("Renderer startup was cancelled.");

    render(<button>Independent render</button>);
    expect(screen.getByRole("button", { name: "Independent render" })).toBeInTheDocument();
  });

  it("names approval notices for threads outside the loaded navigation page and refreshes late titles", async () => {
    let title: string | undefined;
    let changed: ((event: import("@pwragent/shared/contracts/operator-requests").OperatorRequestsChangedEvent) => void) | undefined;
    const listOperatorRequests = vi.fn(async () => ({
      serverRequests: [{ backend: "codex" as const, createdAt: 1_000, threadTitle: title,
        notification: { method: "item/commandExecution/requestApproval" as const,
          params: { threadId: "off-page", requestId: "approval-1", command: "pnpm test" } } }],
      questions: [], seenKeys: [],
    }));
    const getNavigationSnapshot = vi.fn(async (): Promise<NavigationSnapshot> => ({
      backend: "all", fetchedAt: Date.now(), unchanged: false,
      threads: [], directories: [], inboxThreadKeys: [],
      launchpadDefaults: { backend: "codex", executionMode: "default" },
    }));
    Object.defineProperty(window, "pwragent", {
      configurable: true,
      value: ownerApi({
        platform: "darwin",
        listBackends: async () => ({ fetchedAt: Date.now(), backends: [] }),
        getNavigationSnapshot,
        listOperatorRequests,
        onOperatorRequestsChanged: (listener: NonNullable<typeof changed>) => { changed = listener; return () => {}; },
      }),
    });
    await renderApp();
    await screen.findByRole("button", { name: "Review" });
    expect(screen.getByText("#Untitled thread")).toBeInTheDocument();
    for (title of ["Warm CI dependencies", "Fix CI install hangs"]) {
      await act(async () => { changed!({ reason: "requests", backend: "codex", threadId: "off-page" }); });
      await waitFor(() => expect(screen.getByText(`#${title}`)).toBeInTheDocument());
      expect(screen.queryByText("#Untitled thread")).not.toBeInTheDocument();
    }
    expect(getNavigationSnapshot).toHaveBeenCalled();
    // Neither opening the thread nor loading another navigation page is
    // needed to replace the placeholder or reflect the rename.
    expect(listOperatorRequests).toHaveBeenCalledTimes(3);
  });

  it("keeps visible transcript rows and reading anchors when a sibling changes environment", async () => {
    const listeners = new Set<(event: AgentEvent) => void>();
    const threads = ["reader", "sibling"].map((id, i) => ({
      id, title: id, source: "codex" as const, titleSource: "explicit" as const,
      linkedDirectories: [], inbox: { inInbox: true }, updatedAt: 2 - i,
    }));
    let entryTypeReads = 0;
    Object.defineProperty(window, "pwragent", {
      configurable: true,
      value: ownerApi({
        listBackends: async () => ({ fetchedAt: 1, backends: [] }),
        listThreadTodos: async () => ({ todos: [] }),
        getNavigationSnapshot: async (): Promise<NavigationSnapshot> => ({
          backend: "all", fetchedAt: 1, unchanged: false, threads, directories: [],
          inboxThreadKeys: threads.map((thread) => `codex:${thread.id}`),
          launchpadDefaults: { backend: "codex", executionMode: "default" },
        }),
        onAgentEvent: (listener: (event: AgentEvent) => void) => {
          listeners.add(listener);
          return () => { listeners.delete(listener); };
        },
        readThread: async () => ({
          backend: "codex", threadId: "reader", fetchedAt: 1, replay: {
            entries: [{ id: "prompt", get type() { entryTypeReads++; return "message" as const; },
              role: "user", text: "Visible prompt" }],
            messages: [], pagination: { supportsPagination: false, hasPreviousPage: false },
          },
        }),
      }),
    });
    await renderThreadApp();
    const anchor = screen.getByText("Visible prompt").closest("[data-entry-id]")!;
    const anchorId = anchor.id;
    expect(anchorId).toBeTruthy();
    expect(entryTypeReads).toBeGreaterThan(0);
    entryTypeReads = 0;
    await act(async () => {
      for (const listener of listeners) listener({ backend: "codex", notification: {
        method: "thread/codexEnvironment/updated",
        params: { threadId: "sibling", codexEnvironmentRuntime: { environmentId: "changed", executionTarget: "local" } },
      } });
    });
    expect(entryTypeReads).toBe(0);
    expect(document.getElementById(anchorId)).toBe(anchor);
  });

  it("keeps a selected document intact while another thread queues and refunds a CI repair", async () => {
    const listeners = new Set<(event: AgentEvent) => void>();
    const reader = {
      id: "document-reader",
      title: "Document reader",
      titleSource: "explicit" as const,
      source: "codex" as const,
      executionMode: "default" as const,
      linkedDirectories: [],
      inbox: { inInbox: true },
      updatedAt: 2_000,
    };
    const repair = { ...reader, id: "ci-repair", title: "CI repair", updatedAt: 1_000 };
    const getNavigationSnapshot = vi.fn(async (): Promise<NavigationSnapshot> => ({
      backend: "all",
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: ["codex:document-reader", "codex:ci-repair"],
      threads: [{ ...reader }, { ...repair }],
      directories: [],
      launchpadDefaults: { backend: "codex", executionMode: "default" },
    }));
    const readMarkdownFile = vi.fn(async () => ({
      path: "/repo/report.md",
      content: "# Stable report\n\nKeep this paragraph selected.",
    }));
    Object.defineProperty(window, "pwragent", {
      configurable: true,
      value: ownerApi({
        platform: "darwin",
        listBackends: async () => ({ fetchedAt: Date.now(), backends: [] }),
        listSkills: async () => ({ backend: "codex", fetchedAt: Date.now(), data: [] }),
        getNavigationSnapshot,
        readMarkdownFile,
        onAgentEvent: (listener: (event: AgentEvent) => void) => {
          listeners.add(listener);
          return () => { listeners.delete(listener); };
        },
        readThread: async () => ({
          backend: "codex",
          fetchedAt: Date.now(),
          threadId: reader.id,
          replay: {
            entries: [{ type: "message", id: "report-link", role: "assistant", text: "Read [report](/repo/report.md)." }],
            messages: [],
            pagination: { supportsPagination: false, hasPreviousPage: false },
          },
        }),
      }),
    });
    await renderThreadApp();
    await act(async () => { fireEvent.click(screen.getByRole("link", { name: "report" })); });
    expect(screen.getByRole("heading", { name: "Stable report" })).toBeInTheDocument();
    const dialog = screen.getByRole("dialog", { name: "Markdown document: report" });
    const paragraph = within(dialog).getByText("Keep this paragraph selected.");
    const text = paragraph.firstChild!;
    const range = document.createRange();
    range.selectNodeContents(text);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    const scroll = dialog.querySelector<HTMLElement>(".markdown-document-modal__body")!;
    scroll.scrollTop = 640;

    vi.useFakeTimers();
    try {
      for (const status of ["queued", "cancelled", "queued", "cancelled"] as const) {
        const readsBefore = getNavigationSnapshot.mock.calls.length;
        await act(async () => {
          for (const listener of listeners) listener({
            backend: "codex",
            notification: {
              method: "thread/turnQueue/updated",
              params: {
                threadId: repair.id,
                queueEntryId: "ci-auto-fix",
                origin: "automation",
                status,
                displayText: "Repair CI checks",
              },
            },
          });
        });
        // Own the navigation event's 250ms coalescing timer and its fixture IPC
        // completion before inspecting the retained document and selection.
        await settleFakeTimers(250);
        expect(getNavigationSnapshot.mock.calls.length).toBeGreaterThan(readsBefore);
        expect(paragraph).toBeInTheDocument();
        expect(selection.anchorNode).toBe(text);
        expect(selection.toString()).toBe("Keep this paragraph selected.");
        expect(scroll.scrollTop).toBe(640);
        expect(readMarkdownFile).toHaveBeenCalledTimes(1);
        expect(screen.queryByText("Loading file…")).not.toBeInTheDocument();
      }
    } finally {
      selection.removeAllRanges();
      cleanup();
      // jsdom's focus fixup shares its animation-frame interval. Unmounting
      // can schedule a fixup on the fake clock; let it finish before the
      // clock is restored so later animation frames can be scheduled.
      vi.advanceTimersByTime(20);
      vi.useRealTimers();
    }
  });

  it("shows the thread shell without starting backends while the startup settings read is pending", async () => {
    const listBackends = vi.fn(async () => ({
      fetchedAt: Date.now(),
      backends: [],
    }));
    const getNavigationSnapshot = vi.fn(async () => ({
      backend: "all" as const,
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: [],
      threads: [],
      directories: [],
      launchpadDefaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
    }));
    const readSettings = vi.fn(
      async () =>
        await new Promise<never>(() => {
          // Keep startup in the pending settings-read state.
        }),
    );

    Object.defineProperty(window, "pwragent", {
      configurable: true,
      value: ownerApi({
        readSettings,
        listBackends,
        getNavigationSnapshot,
      }),
    });

    await renderApp();

    expect(screen.queryByText("Exit Settings")).not.toBeInTheDocument();
    expect(screen.getByRole("complementary", { name: "Threads" })).toBeInTheDocument();
    expect(document.querySelector(".app-main")).toHaveClass(
      "app-main--thread-detail-pending"
    );
    expect(screen.getByRole("heading", { level: 2, name: "Loading..." })).toBeInTheDocument();
    await waitFor(() => {
      expect(readSettings).toHaveBeenCalledTimes(1);
    });
    expect(listBackends).not.toHaveBeenCalled();
    expect(getNavigationSnapshot).not.toHaveBeenCalled();
  });

  it("dismisses quick thread search before opening global search", async () => {
    Object.defineProperty(window, "pwragent", {
      configurable: true,
      value: ownerApi({
        platform: "darwin",
        listBackends: async () => ({ fetchedAt: Date.now(), backends: [] }),
        getNavigationSnapshot: async () => ({
          backend: "all" as const,
          fetchedAt: Date.now(),
          unchanged: false,
          inboxThreadKeys: [],
          threads: [],
          directories: [],
          launchpadDefaults: {
            backend: "codex" as const,
            executionMode: "default" as const,
          },
        }),
        readSettings: async () =>
          await new Promise<never>(() => {
            // Keep the shell mounted without needing a full settings fixture.
          }),
      }),
    });

    await renderApp();

    fireEvent.keyDown(window, {
      metaKey: true,
      code: "KeyK",
      key: "k",
    });
    const quickSearch = await screen.findByRole("dialog", {
      name: "Jump to thread or project",
    });
    fireEvent.change(
      within(quickSearch).getByRole("combobox", { name: "Jump to thread or project" }),
      { target: { value: "something" } },
    );

    fireEvent.keyDown(window, {
      metaKey: true,
      shiftKey: true,
      code: "KeyF",
      key: "F",
    });

    expect(
      screen.queryByRole("dialog", { name: "Jump to thread or project" }),
    ).not.toBeInTheDocument();
    expect(
      await screen.findByRole("heading", { level: 2, name: "Search" }),
    ).toBeInTheDocument();
  });

  it("keeps terminal attachments across thread search", async () => {
    vi.stubGlobal("ResizeObserver", class {
      observe() {}
      disconnect() {}
    });
    onTestFinished(() => { vi.unstubAllGlobals(); });
    const sessions = Array.from({ length: 5 }, (_, index) => ({
      sessionId: `terminal-${index}`,
      threadKey: "codex:terminal-thread",
      cwd: "/repo/history",
      shell: "/bin/zsh",
      panelHidden: true,
      createdAt: index,
      status: "running" as const,
    }));
    const snapshot = {
      data: `${"x".repeat(62)}\r\n`.repeat(100) + "\x1b[?25h",
      seq: 10,
      timestamp: 1,
      cols: 80,
      rows: 24,
      truncated: false,
    };
    let snapshotCharacters = 0;
    const attach = vi.fn<NonNullable<DesktopApi["createIntegratedTerminal"]>>(async (request) => {
      expect(request.attachOnly).toBe(true);
      const session = sessions.find(({ sessionId }) => sessionId === request.sessionId)!;
      snapshotCharacters += snapshot.data.length;
      return { ...session, snapshot };
    });
    Object.defineProperty(window, "pwragent", {
      configurable: true,
      value: ownerApi({
        platform: "darwin",
        listBackends: async () => ({ fetchedAt: 1, backends: [] }),
        getNavigationSnapshot: async (): Promise<NavigationSnapshot> => ({
          backend: "all", fetchedAt: 1, unchanged: false,
          directories: [], inboxThreadKeys: ["codex:terminal-thread"],
          launchpadDefaults: { backend: "codex", executionMode: "default" },
          threads: [{
            id: "terminal-thread", title: "Terminal thread", source: "codex", titleSource: "explicit",
            linkedDirectories: [], inbox: { inInbox: true }, updatedAt: 1,
          }],
        }),
        listIntegratedTerminals: async () => sessions,
        createIntegratedTerminal: attach,
      }),
    });

    await renderThreadApp();
    const main = within(screen.getByRole("main"));
    await main.findByRole("heading", { level: 2, name: "Terminal thread" });
    await waitFor(() => expect(main.getAllByText("/repo/history", { selector: "[role=status]" })).toHaveLength(sessions.length));
    expect(attach).toHaveBeenCalledTimes(sessions.length);
    attach.mockClear();
    snapshotCharacters = 0;

    fireEvent.keyDown(window, { metaKey: true, shiftKey: true, code: "KeyF", key: "F" });
    await main.findByRole("heading", { level: 2, name: "Search" });
    expect(main.queryByRole("heading", { level: 2, name: "Terminal thread" })).toBeNull();
    await clickButton("Back", () => main.getByRole("group", { name: "History navigation" }));
    await main.findByRole("heading", { level: 2, name: "Terminal thread" });
    await waitFor(() => expect(main.getAllByText("/repo/history", { selector: "[role=status]" })).toHaveLength(sessions.length));

    // Window navigation must reuse every unchanged shell's attachment and history.
    expect({ attaches: attach.mock.calls.length, snapshotCharacters }).toEqual({ attaches: 0, snapshotCharacters: 0 });
  });

  it("puts the caret in the new-thread composer after jumping to a project", async () => {
    const project = (label: string) => ({
      key: `directory:/Users/me/repos/${label}`,
      kind: "directory" as const,
      label,
      path: `/Users/me/repos/${label}`,
      threadKeys: [],
      needsAttentionCount: 0,
      latestUpdatedAt: 1,
    });
    const ensureDirectoryLaunchpad = vi.fn(
      async (request: EnsureDirectoryLaunchpadRequest) => ({
        launchpad: {
          directoryKey: request.directoryKey,
          directoryKind: request.directoryKind,
          directoryLabel: request.directoryLabel,
          directoryPath: request.directoryPath,
          backend: "codex" as const,
          executionMode: "default" as const,
          prompt: "",
          workMode: "local" as const,
          createdAt: 1,
          updatedAt: 2,
        },
        defaults: {
          backend: "codex" as const,
          executionMode: "default" as const,
        },
      }),
    );
    Object.defineProperty(window, "pwragent", {
      configurable: true,
      value: ownerApi({
        platform: "darwin",
        listBackends: async () => ({ fetchedAt: Date.now(), backends: [] }),
        getNavigationSnapshot: async () => ({
          backend: "all" as const,
          fetchedAt: Date.now(),
          unchanged: false,
          inboxThreadKeys: [],
          threads: [],
          directories: [project("PwrAgent"), project("PwrSnap")],
          launchpadDefaults: {
            backend: "codex" as const,
            executionMode: "default" as const,
          },
        }),
        ensureDirectoryLaunchpad,
      }),
    });

    await renderApp();

    const jumpTo = async (label: string): Promise<void> => {
      fireEvent.keyDown(window, {
        metaKey: true,
        code: "KeyK",
        key: "k",
      });
      const quickSearch = await screen.findByRole("dialog", {
        name: "Jump to thread or project",
      });
      const field = within(quickSearch).getByRole("combobox", {
        name: "Jump to thread or project",
      });
      fireEvent.change(field, { target: { value: label } });
      await within(quickSearch).findByRole("row", { name: new RegExp(label) });
      await act(async () => {
        fireEvent.keyDown(field, { key: "Enter" });
      });
      await waitFor(() => expect(ensureDirectoryLaunchpad).toHaveBeenCalledWith(
        expect.objectContaining({ directoryLabel: label }),
      ));
    };
    // The reveal ends by scrolling the project's row, in the same frame that
    // used to focus its header, so a scroll of that row is the moment to
    // check where focus is.
    const scrollIntoView = vi.fn<(this: HTMLElement) => void>();
    const scrollIntoViewDescriptor = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      "scrollIntoView",
    );
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
      configurable: true,
      value: scrollIntoView,
    });
    onTestFinished(() => {
      if (scrollIntoViewDescriptor) {
        Object.defineProperty(HTMLElement.prototype, "scrollIntoView", scrollIntoViewDescriptor);
      } else {
        delete (HTMLElement.prototype as { scrollIntoView?: unknown }).scrollIntoView;
      }
    });
    const revealed = async (label: string): Promise<void> => {
      await waitFor(() => {
        expect(scrollIntoView.mock.contexts.some((row) =>
          row.querySelector(".directory-row__summary")?.textContent?.includes(label)))
          .toBe(true);
      });
    };

    // The first jump loads the thread view; the second uses the mounted view.
    // Both the sidebar reveal and scoped composer focus must finish with the
    // caret where the operator will type.
    await jumpTo("PwrAgent");
    // The composer becomes available after deferred readiness and the import
    // have committed. Await that visible state: awaiting the import inside act
    // can hold the readiness update that starts the import in act's queue.
    await waitFor(() => {
      expect(screen.getByRole("textbox", { name: "New thread" })).toHaveFocus();
    });
    await revealed("PwrAgent");

    scrollIntoView.mockClear();
    await jumpTo("PwrSnap");
    await revealed("PwrSnap");
    // Changing the composer scope schedules focus in a timer, then Tiptap's
    // animation frame. The sidebar's reveal frame can finish first.
    await waitFor(() => {
      expect(screen.getByRole("textbox", { name: "New thread" })).toHaveFocus();
    });
  });

  it("opens Automations without covering or disabling the main conversation", async () => {
    const openAutomationsWindow = vi.fn(async () => {});
    Object.defineProperty(window, "pwragent", {
      configurable: true,
      value: ownerApi({
        openAutomationsWindow,
        platform: "darwin",
        listBackends: async () => ({ fetchedAt: Date.now(), backends: [] }),
        getNavigationSnapshot: async () => ({
          backend: "all" as const,
          fetchedAt: Date.now(),
          unchanged: false,
          inboxThreadKeys: [],
          threads: [],
          directories: [],
          launchpadDefaults: {
            backend: "codex" as const,
            executionMode: "default" as const,
          },
        }),
        readSettings: async () =>
          await new Promise<never>(() => {
            // Keep the shell mounted without needing a full settings fixture.
          }),
      }),
    });

    const { container } = await renderApp();
    const opener = await screen.findByRole("button", { name: "Open automations" });
    act(() => opener.focus());
    fireEvent.click(opener);

    expect(openAutomationsWindow).toHaveBeenCalledOnce();
    expect(container.querySelector(".app-shell__settings-layer")).toBeNull();
    expect(container.querySelector("aside.sidebar")).not.toHaveAttribute("inert");
    expect(container.querySelector("main.app-main")).not.toHaveAttribute("inert");
    expect(opener).toHaveFocus();
  });

  // `useDesktopApi` resolves the preload bridge by polling, so the header's
  // Star Map control mounts and is clickable whether or not the bridge has
  // landed — and `desktopApi?.openStarMapWindow?.()` used to drop that click
  // without a sound. A Linux E2E lane failed twice on exactly that shape
  // (click, then six seconds of nothing, then "Star Map window did not
  // open"), so the no-op has to be audible from the renderer console.
  it("reports a Star Map click that the desktop bridge cannot serve", async () => {
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    Object.defineProperty(window, "pwragent", {
      configurable: true,
      value: ownerApi({
        platform: "darwin",
        listBackends: async () => ({ fetchedAt: Date.now(), backends: [] }),
        getNavigationSnapshot: async () => ({
          backend: "all" as const,
          fetchedAt: Date.now(),
          unchanged: false,
          inboxThreadKeys: [],
          threads: [],
          directories: [],
          launchpadDefaults: {
            backend: "codex" as const,
            executionMode: "default" as const,
          },
        }),
        readSettings: async () =>
          await new Promise<never>(() => {
            // Keep the shell mounted without needing a full settings fixture.
          }),
        // Deliberately absent: `openStarMapWindow`.
      }),
    });

    try {
      await renderApp();

      fireEvent.click(
        await screen.findByRole("button", { name: "Open Star Map" }),
      );

      expect(consoleError).toHaveBeenCalledWith(
        "Open Star Map ignored: the desktop bridge is not ready.",
        { bridgePresent: true },
      );
    } finally {
      // Restore even when the assertion throws: `console.error` is how React
      // reports act() and render warnings, so leaving it stubbed would mute
      // every remaining test in this file and turn one failure into a
      // misleading cascade.
      consoleError.mockRestore();
    }
  });

  it("starts a new thread on a selected federation machine and profile", async () => {
    const federationListeners = new Set<(event: AgentEvent) => void>();
    const remoteTarget = { scope: "remote" as const, instanceId: "studio-work" };
    const remoteWorkspace = {
      key: "workspace:new-thread",
      kind: "workspace" as const,
      label: "Workspaces",
      threadKeys: [],
      needsAttentionCount: 0,
    };
    const remoteProject = {
      key: "directory:/Users/harold/src/PwrAgent",
      kind: "directory" as const,
      label: "PwrAgent",
      path: "/Users/harold/src/PwrAgent",
      threadKeys: [],
      needsAttentionCount: 0,
      latestUpdatedAt: 1,
    };
    const getNavigationSnapshot = vi.fn(
      async (request?: { federationTarget?: FederationTarget }) => ({
        backend: "all" as const,
        fetchedAt: Date.now(),
        unchanged: false,
        inboxThreadKeys: [],
        threads: [],
        directories: request?.federationTarget
          ? [remoteWorkspace, remoteProject]
          : [],
        launchpadDefaults: {
          backend: "codex" as const,
          executionMode: "default" as const,
        },
        ...(request?.federationTarget
          ? { federationTarget: request.federationTarget }
          : {}),
      }),
    );
    const ensureDirectoryLaunchpad = vi.fn(
      async (request: EnsureDirectoryLaunchpadRequest) => ({
        launchpad: {
          directoryKey: request.directoryKey,
          directoryKind: request.directoryKind,
          directoryLabel: request.directoryLabel,
          directoryPath: request.directoryPath,
          backend: "codex" as const,
          executionMode: "default" as const,
          prompt: "",
          workMode: "local" as const,
          ...(request.federationTarget
            ? { federationTarget: request.federationTarget }
            : {}),
          createdAt: 1,
          updatedAt: 2,
        },
        defaults: {
          backend: "codex" as const,
          executionMode: "default" as const,
        },
      }),
    );
    let peers: FederationPeerSummary[] = [
      {
        id: "studio-work",
        label: "Studio Mac",
        profileName: "work",
        role: "client" as const,
        status: "connected" as const,
        capabilities: [
          "thread_navigation",
          "launchpad_metadata",
          "environment_actions",
        ] as const,
      },
      {
        id: "read-only",
        label: "Read-only peer",
        role: "client" as const,
        status: "connected" as const,
        capabilities: ["remote_window", "thread_navigation"] as const,
      },
    ];
    const readFederationHealth = vi.fn(async () => ({
      health: {
        enabled: true,
        role: "gateway" as const,
        status: "connected" as const,
        instanceId: "local-instance",
        localLabel: "Studio Mac",
        localProfileName: "default",
        peers,
      },
    }));
    Object.defineProperty(window, "pwragent", {
      configurable: true,
      value: ownerApi({
        getNavigationSnapshot,
        ensureDirectoryLaunchpad,
        listBackends: async () => ({ fetchedAt: Date.now(), backends: [] }),
        onAgentEvent: (listener: (event: AgentEvent) => void) => {
          federationListeners.add(listener);
          return () => federationListeners.delete(listener);
        },
        onWindowFocus: () => () => undefined,
        readFederationHealth,
      }),
    });

    await renderApp();
    await waitFor(() => expect(readFederationHealth).toHaveBeenCalled());

    const button = screen.getByRole("button", { name: "New thread" });
    fireEvent.mouseEnter(button.parentElement as HTMLElement);
    // A peer whose build cannot host a thread stays listed and disabled —
    // vanishing from the list is indistinguishable from a bug, and Settings →
    // Federation already keeps such a peer visible with a disabled action.
    expect(
      await screen.findByRole("menuitem", { name: /Read-only peer/ }),
    ).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(await screen.findByRole("menuitem", {
      name: "Studio Mac / work",
    }));

    await waitFor(() => expect(getNavigationSnapshot).toHaveBeenCalledWith({
      federationTarget: remoteTarget,
    }));
    await waitFor(() => expect(ensureDirectoryLaunchpad).toHaveBeenCalledWith({
      directoryKey: "workspace:new-thread",
      directoryKind: "workspace",
      directoryLabel: "Workspaces",
      directoryPath: undefined,
      federationTarget: remoteTarget,
      preferredBackend: undefined,
    }));
    // The menu fire-and-forgets its target callback and the bridge can finish
    // before lazy renderer readiness. Await the committed composer; the import
    // event itself precedes the React update that installs the component.
    expect(await screen.findByRole("textbox", { name: "New thread" }))
      .toBeInTheDocument();
    // The title rail says where the thread will start, before anything is sent.
    expect(machinePicker())
      .toHaveTextContent("Studio Mac / work");

    fireEvent.click(screen.getByRole("button", { name: "Choose a project" }));
    expect(await screen.findByRole("option", { name: /PwrAgent/ }))
      .toBeInTheDocument();
    fireEvent.click(screen.getByRole("option", { name: /PwrAgent/ }));

    await waitFor(() => expect(ensureDirectoryLaunchpad).toHaveBeenCalledWith({
      directoryKey: remoteProject.key,
      directoryKind: "directory",
      directoryLabel: "PwrAgent",
      directoryPath: "/Users/harold/src/PwrAgent",
      federationTarget: remoteTarget,
      preferredBackend: undefined,
    }));
    expect(screen.getByRole("button", { name: "Project: PwrAgent" }))
      .toBeInTheDocument();

    const healthReadCount = readFederationHealth.mock.calls.length;
    peers = [
      {
        id: "laptop-default",
        label: "Laptop",
        role: "client" as const,
        status: "connected" as const,
        capabilities: [
          "thread_navigation",
          "launchpad_metadata",
          "environment_actions",
        ] as const,
      },
    ];
    act(() => {
      for (const listener of federationListeners) {
        listener({
          backend: "codex",
          notification: {
            method: "federation/peerStatus/changed",
            params: {
              instanceId: "laptop-default",
              status: "connected",
            },
          },
        });
      }
    });
    await waitFor(() => {
      expect(readFederationHealth.mock.calls.length).toBeGreaterThan(healthReadCount);
    });

    fireEvent.mouseEnter(button.parentElement as HTMLElement);
    expect(await screen.findByRole("menuitem", {
      name: "Laptop",
    })).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", {
      name: "Studio Mac / work",
    })).not.toBeInTheDocument();
  });

  it("does not offer the current remote window as a new-thread target", async () => {
    (window as typeof window & {
      __pwragentFederationTarget?: unknown;
    }).__pwragentFederationTarget = {
      scope: "remote",
      instanceId: "m4",
    };
    const windowFocusListeners = new Set<() => void>();
    const readFederationHealth = vi.fn(async () => ({
      health: {
        enabled: true,
        role: "gateway" as const,
        status: "connected" as const,
        instanceId: "local-instance",
        peers: [
          {
            id: "m4",
            label: "Harold-Mac-Mini-M4",
            role: "client" as const,
            status: "connected" as const,
            capabilities: [
              "remote_window",
              "thread_navigation",
              "launchpad_metadata",
              "environment_actions",
            ] as const,
          },
          {
            id: "laptop",
            label: "Harold-MBP-M2-Max",
            role: "client" as const,
            status: "connected" as const,
            capabilities: [
              "remote_window",
              "thread_navigation",
              "launchpad_metadata",
              "environment_actions",
            ] as const,
          },
        ],
      },
    }));
    Object.defineProperty(window, "pwragent", {
      configurable: true,
      value: ownerApi({
        ensureDirectoryLaunchpad: async () => ({
          launchpad: {
            directoryKey: "workspace:new-thread",
            directoryKind: "workspace" as const,
            directoryLabel: "Workspaces",
            backend: "codex" as const,
            executionMode: "default" as const,
            prompt: "",
            workMode: "local" as const,
            createdAt: 1,
            updatedAt: 1,
          },
          defaults: {
            backend: "codex" as const,
            executionMode: "default" as const,
          },
        }),
        getNavigationSnapshot: async () => ({
          backend: "all" as const,
          fetchedAt: Date.now(),
          unchanged: false,
          inboxThreadKeys: [],
          threads: [],
          directories: [],
          launchpadDefaults: {
            backend: "codex" as const,
            executionMode: "default" as const,
          },
        }),
        listBackends: async () => ({ fetchedAt: Date.now(), backends: [] }),
        onAgentEvent: () => () => undefined,
        onWindowFocus: (listener: () => void) => {
          windowFocusListeners.add(listener);
          return () => {
            windowFocusListeners.delete(listener);
          };
        },
        openFederationWindow: vi.fn(),
        readFederationHealth,
      }),
    });

    await renderApp();
    await waitFor(() => expect(windowFocusListeners.size).toBeGreaterThan(0));
    act(() => {
      for (const listener of windowFocusListeners) {
        listener();
      }
    });
    await waitFor(() => expect(readFederationHealth).toHaveBeenCalled());

    const button = screen.getByRole("button", { name: "New thread" });
    await waitFor(() => expect(button).toHaveAttribute("aria-haspopup", "menu"));
    fireEvent.mouseEnter(button.parentElement as HTMLElement);

    expect(await screen.findByRole("menuitem", {
      name: "Harold-MBP-M2-Max",
    })).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", {
      name: "Harold-Mac-Mini-M4",
    })).not.toBeInTheDocument();
  });

  it.each(["New chat on", "machine chip"] as const)(
    "uses another instance's provider catalog from a federation viewer via %s", async (entry) => {
      const windowTarget = { scope: "remote" as const, instanceId: "viewer-owner" };
      const selectedTarget = { scope: "remote" as const, instanceId: "composer-owner" };
      Object.assign(window, {
        __pwragentFederationTarget: windowTarget,
        __pwragentFederationLabel: "Viewer owner",
      });
      const provider = (kind: "codex" | "claude"): BackendSummary => ({
        kind, source: "builtin", label: kind === "codex" ? "OpenAI" : "Claude", available: true,
        methods: [], executionModes: [{ mode: "default", label: "Default Access", available: true, isDefault: true }],
        capabilities: {
          listThreads: true, createThread: true, resumeThread: true, renameThread: true,
          readThread: true, startTurn: true, interruptTurn: true, steerTurn: false,
          transcriptPagination: true, toolUse: true, approvalRequests: false, multiDirectoryThreads: true,
        },
      });
      const workspace = { key: "workspace:new-thread", kind: "workspace" as const,
        label: "Workspaces", threadKeys: [], needsAttentionCount: 0 };
      const listBackends = vi.fn(async (request?: { federationTarget?: FederationTarget }) => ({
        fetchedAt: Date.now(),
        backends: [provider(request?.federationTarget?.scope === "remote"
          && request.federationTarget.instanceId === selectedTarget.instanceId ? "claude" : "codex")],
      }));
      const ensureDirectoryLaunchpad = vi.fn(async (request: EnsureDirectoryLaunchpadRequest) => {
        const backend = request.federationTarget?.scope === "remote"
          && request.federationTarget.instanceId === selectedTarget.instanceId ? "claude" as const : "codex" as const;
        const defaults = { backend, executionMode: "default" as const };
        return { defaults, launchpad: {
          directoryKey: request.directoryKey, directoryKind: request.directoryKind,
          directoryLabel: request.directoryLabel, ...defaults, prompt: "", workMode: "local" as const,
          createdAt: 1, updatedAt: 1, federationTarget: request.federationTarget,
        } };
      });
      const materializeDirectoryLaunchpad = vi.fn(async () => ({
        backend: "claude" as const, executionMode: "default" as const,
        threadId: "created-on-composer-owner", workMode: "local" as const,
      }));
      Object.defineProperty(window, "pwragent", { configurable: true, value: ownerApi({
        listBackends, ensureDirectoryLaunchpad, materializeDirectoryLaunchpad,
        getNavigationSnapshot: async () => ({
          backend: "all", fetchedAt: Date.now(), unchanged: false, inboxThreadKeys: [], threads: [],
          directories: [workspace], launchpadDefaults: { backend: "codex", executionMode: "default" },
        }),
        readFederationHealth: async () => ({ health: {
          enabled: true, role: "gateway", status: "connected", instanceId: "local-viewer",
          peers: [windowTarget, selectedTarget].map((target) => ({
            id: target.instanceId, label: target === windowTarget ? "Viewer owner" : "Composer owner",
            role: "client" as const, status: "connected" as const,
            capabilities: ["thread_navigation", "turn_control", "launchpad_metadata", "environment_actions"] as const,
          })),
        } }),
        onAgentEvent: () => () => undefined, onWindowFocus: () => () => undefined,
      }) });

      await renderApp();
      const newThread = await screen.findByRole("button", { name: "New thread" });
      await waitFor(() => expect(newThread).toHaveAttribute("aria-haspopup", "menu"));
      if (entry === "New chat on") {
        fireEvent.mouseEnter(newThread.parentElement!);
        fireEvent.click(await screen.findByRole("menuitem", { name: "Composer owner" }));
      } else {
        await clickButton("New thread");
        fireEvent.click(await findMachinePicker());
        fireEvent.click(await screen.findByRole("option", { name: "Composer owner" }));
      }
      await waitFor(() => expect(ensureDirectoryLaunchpad).toHaveBeenCalledWith(expect.objectContaining({
        federationTarget: selectedTarget,
      })));
      await waitFor(() => expect(listBackends).toHaveBeenCalledWith(expect.objectContaining({
        federationTarget: selectedTarget,
      })));
      // The launchpad's model pill leads with the provider.
      const providerButton = await screen.findByRole("button", { name: /^Model settings(?::|$)/ });
      await waitFor(() => expect(providerButton).toHaveTextContent("Claude"));
      fireEvent.click(providerButton);
      const choices = within(screen.getByRole("dialog", { name: "Model settings" }))
        .getByRole("listbox", { name: "Provider" });
      expect(within(choices).getByRole("option", { name: "Claude" })).toHaveAttribute("aria-selected", "true");
      expect(within(choices).queryByRole("option", { name: "OpenAI" })).not.toBeInTheDocument();
      fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
      pasteComposerText(await screen.findByRole("textbox", { name: "New thread" }), "Compose on the selected owner");
      await waitFor(() => expect(screen.getByRole("button", { name: "Start thread" })).toBeEnabled());
      await clickButton("Start thread");
      await waitFor(() => expect(materializeDirectoryLaunchpad).toHaveBeenCalledWith(expect.objectContaining({
        launchpad: expect.objectContaining({ backend: "claude" }), federationTarget: selectedTarget,
        input: [{ type: "text", text: "Compose on the selected owner" }],
      })));
    },
  );

  it.each([
    { explicitOwner: false, otherPeers: true, healthPending: false },
    { explicitOwner: true, otherPeers: true, healthPending: false },
    { explicitOwner: false, otherPeers: false, healthPending: false },
    { explicitOwner: false, otherPeers: false, healthPending: true },
  ])("shows and starts on the remote viewer owner ($explicitOwner, $otherPeers, $healthPending)", async ({ explicitOwner, otherPeers, healthPending }) => {
    const target = { scope: "remote" as const, instanceId: "m5-default" };
    Object.assign(window, {
      __pwragentFederationTarget: target,
      __pwragentFederationLabel: "Harold-MBP-M5-Max / default",
    });
    const defaults = { backend: "codex" as const, executionMode: "default" as const };
    const workspace = {
      key: "workspace:new-thread",
      kind: "workspace" as const,
      label: "Workspaces",
      threadKeys: [],
      needsAttentionCount: 0,
    };
    const ensureDirectoryLaunchpad = vi.fn(async (request: EnsureDirectoryLaunchpadRequest) => ({
      launchpad: {
        directoryKey: request.directoryKey,
        directoryKind: request.directoryKind,
        directoryLabel: request.directoryLabel,
        ...defaults,
        prompt: "",
        workMode: "local" as const,
        createdAt: 1,
        updatedAt: 1,
        ...(explicitOwner ? { federationTarget: request.federationTarget } : {}),
      },
      defaults,
    }));
    const materializeDirectoryLaunchpad = vi.fn(async () => ({
      ...defaults,
      threadId: "remote-new-thread",
      workMode: "local" as const,
    }));
    const capabilities = ["thread_navigation", "launchpad_metadata", "environment_actions"] as const;
    const listeners = new Set<(event: AgentEvent) => void>();
    let ownerStatus: FederationPeerSummary["status"] = "connected";
    const readFederationHealth = vi.fn(async () => {
      if (healthPending) return await new Promise<never>(() => {});
      return {
        health: {
          enabled: true,
          role: "gateway" as const,
          status: "connected" as const,
          instanceId: "m4-default",
          localLabel: "Harold-Mac-Mini-M4",
          localProfileName: "default",
          peers: [
            { id: "m5-default", label: "Harold-MBP-M5-Max", profileName: "default",
              role: "client" as const, status: ownerStatus, capabilities },
            ...(otherPeers ? [
              { id: "m5-dev", label: "Harold-MBP-M5-Max", profileName: "dev",
                role: "client" as const, status: "connected" as const, capabilities },
              { id: "laptop", label: "Laptop", role: "client" as const,
                status: "connected" as const, capabilities },
            ] : []),
          ],
        },
      };
    });
    Object.defineProperty(window, "pwragent", {
      configurable: true,
      value: ownerApi({
        getNavigationSnapshot: async () => ({
          backend: "all" as const,
          fetchedAt: Date.now(),
          unchanged: false,
          inboxThreadKeys: [],
          threads: [],
          directories: [workspace],
          launchpadDefaults: defaults,
        }),
        ensureDirectoryLaunchpad,
        materializeDirectoryLaunchpad,
        listBackends: async () => ({
          fetchedAt: Date.now(),
          backends: [{
            kind: "codex",
            source: "builtin",
            label: "OpenAI",
            available: true,
            methods: ["thread/start", "turn/start"],
            capabilities: {
              listThreads: true, createThread: true, resumeThread: true,
              renameThread: true, readThread: true, startTurn: true,
              interruptTurn: true, steerTurn: true, transcriptPagination: true,
              toolUse: true, approvalRequests: true, multiDirectoryThreads: true,
            },
            executionModes: [{ mode: "default", label: "Default Access", available: true, isDefault: true }],
          }],
        }),
        onAgentEvent: (listener: (event: AgentEvent) => void) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        onWindowFocus: () => () => undefined,
        readFederationHealth,
      }),
    });

    await renderApp();
    await waitFor(() => expect(readFederationHealth).toHaveBeenCalled());
    await clickButton("New thread");
    const chip = await findMachinePicker();
    expect(chip).toHaveTextContent("Harold-MBP-M5-Max");
    expect(chip).not.toHaveTextContent("Harold-Mac-Mini-M4");
    expect(chip.closest(".composer-dropdown")).toHaveClass("composer-dropdown--remote");
    fireEvent.click(chip);
    const menu = screen.getByRole("listbox", { name: "Machine" });
    const owner = within(menu).getByRole("option", { name: /Harold-MBP-M5-Max/, description: "This window" });
    expect(owner).toHaveAttribute("aria-selected", "true");
    expect(within(menu).queryByRole("option", { name: /Harold-Mac-Mini-M4/ })).not.toBeInTheDocument();
    await act(async () => { fireEvent.click(owner); });
    await waitFor(() => expect(ensureDirectoryLaunchpad).toHaveBeenCalledWith(expect.objectContaining({
      federationTarget: target,
    })));

    if (healthPending) {
      act(() => {
        for (const listener of listeners) listener({
          backend: "codex",
          notification: { method: "federation/peerStatus/changed",
            params: { instanceId: target.instanceId, status: "connected" } },
        });
      });
    }
    const newThreadEditor = await screen.findByRole("textbox", { name: "New thread" });
    await act(async () => { pasteComposerText(newThreadEditor, "Create this on the M5"); });
    await waitFor(() => expect(getComposerValueHost(screen.getByRole("textbox", { name: "New thread" })))
      .toHaveAttribute("data-value", "Create this on the M5"));
    if (otherPeers) {
      fireEvent.click(machinePicker());
      await act(async () => { fireEvent.click(screen.getByRole("option", { name: "Laptop" })); });
      await waitFor(() => expect(machinePicker()).toHaveTextContent("Laptop"));
      // A machine label can commit before its editor scope. Finish restoring
      // the moved draft before the next peer event or machine selection.
      await waitFor(() => expect(getComposerValueHost(screen.getByRole("textbox", { name: "New thread" })))
        .toHaveAttribute("data-value", "Create this on the M5"));
      expect(ensureDirectoryLaunchpad).toHaveBeenCalledWith(expect.objectContaining({
        federationTarget: { scope: "remote", instanceId: "laptop" },
      }));
      // The machine chip updates before the scoped editor restores its draft.
      // Finish the retarget before checking that an offline choice leaves it alone.
      await waitFor(() => expect(getComposerValueHost(screen.getByRole("textbox", { name: "New thread" })))
        .toHaveAttribute("data-value", "Create this on the M5"));
      ownerStatus = "disconnected";
      act(() => {
        for (const listener of listeners) listener({
          backend: "codex",
          notification: { method: "federation/peerStatus/changed",
            params: { instanceId: target.instanceId, status: ownerStatus } },
        });
      });
      fireEvent.click(machinePicker());
      const disconnectedOwner = await screen.findByRole("option", { name: /Harold-MBP-M5-Max/, description: "Offline" });
      expect(disconnectedOwner).toHaveAttribute("aria-disabled", "true");
      const launchpadReadCount = ensureDirectoryLaunchpad.mock.calls.length;
      fireEvent.click(disconnectedOwner);
      await flushReactUpdates();
      expect(ensureDirectoryLaunchpad).toHaveBeenCalledTimes(launchpadReadCount);
      expect(machinePicker()).toHaveTextContent("Laptop");
      expect(getComposerValueHost(screen.getByRole("textbox", { name: "New thread" })))
        .toHaveAttribute("data-value", "Create this on the M5");

      ownerStatus = "connected";
      act(() => {
        for (const listener of listeners) listener({
          backend: "codex",
          notification: { method: "federation/peerStatus/changed",
            params: { instanceId: target.instanceId, status: ownerStatus } },
        });
      });
      const reconnectedOwner = await screen.findByRole("option", { name: /Harold-MBP-M5-Max/, description: "This window" });
      await act(async () => { fireEvent.click(reconnectedOwner); });
      await waitFor(() => expect(machinePicker()).toHaveTextContent("Harold-MBP-M5-Max"));
      // The machine chip updates before the scoped editor restores its draft.
      await waitFor(() => expect(getComposerValueHost(screen.getByRole("textbox", { name: "New thread" })))
        .toHaveAttribute("data-value", "Create this on the M5"));
    }
    await clickButton("Start thread");
    await waitFor(() => expect(materializeDirectoryLaunchpad).toHaveBeenCalledWith(expect.objectContaining({
      federationTarget: target,
      input: [{ type: "text", text: "Create this on the M5" }],
    })));
  });

  it("surfaces GitHub organization SAML enforcement as a sticky error toast", async () => {
    let samlListener:
      | ((event: {
          branch?: string;
          occurredAt: number;
          target: { kind: "github-repository"; owner: string; repo: string };
        }) => void)
      | undefined;
    Object.defineProperty(window, "pwragent", {
      configurable: true,
      value: ownerApi({
        getNavigationSnapshot: async () => ({
          backend: "all" as const,
          fetchedAt: Date.now(),
          unchanged: false,
          inboxThreadKeys: [],
          threads: [],
          directories: [],
          launchpadDefaults: {
            backend: "codex" as const,
            executionMode: "default" as const,
          },
        }),
        listBackends: async () => ({ fetchedAt: Date.now(), backends: [] }),
        onGithubPrSamlEnforcement: (listener: typeof samlListener) => {
          samlListener = listener;
          return () => {
            samlListener = undefined;
          };
        },
        readSettings: async () =>
          await new Promise<never>(() => {
            // Keep the shell mounted without needing a full settings fixture.
          }),
      }),
    });

    await renderApp();
    await waitFor(() => expect(samlListener).toBeDefined());
    act(() => {
      samlListener?.({
        branch: "main",
        occurredAt: 123,
        target: {
          kind: "github-repository",
          owner: "EXAMPLE",
          repo: "catalog-service",
        },
      });
      samlListener?.({
        occurredAt: 124,
        target: {
          kind: "github-repository",
          owner: "historical",
          repo: "retained-repo",
        },
      });
    });

    expect(screen.getByText("GitHub access blocked by SSO")).toBeInTheDocument();
    expect(screen.getByText(/organization requires SAML SSO/)).toBeInTheDocument();
    expect(
      screen.getByText(
        "Repository: github.com/EXAMPLE/catalog-service · Branch: main",
      ),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Dismiss notice" }));
    expect(
      screen.getByText("Repository: github.com/historical/retained-repo"),
    ).toBeInTheDocument();

    fireEvent.click(
      screen.getByRole("button", { name: "Open Git settings" }),
    );
    // Settings is a lazy chunk. Under a loaded Windows worker the module can
    // settle after Testing Library's default one-second find bound, even
    // though navigation completed normally. Wait for the import lifecycle
    // itself so this assertion measures the selected settings section.
    await act(async () => {
      await vi.dynamicImportSettled();
    });
    // Two buttons are named "Git" once the group expands: the section row
    // and its own child in the sublist. Routing to the section is what this
    // asserts, so pick the section row rather than loosening the query.
    const gitSettingsButton = screen
      .getAllByRole("button", { name: "Git" })
      .find((button) => button.classList.contains("settings-nav__button"));
    expect(gitSettingsButton).toBeDefined();
    expect(gitSettingsButton).toHaveAttribute("aria-current", "page");
  });

  it.each([
    {
      label: "a missing folder",
      reveal: async () => ({ opened: false, missing: true as const, error: "Path does not exist" }),
      title: "Folder not found",
      message: "PwrAgent's folder was not found. It may have been moved or deleted.",
    },
    {
      label: "a refused reveal",
      reveal: async () => ({ opened: false, error: "Finder is unavailable." }),
      title: "Couldn't show PwrAgent",
      message: "Finder is unavailable.",
    },
    {
      label: "a rejected reveal",
      reveal: async () => {
        throw new Error("IPC channel closed.");
      },
      title: "Couldn't show PwrAgent",
      message: "IPC channel closed.",
    },
  ])("reports $label from a project's Show in Finder as a toast", async ({ reveal, title, message }) => {
    const path = "/Users/fixture-user/pwrdrvr/PwrAgent";
    const revealPath = vi.fn(reveal);
    Object.defineProperty(window, "pwragent", {
      configurable: true,
      value: ownerApi({
        platform: "darwin",
        listBackends: async () => ({ fetchedAt: Date.now(), backends: [] }),
        getNavigationSnapshot: async () => ({
          backend: "all" as const,
          fetchedAt: Date.now(),
          unchanged: false,
          inboxThreadKeys: [],
          threads: [],
          directories: [{
            key: `directory:${path}`,
            kind: "directory" as const,
            label: "PwrAgent",
            path,
            threadKeys: [],
            needsAttentionCount: 0,
            latestUpdatedAt: 1,
          }],
          launchpadDefaults: {
            backend: "codex" as const,
            executionMode: "default" as const,
          },
        }),
        revealPath,
      }),
    });

    await renderApp();
    fireEvent.click(await screen.findByRole("tab", { name: /^Directories/ }));
    const header = await waitFor(() => {
      const match = screen.getAllByRole("button", { name: /PwrAgent/ })
        .find((button) => button.hasAttribute("aria-expanded"));
      expect(match).toBeDefined();
      return match!;
    });
    fireEvent.contextMenu(header);
    await act(async () => {
      fireEvent.click(await screen.findByRole("menuitem", { name: "Show in Finder" }));
    });

    expect(revealPath).toHaveBeenCalledWith({ path });
    expect(await screen.findByText(title)).toBeInTheDocument();
    expect(screen.getByText(message)).toBeInTheDocument();
  });

  it.each([
    {
      action: "Keep Auto",
      expectedChoice: "keep-auto" as const,
    },
    {
      action: "Use Full Access everywhere",
      expectedChoice: "use-full-access-everywhere" as const,
    },
  ])("closes the Full Access upgrade notice for good from $action", async ({
    action,
    expectedChoice,
  }) => {
    const dismissLaunchpadAccessNotice = vi.fn(async () => undefined);
    Object.defineProperty(window, "pwragent", {
      configurable: true,
      value: ownerApi({
        getNavigationSnapshot: async () => ({
          backend: "all" as const,
          fetchedAt: Date.now(),
          unchanged: false,
          inboxThreadKeys: [],
          threads: [],
          directories: [],
          launchpadDefaults: {
            backend: "codex" as const,
            executionMode: "auto" as const,
          },
        }),
        listBackends: async () => ({ fetchedAt: Date.now(), backends: [] }),
        readLaunchpadAccessNoticePending: async () => true,
        dismissLaunchpadAccessNotice,
        readSettings: async () =>
          await new Promise<never>(() => {
            // Keep the shell mounted without needing a full settings fixture.
          }),
      }),
    });

    await renderApp();
    expect(await screen.findByText("New threads start with Full Access")).toBeInTheDocument();
    expect(dismissLaunchpadAccessNotice).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: action }));

    await waitFor(() => {
      expect(dismissLaunchpadAccessNotice).toHaveBeenCalledWith({
        choice: expectedChoice,
      });
      expect(screen.queryByText("New threads start with Full Access")).not.toBeInTheDocument();
    });
  });

  it("keeps the Full Access upgrade notice visible if saving the choice fails", async () => {
    const dismissLaunchpadAccessNotice = vi.fn(async () => {
      throw new Error("disk full");
    });
    Object.defineProperty(window, "pwragent", {
      configurable: true,
      value: ownerApi({
        getNavigationSnapshot: async () => ({
          backend: "all" as const,
          fetchedAt: Date.now(),
          unchanged: false,
          inboxThreadKeys: [],
          threads: [],
          directories: [],
          launchpadDefaults: {
            backend: "codex" as const,
            executionMode: "auto" as const,
          },
        }),
        listBackends: async () => ({ fetchedAt: Date.now(), backends: [] }),
        readLaunchpadAccessNoticePending: async () => true,
        dismissLaunchpadAccessNotice,
        readSettings: async () =>
          await new Promise<never>(() => {
            // Keep the shell mounted without needing a full settings fixture.
          }),
      }),
    });

    await renderApp();
    expect(await screen.findByText("New threads start with Full Access")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Keep Auto" }));

    await waitFor(() => {
      expect(dismissLaunchpadAccessNotice).toHaveBeenCalledWith({ choice: "keep-auto" });
    });
    expect(screen.getByText("New threads start with Full Access")).toBeInTheDocument();
  });

  it.each([
    {
      label: "the local window",
      rendererTarget: undefined,
      expected: true,
      alertCount: 1,
    },
    {
      label: "a federation-only window",
      rendererTarget: {
        scope: "remote" as const,
        instanceId: "remote-gateway",
      },
      expected: false,
      alertCount: 1,
    },
    { label: "the local window with more pending alerts than its visible budget", rendererTarget: undefined,
      expected: true, alertCount: 12 },
  ])("replays pending spend alerts only to $label", async ({
    rendererTarget,
    expected,
    alertCount,
  }) => {
    if (rendererTarget) {
      (window as typeof window & {
        __pwragentFederationTarget?: unknown;
      }).__pwragentFederationTarget = rendererTarget;
    }
    const acknowledgeThreadSpendAlert = vi.fn(async (_request: { alertId: string }) => ({
      acknowledged: true,
      backend: "codex",
      threadId: "thread-spend-pending",
    }));
    const getNavigationSnapshot = vi.fn(async () => ({
      backend: "all" as const,
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: [],
      threads: [{
        id: "thread-spend-pending",
        title: "Expensive build",
        titleSource: "explicit" as const,
        source: "codex" as const,
        linkedDirectories: [],
        inbox: { inInbox: false },
        updatedAt: 2_000,
        threadSpendAlertPending: {
          alertId: "spend-alert:thread:codex:thread-spend-pending",
          createdAt: 1_800_000_000_000,
          currency: "USD" as const,
          kind: "thread-spend" as const,
          spendMicros: 31_000_000,
          threadId: "thread-spend-pending",
          thresholdMicros: 25_000_000,
        },
      }],
      directories: [],
      launchpadDefaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
      ...(rendererTarget ? { federationTarget: rendererTarget } : {}),
    }));
    const listPendingThreadSpendAlerts = vi.fn(async ({ limit }: { limit: number }) => {
      const source = (await getNavigationSnapshot()).threads[0]!;
      const acknowledged = new Set(acknowledgeThreadSpendAlert.mock.calls.map(([request]) => request.alertId));
      const alerts = Array.from({ length: alertCount }, (_, index) => ({ backend: source.source,
        alert: { ...source.threadSpendAlertPending,
          threadId: index ? `off-page-${index}` : source.id,
          alertId: index ? `spend-alert:thread:codex:off-page-${index}` : source.threadSpendAlertPending.alertId },
      })).filter(({ alert }) => !acknowledged.has(alert.alertId));
      return { alerts: alerts.slice(0, limit), hasMore: alerts.length > limit };
    });
    Object.defineProperty(window, "pwragent", {
      configurable: true,
      value: ownerApi({
        acknowledgeThreadSpendAlert,
        listPendingThreadSpendAlerts,
        getNavigationSnapshot,
        listBackends: async () => ({ fetchedAt: Date.now(), backends: [] }),
        onAgentEvent: () => () => undefined,
        onWindowFocus: () => () => undefined,
      }),
    });

    await renderApp();
    await waitFor(() => expect(getNavigationSnapshot).toHaveBeenCalled());

    if (!expected) {
      expect(screen.queryByText("Thread spend threshold reached"))
        .not.toBeInTheDocument();
      expect(acknowledgeThreadSpendAlert).not.toHaveBeenCalled();
      expect(listPendingThreadSpendAlerts).not.toHaveBeenCalled();
      return;
    }

    expect(await screen.findByText("Thread spend threshold reached"))
      .toBeInTheDocument();
    await waitFor(() => {
      expect(acknowledgeThreadSpendAlert).toHaveBeenCalledWith({
        alertId: "spend-alert:thread:codex:thread-spend-pending",
        backend: "codex",
        threadId: "thread-spend-pending",
      });
    });
    if (alertCount > 10) {
      await waitFor(() => expect(acknowledgeThreadSpendAlert).toHaveBeenCalledTimes(10));
      expect(listPendingThreadSpendAlerts).toHaveBeenCalledTimes(1);
      await clickButton("Dismiss notice");
      await waitFor(() => expect(acknowledgeThreadSpendAlert).toHaveBeenCalledTimes(11));
      await clickButton("Dismiss notice");
      await waitFor(() => expect(acknowledgeThreadSpendAlert).toHaveBeenCalledTimes(12));
      expect(listPendingThreadSpendAlerts.mock.calls.map(([request]) => request.limit)).toEqual([10, 1, 1]);
    }
  });

  it.each([
    {
      label: "local events in the main window",
      rendererTarget: undefined,
      eventTarget: undefined,
      expected: true,
    },
    {
      label: "remote events with no matching viewer",
      rendererTarget: undefined,
      eventTarget: { scope: "remote" as const, instanceId: "remote-gateway" },
      expected: false,
    },
    {
      label: "matching events in a remote viewer",
      rendererTarget: {
        scope: "remote" as const,
        instanceId: "remote-gateway",
      },
      eventTarget: { scope: "remote" as const, instanceId: "remote-gateway" },
      expected: true,
    },
    {
      label: "local events in a remote viewer",
      rendererTarget: {
        scope: "remote" as const,
        instanceId: "remote-gateway",
      },
      eventTarget: undefined,
      expected: false,
    },
    {
      label: "nonmatching events in a remote viewer",
      rendererTarget: {
        scope: "remote" as const,
        instanceId: "remote-gateway",
      },
      eventTarget: { scope: "remote" as const, instanceId: "another-peer" },
      expected: false,
    },
  ])("scopes all backend error toast paths for $label", async ({
    rendererTarget,
    eventTarget,
    expected,
  }) => {
    const agentEventListeners = new Set<(event: AgentEvent) => void>();
    const copyText = vi.fn(async () => undefined);
    if (rendererTarget) {
      (window as typeof window & {
        __pwragentFederationTarget?: unknown;
      }).__pwragentFederationTarget = rendererTarget;
    }
    Object.defineProperty(window, "pwragent", {
      configurable: true,
      value: ownerApi({
        copyText,
        getNavigationSnapshot: async () => ({
          backend: "all" as const,
          fetchedAt: Date.now(),
          unchanged: false,
          inboxThreadKeys: [],
          threads: [{
            id: "monitor-parent",
            title: "Release fixture",
            titleSource: "explicit" as const,
            source: "codex" as const,
            linkedDirectories: [],
            inbox: { inInbox: false },
            updatedAt: 2_000,
          }],
          directories: [],
          launchpadDefaults: {
            backend: "codex" as const,
            executionMode: "default" as const,
          },
        }),
        listBackends: async () => ({ fetchedAt: Date.now(), backends: [] }),
        onAgentEvent: (listener: (event: AgentEvent) => void) => {
          agentEventListeners.add(listener);
          return () => {
            agentEventListeners.delete(listener);
          };
        },
      }),
    });

    const selectedDetail = vi.spyOn(
      (window as typeof window & { pwragent: DesktopApi }).pwragent,
      "getNavigationSelectedDetail",
    );
    await renderApp();
    await waitFor(() => expect(agentEventListeners.size).toBeGreaterThan(0));
    await flushReactUpdates();

    act(() => {
      for (const event of backendToastEvents(eventTarget)) {
        for (const listener of agentEventListeners) {
          listener(event);
        }
      }
    });

    if (!expected) {
      expect(screen.queryByRole("status")).not.toBeInTheDocument();
      return;
    }

    expect(screen.getByText("Turn failed")).toBeInTheDocument();
    expect(await screen.findByText("1 of 3")).toBeInTheDocument();
    if (rendererTarget?.scope === "remote") {
      fireEvent.contextMenu(screen.getByRole("button", {
        name: "Open thread Codex thread turn-failure-thread",
      }));
      fireEvent.click(screen.getByRole("menuitem", {
        name: "Copy Thread Link",
      }));
      expect(copyText).toHaveBeenCalledWith(
        "pwragent://thread/turn-failure-thread?backend=codex"
        + "&instanceId=remote-gateway",
      );
    }
    fireEvent.click(screen.getByRole("button", { name: "Next notice" }));
    expect(screen.getByText("Codex repair failed")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Next notice" }));
    expect(screen.getByText("Agent backend error")).toBeInTheDocument();
    expect(screen.getByText("3 of 3")).toBeInTheDocument();
    act(() => {
      for (const listener of agentEventListeners) {
        listener({
          ...backendToastEvents(eventTarget)[0]!,
          errorNoticeContext: {
            backend: "codex",
            threadId: "monitor-parent",
            title: "Release fixture",
            taskMonitor: true,
          },
        });
      }
    });
    fireEvent.click(screen.getByRole("button", { name: "Previous notice" }));
    fireEvent.click(screen.getByRole("button", { name: "Previous notice" }));
    const monitorNotice = screen.getByText("Task monitor failed").closest(".app-notice-toast");
    expect(monitorNotice).not.toBeNull();
    // Scoped to the notice: the context rail's Location row also names the machine.
    expect(within(monitorNotice as HTMLElement).getByText(rendererTarget
      ? "Remote instance: remote-gateway" : "This machine")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Open thread Release fixture" }));
    await waitFor(() => expect(selectedDetail).toHaveBeenCalledWith(expect.objectContaining({
      ref: expect.objectContaining({ threadId: "monitor-parent" }),
      ...(rendererTarget ? { federationTarget: rendererTarget } : {}),
    }), expect.anything()));
  });

  it.each([
    "immediate replay", "delayed replay", "dismiss during late status", "replay during next turn",
  ] as const)("keeps Codex refusal notices tied to their turn on %s", async (order) => {
    const listeners = new Set<(event: AgentEvent) => void>();
    Object.defineProperty(window, "pwragent", { configurable: true, value: ownerApi({
      getNavigationSnapshot: async () => ({
        backend: "all", fetchedAt: Date.now(), unchanged: false,
        inboxThreadKeys: [], threads: [], directories: [],
        launchpadDefaults: { backend: "codex", executionMode: "default" },
      }),
      listBackends: async () => ({ fetchedAt: Date.now(), backends: [] }),
      onAgentEvent: (listener: (event: AgentEvent) => void) => {
        listeners.add(listener);
        return () => { listeners.delete(listener); };
      },
    }) });
    await renderApp();
    await waitFor(() => expect(listeners.size).toBeGreaterThan(0));
    const threadId = `refusal-${order}`;
    const message = "This content was flagged for possible cybersecurity risk.";
    const status: AgentEvent = { backend: "codex", notification: {
      method: "thread/status/changed", params: { threadId, status: { type: "systemError" } },
    } };
    const failed: AgentEvent = { backend: "codex", notification: {
      method: "turn/failed", params: { threadId, turnId: "flagged", turn: {
        id: "flagged", status: "failed", error: { message, codexErrorInfo: "cyberPolicy" },
      } },
    } };
    const emit = (event: AgentEvent) => act(() => {
      for (const listener of listeners) listener(event);
    });
    vi.useFakeTimers();
    try {
      emit(status);
      expect(screen.queryByText("Agent backend error")).not.toBeInTheDocument();
      emit(failed);
      expect(screen.getByText("Codex refused this turn")).toBeInTheDocument();
      expect(screen.getByText(message)).toBeInTheDocument();
      expect(screen.getByText("1 of 1")).toBeInTheDocument();
      if (order === "dismiss during late status") {
        await settleFakeTimers(351);
        emit(status);
      }
      fireEvent.click(screen.getByRole("button", { name: "Dismiss notice" }));
      if (order === "delayed replay") await settleFakeTimers(351);
      if (order === "replay during next turn") {
        emit({ backend: "codex", notification: {
          method: "turn/started", params: { threadId, turn: { id: "next" } },
        } });
      }
      if (order !== "dismiss during late status") {
        emit(status);
        emit(failed);
      }
      await settleFakeTimers(351);
      expect(screen.queryByText(message)).not.toBeInTheDocument();
      // Only the second turn lacks an explanation of its own.
      expect(screen.queryAllByText("Agent backend error")).toHaveLength(order === "replay during next turn" ? 1 : 0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("starts Claude Code sign-in from the failed-turn toast", async () => {
    const listeners = new Set<(event: AgentEvent) => void>();
    const outcome = Promise.withResolvers<void>();
    const signInClaude = vi.fn(() => outcome.promise);
    Object.defineProperty(window, "pwragent", { configurable: true, value: ownerApi({
      signInClaude,
      getNavigationSnapshot: async () => ({
        backend: "all", fetchedAt: Date.now(), unchanged: false,
        inboxThreadKeys: [], threads: [], directories: [],
        launchpadDefaults: { backend: "codex", executionMode: "default" },
      }),
      listBackends: async () => ({ fetchedAt: Date.now(), backends: [] }),
      onAgentEvent: (listener: (event: AgentEvent) => void) => {
        listeners.add(listener);
        return () => { listeners.delete(listener); };
      },
    }) });
    await renderApp();
    await waitFor(() => expect(listeners.size).toBeGreaterThan(0));
    act(() => {
      for (const listener of listeners) listener({ backend: "claude", notification: {
        method: "turn/failed", params: { threadId: "claude-auth-fixture", turnId: "expired", turn: {
          id: "expired", status: "failed", error: {
            message: "Failed to authenticate: this login reached its time limit and cannot be renewed.",
            recovery: "claudeSignIn",
          },
        } },
      } });
    });
    fireEvent.click(screen.getByRole("button", { name: "Sign in to Claude" }));
    expect(signInClaude).toHaveBeenCalledOnce();
    expect(screen.getByText("Finish signing in through your browser.")).toBeInTheDocument();
    await act(async () => outcome.resolve());
    expect(screen.getByText("Signed in to Claude")).toBeInTheDocument();
  });

  it.each([
    "retry", "dismiss", "delete", "blocked-retry", "blocked-retry-with-events", "blocked-event", "retry-throws",
  ] as const)("acknowledges both turn failure surfaces on %s", async (action) => {
    const listeners = new Set<(event: AgentEvent) => void>();
    const threadId = `linked-failure-${action}`;
    const message = "Selected model is at capacity. Please try a different model.";
    const draftStore = renderHook(() => useComposerDraftStore()).result.current;
    draftStore.setQueuedTurns(buildThreadComposerScopeKey("codex", threadId), [{
      id: "held-message", queueEntryId: "held-message", manualReleaseRequired: true,
      holdReason: message, text: "Contrived queued message", imageAttachments: [], fileAttachments: [],
    }]);
    // Keep admission pending: acknowledgement must happen when Retry is clicked.
    const blockedRetry = action === "blocked-retry" || action === "blocked-retry-with-events";
    const retryFailure = blockedRetry || action === "blocked-event" || action === "retry-throws";
    const releaseQueuedTurn = vi.fn(async () => {
      if (!retryFailure) return await new Promise<never>(() => {});
      if (action === "retry-throws") throw new Error(message);
      if (action === "blocked-retry-with-events" || action === "blocked-event") {
        for (const status of ["blocked", "held"] as const) {
          for (const listener of listeners) listener({ backend: "codex", notification: {
            method: "thread/turnQueue/updated", params: {
              threadId, queueEntryId: "held-message", origin: "manual", status, errorMessage: message,
              ...(status === "held" ? { manualReleaseRequired: true } : {}),
            },
          } });
        }
      }
      if (action === "blocked-event") return await new Promise<never>(() => {});
      return { queueEntryId: "held-message", disposition: "blocked" as const, errorMessage: message };
    });
    const cancelQueuedTurn = vi.fn(async () => ({
      queueEntryId: "held-message", cancelled: true, disposition: "cancelled" as const,
    }));
    const api = ownerApi({
      getNavigationSnapshot: async () => ({
        backend: "all", fetchedAt: Date.now(), unchanged: false,
        inboxThreadKeys: [], threads: [], directories: [],
        launchpadDefaults: { backend: "codex", executionMode: "default" },
      }),
      listBackends: async () => ({ fetchedAt: Date.now(), backends: [] }),
      onAgentEvent: (listener: (event: AgentEvent) => void) => {
        listeners.add(listener);
        return () => { listeners.delete(listener); };
      },
      releaseQueuedTurn,
      cancelQueuedTurn,
      readSettings: async () => new Promise<never>(() => {}),
    });
    Object.defineProperty(window, "pwragent", { configurable: true, value: api });
    render(<>
      <App />
      <Composer desktopApi={api} disabled={false} draftStore={draftStore} skills={[]}
        thread={{ id: threadId, title: "Failure fixture", titleSource: "explicit", source: "codex",
          executionMode: "default", linkedDirectories: [], inbox: { inInbox: false } }} />
    </>);
    await waitFor(() => expect(listeners.size).toBeGreaterThan(0));
    const fail = (turnId: string) => act(() => {
      for (const listener of listeners) listener({ backend: "codex", notification: {
        method: "turn/failed", params: { threadId, turnId, turn: {
          id: turnId, status: "failed", error: { message },
        } },
      } });
    });
    fail("failed-turn");
    expect(screen.getAllByText(message)).toHaveLength(2);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: action === "retry" || retryFailure ? "Retry" : action === "delete" ? "Delete" : "Dismiss notice" }));
    });
    if (action === "delete") {
      await waitFor(() => expect(screen.queryByText("Turn failed")).not.toBeInTheDocument());
      expect(screen.queryByText(message)).not.toBeInTheDocument();
      expect(screen.queryByText("Contrived queued message")).not.toBeInTheDocument();
      expect(cancelQueuedTurn).toHaveBeenCalledTimes(1);
      return;
    }
    if (action === "blocked-event") {
      await waitFor(() => expect(screen.getAllByText(message)).toHaveLength(1));
      expect(screen.queryByText("Turn failed")).not.toBeInTheDocument();
      expect(screen.queryByText("Action failed")).not.toBeInTheDocument();
      return;
    }
    if (blockedRetry || action === "retry-throws") {
      await waitFor(() => expect(screen.getByText("Action failed")).toBeInTheDocument());
      expect(screen.getAllByText(message)).toHaveLength(2);
      expect(screen.queryByText("Turn failed")).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
      expect(screen.queryByText("Action failed")).not.toBeInTheDocument();
      expect(screen.queryByText(message)).not.toBeInTheDocument();
      fail("failed-turn");
      expect(screen.queryByText("Turn failed")).not.toBeInTheDocument();
      expect(screen.queryByText(message)).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Retry" }));
      await waitFor(() => expect(screen.getByText("Action failed")).toBeInTheDocument());
      expect(screen.getAllByText(message)).toHaveLength(2);
      expect(releaseQueuedTurn).toHaveBeenCalledTimes(2);
      return;
    }
    expect(screen.queryByText("Turn failed")).not.toBeInTheDocument();
    expect(screen.queryByText(message)).not.toBeInTheDocument();
    if (action === "dismiss") {
      await act(async () => {
        for (const listener of listeners) listener({ backend: "codex", notification: {
          method: "thread/turnQueue/updated", params: {
            threadId, queueEntryId: "held-message", origin: "manual", status: "held", errorMessage: message,
            manualReleaseRequired: true,
          },
        } });
      });
      expect(screen.queryByText(message)).not.toBeInTheDocument();
    }
    expect(screen.getByText("Contrived queued message")).toBeInTheDocument();
    expect(releaseQueuedTurn).toHaveBeenCalledTimes(action === "retry" ? 1 : 0);
    fail("failed-turn");
    expect(screen.queryByText(message)).not.toBeInTheDocument();
    fail("next-failed-turn");
    expect(screen.getAllByText(message)).toHaveLength(2);
  });

  it("shows Codex retries for background threads and reports recovery", async () => {
    const listeners = new Set<(event: AgentEvent) => void>();
    Object.defineProperty(window, "pwragent", {
      configurable: true,
      value: ownerApi({
        getNavigationSnapshot: async () => ({
          backend: "all", fetchedAt: Date.now(), unchanged: false,
          inboxThreadKeys: [], threads: [], directories: [],
          launchpadDefaults: { backend: "codex", executionMode: "default" },
        }),
        listBackends: async () => ({ fetchedAt: Date.now(), backends: [] }),
        onAgentEvent: (listener: (event: AgentEvent) => void) => {
          listeners.add(listener);
          return () => { listeners.delete(listener); };
        },
        readSettings: async () => await new Promise<never>(() => {}),
      }),
    });
    await renderApp();
    await waitFor(() => expect(listeners.size).toBeGreaterThan(0));
    const emit = (notification: AgentEvent["notification"]) => act(() => {
      for (const listener of listeners) listener({ backend: "codex", notification });
    });
    for (const threadId of ["thread-a", "thread-b", "thread-c"]) {
      emit({ method: "error", params: {
        threadId, turnId: "turn-1", willRetry: true,
        error: { message: "Reconnecting... waiting for network" },
      } });
    }
    expect(screen.getByText("Codex is retrying")).toBeInTheDocument();
    expect(screen.getByText("1 of 3")).toBeInTheDocument();
    expect(screen.getByText("Reconnecting... waiting for network")).toBeInTheDocument();
    emit({ method: "item/agentMessage/delta", params: {
      threadId: "thread-a", turnId: "turn-1", itemId: "message-1", delta: "Resumed output",
    } });
    expect(screen.getByText("Codex resumed")).toBeInTheDocument();
    expect(screen.getByText("Codex is retrying")).toBeInTheDocument();
    expect(screen.getByText("1 of 2")).toBeInTheDocument();
  });

  it("opens the incident explorer from a replay-risk notice", async () => {
    const agentEventListeners = new Set<(event: AgentEvent) => void>();
    const openToolOutputIncidentExplorerWindow = vi.fn(async () => ({
      opened: true as const,
    }));
    Object.defineProperty(window, "pwragent", {
      configurable: true,
      value: ownerApi({
        getNavigationSnapshot: async () => ({
          backend: "all" as const,
          fetchedAt: Date.now(),
          unchanged: false,
          inboxThreadKeys: [],
          threads: [],
          directories: [],
          launchpadDefaults: {
            backend: "codex" as const,
            executionMode: "default" as const,
          },
        }),
        listBackends: async () => ({ fetchedAt: Date.now(), backends: [] }),
        onAgentEvent: (listener: (event: AgentEvent) => void) => {
          agentEventListeners.add(listener);
          return () => {
            agentEventListeners.delete(listener);
          };
        },
        readSettings: async () =>
          await new Promise<never>(() => {
            // Keep the shell mounted without needing a full settings fixture.
          }),
        openToolOutputIncidentExplorerWindow,
      }),
    });

    await renderApp();
    await waitFor(() => expect(agentEventListeners.size).toBeGreaterThan(0));

    act(() => {
      const event = {
        backend: "codex",
        notification: {
          method: "thread/toolAccounting/updated",
          params: {
            threadId: "thread-1",
            toolAccounting: {
              alerts: [],
              invocations: Array.from({ length: 5 }, (_, index) => ({
                backend: "codex",
                category: "polling",
                debugLines: 0,
                errorLines: 0,
                estimatedOutputTokens: 0,
                infoLines: 0,
                invocationId: `wait-${index}`,
                itemId: `item-${index}`,
                noisy: true,
                noisyReason: "repeat-polling-output",
                observedAt: 1_000 + index * 30_000,
                outputChars: 0,
                outputLines: 0,
                outputTruncated: false,
                status: "completed",
                threadId: "thread-1",
                toolName: "wait",
                turnId: "turn-1",
                updatedAt: 1_000 + index * 30_000,
                warningLines: 0,
              })),
              summaries: [],
            },
            triggeredAlerts: [{
              alertId: "noisy-polling:codex:thread-1:wait:turn-1",
              backend: "codex",
              createdAt: 1,
              estimatedOutputTokens: 0,
              firstObservedAt: 1,
              invocationCount: 5,
              kind: "noisy-polling",
              lastObservedAt: 2,
              message: "Five queued checks keep replaying the turn context.",
              severity: "warning",
              suggestedPrompt: "Stop polling and use a monitor job.",
              threadId: "thread-1",
              toolName: "wait",
              totalOutputChars: 0,
              turnId: "turn-1",
              updatedAt: 2,
            }],
          },
        },
      } as AgentEvent;
      for (const listener of agentEventListeners) {
        listener(event);
      }
    });

    expect(screen.getByText("Repeated queued checks")).toBeInTheDocument();
    /* One consolidated card for the thread, describing the whole pattern,
       rather than one card per turn that tripped the detector. */
    expect(screen.getByText(/5 are repeated queued checks/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Examine 5 cases" }));

    await waitFor(() => {
      expect(openToolOutputIncidentExplorerWindow).toHaveBeenCalledWith({
        backend: "codex",
        threadId: "thread-1",
        title: "Codex thread thread-1",
      });
    });
  });

  it("does not raise a tool-output card when no new threshold tripped", async () => {
    /* Accounting updates fire on every tool call. Folding on all of them
       re-alerted about last week's calls the first time an old thread ran
       anything. */
    const agentEventListeners = new Set<(event: AgentEvent) => void>();
    Object.defineProperty(window, "pwragent", {
      configurable: true,
      value: ownerApi({
        getNavigationSnapshot: async () => ({
          backend: "all" as const,
          fetchedAt: Date.now(),
          unchanged: false,
          inboxThreadKeys: [],
          threads: [],
          directories: [],
          launchpadDefaults: {
            backend: "codex" as const,
            executionMode: "default" as const,
          },
        }),
        listBackends: async () => ({ fetchedAt: Date.now(), backends: [] }),
        onAgentEvent: (listener: (event: AgentEvent) => void) => {
          agentEventListeners.add(listener);
          return () => {
            agentEventListeners.delete(listener);
          };
        },
        readSettings: async () =>
          await new Promise<never>(() => {
            // Keep the shell mounted without needing a full settings fixture.
          }),
      }),
    });
    await renderApp();
    await waitFor(() => expect(agentEventListeners.size).toBeGreaterThan(0));

    act(() => {
      const event = {
        backend: "codex",
        notification: {
          method: "thread/toolAccounting/updated",
          params: {
            threadId: "thread-1",
            toolAccounting: {
              alerts: [],
              invocations: [{
                backend: "codex",
                category: "shell",
                debugLines: 0,
                errorLines: 0,
                estimatedOutputTokens: 5_000,
                infoLines: 0,
                invocationId: "old-large-call",
                itemId: "old-item",
                noisy: true,
                observedAt: 1_000,
                outputChars: 20_000,
                outputLines: 100,
                outputTruncated: false,
                status: "completed",
                threadId: "thread-1",
                toolName: "commandExecution",
                turnId: "turn-old",
                updatedAt: 1_000,
                warningLines: 0,
              }],
              summaries: [],
            },
            /* No triggeredAlerts: nothing crossed a threshold just now. */
          },
        },
      } as AgentEvent;
      for (const listener of agentEventListeners) listener(event);
    });

    expect(screen.queryByText("Large tool output")).not.toBeInTheDocument();
  });

  it("reveals the sidebar when adding a project from the hidden-sidebar masthead", async () => {
    const threadViewImported = createDeferred<void>();
    const backendSummaries = createDeferred<{
      fetchedAt: number;
      backends: BackendSummary[];
    }>();
    const navigationSnapshot = createDeferred<NavigationSnapshot>();
    const pickDirectoryFromDisk = vi.fn(async () => ({
      canceled: false as const,
      path: "/Users/me/repos/PwrAgent",
    }));
    const registerDirectoryFromDisk = vi.fn(async () => ({
      ok: true as const,
      directoryPath: "/Users/me/repos/PwrAgent",
      directoryKey: "directory:/Users/me/repos/PwrAgent",
      directoryLabel: "PwrAgent",
      currentBranch: "main",
      launchpad: {
        directoryKey: "directory:/Users/me/repos/PwrAgent",
        directoryKind: "directory" as const,
        directoryLabel: "PwrAgent",
        directoryPath: "/Users/me/repos/PwrAgent",
        backend: "codex" as const,
        executionMode: "default" as const,
        prompt: "",
        workMode: "local" as const,
        createdAt: 1,
        updatedAt: 1,
        registeredAt: 1,
      },
      defaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
    }));

    Object.defineProperty(window, "pwragent", {
      configurable: true,
      value: ownerApi({
        platform: "darwin",
        listBackends: () => backendSummaries.promise,
        getNavigationSnapshot: () => navigationSnapshot.promise,
        recordStartupProfileEvent: (name: string) => {
          if (name === "thread-view-import:end") threadViewImported.resolve(undefined);
        },
        pickDirectoryFromDisk,
        registerDirectoryFromDisk,
        onAgentEvent: () => () => undefined,
      }),
    });

    const { container } = await renderApp();
    await act(async () => {
      backendSummaries.resolve({ fetchedAt: Date.now(), backends: [] });
    });
    await act(async () => {
      navigationSnapshot.resolve({
        backend: "all",
        fetchedAt: Date.now(),
        unchanged: false,
        inboxThreadKeys: [],
        threads: [],
        directories: [],
        launchpadDefaults: {
          backend: "codex",
          executionMode: "default",
        },
      });
    });
    await act(async () => {
      await new Promise<void>((resolve) => {
        window.requestAnimationFrame(() => {
          window.requestAnimationFrame(() => {
            window.setTimeout(resolve, 0);
          });
        });
      });
    });
    // The placeholder header also has a masthead, but is replaced when the
    // lazy thread view arrives. Interacting before that commit can click a
    // detached menu on a loaded worker. Wait for the real header's owner.
    await threadViewImported.promise;
    await flushReactUpdates();
    await waitFor(() => {
      expect(container.querySelector(".thread-view")).not.toBeNull();
      expect(container.querySelector(".thread-view--pending")).toBeNull();
    });
    await clickButton("Hide sidebar");

    const shell = container.querySelector(".app-shell");
    expect(shell).toHaveAttribute("data-sidebar-hidden", "true");

    const relocatedMasthead = await waitFor(() => {
      const masthead = container.querySelector<HTMLElement>(
        ".thread-header__masthead",
      );
      expect(masthead).not.toBeNull();
      return masthead!;
    });
    fireEvent.mouseEnter(
      within(relocatedMasthead).getByRole("button", { name: "New thread" }),
    );
    const addProject = await within(relocatedMasthead).findByRole("menuitem", {
      name: "Add a Project Directory…",
    });
    await act(async () => {
      fireEvent.click(addProject);
    });

    await waitFor(() => {
      expect(pickDirectoryFromDisk).toHaveBeenCalledTimes(1);
      expect(registerDirectoryFromDisk).toHaveBeenCalledTimes(1);
      expect(shell).not.toHaveAttribute("data-sidebar-hidden");
    });
    expect(
      within(screen.getByRole("complementary", { name: "Threads" })).getByText(
        "PwrAgent",
      ),
    ).toBeInTheDocument();
    await waitFor(() => {
      const sidebar = screen.getByRole("complementary", { name: "Threads" });
      expect(within(sidebar).getByRole("button", { name: "PwrAgent" })).toHaveClass("is-selected");
      expect(screen.getByRole("textbox", { name: "New thread" })).toHaveFocus();
    });
  });

  it("surfaces Codex config warnings and can trust the indicated project", async () => {
    const agentEventListeners = new Set<(event: AgentEvent) => void>();
    const trustCodexProject = vi.fn(
      async (request: { projectPath: string; configPath?: string }) => ({
        ...request,
        trusted: true,
      }),
    );

    Object.defineProperty(window, "pwragent", {
      configurable: true,
      value: ownerApi({
        listBackends: async () => ({
          fetchedAt: Date.now(),
          backends: [],
        }),
        getNavigationSnapshot: async () => ({
          backend: "all" as const,
          fetchedAt: Date.now(),
          unchanged: false,
          inboxThreadKeys: [],
          threads: [],
          directories: [],
          launchpadDefaults: {
            backend: "codex" as const,
            executionMode: "default" as const,
          },
        }),
        onAgentEvent: (listener: (event: AgentEvent) => void) => {
          agentEventListeners.add(listener);
          return () => {
            agentEventListeners.delete(listener);
          };
        },
        trustCodexProject,
      }),
    });

    await renderApp();

    await waitFor(() => {
      expect(agentEventListeners.size).toBeGreaterThan(0);
    });

    await act(async () => {
      for (const listener of agentEventListeners) {
        listener({
          backend: "codex",
          notification: {
            method: "configWarning",
            params: {
              summary:
                "Project-local config, hooks, and exec policies are disabled.\n" +
                "To load project-local config, hooks, and exec policies, add /Users/fixture-user/github/PwrAgnt as a trusted project in /Users/fixture-user/.codex/profiles/acp-smoke/config.toml.",
              details: null,
              trustedProjectPath: "/Users/fixture-user/github/PwrAgnt",
              configPath: "/Users/fixture-user/.codex/profiles/acp-smoke/config.toml",
            },
          },
        });
      }
    });

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Codex config warning"
    );
    fireEvent.click(screen.getByRole("button", { name: "Trust PwrAgnt" }));

    await waitFor(() => {
      expect(trustCodexProject).toHaveBeenCalledWith({
        projectPath: "/Users/fixture-user/github/PwrAgnt",
        configPath: "/Users/fixture-user/.codex/profiles/acp-smoke/config.toml",
      });
    });
    await waitFor(() => {
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    });
  });

  it("waits for startup settings before reading a buffered Codex config warning", async () => {
    const readSettings = vi.fn(async () => await new Promise<never>(() => {}));
    const getLatestCodexConfigWarning = vi.fn(async () => ({
      event: {
        backend: "codex" as const,
        notification: {
          method: "configWarning" as const,
          params: { summary: "Unsupported fixture feature", details: null },
        },
      },
    }));
    Object.defineProperty(window, "pwragent", {
      configurable: true,
      value: ownerApi({ readSettings, getLatestCodexConfigWarning }),
    });

    await renderApp();
    await waitFor(() => expect(readSettings).toHaveBeenCalledOnce());
    await flushReactUpdates();
    expect(getLatestCodexConfigWarning).not.toHaveBeenCalled();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("surfaces a buffered Codex config warning captured before renderer subscription", async () => {
    const trustCodexProject = vi.fn(
      async (request: { projectPath: string; configPath?: string }) => ({
        ...request,
        trusted: true,
      }),
    );
    const getLatestCodexConfigWarning = vi.fn(async () => ({
      event: {
        backend: "codex" as const,
        notification: {
          method: "configWarning" as const,
          params: {
            summary:
              "Project-local config, hooks, and exec policies are disabled.\n" +
              "To load project-local config, hooks, and exec policies, add /Users/fixture-user/github/PwrAgnt as a trusted project in /Users/fixture-user/.codex/profiles/acp-smoke/config.toml.",
            details: null,
            trustedProjectPath: "/Users/fixture-user/github/PwrAgnt",
            configPath: "/Users/fixture-user/.codex/profiles/acp-smoke/config.toml",
          },
        },
      },
    }));

    Object.defineProperty(window, "pwragent", {
      configurable: true,
      value: ownerApi({
        listBackends: async () => ({
          fetchedAt: Date.now(),
          backends: [],
        }),
        getNavigationSnapshot: async () => ({
          backend: "all" as const,
          fetchedAt: Date.now(),
          unchanged: false,
          inboxThreadKeys: [],
          threads: [],
          directories: [],
          launchpadDefaults: {
            backend: "codex" as const,
            executionMode: "default" as const,
          },
        }),
        getLatestCodexConfigWarning,
        trustCodexProject,
      }),
    });

    await renderApp();

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Codex config warning"
    );
    expect(getLatestCodexConfigWarning).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "Trust PwrAgnt" }));

    await waitFor(() => {
      expect(trustCodexProject).toHaveBeenCalledWith({
        projectPath: "/Users/fixture-user/github/PwrAgnt",
        configPath: "/Users/fixture-user/.codex/profiles/acp-smoke/config.toml",
      });
    });
  });

  it("keeps the app shell on the last good config when desktop settings is malformed", async () => {
    const listBackends = vi.fn(async () => ({
      fetchedAt: Date.now(),
      backends: [],
    }));
    const getNavigationSnapshot = vi.fn(async () => ({
      backend: "all" as const,
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: [],
      threads: [],
      directories: [],
      launchpadDefaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
    }));
    const snapshot = {
      fetchedAt: 1,
      configPath: "/tmp/pwragent/config.toml",
      configError: "line 3: expected a key",
      runtime: {
        messaging: {
          disabled: false,
        },
      },
      secretStorage: {
        available: true,
        backend: "memory",
        encrypted: false,
      },
      general: {
        confirmQuitWithInProgressThreads: {
          value: true,
          source: "default",
        },
        operatorRequestNotices: { value: true, source: "default" },
        attentionPromoteOnTurnEnd: {
          value: true,
          source: "default",
        },
        pinnedThreadsOnTop: {
          value: true,
          source: "default",
        },
        autoFixReviews: { value: true, source: "default" },
        passSetupVariablesToAgents: {
          value: true,
          source: "default",
        },
        mcpGatewayEnabled: {
          value: true,
          source: "default",
        },
        developerMode: {
          value: false,
          source: "default",
        },
        pdfAnalysisEnabled: {
          value: true,
          source: "default",
        },
        hotCpuProfilingEnabled: {
          value: false,
          source: "default",
        },
        hotCpuProfilingStartDelayMs: {
          value: 0,
          source: "default",
        },
        hotCpuProfilingCaptureRules: {
          value: migrateHotCpuCaptureRules(),
          source: "default",
          effective: {
            intervalMs: 2_000,
            rules: [{ id: "sustained", thresholdPercent: 50, durationMs: 4_000, sampleCount: 2 }],
            overrides: {},
          },
        },
        hotCpuProfilingTriggerMode: {
          value: "sustained",
          source: "default",
        },
        hotCpuProfilingSlowburnThresholdPercent: {
          value: 15,
          source: "default",
        },
        hotCpuProfilingCaptureChromiumTrace: { value: false, source: "default" },
        hotCpuProfilingCaptureHeapSnapshot: {
          value: false,
          source: "default",
        },
        hotCpuProfilingHeapSnapshotLimit: {
          value: 2,
          source: "default",
        },
        notificationsEnabled: {
          value: false,
          source: "default",
        },
        toolOutputAlerts: {
          outputCapHitsEnabled: { value: true, source: "config" },
          repeatedLargeOutputsEnabled: { value: true, source: "config" },
          repeatedLargeOutputMinimumCalls: { value: 5, source: "default" },
          repeatedLargeOutputMinimumPercent: { value: 50, source: "default" },
          repeatedQueuedChecksEnabled: { value: true, source: "config" },
        },
        spendAlerts: {
          activeTurnSpendEnabled: { value: true, source: "config" },
          activeTurnSpendThresholdUsd: { value: 5, source: "default" },
          threadSpendEnabled: { value: false, source: "default" },
          threadSpendThresholdUsd: { value: 25, source: "default" },
        },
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
        codexProfileModel: { value: "shared", source: "default" },
        messagingAcknowledgment: { value: null, source: "default" },
        interactiveSvgSkipNotice: { value: false, source: "default" },
        interactiveSvgAutoOpen: { value: false, source: "default" },
        htmlPreviewRunScripts: { value: false, source: "default" },
      },
      onboarding: {
        completed: { value: true, source: "default" },
        completedSource: { value: "migrated", source: "default" },
      },
      experimental: {
        chatReplyComposer: {
          value: "tiptap-wysiwyg-markdown-chips",
          source: "default",
        },
        fullAccessRiskWarningDismissed: {
          value: false,
          source: "default",
        },
        tokenMiserEnabled: {
          value: false,
          source: "default",
        },
        codexDefaultModeRequestUserInput: {
          value: false,
          source: "default",
        },
        codexSkillQuestionsWarningDismissed: {
          value: false,
          source: "default",
        },
      },
      imageUploads: {
        pastedImageMaxPatches: { value: 1536, source: "default" },
      },
      updates: {
        channel: { value: "latest", source: "default" },
        train: { value: "stable", source: "default" },
        selectionSource: "inferred",
      },
      integratedTerminal: {
        windowsShell: { value: "auto", source: "default" },
      },
      ui: {
        sidebarHidden: { value: false, source: "default" },
        contextRailPinned: { value: false, source: "default" },
        projectIndexHidden: { value: false, source: "default" },
        projectIndexWidth: { value: null, source: "default" },
        activeContextTab: { value: "info", source: "default" },
        editedFilesDock: { value: "above", source: "default" },
        actionRunsDock: { value: "above", source: "default" },
        launchpadConnectionsDock: { value: "launchpad", source: "default" },
        threadPortsDock: { value: "header", source: "default" },
      },
      federation: {
        mode: { value: "disabled", source: "default" },
        protocolMode: { value: "legacy", source: "default" },
        directConnections: { value: false, source: "default" },
        pwrdrvrConnectRoute: { value: "fallback", source: "default" },
        pwrdrvrConnectPhones: { value: false, source: "default" },
        vpnPreference: { value: "avoid", source: "default" },
        memberRole: { value: "full", source: "default" },
        instanceLabel: { value: "", source: "default" },
        instanceNotes: { value: "", source: "default" },
        listenHost: { value: "127.0.0.1", source: "default" },
        listenPort: { value: 47830, source: "default" },
        compressionEnabled: { value: true, source: "default" },
        resourceCheckoutsEnabled: { value: true, source: "default" },
        allowRemoteShells: { value: true, source: "default" },
        sharePhoneCapacity: { value: false, source: "default" },
        sharePhoneConnection: { value: false, source: "default" },
        allowPortForwarding: { value: false, source: "default" },
        allowFilePush: { value: false, source: "default" },
        allowFilePull: { value: false, source: "default" },
        allowFilePullOutsideThreadDirectories: { value: false, source: "default" },
        filePushDirectory: { value: "", source: "default" },
        publicUrl: { value: "", source: "default" },
        gatewayUrl: { value: "", source: "default" },
        gatewayEndpoints: { value: [], source: "default" },
        advertisedEndpoints: { value: [], source: "default" },
        cloudflareEndpoint: { value: "", source: "default" },
        cloudflareMtlsEnabled: { value: false, source: "default" },
        cloudflareAccessServiceAuthEnabled: {
          value: false,
          source: "default",
        },
        cloudflareAccessOAuthEnabled: {
          value: false,
          source: "default",
        },
        instancePrivateKey: {
          configured: false,
          source: "unset",
          writable: true,
        },
        noiseStaticPrivateKey: {
          configured: false,
          source: "unset",
          writable: true,
        },
        cloudflareClientCertificate: {
          configured: false,
          source: "unset",
          writable: true,
        },
        cloudflareClientPrivateKey: {
          configured: false,
          source: "unset",
          writable: true,
        },
        cloudflareAccessClientId: {
          configured: false,
          source: "unset",
          writable: true,
        },
        cloudflareAccessClientSecret: {
          configured: false,
          source: "unset",
          writable: true,
        },
      },
      messaging: {
        enabled: { value: true, source: "default" },
        allowFullAccessEscalation: { value: true, source: "default" },
        allowFullAccessThreadResume: { value: true, source: "default" },
        fullAccessWarning: { value: "dismissable", source: "default" },
        inputDebounceMs: { value: 500, source: "default" },
        toolUpdateMode: { value: "show_some", source: "default" },
        managerToolUpdateMode: { value: "show_none", source: "default" },
        showStreamingOption: { value: false, source: "default" },
        telegram: {
          enabled: { value: false, source: "default" },
          responseMode: { value: "every_message", source: "default" },
          streamingResponses: { value: false, source: "default" },
          botToken: { configured: false, source: "unset", writable: true },
          authorizedUserIds: { value: [], source: "default" },
          authorizedSupergroups: { value: [], source: "default" },
        },
        discord: {
          enabled: { value: false, source: "default" },
          responseMode: { value: "every_message", source: "default" },
          responseModeOverrides: { value: [], source: "default" },
          streamingResponses: { value: false, source: "default" },
          botToken: { configured: false, source: "unset", writable: true },
          applicationId: { value: "", source: "default" },
          authorizedUserIds: { value: [], source: "default" },
          authorizedGuilds: { value: [], source: "default" },
        },
        mattermost: {
          enabled: { value: false, source: "default" },
          streamingResponses: { value: false, source: "default" },
          botToken: { configured: false, source: "unset", writable: true },
          hmacSecret: { configured: false, source: "unset", writable: true },
          serverUrl: { value: "", source: "default" },
          callbackBaseUrl: { value: "", source: "default" },
          slashCommandPrefix: { value: "pwragent_", source: "default" },
          registerSlashCommands: { value: false, source: "default" },
          authorizedUserIds: { value: [], source: "default" },
          authorizedTeams: { value: [], source: "default" },
          authorizedConversations: { value: [], source: "default" },
        },
        slack: {
          enabled: { value: false, source: "default" },
          liveWorkingCards: { value: false, source: "default" },
          responseMode: { value: "mention_only", source: "default" },
          streamingResponses: { value: false, source: "default" },
          botToken: { configured: false, source: "unset", writable: true },
          appToken: { configured: false, source: "unset", writable: true },
          signingSecret: { configured: false, source: "unset", writable: true },
          appName: { value: "PwrAgent - fixture-user", source: "default" },
          workspaceUrl: { value: "", source: "default" },
          inboundMode: { value: "socket", source: "default" },
          teamAuthorizationMode: { value: "approved_only", source: "default" },
          channelAuthorizationMode: { value: "approved_only", source: "default" },
          dmAccessMode: { value: "authorized_users", source: "default" },
          groupDmAccessMode: { value: "none", source: "default" },
          channelUserAccessMode: { value: "authorized_users", source: "default" },
          slashCommandPrefix: { value: "pwragent_", source: "default" },
          registerSlashCommands: { value: false, source: "default" },
          authorizedUserIds: { value: [], source: "default" },
          authorizedWorkspaces: { value: [], source: "default" },
          authorizedChannels: { value: [], source: "default" },
        },
        feishu: {
          enabled: { value: false, source: "default" },
          streamingResponses: { value: false, source: "default" },
          appId: { configured: false, source: "unset", writable: true },
          appSecret: { configured: false, source: "unset", writable: true },
          encryptKey: { configured: false, source: "unset", writable: true },
          verificationToken: { configured: false, source: "unset", writable: true },
          inboundMode: { value: "persistent", source: "default" },
          tenantRegion: { value: "feishu", source: "default" },
          tenantUrl: { value: "https://open.feishu.cn", source: "default" },
          callbackBaseUrl: { value: "http://127.0.0.1:47823", source: "default" },
          slashCommandPrefix: { value: "pwragent_", source: "default" },
          registerSlashCommands: { value: false, source: "default" },
          authorizedUserIds: { value: [], source: "default" },
          authorizedChats: { value: [], source: "default" },
          authorizedTenants: { value: [], source: "default" },
        },
        line: {
          enabled: { value: false, source: "default" },
          streamingResponses: { value: false, source: "default" },
          channelAccessToken: { configured: false, source: "unset", writable: true },
          channelSecret: { configured: false, source: "unset", writable: true },
          webhookUrl: { value: "", source: "default" },
          callbackBaseUrl: { value: "", source: "default" },
          botUserId: { value: "", source: "default" },
          authorizedUserIds: { value: [], source: "default" },
          authorizedGroups: { value: [], source: "default" },
          authorizedRooms: { value: [], source: "default" },
        },
        attachments: {
          imageProfile: { value: "medium", source: "default" },
          pdfProfile: { value: "high", source: "default" },
          maxAttachmentBytes: { value: 10485760, source: "default" },
          maxAttachmentCount: { value: 4, source: "default" },
        },
      },
      models: {
        codex: {
          path: { value: "", source: "default" },
          profile: { value: "", source: "default" },
          discovery: {
            selectedCommand: undefined,
            candidates: [],
          },
          profiles: {
            profileRoot: "/home/example/.codex/profiles",
            effectiveCodexHome: "/home/example/.codex",
            profiles: [],
          },
        },
      },
      acpAgents: {
        antigravity: { cliPath: { value: "", source: "default" }, enabled: true },
        gemini: { cliPath: { value: "", source: "default" }, enabled: true },
        grok: { cliPath: { value: "", source: "default" }, enabled: true },
        kimi: { cliPath: { value: "", source: "default" }, enabled: true },
        opencode: { cliPath: { value: "", source: "default" }, enabled: true },
        qwen: { cliPath: { value: "", source: "default" }, enabled: true },
      },
      git: {
        backgroundPrPolling: { value: true, source: "default" },
        prAutoDispatchAllowed: { value: true, source: "default" },
        defaultPrAutoDispatchEnabled: { value: true, source: "default" },
        prAutoDispatchBudgetCapacity: { value: 30, source: "default" },
        prAutoDispatchBudgetRefillPerMinute: {
          value: 1,
          source: "default",
        },
        pausePrAutoDispatchWhenBudgetEmpty: {
          value: true,
          source: "default",
        },
        defaultMergeMethod: { value: "squash", source: "default" },
        agentTools: {
          enabled: { value: true, source: "default" },
          access: {
            read: { value: "allow", source: "default" },
            pull_requests: { value: "auto", source: "default" },
            comments: { value: "auto", source: "default" },
            issues: { value: "auto", source: "default" },
            ci: { value: "auto", source: "default" },
            stacks: { value: "auto", source: "default" },
            stack_publish: { value: "ask", source: "default" },
            approve_merge: { value: "ask", source: "default" },
          },
        },
      },
      applications: {
        editors: [],
        terminals: [],
        preferredEditorId: { value: "", source: "default" },
        preferredTerminalId: { value: "", source: "default" },
        gh: {
          enabled: { value: false, source: "default" },
          path: { value: "", source: "default" },
          discovery: { candidates: [] },
        },
        git: {
          path: { value: "", source: "default" },
          discovery: { candidates: [] },
        },
      },
      worktrees: {
        storage: { value: "user-home", source: "default" },
        effectivePath: "/home/example/.pwragent/worktrees",
      },
    } satisfies DesktopSettingsSnapshot;

    Object.defineProperty(window, "pwragent", {
      configurable: true,
      value: ownerApi({
        readSettings: async () => ({ snapshot }),
        listBackends,
        getNavigationSnapshot,
      }),
    });

    await renderApp();

    expect(await screen.findByText("Settings config did not load")).toBeInTheDocument();
    expect(screen.getByText(/line 3: expected a key/)).toBeInTheDocument();
    expect(screen.getByRole("complementary", { name: "Threads" })).toBeInTheDocument();
  });

  it("starts loading navigation without waiting for settings discovery", async () => {
    const settings = createDeferred<{ snapshot: DesktopSettingsSnapshot }>();
    const backends = createDeferred<{
      fetchedAt: number;
      backends: [];
    }>();
    const getNavigationSnapshot = vi.fn(async () => ({
      backend: "all" as const,
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: [],
      threads: [],
      directories: [],
      launchpadDefaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
      providerRefresh: {
        state: "checking" as const,
      },
    }));

    Object.defineProperty(window, "pwragent", {
      configurable: true,
      value: ownerApi({
        readConfigBootstrap: vi.fn(async () => ({
          snapshot: {
            version: 1,
            configRevision: "fixture",
            appearance: {
              theme: "system" as const,
              darkTheme: "tangerine-dark" as const,
              lightTheme: "tangerine-light" as const,
              density: "mission-control" as const,
              sidebarTextSize: "md" as const,
              transcriptTextSize: "md" as const,
              calmMotion: false,
            },
            onboarding: {
              completed: true,
              completedSource: "migrated" as const,
            },
          },
        })),
        readSettings: () => settings.promise,
        listBackends: vi.fn(() => backends.promise),
        getNavigationSnapshot,
        onAgentEvent: () => () => undefined,
      }),
    });

    await renderApp();

    await waitFor(() => {
      expect(getNavigationSnapshot).toHaveBeenCalledTimes(1);
    });
    expect(screen.getByRole("complementary", { name: "Threads" })).toBeInTheDocument();
    expect(await screen.findByText("Checking providers…")).toBeInTheDocument();

    // Navigation stays usable before and after adopting a snapshot without models.
    await act(async () => {
      settings.resolve({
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
          onboarding: {
            completed: { value: true, source: "default" },
          },
          imageUploads: {
            pastedImageMaxPatches: { value: 1536, source: "default" },
          },
          experimental: {
            fullAccessRiskWarningDismissed: {
              value: false,
              source: "default",
            },
          },
        } as DesktopSettingsSnapshot,
      });
    });

    expect(screen.getByRole("complementary", { name: "Threads" })).toBeInTheDocument();
    expect(getNavigationSnapshot).toHaveBeenCalledTimes(1);
  });

  it("keeps layout choices made while the startup settings snapshot is being adopted", async () => {
    // The bootstrap projection opens navigation before the live settings
    // read answers, so the rail is clickable first. A click that lands after
    // the read resolves but before App adopts the stored layout prefs must
    // win: the stored tab is only the starting point, never a later reset.
    const settings = createDeferred<{ snapshot: DesktopSettingsSnapshot }>();
    const thread = {
      id: "rail-tab-thread",
      title: "Rail tab thread",
      titleSource: "explicit" as const,
      source: "codex" as const,
      executionMode: "default" as const,
      linkedDirectories: [],
      inbox: { inInbox: true },
      updatedAt: 2_000,
    };
    const writeSettingsConfig = vi.fn(
      async () => await new Promise<never>(() => {}),
    );
    const listBackends = vi.fn<NonNullable<DesktopApi["listBackends"]>>(
      async () => ({ fetchedAt: Date.now(), backends: [] }),
    );

    Object.defineProperty(window, "pwragent", {
      configurable: true,
      value: ownerApi({
        readConfigBootstrap: vi.fn(async () => ({
          snapshot: {
            version: 1,
            configRevision: "fixture",
            appearance: {
              theme: "system" as const,
              darkTheme: "tangerine-dark" as const,
              lightTheme: "tangerine-light" as const,
              density: "mission-control" as const,
              sidebarTextSize: "md" as const,
              transcriptTextSize: "md" as const,
              calmMotion: false,
            },
            onboarding: {
              completed: true,
              completedSource: "migrated" as const,
            },
          },
        })),
        readSettings: () => settings.promise,
        writeSettingsConfig,
        listBackends,
        getNavigationSnapshot: async (): Promise<NavigationSnapshot> => ({
          backend: "all",
          fetchedAt: Date.now(),
          unchanged: false,
          inboxThreadKeys: ["codex:rail-tab-thread"],
          threads: [{ ...thread }],
          directories: [],
          launchpadDefaults: { backend: "codex", executionMode: "default" },
        }),
        readThread: async () => ({
          backend: "codex",
          fetchedAt: Date.now(),
          threadId: thread.id,
          replay: {
            entries: [],
            messages: [],
            pagination: { supportsPagination: false, hasPreviousPage: false },
          },
        }),
        onAgentEvent: () => () => undefined,
      }),
    });

    await renderApp();

    await screen.findByRole("heading", { level: 2, name: "Rail tab thread" });
    const context = screen.getByRole("complementary", { name: "Thread context" });

    await act(async () => {
      settings.resolve({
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
          onboarding: {
            completed: { value: true, source: "default" },
          },
          imageUploads: {
            pastedImageMaxPatches: { value: 1536, source: "default" },
          },
          experimental: {
            fullAccessRiskWarningDismissed: {
              value: false,
              source: "default",
            },
          },
          ui: {
            sidebarHidden: { value: false, source: "default" },
            contextRailPinned: { value: true, source: "default" },
            projectIndexHidden: { value: false, source: "default" },
            projectIndexWidth: { value: null, source: "default" },
            activeContextTab: { value: "info", source: "default" },
            editedFilesDock: { value: "above", source: "default" },
            actionRunsDock: { value: "above", source: "default" },
            launchpadConnectionsDock: { value: "launchpad", source: "default" },
            threadPortsDock: { value: "header", source: "default" },
          },
        } as DesktopSettingsSnapshot,
      });
      // Let the read land in state; React has not rendered it yet.
      await probe("timer", () => new Promise((resolve) => setTimeout(resolve, 0)));
      fireEvent.click(within(context).getByRole("tab", { name: "Changes" }));
      fireEvent.click(screen.getAllByRole("button", { name: "Hide sidebar" })[0]!);
    });
    await flushReactUpdates();

    expect(writeSettingsConfig).toHaveBeenCalledWith({
      // Details › Changes is stored as the Edits tab it replaced.
      patch: { ui: { activeContextTab: "edits" } },
    });
    expect(writeSettingsConfig).toHaveBeenCalledWith({
      patch: { ui: { sidebarHidden: true } },
    });
    expect(screen.queryByRole("button", { name: "Hide sidebar" })).not.toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "Show sidebar" }).length).toBeGreaterThan(0);
    expect(
      within(context).getByRole("tab", { name: "Changes" }),
    ).toHaveAttribute("aria-selected", "true");
    expect(within(context).getByRole("tab", { name: "Details" })).toHaveAttribute("aria-selected", "true");

    const focus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    try {
      const quotaRequests = () => listBackends.mock.calls.filter(([request]) => request?.refreshAntigravityQuota);
      expect(quotaRequests()).toHaveLength(0);
      await act(async () => { fireEvent.click(within(context).getByRole("tab", { name: "AI provider info" })); });
      expect(quotaRequests()).toHaveLength(1);
      await clickButton("Hide context rail");
      expect(quotaRequests()).toHaveLength(1);
      await clickButton("Show context rail");
      expect(quotaRequests()).toHaveLength(2);
      await act(async () => {
        fireEvent.keyDown(window, { metaKey: true, altKey: true, code: "KeyB", key: "b" });
      });
      expect(quotaRequests()).toHaveLength(2);
      await act(async () => {
        fireEvent.keyDown(window, { metaKey: true, altKey: true, code: "KeyB", key: "b" });
      });
      expect(quotaRequests()).toHaveLength(3);
    } finally {
      focus.mockRestore();
      visibility.mockRestore();
    }
  });

  it("renders the live thread shell with transcript history", async () => {
    const copyText = vi.fn(async () => undefined);
    const scrollIntoView = vi.fn();
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
      configurable: true,
      value: scrollIntoView,
    });
    const listSkills = vi.fn(async () => ({
      backend: "codex" as const,
      fetchedAt: Date.now(),
      data: [
        {
          cwd: "/Users/fixture-user/.codex/worktrees/0f38/PwrAgent",
          skills: [
            {
              name: "frontend-design",
              description: "Design and verify renderer UI work.",
              path: "/Users/fixture-user/.codex/skills/frontend-design/SKILL.md",
              enabled: true
            }
          ]
        }
      ]
    }));
    const startTurn = vi.fn<
      (request: StartTurnRequest) => Promise<StartTurnResponse>
    >(async () => ({
      backend: "codex" as const,
      threadId: "thread-1",
      turnId: "turn-1"
    }));
    const interruptTurn = vi.fn(async () => ({
      backend: "codex" as const,
      threadId: "thread-1",
      turnId: "turn-1",
    }));
    let readThreadCalls = 0;
    let resolveRefreshRead:
      | ((value: {
          backend: "codex";
          fetchedAt: number;
          threadId: string;
          replay: {
            entries: Array<Record<string, unknown>>;
            messages: Array<Record<string, unknown>>;
            lastUserMessage?: string;
            lastAssistantMessage?: string;
            pagination: {
              supportsPagination: boolean;
              hasPreviousPage: boolean;
            };
          };
        }) => void)
      | undefined;

    const transcriptResponse = {
      backend: "codex" as const,
      fetchedAt: Date.now(),
      threadId: "thread-1",
      replay: {
        entries: [
          {
            type: "message",
            id: "message-1",
            role: "user",
            text: "Open the desktop plan and build the Codex client."
          },
          {
            type: "plan",
            id: "plan-1",
            explanation: "Track the desktop transcript work in three steps.",
            steps: [
              { step: "Normalize replay", status: "pending" },
              { step: "Render plan card", status: "pending" },
              { step: "Verify with tests", status: "pending" }
            ]
          },
          {
            type: "activity",
            id: "activity-1",
            summary: "Explored 2 files, ran 1 command",
            details: [
              {
                id: "detail-1",
                kind: "read",
                label: "Read TranscriptList.tsx"
              },
              {
                id: "detail-2",
                kind: "read",
                label: "Read ThreadView.tsx"
              },
              {
                id: "detail-3",
                kind: "command",
                label: "pwd && rg --files"
              }
            ]
          },
          {
            type: "message",
            id: "message-2",
            role: "assistant",
            text: "The Codex client is wired and the thread browser is live."
          }
        ],
        messages: [
          {
            id: "message-1",
            role: "user",
            text: "Open the desktop plan and build the Codex client."
          },
          {
            id: "message-2",
            role: "assistant",
            text: "The Codex client is wired and the thread browser is live."
          }
        ],
        lastUserMessage: "Open the desktop plan and build the Codex client.",
        lastAssistantMessage:
          "The Codex client is wired and the thread browser is live.",
        pagination: {
          supportsPagination: false,
          hasPreviousPage: false
        }
      }
    };

    Object.defineProperty(window, "pwragent", {
      configurable: true,
      value: ownerApi({
        copyText,
        getRuntimeIdentity: async () => ({
          branch: "codex/fix-thread-naming-ephemeral",
          cwd: "/Users/fixture-user/pwrdrvr/PwrAgent/.worktrees/pwragent-fix-thread-naming-moioth2352",
        }),
        ping: () => "pong",
        listSkills,
        listBackends: async () => ({
          fetchedAt: Date.now(),
          backends: [
            {
              kind: "codex",
              label: "Codex app server",
              available: true,
              methods: ["thread/list", "thread/read", "skills/list", "turn/start"],
              capabilities: {
                listThreads: true,
                createThread: false,
                resumeThread: true,
                renameThread: false,
                readThread: true,
                startTurn: true,
                interruptTurn: false,
                steerTurn: false,
                transcriptPagination: true,
                toolUse: false,
                approvalRequests: false,
                multiDirectoryThreads: true
              },
              executionModes: [
                {
                  mode: "default",
                  label: "Default Access",
                  available: true,
                  isDefault: true,
                },
                {
                  mode: "full-access",
                  label: "Full Access",
                  available: true,
                },
              ],
            },
            {
              kind: "acp:grok",
              label: "Grok",
              available: true,
              methods: ["thread/list", "thread/read"],
              capabilities: {
                listThreads: true,
                createThread: true,
                resumeThread: true,
                renameThread: false,
                readThread: true,
                startTurn: true,
                interruptTurn: true,
                steerTurn: true,
                transcriptPagination: false,
                toolUse: false,
                approvalRequests: false,
                multiDirectoryThreads: false
              },
              executionModes: [
                {
                  mode: "default",
                  label: "Default Access",
                  available: true,
                  isDefault: true,
                },
              ],
            }
          ]
        }),
        getNavigationSnapshot: async () => ({
          backend: "all",
          fetchedAt: Date.now(),
          unchanged: false,
          inboxThreadKeys: ["codex:thread-1"],
          directories: [],
          threads: [
            {
              id: "thread-1",
              title: "Build Codex client",
              titleSource: "explicit",
              summary: "Wire the app-server transport and list threads",
              source: "codex",
              executionMode: "default",
              gitBranch: "codex/build-codex-client",
              linkedDirectories: [
                {
                  id: "/Users/fixture-user/pwrdrvr/PwrAgent",
                  label: "PwrAgent",
                  path: "/Users/fixture-user/pwrdrvr/PwrAgent",
                  worktreePath: "/Users/fixture-user/.codex/worktrees/0f38/PwrAgent",
                  kind: "worktree"
                }
              ],
              inbox: {
                inInbox: true,
                reason: "new-thread"
              },
              updatedAt: Date.now()
            }
          ]
        }),
        markThreadSeen: async () => ({
          backend: "codex",
          threadId: "thread-1",
          seenAt: Date.now()
        }),
        onWindowFocus: () => () => undefined,
        readThread: async () => {
          readThreadCalls += 1;
          if (readThreadCalls === 1) {
            return transcriptResponse;
          }

          return await new Promise((resolve) => {
            resolveRefreshRead = resolve;
          });
        },
        platform: "darwin",
        startTurn,
        interruptTurn,
        onAgentEvent: () => () => undefined,
        versions: {
          electron: "41.2.1"
        }
      })
    });

    await renderApp();

    expect(screen.getByRole("complementary", { name: "Threads" })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { level: 1, name: "Threads" })).not.toBeInTheDocument();
    expect(screen.queryByRole("tab", { name: "inbox" })).not.toBeInTheDocument();
    expect(
      screen.getByRole("tab", { name: "Created" })
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "New thread" })).toBeInTheDocument();
    expect(
      await screen.findByRole(
        "heading",
        {
          level: 2,
          name: "Build Codex client"
        },
        { timeout: 5_000 },
      )
    ).toBeInTheDocument();
    fireEvent.click(
      screen.getByRole("button", {
        name: /^Show selected thread in thread list: /,
      }),
    );
    expect(scrollIntoView).toHaveBeenCalledWith({
      behavior: "smooth",
      block: "center",
      inline: "nearest",
    });
    expect(screen.getAllByText("PwrAgent").length).toBeGreaterThan(0);
    expect(await screen.findByText(".worktrees/pwragent-fix-t...ng-moioth2352")).toBeInTheDocument();
    expect(screen.getByText("codex/fix-thread-naming-ephemeral")).toBeInTheDocument();
    expect(screen.getAllByText("codex/build-codex-client").length).toBeGreaterThan(0);
    expect(screen.queryByRole("heading", { level: 3, name: "Transcript" })).not.toBeInTheDocument();
    const transcript = screen.getByRole("region", { name: "Transcript" });
    await waitFor(() => {
      expect(transcript).toHaveTextContent("Open the desktop plan and build the Codex client.");
    });
    expect(transcript).toHaveTextContent(
      "The Codex client is wired and the thread browser is live."
    );
    expect(screen.getByText("0 out of 3 tasks completed")).toBeInTheDocument();
    expect(screen.getByText("Render plan card")).toBeInTheDocument();
    expect(screen.getByText("Explored 2 files, ran 1 command")).toBeInTheDocument();
    const context = screen.getByLabelText("Thread context");
    // Details opens on Thread, whose Folders & git took in Linked projects.
    expect(
      await screen.findByRole("heading", { level: 3, name: "Folders & git" })
    ).toBeInTheDocument();
    expect(
      within(context).getByText("/Users/fixture-user/.codex/worktrees/0f38/PwrAgent")
    ).toBeVisible();
    fireEvent.click(
      within(context).getByRole("button", { name: "Folder actions for PwrAgent" })
    );
    fireEvent.click(screen.getByRole("menuitem", { name: /^Copy path/ }));
    expect(copyText).toHaveBeenNthCalledWith(1, "/Users/fixture-user/.codex/worktrees/0f38/PwrAgent");
    expect(screen.getAllByText("Codex app server").length).toBeGreaterThan(0);
    fireEvent.click(within(context).getByRole("button", { name: "Execution context" }));
    expect(within(screen.getByRole("menu", { name: "Execution context" })).getByText("darwin")).toBeInTheDocument();
    fireEvent.keyDown(screen.getByRole("menu", { name: "Execution context" }), { key: "Escape" });
    // Provider availability now lives under its own context-rail tab.
    fireEvent.click(within(context).getByRole("tab", { name: "AI provider info" }));
    expect(screen.getByText("Grok")).toBeInTheDocument();
    expect(screen.getByLabelText("Reply")).toBeEnabled();
    expect(
      screen.queryByText("This thread's backend is unavailable right now. You can keep drafting, but send is unavailable.")
    ).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Send" })).toBeDisabled();

    const reply = screen.getByLabelText("Reply");
    pasteComposerText(reply, "$frontend-design what can this skill do");
    fireEvent.click(reply);

    await clickButton("Send");

    await waitFor(() => {
      expect(startTurn).toHaveBeenCalledTimes(1);
    });
    expect(startTurn.mock.calls[0]?.[0]).toMatchObject({
      backend: "codex",
      threadId: "thread-1",
      input: [
        {
          type: "text",
          text: expect.stringContaining("what can this skill do")
        }
      ]
    });
    expect(
      screen.getByText("The Codex client is wired and the thread browser is live.")
    ).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("Thinking");
    expect(screen.getByRole("status").querySelector(".thinking-scanner")).not.toBeNull();
    expect(screen.getByRole("button", { name: "Stop" })).toBeInTheDocument();
    expect(
      screen.queryByText("Thinking", {
        selector: ".composer__meta"
      })
    ).not.toBeInTheDocument();
    expect(screen.queryByText("3 messages")).not.toBeInTheDocument();

    await clickButton("Stop");

    await waitFor(() => {
      expect(interruptTurn).toHaveBeenCalledWith({
        backend: "codex",
        threadId: "thread-1",
        turnId: "turn-1",
      });
    });

    resolveRefreshRead?.(transcriptResponse);
  }, 15_000);

  it("loads launchpad skill autocomplete from the project directory", async () => {
    const listSkills = vi.fn(async () => ({
      backend: "codex" as const,
      fetchedAt: Date.now(),
      data: [
        {
          cwd: "/Users/fixture-user/pwrdrvr/PwrAgent",
          skills: [
            {
              name: "frontend-design",
              description: "Design and verify renderer UI work.",
              path: "/Users/fixture-user/.codex/skills/frontend-design/SKILL.md",
              enabled: true,
              scope: "user",
            },
            {
              name: "desktop-e2e-fixture-seeding",
              description: "Replay-backed desktop E2E fixtures.",
              path: "/Users/fixture-user/pwrdrvr/PwrAgent/.agents/skills/desktop-e2e-fixture-seeding/SKILL.md",
              enabled: true,
              scope: "local",
            },
          ],
        },
      ],
    }));

    Object.defineProperty(window, "pwragent", {
      configurable: true,
      value: ownerApi({
        ping: () => "pong",
        listSkills,
        listBackends: async () => ({
          fetchedAt: Date.now(),
          backends: [
            {
              kind: "codex",
              label: "Codex app server",
              available: true,
              methods: ["thread/list", "thread/read", "skills/list", "thread/start", "turn/start"],
              capabilities: {
                listThreads: true,
                createThread: true,
                resumeThread: true,
                renameThread: false,
                readThread: true,
                startTurn: true,
                interruptTurn: true,
                steerTurn: false,
                transcriptPagination: true,
                toolUse: false,
                approvalRequests: false,
                multiDirectoryThreads: true,
              },
              executionModes: [
                {
                  mode: "default",
                  label: "Default Access",
                  available: true,
                  isDefault: true,
                },
                {
                  mode: "full-access",
                  label: "Full Access",
                  available: true,
                },
              ],
            },
          ],
        }),
        getNavigationSnapshot: async () => ({
          backend: "all" as const,
          fetchedAt: Date.now(),
          unchanged: false,
          inboxThreadKeys: [],
          threads: [],
          directories: [
            {
              key: "directory:/Users/fixture-user/pwrdrvr/PwrAgent",
              kind: "directory" as const,
              label: "PwrAgent",
              path: "/Users/fixture-user/pwrdrvr/PwrAgent",
              threadKeys: [],
              needsAttentionCount: 0,
              gitStatus: {
                currentBranch: "main",
                branches: ["main", "release"],
                syncState: "in-sync" as const,
              },
              launchpad: {
                directoryKey: "directory:/Users/fixture-user/pwrdrvr/PwrAgent",
                directoryKind: "directory" as const,
                directoryLabel: "PwrAgent",
                directoryPath: "/Users/fixture-user/pwrdrvr/PwrAgent",
                backend: "codex" as const,
                executionMode: "default" as const,
                prompt: "",
                workMode: "local" as const,
                branchName: "main",
                createdAt: 1,
                updatedAt: 1,
              },
            },
          ],
          launchpadDefaults: {
            backend: "codex" as const,
            executionMode: "default" as const,
          },
        }),
        onAgentEvent: () => () => undefined,
        onWindowFocus: () => () => undefined,
        updateDirectoryLaunchpad: async ({
          directoryKey,
          patch,
        }: {
          directoryKey: string;
          patch: Record<string, unknown>;
        }) => ({
          directoryKey,
          launchpad: {
            directoryKey,
            directoryKind: "directory" as const,
            directoryLabel: "PwrAgent",
            directoryPath: "/Users/fixture-user/pwrdrvr/PwrAgent",
            backend: "codex" as const,
            executionMode: "default" as const,
            prompt: typeof patch.prompt === "string" ? patch.prompt : "",
            workMode: "local" as const,
            branchName: "main",
            createdAt: 1,
            updatedAt: 2,
          },
          defaults: {
            backend: "codex" as const,
            executionMode: "default" as const,
          },
        }),
        versions: {
          electron: "41.2.1",
        },
      }),
    });

    await renderApp();

    await screen.findByRole(
      "heading",
      {
        level: 2,
        name: "New thread",
      },
      { timeout: 5_000 },
    );

    pasteComposerText(screen.getByRole("textbox", { name: "New thread" }), "$front");

    await waitFor(() => {
      expect(listSkills).toHaveBeenCalledWith({
        backend: "codex",
        cwd: "/Users/fixture-user/pwrdrvr/PwrAgent",
        cwds: ["/Users/fixture-user/pwrdrvr/PwrAgent"],
      });
    });

    expect(
      await screen.findByRole("option", { name: /\$frontend-design/i }, { timeout: 5_000 })
    ).toBeInTheDocument();
  }, 10_000);

  it("creates and sends on a new Grok thread", async () => {
    const agentEventListeners = new Set<(event: AgentEvent) => void>();
    let resolveMaterializeLaunchpad: (() => void) | undefined;
    const materializeDirectoryLaunchpad = vi.fn(
      () =>
        new Promise<{
          backend: "acp:grok";
          threadId: string;
          turnId: string;
          executionMode: "default";
          workMode: "local";
        }>((resolve) => {
          resolveMaterializeLaunchpad = () => {
            resolve({
              backend: "acp:grok" as const,
              threadId: "thread-2",
              turnId: "turn-1",
              executionMode: "default" as const,
              workMode: "local" as const,
            });
          };
        })
    );
    const startTurn = vi.fn(
      async ({
        backend,
        threadId
      }: {
        backend: AppServerBackendKind;
        threadId: string;
      }) => ({
        backend,
        threadId,
        turnId: "turn-1"
      })
    );
    let launchpadState = {
      directoryKey: "workspace:new-thread",
      directoryKind: "workspace" as const,
      directoryLabel: "Workspaces",
      backend: "acp:grok" as const,
      executionMode: "default" as const,
      prompt: "",
      workMode: "local" as const,
      createdAt: 1,
      updatedAt: 1,
    };
    let navigationCallCount = 0;

    Object.defineProperty(window, "pwragent", {
      configurable: true,
      value: ownerApi({
        ping: () => "pong",
        listSkills: async () => ({
          backend: "codex",
          fetchedAt: Date.now(),
          data: []
        }),
        listBackends: async () => ({
          fetchedAt: Date.now(),
          backends: [
            {
              kind: "codex",
              label: "Codex app server",
              available: true,
              methods: ["thread/list", "thread/read"],
              capabilities: {
                listThreads: true,
                createThread: false,
                resumeThread: true,
                renameThread: false,
                readThread: true,
                startTurn: false,
                interruptTurn: false,
                steerTurn: false,
                transcriptPagination: true,
                toolUse: false,
                approvalRequests: false,
                multiDirectoryThreads: true
              },
              executionModes: [
                {
                  mode: "default",
                  label: "Default Access",
                  available: true,
                  isDefault: true,
                },
                {
                  mode: "full-access",
                  label: "Full Access",
                  available: true,
                },
              ],
            },
            {
              kind: "acp:grok",
              label: "Grok",
              available: true,
              methods: ["thread/list", "thread/read", "thread/start", "turn/start"],
              capabilities: {
                listThreads: true,
                createThread: true,
                resumeThread: true,
                renameThread: false,
                readThread: true,
                startTurn: true,
                interruptTurn: true,
                steerTurn: true,
                transcriptPagination: false,
                toolUse: false,
                approvalRequests: false,
                multiDirectoryThreads: false
              },
              executionModes: [
                {
                  mode: "default",
                  label: "Default Access",
                  available: true,
                  isDefault: true,
                },
              ],
            }
          ]
        }),
        getNavigationSnapshot: async () => {
          navigationCallCount += 1;

          if (navigationCallCount < 2) {
            return {
              backend: "all",
              fetchedAt: Date.now(),
              unchanged: false,
              inboxThreadKeys: ["codex:thread-1"],
              directories: [],
              launchpadDefaults: {
                backend: "acp:grok",
                executionMode: "default",
              },
              threads: [
                {
                  id: "thread-1",
                  title: "Build Codex client",
                  titleSource: "explicit",
                  summary: "Wire the app-server transport and list threads",
                  source: "codex",
                  executionMode: "default",
                  gitBranch: "codex/build-codex-client",
                  linkedDirectories: [],
                  inbox: {
                    inInbox: true,
                    reason: "new-thread"
                  },
                  updatedAt: Date.now()
                }
              ]
            };
          }

          return {
            backend: "all",
            fetchedAt: Date.now(),
            unchanged: false,
            inboxThreadKeys: ["acp:grok:thread-2"],
            directories: [],
            launchpadDefaults: {
              backend: "acp:grok",
              executionMode: "default",
            },
            threads: [
              {
                id: "thread-2",
                title: "Investigate Grok thread",
                titleSource: "explicit",
                summary: "Start a new thread on Grok",
                source: "acp:grok",
                executionMode: "default",
                linkedDirectories: [],
                inbox: {
                  inInbox: true,
                  reason: "new-thread"
                },
                updatedAt: Date.now()
              },
              {
                id: "thread-1",
                title: "Build Codex client",
                titleSource: "explicit",
                summary: "Wire the app-server transport and list threads",
                source: "codex",
                executionMode: "default",
                linkedDirectories: [],
                inbox: {
                  inInbox: false
                },
                updatedAt: Date.now() - 1000
              }
            ]
          };
        },
        markThreadSeen: async ({
          backend,
          threadId
        }: {
          backend: AppServerBackendKind;
          threadId: string;
        }) => ({
          backend,
          threadId,
          seenAt: Date.now()
        }),
        onAgentEvent: (listener: (event: AgentEvent) => void) => {
          agentEventListeners.add(listener);
          return () => agentEventListeners.delete(listener);
        },
        onWindowFocus: () => () => undefined,
        readThread: async ({
          backend,
          threadId
        }: {
          backend: AppServerBackendKind;
          threadId: string;
        }) => {
          const userText =
            backend === "acp:grok"
              ? "Start a Grok-backed thread from the sidebar."
              : "Open the desktop plan and build the Codex client.";
          const assistantText =
            backend === "acp:grok"
              ? "The Grok thread is live and selected."
              : "The Codex client is wired and the thread browser is live.";

          return {
            backend,
            fetchedAt: Date.now(),
            threadId,
            replay: {
              entries: [
                {
                  type: "message",
                  id: "message-1",
                  role: "user",
                  text: userText
                },
                {
                  type: "activity",
                  id: "activity-1",
                  summary: "Explored 2 files, ran 1 command",
                  details: []
                },
                {
                  type: "message",
                  id: "message-2",
                  role: "assistant",
                  text: assistantText
                }
              ],
              messages: [
                {
                  id: "message-1",
                  role: "user",
                  text: userText
                },
                {
                  id: "message-2",
                  role: "assistant",
                  text: assistantText
                }
              ],
              pagination: {
                supportsPagination: false,
                hasPreviousPage: false
              }
            }
          };
        },
        ensureDirectoryLaunchpad: async () => ({
          launchpad: launchpadState,
          defaults: {
            backend: "acp:grok" as const,
            executionMode: "default" as const,
          },
        }),
        updateDirectoryLaunchpad: async ({
          directoryKey,
          patch,
        }: {
          directoryKey: string;
          patch: Record<string, unknown>;
        }) => {
          launchpadState = {
            ...launchpadState,
            ...patch,
            directoryKey,
            updatedAt: launchpadState.updatedAt + 1,
          };

          return {
            launchpad: launchpadState,
            defaults: {
              backend: "acp:grok" as const,
              executionMode: "default" as const,
            },
          };
        },
        materializeDirectoryLaunchpad,
        // The owner's startup status: the first read checks support, later
        // reads report the steps so far.
        manageLaunchpadCreation: vi.fn()
          .mockResolvedValueOnce({})
          .mockImplementation(async ({ operationId }: { operationId: string }) => ({
            operation: {
              operationId, directoryKey: "workspace:new-thread", submittedAt: 1, startedAt: 1, updatedAt: 2,
              phase: "creating", cancellable: true,
              stages: [{ id: "provider", startedAt: Date.now() }],
            },
          })),
        startTurn,
        platform: "darwin",
        versions: {
          electron: "41.2.1"
        }
      })
    });

    await renderApp();

    await screen.findByRole("heading", {
      level: 2,
      name: "Build Codex client"
    });

    fireEvent.click(screen.getByRole("button", { name: "New thread" }));
    const newThreadComposer = await screen.findByRole("textbox", { name: "New thread" });
    await act(async () => {
      pasteComposerText(newThreadComposer, "Start a Grok-backed thread from the sidebar.");
    });
    await waitFor(() => {
      expect(getComposerValueHost(newThreadComposer)).toHaveAttribute(
        "data-value",
        "Start a Grok-backed thread from the sidebar.",
      );
    });
    const startThreadButton = screen.getByRole("button", { name: "Start thread" });
    await waitFor(() => {
      expect(startThreadButton).toBeEnabled();
    }, { timeout: 5000 });
    fireEvent.click(startThreadButton);

    expect(
      await screen.findByRole("region", { name: "Preparing transcript" })
    ).toBeInTheDocument();
    // The owner still holds the materialization response. A visible prompt
    // must remain pending until the backend has accepted the first turn.
    expect(screen.getByRole("region", { name: "Preparing transcript" })).toHaveTextContent("Your prompt is pending");
    expect(await within(screen.getByRole("region", { name: "Preparing transcript" }))
      .findByRole("list", { name: "Startup steps" })).toHaveTextContent(/^Starting Grok thread\d+s$/);
    const followUpComposer = screen.getByRole("textbox", { name: "New thread" });
    expect(followUpComposer).toBe(newThreadComposer);
    expect(followUpComposer).toHaveAttribute("contenteditable", "true");
    expect(getComposerValueHost(followUpComposer)).toHaveAttribute("data-value", "");
    expect(screen.getByRole("article", { name: "Submitted message" })).toHaveTextContent(
      "Start a Grok-backed thread from the sidebar.",
    );

    await waitFor(() => {
      expect(materializeDirectoryLaunchpad).toHaveBeenCalledWith({
        releaseLaunchpadOnSubmit: true,
        codexEnvironmentSetupProgressKey: expect.stringMatching(/^starting-launchpad:/),
        operationId: expect.any(String),
        submittedAt: expect.any(Number),
        directoryKey: "workspace:new-thread",
        launchpad: expect.objectContaining({
          directoryKey: "workspace:new-thread",
        }),
        input: [
          {
            type: "text",
            text: "Start a Grok-backed thread from the sidebar.",
          },
        ],
      });
    });
    await act(async () => {
      resolveMaterializeLaunchpad?.();
    });
    expect(
      await screen.findByRole("heading", { level: 2, name: "Investigate Grok thread" })
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Investigate Grok thread" }),
    ).toHaveAttribute("aria-pressed", "true");
    expect(screen.getAllByText(/Grok/).length).toBeGreaterThan(0);
    await waitFor(() => {
      expect(screen.getByRole("region", { name: "Transcript" })).toHaveTextContent(
        "The Grok thread is live and selected."
      );
    });

    await act(async () => {
      for (const listener of agentEventListeners) {
        listener({
          backend: "acp:grok",
          notification: {
            method: "turn/completed",
            params: { threadId: "thread-2", turnId: "turn-1", turn: { id: "turn-1", status: "completed", output: [] } },
          },
        });
      }
    });
    pasteComposerText(
      await screen.findByLabelText("Reply"),
      "Can you check the plugin sdk boundary?",
    );
    await clickButton("Send");

    expect(startTurn).toHaveBeenCalledWith({
      backend: "acp:grok",
      threadId: "thread-2",
      input: [{ type: "text", text: "Can you check the plugin sdk boundary?" }],
      executionMode: "default",
      collaborationMode: undefined,
      model: undefined,
      reasoningEffort: undefined,
      serviceTier: undefined,
      fastMode: undefined,
    });
  });

  it("opens a directory-less composer on startup when no thread can be selected", async () => {
    const ensureDirectoryLaunchpad = vi.fn(async () => ({
      launchpad: {
        directoryKey: "workspace:new-thread",
        directoryKind: "workspace" as const,
        directoryLabel: "Workspaces",
        backend: "acp:grok" as const,
        executionMode: "default" as const,
        prompt: "",
        workMode: "local" as const,
        createdAt: 1,
        updatedAt: 2,
      },
      defaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
    }));

    Object.defineProperty(window, "pwragent", {
      configurable: true,
      value: ownerApi({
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
            onboarding: {
              completed: { value: true, source: "config" },
              completedSource: { value: "migrated", source: "default" },
            },
            imageUploads: {
              pastedImageMaxPatches: { value: 1536, source: "default" },
            },
            experimental: {
              fullAccessRiskWarningDismissed: {
                value: false,
                source: "default",
              },
            },
          } as DesktopSettingsSnapshot,
        }),
        listBackends: async () => ({
          fetchedAt: Date.now(),
          backends: [
            {
              kind: "acp:grok" as const,
              source: "acp" as const,
              label: "Grok",
              available: true,
              methods: ["thread/start", "turn/start"],
              capabilities: {
                listThreads: true,
                createThread: true,
                resumeThread: true,
                renameThread: true,
                readThread: true,
                startTurn: true,
                interruptTurn: true,
                steerTurn: true,
                transcriptPagination: false,
                toolUse: true,
                approvalRequests: true,
                multiDirectoryThreads: true,
              },
              executionModes: [],
            },
          ],
        }),
        getNavigationSnapshot: async () => ({
          backend: "all" as const,
          fetchedAt: Date.now(),
          unchanged: false,
          inboxThreadKeys: [],
          threads: [],
          directories: [],
          launchpadDefaults: {
            backend: "codex" as const,
            executionMode: "default" as const,
          },
        }),
        ensureDirectoryLaunchpad,
        onAgentEvent: () => () => undefined,
      }),
    });

    await renderApp();

    expect(
      await screen.findByRole("textbox", { name: "New thread" }),
    ).toBeInTheDocument();
    expect(ensureDirectoryLaunchpad).toHaveBeenCalledWith({
      directoryKey: "workspace:new-thread",
      directoryKind: "workspace",
      directoryLabel: "Scratch",
      directoryPath: undefined,
      preferredBackend: "acp:grok",
    });
    await flushReactUpdates();
    expect(ensureDirectoryLaunchpad).toHaveBeenCalledTimes(1);
  });

  it("lands on the newest registered project on startup when no thread exists", async () => {
    const ensureDirectoryLaunchpad = vi.fn(
      async (request: EnsureDirectoryLaunchpadRequest) => ({
        launchpad: {
          directoryKey: request.directoryKey,
          directoryKind: request.directoryKind,
          directoryLabel: request.directoryLabel,
          directoryPath: request.directoryPath,
          backend: "codex" as const,
          executionMode: "default" as const,
          prompt: "",
          workMode: "local" as const,
          createdAt: 1,
          updatedAt: 2,
        },
        defaults: {
          backend: "codex" as const,
          executionMode: "default" as const,
        },
      }),
    );

    Object.defineProperty(window, "pwragent", {
      configurable: true,
      value: ownerApi({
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
            onboarding: {
              completed: { value: true, source: "config" },
              completedSource: { value: "wizard", source: "config" },
            },
            models: {
              codex: {
                path: { value: "", source: "default" },
                profile: { value: "", source: "default" },
                discovery: {
                  selectedCommand: undefined,
                  candidates: [],
                },
                profiles: {
                  profileRoot: "/home/example/.codex/profiles",
                  effectiveCodexHome: "/home/example/.codex",
                  profiles: [],
                },
              },
            },
            imageUploads: {
              pastedImageMaxPatches: { value: 1536, source: "default" },
            },
            experimental: {
              fullAccessRiskWarningDismissed: {
                value: false,
                source: "default",
              },
            },
          } as unknown as DesktopSettingsSnapshot,
        }),
        listBackends: async () => ({
          fetchedAt: Date.now(),
          backends: [
            {
              kind: "codex" as const,
              source: "builtin" as const,
              label: "Codex",
              available: true,
              methods: ["thread/start", "turn/start"],
              capabilities: {
                listThreads: true,
                createThread: true,
                resumeThread: true,
                renameThread: true,
                readThread: true,
                startTurn: true,
                interruptTurn: true,
                steerTurn: true,
                transcriptPagination: true,
                toolUse: true,
                approvalRequests: true,
                multiDirectoryThreads: true,
              },
              executionModes: [
                {
                  mode: "default" as const,
                  label: "Default Access",
                  available: true,
                  isDefault: true,
                },
              ],
            },
          ],
        }),
        getNavigationSnapshot: async () => ({
          backend: "all" as const,
          fetchedAt: Date.now(),
          unchanged: false,
          inboxThreadKeys: [],
          threads: [],
          directories: [
            {
              key: "directory:/Users/harold/src/older-repo",
              kind: "directory" as const,
              label: "older-repo",
              path: "/Users/harold/src/older-repo",
              threadKeys: [],
              needsAttentionCount: 0,
              latestUpdatedAt: 100,
            },
            {
              key: "directory:/Users/harold/src/newest-repo",
              kind: "directory" as const,
              label: "newest-repo",
              path: "/Users/harold/src/newest-repo",
              threadKeys: [],
              needsAttentionCount: 0,
              latestUpdatedAt: 200,
            },
          ],
          launchpadDefaults: {
            backend: "codex" as const,
            executionMode: "default" as const,
          },
        }),
        ensureDirectoryLaunchpad,
        onAgentEvent: () => () => undefined,
      }),
    });

    await renderApp();

    expect(
      await screen.findByRole("textbox", { name: "New thread" }),
    ).toBeInTheDocument();
    expect(ensureDirectoryLaunchpad).toHaveBeenCalledWith({
      directoryKey: "directory:/Users/harold/src/newest-repo",
      directoryKind: "directory",
      directoryLabel: "newest-repo",
      directoryPath: "/Users/harold/src/newest-repo",
      currentBranch: undefined,
      preferredBackend: "codex",
    });
  });

  it("keeps the startup thread selection instead of opening the workspace composer", async () => {
    const startupBackends: BackendSummary[] = [
      {
        kind: "codex",
        // `BackendSummary.source` is the discovery channel ("builtin" | "acp"),
        // not the backend kind — and `selectableNewThreadBackends` reads it.
        source: "builtin",
        label: "Codex",
        available: true,
        methods: ["thread/start", "turn/start"],
        capabilities: {
          listThreads: true,
          createThread: true,
          resumeThread: true,
          renameThread: true,
          readThread: true,
          startTurn: true,
          interruptTurn: true,
          steerTurn: true,
          transcriptPagination: true,
          toolUse: true,
          approvalRequests: true,
          multiDirectoryThreads: true,
        },
        executionModes: [
          {
            mode: "default",
            label: "Default Access",
            available: true,
            isDefault: true,
          },
        ],
      },
    ];
    // Pin the precondition this test depends on: the startup landing effect
    // reaches the guard under test only when a backend can create a thread.
    // An unselectable fixture sends it down the onboarding branch instead,
    // where every assertion below passes without exercising the guard.
    expect(resolveNewThreadBackend(startupBackends)).toBeDefined();
    const ensureDirectoryLaunchpad = vi.fn(async () => ({
      launchpad: {
        directoryKey: "workspace:new-thread",
        directoryKind: "workspace" as const,
        directoryLabel: "Workspaces",
        backend: "codex" as const,
        executionMode: "default" as const,
        prompt: "",
        workMode: "local" as const,
        createdAt: 1,
        updatedAt: 2,
      },
      defaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
    }));

    Object.defineProperty(window, "pwragent", {
      configurable: true,
      value: ownerApi({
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
            onboarding: {
              completed: { value: true, source: "config" },
              completedSource: { value: "migrated", source: "default" },
            },
            imageUploads: {
              pastedImageMaxPatches: { value: 1536, source: "default" },
            },
            experimental: {
              fullAccessRiskWarningDismissed: {
                value: false,
                source: "default",
              },
            },
          } as DesktopSettingsSnapshot,
        }),
        listBackends: async () => ({
          fetchedAt: Date.now(),
          backends: startupBackends,
        }),
        getNavigationSnapshot: async () => ({
          backend: "all" as const,
          fetchedAt: Date.now(),
          unchanged: false,
          inboxThreadKeys: ["codex:thread-existing"],
          threads: [
            {
              id: "thread-existing",
              title: "Existing thread",
              titleSource: "explicit" as const,
              source: "codex" as const,
              linkedDirectories: [],
              inbox: {
                inInbox: true,
                reason: "new-thread" as const,
              },
              updatedAt: 1,
            },
          ],
          directories: [],
          launchpadDefaults: {
            backend: "codex" as const,
            executionMode: "default" as const,
          },
        }),
        ensureDirectoryLaunchpad,
        onAgentEvent: () => () => undefined,
      }),
    });

    await renderApp();

    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: "Existing thread" }),
      ).toHaveAttribute("aria-pressed", "true");
    });
    // Three flushes cover the startup landing decision: the backend list
    // resolves, the effect runs, and `ensureDirectoryLaunchpad` would have
    // settled. Measured against the unguarded effect — the launchpad opens
    // inside this window — so the negative assertions below are load-bearing
    // rather than merely early.
    await flushReactUpdates();
    await flushReactUpdates();
    await flushReactUpdates();
    expect(ensureDirectoryLaunchpad).not.toHaveBeenCalled();
    expect(screen.queryByRole("textbox", { name: "New thread" })).not.toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Existing thread" }),
    ).toHaveAttribute("aria-pressed", "true");
  });

  it("keeps local thread management actions when a remote thread selects a different provider catalog", async () => {
    const remoteTarget = { scope: "remote" as const, instanceId: "studio-menu" };
    const claude: BackendSummary = {
      kind: "claude", source: "builtin", label: "Claude", available: true, methods: [],
      capabilities: {
        listThreads: true, createThread: false, resumeThread: true, renameThread: true,
        archiveThread: true, readThread: true, startTurn: true, interruptTurn: true,
        steerTurn: false, transcriptPagination: false, toolUse: true,
        approvalRequests: true, multiDirectoryThreads: true,
      },
      executionModes: [],
    };
    const localThread = {
      id: "local-claude", title: "Local Claude maintenance", titleSource: "explicit" as const,
      source: "claude" as const, linkedDirectories: [], updatedAt: 2_000,
      inbox: { inInbox: true, reason: "new-thread" as const },
    };
    const remoteThread = {
      id: "remote-codex", title: "Remote Codex maintenance", titleSource: "explicit" as const,
      source: "codex" as const, linkedDirectories: [], updatedAt: 1_000,
      inbox: { inInbox: true, reason: "new-thread" as const },
      federation: {
        ref: { backend: "codex" as const, threadId: "remote-codex", target: remoteTarget },
        instanceLabel: "Studio", peerStatus: "connected" as const,
        capabilities: ["thread_navigation", "turn_control"] as const,
      },
    };
    const listBackends = vi.fn(async (request?: { federationTarget?: FederationTarget }) => ({
      fetchedAt: Date.now(),
      backends: request?.federationTarget
        ? [{ ...claude, kind: "codex" as const, label: "Codex" }]
        : [claude],
    }));
    // Selecting a thread starts its hydration after the selection's own act
    // has ended. Hold each read until the test delivers it inside act, so its
    // session update cannot land between steps or after the test returns.
    const pendingThreadReads = new Map<string, () => void>();
    const readThread = vi.fn((request: { backend: AppServerBackendKind; threadId: string }) =>
      new Promise((resolve) => {
        pendingThreadReads.set(request.threadId, () => resolve({
          ...request, fetchedAt: Date.now(),
          replay: { entries: [], messages: [],
            pagination: { supportsPagination: false, hasPreviousPage: false } },
        }));
      }));
    const deliverThreadRead = async (threadId: string) => {
      const deliver = await waitFor(() => {
        const pending = pendingThreadReads.get(threadId);
        expect(pending).toBeDefined();
        return pending!;
      });
      pendingThreadReads.delete(threadId);
      await act(async () => {
        deliver();
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    };
    Object.defineProperty(window, "pwragent", {
      configurable: true,
      value: ownerApi({
        listBackends,
        getNavigationSnapshot: async () => ({
          backend: "all", fetchedAt: Date.now(), unchanged: false,
          inboxThreadKeys: ["claude:local-claude", "codex:remote-codex"],
          threads: [localThread, remoteThread], directories: [],
          launchpadDefaults: { backend: "claude", executionMode: "default" },
        }),
        readFederationHealth: async () => ({ health: {
          enabled: true, role: "client", status: "connected", instanceId: "local-menu",
          peers: [{ id: "studio-menu", label: "Studio", role: "client", status: "connected",
            capabilities: ["thread_navigation", "turn_control"] }],
        } }),
        readThread,
        onAgentEvent: () => () => undefined,
        onWindowFocus: () => () => undefined,
      }),
    });

    await renderApp();
    await deliverThreadRead(localThread.id);
    const localRow = (await screen.findByRole("button", { name: localThread.title }))
      .closest<HTMLElement>(".thread-row")!;
    const checkLocalMenu = async () => {
      await act(async () => { fireEvent.contextMenu(localRow); });
      expect(screen.getByRole("menuitem", { name: "Archive Thread" })).toBeInTheDocument();
      expect(screen.getByRole("menuitem", { name: "Rename Thread" })).toBeInTheDocument();
      fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    };
    const checkRemoteMenu = async () => {
      await act(async () => {
        fireEvent.contextMenu(screen.getByRole("button", { name: remoteThread.title }));
      });
      await waitFor(() => expect(screen.getByRole("menuitem", { name: "Rename Thread" })).toBeInTheDocument());
      expect(screen.getByRole("menuitem", { name: "Archive Thread" })).toBeInTheDocument();
      fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    };
    await checkLocalMenu();
    await checkRemoteMenu();
    await clickButton(remoteThread.title);
    await deliverThreadRead(remoteThread.id);
    await waitFor(() => expect(listBackends).toHaveBeenCalledWith(expect.objectContaining({
      federationTarget: remoteTarget,
    })));
    await flushReactUpdates();
    expect(screen.getByRole("button", { name: remoteThread.title })).toHaveAttribute("aria-pressed", "true");
    await checkLocalMenu();
    await checkRemoteMenu();
    await clickButton(localThread.title);
    await checkLocalMenu();
    await checkRemoteMenu();
    expect(pendingThreadReads.size).toBe(0);
  });

  it("waits for peer health before reading a restored remote thread", async () => {
    const peerHealth = createDeferred<{
      health: {
        enabled: true;
        role: "client";
        status: "connected";
        peers: Array<{
          id: string;
          label: string;
          role: "client";
          status: "disconnected";
          capabilities: [];
        }>;
      };
    }>();
    const remoteTarget = {
      scope: "remote" as const,
      instanceId: "peer-restored-offline",
    };
    const listBackends = vi.fn(async (request?: {
      federationTarget?: FederationTarget;
    }) => {
      if (request?.federationTarget) {
        throw new Error("Remote backend read must wait for peer health.");
      }
      return { fetchedAt: Date.now(), backends: [] };
    });
    const readApplications = vi.fn(async () => {
      throw new Error("Remote applications read must wait for peer health.");
    });
    const readThread = vi.fn(async () => {
      throw new Error("Remote thread read must wait for peer health.");
    });
    const checkThreadBranchDrift = vi.fn(async () => {
      throw new Error("Remote branch read must wait for peer health.");
    });

    Object.defineProperty(window, "pwragent", {
      configurable: true,
      value: ownerApi({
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
            onboarding: {
              completed: { value: true, source: "config" },
              completedSource: { value: "migrated", source: "default" },
            },
            imageUploads: {
              pastedImageMaxPatches: { value: 1536, source: "default" },
            },
            experimental: {
              fullAccessRiskWarningDismissed: {
                value: false,
                source: "default",
              },
            },
          } as DesktopSettingsSnapshot,
        }),
        listBackends,
        getNavigationSnapshot: async () => ({
          backend: "all" as const,
          fetchedAt: Date.now(),
          unchanged: false,
          inboxThreadKeys: ["codex:remote-thread"],
          threads: [{
            id: "remote-thread",
            title: "Restored remote thread",
            titleSource: "explicit" as const,
            source: "codex" as const,
            gitBranch: "main",
            linkedDirectories: [],
            inbox: {
              inInbox: true,
              reason: "new-thread" as const,
            },
            updatedAt: 1,
            federation: {
              ref: {
                backend: "codex" as const,
                target: remoteTarget,
                threadId: "remote-thread",
              },
              instanceLabel: "Offline studio",
              peerStatus: "disconnected" as const,
            },
          }],
          directories: [],
          launchpadDefaults: {
            backend: "codex" as const,
            executionMode: "default" as const,
          },
        }),
        readFederationHealth: vi.fn(() => peerHealth.promise),
        readApplications,
        readThread,
        checkThreadBranchDrift,
        markThreadSeen: async () => ({
          backend: "codex" as const,
          threadId: "remote-thread",
          seenAt: Date.now(),
        }),
        onAgentEvent: () => () => undefined,
        onWindowFocus: () => () => undefined,
      }),
    });

    await renderApp();

    expect(
      await screen.findByRole("button", { name: "Restored remote thread" }),
    ).toHaveAttribute("aria-pressed", "true");
    await flushReactUpdates();
    await flushReactUpdates();
    await flushReactUpdates();

    expect({
      remoteBackendReads: listBackends.mock.calls.filter(
        ([request]) => request?.federationTarget,
      ).length,
      applicationReads: readApplications.mock.calls.length,
      threadReads: readThread.mock.calls.length,
      branchDriftReads: checkThreadBranchDrift.mock.calls.length,
      onboardingVisible: Boolean(
        screen.queryByRole("heading", { name: /A few short choices/i }),
      ),
    }).toEqual({
      remoteBackendReads: 0,
      applicationReads: 0,
      threadReads: 0,
      branchDriftReads: 0,
      onboardingVisible: false,
    });
  });

  it("preserves replay fixture navigation instead of opening the startup composer", async () => {
    const ensureDirectoryLaunchpad = vi.fn();

    Object.defineProperty(window, "pwragent", {
      configurable: true,
      value: ownerApi({
        replayFixtureActive: true,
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
            onboarding: {
              completed: { value: true, source: "config" },
              completedSource: { value: "migrated", source: "default" },
            },
            imageUploads: {
              pastedImageMaxPatches: { value: 1536, source: "default" },
            },
            experimental: {
              fullAccessRiskWarningDismissed: {
                value: false,
                source: "default",
              },
            },
          } as unknown as DesktopSettingsSnapshot,
        }),
        listBackends: async () => ({
          fetchedAt: Date.now(),
          backends: [
            {
              kind: "codex" as const,
              source: "codex" as const,
              label: "Codex",
              available: true,
              methods: ["thread/start", "turn/start"],
              capabilities: {
                listThreads: true,
                createThread: true,
                resumeThread: true,
                renameThread: true,
                readThread: true,
                startTurn: true,
                interruptTurn: true,
                steerTurn: true,
                transcriptPagination: true,
                toolUse: true,
                approvalRequests: true,
                multiDirectoryThreads: true,
              },
              executionModes: [],
            },
          ],
        }),
        getNavigationSnapshot: async () => ({
          backend: "all" as const,
          fetchedAt: Date.now(),
          unchanged: false,
          inboxThreadKeys: ["codex:thread-replay"],
          threads: [
            {
              id: "thread-replay",
              title: "Existing replay thread",
              titleSource: "explicit" as const,
              source: "codex" as const,
              linkedDirectories: [],
              inbox: {
                inInbox: true,
                reason: "new-thread" as const,
              },
              updatedAt: 1,
            },
          ],
          directories: [],
          launchpadDefaults: {
            backend: "codex" as const,
            executionMode: "default" as const,
          },
        }),
        ensureDirectoryLaunchpad,
        onAgentEvent: () => () => undefined,
      }),
    });

    await renderApp();

    expect(
      await screen.findByRole("button", { name: "Existing replay thread" }),
    ).toBeInTheDocument();
    await flushReactUpdates();
    expect(screen.queryByRole("textbox", { name: "New thread" })).not.toBeInTheDocument();
    expect(ensureDirectoryLaunchpad).not.toHaveBeenCalled();
  });

  it("points a completed profile with no usable backend at provider settings", async () => {
    const ensureDirectoryLaunchpad = vi.fn();

    Object.defineProperty(window, "pwragent", {
      configurable: true,
      value: ownerApi({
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
              codexProfileModel: { value: "shared", source: "default" },
            },
            onboarding: {
              completed: { value: true, source: "config" },
              completedSource: { value: "migrated", source: "default" },
            },
            imageUploads: {
              pastedImageMaxPatches: { value: 1536, source: "default" },
            },
            models: {
              codex: {
                path: { value: "", source: "default" },
                profile: { value: "", source: "default" },
                discovery: {
                  selectedCommand: undefined,
                  candidates: [],
                },
                profiles: {
                  profileRoot: "/home/example/.codex/profiles",
                  effectiveCodexHome: "/home/example/.codex",
                  profiles: [],
                },
              },
            },
            experimental: {
              fullAccessRiskWarningDismissed: {
                value: false,
                source: "default",
              },
            },
          } as unknown as DesktopSettingsSnapshot,
        }),
        listBackends: async () => ({
          fetchedAt: Date.now(),
          backends: [],
        }),
        getNavigationSnapshot: async () => ({
          backend: "all" as const,
          fetchedAt: Date.now(),
          unchanged: false,
          inboxThreadKeys: ["codex:stale-thread"],
          threads: [{
            id: "stale-thread",
            title: "Stale historical thread",
            titleSource: "explicit" as const,
            source: "codex" as const,
            linkedDirectories: [],
            inbox: {
              inInbox: true,
              reason: "new-thread" as const,
            },
            updatedAt: 1,
          }],
          directories: [],
          launchpadDefaults: {
            backend: "codex" as const,
            executionMode: "default" as const,
          },
        }),
        ensureDirectoryLaunchpad,
        onAgentEvent: () => () => undefined,
      }),
    });

    await renderApp();

    // `[onboarding] completed = true` says this operator already answered every
    // question the wizard asks. A missing provider is a health problem to point
    // at, not setup to redo, so the wizard must stay closed. The restored
    // thread covers the main pane's agent setup, so the notice points at it.
    expect(
      await screen.findByText("No agent backend is available"),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Open AI Providers" }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("heading", { name: /A few short choices/i }),
    ).not.toBeInTheDocument();
    expect(ensureDirectoryLaunchpad).not.toHaveBeenCalled();
  });

  it("turns an empty completed profile's main pane into agent setup when no backend is usable", async () => {
    const ensureDirectoryLaunchpad = vi.fn();

    Object.defineProperty(window, "pwragent", {
      configurable: true,
      value: ownerApi({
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
              codexProfileModel: { value: "shared", source: "default" },
            },
            onboarding: {
              completed: { value: true, source: "config" },
              completedSource: { value: "migrated", source: "default" },
            },
            imageUploads: {
              pastedImageMaxPatches: { value: 1536, source: "default" },
            },
            models: {
              codex: {
                path: { value: "", source: "default" },
                profile: { value: "", source: "default" },
                discovery: {
                  selectedCommand: undefined,
                  candidates: [],
                },
                profiles: {
                  profileRoot: "/home/example/.codex/profiles",
                  effectiveCodexHome: "/home/example/.codex",
                  profiles: [],
                },
              },
            },
            experimental: {
              fullAccessRiskWarningDismissed: {
                value: false,
                source: "default",
              },
            },
          } as unknown as DesktopSettingsSnapshot,
        }),
        listBackends: async () => ({
          fetchedAt: Date.now(),
          backends: [],
        }),
        getNavigationSnapshot: async () => ({
          backend: "all" as const,
          fetchedAt: Date.now(),
          unchanged: false,
          inboxThreadKeys: [],
          threads: [],
          directories: [],
          launchpadDefaults: {
            backend: "codex" as const,
            executionMode: "default" as const,
          },
        }),
        ensureDirectoryLaunchpad,
        onAgentEvent: () => () => undefined,
      }),
    });

    // The pane is lazy, and its first import compiles Get started's module.
    // Load it before rendering so the wait below doesn't race that compile on
    // a slow lane.
    await import("../features/onboarding/AgentSetupPane");
    await renderApp();

    // A fresh install that skipped Get started without an agent. The wizard
    // stays closed (first run is done), but the window must still carry the
    // next step: with no thread to show, the main pane is the agent setup,
    // offering Codex's one-click install, and no warning toast repeats it.
    const pane = await screen.findByTestId("agent-setup-pane", {}, { timeout: 3_000 });
    expect(
      within(pane).getByRole("heading", { name: "Set up an agent to start." }),
    ).toBeInTheDocument();
    expect(
      await within(pane).findByRole("button", { name: "Install Codex" }),
    ).toBeInTheDocument();
    expect({
      selectAThread: Boolean(screen.queryByText("Select a thread")),
      notice: Boolean(screen.queryByText("No agent backend is available")),
      wizard: Boolean(screen.queryByRole("dialog", { name: "Get started" })),
    }).toEqual({ selectAThread: false, notice: false, wizard: false });
    expect(ensureDirectoryLaunchpad).not.toHaveBeenCalled();
  });

  it("holds the startup landing while Codex discovery has not answered", async () => {
    const ensureDirectoryLaunchpad = vi.fn();

    Object.defineProperty(window, "pwragent", {
      configurable: true,
      value: ownerApi({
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
              codexProfileModel: { value: "shared", source: "default" },
            },
            onboarding: {
              completed: { value: true, source: "config" },
              completedSource: { value: "migrated", source: "default" },
            },
            imageUploads: {
              pastedImageMaxPatches: { value: 1536, source: "default" },
            },
            models: {
              codex: {
                path: { value: "", source: "default" },
                profile: { value: "", source: "default" },
                discovery: {
                  selectedCommand: undefined,
                  candidates: [],
                },
                profiles: {
                  profileRoot: "/home/example/.codex/profiles",
                  effectiveCodexHome: "/home/example/.codex",
                  profiles: [],
                },
              },
            },
            experimental: {
              fullAccessRiskWarningDismissed: {
                value: false,
                source: "default",
              },
            },
          } as unknown as DesktopSettingsSnapshot,
        }),
        // What the main process reports for the several seconds between
        // process start and the first published startup discovery. Reading it
        // as "no provider configured" is what used to hijack a working
        // profile's window with the first-run wizard.
        listBackends: async () => ({
          fetchedAt: Date.now(),
          backends: [
            {
              kind: "codex" as const,
              source: "builtin" as const,
              label: "Codex",
              available: false,
              discoveryPending: true,
              unavailableReason: "Codex discovery has not completed yet.",
              methods: [],
              capabilities: {
                listThreads: false,
                createThread: false,
                resumeThread: false,
                renameThread: false,
                readThread: false,
                startTurn: false,
                interruptTurn: false,
                steerTurn: false,
                transcriptPagination: false,
                toolUse: false,
                approvalRequests: false,
                multiDirectoryThreads: false,
              },
              executionModes: [],
            },
          ],
        }),
        getNavigationSnapshot: async () => ({
          backend: "all" as const,
          fetchedAt: Date.now(),
          unchanged: false,
          inboxThreadKeys: ["codex:pending-thread"],
          threads: [{
            id: "pending-thread",
            title: "Existing thread",
            titleSource: "explicit" as const,
            source: "codex" as const,
            linkedDirectories: [],
            inbox: {
              inInbox: true,
              reason: "new-thread" as const,
            },
            updatedAt: 1,
          }],
          directories: [],
          launchpadDefaults: {
            backend: "codex" as const,
            executionMode: "default" as const,
          },
        }),
        ensureDirectoryLaunchpad,
        onAgentEvent: () => () => undefined,
      }),
    });

    await renderApp();

    expect(
      await screen.findByRole("button", { name: "Existing thread" }),
    ).toBeInTheDocument();
    await flushReactUpdates();
    await flushReactUpdates();

    expect({
      noticeVisible: Boolean(
        screen.queryByText("No agent backend is available"),
      ),
      onboardingVisible: Boolean(
        screen.queryByRole("heading", { name: /A few short choices/i }),
      ),
    }).toEqual({ noticeVisible: false, onboardingVisible: false });
    expect(ensureDirectoryLaunchpad).not.toHaveBeenCalled();
  });

  it.each(["Cmd+N", "Cmd+K", "workspace menu", "relocated workspace menu"] as const)(
    "preserves launchpad Auto access when opening from %s",
    async (entryPoint) => {
      let openNewThreadListener: (() => void) | undefined;
      let launchpad: NavigationLaunchpadDraft | undefined;
      const project = {
        key: "directory:/repos/Example",
        kind: "directory" as const,
        label: "Example",
        path: "/repos/Example",
        threadKeys: ["codex:existing-thread"],
        needsAttentionCount: 0,
      };
      const thread = {
        id: "existing-thread",
        title: "Existing project thread",
        titleSource: "explicit" as const,
        source: "codex" as const,
        executionMode: "full-access" as const,
        linkedDirectories: [{ id: project.key, kind: "local" as const, label: project.label, path: project.path }],
        inbox: { inInbox: true },
        updatedAt: 1,
      };
      const defaults = { backend: "codex" as const, executionMode: "default" as const };
      const ensureDirectoryLaunchpad = vi.fn(async (request: EnsureDirectoryLaunchpadRequest) => {
        launchpad = {
          directoryKey: request.directoryKey,
          directoryKind: request.directoryKind,
          directoryLabel: request.directoryLabel,
          directoryPath: request.directoryPath,
          backend: "codex",
          executionMode: "auto",
          prompt: "",
          workMode: "local",
          createdAt: 1,
          updatedAt: 2,
        };
        return { launchpad, defaults };
      });
      const updateDirectoryLaunchpad = vi.fn<NonNullable<DesktopApi["updateDirectoryLaunchpad"]>>(async ({ patch }) => {
        launchpad = { ...launchpad!, ...patch };
        return { launchpad, defaults };
      });
      Object.defineProperty(window, "pwragent", {
        configurable: true,
        value: ownerApi({
          platform: "darwin",
          listBackends: async () => ({
            fetchedAt: Date.now(),
            backends: [{
              kind: "codex",
              source: "builtin",
              label: "OpenAI",
              available: true,
              methods: ["thread/start", "turn/start"],
              capabilities: {
                listThreads: true, createThread: true, resumeThread: true,
                renameThread: true, readThread: true, startTurn: true,
                interruptTurn: true, steerTurn: true, transcriptPagination: true,
                toolUse: true, approvalRequests: true, multiDirectoryThreads: true,
              },
              executionModes: [
                { mode: "default", label: "Default Access", available: true, isDefault: true },
                { mode: "auto", label: "Auto", available: true },
                { mode: "full-access", label: "Full Access", available: true },
              ],
            }],
          }),
          getNavigationSnapshot: async () => ({
            backend: "all",
            fetchedAt: Date.now(),
            unchanged: false,
            inboxThreadKeys: ["codex:existing-thread"],
            threads: [thread],
            directories: [{ ...project, ...(launchpad?.directoryKey === project.key ? { launchpad } : {}) }],
            launchpadDefaults: defaults,
          }),
          ensureDirectoryLaunchpad,
          updateDirectoryLaunchpad,
          onAgentEvent: () => () => undefined,
          onOpenNewThreadRequested: (listener: () => void) => {
            openNewThreadListener = listener;
            return () => { openNewThreadListener = undefined; };
          },
        }),
      });

      const { container } = await renderApp();
      await waitFor(() => expect(screen.getByRole("button", { name: /^Access: / })).toHaveAccessibleName("Access: Full Access"));
      if (entryPoint === "Cmd+N") {
        expect(openNewThreadListener).toBeDefined();
        await act(async () => { openNewThreadListener!(); });
      } else if (entryPoint === "Cmd+K") {
        fireEvent.keyDown(window, { metaKey: true, code: "KeyK", key: "k" });
        const dialog = await screen.findByRole("dialog", { name: "Jump to thread or project" });
        const input = within(dialog).getByRole("combobox", { name: "Jump to thread or project" });
        fireEvent.change(input, { target: { value: project.label } });
        await within(dialog).findByRole("row", { name: /Example.*Project/ });
        await act(async () => { fireEvent.keyDown(input, { key: "Enter" }); });
      } else {
        if (entryPoint === "relocated workspace menu") {
          fireEvent.keyDown(window, { metaKey: true, code: "KeyB", key: "b" });
        }
        const masthead = entryPoint === "relocated workspace menu"
          ? container.querySelector<HTMLElement>(".thread-header__masthead")!
          : screen.getByRole("complementary", { name: "Threads" });
        expect(masthead).not.toBeNull();
        const newThreadButton = within(masthead).getByRole("button", { name: "New thread" });
        fireEvent.mouseEnter(newThreadButton.parentElement!);
        fireEvent.click(await within(masthead).findByRole("menuitem", { name: "New scratch thread" }));
      }

      expect(await screen.findByRole("textbox", { name: "New thread" })).toBeInTheDocument();
      expect(ensureDirectoryLaunchpad).toHaveBeenCalledWith(expect.objectContaining({
        directoryKey: entryPoint.includes("workspace") ? "workspace:new-thread" : project.key,
      }));
      expect(screen.getByRole("button", { name: /^Access: / })).toHaveAccessibleName("Access: Auto");
      expect(updateDirectoryLaunchpad).not.toHaveBeenCalled();
    },
  );

  it("routes the new-thread menu push into the existing launchpad flow", async () => {
    let openNewThreadListener: (() => void) | undefined;
    const ensureDirectoryLaunchpad = vi.fn(async () => ({
      launchpad: {
        directoryKey: "workspace:new-thread",
        directoryKind: "workspace" as const,
        directoryLabel: "Workspaces",
        backend: "codex" as const,
        executionMode: "default" as const,
        prompt: "",
        workMode: "local" as const,
        createdAt: 1,
        updatedAt: 2,
      },
      defaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
    }));

    Object.defineProperty(window, "pwragent", {
      configurable: true,
      value: ownerApi({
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
            onboarding: {
              completed: { value: true, source: "default" },
            },
            imageUploads: {
              pastedImageMaxPatches: { value: 1536, source: "default" },
            },
            experimental: {
              fullAccessRiskWarningDismissed: {
                value: false,
                source: "default",
              },
            },
          } as DesktopSettingsSnapshot,
        }),
        listBackends: async () => {
          throw new Error("Backend discovery is temporarily unavailable.");
        },
        getNavigationSnapshot: async () => ({
          backend: "all" as const,
          fetchedAt: Date.now(),
          unchanged: false,
          inboxThreadKeys: [],
          threads: [],
          directories: [],
          launchpadDefaults: {
            backend: "codex" as const,
            executionMode: "default" as const,
          },
        }),
        ensureDirectoryLaunchpad,
        onAgentEvent: () => () => undefined,
        onOpenNewThreadRequested: (listener: () => void) => {
          openNewThreadListener = listener;
          return () => {
            openNewThreadListener = undefined;
          };
        },
      }),
    });

    await renderApp();

    expect(await screen.findByRole("heading", { level: 2, name: "Select a thread" }))
      .toBeInTheDocument();

    await act(async () => {
      openNewThreadListener?.();
      await Promise.resolve();
    });

    expect(ensureDirectoryLaunchpad).toHaveBeenCalledWith({
      directoryKey: "workspace:new-thread",
      directoryKind: "workspace",
      directoryLabel: "Scratch",
      directoryPath: undefined,
      preferredBackend: undefined,
    });
    expect(await screen.findByRole("textbox", { name: "New thread" })).toBeInTheDocument();
  });

  it("copies the selected thread's local diagnostics from the Help menu push", async () => {
    let copyDiagnosticsListener: (() => void) | undefined;
    const copyRichText = vi.fn(async () => undefined);

    Object.defineProperty(window, "pwragent", {
      configurable: true,
      value: ownerApi({
        copyRichText,
        getNavigationSnapshot: async () => ({
          backend: "all" as const,
          fetchedAt: Date.now(),
          unchanged: false,
          inboxThreadKeys: ["codex:thread-1"],
          directories: [],
          launchpadDefaults: {
            backend: "codex" as const,
            executionMode: "default" as const,
          },
          threads: [
            {
              id: "thread-1",
              title: "Fix handoff project paths and diagnostics",
              titleSource: "explicit" as const,
              source: "codex" as const,
              executionMode: "default" as const,
              projectKey: "/Users/operator/.codex/worktrees/abc/PwrAgent",
              linkedDirectories: [
                {
                  id: "/Users/operator/pwrdrvr/PwrAgent",
                  label: "PwrAgent",
                  path: "/Users/operator/pwrdrvr/PwrAgent",
                  worktreePath:
                    "/Users/operator/.codex/worktrees/abc/PwrAgent",
                  kind: "worktree" as const,
                },
              ],
              inbox: {
                inInbox: true,
                reason: "new-thread" as const,
              },
              updatedAt: Date.now(),
            },
          ],
        }),
        listBackends: async () => ({ fetchedAt: Date.now(), backends: [] }),
        markThreadSeen: async () => ({
          backend: "codex" as const,
          threadId: "thread-1",
          seenAt: Date.now(),
        }),
        onAgentEvent: () => () => undefined,
        onCopyLocalDiagnosticsInfoRequested: (listener: () => void) => {
          copyDiagnosticsListener = listener;
          return () => {
            copyDiagnosticsListener = undefined;
          };
        },
        readAppMetadata: async () => ({
          applicationName: "PwrAgent",
          applicationVersion: "1.2.3",
          buildIdentity: { kind: "packaged" as const },
          copyright: "Copyright © 2026 PwrDrvr LLC.",
          homepage: "https://pwragent.ai",
          documentationUrl: "https://pwragent.ai/docs/",
          electronVersion: "41.2.1",
          chromeVersion: "142.0.0.0",
          nodeVersion: "24.0.0",
          mainProcessId: 4100,
          rendererProcessId: 4101,
          activeProfileName: "work",
          logFilePath:
            "/Users/operator/Library/Logs/PwrAgent/profile-work.main.log",
          codexProfilePath: "/Users/operator/.codex/profiles/work",
        }),
        readThread: async () => ({
          backend: "codex" as const,
          threadId: "thread-1",
          messages: [],
          turns: [],
        }),
      }),
    });

    await renderApp();

    expect(
      await screen.findByRole("heading", {
        level: 2,
        name: "Fix handoff project paths and diagnostics",
      }),
    ).toBeInTheDocument();
    await waitFor(() => expect(copyDiagnosticsListener).toBeDefined());

    act(() => {
      copyDiagnosticsListener?.();
    });

    await waitFor(() => {
      expect(copyRichText).toHaveBeenCalledWith({
        text: expect.stringContaining([
          "Thread ID: thread-1",
          "Project directory/worktree path: /Users/operator/.codex/worktrees/abc/PwrAgent",
          "Provider/backend: codex",
          "Thread title: Fix handoff project paths and diagnostics",
          "PwrAgent version: 1.2.3",
          "PwrAgent build: Packaged",
          "PwrAgent profile: work",
          "Main process PID: 4100",
          "Renderer process PID: 4101",
          "PwrAgent log path: /Users/operator/Library/Logs/PwrAgent/profile-work.main.log",
          "Codex profile path: /Users/operator/.codex/profiles/work",
        ].join("\n")),
        html: expect.stringContaining("<pre><code>Collected at (UTC):"),
      });
    });
  });

  it("registers a remote queued review before navigating away and cleans up event subscriptions", async () => {
    const agentEventListeners = new Set<
      (event: {
        backend: "codex";
        notification: {
          method: string;
          params: Record<string, unknown>;
        };
      }) => void
    >();
    (window as typeof window & {
      __pwragentFederationTarget?: unknown;
    }).__pwragentFederationTarget = {
      scope: "remote",
      instanceId: "remote-gateway",
    };
    const startTurn = vi.fn<
      (request: StartTurnRequest) => Promise<StartTurnResponse>
    >(async (request) => ({
      backend: request.backend,
      threadId: request.threadId,
      turnId: "turn-active",
    }));
    const startReview = vi.fn(async () => ({
      backend: "codex" as const,
      threadId: "thread-a",
      reviewThreadId: "thread-a",
      turnId: "turn-review",
    }));
    const createScheduledThreadAction = vi.fn(async (
      request: CreateScheduledThreadActionRequest,
    ) => ({
      action: {
        ...request,
        id: "scheduled-review-1",
        origin: request.origin ?? "desktop",
        status: "queued" as const,
        queueEntryId: "review-1",
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
    }));
    const readThread = vi.fn(
      async ({
        backend,
        threadId
      }: {
        backend: "codex";
        threadId: string;
      }) => ({
        backend,
        fetchedAt: Date.now(),
        threadId,
        replay: {
          entries: [],
          messages: [],
          pagination: {
            supportsPagination: false,
            hasPreviousPage: false
          }
        }
      })
    );

    Object.defineProperty(window, "pwragent", {
      configurable: true,
      value: ownerApi({
        ping: () => "pong",
        listSkills: async () => ({
          backend: "codex",
          fetchedAt: Date.now(),
          data: []
        }),
        listBackends: async () => ({
          fetchedAt: Date.now(),
          backends: [
            {
              kind: "codex",
              label: "Codex app server",
              available: true,
              methods: ["thread/list", "thread/read", "turn/start", "review/start"],
              capabilities: {
                listThreads: true,
                createThread: true,
                resumeThread: true,
                renameThread: false,
                readThread: true,
                startTurn: true,
                startReview: true,
                interruptTurn: true,
                steerTurn: false,
                transcriptPagination: true,
                toolUse: false,
                approvalRequests: false,
                multiDirectoryThreads: true
              },
              executionModes: [
                {
                  mode: "default",
                  label: "Default Access",
                  available: true,
                  isDefault: true
                }
              ]
            }
          ]
        }),
        getNavigationSnapshot: async () => ({
          backend: "all",
          fetchedAt: Date.now(),
          unchanged: false,
          inboxThreadKeys: ["codex:thread-a", "codex:thread-b"],
          directories: [],
          launchpadDefaults: {
            backend: "codex",
            executionMode: "default",
          },
          threads: [
            {
              id: "thread-a",
              title: "Active background thread",
              titleSource: "explicit",
              summary: "Has an active turn with a queued reply",
              source: "codex",
              executionMode: "default",
              linkedDirectories: [],
              inbox: {
                inInbox: true,
                reason: "new-thread"
              },
              updatedAt: Date.now()
            },
            {
              id: "thread-b",
              title: "Focused thread",
              titleSource: "explicit",
              summary: "Selected while the first thread finishes",
              source: "codex",
              executionMode: "default",
              linkedDirectories: [],
              inbox: {
                inInbox: true,
                reason: "new-thread"
              },
              updatedAt: Date.now() - 1000
            }
          ]
        }),
        markThreadSeen: async ({
          backend,
          threadId
        }: {
          backend: "codex";
          threadId: string;
        }) => ({
          backend,
          threadId,
          seenAt: Date.now()
        }),
        onAgentEvent: (
          listener: (event: {
            backend: "codex";
            notification: {
              method: string;
              params: Record<string, unknown>;
            };
          }) => void
        ) => {
          agentEventListeners.add(listener);
          return () => {
            agentEventListeners.delete(listener);
          };
        },
        onWindowFocus: () => () => undefined,
        createScheduledThreadAction,
        readThread,
        startReview,
        startTurn,
        platform: "darwin",
        versions: {
          electron: "41.2.1"
        }
      })
    });

    const { unmount } = await renderApp();

    await screen.findByRole("heading", {
      level: 2,
      name: "Active background thread"
    });
    // The owner fixture shares one underlying event subscription across all
    // renderer consumers; unmount must still release it below.
    expect(agentEventListeners.size).toBe(1);

    pasteComposerText(
      await screen.findByRole("textbox", { name: "Reply" }),
      "Start the active turn",
    );
    await clickButton("Send");

    await waitFor(() => {
      expect(startTurn).toHaveBeenCalledWith(
        expect.objectContaining({
          backend: "codex",
          threadId: "thread-a",
          input: [{ type: "text", text: "Start the active turn" }],
        })
      );
    });

    pasteComposerText(
      await screen.findByRole("textbox", { name: "Reply" }),
      "/review main",
    );
    await clickButton("Queue");
    expect(await screen.findByLabelText("Queued message")).toHaveTextContent(
      "Review changes against main"
    );
    expect(createScheduledThreadAction).toHaveBeenCalledWith({
      backend: "codex",
      threadId: "thread-a",
      kind: "review",
      origin: "desktop",
      scheduledFor: expect.any(Number),
      displayText: "Review changes against main",
      federationTarget: {
        scope: "remote",
        instanceId: "remote-gateway",
      },
      review: {
        target: {
          type: "baseBranch",
          branch: "main",
        },
        draftText: "/review main",
        delivery: "inline",
        cwd: undefined,
        model: undefined,
        reasoningEffort: undefined,
        serviceTier: undefined,
        fastMode: undefined,
      },
    });

    fireEvent.click(screen.getByRole("button", { name: /Focused thread/i }));
    await screen.findByRole("heading", {
      level: 2,
      name: "Focused thread"
    });

    await act(async () => {
      for (const listener of agentEventListeners) {
        listener({
          backend: "codex",
          notification: {
            method: "turn/completed",
            params: {
              threadId: "thread-a",
              turnId: "turn-active",
              turn: {
                id: "turn-active",
                status: "completed",
                output: [],
              },
            },
          },
        });
      }
    });

    await flushReactUpdates();
    expect(startReview).not.toHaveBeenCalled();
    expect(startTurn).toHaveBeenCalledTimes(1);

    unmount();
    expect(agentEventListeners.size).toBe(0);
  });

  it("keeps assistant response text out of the thread header", async () => {
    const response =
      'I don\'t have a built-in "X Search" tool or direct real-time access to the X/Twitter API with the available workspace tools.';
    const summary = "Grok thread summary";

    Object.defineProperty(window, "pwragent", {
      configurable: true,
      value: ownerApi({
        ping: () => "pong",
        listSkills: async () => ({
          backend: "codex",
          fetchedAt: Date.now(),
          data: []
        }),
        listBackends: async () => ({
          fetchedAt: Date.now(),
          backends: [
            {
              kind: "acp:grok",
              label: "Grok",
              available: true,
              methods: ["thread/list", "thread/read", "turn/start"],
              capabilities: {
                listThreads: true,
                createThread: true,
                resumeThread: true,
                renameThread: false,
                readThread: true,
                startTurn: true,
                interruptTurn: true,
                steerTurn: true,
                transcriptPagination: false,
                toolUse: false,
                approvalRequests: false,
                multiDirectoryThreads: false
              },
              executionModes: [
                {
                  mode: "default",
                  label: "Default Access",
                  available: true,
                  isDefault: true,
                },
              ],
            }
          ]
        }),
        getNavigationSnapshot: async () => ({
          backend: "all",
          fetchedAt: Date.now(),
          unchanged: false,
          inboxThreadKeys: ["grok:thread-1"],
          threads: [
            {
              id: "thread-1",
              title: "Use X Search to find stats on fixtureuser's latest tweets for me",
              titleSource: "explicit",
              summary,
              source: "acp:grok",
              executionMode: "default",
              linkedDirectories: [],
              inbox: {
                inInbox: true,
                reason: "new-thread"
              },
              updatedAt: Date.now()
            }
          ]
        }),
        markThreadSeen: async () => ({
          backend: "acp:grok",
          threadId: "thread-1",
          seenAt: Date.now()
        }),
        onAgentEvent: () => () => undefined,
        onWindowFocus: () => () => undefined,
        readThread: async () => ({
          backend: "acp:grok",
          fetchedAt: Date.now(),
          threadId: "thread-1",
          replay: {
            entries: [
              {
                type: "message",
                id: "message-1",
                role: "user",
                text: "Use X Search to find stats on fixtureuser's latest tweets for me"
              },
              {
                type: "message",
                id: "message-2",
                role: "assistant",
                text: response
              }
            ],
            messages: [
              {
                id: "message-1",
                role: "user",
                text: "Use X Search to find stats on fixtureuser's latest tweets for me"
              },
              {
                id: "message-2",
                role: "assistant",
                text: response
              }
            ],
            pagination: {
              supportsPagination: false,
              hasPreviousPage: false
            }
          }
        }),
        platform: "darwin",
        startTurn: async () => ({
          backend: "acp:grok",
          threadId: "thread-1",
          turnId: "turn-1"
        }),
        versions: {
          electron: "41.2.1"
        }
      })
    });

    await renderApp();

    expect(
      await screen.findByRole("heading", {
        level: 2,
        name: "Use X Search to find stats on fixtureuser's latest tweets for me"
      })
    ).toBeInTheDocument();

    const transcript = screen.getByRole("region", { name: "Transcript" });
    const header = document.querySelector(".thread-header");
    const main = document.querySelector(".app-main");

    expect(await within(transcript).findByText(response)).toBeInTheDocument();
    expect(header).not.toBeNull();
    expect(main).not.toHaveClass("app-main--thread-detail-pending");
    expect(screen.queryByRole("heading", { level: 2, name: "Loading..." })).toBeNull();
    expect(within(header as HTMLElement).queryByText(response)).not.toBeInTheDocument();
    expect(within(header as HTMLElement).queryByText(summary)).toBeNull();
  });

  it("retains the selected thread when a collection omits it and the exact owner still resolves it", async () => {
    const agentEventListeners = new Set<
      (event: {
        backend: AppServerBackendKind;
        notification: {
          method: string;
          params: Record<string, unknown>;
        };
      }) => void
    >();
    let navigationSnapshot: NavigationSnapshot = {
      backend: "all",
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: ["codex:thread-stale"],
      directories: [],
      launchpadDefaults: {
        backend: "codex",
        executionMode: "default",
      },
      threads: [
        {
          id: "thread-stale",
          title: "Thread that disappears",
          titleSource: "explicit",
          source: "codex",
          executionMode: "default",
          linkedDirectories: [],
          inbox: {
            inInbox: true,
            reason: "new-thread",
          },
          updatedAt: Date.now(),
        },
      ],
    };
    const selectedThread = navigationSnapshot.threads[0]!;
    const getNavigationSnapshot = vi.fn(async () => navigationSnapshot);

    Object.defineProperty(window, "pwragent", {
      configurable: true,
      value: ownerApi({
        ping: () => "pong",
        listSkills: async () => ({
          backend: "codex",
          fetchedAt: Date.now(),
          data: [],
        }),
        listBackends: async () => ({
          fetchedAt: Date.now(),
          backends: [
            {
              kind: "codex",
              label: "Codex app server",
              available: true,
              methods: ["thread/list", "thread/read", "turn/start"],
              capabilities: {
                listThreads: true,
                createThread: true,
                resumeThread: true,
                renameThread: false,
                readThread: true,
                startTurn: true,
                interruptTurn: false,
                steerTurn: false,
                transcriptPagination: false,
                toolUse: false,
                approvalRequests: false,
                multiDirectoryThreads: true,
              },
              executionModes: [
                {
                  mode: "default",
                  label: "Default Access",
                  available: true,
                  isDefault: true,
                },
              ],
            },
          ],
        }),
        getNavigationSnapshot,
        getNavigationSelectedDetail: async (request: NavigationSelectedDetailRequest) => ({
          protocol: 2 as const, ref: request.ref, revision: "fixture-selected", readiness: "ready" as const,
          identity: "present" as const, thread: selectedThread,
        }),
        markThreadSeen: async () => ({
          backend: "codex",
          threadId: "thread-stale",
          seenAt: Date.now(),
        }),
        onAgentEvent: (
          listener: (event: {
            backend: AppServerBackendKind;
            notification: {
              method: string;
              params: Record<string, unknown>;
            };
          }) => void
        ) => {
          agentEventListeners.add(listener);
          return () => {
            agentEventListeners.delete(listener);
          };
        },
        onWindowFocus: () => () => undefined,
        readThread: async () => ({
          backend: "codex",
          fetchedAt: Date.now(),
          threadId: "thread-stale",
          replay: {
            entries: [],
            messages: [],
            pagination: {
              supportsPagination: false,
              hasPreviousPage: false,
            },
          },
        }),
        platform: "darwin",
        startTurn: async () => ({
          backend: "codex",
          threadId: "thread-stale",
          turnId: "turn-1",
        }),
        versions: {
          electron: "41.2.1",
        },
      }),
    });

    await renderApp();

    expect(
      await screen.findByRole("heading", {
        level: 2,
        name: "Thread that disappears",
      })
    ).toBeInTheDocument();

    navigationSnapshot = {
      backend: "all",
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: [],
      directories: [],
      launchpadDefaults: {
        backend: "codex",
        executionMode: "default",
      },
      threads: [],
    };

    await act(async () => {
      for (const listener of agentEventListeners) {
        listener({
          backend: "codex",
          notification: {
            method: "turn/completed",
            params: {
              threadId: "thread-stale",
              turnId: "turn-1",
            },
          },
        });
      }
    });

    await waitFor(() => {
      expect(getNavigationSnapshot).toHaveBeenCalledTimes(2);
    });
    expect(
      screen.queryByRole("heading", { level: 2, name: "Loading..." })
    ).toBeNull();
    expect(
      screen.getByRole("heading", { level: 2, name: "Thread that disappears" })
    ).toBeInTheDocument();
    expect(document.querySelector(".app-main")).not.toHaveClass(
      "app-main--thread-detail-pending"
    );
  });

  it("keeps a newly created Codex thread selected when thread/list lags behind creation", async () => {
    const materializeDirectoryLaunchpad = vi.fn(async () => ({
      backend: "codex" as const,
      threadId: "thread-new",
      executionMode: "default" as const,
      workMode: "local" as const,
    }));
    const agentEventListeners = new Set<
      (event: {
        backend: AppServerBackendKind;
        notification: {
          method: string;
          params: Record<string, unknown>;
        };
      }) => void
    >();
    let navigationSnapshot: NavigationSnapshot = {
      backend: "all" as const,
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: ["codex:thread-existing"],
      directories: [],
      launchpadDefaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
      threads: [
        {
          id: "thread-existing",
          title: "Existing Codex thread",
          titleSource: "explicit" as const,
          summary: "Already in the list",
          source: "codex" as const,
          linkedDirectories: [],
          inbox: {
            inInbox: true,
            reason: "new-thread" as const
          },
          updatedAt: Date.now()
        }
      ]
    };
    const startTurn = vi.fn(
      async ({
        backend,
        threadId
      }: {
        backend: AppServerBackendKind;
        threadId: string;
      }) => ({
        backend,
        threadId,
        turnId: "turn-1"
      })
    );

    Object.defineProperty(window, "pwragent", {
      configurable: true,
      value: ownerApi({
        ping: () => "pong",
        listBackends: async () => ({
          fetchedAt: Date.now(),
          backends: [
            {
              kind: "codex",
              label: "Codex app server",
              available: true,
              methods: ["thread/list", "thread/read", "thread/start", "turn/start"],
              capabilities: {
                listThreads: true,
                createThread: true,
                resumeThread: true,
                renameThread: false,
                readThread: true,
                startTurn: true,
                interruptTurn: true,
                steerTurn: false,
                transcriptPagination: true,
                toolUse: false,
                approvalRequests: false,
                multiDirectoryThreads: true
              },
              executionModes: [
                {
                  mode: "default",
                  label: "Default Access",
                  available: true,
                  isDefault: true,
                },
                {
                  mode: "full-access",
                  label: "Full Access",
                  available: true,
                },
              ],
            }
          ]
        }),
        getNavigationSnapshot: async () => navigationSnapshot,
        getNavigationSelectedDetail: async (request: NavigationSelectedDetailRequest) => ({
          protocol: 2 as const, ref: request.ref, revision: "fixture-exact", readiness: "ready" as const,
          identity: "present" as const,
          thread: request.ref.threadId === "thread-new" ? {
            id: "thread-new", source: "codex" as const, title: "hello new codex thread",
            executionMode: "default" as const, linkedDirectories: [], inbox: { inInbox: false },
          } : navigationSnapshot.threads.find((thread) => thread.id === request.ref.threadId),
        }),
        markThreadSeen: async ({
          backend,
          threadId
        }: {
          backend: AppServerBackendKind;
          threadId: string;
        }) => ({
          backend,
          threadId,
          seenAt: Date.now()
        }),
        onAgentEvent: (
          listener: (event: {
            backend: AppServerBackendKind;
            notification: {
              method: string;
              params: Record<string, unknown>;
            };
          }) => void
        ) => {
          agentEventListeners.add(listener);
          return () => {
            agentEventListeners.delete(listener);
          };
        },
        onWindowFocus: () => () => undefined,
        readThread: async ({
          backend,
          threadId
        }: {
          backend: AppServerBackendKind;
          threadId: string;
        }) => ({
          backend,
          fetchedAt: Date.now(),
          threadId,
          replay: {
            entries: [],
            messages: [],
            pagination: {
              supportsPagination: false,
              hasPreviousPage: false
            }
          }
        }),
        ensureDirectoryLaunchpad: async () => ({
          launchpad: {
            directoryKey: "workspace:new-thread",
            directoryKind: "workspace" as const,
            directoryLabel: "Workspaces",
            backend: "codex" as const,
            executionMode: "default" as const,
            prompt: "",
            workMode: "local" as const,
            createdAt: 1,
            updatedAt: 1,
          },
          defaults: {
            backend: "codex" as const,
            executionMode: "default" as const,
          },
        }),
        updateDirectoryLaunchpad: async ({
          directoryKey,
          patch,
        }: {
          directoryKey: string;
          patch: Record<string, unknown>;
        }) => ({
          launchpad: {
            directoryKey,
            directoryKind: "workspace" as const,
            directoryLabel: "Workspaces",
            backend: "codex" as const,
            executionMode: "default" as const,
            prompt: typeof patch.prompt === "string" ? patch.prompt : "",
            workMode: "local" as const,
            createdAt: 1,
            updatedAt: 2,
          },
          defaults: {
            backend: "codex" as const,
            executionMode: "default" as const,
          },
        }),
        materializeDirectoryLaunchpad,
        startTurn,
        platform: "darwin",
        versions: {
          electron: "41.2.1"
        }
      })
    });

    await renderApp();

    await screen.findByRole("heading", {
      level: 2,
      name: "Existing Codex thread"
    });

    fireEvent.click(screen.getByRole("button", { name: "New thread" }));
    expect(
      await screen.findByRole("heading", { level: 2, name: "New thread" })
    ).toBeInTheDocument();

    pasteComposerText(
      await screen.findByRole("textbox", { name: "New thread" }),
      "hello new codex thread",
    );
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Start thread" })).toBeEnabled();
    });
    await clickButton("Start thread");

    await waitFor(() => {
      expect(materializeDirectoryLaunchpad).toHaveBeenCalledWith({
        releaseLaunchpadOnSubmit: true,
        codexEnvironmentSetupProgressKey: expect.stringMatching(/^starting-launchpad:/),
        operationId: expect.any(String),
        submittedAt: expect.any(Number),
        directoryKey: "workspace:new-thread",
        launchpad: expect.objectContaining({
          directoryKey: "workspace:new-thread",
        }),
        input: [{ type: "text", text: "hello new codex thread" }]
      });
    });

    pasteComposerText(
      screen.getByLabelText("Reply"),
      "follow up on the new codex thread",
    );
    await clickButton("Send");

    expect(startTurn).toHaveBeenCalledWith({
      backend: "codex",
      threadId: "thread-new",
      input: [{ type: "text", text: "follow up on the new codex thread" }],
      executionMode: "default",
      collaborationMode: undefined,
      model: undefined,
      reasoningEffort: undefined,
      serviceTier: undefined,
      fastMode: undefined
    });

    navigationSnapshot = {
      backend: "all",
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: ["codex:thread-new"],
      directories: [],
      launchpadDefaults: {
        backend: "codex",
        executionMode: "default",
      },
      threads: [
        {
          id: "thread-new",
          title: "hello new codex thread",
          titleSource: "derived",
          summary: undefined,
          source: "codex",
          linkedDirectories: [],
          inbox: {
            inInbox: true,
            reason: "new-thread"
          },
          updatedAt: Date.now()
        },
        ...navigationSnapshot.threads,
      ]
    };

    await act(async () => {
      for (const listener of agentEventListeners) {
        listener({
          backend: "codex",
          notification: {
            method: "turn/completed",
            params: {
              threadId: "thread-new",
              turnId: "turn-1",
            },
          },
        });
      }
    });

    await waitFor(() => {
      expect(
        screen.getByRole("heading", { level: 2, name: "hello new codex thread" })
      ).toBeInTheDocument();
    });
  });

  it("applies explicit thread names from thread/name/updated notifications", async () => {
    const materializeDirectoryLaunchpad = vi.fn(async () => ({
      backend: "codex" as const,
      threadId: "thread-new",
      executionMode: "default" as const,
      workMode: "local" as const,
      turnId: "turn-1"
    }));
    const agentEventListeners = new Set<
      (event: {
        backend: AppServerBackendKind;
        notification: {
          method: string;
          params: Record<string, unknown>;
        };
      }) => void
    >();
    let navigationSnapshot: NavigationSnapshot = {
      backend: "all" as const,
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: ["codex:thread-existing"],
      directories: [],
      launchpadDefaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
      threads: [
        {
          id: "thread-existing",
          title: "Existing Codex thread",
          titleSource: "explicit" as const,
          summary: "Already in the list",
          source: "codex" as const,
          linkedDirectories: [],
          inbox: {
            inInbox: true,
            reason: "new-thread" as const
          },
          updatedAt: Date.now()
        }
      ]
    };
    const startTurn = vi.fn(
      async ({
        backend,
        threadId
      }: {
        backend: AppServerBackendKind;
        threadId: string;
      }) => ({
        backend,
        threadId,
        turnId: "turn-1"
      })
    );

    Object.defineProperty(window, "pwragent", {
      configurable: true,
      value: ownerApi({
        ping: () => "pong",
        listBackends: async () => ({
          fetchedAt: Date.now(),
          backends: [
            {
              kind: "codex",
              label: "Codex app server",
              available: true,
              methods: ["thread/list", "thread/read", "thread/start", "turn/start"],
              capabilities: {
                listThreads: true,
                createThread: true,
                resumeThread: true,
                renameThread: false,
                readThread: true,
                startTurn: true,
                interruptTurn: true,
                steerTurn: false,
                transcriptPagination: true,
                toolUse: false,
                approvalRequests: false,
                multiDirectoryThreads: true
              },
              executionModes: [
                {
                  mode: "default",
                  label: "Default Access",
                  available: true,
                  isDefault: true
                },
                {
                  mode: "full-access",
                  label: "Full Access",
                  available: true
                }
              ]
            }
          ]
        }),
        getNavigationSnapshot: async () => navigationSnapshot,
        markThreadSeen: async ({
          backend,
          threadId
        }: {
          backend: AppServerBackendKind;
          threadId: string;
        }) => ({
          backend,
          threadId,
          seenAt: Date.now()
        }),
        onAgentEvent: (
          listener: (event: {
            backend: AppServerBackendKind;
            notification: {
              method: string;
              params: Record<string, unknown>;
            };
          }) => void
        ) => {
          agentEventListeners.add(listener);
          return () => {
            agentEventListeners.delete(listener);
          };
        },
        onWindowFocus: () => () => undefined,
        readThread: async ({
          backend,
          threadId
        }: {
          backend: AppServerBackendKind;
          threadId: string;
        }) => ({
          backend,
          fetchedAt: Date.now(),
          threadId,
          replay: {
            entries: [],
            messages: [],
            pagination: {
              supportsPagination: false,
              hasPreviousPage: false
            }
          }
        }),
        ensureDirectoryLaunchpad: async () => ({
          launchpad: {
            directoryKey: "workspace:new-thread",
            directoryKind: "workspace" as const,
            directoryLabel: "Workspaces",
            backend: "codex" as const,
            executionMode: "default" as const,
            prompt: "",
            workMode: "local" as const,
            createdAt: 1,
            updatedAt: 1,
          },
          defaults: {
            backend: "codex" as const,
            executionMode: "default" as const,
          },
        }),
        updateDirectoryLaunchpad: async ({
          directoryKey,
          patch,
        }: {
          directoryKey: string;
          patch: Record<string, unknown>;
        }) => ({
          launchpad: {
            directoryKey,
            directoryKind: "workspace" as const,
            directoryLabel: "Workspaces",
            backend: "codex" as const,
            executionMode: "default" as const,
            prompt: typeof patch.prompt === "string" ? patch.prompt : "",
            workMode: "local" as const,
            createdAt: 1,
            updatedAt: 2,
          },
          defaults: {
            backend: "codex" as const,
            executionMode: "default" as const,
          },
        }),
        materializeDirectoryLaunchpad,
        startTurn,
        platform: "darwin",
        versions: {
          electron: "41.2.1"
        }
      })
    });

    await renderApp();

    await screen.findByRole("heading", {
      level: 2,
      name: "Existing Codex thread"
    });

    fireEvent.click(screen.getByRole("button", { name: "New thread" }));

    pasteComposerText(
      await screen.findByRole("textbox", { name: "New thread" }),
      "Name this thread something funny and spunky. Something about potatoes.",
    );
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Start thread" })).toBeEnabled();
    });
    await clickButton("Start thread");

    await waitFor(() => {
      expect(materializeDirectoryLaunchpad).toHaveBeenCalledWith({
        releaseLaunchpadOnSubmit: true,
        codexEnvironmentSetupProgressKey: expect.stringMatching(/^starting-launchpad:/),
        operationId: expect.any(String),
        submittedAt: expect.any(Number),
        directoryKey: "workspace:new-thread",
        launchpad: expect.objectContaining({
          directoryKey: "workspace:new-thread",
        }),
        input: [
          {
            type: "text",
            text: "Name this thread something funny and spunky. Something about potatoes."
          }
        ]
      });
    });

    navigationSnapshot = {
      backend: "all",
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: ["codex:thread-new"],
      directories: [],
      launchpadDefaults: {
        backend: "codex",
        executionMode: "default",
      },
      threads: [
        {
          id: "thread-new",
          title: "Name this thread something funny and spunky. Something about potatoes.",
          titleSource: "derived",
          summary: undefined,
          source: "codex",
          linkedDirectories: [],
          inbox: {
            inInbox: true,
            reason: "new-thread"
          },
          updatedAt: Date.now()
        }
      ]
    };

    await act(async () => {
      for (const listener of agentEventListeners) {
        listener({
          backend: "codex",
          notification: {
            method: "turn/completed",
            params: {
              threadId: "thread-new",
              turnId: "turn-1",
            },
          },
        });
      }
    });

    await screen.findByRole("heading", {
      level: 2,
      name: "Name this thread something funny and spunky. Something about potatoes."
    });

    // The owner stores a rename before it announces one. The event patches
    // the header in place, and 250 ms later the selected-thread detail read
    // that it triggers replaces it with whatever the owner returns. An owner
    // that still returned the derived title put that title back, so the
    // assertion below passed only when it ran before that read.
    navigationSnapshot = {
      ...navigationSnapshot,
      fetchedAt: Date.now(),
      threads: navigationSnapshot.threads.map((thread) =>
        thread.id === "thread-new"
          ? { ...thread, title: "Spud up the thread", titleSource: "explicit" as const }
          : thread
      ),
    };

    await act(async () => {
      for (const listener of agentEventListeners) {
        listener({
          backend: "codex",
          notification: {
            method: "thread/name/updated",
            params: {
              threadId: "thread-new",
              threadName: "Spud up the thread",
            },
          },
        });
      }
    });

    await waitFor(() => {
      expect(
        screen.getByRole("heading", { level: 2, name: "Spud up the thread" })
      ).toBeInTheDocument();
    });
  });

  it("adds a remote transcript link to this window while its pop-out opens the viewer", async () => {
    const remoteTarget = {
      scope: "remote" as const,
      instanceId: "studio-mac",
    };
    const localThread = {
      id: "thread-local",
      title: "Local planning thread",
      titleSource: "explicit" as const,
      source: "codex" as const,
      linkedDirectories: [],
      inbox: { inInbox: true, reason: "new-thread" as const },
      updatedAt: 2_000,
    };
    const remoteThread = {
      id: "thread-remote",
      title: "M4 Mac Mini runner-host conversion preflight",
      titleSource: "explicit" as const,
      source: "codex" as const,
      linkedDirectories: [],
      inbox: { inInbox: true, reason: "new-thread" as const },
      updatedAt: 1_000,
      federation: {
        ref: {
          backend: "codex" as const,
          target: remoteTarget,
          threadId: "thread-remote",
        },
        instanceLabel: "Studio Mac",
        peerStatus: "connected" as const,
      },
    };
    let remotePinned = false;
    const getNavigationSnapshot = vi.fn(async () => ({
      backend: "all" as const,
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: remotePinned
        ? ["codex:thread-local", "codex:thread-remote"]
        : ["codex:thread-local"],
      threads: remotePinned ? [localThread, remoteThread] : [localThread],
      directories: [],
      launchpadDefaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
    }));
    const addRemoteThreadPin = vi.fn(async (request: {
      ref: typeof remoteThread.federation.ref;
    }) => {
      remotePinned = true;
      return {
        pin: {
          ref: request.ref,
          addedAt: Date.now(),
          instanceLabel: "Studio Mac",
        },
      };
    });
    const openFederationWindow = vi.fn(async () => ({ windowId: 2 }));

    Object.defineProperty(window, "pwragent", {
      configurable: true,
      value: ownerApi({
        readFederationHealth: async () => ({
          health: {
            instanceId: "pwr_viewer", enabled: true, role: "client", status: "connected",
            peers: [{ id: "studio-mac", label: "Studio Mac", role: "client", status: "connected", capabilities: [] }],
          },
        }),
        addRemoteThreadPin,
        getNavigationSnapshot,
        listBackends: async () => ({
          fetchedAt: Date.now(),
          backends: [
            {
              kind: "codex",
              label: "Codex app server",
              available: true,
              methods: ["thread/list", "thread/read"],
              capabilities: {
                listThreads: true,
                createThread: false,
                resumeThread: true,
                renameThread: false,
                readThread: true,
                startTurn: false,
                interruptTurn: false,
                steerTurn: false,
                transcriptPagination: false,
                toolUse: false,
                approvalRequests: false,
                multiDirectoryThreads: true,
              },
              executionModes: [
                {
                  mode: "default",
                  label: "Default Access",
                  available: true,
                  isDefault: true,
                },
              ],
            },
          ],
        }),
        listSkills: async () => ({
          backend: "codex" as const,
          fetchedAt: Date.now(),
          data: [],
        }),
        markThreadSeen: async (request: {
          backend: AppServerBackendKind;
          threadId: string;
        }) => ({ ...request, seenAt: Date.now() }),
        onAgentEvent: () => () => undefined,
        onWindowFocus: () => () => undefined,
        openFederationWindow,
        platform: "darwin",
        readThread: async (request: {
          backend: AppServerBackendKind;
          threadId: string;
        }) => ({
          ...request,
          fetchedAt: Date.now(),
          replay: {
            entries: request.threadId === "thread-local"
              ? [
                  {
                    type: "message" as const,
                    id: "message-link",
                    role: "assistant" as const,
                    text:
                      "Open [runner preflight](pwragent://thread/thread-remote"
                      + "?backend=codex&instanceId=studio-mac"
                      + "&messageId=remote-message-7)",
                  },
                ]
              : [{
                  type: "message" as const,
                  id: "return-link",
                  role: "assistant" as const,
                  text: "See [parent thread](pwragent://thread/thread-local?backend=codex&instanceId=pwr_viewer)",
                }],
            messages: request.threadId === "thread-local"
              ? [
                  {
                    id: "message-link",
                    role: "assistant" as const,
                    text:
                      "Open [runner preflight](pwragent://thread/thread-remote"
                      + "?backend=codex&instanceId=studio-mac"
                      + "&messageId=remote-message-7)",
                  },
                ]
              : [{
                  id: "return-link",
                  role: "assistant" as const,
                  text: "See [parent thread](pwragent://thread/thread-local?backend=codex&instanceId=pwr_viewer)",
                }],
            pagination: {
              supportsPagination: false,
              hasPreviousPage: false,
            },
          },
        }),
        versions: { electron: "41.2.1" },
      }),
    });

    await renderApp();
    await screen.findByRole("heading", { level: 2, name: localThread.title });

    fireEvent.click(screen.getByRole("button", {
      name: "Open remote viewer for studio-mac",
    }));
    expect(openFederationWindow).toHaveBeenCalledWith({
      target: remoteTarget,
      initialThread: {
        backend: "codex",
        messageId: "remote-message-7",
        target: remoteTarget,
        threadId: "thread-remote",
      },
    });
    expect(addRemoteThreadPin).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", {
      name: "Open thread runner preflight",
    }));

    await waitFor(() => expect(addRemoteThreadPin).toHaveBeenCalledWith({
      ref: remoteThread.federation.ref,
      instanceLabel: undefined,
    }));
    expect(openFederationWindow).toHaveBeenCalledTimes(1);
    expect(await screen.findByRole("heading", {
      level: 2,
      name: remoteThread.title,
    })).toBeInTheDocument();

    await clickButton("Open thread Local planning thread");
    expect(addRemoteThreadPin).toHaveBeenCalledTimes(1);
    expect(openFederationWindow).toHaveBeenCalledTimes(1);
    await screen.findByRole("heading", { level: 2, name: localThread.title });
    (window as typeof window & {
      __pwragentFederationTarget?: unknown;
    }).__pwragentFederationTarget = {
      scope: "remote",
      instanceId: "field-mac",
    };
    fireEvent.click(screen.getByRole("button", {
      name: "Open thread M4 Mac Mini runner-host conversion preflight",
    }));

    expect(openFederationWindow).toHaveBeenLastCalledWith({
      target: remoteTarget,
      initialThread: {
        backend: "codex",
        messageId: "remote-message-7",
        target: remoteTarget,
        threadId: "thread-remote",
      },
    });
    expect(openFederationWindow).toHaveBeenCalledTimes(2);
    expect(addRemoteThreadPin).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("heading", {
      level: 2,
      name: localThread.title,
    })).toBeInTheDocument();
  });

  it("shows a remote search result in this window while Remote viewer opens the owner's", async () => {
    const remoteTarget = { scope: "remote" as const, instanceId: "studio-mac" };
    const remoteRef = { backend: "codex" as const, target: remoteTarget, threadId: "thread-remote" };
    const thread = (id: string, title: string, updatedAt: number) => ({
      id,
      title,
      titleSource: "explicit" as const,
      source: "codex" as const,
      linkedDirectories: [],
      inbox: { inInbox: true, reason: "new-thread" as const },
      updatedAt,
    });
    const localThread = thread("thread-local", "Local planning thread", 2_000);
    const remoteThread = {
      ...thread("thread-remote", "Runner preflight", 1_000),
      federation: { ref: remoteRef, instanceLabel: "Studio Mac", peerStatus: "connected" as const },
    };
    let remotePinned = false;
    const addRemoteThreadPin = vi.fn(async (request: { ref: typeof remoteRef }) => {
      remotePinned = true;
      return { pin: { ref: request.ref, addedAt: Date.now(), instanceLabel: "Studio Mac" } };
    });
    const openFederationWindow = vi.fn(async () => ({ windowId: 2 }));
    const searchThreads = vi.fn(async () => ({
      backend: "all" as const,
      contentMode: "available" as const,
      fetchedAt: Date.now(),
      filters: { backend: "all" as const, includeArchived: false },
      query: "runner",
      results: [{
        backend: "codex" as const,
        confidence: "high" as const,
        identityKey: "remote:studio-mac:codex:thread-remote",
        linkedDirectories: [],
        matchReasons: [{ kind: "exact_title" as const }],
        score: 90,
        snippets: [{ scope: "provider_content" as const, text: "Matched on the peer." }],
        source: "codex" as const,
        threadId: "thread-remote",
        title: remoteThread.title,
        federation: remoteThread.federation,
      }],
      searchedScopes: ["metadata" as const],
      semanticMode: "disabled" as const,
      unavailableScopes: [],
    }));

    Object.defineProperty(window, "pwragent", {
      configurable: true,
      value: ownerApi({
        readFederationHealth: async () => ({
          health: {
            instanceId: "pwr_viewer", enabled: true, role: "client", status: "connected",
            peers: [{ id: "studio-mac", label: "Studio Mac", role: "client", status: "connected", capabilities: [] }],
          },
        }),
        addRemoteThreadPin,
        hasRemoteThreadPin: async () => remotePinned,
        getNavigationSnapshot: async () => ({
          backend: "all" as const,
          fetchedAt: Date.now(),
          unchanged: false,
          inboxThreadKeys: remotePinned
            ? ["codex:thread-local", "codex:thread-remote"]
            : ["codex:thread-local"],
          threads: remotePinned ? [localThread, remoteThread] : [localThread],
          directories: [],
          launchpadDefaults: { backend: "codex" as const, executionMode: "default" as const },
        }),
        listSkills: async () => ({ backend: "codex" as const, fetchedAt: Date.now(), data: [] }),
        markThreadSeen: async (request: { backend: AppServerBackendKind; threadId: string }) => ({
          ...request,
          seenAt: Date.now(),
        }),
        onAgentEvent: () => () => undefined,
        onWindowFocus: () => () => undefined,
        openFederationWindow,
        platform: "darwin",
        readThread: async (request: { backend: AppServerBackendKind; threadId: string }) => ({
          ...request,
          fetchedAt: Date.now(),
          replay: {
            entries: [],
            messages: [],
            pagination: { supportsPagination: false, hasPreviousPage: false },
          },
        }),
        searchThreads,
        versions: { electron: "41.2.1" },
      }),
    });

    await renderApp();
    await screen.findByRole("heading", { level: 2, name: localThread.title });
    const main = screen.getByRole("main");
    const content = within(main);
    await clickButton("Search threads");
    fireEvent.change(content.getByRole("combobox", { name: "Search threads" }), {
      target: { value: "runner" },
    });
    await clickButton("Search", () => main);
    await content.findByText("Matched on the peer.");

    // The labelled button is the only way to the owner's window.
    await clickButton("Remote viewer for Studio Mac", () => main);
    expect(openFederationWindow).toHaveBeenCalledExactlyOnceWith({
      target: remoteTarget,
      initialThread: remoteRef,
    });
    expect(addRemoteThreadPin).not.toHaveBeenCalled();

    // The card itself shows the thread here, added under the owner's name.
    await clickButton(/Matched on the peer/, () => main);
    await waitFor(() => expect(addRemoteThreadPin).toHaveBeenCalledExactlyOnceWith({
      ref: remoteRef,
      instanceLabel: "Studio Mac",
    }));
    expect(await screen.findByRole("heading", { level: 2, name: remoteThread.title }))
      .toBeInTheDocument();
    expect(openFederationWindow).toHaveBeenCalledTimes(1);
  });

  it("reuses cached thread history when reselecting an unchanged thread", async () => {
    const readThread = vi.fn(
      async ({
        backend,
        threadId,
      }: {
        backend: AppServerBackendKind;
        threadId: string;
      }) => ({
        backend,
        fetchedAt: Date.now(),
        threadId,
        replay: {
          entries: [
            {
              type: "message" as const,
              id: `${threadId}-message-1`,
              role: "assistant" as const,
              text: `Loaded ${threadId}`,
            },
          ],
          messages: [
            {
              id: `${threadId}-message-1`,
              role: "assistant" as const,
              text: `Loaded ${threadId}`,
            },
          ],
          pagination: {
            supportsPagination: false,
            hasPreviousPage: false,
          },
        },
      })
    );

    Object.defineProperty(window, "pwragent", {
      configurable: true,
      value: ownerApi({
        ping: () => "pong",
        listSkills: async () => ({
          backend: "codex" as const,
          fetchedAt: Date.now(),
          data: [],
        }),
        listBackends: async () => ({
          fetchedAt: Date.now(),
          backends: [
            {
              kind: "codex",
              label: "Codex app server",
              available: true,
              methods: ["thread/list", "thread/read", "turn/start"],
              capabilities: {
                listThreads: true,
                createThread: false,
                resumeThread: true,
                renameThread: false,
                readThread: true,
                startTurn: true,
                interruptTurn: true,
                steerTurn: false,
                transcriptPagination: true,
                toolUse: false,
                approvalRequests: false,
                multiDirectoryThreads: true,
              },
              executionModes: [
                {
                  mode: "default",
                  label: "Default Access",
                  available: true,
                  isDefault: true,
                },
                {
                  mode: "full-access",
                  label: "Full Access",
                  available: true,
                },
              ],
            },
          ],
        }),
        getNavigationSnapshot: async () => ({
          backend: "all" as const,
          fetchedAt: Date.now(),
          unchanged: false,
          inboxThreadKeys: ["codex:thread-1"],
          threads: [
            {
              id: "thread-1",
              title: "First cached thread",
              titleSource: "explicit" as const,
              summary: "Cached first thread",
              source: "codex" as const,
              linkedDirectories: [],
              inbox: {
                inInbox: true,
                reason: "new-thread" as const,
              },
              updatedAt: 3_000,
            },
            {
              id: "thread-2",
              title: "Second cached thread",
              titleSource: "explicit" as const,
              summary: "Cached second thread",
              source: "codex" as const,
              linkedDirectories: [],
              inbox: {
                inInbox: false,
              },
              updatedAt: 2_000,
            },
          ],
        }),
        markThreadSeen: async ({
          backend,
          threadId,
        }: {
          backend: AppServerBackendKind;
          threadId: string;
        }) => ({
          backend,
          threadId,
          seenAt: Date.now(),
        }),
        onAgentEvent: () => () => undefined,
        onWindowFocus: () => () => undefined,
        platform: "darwin",
        readThread,
        versions: {
          electron: "41.2.1",
        },
      }),
    });

    await renderApp();

    await screen.findByRole("heading", {
      level: 2,
      name: "First cached thread",
    });

    await waitFor(() => {
      expect(readThread).toHaveBeenCalledTimes(1);
    });
    expect(readThread).toHaveBeenNthCalledWith(1, {
      backend: "codex",
      display: { resource: "transcript", deferReasoningBodies: true, deferCommandOutput: true },
      limit: 5,
      threadId: "thread-1",
    });

    fireEvent.click(screen.getByRole("button", { name: /Second cached thread/i }));

    await screen.findByRole("heading", {
      level: 2,
      name: "Second cached thread",
    });

    await waitFor(() => {
      expect(readThread).toHaveBeenCalledTimes(2);
    });
    expect(readThread).toHaveBeenNthCalledWith(2, {
      backend: "codex",
      display: { resource: "transcript", deferReasoningBodies: true, deferCommandOutput: true },
      limit: 5,
      threadId: "thread-2",
    });

    fireEvent.click(screen.getByRole("button", { name: /First cached thread/i }));

    await screen.findByRole("heading", {
      level: 2,
      name: "First cached thread",
    });

    expect(readThread).toHaveBeenCalledTimes(2);
  });

  it.each([".thread-row__open", ".thread-row", ".thread-row__chips", ".thread-row__status-indicator"].flatMap((clickSurface) => [
    { clickSurface, deferDetail: false, rapid: false },
    { clickSurface, deferDetail: true, rapid: false },
    { clickSurface, deferDetail: false, rapid: true },
  ]))("keeps rename focused after a native double-click from $clickSurface with deferred detail=$deferDetail, rapid=$rapid", async ({ clickSurface, deferDetail, rapid }) => {
    const detailReady = createDeferred<void>();
    const deliveredDetail = vi.fn();
    const threads = ["First thread", "Double-click thread"].map((title, index) => ({
      id: `thread-${index + 1}`,
      title,
      titleSource: "explicit" as const,
      source: "codex" as const,
      threadStatus: "active" as const,
      linkedDirectories: [],
      inbox: { inInbox: true, reason: "new-thread" as const },
      updatedAt: 3_000 - index,
    }));
    Object.defineProperty(window, "pwragent", {
      configurable: true,
      value: ownerApi({
        ping: () => "pong",
        listSkills: async () => ({ backend: "codex", fetchedAt: Date.now(), data: [] }),
        listBackends: async () => ({
          fetchedAt: Date.now(),
          backends: [{
            kind: "codex",
            label: "Codex app server",
            available: true,
            methods: ["thread/list", "thread/read", "turn/start"],
            capabilities: {
              listThreads: true,
              createThread: false,
              resumeThread: true,
              renameThread: true,
              readThread: true,
              startTurn: true,
              interruptTurn: true,
              steerTurn: false,
              transcriptPagination: true,
              toolUse: false,
              approvalRequests: false,
              multiDirectoryThreads: true,
            },
            executionModes: [{ mode: "default", label: "Default Access", available: true, isDefault: true }],
          }],
        }),
        getNavigationSnapshot: async () => ({
          backend: "all",
          fetchedAt: Date.now(),
          unchanged: false,
          inboxThreadKeys: threads.map((thread) => `codex:${thread.id}`),
          directories: [],
          threads,
        }),
        markThreadSeen: async ({ backend, threadId }: { backend: AppServerBackendKind; threadId: string }) => ({
          backend, threadId, seenAt: Date.now(),
        }),
        onAgentEvent: () => () => undefined,
        onWindowFocus: () => () => undefined,
        platform: "darwin",
        readThread: async ({ backend, threadId }: { backend: AppServerBackendKind; threadId: string }) => ({
          backend,
          fetchedAt: Date.now(),
          threadId,
          replay: { entries: [], messages: [], pagination: { supportsPagination: false, hasPreviousPage: false } },
        }),
      }),
    });
    const api = (window as Window & { pwragent?: DesktopApi }).pwragent!;
    const readSelectedDetail = api.getNavigationSelectedDetail!;
    api.getNavigationSelectedDetail = async (...args) => {
      if (args[0].ref.threadId === "thread-2" && deferDetail) {
        await detailReady.promise;
      }
      const response = await readSelectedDetail(...args);
      if (args[0].ref.threadId === (rapid ? "thread-1" : "thread-2")) {
        deliveredDetail();
      }
      return response;
    };
    await renderThreadApp();
    await screen.findByRole("heading", { level: 2, name: "First thread" });
    const row = screen.getByRole("button", { name: rapid ? "First thread" : "Double-click thread" });
    const card = row.closest(".thread-row")!;
    await waitFor(() => expect(screen.getByRole("textbox", { name: "Reply" })).toBeEnabled());
    const click = (detail: number) => {
      // Resolve the current surface for each press as navigation publishes.
      const target = clickSurface === ".thread-row" ? card : card.querySelector<HTMLElement>(clickSurface)!;
      expect(target).toBeInTheDocument();
      act(() => {
        fireEvent.pointerDown(target, { pointerType: "mouse", button: 0 });
        fireEvent.mouseDown(target, { button: 0, detail });
        // jsdom does not apply the native mouse focus default. Lower row
        // surfaces blur the previous control; Sidebar focuses the open button.
        if (target === row) row.focus();
        else (document.activeElement as HTMLElement).blur();
        fireEvent.pointerUp(target, { pointerType: "mouse", button: 0 });
        fireEvent.mouseUp(target, { button: 0, detail });
        fireEvent.click(target, { button: 0, detail });
      });
      return target;
    };
    click(1);
    if (!rapid) {
      await screen.findByRole("heading", { level: 2, name: "Double-click thread" });
    }
    if (!deferDetail && !rapid) {
      await waitFor(() => expect(screen.getByRole("textbox", { name: "Reply" })).toHaveFocus());
    }
    expect(screen.queryByRole("textbox", { name: "Thread name" })).toBeNull();
    const target = click(2);
    fireEvent.doubleClick(target, { button: 0, detail: 2 });
    const input = screen.getByRole("textbox", { name: "Thread name" });
    expect(input).toHaveFocus();
    act(() => detailReady.resolve());
    await waitFor(() => expect(deliveredDetail).toHaveBeenCalled());
    await waitFor(() => expect(screen.getByRole("textbox", { name: "Reply" })).toBeEnabled());
    await act(async () => {
      await new Promise((resolve) => requestAnimationFrame(resolve));
    });
    expect(input).toHaveFocus();

    fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.queryByRole("textbox", { name: "Thread name" })).toBeNull();
    // Returning to the origin after closing must not revive the canceled request.
    act(() => row.focus());
    await act(async () => {
      await new Promise((resolve) => requestAnimationFrame(resolve));
    });
    expect(row).toHaveFocus();
  });

  // ⌘K, a query, Enter: the operator picked a thread to work in, so the
  // keyboard lands in its composer. The palette used to hand focus back to
  // whatever opened it, which is the previous thread's composer (replaced by
  // the switch) or nothing, leaving the next keystroke nowhere.
  it.each([
    { opener: "previous composer", deferDetail: false },
    { opener: "previous composer", deferDetail: true },
    { opener: "nothing", deferDetail: false },
  ])("focuses the jumped-to thread's composer after ⌘K from $opener, deferred detail=$deferDetail", async ({ opener, deferDetail }) => {
    const detailReady = createDeferred<void>();
    const threads = ["First thread", "Jump target"].map((title, index) => ({
      id: `thread-${index + 1}`,
      title,
      titleSource: "explicit" as const,
      source: "codex" as const,
      threadStatus: "active" as const,
      linkedDirectories: [],
      inbox: { inInbox: true, reason: "new-thread" as const },
      updatedAt: 3_000 - index,
    }));
    Object.defineProperty(window, "pwragent", {
      configurable: true,
      value: ownerApi({
        ping: () => "pong",
        listSkills: async () => ({ backend: "codex", fetchedAt: Date.now(), data: [] }),
        listBackends: async () => ({
          fetchedAt: Date.now(),
          backends: [{
            kind: "codex",
            label: "Codex app server",
            available: true,
            methods: ["thread/list", "thread/read", "turn/start"],
            capabilities: {
              listThreads: true,
              createThread: false,
              resumeThread: true,
              renameThread: true,
              readThread: true,
              startTurn: true,
              interruptTurn: true,
              steerTurn: false,
              transcriptPagination: true,
              toolUse: false,
              approvalRequests: false,
              multiDirectoryThreads: true,
            },
            executionModes: [{ mode: "default", label: "Default Access", available: true, isDefault: true }],
          }],
        }),
        getNavigationSnapshot: async () => ({
          backend: "all",
          fetchedAt: Date.now(),
          unchanged: false,
          inboxThreadKeys: threads.map((thread) => `codex:${thread.id}`),
          directories: [],
          threads,
        }),
        markThreadSeen: async ({ backend, threadId }: { backend: AppServerBackendKind; threadId: string }) => ({
          backend, threadId, seenAt: Date.now(),
        }),
        onAgentEvent: () => () => undefined,
        onWindowFocus: () => () => undefined,
        platform: "darwin",
        readThread: async ({ backend, threadId }: { backend: AppServerBackendKind; threadId: string }) => ({
          backend,
          fetchedAt: Date.now(),
          threadId,
          replay: { entries: [], messages: [], pagination: { supportsPagination: false, hasPreviousPage: false } },
        }),
      }),
    });
    const api = (window as Window & { pwragent?: DesktopApi }).pwragent!;
    const readSelectedDetail = api.getNavigationSelectedDetail!;
    api.getNavigationSelectedDetail = async (...args) => {
      if (args[0].ref.threadId === "thread-2" && deferDetail) {
        await detailReady.promise;
      }
      return readSelectedDetail(...args);
    };
    // jsdom has no scrollIntoView, and the jump reveals the row with it.
    const descriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollIntoView");
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
      configurable: true,
      value: vi.fn(),
    });
    onTestFinished(() => {
      if (descriptor) Object.defineProperty(HTMLElement.prototype, "scrollIntoView", descriptor);
      else delete (HTMLElement.prototype as { scrollIntoView?: unknown }).scrollIntoView;
    });
    await renderThreadApp();
    await screen.findByRole("heading", { level: 2, name: "First thread" });
    await waitFor(() => expect(screen.getByRole("textbox", { name: "Reply" })).toBeEnabled());
    if (opener === "previous composer") {
      act(() => screen.getByRole("textbox", { name: "Reply" }).focus());
    } else {
      act(() => (document.activeElement as HTMLElement | null)?.blur());
    }

    fireEvent.keyDown(window, { metaKey: true, code: "KeyK", key: "k" });
    const dialog = await screen.findByRole("dialog", { name: "Jump to thread or project" });
    const field = within(dialog).getByRole("combobox", { name: "Jump to thread or project" });
    await waitFor(() => expect(field).toHaveFocus());
    fireEvent.change(field, { target: { value: "Jump target" } });
    await within(dialog).findByRole("row", { name: /Jump target/ });
    await act(async () => {
      fireEvent.keyDown(field, { key: "Enter" });
    });
    expect(screen.queryByRole("dialog", { name: "Jump to thread or project" })).toBeNull();
    await screen.findByRole("heading", { level: 2, name: "Jump target" });
    if (deferDetail) {
      act(() => detailReady.resolve());
    }
    await waitFor(() => expect(screen.getByRole("textbox", { name: "Reply" })).toHaveFocus());
  });

  it.each(["ready", "pending"])("skips the archived thread after automatic fallback with %s selected detail", async (detailState) => {
    const bDetail = createDeferred<void>();
    const listeners = new Set<(event: AgentEvent) => void>();
    const threads = ["c", "a", "b"].map((id, index) => ({
      id, title: `History fixture ${id.toUpperCase()}`, titleSource: "explicit" as const,
      source: "codex" as const, linkedDirectories: [], inbox: { inInbox: true }, updatedAt: 3000 - index,
    }));
    const readThread = vi.fn(async ({ backend, threadId }: { backend: AppServerBackendKind; threadId: string }) => ({
      backend, threadId, fetchedAt: 1,
      replay: { entries: [], messages: [], pagination: { supportsPagination: false, hasPreviousPage: false } },
    }));
    const api = ownerApi({
      getNavigationSnapshot: async () => ({ backend: "all", fetchedAt: 1, unchanged: false,
        inboxThreadKeys: threads.map((thread) => `codex:${thread.id}`), threads, directories: [],
      }),
      onAgentEvent: (listener: (event: AgentEvent) => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      readThread,
    });
    const readSelectedDetail = api.getNavigationSelectedDetail!;
    const selectedDetail = vi.fn<NonNullable<DesktopApi["getNavigationSelectedDetail"]>>(async (...args) => {
      // Deliberately ignore cancellation: a late provider reply must not
      // select B again or put it back in history after the archive fallback.
      if (detailState === "pending" && args[0].ref.threadId === "b") await bDetail.promise;
      return readSelectedDetail(...args);
    });
    api.getNavigationSelectedDetail = selectedDetail;
    Object.defineProperty(window, "pwragent", { configurable: true, value: api });
    await renderThreadApp();
    const content = within(screen.getByRole("main"));
    const sidebar = within(screen.getByRole("complementary", { name: "Threads" }));
    await content.findByRole("heading", { level: 2, name: "History fixture C" });
    for (const id of ["A", "B"]) {
      fireEvent.click(sidebar.getByRole("button", { name: `History fixture ${id}` }));
      await content.findByRole("heading", { level: 2, name: `History fixture ${id}` });
    }
    await waitFor(() => expect(screen.getByTestId("history-nav-back")).toHaveAttribute(
      "aria-description", "History fixture A",
    ));
    act(() => {
      for (const listener of listeners) listener({ backend: "codex", notification: {
        method: "thread/archived", params: { threadId: "b" },
      } });
    });
    await content.findByRole("heading", { level: 2, name: "History fixture C" });
    act(() => bDetail.resolve());
    // The fallback has committed before Back is pressed. It must skip B
    // without starting a stale provider/detail lookup or showing no selection.
    await flushReactUpdates();
    selectedDetail.mockClear();
    readThread.mockClear();
    fireEvent.click(screen.getByTestId("history-nav-back"));
    await content.findByRole("heading", { level: 2, name: "History fixture A" });
    expect(selectedDetail.mock.calls.some(([request]) => request.ref.threadId === "b")).toBe(false);
    expect(readThread.mock.calls.some(([request]) => request.threadId === "b")).toBe(false);
    expect(content.queryByText("Select a thread")).toBeNull();
    fireEvent.click(screen.getByTestId("history-nav-forward"));
    await content.findByRole("heading", { level: 2, name: "History fixture C" });
  });

  it.each(["title button", "row padding"])("walks back and forward across threads and search after %s clicks", async (clickSurface) => {
    // Headings and the history cursor commit separately. Observe both history
    // destinations before the next action consumes or replaces their entries.
    const waitForHistory = async (back?: string, forward?: string): Promise<void> => {
      await waitFor(() => {
        const history = within(historyControls());
        for (const [name, destination] of [["Back", back], ["Forward", forward]] as const) {
          const button = history.getByRole("button", { name });
          if (destination === undefined) {
            expect(button).toBeDisabled();
          } else {
            expect(button).toBeEnabled();
            expect(button).toHaveAttribute("aria-description", destination);
          }
        }
      });
    };
    const secondThreadReady = createDeferred<void>();
    const deliveredSecondThread = vi.fn();
    const searchThreads = vi.fn(async () => ({
      backend: "all" as const,
      contentMode: "available" as const,
      fetchedAt: Date.now(),
      filters: { backend: "all" as const, includeArchived: false },
      query: "history",
      results: [
        {
          backend: "codex" as const,
          confidence: "high" as const,
          identityKey: "codex:thread-1",
          linkedDirectories: [],
          matchReasons: [{ kind: "exact_title" as const }],
          score: 90,
          snippets: [
            {
              scope: "provider_content" as const,
              text: "Opened from search.",
            },
          ],
          source: "codex" as const,
          threadId: "thread-1",
          title: "First cached thread",
        },
      ],
      searchedScopes: ["metadata" as const],
      semanticMode: "disabled" as const,
      unavailableScopes: [],
    }));

    Object.defineProperty(window, "pwragent", {
      configurable: true,
      value: ownerApi({
        ping: () => "pong",
        listSkills: async () => ({
          backend: "codex" as const,
          fetchedAt: Date.now(),
          data: [],
        }),
        listBackends: async () => ({
          fetchedAt: Date.now(),
          backends: [
            {
              kind: "codex",
              label: "Codex app server",
              available: true,
              methods: ["thread/list", "thread/read", "turn/start"],
              capabilities: {
                listThreads: true,
                createThread: false,
                resumeThread: true,
                renameThread: false,
                readThread: true,
                startTurn: true,
                interruptTurn: true,
                steerTurn: false,
                transcriptPagination: true,
                toolUse: false,
                approvalRequests: false,
                multiDirectoryThreads: true,
              },
              executionModes: [
                {
                  mode: "default",
                  label: "Default Access",
                  available: true,
                  isDefault: true,
                },
              ],
            },
          ],
        }),
        getNavigationSnapshot: async () => ({
          backend: "all" as const,
          fetchedAt: Date.now(),
          unchanged: false,
          inboxThreadKeys: ["codex:thread-1"],
          directories: [],
          threads: [
            {
              id: "thread-1",
              title: "First cached thread",
              titleSource: "explicit" as const,
              summary: "Cached first thread",
              source: "codex" as const,
              linkedDirectories: [],
              inbox: {
                inInbox: true,
                reason: "new-thread" as const,
              },
              updatedAt: 3_000,
            },
            {
              id: "thread-2",
              title: "Second cached thread",
              titleSource: "explicit" as const,
              summary: "Cached second thread",
              source: "codex" as const,
              linkedDirectories: [],
              inbox: {
                inInbox: false,
              },
              updatedAt: 2_000,
            },
            // Control names are also valid thread titles. Keep queries in
            // their owning surface instead of scanning every shell button.
            ...["Back", "Forward", "Search"].map((title, index) => ({
              id: `control-title-${index}`,
              title,
              titleSource: "explicit" as const,
              source: "codex" as const,
              linkedDirectories: [],
              inbox: { inInbox: false },
              updatedAt: 1_000 - index,
            })),
          ],
        }),
        markThreadSeen: async ({
          backend,
          threadId,
        }: {
          backend: AppServerBackendKind;
          threadId: string;
        }) => ({
          backend,
          threadId,
          seenAt: Date.now(),
        }),
        onAgentEvent: () => () => undefined,
        onWindowFocus: () => () => undefined,
        platform: "darwin",
        readThread: async ({
          backend,
          threadId,
        }: {
          backend: AppServerBackendKind;
          threadId: string;
        }) => ({
          backend,
          fetchedAt: Date.now(),
          threadId,
          replay: {
            entries: [],
            messages: [],
            pagination: {
              supportsPagination: false,
              hasPreviousPage: false,
            },
          },
        }),
        searchThreads,
        versions: {
          electron: "41.2.1",
        },
      }),
    });

    const api = (window as Window & { pwragent?: DesktopApi }).pwragent!;
    const readSelectedDetail = api.getNavigationSelectedDetail!;
    api.getNavigationSelectedDetail = async (...args) => {
      if (args[0].ref.threadId === "thread-2") {
        await secondThreadReady.promise;
      }
      const response = await readSelectedDetail(...args);
      if (args[0].ref.threadId === "thread-2") {
        deliveredSecondThread();
      }
      return response;
    };
    await renderThreadApp();
    const main = screen.getByRole("main");
    const content = within(main);
    const sidebar = within(screen.getByRole("complementary", { name: "Threads" }));
    // Reacquire the controls: search and thread headers replace one another.
    const historyControls = () => content.getByRole("group", { name: "History navigation" });

    await content.findByRole("heading", {
      level: 2,
      name: "First cached thread",
    });

    // Nowhere to go yet — the auto-selected first thread is the only entry.
    expect(within(historyControls()).getByRole("button", { name: "Back" })).toBeDisabled();
    expect(within(historyControls()).getByRole("button", { name: "Forward" })).toBeDisabled();

    const secondRow = sidebar.getByRole("button", { name: /Second cached thread/i });
    act(() => {
      secondRow.focus();
      fireEvent.pointerDown(secondRow, { pointerType: "mouse", button: 0 });
      fireEvent.pointerUp(secondRow, { pointerType: "mouse", button: 0 });
      fireEvent.click(secondRow, { detail: 1 });
    });
    await content.findByRole("heading", {
      level: 2,
      name: "Second cached thread",
    });
    // Moving away cancels the pending request even when the operator returns
    // to its originating row before configuration becomes ready.
    act(() => {
      sidebar.getByRole("button", { name: /First cached thread/i }).focus();
      secondRow.focus();
      secondThreadReady.resolve();
    });
    await waitFor(() => expect(deliveredSecondThread).toHaveBeenCalled());
    await act(async () => {
      await new Promise((resolve) => requestAnimationFrame(resolve));
      await new Promise((resolve) => requestAnimationFrame(resolve));
    });
    expect(secondRow).toHaveFocus();

    // A new mouse click on the ready thread still hands off focus.
    act(() => {
      const target = clickSurface === "title button" ? secondRow : secondRow.closest(".thread-row")!;
      fireEvent.pointerDown(target, { pointerType: "mouse", button: 0 });
      // jsdom does not perform the browser's default pointer focus action.
      // Clicking non-focusable row padding drops focus from the old control.
      if (target !== secondRow) secondRow.blur();
      fireEvent.pointerUp(target, { pointerType: "mouse", button: 0 });
      fireEvent.click(target, { detail: 1 });
    });
    await waitFor(() => expect(content.getByRole("textbox", { name: "Reply" })).toHaveFocus());
    await waitForHistory("First cached thread");

    // Search unmounts Composer. Keyboard history must not replay the handled
    // mouse request when it mounts again, even with a sidebar row focused.
    await clickButton("Search threads");
    await content.findByRole("heading", { level: 2, name: "Search" });
    await waitForHistory("Second cached thread");
    act(() => {
      secondRow.focus();
      fireEvent.keyDown(window, { metaKey: true, code: "BracketLeft", key: "[" });
    });
    await content.findByRole("heading", { level: 2, name: "Second cached thread" });
    await content.findByRole("textbox", { name: "Reply" });
    await act(async () => {
      await new Promise((resolve) => requestAnimationFrame(resolve));
      await new Promise((resolve) => requestAnimationFrame(resolve));
    });
    expect(secondRow).toHaveFocus();
    await waitForHistory("First cached thread", "Search");

    // Search, then open the result (thread 1).
    await clickButton("Search threads");
    await waitForHistory("Second cached thread");
    fireEvent.change(content.getByRole("combobox", { name: "Search threads" }), {
      target: { value: "history" },
    });
    await clickButton("Search", () => main);
    await content.findByText("Opened from search.");
    await clickButton(/Opened from search/, () => main);
    await content.findByRole("heading", {
      level: 2,
      name: "First cached thread",
    });
    await waitForHistory("Search");

    // Back lands on search with the results still populated — no re-query.
    await clickButton("Back", historyControls);
    await content.findByRole("heading", { level: 2, name: "Search" });
    await waitForHistory("Second cached thread", "First cached thread");
    expect(content.getByText("Opened from search.")).toBeInTheDocument();
    expect(searchThreads).toHaveBeenCalledTimes(1);

    // Back again: the thread we were reading before opening search.
    await clickButton("Back", historyControls);
    await content.findByRole("heading", {
      level: 2,
      name: "Second cached thread",
    });
    await waitForHistory("First cached thread", "Search");

    // Back to the start, where the affordance bottoms out.
    await clickButton("Back", historyControls);
    await content.findByRole("heading", {
      level: 2,
      name: "First cached thread",
    });
    await waitForHistory(undefined, "Second cached thread");

    await clickButton("Forward", historyControls);
    await content.findByRole("heading", {
      level: 2,
      name: "Second cached thread",
    });
    await waitForHistory("First cached thread", "Search");

    // The window-level chord (⌘[) and the mouse thumb buttons drive the
    // same history.
    await act(async () => {
      fireEvent.keyDown(window, {
        metaKey: true,
        code: "BracketLeft",
        key: "[",
      });
      await Promise.resolve();
    });
    await content.findByRole("heading", {
      level: 2,
      name: "First cached thread",
    });
    await waitForHistory(undefined, "Second cached thread");

    await act(async () => {
      fireEvent.mouseUp(window, { button: 4 });
      await Promise.resolve();
    });
    await content.findByRole("heading", {
      level: 2,
      name: "Second cached thread",
    });
    await waitForHistory("First cached thread", "Search");
  });

  it.each(["", "Keep this configured project draft."])("restores an unsubmitted project launchpad through refreshes (draft: %j)", async (draft) => {
    const listeners = new Set<(event: AgentEvent) => void>();
    let activityRevision = 0;
    const directoryKey = "directory:/Users/fixture-user/pwrdrvr/PwrAgent";
    let launchpad = {
      directoryKey,
      directoryKind: "directory" as const,
      directoryLabel: "PwrAgent",
      directoryPath: "/Users/fixture-user/pwrdrvr/PwrAgent",
      backend: "codex" as const,
      executionMode: "full-access" as const,
      prompt: "",
      workMode: "worktree" as const,
      branchName: "feature/history-launchpad",
      createdAt: 1,
      updatedAt: 1,
    };
    const ensureDirectoryLaunchpad = vi.fn(
      async ({ directoryKey: ensuredDirectoryKey }: { directoryKey: string }) => {
        launchpad = {
          ...launchpad,
          directoryKey: ensuredDirectoryKey,
        };
        return {
          launchpad,
          defaults: {
            backend: "codex" as const,
            executionMode: "default" as const,
          },
        };
      },
    );
    const updateDirectoryLaunchpad = vi.fn(
      async ({
        directoryKey: updatedDirectoryKey,
        patch,
      }: {
        directoryKey: string;
        patch: Record<string, unknown>;
      }) => {
        launchpad = {
          ...launchpad,
          directoryKey: updatedDirectoryKey,
          ...patch,
          updatedAt: launchpad.updatedAt + 1,
        };
        return {
          launchpad,
          defaults: {
            backend: "codex" as const,
            executionMode: "default" as const,
          },
        };
      },
    );

    Object.defineProperty(window, "pwragent", {
      configurable: true,
      value: ownerApi({
        ping: () => "pong",
        listSkills: async () => ({
          backend: "codex" as const,
          fetchedAt: Date.now(),
          data: [],
        }),
        listBackends: async () => ({
          fetchedAt: Date.now(),
          backends: [
            {
              kind: "codex",
              label: "Codex app server",
              available: true,
              methods: ["thread/list", "thread/read", "turn/start"],
              capabilities: {
                listThreads: true,
                createThread: true,
                resumeThread: true,
                renameThread: false,
                readThread: true,
                startTurn: true,
                interruptTurn: true,
                steerTurn: false,
                transcriptPagination: true,
                toolUse: false,
                approvalRequests: false,
                multiDirectoryThreads: true,
              },
              executionModes: [
                {
                  mode: "default",
                  label: "Default Access",
                  available: true,
                  isDefault: true,
                },
                {
                  mode: "full-access",
                  label: "Full Access",
                  available: true,
                },
              ],
            },
          ],
        }),
        getNavigationSnapshot: async () => ({
          backend: "all" as const,
          fetchedAt: Date.now(),
          unchanged: false,
          inboxThreadKeys: ["codex:thread-1", "codex:thread-2"],
          threads: [
            ...Array.from({ length: 5 }, (_, index) => ({
              id: `working-${index}`, title: `Working thread ${index}`, titleSource: "explicit" as const,
              source: "codex" as const,
              linkedDirectories: [{ id: directoryKey, label: "PwrAgent", kind: "local" as const,
                path: "/Users/fixture-user/pwrdrvr/PwrAgent" }],
              inbox: { inInbox: false },
              threadStatus: activityRevision % 2 ? "idle" as const : "active" as const,
              updatedAt: 800 + activityRevision + index,
            })),
            {
              id: "thread-1",
              title: "First project thread",
              titleSource: "explicit" as const,
              source: "codex" as const,
              linkedDirectories: [
                {
                  id: "/Users/fixture-user/pwrdrvr/PwrAgent",
                  label: "PwrAgent",
                  path: "/Users/fixture-user/pwrdrvr/PwrAgent",
                  kind: "local" as const,
                },
              ],
              inbox: {
                inInbox: true,
                reason: "new-thread" as const,
              },
              updatedAt: 1_000,
            },
            {
              id: "thread-2",
              title: "Second project thread",
              titleSource: "explicit" as const,
              source: "codex" as const,
              linkedDirectories: [
                {
                  id: "/Users/fixture-user/pwrdrvr/PwrAgent",
                  label: "PwrAgent",
                  path: "/Users/fixture-user/pwrdrvr/PwrAgent",
                  kind: "local" as const,
                },
              ],
              inbox: {
                inInbox: true,
                reason: "new-thread" as const,
              },
              updatedAt: 900,
            },
          ],
          directories: [
            {
              key: directoryKey,
              kind: "directory" as const,
              label: "PwrAgent",
              path: "/Users/fixture-user/pwrdrvr/PwrAgent",
              threadKeys: ["codex:thread-1", "codex:thread-2"],
              needsAttentionCount: 2,
            },
          ],
          launchpadDefaults: {
            backend: "codex" as const,
            executionMode: "default" as const,
          },
        }),
        markThreadSeen: async ({
          backend,
          threadId,
        }: {
          backend: "codex";
          threadId: string;
        }) => ({
          backend,
          threadId,
          seenAt: Date.now(),
        }),
        onAgentEvent: (listener: (event: AgentEvent) => void) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        onWindowFocus: () => () => undefined,
        readThread: async ({
          backend,
          threadId,
        }: {
          backend: "codex";
          threadId: string;
        }) => ({
          backend,
          fetchedAt: Date.now(),
          threadId,
          replay: {
            entries: [],
            messages: [],
            pagination: {
              supportsPagination: false,
              hasPreviousPage: false,
            },
          },
        }),
        ensureDirectoryLaunchpad,
        updateDirectoryLaunchpad,
        platform: "darwin",
        versions: {
          electron: "41.2.1",
        },
      }),
    });

    const api = getDesktopApi()!;
    const readQueryPage = api.getNavigationQueryPage!;
    let holdRefresh = false;
    const pendingReads: Array<() => void> = [];
    const queryPage = vi.spyOn(api, "getNavigationQueryPage").mockImplementation(async (...args) => {
      const response = await readQueryPage(...args);
      if (holdRefresh) await new Promise<void>((resolve) => pendingReads.push(resolve));
      return response;
    });
    const refreshWorkingThreads = async (duringRefresh?: () => Promise<void>): Promise<void> => {
      holdRefresh = Boolean(duringRefresh);
      const previousReads = queryPage.mock.calls.length;
      activityRevision += 1;
      await act(async () => {
        for (let index = 0; index < 5; index += 1) {
          for (const listener of listeners) listener({ backend: "codex", notification: {
            method: "thread/status/changed",
            params: { threadId: `working-${index}`, status: { type: activityRevision % 2 ? "idle" : "active" } },
          } });
        }
      });
      await waitFor(() => expect(queryPage.mock.calls.length).toBeGreaterThan(previousReads));
      if (duringRefresh) {
        await waitFor(() => expect(pendingReads.length).toBeGreaterThan(0));
        await duringRefresh();
        holdRefresh = false;
        await act(async () => { pendingReads.splice(0).forEach((resolve) => resolve()); });
      }
      await flushReactUpdates();
    };
    await renderThreadApp();

    await screen.findByRole("heading", {
      level: 2,
      name: "First project thread",
    });
    fireEvent.click(
      screen.getByRole("tab", { name: /^Directories/ }),
    );
    await clickButton("Open new thread launchpad for PwrAgent");
    await screen.findByRole("heading", { level: 2, name: "New thread" });
    expect(
      await screen.findByRole("button", { name: "First project thread" }),
    ).toHaveAttribute("aria-pressed", "false");
    expect(
      await screen.findByRole("button", { name: "Second project thread" }),
    ).toHaveAttribute("aria-pressed", "false");

    const composer = screen.getByRole("textbox", { name: "New thread" });
    if (draft) pasteComposerText(composer, draft);
    await waitFor(() => {
      expect(getComposerValueHost(composer)).toHaveAttribute(
        "data-value",
        draft,
      );
    });

    await refreshWorkingThreads();

    // An unsubmitted composer remains a Forward destination while the
    // operator goes Back to copy something from the previous thread.
    await waitFor(() => {
      expect(screen.getByTestId("history-nav-back")).toHaveAttribute(
        "aria-description", "First project thread",
      );
    });
    await refreshWorkingThreads(async () => {
      await clickButton("Back");
      await screen.findByRole("heading", { level: 2, name: "First project thread" });
    });
    await refreshWorkingThreads();
    await waitFor(() => {
      expect(screen.getByTestId("history-nav-forward")).toHaveAttribute(
        "aria-description", "New thread in PwrAgent",
      );
      expect(screen.getByTestId("history-nav-forward")).toBeEnabled();
    });
    await clickButton("Forward");
    await screen.findByRole("heading", { level: 2, name: "New thread" });
    expect(
      getComposerValueHost(screen.getByRole("textbox", { name: "New thread" })),
    ).toHaveAttribute("data-value", draft);

    // Opening another thread appends it after the composer, even when the
    // operator opened it from an older position in history.
    await clickButton("Back");
    await screen.findByRole("heading", { level: 2, name: "First project thread" });
    await clickButton("Second project thread");
    await screen.findByRole("heading", { level: 2, name: "Second project thread" });
    await waitFor(() => {
      expect(screen.getByTestId("history-nav-forward")).toBeDisabled();
      expect(screen.getByTestId("history-nav-back")).toHaveAttribute(
        "aria-description", "New thread in PwrAgent",
      );
    });
    await clickButton("Back");
    await screen.findByRole("heading", { level: 2, name: "New thread" });
    expect(getComposerValueHost(screen.getByRole("textbox", { name: "New thread" })))
      .toHaveAttribute("data-value", draft);

    await clickButton(/Second project thread/i);
    await screen.findByRole("heading", {
      level: 2,
      name: "Second project thread",
    });
    // The heading and the history cursor commit separately. Wait for history
    // to record the destination before consuming its Back entry.
    await waitFor(() => {
      expect(screen.getByTestId("history-nav-back")).toHaveAttribute(
        "aria-description",
        "New thread in PwrAgent",
      );
    });
    await clickButton("Back");

    await screen.findByRole("heading", { level: 2, name: "New thread" });
    expect(
      getComposerValueHost(screen.getByRole("textbox", { name: "New thread" })),
    ).toHaveAttribute("data-value", draft);
    expect(screen.getByRole("button", { name: /^Access: / })).toHaveAccessibleName("Access: Full Access");
    expect(ensureDirectoryLaunchpad).toHaveBeenCalledTimes(1);

    await waitFor(() => {
      expect(screen.getByTestId("history-nav-back")).toHaveAttribute(
        "aria-description",
        "First project thread",
      );
    });
    await clickButton("Cancel");
    await screen.findByRole("heading", {
      level: 2,
      name: "First project thread",
    });
    expect(
      await screen.findByRole("button", { name: "First project thread" }),
    ).toHaveAttribute("aria-pressed", "true");

    // Opening a sub-thread composer from an unselected row must remember that
    // row as its source. Cancel returns there directly instead of consuming
    // history and restoring the unrelated thread that was previously open.
    fireEvent.contextMenu(
      await screen.findByRole("button", { name: "Second project thread" }),
    );
    fireEvent.click(
      await screen.findByRole("menuitem", { name: "Sub-thread in This Directory" }),
    );
    await screen.findByRole("heading", { level: 2, name: "New sub-thread" });
    expect(
      await screen.findByRole("button", { name: "First project thread" }),
    ).toHaveAttribute("aria-pressed", "false");
    expect(
      await screen.findByRole("button", { name: "Second project thread" }),
    ).toHaveAttribute("aria-pressed", "false");
    // The selection has a row: the draft, under the thread it came from.
    expect(
      await screen.findByRole("button", { name: "New sub-thread draft, under Second project thread" }),
    ).toHaveAttribute("aria-pressed", "true");

    await clickButton("Cancel");
    await screen.findByRole("heading", {
      level: 2,
      name: "Second project thread",
    });
    expect(
      await screen.findByRole("button", { name: "Second project thread" }),
    ).toHaveAttribute("aria-pressed", "true");
    expect(screen.queryByRole("button", { name: /sub-thread draft/ })).not.toBeInTheDocument();
  });

  // The desktop API a mounted thread shell needs: Codex threads in the
  // Inbox, seen marks echoed back, and no live events. `api` adds what a
  // test drives; `threads` is read on every snapshot, so a rename shows.
  function installCodexThreadShell(params: {
    threads: () => Array<{ id: string; title: string; summary?: string; updatedAt: number }>;
    api: object;
  }): void {
    Object.defineProperty(window, "pwragent", {
      configurable: true,
      value: ownerApi({
        copyText: async () => undefined,
        ping: () => "pong",
        getNavigationSnapshot: async () => {
          const threads = params.threads();
          return {
            backend: "all" as const,
            fetchedAt: Date.now(),
            unchanged: false,
            inboxThreadKeys: threads.map((thread) => `codex:${thread.id}`),
            threads: threads.map((thread) => ({
              ...thread,
              titleSource: "explicit" as const,
              source: "codex" as const,
              executionMode: "default" as const,
              linkedDirectories: [],
              inbox: {
                inInbox: true,
                reason: "new-thread" as const,
              },
            })),
            directories: [],
            launchpadDefaults: {
              backend: "codex" as const,
              executionMode: "default" as const,
            },
          };
        },
        markThreadSeen: async ({
          backend,
          threadId,
        }: {
          backend: AppServerBackendKind;
          threadId: string;
        }) => ({
          backend,
          threadId,
          seenAt: Date.now(),
        }),
        onAgentEvent: () => () => undefined,
        onWindowFocus: () => () => undefined,
        platform: "darwin",
        ...params.api,
      }),
    });
  }

  // One Codex thread whose backend renames, reflected by the next snapshot.
  function installRenamableThreadFixture() {
    let threadTitle = "Build Codex client";
    const renameThread = vi.fn(
      async ({ name }: { backend: "codex"; threadId: string; name: string }) => {
        threadTitle = name;
        return {
          backend: "codex" as const,
          threadId: "thread-1",
          renamedAt: Date.now(),
        };
      }
    );
    const readThread = vi.fn(async () => ({
      backend: "codex" as const,
      fetchedAt: Date.now(),
      threadId: "thread-1",
      replay: {
        entries: [],
        messages: [],
        pagination: {
          supportsPagination: false,
          hasPreviousPage: false,
        },
      },
    }));

    installCodexThreadShell({
      threads: () => [{
        id: "thread-1",
        title: threadTitle,
        summary: "Wire the app-server transport and list threads",
        updatedAt: 2_000,
      }],
      api: {
        listSkills: async () => ({
          backend: "codex" as const,
          fetchedAt: Date.now(),
          data: [],
        }),
        listBackends: async () => ({
          fetchedAt: Date.now(),
          backends: [
            {
              kind: "codex" as const,
              label: "Codex app server",
              available: true,
              methods: ["thread/list", "thread/read", "thread/name/set"],
              capabilities: {
                listThreads: true,
                createThread: false,
                resumeThread: true,
                renameThread: true,
                readThread: true,
                startTurn: true,
                interruptTurn: false,
                steerTurn: false,
                transcriptPagination: false,
                toolUse: false,
                approvalRequests: false,
                multiDirectoryThreads: true,
              },
              executionModes: [
                {
                  mode: "default" as const,
                  label: "Default Access",
                  available: true,
                  isDefault: true,
                },
              ],
            },
          ],
        }),
        readThread,
        renameThread,
      },
    });
    return { renameThread };
  }

  it("renames the selected thread from the sidebar actions menu", async () => {
    const { renameThread } = installRenamableThreadFixture();

    await renderThreadApp();

    await screen.findByRole("heading", {
      level: 2,
      name: "Build Codex client",
    });

    const browseSection = screen.getByRole("region", { name: "Thread browser" });
    fireEvent.click(
      within(browseSection).getByRole("button", { name: "Open thread actions" })
    );
    fireEvent.click(screen.getByRole("menuitem", { name: "Rename Thread" }));

    const input = within(browseSection).getByRole("textbox", { name: "Thread name" });
    fireEvent.change(input, { target: { value: "Renamed Codex client" } });
    fireEvent.keyDown(input, { key: "Enter" });

    expect(renameThread).toHaveBeenCalledWith({
      backend: "codex",
      threadId: "thread-1",
      name: "Renamed Codex client",
    });
    await screen.findByRole("heading", {
      level: 2,
      name: "Renamed Codex client",
    });
  });

  function installQuestionThreadFixture(questionThreadId: "thread-1" | "thread-2") {
    const question = {
      type: "message" as const,
      id: "call-question",
      role: "assistant" as const,
      text: "Which region should we deploy to?",
      delivery: "async" as const,
      questions: [{ title: "Which region should we deploy to?", options: null }],
    };
    const readThread = vi.fn(async ({ threadId }: { threadId: string }) => ({
      backend: "codex" as const,
      fetchedAt: Date.now(),
      threadId,
      replay: {
        entries: [
          { type: "message" as const, id: `${threadId}-ask`, role: "user" as const, text: "Ship it." },
          ...(threadId === questionThreadId ? [question] : []),
          { type: "message" as const, id: `${threadId}-done`, role: "assistant" as const, text: "Waiting on you." },
        ],
        messages: [],
        pagination: {
          supportsPagination: false,
          hasPreviousPage: false,
        },
      },
    }));

    installCodexThreadShell({
      threads: () => [
        { id: "thread-1", title: "Build Codex client", updatedAt: 2_000 },
        { id: "thread-2", title: "Deploy the gateway", updatedAt: 1_000 },
      ],
      api: {
        listBackends: async () => ({ fetchedAt: Date.now(), backends: [] }),
        listOperatorRequests: async () => ({
          serverRequests: [],
          questions: [{
            backend: "codex" as const,
            threadId: questionThreadId,
            messageId: question.id,
            questions: [{ title: "Which region should we deploy to?", options: [] }],
            createdAt: 1_500,
          }],
          seenKeys: [],
        }),
        readThread,
      },
    });

    // jsdom has no scrollIntoView. Record what the jump scrolls.
    const scrollIntoView = vi.fn<(this: HTMLElement) => void>();
    const descriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollIntoView");
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
      configurable: true,
      value: scrollIntoView,
    });
    onTestFinished(() => {
      if (descriptor) Object.defineProperty(HTMLElement.prototype, "scrollIntoView", descriptor);
      else delete (HTMLElement.prototype as { scrollIntoView?: unknown }).scrollIntoView;
    });
    return { scrollIntoView };
  }

  async function expectQuestionRevealed(scrollIntoView: { mock: { contexts: unknown[] } }): Promise<void> {
    await waitFor(() => {
      expect(document.querySelector("[data-entry-id=\"call-question\"]"))
        .toHaveAttribute("data-linked-message", "true");
    });
    const item = document.querySelector("[data-entry-id=\"call-question\"]");
    expect(scrollIntoView.mock.contexts).toContain(item?.firstElementChild);
  }

  it("opens another thread on its question from the sidebar Question chip", async () => {
    const { scrollIntoView } = installQuestionThreadFixture("thread-2");

    await renderApp();

    await screen.findByRole("heading", { level: 2, name: "Build Codex client" });
    const browseSection = screen.getByRole("region", { name: "Thread browser" });
    fireEvent.click(await within(browseSection).findByRole("button", {
      name: "Question: Which region should we deploy to?, unread",
    }));

    await screen.findByRole("heading", { level: 2, name: "Deploy the gateway" });
    await expectQuestionRevealed(scrollIntoView);
  });

  it("brings the selected thread back from Search on its question", async () => {
    const { scrollIntoView } = installQuestionThreadFixture("thread-1");

    await renderApp();

    await screen.findByRole("heading", { level: 2, name: "Build Codex client" });
    fireEvent.keyDown(window, {
      metaKey: true,
      shiftKey: true,
      code: "KeyF",
      key: "F",
    });
    await screen.findByRole("heading", { level: 2, name: "Search" });

    const browseSection = screen.getByRole("region", { name: "Thread browser" });
    fireEvent.click(await within(browseSection).findByRole("button", {
      name: "Question: Which region should we deploy to?, unread",
    }));

    await screen.findByRole("heading", { level: 2, name: "Build Codex client" });
    expect(screen.queryByRole("heading", { level: 2, name: "Search" })).not.toBeInTheDocument();
    await expectQuestionRevealed(scrollIntoView);
  });

  it("renames the open thread from its title strip on double-click", async () => {
    const { renameThread } = installRenamableThreadFixture();

    await renderThreadApp();

    const title = await screen.findByRole("heading", {
      level: 2,
      name: "Build Codex client",
    });
    fireEvent.doubleClick(title);
    const input = within(title).getByRole("textbox", { name: "Thread name" });
    expect(input).toHaveFocus();
    fireEvent.change(input, { target: { value: "Renamed in the title" } });
    fireEvent.keyDown(input, { key: "Enter" });

    expect(renameThread).toHaveBeenCalledWith({
      backend: "codex",
      threadId: "thread-1",
      name: "Renamed in the title",
    });
    await screen.findByRole("heading", {
      level: 2,
      name: "Renamed in the title",
    });
  });
});
