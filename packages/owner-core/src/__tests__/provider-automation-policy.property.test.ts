import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type {
  AppServerBackendKind,
  AppServerThreadMessageOrigin,
} from "@pwragent/shared/contracts/normalized-app-server";
import {
  PROVIDER_AUTOMATION_GLOBAL_DEFAULT_MODES,
  PROVIDER_AUTOMATION_POLICY_MODES,
  PROVIDER_INVOCATION_CALLER_ORIGINS,
  isAgentDispatchCallerOrigin,
  isOperatorCallerOrigin,
  normalizeProviderAutomationPolicies,
  resolveFederatedCallerOrigin,
  type DesktopProviderAutomationPolicyEntry,
  type ProviderAutomationAttestation,
  type ProviderAutomationGlobalDefaultMode,
  type ProviderAutomationPolicyMode,
  type ProviderAutomationPolicyTable,
  type ProviderInvocationCallerOrigin,
} from "@pwragent/shared/provider-automation-policy";
import {
  ProviderAutomationPolicyEvaluator,
  ProviderAutomationRestrictedError,
  buildProviderAutomationStatus,
  evaluateProviderAutomationPolicy,
  isProviderAutomationRestrictedError,
  type ProviderAutomationConditionalRuleHook,
  type ProviderAutomationConditionalRuleResult,
} from "../provider-automation-policy";

const KNOWN_PROVIDERS: readonly AppServerBackendKind[] = [
  "codex",
  "claude",
  "acp:antigravity",
  "acp:gemini",
  "acp:grok",
  "acp:kimi",
  "acp:qwen",
];

const providerArb = fc.oneof(
  fc.constantFrom(...KNOWN_PROVIDERS),
  fc
    .stringMatching(/^[a-z][a-z0-9-]{0,12}$/)
    .map((slug) => `acp:${slug}` as AppServerBackendKind),
);

const callerOriginArb = fc.constantFrom<ProviderInvocationCallerOrigin>(
  ...PROVIDER_INVOCATION_CALLER_ORIGINS,
);

const globalDefaultArb = fc.constantFrom<ProviderAutomationGlobalDefaultMode>(
  ...PROVIDER_AUTOMATION_GLOBAL_DEFAULT_MODES,
);

const policyModeArb = fc.constantFrom<ProviderAutomationPolicyMode>(
  ...PROVIDER_AUTOMATION_POLICY_MODES,
);

const optionalAttestationArb: fc.Arbitrary<
  ProviderAutomationAttestation | undefined
> = fc.option(
  fc.record({
    acknowledgedAt: fc.constant("2026-11-29T12:00:00.000Z"),
    confirmedAt: fc.constant("2026-11-29T12:30:00.000Z"),
    policyVersion: fc.integer({ min: 1, max: 5 }),
  }),
  { nil: undefined },
);

const optionalRuleArb: fc.Arbitrary<
  ProviderAutomationConditionalRuleResult | undefined
> = fc.option(
  fc.record({
    decision: fc.constantFrom("allow" as const, "require_human_dispatch" as const),
    ruleId: fc.constantFrom("antigravity-consumer-plan", "provider-tos-rule"),
    reason: fc.constantFrom(
      "Consumer Google OAuth plan requires direct operator click.",
      "Provider policy requires human dispatch.",
    ),
    enforcesAttestation: fc.option(fc.boolean(), { nil: undefined }),
  }),
  { nil: undefined },
);

describe("provider automation policy evaluator properties", () => {
  it("satisfies the complete (callerOrigin, targetProvider, globalDefault, policyState, conditionalRule) matrix", () => {
    fc.assert(
      fc.property(
        callerOriginArb,
        providerArb,
        globalDefaultArb,
        fc.option(policyModeArb, { nil: undefined }),
        optionalAttestationArb,
        optionalRuleArb,
        (
          callerOrigin,
          provider,
          globalDefault,
          storedMode,
          attestation,
          ruleResult,
        ) => {
          const policies: ProviderAutomationPolicyTable = storedMode
            ? {
                [provider]: {
                  provider,
                  mode: storedMode,
                  ...(attestation ? { attestation } : {}),
                },
              }
            : {};
          const conditionalRule: ProviderAutomationConditionalRuleHook | undefined =
            ruleResult ? () => ruleResult : undefined;

          const result = evaluateProviderAutomationPolicy({
            provider,
            callerOrigin,
            globalDefault,
            policies,
            conditionalRule,
          });

          const effectiveConfiguredMode = storedMode ?? "inherit_policy";
          expect(result.provider).toBe(provider);
          expect(result.callerOrigin).toBe(callerOrigin);
          expect(result.configuredMode).toBe(effectiveConfiguredMode);

          // Invariant 1: explicit operator callers are ALWAYS allowed.
          if (isOperatorCallerOrigin(callerOrigin)) {
            expect(result.decision).toBe("allow");
            expect(result.source).toBe("operator_caller");
            return;
          }

          // Invariant 2: explicit per-provider full restriction ALWAYS blocks non-operators.
          if (effectiveConfiguredMode === "require_human_dispatch") {
            expect(result.decision).toBe("require_human_dispatch");
            expect(result.source).toBe("operator_override");
            expect(result.reason).toBeTruthy();
            expect(result.reason).toContain(provider);
            return;
          }

          // Invariant 3: per-provider agent-dispatch routing redirects agent
          // handoffs/messages/steering while allowing background callers,
          // UNLESS an attestation-enforcing provider rule blocks everything.
          if (effectiveConfiguredMode === "require_human_for_agent_dispatch") {
            if (
              ruleResult
              && ruleResult.decision === "require_human_dispatch"
              && ruleResult.enforcesAttestation === true
            ) {
              expect(result.decision).toBe("require_human_dispatch");
              expect(result.source).toBe("provider_rule");
              expect(result.ruleId).toBe(ruleResult.ruleId);
              expect(result.reason).toBe(ruleResult.reason);
            } else if (isAgentDispatchCallerOrigin(callerOrigin)) {
              expect(result.decision).toBe("require_human_dispatch");
              expect(result.source).toBe("operator_override");
              expect(result.reason).toContain(provider);
            } else {
              expect(result.decision).toBe("allow");
              expect(result.source).toBe("operator_override");
            }
            return;
          }

          // Invariant 4: explicit allow permits non-operators (overriding any
          // stricter global default) unless an attestation-enforcing provider rule blocks.
          if (effectiveConfiguredMode === "allow") {
            if (
              ruleResult
              && ruleResult.decision === "require_human_dispatch"
              && ruleResult.enforcesAttestation === true
            ) {
              expect(result.decision).toBe("require_human_dispatch");
              expect(result.source).toBe("provider_rule");
              expect(result.ruleId).toBe(ruleResult.ruleId);
              expect(result.reason).toBe(ruleResult.reason);
            } else {
              expect(result.decision).toBe("allow");
              expect(result.source).toBe("operator_override");
            }
            return;
          }

          // Invariant 5: inherit_policy honors restricting provider rules first,
          // then applies the global default (even over a permitting provider rule).
          if (ruleResult && ruleResult.decision === "require_human_dispatch") {
            expect(result.decision).toBe("require_human_dispatch");
            expect(result.source).toBe("provider_rule");
            expect(result.ruleId).toBe(ruleResult.ruleId);
            expect(result.reason).toBe(ruleResult.reason);
            return;
          }

          if (globalDefault === "require_human_dispatch") {
            expect(result.decision).toBe("require_human_dispatch");
            expect(result.source).toBe("global_default");
            expect(result.reason).toContain(provider);
            return;
          }

          if (globalDefault === "require_human_for_agent_dispatch") {
            if (isAgentDispatchCallerOrigin(callerOrigin)) {
              expect(result.decision).toBe("require_human_dispatch");
              expect(result.source).toBe("global_default");
              expect(result.reason).toContain(provider);
            } else {
              expect(result.decision).toBe("allow");
              expect(result.source).toBe(ruleResult ? "provider_rule" : "global_default");
            }
            return;
          }

          if (ruleResult) {
            expect(result.decision).toBe("allow");
            expect(result.source).toBe("provider_rule");
            expect(result.ruleId).toBe(ruleResult.ruleId);
          } else {
            expect(result.decision).toBe("allow");
            expect(result.source).toBe("default");
          }
        },
      ),
    );
  });

  // Pinned regression: global "To-do cards for handoffs" must still apply to
  // an inheriting provider whose conditional rule permits supported automation
  // (such as Antigravity), while background jobs continue to run.
  it("applies global require_human_for_agent_dispatch over a permitting conditional provider rule", () => {
    const permittingRule: ProviderAutomationConditionalRuleHook = () => ({
      decision: "allow",
      ruleId: "antigravity-supported-harness",
      reason: "Supported harness allowed.",
    });
    const agentEval = evaluateProviderAutomationPolicy({
      provider: "acp:antigravity",
      callerOrigin: "agent",
      globalDefault: "require_human_for_agent_dispatch",
      conditionalRule: permittingRule,
    });
    const backgroundEval = evaluateProviderAutomationPolicy({
      provider: "acp:antigravity",
      callerOrigin: "subagent",
      globalDefault: "require_human_for_agent_dispatch",
      conditionalRule: permittingRule,
    });
    const status = buildProviderAutomationStatus({
      provider: "acp:antigravity",
      globalDefault: "require_human_for_agent_dispatch",
      conditionalRule: permittingRule,
    });
    expect(agentEval.decision).toBe("require_human_dispatch");
    expect(agentEval.source).toBe("global_default");
    expect(backgroundEval.decision).toBe("allow");
    expect(status.effectiveDecision).toBe("allow");
    expect(status.agentDispatchDecision).toBe("require_human_dispatch");
    expect(status.agentDispatchSource).toBe("global_default");
  });

  // Pinned regression: a per-provider require_human_for_agent_dispatch override
  // must never weaken an attestation-enforcing provider policy rule.
  it("keeps an attestation-enforcing provider rule blocking background callers even under require_human_for_agent_dispatch", () => {
    const enforcingRule: ProviderAutomationConditionalRuleHook = () => ({
      decision: "require_human_dispatch",
      ruleId: "provider-tos-rule",
      reason: "Provider policy requires human dispatch.",
      enforcesAttestation: true,
    });
    const backgroundEval = evaluateProviderAutomationPolicy({
      provider: "acp:future-restricted",
      callerOrigin: "automation",
      policies: {
        "acp:future-restricted": {
          provider: "acp:future-restricted",
          mode: "require_human_for_agent_dispatch",
        },
      },
      conditionalRule: enforcingRule,
    });
    expect(backgroundEval.decision).toBe("require_human_dispatch");
    expect(backgroundEval.source).toBe("provider_rule");
  });

  it("classifies federated message origins so operator actions pass and automated/agent sends enforce policy", () => {
    const originArb: fc.Arbitrary<AppServerThreadMessageOrigin | undefined> =
      fc.option(
        fc.record({
          kind: fc.constantFrom(
            "agent" as const,
            "automation" as const,
            "messaging" as const,
            "pwragent" as const,
            "sub-agent" as const,
          ),
          operatorApproved: fc.option(fc.boolean(), { nil: undefined }),
        }),
        { nil: undefined },
      );

    fc.assert(
      fc.property(originArb, providerArb, (messageOrigin, provider) => {
        const callerOrigin = resolveFederatedCallerOrigin(messageOrigin);
        const evaluation = evaluateProviderAutomationPolicy({
          provider,
          callerOrigin,
          policies: {
            [provider]: { provider, mode: "require_human_dispatch" },
          },
        });

        const shouldBeOperator =
          messageOrigin === undefined
          || messageOrigin.operatorApproved === true
          || messageOrigin.kind === "messaging";

        expect(isOperatorCallerOrigin(callerOrigin)).toBe(shouldBeOperator);
        if (shouldBeOperator) {
          expect(evaluation.decision).toBe("allow");
        } else {
          expect(evaluation.decision).toBe("require_human_dispatch");
          if (messageOrigin.kind === "agent") {
            expect(callerOrigin).toBe("federated_agent");
          }
        }
      }),
    );
  });

  it("normalizes policy tables idempotently, drops pure defaults, and ignores malformed rows", () => {
    const validEntryArb = fc.record({
      provider: providerArb,
      mode: policyModeArb,
      attestation: optionalAttestationArb,
    });
    const malformedArb = fc.constantFrom(
      null,
      42,
      "invalid",
      { provider: "unknown-backend", mode: "require_human_dispatch" },
      { provider: "codex", mode: "bogus_mode" },
      { provider: "", mode: "allow" },
    );

    fc.assert(
      fc.property(
        fc.array(fc.oneof(validEntryArb, malformedArb), { maxLength: 16 }),
        (rawRows) => {
          const once = normalizeProviderAutomationPolicies(rawRows);
          const twice = normalizeProviderAutomationPolicies(once);
          expect(twice).toEqual(once);

          for (const [key, entry] of Object.entries(once)) {
            expect(key).toBe(entry.provider);
            expect(
              entry.mode !== "inherit_policy" || entry.attestation !== undefined,
            ).toBe(true);
          }
        },
      ),
    );
  });

  it("model test: ProviderAutomationPolicyEvaluator matches a reference model across global default, policy & rule mutations", () => {
    type ModelState = {
      globalDefault: ProviderAutomationGlobalDefaultMode;
      policies: Map<AppServerBackendKind, DesktopProviderAutomationPolicyEntry>;
      rules: Map<AppServerBackendKind, ProviderAutomationConditionalRuleResult>;
    };

    type RealState = {
      globalDefault: ProviderAutomationGlobalDefaultMode;
      policies: ProviderAutomationPolicyTable;
      evaluator: ProviderAutomationPolicyEvaluator;
      unregisters: Map<AppServerBackendKind, () => void>;
    };

    const setGlobalDefaultCmd = globalDefaultArb.map((mode) => ({
      check: () => true,
      run: (model: ModelState, real: RealState) => {
        model.globalDefault = mode;
        real.globalDefault = mode;
      },
      toString: () => `setGlobalDefault(${mode})`,
    }));

    const setPolicyCmd = fc
      .tuple(providerArb, policyModeArb, optionalAttestationArb)
      .map(([provider, mode, attestation]) => ({
        check: () => true,
        run: (model: ModelState, real: RealState) => {
          if (mode === "inherit_policy" && !attestation) {
            model.policies.delete(provider);
            const next = { ...real.policies };
            delete next[provider];
            real.policies = next;
          } else {
            const entry: DesktopProviderAutomationPolicyEntry = {
              provider,
              mode,
              ...(attestation ? { attestation } : {}),
            };
            model.policies.set(provider, entry);
            real.policies = { ...real.policies, [provider]: entry };
          }
        },
        toString: () => `setPolicy(${provider}, ${mode})`,
      }));

    const setRuleCmd = fc
      .tuple(providerArb, optionalRuleArb)
      .map(([provider, rule]) => ({
        check: () => true,
        run: (model: ModelState, real: RealState) => {
          real.unregisters.get(provider)?.();
          real.unregisters.delete(provider);
          if (rule) {
            model.rules.set(provider, rule);
            real.unregisters.set(
              provider,
              real.evaluator.registerConditionalRule(provider, () => rule),
            );
          } else {
            model.rules.delete(provider);
          }
        },
        toString: () => `setRule(${provider}, ${rule?.decision ?? "none"})`,
      }));

    const checkEvalCmd = fc
      .tuple(providerArb, callerOriginArb)
      .map(([provider, callerOrigin]) => ({
        check: () => true,
        run: (model: ModelState, real: RealState) => {
          const actual = real.evaluator.evaluate({ provider, callerOrigin });
          const expected = evaluateProviderAutomationPolicy({
            provider,
            callerOrigin,
            globalDefault: model.globalDefault,
            policies: Object.fromEntries(model.policies.entries()),
            conditionalRule: model.rules.has(provider)
              ? () => model.rules.get(provider)
              : undefined,
          });
          expect(actual).toEqual(expected);
          const actualStatus = real.evaluator.statusForProvider(provider);
          const expectedStatus = buildProviderAutomationStatus({
            provider,
            globalDefault: model.globalDefault,
            policies: Object.fromEntries(model.policies.entries()),
            conditionalRule: model.rules.has(provider)
              ? () => model.rules.get(provider)
              : undefined,
          });
          expect(actualStatus).toEqual(expectedStatus);
          if (expected.decision === "require_human_dispatch") {
            expect(() =>
              real.evaluator.assertAllowed({ provider, callerOrigin }),
            ).toThrowError(ProviderAutomationRestrictedError);
            try {
              real.evaluator.assertAllowed({ provider, callerOrigin });
            } catch (error) {
              expect(isProviderAutomationRestrictedError(error)).toBe(true);
            }
          } else {
            expect(
              real.evaluator.assertAllowed({ provider, callerOrigin }),
            ).toEqual(expected);
          }
        },
        toString: () => `evaluate(${provider}, ${callerOrigin})`,
      }));

    fc.assert(
      fc.property(
        fc.commands([setGlobalDefaultCmd, setPolicyCmd, setRuleCmd, checkEvalCmd], {
          maxCommands: 20,
        }),
        (cmds) => {
          const model: ModelState = {
            globalDefault: "allow",
            policies: new Map(),
            rules: new Map(),
          };
          const real: RealState = {
            globalDefault: "allow",
            policies: {},
            evaluator: new ProviderAutomationPolicyEvaluator({
              readGlobalDefault: () => real.globalDefault,
              readPolicies: () => real.policies,
            }),
            unregisters: new Map(),
          };
          fc.modelRun(() => ({ model, real }), cmds);
        },
      ),
    );
  });
});
