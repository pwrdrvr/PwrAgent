import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { MessagingChannelKind } from "@pwragent/shared/contracts/messaging";
import {
  ALL_MESSAGING_PERMISSIONS,
  RBAC_BUILT_IN_ROLE_IDS,
  RBAC_FULL_ACCESS_ACKNOWLEDGMENT_PHRASE,
  RBAC_POLICY_VERSION,
  emptyRbacPolicy,
  permissionForActionId,
  permissionForCommandVerb,
  type MessagingPermissionId,
  type RbacAttachment,
  type RbacRoleDefinition,
  type RbacSubject,
} from "@pwragent/shared/contracts/rbac";

import {
  MESSAGING_RBAC_DELETE_ATTACHMENT_CHANNEL,
  MESSAGING_RBAC_DELETE_ROLE_CHANNEL,
  MESSAGING_RBAC_READ_POLICY_CHANNEL,
  MESSAGING_RBAC_READ_SUBJECTS_CHANNEL,
  MESSAGING_RBAC_SET_ENFORCED_CHANNEL,
  MESSAGING_RBAC_WRITE_ATTACHMENT_CHANNEL,
  MESSAGING_RBAC_WRITE_ROLE_CHANNEL,
} from "../../shared/ipc";
import { MESSAGING_COMMAND_CATALOG } from "../messaging/core/messaging-command-catalog";
import { RbacPolicyService, isBuiltInRoleId, sameSubject } from "../messaging/rbac-policy-service";
import {
  rbacPolicySourceFingerprint,
  readRbacPolicy,
  readRbacPolicyState,
  resolveLegacyRbacPolicyJsonPath,
  resolveRbacConfigPath,
  writeRbacPolicy,
} from "../settings/rbac-policy-store";
import type { RecordMessagingActivityInput } from "../storage/messaging-activity-log";

const ipcState = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  messagingConfig: {} as Record<string, unknown>,
  service: undefined as RbacPolicyService | undefined,
}));

vi.mock("electron", () => ({
  ipcMain: {
    handle: (channel: string, handler: (...args: unknown[]) => unknown) => {
      ipcState.handlers.set(channel, handler);
    },
    removeHandler: (channel: string) => {
      ipcState.handlers.delete(channel);
    },
  },
}));

vi.mock("../settings/desktop-settings-singleton", () => ({
  getDesktopConfigStore: () => ({
    read: (domain: string) => (domain === "messaging" ? ipcState.messagingConfig : {}),
  }),
}));

vi.mock("../messaging/rbac-policy-service", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../messaging/rbac-policy-service")>();
  return {
    ...actual,
    getRbacPolicyService: () => {
      if (!ipcState.service) {
        throw new Error("test service not configured");
      }
      return ipcState.service;
    },
  };
});

import { registerMessagingRbacIpcHandlers } from "../shell/ipc/messaging-rbac";

const PLATFORMS: readonly MessagingChannelKind[] = [
  "telegram",
  "discord",
  "slack",
  "mattermost",
  "feishu",
  "line",
];

describe("desktop messaging RBAC store, service, and IPC boundary matrices", () => {
  let tmpHome: string;
  let storeOptions: { env: NodeJS.ProcessEnv };

  beforeEach(() => {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "pwragent-rbac-matrix-"));
    storeOptions = { env: { PWRAGENT_HOME: tmpHome, PWRAGENT_PROFILE: "default" } };
    ipcState.handlers.clear();
    ipcState.messagingConfig = {};
    ipcState.service = undefined;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(tmpHome, { recursive: true, force: true });
  });

  it("verifies every desktop command catalog verb stays mapped to a valid catalog permission", () => {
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
    for (const spec of MESSAGING_COMMAND_CATALOG) {
      expect(Object.hasOwn(verbExpected, spec.verb), `unlisted verb ${spec.verb}`).toBe(true);
      const expected = verbExpected[spec.verb];
      expect(permissionForCommandVerb(spec.verb)).toBe(expected);
      expect(permissionForActionId(`command:${spec.verb}`)).toBe(expected);
      if (expected !== undefined) {
        expect(ALL_MESSAGING_PERMISSIONS).toContain(expected);
      }
    }
    for (const id of Object.values(RBAC_BUILT_IN_ROLE_IDS)) {
      expect(isBuiltInRoleId(id)).toBe(true);
    }
    expect(isBuiltInRoleId("custom_role")).toBe(false);
  });

  it("enforces fail-closed vs fail-open store parity across TOML and legacy JSON corruption cases", () => {
    const configPath = resolveRbacConfigPath(storeOptions);
    const legacyPath = resolveLegacyRbacPolicyJsonPath(storeOptions);
    fs.mkdirSync(path.dirname(configPath), { recursive: true });

    // 1. Legacy JSON sanitizers match TOML row sanitizers (reject empty platform, arrays, invalid bucket, reserved ids).
    fs.writeFileSync(
      legacyPath,
      JSON.stringify({
        policyVersion: 2,
        enforced: true,
        roles: [
          null,
          [],
          { id: "", name: "Empty id", permissions: ["message.reply"] },
          { id: "no_name", permissions: ["message.reply"] },
          { id: RBAC_BUILT_IN_ROLE_IDS.admin, name: "Impostor", permissions: [] },
          {
            id: "role_ok",
            name: "OK",
            description: "Custom desc",
            builtIn: true,
            danger: true,
            permissions: ["message.reply", 123, null],
          },
        ],
        attachments: [
          null,
          [],
          { subject: [], roleIds: ["role_ok"] },
          { subject: { kind: "actor", platform: "", actorId: "U1" }, roleIds: ["role_ok"] },
          { subject: { kind: "actor", platform: "slack", actorId: "" }, roleIds: ["role_ok"] },
          { subject: { kind: "bucket", platform: "slack", bucket: "bogus" }, roleIds: ["role_ok"] },
          { subject: { kind: "bogus", platform: "slack" }, roleIds: ["role_ok"] },
          {
            subject: { kind: "actor", platform: "slack", actorId: "U1" },
            roleIds: ["role_ok", 42],
            displayName: "Alice",
          },
          {
            subject: {
              kind: "bucket",
              platform: "slack",
              bucket: "channel_any_user",
              scopeId: "C9",
            },
            roleIds: ["chat_user"],
          },
          {
            subject: {
              kind: "bucket",
              platform: "slack",
              bucket: "dm_any_workspace_user",
              scopeId: "",
            },
            roleIds: ["limited_chat_user"],
          },
        ],
      }),
    );

    const legacyState = readRbacPolicyState(storeOptions);
    expect(legacyState.failClosed).toBe(false);
    expect(legacyState.ignoredReservedRoleIds).toEqual([RBAC_BUILT_IN_ROLE_IDS.admin]);
    expect(legacyState.policy).toEqual({
      policyVersion: 2,
      enforced: true,
      roles: [
        {
          id: "role_ok",
          name: "OK",
          description: "Custom desc",
          builtIn: false,
          danger: true,
          permissions: ["message.reply"],
        },
      ],
      attachments: [
        {
          subject: { kind: "actor", platform: "slack", actorId: "U1" },
          roleIds: ["role_ok"],
          displayName: "Alice",
        },
        {
          subject: {
            kind: "bucket",
            platform: "slack",
            bucket: "channel_any_user",
            scopeId: "C9",
          },
          roleIds: ["chat_user"],
        },
        {
          subject: {
            kind: "bucket",
            platform: "slack",
            bucket: "dm_any_workspace_user",
          },
          roleIds: ["limited_chat_user"],
        },
      ],
    });

    // 2. Round-trip through TOML preserves all normalized fields and retires legacy JSON.
    writeRbacPolicy(legacyState.policy, storeOptions);
    expect(fs.existsSync(legacyPath)).toBe(false);
    expect(fs.existsSync(`${legacyPath}.migrated`)).toBe(true);
    const fromToml = readRbacPolicy(storeOptions);
    expect(fromToml).toEqual({
      ...legacyState.policy,
      policyVersion: RBAC_POLICY_VERSION,
    });

    // Writing identical policy is a no-op (does not rewrite or rename the file).
    const writeSpy = vi.spyOn(fs, "writeFileSync");
    const renameSpy = vi.spyOn(fs, "renameSync");
    try {
      writeRbacPolicy(fromToml, storeOptions);
      expect(writeSpy).not.toHaveBeenCalled();
      expect(renameSpy).not.toHaveBeenCalled();
    } finally {
      writeSpy.mockRestore();
      renameSpy.mockRestore();
    }

    // 3. TOML row sanitizers drop malformed rows identically to legacy JSON.
    fs.writeFileSync(
      configPath,
      [
        "[messaging.rbac]",
        "enforced = false",
        "",
        "[[messaging.rbac.roles]]",
        'id = ""',
        'name = "Blank"',
        'permissions = ["message.reply"]',
        "",
        "[[messaging.rbac.roles]]",
        'id = "no_name"',
        'permissions = ["message.reply"]',
        "",
        "[[messaging.rbac.roles]]",
        `id = "${RBAC_BUILT_IN_ROLE_IDS.chatUser}"`,
        'name = "Shadow"',
        'permissions = ["thread.execution.full_access"]',
        "",
        "[[messaging.rbac.roles]]",
        'id = "valid_role"',
        'name = "Valid"',
        'description = "Desc"',
        "danger = true",
        'permissions = ["message.reply"]',
        "",
        "[[messaging.rbac.attachments]]",
        'platform = ""',
        'subject_kind = "actor"',
        'actor_id = "U1"',
        'role_ids = ["valid_role"]',
        "",
        "[[messaging.rbac.attachments]]",
        'platform = "slack"',
        'subject_kind = "actor"',
        'actor_id = ""',
        'role_ids = ["valid_role"]',
        "",
        "[[messaging.rbac.attachments]]",
        'platform = "slack"',
        'subject_kind = "bucket"',
        'bucket = "invalid_bucket"',
        'role_ids = ["valid_role"]',
        "",
        "[[messaging.rbac.attachments]]",
        'platform = "slack"',
        'subject_kind = "bucket"',
        'bucket = "channel_any_user"',
        'scope_id = "C42"',
        'role_ids = ["valid_role"]',
        'display_name = "Chan"',
        "",
      ].join("\n"),
    );
    const sanitizedToml = readRbacPolicyState(storeOptions);
    expect(sanitizedToml.failClosed).toBe(false);
    expect(sanitizedToml.ignoredReservedRoleIds).toEqual([RBAC_BUILT_IN_ROLE_IDS.chatUser]);
    expect(sanitizedToml.policy.enforced).toBe(false);
    expect(sanitizedToml.policy.roles).toEqual([
      {
        id: "valid_role",
        name: "Valid",
        description: "Desc",
        builtIn: false,
        danger: true,
        permissions: ["message.reply"],
      },
    ]);
    expect(sanitizedToml.policy.attachments).toEqual([
      {
        subject: {
          kind: "bucket",
          platform: "slack",
          bucket: "channel_any_user",
          scopeId: "C42",
        },
        roleIds: ["valid_role"],
        displayName: "Chan",
      },
    ]);

    // 4. Service.read() exposes ignoredReservedRoleIds when present and omits when absent; exposes failClosed.
    const service = new RbacPolicyService(storeOptions);
    expect(service.read()).toMatchObject({
      enforced: false,
      ignoredReservedRoleIds: [RBAC_BUILT_IN_ROLE_IDS.chatUser],
    });
    expect(service.read().failClosed).toBeUndefined();

    // Rewriting clean policy clears ignoredReservedRoleIds from service.read().
    writeRbacPolicy({ ...emptyRbacPolicy(), enforced: true }, storeOptions);
    expect(service.read().ignoredReservedRoleIds).toBeUndefined();

    // Corrupt TOML surfaces failClosed: true on service.read().
    fs.writeFileSync(configPath, "[messaging.rbac]\nenforced = true\n[broken");
    expect(service.read()).toMatchObject({ enforced: true, failClosed: true });

    // 5. Fingerprint returns null when statSync fails and triggers a fresh read on cached service.
    fs.writeFileSync(configPath, "");
    writeRbacPolicy({ ...emptyRbacPolicy(), enforced: false }, storeOptions);
    expect(service.isEnforcing()).toBe(false);
    expect(rbacPolicySourceFingerprint(storeOptions)).toContain("|");
    const statSpy = vi.spyOn(fs, "statSync").mockImplementationOnce(() => {
      throw new Error("EACCES");
    });
    const readCountSpy = vi.spyOn(fs, "readFileSync");
    expect(service.isEnforcing()).toBe(false);
    expect(readCountSpy).toHaveBeenCalled();
    statSpy.mockRestore();
    readCountSpy.mockRestore();

    // 6. Non-ENOENT read error sets retryRead: true and fails closed.
    const readSpy = vi.spyOn(fs, "readFileSync").mockImplementationOnce(() => {
      throw Object.assign(new Error("EPERM"), { code: "EPERM" });
    });
    expect(readRbacPolicyState(storeOptions)).toEqual({
      policy: { ...emptyRbacPolicy(), enforced: true },
      failClosed: true,
      ignoredReservedRoleIds: [],
      retryRead: true,
    });
    readSpy.mockRestore();
  });

  it("enforces sameSubject identity matrix, custom-role update preservation, and prevents setEnforced(false) from seeding", () => {
    const subjects: RbacSubject[] = [
      { kind: "actor", platform: "slack", actorId: "U1" },
      { kind: "actor", platform: "slack", actorId: "U2" },
      { kind: "actor", platform: "telegram", actorId: "U1" },
      { kind: "bucket", platform: "slack", bucket: "channel_any_user" },
      { kind: "bucket", platform: "slack", bucket: "channel_any_user", scopeId: "C1" },
      { kind: "bucket", platform: "slack", bucket: "channel_any_user", scopeId: "C2" },
      { kind: "bucket", platform: "slack", bucket: "dm_any_workspace_user" },
      { kind: "bucket", platform: "discord", bucket: "channel_any_user" },
    ];
    for (let i = 0; i < subjects.length; i += 1) {
      for (let j = 0; j < subjects.length; j += 1) {
        expect(sameSubject(subjects[i]!, subjects[j]!), `same(${i}, ${j})`).toBe(i === j);
      }
    }

    const auditRows: RecordMessagingActivityInput[] = [];
    const service = new RbacPolicyService(storeOptions, (entry) => auditRows.push(entry));

    // Updating one custom role preserves sibling custom roles and replaces without duplicating.
    expect(
      service.upsertRole({
        id: "role_a",
        name: "Role A",
        builtIn: false,
        permissions: ["message.reply"],
      }),
    ).toEqual({ ok: true });
    expect(
      service.upsertRole({
        id: "role_b",
        name: "Role B",
        builtIn: false,
        permissions: ["thread.status.view", "thread.detach"],
      }),
    ).toEqual({ ok: true });
    expect(
      service.upsertRole({
        id: "role_a",
        name: "Role A Updated",
        builtIn: false,
        permissions: ["message.reply", "thread.resume"],
      }),
    ).toEqual({ ok: true });

    const customRoles = service.allRoles().filter((role) => !role.builtIn);
    expect(customRoles.map((r) => r.id).sort()).toEqual(["role_a", "role_b"]);
    const updatedA = customRoles.find((r) => r.id === "role_a");
    expect(updatedA).toMatchObject({
      name: "Role A Updated",
      builtIn: false,
      permissions: ["message.reply", "thread.resume"],
    });
    expect(auditRows.at(-1)?.payload).toMatchObject({
      action: "role-updated",
      roleId: "role_a",
      permissions: ["message.reply", "thread.resume"],
      previousPermissions: ["message.reply"],
    });

    // Regression guard: setEnforced(false, seed) must NOT seed attachments on an empty policy.
    const countBefore = auditRows.length;
    const seed: RbacAttachment[] = [
      {
        subject: { kind: "actor", platform: "slack", actorId: "U1" },
        roleIds: [RBAC_BUILT_IN_ROLE_IDS.admin],
        displayName: "Alice",
      },
    ];

    expect(service.setEnforced(false, seed)).toEqual({ ok: true });
    expect(service.isEnforcing()).toBe(false);
    expect(service.attachments()).toEqual([]);
    expect(auditRows).toHaveLength(countBefore);

    // Enabling with seed DOES seed once when attachments are empty and audits the seed count.
    expect(service.setEnforced(true, seed)).toEqual({ ok: true });
    expect(service.isEnforcing()).toBe(true);
    expect(service.attachments()).toHaveLength(1);
    expect(auditRows.at(-1)).toMatchObject({
      kind: "policy",
      platform: "desktop",
      payload: { action: "enforcement-enabled", seededAttachments: 1, editedBy: "local-operator" },
    });

    // Upserting a scoped bucket attachment then clearing it with empty roleIds removes it cleanly.
    expect(
      service.upsertAttachment({
        subject: { kind: "bucket", platform: "slack", bucket: "channel_any_user", scopeId: "C1" },
        roleIds: [RBAC_BUILT_IN_ROLE_IDS.chatUser],
      }),
    ).toEqual({ ok: true });
    expect(auditRows.at(-1)?.summary).toContain("any-channel-user bucket (C1)");

    expect(
      service.upsertAttachment({
        subject: { kind: "bucket", platform: "slack", bucket: "channel_any_user", scopeId: "C1" },
        roleIds: [],
      }),
    ).toEqual({ ok: true });
    expect(auditRows.at(-1)?.summary).toContain("Removed all roles");
    expect(service.attachments()).toHaveLength(1);

    // Audit sink failures never break policy persistence (fail-soft observability).
    const throwingService = new RbacPolicyService(storeOptions, () => {
      throw new Error("audit db unavailable");
    });
    expect(
      throwingService.upsertRole({
        id: "role_resilient",
        name: "Resilient",
        builtIn: false,
        permissions: ["message.reply"],
      }),
    ).toEqual({ ok: true });
    expect(throwingService.allRoles().some((r) => r.id === "role_resilient")).toBe(true);
  });

  it("exercises all 7 RBAC IPC handlers, Slack bucket gating, explicit vs auto seed, and two-factor acknowledgment", async () => {
    const auditRows: RecordMessagingActivityInput[] = [];
    const service = new RbacPolicyService(storeOptions, (entry) => auditRows.push(entry));
    ipcState.service = service;

    registerMessagingRbacIpcHandlers();
    const invoke = async <T>(channel: string, request?: unknown): Promise<T> => {
      const handler = ipcState.handlers.get(channel);
      expect(handler, `missing IPC handler ${channel}`).toBeDefined();
      return (await handler!({}, request)) as T;
    };

    // 1. READ_SUBJECTS when Slack is absent vs restricted vs open buckets.
    ipcState.messagingConfig = {
      telegram: { authorizedUserIds: [{ id: "tg-1", displayName: "Turing" }] },
    };
    const noSlackResp = await invoke<{ subjects: { subject: RbacSubject; bucket?: boolean }[] }>(
      MESSAGING_RBAC_READ_SUBJECTS_CHANNEL,
    );
    expect(noSlackResp.subjects).toHaveLength(1);
    expect(noSlackResp.subjects.some((s) => s.bucket)).toBe(false);

    ipcState.messagingConfig = {
      slack: {
        authorizedUserIds: [{ id: "sl-1", displayName: "Ada" }],
        channelUserAccessMode: "authorized_users_only",
        dmAccessMode: "authorized_users_only",
      },
    };
    const restrictedSlackResp = await invoke<{ subjects: { subject: RbacSubject; bucket?: boolean }[] }>(
      MESSAGING_RBAC_READ_SUBJECTS_CHANNEL,
    );
    expect(restrictedSlackResp.subjects).toHaveLength(1);
    expect(restrictedSlackResp.subjects.some((s) => s.bucket)).toBe(false);

    ipcState.messagingConfig = {
      telegram: { authorizedUserIds: [{ id: "tg-1", displayName: "Turing" }] },
      discord: { authorizedUserIds: [{ id: "dc-1" }] },
      mattermost: { authorizedUserIds: [{ id: "mm-1" }] },
      slack: {
        authorizedUserIds: [{ id: "sl-1", displayName: "Ada" }],
        channelUserAccessMode: "any_channel_user",
        dmAccessMode: "any_workspace_user",
      },
      feishu: { authorizedUserIds: [{ id: "fs-1" }] },
      line: { authorizedUserIds: [{ id: "ln-1" }] },
    };
    const subjectsResp = await invoke<{ subjects: { subject: RbacSubject; bucket?: boolean }[] }>(
      MESSAGING_RBAC_READ_SUBJECTS_CHANNEL,
    );
    expect(subjectsResp.subjects).toHaveLength(PLATFORMS.length + 2);
    for (const platform of PLATFORMS) {
      expect(
        subjectsResp.subjects.some((s) => s.subject.kind === "actor" && s.subject.platform === platform),
      ).toBe(true);
    }

    // 2. WRITE_ROLE two-factor matrix: dangerous permissions x acknowledgment variants.
    const rolePermissionCases: readonly {
      id: string;
      permissions: MessagingPermissionId[];
      dangerous: boolean;
    }[] = [
      { id: "role_safe", permissions: ["message.reply", "thread.status.view"], dangerous: false },
      { id: "role_full", permissions: ["message.reply", "thread.execution.full_access"], dangerous: true },
      { id: "role_life", permissions: ["tools.instance_management", "tools.instance_lifecycle"], dangerous: true },
    ];
    const ackVariants: readonly { label: string; ack: string | undefined; valid: boolean }[] = [
      { label: "missing", ack: undefined, valid: false },
      { label: "empty", ack: "", valid: false },
      { label: "wrong", ack: "yes I agree", valid: false },
      { label: "trimmed-exact", ack: `  ${RBAC_FULL_ACCESS_ACKNOWLEDGMENT_PHRASE}  `, valid: true },
    ];
    let writeAllowed = 0;
    let writeBlocked = 0;
    for (const roleCase of rolePermissionCases) {
      for (const ackCase of ackVariants) {
        const resp = await invoke<{ ok: boolean; error?: string }>(MESSAGING_RBAC_WRITE_ROLE_CHANNEL, {
          role: {
            id: roleCase.id,
            name: roleCase.id,
            builtIn: false,
            permissions: roleCase.permissions,
          },
          ...(ackCase.ack !== undefined ? { fullAccessAcknowledgment: ackCase.ack } : {}),
        });
        const expectedOk = !roleCase.dangerous || ackCase.valid;
        expect(resp.ok, `writeRole(${roleCase.id}, ${ackCase.label})`).toBe(expectedOk);
        if (!expectedOk) {
          expect(resp.error).toContain("confirmation phrase");
        }
        if (expectedOk) writeAllowed += 1;
        else writeBlocked += 1;
      }
    }
    expect(writeAllowed).toBeGreaterThan(0);
    expect(writeBlocked).toBeGreaterThan(0);

    // 3. Built-in role write/delete rejected via IPC.
    expect(
      (
        await invoke<{ ok: boolean }>(MESSAGING_RBAC_WRITE_ROLE_CHANNEL, {
          role: {
            id: RBAC_BUILT_IN_ROLE_IDS.chatUser,
            name: "Shadow",
            builtIn: false,
            permissions: ["message.reply"],
          },
        })
      ).ok,
    ).toBe(false);
    expect(
      (
        await invoke<{ ok: boolean }>(MESSAGING_RBAC_DELETE_ROLE_CHANNEL, {
          roleId: RBAC_BUILT_IN_ROLE_IDS.admin,
        })
      ).ok,
    ).toBe(false);

    // 4. SET_ENFORCED(false) does not synthesize attachments; explicit empty array does not auto-synthesize.
    expect(
      await invoke<{ ok: boolean }>(MESSAGING_RBAC_SET_ENFORCED_CHANNEL, { enforced: false }),
    ).toEqual({ ok: true });
    expect(service.attachments()).toEqual([]);

    expect(
      await invoke<{ ok: boolean }>(MESSAGING_RBAC_SET_ENFORCED_CHANNEL, {
        enforced: true,
        synthesizedAttachments: [],
      }),
    ).toEqual({ ok: true });
    expect(service.attachments()).toEqual([]);

    // Disabling then enabling without synthesizedAttachments auto-synthesizes all known subjects with displayName.
    expect(
      await invoke<{ ok: boolean }>(MESSAGING_RBAC_SET_ENFORCED_CHANNEL, { enforced: false }),
    ).toEqual({ ok: true });
    expect(
      await invoke<{ ok: boolean }>(MESSAGING_RBAC_SET_ENFORCED_CHANNEL, { enforced: true }),
    ).toEqual({ ok: true });
    const policyAfterEnable = await invoke<{
      enforced: boolean;
      attachments: RbacAttachment[];
      roles: RbacRoleDefinition[];
    }>(MESSAGING_RBAC_READ_POLICY_CHANNEL);
    expect(policyAfterEnable.enforced).toBe(true);
    expect(policyAfterEnable.attachments).toHaveLength(PLATFORMS.length + 2);
    expect(
      policyAfterEnable.attachments.find(
        (a) => a.subject.kind === "actor" && a.subject.actorId === "tg-1",
      )?.displayName,
    ).toBe("Turing");

    // 5. WRITE_ATTACHMENT, DELETE_ATTACHMENT, DELETE_ROLE round-trip.
    const slackActor: RbacSubject = { kind: "actor", platform: "slack", actorId: "sl-1" };
    expect(
      await invoke<{ ok: boolean }>(MESSAGING_RBAC_WRITE_ATTACHMENT_CHANNEL, {
        attachment: { subject: slackActor, roleIds: ["role_safe"], displayName: "Ada" },
      }),
    ).toEqual({ ok: true });
    expect(
      await invoke<{ ok: boolean }>(MESSAGING_RBAC_DELETE_ROLE_CHANNEL, {
        roleId: "role_safe",
      }),
    ).toEqual({ ok: true });
    expect(
      await invoke<{ ok: boolean }>(MESSAGING_RBAC_DELETE_ATTACHMENT_CHANNEL, {
        subject: { kind: "actor", platform: "telegram", actorId: "tg-1" },
      }),
    ).toEqual({ ok: true });

    const finalPolicy = await invoke<{
      attachments: RbacAttachment[];
      roles: RbacRoleDefinition[];
    }>(MESSAGING_RBAC_READ_POLICY_CHANNEL);
    expect(finalPolicy.attachments).toHaveLength(PLATFORMS.length);
    expect(finalPolicy.roles.some((r) => r.id === "role_safe")).toBe(false);
  });
});
