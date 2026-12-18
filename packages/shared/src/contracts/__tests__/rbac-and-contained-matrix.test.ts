import { describe, expect, it } from "vitest";

import { containedMessagingBindingMatches } from "../../contained-messaging";
import type { FederatedThreadRef } from "../federation";
import { FORGE_AGENT_WRITE_TOOL_GROUPS } from "../forge-agent-tools";
import type { MessagingChannelKind } from "../messaging";
import type { PwrAgentMessagingContext } from "../messaging-tools";
import {
  ALL_MESSAGING_PERMISSIONS,
  BUILT_IN_ROLES,
  MESSAGING_PERMISSION_CATALOG,
  RBAC_BUILT_IN_ROLE_IDS,
  RBAC_POLICY_VERSION,
  STATUS_ACTION_PERMISSIONS,
  emptyRbacPolicy,
  isBuiltInRbacRoleId,
  permissionForActionId,
  permissionForCommandVerb,
  permissionForDynamicTool,
  permissionsForThreadMutation,
  resolveEffectivePermissions,
  roleIsDangerous,
  toolArgsTargetRemoteInstance,
  type MessagingDynamicToolCategory,
  type MessagingPermissionId,
  type RbacAdmittedVia,
  type RbacRoleDefinition,
  type RbacSubject,
  type ThreadMutationFields,
} from "../rbac";

const EXPECTED_ADMIN_ONLY_PERMISSIONS: ReadonlySet<MessagingPermissionId> = new Set([
  "thread.control.archive",
  "approval.respond.escalation",
  "tools.instance_lifecycle",
  "tools.messaging_profile_settings",
  "thread.execution.full_access",
  "federation.remote_control",
]);

const EXPECTED_POWER_USER_TOOLS_ONLY: ReadonlySet<MessagingPermissionId> = new Set([
  "tools.thread_inspection",
  "tools.thread_orchestration",
  "tools.instance_management",
  "tools.forge_write",
]);

const EXPECTED_CHAT_USER_PERMISSIONS: ReadonlySet<MessagingPermissionId> = new Set([
  "message.reply",
  "elicitation.answer",
  "thread.status.view",
]);

const EXPECTED_LIMITED_CHAT_USER_PERMISSIONS: ReadonlySet<MessagingPermissionId> = new Set([
  "message.reply",
  "elicitation.answer",
]);

const PROTOTYPE_SPOOF_KEYS = [
  "toString",
  "constructor",
  "valueOf",
  "hasOwnProperty",
  "__proto__",
  "prototype",
] as const;

describe("shared RBAC & contained-Outpost exhaustive matrices", () => {
  it("classifies every built-in role x permission catalog cell against the independent oracle", () => {
    const builtInIds = Object.values(RBAC_BUILT_IN_ROLE_IDS);
    expect(BUILT_IN_ROLES.map((role) => role.id)).toEqual(builtInIds);
    expect(new Set(ALL_MESSAGING_PERMISSIONS).size).toBe(MESSAGING_PERMISSION_CATALOG.length);

    let grantedCount = 0;
    let deniedCount = 0;

    for (const role of BUILT_IN_ROLES) {
      expect(role.builtIn).toBe(true);
      expect(isBuiltInRbacRoleId(role.id)).toBe(true);
      const rolePerms = new Set(role.permissions);

      const expectedDangerous = role.id === RBAC_BUILT_IN_ROLE_IDS.admin;
      expect(roleIsDangerous(role.permissions)).toBe(expectedDangerous);
      expect(Boolean(role.danger)).toBe(expectedDangerous);

      for (const permission of ALL_MESSAGING_PERMISSIONS) {
        let expected = false;
        if (role.id === RBAC_BUILT_IN_ROLE_IDS.admin) {
          expected = true;
        } else if (role.id === RBAC_BUILT_IN_ROLE_IDS.powerUserTools) {
          expected = !EXPECTED_ADMIN_ONLY_PERMISSIONS.has(permission);
        } else if (role.id === RBAC_BUILT_IN_ROLE_IDS.powerUser) {
          expected = !EXPECTED_ADMIN_ONLY_PERMISSIONS.has(permission)
            && !EXPECTED_POWER_USER_TOOLS_ONLY.has(permission);
        } else if (role.id === RBAC_BUILT_IN_ROLE_IDS.chatUser) {
          expected = EXPECTED_CHAT_USER_PERMISSIONS.has(permission);
        } else if (role.id === RBAC_BUILT_IN_ROLE_IDS.limitedChatUser) {
          expected = EXPECTED_LIMITED_CHAT_USER_PERMISSIONS.has(permission);
        }

        expect(rolePerms.has(permission), `${role.id} x ${permission}`).toBe(expected);
        if (expected) grantedCount += 1;
        else deniedCount += 1;
      }
    }

    expect(grantedCount).toBeGreaterThan(0);
    expect(deniedCount).toBeGreaterThan(0);

    // Every permission individually triggers roleIsDangerous iff full_access or instance_lifecycle.
    for (const permission of ALL_MESSAGING_PERMISSIONS) {
      const expectedDanger = permission === "thread.execution.full_access"
        || permission === "tools.instance_lifecycle";
      expect(roleIsDangerous([permission]), `danger(${permission})`).toBe(expectedDanger);
    }
    expect(roleIsDangerous([])).toBe(false);

    for (const id of ["", "custom_role", "ADMIN", "owner", ...PROTOTYPE_SPOOF_KEYS]) {
      expect(isBuiltInRbacRoleId(id), `isBuiltIn(${id})`).toBe(false);
    }
  });

  it("enumerates subject x platform x admission-path x conversation scope x role resolution", () => {
    const customRoles: RbacRoleDefinition[] = [
      { id: "role_empty", name: "Empty", builtIn: false, permissions: [] },
      { id: "role_detach", name: "Detacher", builtIn: false, permissions: ["thread.detach"] },
      {
        id: RBAC_BUILT_IN_ROLE_IDS.limitedChatUser,
        name: "Impostor Limited",
        builtIn: false,
        permissions: ["thread.execution.full_access", "federation.remote_control"],
      },
    ];
    const roles = [...BUILT_IN_ROLES, ...customRoles];

    const admissionPaths: readonly { label: string; admittedVia?: RbacAdmittedVia }[] = [
      { label: "none", admittedVia: undefined },
      { label: "empty", admittedVia: {} },
      { label: "channel", admittedVia: { channelBucket: true } },
      { label: "dm", admittedVia: { dmBucket: true } },
      { label: "both", admittedVia: { channelBucket: true, dmBucket: true } },
    ];

    const roleAssignments: readonly {
      label: string;
      roleIds: string[];
      expectedPerms: readonly MessagingPermissionId[];
      expectedRoleIds: readonly string[];
    }[] = [
      { label: "empty", roleIds: [], expectedPerms: [], expectedRoleIds: [] },
      { label: "unknown", roleIds: ["missing_role"], expectedPerms: [], expectedRoleIds: [] },
      { label: "zero-perm", roleIds: ["role_empty"], expectedPerms: [], expectedRoleIds: ["role_empty"] },
      {
        label: "built-in-not-shadowed",
        roleIds: [RBAC_BUILT_IN_ROLE_IDS.limitedChatUser],
        expectedPerms: ["message.reply", "elicitation.answer"],
        expectedRoleIds: [RBAC_BUILT_IN_ROLE_IDS.limitedChatUser],
      },
      {
        label: "additive-union-dedup",
        roleIds: ["role_detach", RBAC_BUILT_IN_ROLE_IDS.limitedChatUser, "role_detach", "missing_role"],
        expectedPerms: ["thread.detach", "message.reply", "elicitation.answer"],
        expectedRoleIds: ["role_detach", RBAC_BUILT_IN_ROLE_IDS.limitedChatUser],
      },
    ];

    const subjectVariants: readonly {
      label: string;
      build: (platform: MessagingChannelKind) => RbacSubject;
      matches: (
        targetPlatform: MessagingChannelKind,
        subjectPlatform: MessagingChannelKind,
        actorId: string,
        conversationId: string | undefined,
        admittedVia: RbacAdmittedVia | undefined,
      ) => boolean;
    }[] = [
      {
        label: "actor",
        build: (platform) => ({ kind: "actor", platform, actorId: "U_TARGET" }),
        matches: (tp, sp, actorId) => tp === sp && actorId === "U_TARGET",
      },
      {
        label: "channel_bucket_unscoped",
        build: (platform) => ({ kind: "bucket", platform, bucket: "channel_any_user" }),
        matches: (tp, sp, _a, _c, via) => tp === sp && Boolean(via?.channelBucket),
      },
      {
        label: "channel_bucket_scoped",
        build: (platform) => ({
          kind: "bucket",
          platform,
          bucket: "channel_any_user",
          scopeId: "C_SCOPE",
        }),
        matches: (tp, sp, _a, cid, via) =>
          tp === sp && Boolean(via?.channelBucket) && cid === "C_SCOPE",
      },
      {
        label: "dm_bucket",
        build: (platform) => ({ kind: "bucket", platform, bucket: "dm_any_workspace_user" }),
        matches: (tp, sp, _a, _c, via) => tp === sp && Boolean(via?.dmBucket),
      },
      {
        label: "invalid_bucket",
        build: (platform) => ({
          kind: "bucket",
          platform,
          bucket: "unknown_bucket" as unknown as "channel_any_user",
        }),
        matches: () => false,
      },
    ];

    let allowedCases = 0;
    let rejectedCases = 0;

    for (const targetPlatform of ["slack", "telegram"] as const) {
      for (const subjectPlatform of ["slack", "telegram"] as const) {
        for (const variant of subjectVariants) {
          const subject = variant.build(subjectPlatform);
          for (const actorId of ["U_TARGET", "U_OTHER"]) {
            for (const conversationId of [undefined, "C_SCOPE", "C_OTHER"]) {
              for (const pathCase of admissionPaths) {
                for (const assignment of roleAssignments) {
                  const res = resolveEffectivePermissions({
                    platform: targetPlatform,
                    actorId,
                    conversationId,
                    admittedVia: pathCase.admittedVia,
                    roles,
                    attachments: [{ subject, roleIds: assignment.roleIds }],
                  });

                  const shouldMatchSubject = variant.matches(
                    targetPlatform,
                    subjectPlatform,
                    actorId,
                    conversationId,
                    pathCase.admittedVia,
                  );

                  if (shouldMatchSubject) {
                    expect(res.matchedSubjects).toEqual([subject]);
                    expect(res.roleIds).toEqual(assignment.expectedRoleIds);
                    expect([...res.permissions].sort()).toEqual([...assignment.expectedPerms].sort());
                    expect(res.rejected).toBe(assignment.expectedPerms.length === 0);
                  } else {
                    expect(res.matchedSubjects).toEqual([]);
                    expect(res.roleIds).toEqual([]);
                    expect(res.permissions.size).toBe(0);
                    expect(res.rejected).toBe(true);
                  }

                  if (res.rejected) rejectedCases += 1;
                  else allowedCases += 1;
                }
              }
            }
          }
        }
      }
    }

    expect(allowedCases).toBeGreaterThan(0);
    expect(rejectedCases).toBeGreaterThan(0);

    // Reversed role order (impostor before built-in) also keeps built-in authoritative.
    const reversed = resolveEffectivePermissions({
      platform: "slack",
      actorId: "U_TARGET",
      roles: [...customRoles, ...BUILT_IN_ROLES],
      attachments: [
        {
          subject: { kind: "actor", platform: "slack", actorId: "U_TARGET" },
          roleIds: [RBAC_BUILT_IN_ROLE_IDS.limitedChatUser],
        },
      ],
    });
    expect(reversed.permissions.has("thread.execution.full_access")).toBe(false);
    expect(reversed.permissions.has("message.reply")).toBe(true);
  });

  it("exhaustively maps command verbs, action IDs, todo actions, dynamic tools, mutate_thread fields, and remote args", () => {
    const verbExpected: Record<string, MessagingPermissionId | undefined> = {
      resume: "thread.resume",
      agent: "thread.resume",
      new: "thread.new",
      schedule: "thread.control.schedule",
      scheduled: "thread.control.schedule",
      status: "thread.status.view",
      todos: "thread.status.view",
      continue: "message.reply",
      review: "message.reply",
      p: "message.reply",
      detach: "thread.detach",
      monitor: "thread.monitor",
      help: undefined,
    };
    for (const [verb, expected] of Object.entries(verbExpected)) {
      expect(permissionForCommandVerb(verb)).toBe(expected);
      expect(permissionForActionId(`command:${verb}`)).toBe(expected);
    }
    for (const spoof of [...PROTOTYPE_SPOOF_KEYS, "", "unknown_verb"]) {
      expect(permissionForCommandVerb(spoof), `verb(${spoof})`).toBeUndefined();
      expect(permissionForActionId(spoof), `action(${spoof})`).toBeUndefined();
      expect(permissionForActionId(`command:${spoof}`), `command:${spoof}`).toBeUndefined();
    }

    for (const [actionId, permission] of Object.entries(STATUS_ACTION_PERMISSIONS)) {
      expect(permissionForActionId(actionId)).toBe(permission);
    }
    // Suffix-only lookalikes must NOT match prefix rules (kills startsWith -> endsWith mutants).
    for (const nonPrefix of [
      "x:command:resume",
      "x:handoff:",
      "x:questionnaire:",
      "x:status:model:",
      "x:skills:",
      "x:todo:",
      "todo:x:todo:config:model:",
    ]) {
      if (nonPrefix.startsWith("todo:")) {
        expect(permissionForActionId(nonPrefix)).toBe("thread.status.view");
      } else {
        expect(permissionForActionId(nonPrefix)).toBeUndefined();
      }
    }

    const actionOracle: ReadonlyArray<readonly [string, MessagingPermissionId | undefined]> = [
      ["claude:continue-session", "message.reply"],
      ["review:summary:start", "message.reply"],
      ["handoff:confirm", "thread.control.handoff"],
      ["handoff:confirm-unlock", "thread.control.handoff"],
      ["questionnaire:pick", "elicitation.answer"],
      ["status:model:page:2", "thread.settings.model"],
      ["skills:select", "thread.settings.skills"],
      ["skills:search", "thread.settings.skills"],
      ["todo:prev", "thread.status.view"],
      ["todo:next", "thread.status.view"],
      ["todo:refresh", "thread.status.view"],
      ["todo:back", "thread.status.view"],
      ["todo:config:back", "thread.status.view"],
      ["todo:full-access:cancel", "thread.status.view"],
      ["todo:dismiss", "thread.control.organize"],
      ["todo:done", "thread.control.organize"],
      ["todo:config:provider", "thread.settings.model"],
      ["todo:config:set-provider", "thread.settings.model"],
      ["todo:config:model", "thread.settings.model"],
      ["todo:config:set-model", "thread.settings.model"],
      ["todo:config:model:page:1", "thread.settings.model"],
      ["todo:config:reasoning", "thread.settings.reasoning"],
      ["todo:config:set-reasoning", "thread.settings.reasoning"],
      ["todo:config:speed", "thread.settings.fast_mode"],
      ["todo:config:set-speed", "thread.settings.fast_mode"],
      ["todo:config:machine", "federation.remote_control"],
      ["todo:config:set-machine", "federation.remote_control"],
      ["todo:config:access", "thread.settings.execution_mode"],
      ["todo:config:set-access", "thread.settings.execution_mode"],
      ["todo:config:work-mode", "thread.new"],
      ["todo:config:set-work-mode", "thread.new"],
      ["todo:config:placement", "thread.new"],
      ["todo:config:set-placement", "thread.new"],
      ["todo:dispatch:start_thread", "thread.new"],
      ["todo:reconcile:start_thread", "thread.new"],
      ["todo:dispatch:send_message", "tools.thread_orchestration"],
      ["todo:dispatch:merge_pull_request", "tools.forge_write"],
      ["todo:dispatch:add_forge_hands_off_rule", "tools.forge_write"],
      ["todo:dispatch:start_review", "message.reply"],
      ["todo:dispatch:mark_dependency_done", "message.reply"],
      ["todo:full-access:accept", "thread.execution.full_access"],
      ["todo:full-access:dismiss", "thread.execution.full_access"],
      ["todo:unknown_view_action", "thread.status.view"],
      ["approval:allow", undefined],
      ["cancel", undefined],
    ];
    for (const [actionId, expected] of actionOracle) {
      expect(permissionForActionId(actionId), `actionId(${actionId})`).toBe(expected);
    }

    const dynamicToolCases: ReadonlyArray<
      readonly [MessagingDynamicToolCategory, string, MessagingPermissionId | undefined]
    > = [
      ["thread_inspection", "search_threads", "tools.thread_inspection"],
      ["thread_inspection", "read_thread", "tools.thread_inspection"],
      ["thread_inspection", "rename_current_thread", "thread.settings.name"],
      ["thread_inspection", "mark_project_read", "thread.control.organize"],
      ["thread_inspection", "manage_thread_reactions", "thread.control.organize"],
      ["thread_inspection", "apply_thread_maintenance", "thread.control.archive"],
      ["thread_inspection", "mutate_thread", undefined],
      ["thread_inspection", "schedule_follow_up", "thread.control.schedule"],
      ["thread_inspection", "notify_operator", "thread.control.schedule"],
      ["thread_inspection", "attach_thread_pull_request", "tools.thread_inspection"],
      ["thread_inspection", "detach_thread_pull_request", "tools.thread_inspection"],
      ["forge", "read_pull_request", "tools.thread_inspection"],
      ["forge", "list_issues", "tools.thread_inspection"],
      ["thread_orchestration", "send_message_to_thread", "tools.thread_orchestration"],
      ["thread_orchestration", "register_thread_worktree", "thread.control.archive"],
      ["automation_inspection", "list_automations", "tools.instance_management"],
      ["app_management", "manage_pwragent", "tools.instance_management"],
      ["mcp_connections", "list_mcp_connections", "tools.instance_management"],
      ["messaging_context", "get_messaging_working_updates_default", "tools.messaging_profile_settings"],
      ["messaging_context", "set_messaging_working_updates_default", "tools.messaging_profile_settings"],
      ["messaging_context", "rename_current_messaging_conversation", "thread.settings.name"],
      ["messaging_context", "attach_thread_here", "thread.resume"],
      ["messaging_context", "attach_thread_to_surface", "thread.resume"],
      ["messaging_context", "list_messaging_surfaces", "tools.thread_inspection"],
      ["messaging_context", "send_messaging_file", "message.reply"],
      ["messaging_context", "list_messaging_attachments", "message.reply"],
      ["messaging_context", "export_messaging_attachment", "message.reply"],
      ["messaging_context", "get_current_messaging_surface", undefined],
      ["messaging_context", "send_private_response", undefined],
      ["star_map", "read_star_map_view", "tools.thread_inspection"],
    ];
    for (const [category, tool, expected] of dynamicToolCases) {
      expect(permissionForDynamicTool(category, tool), `${category}:${tool}`).toBe(expected);
    }
    for (const forgeWriteTool of Object.keys(FORGE_AGENT_WRITE_TOOL_GROUPS)) {
      expect(permissionForDynamicTool("forge", forgeWriteTool), `forge:${forgeWriteTool}`).toBe(
        "tools.forge_write",
      );
    }
    expect(
      permissionForDynamicTool("unknown_category" as MessagingDynamicToolCategory, "any_tool"),
    ).toBeUndefined();

    const mutationFieldOracle: Record<
      keyof ThreadMutationFields,
      { sample: unknown; expected: readonly MessagingPermissionId[] }
    > = {
      title: { sample: "New title", expected: ["thread.settings.name"] },
      model: { sample: "gpt-5", expected: ["thread.settings.model"] },
      serviceTier: { sample: "flex", expected: ["thread.settings.model"] },
      reasoningEffort: { sample: "high", expected: ["thread.settings.reasoning"] },
      fastMode: { sample: true, expected: ["thread.settings.fast_mode"] },
      executionMode: { sample: "default", expected: ["thread.settings.execution_mode"] },
      projectPath: { sample: "/repo", expected: ["thread.control.handoff"] },
      archive: { sample: true, expected: ["thread.control.archive"] },
      pinned: { sample: true, expected: ["thread.control.organize"] },
      unread: { sample: false, expected: ["thread.control.organize"] },
      locked: { sample: true, expected: ["thread.control.handoff"] },
      lockNote: { sample: "parked", expected: ["thread.control.handoff"] },
      settled: { sample: true, expected: ["thread.control.organize"] },
      parentThreadId: { sample: "parent-1", expected: ["thread.control.organize"] },
      parentBackend: { sample: "codex", expected: ["thread.control.organize"] },
      detachFromParent: { sample: true, expected: ["thread.control.organize"] },
    };
    for (const [field, spec] of Object.entries(mutationFieldOracle)) {
      expect(permissionsForThreadMutation({ [field]: spec.sample }), `mutate(${field})`).toEqual(
        spec.expected,
      );
      expect(permissionsForThreadMutation({ [field]: undefined }), `mutate(${field}:undef)`).toEqual([]);
    }
    expect(permissionsForThreadMutation({ executionMode: "full-access" })).toEqual([
      "thread.settings.execution_mode",
      "thread.execution.full_access",
    ]);
    expect(permissionsForThreadMutation({ executionMode: "auto" })).toEqual([
      "thread.settings.execution_mode",
    ]);
    expect(permissionsForThreadMutation(null)).toEqual([]);
    expect(permissionsForThreadMutation(undefined)).toEqual([]);
    expect(permissionsForThreadMutation([] as unknown as Record<string, unknown>)).toEqual([]);
    const inheritedArgs = Object.create({ title: "inherited", executionMode: "full-access" });
    expect(permissionsForThreadMutation(inheritedArgs)).toEqual([]);

    const instanceIdVariants: readonly { label: string; value: unknown; triggers: boolean }[] = [
      { label: "undefined", value: undefined, triggers: false },
      { label: "empty", value: "", triggers: false },
      { label: "whitespace", value: "   \t\n ", triggers: false },
      { label: "number", value: 42, triggers: false },
      { label: "peer", value: "peer-alpha", triggers: true },
    ];
    const includeRemoteVariants: readonly { label: string; value: unknown; triggers: boolean }[] = [
      { label: "undefined", value: undefined, triggers: false },
      { label: "false", value: false, triggers: false },
      { label: "string-true", value: "true", triggers: false },
      { label: "one", value: 1, triggers: false },
      { label: "true", value: true, triggers: true },
    ];
    let remoteTrue = 0;
    let remoteFalse = 0;
    for (const inst of instanceIdVariants) {
      for (const inc of includeRemoteVariants) {
        const args: Record<string, unknown> = {};
        if (inst.value !== undefined) args.instanceId = inst.value;
        if (inc.value !== undefined) args.includeRemote = inc.value;
        const expected = inst.triggers || inc.triggers;
        expect(toolArgsTargetRemoteInstance(args), `remote(${inst.label}, ${inc.label})`).toBe(
          expected,
        );
        if (expected) remoteTrue += 1;
        else remoteFalse += 1;
      }
    }
    expect(remoteTrue).toBeGreaterThan(0);
    expect(remoteFalse).toBeGreaterThan(0);
    expect(toolArgsTargetRemoteInstance(null)).toBe(false);
    expect(toolArgsTargetRemoteInstance(undefined)).toBe(false);
    expect(toolArgsTargetRemoteInstance([] as unknown as Record<string, unknown>)).toBe(false);
    const inheritedRemote = Object.create({ instanceId: "peer-1", includeRemote: true });
    expect(toolArgsTargetRemoteInstance(inheritedRemote)).toBe(false);

    expect(emptyRbacPolicy()).toEqual({
      policyVersion: RBAC_POLICY_VERSION,
      enforced: false,
      roles: [],
      attachments: [],
    });
  });

  it("exhaustively enumerates containedMessagingBindingMatches across binding, revocation, scope, instanceId, backend, and threadId", () => {
    const bindingStates = ["missing", "active", "revoked-zero", "revoked-nonzero"] as const;
    const refScopes = ["none", "local", "remote"] as const;
    const instanceCases = ["match", "mismatch", "empty-both", "missing-ctx"] as const;
    const threadCases = ["match", "mismatch", "empty-both"] as const;

    let matchTrue = 0;
    let matchFalse = 0;

    for (const bindingState of bindingStates) {
      for (const refScope of refScopes) {
        for (const instCase of instanceCases) {
          for (const backendMatch of [false, true]) {
            for (const threadCase of threadCases) {
              const ctxInstanceId =
                instCase === "match"
                  ? "outpost-1"
                  : instCase === "mismatch"
                    ? "outpost-1"
                    : instCase === "empty-both"
                      ? ""
                      : undefined;
              const refInstanceId =
                instCase === "match"
                  ? "outpost-1"
                  : instCase === "mismatch"
                    ? "outpost-2"
                    : "";

              const ctxThreadId = threadCase === "empty-both" ? "" : "thread-1";
              const refThreadId =
                threadCase === "match"
                  ? "thread-1"
                  : threadCase === "mismatch"
                    ? "thread-2"
                    : "";

              const context: PwrAgentMessagingContext = {
                backend: "codex",
                threadId: ctxThreadId,
                ...(ctxInstanceId !== undefined ? { requestingInstanceId: ctxInstanceId } : {}),
              };

              const federatedThread: FederatedThreadRef | undefined =
                refScope === "none"
                  ? undefined
                  : refScope === "local"
                    ? {
                        backend: backendMatch ? "codex" : "claude",
                        threadId: refThreadId,
                        target: { scope: "local" },
                      }
                    : {
                        backend: backendMatch ? "codex" : "claude",
                        threadId: refThreadId,
                        target: { scope: "remote", instanceId: refInstanceId },
                      };

              const binding =
                bindingState === "missing"
                  ? undefined
                  : {
                      ...(bindingState === "revoked-zero"
                        ? { revokedAt: 0 }
                        : bindingState === "revoked-nonzero"
                          ? { revokedAt: 1_500 }
                          : {}),
                      ...(federatedThread ? { federatedThread } : {}),
                    };

              const expected =
                bindingState === "active"
                && refScope === "remote"
                && instCase === "match"
                && backendMatch
                && threadCase === "match";

              const actual = containedMessagingBindingMatches(context, binding);
              expect(
                actual,
                `contained(${bindingState}, ${refScope}, ${instCase}, backend=${String(backendMatch)}, ${threadCase})`,
              ).toBe(expected);

              if (actual) matchTrue += 1;
              else matchFalse += 1;
            }
          }
        }
      }
    }

    expect(matchTrue).toBe(1);
    expect(matchFalse).toBeGreaterThan(100);
  });
});
