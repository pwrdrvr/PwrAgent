import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import {
  ANTIGRAVITY_ALTERNATE_CREDENTIAL_ENV_VARS,
  ANTIGRAVITY_API_BILLING_ATTESTATION_POLICY_VERSION,
  confirmAntigravityApiBillingAttestation,
  createAntigravityApiBillingAttestation,
  isValidAntigravityApiBillingAttestation,
  type AntigravityApiBillingAttestation,
  type AntigravityBillingMode,
} from "@pwragent/shared/antigravity-billing";
import {
  evaluateProviderAutomationPolicy,
} from "@pwragent/owner-core/provider-automation-policy";
import {
  PROVIDER_AUTOMATION_POLICY_MODES,
  PROVIDER_INVOCATION_CALLER_ORIGINS,
  isOperatorCallerOrigin,
  type ProviderAutomationPolicyMode,
  type ProviderAutomationPolicyTable,
} from "@pwragent/shared/provider-automation-policy";
import type { AcpLaunchDescriptor } from "../acp/acp-launch-descriptor";
import {
  ANTIGRAVITY_AUTOMATION_RULE_IDS,
  createAntigravityAutomationPolicyRule,
} from "../acp/antigravity-automation-policy";
import {
  AntigravityBillingDetector,
  classifyAntigravityAcpMetadata,
  classifyAntigravityCliUsagePayload,
  detectAntigravityAlternateCredentialEnvVars,
  type AntigravityBillingCooldownFn,
} from "../acp/antigravity-billing-detector";
import {
  applyDesktopSettingsPatch,
  parseDesktopSettingsToml,
} from "../settings/desktop-config";
import { MemoryDesktopSecretStore } from "../settings/desktop-secret-store";
import { DesktopSettingsService } from "../settings/desktop-settings-service";

const TEST_LAUNCH: AcpLaunchDescriptor = {
  backendId: "acp:antigravity",
  registryId: "antigravity",
  distributionKind: "local",
  command: "/fake/bin/agy",
  args: ["acp"],
  env: {},
};

const VALID_ATTESTATION: AntigravityApiBillingAttestation = {
  acknowledgedAt: "2026-11-30T10:00:00.000Z",
  confirmedAt: "2026-11-30T10:30:00.000Z",
  policyVersion: ANTIGRAVITY_API_BILLING_ATTESTATION_POLICY_VERSION,
};

const UNRESTRICTED_TEST_COOLDOWN: AntigravityBillingCooldownFn = async (
  read,
  _root,
  _now,
  admit,
) => {
  if (admit && !admit()) return undefined;
  return await read(() => {});
};

function makeCliPayload(outcome: "api_billing" | "consumer_oauth" | "unknown"): unknown {
  if (outcome === "api_billing") {
    return {
      status: "SUCCESS",
      command: {
        name: "usage",
        data: {
          billing_mode: "vertex_ai",
          groups: [],
        },
      },
    };
  }
  if (outcome === "consumer_oauth") {
    return {
      status: "SUCCESS",
      command: {
        name: "usage",
        data: {
          groups: [
            {
              name: "Gemini Models",
              buckets: [
                {
                  id: "gemini-5h",
                  window: "5h",
                  remaining_fraction: 0.75,
                  reset_time: "2026-12-01T12:00:00.000Z",
                },
              ],
            },
          ],
        },
      },
    };
  }
  return {
    status: "SUCCESS",
    command: { name: "usage", data: { groups: [] } },
  };
}

describe("Antigravity billing detection and fail-closed automation policy (PWR-271)", () => {
  it("property: fail-closed default and attestation enforcement hold for every caller, mode, billing mode, and attestation state", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...PROVIDER_INVOCATION_CALLER_ORIGINS),
        fc.constantFrom<ProviderAutomationPolicyMode>(...PROVIDER_AUTOMATION_POLICY_MODES),
        fc.constantFrom<AntigravityBillingMode>("consumer_oauth", "api_billing", "unknown"),
        fc.boolean(),
        (callerOrigin, configuredMode, billingMode, hasValidAttestation) => {
          const policies: ProviderAutomationPolicyTable =
            configuredMode === "inherit_policy" && !hasValidAttestation
              ? {}
              : {
                  "acp:antigravity": {
                    provider: "acp:antigravity",
                    mode: configuredMode,
                    ...(hasValidAttestation ? { attestation: VALID_ATTESTATION } : {}),
                  },
                };

          const rule = createAntigravityAutomationPolicyRule({
            getBillingStatus: () => ({
              billingMode,
              source:
                billingMode === "consumer_oauth"
                  ? "sign_in"
                  : billingMode === "api_billing"
                    ? "cli_probe"
                    : "none",
            }),
          });

          const evaluation = evaluateProviderAutomationPolicy({
            provider: "acp:antigravity",
            callerOrigin,
            policies,
            conditionalRule: rule,
          });

          if (isOperatorCallerOrigin(callerOrigin)) {
            expect(evaluation.decision).toBe("allow");
            expect(evaluation.source).toBe("operator_caller");
            return;
          }

          if (configuredMode === "require_human_dispatch") {
            expect(evaluation.decision).toBe("require_human_dispatch");
            expect(evaluation.source).toBe("operator_override");
            return;
          }

          if (configuredMode === "allow") {
            if (hasValidAttestation || billingMode === "api_billing") {
              expect(evaluation.decision).toBe("allow");
              expect(evaluation.source).toBe("operator_override");
            } else {
              expect(evaluation.decision).toBe("require_human_dispatch");
              expect(evaluation.source).toBe("provider_rule");
              expect(evaluation.ruleId).toBe(
                ANTIGRAVITY_AUTOMATION_RULE_IDS.ATTESTATION_REQUIRED,
              );
            }
            return;
          }

          // configuredMode === "inherit_policy"
          if (billingMode === "api_billing") {
            expect(evaluation.decision).toBe("allow");
            expect(evaluation.source).toBe("provider_rule");
            expect(evaluation.ruleId).toBe(ANTIGRAVITY_AUTOMATION_RULE_IDS.API_BILLING);
          } else {
            expect(evaluation.decision).toBe("require_human_dispatch");
            expect(evaluation.source).toBe("provider_rule");
            expect(evaluation.ruleId).toBe(
              billingMode === "consumer_oauth"
                ? ANTIGRAVITY_AUTOMATION_RULE_IDS.CONSUMER_PLAN
                : ANTIGRAVITY_AUTOMATION_RULE_IDS.BILLING_UNKNOWN,
            );
          }
        },
      ),
    );
  });

  it("property: alternate credential env vars alone never prove API billing and never leak secret values", () => {
    fc.assert(
      fc.property(
        fc.subarray([...ANTIGRAVITY_ALTERNATE_CREDENTIAL_ENV_VARS], { minLength: 1 }),
        fc.string({ minLength: 4, maxLength: 32 }).filter((value) => value.trim().length > 0),
        (envVars, secretValue) => {
          const env: NodeJS.ProcessEnv = {};
          for (const key of envVars) {
            env[key] = `secret-${secretValue}`;
          }
          const detector = new AntigravityBillingDetector({
            readEnv: () => env,
          });

          const detectedNames = detectAntigravityAlternateCredentialEnvVars(env);
          expect(detectedNames).toEqual([...envVars].sort());

          const status = detector.getStatus({ env });
          expect(status.billingMode).toBe("unknown");
          expect(status.source).toBe("env_only_unconfirmed");
          expect(status.detectedEnvVars).toEqual([...envVars].sort());
          expect(status.detail ?? "").not.toContain(`secret-${secretValue}`);

          // Fail-closed rule must still block automated callers.
          const evaluation = evaluateProviderAutomationPolicy({
            provider: "acp:antigravity",
            callerOrigin: "agent",
            policies: {},
            conditionalRule: createAntigravityAutomationPolicyRule({
              getBillingStatus: () => detector.getStatus({ env }),
            }),
          });
          expect(evaluation.decision).toBe("require_human_dispatch");
        },
      ),
    );
  });

  it("model: session cache lifecycle, attestation timestamps, and auto-relock on OAuth sign-in stay consistent", async () => {
    type ModelState = {
      nowMs: number;
      cachedMode: AntigravityBillingMode | undefined;
      probeCalls: number;
      restrictionDisabled: boolean;
      attestation: AntigravityApiBillingAttestation | undefined;
    };

    type RealState = {
      nowMs: number;
      probeCalls: number;
      nextOutcome: "api_billing" | "consumer_oauth" | "unknown" | "error";
      detector: AntigravityBillingDetector;
      policies: ProviderAutomationPolicyTable;
    };

    const assertInvariants = (model: ModelState, real: RealState) => {
      const status = real.detector.getStatus({
        commandIdentity: TEST_LAUNCH.command,
        env: {},
      });
      const expectedBillingMode = model.cachedMode ?? "unknown";
      expect(status.billingMode).toBe(expectedBillingMode);
      expect(real.probeCalls).toBe(model.probeCalls);

      const antigravityEntry = real.policies["acp:antigravity"];
      if (model.restrictionDisabled) {
        expect(antigravityEntry?.mode).toBe("allow");
        expect(isValidAntigravityApiBillingAttestation(antigravityEntry?.attestation)).toBe(true);
        expect(antigravityEntry?.attestation).toEqual(model.attestation);
      } else {
        expect(antigravityEntry?.mode).not.toBe("allow");
      }

      const evaluation = evaluateProviderAutomationPolicy({
        provider: "acp:antigravity",
        callerOrigin: "subagent",
        policies: real.policies,
        conditionalRule: createAntigravityAutomationPolicyRule({
          getBillingStatus: () =>
            real.detector.getStatus({ commandIdentity: TEST_LAUNCH.command, env: {} }),
        }),
      });
      const expectedDecision =
        model.restrictionDisabled || expectedBillingMode === "api_billing"
          ? "allow"
          : "require_human_dispatch";
      expect(evaluation.decision).toBe(expectedDecision);
    };

    const commands = fc.commands(
      [
        fc
          .tuple(
            fc.constantFrom<"api_billing" | "consumer_oauth" | "unknown" | "error">(
              "api_billing",
              "consumer_oauth",
              "unknown",
              "error",
            ),
            fc.boolean(),
          )
          .map(([outcome, force]): fc.AsyncCommand<ModelState, RealState> => ({
            check: () => true,
            async run(model, real) {
              model.nowMs += 1_000;
              real.nowMs = model.nowMs;
              real.nextOutcome = outcome;
              const shouldProbe = force || model.cachedMode === undefined;
              await real.detector.refresh({
                launch: TEST_LAUNCH,
                env: {},
                force,
              });
              if (shouldProbe) {
                model.probeCalls += 1;
                model.cachedMode = outcome === "error" ? "unknown" : outcome;
              }
              assertInvariants(model, real);
            },
            toString: () => `refresh(${outcome}, force=${String(force)})`,
          })),
        fc.constant<fc.AsyncCommand<ModelState, RealState>>({
          check: () => true,
          async run(model, real) {
            model.nowMs += 1_000;
            real.nowMs = model.nowMs;
            real.detector.recordOAuthSignIn({
              commandIdentity: TEST_LAUNCH.command,
              env: {},
            });
            // Auto-relock clears override and attestation.
            const nextPolicies = { ...real.policies };
            delete nextPolicies["acp:antigravity"];
            real.policies = nextPolicies;

            model.cachedMode = "consumer_oauth";
            model.restrictionDisabled = false;
            model.attestation = undefined;
            assertInvariants(model, real);
          },
          toString: () => "recordOAuthSignIn()",
        }),
        fc.constant<fc.AsyncCommand<ModelState, RealState>>({
          check: () => true,
          async run(model, real) {
            model.nowMs += 1_000;
            real.nowMs = model.nowMs;
            real.detector.invalidate();
            model.cachedMode = undefined;
            assertInvariants(model, real);
          },
          toString: () => "invalidate()",
        }),
        fc.constant<fc.AsyncCommand<ModelState, RealState>>({
          check: () => true,
          async run(model, real) {
            model.nowMs += 5_000;
            real.nowMs = model.nowMs;
            const attestation = createAntigravityApiBillingAttestation(new Date(real.nowMs));
            real.policies = {
              ...real.policies,
              "acp:antigravity": {
                provider: "acp:antigravity",
                mode: "allow",
                attestation,
              },
            };
            model.restrictionDisabled = true;
            model.attestation = attestation;
            assertInvariants(model, real);
          },
          toString: () => "disableWithAttestation()",
        }),
        fc.constant<fc.AsyncCommand<ModelState, RealState>>({
          check: (model) => model.restrictionDisabled && model.attestation !== undefined,
          async run(model, real) {
            model.nowMs += 60_000;
            real.nowMs = model.nowMs;
            const existing = real.policies["acp:antigravity"]?.attestation;
            expect(existing).toBeDefined();
            const updated = confirmAntigravityApiBillingAttestation(
              existing!,
              new Date(real.nowMs),
            );
            expect(updated.acknowledgedAt).toBe(existing!.acknowledgedAt);
            expect(Date.parse(updated.confirmedAt)).toBeGreaterThanOrEqual(
              Date.parse(existing!.confirmedAt),
            );
            real.policies = {
              ...real.policies,
              "acp:antigravity": {
                provider: "acp:antigravity",
                mode: "allow",
                attestation: updated,
              },
            };
            model.attestation = updated;
            assertInvariants(model, real);
          },
          toString: () => "confirmStillAccurate()",
        }),
        fc.constant<fc.AsyncCommand<ModelState, RealState>>({
          check: () => true,
          async run(model, real) {
            model.nowMs += 1_000;
            real.nowMs = model.nowMs;
            const nextPolicies = { ...real.policies };
            delete nextPolicies["acp:antigravity"];
            real.policies = nextPolicies;
            model.restrictionDisabled = false;
            model.attestation = undefined;
            assertInvariants(model, real);
          },
          toString: () => "reEnableRestriction()",
        }),
      ],
      { maxCommands: 20, size: "max" },
    );

    await fc.assert(
      fc.asyncProperty(commands, async (sequence) => {
        const real: RealState = {
          nowMs: Date.UTC(2026, 10, 30, 12, 0, 0),
          probeCalls: 0,
          nextOutcome: "unknown",
          policies: {},
          detector: null as unknown as AntigravityBillingDetector,
        };
        real.detector = new AntigravityBillingDetector({
          now: () => real.nowMs,
          readEnv: () => ({}),
          runWithCooldown: UNRESTRICTED_TEST_COOLDOWN,
          probeCli: async () => {
            real.probeCalls += 1;
            if (real.nextOutcome === "error") {
              throw new Error("cli unavailable");
            }
            return makeCliPayload(real.nextOutcome);
          },
        });
        const model: ModelState = {
          nowMs: real.nowMs,
          cachedMode: undefined,
          probeCalls: 0,
          restrictionDisabled: false,
          attestation: undefined,
        };
        await fc.asyncModelRun(() => ({ model, real }), sequence);
      }),
    );
  });

  it("discards a stale in-flight API-billing CLI probe when Google OAuth sign-in completes mid-probe", async () => {
    const pendingProbe = Promise.withResolvers<unknown>();
    const detector = new AntigravityBillingDetector({
      readEnv: () => ({}),
      runWithCooldown: UNRESTRICTED_TEST_COOLDOWN,
      probeCli: () => pendingProbe.promise,
    });

    const refreshPromise = detector.refresh({
      launch: TEST_LAUNCH,
      env: {},
      force: true,
    });

    // OAuth sign-in completes before the older CLI probe returns.
    detector.recordOAuthSignIn({ commandIdentity: TEST_LAUNCH.command, env: {} });
    expect(detector.getStatus({ commandIdentity: TEST_LAUNCH.command, env: {} }).billingMode).toBe(
      "consumer_oauth",
    );

    pendingProbe.resolve(makeCliPayload("api_billing"));
    const settled = await refreshPromise;
    expect(settled.billingMode).toBe("consumer_oauth");
    expect(detector.getStatus({ commandIdentity: TEST_LAUNCH.command, env: {} }).billingMode).toBe(
      "consumer_oauth",
    );
  });

  it("model: single-flight refreshes, sign-ins, passive observations, and invalidations preserve monotonic revision order and sign-in authority", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.constantFrom(
            "start_api_probe",
            "start_consumer_probe",
            "resolve_oldest",
            "resolve_newest",
            "observe_stale_usage",
            "observe_current_usage",
            "observe_current_api_usage",
            "oauth_sign_in",
            "invalidate",
          ),
          { minLength: 4, maxLength: 20, size: "max" },
        ),
        async (ops) => {
          const pending: Array<{
            sessionRevision: number;
            generation: number;
            outcome: "api" | "consumer";
            resolver: PromiseWithResolvers<unknown>;
          }> = [];
          let nextGen = 0;
          let latestAcceptedGen = 0;
          let expectedMode: AntigravityBillingMode = "unknown";
          let hasSignInAuthority = false;
          let nextOutcome: "api" | "consumer" = "api";
          let initialRevision = 0;

          const detector = new AntigravityBillingDetector({
            readEnv: () => ({}),
            runWithCooldown: UNRESTRICTED_TEST_COOLDOWN,
            probeCli: () => {
              const resolver = Promise.withResolvers<unknown>();
              const gen = ++nextGen;
              pending.push({
                sessionRevision: detector.getSessionRevision(),
                generation: gen,
                outcome: nextOutcome,
                resolver,
              });
              return resolver.promise;
            },
          });
          initialRevision = detector.getSessionRevision();

          const rule = createAntigravityAutomationPolicyRule({
            getBillingStatus: () => detector.getStatus({ commandIdentity: TEST_LAUNCH.command }),
          });

          for (const op of ops) {
            if (op === "start_api_probe" || op === "start_consumer_probe") {
              nextOutcome = op === "start_api_probe" ? "api" : "consumer";
              void detector.refresh({ launch: TEST_LAUNCH, env: {}, force: true });
            } else if (op === "resolve_oldest" || op === "resolve_newest") {
              if (pending.length === 0) continue;
              const item = op === "resolve_oldest" ? pending.shift()! : pending.pop()!;
              item.resolver.resolve(makeCliPayload(item.outcome === "api" ? "api_billing" : "consumer_oauth"));
              await Promise.resolve();
              await Promise.resolve();
              await Promise.resolve();
              if (
                item.sessionRevision === detector.getSessionRevision()
                && item.generation > latestAcceptedGen
              ) {
                latestAcceptedGen = item.generation;
                expectedMode = item.outcome === "api" ? "api_billing" : "consumer_oauth";
                hasSignInAuthority = false;
              }
            } else if (op === "observe_stale_usage") {
              // Stale usage payload captured at an earlier session revision must be ignored after any revision bump.
              const rev = initialRevision;
              detector.observeUsagePayload(makeCliPayload("api_billing"), {
                commandIdentity: TEST_LAUNCH.command,
                env: {},
                expectedSessionRevision: rev,
              });
              if (rev === detector.getSessionRevision() && !hasSignInAuthority) {
                expectedMode = "api_billing";
              }
            } else if (op === "observe_current_usage") {
              detector.observeUsagePayload(makeCliPayload("consumer_oauth"), {
                commandIdentity: TEST_LAUNCH.command,
                env: {},
                expectedSessionRevision: detector.getSessionRevision(),
              });
              expectedMode = "consumer_oauth";
            } else if (op === "observe_current_api_usage") {
              detector.observeUsagePayload(makeCliPayload("api_billing"), {
                commandIdentity: TEST_LAUNCH.command,
                env: {},
                expectedSessionRevision: detector.getSessionRevision(),
              });
              if (!hasSignInAuthority) {
                expectedMode = "api_billing";
              }
            } else if (op === "oauth_sign_in") {
              latestAcceptedGen = ++nextGen;
              expectedMode = "consumer_oauth";
              hasSignInAuthority = true;
              detector.recordOAuthSignIn({ commandIdentity: TEST_LAUNCH.command, env: {} });
            } else if (op === "invalidate") {
              latestAcceptedGen = ++nextGen;
              expectedMode = "unknown";
              hasSignInAuthority = false;
              detector.invalidate();
            }

            // Default getStatus() (used by policy hook and snapshot) must match model.
            const status = detector.getStatus({ commandIdentity: TEST_LAUNCH.command });
            expect(status.billingMode).toBe(expectedMode);
            if (hasSignInAuthority) {
              expect(status.source).toBe("sign_in");
            }
            const decision = evaluateProviderAutomationPolicy({
              provider: "acp:antigravity",
              callerOrigin: "agent",
              policies: {},
              conditionalRule: rule,
            }).decision;
            expect(decision).toBe(
              expectedMode === "api_billing" ? "allow" : "require_human_dispatch",
            );
          }

          while (pending.length > 0) {
            const item = pending.shift()!;
            item.resolver.resolve(makeCliPayload("unknown"));
            await Promise.resolve();
            await Promise.resolve();
          }
        },
      ),
      { numRuns: Number(process.env.MBT_RUNS ?? 25) },
    );
  });

  it("enforces the mandatory 15-minute root cooldown and single-flight lock on agy --print /usage", async () => {
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "pwr-271-cooldown-root-"));
    try {
      let nowMs = Date.UTC(2026, 10, 30, 12, 0, 0);
      let probeCalls = 0;
      const firstProbeStarted = Promise.withResolvers<void>();
      const firstProbe = Promise.withResolvers<unknown>();
      const detectorA = new AntigravityBillingDetector({
        now: () => nowMs,
        readEnv: () => ({}),
        usageCooldownRoot: rootDir,
        probeCli: async (_launch, _signal, options) => {
          probeCalls += 1;
          options?.onStarted?.();
          if (probeCalls === 1) {
            firstProbeStarted.resolve();
            return await firstProbe.promise;
          }
          return makeCliPayload("consumer_oauth");
        },
      });
      const detectorB = new AntigravityBillingDetector({
        now: () => nowMs,
        readEnv: () => ({}),
        usageCooldownRoot: rootDir,
        probeCli: async (_launch, _signal, options) => {
          probeCalls += 1;
          options?.onStarted?.();
          return makeCliPayload("consumer_oauth");
        },
      });

      // Cancelled before launch does not consume cooldown.
      const aborted = new AbortController();
      aborted.abort();
      const cancelledStatus = await detectorA.refresh({
        launch: TEST_LAUNCH,
        env: {},
        signal: aborted.signal,
        force: true,
      });
      expect(cancelledStatus.billingMode).toBe("unknown");
      expect(probeCalls).toBe(0);

      // Denied owner admission does not launch CLI or consume cooldown.
      const deniedOwnerStatus = await detectorA.refresh({
        launch: TEST_LAUNCH,
        env: {},
        force: true,
        assertOwnerAdmission: () => {
          throw new Error("another PwrAgent runtime owns this profile");
        },
      });
      expect(deniedOwnerStatus.billingMode).toBe("unknown");
      expect(probeCalls).toBe(0);

      // Concurrent force refreshes in-process join single-flight; cross-profile instance is blocked by exclusive root lock.
      const p1 = detectorA.refresh({ launch: TEST_LAUNCH, env: {}, force: true });
      const p2 = detectorA.refresh({ launch: TEST_LAUNCH, env: {}, force: true });
      await firstProbeStarted.promise;
      const crossProfileWhileLocked = await detectorB.refresh({
        launch: TEST_LAUNCH,
        env: {},
        force: true,
      });
      expect(crossProfileWhileLocked.billingMode).toBe("unknown");
      expect(probeCalls).toBe(1);

      firstProbe.resolve(makeCliPayload("api_billing"));
      const [r1, r2] = await Promise.all([p1, p2]);
      expect(r1.billingMode).toBe("api_billing");
      expect(r2.billingMode).toBe("api_billing");
      const firstDetectedAt = r1.detectedAt;
      expect(firstDetectedAt).toBe(nowMs);

      // Subsequent forced click within 15 minutes does not spawn CLI and preserves cached reading + observation time.
      nowMs += 5 * 60_000;
      const duringCooldown = await detectorA.refresh({ launch: TEST_LAUNCH, env: {}, force: true });
      expect(probeCalls).toBe(1);
      expect(duringCooldown.billingMode).toBe("api_billing");
      expect(duringCooldown.detectedAt).toBe(firstDetectedAt);

      // Restart / separate profile within 15 minutes is still rate-limited and fails closed.
      const restartedDuringCooldown = await detectorB.refresh({
        launch: TEST_LAUNCH,
        env: {},
        force: true,
      });
      expect(probeCalls).toBe(1);
      expect(restartedDuringCooldown.billingMode).toBe("unknown");

      // After 15 minutes elapse, a forced refresh is admitted again.
      nowMs += 10 * 60_000 + 1;
      const afterCooldown = await detectorA.refresh({ launch: TEST_LAUNCH, env: {}, force: true });
      expect(probeCalls).toBe(2);
      expect(afterCooldown.billingMode).toBe("consumer_oauth");

      // Failed CLI attempts also start a 15-minute cooldown surviving restarts.
      nowMs += 15 * 60_000 + 1;
      let failingCalls = 0;
      const failingDetector = new AntigravityBillingDetector({
        now: () => nowMs,
        readEnv: () => ({}),
        usageCooldownRoot: rootDir,
        probeCli: async (_launch, _signal, options) => {
          failingCalls += 1;
          options?.onStarted?.();
          return undefined;
        },
      });
      const failedResult = await failingDetector.refresh({
        launch: TEST_LAUNCH,
        env: {},
        force: true,
      });
      expect(failedResult.billingMode).toBe("unknown");
      expect(failingCalls).toBe(1);

      const postFailureRestart = new AntigravityBillingDetector({
        now: () => nowMs + 60_000,
        readEnv: () => ({}),
        usageCooldownRoot: rootDir,
        probeCli: async (_launch, _signal, options) => {
          failingCalls += 1;
          options?.onStarted?.();
          return makeCliPayload("api_billing");
        },
      });
      const blockedAfterFailure = await postFailureRestart.refresh({
        launch: TEST_LAUNCH,
        env: {},
        force: true,
      });
      expect(blockedAfterFailure.billingMode).toBe("unknown");
      expect(failingCalls).toBe(1);
    } finally {
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it("pinned regressions: forced refresh ignores stale ACP capabilities, forwards shell env to probeCli, preserves sign-in authority across passive consumer observations, O(1) env lookups, and broadcast deduplication", async () => {
    // 1. Forced refresh ignores stale cached ACP capabilities and forwards resolved login-shell env to probeCli.
    let seenLaunchEnv: Record<string, string> | undefined;
    let forcedProbeCalls = 0;
    const staleApiCapabilities = {
      schemaVersion: 1 as const,
      status: "discovered" as const,
      source: "initialize" as const,
      authMethods: [
        {
          id: "vertex-api-key",
          name: "Vertex AI API Key",
          description: "Pay-as-you-go API billing",
        },
      ],
    };
    const forcedDetector = new AntigravityBillingDetector({
      readEnv: () => ({}),
      runWithCooldown: UNRESTRICTED_TEST_COOLDOWN,
      probeCli: async (launch) => {
        forcedProbeCalls += 1;
        seenLaunchEnv = launch.env;
        return makeCliPayload("consumer_oauth");
      },
    });
    forcedDetector.recordOAuthSignIn({ commandIdentity: TEST_LAUNCH.command, env: {} });
    const forcedResult = await forcedDetector.refresh({
      launch: { ...TEST_LAUNCH, env: { LAUNCH_ONLY: "yes" } },
      capabilities: staleApiCapabilities,
      env: { GEMINI_API_KEY: "shell-api-key", LOGIN_SHELL_PATH: "/custom/bin" },
      commandIdentity: TEST_LAUNCH.command,
      force: true,
    });
    expect(forcedProbeCalls).toBe(1);
    expect(forcedResult.billingMode).toBe("consumer_oauth");
    expect(forcedResult.source).toBe("cli_probe");
    expect(seenLaunchEnv).toMatchObject({
      GEMINI_API_KEY: "shell-api-key",
      LOGIN_SHELL_PATH: "/custom/bin",
      LAUNCH_ONLY: "yes",
    });

    // 2. Login-shell env refresh stays visible to GUI-env default getStatus(), and OAuth sign-in authority survives passive consumer_oauth observations.
    const guiEnv: NodeJS.ProcessEnv = {};
    const terminalEnv: NodeJS.ProcessEnv = { GEMINI_API_KEY: "shell-key" };
    const envMismatch = new AntigravityBillingDetector({
      readEnv: () => guiEnv,
      runWithCooldown: UNRESTRICTED_TEST_COOLDOWN,
      probeCli: async () => makeCliPayload("api_billing"),
    });
    await envMismatch.refresh({
      launch: TEST_LAUNCH,
      env: terminalEnv,
      commandIdentity: TEST_LAUNCH.command,
      force: true,
    });
    expect(envMismatch.getStatus().billingMode).toBe("api_billing");
    envMismatch.recordOAuthSignIn({ commandIdentity: TEST_LAUNCH.command, env: guiEnv });
    expect(envMismatch.getStatus({ env: terminalEnv }).billingMode).toBe("consumer_oauth");

    // Passive consumer_oauth observations must NOT erase "sign_in" authority.
    let signInNotifications = 0;
    envMismatch.subscribe(() => {
      signInNotifications += 1;
    });
    const signedInRev = envMismatch.getSessionRevision();
    envMismatch.observeUsagePayload(makeCliPayload("consumer_oauth"), {
      commandIdentity: TEST_LAUNCH.command,
      env: guiEnv,
      expectedSessionRevision: signedInRev,
    });
    envMismatch.observeAcpCapabilities(
      {
        schemaVersion: 1,
        status: "discovered",
        source: "initialize",
        authMethods: [{ id: "google-oauth", name: "Sign in with Google", description: "Consumer OAuth" }],
      },
      {
        commandIdentity: TEST_LAUNCH.command,
        env: guiEnv,
        expectedSessionRevision: signedInRev,
      },
    );
    expect(envMismatch.getStatus({ env: terminalEnv }).source).toBe("sign_in");
    expect(envMismatch.getStatus({ env: terminalEnv }).billingMode).toBe("consumer_oauth");
    // A subsequent passive api_billing observation is still blocked by preserved sign_in authority.
    envMismatch.observeUsagePayload(makeCliPayload("api_billing"), {
      commandIdentity: TEST_LAUNCH.command,
      env: terminalEnv,
      expectedSessionRevision: signedInRev,
    });
    expect(envMismatch.getStatus({ env: terminalEnv }).billingMode).toBe("consumer_oauth");
    expect(envMismatch.getStatus({ env: terminalEnv }).source).toBe("sign_in");
    expect(signInNotifications).toBe(0);

    // Symlinked / aliased Antigravity command paths (e.g. Homebrew `/opt/homebrew/bin/agy` vs Cellar realpath)
    // must still hit the cached Google OAuth sign-in entry instead of falling back to unknown/acp_metadata.
    const symlinkSignIn = new AntigravityBillingDetector({
      readEnv: () => ({}),
      runWithCooldown: UNRESTRICTED_TEST_COOLDOWN,
    });
    symlinkSignIn.recordOAuthSignIn({
      commandIdentity: "/opt/homebrew/Cellar/antigravity/1.5.14/bin/agy",
      env: {},
    });
    const symlinkStatus = symlinkSignIn.getStatus({
      commandIdentity: "/opt/homebrew/bin/agy",
      capabilities: {
        schemaVersion: 1,
        status: "discovered",
        source: "initialize",
        agentCapabilities: { raw: { billing_mode: "vertex_ai" } },
      },
      canRefresh: true,
    });
    expect(symlinkStatus.billingMode).toBe("consumer_oauth");
    expect(symlinkStatus.source).toBe("sign_in");
    symlinkSignIn.invalidate();
    expect(
      symlinkSignIn.getStatus({ commandIdentity: "/opt/homebrew/bin/agy" }).billingMode,
    ).toBe("unknown");

    // 3. Repeated identical passive observations on a fresh detector emit exactly once (no listener broadcast storm).
    const passiveDetector = new AntigravityBillingDetector({
      readEnv: () => ({}),
      runWithCooldown: UNRESTRICTED_TEST_COOLDOWN,
    });
    let notifications = 0;
    passiveDetector.subscribe(() => {
      notifications += 1;
    });
    const rev = passiveDetector.getSessionRevision();
    for (let i = 0; i < 20; i += 1) {
      passiveDetector.observeUsagePayload(makeCliPayload("consumer_oauth"), {
        commandIdentity: TEST_LAUNCH.command,
        env: {},
        expectedSessionRevision: rev,
      });
    }
    expect(notifications).toBe(1);

    // 4. Scaling: env inspection is O(1) with respect to total process.env size (5 fixed lookups, 0 ownKeys enumerations).
    const measureEnvScan = (extraVars: number) => {
      const target: Record<string, string> = {};
      for (let i = 0; i < extraVars; i += 1) {
        target[`UNRELATED_ENV_${i}`] = "1";
      }
      target.GEMINI_API_KEY = "configured";
      let ownKeysCalls = 0;
      let getCalls = 0;
      const proxy = new Proxy(target, {
        ownKeys(t) {
          ownKeysCalls += 1;
          return Reflect.ownKeys(t);
        },
        get(t, prop, receiver) {
          getCalls += 1;
          return Reflect.get(t, prop, receiver);
        },
      });
      expect(
        detectAntigravityAlternateCredentialEnvVars(proxy, { caseSensitive: true }),
      ).toEqual(["GEMINI_API_KEY"]);
      return { ownKeysCalls, getCalls };
    };
    const small = measureEnvScan(50);
    const large = measureEnvScan(500);
    expect(large.getCalls).toBe(small.getCalls);
    expect(large.ownKeysCalls).toBe(0);
    // Windows plain-object fallback still matches mixed-case env variable names.
    expect(
      detectAntigravityAlternateCredentialEnvVars(
        { gemini_api_key: "configured" },
        { caseSensitive: false },
      ),
    ).toEqual(["GEMINI_API_KEY"]);
  });

  it("classifies ACP metadata and CLI payloads conservatively (consumer signals win over API labels)", () => {
    expect(
      classifyAntigravityAcpMetadata({
        schemaVersion: 1,
        status: "discovered",
        source: "initialize",
        agentCapabilities: { raw: { billing_mode: "vertex_ai" } },
      }),
    ).toMatchObject({ billingMode: "api_billing" });

    expect(
      classifyAntigravityAcpMetadata({
        schemaVersion: 1,
        status: "discovered",
        source: "initialize",
        // Advertised authMethods without an active flag must stay unknown.
        authMethods: [{ id: "api-key", name: "Gemini API Key" }],
      }),
    ).toBeUndefined();

    // Consumer quota buckets win even if an API-like string is also present.
    expect(
      classifyAntigravityCliUsagePayload({
        status: "SUCCESS",
        command: {
          name: "usage",
          data: {
            billing_mode: "vertex_ai",
            groups: [
              {
                name: "Gemini Models",
                buckets: [{ id: "gemini-5h", window: "5h", remaining_fraction: 0.9 }],
              },
            ],
          },
        },
      }),
    ).toMatchObject({ billingMode: "consumer_oauth" });

    // Sibling/parent consumer_oauth signals must beat an api_billing label in an earlier sub-record.
    expect(
      classifyAntigravityAcpMetadata({
        schemaVersion: 1,
        status: "discovered",
        source: "initialize",
        agentCapabilities: {
          raw: {
            _meta: { billing_mode: "vertex_ai" },
            plan: "google_one_ai_pro",
          },
        },
      }),
    ).toMatchObject({ billingMode: "consumer_oauth" });

    expect(
      classifyAntigravityAcpMetadata({
        schemaVersion: 1,
        status: "discovered",
        source: "initialize",
        agentCapabilities: {
          raw: {
            _meta: { billing_mode: "api_key" },
            authMethods: [
              { id: "google-oauth", name: "Google OAuth", active: true },
            ],
          },
        },
      }),
    ).toMatchObject({ billingMode: "consumer_oauth" });

    expect(
      classifyAntigravityCliUsagePayload({
        status: "SUCCESS",
        plan: "consumer_subscription",
        command: {
          name: "usage",
          data: {
            billing_mode: "vertex_ai",
          },
        },
      }),
    ).toMatchObject({ billingMode: "consumer_oauth" });
  });
});

describe("Antigravity attestation config persistence, validation, and auto-relock (PWR-271)", () => {
  it("refuses to disable Antigravity automation restriction without a valid attestation and round-trips valid attestation + re-confirm", () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pwr-271-config-"));
    const configPath = path.join(tempDir, "config.toml");
    try {
      const initialToml = [
        "# Keep operator comments intact",
        "[acp_agents.antigravity]",
        'cli_path = "/custom/agy"',
        "enabled = true",
        "",
      ].join("\n");
      fs.writeFileSync(configPath, initialToml, "utf8");

      // 1. Refuses disabling via `[acp_agents.antigravity]` without attestation.
      expect(() =>
        applyDesktopSettingsPatch(configPath, {
          acpAgents: {
            antigravity: { automationRestrictionDisabled: true },
          },
        }),
      ).toThrow(/Confirm API-rate billing/i);
      expect(fs.readFileSync(configPath, "utf8")).toBe(initialToml);

      // 2. Refuses disabling via `models.providerAutomationPolicies` without attestation.
      expect(() =>
        applyDesktopSettingsPatch(configPath, {
          models: {
            providerAutomationPolicies: {
              "acp:antigravity": {
                provider: "acp:antigravity",
                mode: "allow",
              },
            },
          },
        }),
      ).toThrow(/Confirm API-rate billing/i);
      expect(fs.readFileSync(configPath, "utf8")).toBe(initialToml);

      // 3. Refuses malformed attestation timestamps (confirmedAt < acknowledgedAt or invalid version).
      expect(() =>
        applyDesktopSettingsPatch(configPath, {
          acpAgents: {
            antigravity: {
              automationRestrictionDisabled: true,
              apiBillingAttestation: {
                acknowledgedAt: "2026-11-30T12:00:00.000Z",
                confirmedAt: "2026-11-30T11:00:00.000Z",
                policyVersion: 1,
              },
            },
          },
        }),
      ).toThrow(/Confirm API-rate billing/i);

      // 4. Accepts valid attestation, writes both sections, and preserves comments & sibling keys.
      applyDesktopSettingsPatch(configPath, {
        acpAgents: {
          antigravity: {
            automationRestrictionDisabled: true,
            apiBillingAttestation: VALID_ATTESTATION,
          },
        },
      });
      const savedToml = fs.readFileSync(configPath, "utf8");
      expect(savedToml).toContain("# Keep operator comments intact");
      expect(savedToml).toContain('cli_path = "/custom/agy"');
      expect(savedToml).toContain("automation_restriction_disabled = true");
      expect(savedToml).toContain("[acp_agents.antigravity.api_billing_attestation]");
      expect(savedToml).toContain(`acknowledged_at = "${VALID_ATTESTATION.acknowledgedAt}"`);
      expect(savedToml).toContain(`confirmed_at = "${VALID_ATTESTATION.confirmedAt}"`);
      expect(savedToml).toContain("policy_version = 1");

      const parsed = parseDesktopSettingsToml(savedToml, configPath);
      expect(parsed.acpAgents?.antigravity).toEqual({
        cliPath: "/custom/agy",
        enabled: true,
        automationRestrictionDisabled: true,
        apiBillingAttestation: VALID_ATTESTATION,
      });
      expect(parsed.models?.providerAutomationPolicies?.["acp:antigravity"]).toEqual({
        provider: "acp:antigravity",
        mode: "allow",
        attestation: VALID_ATTESTATION,
      });

      // 5. Re-confirmation updates confirmedAt while preserving acknowledgedAt.
      const reconfirmed = confirmAntigravityApiBillingAttestation(
        VALID_ATTESTATION,
        new Date("2026-12-05T15:00:00.000Z"),
      );
      applyDesktopSettingsPatch(configPath, {
        acpAgents: {
          antigravity: {
            apiBillingAttestation: reconfirmed,
          },
        },
      });
      const reparsed = parseDesktopSettingsToml(
        fs.readFileSync(configPath, "utf8"),
        configPath,
      );
      expect(reparsed.acpAgents?.antigravity?.apiBillingAttestation).toEqual({
        acknowledgedAt: VALID_ATTESTATION.acknowledgedAt,
        confirmedAt: "2026-12-05T15:00:00.000Z",
        policyVersion: 1,
      });
      expect(
        reparsed.models?.providerAutomationPolicies?.["acp:antigravity"]?.attestation,
      ).toEqual(reparsed.acpAgents?.antigravity?.apiBillingAttestation);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("reads fallback shapes and skips malformed attestation tables without losing sibling keys", () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pwr-271-fallback-"));
    const configPath = path.join(tempDir, "config.toml");
    try {
      // Only `[acp_agents.antigravity]` present (projects into providerAutomationPolicies).
      const sectionOnlyToml = [
        "[acp_agents.antigravity]",
        'cli_path = "/opt/agy"',
        "automation_restriction_disabled = true",
        "[acp_agents.antigravity.api_billing_attestation]",
        `acknowledged_at = "${VALID_ATTESTATION.acknowledgedAt}"`,
        `confirmed_at = "${VALID_ATTESTATION.confirmedAt}"`,
        "policy_version = 1",
        "",
      ].join("\n");
      const parsedSectionOnly = parseDesktopSettingsToml(sectionOnlyToml, configPath);
      expect(parsedSectionOnly.models?.providerAutomationPolicies?.["acp:antigravity"]).toEqual({
        provider: "acp:antigravity",
        mode: "allow",
        attestation: VALID_ATTESTATION,
      });

      // Malformed `[acp_agents.antigravity.api_billing_attestation]` falls back to policy table row.
      const malformedWithFallback = [
        "[acp_agents.antigravity]",
        'cli_path = "/opt/agy"',
        "[acp_agents.antigravity.api_billing_attestation]",
        'acknowledged_at = "not-a-date"',
        "policy_version = 0",
        "[[models.provider_automation_policies]]",
        'provider = "acp:antigravity"',
        'mode = "allow"',
        `attestation_acknowledged_at = "${VALID_ATTESTATION.acknowledgedAt}"`,
        `attestation_confirmed_at = "${VALID_ATTESTATION.confirmedAt}"`,
        "attestation_policy_version = 1",
        "",
      ].join("\n");
      const parsedFallback = parseDesktopSettingsToml(malformedWithFallback, configPath);
      expect(parsedFallback.acpAgents?.antigravity?.cliPath).toBe("/opt/agy");
      expect(parsedFallback.acpAgents?.antigravity?.automationRestrictionDisabled).toBe(true);
      expect(parsedFallback.acpAgents?.antigravity?.apiBillingAttestation).toEqual(
        VALID_ATTESTATION,
      );
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("automatically re-locks Antigravity automation restriction on Google OAuth sign-in via DesktopSettingsService", async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pwr-271-relock-"));
    const configPath = path.join(tempDir, "config.toml");
    try {
      const detector = new AntigravityBillingDetector({
        readEnv: () => ({}),
        runWithCooldown: UNRESTRICTED_TEST_COOLDOWN,
        probeCli: vi.fn(async () => makeCliPayload("api_billing")),
      });
      await detector.refresh({ launch: TEST_LAUNCH, env: {}, force: true });
      expect(detector.getStatus({ commandIdentity: TEST_LAUNCH.command, env: {} }).billingMode).toBe(
        "api_billing",
      );

      const service = new DesktopSettingsService({
        configPath,
        env: {},
        secretStore: new MemoryDesktopSecretStore(),
        readAntigravityBillingStatus: () =>
          detector.getStatus({ commandIdentity: TEST_LAUNCH.command, env: {}, canRefresh: true }),
      });

      await service.writeConfigPatchTargeted({
        acpAgents: {
          antigravity: {
            automationRestrictionDisabled: true,
            apiBillingAttestation: VALID_ATTESTATION,
          },
        },
      });
      expect(service.resolveAntigravityApiBillingAttestation()).toEqual(VALID_ATTESTATION);

      // Simulate Google OAuth sign-in completion.
      detector.recordOAuthSignIn({ commandIdentity: TEST_LAUNCH.command, env: {} });
      const relocked = await service.reLockAntigravityAutomationRestriction();
      expect(relocked).toBe(true);
      expect(service.resolveAntigravityApiBillingAttestation()).toBeUndefined();
      expect(service.resolveProviderAutomationPolicies()["acp:antigravity"]).toBeUndefined();

      const snapshot = await service.readSettingsProjection();
      expect(snapshot.acpAgents.antigravity.automationRestrictionDisabled).toBe(false);
      expect(snapshot.acpAgents.antigravity.apiBillingAttestation).toBeUndefined();
      expect(snapshot.acpAgents.antigravity.billingStatus?.billingMode).toBe("consumer_oauth");

      // Idempotent second call makes no unnecessary write.
      await expect(service.reLockAntigravityAutomationRestriction()).resolves.toBe(false);

      // Cross-window write on disk (before configStore watcher catches up) is still caught and re-locked.
      applyDesktopSettingsPatch(configPath, {
        acpAgents: {
          antigravity: {
            automationRestrictionDisabled: true,
            apiBillingAttestation: VALID_ATTESTATION,
          },
        },
      });
      await expect(service.reLockAntigravityAutomationRestriction()).resolves.toBe(true);
      const afterDiskRelock = parseDesktopSettingsToml(
        fs.readFileSync(configPath, "utf8"),
        configPath,
      );
      expect(afterDiskRelock.acpAgents?.antigravity?.automationRestrictionDisabled).toBe(false);
      expect(afterDiskRelock.acpAgents?.antigravity?.apiBillingAttestation).toBeUndefined();
      expect(afterDiskRelock.models?.providerAutomationPolicies?.["acp:antigravity"]).toBeUndefined();
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("pinned config regressions: re-enabling clears stale attestation on disk, malformed policy attestation cannot shadow canonical attestation, and explicit false fails closed", () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pwr-271-config-regressions-"));
    const configPath = path.join(tempDir, "config.toml");
    try {
      // 1. Disabling, then re-enabling with bare `automationRestrictionDisabled: false` clears attestation so a bare `true` is refused.
      applyDesktopSettingsPatch(configPath, {
        acpAgents: {
          antigravity: {
            automationRestrictionDisabled: true,
            apiBillingAttestation: VALID_ATTESTATION,
          },
        },
      });
      applyDesktopSettingsPatch(configPath, {
        acpAgents: {
          antigravity: {
            automationRestrictionDisabled: false,
          },
        },
      });
      expect(() =>
        applyDesktopSettingsPatch(configPath, {
          acpAgents: {
            antigravity: {
              automationRestrictionDisabled: true,
            },
          },
        }),
      ).toThrow(/Confirm API-rate billing/i);

      // 2. Canonical `[acp_agents.antigravity.api_billing_attestation]` wins over malformed policy-table attestation fields.
      const withMalformedPolicyAttestation = [
        "[acp_agents.antigravity]",
        "automation_restriction_disabled = true",
        "[acp_agents.antigravity.api_billing_attestation]",
        `acknowledged_at = "${VALID_ATTESTATION.acknowledgedAt}"`,
        `confirmed_at = "${VALID_ATTESTATION.confirmedAt}"`,
        "policy_version = 1",
        "[[models.provider_automation_policies]]",
        'provider = "acp:antigravity"',
        'mode = "allow"',
        'attestation_acknowledged_at = "not-a-date"',
        'attestation_confirmed_at = "not-a-date"',
        "attestation_policy_version = 1",
        "",
      ].join("\n");
      const parsedValid = parseDesktopSettingsToml(withMalformedPolicyAttestation, configPath);
      expect(
        parsedValid.models?.providerAutomationPolicies?.["acp:antigravity"]?.attestation,
      ).toEqual(VALID_ATTESTATION);

      // 3. Explicit `automation_restriction_disabled = false` fails closed over a stale `mode = "allow"` row.
      const conflictingFalse = [
        "[acp_agents.antigravity]",
        "automation_restriction_disabled = false",
        "[[models.provider_automation_policies]]",
        'provider = "acp:antigravity"',
        'mode = "allow"',
        `attestation_acknowledged_at = "${VALID_ATTESTATION.acknowledgedAt}"`,
        `attestation_confirmed_at = "${VALID_ATTESTATION.confirmedAt}"`,
        "attestation_policy_version = 1",
        "",
      ].join("\n");
      const parsedConflict = parseDesktopSettingsToml(conflictingFalse, configPath);
      expect(parsedConflict.models?.providerAutomationPolicies?.["acp:antigravity"]).toBeUndefined();
      expect(parsedConflict.acpAgents?.antigravity?.apiBillingAttestation).toBeUndefined();

      // 4. Switching Automated invocations mode away from "allow" strips stale attestation on disk and forces re-attestation.
      applyDesktopSettingsPatch(configPath, {
        models: {
          providerAutomationPolicies: {
            "acp:antigravity": {
              provider: "acp:antigravity",
              mode: "allow",
              attestation: VALID_ATTESTATION,
            },
          },
        },
      });
      // Even if a caller passes the old attestation on a non-allow row, main-process config write must strip it.
      applyDesktopSettingsPatch(configPath, {
        models: {
          providerAutomationPolicies: {
            "acp:antigravity": {
              provider: "acp:antigravity",
              mode: "require_human_dispatch",
              attestation: VALID_ATTESTATION,
            },
          },
        },
      });
      const afterSwitchToRequire = parseDesktopSettingsToml(
        fs.readFileSync(configPath, "utf8"),
        configPath,
      );
      expect(
        afterSwitchToRequire.models?.providerAutomationPolicies?.["acp:antigravity"],
      ).toEqual({
        provider: "acp:antigravity",
        mode: "require_human_dispatch",
      });
      expect(afterSwitchToRequire.acpAgents?.antigravity?.apiBillingAttestation).toBeUndefined();
      expect(() =>
        applyDesktopSettingsPatch(configPath, {
          models: {
            providerAutomationPolicies: {
              "acp:antigravity": {
                provider: "acp:antigravity",
                mode: "allow",
              },
            },
          },
        }),
      ).toThrow(/Confirm API-rate billing/i);

      // 5. Manually edited non-allow policy row with stale attestation_* is stripped on parse.
      const staleNonAllowToml = [
        "[[models.provider_automation_policies]]",
        'provider = "acp:antigravity"',
        'mode = "require_human_dispatch"',
        `attestation_acknowledged_at = "${VALID_ATTESTATION.acknowledgedAt}"`,
        `attestation_confirmed_at = "${VALID_ATTESTATION.confirmedAt}"`,
        "attestation_policy_version = 1",
        "",
      ].join("\n");
      const parsedStaleNonAllow = parseDesktopSettingsToml(staleNonAllowToml, configPath);
      expect(
        parsedStaleNonAllow.models?.providerAutomationPolicies?.["acp:antigravity"],
      ).toEqual({
        provider: "acp:antigravity",
        mode: "require_human_dispatch",
      });
      expect(parsedStaleNonAllow.acpAgents?.antigravity?.apiBillingAttestation).toBeUndefined();

      // 6. Conflicting `automation_restriction_disabled = true` + `mode = "require_human_dispatch"` (or "inherit_policy") fails closed.
      const conflictingRequireToml = [
        "[acp_agents.antigravity]",
        "automation_restriction_disabled = true",
        "[acp_agents.antigravity.api_billing_attestation]",
        `acknowledged_at = "${VALID_ATTESTATION.acknowledgedAt}"`,
        `confirmed_at = "${VALID_ATTESTATION.confirmedAt}"`,
        "policy_version = 1",
        "[[models.provider_automation_policies]]",
        'provider = "acp:antigravity"',
        'mode = "require_human_dispatch"',
        "",
      ].join("\n");
      const parsedConflictingRequire = parseDesktopSettingsToml(conflictingRequireToml, configPath);
      expect(parsedConflictingRequire.acpAgents?.antigravity?.automationRestrictionDisabled).toBe(
        false,
      );
      expect(parsedConflictingRequire.acpAgents?.antigravity?.apiBillingAttestation).toBeUndefined();
      expect(
        parsedConflictingRequire.models?.providerAutomationPolicies?.["acp:antigravity"],
      ).toEqual({
        provider: "acp:antigravity",
        mode: "require_human_dispatch",
      });

      const conflictingInheritToml = [
        "[acp_agents.antigravity]",
        "automation_restriction_disabled = true",
        "[acp_agents.antigravity.api_billing_attestation]",
        `acknowledged_at = "${VALID_ATTESTATION.acknowledgedAt}"`,
        `confirmed_at = "${VALID_ATTESTATION.confirmedAt}"`,
        "policy_version = 1",
        "[[models.provider_automation_policies]]",
        'provider = "acp:antigravity"',
        'mode = "inherit_policy"',
        "",
      ].join("\n");
      const parsedConflictingInherit = parseDesktopSettingsToml(conflictingInheritToml, configPath);
      expect(parsedConflictingInherit.acpAgents?.antigravity?.automationRestrictionDisabled).toBe(
        false,
      );
      expect(parsedConflictingInherit.acpAgents?.antigravity?.apiBillingAttestation).toBeUndefined();
      expect(
        parsedConflictingInherit.models?.providerAutomationPolicies?.["acp:antigravity"],
      ).toBeUndefined();

      // 7. Bare patches transitioning from restricted -> allowed cannot resurrect orphaned or stale on-disk attestations.
      const orphanedAttestationToml = [
        "[acp_agents.antigravity]",
        "automation_restriction_disabled = false",
        "[acp_agents.antigravity.api_billing_attestation]",
        `acknowledged_at = "${VALID_ATTESTATION.acknowledgedAt}"`,
        `confirmed_at = "${VALID_ATTESTATION.confirmedAt}"`,
        "policy_version = 1",
        "",
      ].join("\n");
      fs.writeFileSync(configPath, orphanedAttestationToml, "utf8");
      expect(() =>
        applyDesktopSettingsPatch(configPath, {
          acpAgents: { antigravity: { automationRestrictionDisabled: true } },
        }),
      ).toThrow(/Confirm API-rate billing/i);
      expect(() =>
        applyDesktopSettingsPatch(configPath, {
          models: {
            providerAutomationPolicies: {
              "acp:antigravity": { provider: "acp:antigravity", mode: "allow" },
            },
          },
        }),
      ).toThrow(/Confirm API-rate billing/i);

      fs.writeFileSync(configPath, staleNonAllowToml, "utf8");
      expect(() =>
        applyDesktopSettingsPatch(configPath, {
          acpAgents: { antigravity: { automationRestrictionDisabled: true } },
        }),
      ).toThrow(/Confirm API-rate billing/i);
      expect(() =>
        applyDesktopSettingsPatch(configPath, {
          models: {
            providerAutomationPolicies: {
              "acp:antigravity": { provider: "acp:antigravity", mode: "allow" },
            },
          },
        }),
      ).toThrow(/Confirm API-rate billing/i);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
