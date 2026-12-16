import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ApiKeyRecord } from "@pwragent/shared/api-keys";
import type { CodexModelProviderSettings } from "@pwragent/shared/codex-model-providers";
import {
  buildOpenCodeProviderConfig,
  resolveOpenCodeRuntimeConfigFromSettings,
  stageOpenCodeRuntimeConfig,
} from "../acp/opencode-provider-config";
import {
  localModelServerPropsUrl,
  parseLocalModelServerContextWindow,
  probeLocalModelContextWindow,
} from "../acp/local-model-server-probe";

// Rules for a local provider OpenCode runs (a llama.cpp server answering one
// request at a time from one prompt cache):
//  1. OpenCode's own `title` agent must not run: it titles each session on
//     that session's model, queueing behind the turn and evicting its cache.
//  2. Its models carry a context limit, so OpenCode compacts before the server
//     rejects a request as larger than its window.
// Counterexample from a live session: Flint (`n_ctx` 65536, 1 slot) took three
// side requests before turn two, and a turn failed with "request (66361
// tokens) exceeds the available context size (65536 tokens)".

const flint: CodexModelProviderSettings = {
  id: "flint",
  name: "Flint",
  baseUrl: "http://127.0.0.1:18081/v1",
  local: true,
  models: ["flint"],
};
const remote: CodexModelProviderSettings = {
  id: "refuseless",
  name: "Refuseless",
  baseUrl: "https://api.refuseless.com/v1",
  models: ["glm-5"],
};

// A local server saved only as a standalone `custom` API key, never as a
// configured provider. OpenCode runs it under the id classification gave it.
function vaultRecord(overrides: Partial<ApiKeyRecord> & Pick<ApiKeyRecord, "id" | "name">): ApiKeyRecord {
  return {
    provider: "custom",
    fingerprint: "sk-…1234",
    valueSha256Prefix: "abcdef12",
    allowedFeatures: ["codex_model_provider"],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}
const lmStudioRecord = vaultRecord({ id: "k-lmstudio", name: "LM Studio", baseUrl: "http://127.0.0.1:1234/v1" });
const lmStudioVault = {
  record: lmStudioRecord,
  secret: "lm-studio",
  providerId: "lm-studio",
  discoveredModels: [{ id: "qwen3-coder" }],
};
const remoteVault = {
  record: vaultRecord({ id: "k-gateway", name: "Gateway", baseUrl: "https://gateway.example.com/v1" }),
  secret: "sk-gateway",
  providerId: "gateway",
  discoveredModels: [{ id: "glm-5" }],
};

describe("OpenCode config for a local provider", () => {
  it("turns off OpenCode's title agent and sizes models to the local default", () => {
    const built = buildOpenCodeProviderConfig({ providers: [flint, remote], providerKeys: {} });
    expect(built?.config.agent).toEqual({ title: { disable: true } });
    expect(built?.config.provider.flint?.models.flint?.limit).toEqual({ context: 65_536, output: 16_384 });
    // A remote provider keeps its own (unknown) window.
    expect(built?.config.provider.refuseless?.models["glm-5"]?.limit).toBeUndefined();
  });

  it("uses the window the server reported over the local default", () => {
    const built = buildOpenCodeProviderConfig({
      providers: [flint],
      providerKeys: {},
      localContextWindows: { flint: 32_768 },
    });
    expect(built?.config.provider.flint?.models.flint?.limit).toEqual({ context: 32_768, output: 8_192 });
  });

  it("keeps the operator's cap over anything the server reported", () => {
    const built = buildOpenCodeProviderConfig({
      providers: [{ ...flint, contextWindowCap: 16_384 }],
      providerKeys: {},
      localContextWindows: { flint: 65_536 },
    });
    expect(built?.config.provider.flint?.models.flint?.limit).toEqual({ context: 16_384, output: 4_096 });
  });

  it("leaves OpenCode's title agent alone when every provider is remote", () => {
    const built = buildOpenCodeProviderConfig({ providers: [remote], providerKeys: {} });
    expect(built?.config).not.toHaveProperty("agent");
  });

  it("leaves a provider OpenCode does not run out of the decision", () => {
    const built = buildOpenCodeProviderConfig({
      providers: [{ ...flint, harnesses: ["codex"] }, remote],
      providerKeys: {},
    });
    expect(built?.config).not.toHaveProperty("agent");
  });

  // Counterexample: a loopback `custom` vault entry was treated as remote, so
  // OpenCode titled its sessions on it and its models had no context limit.
  it("treats a loopback vault entry as a local provider", () => {
    const built = buildOpenCodeProviderConfig({
      providers: [remote],
      providerKeys: {},
      vaultEntries: [lmStudioVault, remoteVault],
    });
    expect(built?.config.agent).toEqual({ title: { disable: true } });
    expect(built?.config.provider["lm-studio"]?.models["qwen3-coder"]?.limit)
      .toEqual({ context: 65_536, output: 16_384 });
    expect(built?.config.provider.gateway?.models["glm-5"]?.limit).toBeUndefined();
  });

  it("sizes a loopback vault entry from the window its server reported", () => {
    const built = buildOpenCodeProviderConfig({
      providers: [],
      providerKeys: {},
      vaultEntries: [lmStudioVault],
      localContextWindows: { "lm-studio": 32_768 },
    });
    expect(built?.config.provider["lm-studio"]?.models["qwen3-coder"]?.limit)
      .toEqual({ context: 32_768, output: 8_192 });
  });

  it("leaves OpenCode's title agent alone when every vault entry is remote", () => {
    const built = buildOpenCodeProviderConfig({
      providers: [remote],
      providerKeys: {},
      vaultEntries: [remoteVault],
    });
    expect(built?.config).not.toHaveProperty("agent");
  });

  describe("staged to disk", () => {
    let tempRoot: string | undefined;
    afterEach(async () => {
      if (tempRoot) await rm(tempRoot, { recursive: true, force: true });
      tempRoot = undefined;
    });

    it("writes the agent block OpenCode reads", async () => {
      tempRoot = await mkdtemp(path.join(os.tmpdir(), "pwragent-opencode-local-"));
      const built = buildOpenCodeProviderConfig({ providers: [flint], providerKeys: {} });
      const staged = await stageOpenCodeRuntimeConfig(built, { tempRoot });
      const written = JSON.parse(await readFile(staged!.configPath, "utf8")) as Record<string, unknown>;
      expect(written.agent).toEqual({ title: { disable: true } });
    });
  });
});

describe("resolveOpenCodeRuntimeConfigFromSettings", () => {
  it("asks only unsized local servers for their window", async () => {
    const probe = vi.fn(async () => 49_152);
    const runtime = await resolveOpenCodeRuntimeConfigFromSettings({
      resolveCodexModelProviders: () => [
        flint,
        { ...flint, id: "capped", baseUrl: "http://127.0.0.1:18082/v1", contextWindowCap: 8_192 },
        remote,
      ],
      resolveCodexModelProviderKeys: async () => ({}),
    }, { probeLocalContextWindow: probe });
    expect(probe).toHaveBeenCalledTimes(1);
    expect(probe).toHaveBeenCalledWith("http://127.0.0.1:18081/v1");
    expect(runtime?.config.provider.flint?.models.flint?.limit?.context).toBe(49_152);
  });

  it("asks a loopback vault entry's server for its window", async () => {
    const probe = vi.fn(async () => 24_576);
    const runtime = await resolveOpenCodeRuntimeConfigFromSettings({
      resolveCodexModelProviders: () => [remote],
      resolveCodexModelProviderKeys: async () => ({}),
      resolveEligibleOpenCodeVaultEntries: async () => [lmStudioVault, remoteVault],
    }, { probeLocalContextWindow: probe });
    expect(probe).toHaveBeenCalledTimes(1);
    expect(probe).toHaveBeenCalledWith("http://127.0.0.1:1234/v1");
    expect(runtime?.config.provider["lm-studio"]?.models["qwen3-coder"]?.limit?.context).toBe(24_576);
  });

  it("falls back to the local default when the probe fails", async () => {
    const runtime = await resolveOpenCodeRuntimeConfigFromSettings({
      resolveCodexModelProviders: () => [flint],
      resolveCodexModelProviderKeys: async () => ({}),
    }, { probeLocalContextWindow: async () => { throw new Error("refused"); } });
    expect(runtime?.config.provider.flint?.models.flint?.limit?.context).toBe(65_536);
  });
});

describe("local model server probe", () => {
  it("reads llama-server's per-slot context from /props", () => {
    expect(parseLocalModelServerContextWindow({
      total_slots: 1,
      default_generation_settings: { n_ctx: 65_536 },
    })).toBe(65_536);
    expect(parseLocalModelServerContextWindow({ n_ctx: 32_768 })).toBe(32_768);
    for (const body of [null, [], "65536", { n_ctx: "65536" }, { n_ctx: 12 }, { n_ctx: 1.5e9 }, { n_ctx: 4096.5 }]) {
      expect(parseLocalModelServerContextWindow(body)).toBeUndefined();
    }
  });

  it("asks the server root, not the API path", () => {
    expect(localModelServerPropsUrl("http://127.0.0.1:18081/v1")).toBe("http://127.0.0.1:18081/props");
    expect(localModelServerPropsUrl("not a url")).toBeUndefined();
    expect(localModelServerPropsUrl("file:///tmp/x")).toBeUndefined();
  });

  it("returns undefined for a server without /props", async () => {
    const fetchImpl = vi.fn(async () => new Response("not found", { status: 404 }));
    await expect(probeLocalModelContextWindow("http://127.0.0.1:11434/v1", { fetchImpl })).resolves.toBeUndefined();
    const ok = vi.fn(async () => Response.json({ default_generation_settings: { n_ctx: 8_192 } }));
    await expect(probeLocalModelContextWindow("http://127.0.0.1:18081/v1", { fetchImpl: ok })).resolves.toBe(8_192);
    expect(ok).toHaveBeenCalledWith("http://127.0.0.1:18081/props", expect.objectContaining({ method: "GET" }));
  });
});
