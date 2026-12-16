import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { DesktopSettingsConfigPatch } from "@pwragent/shared/contracts/settings";
import {
  desktopSettingsPatchToEdits,
  parseDesktopSettingsToml,
  retireLegacyDesktopSettings,
} from "../settings/desktop-config";
import { applyTomlEdits, parseTomlTables } from "../settings/toml-editor";

const save = (existing: string, patch: DesktopSettingsConfigPatch): string =>
  applyTomlEdits(existing, desktopSettingsPatchToEdits(patch, parseTomlTables(existing, "test.toml")));
const codexOf = (text: string) => parseDesktopSettingsToml(text, "test.toml").models?.codex;
const MARKER = "# pwragent-legacy-settings key=profile shape=string used_through=1.6.23 kept_for_older_clients";

describe("Codex auth profile key (profile → auth_profile)", () => {
  it("reads the canonical auth_profile", () => {
    expect(codexOf('[models.codex]\nauth_profile = "work"\n')?.profile).toBe("work");
  });

  it("reads the legacy profile key", () => {
    expect(codexOf('[models.codex]\nprofile = "work"\n')?.profile).toBe("work");
  });

  it("prefers auth_profile over the legacy key", () => {
    expect(codexOf('[models.codex]\nprofile = "old"\nauth_profile = "new"\n')?.profile).toBe("new");
  });

  it("falls back to profile when auth_profile has the wrong shape", () => {
    expect(codexOf('[models.codex]\nauth_profile = 7\nprofile = "work"\n')?.profile).toBe("work");
  });

  it("writes only auth_profile to a config without the legacy key", () => {
    const written = save("", { models: { codex: { profile: "work" } } });
    expect(written).toContain('auth_profile = "work"');
    expect(written).not.toMatch(/^profile =/mu);
    expect(written).not.toContain("pwragent-legacy-settings");
  });

  it("keeps and updates the legacy key, marked exactly once, for older clients", () => {
    const existing = '# my codex settings\n[models.codex]\npath = "/usr/local/bin/codex"\nprofile = "work"\n';
    const once = save(existing, { models: { codex: { profile: "personal" } } });
    const twice = save(once, { models: { codex: { profile: "default" } } });
    expect(twice).toContain(`${MARKER}\nprofile = "default"`);
    expect(twice.split(MARKER)).toHaveLength(2);
    expect(twice).toContain('auth_profile = "default"');
    // Unrelated comments and keys stay.
    expect(twice).toContain("# my codex settings");
    expect(twice).toContain('path = "/usr/local/bin/codex"');
    expect(codexOf(twice)?.profile).toBe("default");
  });

  it("is retired after the 1.7 series, copying the value forward when auth_profile is unset", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "pwragent-codex-profile-"));
    try {
      const configPath = path.join(root, "config.toml");
      fs.writeFileSync(configPath, `[models.codex]\n${MARKER}\nprofile = "work"\n`);
      expect(retireLegacyDesktopSettings(configPath, "1.7.9").changed).toBe(false);
      expect(retireLegacyDesktopSettings(configPath, "1.8.0-alpha.1").changed).toBe(true);
      const text = fs.readFileSync(configPath, "utf8");
      expect(text).not.toMatch(/^profile =/mu);
      expect(text).not.toContain("pwragent-legacy-settings");
      expect(codexOf(text)?.profile).toBe("work");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("Codex config profile and shared history keys", () => {
  it("round-trips config_profile and clears it with an empty string", () => {
    const written = save("", { models: { codex: { configProfile: "gateway", authOverlay: true } } });
    expect(written).toContain('config_profile = "gateway"');
    expect(written).toContain("auth_overlay = true");
    expect(codexOf(written)).toMatchObject({ configProfile: "gateway", authOverlay: true });
    const cleared = save(written, { models: { codex: { configProfile: "" } } });
    expect(cleared).not.toContain("config_profile");
    expect(codexOf(cleared)?.configProfile).toBeUndefined();
  });

  it("refuses a config profile name that could read as a path or flag", () => {
    expect(() => save("", { models: { codex: { configProfile: "../work" } } })).toThrow(/config profile name/u);
    expect(() => save("", { models: { codex: { configProfile: "--help" } } })).toThrow(/config profile name/u);
  });

  it("ignores a hand-edited config_profile that is not a usable name", () => {
    expect(codexOf('[models.codex]\nconfig_profile = "a/b"\n')?.configProfile).toBeUndefined();
  });
});

describe("Codex provider gateway headers and query parameters", () => {
  const provider = {
    id: "acme",
    name: "Acme Gateway",
    baseUrl: "https://llm-gw.acme.example/openai/v1",
    headers: [
      { name: "Authorization", source: "apiKey" as const, apiKeyId: "ak_gateway01", prefix: "Bearer " },
      { name: "X-Acme-Team", source: "value" as const, value: "platform-tools" },
      { name: "X-Request-Source", source: "env" as const, env: "ACME_REQUEST_SOURCE" },
    ],
    queryParams: [{ name: "api-version", value: "2025-04-01-preview" }],
  };

  it("round-trips through sidecar tables an older client leaves alone", () => {
    const written = save("", { models: { codex: { providers: [provider] } } });
    expect(written).toContain("[[models.codex.provider_headers]]");
    expect(written).toContain("[[models.codex.provider_query_params]]");
    expect(written).toContain('source = "api_key"');
    expect(codexOf(written)?.providers).toEqual([provider]);
  });

  it("drops one malformed header row without losing the provider or its other rows", () => {
    const written = save("", { models: { codex: { providers: [provider] } } });
    const broken = `${written}\n[[models.codex.provider_headers]]\nprovider = "acme"\nname = "Host"\nsource = "value"\nvalue = "evil"\n`;
    expect(codexOf(broken)?.providers?.[0].headers).toEqual(provider.headers);
  });

  it("unbinds a header's vault key when the provider's endpoint moves to another origin", () => {
    const written = save("", { models: { codex: { providers: [provider] } } });
    const moved = save(written, { models: { codex: { providers: [{ ...provider, baseUrl: "https://other.example/v1" }] } } });
    expect(codexOf(moved)?.providers?.[0].headers?.[0]).toEqual({ name: "Authorization", source: "apiKey", prefix: "Bearer " });
    // A path change on the same origin keeps the key.
    const samePlace = save(written, { models: { codex: { providers: [{ ...provider, baseUrl: "https://llm-gw.acme.example/v2" }] } } });
    expect(codexOf(samePlace)?.providers?.[0].headers?.[0]).toEqual(provider.headers[0]);
  });

  it("removes the sidecar rows when a provider's headers are cleared", () => {
    const written = save("", { models: { codex: { providers: [provider] } } });
    const cleared = save(written, { models: { codex: { providers: [{ ...provider, headers: [], queryParams: [] }] } } });
    expect(cleared).not.toContain("provider_headers");
    expect(cleared).not.toContain("provider_query_params");
    expect(codexOf(cleared)?.providers?.[0]).not.toHaveProperty("headers");
  });
});
