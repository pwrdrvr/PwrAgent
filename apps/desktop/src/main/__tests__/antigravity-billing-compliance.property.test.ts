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

  it("model: concurrent overlapping force refreshes, sign-ins, passive observations, and invalidations preserve monotonic generation order", async () => {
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
            "oauth_sign_in",
            "invalidate",
          ),
          { minLength: 4, maxLength: 20, size: "max" },
        ),
        async (ops) => {
          const pending: Array<{
            generation: number;
            outcome: "api" | "consumer";
            resolver: PromiseWithResolvers<unknown>;
          }> = [];
          let nextGen = 0;
          let latestAcceptedGen = 0;
          let expectedMode: AntigravityBillingMode = "unknown";
          let nextOutcome: "api" | "consumer" = "api";
          let initialRevision = 0;

          const detector = new AntigravityBillingDetector({
            readEnv: () => ({}),
            probeCli: () => {
              const resolver = Promise.withResolvers<unknown>();
              const gen = ++nextGen;
              pending.push({ generation: gen, outcome: nextOutcome, resolver });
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
              if (item.generation > latestAcceptedGen) {
                latestAcceptedGen = item.generation;
                expectedMode = item.outcome === "api" ? "api_billing" : "consumer_oauth";
              }
            } else if (op === "observe_stale_usage") {
              // Stale usage payload captured at an earlier session revision must be ignored after any revision bump.
              const rev = initialRevision;
              detector.observeUsagePayload(makeCliPayload("api_billing"), {
                commandIdentity: TEST_LAUNCH.command,
                env: {},
                expectedSessionRevision: rev,
              });
              if (rev === detector.getSessionRevision()) {
                expectedMode = "api_billing";
              }
            } else if (op === "observe_current_usage") {
              detector.observeUsagePayload(makeCliPayload("consumer_oauth"), {
                commandIdentity: TEST_LAUNCH.command,
                env: {},
                expectedSessionRevision: detector.getSessionRevision(),
              });
              expectedMode = "consumer_oauth";
            } else if (op === "oauth_sign_in") {
              latestAcceptedGen = ++nextGen;
              expectedMode = "consumer_oauth";
              detector.recordOAuthSignIn({ commandIdentity: TEST_LAUNCH.command, env: {} });
            } else if (op === "invalidate") {
              latestAcceptedGen = ++nextGen;
              expectedMode = "unknown";
              detector.invalidate();
            }

            // Default getStatus() (used by policy hook and snapshot) must match model.
            const status = detector.getStatus({ commandIdentity: TEST_LAUNCH.command });
            expect(status.billingMode).toBe(expectedMode);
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

  it("pinned regressions: overlapping force probes, shell-vs-GUI env cache visibility, O(1) env lookups, and broadcast deduplication", async () => {
    // 1. Overlapping force refreshes: older slower api_billing probe cannot overwrite newer consumer_oauth probe.
    const first = Promise.withResolvers<unknown>();
    const second = Promise.withResolvers<unknown>();
    let probeIndex = 0;
    const overlapping = new AntigravityBillingDetector({
      readEnv: () => ({}),
      probeCli: () => {
        probeIndex += 1;
        return probeIndex === 1 ? first.promise : second.promise;
      },
    });
    const p1 = overlapping.refresh({ launch: TEST_LAUNCH, env: {}, force: true });
    const p2 = overlapping.refresh({ launch: TEST_LAUNCH, env: {}, force: true });
    second.resolve(makeCliPayload("consumer_oauth"));
    expect((await p2).billingMode).toBe("consumer_oauth");
    first.resolve(makeCliPayload("api_billing"));
    await p1;
    expect(overlapping.getStatus({ commandIdentity: TEST_LAUNCH.command }).billingMode).toBe(
      "consumer_oauth",
    );

    // 2. Login-shell env refresh stays visible to GUI-env default getStatus(), and OAuth sign-in overrides terminal env.
    const guiEnv: NodeJS.ProcessEnv = {};
    const terminalEnv: NodeJS.ProcessEnv = { GEMINI_API_KEY: "shell-key" };
    const envMismatch = new AntigravityBillingDetector({
      readEnv: () => guiEnv,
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

    // 3. Repeated identical passive observations emit exactly once (no listener broadcast storm).
    let notifications = 0;
    envMismatch.subscribe(() => {
      notifications += 1;
    });
    const rev = envMismatch.getSessionRevision();
    for (let i = 0; i < 20; i += 1) {
      envMismatch.observeUsagePayload(makeCliPayload("consumer_oauth"), {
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
      expect(detectAntigravityAlternateCredentialEnvVars(proxy)).toEqual(["GEMINI_API_KEY"]);
      return { ownKeysCalls, getCalls };
    };
    const small = measureEnvScan(50);
    const large = measureEnvScan(500);
    expect(large.getCalls).toBe(small.getCalls);
    expect(large.ownKeysCalls).toBe(0);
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
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
