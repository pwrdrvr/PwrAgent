import { createDesktopBackendRegistry } from "../app-server/backend-registry-wiring";
import { getOwnerHostServices, installOwnerHostServices } from "../owner-host";
import { createReplayClientsFromEnv } from "../shell/testing/replay-runtime";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { OverlayStoreLike } from "../state/overlay-store-sqlite";
import { mockSubAgentReads } from "./helpers/mock-sub-agent-store";

const REPLAY_FIXTURE_PATH_ENV = "PWRAGENT_REPLAY_FIXTURE_PATH";

const constructorState = vi.hoisted(() => ({
  codexCount: 0,
  codexArgs: [] as Array<string[] | undefined>,
  codexEnvs: [] as Array<NodeJS.ProcessEnv | undefined>,
  codexResolveArgs: [] as Array<
    ((env: NodeJS.ProcessEnv) => Promise<string[]> | string[]) | undefined
  >,
  codexResolveEnvs: [] as Array<(() => Promise<NodeJS.ProcessEnv>) | undefined>,
}));

vi.mock("../codex-app-server/desktop-client", () => ({
  CodexAppServerClient: class {
    constructor(options?: {
      args?: string[];
      env?: NodeJS.ProcessEnv;
      resolveArgs?: (env: NodeJS.ProcessEnv) => Promise<string[]> | string[];
      resolveEnv?: () => Promise<NodeJS.ProcessEnv>;
    }) {
      constructorState.codexCount += 1;
      constructorState.codexArgs.push(options?.args);
      constructorState.codexEnvs.push(options?.env);
      constructorState.codexResolveArgs.push(options?.resolveArgs);
      constructorState.codexResolveEnvs.push(options?.resolveEnv);
    }

    async close(): Promise<void> {
      return;
    }

    async getInitializeResult() {
      return {};
    }

    async listThreads() {
      return [];
    }

    async listSkills() {
      return [];
    }

    onNotification() {
      return () => undefined;
    }

    onRequest() {
      return () => undefined;
    }

    async readThread() {
      return {
        entries: [],
        messages: [],
        pagination: {
          supportsPagination: false,
          hasPreviousPage: false,
        },
      };
    }

    async startThread() {
      return { threadId: "noop-thread" };
    }

    async startTurn() {
      return { threadId: "noop-thread", turnId: "noop-turn" };
    }

    async interruptTurn() {
      return { threadId: "noop-thread", turnId: "noop-turn" };
    }
  }
}));

const settingsState = vi.hoisted(() => ({
  codexEnv: undefined as NodeJS.ProcessEnv | undefined,
  configOverrides: [] as string[],
}));

vi.mock("../settings/desktop-settings-singleton", () => ({
  getDesktopSettingsService: () => ({
    resolveCodexCommandPreference: () => undefined,
    resolveCodexConfigOverrides: () => settingsState.configOverrides,
    resolveCodexSpawnEnv: () => settingsState.codexEnv,
    resolveCodexSpawnEnvAsync: async () => settingsState.codexEnv ?? process.env,
    resolveWorktreeStorage: () => "in-repo",
  }),
}));
const protectCodexFolderWorktrees = vi.hoisted(() => vi.fn(async (_params: { codexHome?: string }) => 0));
vi.mock("../app-server/codex-folder-worktrees", () => ({ protectCodexFolderWorktrees }));
const tempDirs: string[] = [];

function createOverlayStoreMock() {
  return {
    ...mockSubAgentReads(() => undefined),
    getThreadOverlayState: async () => undefined,
    getThreadOverlayStates: async ({ threadIds }: { threadIds: string[] }) =>
      Object.fromEntries(threadIds.map((threadId) => [threadId, undefined])),
    setThreadExecutionMode: async ({
      backend,
      threadId,
      executionMode,
    }: {
      backend: "codex" | "acp:grok";
      threadId: string;
      executionMode: "default" | "full-access";
    }) => ({
      backend,
      threadId,
      executionMode,
      extraLinkedDirectories: [],
    }),
    setThreadAgent: async ({
      backend,
      threadId,
      agent,
    }: {
      backend: "codex" | "acp:grok";
      threadId: string;
      agent: import("@pwragent/shared/contracts/navigation").ThreadOverlayState["agent"] | null;
    }) => ({
      backend,
      threadId,
      executionMode: "default" as const,
      extraLinkedDirectories: [],
      agent: agent ?? undefined,
    }),
  } as unknown as OverlayStoreLike;
}

beforeEach(() => {
  installOwnerHostServices({ ...getOwnerHostServices(), replayClients: createReplayClientsFromEnv });
  constructorState.codexCount = 0;
  constructorState.codexArgs = [];
  constructorState.codexEnvs = [];
  constructorState.codexResolveArgs = [];
  constructorState.codexResolveEnvs = [];
  settingsState.codexEnv = undefined;
  settingsState.configOverrides = [];
});

afterEach(() => {
  delete process.env[REPLAY_FIXTURE_PATH_ENV];
  delete globalThis.__PWRAGENT_REPLAY_DRIVER__;

  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("DesktopBackendRegistry replay isolation", () => {
  it("does not instantiate live clients for a codex replay fixture", async () => {
    process.env[REPLAY_FIXTURE_PATH_ENV] = writeFixture({
      metadata: {
        backend: "codex",
        scenario: "registry-replay-codex"
      },
      steps: [
        {
          id: "initialize-1",
          kind: "response",
          method: "initialize",
          result: {
            serverInfo: {
              name: "Replay Codex",
              version: "1.0.0"
            },
            methods: ["thread/list"]
          }
        },
        {
          id: "list-1",
          kind: "response",
          method: "thread/list",
          result: []
        }
      ]
    });

    const registry = createDesktopBackendRegistry({
      overlayStore: createOverlayStoreMock(),
    });

    await expect(registry.listThreads({ backend: "codex" })).resolves.toEqual([]);
    expect(constructorState.codexCount).toBe(0);

    await registry.close();
  });
  it("spawns exactly one codex child process with workspace-write defaults so newly created threads inherit Default Access", async () => {
    const registry = createDesktopBackendRegistry({
      overlayStore: createOverlayStoreMock(),
    });

    expect(constructorState.codexCount).toBe(1);
    const resolveArgs = constructorState.codexResolveArgs[0];
    expect(resolveArgs).toBeTypeOf("function");
    await expect(Promise.resolve(resolveArgs?.({}))).resolves.toEqual([
      "-c",
      'approval_policy="on-request"',
      "-c",
      'sandbox_mode="workspace-write"',
      "-c",
      "thread_unload_delay_secs=0",
    ]);
    expect(constructorState.codexArgs).toEqual([undefined]);

    await registry.close();
  });

  it("resolves profile overlays at each connection without changing the Codex home", async () => {
    const codexHome = path.join(os.tmpdir(), "pwragent-overlay-home");
    settingsState.codexEnv = { CODEX_HOME: codexHome };
    settingsState.configOverrides = ['model_provider="local"', 'model="fixture-one"'];
    const registry = createDesktopBackendRegistry({ overlayStore: createOverlayStoreMock() });
    try {
      const resolveArgs = constructorState.codexResolveArgs[0]!;
      const first = await resolveArgs(settingsState.codexEnv);
      expect(first.slice(0, 4)).toEqual([
        "-c", 'model_provider="local"', "-c", 'model="fixture-one"',
      ]);
      expect(first).toContain('approval_policy="on-request"');
      expect(first).toContain('sandbox_mode="workspace-write"');
      settingsState.configOverrides = ['model="fixture-two"'];
      const second = await resolveArgs(settingsState.codexEnv);
      expect(second).toContain('model="fixture-two"');
      expect(second).not.toContain('model="fixture-one"');
      expect(constructorState.codexEnvs[0]?.CODEX_HOME).toBe(codexHome);
      settingsState.configOverrides = [];
      expect(await resolveArgs({})).toEqual([
        "-c", 'approval_policy="on-request"', "-c", 'sandbox_mode="workspace-write"',
        "-c", "thread_unload_delay_secs=0",
      ]);
    } finally {
      await registry.close();
    }
  });

  it("passes the selected Codex home to the live client", async () => {
    const codexHome = path.join(os.tmpdir(), "pwragent-codex-profile-home");
    settingsState.codexEnv = {
      CODEX_HOME: codexHome,
    } as NodeJS.ProcessEnv;

    const registry = createDesktopBackendRegistry({
      overlayStore: createOverlayStoreMock(),
    });

    expect(constructorState.codexCount).toBe(1);
    expect(constructorState.codexEnvs[0]?.CODEX_HOME).toBe(codexHome);
    await expect(constructorState.codexResolveEnvs[0]?.()).resolves.toMatchObject({
      CODEX_HOME: codexHome,
    });
    const resolvedArgs = await constructorState.codexResolveArgs[0]?.({
      CODEX_HOME: codexHome,
    });
    expect(resolvedArgs).toContain(
      `shell_environment_policy.set.CODEX_HOME=${JSON.stringify(codexHome)}`,
    );

    await registry.close();
  });

  it("protects worktrees under the selected Codex home", async () => {
    const codexHome = path.join(os.tmpdir(), "pwragent-codex-profile-home");
    settingsState.codexEnv = { CODEX_HOME: codexHome };
    const registry = createDesktopBackendRegistry({ overlayStore: createOverlayStoreMock() });
    try {
      await registry.sweepInactiveThreads({ manual: false });
      expect(protectCodexFolderWorktrees).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ codexHome }));
    } finally {
      await registry.close();
    }
  });

  it("sets the Codex command shell PATH from the live client env", async () => {
    settingsState.codexEnv = {
      PATH: "/opt/homebrew/bin:/usr/bin:/bin",
    } as NodeJS.ProcessEnv;

    const registry = createDesktopBackendRegistry({
      overlayStore: createOverlayStoreMock(),
    });

    const resolvedEnv = await constructorState.codexResolveEnvs[0]?.();
    const resolvedArgs = await constructorState.codexResolveArgs[0]?.(resolvedEnv ?? {});
    expect(resolvedArgs).toContain(
      'shell_environment_policy.set.PATH="/opt/homebrew/bin:/usr/bin:/bin"',
    );

    await registry.close();
  });
});

function writeFixture(fixture: unknown): string {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pwragent-registry-replay-"));
  tempDirs.push(tempDir);

  const fixturePath = path.join(tempDir, "replay.fixture.json");
  fs.writeFileSync(fixturePath, JSON.stringify(fixture, null, 2), "utf8");
  return fixturePath;
}
