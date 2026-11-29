import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { AppServerPendingRequestNotification } from "../contracts/normalized-app-server";
import {
  buildPendingRequestActions,
  buildPendingRequestApprovalContext,
  buildPendingRequestResponse,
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
});
