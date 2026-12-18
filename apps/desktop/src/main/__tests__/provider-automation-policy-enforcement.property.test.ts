import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import {
  THREAD_TODO_DETAIL_MAX_LENGTH,
  THREAD_TODO_PROMPT_MAX_LENGTH,
  THREAD_TODO_TITLE_MAX_LENGTH,
} from "@pwragent/shared/contracts/thread-todos";
import {
  PROVIDER_AUTOMATION_RESTRICTED_ERROR_CODE,
  type ProviderAutomationPolicyTable,
} from "@pwragent/shared/provider-automation-policy";
import { ProviderAutomationRestrictedError } from "@pwragent/owner-core/provider-automation-policy";
import { FederationRouter } from "@pwragent/federation/federation-router";
import {
  applyDesktopSettingsPatch,
  parseDesktopSettingsToml,
} from "../settings/desktop-config";
import {
  normalizeConfigDomains,
  resolveProviderAutomationPolicies,
} from "../settings/config-store/config-domains";
import {
  clearProviderAutomationConditionalRulesForTests,
  registerProviderAutomationConditionalRule,
} from "../settings/provider-automation-policy-rules";
import {
  evaluateDesktopProviderAutomationPolicy,
} from "../settings/provider-automation-policy-service";
import {
  buildHandoffTaskRedirectTodoInput,
  buildReviewRedirectTodoInput,
  buildSendMessageRedirectTodoInput,
  mapHandoffGroupingModeToTodoPlacement,
  mapHandoffWorkspaceModeToTodoWorkMode,
} from "../app-server/provider-automation-todo-redirect";
import { createFederatedThreadMessageHandler } from "../federation/federated-thread-message-service";
import { PwrAgentFederatedThreadMessageError } from "../agent-tools/pwragent-thread-orchestration-agent-tools";
import { PrAutoDispatchCoordinator } from "../pr-status/pr-auto-dispatch";
import { createFactoryAutopilotLanding } from "../factory/factory-autopilot-landing";
import { HeadlessAutomationTurns } from "../app-server/headless-automation-turns";
import type { FactoryAutopilotEngine } from "@pwragent/owner-core/factory-autopilot-engine";
import type { FactoryRun } from "@pwragent/shared/factory-autopilot";

afterEach(() => {
  clearProviderAutomationConditionalRulesForTests();
});

const BACKENDS: readonly AppServerBackendKind[] = [
  "codex",
  "claude",
  "acp:antigravity",
  "acp:gemini",
  "acp:grok",
  "acp:kimi",
  "acp:qwen",
];

describe("provider automation redirect & config properties", () => {
  it("preserves handoff_task metadata faithfully in redirected start_thread to-do cards", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...BACKENDS),
        fc.string({ minLength: 1, maxLength: 160 }).filter((s) => s.trim().length > 0),
        fc.option(fc.string({ minLength: 1, maxLength: 80 }).filter((s) => s.trim().length > 0), { nil: undefined }),
        fc.option(fc.string({ minLength: 1, maxLength: 80 }).filter((s) => s.trim().length > 0), { nil: undefined }),
        fc.constantFrom("new_worktree" as const, "project_local" as const, "same_workspace" as const, "same" as const, "none" as const, undefined),
        fc.constantFrom("subthread" as const, "none" as const, undefined),
        fc.option(fc.constantFrom("/tmp/repo-a", "/tmp/repo-b"), { nil: undefined }),
        fc.option(fc.constantFrom("gemini-4-neon", "gpt-5.4", "claude-sonnet-4-6"), { nil: undefined }),
        fc.option(fc.constantFrom("low", "medium", "high"), { nil: undefined }),
        fc.option(fc.constantFrom("default" as const, "auto" as const, "full-access" as const), { nil: undefined }),
        fc.boolean(),
        fc.boolean(),
        (
          targetBackend,
          task,
          title,
          context,
          workspaceMode,
          groupingMode,
          cwd,
          model,
          reasoningEffort,
          executionMode,
          hasContinueAfter,
          crossProject,
        ) => {
          const continueAfter = hasContinueAfter
            ? {
                conditions: [{ when: "pr_merged" as const }],
                continuation: "Rebase onto main and open PR.",
              }
            : undefined;
          const input = buildHandoffTaskRedirectTodoInput({
            args: {
              task,
              ...(title ? { title } : {}),
              ...(context ? { context } : {}),
              ...(workspaceMode ? { workspaceMode } : {}),
              ...(groupingMode ? { groupingMode } : {}),
              ...(cwd ? { cwd } : {}),
              ...(continueAfter ? { continueAfter } : {}),
            },
            targetBackend,
            resolvedTitle: title?.trim() || "Delegated task",
            model,
            reasoningEffort,
            executionMode,
            continueAfter,
            reason: `${targetBackend} requires operator dispatch.`,
            crossProject,
          });

          expect(input.title.length).toBeGreaterThan(0);
          expect(input.title.length).toBeLessThanOrEqual(THREAD_TODO_TITLE_MAX_LENGTH);
          expect((input.detail ?? "").length).toBeLessThanOrEqual(THREAD_TODO_DETAIL_MAX_LENGTH);
          expect(input.project).toBe(cwd);
          expect(input.action?.type).toBe("start_thread");
          if (input.action?.type !== "start_thread") return;

          expect(input.action.backend).toBe(targetBackend);
          expect(input.action.prompt.length).toBeGreaterThan(0);
          expect(input.action.prompt.length).toBeLessThanOrEqual(THREAD_TODO_PROMPT_MAX_LENGTH);
          expect(input.action.prompt).toContain(task.trim());
          if (context) {
            expect(input.action.prompt).toContain(context.trim());
          }
          expect(input.action.model).toBe(model);
          expect(input.action.reasoningEffort).toBe(reasoningEffort);
          expect(input.action.executionMode).toBe(executionMode);
          expect(input.action.workMode).toBe(
            mapHandoffWorkspaceModeToTodoWorkMode(workspaceMode),
          );
          expect(input.action.placement).toBe(
            mapHandoffGroupingModeToTodoPlacement(groupingMode, crossProject),
          );
          expect(input.action.continueAfter).toEqual(continueAfter);
        },
      ),
    );
  });

  it("preserves target identity and prompt in redirected send_message and steer_thread to-do cards", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("send_message_to_thread" as const, "steer_thread" as const),
        fc.constantFrom(...BACKENDS),
        fc.stringMatching(/^[a-z0-9-]{4,24}$/),
        fc.option(fc.stringMatching(/^inst-[a-z0-9]{4,12}$/), { nil: undefined }),
        fc.option(fc.string({ minLength: 1, maxLength: 60 }).filter((s) => s.trim().length > 0), { nil: undefined }),
        fc.string({ minLength: 1, maxLength: 200 }).filter((s) => s.trim().length > 0),
        (operation, backend, threadId, instanceId, targetTitle, prompt) => {
          const target = {
            backend,
            threadId,
            ...(instanceId ? { instanceId, instanceLabel: "Peer Box" } : {}),
            ...(targetTitle ? { title: targetTitle.trim() } : {}),
          };
          const input = buildSendMessageRedirectTodoInput({
            operation,
            target,
            prompt,
            reason: `${backend} requires direct operator dispatch.`,
          });

          expect(input.title.length).toBeGreaterThan(0);
          expect(input.title.length).toBeLessThanOrEqual(THREAD_TODO_TITLE_MAX_LENGTH);
          expect(input.action?.type).toBe("send_message");
          if (input.action?.type !== "send_message") return;
          expect(input.action.target).toEqual(target);
          expect(input.action.prompt).toBe(prompt.trim());
        },
      ),
    );
  });

  it("builds a start_review to-do card preserving PR URL when agent review is restricted", () => {
    const input = buildReviewRedirectTodoInput({
      reviewBackend: "acp:antigravity",
      target: {
        type: "pullRequest",
        url: "https://github.com/pwrdrvr/PwrAgnt/pull/4814",
      },
      reason: "Antigravity requires operator click.",
    });
    expect(input.action).toEqual({
      type: "start_review",
      pullRequest: "https://github.com/pwrdrvr/PwrAgnt/pull/4814",
    });
  });

  it("round-trips [[models.provider_automation_policies]] through TOML preserving comments and skipping malformed rows", () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pwr-270-config-"));
    const configPath = path.join(tempDir, "config.toml");
    try {
      const initialToml = [
        "# Operator profile comments stay intact",
        "[models]",
        "audio_transcription_enabled = true",
        "",
      ].join("\n");
      fs.writeFileSync(configPath, initialToml, "utf8");

      const savedPolicies: ProviderAutomationPolicyTable = {
        "acp:antigravity": {
          provider: "acp:antigravity",
          mode: "require_human_dispatch",
        },
        codex: {
          provider: "codex",
          mode: "allow",
          attestation: {
            acknowledgedAt: "2026-11-29T10:00:00.000Z",
            confirmedAt: "2026-11-29T11:00:00.000Z",
            policyVersion: 1,
          },
        },
      };

      applyDesktopSettingsPatch(configPath, {
        models: { providerAutomationPolicies: savedPolicies },
      });
      const updatedToml = fs.readFileSync(configPath, "utf8");
      expect(updatedToml).toContain("# Operator profile comments stay intact");
      expect(updatedToml).toContain("[[models.provider_automation_policies]]");

      const parsed = parseDesktopSettingsToml(updatedToml, configPath);
      expect(parsed.models?.providerAutomationPolicies).toEqual(savedPolicies);

      // Changing automation policy does NOT alter provider executable discovery fingerprints.
      const domainsBefore = normalizeConfigDomains({
        config: parseDesktopSettingsToml(initialToml, configPath),
      });
      const domainsAfter = normalizeConfigDomains({ config: parsed });
      expect(domainsAfter.providers.antigravity.dependencyFingerprint).toBe(
        domainsBefore.providers.antigravity.dependencyFingerprint,
      );
      expect(domainsAfter.providers.antigravity.configured.automationPolicyMode).toBe(
        "require_human_dispatch",
      );
      expect(resolveProviderAutomationPolicies(domainsAfter.models)).toEqual(savedPolicies);

      // Malformed rows are skipped without losing valid sibling rows.
      const withMalformed = [
        updatedToml,
        "[[models.provider_automation_policies]]",
        'provider = "not-a-backend"',
        'mode = "require_human_dispatch"',
        "",
        "[[models.provider_automation_policies]]",
        'provider = "claude"',
        'mode = "invalid_mode"',
        "",
      ].join("\n");
      expect(
        parseDesktopSettingsToml(withMalformed, configPath).models
          ?.providerAutomationPolicies,
      ).toEqual(savedPolicies);

      // Clearing back to default deletes the table array cleanly while keeping comments.
      applyDesktopSettingsPatch(configPath, {
        models: {
          providerAutomationPolicies: {
            "acp:antigravity": {
              provider: "acp:antigravity",
              mode: "inherit_policy",
            },
          },
        },
      });
      const clearedToml = fs.readFileSync(configPath, "utf8");
      expect(clearedToml).toContain("# Operator profile comments stay intact");
      expect(clearedToml).not.toContain("[[models.provider_automation_policies]]");
      expect(
        parseDesktopSettingsToml(clearedToml, configPath).models
          ?.providerAutomationPolicies,
      ).toBeUndefined();
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("supports provider conditional rule hooks (PWR-271 extension point)", () => {
    const unregister = registerProviderAutomationConditionalRule(
      "acp:antigravity",
      ({ entry }) => {
        if (entry?.mode === "allow" && entry.attestation?.policyVersion === 1) {
          return {
            decision: "allow",
            ruleId: "antigravity-api-billing",
            reason: "API-rate billing attested.",
            enforcesAttestation: true,
          };
        }
        return {
          decision: "require_human_dispatch",
          ruleId: "antigravity-consumer-plan",
          reason: "Google consumer plan requires direct operator dispatch.",
          enforcesAttestation: true,
        };
      },
    );

    try {
      // Unattested agent call is blocked by conditional rule.
      const blocked = evaluateDesktopProviderAutomationPolicy({
        provider: "acp:antigravity",
        callerOrigin: "agent",
        policies: {},
      });
      expect(blocked.decision).toBe("require_human_dispatch");
      expect(blocked.source).toBe("provider_rule");
      expect(blocked.ruleId).toBe("antigravity-consumer-plan");

      // Unattested allow override still fails closed when enforcesAttestation=true.
      const unattestedAllow = evaluateDesktopProviderAutomationPolicy({
        provider: "acp:antigravity",
        callerOrigin: "agent",
        policies: {
          "acp:antigravity": { provider: "acp:antigravity", mode: "allow" },
        },
      });
      expect(unattestedAllow.decision).toBe("require_human_dispatch");

      // Attested allow override passes.
      const attestedAllow = evaluateDesktopProviderAutomationPolicy({
        provider: "acp:antigravity",
        callerOrigin: "agent",
        policies: {
          "acp:antigravity": {
            provider: "acp:antigravity",
            mode: "allow",
            attestation: {
              acknowledgedAt: "2026-11-29T10:00:00.000Z",
              confirmedAt: "2026-11-29T11:00:00.000Z",
              policyVersion: 1,
            },
          },
        },
      });
      expect(attestedAllow.decision).toBe("allow");

      // Operator click ALWAYS passes even when conditional rule restricts.
      const operatorClick = evaluateDesktopProviderAutomationPolicy({
        provider: "acp:antigravity",
        callerOrigin: "operator",
        policies: {},
      });
      expect(operatorClick.decision).toBe("allow");
      expect(operatorClick.source).toBe("operator_caller");
    } finally {
      unregister();
    }
  });
});

describe("Federation & background caller enforcement", () => {
  it("propagates provider_automation_restricted across FederationRouter and federated-thread-message-service", async () => {
    const replies: Array<{ kind: string; error?: { code: string; message: string } }> = [];
    const router = new FederationRouter({
      localInstanceId: "inst-target",
    });
    router.registerConnection({
      peerId: "inst-caller",
      capabilities: ["turn_control"],
      sendEnvelope: (envelope) => {
        replies.push(envelope as { kind: string; error?: { code: string; message: string } });
      },
    });
    router.registerHandler("backend.startTurn", async () => {
      throw new ProviderAutomationRestrictedError({
        provider: "acp:antigravity",
        callerOrigin: "federated_agent",
        decision: "require_human_dispatch",
        configuredMode: "require_human_dispatch",
        source: "operator_override",
        reason: "Antigravity (acp:antigravity) requires direct operator dispatch.",
      });
    });

    const outcome = await router.routeEnvelope({
      sourcePeerId: "inst-caller",
      envelope: {
        id: "req-1",
        kind: "request",
        protocolVersion: 1,
        sourceInstanceId: "inst-caller",
        targetInstanceId: "inst-target",
        createdAt: Date.now(),
        method: "backend.startTurn",
        params: {},
      },
    });
    expect(outcome.status).toBe("rejected");
    if (outcome.status === "rejected") {
      expect(outcome.code).toBe(PROVIDER_AUTOMATION_RESTRICTED_ERROR_CODE);
    }
    expect(replies[0]?.error?.code).toBe(PROVIDER_AUTOMATION_RESTRICTED_ERROR_CODE);

    // Verify federated-thread-message-service preserves the code + target metadata
    // so the calling instance can redirect to a send_message to-do card.
    const handler = createFederatedThreadMessageHandler({
      runtime: () =>
        ({
          connectedPeerTargets: () => [
            {
              target: { scope: "remote", instanceId: "inst-target" },
              label: "Workstation B",
              capabilities: ["thread_navigation", "turn_control"],
            },
          ],
          remoteBackend: () => ({
            resolveThread: async () => ({
              thread: {
                id: "thread-remote-1",
                title: "Remote Antigravity Thread",
                source: "acp:antigravity",
              },
            }),
            startTurn: async () => {
              const err = new Error(
                "provider_automation_restricted: Antigravity (acp:antigravity) requires direct operator dispatch.",
              ) as Error & { code?: string };
              err.code = PROVIDER_AUTOMATION_RESTRICTED_ERROR_CODE;
              throw err;
            },
          }),
        }) as unknown as ReturnType<
          NonNullable<NonNullable<Parameters<typeof createFederatedThreadMessageHandler>[0]>["runtime"]>
        >,
    });

    await expect(
      handler({
        backend: "acp:antigravity",
        threadId: "thread-remote-1",
        instanceId: "inst-target",
        input: [{ type: "text", text: "Please run tests" }],
        messageOrigin: { kind: "agent" },
      }),
    ).rejects.toMatchObject({
      name: "PwrAgentFederatedThreadMessageError",
      code: PROVIDER_AUTOMATION_RESTRICTED_ERROR_CODE,
      targetMeta: {
        instanceId: "inst-target",
        instanceLabel: "Workstation B",
        title: "Remote Antigravity Thread",
      },
    } satisfies Partial<PwrAgentFederatedThreadMessageError>);
  });

  it("blocks PR auto-dispatch when target provider is restricted", async () => {
    const submitTurnIfIdle = vi.fn(async () => ({ status: "started" as const, turnId: "t-1" }));
    const cancelThreadPrAutoDispatch = vi.fn(async () => true);
    const coordinator = new PrAutoDispatchCoordinator({
      store: {
        resolveThreadPrAutoDispatchIncident: vi.fn(async () => undefined),
        getThreadPrAutoDispatchPending: vi.fn(async () => undefined),
        cancelThreadPrAutoDispatch,
        cancelPendingThreadPrAutoDispatchForPr: vi.fn(async () => false),
      } as unknown as ConstructorParameters<typeof PrAutoDispatchCoordinator>[0]["store"],
      registry: { submitTurnIfIdle },
      providerAutomationBlockedReason: (backend) =>
        backend === "acp:antigravity"
          ? "Antigravity (acp:antigravity) requires direct operator dispatch."
          : undefined,
    });

    const outcomes = await coordinator.handleStatusSnapshot({
      pr: {
        provider: "github",
        host: "github.com",
        owner: "pwrdrvr",
        repo: "PwrAgnt",
        number: 42,
        title: "Test PR",
        url: "https://github.com/pwrdrvr/PwrAgnt/pull/42",
        state: "open",
        headRefName: "feat/test",
        baseRefName: "main",
        headSha: "abc1234",
        checksStatus: "failing",
      } as unknown as Parameters<PrAutoDispatchCoordinator["handleStatusSnapshot"]>[0]["pr"],
      threadKeys: ["acp:antigravity:thread-1"],
      observedAt: Date.now(),
      backgroundPollingEnabled: true,
    });

    expect(outcomes).toEqual([
      {
        threadKey: "acp:antigravity:thread-1",
        status: "disabled",
        error: "Antigravity (acp:antigravity) requires direct operator dispatch.",
      },
    ]);
    expect(submitTurnIfIdle).not.toHaveBeenCalled();
  });

  it("blocks Factory Autopilot automatic enqueue when provider policy restricts automated runs", async () => {
    const applyEvent = vi.fn();
    const engine = { applyEvent } as unknown as FactoryAutopilotEngine;
    const run = {
      id: "run-1",
      projectKey: "directory:/repo",
      repository: "pwrdrvr/PwrAgnt",
      prUrl: "https://github.com/pwrdrvr/PwrAgnt/pull/99",
      policy: { autopilot: { mode: "enforce" } },
      seats: {
        commitOid: "deadbeef",
        satisfied: true,
        seats: [],
      },
    } as unknown as FactoryRun;
    const enqueuePullRequest = vi.fn(async () => ({ status: "queued" as const }));
    const onError = vi.fn();
    const landing = createFactoryAutopilotLanding(engine, {
      enqueuePullRequest,
      providerAutomationBlockedReason: () =>
        "Codex (codex) requires direct operator dispatch.",
      onError,
      now: () => 2_000,
    });

    await landing.handleTransition({
      changed: true,
      run,
      observeEntries: [],
      effects: [
        {
          kind: "enqueue",
          runId: "run-1",
          prNumber: 99,
          headOid: "deadbeef",
        },
      ],
    });

    expect(enqueuePullRequest).not.toHaveBeenCalled();
    expect(applyEvent).toHaveBeenCalledWith(
      "directory:/repo",
      "run-1",
      expect.objectContaining({
        kind: "enqueue_failed",
        headOid: "deadbeef",
        reason: "Codex (codex) requires direct operator dispatch.",
      }),
    );
    expect(onError).toHaveBeenCalledWith(
      "Factory Autopilot blocked by provider automation policy",
      expect.objectContaining({
        runId: "run-1",
        reason: "Codex (codex) requires direct operator dispatch.",
      }),
    );
  });

  it("blocks HeadlessAutomationTurns when target provider is restricted", async () => {
    const unregister = registerProviderAutomationConditionalRule(
      "acp:antigravity",
      () => ({
        decision: "require_human_dispatch",
        ruleId: "test-antigravity-restricted",
        reason: "Antigravity (acp:antigravity) requires direct operator dispatch.",
        enforcesAttestation: true,
      }),
    );
    try {
      const assertNotBootstrap = vi.fn();
      const turns = new HeadlessAutomationTurns(
        {
          emit: vi.fn(),
          stores: {
            threads: {
              getThreadOverlayState: vi.fn(async () => undefined),
            },
          },
        },
        { prepareAutomationMcp: vi.fn() },
        undefined,
        () =>
          ({
            assertNotBootstrap,
          }) as unknown as ReturnType<
            ConstructorParameters<typeof HeadlessAutomationTurns>[3]
          >,
      );

      await expect(
        turns.startAutomationHeadlessTurn({
          backend: "acp:antigravity",
          agentThreadId: "agent-thread-1",
          automationName: "nightly-sync",
          automationRunId: "auto-run-1",
          input: [{ type: "text", text: "Run scheduled sync" }],
        }),
      ).rejects.toMatchObject({
        name: "ProviderAutomationRestrictedError",
        code: PROVIDER_AUTOMATION_RESTRICTED_ERROR_CODE,
      });
      expect(assertNotBootstrap).not.toHaveBeenCalled();
    } finally {
      unregister();
    }
  });
});
