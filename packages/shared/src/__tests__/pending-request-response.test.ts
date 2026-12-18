import { describe, expect, it } from "vitest";
import type { AppServerPendingRequestNotification } from "../contracts/normalized-app-server";
import {
  buildPendingRequestActions,
  buildPendingRequestApprovalContext,
  buildPendingRequestResponse,
  formatApprovalPath,
  pendingRequestNeedsTranscriptEntries,
} from "../pending-request-response";

function createRequest(
  overrides: Partial<AppServerPendingRequestNotification> = {},
): AppServerPendingRequestNotification {
  return {
    method: "item/commandExecution/requestApproval",
    params: {
      threadId: "thread-1",
      requestId: "request-1",
      ...("params" in overrides ? overrides.params : {}),
    },
    ...overrides,
  } as AppServerPendingRequestNotification;
}

describe("buildPendingRequestResponse", () => {
  it("uses an explicit approve decision when available", () => {
    const request = createRequest({
      params: {
        threadId: "thread-1",
        requestId: "request-1",
        availableDecisions: ["approve", "reject"],
      },
    });

    expect(buildPendingRequestResponse(request, "approve")).toEqual({
      decision: "approve",
    });
  });

  it("maps approve to accept when that alias is provided", () => {
    const request = createRequest({
      params: {
        threadId: "thread-1",
        requestId: "request-1",
        availableDecisions: ["accept", "decline"],
      },
    });

    expect(buildPendingRequestResponse(request, "approve")).toEqual({
      decision: "accept",
    });
  });

  it("falls back to legacy command approval semantics without explicit decisions", () => {
    const request = createRequest();

    expect(buildPendingRequestResponse(request, "approve")).toEqual({
      decision: "accept",
    });
  });

  it("keeps legacy option labels while submitting normalized decisions", () => {
    const request = createRequest({
      method: "turn/requestApproval",
      params: {
        threadId: "thread-1",
        requestId: "request-1",
        options: ["Approve Once", "Cancel"],
      },
    });

    const actions = buildPendingRequestActions(request);

    expect(actions).toEqual([
      expect.objectContaining({
        label: "Approve Once",
        response: { decision: "accept" },
      }),
      expect.objectContaining({
        label: "Cancel",
        response: { decision: "cancel" },
      }),
    ]);
    expect(buildPendingRequestResponse(request, actions[0]!)).toEqual({
      decision: "accept",
    });
  });

  it("includes the advertised command approval replies in fallback actions", () => {
    const request = createRequest();

    expect(buildPendingRequestActions(request)).toEqual([
      expect.objectContaining({
        decision: "accept",
        fallbackText: "1",
      }),
      expect.objectContaining({
        decision: "accept_for_session",
        fallbackText: "2",
      }),
      expect.objectContaining({
        decision: "decline",
        fallbackText: "3",
      }),
      expect.objectContaining({
        decision: "cancel",
        fallbackText: "4",
      }),
    ]);
  });

  it("preserves ACP MCP allow-always options and returns their exact ids", () => {
    const request = createRequest({
      params: {
        threadId: "thread-1",
        requestId: "request-1",
        acpPermissionOptions: [
          {
            optionId: "allow-once-mcp",
            name: "Allow once: pwragent__search_threads",
            kind: "allow_once",
          },
          {
            optionId: "allow-always-mcp",
            name: "Always allow: pwragent__search_threads",
            kind: "allow_always",
          },
          {
            optionId: "reject-once-mcp",
            name: "Reject",
            kind: "reject_once",
          },
        ],
      },
    });

    const actions = buildPendingRequestActions(request);

    expect(actions).toEqual([
      expect.objectContaining({
        decision: "accept",
        label: "Allow once: pwragent__search_threads",
        response: { decision: "allow-once-mcp" },
      }),
      expect.objectContaining({
        decision: "accept_for_session",
        label: "Always allow: pwragent__search_threads",
        response: { decision: "allow-always-mcp" },
      }),
      expect.objectContaining({
        decision: "decline",
        label: "Reject",
        response: { decision: "reject-once-mcp" },
      }),
      expect.objectContaining({
        decision: "cancel",
        label: "Cancel turn",
        response: { decision: "cancel" },
      }),
    ]);
    expect(buildPendingRequestResponse(request, actions[1]!)).toEqual({
      decision: "allow-always-mcp",
    });
  });

  it("preserves ACP command-prefix approvals and persistent rejections", () => {
    const request = createRequest({
      params: {
        threadId: "thread-1",
        requestId: "request-1",
        acpPermissionOptions: [
          {
            optionId: "allow-once-command",
            name: "Allow once",
            kind: "allow_once",
          },
          {
            optionId: "allow-always-command",
            name: "Always allow: npm view",
            kind: "allow_always",
          },
          {
            optionId: "reject-always-command",
            name: "Always reject: npm view",
            kind: "reject_always",
          },
        ],
      },
    });

    const actions = buildPendingRequestActions(request);

    expect(actions).toEqual([
      expect.objectContaining({
        decision: "accept",
        response: { decision: "allow-once-command" },
      }),
      expect.objectContaining({
        decision: "accept_with_execpolicy_amendment",
        label: "Always allow: npm view",
        response: { decision: "allow-always-command" },
        style: "secondary",
      }),
      expect.objectContaining({
        decision: "decline",
        label: "Always reject: npm view",
        response: { decision: "reject-always-command" },
      }),
      expect.objectContaining({
        decision: "cancel",
      }),
    ]);
    expect(buildPendingRequestResponse(request, actions[1]!)).toEqual({
      decision: "allow-always-command",
    });
    expect(buildPendingRequestResponse(request, actions[2]!)).toEqual({
      decision: "reject-always-command",
    });
  });

  it("reads structured decision descriptors", () => {
    const request = createRequest({
      params: {
        threadId: "thread-1",
        requestId: "request-1",
        decisions: [{ value: "allow" }, { value: "deny" }],
      },
    });

    expect(buildPendingRequestResponse(request, "approve")).toEqual({
      decision: "allow",
    });
  });

  it("adds a non-terminal decline to structured Codex command approvals", () => {
    const structuredDecision = {
      acceptWithExecpolicyAmendment: {
        execpolicy_amendment: ["pnpm", "test"],
      },
    };
    const request = createRequest({
      params: {
        threadId: "thread-1",
        requestId: "request-1",
        availableDecisions: ["accept", structuredDecision, "cancel"],
      },
    });

    const actions = buildPendingRequestActions(request);

    expect(actions).toEqual([
      expect.objectContaining({
        decision: "accept",
        label: "Approve once",
      }),
      expect.objectContaining({
        decision: "accept_with_execpolicy_amendment",
        label: "Always allow prefix: pnpm test",
        response: { decision: structuredDecision },
        style: "secondary",
      }),
      expect.objectContaining({
        decision: "decline",
        fallbackText: "3",
        response: { decision: "decline" },
      }),
      expect.objectContaining({
        decision: "cancel",
        fallbackText: "4",
      }),
    ]);
    expect(buildPendingRequestResponse(request, actions[1]!)).toEqual({
      decision: structuredDecision,
    });
    expect(buildPendingRequestResponse(request, actions[2]!)).toEqual({
      decision: "decline",
    });
  });

  it("adds a non-terminal decline to advertised Codex file-change approvals", () => {
    const request = createRequest({
      method: "item/fileChange/requestApproval",
      params: {
        threadId: "thread-1",
        requestId: "request-1",
        availableDecisions: ["accept", "cancel"],
      },
    });

    const actions = buildPendingRequestActions(request);

    expect(actions.map((action) => action.decision)).toEqual([
      "accept",
      "decline",
      "cancel",
    ]);
    expect(actions.map((action) => action.fallbackText)).toEqual(["1", "2", "3"]);
    expect(buildPendingRequestResponse(request, actions[1]!)).toEqual({
      decision: "decline",
    });
  });

  it("assigns unique ids to structured amendment decisions", () => {
    const firstPrefix = {
      acceptWithExecpolicyAmendment: {
        execpolicy_amendment: ["pnpm", "test"],
      },
    };
    const secondPrefix = {
      acceptWithExecpolicyAmendment: {
        execpolicy_amendment: ["pnpm", "lint"],
      },
    };
    const firstHost = {
      applyNetworkPolicyAmendment: {
        network_policy_amendment: {
          host: "api.example.com",
          action: "allow",
        },
      },
    };
    const secondHost = {
      applyNetworkPolicyAmendment: {
        network_policy_amendment: {
          host: "cdn.example.com",
          action: "allow",
        },
      },
    };
    const request = createRequest({
      params: {
        threadId: "thread-1",
        requestId: "request-1",
        availableDecisions: [firstPrefix, secondPrefix, firstHost, secondHost],
      },
    });

    const actions = buildPendingRequestActions(request);

    expect(new Set(actions.map((action) => action.id)).size).toBe(actions.length);
    expect(buildPendingRequestResponse(request, actions[1]!)).toEqual({
      decision: secondPrefix,
    });
    expect(buildPendingRequestResponse(request, actions[3]!)).toEqual({
      decision: secondHost,
    });
  });

  it("labels network policy amendment decisions", () => {
    const allowHost = {
      applyNetworkPolicyAmendment: {
        network_policy_amendment: {
          host: "api.example.com",
          action: "allow",
        },
      },
    };
    const denyHost = {
      applyNetworkPolicyAmendment: {
        network_policy_amendment: {
          host: "api.example.com",
          action: "deny",
        },
      },
    };
    const request = createRequest({
      params: {
        threadId: "thread-1",
        requestId: "request-1",
        availableDecisions: [allowHost, denyHost],
      },
    });

    expect(buildPendingRequestActions(request)).toEqual([
      expect.objectContaining({
        decision: "apply_network_policy_amendment",
        label: "Allow api.example.com",
        style: "primary",
      }),
      expect.objectContaining({
        decision: "apply_network_policy_amendment",
        label: "Block api.example.com",
        style: "danger",
      }),
      expect.objectContaining({
        decision: "decline",
        response: { decision: "decline" },
      }),
    ]);
  });
});

describe("buildPendingRequestApprovalContext", () => {
  it("formats file-change paths relative to known thread directories", () => {
    const request = createRequest({
      method: "item/fileChange/requestApproval",
      params: {
        threadId: "thread-1",
        requestId: "request-1",
        action: "write",
        path: "/repo/pwragent/apps/desktop/PR_DESCRIPTION.md",
        grantRoot: "/repo/pwragent",
      },
    });

    expect(
      buildPendingRequestApprovalContext(request, {
        directoryPaths: ["/repo/pwragent"],
      }),
    ).toMatchObject({
      action: "write",
      path: "/repo/pwragent/apps/desktop/PR_DESCRIPTION.md",
      displayPath: "apps/desktop/PR_DESCRIPTION.md",
      grantRoot: "/repo/pwragent",
      displayGrantRoot: ".",
    });
  });

  it("keeps absolute paths when they are outside known thread directories", () => {
    expect(formatApprovalPath("/tmp/PR_DESCRIPTION.md", ["/repo/pwragent"])).toBe(
      "/tmp/PR_DESCRIPTION.md",
    );
  });

  it("infers file-change context from the matching transcript activity item", () => {
    const request = createRequest({
      method: "item/fileChange/requestApproval",
      params: {
        threadId: "thread-1",
        turnId: "turn-1",
        requestId: "request-1",
        itemId: "call_123",
      },
    });

    expect(
      buildPendingRequestApprovalContext(request, {
        directoryPaths: ["/repo/pwragent"],
        entries: [
          {
            type: "activity",
            id: "activity-call_123",
            summary: "Added 1 file, +1, -0",
            status: "in_progress",
            turn: { id: "turn-1", status: "in_progress" },
            details: [
              {
                id: "call_123-1",
                kind: "write",
                label: "Add pwragent-pr-refresh-body.md",
                path: "/repo/pwragent/pwragent-pr-refresh-body.md",
                status: "in_progress",
                fileDiff: {
                  kind: "add",
                  diff: "+Draft PR body",
                  additions: 1,
                  removals: 0,
                },
              },
            ],
          },
        ],
      }),
    ).toMatchObject({
      action: "add",
      path: "/repo/pwragent/pwragent-pr-refresh-body.md",
      displayPath: "pwragent-pr-refresh-body.md",
      diff: "+Draft PR body",
      files: [
        {
          action: "add",
          path: "/repo/pwragent/pwragent-pr-refresh-body.md",
          displayPath: "pwragent-pr-refresh-body.md",
          diff: "+Draft PR body",
        },
      ],
    });
  });

  it("reads file-change context embedded by the desktop event bus", () => {
    const request = createRequest({
      method: "item/fileChange/requestApproval",
      params: {
        threadId: "thread-1",
        requestId: "request-1",
        _pwragentApprovalContext: {
          files: [
            {
              action: "update",
              path: "/repo/pwragent/src/app.ts",
              diff: "-old\n+new",
            },
          ],
        },
      },
    });

    expect(
      buildPendingRequestApprovalContext(request, {
        directoryPaths: ["/repo/pwragent"],
      }),
    ).toMatchObject({
      action: "update",
      path: "/repo/pwragent/src/app.ts",
      displayPath: "src/app.ts",
      diff: "-old\n+new",
    });
  });

  it("reads file-change context from changes on the approval request", () => {
    const request = createRequest({
      method: "item/fileChange/requestApproval",
      params: {
        threadId: "thread-1",
        requestId: "request-1",
        changes: [
          {
            path: "/Users/fixture-user/fixtureuser_rocks.txt",
            kind: {
              type: "update",
              unified_diff: "@@ -1 +1 @@\n-old\n+new",
            },
          },
        ],
      },
    });

    expect(
      buildPendingRequestApprovalContext(request, {
        directoryPaths: ["/repo/pwragent"],
      }),
    ).toMatchObject({
      action: "update",
      path: "/Users/fixture-user/fixtureuser_rocks.txt",
      displayPath: "/Users/fixture-user/fixtureuser_rocks.txt",
      diff: "@@ -1 +1 @@\n-old\n+new",
      files: [
        {
          action: "update",
          path: "/Users/fixture-user/fixtureuser_rocks.txt",
          displayPath: "/Users/fixture-user/fixtureuser_rocks.txt",
          diff: "@@ -1 +1 @@\n-old\n+new",
        },
      ],
    });
  });

  it("normalizes raw Codex Windows add contents into a unified diff", () => {
    const request = createRequest({
      method: "item/fileChange/requestApproval",
      params: {
        threadId: "thread-1",
        requestId: "request-1",
        changes: [
          {
            path: "C:\\repo\\pwragent\\breakfasts\\eggs\\sunny-side-up.md",
            kind: { type: "add" },
            diff: [
              "- Fry the eggs until their edges are crisp.",
              "- Serve with toast.",
              "",
            ].join("\r\n"),
          },
        ],
      },
    });

    expect(
      buildPendingRequestApprovalContext(request, {
        directoryPaths: ["C:\\repo\\pwragent"],
      }),
    ).toMatchObject({
      action: "add",
      displayPath: "breakfasts\\eggs\\sunny-side-up.md",
      diff: [
        "--- /dev/null",
        "+++ b/C:\\repo\\pwragent\\breakfasts\\eggs\\sunny-side-up.md",
        "@@ -0,0 +1,2 @@",
        "+- Fry the eggs until their edges are crisp.",
        "+- Serve with toast.",
      ].join("\n"),
    });
  });

  it("extracts additionalPermissions.macos for command approval requests", () => {
    const request = createRequest({
      method: "item/commandExecution/requestApproval",
      params: {
        threadId: "thread-1",
        requestId: "request-1",
        command: "osascript -e 'tell application \"Notes\" to activate'",
        additionalPermissions: {
          network: null,
          fileSystem: null,
          macos: {
            accessibility: true,
            automations: ["com.apple.Notes"],
            contacts: "read_only",
            calendar: false,
          },
        },
      },
    });

    expect(buildPendingRequestApprovalContext(request)?.macosPermissions).toEqual([
      { kind: "automations", label: "Automation", access: "com.apple.Notes" },
      { kind: "accessibility", label: "Accessibility", access: "allowed" },
      { kind: "contacts", label: "Contacts", access: "read-only" },
    ]);
  });
});

describe("item/permissions/requestApproval responses (PWR-247)", () => {
  it("replies with { permissions, scope } for turn/session grants and empty permissions on decline", () => {
    const request = createRequest({
      method: "item/permissions/requestApproval",
      params: {
        threadId: "thread-1",
        turnId: "turn-1",
        itemId: "item-1",
        requestId: "request-1",
        permissions: {
          network: { enabled: true },
          fileSystem: { read: ["/tmp/in"], write: ["/tmp/out"] },
        },
      },
    });

    const actions = buildPendingRequestActions(request);
    expect(actions.map((action) => ({ id: action.id, response: action.response }))).toEqual([
      {
        id: "approval:accept",
        response: {
          permissions: {
            network: { enabled: true },
            fileSystem: { read: ["/tmp/in"], write: ["/tmp/out"] },
          },
          scope: "turn",
        },
      },
      {
        id: "approval:accept_for_session",
        response: {
          permissions: {
            network: { enabled: true },
            fileSystem: { read: ["/tmp/in"], write: ["/tmp/out"] },
          },
          scope: "session",
        },
      },
      {
        id: "approval:decline",
        response: { permissions: {}, scope: "turn" },
      },
    ]);

    // Regression for shrunk counterexample: null permission fields are omitted from GrantedPermissionProfile.
    const emptyRequest = createRequest({
      method: "item/permissions/requestApproval",
      params: {
        threadId: "thread-1",
        requestId: "request-2",
        permissions: { network: null, fileSystem: null },
      },
    });
    expect(buildPendingRequestResponse(emptyRequest, "approve")).toEqual({
      permissions: {},
      scope: "turn",
    });
    expect(buildPendingRequestResponse(emptyRequest, "cancel")).toEqual({
      permissions: {},
      scope: "turn",
    });
  });

  it("reports whether a pending approval needs transcript entries to infer files", () => {
    expect(
      pendingRequestNeedsTranscriptEntries(
        createRequest({
          method: "item/commandExecution/requestApproval",
          params: { threadId: "thread-1", requestId: "req-cmd", command: "pnpm test" },
        }),
      ),
    ).toBe(false);

    // Empty or pathless file-change arrays still require transcript activity fallback.
    expect(
      pendingRequestNeedsTranscriptEntries(
        createRequest({
          method: "item/fileChange/requestApproval",
          params: { threadId: "thread-1", requestId: "req-empty", changes: [], files: [{}] },
        }),
      ),
    ).toBe(true);

    // Embedded approval context files and item.changes satisfy file context without transcript entries.
    expect(
      pendingRequestNeedsTranscriptEntries(
        createRequest({
          method: "item/fileChange/requestApproval",
          params: {
            threadId: "thread-1",
            requestId: "req-embedded",
            _pwragentApprovalContext: {
              files: [{ path: "/repo/app/src/index.ts", action: "update" }],
            },
          },
        }),
      ),
    ).toBe(false);

    expect(
      pendingRequestNeedsTranscriptEntries(
        createRequest({
          method: "item/fileChange/requestApproval",
          params: {
            threadId: "thread-1",
            requestId: "req-item-changes",
            item: {
              changes: [{ path: "/repo/app/src/app.ts", kind: { type: "update" } }],
            },
          },
        }),
      ),
    ).toBe(false);
  });
});
