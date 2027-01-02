import { describe, expect, it, vi } from "vitest";
import type {
  MessagingBrowseSessionRecord,
  MessagingInboundTextEvent,
} from "@pwragent/messaging-interface";
import type { BackendSummary } from "@pwragent/shared/contracts/backend";
import type { MessagingPermissionId } from "@pwragent/shared/contracts/rbac";
import type { DesktopMessagingFullAccessWarningGlobalPolicy } from "@pwragent/shared/contracts/settings";
import { MessagingAccessControl } from "../messaging/core/messaging-access-control";
import type { MessagingAccessContext } from "../messaging/core/messaging-access-context";
import {
  newThreadOptionsForSession,
  type MessagingFullAccessControls,
} from "../messaging/core/messaging-callback-helpers";

const EVENT: MessagingInboundTextEvent = {
  id: "msg-1",
  kind: "text",
  receivedAt: 1_000,
  actor: { platformUserId: "actor-1" },
  channel: {
    channel: "telegram",
    conversation: { id: "topic-1", kind: "topic" },
  },
  text: "/new",
};

function makeBackendSummary(kind: BackendSummary["kind"]): BackendSummary {
  const isNativeAcp = kind === "acp:kimi";
  return {
    kind,
    label: kind,
    available: true,
    methods: [],
    executionModes: isNativeAcp
      ? [
          { mode: "default", label: "Default Access", available: true, isDefault: true },
          { mode: "full-access", label: "Full Access", available: true, isDefault: false },
        ]
      : [
          { mode: "default", label: "Default Access", available: true, isDefault: false },
          { mode: "auto", label: "Auto", available: true, isDefault: false },
          { mode: "full-access", label: "Full Access", available: true, isDefault: true },
        ],
    ...(isNativeAcp
      ? {
          acpRuntime: {
            modes: {
              currentModeId: "yolo",
              availableModes: [
                { id: "default", label: "Default" },
                { id: "yolo", label: "YOLO" },
              ],
            },
          },
        }
      : {}),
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
      toolUse: true,
      approvalRequests: true,
      multiDirectoryThreads: false,
    },
  };
}

function makeAccessControl(params: {
  permissions: MessagingPermissionId[];
  allowEscalation: boolean;
  warningPolicy: DesktopMessagingFullAccessWarningGlobalPolicy;
  warningDismissed: boolean;
  onDeliver?: ReturnType<typeof vi.fn>;
  onActivity?: ReturnType<typeof vi.fn>;
}): MessagingAccessControl {
  const controls: MessagingFullAccessControls = {
    allowEscalation: params.allowEscalation,
    allowThreadResume: true,
    warningPolicy: params.warningPolicy,
    authorizedUsers: {
      telegram: [
        {
          id: EVENT.actor.platformUserId,
          displayName: "Actor One",
          fullAccessWarningDismissed: params.warningDismissed,
        },
      ],
    },
  };
  return new MessagingAccessControl(
    {
      config: {
        fullAccessControls: controls,
        rbacPolicy: {
          resolveIfEnforcing: () => ({
            permissions: new Set(params.permissions),
            roleIds: ["member"],
            matchedSubjects: [],
            rejected: false,
          }),
        },
      },
      now: () => 1_000,
      host: () => ({
        desktopActivityLog: params.onActivity ?? vi.fn(),
        newIntentId: () => "intent-1",
        deliver:
          params.onDeliver
          ?? vi.fn(async () => ({
            channel: "telegram" as const,
            deliveredAt: 1_000,
            outcome: "presented" as const,
          })),
      }),
    } as unknown as MessagingAccessContext,
    [EVENT.actor.platformUserId],
  );
}

function makeSession(overrides: Partial<MessagingBrowseSessionRecord> = {}): MessagingBrowseSessionRecord {
  return {
    id: "session-1",
    channel: EVENT.channel,
    allowedActorIds: [EVENT.actor.platformUserId],
    createdAt: 1_000,
    updatedAt: 1_000,
    expiresAt: 10_000,
    launchAction: "start_new_thread",
    mode: "projects",
    pageIndex: 0,
    pageSize: 5,
    selectedProject: {
      directoryKey: "directory:repo",
      path: "/repo",
      label: "Repo",
    },
    ...overrides,
  };
}

describe("messaging inherited execution ceiling and Full Access gate matrix", () => {
  const warningPolicies: DesktopMessagingFullAccessWarningGlobalPolicy[] = [
    "never",
    "dismissable",
    "always",
  ];

  it("matches the exact combinatorial authorization matrix for inheritedExecutionCeiling without emitting denials", async () => {
    for (const hasFullAccess of [false, true]) {
      for (const hasRemoteControl of [false, true]) {
        for (const remote of [false, true]) {
          for (const allowEscalation of [false, true]) {
            for (const warningPolicy of warningPolicies) {
              for (const warningDismissed of [false, true]) {
                const permissions: MessagingPermissionId[] = [
                  ...(hasFullAccess ? (["thread.execution.full_access"] as const) : []),
                  ...(hasRemoteControl ? (["federation.remote_control"] as const) : []),
                ];
                const deliver = vi.fn();
                const activity = vi.fn();
                const access = makeAccessControl({
                  permissions,
                  allowEscalation,
                  warningPolicy,
                  warningDismissed,
                  onDeliver: deliver,
                  onActivity: activity,
                });

                const ceiling = await access.inheritedExecutionCeiling(EVENT, remote);
                const warningClears =
                  warningPolicy === "never"
                  || (warningPolicy === "dismissable" && warningDismissed);
                const expectedFullAccess =
                  hasFullAccess
                  && (!remote || hasRemoteControl)
                  && allowEscalation
                  && warningClears;

                expect(ceiling).toBe(expectedFullAccess ? "full-access" : "auto");
                // Non-auditing ceiling must never spam denial cards or audit logs.
                expect(deliver).not.toHaveBeenCalled();
                expect(activity).not.toHaveBeenCalled();
              }
            }
          }
        }
      }
    }
  });

  it("clamps inherited Full Access launchpad defaults to ceiling while preserving explicit session selection", () => {
    const backend = makeBackendSummary("codex");
    const directory = {
      key: "directory:repo",
      kind: "directory" as const,
      label: "Repo",
      path: "/repo",
      launchpad: {
        directoryKey: "directory:repo",
        directoryLabel: "Repo",
        directoryKind: "directory" as const,
        directoryPath: "/repo",
        backend: "codex" as const,
        executionMode: "full-access" as const,
        workMode: "local" as const,
        createdAt: 1,
        updatedAt: 1,
        codexEnvironmentOptions: [],
      },
    };
    const navigation = {
      kind: "launchpad" as const,
      launchpadDefaults: { backend: "codex" as const, executionMode: "full-access" as const },
      directory,
    };

    const clamped = newThreadOptionsForSession(
      makeSession(),
      navigation,
      directory,
      false,
      backend,
      "auto",
    );
    expect(clamped.executionMode).toBe("auto");

    const cleared = newThreadOptionsForSession(
      makeSession(),
      navigation,
      directory,
      false,
      backend,
      "full-access",
    );
    expect(cleared.executionMode).toBe("full-access");

    const explicitPick = newThreadOptionsForSession(
      makeSession({
        preferences: {
          executionMode: "full-access",
          updatedAt: 2_000,
        },
      }),
      navigation,
      directory,
      false,
      backend,
      "auto",
    );
    expect(explicitPick.executionMode).toBe("full-access");
  });

  it("clamps inherited native ACP yolo runtime mode when ceiling is below full-access", () => {
    const kimi = makeBackendSummary("acp:kimi");
    const navigation = {
      kind: "launchpad" as const,
      launchpadDefaults: {
        backend: "acp:kimi" as const,
        executionMode: "default" as const,
        acpRuntime: { currentModeId: "yolo", updatedAt: 1 },
      },
    };

    const clamped = newThreadOptionsForSession(
      makeSession(),
      navigation,
      undefined,
      false,
      kimi,
      "auto",
    );
    expect(clamped.acpRuntime?.currentModeId).not.toBe("yolo");
    expect(clamped.executionMode).toBe("default");

    const cleared = newThreadOptionsForSession(
      makeSession(),
      navigation,
      undefined,
      false,
      kimi,
      "full-access",
    );
    expect(cleared.acpRuntime?.currentModeId).toBe("yolo");
  });

  it("requires permissions and allowEscalation BEFORE honoring fullAccessRiskAcceptedAt and never silently bypasses dismissable warnings", async () => {
    const navigation = {
      kind: "launchpad" as const,
      launchpadDefaults: { backend: "codex" as const, executionMode: "full-access" as const },
    };
    const options = newThreadOptionsForSession(
      makeSession({
        preferences: { executionMode: "full-access", updatedAt: 2_000 },
      }),
      navigation,
      undefined,
      false,
      makeBackendSummary("codex"),
      "auto",
    );

    // Even if the session previously accepted the risk warning, revoked
    // permission or disabled allowEscalation must block.
    const revoked = makeAccessControl({
      permissions: [],
      allowEscalation: true,
      warningPolicy: "never",
      warningDismissed: true,
    });
    expect(
      await revoked.resolveFullAccessRiskForSession(
        makeSession({ fullAccessRiskAcceptedAt: 900 }),
        EVENT,
        options,
      ),
    ).toBe("blocked");

    const disabledInSettings = makeAccessControl({
      permissions: ["thread.execution.full_access"],
      allowEscalation: false,
      warningPolicy: "never",
      warningDismissed: true,
    });
    expect(
      await disabledInSettings.resolveFullAccessRiskForSession(
        makeSession({ fullAccessRiskAcceptedAt: 900 }),
        EVENT,
        options,
      ),
    ).toBe("blocked");

    // Remote project requires federation.remote_control even if risk was accepted.
    const missingRemote = makeAccessControl({
      permissions: ["thread.execution.full_access"],
      allowEscalation: true,
      warningPolicy: "never",
      warningDismissed: true,
    });
    expect(
      await missingRemote.resolveFullAccessRiskForSession(
        makeSession({
          fullAccessRiskAcceptedAt: 900,
          selectedProject: {
            directoryKey: "directory:remote",
            path: "/remote",
            label: "Remote",
            federationTarget: { scope: "remote", instanceId: "peer-1" },
          },
        }),
        EVENT,
        options,
      ),
    ).toBe("blocked");

    // Undismissed dismissable warning must still warn (never silently accept).
    const undismissed = makeAccessControl({
      permissions: ["thread.execution.full_access"],
      allowEscalation: true,
      warningPolicy: "dismissable",
      warningDismissed: false,
    });
    expect(
      await undismissed.resolveFullAccessRiskForSession(
        makeSession(),
        EVENT,
        options,
      ),
    ).toBe("warning");

    // Accepted risk with all gates satisfied returns accepted.
    expect(
      await undismissed.resolveFullAccessRiskForSession(
        makeSession({ fullAccessRiskAcceptedAt: 900 }),
        EVENT,
        options,
      ),
    ).toBe("accepted");
  });
});
