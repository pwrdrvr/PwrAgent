import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { AppServerPendingRequestNotification } from "../contracts/normalized-app-server";
import {
  buildPendingRequestActions,
  buildPendingRequestApprovalContext,
  buildPendingRequestResponse,
  extractPendingRequestApprovalWarnings,
  readPendingRequestBypassSandbox,
  readPendingRequestDistinctReason,
  SANDBOX_BYPASS_APPROVAL_WARNING,
  type PendingRequestDecision,
} from "../pending-request-response";

const filePathArb = fc.stringMatching(/^\/[a-z0-9_-]{1,8}(?:\/[a-z0-9_.-]{1,8}){0,2}$/);

const requestedPermissionProfileArb = fc.record({
  network: fc.option(fc.record({ enabled: fc.boolean() }), { nil: null }),
  fileSystem: fc.option(
    fc.record({
      read: fc.option(fc.array(filePathArb, { maxLength: 3 }), { nil: null }),
      write: fc.option(fc.array(filePathArb, { maxLength: 3 }), { nil: null }),
    }),
    { nil: null },
  ),
});

describe("item/permissions/requestApproval wire contract (property)", () => {
  it("always emits { permissions, scope } matching Codex PermissionsRequestApprovalResponse and never { decision }", () => {
    fc.assert(
      fc.property(
        requestedPermissionProfileArb,
        fc.constantFrom<PendingRequestDecision>("approve", "decline", "cancel"),
        (permissions, decision) => {
          const request: AppServerPendingRequestNotification = {
            method: "item/permissions/requestApproval",
            params: {
              threadId: "thread-1",
              turnId: "turn-1",
              itemId: "item-1",
              requestId: "req-1",
              permissions,
            },
          };

          const actions = buildPendingRequestActions(request);
          expect(actions.length).toBeGreaterThanOrEqual(3);

          // Every built action must conform to PermissionsRequestApprovalResponse.
          for (const action of actions) {
            expect(action.response).not.toHaveProperty("decision");
            expect(action.response).toHaveProperty("permissions");
            const payload = action.response as {
              permissions: Record<string, unknown>;
              scope: string;
            };
            expect(["turn", "session"]).toContain(payload.scope);
            const granted = payload.permissions;
            if (action.decision === "decline" || action.decision === "cancel") {
              expect(granted).toEqual({});
              expect(payload.scope).toBe("turn");
            } else {
              expect(payload.scope).toBe(
                action.decision === "accept_for_session" ? "session" : "turn",
              );
              if (permissions.network !== null) {
                expect(granted.network).toEqual(permissions.network);
              } else {
                expect(granted).not.toHaveProperty("network");
              }
              if (permissions.fileSystem !== null) {
                expect(granted.fileSystem).toEqual(permissions.fileSystem);
              } else {
                expect(granted).not.toHaveProperty("fileSystem");
              }
            }
          }

          // String decisions also produce wire-compliant { permissions, scope } responses.
          const response = buildPendingRequestResponse(request, decision) as {
            permissions: Record<string, unknown>;
            scope: string;
          };
          expect(response).not.toHaveProperty("decision");
          expect(response).toHaveProperty("permissions");
          expect(response.scope).toBe("turn");
          if (decision === "decline" || decision === "cancel") {
            expect(response.permissions).toEqual({});
          }
        },
      ),
    );
  });

  it("extracts additionalPermissions.macos fields for command approval context", () => {
    const macosArb = fc.record({
      preferences: fc.option(fc.constantFrom("read_only", "read_write"), { nil: undefined }),
      automations: fc.option(fc.oneof(fc.constant("all"), fc.array(fc.stringMatching(/^[a-z0-9.-]{1,12}$/), { minLength: 1, maxLength: 2 })), { nil: undefined }),
      launchServices: fc.option(fc.boolean(), { nil: undefined }),
      accessibility: fc.option(fc.boolean(), { nil: undefined }),
      calendar: fc.option(fc.boolean(), { nil: undefined }),
      reminders: fc.option(fc.boolean(), { nil: undefined }),
      contacts: fc.option(fc.constantFrom("none", "read_only", "read_write"), { nil: undefined }),
    }).filter((record) =>
      record.preferences !== undefined
      || record.automations !== undefined
      || record.launchServices === true
      || record.accessibility === true
      || record.calendar === true
      || record.reminders === true
      || (record.contacts !== undefined && record.contacts !== "none"),
    );

    fc.assert(
      fc.property(macosArb, (macos) => {
        const request: AppServerPendingRequestNotification = {
          method: "item/commandExecution/requestApproval",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            itemId: "item-1",
            requestId: "req-1",
            command: "osascript -e 'tell application \"System Events\" to keystroke \"a\"'",
            additionalPermissions: {
              network: null,
              fileSystem: null,
              macos,
            },
          },
        };

        const context = buildPendingRequestApprovalContext(request);
        expect(context?.macosPermissions).toBeDefined();
        expect(context?.macosPermissions?.length).toBeGreaterThan(0);
      }),
    );
  });

  it("surfaces the outside-sandbox warning for every sandbox-bypass wire shape without duplicating an existing sandbox warning", () => {
    const bypassVariantArb = fc.constantFrom(
      { bypassSandbox: true },
      { BypassSandbox: true },
      { bypass_sandbox: "true" },
      { dangerouslyDisableSandbox: true },
      { with_escalated_permissions: true },
      { sandboxPermissions: "require_escalated" },
      { arguments: { dangerouslyDisableSandbox: true } },
      { rawInput: { BypassSandbox: true } },
    );

    fc.assert(
      fc.property(bypassVariantArb, fc.boolean(), (bypassFields, hasExplicitSandboxWarning) => {
        const params: Record<string, unknown> = {
          threadId: "thread-1",
          requestId: "req-sandbox",
          command: ".local/bench/target/release/profile_tree /",
          ...bypassFields,
          ...(hasExplicitSandboxWarning
            ? { securityWarning: "Runs outside the sandbox with full filesystem access." }
            : {}),
        };
        expect(readPendingRequestBypassSandbox(params)).toBe(true);
        const warnings = extractPendingRequestApprovalWarnings(params);
        if (hasExplicitSandboxWarning) {
          expect(warnings).toEqual(["Runs outside the sandbox with full filesystem access."]);
        } else {
          expect(warnings).toContain(SANDBOX_BYPASS_APPROVAL_WARNING);
        }
        const context = buildPendingRequestApprovalContext({
          method: "item/commandExecution/requestApproval",
          params: params as AppServerPendingRequestNotification["params"],
        });
        expect(context?.bypassSandbox).toBe(true);
      }),
    );
  });

  it("distinguishes real approval reasons from boilerplate command lead-ins", () => {
    const reasonArb = fc
      .stringMatching(/^[A-Z][a-z]{3,12}(?: [a-z]{2,10}){2,5}\.$/)
      .filter((value) => !/^(?:Claude|Antigravity)/i.test(value));

    fc.assert(
      fc.property(reasonArb, (reason) => {
        const command = "npm view pwragent version";
        expect(
          readPendingRequestDistinctReason(
            {
              prompt: "Antigravity wants to run a command",
              reason: "Antigravity wants to run a command",
            },
            command,
          ),
        ).toBeUndefined();
        expect(
          readPendingRequestDistinctReason(
            {
              prompt: "Antigravity wants to run a command",
              reason,
            },
            command,
          ),
        ).toBe(reason);
      }),
    );
  });

  it("extracts blockedPath and additional filesystem and network permissions into approval context", () => {
    const request: AppServerPendingRequestNotification = {
      method: "item/commandExecution/requestApproval",
      params: {
        threadId: "thread-1",
        requestId: "req-fs",
        blockedPath: "/Users/operator/.ssh/config",
        additionalPermissions: {
          fileSystem: {
            read: ["/repo/docs", "/etc/hosts"],
            write: ["/repo/out"],
          },
          network: { enabled: true },
        },
      },
    };
    const context = buildPendingRequestApprovalContext(request, {
      directoryPaths: ["/repo"],
    });
    expect(context).toMatchObject({
      blockedPath: "/Users/operator/.ssh/config",
      displayBlockedPath: "/Users/operator/.ssh/config",
      additionalNetwork: true,
      additionalFileSystem: {
        read: [
          { path: "/repo/docs", displayPath: "docs" },
          { path: "/etc/hosts", displayPath: "/etc/hosts" },
        ],
        write: [{ path: "/repo/out", displayPath: "out" }],
      },
    });
  });
});
