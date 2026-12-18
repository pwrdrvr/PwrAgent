import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { AcpAgentSettingsEntry, BackendSummary } from "@pwragent/shared/contracts/backend";
import type { DesktopSettingsSnapshot } from "@pwragent/shared/contracts/settings";
import { acpSignInGuidance, acpSignInRequired } from "../../settings/acp-agent-copy";
import {
  acpAgentState,
  canStartWithAgents,
  claudeAgentState,
  codexAgentState,
  codexInstallOffer,
  getStartedAgentAction,
  getStartedHeadline,
  getStartedStartHint,
  planBootstrapProvision,
  type CodexSignInState,
  type GetStartedAgentState,
} from "../get-started-agents";

const arbState: fc.Arbitrary<GetStartedAgentState> = fc.oneof(
  fc.constant({ kind: "checking" } as const),
  fc.constant({ kind: "not-installed" } as const),
  fc.constant({ kind: "off" } as const),
  fc.record({ kind: fc.constant("needs-sign-in" as const) }),
  fc.record({ kind: fc.constant("ready" as const) }),
  fc.record({ kind: fc.constant("error" as const), detail: fc.string() }),
);

const arbSignIn: fc.Arbitrary<CodexSignInState> = fc.oneof(
  fc.constant({ kind: "unknown" } as const),
  fc.constant({ kind: "checking" } as const),
  fc.constant({ kind: "starting" } as const),
  fc.record({ kind: fc.constant("waiting" as const) }),
  fc.record({ kind: fc.constant("signed-in" as const) }),
  fc.record({ kind: fc.constant("signed-out" as const), cancelled: fc.boolean() }),
  fc.record({ kind: fc.constant("error" as const), detail: fc.string() }),
);

function snapshot(codexInstalled: boolean): DesktopSettingsSnapshot {
  return {
    models: {
      codex: {
        discovery: {
          candidates: codexInstalled
            ? [{ command: "/usr/local/bin/codex", executable: true, selected: true, version: "1.0.0" }]
            : [],
        },
      },
    },
  } as unknown as DesktopSettingsSnapshot;
}

describe("Get started agent rules", () => {
  it("lets Start through exactly when at least one agent is ready", () => {
    fc.assert(
      fc.property(fc.array(arbState, { maxLength: 8 }), (states) => {
        expect(canStartWithAgents(states)).toBe(states.some((state) => state.kind === "ready"));
      }),
    );
  });

  it("offers a ready or still-checking agent no next step, and every other agent exactly one", () => {
    fc.assert(
      fc.property(arbState, (state) => {
        const action = getStartedAgentAction(state);
        if (state.kind === "ready" || state.kind === "checking") {
          expect(action).toBe("none");
        } else {
          expect(action).not.toBe("none");
        }
      }),
    );
  });

  it("never calls Codex ready without an installed Codex", () => {
    fc.assert(
      fc.property(arbSignIn, fc.boolean(), fc.boolean(), (signIn, discovering, separateLogin) => {
        const state = codexAgentState({ snapshot: snapshot(false), discovering, signIn, separateLogin });
        expect(state.kind).not.toBe("ready");
        expect(state.kind).toBe(discovering ? "checking" : "not-installed");
      }),
    );
  });

  it("calls an installed Codex ready only when signed in here, or when a separate login comes later", () => {
    fc.assert(
      fc.property(arbSignIn, fc.boolean(), (signIn, separateLogin) => {
        const state = codexAgentState({ snapshot: snapshot(true), discovering: false, signIn, separateLogin });
        expect(state.kind === "ready").toBe(separateLogin || signIn.kind === "signed-in");
      }),
    );
  });

  it("calls Claude Code ready only when it is installed, checked, and signed in", () => {
    const arbClaude = fc.record({
      present: fc.boolean(),
      loaded: fc.boolean(),
      discoveryPending: fc.boolean(),
      executable: fc.option(fc.constant("/usr/local/bin/claude"), { nil: undefined }),
      authStatus: fc.constantFrom("signed-in", "sign-in-required", "session-expired", "unknown") as fc.Arbitrary<
        NonNullable<BackendSummary["claude"]>["authStatus"]
      >,
    });
    fc.assert(
      fc.property(arbClaude, (claude) => {
        const backend = claude.present
          ? ({
              kind: "claude",
              label: "Claude Code",
              available: true,
              ...(claude.discoveryPending ? { discoveryPending: true } : {}),
              claude: {
                ...(claude.executable ? { executable: claude.executable } : {}),
                authStatus: claude.authStatus,
              },
            } as BackendSummary)
          : undefined;
        const state = claudeAgentState(backend, claude.loaded);
        expect(state.kind === "ready").toBe(
          claude.present
            && !claude.discoveryPending
            && Boolean(claude.executable)
            && claude.authStatus === "signed-in",
        );
        if (!claude.present) {
          expect(state.kind).toBe(claude.loaded ? "not-installed" : "checking");
        }
      }),
    );
  });

  it("never marks an unauthenticated, restricted, or failing ACP agent as ready", () => {
    const GEMINI_CONSUMER_BLOCKED =
      "Google ended Gemini CLI access for consumer Google accounts. Set up Antigravity in AI Providers, or run /auth in Gemini CLI to switch to an eligible Code Assist Standard or Enterprise account or a paid Gemini API key. After switching, click Check again in Setup.";
    const ANTIGRAVITY_SIGN_IN =
      "Antigravity requires sign-in. Run agy in your terminal and sign in, then click Check again in Setup.";

    const arbAcp = fc.record({
      registryId: fc.constantFrom("grok", "kimi", "qwen", "gemini", "antigravity"),
      installed: fc.boolean(),
      enabled: fc.boolean(),
      authStatus: fc.constantFrom("not-required", "authenticated", "required") as fc.Arbitrary<
        AcpAgentSettingsEntry["authStatus"]
      >,
      unavailableReason: fc.constantFrom(
        undefined,
        GEMINI_CONSUMER_BLOCKED,
        ANTIGRAVITY_SIGN_IN,
        "Agent is blocked by policy.",
      ),
      lastDiscoveryError: fc.constantFrom(
        undefined,
        "json-rpc error (-32000): Authentication required",
        "json-rpc error (-32000): Gemini API key is missing or not configured.",
        "spawn ENOENT",
      ),
      version: fc.option(fc.constant("1.2.3"), { nil: undefined }),
    });

    fc.assert(
      fc.property(arbAcp, (input) => {
        const entry: AcpAgentSettingsEntry = {
          backendId: `acp:${input.registryId}`,
          registryId: input.registryId,
          name: input.registryId,
          authors: [],
          distributionKind: "local",
          distributionSource: input.registryId,
          installable: false,
          installed: input.installed,
          installStatus: input.installed ? "installed" : "not-installed",
          authStatus: input.authStatus,
          verificationStatus: "not-applicable",
          instances: [],
          ...(input.version ? { version: input.version } : {}),
          ...(input.unavailableReason ? { unavailableReason: input.unavailableReason } : {}),
          ...(input.lastDiscoveryError ? { lastDiscoveryError: input.lastDiscoveryError } : {}),
        };
        const state = acpAgentState({ entry, entriesLoaded: true, enabled: input.enabled });
        if (!input.installed) {
          expect(state.kind).toBe("not-installed");
          return;
        }
        if (!input.enabled) {
          expect(state.kind).toBe("off");
          return;
        }
        const requiresSignIn = acpSignInRequired(entry)
          || input.authStatus === "required"
          || (input.registryId === "antigravity"
            && /(?:sign-in|authentication required)/i.test(input.unavailableReason ?? input.lastDiscoveryError ?? ""));
        if (requiresSignIn) {
          expect(state.kind).toBe("needs-sign-in");
          expect(state.kind === "needs-sign-in" && state.detail).toBeTruthy();
          const guidance = acpSignInGuidance(entry);
          if (guidance?.kind === "terminal-command" && state.kind === "needs-sign-in") {
            expect(state.detail).toContain("login");
          }
          if (guidance?.kind === "tui" && state.kind === "needs-sign-in") {
            expect(state.detail).toContain("/auth");
          }
          return;
        }
        if (input.unavailableReason || input.lastDiscoveryError) {
          expect(state.kind).toBe("error");
          if (state.kind === "error") {
            expect(state.detail).toBe(input.unavailableReason ?? input.lastDiscoveryError);
          }
          return;
        }
        expect(state.kind).toBe("ready");
      }),
    );
  });

  it("reports exact auth guidance for unauthenticated ACP agents and error for blocked Gemini CLI", () => {
    const baseEntry = (
      registryId: string,
      overrides: Partial<AcpAgentSettingsEntry>,
    ): AcpAgentSettingsEntry => ({
      backendId: `acp:${registryId}`,
      registryId,
      name: registryId,
      authors: [],
      distributionKind: "local",
      distributionSource: registryId,
      installable: false,
      installed: true,
      installStatus: "installed",
      authStatus: "not-required",
      verificationStatus: "not-applicable",
      instances: [],
      ...overrides,
    });

    // Shrunk counterexample from pre-fix acpAgentState: Grok with Authentication required.
    const grok = acpAgentState({
      entry: baseEntry("grok", { lastDiscoveryError: "json-rpc error (-32000): Authentication required" }),
      entriesLoaded: true,
      enabled: true,
    });
    expect(grok).toEqual({
      kind: "needs-sign-in",
      detail: expect.stringMatching(/['"]?grok['"]? login/),
    });

    const kimi = acpAgentState({
      entry: baseEntry("kimi", { lastDiscoveryError: "Authentication required" }),
      entriesLoaded: true,
      enabled: true,
    });
    expect(kimi).toEqual({
      kind: "needs-sign-in",
      detail: expect.stringMatching(/['"]?kimi['"]? login/),
    });

    const qwen = acpAgentState({
      entry: baseEntry("qwen", { lastDiscoveryError: "Authentication required" }),
      entriesLoaded: true,
      enabled: true,
    });
    expect(qwen).toEqual({
      kind: "needs-sign-in",
      detail: expect.stringContaining("/auth"),
    });

    const antigravity = acpAgentState({
      entry: baseEntry("antigravity", {
        unavailableReason: "Antigravity requires sign-in. Run agy in your terminal and sign in, then click Check again in Setup.",
      }),
      entriesLoaded: true,
      enabled: true,
    });
    expect(antigravity.kind).toBe("needs-sign-in");

    const blockedGeminiReason =
      "Google ended Gemini CLI access for consumer Google accounts. Set up Antigravity in AI Providers, or run /auth in Gemini CLI.";
    const gemini = acpAgentState({
      entry: baseEntry("gemini", { unavailableReason: blockedGeminiReason }),
      entriesLoaded: true,
      enabled: true,
    });
    expect(gemini).toEqual({ kind: "error", detail: blockedGeminiReason });
  });

  it("never flashes a setup-failure headline while refreshing and uses singular/plural ready copy", () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 6 }), fc.boolean(), (readyCount, refreshing) => {
        const headline = getStartedHeadline({ readyCount, refreshing });
        const hint = getStartedStartHint({ readyCount, refreshing });
        if (readyCount === 1) {
          expect(headline).toBe("Your agent is ready.");
          expect(hint).toBeUndefined();
        } else if (readyCount > 1) {
          expect(headline).toBe("Your agents are ready.");
          expect(hint).toBeUndefined();
        } else if (refreshing) {
          expect(headline).toBe("Welcome to PwrAgent");
          expect(hint).toBe("Checking your agents…");
        } else {
          expect(headline).toBe("Set up an agent to start.");
          expect(hint).toBe("Set up one agent to start.");
        }
      }),
    );
  });

  it("never enables shared Codex or completes normally when bootstrap starts without an agent", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("default", "work", "personal"),
        fc.boolean(),
        fc.boolean(),
        (profileName, separateLogin, withoutAgent) => {
          const plan = planBootstrapProvision({ profileName, separateLogin, withoutAgent });
          expect(plan.profileName).toBe(profileName);
          expect(plan.pairCodexProfile).toBe(separateLogin);
          if (withoutAgent) {
            expect(plan.fallbackCompletion).toBe("dismiss-without-agent");
            expect(plan.codexProfileModel).toBe(separateLogin ? "isolated" : undefined);
          } else {
            expect(plan.fallbackCompletion).toBe("complete");
            expect(plan.codexProfileModel).toBe(separateLogin ? "isolated" : "shared");
          }
        },
      ),
    );
  });
});

describe("Get started Codex install offer", () => {
  const arbCodex = fc.record({
    candidate: fc.constantFrom("none", "working", "unversioned"),
    /** Where discovery found the selected Codex. */
    candidateSource: fc.constantFrom("path", "application", "config"),
    pathSource: fc.constantFrom("default", "config", "env"),
    advisory: fc.constantFrom("none", "homebrew", "pwragent"),
    managedOn: fc.boolean(),
    discovering: fc.boolean(),
    launchFailure: fc.boolean(),
  });

  function codexSnapshot(
    codex: typeof arbCodex extends fc.Arbitrary<infer T> ? T : never,
  ): DesktopSettingsSnapshot {
    return {
      models: {
        codex: {
          path: { value: "", source: codex.pathSource },
          managedBuilds: { value: codex.managedOn, source: "config" },
          ...(codex.advisory === "none"
            ? {}
            : {
                versionAdvisory: {
                  version: "0.150.0",
                  minimumVersion: "0.160.0",
                  command: "/opt/contrived/codex",
                  installer: codex.advisory,
                },
              }),
          discovery: {
            candidates: codex.candidate === "none"
              ? []
              : [{
                  command: "/opt/contrived/codex",
                  source: codex.candidateSource,
                  executable: true,
                  selected: true,
                  ...(codex.candidate === "working" ? { version: "0.150.0" } : {}),
                }],
          },
        },
      },
    } as unknown as DesktopSettingsSnapshot;
  }

  it("offers no install over an old Codex at a path the operator chose", () => {
    // The property's shrunk counterexample against the pre-fix offer.
    expect(codexInstallOffer({
      snapshot: codexSnapshot({
        candidate: "working",
        candidateSource: "config",
        pathSource: "default",
        advisory: "homebrew",
        managedOn: false,
        discovering: false,
        launchFailure: false,
      }),
      discovering: false,
    })).toBeUndefined();
  });

  it("offers PwrAgent's Codex for every dead end a new user can hit, and only those", () => {
    fc.assert(
      fc.property(arbCodex, (codex) => {
        const offer = codexInstallOffer({
          snapshot: codexSnapshot(codex),
          discovering: codex.discovering,
          ...(codex.launchFailure ? { launchFailure: { command: "/opt/contrived/codex" } } : {}),
        });
        const working = codex.candidate === "working";
        if (codex.pathSource === "env") {
          // An environment-forced path is the operator's decision.
          expect(offer).toBeUndefined();
        } else if (!working) {
          expect(offer?.reason).toBe(
            codex.discovering ? undefined : codex.launchFailure ? "broken" : "missing",
          );
        } else {
          // Main fills in the install only over a Codex it may replace: a
          // path the operator chose keeps winning, so it gets no offer.
          expect(offer?.reason).toBe(
            codex.advisory === "homebrew" && !codex.managedOn && codex.candidateSource !== "config"
              ? "outdated"
              : undefined,
          );
        }
      }),
    );
  });
});
