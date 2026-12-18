import fc from "fast-check";
import type {
  AcpAgentSettingsEntry,
  AcpRejectedAgentInstance,
  BackendSummary,
} from "@pwragent/shared/contracts/backend";
import type {
  DesktopCodexAuthProfileCandidate,
  DesktopCodexDiscoveryCandidate,
  DesktopSettingsSnapshot,
} from "@pwragent/shared/contracts/settings";
import type { ManagedRuntimeProgress } from "../../../../../shared/managed-runtime-progress";
import type { CodexLoginObservation } from "../harness-setup-status";

/** Synthetic provider reports for the harness Setup property tests. */

export const AUTH_ERROR = "json-rpc error (-32000): Authentication required: no auth method id provided";
export const KIMI_AUTH_ERROR = "json-rpc error (-32000): Authentication required";
export const QWEN_AUTH_ERROR =
  'json-rpc error (-32000): Authentication required: Use Qwen Code CLI to authenticate first.: {"authMethods":[{"id":"openai","name":"Use OpenAI API key"}]}';
export const GEMINI_AUTH_ERROR = "json-rpc error (-32000): Gemini API key is missing or not configured.";
export const GEMINI_CONSUMER_UNSUPPORTED =
  "Google ended Gemini CLI access for consumer Google accounts. Set up Antigravity in AI Providers, or run /auth in Gemini CLI to switch to an eligible Code Assist Standard or Enterprise account or a paid Gemini API key. After switching, click Check again in Setup.";

export type CodexSnapshot = DesktopSettingsSnapshot["models"]["codex"];

const maybe = <T>(arb: fc.Arbitrary<T>) => fc.option(arb, { nil: undefined });

const rejectedArb: fc.Arbitrary<AcpRejectedAgentInstance> = fc.record({
  command: fc.constantFrom("/usr/local/bin/agent", "C:\\tools\\agent.exe"),
  version: maybe(fc.constantFrom("0.21.0", "1.0.0")),
  source: fc.constantFrom("path" as const, "override" as const, "fallback" as const),
  reason: fc.constantFrom(
    "version-probe-failed" as const,
    "acp-probe-failed" as const,
    "acp-help-mismatch" as const,
    "probe-timed-out" as const,
  ),
}) as fc.Arbitrary<AcpRejectedAgentInstance>;

export const acpEntryArb: fc.Arbitrary<AcpAgentSettingsEntry> = fc.record({
  registryId: fc.constantFrom("grok", "gemini", "qwen", "kimi", "antigravity"),
  installed: fc.boolean(),
  installStatus: fc.constantFrom(
    "installed" as const,
    "not-installed" as const,
    "unavailable" as const,
    "install-failed" as const,
  ),
  authStatus: fc.constantFrom(
    "not-required" as const,
    "required" as const,
    "authenticated" as const,
    "failed" as const,
  ),
  activeCommand: maybe(fc.constantFrom("/usr/bin/agent", "/Users/me/bin/agent")),
  version: maybe(fc.constantFrom("1.0.0", "0.42.0")),
  lastDiscoveryError: maybe(fc.constantFrom(
    AUTH_ERROR,
    KIMI_AUTH_ERROR,
    QWEN_AUTH_ERROR,
    GEMINI_AUTH_ERROR,
    "Request timed out",
    "previous probe failed",
  )),
  lastError: maybe(fc.constantFrom(
    AUTH_ERROR,
    KIMI_AUTH_ERROR,
    QWEN_AUTH_ERROR,
    GEMINI_AUTH_ERROR,
    "could not verify ACP support",
  )),
  unavailableReason: maybe(fc.constantFrom(
    AUTH_ERROR,
    KIMI_AUTH_ERROR,
    QWEN_AUTH_ERROR,
    GEMINI_AUTH_ERROR,
    GEMINI_CONSUMER_UNSUPPORTED,
    "Sign in with Google to use this agent.",
  )),
  lastDiscoveredAt: maybe(fc.integer({ min: 1, max: 2_000_000_000_000 })),
  rejectedInstances: maybe(fc.array(rejectedArb, { maxLength: 2 })),
  incompatibleInstances: maybe(fc.array(rejectedArb, { maxLength: 1 })),
}).map((fields) => ({
  backendId: `acp:${fields.registryId}`,
  name: fields.registryId,
  authors: [],
  distributionKind: "local",
  distributionSource: fields.registryId,
  installable: false,
  verificationStatus: "not-applicable",
  ...fields,
}) as AcpAgentSettingsEntry);

export const claudeArb: fc.Arbitrary<BackendSummary["claude"]> = maybe(fc.record({
  executable: maybe(fc.constantFrom("/usr/local/bin/claude", "/Applications/PwrAgent.app/claude")),
  source: maybe(fc.constantFrom("system" as const, "bundled" as const)),
  version: maybe(fc.constantFrom("2.1.330")),
  authStatus: fc.constantFrom(
    "signed-in" as const,
    "sign-in-required" as const,
    "session-expired" as const,
    "unknown" as const,
  ),
  authMethod: maybe(fc.constantFrom(
    "api-key" as const,
    "claude-account" as const,
    "gateway" as const,
    "external" as const,
  )),
  gatewayUrl: maybe(fc.constantFrom("https://gateway.example.com")),
})) as fc.Arbitrary<BackendSummary["claude"]>;

const candidateArb: fc.Arbitrary<DesktopCodexDiscoveryCandidate> = fc.record({
  command: fc.constantFrom("/opt/homebrew/bin/codex", "/Users/me/bin/codex", "C:/tools/codex.cmd"),
  source: fc.constantFrom("env" as const, "config" as const, "path" as const, "application" as const),
  executable: fc.boolean(),
  selected: fc.boolean(),
  version: maybe(fc.constantFrom("0.130.0")),
  versionFailureReason: maybe(fc.constantFrom("version probe failed")),
  failureReason: maybe(fc.constantFrom("not executable")),
});

const profileArb: fc.Arbitrary<DesktopCodexAuthProfileCandidate> = fc.record({
  name: fc.constantFrom("", "work"),
  displayName: fc.constantFrom("System default", "work"),
  codexHome: fc.constantFrom("/Users/me/.codex", "/Users/me/.codex/profiles/work"),
  accountEmail: maybe(fc.constantFrom("someone@example.com")),
  source: fc.constantFrom("default" as const, "directory" as const),
  exists: fc.boolean(),
  selected: fc.boolean(),
  hasAuthFile: fc.boolean(),
  hasConfigFile: fc.boolean(),
  authenticationRequired: maybe(fc.boolean()),
});

/*
 * The same command can be listed more than once. @pwrdrvr/codex-discovery
 * dedupes its automatic candidates (PATH and install paths) by command, but
 * not the env override or the configured path, so one command appears at most
 * once per origin: env, config and automatic.
 */
const candidateOrigin = (source: DesktopCodexDiscoveryCandidate["source"]) =>
  source === "path" || source === "application" ? "auto" : source;

export const codexArb: fc.Arbitrary<CodexSnapshot> = fc.record({
  candidates: fc.uniqueArray(candidateArb, {
    maxLength: 3,
    selector: (candidate) => `${candidate.command}|${candidateOrigin(candidate.source)}`,
  }),
  pick: fc.option(fc.nat(), { nil: undefined }),
  // How main marks its pick. Live discovery flags the one entry it chose;
  // the cached last-known-good report keeps no flags, executable bit or
  // separate version failure, so main flags every entry for the chosen
  // command and reads executable from a missing failure.
  cached: fc.boolean(),
  error: maybe(fc.constantFrom("discovery failed")),
  path: fc.constantFrom("", "/Users/me/bin/codex"),
  pathSource: fc.constantFrom("default" as const, "config" as const, "env" as const),
  profiles: fc.array(profileArb, { maxLength: 2 }),
}).map(({ candidates, pick, cached, error, path, pathSource, profiles }) => {
  // Main names only a command it validated. Picking any entry, failed ones
  // included, also checks the renderer against a report it can't trust.
  const picked = pick !== undefined && candidates.length > 0
    ? candidates[pick % candidates.length]
    : undefined;
  const selectedCommand = picked?.command;
  return {
    path: { value: path, source: pathSource },
    discovery: {
      ...(selectedCommand ? { selectedCommand } : {}),
      candidates: candidates.map((candidate) => {
        if (!cached) return { ...candidate, selected: candidate === picked };
        const { versionFailureReason, ...recorded } = candidate;
        const failureReason = candidate.failureReason ?? versionFailureReason;
        return {
          ...recorded,
          failureReason,
          executable: !failureReason,
          selected: candidate.command === selectedCommand,
        };
      }),
      ...(error ? { error } : {}),
    },
    profiles: { profileRoot: "/Users/me/.codex/profiles", effectiveCodexHome: "/Users/me/.codex", profiles },
  } as unknown as CodexSnapshot;
});

export const codexBackendArb: fc.Arbitrary<BackendSummary | undefined> = maybe(fc.record({
  available: fc.boolean(),
  discoveryPending: maybe(fc.boolean()),
  unavailableReason: maybe(fc.constantFrom("Codex app-server exited.")),
}).map((fields) => ({ kind: "codex", id: "codex", ...fields }) as unknown as BackendSummary));

export const managedArb: fc.Arbitrary<ManagedRuntimeProgress | undefined> = maybe(fc.record({
  phase: fc.constantFrom(
    "idle" as const,
    "checking" as const,
    "downloading" as const,
    "verifying" as const,
    "ready" as const,
    "failed" as const,
  ),
  error: maybe(fc.constantFrom("download failed")),
}).map((fields) => ({ runtime: "codex", ...fields }) as unknown as ManagedRuntimeProgress));

export const loginArb: fc.Arbitrary<CodexLoginObservation | undefined> = maybe(fc.oneof(
  fc.constant<CodexLoginObservation>({ kind: "idle" }),
  fc.constant<CodexLoginObservation>({ kind: "signed-out" }),
  fc.constant<CodexLoginObservation>({ kind: "starting" }),
  fc.constant<CodexLoginObservation>({ kind: "waiting" }),
  fc.boolean().map((signIn): CodexLoginObservation => ({ kind: "checking", signIn })),
  fc.constant<CodexLoginObservation>({ kind: "ok", email: "someone@example.com" }),
  fc.constant<CodexLoginObservation>({ kind: "error", detail: "codex login exited 1" }),
));

