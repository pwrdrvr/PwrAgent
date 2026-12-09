import "@testing-library/jest-dom/vitest";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { BackendSummary } from "@pwragent/shared/contracts/backend";
import {
  FEDERATION_HEALTH_CHANGED_METHOD,
  type FederationConnectionState,
  type ReadFederationActivityResponse,
} from "@pwragent/shared/contracts/federation";
import type { NavigationSnapshot, NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { App } from "../App";
import { ThreadView } from "../features/thread-detail/ThreadView";
import { navigationOwnerApiFixture } from "../test/navigation-owner-api-fixture";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "../test/phase-probes";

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

afterEach(() => {
  cleanup();
  delete (window as { pwragent?: unknown }).pwragent;
});

function buildRemoteThreadFixture(params: {
  initialPeerStatus?: FederationConnectionState;
  initialRunning?: boolean;
  reconnectOnEnable?: boolean;
  omitPeerWhenStopped?: boolean;
}) {
  const listeners = new Set<(event: AgentEvent) => void>();
  let running = params.initialRunning ?? true;
  let peerStatus: FederationConnectionState = params.initialPeerStatus ?? "connected";
  const reconnectOnEnable = params.reconnectOnEnable ?? true;
  const omitPeerWhenStopped = params.omitPeerWhenStopped ?? false;
  const peerId = "harold-mbp-m2-max";
  const peerLabel = "Harold-MBP-M2-Max";
  const remoteTarget = { scope: "remote" as const, instanceId: peerId };

  const remoteThread: NavigationThreadSummary = {
    id: "thread-remote-1",
    source: "codex",
    title: "Eval: Geometric & interaction UI property tests",
    titleSource: "explicit",
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_100_000,
    projectKey: "/Users/harold/src/PwrAgnt",
    inbox: { inInbox: true },
    linkedDirectories: [
      {
        id: "/Users/harold/src/PwrAgnt",
        kind: "local",
        label: "PwrAgnt",
        path: "/Users/harold/src/PwrAgnt",
      },
    ],
    federation: {
      ref: {
        backend: "codex",
        threadId: "thread-remote-1",
        target: remoteTarget,
      },
      instanceLabel: peerLabel,
      peerStatus,
      capabilities: ["thread_navigation", "turn_control"],
    },
  };

  const snapshot = (): NavigationSnapshot => ({
    backend: "all",
    fetchedAt: 1_700_000_100_000,
    unchanged: false,
    directories: [],
    inboxThreadKeys: [`federation:${peerId}:codex:${remoteThread.id}`],
    launchpadDefaults: { backend: "codex", executionMode: "default" },
    threads: [
      {
        ...remoteThread,
        federation: {
          ...remoteThread.federation!,
          peerStatus,
        },
      },
    ],
  });

  const backends: BackendSummary[] = [
    {
      kind: "codex",
      label: "Codex",
      available: true,
      methods: [],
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
        { mode: "default", label: "Default", available: true, isDefault: true },
      ],
    },
  ];

  const emptyTotals = {
    sent: { requests: 0, responses: 0, notifications: 0, other: 0, dataBytes: 0, wireBytes: 0 },
    received: { requests: 0, responses: 0, notifications: 0, other: 0, dataBytes: 0, wireBytes: 0 },
  };
  const emptySeries = {
    sizes: {
      sent: { requests: { count: 0 }, responses: { count: 0 } },
      received: { requests: { count: 0 }, responses: { count: 0 } },
    },
    lifetime: emptyTotals,
    windows: { "1m": emptyTotals, "5m": emptyTotals, "10m": emptyTotals, "1h": emptyTotals },
    history: [{ at: 1_000, totals: emptyTotals }],
  };

  const activitySnapshot = (): ReadFederationActivityResponse => ({
    running,
    configuredMode: "client",
    health: {
      enabled: running,
      role: "client",
      status: running ? (peerStatus === "connected" ? "connected" : "connecting") : "disconnected",
      instanceId: "local-instance",
      unavailableReason: running ? undefined : "Federation is stopped for this app instance.",
      peers: omitPeerWhenStopped && !running
        ? []
        : [
            {
              id: peerId,
              label: peerLabel,
              role: "gateway",
              status: peerStatus,
              capabilities: ["thread_navigation", "turn_control"],
            },
          ],
    },
    activity: {
      since: 0,
      at: 60_000,
      bucketMs: 1_000,
      physical: emptySeries,
      peers: [],
      logical: [],
    },
  });

  const emitPeerStatus = (status: FederationConnectionState, unavailableReason?: string) => {
    peerStatus = status;
    act(() => {
      for (const listener of listeners) {
        listener({
          backend: "codex",
          notification: {
            method: "federation/peerStatus/changed",
            params: {
              instanceId: peerId,
              status,
              ...(unavailableReason ? { unavailableReason } : {}),
            },
          },
        });
      }
    });
  };

  const emitHealthChanged = () => {
    act(() => {
      for (const listener of listeners) {
        listener({
          backend: "codex",
          notification: {
            method: FEDERATION_HEALTH_CHANGED_METHOD,
            params: {},
          },
        });
      }
    });
  };

  const setFederationEnabled = vi.fn(async (enabled: boolean) => {
    const wasConnected = peerStatus === "connected";
    running = enabled;
    if (!enabled) {
      peerStatus = "disconnected";
      if (wasConnected) {
        emitPeerStatus("disconnected", "Federation runtime stopped.");
      }
      emitHealthChanged();
    } else {
      if (reconnectOnEnable) {
        emitPeerStatus("connected");
      }
      emitHealthChanged();
    }
    return activitySnapshot();
  });

  const readFederationActivity = vi.fn(async () => activitySnapshot());
  const readFederationHealth = vi.fn(async () => ({ health: activitySnapshot().health }));

  const api = navigationOwnerApiFixture({
    readPopulation: async () => snapshot(),
    listBackends: async () => ({ fetchedAt: 1_700_000_100_000, backends }),
    readThread: async () => ({
      backend: "codex",
      threadId: remoteThread.id,
      fetchedAt: 1_700_000_100_000,
      replay: {
        entries: [
          {
            id: "msg-1",
            type: "message",
            role: "assistant",
            text: "Remote transcript body.",
            createdAt: 1_700_000_050_000,
          },
        ],
        messages: [],
        pagination: { supportsPagination: false, hasPreviousPage: false },
      },
    }),
    onAgentEvent: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    readFederationHealth,
    readFederationActivity,
    setFederationEnabled,
  });

  Object.defineProperty(window, "pwragent", {
    configurable: true,
    value: api,
  });

  return {
    api,
    emitPeerStatus,
    peerLabel,
    readFederationActivity,
    remoteThread,
    setFederationEnabled,
  };
}

describe("remote thread offline and Federation toggle behavior", () => {
  it("keeps the Federation toggle enabled and never pushes down ThreadHeader when turning Federation off on a remote thread", async () => {
    const fixture = buildRemoteThreadFixture({});
    const { container } = render(<App />);

    // Open the remote thread so activeFederationTarget targets the remote peer.
    const threadButton = await screen.findByRole("button", {
      name: new RegExp(fixture.remoteThread.title),
    });
    fireEvent.click(threadButton);
    await waitFor(() => {
      expect(container.querySelector("header.thread-header")).not.toBeNull();
      expect(container.querySelector("header.thread-header")).toHaveTextContent(
        fixture.remoteThread.title,
      );
    });

    // Open the Federation status popover in ThreadHeader.
    const starMapButton = screen.getByRole("button", { name: "Open Star Map" });
    fireEvent.pointerEnter(starMapButton.parentElement as HTMLElement);
    const federationDialog = await screen.findByRole("dialog", { name: "Federation activity" });
    const toggleSwitch = within(federationDialog).getByRole("switch", {
      name: "Federation enabled",
    });
    await waitFor(() => expect(toggleSwitch).not.toBeDisabled());
    expect(toggleSwitch).toHaveAttribute("aria-checked", "true");

    // Turn Federation off while focused on the remote thread.
    fireEvent.click(toggleSwitch);
    await waitFor(() => expect(fixture.setFederationEnabled).toHaveBeenCalledWith(false));

    // The header must NEVER be pushed down by a top-of-main disconnected banner.
    const main = container.querySelector("main.app-main");
    expect(main).not.toBeNull();
    expect(main).not.toHaveClass("app-main--federation-disconnected");
    expect(container.querySelector(".federation-disconnected-banner")).toBeNull();
    expect(main?.firstElementChild?.querySelector("header.thread-header")).not.toBeNull();

    // The thread's composer band explains why the thread cannot be interacted with.
    await waitFor(() => {
      const node = container.querySelector(".composer__queued--unavailable");
      expect(node).not.toBeNull();
      expect(node).toHaveTextContent(/Federation is stopped/i);
      expect(node).not.toHaveTextContent(/reconnecting/i);
    });

    // Crucial regression: the Federation toggle stays enabled and can turn Federation back on
    // without leaving the focused remote thread.
    const switchAfterStop = within(
      screen.getByRole("dialog", { name: "Federation activity" }),
    ).getByRole("switch", { name: "Federation enabled" });
    expect(switchAfterStop).toHaveAttribute("aria-checked", "false");
    expect(switchAfterStop).not.toBeDisabled();

    fireEvent.click(switchAfterStop);
    await waitFor(() => expect(fixture.setFederationEnabled).toHaveBeenCalledWith(true));

    // Once reconnected, the composer unavailable notice clears.
    await waitFor(() => {
      expect(container.querySelector(".composer__queued--unavailable")).toBeNull();
    });
  });

  it("shows unreachable peer status in the composer band without shifting ThreadHeader when a remote peer disconnects", async () => {
    const fixture = buildRemoteThreadFixture({});
    const { container } = render(<App />);

    const threadButton = await screen.findByRole("button", {
      name: new RegExp(fixture.remoteThread.title),
    });
    fireEvent.click(threadButton);
    await waitFor(() => {
      expect(container.querySelector("header.thread-header")).toHaveTextContent(
        fixture.remoteThread.title,
      );
    });

    // Remote peer drops while Federation itself remains running.
    fixture.emitPeerStatus("disconnected", "Socket closed");

    expect(container.querySelector(".federation-disconnected-banner")).toBeNull();
    expect(container.querySelector("main.app-main")).not.toHaveClass(
      "app-main--federation-disconnected",
    );

    const unavailableRow = await waitFor(() => {
      const node = container.querySelector(".composer__queued--unavailable");
      expect(node).not.toBeNull();
      return node as HTMLElement;
    });
    expect(unavailableRow).toHaveTextContent(
      /Harold-MBP-M2-Max is unreachable — reconnecting/i,
    );
    expect(unavailableRow).toHaveTextContent(/Threads shown may be stale/i);

    // Header Federation control remains interactive even while the focused remote peer is offline.
    const starMapButton = screen.getByRole("button", { name: "Open Star Map" });
    fireEvent.pointerEnter(starMapButton.parentElement as HTMLElement);
    const federationDialog = await screen.findByRole("dialog", { name: "Federation activity" });
    const toggleSwitch = within(federationDialog).getByRole("switch", {
      name: "Federation enabled",
    });
    await waitFor(() => expect(toggleSwitch).not.toBeDisabled());
  });

  it("clears the Federation-stopped notice when re-enabling Federation while the peer remains unreachable", async () => {
    const fixture = buildRemoteThreadFixture({
      reconnectOnEnable: false,
      omitPeerWhenStopped: true,
    });
    const { container } = render(<App />);

    const threadButton = await screen.findByRole("button", {
      name: new RegExp(fixture.remoteThread.title),
    });
    fireEvent.click(threadButton);
    await waitFor(() => {
      expect(container.querySelector("header.thread-header")).toHaveTextContent(
        fixture.remoteThread.title,
      );
    });

    const starMapButton = screen.getByRole("button", { name: "Open Star Map" });
    fireEvent.pointerEnter(starMapButton.parentElement as HTMLElement);
    const federationDialog = await screen.findByRole("dialog", { name: "Federation activity" });
    const toggleSwitch = within(federationDialog).getByRole("switch", {
      name: "Federation enabled",
    });
    await waitFor(() => expect(toggleSwitch).not.toBeDisabled());

    // Stop Federation while peer was connected -> Federation stopped notice.
    fireEvent.click(toggleSwitch);
    await waitFor(() => {
      const node = container.querySelector(".composer__queued--unavailable");
      expect(node).toHaveTextContent(/Federation is stopped/i);
    });

    // Turn Federation back on while peer remains offline (no peerStatus event).
    // The stale "Federation runtime stopped." reason must not keep the notice
    // stuck on "Federation is stopped".
    fireEvent.click(toggleSwitch);
    await waitFor(() => {
      const node = container.querySelector(".composer__queued--unavailable");
      expect(node).toHaveTextContent(/Harold-MBP-M2-Max is unreachable — reconnecting/i);
      expect(node).not.toHaveTextContent(/Federation is stopped/i);
    });
  });

  it("updates the notice to Federation stopped when stopping Federation while a peer is already disconnected", async () => {
    const fixture = buildRemoteThreadFixture({
      initialPeerStatus: "disconnected",
      initialRunning: true,
    });
    const { container } = render(<App />);

    const threadButton = await screen.findByRole("button", {
      name: new RegExp(fixture.remoteThread.title),
    });
    fireEvent.click(threadButton);
    await waitFor(() => {
      const node = container.querySelector(".composer__queued--unavailable");
      expect(node).toHaveTextContent(/Harold-MBP-M2-Max is unreachable — reconnecting/i);
    });

    const starMapButton = screen.getByRole("button", { name: "Open Star Map" });
    fireEvent.pointerEnter(starMapButton.parentElement as HTMLElement);
    const federationDialog = await screen.findByRole("dialog", { name: "Federation activity" });
    const toggleSwitch = within(federationDialog).getByRole("switch", {
      name: "Federation enabled",
    });
    await waitFor(() => expect(toggleSwitch).not.toBeDisabled());

    // Peer is already disconnected so stop() emits no peerStatus/changed; the
    // health-changed event must flip the notice to Federation stopped.
    fireEvent.click(toggleSwitch);
    await waitFor(() => {
      const node = container.querySelector(".composer__queued--unavailable");
      expect(node).toHaveTextContent(/Federation is stopped/i);
      expect(node).not.toHaveTextContent(/reconnecting/i);
    });
  });

  it("disables a remote launchpad composer when remotePeerOffline is set even without launchpadMachineOffline", async () => {
    const fixture = buildRemoteThreadFixture({});
    const directory = {
      key: "/Users/harold/src/PwrAgnt",
      kind: "directory" as const,
      label: "PwrAgnt",
      path: "/Users/harold/src/PwrAgnt",
      exists: true,
      threadCount: 0,
      hasGit: true,
    };
    const { container } = render(
      <ThreadView
        activeFederationOwnerLabel={fixture.peerLabel}
        activeFederationTarget={{ scope: "remote", instanceId: "harold-mbp-m2-max" }}
        addOptimisticUserMessage={() => "opt-1"}
        backends={[
          {
            kind: "codex",
            label: "Codex",
            available: true,
            methods: [],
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
              { mode: "default", label: "Default", available: true, isDefault: true },
            ],
          },
        ]}
        clearPendingRequest={vi.fn()}
        composerDisabled={false}
        desktopApi={undefined}
        directories={[directory]}
        launchpadConfigurationReady
        localDesktopApi={fixture.api}
        messageCount={0}
        loading={false}
        loadingMore={false}
        onActiveTurnIdChange={vi.fn()}
        onLoadOlder={vi.fn(async () => undefined)}
        onPendingStatusChange={vi.fn()}
        onRefreshNavigation={vi.fn()}
        removeOptimisticMessage={vi.fn()}
        remotePeerOffline={{
          ownerLabel: fixture.peerLabel,
          federationStopped: true,
        }}
        selectedDirectory={directory}
        selectedLaunchpad={{
          directoryKey: directory.key,
          directoryKind: "directory",
          directoryLabel: directory.label,
          directoryPath: directory.path,
          backend: "codex",
          executionMode: "default",
          prompt: "Draft prompt",
          workMode: "local",
          createdAt: 1_700_000_000_000,
          updatedAt: 1_700_000_100_000,
          federationTarget: { scope: "remote", instanceId: "harold-mbp-m2-max" },
        }}
        skills={[]}
        terminals={{
          byThreadKey: {},
          ensureTerminal: vi.fn(),
          closeTerminal: vi.fn(),
          openThreadTerminal: vi.fn(),
          toggleThreadTerminal: vi.fn(),
          resizeThreadTerminal: vi.fn(),
          setThreadTerminalHeight: vi.fn(),
        } as never}
        threads={[]}
        transcriptEntries={[]}
      />,
    );

    const unavailableRow = await waitFor(() => {
      const node = container.querySelector(".composer__queued--unavailable");
      expect(node).not.toBeNull();
      return node as HTMLElement;
    });
    expect(unavailableRow).toHaveTextContent(/Federation is stopped/i);
    expect(screen.getByRole("button", { name: "Start thread" })).toBeDisabled();
  });
});
