import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { MessagingBindingRecord } from "@pwragent/messaging-interface";
import {
  MESSAGING_TOOL_UPDATE_MODES,
  type MessagingToolUpdateMode,
} from "@pwragent/shared/contracts/messaging";
import {
  DEFAULT_MERGE_CONFLICT_WORKFLOW,
  type DesktopSettingsConfigPatch,
} from "@pwragent/shared/contracts/settings";
import {
  applyDesktopSettingsPatch,
  parseDesktopSettingsToml,
  readGithubEnterpriseHostsSetting,
  retireLegacyDesktopSettings,
  type DesktopSettingsConfig,
} from "../settings/desktop-config";
import { DesktopConfigStore } from "../settings/config-store/desktop-config-store";
import { DesktopSettingsService } from "../settings/desktop-settings-service";
import { MemoryDesktopSecretStore } from "../settings/desktop-secret-store";
import { DurableConfigSnapshotStore } from "../storage/durable-config-snapshot-store";
import { resolveMessagingToolUpdateMode } from "../messaging/core/messaging-status-card";
import { openInMemoryStateDb } from "./sqlite-test-utils";

vi.mock("@pwrdrvr/codex-discovery", async (importOriginal) => {
  const { stubbedCodexDiscovery } = await import(
    "./helpers/codex-discovery-stub"
  );
  return stubbedCodexDiscovery(
    await importOriginal<typeof import("@pwrdrvr/codex-discovery")>(),
  );
});

const tempDirs: string[] = [];
const ACK_TOML = `[general.messaging_acknowledgment]\nacknowledged_at = "2026-12-01T00:00:00.000Z"\nproviders = []\n`;
const VALID_API_KEY_ID = "ak_12345678";
const VALID_MATHOS_TEAM = "o-01234567-89ab-cdef-0123-456789abcdef";

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function tempConfigPath(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pwragent-cfg-audit-"));
  tempDirs.push(dir);
  return path.join(dir, "config.toml");
}

function writeAndParse(
  patch: DesktopSettingsConfigPatch,
  initialToml = "",
): { text: string; config: DesktopSettingsConfig } {
  const configPath = tempConfigPath();
  if (initialToml) fs.writeFileSync(configPath, initialToml, "utf8");
  const written = applyDesktopSettingsPatch(configPath, patch);
  const config = parseDesktopSettingsToml(written.text, configPath);
  return { text: written.text, config };
}

type IsolatedCase = {
  name: string;
  patch: DesktopSettingsConfigPatch;
  initialToml?: string;
  read: (config: DesktopSettingsConfig) => unknown;
  expected: unknown;
};

const ISOLATED_FIELD_CASES: IsolatedCase[] = [
  // --- general ---
  { name: "general.confirmQuitWithInProgressThreads=false", patch: { general: { confirmQuitWithInProgressThreads: false } }, read: (c) => c.general?.confirmQuitWithInProgressThreads, expected: false },
  { name: "general.attentionPromoteOnTurnEnd=false", patch: { general: { attentionPromoteOnTurnEnd: false } }, read: (c) => c.general?.attentionPromoteOnTurnEnd, expected: false },
  { name: "general.pinnedThreadsOnTop=false", patch: { general: { pinnedThreadsOnTop: false } }, read: (c) => c.general?.pinnedThreadsOnTop, expected: false },
  { name: "general.autoFixReviews=false", patch: { general: { autoFixReviews: false } }, read: (c) => c.general?.autoFixReviews, expected: false },
  { name: "general.followUpBehavior=queue", patch: { general: { followUpBehavior: "queue" } }, read: (c) => c.general?.followUpBehavior, expected: "queue" },
  { name: "general.passSetupVariablesToAgents=true", patch: { general: { passSetupVariablesToAgents: true } }, read: (c) => c.general?.passSetupVariablesToAgents, expected: true },
  { name: "general.interactiveSvgSkipNotice=true", patch: { general: { interactiveSvgSkipNotice: true } }, read: (c) => c.general?.interactiveSvgSkipNotice, expected: true },
  { name: "general.interactiveSvgAutoOpen=false", patch: { general: { interactiveSvgAutoOpen: false } }, read: (c) => c.general?.interactiveSvgAutoOpen, expected: false },
  { name: "general.htmlPreviewRunScripts=true", patch: { general: { htmlPreviewRunScripts: true } }, read: (c) => c.general?.htmlPreviewRunScripts, expected: true },
  { name: "general.mcpGatewayEnabled=false", patch: { general: { mcpGatewayEnabled: false } }, read: (c) => c.general?.mcpGatewayEnabled, expected: false },
  { name: "general.pdfAnalysisEnabled=false", patch: { general: { pdfAnalysisEnabled: false } }, read: (c) => c.general?.pdfAnalysisEnabled, expected: false },
  { name: "general.turnRecovery.rateLimitAutoContinue=false", patch: { general: { turnRecovery: { rateLimitAutoContinue: false } } }, read: (c) => c.general?.turnRecovery?.rateLimitAutoContinue, expected: false },
  { name: "general.turnRecovery.transientErrorAutoRetry=false", patch: { general: { turnRecovery: { transientErrorAutoRetry: false } } }, read: (c) => c.general?.turnRecovery?.transientErrorAutoRetry, expected: false },
  { name: "general.developerMode=true", patch: { general: { developerMode: true } }, read: (c) => c.general?.developerMode, expected: true },
  { name: "general.hotCpuProfilingEnabled=true", patch: { general: { hotCpuProfilingEnabled: true } }, read: (c) => c.general?.hotCpuProfilingEnabled, expected: true },
  { name: "general.hotCpuProfilingStartDelayMs=10000", patch: { general: { hotCpuProfilingStartDelayMs: 10_000 } }, read: (c) => c.general?.hotCpuProfilingStartDelayMs, expected: 10_000 },
  { name: "general.hotCpuProfilingCaptureRules", patch: { general: { hotCpuProfilingCaptureRules: { highEnabled: true, highMode: "spike", spike: { thresholdPercent: 180, durationMs: 2_000 }, sustained: { thresholdPercent: 110, durationMs: 10_000 }, slowburn: { enabled: true, thresholdPercent: 45, durationMs: 30_000 } } } }, read: (c) => c.general?.hotCpuProfilingCaptureRules?.highMode, expected: "spike" },
  { name: "general.hotCpuProfilingTriggerMode=slowburn", patch: { general: { hotCpuProfilingTriggerMode: "slowburn" } }, read: (c) => c.general?.hotCpuProfilingTriggerMode, expected: "slowburn" },
  { name: "general.hotCpuProfilingSlowburnThresholdPercent=45", patch: { general: { hotCpuProfilingSlowburnThresholdPercent: 45 } }, read: (c) => c.general?.hotCpuProfilingSlowburnThresholdPercent, expected: 45 },
  { name: "general.hotCpuProfilingCaptureChromiumTrace=true", patch: { general: { hotCpuProfilingCaptureChromiumTrace: true } }, read: (c) => c.general?.hotCpuProfilingCaptureChromiumTrace, expected: true },
  { name: "general.hotCpuProfilingCaptureHeapSnapshot=true", patch: { general: { hotCpuProfilingCaptureHeapSnapshot: true } }, read: (c) => c.general?.hotCpuProfilingCaptureHeapSnapshot, expected: true },
  { name: "general.hotCpuProfilingHeapSnapshotLimit=3", patch: { general: { hotCpuProfilingHeapSnapshotLimit: 3 } }, read: (c) => c.general?.hotCpuProfilingHeapSnapshotLimit, expected: 3 },
  { name: "general.notificationsEnabled=false", patch: { general: { notificationsEnabled: false } }, read: (c) => c.general?.notificationsEnabled, expected: false },
  { name: "general.toolOutputAlerts.outputCapHitsEnabled=false", patch: { general: { toolOutputAlerts: { outputCapHitsEnabled: false } } }, read: (c) => c.general?.toolOutputAlerts?.outputCapHitsEnabled, expected: false },
  { name: "general.toolOutputAlerts.repeatedLargeOutputsEnabled=false", patch: { general: { toolOutputAlerts: { repeatedLargeOutputsEnabled: false } } }, read: (c) => c.general?.toolOutputAlerts?.repeatedLargeOutputsEnabled, expected: false },
  { name: "general.toolOutputAlerts.repeatedLargeOutputMinimumCalls=5", patch: { general: { toolOutputAlerts: { repeatedLargeOutputMinimumCalls: 5 } } }, read: (c) => c.general?.toolOutputAlerts?.repeatedLargeOutputMinimumCalls, expected: 5 },
  { name: "general.toolOutputAlerts.repeatedLargeOutputMinimumPercent=35", patch: { general: { toolOutputAlerts: { repeatedLargeOutputMinimumPercent: 35 } } }, read: (c) => c.general?.toolOutputAlerts?.repeatedLargeOutputMinimumPercent, expected: 35 },
  { name: "general.toolOutputAlerts.monitorJobSuggestionsEnabled=false", patch: { general: { toolOutputAlerts: { monitorJobSuggestionsEnabled: false } } }, read: (c) => c.general?.toolOutputAlerts?.monitorJobSuggestionsEnabled, expected: false },
  { name: "general.toolOutputAlerts.repeatedQueuedChecksEnabled=false", patch: { general: { toolOutputAlerts: { repeatedQueuedChecksEnabled: false } } }, read: (c) => c.general?.toolOutputAlerts?.repeatedQueuedChecksEnabled, expected: false },
  { name: "general.spendAlerts.activeTurnSpendEnabled=true", patch: { general: { spendAlerts: { activeTurnSpendEnabled: true } } }, read: (c) => c.general?.spendAlerts?.activeTurnSpendEnabled, expected: true },
  { name: "general.spendAlerts.activeTurnSpendThresholdUsd=12.5", patch: { general: { spendAlerts: { activeTurnSpendThresholdUsd: 12.5 } } }, read: (c) => c.general?.spendAlerts?.activeTurnSpendThresholdUsd, expected: 12.5 },
  { name: "general.spendAlerts.threadSpendEnabled=true", patch: { general: { spendAlerts: { threadSpendEnabled: true } } }, read: (c) => c.general?.spendAlerts?.threadSpendEnabled, expected: true },
  { name: "general.spendAlerts.threadSpendThresholdUsd=40", patch: { general: { spendAlerts: { threadSpendThresholdUsd: 40 } } }, read: (c) => c.general?.spendAlerts?.threadSpendThresholdUsd, expected: 40 },
  { name: "general.agentNotifications.maxPerThreadPerDay=4", patch: { general: { agentNotifications: { maxPerThreadPerDay: 4 } } }, read: (c) => c.general?.agentNotifications?.maxPerThreadPerDay, expected: 4 },
  { name: "general.agentNotifications.maxPerProfilePerDay=15", patch: { general: { agentNotifications: { maxPerProfilePerDay: 15 } } }, read: (c) => c.general?.agentNotifications?.maxPerProfilePerDay, expected: 15 },
  { name: "general.agentNotifications.maxScheduledPerThread=6", patch: { general: { agentNotifications: { maxScheduledPerThread: 6 } } }, read: (c) => c.general?.agentNotifications?.maxScheduledPerThread, expected: 6 },
  { name: "general.appearance.theme=dark", patch: { general: { appearance: { theme: "dark" } } }, read: (c) => c.general?.appearance?.theme, expected: "dark" },
  { name: "general.appearance.darkTheme=catppuccin-mocha", patch: { general: { appearance: { darkTheme: "catppuccin-mocha" } } }, read: (c) => c.general?.appearance?.darkTheme, expected: "catppuccin-mocha" },
  { name: "general.appearance.lightTheme=catppuccin-latte", patch: { general: { appearance: { lightTheme: "catppuccin-latte" } } }, read: (c) => c.general?.appearance?.lightTheme, expected: "catppuccin-latte" },
  { name: "general.appearance.themedDockIcon=false", patch: { general: { appearance: { themedDockIcon: false } } }, read: (c) => c.general?.appearance?.themedDockIcon, expected: false },
  { name: "general.appearance.terminalMinimumContrast=true", patch: { general: { appearance: { terminalMinimumContrast: true } } }, read: (c) => c.general?.appearance?.terminalMinimumContrast, expected: true },
  { name: "general.appearance.calmMotion=true", patch: { general: { appearance: { calmMotion: true } } }, read: (c) => c.general?.appearance?.calmMotion, expected: true },
  { name: "general.appearance.density=compact", patch: { general: { appearance: { density: "compact" } } }, read: (c) => c.general?.appearance?.density, expected: "compact" },
  { name: "general.appearance.sidebarTextSize=lg", patch: { general: { appearance: { sidebarTextSize: "lg" } } }, read: (c) => c.general?.appearance?.sidebarTextSize, expected: "lg" },
  { name: "general.appearance.transcriptTextSize=sm", patch: { general: { appearance: { transcriptTextSize: "sm" } } }, read: (c) => c.general?.appearance?.transcriptTextSize, expected: "sm" },
  { name: "general.appearance.contextMoon=lunar-cycle", patch: { general: { appearance: { contextMoon: "lunar-cycle" } } }, read: (c) => c.general?.appearance?.contextMoon, expected: "lunar-cycle" },
  { name: "general.appearance.terminalDock=right", patch: { general: { appearance: { terminalDock: "right" } } }, read: (c) => c.general?.appearance?.terminalDock, expected: "right" },
  { name: "general.appearance.fonts.interfaceFamily", patch: { general: { appearance: { fonts: { interfaceFamily: "Inter" } } } }, read: (c) => c.general?.appearance?.fonts?.interfaceFamily, expected: "Inter" },
  { name: "general.appearance.fonts.editorFamily", patch: { general: { appearance: { fonts: { editorFamily: "JetBrains Mono" } } } }, read: (c) => c.general?.appearance?.fonts?.editorFamily, expected: "JetBrains Mono" },
  { name: "general.appearance.fonts.interfaceWeight=bold", patch: { general: { appearance: { fonts: { interfaceWeight: "bold" } } } }, read: (c) => c.general?.appearance?.fonts?.interfaceWeight, expected: "bold" },
  { name: "general.appearance.fonts.interfaceTextSize=lg", patch: { general: { appearance: { fonts: { interfaceTextSize: "lg" } } } }, read: (c) => c.general?.appearance?.fonts?.interfaceTextSize, expected: "lg" },
  { name: "general.appearance.fonts.editorWeight=bold", patch: { general: { appearance: { fonts: { editorWeight: "bold" } } } }, read: (c) => c.general?.appearance?.fonts?.editorWeight, expected: "bold" },
  { name: "general.appearance.fonts.editorTextSize=sm", patch: { general: { appearance: { fonts: { editorTextSize: "sm" } } } }, read: (c) => c.general?.appearance?.fonts?.editorTextSize, expected: "sm" },
  { name: "general.markdown.incrementalRendering=true", patch: { general: { markdown: { incrementalRendering: true } } }, read: (c) => c.general?.markdown?.incrementalRendering, expected: true },
  { name: "general.markdown.mathRendering=false", patch: { general: { markdown: { mathRendering: false } } }, read: (c) => c.general?.markdown?.mathRendering, expected: false },
  { name: "general.codexProfileModel=isolated", patch: { general: { codexProfileModel: "isolated" } }, read: (c) => c.general?.codexProfileModel, expected: "isolated" },
  { name: "general.messagingAcknowledgment", patch: { general: { messagingAcknowledgment: { acknowledgedAt: "2026-12-20T00:00:00.000Z", providers: ["telegram"] } } }, read: (c) => c.general?.messagingAcknowledgment, expected: { acknowledgedAt: "2026-12-20T00:00:00.000Z", providers: ["telegram"] } },

  // --- onboarding ---
  { name: "onboarding.completed=true", patch: { onboarding: { completed: true } }, read: (c) => c.onboarding?.completed, expected: true },
  { name: "onboarding.completedSource=wizard", patch: { onboarding: { completedSource: "wizard" } }, read: (c) => c.onboarding?.completedSource, expected: "wizard" },

  // --- research ---
  { name: "research.source=bridge", patch: { research: { source: "bridge" } }, read: (c) => c.research?.source, expected: "bridge" },
  { name: "research.harness", patch: { research: { harness: { command: "/usr/local/bin/harness", args: ["--flag"], endpoint: "https://example.com/api", model: "m1", apiKeyEnv: "MY_KEY" } } }, read: (c) => c.research?.harness, expected: { command: "/usr/local/bin/harness", args: ["--flag"], endpoint: "https://example.com/api", model: "m1", apiKeyEnv: "MY_KEY" } },
  { name: "research.mathos", patch: { research: { mathos: { team: VALID_MATHOS_TEAM, origin: "https://custom.mathos.example", apiKeyId: VALID_API_KEY_ID } } }, read: (c) => c.research?.mathos, expected: { team: VALID_MATHOS_TEAM, origin: "https://custom.mathos.example", apiKeyId: VALID_API_KEY_ID } },

  // --- apiKeys ---
  {
    name: "apiKeys.keys",
    patch: {
      apiKeys: {
        keys: [{
          id: VALID_API_KEY_ID,
          provider: "openai",
          name: "Primary",
          fingerprint: "sk-...1234",
          valueSha256Prefix: "abcdef01",
          allowedFeatures: ["openai_decisions"],
          createdAt: "2026-12-01T00:00:00.000Z",
          updatedAt: "2026-12-01T00:00:00.000Z",
        }],
      },
    },
    read: (c) => c.apiKeys?.keys?.[0]?.id,
    expected: VALID_API_KEY_ID,
  },

  // --- experimental ---
  { name: "experimental.fullAccessRiskWarningDismissed=true", patch: { experimental: { fullAccessRiskWarningDismissed: true } }, read: (c) => c.experimental?.fullAccessRiskWarningDismissed, expected: true },
  { name: "experimental.threadPricingSummary=false", patch: { experimental: { threadPricingSummary: false } }, read: (c) => c.experimental?.threadPricingSummary, expected: false },
  { name: "experimental.threadPricingDisplayUsd=false", patch: { experimental: { threadPricingDisplayUsd: false } }, read: (c) => c.experimental?.threadPricingDisplayUsd, expected: false },
  { name: "experimental.threadPricingDisplayCodexCredits=true", patch: { experimental: { threadPricingDisplayCodexCredits: true } }, read: (c) => c.experimental?.threadPricingDisplayCodexCredits, expected: true },
  { name: "experimental.tokenMiserEnabled=true", patch: { experimental: { tokenMiserEnabled: true } }, read: (c) => c.experimental?.tokenMiserEnabled, expected: true },
  { name: "experimental.tokenMiserBoundedCommands=true", patch: { experimental: { tokenMiserBoundedCommands: true } }, read: (c) => c.experimental?.tokenMiserBoundedCommands, expected: true },
  { name: "experimental.tokenMiserGate=local", patch: { experimental: { tokenMiserGate: "local" } }, read: (c) => c.experimental?.tokenMiserGate, expected: "local" },
  { name: "experimental.tokenMiserSummarizer=configured", patch: { experimental: { tokenMiserSummarizer: "configured" } }, read: (c) => c.experimental?.tokenMiserSummarizer, expected: "configured" },
  { name: "experimental.tokenMiserDefaultEnabled=true", patch: { experimental: { tokenMiserDefaultEnabled: true } }, read: (c) => c.experimental?.tokenMiserDefaultEnabled, expected: true },
  { name: "experimental.codexAgentToolsMcp=true", patch: { experimental: { codexAgentToolsMcp: true } }, read: (c) => c.experimental?.codexAgentToolsMcp, expected: true },
  { name: "experimental.codexAgentToolsNativeIpc=true", patch: { experimental: { codexAgentToolsNativeIpc: true } }, read: (c) => c.experimental?.codexAgentToolsNativeIpc, expected: true },
  { name: "experimental.researchEnabled=true", patch: { experimental: { researchEnabled: true } }, read: (c) => c.experimental?.researchEnabled, expected: true },
  { name: "experimental.fileOutlineEnabled=true", patch: { experimental: { fileOutlineEnabled: true } }, read: (c) => c.experimental?.fileOutlineEnabled, expected: true },
  { name: "experimental.tokenMiserFocusedSummariesEnabled=true", patch: { experimental: { tokenMiserFocusedSummariesEnabled: true } }, read: (c) => c.experimental?.tokenMiserFocusedSummariesEnabled, expected: true },
  { name: "experimental.tokenMiserPollingReviewsEnabled=true", patch: { experimental: { tokenMiserPollingReviewsEnabled: true } }, read: (c) => c.experimental?.tokenMiserPollingReviewsEnabled, expected: true },
  { name: "experimental.tokenMiserDiagnosticsEnabled=true", patch: { experimental: { tokenMiserDiagnosticsEnabled: true } }, read: (c) => c.experimental?.tokenMiserDiagnosticsEnabled, expected: true },
  { name: "experimental.codexDefaultModeRequestUserInput=true", patch: { experimental: { codexDefaultModeRequestUserInput: true } }, read: (c) => c.experimental?.codexDefaultModeRequestUserInput, expected: true },
  { name: "experimental.codexSkillQuestionsWarningDismissed=true", patch: { experimental: { codexSkillQuestionsWarningDismissed: true } }, read: (c) => c.experimental?.codexSkillQuestionsWarningDismissed, expected: true },
  { name: "experimental.codexConfigWarningsDismissed", patch: { experimental: { codexConfigWarningsDismissed: ["warn-a"] } }, read: (c) => c.experimental?.codexConfigWarningsDismissed, expected: ["warn-a"] },
  { name: "experimental.addCodexConfigWarningDismissal", patch: { experimental: { addCodexConfigWarningDismissal: "warn-b" } }, read: (c) => c.experimental?.codexConfigWarningsDismissed, expected: ["warn-b"] },
  { name: "experimental.managedReview=true", patch: { experimental: { managedReview: true } }, read: (c) => c.experimental?.managedReview, expected: true },

  // --- imageUploads ---
  { name: "imageUploads.pastedImageMaxPatches=1200", patch: { imageUploads: { pastedImageMaxPatches: 1200 } }, read: (c) => c.imageUploads?.pastedImageMaxPatches, expected: 1200 },

  // --- observability ---
  { name: "observability.otlpEnabled=true", patch: { observability: { otlpEnabled: true } }, read: (c) => c.observability?.otlpEnabled, expected: true },
  { name: "observability.otlpEndpoint=loopback", patch: { observability: { otlpEndpoint: "http://127.0.0.1:4318" } }, read: (c) => c.observability?.otlpEndpoint, expected: "http://127.0.0.1:4318" },
  { name: "observability.otlpIntervalMs=30000", patch: { observability: { otlpIntervalMs: 30_000 } }, read: (c) => c.observability?.otlpIntervalMs, expected: 30_000 },

  // --- updates ---
  { name: "updates.channel=prerelease", patch: { updates: { channel: "prerelease" } }, read: (c) => c.updates?.channel, expected: "prerelease" },
  { name: "updates.train=beta", patch: { updates: { train: "beta" } }, read: (c) => c.updates?.train, expected: "beta" },

  // --- integratedTerminal ---
  { name: "integratedTerminal.windowsShell=pwsh", patch: { integratedTerminal: { windowsShell: "pwsh" } }, read: (c) => c.integratedTerminal?.windowsShell, expected: "pwsh" },

  // --- network ---
  { name: "network.proxy.mode=manual", patch: { network: { proxy: { mode: "manual" } } }, read: (c) => c.network?.proxy?.mode, expected: "manual" },
  { name: "network.proxy.httpProxy", patch: { network: { proxy: { httpProxy: "http://proxy.local:8080" } } }, read: (c) => c.network?.proxy?.httpProxy, expected: "http://proxy.local:8080" },
  { name: "network.proxy.httpsProxy", patch: { network: { proxy: { httpsProxy: "http://proxy.local:8443" } } }, read: (c) => c.network?.proxy?.httpsProxy, expected: "http://proxy.local:8443" },
  { name: "network.proxy.allProxy", patch: { network: { proxy: { allProxy: "socks5://proxy.local:1080" } } }, read: (c) => c.network?.proxy?.allProxy, expected: "socks5://proxy.local:1080" },
  { name: "network.proxy.noProxy", patch: { network: { proxy: { noProxy: ["internal.corp"] } } }, read: (c) => c.network?.proxy?.noProxy, expected: ["internal.corp"] },

  // --- factory ---
  { name: "factory.requireExactHeadReview=false", patch: { factory: { requireExactHeadReview: false } }, read: (c) => c.factory?.requireExactHeadReview, expected: false },
  { name: "factory.projectTracking", patch: { factory: { projectTracking: { projectKey: "directory:/tmp/repo-a", tracked: true } } }, read: (c) => c.factory?.tracking?.["directory:/tmp/repo-a"], expected: true },
  { name: "factory.projectPolicy", patch: { factory: { projectPolicy: { projectKey: "directory:/tmp/repo-a", patch: { worktreePoolSize: 3, autopilotMode: "observe" } } } }, read: (c) => c.factory?.projectPolicies?.["directory:/tmp/repo-a"]?.worktreePoolSize, expected: 3 },
  { name: "factory.projectWorkflow", patch: { factory: { projectWorkflow: { projectKey: "directory:/tmp/repo-a", assignment: { workflowId: "pr-late" } } } }, read: (c) => c.factory?.workflowLibrary?.assignments?.["directory:/tmp/repo-a"]?.workflowId, expected: "pr-late" },
  { name: "factory.workflowLibrary", patch: { factory: { workflowLibrary: { workflows: [], snippets: [{ id: "snip-1", name: "Check", scope: "profile", text: "Run checks", revision: 1 }], assignments: {} } } }, read: (c) => c.factory?.workflowLibrary?.snippets?.[0]?.id, expected: "snip-1" },
  { name: "factory.refineryAssignment", patch: { factory: { refineryAssignment: { repositoryKey: "github.com/pwrdrvr/pwragent", mode: "pinned", hostInstanceId: "inst-1", epoch: 2, updatedAt: 1_700_000_000_000 } } }, read: (c) => c.factory?.refineryAssignments?.["github.com/pwrdrvr/pwragent"]?.mode, expected: "pinned" },
  { name: "factory.enrollment", patch: { factory: { enrollment: { managers: ["pwr_a"], grants: ["track_project"], dailySpendUsd: 5 } } }, read: (c) => c.factory?.enrollment, expected: { managers: ["pwr_a"], grants: ["track_project"], dailySpendUsd: 5 } },

  // --- ui ---
  { name: "ui.sidebarHidden=true", patch: { ui: { sidebarHidden: true } }, read: (c) => c.ui?.sidebarHidden, expected: true },
  { name: "ui.contextRailPinned=false", patch: { ui: { contextRailPinned: false } }, read: (c) => c.ui?.contextRailPinned, expected: false },
  { name: "ui.projectIndexHidden=true", patch: { ui: { projectIndexHidden: true } }, read: (c) => c.ui?.projectIndexHidden, expected: true },
  { name: "ui.projectIndexWidth=320", patch: { ui: { projectIndexWidth: 320 } }, read: (c) => c.ui?.projectIndexWidth, expected: 320 },
  { name: "ui.activeContextTab=files", patch: { ui: { activeContextTab: "files" } }, read: (c) => c.ui?.activeContextTab, expected: "files" },
  { name: "ui.editedFilesDock=bottom", patch: { ui: { editedFilesDock: "bottom" } }, read: (c) => c.ui?.editedFilesDock, expected: "bottom" },
  { name: "ui.actionRunsDock=bottom", patch: { ui: { actionRunsDock: "bottom" } }, read: (c) => c.ui?.actionRunsDock, expected: "bottom" },
  { name: "ui.launchpadConnectionsDock=bottom", patch: { ui: { launchpadConnectionsDock: "bottom" } }, read: (c) => c.ui?.launchpadConnectionsDock, expected: "bottom" },
  { name: "ui.threadPortsDock=bottom", patch: { ui: { threadPortsDock: "bottom" } }, read: (c) => c.ui?.threadPortsDock, expected: "bottom" },
  { name: "ui.logs.wrap=false", patch: { ui: { logs: { wrap: false } } }, read: (c) => c.ui?.logs?.wrap, expected: false },
  { name: "ui.logs.searchMode=highlight", patch: { ui: { logs: { searchMode: "highlight" } } }, read: (c) => c.ui?.logs?.searchMode, expected: "highlight" },
  { name: "ui.logs.contextLines=5", patch: { ui: { logs: { contextLines: 5 } } }, read: (c) => c.ui?.logs?.contextLines, expected: 5 },
  { name: "ui.logs.includeDiagnostics=false", patch: { ui: { logs: { includeDiagnostics: false } } }, read: (c) => c.ui?.logs?.includeDiagnostics, expected: false },
  { name: "ui.logs.levels=[error]", patch: { ui: { logs: { levels: ["error"] } } }, read: (c) => c.ui?.logs?.levels, expected: ["error"] },

  // --- federation ---
  { name: "federation.mode=gateway", patch: { federation: { mode: "gateway" } }, read: (c) => c.federation?.mode, expected: "gateway" },
  { name: "federation.protocolMode=force_legacy", patch: { federation: { protocolMode: "force_legacy" } }, read: (c) => c.federation?.protocolMode, expected: "force_legacy" },
  { name: "federation.memberRole=contained", patch: { federation: { memberRole: "contained" } }, read: (c) => c.federation?.memberRole, expected: "contained" },
  { name: "federation.instanceLabel", patch: { federation: { instanceLabel: "Lab-Box" } }, read: (c) => c.federation?.instanceLabel, expected: "Lab-Box" },
  { name: "federation.instanceNotes", patch: { federation: { instanceNotes: "Notes here" } }, read: (c) => c.federation?.instanceNotes, expected: "Notes here" },
  { name: "federation.listenHost", patch: { federation: { listenHost: "127.0.0.1" } }, read: (c) => c.federation?.listenHost, expected: "127.0.0.1" },
  { name: "federation.listenPort", patch: { federation: { listenPort: 9443 } }, read: (c) => c.federation?.listenPort, expected: 9443 },
  { name: "federation.compressionEnabled=false", patch: { federation: { compressionEnabled: false } }, read: (c) => c.federation?.compressionEnabled, expected: false },
  { name: "federation.resourceCheckoutsEnabled=false", patch: { federation: { resourceCheckoutsEnabled: false } }, read: (c) => c.federation?.resourceCheckoutsEnabled, expected: false },
  { name: "federation.allowRemoteShells=true", patch: { federation: { allowRemoteShells: true } }, read: (c) => c.federation?.allowRemoteShells, expected: true },
  { name: "federation.allowPortForwarding=true", patch: { federation: { allowPortForwarding: true } }, read: (c) => c.federation?.allowPortForwarding, expected: true },
  { name: "federation.allowFilePush=true", patch: { federation: { allowFilePush: true } }, read: (c) => c.federation?.allowFilePush, expected: true },
  { name: "federation.allowFilePull=true", patch: { federation: { allowFilePull: true } }, read: (c) => c.federation?.allowFilePull, expected: true },
  { name: "federation.allowFilePullOutsideThreadDirectories=true", patch: { federation: { allowFilePullOutsideThreadDirectories: true } }, read: (c) => c.federation?.allowFilePullOutsideThreadDirectories, expected: true },
  { name: "federation.filePushDirectory", patch: { federation: { filePushDirectory: "/tmp/incoming" } }, read: (c) => c.federation?.filePushDirectory, expected: "/tmp/incoming" },
  { name: "federation.publicUrl", patch: { federation: { publicUrl: "https://fed.example.com" } }, read: (c) => c.federation?.publicUrl, expected: "https://fed.example.com" },
  { name: "federation.gatewayUrl", patch: { federation: { gatewayUrl: "wss://gw.example.com" } }, read: (c) => c.federation?.gatewayUrl, expected: "wss://gw.example.com" },
  { name: "federation.gatewayEndpoints", patch: { federation: { gatewayEndpoints: ["wss://gw1.example.com"] } }, read: (c) => c.federation?.gatewayEndpoints, expected: ["wss://gw1.example.com"] },
  { name: "federation.advertisedEndpoints", patch: { federation: { advertisedEndpoints: ["wss://adv1.example.com"] } }, read: (c) => c.federation?.advertisedEndpoints, expected: ["wss://adv1.example.com"] },
  { name: "federation.directConnections=true", patch: { federation: { directConnections: true } }, read: (c) => c.federation?.directConnections, expected: true },
  { name: "federation.pwrdrvrConnectRoute=first", patch: { federation: { pwrdrvrConnectRoute: "first" } }, read: (c) => c.federation?.pwrdrvrConnectRoute, expected: "first" },
  { name: "federation.pwrdrvrConnectPhones=true", patch: { federation: { pwrdrvrConnectPhones: true } }, read: (c) => c.federation?.pwrdrvrConnectPhones, expected: true },
  { name: "federation.vpnPreference=prefer", patch: { federation: { vpnPreference: "prefer" } }, read: (c) => c.federation?.vpnPreference, expected: "prefer" },
  { name: "federation.vpnPreference=avoid", patch: { federation: { vpnPreference: "avoid" } }, read: (c) => c.federation?.vpnPreference, expected: "avoid" },
  { name: "federation.cloudflareEndpoint", patch: { federation: { cloudflareEndpoint: "https://cf.example.com" } }, read: (c) => c.federation?.cloudflareEndpoint, expected: "https://cf.example.com" },
  { name: "federation.cloudflareMtlsEnabled=true", patch: { federation: { cloudflareMtlsEnabled: true } }, read: (c) => c.federation?.cloudflareMtlsEnabled, expected: true },
  { name: "federation.cloudflareAccessServiceAuthEnabled=true", patch: { federation: { cloudflareAccessServiceAuthEnabled: true } }, read: (c) => c.federation?.cloudflareAccessServiceAuthEnabled, expected: true },
  { name: "federation.cloudflareAccessOAuthEnabled=true", patch: { federation: { cloudflareAccessOAuthEnabled: true } }, read: (c) => c.federation?.cloudflareAccessOAuthEnabled, expected: true },
  { name: "federation.cloudflareGatewayEnabled=true", patch: { federation: { cloudflareGatewayEnabled: true } }, read: (c) => c.federation?.cloudflareGatewayEnabled, expected: true },
  { name: "federation.outpostModelProxies", patch: { federation: { outpostModelProxies: [{ id: "local-proxy", name: "Local Proxy", authorizedPeerId: "peer-1", upstreamUrl: "https://api.example.com/v1" }] } }, read: (c) => c.federation?.outpostModelProxies?.[0]?.id, expected: "local-proxy" },

  // --- messaging ---
  { name: "messaging.enabled=false", patch: { messaging: { enabled: false } }, read: (c) => c.messaging?.enabled, expected: false },
  { name: "messaging.allowFullAccessEscalation=false", patch: { messaging: { allowFullAccessEscalation: false } }, read: (c) => c.messaging?.allowFullAccessEscalation, expected: false },
  { name: "messaging.allowFullAccessThreadResume=false", patch: { messaging: { allowFullAccessThreadResume: false } }, read: (c) => c.messaging?.allowFullAccessThreadResume, expected: false },
  { name: "messaging.fullAccessWarning=always", patch: { messaging: { fullAccessWarning: "always" } }, read: (c) => c.messaging?.fullAccessWarning, expected: "always" },
  { name: "messaging.inputDebounceMs=750", patch: { messaging: { inputDebounceMs: 750 } }, read: (c) => c.messaging?.inputDebounceMs, expected: 750 },
  { name: "messaging.toolUpdateMode=show_none", patch: { messaging: { toolUpdateMode: "show_none" } }, read: (c) => c.messaging?.toolUpdateMode, expected: "show_none" },
  { name: "messaging.managerToolUpdateMode=show_all", patch: { messaging: { managerToolUpdateMode: "show_all" } }, read: (c) => c.messaging?.managerToolUpdateMode, expected: "show_all" },
  { name: "messaging.showStreamingOption=true", patch: { messaging: { showStreamingOption: true } }, read: (c) => c.messaging?.showStreamingOption, expected: true },
  { name: "messaging.attachments.imageProfile=high", patch: { messaging: { attachments: { imageProfile: "high" } } }, read: (c) => c.messaging?.attachments?.imageProfile, expected: "high" },
  { name: "messaging.attachments.pdfProfile=low", patch: { messaging: { attachments: { pdfProfile: "low" } } }, read: (c) => c.messaging?.attachments?.pdfProfile, expected: "low" },
  { name: "messaging.attachments.maxAttachmentBytes=5000000", patch: { messaging: { attachments: { maxAttachmentBytes: 5_000_000 } } }, read: (c) => c.messaging?.attachments?.maxAttachmentBytes, expected: 5_000_000 },
  { name: "messaging.attachments.maxAttachmentCount=8", patch: { messaging: { attachments: { maxAttachmentCount: 8 } } }, read: (c) => c.messaging?.attachments?.maxAttachmentCount, expected: 8 },
  { name: "messaging.telegram.enabled=true", initialToml: ACK_TOML, patch: { messaging: { telegram: { enabled: true } } }, read: (c) => c.messaging?.telegram?.enabled, expected: true },
  { name: "messaging.telegram.responseMode=mention_only", patch: { messaging: { telegram: { responseMode: "mention_only" } } }, read: (c) => c.messaging?.telegram?.responseMode, expected: "mention_only" },
  { name: "messaging.telegram.streamingResponses=true", patch: { messaging: { telegram: { streamingResponses: true } } }, read: (c) => c.messaging?.telegram?.streamingResponses, expected: true },
  { name: "messaging.telegram.authorizedUserIds", patch: { messaging: { telegram: { authorizedUserIds: [{ id: "12345", displayName: "Alice" }] } } }, read: (c) => c.messaging?.telegram?.authorizedUserIds, expected: [{ id: "12345", displayName: "Alice" }] },
  { name: "messaging.telegram.authorizedSupergroups", patch: { messaging: { telegram: { authorizedSupergroups: [{ id: "-100123", displayName: "Grp" }] } } }, read: (c) => c.messaging?.telegram?.authorizedSupergroups, expected: [{ id: "-100123", displayName: "Grp" }] },
  { name: "messaging.telegram.connections", initialToml: ACK_TOML, patch: { messaging: { telegram: { connections: [{ id: `mc_${"1".repeat(32)}`, displayName: "Bot One", botAccountId: "123456", enabled: true, legacy: true, authorizedUserIds: ["111"], authorizedSupergroupIds: ["-100999"] }] } } }, read: (c) => c.messaging?.telegram?.connections?.[0]?.id, expected: `mc_${"1".repeat(32)}` },
  { name: "messaging.discord.enabled=true", initialToml: ACK_TOML, patch: { messaging: { discord: { enabled: true } } }, read: (c) => c.messaging?.discord?.enabled, expected: true },
  { name: "messaging.discord.responseMode=mention_only", patch: { messaging: { discord: { responseMode: "mention_only" } } }, read: (c) => c.messaging?.discord?.responseMode, expected: "mention_only" },
  { name: "messaging.discord.responseModeOverrides", patch: { messaging: { discord: { responseModeOverrides: [{ id: "chan1", displayName: "every_message" }] } } }, read: (c) => c.messaging?.discord?.responseModeOverrides, expected: [{ id: "chan1", displayName: "every_message" }] },
  { name: "messaging.discord.streamingResponses=true", patch: { messaging: { discord: { streamingResponses: true } } }, read: (c) => c.messaging?.discord?.streamingResponses, expected: true },
  { name: "messaging.discord.applicationId", patch: { messaging: { discord: { applicationId: "999888" } } }, read: (c) => c.messaging?.discord?.applicationId, expected: "999888" },
  { name: "messaging.discord.authorizedUserIds", patch: { messaging: { discord: { authorizedUserIds: [{ id: "u1", displayName: "Bob" }] } } }, read: (c) => c.messaging?.discord?.authorizedUserIds, expected: [{ id: "u1", displayName: "Bob" }] },
  { name: "messaging.discord.authorizedGuilds", patch: { messaging: { discord: { authorizedGuilds: [{ id: "g1", displayName: "Guild" }] } } }, read: (c) => c.messaging?.discord?.authorizedGuilds, expected: [{ id: "g1", displayName: "Guild" }] },
  { name: "messaging.mattermost.enabled=true", initialToml: ACK_TOML, patch: { messaging: { mattermost: { enabled: true } } }, read: (c) => c.messaging?.mattermost?.enabled, expected: true },
  { name: "messaging.mattermost.streamingResponses=true", patch: { messaging: { mattermost: { streamingResponses: true } } }, read: (c) => c.messaging?.mattermost?.streamingResponses, expected: true },
  { name: "messaging.mattermost.serverUrl", patch: { messaging: { mattermost: { serverUrl: "https://mm.example.com" } } }, read: (c) => c.messaging?.mattermost?.serverUrl, expected: "https://mm.example.com" },
  { name: "messaging.mattermost.callbackBaseUrl", patch: { messaging: { mattermost: { callbackBaseUrl: "https://cb.example.com" } } }, read: (c) => c.messaging?.mattermost?.callbackBaseUrl, expected: "https://cb.example.com" },
  { name: "messaging.mattermost.slashCommandPrefix", patch: { messaging: { mattermost: { slashCommandPrefix: "pa_" } } }, read: (c) => c.messaging?.mattermost?.slashCommandPrefix, expected: "pa_" },
  { name: "messaging.mattermost.registerSlashCommands=true", patch: { messaging: { mattermost: { registerSlashCommands: true } } }, read: (c) => c.messaging?.mattermost?.registerSlashCommands, expected: true },
  { name: "messaging.mattermost.authorizedUserIds", patch: { messaging: { mattermost: { authorizedUserIds: [{ id: "mu1", displayName: "M" }] } } }, read: (c) => c.messaging?.mattermost?.authorizedUserIds, expected: [{ id: "mu1", displayName: "M" }] },
  { name: "messaging.mattermost.authorizedTeams", patch: { messaging: { mattermost: { authorizedTeams: [{ id: "mt1", displayName: "T" }] } } }, read: (c) => c.messaging?.mattermost?.authorizedTeams, expected: [{ id: "mt1", displayName: "T" }] },
  { name: "messaging.mattermost.authorizedConversations", patch: { messaging: { mattermost: { authorizedConversations: [{ id: "mc1", displayName: "C" }] } } }, read: (c) => c.messaging?.mattermost?.authorizedConversations, expected: [{ id: "mc1", displayName: "C" }] },
  { name: "messaging.slack.enabled=true", initialToml: ACK_TOML, patch: { messaging: { slack: { enabled: true } } }, read: (c) => c.messaging?.slack?.enabled, expected: true },
  { name: "messaging.slack.liveWorkingCards=true", patch: { messaging: { slack: { liveWorkingCards: true } } }, read: (c) => c.messaging?.slack?.liveWorkingCards, expected: true },
  { name: "messaging.slack.responseMode=every_message", patch: { messaging: { slack: { responseMode: "every_message" } } }, read: (c) => c.messaging?.slack?.responseMode, expected: "every_message" },
  { name: "messaging.slack.streamingResponses=true", patch: { messaging: { slack: { streamingResponses: true } } }, read: (c) => c.messaging?.slack?.streamingResponses, expected: true },
  { name: "messaging.slack.appName", patch: { messaging: { slack: { appName: "PwrAgent Bot" } } }, read: (c) => c.messaging?.slack?.appName, expected: "PwrAgent Bot" },
  { name: "messaging.slack.workspaceUrl", patch: { messaging: { slack: { workspaceUrl: "https://team.slack.com" } } }, read: (c) => c.messaging?.slack?.workspaceUrl, expected: "https://team.slack.com" },
  { name: "messaging.slack.inboundMode=events", patch: { messaging: { slack: { inboundMode: "events" } } }, read: (c) => c.messaging?.slack?.inboundMode, expected: "events" },
  { name: "messaging.slack.teamAuthorizationMode=allow_all", patch: { messaging: { slack: { teamAuthorizationMode: "allow_all" } } }, read: (c) => c.messaging?.slack?.teamAuthorizationMode, expected: "allow_all" },
  { name: "messaging.slack.channelAuthorizationMode=allow_all", patch: { messaging: { slack: { channelAuthorizationMode: "allow_all" } } }, read: (c) => c.messaging?.slack?.channelAuthorizationMode, expected: "allow_all" },
  { name: "messaging.slack.dmAccessMode=authorized_users", patch: { messaging: { slack: { dmAccessMode: "authorized_users" } } }, read: (c) => c.messaging?.slack?.dmAccessMode, expected: "authorized_users" },
  { name: "messaging.slack.channelUserAccessMode=authorized_users", patch: { messaging: { slack: { channelUserAccessMode: "authorized_users" } } }, read: (c) => c.messaging?.slack?.channelUserAccessMode, expected: "authorized_users" },
  { name: "messaging.slack.groupDmAccessMode=authorized_users", patch: { messaging: { slack: { groupDmAccessMode: "authorized_users" } } }, read: (c) => c.messaging?.slack?.groupDmAccessMode, expected: "authorized_users" },
  { name: "messaging.slack.slashCommandPrefix", patch: { messaging: { slack: { slashCommandPrefix: "sl_" } } }, read: (c) => c.messaging?.slack?.slashCommandPrefix, expected: "sl_" },
  { name: "messaging.slack.registerSlashCommands=true", patch: { messaging: { slack: { registerSlashCommands: true } } }, read: (c) => c.messaging?.slack?.registerSlashCommands, expected: true },
  { name: "messaging.slack.authorizedUserIds", patch: { messaging: { slack: { authorizedUserIds: [{ id: "U1", displayName: "S" }] } } }, read: (c) => c.messaging?.slack?.authorizedUserIds, expected: [{ id: "U1", displayName: "S" }] },
  { name: "messaging.slack.authorizedWorkspaces", patch: { messaging: { slack: { authorizedWorkspaces: [{ id: "T1", displayName: "W" }] } } }, read: (c) => c.messaging?.slack?.authorizedWorkspaces, expected: [{ id: "T1", displayName: "W" }] },
  { name: "messaging.slack.authorizedChannels", patch: { messaging: { slack: { authorizedChannels: [{ id: "C1", displayName: "Ch" }] } } }, read: (c) => c.messaging?.slack?.authorizedChannels, expected: [{ id: "C1", displayName: "Ch" }] },
  { name: "messaging.feishu.enabled=true", initialToml: ACK_TOML, patch: { messaging: { feishu: { enabled: true } } }, read: (c) => c.messaging?.feishu?.enabled, expected: true },
  { name: "messaging.feishu.streamingResponses=true", patch: { messaging: { feishu: { streamingResponses: true } } }, read: (c) => c.messaging?.feishu?.streamingResponses, expected: true },
  { name: "messaging.feishu.inboundMode=webhook", patch: { messaging: { feishu: { inboundMode: "webhook" } } }, read: (c) => c.messaging?.feishu?.inboundMode, expected: "webhook" },
  { name: "messaging.feishu.tenantRegion=lark", patch: { messaging: { feishu: { tenantRegion: "lark" } } }, read: (c) => c.messaging?.feishu?.tenantRegion, expected: "lark" },
  { name: "messaging.feishu.tenantUrl", patch: { messaging: { feishu: { tenantUrl: "https://open.larksuite.com" } } }, read: (c) => c.messaging?.feishu?.tenantUrl, expected: "https://open.larksuite.com" },
  { name: "messaging.feishu.callbackBaseUrl", patch: { messaging: { feishu: { callbackBaseUrl: "https://f.example.com" } } }, read: (c) => c.messaging?.feishu?.callbackBaseUrl, expected: "https://f.example.com" },
  { name: "messaging.feishu.slashCommandPrefix", patch: { messaging: { feishu: { slashCommandPrefix: "fs_" } } }, read: (c) => c.messaging?.feishu?.slashCommandPrefix, expected: "fs_" },
  { name: "messaging.feishu.registerSlashCommands=true", patch: { messaging: { feishu: { registerSlashCommands: true } } }, read: (c) => c.messaging?.feishu?.registerSlashCommands, expected: true },
  { name: "messaging.feishu.authorizedUserIds", patch: { messaging: { feishu: { authorizedUserIds: [{ id: "fu1", displayName: "F" }] } } }, read: (c) => c.messaging?.feishu?.authorizedUserIds, expected: [{ id: "fu1", displayName: "F" }] },
  { name: "messaging.feishu.authorizedChats", patch: { messaging: { feishu: { authorizedChats: [{ id: "fc1", displayName: "FC" }] } } }, read: (c) => c.messaging?.feishu?.authorizedChats, expected: [{ id: "fc1", displayName: "FC" }] },
  { name: "messaging.feishu.authorizedTenants", patch: { messaging: { feishu: { authorizedTenants: [{ id: "ft1", displayName: "FT" }] } } }, read: (c) => c.messaging?.feishu?.authorizedTenants, expected: [{ id: "ft1", displayName: "FT" }] },
  { name: "messaging.line.enabled=true", initialToml: ACK_TOML, patch: { messaging: { line: { enabled: true } } }, read: (c) => c.messaging?.line?.enabled, expected: true },
  { name: "messaging.line.streamingResponses=true", patch: { messaging: { line: { streamingResponses: true } } }, read: (c) => c.messaging?.line?.streamingResponses, expected: true },
  { name: "messaging.line.webhookUrl", patch: { messaging: { line: { webhookUrl: "https://l.example.com/hook" } } }, read: (c) => c.messaging?.line?.webhookUrl, expected: "https://l.example.com/hook" },
  { name: "messaging.line.callbackBaseUrl", patch: { messaging: { line: { callbackBaseUrl: "https://l.example.com" } } }, read: (c) => c.messaging?.line?.callbackBaseUrl, expected: "https://l.example.com" },
  { name: "messaging.line.botUserId", patch: { messaging: { line: { botUserId: "Ubot1" } } }, read: (c) => c.messaging?.line?.botUserId, expected: "Ubot1" },
  { name: "messaging.line.authorizedUserIds", patch: { messaging: { line: { authorizedUserIds: [{ id: "lu1", displayName: "L" }] } } }, read: (c) => c.messaging?.line?.authorizedUserIds, expected: [{ id: "lu1", displayName: "L" }] },
  { name: "messaging.line.authorizedGroups", patch: { messaging: { line: { authorizedGroups: [{ id: "lg1", displayName: "LG" }] } } }, read: (c) => c.messaging?.line?.authorizedGroups, expected: [{ id: "lg1", displayName: "LG" }] },
  { name: "messaging.line.authorizedRooms", patch: { messaging: { line: { authorizedRooms: [{ id: "lr1", displayName: "LR" }] } } }, read: (c) => c.messaging?.line?.authorizedRooms, expected: [{ id: "lr1", displayName: "LR" }] },

  // --- models ---
  { name: "models.usageAccountGroups", patch: { models: { usageAccountGroups: { codex: "Work" } } }, read: (c) => c.models?.usageAccountGroups, expected: { codex: "Work" } },
  { name: "models.usageAccountNames", patch: { models: { usageAccountNames: { "codex:a": "Harold" } } }, read: (c) => c.models?.usageAccountNames, expected: { "codex:a": "Harold" } },
  { name: "models.providerDefaults", patch: { models: { providerDefaults: { codex: { model: "gpt-5.4", reasoningEffortsByModel: { "gpt-5.4": "high" } } } } }, read: (c) => c.models?.providerDefaults?.codex?.model, expected: "gpt-5.4" },
  { name: "models.providerThreadMigrations", patch: { models: { providerThreadMigrations: { codex: { model: "gpt-5.4", revision: "rev-1", createdAt: 1_700_000_000_000 } } } }, read: (c) => c.models?.providerThreadMigrations?.codex?.model, expected: "gpt-5.4" },
  { name: "models.helperModels", patch: { models: { helperModels: { defaultModel: "gpt-5-mini", defaultReasoningEffort: "low", helpers: {} } } }, read: (c) => c.models?.helperModels?.defaultModel, expected: "gpt-5-mini" },
  { name: "models.taskMonitorModels", patch: { models: { taskMonitorModels: { codex: { source: "provider", model: "gpt-5-mini", reasoningEffort: "low" } } } }, read: (c) => c.models?.taskMonitorModels?.codex?.model, expected: "gpt-5-mini" },
  { name: "models.autoCompaction", patch: { models: { autoCompaction: [{ provider: "codex", model: "gpt-5.4", enabled: true, compactAtPercent: 70 }] } }, read: (c) => c.models?.autoCompaction?.[0]?.compactAtPercent, expected: 70 },
  { name: "models.providerAutomationDefault=require_human_dispatch", patch: { models: { providerAutomationDefault: "require_human_dispatch" } }, read: (c) => c.models?.providerAutomationDefault, expected: "require_human_dispatch" },
  { name: "models.providerAutomationPolicies", patch: { models: { providerAutomationPolicies: { "acp:gemini": { provider: "acp:gemini", mode: "require_human_dispatch" } } } }, read: (c) => c.models?.providerAutomationPolicies?.["acp:gemini"]?.mode, expected: "require_human_dispatch" },
  { name: "models.embeddings", patch: { models: { embeddings: { provider: "openai", model: "text-embedding-3-small" } } }, read: (c) => c.models?.embeddings?.provider, expected: "openai" },
  { name: "models.decisionModels", patch: { models: { decisionModels: { model: "jev", cameraCues: false, jev: { enabled: true } } } }, read: (c) => c.models?.decisionModels?.cameraCues, expected: false },
  { name: "models.openaiDecisions", patch: { models: { openaiDecisions: { enabled: false, organizationId: "org_1", projectId: "proj_1" } } }, read: (c) => c.models?.openaiDecisions?.enabled, expected: false },
  { name: "models.audioTranscriptionEnabled=false", patch: { models: { audioTranscriptionEnabled: false } }, read: (c) => c.models?.audioTranscriptionEnabled, expected: false },
  { name: "models.audioTranscriptionProvider=apple", patch: { models: { audioTranscriptionProvider: "apple" } }, read: (c) => c.models?.audioTranscriptionProvider, expected: "apple" },
  { name: "models.audioTranscriptionApiKeyId", patch: { models: { audioTranscriptionApiKeyId: VALID_API_KEY_ID } }, read: (c) => c.models?.audioTranscriptionApiKeyId, expected: VALID_API_KEY_ID },
  { name: "models.claudeContextWindow=standard", patch: { models: { claudeContextWindow: "standard" } }, read: (c) => c.models?.claude?.contextWindow, expected: "standard" },
  { name: "models.providerEnvOverlays", patch: { models: { providerEnvOverlays: { claude: { env: [{ name: "CLAUDE_CUSTOM_FLAG", value: { kind: "literal", value: "1" } }], customModels: [{ id: "claude-custom-1", label: "Custom 1" }] } } } }, read: (c) => c.models?.providerEnvOverlays?.claude?.customModels?.[0]?.id, expected: "claude-custom-1" },
  { name: "models.codex.path", patch: { models: { codex: { path: "/usr/local/bin/codex" } } }, read: (c) => c.models?.codex?.path, expected: "/usr/local/bin/codex" },
  { name: "models.codex.profile", patch: { models: { codex: { profile: "work" } } }, read: (c) => c.models?.codex?.profile, expected: "work" },
  { name: "models.codex.authOverlay=true", patch: { models: { codex: { authOverlay: true } } }, read: (c) => c.models?.codex?.authOverlay, expected: true },
  { name: "models.codex.allowFast=false", patch: { models: { codex: { allowFast: false } } }, read: (c) => c.models?.codex?.allowFast, expected: false },
  { name: "models.codex.managedBuilds=true", patch: { models: { codex: { managedBuilds: true } } }, read: (c) => c.models?.codex?.managedBuilds, expected: true },
  { name: "models.codex.managedBuildChannel=prerelease", patch: { models: { codex: { managedBuildChannel: "prerelease" } } }, read: (c) => c.models?.codex?.managedBuildChannel, expected: "prerelease" },
  { name: "models.codex.configOverrides", patch: { models: { codex: { configOverrides: ["foo=bar"] } } }, read: (c) => c.models?.codex?.configOverrides, expected: ["foo=bar"] },
  { name: "models.codex.skillProfiles", patch: { models: { codex: { skillProfiles: [{ id: "minimal", name: "Minimal", hiddenSkills: ["skill-a"] }] } } }, read: (c) => c.models?.codex?.skillProfiles?.[0]?.id, expected: "minimal" },
  { name: "models.codex.localModelIds", patch: { models: { codex: { localModelIds: ["llama3"] } } }, read: (c) => c.models?.codex?.localModelIds, expected: ["llama3"] },
  { name: "models.codex.providers", patch: { models: { codex: { providers: [{ id: "local_vllm", name: "Local vLLM", baseUrl: "http://127.0.0.1:8000/v1", models: ["llama3"] }] } } }, read: (c) => c.models?.codex?.providers?.[0]?.id, expected: "local_vllm" },

  // --- acpAgents ---
  { name: "acpAgents.antigravity.cliPath", patch: { acpAgents: { antigravity: { cliPath: "/usr/local/bin/agy" } } }, read: (c) => c.acpAgents?.antigravity?.cliPath, expected: "/usr/local/bin/agy" },
  { name: "acpAgents.antigravity.enabled=false", patch: { acpAgents: { antigravity: { enabled: false } } }, read: (c) => c.acpAgents?.antigravity?.enabled, expected: false },
  { name: "acpAgents.antigravity.automationRestrictionDisabled=true", patch: { acpAgents: { antigravity: { automationRestrictionDisabled: true } } }, read: (c) => c.acpAgents?.antigravity?.automationRestrictionDisabled, expected: true },
  { name: "acpAgents.antigravity.apiBillingAttestation", patch: { acpAgents: { antigravity: { automationRestrictionDisabled: true, apiBillingAttestation: { acknowledgedAt: "2026-12-01T00:00:00.000Z", confirmedAt: "2026-12-01T00:00:01.000Z", policyVersion: 1 } } } }, read: (c) => c.acpAgents?.antigravity?.apiBillingAttestation?.policyVersion, expected: 1 },
  { name: "acpAgents.gemini.cliPath", patch: { acpAgents: { gemini: { cliPath: "/usr/local/bin/gemini" } } }, read: (c) => c.acpAgents?.gemini?.cliPath, expected: "/usr/local/bin/gemini" },
  { name: "acpAgents.gemini.enabled=false", patch: { acpAgents: { gemini: { enabled: false } } }, read: (c) => c.acpAgents?.gemini?.enabled, expected: false },
  { name: "acpAgents.grok.cliPath", patch: { acpAgents: { grok: { cliPath: "/usr/local/bin/grok" } } }, read: (c) => c.acpAgents?.grok?.cliPath, expected: "/usr/local/bin/grok" },
  { name: "acpAgents.grok.enabled=false", patch: { acpAgents: { grok: { enabled: false } } }, read: (c) => c.acpAgents?.grok?.enabled, expected: false },
  { name: "acpAgents.kimi.cliPath", patch: { acpAgents: { kimi: { cliPath: "/usr/local/bin/kimi" } } }, read: (c) => c.acpAgents?.kimi?.cliPath, expected: "/usr/local/bin/kimi" },
  { name: "acpAgents.kimi.enabled=false", patch: { acpAgents: { kimi: { enabled: false } } }, read: (c) => c.acpAgents?.kimi?.enabled, expected: false },
  { name: "acpAgents.qwen.cliPath", patch: { acpAgents: { qwen: { cliPath: "/usr/local/bin/qwen" } } }, read: (c) => c.acpAgents?.qwen?.cliPath, expected: "/usr/local/bin/qwen" },
  { name: "acpAgents.qwen.enabled=false", patch: { acpAgents: { qwen: { enabled: false } } }, read: (c) => c.acpAgents?.qwen?.enabled, expected: false },
  { name: "acpAgents.opencode.cliPath", patch: { acpAgents: { opencode: { cliPath: "/usr/local/bin/opencode" } } }, read: (c) => c.acpAgents?.opencode?.cliPath, expected: "/usr/local/bin/opencode" },
  { name: "acpAgents.opencode.enabled=false", patch: { acpAgents: { opencode: { enabled: false } } }, read: (c) => c.acpAgents?.opencode?.enabled, expected: false },

  // --- git ---
  { name: "git.backgroundPrPolling=false", patch: { git: { backgroundPrPolling: false } }, read: (c) => c.git?.backgroundPrPolling, expected: false },
  { name: "git.prAutoDispatchAllowed=false", patch: { git: { prAutoDispatchAllowed: false } }, read: (c) => c.git?.prAutoDispatchAllowed, expected: false },
  { name: "git.defaultPrAutoDispatchEnabled=true", patch: { git: { defaultPrAutoDispatchEnabled: true } }, read: (c) => c.git?.defaultPrAutoDispatchEnabled, expected: true },
  { name: "git.watchMergeBuilds=false", patch: { git: { watchMergeBuilds: false } }, read: (c) => c.git?.watchMergeBuilds, expected: false },
  { name: "git.mergeConflictWorkflow", patch: { git: { mergeConflictWorkflow: { ...DEFAULT_MERGE_CONFLICT_WORKFLOW, enabled: true, workflowSlug: "custom", modelPlan: { classifier: "none", judge: "lowRisk" } } } }, read: (c) => c.git?.mergeConflictWorkflow?.modelPlan?.classifier, expected: "none" },
  { name: "git.githubEnterpriseHosts", patch: { git: { githubEnterpriseHosts: { hosts: ["ghe.example.com"], expectedRevision: readGithubEnterpriseHostsSetting(undefined).revision } } }, read: (c) => c.git?.githubEnterpriseHosts?.value, expected: ["ghe.example.com"] },
  { name: "git.githubEnterpriseAccounts", patch: { git: { githubEnterpriseAccounts: [{ host: "ghe.example.com", login: "octocat" }] } }, read: (c) => c.git?.githubEnterpriseAccounts?.[0]?.login, expected: "octocat" },
  { name: "git.prAutoDispatchBudgetCapacity=12", patch: { git: { prAutoDispatchBudgetCapacity: 12 } }, read: (c) => c.git?.prAutoDispatchBudgetCapacity, expected: 12 },
  { name: "git.prAutoDispatchBudgetRefillPerMinute=3", patch: { git: { prAutoDispatchBudgetRefillPerMinute: 3 } }, read: (c) => c.git?.prAutoDispatchBudgetRefillPerMinute, expected: 3 },
  { name: "git.pausePrAutoDispatchWhenBudgetEmpty=false", patch: { git: { pausePrAutoDispatchWhenBudgetEmpty: false } }, read: (c) => c.git?.pausePrAutoDispatchWhenBudgetEmpty, expected: false },
  { name: "git.defaultMergeMethod=rebase", patch: { git: { defaultMergeMethod: "rebase" } }, read: (c) => c.git?.defaultMergeMethod, expected: "rebase" },
  { name: "git.agentTools.enabled=false", patch: { git: { agentTools: { enabled: false } } }, read: (c) => c.git?.agentTools?.enabled, expected: false },
  { name: "git.agentTools.access", patch: { git: { agentTools: { access: { pull_requests: "off" } } } }, read: (c) => c.git?.agentTools?.access?.pull_requests, expected: "off" },
  { name: "git.agentTools.rules", patch: { git: { agentTools: { rules: [{ repository: "github.com/pwrdrvr/pwragent", agent: { backend: "claude" }, access: { pull_requests: "off" } }] } } }, read: (c) => c.git?.agentTools?.rules?.[0]?.repository, expected: "github.com/pwrdrvr/pwragent" },

  // --- applications ---
  { name: "applications.editor.preferredId", patch: { applications: { editor: { preferredId: "vscode" } } }, read: (c) => c.applications?.editor?.preferredId, expected: "vscode" },
  { name: "applications.terminal.preferredId", patch: { applications: { terminal: { preferredId: "iterm" } } }, read: (c) => c.applications?.terminal?.preferredId, expected: "iterm" },
  { name: "applications.gh.enabled=false", patch: { applications: { gh: { enabled: false } } }, read: (c) => c.applications?.gh?.enabled, expected: false },
  { name: "applications.gh.path", patch: { applications: { gh: { path: "/opt/homebrew/bin/gh" } } }, read: (c) => c.applications?.gh?.path, expected: "/opt/homebrew/bin/gh" },
  { name: "applications.gh.hostSelection=selected", patch: { applications: { gh: { hostSelection: "selected" } } }, read: (c) => c.applications?.gh?.hostSelection, expected: "selected" },
  { name: "applications.gh.allowedHosts", patch: { applications: { gh: { allowedHosts: ["github.com"] } } }, read: (c) => c.applications?.gh?.allowedHosts, expected: ["github.com"] },
  { name: "applications.glab.enabled=true", patch: { applications: { glab: { enabled: true } } }, read: (c) => c.applications?.glab?.enabled, expected: true },
  { name: "applications.glab.path", patch: { applications: { glab: { path: "/opt/homebrew/bin/glab" } } }, read: (c) => c.applications?.glab?.path, expected: "/opt/homebrew/bin/glab" },
  { name: "applications.glab.host", patch: { applications: { glab: { host: "gitlab.example.com" } } }, read: (c) => c.applications?.glab?.host, expected: "gitlab.example.com" },
  { name: "applications.glab.hostSelection=selected", patch: { applications: { glab: { hostSelection: "selected" } } }, read: (c) => c.applications?.glab?.hostSelection, expected: "selected" },
  { name: "applications.glab.allowedHosts", patch: { applications: { glab: { allowedHosts: ["gitlab.example.com"] } } }, read: (c) => c.applications?.glab?.allowedHosts, expected: ["gitlab.example.com"] },
  { name: "applications.git.path", patch: { applications: { git: { path: "/usr/bin/git" } } }, read: (c) => c.applications?.git?.path, expected: "/usr/bin/git" },
  { name: "applications.git.managed", patch: { applications: { git: { managed: "gen-1" } } }, read: (c) => c.applications?.git?.managed, expected: "gen-1" },
  { name: "applications.git.managedPrevious", patch: { applications: { git: { managedPrevious: "bundled" } } }, read: (c) => c.applications?.git?.managedPrevious, expected: "bundled" },
  { name: "applications.git.managedBuildChannel=prerelease", patch: { applications: { git: { managedBuildChannel: "prerelease" } } }, read: (c) => c.applications?.git?.managedBuildChannel, expected: "prerelease" },

  // --- worktrees ---
  { name: "worktrees.archive.mode=age", patch: { worktrees: { archive: { mode: "age" } } }, read: (c) => c.worktrees?.archive?.mode, expected: "age" },
  { name: "worktrees.archive.inactivityDays=14", patch: { worktrees: { archive: { inactivityDays: 14 } } }, read: (c) => c.worktrees?.archive?.inactivityDays, expected: 14 },
  { name: "worktrees.archive.keepPerProject=3", patch: { worktrees: { archive: { keepPerProject: 3 } } }, read: (c) => c.worktrees?.archive?.keepPerProject, expected: 3 },
  { name: "worktrees.archive.retentionDays=45", patch: { worktrees: { archive: { retentionDays: 45 } } }, read: (c) => c.worktrees?.archive?.retentionDays, expected: 45 },
  { name: "worktrees.hibernate.enabled=true", patch: { worktrees: { hibernate: { enabled: true } } }, read: (c) => c.worktrees?.hibernate?.enabled, expected: true },
  { name: "worktrees.hibernate.idleDays=21", patch: { worktrees: { hibernate: { idleDays: 21 } } }, read: (c) => c.worktrees?.hibernate?.idleDays, expected: 21 },
  { name: "worktrees.hibernate.maxSnapshotMb=512", patch: { worktrees: { hibernate: { maxSnapshotMb: 512 } } }, read: (c) => c.worktrees?.hibernate?.maxSnapshotMb, expected: 512 },
  { name: "worktrees.hibernate.removeRebuildableOutput=false", patch: { worktrees: { hibernate: { removeRebuildableOutput: false } } }, read: (c) => c.worktrees?.hibernate?.removeRebuildableOutput, expected: false },
  { name: "worktrees.hibernate.restoreOn=open", patch: { worktrees: { hibernate: { restoreOn: "open" } } }, read: (c) => c.worktrees?.hibernate?.restoreOn, expected: "open" },
  { name: "worktrees.storage=in-repo", patch: { worktrees: { storage: "in-repo" } }, read: (c) => c.worktrees?.storage, expected: "in-repo" },
  { name: "worktrees.baseDirectory", patch: { worktrees: { baseDirectory: "/Volumes/Dev/Worktrees" } }, read: (c) => c.worktrees?.baseDirectory, expected: "/Volumes/Dev/Worktrees" },
];

const COVERED_PATCH_SECTIONS = {
  general: true,
  onboarding: true,
  research: true,
  apiKeys: true,
  experimental: true,
  imageUploads: true,
  observability: true,
  updates: true,
  integratedTerminal: true,
  network: true,
  factory: true,
  ui: true,
  federation: true,
  messaging: true,
  models: true,
  acpAgents: true,
  git: true,
  applications: true,
  worktrees: true,
} as const satisfies Record<keyof DesktopSettingsConfigPatch, true>;

describe("desktop config round-trip audit", () => {
  it("covers every top-level section of DesktopSettingsConfigPatch and passes every isolated field through TOML write -> parse", () => {
    const seenSections = new Set<string>();
    const failures: string[] = [];
    for (const tc of ISOLATED_FIELD_CASES) {
      for (const section of Object.keys(tc.patch)) {
        seenSections.add(section);
      }
      try {
        const { config } = writeAndParse(tc.patch, tc.initialToml ?? "");
        const actual = tc.read(config);
        if (JSON.stringify(actual) !== JSON.stringify(tc.expected)) {
          failures.push(`${tc.name}: expected ${JSON.stringify(tc.expected)}, got ${JSON.stringify(actual)}`);
        }
      } catch (err) {
        failures.push(`${tc.name}: THREW ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    expect(failures).toEqual([]);
    expect([...seenSections].sort()).toEqual(Object.keys(COVERED_PATCH_SECTIONS).sort());
  });

  it("audits legacy alias clearing and reset interactions", async () => {
    const failures: string[] = [];

    // 1. federation.gatewayEndpoints cleared alongside explicit gatewayUrl="" deletes legacy gateway_url
    //    while gatewayEndpoints=[] alone preserves legacy gateway_url for older clients.
    {
      const configPath = tempConfigPath();
      fs.writeFileSync(
        configPath,
        `[federation]\ngateway_url = "wss://old.example.com"\ngateway_endpoints = ["wss://old.example.com"]\n`,
        "utf8",
      );
      applyDesktopSettingsPatch(configPath, {
        federation: { gatewayEndpoints: [], gatewayUrl: "" },
      });
      const service = new DesktopSettingsService({
        configPath,
        env: {},
        secretStore: new MemoryDesktopSecretStore(),
      });
      const snapshot = await service.readSettingsProjection();
      const resolved = snapshot.federation.gatewayEndpoints.value;
      if (resolved.length !== 0) {
        failures.push(`federation.gatewayEndpoints=[] + gatewayUrl="" resurrected: ${JSON.stringify(resolved)}`);
      }
    }

    // 2. models.codex.profile cleared to "" when legacy models.codex.profile exists
    {
      const configPath = tempConfigPath();
      fs.writeFileSync(
        configPath,
        `[models.codex]\nprofile = "legacy-prof"\n`,
        "utf8",
      );
      applyDesktopSettingsPatch(configPath, { models: { codex: { profile: "" } } });
      const parsed = parseDesktopSettingsToml(fs.readFileSync(configPath, "utf8"), configPath);
      if (parsed.models?.codex?.profile !== undefined && parsed.models?.codex?.profile !== "") {
        failures.push(`models.codex.profile="" with legacy profile resurrected: ${JSON.stringify(parsed.models?.codex?.profile)}`);
      }
    }

    // 3. models.providerDefaults cleared to {} when legacy models.provider_defaults exists
    {
      const configPath = tempConfigPath();
      fs.writeFileSync(
        configPath,
        `[[models.provider_defaults]]\nprovider = "codex"\nmodel = "gpt-5.4"\nreasoning_efforts = "{}"\n`,
        "utf8",
      );
      applyDesktopSettingsPatch(configPath, { models: { providerDefaults: {} } });
      const parsed = parseDesktopSettingsToml(fs.readFileSync(configPath, "utf8"), configPath);
      if (parsed.models?.providerDefaults && Object.keys(parsed.models.providerDefaults).length > 0) {
        failures.push(`models.providerDefaults={} with legacy provider_defaults resurrected: ${JSON.stringify(parsed.models.providerDefaults)}`);
      }
    }

    // 4. general.markdown reset when legacy experimental keys exist
    {
      const configPath = tempConfigPath();
      fs.writeFileSync(
        configPath,
        `[experimental]\nincremental_markdown_rendering = true\nmarkdown_math_rendering = false\n`,
        "utf8",
      );
      applyDesktopSettingsPatch(configPath, { general: { markdown: { incrementalRendering: false, mathRendering: true } } });
      const parsed = parseDesktopSettingsToml(fs.readFileSync(configPath, "utf8"), configPath);
      if (parsed.general?.markdown?.incrementalRendering !== false || parsed.general?.markdown?.mathRendering !== true) {
        failures.push(`general.markdown with legacy experimental keys: ${JSON.stringify(parsed.general?.markdown)}`);
      }
    }

    // 5. retireLegacyDesktopSettings preserves value when current unset
    {
      const configPath = tempConfigPath();
      fs.writeFileSync(
        configPath,
        `[experimental]\nresource_checkouts_enabled = false\n`,
        "utf8",
      );
      retireLegacyDesktopSettings(configPath, "1.8.0");
      const parsed = parseDesktopSettingsToml(fs.readFileSync(configPath, "utf8"), configPath);
      if (parsed.federation?.resourceCheckoutsEnabled !== false) {
        failures.push(`retireLegacyDesktopSettings resource_checkouts_enabled failed: ${JSON.stringify(parsed.federation?.resourceCheckoutsEnabled)}`);
      }
    }

    expect(failures).toEqual([]);
  });

  it("preserves read-only TOML keys through parse and pruneEmptyConfig", () => {
    const configPath = tempConfigPath();
    const text = [
      "[general]",
      "diagnostic_capture_retention_hours = 48",
      "[federation]",
      'remote_project_roots = ["/srv/repos"]',
      'native_thread_manage_peers = ["peer-1"]',
      'native_peer_admins = ["peer-2"]',
      'phone_relay_grants = ["gateway/device-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/read"]',
      'quic_link_path = "/opt/pwr-link"',
      'pwrdrvr_connect_origin = "http://127.0.0.1:8790"',
      'remote_project_manager_ids = ["mgr-1"]',
      "[models.codex.app_server_recycle]",
      "enabled = true",
      "idle_minutes = 15",
      "",
    ].join("\n");
    const parsed = parseDesktopSettingsToml(text, configPath);
    expect(parsed.general?.diagnosticCaptureRetentionHours).toBe(48);
    expect(parsed.federation?.remoteProjectRoots).toEqual(["/srv/repos"]);
    expect(parsed.federation?.nativeThreadManagePeers).toEqual(["peer-1"]);
    expect(parsed.federation?.nativePeerAdmins).toEqual(["peer-2"]);
    expect(parsed.federation?.phoneRelayGrants).toEqual(["gateway/device-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/read"]);
    expect(parsed.federation?.quicLinkPath).toBe("/opt/pwr-link");
    expect(parsed.federation?.pwrdrvrConnectOrigin).toBe("http://127.0.0.1:8790");
    expect(parsed.federation?.remoteProjectManagerIds).toEqual(["mgr-1"]);
    expect(parsed.models?.codex?.appServerRecycle).toMatchObject({ enabled: true, idleMinutes: 15 });
  });

  it("syncs stale local configStore after peer writes in both read and set Working Updates defaults", async () => {
    const configPath = tempConfigPath();
    fs.writeFileSync(configPath, "[messaging]\n# no tool_update_mode yet\n", "utf8");
    const store = new DesktopConfigStore({ configPath });
    const service = new DesktopSettingsService({
      configPath,
      configStore: store,
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
    });
    try {
      expect(service.readMessagingSettings().toolUpdateMode).toEqual({
        value: "show_some",
        source: "default",
      });
      // Peer instance writes tool_update_mode = "show_none" before local watcher runs.
      fs.writeFileSync(configPath, '[messaging]\ntool_update_mode = "show_none"\n', "utf8");
      const result = await service.setDevelopmentWorkingUpdatesDefault("show_none");
      expect(result).toEqual({ value: "show_none", source: "config", changed: false });
      expect(store.read("messaging").toolUpdateMode).toBe("show_none");
      expect(service.readMessagingSettings().toolUpdateMode).toEqual({
        value: "show_none",
        source: "config",
      });

      // Peer instance later writes tool_update_mode = "show_less"; readDevelopmentWorkingUpdatesDefault syncs too.
      fs.writeFileSync(configPath, '[messaging]\ntool_update_mode = "show_less"\n', "utf8");
      expect(service.readDevelopmentWorkingUpdatesDefault()).toEqual({
        value: "show_less",
        source: "config",
      });
      expect(store.read("messaging").toolUpdateMode).toBe("show_less");
    } finally {
      store.dispose();
    }
  });

  it("ignores unknown camelCase messaging.toolUpdateMode without aliasing or losing it, while canonical snake_case round-trips", async () => {
    const configPath = tempConfigPath();
    fs.writeFileSync(
      configPath,
      [
        "[messaging]",
        'toolUpdateMode = "show_none"',
        "",
      ].join("\n"),
      "utf8",
    );
    const parsedMalformed = parseDesktopSettingsToml(fs.readFileSync(configPath, "utf8"), configPath);
    expect(parsedMalformed.messaging?.toolUpdateMode).toBeUndefined();

    // Unrelated save preserves unknown key without rewriting or dropping it.
    applyDesktopSettingsPatch(configPath, { general: { mcpGatewayEnabled: false } });
    const afterUnrelated = fs.readFileSync(configPath, "utf8");
    expect(afterUnrelated).toContain('toolUpdateMode = "show_none"');
    expect(parseDesktopSettingsToml(afterUnrelated, configPath).general?.mcpGatewayEnabled).toBe(false);

    // Supported setter writes canonical snake_case tool_update_mode and leaves manager_tool_update_mode unset.
    const service = new DesktopSettingsService({
      configPath,
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
    });
    expect(service.resolveMcpGatewayEnabled()).toBe(false);
    expect((await service.readSettingsProjection()).general.mcpGatewayEnabled).toEqual({
      value: false,
      source: "config",
    });
    expect(service.readDevelopmentWorkingUpdatesDefault()).toEqual({
      value: "show_some",
      source: "default",
    });
    expect(await service.setDevelopmentWorkingUpdatesDefault("show_none")).toEqual({
      value: "show_none",
      source: "config",
      changed: true,
    });
    const written = fs.readFileSync(configPath, "utf8");
    expect(written).toContain('tool_update_mode = "show_none"');
    expect(written).not.toContain("manager_tool_update_mode");
    expect(service.readMessagingSettings().managerToolUpdateMode).toEqual({
      value: "show_none",
      source: "default",
    });
  });

  it("enforces Working Updates inheritance vs explicit override across Development and Agent bindings", () => {
    const baseBinding = (
      targetKind: MessagingBindingRecord["targetKind"],
      explicitMode?: MessagingToolUpdateMode,
    ): MessagingBindingRecord => ({
      id: `binding:${targetKind}`,
      channel: {
        channel: "telegram",
        conversation: { id: "topic:-1001:42", kind: "topic" },
      },
      targetKind,
      backend: "codex",
      threadId: "t-1",
      authorizedActorIds: ["actor-1"],
      createdAt: 1,
      updatedAt: 1,
      ...(explicitMode ? { preferences: { toolUpdateMode: explicitMode, updatedAt: 2 } } : {}),
    });

    // Inherited Development thread uses profile default (show_none when configured, show_some when unset).
    expect(resolveMessagingToolUpdateMode(baseBinding("thread"), "show_none")).toBe("show_none");
    expect(resolveMessagingToolUpdateMode(baseBinding("thread"), undefined)).toBe("show_some");
    // Explicit override always wins over profile default.
    expect(resolveMessagingToolUpdateMode(baseBinding("thread", "show_all"), "show_none")).toBe("show_all");
    // Agent thread keeps its own default (show_none when unset) distinct from Development default.
    expect(resolveMessagingToolUpdateMode(baseBinding("agent_thread"), undefined)).toBe("show_none");
    expect(resolveMessagingToolUpdateMode(baseBinding("agent_thread"), "show_more")).toBe("show_more");
    expect(resolveMessagingToolUpdateMode(baseBinding("agent_thread", "show_less"), "show_more")).toBe("show_less");
  });

  it("preserves settings, unknown keys, and peer sync invariants across randomized config sequences", async () => {
    const stepArb = fc.oneof(
      fc.record({
        kind: fc.constant("patch" as const),
        mcpGatewayEnabled: fc.option(fc.boolean(), { nil: undefined }),
        toolUpdateMode: fc.option(fc.constantFrom(...MESSAGING_TOOL_UPDATE_MODES), { nil: undefined }),
        managerToolUpdateMode: fc.option(fc.constantFrom(...MESSAGING_TOOL_UPDATE_MODES), { nil: undefined }),
      }),
      fc.record({
        kind: fc.constant("peerToolMode" as const),
        mode: fc.constantFrom(...MESSAGING_TOOL_UPDATE_MODES),
      }),
      fc.record({
        kind: fc.constant("setToolMode" as const),
        mode: fc.constantFrom(...MESSAGING_TOOL_UPDATE_MODES),
      }),
      fc.constant({ kind: "getToolMode" as const }),
    );

    await fc.assert(
      fc.asyncProperty(fc.array(stepArb, { minLength: 1, maxLength: 12 }), async (steps) => {
        const configPath = tempConfigPath();
        fs.writeFileSync(configPath, '[messaging]\ntoolUpdateMode = "show_none"\n', "utf8");
        const db = openInMemoryStateDb();
        const storage = new DurableConfigSnapshotStore(db);
        const store = new DesktopConfigStore({ configPath, storage });
        const service = new DesktopSettingsService({
          configPath,
          configStore: store,
          env: {},
          secretStore: new MemoryDesktopSecretStore(),
        });
        let expectedMcp: boolean | undefined;
        let expectedDevMode: MessagingToolUpdateMode | undefined;
        let expectedMgrMode: MessagingToolUpdateMode | undefined;
        try {
          for (const step of steps) {
            if (step.kind === "patch") {
              const patch: DesktopSettingsConfigPatch = {};
              if (step.mcpGatewayEnabled !== undefined) {
                patch.general = { mcpGatewayEnabled: step.mcpGatewayEnabled };
                expectedMcp = step.mcpGatewayEnabled;
              }
              if (step.toolUpdateMode !== undefined || step.managerToolUpdateMode !== undefined) {
                patch.messaging = {
                  ...(step.toolUpdateMode !== undefined ? { toolUpdateMode: step.toolUpdateMode } : {}),
                  ...(step.managerToolUpdateMode !== undefined ? { managerToolUpdateMode: step.managerToolUpdateMode } : {}),
                };
                if (step.toolUpdateMode !== undefined) expectedDevMode = step.toolUpdateMode;
                if (step.managerToolUpdateMode !== undefined) expectedMgrMode = step.managerToolUpdateMode;
              }
              if (Object.keys(patch).length > 0) {
                await service.writeConfigPatchTargeted(patch);
              }
            } else if (step.kind === "peerToolMode") {
              applyDesktopSettingsPatch(configPath, { messaging: { toolUpdateMode: step.mode } });
              expectedDevMode = step.mode;
            } else if (step.kind === "setToolMode") {
              const beforeEffective = expectedDevMode ?? "show_some";
              const res = await service.setDevelopmentWorkingUpdatesDefault(step.mode);
              expect(res.value).toBe(step.mode);
              expect(res.changed).toBe(beforeEffective !== step.mode);
              if (beforeEffective !== step.mode) expectedDevMode = step.mode;
              expect(store.read("messaging").toolUpdateMode).toBe(expectedDevMode);
            } else {
              const res = service.readDevelopmentWorkingUpdatesDefault();
              expect(res.value).toBe(expectedDevMode ?? "show_some");
              expect(store.read("messaging").toolUpdateMode).toBe(expectedDevMode);
            }
          }
          // After syncing, in-memory store, service getters, and unknown-key preservation all match model.
          service.readDevelopmentWorkingUpdatesDefault();
          expect(service.resolveMcpGatewayEnabled()).toBe(expectedMcp ?? true);
          expect(store.read("general").settings.mcpGatewayEnabled).toBe(expectedMcp);
          expect(store.read("messaging").toolUpdateMode).toBe(expectedDevMode);
          expect(store.read("messaging").managerToolUpdateMode).toBe(expectedMgrMode);
          expect(fs.readFileSync(configPath, "utf8")).toContain('toolUpdateMode = "show_none"');
        } finally {
          store.dispose();
          db.close();
        }
      }),
      { numRuns: 5 },
    );
  });

  it("checks durable snapshot hydration round-trip via DesktopConfigStore", async () => {
    const configPath = tempConfigPath();
    const db = openInMemoryStateDb();
    try {
      const storage = new DurableConfigSnapshotStore(db);
      const store = new DesktopConfigStore({ configPath, storage });
      await store.write({
        general: { mcpGatewayEnabled: false },
        messaging: { toolUpdateMode: "show_none", managerToolUpdateMode: "show_more" },
      }, ["general", "messaging"]);
      store.dispose();

      fs.writeFileSync(configPath, "[invalid\n", "utf8");
      const restarted = new DesktopConfigStore({ configPath, storage });
      expect(restarted.read("messaging").toolUpdateMode).toBe("show_none");
      expect(restarted.read("messaging").managerToolUpdateMode).toBe("show_more");
      expect(restarted.read("general").settings.mcpGatewayEnabled).toBe(false);
      restarted.dispose();
    } finally {
      db.close();
    }
  });
});
