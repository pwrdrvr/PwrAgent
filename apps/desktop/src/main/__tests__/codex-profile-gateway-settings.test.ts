import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { codexProviderHeaderEnv } from "@pwragent/shared/codex-provider-gateway";
import { CodexAppServerProfileSupport } from "../codex-app-server/codex-profile-support";
import { DesktopSettingsService } from "../settings/desktop-settings-service";
import { MemoryDesktopSecretStore } from "../settings/desktop-secret-store";

vi.mock("@pwrdrvr/codex-discovery", async (importOriginal) => {
  const { stubbedCodexDiscovery } = await import("./helpers/codex-discovery-stub");
  return stubbedCodexDiscovery(await importOriginal<typeof import("@pwrdrvr/codex-discovery")>());
});

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function tempRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pwragent-codex-gateway-"));
  roots.push(root);
  return root;
}

describe("CodexAppServerProfileSupport", () => {
  it("answers from the selected Codex's own help, once per command and version", async () => {
    const run = vi.fn(async (command: string) => command.endsWith("new")
      ? "  -p, --profile <CONFIG_PROFILE_V2>\n"
      : "  -c, --config <key=value>\n");
    const support = new CodexAppServerProfileSupport(run);
    expect(support.peek("/bin/codex-old", "0.177.4")).toBeUndefined();
    expect(await support.check("/bin/codex-old", "0.177.4", {})).toBe(false);
    expect(await support.check("/bin/codex-old", "0.177.4", {})).toBe(false);
    expect(await support.check("/bin/codex-new", "0.180.0", {})).toBe(true);
    expect(support.peek("/bin/codex-old", "0.177.4")).toBe(false);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("counts a failed help read as no for that launch and asks again on the next", async () => {
    let attempts = 0;
    const support = new CodexAppServerProfileSupport(async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("timed out");
      return "  -p, --profile <CONFIG_PROFILE_V2>\n";
    });
    expect(await support.check("/bin/codex", "0.180.0", {})).toBe(false);
    expect(support.peekLatest("/bin/codex")).toBeUndefined();
    expect(await support.check("/bin/codex", "0.180.0", {})).toBe(true);
    expect(support.peekLatest("/bin/codex")).toEqual({ supported: true, version: "0.180.0" });
    expect(attempts).toBe(2);
  });
});

describe("DesktopSettingsService Codex config profile", () => {
  it("passes --profile only when the Codex app server lists it", async () => {
    let help = "  -c, --config <key=value>\n";
    const root = tempRoot();
    const service = new DesktopSettingsService({
      configPath: path.join(root, "config.toml"),
      env: { CODEX_HOME: path.join(root, "codex") },
      secretStore: new MemoryDesktopSecretStore(),
      runCodexHelp: async () => help,
    });
    expect(await service.resolveCodexAppServerProfileArgs("/bin/codex-a", {})).toEqual([]);
    await service.writeConfigPatchTargeted({ models: { codex: { configProfile: "gateway" } } });
    expect(await service.resolveCodexAppServerProfileArgs("/bin/codex-a", {})).toEqual([]);
    help = "  -p, --profile <CONFIG_PROFILE_V2>\n";
    expect(await service.resolveCodexAppServerProfileArgs("/bin/codex-b", {})).toEqual(["--profile", "gateway"]);
  });

  it("lists the config profiles in the active Codex home by file name only", async () => {
    const root = tempRoot();
    const codexHome = path.join(root, "codex");
    fs.mkdirSync(codexHome, { recursive: true });
    for (const file of ["config.toml", "gateway.config.toml", "fast.config.toml", "notes.txt"]) {
      fs.writeFileSync(path.join(codexHome, file), "");
    }
    const service = new DesktopSettingsService({
      configPath: path.join(root, "config.toml"),
      env: { CODEX_HOME: codexHome },
      secretStore: new MemoryDesktopSecretStore(),
      runCodexHelp: async () => "",
    });
    const codex = (await service.readSettingsProjection()).models.codex;
    expect(codex.configProfiles?.available).toEqual(["fast", "gateway"]);
    expect(codex.configProfile).toEqual({ value: "", source: "default" });
    expect(codex.authOverlay).toEqual({ value: false, source: "default" });
  });
});

describe("DesktopSettingsService gateway headers", () => {
  it("hands header values and vault keys to the App Server environment and to its own requests", async () => {
    const root = tempRoot();
    const secretStore = new MemoryDesktopSecretStore();
    const service = new DesktopSettingsService({
      configPath: path.join(root, "config.toml"),
      env: { CODEX_HOME: path.join(root, "codex"), ACME_REQUEST_SOURCE: "pwragent" },
      secretStore,
      runCodexHelp: async () => "",
    });
    const created = await service.createApiKey({
      provider: "custom",
      name: "Acme gateway token",
      value: "gw-secret-0123456789",
      baseUrl: "https://llm-gw.acme.example/openai/v1",
      allowedFeatures: ["codex_model_provider"],
    });
    const keyId = created.key!.id;
    const provider = {
      id: "acme",
      name: "Acme Gateway",
      baseUrl: "https://llm-gw.acme.example/openai/v1",
      headers: [
        { name: "Authorization", source: "apiKey" as const, apiKeyId: keyId, prefix: "Bearer " },
        { name: "X-Acme-Team", source: "value" as const, value: "platform-tools" },
        { name: "X-Request-Source", source: "env" as const, env: "ACME_REQUEST_SOURCE" },
      ],
      queryParams: [{ name: "api-version", value: "2025-04-01-preview" }],
    };
    await service.writeConfigPatchTargeted({ models: { codex: { providers: [provider] } } });

    const env = await service.resolveCodexModelProviderEnv();
    expect(env[codexProviderHeaderEnv("acme", 0)]).toBe("Bearer gw-secret-0123456789");
    expect(env[codexProviderHeaderEnv("acme", 1)]).toBe("platform-tools");
    // Codex reads the operator's own variable itself.
    expect(env[codexProviderHeaderEnv("acme", 2)]).toBeUndefined();

    const gateway = await service.resolveCodexProviderGateway(service.resolveCodexModelProviders()[0]);
    expect(gateway).toEqual({
      headers: {
        Authorization: "Bearer gw-secret-0123456789",
        "X-Acme-Team": "platform-tools",
        "X-Request-Source": "pwragent",
      },
      query: [["api-version", "2025-04-01-preview"]],
    });

    // A key pinned to this endpoint never answers for another provider that
    // names the same key, whatever order they resolve in.
    await service.writeConfigPatchTargeted({ models: { codex: { providers: [
      provider,
      { ...provider, id: "other", name: "Other", baseUrl: "https://other.example/v1", headers: [provider.headers[0]], queryParams: [] },
    ] } } });
    const both = await service.resolveCodexModelProviderEnv();
    expect(both[codexProviderHeaderEnv("other", 0)]).toBeUndefined();
    expect(both[codexProviderHeaderEnv("acme", 0)]).toBe("Bearer gw-secret-0123456789");

    // The renderer snapshot names the key, never its value.
    const snapshot = JSON.stringify(await service.readSettingsProjection());
    expect(snapshot).not.toContain("gw-secret-0123456789");
  });
});
