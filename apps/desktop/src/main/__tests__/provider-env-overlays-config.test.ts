import { describe, expect, it } from "vitest";
import type { ProviderEnvOverlay } from "@pwragent/shared/provider-env-overlays";
import type { DesktopSettingsConfigPatch } from "@pwragent/shared/contracts/settings";
import {
  desktopSettingsPatchToEdits,
  parseDesktopSettingsToml,
} from "../settings/desktop-config";
import { applyTomlEdits, parseTomlTables } from "../settings/toml-editor";

const PATH = "/tmp/pwragent-test/config.toml";

function save(source: string, overlays: Record<string, ProviderEnvOverlay>): string {
  const patch: DesktopSettingsConfigPatch = { models: { providerEnvOverlays: overlays } };
  return applyTomlEdits(source, desktopSettingsPatchToEdits(patch, parseTomlTables(source, PATH)));
}

const BEDROCK: ProviderEnvOverlay = {
  env: [
    { name: "CLAUDE_CODE_USE_BEDROCK", value: { kind: "literal", value: "1" } },
    { name: "AWS_BEARER_TOKEN_BEDROCK", value: { kind: "secretRef", apiKeyId: "ak_9f3Kq2Lm7Wd1" } },
  ],
  customModels: [{ id: "us.anthropic.claude-opus-4-1-20250805-v1:0", label: "Opus 4.1 · Bedrock", contextWindow: 200000 }],
};

describe("provider environment config", () => {
  it("writes only the canonical table arrays to a blank config and reads them back", () => {
    const text = save("", { claude: BEDROCK });
    expect(text).toContain("[[models.claude.env]]");
    expect(text).toContain('api_key_id = "ak_9f3Kq2Lm7Wd1"');
    expect(text).toContain("[[models.claude.custom_models]]");
    expect(text).not.toContain("pwragent-legacy-settings");
    expect(parseDesktopSettingsToml(text, PATH).models?.providerEnvOverlays).toEqual({ claude: BEDROCK });
  });

  it("keeps the agent's other keys and the operator's comments", () => {
    const source = [
      "# my settings",
      "[models.claude]",
      "# keep the 1M window",
      'context_window = "standard"',
      "",
      "[acp_agents.gemini]",
      'cli_path = "/opt/gemini"',
      "",
    ].join("\n");
    const gemini: ProviderEnvOverlay = {
      env: [{ name: "GOOGLE_CLOUD_PROJECT", value: { kind: "literal", value: "acme-ml-prod" } }],
      customModels: [],
    };
    const text = save(source, { claude: BEDROCK, "acp:gemini": gemini });
    expect(text).toContain("# my settings");
    expect(text).toContain("# keep the 1M window");
    expect(text).toContain('context_window = "standard"');
    expect(text).toContain('cli_path = "/opt/gemini"');
    const config = parseDesktopSettingsToml(text, PATH);
    expect(config.models?.claude?.contextWindow).toBe("standard");
    expect(config.acpAgents?.gemini?.cliPath).toBe("/opt/gemini");
    expect(config.models?.providerEnvOverlays).toEqual({ claude: BEDROCK, "acp:gemini": gemini });
  });

  it("clears an agent's rows with an empty overlay and leaves other agents alone", () => {
    const both = save("", {
      claude: BEDROCK,
      "acp:qwen": { env: [{ name: "OPENAI_MODEL", value: { kind: "literal", value: "qwen3-coder-plus" } }], customModels: [] },
    });
    const cleared = save(both, { claude: { env: [], customModels: [] } });
    expect(cleared).not.toContain("models.claude.env");
    expect(cleared).not.toContain("models.claude.custom_models");
    expect(parseDesktopSettingsToml(cleared, PATH).models?.providerEnvOverlays).toEqual({
      "acp:qwen": { env: [{ name: "OPENAI_MODEL", value: { kind: "literal", value: "qwen3-coder-plus" } }], customModels: [] },
    });
  });

  it("refuses to write a key as a plain value", () => {
    expect(() => save("", {
      claude: { env: [{ name: "ANTHROPIC_AUTH_TOKEN", value: { kind: "literal", value: "gw_live_1234" } }], customModels: [] },
    })).toThrow(/holds a credential/);
    expect(() => save("", {
      claude: { env: [{ name: "HTTPS_PROXY", value: { kind: "literal", value: "http://ops:hunter22@proxy:3128" } }], customModels: [] },
    })).toThrow(/looks like a key or password/);
  });

  it("refuses a variable PwrAgent sets and an agent with no table", () => {
    expect(() => save("", {
      claude: { env: [{ name: "PATH", value: { kind: "literal", value: "/tmp" } }], customModels: [] },
    })).toThrow(/sets PATH itself/);
    expect(() => save("", { codex: { env: [], customModels: [] } })).toThrow(/no environment settings/);
  });

  it("skips a hand-written secret and a malformed row, and keeps the rest", () => {
    const text = [
      "[models.claude]",
      "env = \"not a table array\"",
      "",
      "[[acp_agents.qwen.env]]",
      'name = "OPENAI_API_KEY"',
      'value = "sk-proj-handwritten0000"',
      "",
      "[[acp_agents.qwen.env]]",
      'name = "OPENAI_BASE_URL"',
      'value = "https://llm.corp.example/v1"',
      "",
    ].join("\n");
    expect(parseDesktopSettingsToml(text, PATH).models?.providerEnvOverlays).toEqual({
      "acp:qwen": {
        env: [{ name: "OPENAI_BASE_URL", value: { kind: "literal", value: "https://llm.corp.example/v1" } }],
        customModels: [],
      },
    });
  });
});
