import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import type {
  PwrAgentThreadOrchestrationRequest,
  PwrAgentThreadOrchestrationResponse,
} from "@pwragent/shared/contracts/thread-orchestration-tools";
import {
  PROVIDER_AUTOMATION_GLOBAL_DEFAULT,
  PROVIDER_AUTOMATION_GLOBAL_DEFAULT_MODES,
  PROVIDER_AUTOMATION_RESTRICTED_ERROR_CODE,
  normalizeProviderAutomationGlobalDefault,
  normalizeProviderAutomationPolicies,
  resolveDurableFederationCallerOrigin,
  type DesktopProviderAutomationPolicyEntry,
  type ProviderAutomationGlobalDefaultMode,
  type ProviderAutomationPolicyMode,
  type ProviderAutomationPolicyTable,
} from "@pwragent/shared/provider-automation-policy";
import { evaluateProviderAutomationPolicy } from "@pwragent/owner-core/provider-automation-policy";
import { createDesktopBackendRegistry } from "../app-server/backend-registry-wiring";
import {
  createOverlayStoreMock,
  MockBackendClient,
} from "./helpers/backend-registry-fixture";
import {
  applyDesktopSettingsPatch,
  parseDesktopSettingsToml,
} from "../settings/desktop-config";
import { DesktopConfigStore } from "../settings/config-store/desktop-config-store";
import { DesktopSettingsService } from "../settings/desktop-settings-service";
import { MemoryDesktopSecretStore } from "../settings/desktop-secret-store";
import {
  clearProviderAutomationConditionalRulesForTests,
  registerProviderAutomationConditionalRule,
} from "../settings/provider-automation-policy-rules";
import { createFederatedThreadMessageHandler } from "../federation/federated-thread-message-service";
import { FACTORY_ADMISSION_CALLER_SCOPE } from "../factory/factory-admission-runtime";
import { PrAutoDispatchCoordinator } from "../pr-status/pr-auto-dispatch";

afterEach(() => {
  clearProviderAutomationConditionalRulesForTests();
});

const PROVIDERS: readonly AppServerBackendKind[] = [
  "codex",
  "claude",
  "acp:antigravity",
  "acp:gemini",
  "acp:grok",
  "acp:kimi",
  "acp:qwen",
];

type ConfigPolicyCommand =
  | {
      kind: "set";
      provider: AppServerBackendKind;
      mode: ProviderAutomationPolicyMode;
      attested: boolean;
      policyVersion: number;
    }
  | {
      kind: "set_global_default";
      mode: ProviderAutomationGlobalDefaultMode;
    }
  | { kind: "clear_all" };

const configPolicyCommandArb: fc.Arbitrary<ConfigPolicyCommand> = fc.oneof(
  fc.record({
    kind: fc.constant("set" as const),
    provider: fc.constantFrom(...PROVIDERS),
    mode: fc.constantFrom<ProviderAutomationPolicyMode>(
      "inherit_policy",
      "require_human_for_agent_dispatch",
      "require_human_dispatch",
      "allow",
    ),
    attested: fc.boolean(),
    policyVersion: fc.constantFrom(1, 2),
  }),
  fc.record({
    kind: fc.constant("set_global_default" as const),
    mode: fc.constantFrom<ProviderAutomationGlobalDefaultMode>(
      ...PROVIDER_AUTOMATION_GLOBAL_DEFAULT_MODES,
    ),
  }),
  fc.constant({ kind: "clear_all" as const }),
);

function replayTomlPolicySequence(commands: readonly ConfigPolicyCommand[]): void {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pwr-270-mbt-toml-"));
  const configPath = path.join(tempDir, "config.toml");
  const headerComment = "# Keep operator comment intact across policy mutations";
  try {
    fs.writeFileSync(
      configPath,
      `${headerComment}\n[models]\naudio_transcription_enabled = true\n`,
      "utf8",
    );
    let expected: ProviderAutomationPolicyTable = {};
    let expectedDefault: ProviderAutomationGlobalDefaultMode =
      PROVIDER_AUTOMATION_GLOBAL_DEFAULT;

    for (const [step, cmd] of commands.entries()) {
      if (cmd.kind === "set_global_default") {
        expectedDefault = normalizeProviderAutomationGlobalDefault(cmd.mode);
        applyDesktopSettingsPatch(configPath, {
          models: { providerAutomationDefault: cmd.mode },
        });
      } else {
        const next: Record<string, DesktopProviderAutomationPolicyEntry> =
          cmd.kind === "clear_all" ? {} : { ...expected };
        if (cmd.kind === "set") {
          // Preserve legacy Antigravity metadata cleanup, without requiring an
          // API-billing attestation for supported harness invocation.
          const effectiveAttested =
            cmd.provider === "acp:antigravity" && cmd.mode !== "allow"
              ? false
              : cmd.attested;
          next[cmd.provider] = {
            provider: cmd.provider,
            mode: cmd.mode,
            ...(effectiveAttested
              ? {
                  attestation: {
                    acknowledgedAt: `2026-11-29T10:00:0${cmd.policyVersion}.000Z`,
                    confirmedAt: `2026-11-29T11:00:0${cmd.policyVersion}.000Z`,
                    policyVersion: cmd.policyVersion,
                  },
                }
              : {}),
          };
        }
        expected = normalizeProviderAutomationPolicies(next);
        applyDesktopSettingsPatch(configPath, {
          models: { providerAutomationPolicies: next },
        });
      }
      const rawToml = fs.readFileSync(configPath, "utf8");
      const parsed = parseDesktopSettingsToml(rawToml, configPath);
      const actual = normalizeProviderAutomationPolicies(
        parsed.models?.providerAutomationPolicies,
      );
      const actualDefault = normalizeProviderAutomationGlobalDefault(
        parsed.models?.providerAutomationDefault,
      );
      const hasDefaultKeyInToml = rawToml.includes("provider_automation_default");
      expect({
        step,
        hasComment: rawToml.includes(headerComment),
        hasSiblingKey: parsed.models?.audioTranscriptionEnabled === true,
        hasDefaultKeyInToml,
        actualDefault,
        actual,
      }).toEqual({
        step,
        hasComment: true,
        hasSiblingKey: true,
        hasDefaultKeyInToml: expectedDefault !== PROVIDER_AUTOMATION_GLOBAL_DEFAULT,
        actualDefault: expectedDefault,
        actual: expected,
      });
    }
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

describe("PWR-270 model-based bug hunt & scaling audit", () => {
  // Pinned counterexample: revoking attestation on an existing provider row must
  // remove stale attestation_* fields from config.toml instead of re-hydrating them.
  it("drops revoked attestation fields when updating an existing provider policy row", () => {
    replayTomlPolicySequence([
      {
        kind: "set",
        provider: "acp:antigravity",
        mode: "allow",
        attested: true,
        policyVersion: 1,
      },
      {
        kind: "set",
        provider: "acp:antigravity",
        mode: "require_human_dispatch",
        attested: false,
        policyVersion: 1,
      },
    ]);
  });

  // Pinned counterexample (fast-check seed -1155176102, path "0:5:4:7:7"):
  // re-saving an allowed Antigravity row without its attestation revokes it.
  // The legacy [acp_agents.antigravity.api_billing_attestation] mirror must be
  // cleared too, or the parser re-hydrates the revoked attestation from it.
  it("drops a revoked attestation when re-saving an allowed Antigravity row unattested", () => {
    replayTomlPolicySequence([
      { kind: "set", provider: "acp:antigravity", mode: "allow", attested: true, policyVersion: 1 },
      { kind: "set", provider: "acp:antigravity", mode: "allow", attested: false, policyVersion: 1 },
      { kind: "set_global_default", mode: "allow" },
    ]);
  });

  it("allows an unattested Antigravity override followed by clearing policies", () => {
    replayTomlPolicySequence([
      { kind: "set", provider: "acp:antigravity", mode: "allow", attested: false, policyVersion: 1 },
      { kind: "clear_all" },
    ]);
  });

  // Pinned counterexample: Antigravity switching from attested allow to
  // require_human_for_agent_dispatch must preserve the mode while stripping
  // stale attestation metadata, and global default round-trips cleanly.
  it("preserves require_human_for_agent_dispatch on Antigravity and omits default allow in TOML", () => {
    replayTomlPolicySequence([
      { kind: "set_global_default", mode: "require_human_for_agent_dispatch" },
      { kind: "set", provider: "acp:antigravity", mode: "allow", attested: true, policyVersion: 1 },
      { kind: "set", provider: "acp:antigravity", mode: "require_human_for_agent_dispatch", attested: true, policyVersion: 1 },
      { kind: "set_global_default", mode: "allow" },
    ]);
  });

  // Pinned counterexample: conflicting legacy automation_restriction_disabled = true
  // + mode = "require_human_for_agent_dispatch" fails closed (never resolves to allow),
  // and malformed provider_automation_default falls back without dropping sibling keys.
  it("fails closed on conflicting Antigravity legacy flags with require_human_for_agent_dispatch and ignores malformed global defaults", () => {
    const parsedConflict = parseDesktopSettingsToml(
      [
        "[models]",
        'provider_automation_default = "not_a_real_mode"',
        "audio_transcription_enabled = false",
        "",
        "[[models.provider_automation_policies]]",
        'provider = "acp:antigravity"',
        'mode = "require_human_for_agent_dispatch"',
        'attestation_acknowledged_at = "2026-11-30T10:00:00.000Z"',
        'attestation_confirmed_at = "2026-11-30T11:00:00.000Z"',
        "attestation_policy_version = 1",
        "",
        "[acp_agents.antigravity]",
        "automation_restriction_disabled = true",
      ].join("\n"),
      "/tmp/conflict-config.toml",
    );
    expect(parsedConflict.models?.providerAutomationDefault).toBeUndefined();
    expect(parsedConflict.models?.audioTranscriptionEnabled).toBe(false);
    expect(parsedConflict.models?.providerAutomationPolicies?.["acp:antigravity"]).toEqual({
      provider: "acp:antigravity",
      mode: "require_human_for_agent_dispatch",
    });
  });

  // Pinned regression: legacy acpAgents.antigravity patches without
  // models.providerAutomationPolicies must preserve an existing
  // require_human_for_agent_dispatch row instead of reverting it to inherit_policy.
  it("preserves require_human_for_agent_dispatch when patching legacy acpAgents.antigravity fields", () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pwr-4911-legacy-patch-"));
    const configPath = path.join(tempDir, "config.toml");
    try {
      applyDesktopSettingsPatch(configPath, {
        models: {
          providerAutomationPolicies: {
            "acp:antigravity": {
              provider: "acp:antigravity",
              mode: "require_human_for_agent_dispatch",
            },
          },
        },
      });
      applyDesktopSettingsPatch(configPath, {
        acpAgents: {
          antigravity: {
            automationRestrictionDisabled: false,
            apiBillingAttestation: null,
          },
        },
      });
      const parsed = parseDesktopSettingsToml(fs.readFileSync(configPath, "utf8"), configPath);
      expect(parsed.models?.providerAutomationPolicies?.["acp:antigravity"]).toEqual({
        provider: "acp:antigravity",
        mode: "require_human_for_agent_dispatch",
      });
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("matches the normalized policy oracle across arbitrary TOML edit sequences", () => {
    fc.assert(
      fc.property(
        fc.array(configPolicyCommandArb, { minLength: 1, maxLength: 12, size: "max" }),
        (commands) => {
          replayTomlPolicySequence(commands);
        },
      ),
      { numRuns: Number(process.env.MBT_RUNS ?? 5) },
    );
  });

  // Pinned counterexample: redirecting send_message_to_thread to a To-Do card must
  // not leave a phantom "Send outcome unknown" (sending) correspondence record in
  // the calling thread's transcript replay or invoke beforeDelivery prematurely.
  it("leaves no phantom sending correspondence record when send_message_to_thread redirects to a to-do card", async () => {
    const unregister = registerProviderAutomationConditionalRule("codex", () => ({
      decision: "require_human_dispatch",
      ruleId: "test-codex-restricted",
      reason: "Codex requires direct operator dispatch.",
    }));
    const codexClient = new MockBackendClient({
      threads: [
        { id: "source-thread", source: "codex", title: "Coordinator", titleSource: "explicit", linkedDirectories: [] },
        { id: "target-thread", source: "codex", title: "Restricted Worker", titleSource: "explicit", linkedDirectories: [] },
      ],
    });
    const addedTodos: Array<{ title: string; actionType?: string }> = [];
    const threadTodoHandler = {
      add: vi.fn(async (_source, input) => {
        addedTodos.push({ title: input.title, actionType: input.action?.type });
        return {
          todo: {
            id: "todo-redirect-1",
            title: input.title,
          },
        };
      }),
    };
    const registry = createDesktopBackendRegistry({
      codexClient,
      overlayStore: createOverlayStoreMock(),
    });
    registry.setPwrAgentThreadTodoHandler(
      threadTodoHandler as unknown as Parameters<
        typeof registry.setPwrAgentThreadTodoHandler
      >[0],
    );

    try {
      const started = await registry.submitTurn({
        backend: "codex",
        threadId: "source-thread",
        input: [{ type: "text", text: "Coordinate worker" }],
        origin: "manual",
      });
      expect(started.status).toBe("started");
      const liveTurnId = started.status === "started" ? started.turnId : "turn-source-1";
      await codexClient.emit({
        method: "turn/started",
        params: {
          threadId: "source-thread",
          turn: { id: liveTurnId, status: "inProgress" },
        },
      });
      const handleOrchestration = (
        registry as unknown as {
          handleThreadOrchestrationRequest(
            request: PwrAgentThreadOrchestrationRequest<"send_message_to_thread">,
          ): Promise<PwrAgentThreadOrchestrationResponse>;
        }
      ).handleThreadOrchestrationRequest.bind(registry);
      const response = await handleOrchestration({
        operation: "send_message_to_thread",
        context: {
          backend: "codex",
          threadId: "source-thread",
          turnId: liveTurnId,
        },
        args: {
          backend: "codex",
          threadId: "target-thread",
          prompt: "Run the deployment check.",
        },
      });
      expect(response.ok ? undefined : response.error).toBeUndefined();
      expect(response).toMatchObject({
        ok: true,
        data: {
          redirectedToTodo: true,
          disposition: "redirected_to_todo",
          todo: { id: "todo-redirect-1", actionType: "send_message" },
        },
      });
      expect(addedTodos).toHaveLength(1);
      expect(
        codexClient.startTurnCalls.filter((turn) => turn.threadId === "target-thread"),
      ).toHaveLength(0);

      // Read the calling thread's replay: there must be NO phantom "Send outcome unknown"
      // correspondence breadcrumb for a message that was redirected to a to-do card.
      const replay = await registry.readThread({
        backend: "codex",
        threadId: "source-thread",
        includeTurns: true,
        viewOnly: true,
        countsAsActivity: false,
      });
      const correspondenceEntries = replay.replay.entries.filter(
        (entry) =>
          entry.type === "message"
          && entry.origin?.kind === "pwragent"
          && entry.origin.systemReason === "thread-correspondence",
      );
      expect(correspondenceEntries).toEqual([]);
    } finally {
      unregister();
      await registry.close();
    }
  });

  // Pinned counterexample: automated turn submissions (Continue After, PR watches,
  // decision batch wakeups, Factory autopilot) going directly through submitTurn /
  // submitTurnIfIdle with origin="automation" must be blocked on restricted providers,
  // while direct operator submits (origin="manual") remain allowed.
  it("blocks origin='automation' in submitTurn and submitTurnIfIdle while keeping operator manual submits allowed", async () => {
    const unregister = registerProviderAutomationConditionalRule("codex", () => ({
      decision: "require_human_dispatch",
      ruleId: "test-codex-restricted",
      reason: "Codex requires direct operator dispatch.",
    }));
    const codexClient = new MockBackendClient({
      threads: [{ id: "thread-1", source: "codex", title: "Worker", titleSource: "explicit", linkedDirectories: [] }],
    });
    const registry = createDesktopBackendRegistry({
      codexClient,
      overlayStore: createOverlayStoreMock(),
    });
    try {
      await expect(
        registry.submitTurn({
          backend: "codex",
          threadId: "thread-1",
          input: [{ type: "text", text: "Automated wakeup" }],
          origin: "automation",
          messageOrigin: { kind: "pwragent" },
        }),
      ).rejects.toMatchObject({
        name: "ProviderAutomationRestrictedError",
        code: PROVIDER_AUTOMATION_RESTRICTED_ERROR_CODE,
      });

      await expect(
        registry.submitTurnIfIdle({
          backend: "codex",
          threadId: "thread-1",
          input: [{ type: "text", text: "Automated PR watch" }],
          origin: "automation",
          messageOrigin: { kind: "automation" },
        }),
      ).rejects.toMatchObject({
        name: "ProviderAutomationRestrictedError",
        code: PROVIDER_AUTOMATION_RESTRICTED_ERROR_CODE,
      });

      expect(codexClient.startTurnCalls).toHaveLength(0);

      // Direct operator manual submission must still succeed.
      const manual = await registry.submitTurn({
        backend: "codex",
        threadId: "thread-1",
        input: [{ type: "text", text: "Operator click" }],
        origin: "manual",
      });
      expect(manual.status).toBe("started");
      expect(codexClient.startTurnCalls).toHaveLength(1);
    } finally {
      unregister();
      await registry.close();
    }
  });

  // Scaling probe 1: DesktopSettingsService.resolveProviderAutomationPolicies()
  // must return a pre-normalized cached table reference (O(1), zero re-normalization
  // allocations per policy evaluation).
  it("returns a stable pre-normalized policy table reference on repeated lookups (O(1) hot path)", () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pwr-270-scale-cfg-"));
    const configPath = path.join(tempDir, "config.toml");
    fs.writeFileSync(
      configPath,
      [
        "[[models.provider_automation_policies]]",
        'provider = "acp:antigravity"',
        'mode = "require_human_dispatch"',
        "",
      ].join("\n"),
      "utf8",
    );
    const configStore = new DesktopConfigStore({ configPath });
    const service = new DesktopSettingsService({
      configPath,
      configStore,
      secretStore: new MemoryDesktopSecretStore(),
    });
    try {
      const first = service.resolveProviderAutomationPolicies();
      expect(first["acp:antigravity"]?.mode).toBe("require_human_dispatch");
      for (let i = 0; i < 400; i += 1) {
        expect(service.resolveProviderAutomationPolicies()).toBe(first);
      }
    } finally {
      configStore.dispose();
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  // Scaling probe 2: Federation message routing across n, 2n, 4n connected peers must
  // stop immediately on provider_automation_restricted without fanning out retries.
  it("stops immediately on provider_automation_restricted across scaling peer counts (n=4, 8, 16)", async () => {
    for (const peerCount of [4, 8, 16]) {
      let startTurnCalls = 0;
      const peers = Array.from({ length: peerCount }, (_, index) => ({
        target: { scope: "remote" as const, instanceId: `inst-${index}` },
        label: `Peer ${index}`,
        capabilities: ["thread_navigation", "turn_control"] as const,
      }));
      const ownerPeerId = `inst-${Math.floor(peerCount / 2)}`;

      const handler = createFederatedThreadMessageHandler({
        runtime: () =>
          ({
            connectedPeerTargets: () => peers,
            remoteBackend: (target: { instanceId: string }) => ({
              resolveThread: async () =>
                target.instanceId === ownerPeerId
                  ? {
                      thread: {
                        id: "remote-antigravity-thread",
                        title: "Remote AGY",
                        source: "acp:antigravity",
                      },
                    }
                  : { thread: undefined },
              startTurn: async () => {
                startTurnCalls += 1;
                const err = new Error(
                  "provider_automation_restricted: Antigravity requires direct operator dispatch.",
                ) as Error & { code?: string };
                err.code = PROVIDER_AUTOMATION_RESTRICTED_ERROR_CODE;
                throw err;
              },
            }),
          }) as unknown as ReturnType<
            NonNullable<
              NonNullable<Parameters<typeof createFederatedThreadMessageHandler>[0]>["runtime"]
            >
          >,
      });

      await expect(
        handler({
          backend: "acp:antigravity",
          threadId: "remote-antigravity-thread",
          input: [{ type: "text", text: "Ping" }],
          messageOrigin: { kind: "agent" },
        }),
      ).rejects.toMatchObject({
        code: PROVIDER_AUTOMATION_RESTRICTED_ERROR_CODE,
        targetMeta: { instanceId: ownerPeerId },
      });

      expect(startTurnCalls).toBe(1);
    }
  });

  // Scaling probe 3: PR auto-dispatch scales linearly O(n) across n=10, 20, 40
  // threads when the provider is restricted, with zero turn dispatches.
  it("scales linearly O(n) in PR auto-dispatch across n=10, 20, 40 restricted threads", async () => {
    for (const threadCount of [10, 20, 40]) {
      let policyChecks = 0;
      let storeReads = 0;
      const submitTurnIfIdle = vi.fn(async () => ({ status: "started" as const, turnId: "t-1" }));
      const coordinator = new PrAutoDispatchCoordinator({
        store: {
          resolveThreadPrAutoDispatchIncident: vi.fn(async () => undefined),
          getThreadPrAutoDispatchPending: vi.fn(async () => {
            storeReads += 1;
            return undefined;
          }),
          cancelThreadPrAutoDispatch: vi.fn(async () => false),
          cancelPendingThreadPrAutoDispatchForPr: vi.fn(async () => false),
        } as unknown as ConstructorParameters<typeof PrAutoDispatchCoordinator>[0]["store"],
        registry: { submitTurnIfIdle },
        providerAutomationBlockedReason: (backend) => {
          policyChecks += 1;
          return backend === "acp:antigravity"
            ? "Antigravity requires direct operator dispatch."
            : undefined;
        },
      });
      const threadKeys = Array.from(
        { length: threadCount },
        (_, i) => `acp:antigravity:thread-${i}`,
      );
      const outcomes = await coordinator.handleStatusSnapshot({
        pr: {
          provider: "github",
          host: "github.com",
          owner: "pwrdrvr",
          repo: "PwrAgnt",
          number: 77,
          title: "Scaling PR",
          url: "https://github.com/pwrdrvr/PwrAgnt/pull/77",
          state: "open",
          headRefName: "feat/scale",
          baseRefName: "main",
          headSha: "1234567",
          checksStatus: "failing",
        } as unknown as Parameters<PrAutoDispatchCoordinator["handleStatusSnapshot"]>[0]["pr"],
        threadKeys,
        observedAt: Date.now(),
        backgroundPollingEnabled: true,
      });

      expect(outcomes).toHaveLength(threadCount);
      expect(policyChecks).toBe(threadCount);
      expect(storeReads).toBe(threadCount);
      expect(submitTurnIfIdle).not.toHaveBeenCalled();
    }
  });

  // Pinned counterexample: durable federation requests with the real
  // factory-admission-v1 caller scope and omitted messageOrigin must remain
  // classified as "factory" (not operator) so remote Factory traffic cannot
  // bypass the target owner's restriction policy.
  it("classifies durable federation factory-admission-v1 scope without messageOrigin as automated factory traffic", () => {
    for (const scope of [FACTORY_ADMISSION_CALLER_SCOPE, "factory"]) {
      const factoryOrigin = resolveDurableFederationCallerOrigin({
        callerScope: scope,
        messageOrigin: undefined,
      });
      expect(factoryOrigin).toBe("factory");
      const restricted = evaluateProviderAutomationPolicy({
        provider: "codex",
        callerOrigin: factoryOrigin,
        policies: {
          codex: { provider: "codex", mode: "require_human_dispatch" },
        },
      });
      expect(restricted.decision).toBe("require_human_dispatch");
    }

    // Operator-approved durable requests remain allowed.
    const operatorOrigin = resolveDurableFederationCallerOrigin({
      callerScope: "local-cli",
      messageOrigin: undefined,
    });
    expect(operatorOrigin).toBe("federated_operator");
    const allowed = evaluateProviderAutomationPolicy({
      provider: "codex",
      callerOrigin: operatorOrigin,
      policies: {
        codex: { provider: "codex", mode: "require_human_dispatch" },
      },
    });
    expect(allowed.decision).toBe("allow");
  });
});
