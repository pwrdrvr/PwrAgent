import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type {
  AppServerBackendKind,
  AppServerThreadMessageOrigin,
} from "@pwragent/shared/contracts/normalized-app-server";
import {
  PROVIDER_AUTOMATION_POLICY_MODES,
  PROVIDER_INVOCATION_CALLER_ORIGINS,
  isOperatorCallerOrigin,
  normalizeProviderAutomationPolicies,
  resolveFederatedCallerOrigin,
  type DesktopProviderAutomationPolicyEntry,
  type ProviderAutomationAttestation,
  type ProviderAutomationPolicyMode,
  type ProviderAutomationPolicyTable,
  type ProviderInvocationCallerOrigin,
} from "@pwragent/shared/provider-automation-policy";
import {
  ProviderAutomationPolicyEvaluator,
  ProviderAutomationRestrictedError,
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
  it("satisfies the complete (callerOrigin, targetProvider, policyState, conditionalRule) matrix", () => {
    fc.assert(
      fc.property(
        callerOriginArb,
        providerArb,
        fc.option(policyModeArb, { nil: undefined }),
        optionalAttestationArb,
        optionalRuleArb,
        (callerOrigin, provider, storedMode, attestation, ruleResult) => {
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

          // Invariant 2: explicit operator restriction ALWAYS blocks non-operators.
          if (effectiveConfiguredMode === "require_human_dispatch") {
            expect(result.decision).toBe("require_human_dispatch");
            expect(result.source).toBe("operator_override");
            expect(result.reason).toBeTruthy();
            expect(result.reason).toContain(provider);
            return;
          }

          // Invariant 3: explicit allow permits non-operators unless an
          // attestation-enforcing conditional rule blocks.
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

          // Invariant 4: inherit_policy defers to conditional rule or defaults to allow.
          if (ruleResult) {
            expect(result.decision).toBe(ruleResult.decision);
            expect(result.source).toBe("provider_rule");
            expect(result.ruleId).toBe(ruleResult.ruleId);
            if (ruleResult.decision === "require_human_dispatch") {
              expect(result.reason).toBe(ruleResult.reason);
            }
          } else {
            expect(result.decision).toBe("allow");
            expect(result.source).toBe("default");
          }
        },
      ),
    );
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

  it("model test: ProviderAutomationPolicyEvaluator matches a reference model across policy & rule mutations", () => {
    type ModelState = {
      policies: Map<AppServerBackendKind, DesktopProviderAutomationPolicyEntry>;
      rules: Map<AppServerBackendKind, ProviderAutomationConditionalRuleResult>;
    };

    type RealState = {
      policies: ProviderAutomationPolicyTable;
      evaluator: ProviderAutomationPolicyEvaluator;
      unregisters: Map<AppServerBackendKind, () => void>;
    };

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
            policies: Object.fromEntries(model.policies.entries()),
            conditionalRule: model.rules.has(provider)
              ? () => model.rules.get(provider)
              : undefined,
          });
          expect(actual).toEqual(expected);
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
        fc.commands([setPolicyCmd, setRuleCmd, checkEvalCmd], {
          maxCommands: 20,
        }),
        (cmds) => {
          const model: ModelState = {
            policies: new Map(),
            rules: new Map(),
          };
          const real: RealState = {
            policies: {},
            evaluator: new ProviderAutomationPolicyEvaluator({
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
