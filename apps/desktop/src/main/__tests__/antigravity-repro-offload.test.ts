import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  AntigravityReproOffloadTracker,
} from "../token-miser/antigravity-repro-offload";
import { buildAntigravityTokenMiserHooksConfig } from "../acp/acp-stdio-transport";
import { TokenMiserHookBridge } from "../token-miser/token-miser-hook-bridge";
import { TokenMiserService } from "../token-miser/token-miser-service";
import { TestTokenMiserStore } from "./token-miser-test-store";

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe("Antigravity hook bridge & hooks.json integration", () => {
  it("routes /v1/antigravity/pre-invocation and /v1/antigravity/pre-tool-use with fail-open defaults", async () => {
    const dir = await makeTempDir("tm-ag-offload-bridge-");
    const store = new TestTokenMiserStore(dir);
    const service = new TokenMiserService({
      store,
      isEnabled: () => true,
      isEnabledByDefault: () => true,
      generateSummary: async () => ({ status: "unavailable", reason: "test" }),
    });
    const tracker = new AntigravityReproOffloadTracker();
    const bridge = new TokenMiserHookBridge({
      stateDir: dir,
      service,
      handleAntigravityPreInvocation: async (payload) => {
        const record = payload as Record<string, unknown>;
        return tracker.evaluatePreInvocation({
          conversationId: String(record.conversationId ?? ""),
          invocationNum: typeof record.invocationNum === "number" ? record.invocationNum : undefined,
          parentModel: "gemini-4-neon",
          reasoningEffort: "high",
        });
      },
      handleAntigravityPreToolUse: async (payload) => {
        const record = payload as Record<string, unknown>;
        const toolCall = record.toolCall as Record<string, unknown>;
        const args = toolCall.args as Record<string, unknown>;
        return tracker.evaluateWriteFilePreToolUse({
          conversationId: String(record.conversationId ?? ""),
          turnId: "turn-1",
          targetPath: String(args.Path ?? ""),
          artifactDirectoryPath: String(record.artifactDirectoryPath ?? ""),
          parentModel: "gemini-4-neon",
          reasoningEffort: "high",
        });
      },
    });
    cleanups.push(() => bridge.close());
    const descriptor = await bridge.start();
    const headers = {
      Authorization: `Bearer ${descriptor.token}`,
      "Content-Type": "application/json",
    };

    const preInvUrl = new URL("/v1/antigravity/pre-invocation", descriptor.url).toString();
    const preInv1 = await fetch(preInvUrl, {
      method: "POST",
      headers,
      body: JSON.stringify({ conversationId: "conv-http-1", invocationNum: 1 }),
    });
    const preInv1Body = await preInv1.json() as { hookOutput: { injectSteps?: unknown[] } };
    expect(preInv1.status).toBe(200);
    expect(preInv1Body.hookOutput.injectSteps).toHaveLength(1);

    const preInv2 = await fetch(preInvUrl, {
      method: "POST",
      headers,
      body: JSON.stringify({ conversationId: "conv-http-1", invocationNum: 1 }),
    });
    const preInv2Body = await preInv2.json() as { hookOutput: Record<string, unknown> };
    expect(preInv2Body.hookOutput).toEqual({});

    const preToolUrl = new URL("/v1/antigravity/pre-tool-use", descriptor.url).toString();
    const artifactDirectoryPath = "/Users/tester/.gemini/antigravity-cli/brain/conv-http-1";
    const write1 = await fetch(preToolUrl, {
      method: "POST",
      headers,
      body: JSON.stringify({
        conversationId: "conv-http-1",
        artifactDirectoryPath,
        toolCall: {
          id: "call-1",
          name: "write_file",
          args: { Path: `${artifactDirectoryPath}/scratch/probe.mjs` },
        },
      }),
    });
    expect((await write1.json() as { hookOutput: unknown }).hookOutput).toEqual({ decision: "ask" });

    const write2 = await fetch(preToolUrl, {
      method: "POST",
      headers,
      body: JSON.stringify({
        conversationId: "conv-http-1",
        artifactDirectoryPath,
        toolCall: {
          id: "call-2",
          name: "write_file",
          args: { Path: `${artifactDirectoryPath}/scratch/probe.mts` },
        },
      }),
    });
    const write2Body = await write2.json() as { hookOutput: { decision: string; reason?: string } };
    expect(write2Body.hookOutput.decision).toBe("deny");
    expect(write2Body.hookOutput.reason).toContain("probe.mts");
  });

  it("fails open to {} on /v1/antigravity/pre-invocation handler errors and malformed JSON", async () => {
    const dir = await makeTempDir("tm-ag-offload-failopen-");
    const store = new TestTokenMiserStore(dir);
    const service = new TokenMiserService({
      store,
      isEnabled: () => true,
      isEnabledByDefault: () => true,
      generateSummary: async () => ({ status: "unavailable", reason: "test" }),
    });
    const bridge = new TokenMiserHookBridge({
      stateDir: dir,
      service,
      handleAntigravityPreInvocation: async () => {
        throw new Error("boom");
      },
    });
    cleanups.push(() => bridge.close());
    const descriptor = await bridge.start();
    const preInvUrl = new URL("/v1/antigravity/pre-invocation", descriptor.url).toString();
    const headers = {
      Authorization: `Bearer ${descriptor.token}`,
      "Content-Type": "application/json",
    };

    const errRes = await fetch(preInvUrl, {
      method: "POST",
      headers,
      body: JSON.stringify({ conversationId: "c-err", invocationNum: 1 }),
    });
    expect(errRes.status).toBe(200);
    expect(await errRes.json()).toEqual({ hookOutput: {} });

    const badJsonRes = await fetch(preInvUrl, {
      method: "POST",
      headers,
      body: "{not-json",
    });
    expect(badJsonRes.status).toBe(200);
    expect(await badJsonRes.json()).toEqual({ hookOutput: {} });
  });

  it.skipIf(process.platform === "win32")(
    "stages PreToolUse (run_command + write_file) and flat PreInvocation whose POSIX fast path skips Node for invocationNum > 1 (including 10, 11, 19)",
    async () => {
      const dir = await makeTempDir("tm-ag-hooks-cfg-");
      const markerPath = path.join(dir, "invoked.log");
      const fakeExec = path.join(dir, "fake-node.sh");
      await fs.writeFile(
        fakeExec,
        `#!/bin/sh\nprintf 'CALLED\\n' >> "${markerPath}"\nprintf '{"injectSteps":[]}\\n'\n`,
        { mode: 0o700 },
      );
      const config = buildAntigravityTokenMiserHooksConfig({
        executablePath: fakeExec,
        hookEntryPath: "/unused/entry.js",
      });

      expect(config.hooks.PreToolUse.map((group) => group.matcher)).toEqual([
        "run_command",
        "write_file",
      ]);
      expect(config.hooks.PreInvocation).toHaveLength(1);
      const cmd = config.hooks.PreInvocation[0]!.command;

      const runWithStdin = async (stdinJson: string) => {
        const result = await new Promise<{ stdout: string }>((resolve, reject) => {
          const child = execFile(
            "/bin/sh",
            ["-c", cmd],
            { env: { ...process.env, PWRAGENT_TOKEN_MISER_BRIDGE_DESCRIPTOR_PATH: "/tmp/desc.json" } },
            (error, stdout) => {
              if (error) reject(error);
              else resolve({ stdout });
            },
          );
          child.stdin?.end(stdinJson);
        });
        return result.stdout.trim();
      };

      // invocationNum > 1 (including 10, 11, 19 that share prefix "1") must NOT invoke Node.
      for (const n of [2, 3, 10, 11, 19, 54]) {
        const out = await runWithStdin(JSON.stringify({ conversationId: "c1", invocationNum: n }));
        expect(out).toBe("{}");
      }
      await expect(fs.access(markerPath)).rejects.toThrow();

      // invocationNum omitted (protojson 0), 0, and 1 must invoke the relay.
      for (const payload of [
        JSON.stringify({ conversationId: "c1" }),
        JSON.stringify({ conversationId: "c1", invocationNum: 0 }),
        JSON.stringify({ conversationId: "c1", invocationNum: 1 }),
      ]) {
        const out = await runWithStdin(payload);
        expect(out).toBe('{"injectSteps":[]}');
      }
      const calls = (await fs.readFile(markerPath, "utf8")).trim().split("\n");
      expect(calls).toHaveLength(3);
    },
  );
});
