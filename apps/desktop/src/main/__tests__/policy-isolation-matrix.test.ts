import { EventEmitter } from "node:events";
import type { BrowserWindow, WebContents } from "electron";
import { afterEach, describe, expect, it } from "vitest";
import { assertFederationEgress } from "@pwragent/federation/federation-egress";
import {
  FEDERATION_BACKEND_METHODS,
  FEDERATION_MEMBER_ROLE_DECLARE_METHOD,
  FEDERATION_PEER_ROLE_CHANGED_METHOD,
  FEDERATION_PEER_ROLE_METHOD,
  containedFederationMethodAllowed,
  containedFederationNotificationAllowed,
} from "@pwragent/federation/federation-backend-methods";
import { evaluateFederationSessionPolicy } from "@pwragent/federation/federation-policy";
import {
  FEDERATION_PROTOCOL_VERSION,
  type FederationCapability,
  type FederationPeerRole,
  type FederationPeerSummary,
  type FederationProtocolEnvelope,
  type FederationRemoteTarget,
} from "@pwragent/shared/contracts/federation";
import {
  BUILT_IN_ROLES,
  RBAC_BUILT_IN_ROLE_IDS,
  resolveEffectivePermissions,
  type RbacSubject,
} from "@pwragent/shared/contracts/rbac";
import type { MessagingChannelKind } from "@pwragent/shared/contracts/messaging";
import {
  APP_UPDATE_CHECK_RESULT_EVENT_CHANNEL,
  APP_UPDATE_STATUS_EVENT_CHANNEL,
  AUTOMATIONS_SCHEDULING_STATUS_EVENT_CHANNEL,
  CODEX_RESTART_STATUS_CHANGED_EVENT_CHANNEL,
  CODEX_USER_UPDATE_EVENT_CHANNEL,
  FEDERATION_EVACUATION_UPDATED_EVENT_CHANNEL,
  HOT_CPU_FINAL_CAPTURE_FAILED_EVENT_CHANNEL,
  HOT_CPU_POST_CAP_EVENT_CHANNEL,
  HOT_CPU_PROFILE_CAPTURED_EVENT_CHANNEL,
  MANAGED_RUNTIME_PROGRESS_EVENT_CHANNEL,
  MCP_CONNECTIONS_CHANGED_EVENT_CHANNEL,
  PWRSUITE_INSTALLER_EVENT_CHANNEL,
  RESEARCH_CHANGED_EVENT_CHANNEL,
  RESTART_GATE_STATUS_CHANGED_EVENT_CHANNEL,
  THREAD_ARCHIVE_SWEEP_STATUS_CHANGED_EVENT_CHANNEL,
  THREAD_MAINTENANCE_RUN_CHANGED_EVENT_CHANNEL,
  WINDOW_OPEN_EVACUATION_CHANNEL,
  WINDOW_OPEN_THREAD_MAINTENANCE_CHANNEL,
} from "../../shared/ipc";
import { installOwnerEgressPolicy } from "../federation/owner-egress-policy";
import { mainWindowEventChannels } from "../shell/main-window-channels";
import {
  WINDOW_KIND_APP_LOGS,
  WINDOW_KIND_AUTOMATION_RUN,
  WINDOW_KIND_CHANGELOG,
  WINDOW_KIND_FACTORY,
  WINDOW_KIND_FEDERATION_ACTIVITY,
  WINDOW_KIND_LICENSE_DOCUMENT,
  WINDOW_KIND_MAIN,
  WINDOW_KIND_MARKDOWN_FILES,
  WINDOW_KIND_MESSAGING_ACTIVITY,
  WINDOW_KIND_RESEARCH,
  WINDOW_KIND_RESOURCES,
  WINDOW_KIND_STAR_MAP,
  WINDOW_KIND_SUB_AGENT_TRANSCRIPT,
  WINDOW_KIND_TOOL_OUTPUT_INCIDENT_EXPLORER,
  WINDOW_KIND_USAGE_ACTIVITY,
  _resetWindowChannelsForTests,
  isLocalMainWindowWebContents,
  isLocalResearchWebContents,
  isMainWindowWebContents,
  registerWindowChannels,
  type WindowKind,
} from "../shell/window-channels";

const REMOTE_TARGET: FederationRemoteTarget = {
  scope: "remote",
  instanceId: "peer_remote_1",
};

const ALL_WINDOW_KINDS: readonly WindowKind[] = [
  WINDOW_KIND_FEDERATION_ACTIVITY,
  WINDOW_KIND_MAIN,
  WINDOW_KIND_MESSAGING_ACTIVITY,
  WINDOW_KIND_STAR_MAP,
  WINDOW_KIND_CHANGELOG,
  WINDOW_KIND_LICENSE_DOCUMENT,
  WINDOW_KIND_APP_LOGS,
  WINDOW_KIND_MARKDOWN_FILES,
  WINDOW_KIND_AUTOMATION_RUN,
  WINDOW_KIND_USAGE_ACTIVITY,
  WINDOW_KIND_RESEARCH,
  WINDOW_KIND_RESOURCES,
  WINDOW_KIND_FACTORY,
  WINDOW_KIND_SUB_AGENT_TRANSCRIPT,
  WINDOW_KIND_TOOL_OUTPUT_INCIDENT_EXPLORER,
];

const LOCAL_ONLY_PUSH_CHANNELS = [
  APP_UPDATE_STATUS_EVENT_CHANNEL,
  APP_UPDATE_CHECK_RESULT_EVENT_CHANNEL,
  CODEX_USER_UPDATE_EVENT_CHANNEL,
  MANAGED_RUNTIME_PROGRESS_EVENT_CHANNEL,
  HOT_CPU_PROFILE_CAPTURED_EVENT_CHANNEL,
  HOT_CPU_POST_CAP_EVENT_CHANNEL,
  HOT_CPU_FINAL_CAPTURE_FAILED_EVENT_CHANNEL,
  CODEX_RESTART_STATUS_CHANGED_EVENT_CHANNEL,
  RESTART_GATE_STATUS_CHANGED_EVENT_CHANNEL,
  THREAD_ARCHIVE_SWEEP_STATUS_CHANGED_EVENT_CHANNEL,
  THREAD_MAINTENANCE_RUN_CHANGED_EVENT_CHANNEL,
  WINDOW_OPEN_THREAD_MAINTENANCE_CHANNEL,
  RESEARCH_CHANGED_EVENT_CHANNEL,
  FEDERATION_EVACUATION_UPDATED_EVENT_CHANNEL,
  WINDOW_OPEN_EVACUATION_CHANNEL,
  PWRSUITE_INSTALLER_EVENT_CHANNEL,
  MCP_CONNECTIONS_CHANGED_EVENT_CHANNEL,
  AUTOMATIONS_SCHEDULING_STATUS_EVENT_CHANNEL,
] as const;

function fakeWindow(): BrowserWindow {
  const emitter = new EventEmitter();
  const webContents = Object.assign(new EventEmitter(), {
    isDestroyed: () => false,
    send: () => undefined,
  }) as unknown as WebContents;
  return Object.assign(emitter, {
    webContents,
    isDestroyed: () => false,
    isFocused: () => false,
  }) as unknown as BrowserWindow;
}

describe("exhaustive combinatorial policy & isolation matrices (PoC vs Z3)", () => {
  afterEach(() => {
    _resetWindowChannelsForTests();
  });

  it("exhaustively verifies remote viewer isolation across all 15 window kinds and 18 local-only push channels", () => {
    const localChannels = new Set(mainWindowEventChannels(undefined));
    const viewerChannels = new Set(mainWindowEventChannels(REMOTE_TARGET));

    for (const channel of LOCAL_ONLY_PUSH_CHANNELS) {
      expect(localChannels.has(channel), `local main missing ${channel}`).toBe(true);
      expect(viewerChannels.has(channel), `remote viewer leaked ${channel}`).toBe(false);
    }

    // Full Cartesian matrix: 15 WindowKinds × 2 federationTarget states = 30 combinations
    for (const kind of ALL_WINDOW_KINDS) {
      for (const target of [undefined, REMOTE_TARGET]) {
        const win = fakeWindow();
        registerWindowChannels(win, kind, [], target);
        expect(isMainWindowWebContents(win.webContents)).toBe(kind === WINDOW_KIND_MAIN);
        expect(isLocalMainWindowWebContents(win.webContents)).toBe(
          kind === WINDOW_KIND_MAIN && target === undefined,
        );
        expect(isLocalResearchWebContents(win.webContents)).toBe(
          target === undefined && (kind === WINDOW_KIND_MAIN || kind === WINDOW_KIND_RESEARCH),
        );
      }
    }
  });

  it("exhaustively verifies owner egress across ALL backend methods, all 6 envelope kinds, roles, and relay states", () => {
    const roles: Array<FederationPeerRole | undefined> = ["full", "contained", undefined];
    const requestMethods = [
      ...Object.values(FEDERATION_BACKEND_METHODS),
      "messaging.destination",
      "messaging.destination.v2",
      "messaging.originals.v1",
      FEDERATION_PEER_ROLE_METHOD,
      FEDERATION_MEMBER_ROLE_DECLARE_METHOD,
      "pty.open",
      "file.push",
      "unknown.method",
    ];
    const notificationMethods = [
      "backend.event",
      "backend.eventStream",
      "backend.environmentSetupProgress",
      "pty.output",
      "pty.state",
      "pty.exit",
      "pty.error",
      "federation/shutdown",
      FEDERATION_PEER_ROLE_CHANGED_METHOD,
      "backend.unknownNotification",
      "diagnostics.leak",
    ];

    const envelopes: FederationProtocolEnvelope[] = [
      ...requestMethods.map((method): FederationProtocolEnvelope => ({
        id: `req-${method}`,
        kind: "request",
        method,
        params: {},
        sourceInstanceId: "owner",
        targetInstanceId: "gateway",
        protocolVersion: FEDERATION_PROTOCOL_VERSION,
        createdAt: 1,
      })),
      ...notificationMethods.map((method): FederationProtocolEnvelope => ({
        id: `notif-${method}`,
        kind: "notification",
        method,
        params: {},
        sourceInstanceId: "owner",
        targetInstanceId: "gateway",
        protocolVersion: FEDERATION_PROTOCOL_VERSION,
        createdAt: 1,
      })),
      {
        id: "blob-1",
        kind: "blob_chunk",
        transferId: "t1",
        chunkIndex: 0,
        chunkCount: 1,
        totalSize: 1,
        sha256: "deadbeef",
        name: "a.bin",
        inputType: "localFile",
        data: new Uint8Array([1]),
        sourceInstanceId: "owner",
        targetInstanceId: "gateway",
        protocolVersion: FEDERATION_PROTOCOL_VERSION,
        createdAt: 1,
      },
      {
        id: "resp-1",
        kind: "response",
        requestId: "req-1",
        result: {},
        sourceInstanceId: "owner",
        targetInstanceId: "gateway",
        protocolVersion: FEDERATION_PROTOCOL_VERSION,
        createdAt: 1,
      },
      {
        id: "err-1",
        kind: "error",
        requestId: "req-1",
        error: { code: "failed", message: "boom" },
        sourceInstanceId: "owner",
        targetInstanceId: "gateway",
        protocolVersion: FEDERATION_PROTOCOL_VERSION,
        createdAt: 1,
      },
      {
        id: "svc-1",
        kind: "service_data",
        streamId: "s1",
        seq: 0,
        data: new Uint8Array([1]),
        sourceInstanceId: "owner",
        targetInstanceId: "gateway",
        protocolVersion: FEDERATION_PROTOCOL_VERSION,
        createdAt: 1,
      },
    ];

    let checked = 0;
    for (const role of roles) {
      for (const relayed of [false, true]) {
        const sent: FederationProtocolEnvelope[] = [];
        const audits: unknown[] = [];
        const transport = {
          sendEnvelope(env: FederationProtocolEnvelope): void {
            sent.push(env);
          },
        };
        installOwnerEgressPolicy(transport, role, "owner", (event) => audits.push(event));

        for (const base of envelopes) {
          const env: FederationProtocolEnvelope = {
            ...base,
            sourceInstanceId: relayed ? "other_peer" : "owner",
          };
          const expectedRefuse =
            role === "contained"
            && !relayed
            && (
              (env.kind === "request" && !containedFederationMethodAllowed(env.method))
              || (env.kind === "notification" && !containedFederationNotificationAllowed(env.method))
              || env.kind === "blob_chunk"
            );

          const beforeSent = sent.length;
          const beforeAudits = audits.length;
          if (expectedRefuse) {
            expect(() => transport.sendEnvelope(env)).toThrow("capability_denied");
            expect(sent.length).toBe(beforeSent);
            expect(audits.length).toBe(beforeAudits + 1);
            // Cross-check direct assertFederationEgress oracle agrees
            expect(() => assertFederationEgress("contained", env)).toThrow("capability_denied");
          } else {
            transport.sendEnvelope(env);
            expect(sent.length).toBe(beforeSent + 1);
            expect(audits.length).toBe(beforeAudits);
          }
          checked += 1;
        }
      }
    }
    expect(checked).toBeGreaterThan(1_100);
  });

  it("exhaustively verifies Federation session policy across all protocol versions, peer states, and capability sets", () => {
    const versions = [0, FEDERATION_PROTOCOL_VERSION, FEDERATION_PROTOCOL_VERSION + 1];
    const basePeer: FederationPeerSummary = {
      id: "peer_1",
      label: "Peer 1",
      role: "client",
      status: "connected",
      capabilities: ["thread_navigation", "gateway_relay"],
    };
    const peerVariants: Array<{ label: string; peer: FederationPeerSummary | undefined }> = [
      { label: "missing", peer: undefined },
      { label: "active_full", peer: { ...basePeer, permissionRole: "full" } },
      { label: "active_contained", peer: { ...basePeer, permissionRole: "contained" } },
      { label: "active_default", peer: { ...basePeer, permissionRole: undefined } },
      { label: "revoked_status", peer: { ...basePeer, status: "revoked" } },
      { label: "revoked_timestamp", peer: { ...basePeer, revokedAt: 123 } },
    ];
    const capSets: readonly (readonly FederationCapability[])[] = [
      [],
      ["gateway_relay"],
      ["thread_navigation", "gateway_relay"],
      ["thread_detail"],
    ];

    let checked = 0;
    for (const protocolVersion of versions) {
      for (const { peer } of peerVariants) {
        for (const requestedCapabilities of capSets) {
          const decision = evaluateFederationSessionPolicy({
            peer,
            protocolVersion,
            requestedCapabilities,
          });
          if (protocolVersion !== FEDERATION_PROTOCOL_VERSION) {
            expect(decision.accepted).toBe(false);
          } else if (!peer || peer.status === "revoked" || peer.revokedAt !== undefined) {
            expect(decision.accepted).toBe(false);
          } else if (requestedCapabilities.length === 0) {
            expect(decision.accepted).toBe(false);
          } else {
            expect(decision.accepted).toBe(true);
            if (decision.accepted && peer.permissionRole === "contained") {
              expect(decision.capabilities).not.toContain("gateway_relay");
            }
          }
          checked += 1;
        }
      }
    }
    expect(checked).toBe(72);
  });

  it("exhaustively verifies RBAC isolation across platforms, buckets, scopes, and built-in roles", () => {
    const platforms: readonly MessagingChannelKind[] = ["slack", "discord", "telegram"];
    const subjects: readonly RbacSubject[] = [
      { kind: "actor", platform: "slack", actorId: "u1" },
      { kind: "bucket", platform: "slack", bucket: "channel_any_user" },
      { kind: "bucket", platform: "slack", bucket: "channel_any_user", scopeId: "c1" },
      { kind: "bucket", platform: "slack", bucket: "dm_any_workspace_user" },
    ];
    const admittedOptions = [
      { channelBucket: false, dmBucket: false },
      { channelBucket: true, dmBucket: false },
      { channelBucket: false, dmBucket: true },
      { channelBucket: true, dmBucket: true },
    ];

    let checked = 0;
    for (const role of BUILT_IN_ROLES) {
      for (const subject of subjects) {
        for (const reqPlatform of platforms) {
          for (const reqActorId of ["u1", "u2"]) {
            for (const reqConvId of ["c1", "c2"]) {
              for (const admittedVia of admittedOptions) {
                const res = resolveEffectivePermissions({
                  platform: reqPlatform,
                  actorId: reqActorId,
                  conversationId: reqConvId,
                  admittedVia,
                  roles: BUILT_IN_ROLES,
                  attachments: [{ subject, roleIds: [role.id] }],
                });
                // Cross-platform isolation: slack attachment NEVER grants anything on discord/telegram
                if (reqPlatform !== "slack") {
                  expect(res.rejected).toBe(true);
                  expect(res.permissions.size).toBe(0);
                }
                // Scoped channel bucket NEVER leaks to another conversation
                if (
                  subject.kind === "bucket"
                  && subject.bucket === "channel_any_user"
                  && subject.scopeId === "c1"
                  && reqConvId !== "c1"
                ) {
                  expect(res.rejected).toBe(true);
                }
                // Limited Chat User NEVER grants full_access or remote_control
                if (role.id === RBAC_BUILT_IN_ROLE_IDS.limitedChatUser) {
                  expect(res.permissions.has("thread.execution.full_access")).toBe(false);
                  expect(res.permissions.has("federation.remote_control")).toBe(false);
                }
                checked += 1;
              }
            }
          }
        }
      }
    }
    expect(checked).toBe(BUILT_IN_ROLES.length * subjects.length * platforms.length * 2 * 2 * 4);
  });
});
