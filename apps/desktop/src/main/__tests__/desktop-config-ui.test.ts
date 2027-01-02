import { describe, it, expect } from "vitest";
import {
  parseDesktopSettingsToml,
  desktopSettingsPatchToEdits,
} from "../settings/desktop-config";
import { applyTomlEdits, parseTomlTables } from "../settings/toml-editor";

describe("audio transcription preference", () => {
  it.each([false, true])("persists an explicit setting of %s", (enabled) => {
    const edits = desktopSettingsPatchToEdits({
      models: { audioTranscriptionEnabled: enabled },
    });
    const written = applyTomlEdits("", edits);
    expect(parseDesktopSettingsToml(written, "test.toml").models?.audioTranscriptionEnabled)
      .toBe(enabled);
  });
});

describe("desktop config provider model defaults", () => {
  it("reads legacy endpoint defaults without treating them as OpenAI and converts only on save", () => {
    const source = [
      "# operator comment", "[models]", 'unrelated = "keep"',
      "[[models.provider_defaults]]", 'provider = "codex"', 'model = "@mathos/old"',
      `reasoning_efforts = '{"gpt-test":"high","@mathos/old":"low"}'`,
      'execution_mode = "default"', "",
    ].join("\n");
    const defaults = parseDesktopSettingsToml(source, "test.toml").models!.providerDefaults!;
    expect(defaults).toEqual({
      codex: { reasoningEffortsByModel: { "gpt-test": "high" }, executionMode: "default" },
      "codex-provider:mathos": {
        model: "@mathos/old", reasoningEffortsByModel: { "@mathos/old": "low" }, executionMode: "default",
      },
    });
    const saved = applyTomlEdits(source, desktopSettingsPatchToEdits({
      models: { providerDefaults: defaults },
    }, parseTomlTables(source, "test.toml")));
    expect(saved).toContain("# operator comment");
    expect(saved).toContain('unrelated = "keep"');
    expect(saved).toContain('provider = "codex-provider:mathos"');
    expect(saved.match(/# pwragent-legacy-settings key=provider_defaults/g)).toHaveLength(1);
    expect(parseTomlTables(saved, "test.toml").models.provider_defaults).toEqual([{
      provider: "codex", model: "@mathos/old",
      reasoning_efforts: JSON.stringify({ "gpt-test": "high", "@mathos/old": "low" }), execution_mode: "default",
    }]);
    expect(parseDesktopSettingsToml(saved, "test.toml").models!.providerDefaults).toEqual(defaults);
    expect(applyTomlEdits(saved, desktopSettingsPatchToEdits({
      models: { providerDefaults: defaults },
    }, parseTomlTables(saved, "test.toml")))).toBe(saved);
  });

  it.each(['"malformed"', '["wrong shape"]', '[{ model = "missing provider" }]'])("falls back from a malformed canonical defaults value: %s", (value) => {
    const source = `[models]\nmodel_provider_defaults = ${value}\n[[models.provider_defaults]]\nprovider = "codex"\nmodel = "gpt-old"\n`;
    expect(parseDesktopSettingsToml(source, "test.toml").models?.providerDefaults?.codex?.model).toBe("gpt-old");
  });

  it("prefers canonical defaults, including an explicit empty array, to legacy rows", () => {
    const legacy = '[[models.provider_defaults]]\nprovider = "codex"\nmodel = "gpt-old"\n';
    expect(parseDesktopSettingsToml('[models]\nmodel_provider_defaults = []\n' + legacy, "test.toml").models?.providerDefaults).toBeUndefined();
    const source = legacy + '[[models.model_provider_defaults]]\nprovider = "codex"\nmodel = "gpt-new"\n';
    expect(parseDesktopSettingsToml(source, "test.toml").models?.providerDefaults?.codex?.model).toBe("gpt-new");
  });

  it("writes independent endpoint preferences to the canonical key in a new config", () => {
    const defaults = {
      codex: { model: "gpt-test", reasoningEffortsByModel: { "gpt-test": "high" }, executionMode: "auto" as const },
      "codex-provider:mathos": {
        model: "@mathos/model", reasoningEffortsByModel: { "@mathos/model": "low" }, executionMode: "default" as const,
      },
      "codex-provider:bonsai": { reasoningEffortsByModel: {}, executionMode: "full-access" as const },
    };
    const saved = applyTomlEdits("", desktopSettingsPatchToEdits({ models: { providerDefaults: defaults } }));
    expect(parseDesktopSettingsToml(saved, "test.toml").models?.providerDefaults).toEqual(defaults);
    expect(saved).toContain("[[models.model_provider_defaults]]");
    expect(saved).not.toContain("[[models.provider_defaults]]");
  });

  it("round-trips provider models and per-model reasoning", () => {
    const edits = desktopSettingsPatchToEdits({
      models: {
        providerDefaults: {
          codex: {
            model: "gpt-5.6-sol",
            reasoningEffortsByModel: {
              "gpt-5.6-sol": "high",
              "gpt-5.6-terra": "xhigh",
            },
          },
          "acp:kimi": {
            model: "kimi-k3",
            reasoningEffortsByModel: {
              "kimi-k3": "thinking",
            },
          },
        },
      },
    });
    const written = applyTomlEdits("", edits);

    expect(written).toContain("[[models.model_provider_defaults]]");
    expect(parseDesktopSettingsToml(written, "test.toml").models).toEqual({
      providerDefaults: {
        codex: {
          model: "gpt-5.6-sol",
          reasoningEffortsByModel: {
            "gpt-5.6-sol": "high",
            "gpt-5.6-terra": "xhigh",
          },
        },
        "acp:kimi": {
          model: "kimi-k3",
          reasoningEffortsByModel: {
            "kimi-k3": "thinking",
          },
        },
      },
    });
  });

  it("round-trips a provider's access default, alone or beside a model", () => {
    const written = applyTomlEdits("", desktopSettingsPatchToEdits({
      models: {
        providerDefaults: {
          claude: { reasoningEffortsByModel: {}, executionMode: "full-access" },
          codex: {
            model: "gpt-5.6-sol",
            reasoningEffortsByModel: {},
            executionMode: "default",
          },
        },
      },
    }));

    expect(written).toContain('execution_mode = "full-access"');
    expect(parseDesktopSettingsToml(written, "test.toml").models).toEqual({
      providerDefaults: {
        claude: { reasoningEffortsByModel: {}, executionMode: "full-access" },
        codex: {
          model: "gpt-5.6-sol",
          reasoningEffortsByModel: {},
          executionMode: "default",
        },
      },
    });
  });

  it("fails closed to default on an unknown access value so typos never escalate to Full Access", () => {
    const parsed = parseDesktopSettingsToml([
      "[[models.provider_defaults]]",
      'provider = "claude"',
      'execution_mode = "yolo"',
      'model = "opus"',
      "",
    ].join("\n"), "test.toml");

    expect(parsed.models?.providerDefaults).toEqual({
      claude: { model: "opus", reasoningEffortsByModel: {}, executionMode: "default" },
    });
  });

  it("preserves explicit default, auto, and full-access choices while keeping absent unset", () => {
    const parsed = parseDesktopSettingsToml([
      "[[models.model_provider_defaults]]",
      'provider = "codex"',
      'execution_mode = "default"',
      "",
      "[[models.model_provider_defaults]]",
      'provider = "claude"',
      'execution_mode = "auto"',
      "",
      "[[models.model_provider_defaults]]",
      'provider = "acp:antigravity"',
      'execution_mode = "full-access"',
      "",
      "[[models.model_provider_defaults]]",
      'provider = "acp:grok"',
      'model = "grok-code"',
      "",
      "[[models.model_provider_defaults]]",
      'provider = "codex-provider:mathos"',
      'execution_mode = "defautl"',
      "",
    ].join("\n"), "test.toml");

    expect(parsed.models?.providerDefaults).toEqual({
      codex: { reasoningEffortsByModel: {}, executionMode: "default" },
      claude: { reasoningEffortsByModel: {}, executionMode: "auto" },
      "acp:antigravity": { reasoningEffortsByModel: {}, executionMode: "full-access" },
      "acp:grok": { model: "grok-code", reasoningEffortsByModel: {} },
      "codex-provider:mathos": { reasoningEffortsByModel: {}, executionMode: "default" },
    });
  });

  it("keeps unavailable preferences and replaces the full defaults array", () => {
    const existing = applyTomlEdits(
      "",
      desktopSettingsPatchToEdits({
        models: {
          providerDefaults: {
            codex: {
              model: "retired-model",
              reasoningEffortsByModel: {
                "retired-model": "high",
              },
            },
          },
        },
      }),
    );
    const written = applyTomlEdits(
      existing,
      desktopSettingsPatchToEdits(
        {
          models: {
            providerDefaults: {},
          },
        },
        parseTomlTables(existing, "test.toml"),
      ),
    );

    expect(written).not.toContain("[[models.provider_defaults]]");
    expect(
      parseDesktopSettingsToml(written, "test.toml").models,
    ).toBeUndefined();
  });

  it("round-trips thread migration revisions and the Codex Fast policy", () => {
    const edits = desktopSettingsPatchToEdits({
      models: {
        providerThreadMigrations: {
          codex: {
            revision: "migration-2",
            model: "gpt-5.6-sol",
            reasoningEffort: "high",
            sourceModels: ["gpt-5.4", "gpt-5.5"],
            includeThreadsWithoutModel: true,
            createdAt: 2_000,
          },
          "acp:kimi": {
            revision: "migration-1",
            model: "kimi-k3",
            createdAt: 1_000,
          },
        },
        codex: {
          allowFast: false,
        },
      },
    });
    const written = applyTomlEdits("", edits);

    expect(written).toContain("allow_fast = false");
    expect(written).toContain("[[models.provider_thread_migrations]]");
    expect(parseDesktopSettingsToml(written, "test.toml").models).toEqual({
      providerThreadMigrations: {
        codex: {
          revision: "migration-2",
          model: "gpt-5.6-sol",
          reasoningEffort: "high",
          sourceModels: ["gpt-5.4", "gpt-5.5"],
          includeThreadsWithoutModel: true,
          createdAt: 2_000,
        },
        "acp:kimi": {
          revision: "migration-1",
          model: "kimi-k3",
          createdAt: 1_000,
        },
      },
      codex: {
        allowFast: false,
      },
    });
  });
});

// Regression: the `[ui]` window-layout section (sidebar hidden, context-rail
// pinned, active tab, edited-files dock) must survive the read path.
// `pruneEmptyConfig` reconstructs the config section-by-section, so a newly
// added section that it doesn't copy is silently dropped — which made
// persisted layout prefs never restore on relaunch.
describe("desktop config [ui] section", () => {
  it("reads [ui] booleans + strings into config.ui", () => {
    const src = [
      "[general.appearance]",
      'theme = "light"',
      "",
      "[ui]",
      "context_rail_pinned = true",
      "sidebar_hidden = true",
      'active_context_tab = "providers"',
      'edited_files_dock = "sidebar"',
      'launchpad_connections_dock = "sidebar"',
      'thread_ports_dock = "sidebar"',
      "",
    ].join("\n");

    const config = parseDesktopSettingsToml(src, "test.toml");

    expect(config.ui).toEqual({
      contextRailPinned: true,
      sidebarHidden: true,
      activeContextTab: "providers",
      editedFilesDock: "sidebar",
      launchpadConnectionsDock: "sidebar",
      threadPortsDock: "sidebar",
    });
  });

  it("omits config.ui when the section is absent", () => {
    const config = parseDesktopSettingsToml('[general]\ndeveloper_mode = true\n', "test.toml");
    expect(config.ui).toBeUndefined();
  });

  it("round-trips a write then read of the [ui] section", () => {
    // `context_rail_pinned` defaults to pinned-open, so its persisted
    // non-default value is `false` (an explicit unpin).
    const edits = desktopSettingsPatchToEdits({
      ui: {
        sidebarHidden: true,
        contextRailPinned: false,
        activeContextTab: "providers",
        editedFilesDock: "sidebar",
        launchpadConnectionsDock: "sidebar",
        threadPortsDock: "sidebar",
      },
    });
    const written = applyTomlEdits("", edits);
    const config = parseDesktopSettingsToml(written, "test.toml");

    expect(config.ui).toEqual({
      sidebarHidden: true,
      contextRailPinned: false,
      activeContextTab: "providers",
      editedFilesDock: "sidebar",
      launchpadConnectionsDock: "sidebar",
      threadPortsDock: "sidebar",
    });
  });

  it("persists the project index's hide and dragged width, and drops both at their defaults", () => {
    const written = applyTomlEdits(
      "",
      desktopSettingsPatchToEdits({
        ui: { projectIndexHidden: true, projectIndexWidth: 131.6 },
      }),
    );
    expect(written).toContain("project_index_hidden = true");
    expect(written).toContain("project_index_width = 132");
    expect(parseDesktopSettingsToml(written, "test.toml").ui).toEqual({
      projectIndexHidden: true,
      projectIndexWidth: 132,
    });

    // Shown is the default, and a null width (double-click on the grip)
    // returns the column to its longest name, so neither key remains.
    const reverted = applyTomlEdits(
      written,
      desktopSettingsPatchToEdits(
        { ui: { projectIndexHidden: false, projectIndexWidth: null } },
        parseTomlTables(written, "test.toml"),
      ),
    );
    expect(parseDesktopSettingsToml(reverted, "test.toml").ui).toBeUndefined();
  });

  it("ignores a project index width that is not a positive number", () => {
    const config = parseDesktopSettingsToml(
      "[ui]\nproject_index_width = -12\n",
      "test.toml",
    );
    expect(config.ui?.projectIndexWidth).toBeUndefined();
  });

  it("deletes default-valued [ui] keys on write (off/pinned/info/above are absent on disk)", () => {
    const existing = [
      "[ui]",
      "sidebar_hidden = true",
      "context_rail_pinned = false",
      'active_context_tab = "providers"',
      'edited_files_dock = "sidebar"',
      'launchpad_connections_dock = "sidebar"',
      'thread_ports_dock = "sidebar"',
      "",
    ].join("\n");
    const edits = desktopSettingsPatchToEdits(
      {
        ui: {
          // Defaults: sidebar shown, rail pinned-open, info tab, dock above,
          // connection cards on the launchpad.
          sidebarHidden: false,
          contextRailPinned: true,
          activeContextTab: "info",
          editedFilesDock: "above",
          launchpadConnectionsDock: "launchpad",
          threadPortsDock: "header",
        },
      },
      parseTomlTables(existing, "test.toml"),
    );
    const written = applyTomlEdits(existing, edits);
    const config = parseDesktopSettingsToml(written, "test.toml");

    // All five reverted to defaults → the section carries no values.
    expect(config.ui).toBeUndefined();
  });
});

describe("desktop config [ui.logs] section", () => {
  it("round-trips the Logs window preferences", () => {
    const edits = desktopSettingsPatchToEdits({
      ui: {
        logs: {
          wrap: false,
          searchMode: "highlight",
          contextLines: 3,
          includeDiagnostics: false,
          levels: ["warn", "error"],
        },
      },
    });
    const written = applyTomlEdits("", edits);

    expect(written).toContain("[ui.logs]");
    expect(parseDesktopSettingsToml(written, "test.toml").ui).toEqual({
      logs: {
        wrap: false,
        searchMode: "highlight",
        contextLines: 3,
        includeDiagnostics: false,
        levels: ["error", "warn"],
      },
    });
  });

  it("ignores unknown values and keeps the valid ones", () => {
    const config = parseDesktopSettingsToml(
      [
        "[ui.logs]",
        'search_mode = "regex"',
        "context_lines = 2",
        'levels = ["error", "debug"]',
        "wrap = false",
        "",
      ].join("\n"),
      "test.toml",
    );

    expect(config.ui).toEqual({ logs: { wrap: false, levels: ["error"] } });
  });

  it("deletes default-valued keys, leaving no [ui] values", () => {
    const existing = [
      "[ui.logs]",
      "wrap = false",
      'search_mode = "highlight"',
      "context_lines = 1",
      "include_diagnostics = false",
      'levels = ["error"]',
      "",
    ].join("\n");
    const edits = desktopSettingsPatchToEdits(
      {
        ui: {
          logs: {
            wrap: true,
            searchMode: "filter",
            contextLines: 0,
            includeDiagnostics: true,
            levels: ["info", "warn", "error"],
          },
        },
      },
      parseTomlTables(existing, "test.toml"),
    );
    const written = applyTomlEdits(existing, edits);

    expect(parseDesktopSettingsToml(written, "test.toml").ui).toBeUndefined();
  });
});

describe("desktop config [integrated_terminal] section", () => {
  it("reads the Windows shell preference", () => {
    const config = parseDesktopSettingsToml(
      ['[integrated_terminal]', 'windows_shell = "powershell"', ""].join("\n"),
      "test.toml",
    );

    expect(config.integratedTerminal).toEqual({
      windowsShell: "powershell",
    });
  });

  it("omits invalid Windows shell preferences", () => {
    const config = parseDesktopSettingsToml(
      ['[integrated_terminal]', 'windows_shell = "bash"', ""].join("\n"),
      "test.toml",
    );

    expect(config.integratedTerminal).toBeUndefined();
  });

  it("round-trips a non-default Windows shell preference", () => {
    const edits = desktopSettingsPatchToEdits({
      integratedTerminal: {
        windowsShell: "cmd",
      },
    });
    const written = applyTomlEdits("", edits);
    const config = parseDesktopSettingsToml(written, "test.toml");

    expect(config.integratedTerminal).toEqual({
      windowsShell: "cmd",
    });
  });

  it("deletes the default automatic Windows shell preference on write", () => {
    const edits = desktopSettingsPatchToEdits(
      {
        integratedTerminal: {
          windowsShell: "auto",
        },
      },
      parseTomlTables(
        ['[integrated_terminal]', 'windows_shell = "cmd"', ""].join("\n"),
        "test.toml",
      ),
    );

    expect(edits).toEqual([
      {
        op: "delete",
        path: ["integrated_terminal", "windows_shell"],
      },
    ]);
  });
});

describe("desktop config [factory] section", () => {
  it("defaults to substantial review coverage when the key is absent", () => {
    expect(parseDesktopSettingsToml("", "test.toml").factory).toBeUndefined();
  });

  it.each([true, false])("round-trips require_exact_head_review = %s and keeps other keys", (enabled) => {
    const existing = ["# operator comment", "[factory]", 'note = "keep"', ""].join("\n");
    const written = applyTomlEdits(existing, desktopSettingsPatchToEdits(
      { factory: { requireExactHeadReview: enabled } },
      parseTomlTables(existing, "test.toml"),
    ));
    expect(written).toContain("# operator comment");
    expect(written).toContain('note = "keep"');
    expect(written).toContain(`require_exact_head_review = ${enabled}`);
    expect(parseDesktopSettingsToml(written, "test.toml").factory).toEqual({ requireExactHeadReview: enabled });
  });

  it("ignores a non-boolean value", () => {
    const config = parseDesktopSettingsToml(['[factory]', 'require_exact_head_review = "yes"', ""].join("\n"), "test.toml");
    expect(config.factory).toBeUndefined();
  });
});
