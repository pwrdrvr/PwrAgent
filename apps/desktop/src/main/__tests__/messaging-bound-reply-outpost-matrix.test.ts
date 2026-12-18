import { afterEach, describe, expect, it, vi } from "vitest";

import { FederationRoleDeniedError } from "@pwragent/federation/federation-router";
import type {
  MessagingBindingRecord,
  MessagingBrowseSessionRecord,
  MessagingInboundTextEvent,
} from "@pwragent/messaging-interface";
import type { FederationTarget } from "@pwragent/shared/contracts/federation";
import type { PwrAgentMessagingContext } from "@pwragent/shared/contracts/messaging-tools";
import type {
  AppServerBackendKind,
  ThreadExecutionMode,
} from "@pwragent/shared/contracts/normalized-app-server";
import type { MessagingPermissionId } from "@pwragent/shared/contracts/rbac";

import type { DesktopBackendRegistry } from "../app-server/backend-registry";
import {
  handleFederationMessagingDestination,
  setFederationMessagingDestinationHandler,
  type FederationMessagingDestinationOperation,
} from "../federation/federation-messaging-tools";
import { MessagingAccessControl } from "../messaging/core/messaging-access-control";
import type { MessagingAccessContext, MessagingAccessHost } from "../messaging/core/messaging-access-context";
import {
  fullAccessRiskPresentationForContext,
  normalizeMessagingFullAccessControls,
} from "../messaging/core/messaging-access-helpers";
import type { FullAccessEscalationContext, MessagingFullAccessControls } from "../messaging/core/messaging-callback-helpers";
import { agentMessagingTurnKey, type ActiveAgentMessagingOrigin } from "../messaging/core/messaging-backend-event-helpers";
import { isPromiseLike } from "../messaging/core/messaging-inbound-helpers";
import {
  DesktopMessagingBackendBridge,
  type DesktopMessagingFederationBridge,
} from "../messaging/desktop-backend-bridge";
import { messagingAccessHarness } from "./fixtures/messaging-access-harness";
import { messagingModules } from "./fixtures/messaging-controller-modules";

const { readOverlay } = vi.hoisted(() => ({
  readOverlay: vi.fn(),
}));

vi.mock("../storage/desktop-overlay-store", () => ({
  getDesktopOverlayStore: () => ({
    getThreadOverlayState: readOverlay,
  }),
}));

function makeEvent(overrides?: Partial<MessagingInboundTextEvent>): MessagingInboundTextEvent {
  return {
    id: "evt-1",
    kind: "text",
    receivedAt: 1_000,
    actor: { platformUserId: "actor-1", displayName: "Ada" },
    channel: {
      channel: "telegram",
      conversation: { id: "conv-1", kind: "topic", title: "Dev Topic" },
    },
    text: "hello",
    ...overrides,
  };
}

function makeBinding(overrides?: Partial<MessagingBindingRecord>): MessagingBindingRecord {
  return {
    id: "binding-1",
    backend: "codex",
    threadId: "thread-1",
    channel: {
      channel: "telegram",
      conversation: { id: "conv-1", kind: "topic" },
    },
    authorizedActorIds: ["actor-1"],
    createdAt: 100,
    updatedAt: 100,
    ...overrides,
  };
}

function makeSession(overrides?: Partial<MessagingBrowseSessionRecord>): MessagingBrowseSessionRecord {
  return {
    id: "session-1",
    allowedActorIds: ["actor-1"],
    channel: {
      channel: "telegram",
      conversation: { id: "conv-1", kind: "topic" },
    },
    launchAction: "start_new_thread",
    mode: "projects",
    pageIndex: 0,
    pageSize: 5,
    createdAt: 100,
    updatedAt: 100,
    expiresAt: 2_000,
    surface: { channel: "telegram", id: "surf-picker" },
    ...overrides,
  };
}

describe("bound-reply admission (#5089) & contained-Outpost binding matrices", () => {
  afterEach(() => {
    setFederationMessagingDestinationHandler(undefined);
    readOverlay.mockReset();
    vi.restoreAllMocks();
  });

  it("exhaustively verifies requireFullAccessReply across all 64 (enforced x authorized x remote x grant-subset) combinations", async () => {
    const requiredPerms: readonly MessagingPermissionId[] = [
      "message.reply",
      "thread.execution.full_access",
      "federation.remote_control",
    ];
    let allowedCount = 0;
    let silentDenyCount = 0;
    let notifiedDenyCount = 0;

    for (const enforced of [false, true]) {
      for (const authorized of [false, true]) {
        for (const remote of [false, true]) {
          for (let mask = 0; mask < 8; mask += 1) {
            const grants = new Set<MessagingPermissionId>();
            for (let bit = 0; bit < requiredPerms.length; bit += 1) {
              if ((mask & (1 << bit)) !== 0) {
                grants.add(requiredPerms[bit]!);
              }
            }

            let resolveCount = 0;
            const auditRecords: Record<string, unknown>[] = [];
            const deliveredIntents: unknown[] = [];

            const event = makeEvent();
            const access = new MessagingAccessControl(
              {
                config: {
                  rbacPolicy: {
                    isEnforcing: () => enforced,
                    resolve: () => ({
                      permissions: new Set(grants),
                      roleIds: ["role_test"],
                      matchedSubjects: [],
                      rejected: grants.size === 0,
                    }),
                    resolveIfEnforcing: () => {
                      resolveCount += 1;
                      return enforced
                        ? {
                            permissions: new Set(grants),
                            roleIds: ["role_test"],
                            matchedSubjects: [],
                            rejected: grants.size === 0,
                          }
                        : null;
                    },
                  },
                },
                now: () => 5_000,
                logger: {},
                host: () => ({
                  desktopActivityLog: () => ({
                    record: (entry: Record<string, unknown>) => auditRecords.push(entry),
                  }),
                  newIntentId: (prefix: string) => `${prefix}-1`,
                  deliver: async (intent: unknown) => {
                    deliveredIntents.push(intent);
                    return { channel: "telegram", deliveredAt: 5_000, outcome: "presented" };
                  },
                }),
              } as unknown as MessagingAccessContext,
              authorized ? [event.actor.platformUserId] : [],
            );

            const decision = access.requireFullAccessReply(event, remote);
            expect(resolveCount).toBe(1);

            if (!enforced) {
              // Legacy mode: strictly synchronous boolean matching actor allowlist.
              expect(decision).toBe(authorized);
              expect(auditRecords).toHaveLength(0);
              expect(deliveredIntents).toHaveLength(0);
              if (authorized) allowedCount += 1;
              else silentDenyCount += 1;
              continue;
            }

            const needed = remote ? requiredPerms : requiredPerms.slice(0, 2);
            const firstMissing = needed.find((perm) => !grants.has(perm));

            if (!firstMissing) {
              // Allowed path MUST stay synchronous (no Promise yield).
              expect(decision).toBe(true);
              expect(isPromiseLike(decision)).toBe(false);
              expect(auditRecords).toHaveLength(0);
              expect(deliveredIntents).toHaveLength(0);
              allowedCount += 1;
            } else if (firstMissing === "message.reply") {
              // Missing reply floor is silent (no error card), audited once.
              expect(decision).toBe(false);
              expect(isPromiseLike(decision)).toBe(false);
              expect(deliveredIntents).toHaveLength(0);
              expect(auditRecords).toHaveLength(1);
              expect(auditRecords[0]).toMatchObject({
                kind: "inbound-rejected",
                payload: {
                  reason: "unauthorized-capability",
                  permission: "message.reply",
                  auditAction: "message:full-access",
                },
              });
              silentDenyCount += 1;
            } else {
              // Missing full_access or remote_control notifies the user and resolves false.
              expect(isPromiseLike(decision)).toBe(true);
              expect(await decision).toBe(false);
              expect(deliveredIntents).toHaveLength(1);
              expect(auditRecords).toHaveLength(1);
              expect(auditRecords[0]).toMatchObject({
                kind: "inbound-rejected",
                payload: {
                  reason: "unauthorized-capability",
                  permission: firstMissing,
                  auditAction: "message:full-access",
                },
              });
              notifiedDenyCount += 1;
            }
          }
        }
      }
    }

    expect(allowedCount).toBeGreaterThan(0);
    expect(silentDenyCount).toBeGreaterThan(0);
    expect(notifiedDenyCount).toBeGreaterThan(0);
  });

  it("exhaustively verifies Full Access warning, session risk, remote scope, and helper policies", async () => {
    // 1. normalizeMessagingFullAccessControls defaults and overrides
    expect(normalizeMessagingFullAccessControls(undefined)).toEqual({
      allowEscalation: true,
      allowThreadResume: true,
      warningPolicy: "dismissable",
      authorizedUsers: {},
      dismissWarning: undefined,
      canDismissWarning: undefined,
    });
    expect(
      normalizeMessagingFullAccessControls({
        allowEscalation: false,
        allowThreadResume: false,
        warningPolicy: "always",
      }),
    ).toEqual({
      allowEscalation: false,
      allowThreadResume: false,
      warningPolicy: "always",
      authorizedUsers: {},
      dismissWarning: undefined,
      canDismissWarning: undefined,
    });

    // 2. fullAccessRiskPresentationForContext across context kind x surface presence x mode
    const liveBinding = makeBinding({
      statusSurface: { channel: "telegram", id: "live-s" },
      pinnedStatusSurface: { channel: "telegram", id: "pin-s" },
    });
    const pinnedOnlyBinding = makeBinding({
      pinnedStatusSurface: { channel: "telegram", id: "pin-s" },
    });
    const bareBinding = makeBinding();
    const session = makeSession();

    const contexts: readonly {
      label: string;
      ctx: FullAccessEscalationContext;
      expectedSurfaceId: string | undefined;
      expectedBinding: MessagingBindingRecord | undefined;
    }[] = [
      {
        label: "thread-live+pin",
        ctx: { kind: "thread", backend: "codex", threadId: "t1", binding: liveBinding },
        expectedSurfaceId: "live-s",
        expectedBinding: liveBinding,
      },
      {
        label: "thread-pin-only",
        ctx: { kind: "thread", backend: "codex", threadId: "t1", binding: pinnedOnlyBinding },
        expectedSurfaceId: "pin-s",
        expectedBinding: pinnedOnlyBinding,
      },
      {
        label: "thread-no-surface",
        ctx: { kind: "thread", backend: "codex", threadId: "t1", binding: bareBinding },
        expectedSurfaceId: undefined,
        expectedBinding: bareBinding,
      },
      {
        label: "thread-no-binding",
        ctx: { kind: "thread", backend: "codex", threadId: "t1" },
        expectedSurfaceId: undefined,
        expectedBinding: undefined,
      },
      {
        label: "new-thread",
        ctx: { kind: "new-thread", session },
        expectedSurfaceId: "surf-picker",
        expectedBinding: undefined,
      },
      {
        label: "resume-thread",
        ctx: { kind: "resume-thread", backend: "codex", threadId: "t1", session },
        expectedSurfaceId: "surf-picker",
        expectedBinding: undefined,
      },
    ];
    for (const mode of ["message", "surface"] as const) {
      for (const entry of contexts) {
        const res = fullAccessRiskPresentationForContext(entry.ctx, mode);
        if (mode === "message") {
          expect(res, `${entry.label}:message`).toEqual({});
        } else {
          expect(res.surface?.id, `${entry.label}:surface`).toBe(entry.expectedSurfaceId);
          expect(res.binding, `${entry.label}:binding`).toBe(entry.expectedBinding);
        }
      }
    }

    // 3. resolveFullAccessWarning Cartesian matrix
    const dummyAccess = new MessagingAccessControl(
      {
        config: {},
        now: () => 1_000,
        logger: {},
        host: () => ({}) as MessagingAccessHost,
      } as unknown as MessagingAccessContext,
      ["actor-1"],
    );
    const event = makeEvent();
    const globalPolicies = ["always", "never", "dismissable"] as const;
    const contactOverrides = [undefined, "default", "always", "never", "dismissable"] as const;

    let warnTrue = 0;
    let warnFalse = 0;
    let canDismissTrue = 0;
    for (const globalPolicy of globalPolicies) {
      for (const override of contactOverrides) {
        for (const dismissed of [false, true]) {
          for (const hasDismissFn of [false, true]) {
            for (const canPersist of [undefined, false, true] as const) {
              const controls: MessagingFullAccessControls = {
                allowEscalation: true,
                allowThreadResume: true,
                warningPolicy: globalPolicy,
                authorizedUsers: {
                  telegram: [
                    {
                      id: "actor-1",
                      displayName: "Ada",
                      ...(override !== undefined ? { fullAccessWarningOverride: override } : {}),
                      fullAccessWarningDismissed: dismissed,
                    },
                  ],
                },
                ...(hasDismissFn ? { dismissWarning: async () => {} } : {}),
                ...(canPersist !== undefined
                  ? { canDismissWarning: async () => canPersist }
                  : {}),
              };

              const res = await dummyAccess.resolveFullAccessWarning(controls, event);
              const effective = override === undefined || override === "default"
                ? globalPolicy
                : override;

              expect(res.policy).toBe(effective);
              if (effective === "never") {
                expect(res).toEqual({ canDismiss: false, policy: "never", shouldWarn: false });
              } else if (effective === "always") {
                expect(res).toEqual({ canDismiss: false, policy: "always", shouldWarn: true });
              } else {
                const expectedCanDismiss = hasDismissFn && (canPersist ?? true);
                expect(res).toEqual({
                  canDismiss: expectedCanDismiss,
                  policy: "dismissable",
                  shouldWarn: !dismissed,
                });
              }

              if (res.shouldWarn) warnTrue += 1;
              else warnFalse += 1;
              if (res.canDismiss) canDismissTrue += 1;
            }
          }
        }
      }
    }
    expect(warnTrue).toBeGreaterThan(0);
    expect(warnFalse).toBeGreaterThan(0);
    expect(canDismissTrue).toBeGreaterThan(0);

    // 4. resolveFullAccessRiskForSession Cartesian matrix
    const riskOutcomes = new Set<string>();
    for (const alreadyAccepted of [false, true]) {
      for (const allowEscalation of [false, true]) {
        for (const warningPolicy of globalPolicies) {
          for (const source of ["session", "default", "project"] as const) {
            const violations: unknown[] = [];
            const errors: unknown[] = [];
            const access = new MessagingAccessControl(
              {
                config: {
                  fullAccessControls: {
                    allowEscalation,
                    allowThreadResume: allowEscalation,
                    warningPolicy,
                  },
                  onFullAccessPolicyViolation: (entry: unknown) => {
                    violations.push(entry);
                  },
                },
                now: () => 2_000,
                logger: {},
                host: () => ({
                  newIntentId: () => "err-1",
                  deliver: async (intent: unknown) => {
                    errors.push(intent);
                    return { channel: "telegram", deliveredAt: 2_000, outcome: "presented" };
                  },
                }),
              } as unknown as MessagingAccessContext,
              ["actor-1"],
            );

            expect(await access.canResumeFullAccessThreads()).toBe(allowEscalation);
            const s = makeSession({
              ...(alreadyAccepted ? { fullAccessRiskAcceptedAt: 900 } : {}),
            });
            const outcome = await access.resolveFullAccessRiskForSession(s, event, {
              executionModeSource: source,
            } as Parameters<MessagingAccessControl["resolveFullAccessRiskForSession"]>[2]);
            riskOutcomes.add(outcome);

            if (alreadyAccepted) {
              expect(outcome).toBe("accepted");
              expect(violations).toHaveLength(0);
            } else if (!allowEscalation) {
              expect(outcome).toBe("blocked");
              expect(violations).toHaveLength(1);
              expect(errors).toHaveLength(1);
            } else if (warningPolicy === "dismissable" && source !== "session") {
              expect(outcome).toBe("accepted");
            } else if (warningPolicy === "never") {
              expect(outcome).toBe("accepted");
            } else {
              expect(outcome).toBe("warning");
            }
          }
        }
      }
    }
    expect(riskOutcomes).toEqual(new Set(["accepted", "blocked", "warning"]));

    // 5. monitorAuthorizedActorIds, admitsAnyActor, requireRemoteScope, and admission fallback
    const emptyListAccess = new MessagingAccessControl(
      {
        config: {},
        now: () => 1_000,
        logger: {},
        host: () => ({}) as MessagingAccessHost,
      } as unknown as MessagingAccessContext,
      [],
    );
    expect(emptyListAccess.monitorAuthorizedActorIds(event)).toEqual(["actor-1"]);
    expect(emptyListAccess.admitsAnyActor(["anyone"])).toBe(true);
    expect(emptyListAccess.isAuthorized("actor-1")).toBe(false);
    emptyListAccess.updateAuthorizedActorIds(["actor-1", "actor-2"]);
    expect(emptyListAccess.monitorAuthorizedActorIds(event)).toEqual(["actor-1", "actor-2"]);
    expect(emptyListAccess.admitsAnyActor(["stranger"])).toBe(false);
    expect(emptyListAccess.admitsAnyActor(["stranger", "actor-2"])).toBe(true);
    expect(emptyListAccess.isAuthorized("actor-1")).toBe(true);
    expect(emptyListAccess.authorizeInboundAdmission(event)).toBe(true);

    // requireRemoteScope across undefined, local, remote targets
    const targets: readonly (FederationTarget | undefined)[] = [
      undefined,
      { scope: "local" },
      { scope: "remote", instanceId: "peer-1" },
    ];
    for (const hasGrant of [false, true]) {
      const access = new MessagingAccessControl(
        {
          config: {
            rbacPolicy: {
              isEnforcing: () => true,
              resolve: () => ({
                permissions: new Set<MessagingPermissionId>(
                  hasGrant ? ["federation.remote_control"] : ["message.reply"],
                ),
                roleIds: ["r1"],
                matchedSubjects: [],
                rejected: false,
              }),
            },
          },
          now: () => 1_000,
          logger: {},
          host: () => ({
            desktopActivityLog: () => undefined,
            newIntentId: () => "id-1",
            deliver: async () => ({ channel: "telegram", deliveredAt: 1_000, outcome: "presented" }),
          }),
        } as unknown as MessagingAccessContext,
        ["actor-1"],
      );
      for (const target of targets) {
        const expected = target?.scope !== "remote" || hasGrant;
        expect(
          await access.requireRemoteScope(event, target, "test:scope", { notify: false }),
        ).toBe(expected);
      }
      expect(await access.requireRemoteScopeForBinding(event, undefined, "test:undef")).toBe(true);
    }
  });

  it("exhaustively checks DesktopMessagingBackendBridge.getThreadAdmissionState across backends, caches, overlays, and remote targets (#5089)", async () => {
    const backends: readonly AppServerBackendKind[] = [
      "codex",
      "claude",
      "acp:antigravity",
      "acp:grok",
    ];
    const modes: readonly (ThreadExecutionMode | undefined)[] = [
      undefined,
      "default",
      "full-access",
    ];

    let acpPreferredCount = 0;
    let overlayPreferredCount = 0;
    let undefinedThreadCount = 0;

    for (const backend of backends) {
      for (const cachedPresent of [false, true]) {
        for (const cachedMode of cachedPresent ? modes : [undefined]) {
          for (const overlayPresent of [false, true]) {
            for (const overlayMode of overlayPresent ? modes : [undefined]) {
              readOverlay.mockResolvedValueOnce(
                overlayPresent
                  ? {
                      backend,
                      threadId: "thread-m",
                      ...(overlayMode !== undefined ? { executionMode: overlayMode } : {}),
                      extraLinkedDirectories: [],
                    }
                  : undefined,
              );

              const registry = {
                getCachedThreadSummary: () =>
                  cachedPresent
                    ? {
                        id: "thread-m",
                        source: backend,
                        title: "Matrix thread",
                        linkedDirectories: [],
                        ...(cachedMode !== undefined ? { executionMode: cachedMode } : {}),
                      }
                    : undefined,
                getActiveTurnForThread: () => undefined,
                getPendingRequestForThread: () => undefined,
                isThreadTurnOccupied: () => false,
                getQueuedExecutionModeForThread: () => undefined,
                getQueuedTurnsForThread: () => [],
              } as unknown as DesktopBackendRegistry;

              const ownerBridge = new DesktopMessagingBackendBridge(registry);
              const state = await ownerBridge.getThreadAdmissionState({
                backend,
                threadId: "thread-m",
              });

              if (!cachedPresent && !overlayPresent) {
                expect(state.thread).toBeUndefined();
                undefinedThreadCount += 1;
                continue;
              }

              const isAppliedAcp = backend === "acp:antigravity" || backend === "acp:grok";
              const expectedMode = isAppliedAcp
                ? cachedMode
                : overlayMode ?? cachedMode;

              expect(
                state.thread?.executionMode,
                `${backend} cached=${String(cachedPresent)}:${String(cachedMode)} overlay=${String(overlayPresent)}:${String(overlayMode)}`,
              ).toBe(expectedMode);

              if (isAppliedAcp && cachedPresent && cachedMode !== overlayMode && overlayMode !== undefined) {
                acpPreferredCount += 1;
              }
              if (!isAppliedAcp && overlayMode !== undefined && cachedMode !== undefined && overlayMode !== cachedMode) {
                overlayPreferredCount += 1;
              }
            }
          }
        }
      }
    }

    expect(acpPreferredCount).toBeGreaterThan(0);
    expect(overlayPreferredCount).toBeGreaterThan(0);
    expect(undefinedThreadCount).toBeGreaterThan(0);

    // Remote admission rejects mismatched backend or threadId returned by peer, and requires upgrade on method_not_found.
    const remoteTarget = { scope: "remote" as const, instanceId: "peer-remote" };
    const makeRemoteBridge = (resolver: () => Promise<unknown>) =>
      new DesktopMessagingBackendBridge(
        {} as DesktopBackendRegistry,
        {
          connectedPeerTargets: () => [
            { target: remoteTarget, label: "Peer Remote", capabilities: ["messaging_route"] },
          ],
          remoteBackend: () => ({ resolveThreadAdmissionState: resolver }),
        } as unknown as DesktopMessagingFederationBridge,
      );

    await expect(
      makeRemoteBridge(async () => ({
        threadStatus: "idle",
        thread: { id: "other-thread", source: "codex", title: "Wrong", linkedDirectories: [] },
      })).getThreadAdmissionState({
        backend: "codex",
        threadId: "thread-m",
        federationTarget: remoteTarget,
      }),
    ).rejects.toThrow("different thread");

    await expect(
      makeRemoteBridge(async () => ({
        threadStatus: "idle",
        thread: { id: "thread-m", source: "claude", title: "Wrong backend", linkedDirectories: [] },
      })).getThreadAdmissionState({
        backend: "codex",
        threadId: "thread-m",
        federationTarget: remoteTarget,
      }),
    ).rejects.toThrow("different thread");

    await expect(
      makeRemoteBridge(async () => {
        throw Object.assign(new Error("method_not_found"), { code: "method_not_found" });
      }).getThreadAdmissionState({
        backend: "codex",
        threadId: "thread-m",
        federationTarget: remoteTarget,
      }),
    ).rejects.toThrow("Upgrade the owning instance");
  });

  it("exhaustively verifies handleFederationMessagingDestination containment and error translation", async () => {
    const authorizeOp: FederationMessagingDestinationOperation = {
      kind: "authorize",
      context: { backend: "codex", threadId: "t1" },
      check: {
        backend: "codex",
        threadId: "t1",
        category: "messaging_context",
        tool: "send_private_response",
      },
    };
    const requestOp: FederationMessagingDestinationOperation = {
      kind: "request",
      request: {
        operation: "get_current_messaging_surface",
        context: { backend: "codex", threadId: "t1" },
        args: {},
      },
    };

    // Unregistered handler throws unavailable regardless of contained flag.
    setFederationMessagingDestinationHandler(undefined);
    for (const contained of [false, true]) {
      await expect(
        handleFederationMessagingDestination(authorizeOp, "peer-1", contained),
      ).rejects.toThrow("unavailable");
    }

    // Default `contained = false` parameter passes denied result through without throwing.
    setFederationMessagingDestinationHandler(async (_op, _caller, isContained) => {
      expect(isContained).toBe(false);
      return { allowed: false };
    });
    expect(await handleFederationMessagingDestination(authorizeOp, "peer-default")).toEqual({
      allowed: false,
    });

    const outcomes: readonly {
      label: string;
      op: FederationMessagingDestinationOperation;
      result: { allowed: boolean } | { ok: boolean; data?: unknown; error?: { code: "forbidden"; message: string } };
      denied: boolean;
    }[] = [
      { label: "authorize-allow", op: authorizeOp, result: { allowed: true }, denied: false },
      { label: "authorize-deny", op: authorizeOp, result: { allowed: false }, denied: true },
      { label: "request-ok", op: requestOp, result: { ok: true, data: {} }, denied: false },
      {
        label: "request-fail",
        op: requestOp,
        result: { ok: false, error: { code: "forbidden", message: "no" } },
        denied: true,
      },
    ];

    let threwRoleDenied = 0;
    let passedThrough = 0;

    for (const contained of [false, true]) {
      for (const item of outcomes) {
        const seenArgs: unknown[] = [];
        setFederationMessagingDestinationHandler(async (op, caller, isContained) => {
          seenArgs.push([op.kind, caller, isContained]);
          return item.result as Awaited<ReturnType<typeof handleFederationMessagingDestination>>;
        });

        if (contained && item.denied) {
          await expect(
            handleFederationMessagingDestination(item.op, "outpost-1", contained),
            `${item.label}:contained`,
          ).rejects.toThrow("Contained messaging destination");
          await expect(
            handleFederationMessagingDestination(item.op, "outpost-1", contained),
          ).rejects.toBeInstanceOf(FederationRoleDeniedError);
          threwRoleDenied += 1;
        } else {
          const res = await handleFederationMessagingDestination(item.op, "outpost-1", contained);
          expect(res, `${item.label}:contained=${String(contained)}`).toEqual(item.result);
          passedThrough += 1;
        }
        expect(seenArgs).toContainEqual([item.op.kind, "outpost-1", contained]);
      }
    }

    expect(threwRoleDenied).toBe(2);
    expect(passedThrough).toBe(6);
  });

  it("exhaustively verifies authorizeRetainedTool, retainedSourceIsAuthorized (including revokedAt:0), tools.messaging_profile_settings federation denial, and manage_pwragent lifecycle double-gate", async () => {
    // 1. Contained vs full peer retained tool matrix across binding/revocation/remote-grant/provider-admission
    let retainedAllowed = 0;
    let retainedDenied = 0;

    const fRetained = await messagingAccessHarness();
    try {
      fRetained.controllerOptions.adapter.retainedSourceConnectionId = () => "fixture-connection";
      const original = (await fRetained.store.getBinding("fixture-binding"))!;
      for (const containedPeer of [false, true]) {
        for (const requestingInstanceId of [undefined, "outpost-1", "other-peer"] as const) {
          for (const hasRemoteGrant of [false, true]) {
            for (const revokedAt of [undefined, 0, 2_000] as const) {
              for (const providerAdmission of [true, false, undefined] as const) {
                fRetained.policy.named = new Set<MessagingPermissionId>(
                  hasRemoteGrant
                    ? ["message.reply", "federation.remote_control"]
                    : ["message.reply"],
                );
                fRetained.controllerOptions.adapter.authorizeRetainedSource = async () => providerAdmission;

                await fRetained.store.upsertBinding({
                  ...original,
                  revokedAt: undefined,
                  federatedThread: {
                    backend: "codex",
                    threadId: "fixture-thread",
                    target: { scope: "remote", instanceId: "outpost-1" },
                  },
                });
                if (revokedAt !== undefined) {
                  await fRetained.store.revokeBinding({ bindingId: original.id, revokedAt });
                }

                const context: PwrAgentMessagingContext = {
                  backend: "codex",
                  threadId: "fixture-thread",
                  causalMessagingSource: fRetained.source.ref,
                  ...(requestingInstanceId !== undefined ? { requestingInstanceId } : {}),
                  ...(containedPeer ? { containedPeer: true } : {}),
                };
                const res = await fRetained.controller.authorizeRetainedTool(context, {
                  backend: "codex",
                  threadId: "fixture-thread",
                  category: "messaging_context",
                  tool: "send_messaging_file",
                });

                const containedOk = !containedPeer
                  || (revokedAt === undefined && requestingInstanceId === "outpost-1");
                const crossInstanceOk = !requestingInstanceId || hasRemoteGrant;
                const sourceOk = providerAdmission === true && revokedAt === undefined;
                const expectedAllowed = containedOk && crossInstanceOk && sourceOk;

                expect(
                  res.allowed,
                  `retained(contained=${String(containedPeer)}, req=${String(requestingInstanceId)}, remoteGrant=${String(hasRemoteGrant)}, revokedAt=${String(revokedAt)}, adm=${String(providerAdmission)})`,
                ).toBe(expectedAllowed);
                expect(res.owns).toBe(true);

                if (res.allowed) retainedAllowed += 1;
                else retainedDenied += 1;
              }
            }
          }
        }
      }

      // 2. Regression guard: retainedSourceIsAuthorized rejects revokedAt: 0 even if store returns a revoked record.
      fRetained.controllerOptions.adapter.authorizeRetainedSource = async () => true;
      const owner = messagingModules(fRetained.controller).access;
      vi.spyOn(fRetained.store, "findActiveBindingForChannel").mockResolvedValueOnce({
        ...original,
        revokedAt: 0,
      });
      expect(await owner.retainedSourceIsAuthorized(fRetained.source, true, false)).toBe(false);

      // 4. manage_pwragent lifecycle double-gate matrix: legacy mode always fails closed with rbacNotEnforced,
      //    enforcing mode requires BOTH tools.instance_management and tools.instance_lifecycle.
      for (const enforcing of [false, true]) {
        for (const hasMgmt of [false, true]) {
          for (const hasLifecycle of [false, true]) {
            fRetained.policy.enforcing = enforcing;
            fRetained.policy.named = new Set<MessagingPermissionId>([
              ...(hasMgmt ? (["tools.instance_management"] as const) : []),
              ...(hasLifecycle ? (["tools.instance_lifecycle"] as const) : []),
            ]);
            const res = fRetained.controller.checkDynamicToolPermission(
              {
                backend: "codex",
                threadId: "fixture-thread",
                category: "app_management",
                tool: "manage_pwragent",
              },
              fRetained.source,
            );
            if (!enforcing) {
              expect(res).toEqual({
                owns: true,
                allowed: false,
                permission: "tools.instance_lifecycle",
                rbacNotEnforced: true,
              });
            } else if (hasMgmt && hasLifecycle) {
              expect(res).toEqual({ owns: true, allowed: true });
            } else {
              expect(res).toEqual({
                owns: true,
                allowed: false,
                permission: hasMgmt ? "tools.instance_lifecycle" : "tools.instance_management",
              });
            }
          }
        }
      }

      // 5. retainedSourceHasPermissions helper check (requires both thread.resume and tools.thread_inspection when enforcing)
      for (const enforcing of [false, true]) {
        for (const hasResume of [false, true]) {
          for (const hasInspect of [false, true]) {
            fRetained.policy.enforcing = enforcing;
            fRetained.policy.named = new Set<MessagingPermissionId>([
              ...(hasResume ? (["thread.resume"] as const) : []),
              ...(hasInspect ? (["tools.thread_inspection"] as const) : []),
            ]);
            expect(owner.retainedSourceHasPermissions(fRetained.source)).toBe(
              !enforcing || (hasResume && hasInspect),
            );
          }
        }
      }
    } finally {
      await fRetained.close();
    }

    expect(retainedAllowed).toBeGreaterThan(0);
    expect(retainedDenied).toBeGreaterThan(0);

    // 3. tools.messaging_profile_settings matrix: denies federation calls (even on default-agent route!),
    //    denies legacy mode, denies federated bindings, allows local active attributed turn.
    const fProfile = await messagingAccessHarness("telegram", false, "default-agent");
    try {
      fProfile.controllerOptions.adapter.retainedSourceConnectionId = () => "fixture-connection";
      fProfile.controllerOptions.adapter.authorizeRetainedSource = async () => true;

      const defaultSource = fProfile.requests.remember({
        agent: { backend: "codex", threadId: "fixture-thread" },
        connectionId: "fixture-connection",
        event: fProfile.event(),
      })!;
      const host = messagingModules(fProfile.controller).accessHost();
      const activeOrigins = host.activeAgentMessagingOriginsByTurnKey as Map<string, ActiveAgentMessagingOrigin>;
      const turnKey = agentMessagingTurnKey("codex", "fixture-thread", "turn-profile");

      for (const enforcing of [false, true]) {
        for (const hasProfileGrant of [false, true]) {
          for (const requestingInstanceId of [undefined, "peer-remote"] as const) {
            for (const federatedBinding of [false, true]) {
              fProfile.policy.enforcing = enforcing;
              fProfile.policy.named = new Set<MessagingPermissionId>(
                hasProfileGrant
                  ? ["message.reply", "tools.messaging_profile_settings", "federation.remote_control"]
                  : ["message.reply", "federation.remote_control"],
              );

              const origin: ActiveAgentMessagingOrigin = {
                binding: federatedBinding
                  ? makeBinding({
                      federatedThread: {
                        backend: "codex",
                        threadId: "fixture-thread",
                        target: { scope: "remote", instanceId: "peer-remote" },
                      },
                    })
                  : undefined,
                event: defaultSource.event,
                source: defaultSource,
              } as ActiveAgentMessagingOrigin;
              activeOrigins.set(turnKey, origin);

              const result = await fProfile.controller.authorizeRetainedTool(
                {
                  backend: "codex",
                  threadId: "fixture-thread",
                  turnId: "turn-profile",
                  causalMessagingSource: defaultSource.ref,
                  ...(requestingInstanceId ? { requestingInstanceId } : {}),
                },
                {
                  backend: "codex",
                  threadId: "fixture-thread",
                  turnId: "turn-profile",
                  category: "messaging_context",
                  tool: "set_messaging_working_updates_default",
                },
              );

              const expected = enforcing
                && hasProfileGrant
                && !requestingInstanceId
                && !federatedBinding;
              expect(
                result.allowed,
                `profileSettings(enforcing=${String(enforcing)}, grant=${String(hasProfileGrant)}, req=${String(requestingInstanceId)}, fedBinding=${String(federatedBinding)})`,
              ).toBe(expected);
              expect(result.owns).toBe(true);
            }
          }
        }
      }
    } finally {
      await fProfile.close();
    }
  });

  it("kills every guard branch across retainedSourceIsAuthorized, bucket admission inference, turn-origin fallback, and dynamic tool checks", async () => {
    const f = await messagingAccessHarness();
    try {
      const owner = messagingModules(f.controller).access;
      const host = messagingModules(f.controller).accessHost();
      const activeOrigins = host.activeAgentMessagingOriginsByTurnKey as Map<string, ActiveAgentMessagingOrigin>;
      const original = (await f.store.getBinding("fixture-binding"))!;

      // 1. resolveActorPermissions: named vs dmBucket vs channelBucket admission-path inference
      const seenAdmissions: Array<{ actorId: string; admittedVia?: { dmBucket?: boolean; channelBucket?: boolean } }> = [];
      const origPolicy = f.controllerOptions.rbacPolicy!;
      f.controllerOptions.rbacPolicy = {
        ...origPolicy,
        resolveIfEnforcing: (input) => {
          seenAdmissions.push({ actorId: input.actorId, admittedVia: input.admittedVia });
          return origPolicy.resolveIfEnforcing!(input);
        },
      };
      // Named actor in DM and topic gets empty admittedVia
      owner.resolveActorPermissions(makeEvent({ actor: { platformUserId: "fixture-actor" }, channel: { channel: "telegram", conversation: { id: "c1", kind: "dm" } } }));
      owner.resolveActorPermissions(makeEvent({ actor: { platformUserId: "fixture-actor" }, channel: { channel: "telegram", conversation: { id: "c1", kind: "topic" } } }));
      // Unnamed actor in DM gets { dmBucket: true }; in topic gets { channelBucket: true }
      owner.resolveActorPermissions(makeEvent({ actor: { platformUserId: "unnamed-actor" }, channel: { channel: "telegram", conversation: { id: "c1", kind: "dm" } } }));
      owner.resolveActorPermissions(makeEvent({ actor: { platformUserId: "unnamed-actor" }, channel: { channel: "telegram", conversation: { id: "c1", kind: "topic" } } }));
      expect(seenAdmissions).toEqual([
        { actorId: "fixture-actor", admittedVia: {} },
        { actorId: "fixture-actor", admittedVia: {} },
        { actorId: "unnamed-actor", admittedVia: { dmBucket: true } },
        { actorId: "unnamed-actor", admittedVia: { channelBucket: true } },
      ]);
      f.controllerOptions.rbacPolicy = origPolicy;

      // 2. requirePermission returns true in legacy mode without auditing
      f.policy.enforcing = false;
      expect(await owner.requirePermission(f.event(), "thread.execution.full_access", "legacy:test")).toBe(true);
      expect(f.activity.list()).toHaveLength(0);
      f.policy.enforcing = true;

      // 3. retainedRequestSource: ambiguous -> undefined, no source & no turnId -> undefined, turnId fallback -> origin.source
      expect(owner.retainedRequestSource({ backend: "codex", threadId: "fixture-thread", causalMessagingAmbiguous: true, causalMessagingSource: f.source.ref })).toBeUndefined();
      expect(owner.retainedRequestSource({ backend: "codex", threadId: "fixture-thread" })).toBeUndefined();
      expect(owner.retainedRequestSource({ backend: "codex", threadId: "fixture-thread", turnId: "missing-turn" })).toBeUndefined();
      const fallbackTurnKey = agentMessagingTurnKey("codex", "fixture-thread", "turn-fallback");
      activeOrigins.set(fallbackTurnKey, {
        event: f.source.event,
        source: f.source,
      } as ActiveAgentMessagingOrigin);
      expect(owner.retainedRequestSource({ backend: "codex", threadId: "fixture-thread", turnId: "turn-fallback" })).toBe(f.source);

      // 4. authorizeRetainedTool returns { owns: false, allowed: false } for missing source or out-of-scope channel
      expect(
        await owner.authorizeRetainedTool(
          { backend: "codex", threadId: "fixture-thread" },
          { backend: "codex", threadId: "fixture-thread", category: "messaging_context", tool: "send_messaging_file" },
        ),
      ).toEqual({ owns: false, allowed: false });
      const wrongPlatformSource = f.requests.remember({
        agent: { backend: "codex", threadId: "fixture-thread" },
        bindingId: "fixture-binding",
        connectionId: "fixture-connection",
        event: { ...f.event(), channel: { ...f.channel, channel: "discord" } },
      })!;
      expect(
        await owner.authorizeRetainedTool(
          { backend: "codex", threadId: "fixture-thread", causalMessagingSource: wrongPlatformSource.ref },
          { backend: "codex", threadId: "fixture-thread", category: "messaging_context", tool: "send_messaging_file" },
        ),
      ).toEqual({ owns: false, allowed: false });

      // 5. retainedSourceIsAuthorized guard matrix: out-of-scope, missing connectionId, mismatch connectionId,
      //    missing authorizeRetainedSource, binding backend/id/thread/localOnly mismatches, default-agent blocked by binding,
      //    default-agent assignment missing/backend/thread mismatch, and verifyAccess forwarding.
      const seenVerifyFlags: boolean[] = [];
      f.controllerOptions.adapter.retainedSourceConnectionId = () => "fixture-connection";
      f.controllerOptions.adapter.authorizeRetainedSource = async (_ev, verify) => {
        seenVerifyFlags.push(Boolean(verify));
        return true;
      };
      expect(await owner.retainedSourceIsAuthorized(wrongPlatformSource)).toBe(false);
      expect(await owner.retainedSourceIsAuthorized({ ...f.source, connectionId: "" })).toBe(false);
      expect(await owner.retainedSourceIsAuthorized({ ...f.source, connectionId: "other-conn" })).toBe(false);
      const savedAuth = f.controllerOptions.adapter.authorizeRetainedSource;
      f.controllerOptions.adapter.authorizeRetainedSource = undefined;
      expect(await owner.retainedSourceIsAuthorized(f.source)).toBe(false);
      f.controllerOptions.adapter.authorizeRetainedSource = savedAuth;
      expect(seenVerifyFlags).toEqual([]);

      // Default verifyAccess=true when omitted
      expect(await owner.retainedSourceIsAuthorized(f.source)).toBe(true);
      expect(seenVerifyFlags).toEqual([true]);

      // Binding mismatches (backend, id, threadId, localOnly with federatedThread)
      expect(await owner.retainedSourceIsAuthorized({ ...f.source, agent: { backend: "claude", threadId: "fixture-thread" } })).toBe(false);
      expect(await owner.retainedSourceIsAuthorized({ ...f.source, bindingId: "other-binding" })).toBe(false);
      expect(await owner.retainedSourceIsAuthorized({ ...f.source, agent: { backend: "codex", threadId: "other-thread" } })).toBe(false);
      await f.store.upsertBinding({
        ...original,
        federatedThread: { backend: "codex", threadId: "fixture-thread", target: { scope: "remote", instanceId: "outpost-1" } },
      });
      expect(await owner.retainedSourceIsAuthorized(f.source, true, true)).toBe(false);
      expect(await owner.retainedSourceIsAuthorized(f.source, true, false)).toBe(true);

      // Default-agent source (no bindingId) fails while an active binding exists on the channel.
      const defaultOnlySource = { ...f.source, bindingId: undefined };
      expect(await owner.retainedSourceIsAuthorized(defaultOnlySource)).toBe(false);
      await f.store.revokeBinding({ bindingId: original.id, revokedAt: 2_000 });
      // No default assignment -> false; wrong backend / wrong threadId -> false; matching -> true.
      expect(await owner.retainedSourceIsAuthorized(defaultOnlySource)).toBe(false);
      await f.store.upsertDefaultAgentAssignment({
        id: "def-1",
        scope: { kind: "conversation", channel: f.channel },
        target: { kind: "agent", backend: "claude", threadId: "fixture-thread" },
        createdAt: 100,
        updatedAt: 100,
      });
      expect(await owner.retainedSourceIsAuthorized(defaultOnlySource)).toBe(false);
      await f.store.upsertDefaultAgentAssignment({
        id: "def-1",
        scope: { kind: "conversation", channel: f.channel },
        target: { kind: "agent", backend: "codex", threadId: "other-thread" },
        createdAt: 100,
        updatedAt: 100,
      });
      expect(await owner.retainedSourceIsAuthorized(defaultOnlySource)).toBe(false);
      await f.store.upsertDefaultAgentAssignment({
        id: "def-1",
        scope: { kind: "conversation", channel: f.channel },
        target: { kind: "agent", backend: "codex", threadId: "fixture-thread" },
        createdAt: 100,
        updatedAt: 100,
      });
      expect(await owner.retainedSourceIsAuthorized(defaultOnlySource)).toBe(true);

      // 6. containedPeer rejects missing source.bindingId and mismatched binding.id even when federatedThread matches
      f.policy.named = new Set<MessagingPermissionId>(["message.reply", "federation.remote_control"]);
      const defaultSourceStored = f.requests.remember({
        agent: { backend: "codex", threadId: "fixture-thread" },
        connectionId: "fixture-connection",
        event: f.event(),
      })!;
      await f.store.upsertBinding({
        ...original,
        revokedAt: undefined,
        federatedThread: { backend: "codex", threadId: "fixture-thread", target: { scope: "remote", instanceId: "outpost-1" } },
      });
      expect(
        await owner.authorizeRetainedTool(
          { backend: "codex", threadId: "fixture-thread", requestingInstanceId: "outpost-1", containedPeer: true, causalMessagingSource: defaultSourceStored.ref },
          { backend: "codex", threadId: "fixture-thread", category: "messaging_context", tool: "send_messaging_file" },
        ),
      ).toEqual({ owns: true, allowed: false, permission: "federation.remote_control" });
      const wrongBindingSource = f.requests.remember({
        agent: { backend: "codex", threadId: "fixture-thread" },
        bindingId: "stale-binding-id",
        connectionId: "fixture-connection",
        event: f.event(),
      })!;
      expect(
        await owner.authorizeRetainedTool(
          { backend: "codex", threadId: "fixture-thread", requestingInstanceId: "outpost-1", containedPeer: true, causalMessagingSource: wrongBindingSource.ref },
          { backend: "codex", threadId: "fixture-thread", category: "messaging_context", tool: "send_messaging_file" },
        ),
      ).toEqual({ owns: true, allowed: false, permission: "federation.remote_control" });

      // Normal authorizeRetainedTool passes verifyAccess=false to provider
      seenVerifyFlags.length = 0;
      expect(
        await owner.authorizeRetainedTool(
          { backend: "codex", threadId: "fixture-thread", requestingInstanceId: "outpost-1", containedPeer: true, causalMessagingSource: f.source.ref },
          { backend: "codex", threadId: "fixture-thread", category: "messaging_context", tool: "send_messaging_file" },
        ),
      ).toEqual({ owns: true, allowed: true });
      expect(seenVerifyFlags).toEqual([false]);

      // 7. tools.messaging_profile_settings: verifies verifyAccess=true, localOnly=true, and rejects active() !== origin drift across await
      f.policy.named = new Set<MessagingPermissionId>(["tools.messaging_profile_settings"]);
      const driftTurnKey = agentMessagingTurnKey("codex", "fixture-thread", "turn-drift");
      const driftOrigin = { event: f.source.event, source: f.source } as ActiveAgentMessagingOrigin;
      activeOrigins.set(driftTurnKey, driftOrigin);
      // With federated binding on channel, localOnly=true denies even if origin.binding is undefined.
      seenVerifyFlags.length = 0;
      expect(
        await owner.authorizeRetainedTool(
          { backend: "codex", threadId: "fixture-thread", turnId: "turn-drift", causalMessagingSource: f.source.ref },
          { backend: "codex", threadId: "fixture-thread", turnId: "turn-drift", category: "messaging_context", tool: "set_messaging_working_updates_default" },
        ),
      ).toEqual({ owns: true, allowed: false, permission: "tools.messaging_profile_settings" });
      expect(seenVerifyFlags).toEqual([true]);

      // Replace with local binding, then drift active origin mid-await -> denied!
      await f.store.upsertBinding({ ...original, revokedAt: undefined, federatedThread: undefined });
      f.controllerOptions.adapter.authorizeRetainedSource = async (_ev, verify) => {
        seenVerifyFlags.push(Boolean(verify));
        activeOrigins.delete(driftTurnKey);
        return true;
      };
      expect(
        await owner.authorizeRetainedTool(
          { backend: "codex", threadId: "fixture-thread", turnId: "turn-drift", causalMessagingSource: f.source.ref },
          { backend: "codex", threadId: "fixture-thread", turnId: "turn-drift", category: "messaging_context", tool: "set_messaging_working_updates_default" },
        ),
      ).toEqual({ owns: true, allowed: false, permission: "tools.messaging_profile_settings" });

      // 8. checkDynamicToolPermission: unattributed, unknown turnId, legacy allow, and explicit remote-arg scope gate
      expect(
        owner.checkDynamicToolPermission({
          backend: "codex",
          threadId: "fixture-thread",
          category: "thread_inspection",
          tool: "read_thread",
        }),
      ).toEqual({ owns: false, allowed: true });
      expect(
        owner.checkDynamicToolPermission({
          backend: "codex",
          threadId: "fixture-thread",
          turnId: "unknown-turn",
          category: "thread_inspection",
          tool: "read_thread",
        }),
      ).toEqual({ owns: false, allowed: true });
      f.policy.enforcing = false;
      expect(
        owner.checkDynamicToolPermission(
          { backend: "codex", threadId: "fixture-thread", category: "thread_inspection", tool: "read_thread" },
          f.source,
        ),
      ).toEqual({ owns: true, allowed: true });
      f.policy.enforcing = true;
      f.policy.named = new Set<MessagingPermissionId>(["tools.thread_inspection"]);
      expect(
        owner.checkDynamicToolPermission(
          {
            backend: "codex",
            threadId: "fixture-thread",
            category: "thread_inspection",
            tool: "read_thread",
            arguments: { instanceId: "peer-remote" },
          },
          f.source,
        ),
      ).toEqual({ owns: true, allowed: false, permission: "federation.remote_control" });
      // Benign tool is allowed locally, but still requires federation.remote_control when targeting a peer.
      expect(
        owner.checkDynamicToolPermission(
          {
            backend: "codex",
            threadId: "fixture-thread",
            category: "messaging_context",
            tool: "get_current_messaging_surface",
          },
          f.source,
        ),
      ).toEqual({ owns: true, allowed: true });
      expect(
        owner.checkDynamicToolPermission(
          {
            backend: "codex",
            threadId: "fixture-thread",
            category: "messaging_context",
            tool: "get_current_messaging_surface",
            arguments: { includeRemote: true },
          },
          f.source,
        ),
      ).toEqual({ owns: true, allowed: false, permission: "federation.remote_control" });
    } finally {
      await f.close();
    }
  });
});
