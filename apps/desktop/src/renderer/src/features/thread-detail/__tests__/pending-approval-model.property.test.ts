import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { AppServerPendingRequestNotification } from "@pwragent/shared/contracts/normalized-app-server";
import {
  buildPendingRequestActions,
  buildPendingRequestApprovalContext,
  type PendingRequestAction,
} from "@pwragent/shared/pending-request-response";
import {
  buildPendingApprovalViewModel,
  partitionApprovalActions,
} from "@pwragent/shared/pending-approval-model";

const nonEmptyWordArb = fc
  .stringMatching(/^[A-Za-z][A-Za-z0-9._-]{1,18}$/)
  .filter((value) => !/^(?:bash|shell|sh|zsh|terminal|tool)$/i.test(value));

const commandArb = fc
  .array(nonEmptyWordArb, { minLength: 1, maxLength: 6 })
  .map((parts) => parts.join(" "));

const requesterArb = fc.constantFrom(
  "Antigravity",
  "Kimi Code CLI",
  "Gemini CLI",
  "Grok CLI",
  "Claude",
);

const rpcMethodArb = fc.constantFrom(
  "item/commandExecution/requestApproval",
  "item/fileChange/requestApproval",
  "item/permissions/requestApproval",
  "turn/requestApproval",
  "review/requestApproval",
  "execCommandApproval",
  "applyPatchApproval",
  "custom/domain/requestApproval",
);

describe("buildPendingApprovalViewModel properties", () => {
  it("never leaks raw JSON-RPC method names into header title or context", () => {
    fc.assert(
      fc.property(
        rpcMethodArb,
        fc.option(commandArb, { nil: undefined }),
        fc.option(fc.string({ minLength: 1, maxLength: 60 }), { nil: undefined }),
        (method, command, reason) => {
          const request: AppServerPendingRequestNotification = {
            method,
            params: {
              threadId: "thread-1",
              requestId: "req-1",
              ...(command ? { command } : {}),
              ...(reason ? { reason } : {}),
            },
          };
          const model = buildPendingApprovalViewModel({
            request,
            context: buildPendingRequestApprovalContext(request),
            actions: buildPendingRequestActions(request),
          });

          expect(model.title).not.toContain(method);
          expect(model.title).not.toContain("/requestApproval");
          if (model.contextLabel) {
            expect(model.contextLabel).not.toContain(method);
            expect(model.contextLabel).not.toContain("/requestApproval");
          }
        },
      ),
    );
  });

  it("deduplicates ACP, Kimi, Claude, and exact-repeat command prompts so the command never prints twice", () => {
    fc.assert(
      fc.property(
        requesterArb,
        commandArb,
        fc.constantFrom(
          "acp-execute-cmd",
          "acp-wants-cmd",
          "acp-generic-cmd",
          "acp-execute-bash",
          "kimi-running",
          "claude-bash",
          "exact-cmd",
          "run-cmd",
        ),
        (requester, command, variant) => {
          const prompt =
            variant === "acp-execute-cmd"
              ? `${requester} wants to run execute: ${command}`
              : variant === "acp-wants-cmd"
                ? `${requester} wants to run ${command}`
                : variant === "acp-generic-cmd"
                  ? `${requester} wants to run a command`
                  : variant === "acp-execute-bash"
                    ? `${requester} wants to run execute: Bash`
                    : variant === "kimi-running"
                      ? `Requesting approval to Running: ${command}`
                      : variant === "claude-bash"
                        ? "Claude requests permission to use Bash."
                        : variant === "exact-cmd"
                          ? command
                          : `Run ${command}`;

          const request: AppServerPendingRequestNotification = {
            method: "item/commandExecution/requestApproval",
            params: {
              threadId: "thread-1",
              requestId: "req-1",
              prompt,
              reason: prompt,
              command,
            },
          };
          const model = buildPendingApprovalViewModel({
            request,
            context: undefined,
            actions: buildPendingRequestActions(request),
          });

          expect(model.codePreview?.code).toBe(command);
          expect(model.prose).toBeUndefined();
          expect(model.title).not.toContain("execute:");
        },
      ),
    );
  });

  it("always preserves security warnings even when the prompt body duplicates the command", () => {
    fc.assert(
      fc.property(
        requesterArb,
        commandArb,
        fc.stringMatching(/^[A-Za-z0-9 ,.-]{6,60}$/).map((value) => value.trim()).filter(Boolean),
        (requester, command, warning) => {
          const prompt = `${requester} wants to run execute: ${command}\n\nSecurity warning: ${warning}`;
          const request: AppServerPendingRequestNotification = {
            method: "item/commandExecution/requestApproval",
            params: {
              threadId: "thread-1",
              requestId: "req-1",
              prompt,
              reason: prompt,
              command,
            },
          };
          const model = buildPendingApprovalViewModel({
            request,
            context: undefined,
            actions: buildPendingRequestActions(request),
          });

          expect(model.prose).toBeUndefined();
          expect(model.codePreview?.code).toBe(command);
          expect(model.warnings).toEqual([warning]);
        },
      ),
    );
  });

  it("lifts requester lead-in paragraphs without leaking 'a command' or duplicated commands into trailing prose", () => {
    const explanationArb = fc
      .stringMatching(/^[A-Za-z][A-Za-z0-9 ,.-]{6,40}$/)
      .map((value) => value.trim())
      .filter((value) => value.length > 0 && !/^Security warning:/i.test(value));

    fc.assert(
      fc.property(
        requesterArb,
        commandArb,
        explanationArb,
        fc.constantFrom("generic", "execute-cmd"),
        (requester, command, explanation, leadKind) => {
          const lead =
            leadKind === "generic"
              ? `${requester} wants to run a command`
              : `${requester} wants to run execute: ${command}`;
          const prompt = `${lead}\n\n${explanation}`;
          const request: AppServerPendingRequestNotification = {
            method: "item/commandExecution/requestApproval",
            params: {
              threadId: "thread-1",
              requestId: "req-1",
              prompt,
              reason: prompt,
              command,
            },
          };
          const model = buildPendingApprovalViewModel({
            request,
            context: undefined,
            actions: buildPendingRequestActions(request),
          });

          expect(model.title).toBe(`${requester} wants to run a command`);
          expect(model.prose).toBe(explanation);
          expect(model.codePreview?.code).toBe(command);
        },
      ),
    );
  });

  it("partitions actions cleanly with primary first, bounded inline row, and no dropped or duplicated choices", () => {
    const decisionArb = fc.constantFrom<PendingRequestAction["decision"]>(
      "accept",
      "accept_for_session",
      "accept_with_execpolicy_amendment",
      "apply_network_policy_amendment",
      "decline",
      "cancel",
    );
    const actionArb = fc.record({
      decision: decisionArb,
      hasPrefix: fc.boolean(),
      label: nonEmptyWordArb,
    });

    fc.assert(
      fc.property(
        fc.array(actionArb, { minLength: 1, maxLength: 8 }),
        (specs) => {
          const actions: PendingRequestAction[] = specs.map((spec, index) => ({
            id: `act-${index}`,
            label:
              spec.decision === "accept_with_execpolicy_amendment" && spec.hasPrefix
                ? `Always allow prefix: ${spec.label}`
                : spec.label,
            decision: spec.decision,
            style:
              spec.decision === "accept"
                ? "primary"
                : spec.decision === "decline"
                  ? "danger"
                  : "secondary",
            fallbackText: String(index + 1),
            response: { decision: spec.decision },
          }));

          const { inlineActions, overflowActions } = partitionApprovalActions(actions);
          const allIds = [...inlineActions, ...overflowActions].map((item) => item.action.id);
          const expectedIds = actions.map((action) => action.id);

          // Disjoint complete partition: zero dropped, zero duplicated.
          expect(allIds).toHaveLength(expectedIds.length);
          expect(new Set(allIds)).toEqual(new Set(expectedIds));
          expect(inlineActions.length).toBeLessThanOrEqual(4);

          const expectedPrimary =
            actions.find((action) => action.style === "primary")
            ?? actions.find((action) => action.decision === "accept")
            ?? actions[0]!;
          expect(inlineActions[0]?.action.id).toBe(expectedPrimary.id);
        },
      ),
    );
  });

  it("preserves file paths, write root, network target, and macOS permissions in structured facts", () => {
    fc.assert(
      fc.property(
        nonEmptyWordArb,
        nonEmptyWordArb,
        nonEmptyWordArb,
        (fileName, rootName, hostName) => {
          const request: AppServerPendingRequestNotification = {
            method: "item/fileChange/requestApproval",
            params: {
              threadId: "thread-1",
              requestId: "req-1",
              path: `/repo/${fileName}.ts`,
              grantRoot: `/repo/${rootName}`,
              networkApprovalContext: {
                protocol: "https",
                host: `${hostName}.example.com`,
              },
              additionalPermissions: {
                macos: {
                  accessibility: true,
                },
              },
            },
          };
          const context = buildPendingRequestApprovalContext(request, {
            directoryPaths: ["/repo"],
          });
          const model = buildPendingApprovalViewModel({
            request,
            context,
            actions: buildPendingRequestActions(request),
            directoryPaths: ["/repo"],
          });

          const factValues = model.facts.map((fact) => fact.value);
          expect(factValues).toContain(`${fileName}.ts`);
          expect(factValues).toContain(rootName);
          expect(factValues).toContain(`https://${hostName}.example.com`);
          expect(factValues).toContain("Accessibility: allowed");
        },
      ),
    );
  });
});

describe("buildPendingApprovalViewModel examples", () => {
  it("formats compact cwd context with full path tooltip", () => {
    const request: AppServerPendingRequestNotification = {
      method: "item/commandExecution/requestApproval",
      params: {
        threadId: "thread-1",
        requestId: "req-1",
        command: "pnpm test",
        cwd: "/Users/operator/src/pwragent/apps/desktop",
      },
    };
    const model = buildPendingApprovalViewModel({
      request,
      context: undefined,
      actions: buildPendingRequestActions(request),
      directoryPaths: ["/Users/operator/src/pwragent"],
    });

    expect(model.title).toBe("Run command");
    expect(model.contextLabel).toBe("apps/desktop");
    expect(model.contextTooltip).toBe("/Users/operator/src/pwragent/apps/desktop");
  });

  it("uses directory basename when cwd equals the thread directory", () => {
    const request: AppServerPendingRequestNotification = {
      method: "item/commandExecution/requestApproval",
      params: {
        threadId: "thread-1",
        requestId: "req-1",
        command: "git status",
        cwd: "/Users/operator/src/pwragent",
      },
    };
    const model = buildPendingApprovalViewModel({
      request,
      context: undefined,
      actions: buildPendingRequestActions(request),
      directoryPaths: ["/Users/operator/src/pwragent"],
    });

    expect(model.contextLabel).toBe("pwragent");
    expect(model.contextTooltip).toBe("/Users/operator/src/pwragent");
  });

  it("keeps distinct Codex reasons alongside the command strip", () => {
    const request: AppServerPendingRequestNotification = {
      method: "item/commandExecution/requestApproval",
      params: {
        threadId: "thread-1",
        requestId: "req-1",
        reason: "Network access is required to fetch package metadata.",
        command: "npm view dive",
      },
    };
    const model = buildPendingApprovalViewModel({
      request,
      context: undefined,
      actions: buildPendingRequestActions(request),
    });

    expect(model.title).toBe("Run command");
    expect(model.prose).toBe("Network access is required to fetch package metadata.");
    expect(model.codePreview?.code).toBe("npm view dive");
  });

  it("deduplicates ACP file-write boilerplate when the file path is shown in structured facts", () => {
    const request: AppServerPendingRequestNotification = {
      method: "item/fileChange/requestApproval",
      params: {
        threadId: "thread-1",
        requestId: "req-1",
        prompt: "Antigravity wants to write file /repo/README.md",
        reason: "Write file /repo/README.md",
        path: "/repo/README.md",
        acpMethod: "fs/write_text_file",
      },
    };
    const context = buildPendingRequestApprovalContext(request, {
      directoryPaths: ["/repo"],
    });
    const model = buildPendingApprovalViewModel({
      request,
      context,
      actions: buildPendingRequestActions(request),
      directoryPaths: ["/repo"],
    });

    expect(model.title).toBe("Antigravity wants to write a file");
    expect(model.prose).toBeUndefined();
    expect(model.facts).toEqual([
      expect.objectContaining({
        label: "File",
        value: "README.md",
        fullValue: "/repo/README.md",
      }),
    ]);
  });

  it("deduplicates Run wrapper around shell-launched command when commandActions supply the inner command", () => {
    const request: AppServerPendingRequestNotification = {
      method: "item/commandExecution/requestApproval",
      params: {
        threadId: "thread-1",
        requestId: "req-1",
        prompt: "Run /bin/zsh -lc 'git status && git diff'",
        command: "/bin/zsh -lc 'git status && git diff'",
        commandActions: [
          { type: "read", command: "git status" },
          { type: "read", command: "git diff" },
        ],
      },
    };
    const model = buildPendingApprovalViewModel({
      request,
      context: undefined,
      actions: buildPendingRequestActions(request),
    });

    expect(model.codePreview?.code).toBe("git status && git diff");
    expect(model.prose).toBeUndefined();
  });

  it("preserves top-level context.action on a single file without per-file action", () => {
    const request: AppServerPendingRequestNotification = {
      method: "item/fileChange/requestApproval",
      params: {
        threadId: "thread-1",
        requestId: "req-1",
        action: "update",
        files: [{ path: "/repo/a.ts" }],
      },
    };
    const context = buildPendingRequestApprovalContext(request, {
      directoryPaths: ["/repo"],
    });
    const model = buildPendingApprovalViewModel({
      request,
      context,
      actions: buildPendingRequestActions(request),
      directoryPaths: ["/repo"],
    });

    expect(model.facts[0]).toMatchObject({
      label: "File",
      value: "a.ts",
      badge: "update",
    });
  });
});
