import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { codexProviderHeaderEnv } from "@pwragent/shared/codex-provider-gateway";
import { portableProviderProbeEnv } from "../codex-app-server/portable-provider-probe";
import { DesktopSettingsService } from "../settings/desktop-settings-service";
import { MemoryDesktopSecretStore } from "../settings/desktop-secret-store";
import { nodeCodexHomeOverlayFs, type CodexHomeOverlayFs } from "../settings/codex-home-overlay";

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

  // Scaling audit: every Settings read, startup's included, inspected each
  // auth-profile home (4 calls per profile) even with shared history off.
  it("reads no auth-profile home while shared history is off, and each one's links while on", async () => {
    const root = tempRoot();
    const codexHome = path.join(root, "codex");
    for (const name of ["work", "personal"]) fs.mkdirSync(path.join(codexHome, "profiles", name), { recursive: true });
    let calls = 0;
    const countingFs = Object.fromEntries(Object.entries(nodeCodexHomeOverlayFs).map(([name, call]) => [
      name,
      (...args: unknown[]) => {
        calls += 1;
        return (call as (...callArgs: unknown[]) => unknown)(...args);
      },
    ])) as CodexHomeOverlayFs;
    const projectWith = async (enabled: boolean) => {
      fs.writeFileSync(path.join(root, "config.toml"), `[models.codex]\nauth_overlay = ${enabled}\n`);
      const service = new DesktopSettingsService({
        configPath: path.join(root, "config.toml"),
        env: { CODEX_HOME: codexHome },
        secretStore: new MemoryDesktopSecretStore(),
        codexHomeOverlayFs: countingFs,
      });
      calls = 0;
      const status = (await service.readSettingsProjection()).models.codex.authOverlayStatus;
      return { status: status?.length, calls };
    };
    expect(await projectWith(false)).toEqual({ status: 0, calls: 0 });
    expect((await projectWith(true)).status).toBe(2);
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

    // One vault read per key, however many providers and endpoints use it.
    const reads = vi.spyOn(secretStore, "getSecret");
    await service.writeConfigPatchTargeted({ models: { codex: { providers: [
      { ...provider, baseUrl: "https://llm-gw.acme.example/v1" },
      { ...provider, id: "second", name: "Second", baseUrl: "https://llm-gw.acme.example/v2", headers: [provider.headers[0]], queryParams: [] },
      { ...provider, id: "third", name: "Third", baseUrl: "https://llm-gw.acme.example/v3", headers: [provider.headers[0]], queryParams: [] },
    ] } } });
    reads.mockClear();
    const three = await service.resolveCodexModelProviderEnv();
    expect(three[codexProviderHeaderEnv("third", 0)]).toBe("Bearer gw-secret-0123456789");
    expect(reads.mock.calls.filter(([name]) => name.includes(keyId))).toHaveLength(1);

    // The renderer snapshot names the key, never its value.
    const snapshot = JSON.stringify(await service.readSettingsProjection());
    expect(snapshot).not.toContain("gw-secret-0123456789");
  });

  // OpenCode used to reach the gateway with none of these, so a gateway that
  // requires them refused every OpenCode request.
  it("sends the same headers and query parameters from OpenCode, with no value in its config file", async () => {
    const root = tempRoot();
    const secretStore = new MemoryDesktopSecretStore();
    const service = new DesktopSettingsService({
      configPath: path.join(root, "config.toml"),
      env: { CODEX_HOME: path.join(root, "codex"), ACME_REQUEST_SOURCE: "source-from-env" },
      secretStore,
    });
    const keyFor = async (name: string, value: string) => (await service.createApiKey({
      provider: "custom",
      name,
      value,
      baseUrl: "https://llm-gw.acme.example/openai/v1",
      allowedFeatures: ["codex_model_provider"],
    })).key!.id;
    const keyId = await keyFor("Acme gateway token", "gw-secret-0123456789");
    const codexOnlyKeyId = await keyFor("Codex-only token", "codex-only-secret-987654");
    const authorization = { name: "Authorization", source: "apiKey" as const, apiKeyId: keyId, prefix: "Bearer " };
    await service.writeConfigPatchTargeted({ models: { codex: { providers: [
      {
        id: "acme",
        name: "Acme Gateway",
        baseUrl: "https://llm-gw.acme.example/openai/v1",
        headers: [
          authorization,
          { name: "X-Acme-Team", source: "value" as const, value: "platform-tools" },
          { name: "X-Request-Source", source: "env" as const, env: "ACME_REQUEST_SOURCE" },
        ],
        queryParams: [{ name: "api-version", value: "2025-04-01-preview" }],
      },
      { id: "second", name: "Second", baseUrl: "https://llm-gw.acme.example/v2", headers: [authorization] },
      {
        id: "codexonly",
        name: "Codex only",
        baseUrl: "https://llm-gw.acme.example/v3",
        harnesses: ["codex" as const],
        headers: [{ ...authorization, apiKeyId: codexOnlyKeyId }],
      },
    ] } } });

    const reads = vi.spyOn(secretStore, "getSecret");
    const runtime = (await service.resolveOpenCodeRuntimeConfig())!;
    const staged = JSON.stringify(runtime.config);
    for (const value of ["gw-secret-0123456789", "platform-tools", "source-from-env", "codex-only-secret-987654"]) {
      expect(staged).not.toContain(value);
    }
    const sent = (id: string) => {
      const options = runtime.config.provider[id]?.options;
      return {
        headers: Object.fromEntries(Object.entries(options?.headers ?? {}).map(([name, placeholder]) =>
          [name, runtime.env[/^\{env:([A-Z0-9_]+)\}$/u.exec(placeholder)![1]]])),
        queryParams: options?.queryParams,
      };
    };
    expect(sent("acme")).toEqual({
      headers: {
        Authorization: "Bearer gw-secret-0123456789",
        "X-Acme-Team": "platform-tools",
        "X-Request-Source": "source-from-env",
      },
      queryParams: { "api-version": "2025-04-01-preview" },
    });
    expect(sent("second")).toEqual({ headers: { Authorization: "Bearer gw-secret-0123456789" }, queryParams: undefined });
    expect(runtime.config.provider.codexonly).toBeUndefined();
    // One vault read for the key both providers share; none for a key only
    // a Codex-only provider uses.
    expect(reads.mock.calls.filter(([name]) => name.includes(keyId))).toHaveLength(1);
    expect(reads.mock.calls.filter(([name]) => name.includes(codexOnlyKeyId))).toHaveLength(0);
  });
});

describe("portable discovery probe environment", () => {
  // Counterexample: an Environment header reading CODEX_HOME replaced the
  // probe's throwaway home with the operator's real one.
  it("keeps its own home when a header variable shares a name with one it sets", () => {
    const env = portableProviderProbeEnv({ id: "acme" }, undefined, "/probe/home", {
      CODEX_HOME: "/operator/codex",
      HOME: "/operator",
      ACME_TOKEN: "header-value",
    });
    expect(env).toMatchObject({ CODEX_HOME: "/probe/home", HOME: process.env.HOME, ACME_TOKEN: "header-value" });
  });
});
