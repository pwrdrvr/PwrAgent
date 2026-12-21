import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { desktopSettingsPatchToEdits, parseDesktopSettingsToml } from "../settings/desktop-config";
import { DesktopSettingsService } from "../settings/desktop-settings-service";
import { MemoryDesktopSecretStore } from "../settings/desktop-secret-store";
import { applyTomlEdits, parseTomlTables } from "../settings/toml-editor";

// See desktop-settings-service.test.ts: the real coordinator probes `codex`.
vi.mock("@pwrdrvr/codex-discovery", async (importOriginal) => {
  const { stubbedCodexDiscovery } = await import("./helpers/codex-discovery-stub");
  return stubbedCodexDiscovery(await importOriginal<typeof import("@pwrdrvr/codex-discovery")>());
});

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function service(env: Record<string, string> = {}, content = "") {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pwragent-telemetry-"));
  roots.push(root);
  const configPath = path.join(root, "config.toml");
  fs.writeFileSync(configPath, content);
  return {
    configPath,
    service: new DesktopSettingsService({ configPath, env, secretStore: new MemoryDesktopSecretStore() }),
  };
}

describe("Telemetry export settings", () => {
  const file = "/fixture/config.toml";
  const edit = (source: string, observability: Parameters<typeof desktopSettingsPatchToEdits>[0]["observability"]) =>
    applyTomlEdits(source, desktopSettingsPatchToEdits({ observability }, parseTomlTables(source, file)));

  it("writes [observability] keys only while they differ from the defaults", () => {
    const on = edit("# Operator note.\n", { otlpEnabled: true, otlpEndpoint: "http://127.0.0.1:4318/v1/metrics", otlpIntervalMs: 5_000 });
    expect(parseDesktopSettingsToml(on, file).observability).toEqual({
      otlpEnabled: true,
      otlpEndpoint: "http://127.0.0.1:4318",
      otlpIntervalMs: 5_000,
    });
    const off = edit(on, { otlpEnabled: false, otlpIntervalMs: 15_000 });
    expect(off).toContain("# Operator note.");
    expect(off).not.toMatch(/otlp_enabled|otlp_interval_ms/);
    // The collector stays for the next switch-on.
    expect(parseDesktopSettingsToml(off, file).observability?.otlpEndpoint).toBe("http://127.0.0.1:4318");
    expect(edit(off, { otlpEndpoint: "" })).not.toContain("otlp_endpoint");
  });

  it.each([
    "https://collector.example.test:4318",
    "http://user:secret@127.0.0.1:4318",
    "http://127.0.0.1:4318?token=x",
  ])("refuses to save %s", (endpoint) => {
    expect(() => desktopSettingsPatchToEdits({ observability: { otlpEndpoint: endpoint } })).toThrow();
  });

  it("reports saved values as config and their absence as the default", async () => {
    const { service: settings, configPath } = service();
    expect((await settings.readSettingsProjection()).observability).toEqual({
      otlpEnabled: { value: false, source: "default" },
      otlpEndpoint: { value: "", source: "default" },
      otlpIntervalMs: { value: 15_000, source: "default" },
    });
    await settings.writeConfigPatchTargeted({
      observability: { otlpEnabled: true, otlpEndpoint: "http://127.0.0.1:18889" },
    });
    expect(fs.readFileSync(configPath, "utf8")).toContain("[observability]");
    expect((await settings.readSettingsProjection()).observability).toMatchObject({
      otlpEnabled: { value: true, source: "config" },
      otlpEndpoint: { value: "http://127.0.0.1:18889", source: "config" },
    });
    expect(settings.readObservabilityConfig()).toMatchObject({
      otlpEnabled: true,
      otlpEndpoint: "http://127.0.0.1:18889",
    });
  });

  it("lets the launch environment take over every value, including a remote collector it allows", async () => {
    const { service: settings } = service({
      PWRAGENT_FEDERATION_OTLP_ENDPOINT: "https://collector.example.test/v1/logs",
      PWRAGENT_FEDERATION_OTLP_ALLOW_REMOTE: "1",
      PWRAGENT_FEDERATION_OTLP_INTERVAL_MS: "999999",
    }, "[observability]\notlp_enabled = true\notlp_endpoint = \"http://127.0.0.1:4318\"\n");
    expect((await settings.readSettingsProjection()).observability).toEqual({
      otlpEnabled: { value: true, source: "env", overriddenByEnv: true },
      otlpEndpoint: { value: "https://collector.example.test", source: "env", overriddenByEnv: true },
      otlpIntervalMs: { value: 300_000, source: "env", overriddenByEnv: true },
    });
  });

  it("reports an invalid launch endpoint as off, with the reason", async () => {
    const { service: settings } = service({ PWRAGENT_FEDERATION_OTLP_ENDPOINT: "http://collector.example.test:4318" });
    const { otlpEnabled } = (await settings.readSettingsProjection()).observability!;
    expect(otlpEnabled).toMatchObject({ value: false, source: "env" });
    expect(otlpEnabled.error).toMatch(/this machine/);
  });

  it("explains why a hand-edited remote collector is not used", async () => {
    const { service: settings } = service(
      {},
      "[observability]\notlp_enabled = true\notlp_endpoint = \"https://otel.example.test\"\n",
    );
    const { otlpEndpoint } = (await settings.readSettingsProjection()).observability!;
    expect(otlpEndpoint).toMatchObject({ value: "https://otel.example.test", source: "config" });
    expect(otlpEndpoint.error).toMatch(/this machine/);
  });
});
