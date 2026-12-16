import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { codexProviderHeaderEnv } from "@pwragent/shared/codex-provider-gateway";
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

describe("DesktopSettingsService shared history setting", () => {
  it("projects shared history as off by default", async () => {
    const root = tempRoot();
    const service = new DesktopSettingsService({
      configPath: path.join(root, "config.toml"),
      env: { CODEX_HOME: path.join(root, "codex") },
      secretStore: new MemoryDesktopSecretStore(),
    });
    const codex = (await service.readSettingsProjection()).models.codex;
    expect(codex.authOverlay).toEqual({ value: false, source: "default" });
    expect(codex.authOverlayStatus).toEqual([]);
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
