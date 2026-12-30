import { migrateHotCpuCaptureRules } from "../../hot-cpu-rules";
import { describe, expect, it } from "vitest";

import type { DesktopSettingsSnapshot } from "../settings";
import {
  DESKTOP_UPDATE_SELECTION_SOURCE_DEFAULT,
  inferDesktopUpdateSelection,
  isDesktopChatReplyComposer,
  isDesktopUpdateSelectionSource,
  legacyDesktopUpdateSelectionSource,
  resolveDesktopUpdateSelection,
} from "../settings";

describe("desktop settings contracts", () => {
  it("represents read snapshots without raw secret values", () => {
    const snapshot: DesktopSettingsSnapshot = {
      fetchedAt: 1,
      configPath: "/tmp/pwragent/config.toml",
      runtime: {
        messaging: {
          disabled: false,
        },
      },
      secretStorage: {
        available: true,
        backend: "safeStorage",
        encrypted: true,
      },
      general: {
        confirmQuitWithInProgressThreads: {
          value: true,
          source: "default",
        },
        operatorRequestNotices: { value: true, source: "default" },
        attentionPromoteOnTurnEnd: {
          value: true,
          source: "default",
        },
        pinnedThreadsOnTop: {
          value: true,
          source: "default",
        },
        autoFixReviews: { value: true, source: "default" },
        passSetupVariablesToAgents: {
          value: true,
          source: "default",
        },
        mcpGatewayEnabled: {
          value: true,
          source: "default",
        },
        developerMode: {
          value: false,
          source: "default",
        },
        pdfAnalysisEnabled: {
          value: true,
          source: "default",
        },
        hotCpuProfilingEnabled: {
          value: false,
          source: "default",
        },
        hotCpuProfilingStartDelayMs: {
          value: 0,
          source: "default",
        },
        hotCpuProfilingCaptureRules: {
          value: migrateHotCpuCaptureRules(),
          source: "default",
          effective: {
            intervalMs: 2_000,
            rules: [{ id: "sustained", thresholdPercent: 50, durationMs: 4_000, sampleCount: 2 }],
            overrides: {},
          },
        },
        hotCpuProfilingTriggerMode: {
          value: "sustained",
          source: "default",
        },
        hotCpuProfilingSlowburnThresholdPercent: {
          value: 15,
          source: "default",
        },
        hotCpuProfilingCaptureChromiumTrace: { value: false, source: "default" },
        hotCpuProfilingCaptureHeapSnapshot: {
          value: false,
          source: "default",
        },
        hotCpuProfilingHeapSnapshotLimit: {
          value: 2,
          source: "default",
        },
        notificationsEnabled: {
          value: false,
          source: "default",
        },
        toolOutputAlerts: {
          outputCapHitsEnabled: { value: false, source: "default" },
          repeatedLargeOutputsEnabled: { value: false, source: "default" },
          repeatedLargeOutputMinimumCalls: { value: 5, source: "default" },
          repeatedLargeOutputMinimumPercent: { value: 50, source: "default" },
          repeatedQueuedChecksEnabled: { value: false, source: "default" },
        },
        spendAlerts: {
          activeTurnSpendEnabled: { value: false, source: "default" },
          activeTurnSpendThresholdUsd: { value: 5, source: "default" },
          threadSpendEnabled: { value: false, source: "default" },
          threadSpendThresholdUsd: { value: 25, source: "default" },
        },
        appearance: {
          theme: { value: "system", source: "default" },
          darkTheme: { value: "tangerine-dark", source: "default" },
          lightTheme: { value: "tangerine-light", source: "default" },
          themedDockIcon: { value: true, source: "default" },
          terminalMinimumContrast: { value: false, source: "default" },
          calmMotion: { value: false, source: "default" },
          density: { value: "mission-control", source: "default" },
          sidebarTextSize: { value: "md", source: "default" },
          transcriptTextSize: { value: "md", source: "default" },
        },
        codexProfileModel: { value: "shared", source: "default" },
        messagingAcknowledgment: { value: null, source: "default" },
        interactiveSvgSkipNotice: { value: false, source: "default" },
        interactiveSvgAutoOpen: { value: false, source: "default" },
        htmlPreviewRunScripts: { value: false, source: "default" },
      },
      onboarding: {
        completed: { value: true, source: "default" },
        completedSource: { value: "migrated", source: "default" },
      },
      experimental: {
        chatReplyComposer: {
          value: "tiptap-wysiwyg-markdown-chips",
          source: "default",
        },
        fullAccessRiskWarningDismissed: {
          value: false,
          source: "default",
        },
        threadPricingSummary: {
          value: true,
          source: "default",
        },
        threadPricingDisplayUsd: {
          value: true,
          source: "default",
        },
        threadPricingDisplayCodexCredits: {
          value: false,
          source: "default",
        },
        tokenMiserEnabled: {
          value: false,
          source: "default",
        },
        tokenMiserDefaultEnabled: {
          value: true,
          source: "default",
        },
        codexDefaultModeRequestUserInput: {
          value: false,
          source: "default",
        },
        codexSkillQuestionsWarningDismissed: {
          value: false,
          source: "default",
        },
      },
      imageUploads: {
        pastedImageMaxPatches: { value: 1536, source: "default" },
      },
      updates: {
        channel: { value: "latest", source: "default" },
        train: { value: "stable", source: "default" },
        selectionSource: "inferred",
      },
      integratedTerminal: {
        windowsShell: { value: "auto", source: "default" },
      },
      ui: {
        sidebarHidden: { value: false, source: "default" },
        contextRailPinned: { value: false, source: "default" },
        projectIndexHidden: { value: false, source: "default" },
        projectIndexWidth: { value: null, source: "default" },
        activeContextTab: { value: "info", source: "default" },
        editedFilesDock: { value: "above", source: "default" },
        actionRunsDock: { value: "above", source: "default" },
        launchpadConnectionsDock: { value: "launchpad", source: "default" },
        threadPortsDock: { value: "header", source: "default" },
      },
      federation: {
        mode: { value: "disabled", source: "default" },
        protocolMode: { value: "legacy", source: "default" },
        directConnections: { value: false, source: "default" },
        pwrdrvrConnectRoute: { value: "fallback", source: "default" },
        pwrdrvrConnectPhones: { value: false, source: "default" },
        vpnPreference: { value: "avoid", source: "default" },
        memberRole: { value: "full", source: "default" },
        instanceLabel: { value: "", source: "default" },
        instanceNotes: { value: "", source: "default" },
        listenHost: { value: "127.0.0.1", source: "default" },
        listenPort: { value: 8765, source: "default" },
        compressionEnabled: { value: true, source: "default" },
        resourceCheckoutsEnabled: { value: true, source: "default" },
        allowRemoteShells: { value: true, source: "default" },
        sharePhoneCapacity: { value: false, source: "default" },
        sharePhoneConnection: { value: false, source: "default" },
        allowPortForwarding: { value: false, source: "default" },
        allowFilePush: { value: false, source: "default" },
        allowFilePull: { value: false, source: "default" },
        allowFilePullOutsideThreadDirectories: { value: false, source: "default" },
        filePushDirectory: { value: "", source: "default" },
        publicUrl: { value: "", source: "default" },
        gatewayUrl: { value: "", source: "default" },
        gatewayEndpoints: { value: [], source: "default" },
        advertisedEndpoints: { value: [], source: "default" },
        cloudflareEndpoint: { value: "", source: "default" },
        cloudflareMtlsEnabled: { value: false, source: "default" },
        cloudflareAccessServiceAuthEnabled: { value: false, source: "default" },
        cloudflareAccessOAuthEnabled: { value: false, source: "default" },
        instancePrivateKey: {
          configured: false,
          source: "unset",
          writable: true,
        },
        noiseStaticPrivateKey: {
          configured: false,
          source: "unset",
          writable: true,
        },
        cloudflareClientCertificate: {
          configured: false,
          source: "unset",
          writable: true,
        },
        cloudflareClientPrivateKey: {
          configured: false,
          source: "unset",
          writable: true,
        },
        cloudflareAccessClientId: {
          configured: false,
          source: "unset",
          writable: true,
        },
        cloudflareAccessClientSecret: {
          configured: false,
          source: "unset",
          writable: true,
        },
      },
      messaging: {
        enabled: {
          value: true,
          source: "default",
        },
        allowFullAccessEscalation: {
          value: true,
          source: "default",
        },
        allowFullAccessThreadResume: {
          value: true,
          source: "default",
        },
        fullAccessWarning: {
          value: "dismissable",
          source: "default",
        },
        inputDebounceMs: {
          value: 500,
          source: "default",
        },
        toolUpdateMode: {
          value: "show_some",
          source: "default",
        },
        managerToolUpdateMode: {
          value: "show_none",
          source: "default",
        },
        showStreamingOption: { value: false, source: "default" },
        attachments: {
          imageProfile: { value: "medium", source: "default" },
          pdfProfile: { value: "high", source: "default" },
          maxAttachmentBytes: { value: 10485760, source: "default" },
          maxAttachmentCount: { value: 4, source: "default" },
        },
        telegram: {
          enabled: { value: true, source: "config" },
          responseMode: { value: "every_message", source: "default" },
          streamingResponses: { value: true, source: "config" },
          botToken: {
            configured: true,
            source: "keychain",
            writable: true,
          },
          authorizedUserIds: {
            value: [
              { id: "111111111", displayName: "" },
              { id: "222222222", displayName: "Harold" },
            ],
            source: "config",
          },
          authorizedSupergroups: {
            value: [],
            source: "config",
          },
        },
        discord: {
          enabled: { value: false, source: "default" },
          responseMode: { value: "every_message", source: "default" },
          responseModeOverrides: { value: [], source: "default" },
          streamingResponses: { value: false, source: "default" },
          botToken: {
            configured: true,
            source: "env",
            writable: false,
            overriddenByEnv: true,
          },
          applicationId: { value: "", source: "default" },
          authorizedUserIds: { value: [], source: "default" },
          authorizedGuilds: { value: [], source: "default" },
        },
        mattermost: {
          enabled: { value: false, source: "default" },
          streamingResponses: { value: false, source: "default" },
          botToken: {
            configured: false,
            source: "unset",
            writable: true,
          },
          hmacSecret: {
            configured: false,
            source: "unset",
            writable: true,
          },
          serverUrl: { value: "", source: "default" },
          callbackBaseUrl: { value: "", source: "default" },
          slashCommandPrefix: { value: "pwragent_", source: "default" },
          registerSlashCommands: { value: false, source: "default" },
          authorizedUserIds: { value: [], source: "default" },
          authorizedTeams: { value: [], source: "default" },
          authorizedConversations: { value: [], source: "default" },
        },
        slack: {
          enabled: { value: false, source: "default" },
          liveWorkingCards: { value: false, source: "default" },
          responseMode: { value: "mention_only", source: "default" },
          streamingResponses: { value: false, source: "default" },
          botToken: {
            configured: false,
            source: "unset",
            writable: true,
          },
          appToken: {
            configured: false,
            source: "unset",
            writable: true,
          },
          signingSecret: {
            configured: false,
            source: "unset",
            writable: true,
          },
          appName: { value: "PwrAgent", source: "default" },
          workspaceUrl: { value: "", source: "default" },
          inboundMode: { value: "socket", source: "default" },
          teamAuthorizationMode: { value: "approved_only", source: "default" },
          channelAuthorizationMode: { value: "approved_only", source: "default" },
          dmAccessMode: { value: "authorized_users", source: "default" },
          groupDmAccessMode: { value: "none", source: "default" },
          channelUserAccessMode: { value: "authorized_users", source: "default" },
          slashCommandPrefix: { value: "pwragent_", source: "default" },
          registerSlashCommands: { value: false, source: "default" },
          authorizedUserIds: { value: [], source: "default" },
          authorizedWorkspaces: { value: [], source: "default" },
          authorizedChannels: { value: [], source: "default" },
        },
        feishu: {
          enabled: { value: false, source: "default" },
          streamingResponses: { value: false, source: "default" },
          appId: { configured: false, source: "unset", writable: true },
          appSecret: { configured: false, source: "unset", writable: true },
          encryptKey: { configured: false, source: "unset", writable: true },
          verificationToken: { configured: false, source: "unset", writable: true },
          inboundMode: { value: "persistent", source: "default" },
          tenantRegion: { value: "feishu", source: "default" },
          tenantUrl: { value: "", source: "default" },
          callbackBaseUrl: { value: "", source: "default" },
          slashCommandPrefix: { value: "pwragent_", source: "default" },
          registerSlashCommands: { value: false, source: "default" },
          authorizedUserIds: { value: [], source: "default" },
          authorizedChats: { value: [], source: "default" },
          authorizedTenants: { value: [], source: "default" },
        },
        line: {
          enabled: { value: false, source: "default" },
          streamingResponses: { value: false, source: "default" },
          channelAccessToken: {
            configured: false,
            source: "unset",
            writable: true,
          },
          channelSecret: {
            configured: false,
            source: "unset",
            writable: true,
          },
          webhookUrl: { value: "", source: "default" },
          callbackBaseUrl: { value: "", source: "default" },
          botUserId: { value: "", source: "default" },
          authorizedUserIds: { value: [], source: "default" },
          authorizedGroups: { value: [], source: "default" },
          authorizedRooms: { value: [], source: "default" },
        },
      },
      models: {
        providerDefaults: {},
        codex: {
          path: { value: "", source: "default" },
          profile: { value: "", source: "default" },
          discovery: {
            candidates: [],
          },
          profiles: {
            profileRoot: "/home/example/.codex/profiles",
            effectiveCodexHome: "/home/example/.codex",
            profiles: [],
          },
        },
      },
      acpAgents: {
        antigravity: { cliPath: { value: "", source: "default" }, enabled: true },
        gemini: {
          cliPath: { value: "", source: "default" },
          enabled: true,
        },
        grok: {
          cliPath: { value: "", source: "default" },
          enabled: true,
        },
        kimi: {
          cliPath: { value: "", source: "default" },
          enabled: true,
        },
        opencode: {
          cliPath: { value: "", source: "default" },
          enabled: true,
        },
        qwen: {
          cliPath: { value: "", source: "default" },
          enabled: true,
        },
      },
      git: {
        backgroundPrPolling: { value: true, source: "default" },
        prAutoDispatchAllowed: { value: true, source: "default" },
        defaultPrAutoDispatchEnabled: { value: true, source: "default" },
        prAutoDispatchBudgetCapacity: { value: 30, source: "default" },
        prAutoDispatchBudgetRefillPerMinute: {
          value: 1,
          source: "default",
        },
        pausePrAutoDispatchWhenBudgetEmpty: {
          value: true,
          source: "default",
        },
        defaultMergeMethod: { value: "squash", source: "default" },
        agentTools: {
          enabled: { value: true, source: "default" },
          access: {
            read: { value: "allow", source: "default" },
            pull_requests: { value: "auto", source: "default" },
            comments: { value: "auto", source: "default" },
            issues: { value: "auto", source: "default" },
            ci: { value: "auto", source: "default" },
            stacks: { value: "auto", source: "default" },
            approve_merge: { value: "ask", source: "default" },
            stack_publish: { value: "ask", source: "default" },
          },
        },
      },
      applications: {
        editors: [],
        terminals: [],
        preferredEditorId: { value: "", source: "default" },
        preferredTerminalId: { value: "", source: "default" },
        gh: {
          enabled: { value: false, source: "default" },
          path: { value: "", source: "default" },
          discovery: { candidates: [] },
        },
        git: {
          path: { value: "", source: "default" },
          discovery: { candidates: [] },
        },
      },
      worktrees: {
        storage: { value: "user-home", source: "default" },
        effectivePath: "/home/example/.pwragent/worktrees",
      },
    };

    const encoded = JSON.stringify(snapshot);

    expect(encoded).toContain("keychain");
    expect(encoded).not.toContain("123456789:");
    expect(encoded).not.toContain("discord-token");
    expect(encoded).not.toContain("xai-");
  });

  it("validates the active composer option", () => {
    expect(isDesktopChatReplyComposer("textarea")).toBe(false);
    expect(isDesktopChatReplyComposer("tiptap-chips")).toBe(false);
    expect(isDesktopChatReplyComposer("tiptap-wysiwyg-markdown-chips")).toBe(true);
    expect(isDesktopChatReplyComposer("custom-widget-chips")).toBe(false);
    expect(isDesktopChatReplyComposer("markdown")).toBe(false);
  });
});

describe("inferDesktopUpdateSelection", () => {
  it("maps website download versions onto the matching train and track", () => {
    expect(inferDesktopUpdateSelection("1.0.1")).toEqual({
      train: "stable",
      channel: "latest",
    });
    expect(inferDesktopUpdateSelection("1.0.1-prerelease.5")).toEqual({
      train: "stable",
      channel: "prerelease",
    });
    expect(inferDesktopUpdateSelection("1.1.0-beta.2")).toEqual({
      train: "beta",
      channel: "latest",
    });
    expect(inferDesktopUpdateSelection("v1.1.0-alpha.7")).toEqual({
      train: "beta",
      channel: "prerelease",
    });
  });

  it("keeps historical 1.0.0-beta builds on Stable Latest", () => {
    expect(inferDesktopUpdateSelection("1.0.0-beta.50")).toEqual({
      train: "stable",
      channel: "latest",
    });
  });
});

describe("isDesktopUpdateSelectionSource", () => {
  it("accepts only the two derived sources", () => {
    expect(isDesktopUpdateSelectionSource("inferred")).toBe(true);
    expect(isDesktopUpdateSelectionSource("user")).toBe(true);
    // The guard is what a hand-edited config passes through, so anything
    // else must re-derive rather than be trusted as a pin.
    expect(isDesktopUpdateSelectionSource("User")).toBe(false);
    expect(isDesktopUpdateSelectionSource("config")).toBe(false);
    expect(isDesktopUpdateSelectionSource(undefined)).toBe(false);
    expect(isDesktopUpdateSelectionSource(true)).toBe(false);
  });

  it("defaults to inferring from the running binary", () => {
    expect(DESKTOP_UPDATE_SELECTION_SOURCE_DEFAULT).toBe("inferred");
  });
});

describe("resolveDesktopUpdateSelection", () => {
  const ALPHA = "1.1.0-alpha.7";

  it("re-derives an inferred selection from the running binary", () => {
    expect(
      resolveDesktopUpdateSelection({ selectionSource: "inferred" }, ALPHA),
    ).toEqual({ channel: "prerelease", train: "beta", selectionSource: "inferred" });
    expect(resolveDesktopUpdateSelection(undefined, ALPHA)).toEqual({
      channel: "prerelease",
      train: "beta",
      selectionSource: "inferred",
    });
  });

  it("re-derives a legacy half pair rather than reading it as a Stable pin", () => {
    // `channel` shipped before `train` did, so this is what every config
    // written by an older build looks like. Reading it as a pin is what
    // stranded alpha installs on the last stable release.
    expect(resolveDesktopUpdateSelection({ channel: "latest" }, ALPHA)).toEqual({
      channel: "prerelease",
      train: "beta",
      selectionSource: "inferred",
    });
  });

  it("re-derives the historical unchosen pair", () => {
    expect(
      resolveDesktopUpdateSelection({ channel: "latest", train: "stable" }, ALPHA),
    ).toEqual({ channel: "prerelease", train: "beta", selectionSource: "inferred" });
  });

  it("honors a legacy complete non-default pair as a pin", () => {
    expect(
      resolveDesktopUpdateSelection({ channel: "latest", train: "beta" }, "1.0.3"),
    ).toEqual({ channel: "latest", train: "beta", selectionSource: "user" });
  });

  it("honors an explicit pin per axis when one axis is missing", () => {
    // Re-inferring the whole pair would discard the axis that IS valid and
    // move a deliberate Stable pin onto the alpha feed.
    expect(
      resolveDesktopUpdateSelection(
        { train: "stable", selectionSource: "user" },
        ALPHA,
      ),
    ).toEqual({ channel: "latest", train: "stable", selectionSource: "user" });
  });
});

describe("legacyDesktopUpdateSelectionSource", () => {
  it("treats anything short of a complete non-default pair as unchosen", () => {
    expect(legacyDesktopUpdateSelectionSource(undefined, undefined)).toBe("inferred");
    expect(legacyDesktopUpdateSelectionSource("prerelease", undefined)).toBe("inferred");
    expect(legacyDesktopUpdateSelectionSource(undefined, "beta")).toBe("inferred");
    expect(legacyDesktopUpdateSelectionSource("latest", "stable")).toBe("inferred");
    expect(legacyDesktopUpdateSelectionSource("prerelease", "stable")).toBe("user");
    expect(legacyDesktopUpdateSelectionSource("latest", "beta")).toBe("user");
    expect(legacyDesktopUpdateSelectionSource("prerelease", "beta")).toBe("user");
  });
});
