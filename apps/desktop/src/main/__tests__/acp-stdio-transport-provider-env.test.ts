import { writeDiagnostic } from "./fixtures/diagnostic-pipes";
import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import type { AcpBackendId } from "@pwragent/shared/contracts/normalized-app-server";
import { describe, expect, it, vi } from "vitest";
import type { AcpLaunchDescriptor } from "../acp/acp-launch-descriptor";
import { AcpStdioJsonRpcTransport, type AcpStdioSpawn } from "../acp/acp-stdio-transport";
import { resolveProviderEnvOverlay } from "../settings/provider-env-overlay-resolver";

const SECRET = "gw_live_fixture_value_0001";

class MockChild extends EventEmitter {
  readonly writes: string[] = [];
  readonly stdin = new Writable({
    write: (chunk, _encoding, callback) => {
      this.writes.push(chunk.toString());
      callback();
    },
  });
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;

  kill(signal: NodeJS.Signals = "SIGTERM"): boolean {
    this.signalCode = signal;
    this.emit("close");
    return true;
  }
}

function descriptor(): AcpLaunchDescriptor {
  return {
    backendId: "acp:qwen" as AcpBackendId,
    registryId: "qwen",
    distributionKind: "npx",
    command: "npx",
    args: ["--yes", "@example/acp-agent"],
    env: { ACP_TEST: "1" },
    cwd: "/repo",
  };
}

async function overlay() {
  const { overlay: resolved } = await resolveProviderEnvOverlay("acp:qwen", {
    readOverlay: () => ({
      env: [
        { name: "OPENAI_BASE_URL", value: { kind: "literal", value: "https://llm.corp.example/v1" } },
        { name: "OPENAI_API_KEY", value: { kind: "secretRef", apiKeyId: "ak_gateway0001" } },
      ],
      customModels: [],
    }),
    readApiKeyRecords: () => [{
      id: "ak_gateway0001",
      provider: "custom",
      name: "Company gateway",
      fingerprint: "gw_…0001",
      valueSha256Prefix: "0123abcd",
      baseUrl: "https://llm.corp.example",
      allowedFeatures: ["agent_environment"],
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
    }],
    readSecret: async () => SECRET,
  });
  return resolved;
}

describe("ACP Settings environment", () => {
  it("adds the rows to the agent's process and leaves the stored launch descriptor alone", async () => {
    const child = new MockChild();
    const calls: Array<Parameters<AcpStdioSpawn>> = [];
    const launch = descriptor();
    const transport = new AcpStdioJsonRpcTransport({
      launchDescriptor: launch,
      baseEnv: { PATH: "/usr/bin", OPENAI_API_KEY: "from-the-shell" },
      resolveProviderEnvOverlay: overlay,
      spawn: (command, args, options) => {
        calls.push([command, args, options]);
        return child;
      },
    });
    void transport.request("initialize").catch(() => {});
    await vi.waitFor(() => expect(child.writes).toHaveLength(1));
    expect(calls[0]?.[2].env).toMatchObject({
      ACP_TEST: "1",
      OPENAI_BASE_URL: "https://llm.corp.example/v1",
      OPENAI_API_KEY: SECRET,
    });
    expect(JSON.stringify(launch)).not.toContain(SECRET);
    await transport.close();
  });

  it("masks the vault value in an exited agent's stderr", async () => {
    const child = new MockChild();
    const transport = new AcpStdioJsonRpcTransport({
      launchDescriptor: descriptor(),
      baseEnv: { PATH: "/usr/bin" },
      resolveProviderEnvOverlay: overlay,
      spawn: () => child,
    });
    const request = transport.request("initialize");
    await vi.waitFor(() => expect(child.writes).toHaveLength(1));
    const reason = writeDiagnostic(child.stderr, `401 Unauthorized: é雪🚧 https://user:pass@example.org key ${SECRET}`);
    child.exitCode = 1;
    child.emit("close", 1, null);
    const error = await request.then(() => undefined, (failure: unknown) => failure);
    expect(String(error)).toContain(reason.replace("user:pass", "***").replace(SECRET, "[redacted]"));
    expect(String(error)).not.toContain("user:pass");
    expect(String(error)).not.toContain(SECRET);
  });
});
