import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Options, Query, SDKMessage, SDKUserMessage, query } from "@anthropic-ai/claude-agent-sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ClaudeBackend } from "../claude/claude-backend";
import { createClaudeEnvFile } from "../claude/claude-env-file";
import { ClaudeSessionStore } from "../claude/claude-session-store";
import {
  resolveProviderEnvOverlay,
  type ProviderEnvOverlayResolution,
} from "../settings/provider-env-overlay-resolver";
import type { ProviderEnvOverlay } from "@pwragent/shared/provider-env-overlays";
import type { ApiKeyRecord } from "@pwragent/shared/api-keys";

const SECRET = "ABSKfixture-bedrock-value-0001";
const KEY: ApiKeyRecord = {
  id: "ak_bedrock0001",
  provider: "custom",
  name: "Bedrock team token",
  fingerprint: "ABSK…0001",
  valueSha256Prefix: "0123abcd",
  allowedFeatures: ["agent_environment"],
  createdAt: "2026-12-01T00:00:00.000Z",
  updatedAt: "2026-12-01T00:00:00.000Z",
};
const BEDROCK: ProviderEnvOverlay = {
  env: [
    { name: "CLAUDE_CODE_USE_BEDROCK", value: { kind: "literal", value: "1" } },
    { name: "AWS_BEARER_TOKEN_BEDROCK", value: { kind: "secretRef", apiKeyId: KEY.id } },
  ],
  customModels: [{ id: "us.anthropic.claude-opus-4-1-20250805-v1:0", label: "Opus 4.1 · Bedrock", contextWindow: 200000 }],
};

vi.mock("../claude/claude-env-file", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../claude/claude-env-file")>();
  return { ...actual, createClaudeEnvFile: vi.fn(actual.createClaudeEnvFile) };
});

let root: string;
beforeEach(async () => { root = await mkdtemp(path.join(os.tmpdir(), "pwragent-claude-env-")); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

function harness(params: {
  overlay: () => ProviderEnvOverlay | undefined;
  keys?: () => ApiKeyRecord[];
  revision?: () => string | undefined;
  fail?: boolean;
  failResult?: boolean;
  inspected?: NodeJS.ProcessEnv[];
}) {
  const launches: Options[] = [];
  const terminal: Array<{ method: string; params: Record<string, unknown> }> = [];
  const settled = { current: Promise.withResolvers<void>() };
  const run = vi.fn((args: Parameters<typeof query>[0]) => {
    launches.push(args.options ?? {});
    async function* stream() {
      for await (const _ of args.prompt as AsyncIterable<SDKUserMessage>) {
        if (params.failResult) {
          yield { type: "result", subtype: "success", is_error: true,
            result: `API Error: 401 invalid bearer ${SECRET}` } as SDKMessage;
          continue;
        }
        if (params.fail) {
          args.options?.stderr?.(`gateway said: bearer ${SECRET} is not valid\n`);
          throw new Error(`Bedrock rejected the token ${SECRET}`);
        }
        yield { type: "result", subtype: "success", is_error: false, result: "OK" } as SDKMessage;
      }
    }
    return Object.assign(stream(), { close: vi.fn() }) as unknown as Query;
  });
  const resolve = async (): Promise<ProviderEnvOverlayResolution> => await resolveProviderEnvOverlay("claude", {
    readOverlay: params.overlay,
    readApiKeyRecords: params.keys ?? (() => [KEY]),
    readSecret: async (id) => id === KEY.id ? SECRET : undefined,
  });
  const backend = new ClaudeBackend({
    store: new ClaudeSessionStore(root),
    query: run,
    inspectInstallation: async (options) => {
      params.inspected?.push(options?.env ?? {});
      return { executable: "/fixture/claude", authStatus: "signed-in" };
    },
    resolveEnv: async () => ({ PATH: "/fixture", AWS_BEARER_TOKEN_BEDROCK: "from-the-shell" }),
    resolveProviderEnvOverlay: resolve,
    providerEnvRevision: params.revision ?? (() => "rev-1"),
    readCustomModels: () => params.overlay()?.customModels,
    discoverModels: async () => [],
    emit: async ({ notification }) => {
      if (notification.method === "turn/completed" || notification.method === "turn/failed") {
        terminal.push(notification as { method: string; params: Record<string, unknown> });
        settled.current.resolve();
      }
    },
    request: async () => ({ decision: "accept" }),
    cancelRequest: async () => {},
  });
  return { backend, launches, terminal, settled, run };
}

describe("Claude Settings environment", () => {
  it("starts Claude Code with the rows, the vault value and credential scrubbing for its tools", async () => {
    const { backend, launches, settled } = harness({ overlay: () => BEDROCK });
    try {
      const { threadId } = await backend.startThread({ cwd: root, executionMode: "default" });
      await backend.startTurn({ threadId, input: [{ type: "text", text: "Go" }] });
      await settled.current.promise;
      expect(launches).toHaveLength(1);
      expect(launches[0].env).toMatchObject({
        CLAUDE_CODE_USE_BEDROCK: "1",
        AWS_BEARER_TOKEN_BEDROCK: SECRET,
        CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: "1",
        PWRAGENT_BACKEND: "claude",
      });
    } finally {
      await backend.close();
    }
  });

  // Claude Code's scrub removes these from commands, hooks and MCP servers;
  // the turn's CLAUDE_ENV_FILE, sourced before every Bash command, unsets
  // them again in case a Claude Code version keeps one.
  it.skipIf(process.platform === "win32")("unsets every vault row for the commands Claude Code runs", async () => {
    const overlay: ProviderEnvOverlay = {
      env: [
        { name: "ANTHROPIC_BASE_URL", value: { kind: "literal", value: "https://llm.corp.example" } },
        { name: "ANTHROPIC_AUTH_TOKEN", value: { kind: "secretRef", apiKeyId: KEY.id } },
        { name: "MY_GATEWAY_TOKEN", value: { kind: "secretRef", apiKeyId: KEY.id } },
      ],
      customModels: [],
    };
    const { backend, launches, settled } = harness({ overlay: () => overlay });
    try {
      const { threadId } = await backend.startThread({ cwd: root, executionMode: "default" });
      await backend.startTurn({ threadId, input: [{ type: "text", text: "Go" }] });
      await settled.current.promise;
      const env = launches[0]!.env!;
      expect({ auth: env.ANTHROPIC_AUTH_TOKEN, gateway: env.MY_GATEWAY_TOKEN }).toEqual({ auth: SECRET, gateway: SECRET });
      const envFile = env.CLAUDE_ENV_FILE;
      expect(envFile).toBeTypeOf("string");
      // A command's shell inherits Claude Code's environment, then sources the file.
      const output = execFileSync("/bin/sh", ["-c", `. "$1"; env`, "sh", envFile!], {
        encoding: "utf8",
        env: { PATH: "/usr/bin:/bin", ANTHROPIC_AUTH_TOKEN: SECRET, MY_GATEWAY_TOKEN: SECRET, ANTHROPIC_BASE_URL: "https://llm.corp.example" },
      });
      expect(output).not.toContain(SECRET);
      expect(output).toContain("ANTHROPIC_BASE_URL=https://llm.corp.example");
      expect(readFileSync(envFile!, "utf8")).not.toContain(SECRET);
    } finally {
      await backend.close();
    }
  });

  // Claude Code's scrub keeps GitHub tokens and names that don't read as
  // credentials (ROUTER_BEARER) for its hooks and MCP servers, which never
  // source CLAUDE_ENV_FILE. A row saved by hand under such a name refuses the
  // turn and gives helpers no rows, on every platform.
  it.each(["ROUTER_BEARER", "GITHUB_TOKEN"])("refuses a turn whose vault row %s Claude Code would pass on", async (name) => {
    const overlay: ProviderEnvOverlay = {
      env: [
        { name: "ANTHROPIC_BASE_URL", value: { kind: "literal", value: "https://llm.corp.example" } },
        { name, value: { kind: "secretRef", apiKeyId: KEY.id } },
      ],
      customModels: [],
    };
    const inspected: NodeJS.ProcessEnv[] = [];
    const { backend, launches } = harness({ overlay: () => overlay, inspected });
    try {
      const { threadId } = await backend.startThread({ cwd: root, executionMode: "default" });
      await expect(backend.startTurn({ threadId, input: [{ type: "text", text: "Go" }] }))
        .rejects.toThrow(new RegExp(`Claude environment in Settings: ${name}: Claude Code passes`));
      expect(launches).toHaveLength(0);
      expect(inspected.length).toBeGreaterThan(0);
      for (const env of inspected) expect({ base: env.ANTHROPIC_BASE_URL, value: env[name] }).toEqual({ base: undefined, value: undefined });
    } finally {
      await backend.close();
    }
  });

  it.skipIf(process.platform === "win32")("refuses a turn whose vault rows it cannot unset for Claude's commands", async () => {
    vi.mocked(createClaudeEnvFile).mockReturnValueOnce(undefined);
    const { backend, launches } = harness({ overlay: () => BEDROCK });
    try {
      const { threadId } = await backend.startThread({ cwd: root, executionMode: "default" });
      await expect(backend.startTurn({ threadId, input: [{ type: "text", text: "Go" }] }))
        .rejects.toThrow(/could not prepare the environment/);
      expect(launches).toHaveLength(0);
    } finally {
      await backend.close();
    }
  });

  it("offers custom model IDs after the discovered catalog", async () => {
    const { backend } = harness({ overlay: () => BEDROCK });
    try {
      const models = backend.summary().launchpadOptions?.models ?? [];
      expect(models.map((model) => model.id)).toEqual(["sonnet", "opus", "haiku", "us.anthropic.claude-opus-4-1-20250805-v1:0"]);
      expect(models.at(-1)).toMatchObject({ label: "Opus 4.1 · Bedrock", contextWindow: 200000 });
    } finally {
      await backend.close();
    }
  });

  it("refuses to start a turn when a vault key cannot be used, instead of using another account", async () => {
    const { backend, run } = harness({ overlay: () => BEDROCK, keys: () => [{ ...KEY, allowedFeatures: [] }] });
    try {
      const { threadId } = await backend.startThread({ cwd: root, executionMode: "default" });
      await expect(backend.startTurn({ threadId, input: [{ type: "text", text: "Go" }] }))
        .rejects.toThrow(/Claude environment in Settings: AWS_BEARER_TOKEN_BEDROCK: .*not enabled for Agent environment/);
      expect(run).not.toHaveBeenCalled();
    } finally {
      await backend.close();
    }
  });

  it("masks the vault value in a failed turn's error", async () => {
    const { backend, terminal, settled } = harness({ overlay: () => BEDROCK, fail: true });
    try {
      const { threadId } = await backend.startThread({ cwd: root, executionMode: "default" });
      await backend.startTurn({ threadId, input: [{ type: "text", text: "Go" }] }).catch(() => {});
      await settled.current.promise;
      const failure = JSON.stringify(terminal);
      expect(failure).toContain("turn/failed");
      expect(failure).not.toContain(SECRET);
    } finally {
      await backend.close();
    }
  });

  it("masks the vault value in an error result from Claude Code", async () => {
    const { backend, terminal, settled } = harness({ overlay: () => BEDROCK, failResult: true });
    try {
      const { threadId } = await backend.startThread({ cwd: root, executionMode: "default" });
      await backend.startTurn({ threadId, input: [{ type: "text", text: "Go" }] }).catch(() => {});
      await settled.current.promise;
      const failure = JSON.stringify(terminal);
      expect(failure).toContain("401 invalid bearer");
      expect(failure).not.toContain(SECRET);
    } finally {
      await backend.close();
    }
  });

  it("starts helpers without any rows when one row's vault key cannot be used", async () => {
    const gateway: ProviderEnvOverlay = {
      env: [
        { name: "ANTHROPIC_BASE_URL", value: { kind: "literal", value: "https://llm.corp.example" } },
        { name: "ANTHROPIC_AUTH_TOKEN", value: { kind: "secretRef", apiKeyId: KEY.id } },
      ],
      customModels: [],
    };
    const inspected: NodeJS.ProcessEnv[] = [];
    const { backend } = harness({ overlay: () => gateway, keys: () => [{ ...KEY, allowedFeatures: [] }], inspected });
    try {
      await backend.discover({ models: false });
      expect(inspected.length).toBeGreaterThan(0);
      expect(inspected.at(-1)?.ANTHROPIC_BASE_URL).toBeUndefined();
      expect(inspected.at(-1)?.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
    } finally {
      await backend.close();
    }
  });

  it("starts the next turn with the saved values", async () => {
    let overlay = BEDROCK;
    let revision = "rev-1";
    const { backend, launches, settled } = harness({ overlay: () => overlay, revision: () => revision });
    try {
      const { threadId } = await backend.startThread({ cwd: root, executionMode: "default" });
      await backend.startTurn({ threadId, input: [{ type: "text", text: "Go" }] });
      await settled.current.promise;
      overlay = { ...BEDROCK, env: [...BEDROCK.env, { name: "AWS_REGION", value: { kind: "literal", value: "eu-west-1" } }] };
      revision = "rev-2";
      settled.current = Promise.withResolvers<void>();
      await backend.startTurn({ threadId, input: [{ type: "text", text: "After saving" }] });
      await settled.current.promise;
      expect(launches.at(-1)?.env).toMatchObject({ AWS_REGION: "eu-west-1", AWS_BEARER_TOKEN_BEDROCK: SECRET });
    } finally {
      await backend.close();
    }
  });

  it("keeps a process with background work on its environment until it relaunches", async () => {
    let revision = "rev-1";
    let prompts = 0;
    const launches: Options[] = [];
    const completed = { current: Promise.withResolvers<void>() };
    const backend = new ClaudeBackend({
      store: new ClaudeSessionStore(root),
      query: (args) => {
        launches.push(args.options ?? {});
        async function* stream() {
          for await (const _ of args.prompt as AsyncIterable<SDKUserMessage>) {
            prompts++;
            yield { type: "system", subtype: "task_started", task_id: "task-1", description: "Fixture task",
              task_type: "local_bash", is_backgrounded: true } as SDKMessage;
            yield { type: "result", subtype: "success", is_error: false, result: "OK" } as SDKMessage;
          }
        }
        return Object.assign(stream(), { close: vi.fn() }) as unknown as Query;
      },
      inspectInstallation: async () => ({ executable: "/fixture/claude", authStatus: "signed-in" }),
      resolveEnv: async () => ({}),
      resolveProviderEnvOverlay: async () => await resolveProviderEnvOverlay("claude", {
        readOverlay: () => BEDROCK,
        readApiKeyRecords: () => [KEY],
        readSecret: async () => SECRET,
      }),
      providerEnvRevision: () => revision,
      discoverModels: async () => [],
      emit: async ({ notification }) => {
        if (notification.method === "turn/completed") completed.current.resolve();
      },
      request: async () => ({ decision: "accept" }),
      cancelRequest: async () => {},
    });
    try {
      const { threadId } = await backend.startThread({ cwd: root, executionMode: "default" });
      await backend.startTurn({ threadId, input: [{ type: "text", text: "Go" }] });
      await completed.current.promise;
      revision = "rev-2";
      await backend.startTurn({ threadId, input: [{ type: "text", text: "Again" }] });
      await vi.waitFor(() => expect(prompts).toBe(2));
      expect(launches).toHaveLength(1);
    } finally {
      await backend.close();
    }
  });
});
