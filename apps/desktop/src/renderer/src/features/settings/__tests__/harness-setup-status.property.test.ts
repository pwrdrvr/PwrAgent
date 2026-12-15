import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type {
  AcpAgentSettingsEntry,
  BackendSummary,
  OpenCodeModelProviderCatalogState,
} from "@pwragent/shared/contracts/backend";
import type { ManagedRuntimeProgress } from "../../../../../shared/managed-runtime-progress";
import {
  acpSetupStatus,
  claudeSetupStatus,
  codexSetupStatus,
  currentSetupStep,
  type CodexLoginObservation,
  type HarnessSetupStatus,
} from "../harness-setup-status";
import {
  acpEntryArb,
  AUTH_ERROR,
  claudeArb,
  codexArb,
  codexBackendArb,
  type CodexSnapshot,
  GEMINI_AUTH_ERROR,
  GEMINI_CONSUMER_UNSUPPORTED,
  KIMI_AUTH_ERROR,
  loginArb,
  managedArb,
  QWEN_AUTH_ERROR,
} from "./harness-setup-arbitraries";

/*
 * One reading of a harness's setup state feeds the Settings nav dot, the AI
 * Providers list chip, the provider screen's Setup checklist and guided
 * setup's review. These properties state what that reading may claim, each
 * against an oracle written here from the raw report, not from the module.
 */

/* ---------- oracles: is this provider usable for a new thread? ---------- */

function acpOracleReady(entry: AcpAgentSettingsEntry | undefined, enabled: boolean): boolean {
  if (!entry || !enabled || !entry.installed) return false;
  const diagnostic = entry.lastDiscoveryError ?? entry.lastError ?? entry.unavailableReason;
  const supportsSignInGuidance =
    entry.registryId === "grok"
    || entry.registryId === "kimi"
    || entry.registryId === "gemini"
    || entry.registryId === "qwen";
  const authRefused = supportsSignInGuidance && (
    entry.authStatus === "required"
    || /(?:^|:\s*)Authentication required\b/i.test(diagnostic ?? "")
    || (entry.registryId === "gemini"
      && /(?:^|:\s*)Gemini API key is missing or not configured\b/i.test(diagnostic ?? ""))
  );
  return !authRefused
    && entry.unavailableReason === undefined
    && entry.lastDiscoveryError === undefined
    // Never answered a capability probe: nothing has shown it starts.
    && entry.lastDiscoveredAt !== undefined;
}

function claudeOracleReady(claude: BackendSummary["claude"], signingIn: boolean): boolean {
  void signingIn;
  return Boolean(claude?.executable) && claude?.authStatus === "signed-in";
}

function codexOracleReady(
  codex: CodexSnapshot,
  backend: BackendSummary | undefined,
  managed: ManagedRuntimeProgress | undefined,
  login: CodexLoginObservation | undefined,
): boolean {
  // Discovery picks a command, not a list entry: the same command can be
  // listed once per origin (env, config, automatic), and main names it only
  // after one of those probes proved it. Without a name, its flag says.
  const { selectedCommand } = codex.discovery;
  const picks = codex.discovery.candidates.filter((candidate) => selectedCommand
    ? candidate.command === selectedCommand
    : candidate.selected);
  const runtime = picks.some((picked) => picked.executable
    && Boolean(picked.version)
    && !picked.failureReason
    && !picked.versionFailureReason);
  if (!runtime) return false;
  void managed;
  const profile = codex.profiles.profiles.find((candidate) => candidate.selected)
    ?? codex.profiles.profiles.find((candidate) => candidate.name === "");
  let signedIn: boolean;
  if (login && login.kind !== "idle") {
    signedIn = login.kind === "ok";
  } else {
    signedIn = profile !== undefined
      && profile.exists
      && profile.hasAuthFile
      && profile.authenticationRequired !== true;
  }
  if (!signedIn) return false;
  return !(backend && !backend.available && !backend.discoveryPending && backend.unavailableReason);
}

/* ---------- shared shape rules ---------- */

function expectCoherent(status: HarnessSetupStatus): void {
  // Ready is all steps done, and only Ready is green, in every surface.
  expect(status.ready).toBe(status.steps.every((step) => step.state === "done"));
  expect(status.dot === "ok").toBe(status.ready);
  expect(status.tone === "ok").toBe(status.ready);
  if (status.ready) expect(status.reviewLabel).not.toMatch(/required|failed|expired/i);
  // One step to act on, its action is the status's, and nothing after it
  // has started: Setup goes in order.
  const current = currentSetupStep(status.steps);
  expect(status.action).toBe(current?.action);
  if (current) {
    const after = status.steps.slice(status.steps.indexOf(current) + 1);
    expect(after.every((step) => step.state === "waiting")).toBe(true);
  }
  // A step that needs a person is never hidden behind a green chip.
  if (status.steps.some((step) => step.state === "attention")) {
    expect(status.tone).not.toBe("ok");
    expect(status.dot).toBe("warn");
  }
}

describe("harness setup status", () => {
  it("ACP: green only when the agent is on, installed, unrefused and has answered a check", () => {
    fc.assert(fc.property(acpEntryArb, fc.boolean(), (entry, enabled) => {
      const status = acpSetupStatus(entry, { enabled });
      expectCoherent(status);
      expect(status.ready).toBe(acpOracleReady(entry, enabled));
      if (!enabled) expect(status.steps[0]).toMatchObject({ id: "enable" });
    }));
  });

  it("Claude: green only when Claude Code is found and signed in", () => {
    fc.assert(fc.property(claudeArb, fc.boolean(), (claude, signingIn) => {
      const status = claudeSetupStatus(claude, { signingIn });
      expectCoherent(status);
      expect(status.ready).toBe(claudeOracleReady(claude, signingIn));
    }));
  });

  it("Codex: green only with a working runtime, a signed-in profile and a healthy backend", () => {
    // Seed 66795163: one command listed twice, its first probe failed and
    // its second proved it. The oracle read only the first entry.
    const listedTwice = (cached: boolean): CodexSnapshot => ({
      path: { value: "", source: "default" },
      discovery: {
        selectedCommand: "/opt/homebrew/bin/codex",
        candidates: [
          {
            command: "/opt/homebrew/bin/codex", source: "env", executable: false, selected: cached,
            failureReason: "not executable",
          },
          {
            command: "/opt/homebrew/bin/codex", source: "config", executable: true, selected: true, version: "0.130.0",
          },
        ],
      },
      profiles: { profileRoot: "/Users/me/.codex/profiles", effectiveCodexHome: "/Users/me/.codex", profiles: [] },
    } as unknown as CodexSnapshot);
    const signedIn: CodexLoginObservation = { kind: "ok", email: "someone@example.com" };
    fc.assert(fc.property(
      codexArb,
      codexBackendArb,
      managedArb,
      loginArb,
      (codex, backend, managedProgress, login) => {
        const status = codexSetupStatus({ codex, backend, managedProgress, login });
        expectCoherent(status);
        expect(status.ready).toBe(codexOracleReady(codex, backend, managedProgress, login));
      },
    ), {
      examples: [
        [listedTwice(false), undefined, undefined, signedIn],
        [listedTwice(true), undefined, undefined, signedIn],
      ],
    });
    expect(codexSetupStatus({ codex: listedTwice(true), login: signedIn }).ready).toBe(true);
  });

  // Counterexamples the pre-change Settings got wrong, kept as examples.
  describe("examples", () => {
    const acpAgent = (
      registryId: "grok" | "kimi" | "gemini" | "qwen" | "antigravity",
      name: string,
      activeCommand: string,
      overrides: Partial<AcpAgentSettingsEntry> = {},
    ): AcpAgentSettingsEntry => ({
      backendId: `acp:${registryId}`,
      registryId,
      name,
      authors: [],
      distributionKind: "local",
      distributionSource: registryId,
      installable: false,
      installed: true,
      installStatus: "installed",
      authStatus: "not-required",
      verificationStatus: "not-applicable",
      activeCommand,
      lastDiscoveredAt: 1_000,
      ...overrides,
    });

    const grok = (overrides: Partial<AcpAgentSettingsEntry>): AcpAgentSettingsEntry =>
      acpAgent("grok", "Grok", "/usr/bin/grok", { distributionSource: "grok --acp", ...overrides });

    it("a Grok whose sign-in was refused is not green anywhere", () => {
      // Before: the nav dot was `enabled && installed`, so this read ok.
      const status = acpSetupStatus(grok({ lastDiscoveryError: AUTH_ERROR }), { enabled: true });
      expect(status).toMatchObject({ dot: "warn", tone: "warn", ready: false, navChip: "sign in" });
      expect(status.reviewLabel).toBe("Sign-in required");
      expect(status.action).toBe("terminal-sign-in");
      expect(currentSetupStep(status.steps)?.detail).toMatch(/xAI/);
      expect(currentSetupStep(status.steps)?.detail).toMatch(/separate from PwrAgent/i);
    });

    it("an Antigravity with no usable plan asks for the plan, not another sign-in", () => {
      // Before: the plan refusal read as generic "Action required" with a
      // button back to Google sign-in, which had already succeeded.
      for (const lastDiscoveryError of [
        "json-rpc error (-32000): billing plan selection is required; run 'agy login' or launch interactively to select a plan",
        "json-rpc error (-32603): Personal plans are not allowed for this Google Account. Contact your administrator or choose another plan.",
        'json-rpc error (-32000): GCP project "my-gcp-project" is not permitted by administrator policy (required: "acme-gemini-enterprise")',
      ]) {
        const status = acpSetupStatus(
          acpAgent("antigravity", "Antigravity", "/Users/me/.pwragent/agents/antigravity/agy", {
            lastDiscoveryError,
            unavailableReason: "Antigravity needs a plan for this Google account.",
          }),
          { enabled: true },
        );
        expect(status).toMatchObject({ label: "Plan required", dot: "warn", ready: false, navChip: "plan" });
        expect(status.action).toBe("choose-plan");
        expect(currentSetupStep(status.steps)).toMatchObject({ id: "account", state: "next", label: "Choose a plan" });
      }
    });

    it("a Kimi Code whose sign-in was refused offers terminal sign-in for Moonshot", () => {
      // Before: Kimi fell through to generic Check failed with no sign-in guidance.
      const status = acpSetupStatus(
        acpAgent("kimi", "Kimi Code", "/Users/me/.kimi-code/bin/kimi", { lastDiscoveryError: KIMI_AUTH_ERROR }),
        { enabled: true },
      );
      expect(status).toMatchObject({ label: "Sign-in required", dot: "warn", tone: "warn", ready: false, navChip: "sign in" });
      expect(status.action).toBe("terminal-sign-in");
      expect(currentSetupStep(status.steps)).toMatchObject({ id: "account", state: "next" });
      expect(currentSetupStep(status.steps)?.detail).toMatch(/Moonshot/);
      expect(currentSetupStep(status.steps)?.detail).toMatch(/separate from PwrAgent/i);
    });

    it("a Gemini CLI whose sign-in was refused explains its Google TUI sign-in", () => {
      // Before: Gemini fell through to generic Check failed with no sign-in guidance.
      for (const refusal of [GEMINI_AUTH_ERROR, "json-rpc error (-32000): Authentication required."]) {
        const status = acpSetupStatus(
          acpAgent("gemini", "Gemini CLI", "/usr/local/bin/gemini", { lastDiscoveryError: refusal }),
          { enabled: true },
        );
        expect(status).toMatchObject({ label: "Sign-in required", dot: "warn", tone: "warn", ready: false, navChip: "sign in" });
        expect(status.action).toBe("tui-sign-in");
        expect(currentSetupStep(status.steps)).toMatchObject({ id: "account", state: "next" });
        expect(currentSetupStep(status.steps)?.detail).toMatch(/Google/);
        expect(currentSetupStep(status.steps)?.detail).toMatch(/\/auth/);
        expect(currentSetupStep(status.steps)?.detail).toMatch(/separate from PwrAgent/i);
      }
    });

    it("a Qwen Code whose sign-in was refused explains its Alibaba Cloud TUI sign-in", () => {
      // Before: Qwen fell through to generic Check failed with no sign-in guidance.
      const status = acpSetupStatus(
        acpAgent("qwen", "Qwen Code", "/opt/homebrew/bin/qwen", { lastDiscoveryError: QWEN_AUTH_ERROR }),
        { enabled: true },
      );
      expect(status).toMatchObject({ label: "Sign-in required", dot: "warn", tone: "warn", ready: false, navChip: "sign in" });
      expect(status.action).toBe("tui-sign-in");
      expect(currentSetupStep(status.steps)).toMatchObject({ id: "account", state: "next" });
      expect(currentSetupStep(status.steps)?.detail).toMatch(/Alibaba Cloud/);
      expect(currentSetupStep(status.steps)?.detail).toMatch(/\/auth/);
      expect(currentSetupStep(status.steps)?.detail).toMatch(/separate from PwrAgent/i);
    });

    it("Gemini CLI's consumer-account restriction keeps its tailored Action required guidance", () => {
      const status = acpSetupStatus(
        acpAgent("gemini", "Gemini CLI", "/usr/local/bin/gemini", {
          lastDiscoveryError: GEMINI_CONSUMER_UNSUPPORTED,
          unavailableReason: GEMINI_CONSUMER_UNSUPPORTED,
        }),
        { enabled: true },
      );
      expect(status).toMatchObject({ label: "Action required", dot: "warn", tone: "warn", ready: false, action: "check" });
      expect(currentSetupStep(status.steps)?.detail).toBe(GEMINI_CONSUMER_UNSUPPORTED);
    });

    it("an installed agent that never answered a check is not ready", () => {
      // Before: guided review counted it Ready as soon as it was installed.
      const status = acpSetupStatus(grok({ lastDiscoveredAt: undefined }), { enabled: true });
      expect(status).toMatchObject({ label: "Not checked", dot: "off", ready: false });
    });

    it("a found Codex with a signed-out profile is not green", () => {
      // Before: the nav dot was green whenever discovery picked a command,
      // and the provider list said Discovered.
      const codex = {
        path: { value: "", source: "default" },
        discovery: {
          selectedCommand: "/opt/homebrew/bin/codex",
          candidates: [{
            command: "/opt/homebrew/bin/codex", source: "path", executable: true, selected: true, version: "0.130.0",
          }],
        },
        profiles: {
          profileRoot: "/Users/me/.codex/profiles",
          effectiveCodexHome: "/Users/me/.codex",
          profiles: [{
            name: "", displayName: "System default", codexHome: "/Users/me/.codex", source: "default",
            exists: true, selected: true, hasAuthFile: false, hasConfigFile: false,
          }],
        },
      } as unknown as CodexSnapshot;
      const status = codexSetupStatus({ codex });
      expect(status).toMatchObject({ label: "Sign-in required", dot: "warn", ready: false, action: "sign-in" });
    });

    it("a status check with no sign-in running says nothing about a browser", () => {
      // Check again on a signed-out profile runs `codex login status`; it
      // opened no browser, so Setup must not say it is waiting for one.
      const codex = {
        path: { value: "", source: "default" },
        discovery: {
          selectedCommand: "/opt/homebrew/bin/codex",
          candidates: [{
            command: "/opt/homebrew/bin/codex", source: "path", executable: true, selected: true, version: "0.159.0",
          }],
        },
        profiles: {
          profileRoot: "/Users/me/.codex/profiles",
          effectiveCodexHome: "/Users/me/.codex",
          profiles: [{
            name: "", displayName: "System default", codexHome: "/Users/me/.codex", source: "default",
            exists: true, selected: true, hasAuthFile: false, hasConfigFile: false,
          }],
        },
      } as unknown as CodexSnapshot;
      const plain = codexSetupStatus({ codex, login: { kind: "checking", signIn: false } });
      expect(plain.label).toBe("Checking…");
      expect(plain.steps[1]).toMatchObject({ state: "working", label: "Checking" });
      expect(plain.steps[1]!.detail).not.toMatch(/browser/i);

      const afterSignIn = codexSetupStatus({ codex, login: { kind: "checking", signIn: true } });
      expect(afterSignIn.label).toBe("Signing in…");
    });

    it("a fresh machine's missing ~/.codex reads as not signed in, not a missing profile", () => {
      // Seen on the macOS E2E VM: Codex had never run, so the System default
      // folder did not exist yet, and Setup said the folder "is gone".
      const codex = {
        path: { value: "", source: "default" },
        discovery: {
          selectedCommand: "/opt/homebrew/bin/codex",
          candidates: [{
            command: "/opt/homebrew/bin/codex", source: "path", executable: true, selected: true, version: "0.159.0",
          }],
        },
        profiles: {
          profileRoot: "/Users/me/.codex/profiles",
          effectiveCodexHome: "/Users/me/.codex",
          profiles: [{
            name: "", displayName: "System default", codexHome: "/Users/me/.codex", source: "default",
            exists: false, selected: true, hasAuthFile: false, hasConfigFile: false,
          }],
        },
      } as unknown as CodexSnapshot;
      const status = codexSetupStatus({ codex });
      expect(status).toMatchObject({ label: "Sign-in required", action: "sign-in" });
      expect(status.steps[1]).toMatchObject({ label: "Not signed in" });

      // A named profile whose folder is gone still needs repair.
      const named = structuredClone(codex);
      named.profiles.profiles[0] = {
        ...named.profiles.profiles[0]!, name: "work", displayName: "work", codexHome: "/Users/me/.codex/profiles/work",
      };
      expect(codexSetupStatus({ codex: named })).toMatchObject({ label: "Action required", action: "manage-account" });
    });

    it("a missing selected System default home cannot confirm a saved sign-in", () => {
      // Codex can create the home and auth.json between the two discovery checks.
      const codex: CodexSnapshot = {
        path: { value: "", source: "default" },
        profile: { value: "", source: "default" },
        discovery: {
          selectedCommand: "/opt/homebrew/bin/codex",
          candidates: [{
            command: "/opt/homebrew/bin/codex", source: "env", executable: true, selected: true, version: "0.130.0",
          }],
        },
        profiles: {
          profileRoot: "/Users/me/.codex/profiles",
          effectiveCodexHome: "/Users/me/.codex",
          profiles: [{
            name: "", displayName: "System default", codexHome: "/Users/me/.codex", source: "default",
            exists: false, selected: true, hasAuthFile: true, hasConfigFile: false,
          }],
        },
      };
      const status = codexSetupStatus({ codex });
      expect(status).toMatchObject({ label: "Sign-in required", dot: "warn", ready: false, action: "sign-in" });
      expect(status.steps[1]).toMatchObject({ state: "next", label: "Not signed in" });
    });

    it("a failed download of PwrAgent's Codex build is a warning, not a grey Not found", () => {
      const codex = {
        path: { value: "", source: "default" },
        discovery: { candidates: [] },
        profiles: { profileRoot: "/Users/me/.codex/profiles", effectiveCodexHome: "/Users/me/.codex", profiles: [] },
      } as unknown as CodexSnapshot;
      const status = codexSetupStatus({
        codex,
        managedProgress: { runtime: "codex", phase: "failed", error: "download failed" } as ManagedRuntimeProgress,
      });
      expect(status).toMatchObject({ label: "Install failed", dot: "warn", tone: "warn", action: "install" });
      expect(status.steps[0]).toMatchObject({ state: "attention", detail: "download failed" });
    });

    it("a failed check of an installed agent points at one Check again, on the ready step", () => {
      // The account step waits on that check; it is not a second place to act.
      const status = acpSetupStatus(grok({ lastDiscoveryError: "Request timed out" }), { enabled: true });
      expect(currentSetupStep(status.steps)).toMatchObject({ id: "ready", action: "check" });
      expect(status.steps.find((step) => step.id === "account")).toMatchObject({ state: "waiting" });
    });

    it("property: OpenCode replaces Account with a Providers step that derives done/next/attention from provider states", () => {
      const openCodeEntry: AcpAgentSettingsEntry = {
        backendId: "acp:opencode",
        registryId: "opencode",
        name: "OpenCode",
        authors: [],
        distributionKind: "local",
        distributionSource: "opencode",
        installable: true,
        installed: true,
        installStatus: "installed",
        authStatus: "not-required",
        verificationStatus: "not-applicable",
        activeCommand: "/Users/me/.pwragent/runtimes/opencode/1.19.6/opencode",
        version: "1.19.6",
        pwrAgentManagedRuntime: true,
        lastDiscoveredAt: 1_000,
      };
      const kindArb = fc.constantFrom(
        "ready",
        "offline",
        "http-401",
        "http-500",
        "pending",
        "off-with-listed",
        "off-empty",
      );
      fc.assert(
        fc.property(
          fc.array(kindArb, { minLength: 0, maxLength: 6 }),
          fc.boolean(),
          (kinds, tokenMiserEnabled) => {
            const providers: OpenCodeModelProviderCatalogState[] = kinds.map((kind, index) => {
              const id = `p${index}`;
              const label = `OC P${index}`;
              const base: OpenCodeModelProviderCatalogState = {
                id,
                name: `P${index}`,
                label,
                source: index % 2 === 0 ? "provider" : "vault",
                status: "ready",
                listedCount: 0,
                baseUrl: `https://p${index}.example/v1`,
              };
              switch (kind) {
                case "ready":
                  return { ...base, status: "ready", discoveredCount: 4 };
                case "offline":
                  return { ...base, status: "unavailable", error: "fetch failed (ECONNREFUSED)" };
                case "http-401":
                  return { ...base, status: "unavailable", error: "HTTP 401 Unauthorized", apiKeyName: "Bad Key" };
                case "http-500":
                  return { ...base, status: "unavailable", error: "HTTP 500 Internal Server Error" };
                case "pending":
                  return { ...base, status: "pending" };
                case "off-with-listed":
                  return { ...base, status: "off", listedCount: 2 };
                case "off-empty":
                  return { ...base, status: "off", listedCount: 0 };
              }
            });

            const status = acpSetupStatus(openCodeEntry, {
              enabled: true,
              registryId: "opencode",
              openCodeProviders: providers,
              openCodeTokenMiserEnabled: tokenMiserEnabled,
              openCodeModelCount: 12,
            });

            // Never shows an Account step for OpenCode; always shows Providers.
            expect(status.steps.some((step) => step.id === "account")).toBe(false);
            const providersStep = status.steps.find((step) => step.id === "providers");
            expect(providersStep).toBeDefined();

            // Ready step stays done (providers never block built-in models).
            expect(status.steps.find((step) => step.id === "ready")?.state).toBe("done");

            // Runtime step carries Token Miser fact iff enabled.
            const runtimeFacts = status.steps.find((step) => step.id === "runtime")?.facts ?? [];
            expect(runtimeFacts.includes("Token Miser plugin on")).toBe(tokenMiserEnabled);

            const hasHttpError = kinds.includes("http-401") || kinds.includes("http-500");
            const hasUsable = kinds.includes("ready") || kinds.includes("off-with-listed");
            if (hasHttpError) {
              expect(providersStep!.state).toBe("attention");
              expect(status.tone).toBe("warn");
              expect(status.dot).toBe("warn");
            } else if (kinds.length === 0) {
              expect(providersStep!.state).toBe("next");
              expect(status.label).toBe("Built-in models only");
              expect(status.tone).toBe("muted");
            } else if (hasUsable) {
              expect(providersStep!.state).toBe("done");
              expect(providersStep!.label).toBe(`${kinds.length} from PwrAgent`);
              expect(providersStep!.facts).toContain("plus OpenCode’s built-in models");
              if (kinds.includes("offline")) {
                expect(providersStep!.facts?.some((fact) => fact.endsWith(" offline"))).toBe(true);
              }
              expect(status.tone).toBe("ok");
            } else if (kinds.includes("offline")) {
              // Offline local servers stay done with an "offline" fact rather than escalating to attention.
              expect(providersStep!.state).toBe("done");
              expect(providersStep!.facts?.some((fact) => fact.endsWith(" offline"))).toBe(true);
            } else if (kinds.includes("pending")) {
              expect(providersStep!.state).toBe("unknown");
            } else {
              expect(providersStep!.state).toBe("next");
            }
          },
        ),
        { numRuns: 80 },
      );
    });
  });
});
