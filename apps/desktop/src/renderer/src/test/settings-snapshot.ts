import { migrateHotCpuCaptureRules } from "@pwragent/shared/hot-cpu-rules";
import type { DesktopSettingsSnapshot } from "@pwragent/shared/contracts/settings";

/**
 * A complete settings snapshot with every value at a contrived default, for
 * tests and the renderer-layout harness. `overrides` replaces top-level
 * groups whole.
 */
export function createSettingsSnapshot(
  overrides: Partial<DesktopSettingsSnapshot> = {},
): DesktopSettingsSnapshot {
  return {
    fetchedAt: 1,
    configPath: "/tmp/pwragent/config.toml",
    runtime: {
      messaging: {
        disabled: false,
      },
    },
    secretStorage: {
      available: true,
      backend: "memory",
      encrypted: false,
    },
    general: {
      confirmQuitWithInProgressThreads: {
        value: true,
        source: "default",
      },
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
        outputCapHitsEnabled: { value: true, source: "config" },
        repeatedLargeOutputsEnabled: { value: true, source: "config" },
        repeatedLargeOutputMinimumCalls: { value: 5, source: "default" },
        repeatedLargeOutputMinimumPercent: { value: 50, source: "default" },
        repeatedQueuedChecksEnabled: { value: true, source: "config" },
      },
      spendAlerts: {
        activeTurnSpendEnabled: { value: true, source: "config" },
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
      // On record, so Messaging tests reach the forms. The safety gate's own
      // tests clear it.
      messagingAcknowledgment: {
        value: { acknowledgedAt: "2026-01-02T03:04:05.000Z", providers: [] },
        source: "config",
      },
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
      pastedImageMaxPatches: { value: 4096, source: "default" },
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
    },
    federation: {
      mode: { value: "disabled", source: "default" },
      memberRole: { value: "full", source: "default" },
      instanceLabel: { value: "", source: "default" },
      instanceNotes: { value: "", source: "default" },
      listenHost: { value: "127.0.0.1", source: "default" },
      listenPort: { value: 47830, source: "default" },
      compressionEnabled: { value: true, source: "default" },
      resourceCheckoutsEnabled: { value: true, source: "default" },
      allowRemoteShells: { value: true, source: "default" },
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
      cloudflareAccessServiceAuthEnabled: {
        value: false,
        source: "default",
      },
      cloudflareAccessOAuthEnabled: {
        value: false,
        source: "default",
      },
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
      enabled: { value: true, source: "default" },
      allowFullAccessEscalation: { value: true, source: "default" },
      allowFullAccessThreadResume: { value: true, source: "default" },
      fullAccessWarning: { value: "dismissable", source: "default" },
      inputDebounceMs: { value: 500, source: "default" },
      toolUpdateMode: { value: "show_some", source: "default" },
      managerToolUpdateMode: { value: "show_none", source: "default" },
      showStreamingOption: { value: false, source: "default" },
      telegram: {
        enabled: { value: false, source: "default" },
        responseMode: { value: "every_message", source: "default" },
        streamingResponses: { value: false, source: "default" },
        botToken: { configured: false, source: "unset", writable: true },
        authorizedUserIds: { value: [], source: "default" },
        authorizedSupergroups: { value: [], source: "default" },
      },
      discord: {
        enabled: { value: false, source: "default" },
        responseMode: { value: "every_message", source: "default" },
        responseModeOverrides: { value: [], source: "default" },
        streamingResponses: { value: false, source: "default" },
        botToken: { configured: false, source: "unset", writable: true },
        applicationId: { value: "", source: "default" },
        authorizedUserIds: { value: [], source: "default" },
        authorizedGuilds: { value: [], source: "default" },
      },
      mattermost: {
        enabled: { value: false, source: "default" },
        streamingResponses: { value: false, source: "default" },
        botToken: { configured: false, source: "unset", writable: true },
        hmacSecret: { configured: false, source: "unset", writable: true },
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
        botToken: { configured: false, source: "unset", writable: true },
        appToken: { configured: false, source: "unset", writable: true },
        signingSecret: { configured: false, source: "unset", writable: true },
        appName: { value: "PwrAgent - fixture-user", source: "default" },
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
        channelAccessToken: { configured: false, source: "unset", writable: true },
        channelSecret: { configured: false, source: "unset", writable: true },
        webhookUrl: { value: "", source: "default" },
        callbackBaseUrl: { value: "", source: "default" },
        botUserId: { value: "", source: "default" },
        authorizedUserIds: { value: [], source: "default" },
        authorizedGroups: { value: [], source: "default" },
        authorizedRooms: { value: [], source: "default" },
      },
      attachments: {
        imageProfile: { value: "medium", source: "default" },
        pdfProfile: { value: "high", source: "default" },
        maxAttachmentBytes: { value: 10485760, source: "default" },
        maxAttachmentCount: { value: 4, source: "default" },
      },
    },
    models: {
      codex: {
        path: { value: "", source: "default" },
        profile: { value: "", source: "default" },
        discovery: {
          selectedCommand: "/usr/local/bin/codex",
          selectedSource: "path",
          candidates: [
            {
              command: "/usr/local/bin/codex",
              executable: true,
              selected: true,
              source: "path",
              version: "0.130.0",
            },
            {
              command: "/Applications/Codex.app/Contents/Resources/codex",
              executable: true,
              selected: false,
              source: "application",
              version: "0.120.0",
            },
          ],
        },
        profiles: {
          profileRoot: "/home/example/.codex/profiles",
          effectiveCodexHome: "/home/example/.codex",
          profiles: [
            {
              name: "",
              displayName: "System default",
              codexHome: "/home/example/.codex",
              source: "default",
              exists: true,
              selected: true,
              hasAuthFile: true,
              hasConfigFile: true,
            },
            {
              name: "work",
              displayName: "work",
              codexHome: "/home/example/.codex/profiles/work",
              accountEmail: "work@example.com",
              source: "directory",
              exists: true,
              selected: false,
              hasAuthFile: true,
              hasConfigFile: false,
            },
          ],
        },
      },
    },
    acpAgents: {
      antigravity: { cliPath: { value: "", source: "default" }, enabled: true },
      gemini: { cliPath: { value: "", source: "default" }, enabled: true },
      grok: { cliPath: { value: "", source: "default" }, enabled: true },
      kimi: { cliPath: { value: "", source: "default" }, enabled: true },
      qwen: { cliPath: { value: "", source: "default" }, enabled: true },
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
          stack_publish: { value: "ask", source: "default" },
          approve_merge: { value: "ask", source: "default" },
        },
      },
    },
    applications: {
      editors: [
        {
          id: "vscode",
          kind: "editor",
          name: "VS Code",
          source: "application",
          appPath: "/Applications/Visual Studio Code.app",
          iconDataUrl: "data:image/png;base64,editor",
          canOpenWorkspace: true,
        },
      ],
      terminals: [
        {
          id: "terminal",
          kind: "terminal",
          name: "Terminal",
          source: "application",
          appPath: "/System/Applications/Utilities/Terminal.app",
          iconDataUrl: "data:image/png;base64,terminal",
          canOpenWorkspace: true,
        },
        {
          id: "ghostty",
          kind: "terminal",
          name: "Ghostty",
          source: "application",
          appPath: "/Applications/Ghostty.app",
          iconDataUrl: "data:image/png;base64,terminal",
          canOpenWorkspace: true,
        },
      ],
      preferredEditorId: { value: "", source: "default" },
      preferredTerminalId: { value: "", source: "default" },
      gh: {
        enabled: { value: false, source: "default" },
        path: { value: "", source: "default" },
        discovery: { candidates: [] },
      },
      git: {
        path: { value: "", source: "default" },
        discovery: {
          selectedCommand: "/opt/homebrew/bin/git",
          selectedSource: "homebrew",
          candidates: [
            {
              command: "/opt/homebrew/bin/git",
              source: "homebrew",
              executable: true,
              selected: true,
              version: "2.39.1",
            },
          ],
        },
      },
    },
    worktrees: {
      storage: { value: "user-home", source: "default" },
      effectivePath: "/home/example/.pwragent/worktrees",
    },
    ...overrides,
  };
}
