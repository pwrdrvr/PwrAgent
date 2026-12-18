import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough, Writable } from "node:stream";
import { describe, expect, it } from "vitest";
import { probeAntigravitySession } from "../acp/antigravity-plan";
import { resolveProviderEnvOverlay } from "../settings/provider-env-overlay-resolver";

class DeadChild extends EventEmitter {
  readonly stdin = new Writable({ write: (_chunk, _encoding, callback) => callback() });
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

async function antigravityOverlay() {
  const { overlay } = await resolveProviderEnvOverlay("acp:antigravity", {
    readOverlay: () => ({
      env: [
        { name: "HTTPS_PROXY", value: { kind: "literal", value: "http://proxy.corp.example:3128" } },
        { name: "GEMINI_API_KEY", value: { kind: "secretRef", apiKeyId: "ak_gemini00001" } },
      ],
      customModels: [],
    }),
    readApiKeyRecords: () => [{
      id: "ak_gemini00001",
      provider: "custom",
      name: "Gemini key",
      fingerprint: "AIza…0001",
      valueSha256Prefix: "0123abcd",
      allowedFeatures: ["agent_environment"],
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
    }],
    readSecret: async () => "AIza-fixture-value-0001",
  });
  return overlay;
}

describe("Antigravity plan check environment", () => {
  // The plan check reads the personal Google sign-in's plan. It reaches
  // Google the way Antigravity's turns do (a proxy row), and still leaves an
  // alternate credential row out, so it never reports an API key's plan.
  it("launches with the agent's rows, minus alternate credentials", async () => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), "pwragent-agy-env-"));
    const spawned: NodeJS.ProcessEnv[] = [];
    try {
      const overlay = await antigravityOverlay();
      await expect(probeAntigravitySession({
        backendId: "acp:antigravity",
        registryId: "antigravity",
        distributionKind: "local",
        command: "/example/agy",
        args: ["acp"],
        env: {},
        cwd,
      }, new AbortController().signal, {
        resolveProviderEnvOverlay: async () => overlay,
        spawn: (_command, _args, options) => {
          spawned.push({ ...options.env });
          const child = new DeadChild();
          setImmediate(() => child.emit("error", new Error("fixture: no runtime")));
          return child as never;
        },
      })).rejects.toThrow();
      expect(spawned).toHaveLength(1);
      expect({ proxy: spawned[0]!.HTTPS_PROXY, key: spawned[0]!.GEMINI_API_KEY })
        .toEqual({ proxy: "http://proxy.corp.example:3128", key: undefined });
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });
});
