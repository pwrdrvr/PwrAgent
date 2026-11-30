import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import type { BackendSummary } from "@pwragent/shared/contracts/backend";
import type { DesktopApi } from "../../../../lib/desktop-api";
import {
  INITIAL_PROVIDER_HOST_VIEW,
  reconcileProviderHostView,
  resolveProviderStatusView,
  type ProviderHostViewState,
  type ProviderStatusHostContext,
} from "../provider-status-host";

type HostCommand =
  | { kind: "selectLocal" }
  | { kind: "selectPeer"; peerId: "peer-a" | "peer-b"; label: string; hasLocal: boolean; remoteOffline: boolean }
  | { kind: "renameActivePeer"; label: string }
  | { kind: "setRemoteOffline"; offline: boolean }
  | { kind: "toggle"; mode: "remote" | "local" };

const commandArb: fc.Arbitrary<HostCommand> = fc.oneof(
  fc.constant({ kind: "selectLocal" as const }),
  fc.record({
    kind: fc.constant("selectPeer" as const),
    peerId: fc.constantFrom("peer-a" as const, "peer-b" as const),
    label: fc.constantFrom("M4 Mini", "Mac mini", "peer-a", "Studio"),
    hasLocal: fc.boolean(),
    remoteOffline: fc.boolean(),
  }),
  fc.record({
    kind: fc.constant("renameActivePeer" as const),
    label: fc.constantFrom("M4 Mini", "Mac mini", "Studio"),
  }),
  fc.record({
    kind: fc.constant("setRemoteOffline" as const),
    offline: fc.boolean(),
  }),
  fc.record({
    kind: fc.constant("toggle" as const),
    mode: fc.constantFrom("remote" as const, "local" as const),
  }),
);

function stubBackend(label: string): BackendSummary {
  return {
    kind: "claude",
    label,
    available: false,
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
  };
}

function replayHostStateMachine(commands: readonly HostCommand[]): void {
  const localBackends = [stubBackend("Local Claude")];
  const peerBackends: Record<"peer-a" | "peer-b", BackendSummary[]> = {
    "peer-a": [stubBackend("Peer A Claude")],
    "peer-b": [stubBackend("Peer B Claude")],
  };
  const localReadUsage = vi.fn<NonNullable<DesktopApi["readUsageActivity"]>>();
  const localOpenUsage = vi.fn<NonNullable<DesktopApi["openUsageActivity"]>>();
  const remoteReadUsage = vi.fn<NonNullable<DesktopApi["readUsageActivity"]>>();
  const remoteOpenUsage = vi.fn<NonNullable<DesktopApi["openUsageActivity"]>>();

  // Independent oracle state.
  let activePeer: { id: "peer-a" | "peer-b"; label: string; hasLocal: boolean; offline: boolean } | undefined;
  let oracleMode: "remote" | "local" = "remote";

  // Real system state.
  let viewState: ProviderHostViewState = INITIAL_PROVIDER_HOST_VIEW;

  for (const [step, cmd] of commands.entries()) {
    if (cmd.kind === "selectLocal") {
      activePeer = undefined;
      oracleMode = "remote";
    } else if (cmd.kind === "selectPeer") {
      const switchedPeer = activePeer?.id !== cmd.peerId;
      activePeer = {
        id: cmd.peerId,
        label: cmd.label,
        hasLocal: cmd.hasLocal,
        offline: cmd.remoteOffline,
      };
      if (switchedPeer || !cmd.hasLocal) oracleMode = "remote";
    } else if (cmd.kind === "renameActivePeer") {
      if (!activePeer) continue;
      activePeer = { ...activePeer, label: cmd.label };
    } else if (cmd.kind === "setRemoteOffline") {
      if (!activePeer) continue;
      activePeer = { ...activePeer, offline: cmd.offline };
    } else {
      if (!activePeer || !activePeer.hasLocal) continue;
      oracleMode = cmd.mode;
      viewState = { remoteKey: activePeer.id, mode: cmd.mode };
    }

    const host: ProviderStatusHostContext | undefined = activePeer
      ? {
          remoteId: activePeer.id,
          remoteLabel: activePeer.label,
          ...(activePeer.hasLocal
            ? {
                local: {
                  label: "M5 Max",
                  backends: localBackends,
                  readUsageActivity: localReadUsage,
                  openUsageActivity: localOpenUsage,
                },
              }
            : {}),
        }
      : undefined;

    viewState = reconcileProviderHostView(viewState, host);
    const activeBackends = activePeer ? peerBackends[activePeer.id] : localBackends;
    const desktopApi = activePeer
      ? (activePeer.offline ? undefined : { readUsageActivity: remoteReadUsage, openUsageActivity: remoteOpenUsage })
      : { readUsageActivity: localReadUsage, openUsageActivity: localOpenUsage };

    const resolved = resolveProviderStatusView({
      backends: activeBackends,
      desktopApi,
      host,
      viewState,
    });

    const expectedViewingRemote = Boolean(activePeer) && oracleMode === "remote";
    const expectedBackends = expectedViewingRemote ? peerBackends[activePeer!.id] : localBackends;
    const expectedReadUsage = expectedViewingRemote
      ? (activePeer?.offline ? undefined : remoteReadUsage)
      : localReadUsage;
    const expectedOpenUsage = activePeer
      ? (activePeer.offline ? (activePeer.hasLocal ? localOpenUsage : undefined) : remoteOpenUsage)
      : localOpenUsage;

    expect({
      step,
      viewingRemote: resolved.viewingRemote,
      displayedBackends: resolved.displayedBackends,
      readUsageActivity: resolved.readUsageActivity,
      openUsageActivity: resolved.openUsageActivity,
      allowSettingsJump: resolved.allowSettingsJump,
    }).toEqual({
      step,
      viewingRemote: expectedViewingRemote,
      displayedBackends: expectedBackends,
      readUsageActivity: expectedReadUsage,
      openUsageActivity: expectedOpenUsage,
      allowSettingsJump: !expectedViewingRemote,
    });
  }
}

describe("provider status host state machine", () => {
  // Pinned counterexample 1: resolving a peer's display label from instanceId
  // to "M4 Mini" must not snap a user toggled to Local back to Remote.
  it("preserves Local toggle when the active remote peer's display label resolves", () => {
    replayHostStateMachine([
      { kind: "selectPeer", peerId: "peer-a", label: "peer-a", hasLocal: true, remoteOffline: false },
      { kind: "toggle", mode: "local" },
      { kind: "renameActivePeer", label: "M4 Mini" },
    ]);
  });

  // Pinned counterexample 2: switching between two distinct peers with the
  // same display label resets the toggle back to Remote for the new peer.
  it("resets to Remote when switching to a different peer that shares the same display label", () => {
    replayHostStateMachine([
      { kind: "selectPeer", peerId: "peer-a", label: "Mac mini", hasLocal: true, remoteOffline: false },
      { kind: "toggle", mode: "local" },
      { kind: "selectPeer", peerId: "peer-b", label: "Mac mini", hasLocal: true, remoteOffline: false },
    ]);
  });

  // Pinned counterexample 3: toggling to Local while on an online or offline
  // remote peer reads local usage pace and keeps Usage Activity available.
  it("uses local readUsageActivity and keeps Usage Activity when toggled to Local", () => {
    replayHostStateMachine([
      { kind: "selectPeer", peerId: "peer-a", label: "M4 Mini", hasLocal: true, remoteOffline: false },
      { kind: "toggle", mode: "local" },
      { kind: "setRemoteOffline", offline: true },
    ]);
  });

  it("matches the host oracle across arbitrary peer switches, renames, toggles, and outages", () => {
    fc.assert(
      fc.property(
        fc.array(commandArb, { minLength: 1, maxLength: 30, size: "max" }),
        replayHostStateMachine,
      ),
      { numRuns: Number(process.env.MBT_RUNS ?? 50) },
    );
  });
});
