import { getOwnerHostServices } from "../owner-host";
import { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import fc from "fast-check";
import type { AcpAgentUpdateStatus, BackendRateLimitSummary } from "@pwragent/shared/contracts/backend";
import type {
  AcpBackendId,
  AppServerPendingRequestNotification,
} from "@pwragent/shared/contracts/normalized-app-server";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import {
  AcpBackendAdapter,
  acpSessionToThreadSummary,
  describeInstalledAcpBackend,
  grokExecutionModeFromArgs,
  inputToAcpPrompt,
  isAcpSessionMissingForProjectError,
  withAcpModelRuntimeSelection,
  withGrokAccess,
  type AcpBackendAdapterOptions,
  type AcpSessionMetadata,
} from "../app-server/acp-backend-adapter";
import { normalizeAntigravityUsageStatus } from "../acp/acp-provider-status";
import type { AcpInstalledAgentRecord } from "../acp/acp-registry-types";
import type { AcpLaunchDescriptor } from "../acp/acp-launch-descriptor";
import * as antigravityUsageCooldown from "../acp/antigravity-usage-cooldown";
import { AcpRolloutStore } from "../acp/acp-rollout-store";
import { AcpSessionReplayNormalizer } from "../acp/acp-session-normalizer";
import { AcpStdioJsonRpcTransport } from "../acp/acp-stdio-transport";
import { buildOpenCodeProviderConfig } from "../acp/opencode-provider-config";
import { isInsideDirectory, isPwrAgentGitPath } from "../bundled-git";
import { createOutpostRuntimePolicy } from "../owner-runtime-policy";
import { resolvePwragentRoot } from "../profile";
import { DesktopSettingsService } from "../settings/desktop-settings-service";
import { MemoryDesktopSecretStore } from "../settings/desktop-secret-store";
import { FakeAcpAgentTransport } from "../acp/testing/fake-acp-agent";
import { shouldReprobeAcpCapabilities } from "../acp/acp-capability-freshness";
import { issueProviderDiscoveryPermit } from "../settings/provider-discovery-permit";
import { threadAssetRoot } from "../app-server/thread-assets";
import { installedAcpAgentSettingsEntry } from "../shell/ipc/settings";
import { AcpAgentStore } from "../storage/acp-agent-store";
import { StateDb } from "../state/state-db";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";

const fixtureDir = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "fixtures/acp-transcripts",
);

// These lookups assert which client the adapter selected.
async function lookupSessionClient(adapter: AcpBackendAdapter, backend: AcpBackendId, sessionId: string) {
  using lease = await adapter.acquireClientForSession(backend, sessionId);
  return lease.client;
}

it("maintenance inventory includes stored backends after their agents are uninstalled", async () => {
  await fc.assert(fc.asyncProperty(fc.uniqueArray(fc.constantFrom("acp:grok", "acp:kimi", "acp:gemini")), async (stored) => {
    const adapter = new AcpBackendAdapter({
      captureStores: [], discoverLocalAcpAgents: async () => [],
      acpAgentStore: { getInstalledAgent: () => undefined, listInstalledAgents: () => [], upsertInstalledAgent: () => {} },
      acpSessionStore: { getSession: () => undefined, listSessions: () => [], listBackendIds: () => stored as AcpBackendId[] },
      emit: async () => {}, handleServerRequest: async () => ({}),
    });
    try { expect((await adapter.archiveCleanupBackendIds()).sort()).toEqual([...stored].sort()); }
    finally { await adapter.close(); }
  }));
});

describe("inputToAcpPrompt", () => {
  it("embeds trusted local image bytes for ACP providers", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pwragent-acp-image-"));
    const imagePath = path.join(root, "normalized.heic");
    const imageBytes = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3,
    ]);
    try {
      await writeFile(imagePath, imageBytes);

      await expect(inputToAcpPrompt([{
        type: "localImage",
        name: "original.heic",
        path: imagePath,
      }])).resolves.toMatchObject({
        promptContent: [
          { type: "text", text: "[Local image: original.heic]" },
          {
            type: "image",
            mimeType: "image/png",
            data: imageBytes.toString("base64"),
          },
        ],
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("inputToAcpPrompt local image replay", () => {
  it("records an image part backed by the thread's own asset copy", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pwragent-acp-image-"));
    // A federated image arrives in an expiring receive folder like this one.
    const imagePath = path.join(root, "received.png");
    const imageBytes = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 4, 5, 6,
    ]);
    const owner = { backend: "acp:grok" as const, threadId: "thread-replay" };
    try {
      await writeFile(imagePath, imageBytes);

      const payload = await inputToAcpPrompt([
        { type: "text", text: "What is this?" },
        { type: "localImage", name: "screenshot.png", path: imagePath },
      ], { owner, privateStorageRoots: [] });

      const imagePart = payload?.parts.find((part) => part.type === "image");
      expect(payload?.parts.map((part) => part.type)).toEqual(["text", "image"]);
      expect(payload?.parts).not.toContainEqual(
        { type: "text", text: "[Local image: screenshot.png]" },
      );
      expect(imagePart).toMatchObject({ type: "image", alt: "screenshot.png" });
      const prefix = "pwragent-image://file/";
      const url = (imagePart as { url: string }).url;
      expect(url.startsWith(prefix)).toBe(true);
      const assetPath = fileURLToPath(decodeURIComponent(url.slice(prefix.length)));
      expect(assetPath.startsWith(threadAssetRoot(owner))).toBe(true);

      // The replayed part must survive the receive folder's cleanup.
      await rm(root, { recursive: true, force: true });
      expect(readFileSync(assetPath)).toEqual(imageBytes);
      expect(payload?.promptContent).toContainEqual({
        type: "image",
        mimeType: "image/png",
        data: imageBytes.toString("base64"),
      });
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(threadAssetRoot(owner), { recursive: true, force: true });
    }
  });

  it("coalesces consecutive user text items into one promptContent block without merging across non-text items", async () => {
    const payload = await inputToAcpPrompt([
      { type: "text", text: "First line" },
      { type: "text", text: "Second line" },
      { type: "file", name: "notes.txt", mimeType: "text/plain", sizeBytes: 12, data: "aGVsbG8=" },
      { type: "text", text: "Third line" },
    ]);

    expect(payload?.prompt).toBe("First line\nSecond line\nThird line");
    expect(payload?.promptContent).toEqual([
      { type: "text", text: "First line\nSecond line" },
      { type: "text", text: "[File attachment: notes.txt]" },
      { type: "text", text: "Third line" },
    ]);
  });

  it("emits synthetic filename annotations and alt for unnamed images when there is no prompt text, including file+image turns", async () => {
    const owner = { backend: "acp:antigravity" as const, threadId: "thread-unnamed-anchor" };
    const imageBytes = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4,
    ]);
    const dataUrl = `data:image/png;base64,${imageBytes.toString("base64")}`;
    try {
      // Image-only inline paste without explicit name.
      const imageOnlyPayload = await inputToAcpPrompt(
        [{ type: "image", url: dataUrl }],
        { owner, privateStorageRoots: [] },
      );
      const imageOnlyPart = imageOnlyPayload?.parts.find((part) => part.type === "image");
      expect(imageOnlyPart?.alt).toBeTruthy();
      expect(imageOnlyPayload?.promptContent).toContainEqual({
        type: "text",
        text: `Attached image filename: ${imageOnlyPart?.alt}`,
      });

      // File attachment + unnamed inline image (file does not contribute to prompt text).
      const fileAndImagePayload = await inputToAcpPrompt([
        { type: "file", name: "report.pdf", mimeType: "application/pdf", sizeBytes: 128, data: "JVBERi0=" },
        { type: "image", url: dataUrl },
      ], { owner, privateStorageRoots: [] });
      expect(fileAndImagePayload?.prompt).toBe("");
      const fileImagePart = fileAndImagePayload?.parts.find((part) => part.type === "image");
      expect(fileImagePart?.alt).toBeTruthy();
      expect(fileAndImagePayload?.promptContent).toContainEqual({
        type: "text",
        text: `Attached image filename: ${fileImagePart?.alt}`,
      });

      // Thread-owned unnamed localImage with no prompt text also emits a wire anchor.
      const ownedUrl = imageOnlyPart!.url;
      const ownedPath = fileURLToPath(decodeURIComponent(ownedUrl.slice("pwragent-image://file/".length)));
      const ownedLocalOnlyPayload = await inputToAcpPrompt(
        [{ type: "localImage", path: ownedPath }],
        { owner, privateStorageRoots: [] },
      );
      const ownedLocalPart = ownedLocalOnlyPayload?.parts.find((part) => part.type === "image");
      expect(ownedLocalPart?.alt).toBe(path.basename(ownedPath));
      expect(ownedLocalOnlyPayload?.promptContent).toContainEqual({
        type: "text",
        text: `[Local image: ${path.basename(ownedPath)}]`,
      });
    } finally {
      await rm(threadAssetRoot(owner), { recursive: true, force: true });
    }
  });
});

describe("describeInstalledAcpBackend", () => {
  it("writes once when session creation first learns an account restriction", async () => {
    vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
    const root = await mkdtemp(path.join(os.tmpdir(), "pwragent-acp-account-budget-"));
    const db = StateDb.open(path.join(root, "state.db"));
    const store = new AcpAgentStore(db);
    const backendId = "acp:gemini";
    store.upsertInstalledAgent({
      ...buildInstalledAgent(),
      launchDescriptor: { backendId, registryId: "gemini", distributionKind: "local", command: "/opt/example/gemini", args: [], env: {} },
    });
    const transport = new FakeAcpAgentTransport();
    const request = transport.request.bind(transport);
    const rejection = "This client is no longer supported for Gemini Code Assist for individuals.";
    vi.spyOn(transport, "request").mockImplementation(async (method, params, timeout) => {
      if (method === "session/new") throw new Error(rejection);
      return await request(method, params, timeout);
    });
    const adapter = createTestAcpBackendAdapter({
      acpAgentStore: store,
      captureStores: [],
      acpSessionStore: { getSession: () => undefined, listSessions: () => [], upsertSession: vi.fn() },
      createAcpTransport: () => transport,
      emit: async () => undefined,
      handleServerRequest: async () => ({}),
    });
    try {
      const client = await adapter.getClient(backendId);
      const { writes } = await measureSqliteWrites(async () => {
        const attempt = () => expect(client.startSession({ executionMode: "default" })).rejects.toThrow(rejection);
        await Promise.all([attempt(), attempt(), attempt()]);
      });
      expectSqliteWriteBudget({
        scenario: "acp-account-restriction-publication",
        note: "One commit for the newly observed account restriction, including concurrent attempts with the same rejection",
        writes,
      });
    } finally {
      await adapter.close();
      db.close();
      await rm(root, { recursive: true, force: true });
      vi.unstubAllEnvs();
    }
  });

  it.each([
    ["acp:gemini", false],
    ["acp:gemini", true],
    ["acp:antigravity", false],
    ["acp:antigravity", true],
  ] as const)("records known Google account rejections from session/new for the currently selected runtime [%#]", async (backendId, changedRuntime) => {
    const gemini = "acp:gemini";
    const registryId = backendId === gemini ? "gemini" : "antigravity";
    const rejection = backendId === gemini
      ? "json-rpc error (-32000): This client is no longer supported for Gemini Code Assist for individuals."
      : "json-rpc error (-32000): Authentication required";
    let current = {
      ...buildInstalledAgent(), backendId, registryId,
      launchDescriptor: {
        backendId, registryId, distributionKind: "local" as const,
        command: `/opt/example/${registryId}`, args: [], env: {},
      },
    };
    const transport = new FakeAcpAgentTransport();
    const request = transport.request.bind(transport);
    vi.spyOn(transport, "request").mockImplementation(async (method, params, timeout) => {
      if (method !== "session/new") return await request(method, params, timeout);
      if (changedRuntime) current = { ...current, version: "999.0.0" };
      throw new Error(rejection);
    });
    const emit = vi.fn(async (_event: AgentEvent) => undefined);
    const adapter = createTestAcpBackendAdapter({
      captureStores: [],
      acpAgentStore: {
        getInstalledAgent: () => current,
        listInstalledAgents: () => [current],
        upsertInstalledAgent: (agent) => { current = agent as typeof current; },
      },
      acpSessionStore: { getSession: () => undefined, listSessions: () => [], upsertSession: vi.fn() },
      createAcpTransport: () => transport,
      emit,
      handleServerRequest: vi.fn(async () => ({})),
    });
    try {
      const client = await adapter.getClient(backendId);
      emit.mockClear();
      await expect(client.startSession({ executionMode: "default" })).rejects.toThrow(rejection);
      expect(describeInstalledAcpBackend(current).available).toBe(changedRuntime);
      expect(installedAcpAgentSettingsEntry(current).unavailableReason !== undefined).toBe(!changedRuntime);
      expect(emit.mock.calls.some(([event]) =>
        event.notification.method === "backend/acpRuntimeCapabilities/updated")).toBe(!changedRuntime);
    } finally {
      await adapter.close();
    }
  });

  it("shows a sign-in action for Antigravity's observed logged-out response", () => {
    const agent: AcpInstalledAgentRecord = {
      ...buildInstalledAgent(),
      backendId: "acp:antigravity",
      registryId: "antigravity",
      name: "Antigravity CLI",
      lastDiscoveryError: "json-rpc error (-32000): Authentication required",
    };
    const summary = describeInstalledAcpBackend(agent);
    expect(summary.available).toBe(false);
    expect(installedAcpAgentSettingsEntry(agent).unavailableReason).toBe(summary.unavailableReason);
    expect(summary.unavailableReason).toContain("Run agy in your terminal");
    expect(describeInstalledAcpBackend({ ...agent, lastDiscoveryError: undefined }).available).toBe(true);
  });

  it.each([
    { version: "1.5.18", native: true },
    { version: "1.5.17", native: false },
  ])("uses the verified Antigravity launch for session MCP on $version", async ({ version, native }) => {
    const backendId = "acp:antigravity";
    const agent: AcpInstalledAgentRecord = {
      ...buildInstalledAgent(), backendId, version, registryId: "antigravity",
      launchDescriptor: {
        backendId, registryId: "antigravity", distributionKind: "local",
        command: "agy", args: ["acp", "--process-per-session"], env: {},
      },
    };
    const sessions = new Map<string, AcpSessionMetadata>();
    const wire: Array<{ method: string; servers: unknown }> = [];
    const revokes: Array<ReturnType<typeof vi.fn>> = [];
    const args: [string, string] = ["--codex-stdio", "/fixture/socket"];
    const http = { name: "pwragent", type: "http" as const, url: "http://127.0.0.1:9/mcp", headers: [] };
    const createAdapter = () => createTestAcpBackendAdapter({
      acpAgentStore: {
        getInstalledAgent: () => agent, listInstalledAgents: () => [agent], upsertInstalledAgent: vi.fn(),
      },
      acpSessionStore: {
        listSessions: () => [...sessions.values()],
        getSession: (_backend, id) => sessions.get(id),
        upsertSession: (session) => { sessions.set(session.sessionId, session); },
      },
      agentToolMcpServer: {
        registerClient: async () => ({ server: http, bindThread: vi.fn() }),
        registerOwnedClient: async (_context, process) => {
          expect(process.isCurrent()).toBe(true);
          const revoke = vi.fn();
          revokes.push(revoke);
          return {
            server: { name: "pwragent", type: "stdio", command: "/fixture/relay", args,
              env: { PWRAGENT_CODEX_MCP_GRANT: "grant-" + revokes.length } },
            bindThread: vi.fn(), revoke,
          };
        },
        close: async () => {},
      },
      captureStores: [],
      createAcpTransport: () => {
        const transport = new AcpStdioJsonRpcTransport({ launchDescriptor: agent.launchDescriptor! });
        const child = new ChildProcess();
        vi.spyOn(transport, "connect").mockResolvedValue();
        vi.spyOn(transport, "readOwnedMcpProcess").mockReturnValue({ child, isCurrent: () => true });
        vi.spyOn(transport, "request").mockImplementation(async (method, params) => {
          if (method === "session/new" || method === "session/load") wire.push({ method, servers: params?.mcpServers });
          return method === "initialize"
            ? { protocolVersion: 1, agentCapabilities: { loadSession: true, mcp: { http: true } } }
            : method === "session/new" ? { sessionId: "provider-session" } : {};
        });
        return transport;
      },
      emit: vi.fn(), handleServerRequest: vi.fn(),
    });
    for (const step of ["new", "load"]) {
      const adapter = createAdapter();
      try {
        const client = await adapter.getClient(backendId);
        if (step === "new") await client.startSession({ sessionId: "thread", cwd: "/fixture", executionMode: "default" });
        else await client.ensureSession(sessions.get("thread")!);
        expect(revokes).toHaveLength(native ? wire.length : 0);
        if (native) expect(revokes.at(-1)).not.toHaveBeenCalled();
      } finally {
        await adapter.close();
      }
      if (native) expect(revokes.at(-1)).toHaveBeenCalledOnce();
    }
    expect(wire).toEqual(["session/new", "session/load"].map((method, i) => ({
      method, servers: [native ? {
        name: "pwragent", command: "/fixture/relay", args,
        env: [{ name: "PWRAGENT_CODEX_MCP_GRANT", value: "grant-" + (i + 1) }],
      } : http],
    })));
  });

  it("reloads independently created Antigravity threads by their own ACP session IDs", async () => {
    const backendId = "acp:antigravity";
    const agent: AcpInstalledAgentRecord = {
      ...buildInstalledAgent(),
      backendId,
      registryId: "antigravity",
      name: "Antigravity CLI",
      launchDescriptor: {
        backendId,
        registryId: "antigravity",
        distributionKind: "local",
        command: "agy",
        args: ["acp", "--process-per-session"],
        env: {},
      },
    };
    await fc.assert(fc.asyncProperty(
      fc.uniqueArray(fc.uuid(), { minLength: 2, maxLength: 4 }),
      async (providerIds) => {
        const transports: FakeAcpAgentTransport[] = [];
        const sessions = new Map<string, AcpSessionMetadata>();
        const createAdapter = () => createTestAcpBackendAdapter({
          acpAgentStore: {
            getInstalledAgent: () => agent,
            listInstalledAgents: () => [agent],
            upsertInstalledAgent: vi.fn(),
          },
          acpSessionStore: {
            listSessions: () => [...sessions.values()],
            getSession: (_backend, id) => sessions.get(id),
            upsertSession: (session) => { sessions.set(session.sessionId, session); },
          },
          captureStores: [],
          createAcpTransport: () => {
            const transport = new FakeAcpAgentTransport({
              initialize: {
                protocolVersion: 1,
                agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {}, close: {} } },
              },
            });
            transports.push(transport);
            const request = transport.request.bind(transport);
            let nextProviderId = 0;
            vi.spyOn(transport, "request").mockImplementation(async (method, params, timeout) => {
              const providerId = method === "session/new" ? providerIds[nextProviderId++] : undefined;
              const response = await request(method, params, timeout);
              return providerId ? { sessionId: providerId } : response;
            });
            return transport;
          },
          emit: vi.fn(async () => undefined),
          handleServerRequest: vi.fn(async () => ({ decision: "accept" })),
        });
        const writer = createAdapter();
        try {
          const client = await writer.getClient(backendId);
          await Promise.all(providerIds.map((_id, index) => client.startSession({
            sessionId: `thread-${index}`,
            cwd: "/same-workspace",
            executionMode: "default",
          })));
        } finally {
          await writer.close();
        }
        expect(new Set([...sessions.values()].map((session) => session.agentSessionId)))
          .toEqual(new Set(providerIds));
        const reader = createAdapter();
        try {
          const client = await reader.getClient(backendId);
          const coldSessions = [...sessions.values()].reverse();
          await Promise.all(coldSessions.map((session) => client.ensureSession(session)));
          const requests = transports[1]?.requests.slice(1);
          expect(requests?.map(({ method }) => method)).toEqual(coldSessions.map(() => "session/load"));
          expect(requests?.map(({ params }) => params?.sessionId).sort()).toEqual([...providerIds].sort());
        } finally {
          await reader.close();
        }
      },
    ), { numRuns: 12 });
  });

  async function checkDisconnectedOwnerRecovery(withEnvironment: boolean, pipe: "stdin" | "stdout" | "stderr"): Promise<void> {
    const backendId = "acp:gemini";
    const agent: AcpInstalledAgentRecord = {
      ...buildInstalledAgent(),
      launchDescriptor: {
        backendId, registryId: "gemini", distributionKind: "local",
        command: "fixture", args: [], env: {},
      },
    };
    const sessions = new Map<string, AcpSessionMetadata>();
    function createChild() {
      const requests: Array<{ method: string; params: { sessionId?: string } }> = [];
      const child = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
        exitCode: null, signalCode: null as NodeJS.Signals | null,
        requests,
        kill(signal: NodeJS.Signals = "SIGTERM") {
          child.signalCode = signal;
          child.emit("close");
          return true;
        },
      });
      child.stdin.on("data", (line) => {
        const { method, params, id } = JSON.parse(String(line));
        requests.push({ method, params });
        const result = method === "initialize"
          ? { protocolVersion: 1, agentCapabilities: { loadSession: true } }
          : method === "session/new" ? { sessionId: "provider-session" } : {};
        child.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
      });
      return child;
    }
    const children: Array<ReturnType<typeof createChild>> = [];
    const adapter = createTestAcpBackendAdapter({
      acpAgentStore: {
        getInstalledAgent: () => agent,
        listInstalledAgents: () => [agent],
        upsertInstalledAgent: vi.fn(),
      },
      acpSessionStore: {
        listSessions: () => [...sessions.values()],
        getSession: (_backend, id) => sessions.get(id),
        upsertSession: (session) => { sessions.set(session.sessionId, session); },
      },
      acpRolloutStore: null,
      captureStores: [],
      createAcpTransport: (agent) => new AcpStdioJsonRpcTransport({
        launchDescriptor: agent.launchDescriptor!,
        spawn: () => {
          const child = createChild();
          children.push(child);
          return child;
        },
      }),
      emit: async () => {},
      handleServerRequest: async () => ({}),
    });
    try {
      const original = await adapter.getClient(backendId);
      await original.startSession({ sessionId: "thread", cwd: "/fixture", executionMode: "default" });
      if (withEnvironment) await adapter.prepareSessionEnvironment(backendId, "thread", { TEST_ENV: "1" });
      using lease = await adapter.acquireClientForSession(backendId, "thread");
      const owner = lease.client;
      const failed = children.at(-1)!;
      const previousCount = children.length;
      failed[pipe].emit("error", new Error("fixture EPIPE"));
      await expect(adapter.cancelRunningSession(backendId, "thread")).resolves.toBe(false);
      await expect(owner.cancelSession("thread")).rejects.toThrow("fixture EPIPE");
      expect(children).toHaveLength(previousCount);
      const clients = await Promise.all([
        lookupSessionClient(adapter, backendId, "thread"),
        lookupSessionClient(adapter, backendId, "thread"),
      ]);
      const [replacement] = clients;
      expect(replacement).not.toBe(owner);
      expect(clients[1]).toBe(replacement);
      expect(failed.signalCode).toBe("SIGTERM");
      expect(children).toHaveLength(previousCount + 1);
      await replacement.ensureSession(sessions.get("thread")!);
      expect(children.at(-1)!.requests.map(({ method }) => method)).toEqual(["initialize", "session/load"]);
      expect(children.at(-1)!.requests[1].params.sessionId).toBe("provider-session");
    } finally {
      await adapter.close();
    }
  }

  it("replaces the pooled ACP client after an stdin pipe failure", async () => {
    await checkDisconnectedOwnerRecovery(false, "stdin");
  });

  it("initializes a replacement ACP client before loading a lost session", async () => {
    await fc.assert(fc.asyncProperty(
      fc.boolean(),
      fc.constantFrom("stdin", "stdout", "stderr"),
      checkDisconnectedOwnerRecovery,
    ), { numRuns: 12 });
  });

  it("reports consumer deprecation only for Gemini CLI with the explicit account rejection", () => {
    // An installed binary remains selectable for supported accounts. Both
    // consumers of the discovery result must recognize the same rejection.
    fc.assert(fc.property(
      fc.constantFrom("gemini", "kimi", "grok"),
      fc.constantFrom(undefined, "Authentication required", "Gemini request timed out"),
      fc.constantFrom("", "json-rpc error (-32000): "),
      fc.constantFrom("", "\nTo continue using Gemini, please migrate to the Antigravity suite of products."),
      (registryId, unrelatedError, prefix, suffix) => {
        const rejection = prefix
          + "This client is no longer supported for Gemini Code Assist for individuals."
          + suffix;
        for (const lastDiscoveryError of [rejection, unrelatedError]) {
          const record: AcpInstalledAgentRecord = {
            ...buildInstalledAgent(),
            backendId: `acp:${registryId}`,
            registryId,
            lastDiscoveryError,
          };
          const deprecated = registryId === "gemini" && lastDiscoveryError === rejection;
          const summary = describeInstalledAcpBackend(record);
          const settings = installedAcpAgentSettingsEntry(record);
          expect(summary.kind).toBe(record.backendId);
          expect(summary.available).toBe(!deprecated);
          expect(settings.installed).toBe(true);
          expect(settings.unavailableReason).toBe(summary.unavailableReason);
          if (deprecated) {
            expect(settings.lastDiscoveryError).toContain("Antigravity");
            expect(settings.lastDiscoveryError).toContain("Check again in Setup");
          } else {
            expect(settings.lastDiscoveryError).toBe(lastDiscoveryError);
          }
        }
      },
    ));
  });

  it("does not advertise session/load when the agent reports it is unsupported", () => {
    const backend = describeInstalledAcpBackend({
      ...buildInstalledAgent(),
      runtimeCapabilities: {
        schemaVersion: 1,
        status: "discovered",
        agentCapabilities: {
          loadSession: false,
        },
        checkedAt: 1000,
      },
    });

    expect(backend.methods).toEqual([
      "session/new",
      "session/prompt",
      "session/cancel",
    ]);
  });

  it("keeps session/load advertised for agents without explicit load capability data", () => {
    const backend = describeInstalledAcpBackend(buildInstalledAgent());

    expect(backend.methods).toContain("session/load");
  });

  it("advertises session/load for Kimi unless the agent reports it is unsupported", () => {
    const backend = describeInstalledAcpBackend({
      ...buildInstalledAgent(),
      backendId: "acp:kimi" as AcpBackendId,
      registryId: "kimi",
      name: "Kimi Code CLI",
    });

    expect(backend.methods).toContain("session/load");
  });

  it("advertises managed review for Kimi and Grok while Gemini stays unsupported", () => {
    const kimi = describeInstalledAcpBackend({
      ...buildInstalledAgent(),
      backendId: "acp:kimi" as AcpBackendId,
      registryId: "kimi",
      name: "Kimi Code CLI",
    });
    const grok = describeInstalledAcpBackend({
      ...buildInstalledAgent(),
      backendId: "acp:grok" as AcpBackendId,
      registryId: "grok",
      name: "Grok",
    });
    const gemini = describeInstalledAcpBackend(buildInstalledAgent());

    expect(kimi.capabilities.startReview).toBe(true);
    expect(grok.capabilities.startReview).toBe(true);
    expect(gemini.capabilities.startReview).toBe(false);
  });

  it("advertises Antigravity managed reviews for fresh and previously discovered installs", () => {
    // Discovery metadata must not gate a built-in capability after an upgrade.
    fc.assert(fc.property(fc.option(fc.boolean(), { nil: undefined }), (managedReview) => {
      const antigravity = describeInstalledAcpBackend({
        ...buildInstalledAgent(),
        backendId: "acp:antigravity",
        registryId: "antigravity",
        name: "Antigravity",
        ...(managedReview === undefined ? {} : {
          capabilities: {
            conversationRewind: false,
            liveWorkspaceHandoff: false,
            managedReview,
            steerTurn: false,
          },
        }),
      });

      expect(antigravity.capabilities).toMatchObject({ startReview: true, reviewRunner: true });
    }));
  });

  it.each([undefined, "1.4.9"])("does not advertise ACP steering for Antigravity %s", (version) => {
    const antigravity = describeInstalledAcpBackend({
      ...buildInstalledAgent(),
      backendId: "acp:antigravity",
      registryId: "antigravity",
      name: "Antigravity",
      version,
      capabilities: {
        conversationRewind: false,
        liveWorkspaceHandoff: false,
        managedReview: true,
        steerTurn: true,
      },
    });

    expect(antigravity.capabilities.steerTurn).toBe(false);
  });

  it.each([undefined, "1.0.92"])("advertises ACP steering and 3-way permission modes for official Grok %s", (version) => {
    const grok = describeInstalledAcpBackend({
      ...buildInstalledAgent(),
      backendId: "acp:grok" as AcpBackendId,
      registryId: "grok",
      name: "Grok",
      version,
      capabilities: {
        liveWorkspaceHandoff: false,
        managedReview: true,
        steerTurn: false,
      } as AcpInstalledAgentRecord["capabilities"],
    });
    const gemini = describeInstalledAcpBackend(buildInstalledAgent());

    expect(grok.capabilities.steerTurn).toBe(true);
    expect(grok.executionModes.map((mode) => mode.mode)).toEqual([
      "default",
      "auto",
      "full-access",
    ]);
    expect(gemini.capabilities.steerTurn).toBe(false);
  });

  it("advertises conversation-only rewind for Grok, including older records", () => {
    const grok = describeInstalledAcpBackend({
      ...buildInstalledAgent(),
      backendId: "acp:grok" as AcpBackendId,
      registryId: "grok",
      name: "Grok",
      capabilities: {
        liveWorkspaceHandoff: false,
        managedReview: true,
        steerTurn: false,
      } as AcpInstalledAgentRecord["capabilities"],
    });
    const gemini = describeInstalledAcpBackend(buildInstalledAgent());

    expect(grok.capabilities.threadRewind).toEqual({ files: false, undo: false });
    expect(gemini.capabilities.threadRewind).toBeUndefined();
  });

  it("round-trips and is idempotent across all Grok permission modes and arg shapes", () => {
    const modes = ["default", "auto", "full-access"] as const;
    const baseArgShapes: readonly (readonly string[])[] = [
      ["agent", "stdio"],
      ["--permission-mode", "default", "agent", "stdio"],
      ["--permission-mode", "auto", "agent", "stdio"],
      ["--permission-mode=auto", "agent", "stdio"],
      ["agent", "--always-approve", "stdio"],
      ["--model", "grok-4", "agent", "stdio"],
    ];
    for (const args of baseArgShapes) {
      const base: AcpInstalledAgentRecord = {
        ...buildInstalledAgent(),
        backendId: "acp:grok",
        registryId: "grok",
        name: "Grok",
        launchDescriptor: {
          backendId: "acp:grok",
          registryId: "grok",
          distributionKind: "local",
          command: "/fixture/grok",
          args: [...args],
          env: {},
        },
      };
      for (const mode1 of modes) {
        const first = withGrokAccess(base, mode1);
        expect(grokExecutionModeFromArgs(first.launchDescriptor?.args ?? [])).toBe(mode1);
        const repeated = withGrokAccess(first, mode1);
        expect(repeated.launchDescriptor?.args).toEqual(first.launchDescriptor?.args);
        for (const mode2 of modes) {
          const transitioned = withGrokAccess(first, mode2);
          expect(grokExecutionModeFromArgs(transitioned.launchDescriptor?.args ?? [])).toBe(mode2);
        }
      }
    }
  });

  it("advertises Grok 4.5 reasoning efforts in launchpad options", () => {
    const backend = describeInstalledAcpBackend({
      ...buildInstalledAgent(),
      backendId: "acp:grok" as AcpBackendId,
      registryId: "grok",
      name: "Grok",
      version: "1.0.70",
      runtimeCapabilities: {
        schemaVersion: 1,
        status: "discovered",
        checkedAt: 1000,
        models: {
          currentModelId: "grok-4.5",
          availableModels: [
            {
              id: "grok-4.5",
              label: "Grok 4.5",
            },
          ],
        },
      },
    });

    expect(backend.launchpadOptions).toEqual({
      models: [
        {
          id: "grok-4.5",
          label: "Grok 4.5",
          current: true,
          defaultReasoningEffort: "high",
          reasoningEfforts: ["low", "medium", "high"],
          supportsReasoning: true,
        },
      ],
    });
  });

  it("advertises discovered Kimi 3 thinking levels in launchpad options", () => {
    const backend = describeInstalledAcpBackend({
      ...buildInstalledAgent(),
      backendId: "acp:kimi" as AcpBackendId,
      registryId: "kimi",
      name: "Kimi Code CLI",
      runtimeCapabilities: {
        schemaVersion: 1,
        status: "discovered",
        checkedAt: 1000,
        models: {
          currentModelId: "kimi-code/kimi-for-coding",
          availableModels: [
            {
              id: "kimi-code/kimi-for-coding",
              label: "K2.7 Coding",
              supportsReasoning: false,
            },
            {
              id: "kimi-code/k3",
              label: "K3",
              defaultReasoningEffort: "high",
              reasoningEfforts: ["low", "high", "max"],
              supportsReasoning: true,
            },
          ],
        },
      },
    });

    expect(backend.launchpadOptions).toEqual({
      models: [
        {
          id: "kimi-code/kimi-for-coding",
          label: "K2.7 Coding",
          current: true,
          defaultReasoningEffort: undefined,
          reasoningEfforts: undefined,
          supportsReasoning: false,
        },
        {
          id: "kimi-code/k3",
          label: "K3",
          current: false,
          defaultReasoningEffort: "high",
          reasoningEfforts: ["low", "high", "max"],
          supportsReasoning: true,
        },
      ],
    });
  });

  it("projects Kimi model reasoning into its thought-level config option", () => {
    expect(
      withAcpModelRuntimeSelection({
        runtime: {
          configValues: {
            model: "kimi-code/kimi-for-coding",
            thinking: "on",
          },
          updatedAt: 500,
        },
        runtimeCapabilities: {
          schemaVersion: 1,
          status: "discovered",
          checkedAt: 1000,
          configOptions: [
            {
              id: "model",
              label: "Model",
              category: "model",
              type: "select",
              currentValue: "kimi-code/kimi-for-coding",
              values: [
                {
                  value: "kimi-code/kimi-for-coding",
                  label: "K2.7 Coding",
                },
                { value: "kimi-code/k3", label: "K3" },
              ],
            },
            {
              id: "thinking",
              label: "Thinking",
              category: "thought_level",
              type: "select",
              currentValue: "on",
              values: [
                { value: "low", label: "Low" },
                { value: "high", label: "High" },
                { value: "max", label: "Max" },
              ],
            },
          ],
          models: {
            currentModelId: "kimi-code/kimi-for-coding",
            availableModels: [
              {
                id: "kimi-code/k3",
                reasoningEfforts: ["low", "high", "max"],
                supportsReasoning: true,
              },
            ],
          },
        },
        model: "kimi-code/k3",
        reasoningEffort: "max",
        now: 1000,
      }),
    ).toEqual({
      configValues: {
        model: "kimi-code/k3",
        thinking: "max",
      },
      reasoningEffort: "max",
      updatedAt: 1000,
    });
  });

  it("drops a currentModelId the config-option selection leaves behind", () => {
    // Kimi selects through the config option, so `currentModelId` keeps naming
    // whichever model the session held before. Readers answer with it ahead of
    // the config value, and replaying this runtime would re-select that model
    // with the level chosen for this one.
    const selection = withAcpModelRuntimeSelection({
      runtime: {
        configValues: {
          model: "kimi-code/kimi-for-coding-highspeed",
          thinking: "on",
        },
        currentModelId: "kimi-code/kimi-for-coding-highspeed",
        reasoningEffort: "on",
        updatedAt: 500,
      },
      runtimeCapabilities: {
        schemaVersion: 1,
        status: "discovered",
        checkedAt: 1000,
        configOptions: [
          {
            id: "model",
            label: "Model",
            category: "model",
            type: "select",
            currentValue: "kimi-code/kimi-for-coding-highspeed",
            values: [
              {
                value: "kimi-code/kimi-for-coding-highspeed",
                label: "K2.7 Coding Highspeed",
              },
              { value: "kimi-code/k3", label: "K3" },
            ],
          },
          {
            id: "thinking",
            label: "Thinking",
            category: "thought_level",
            type: "select",
            currentValue: "on",
            values: [
              { value: "low", label: "Low" },
              { value: "high", label: "High" },
              { value: "max", label: "Max" },
            ],
          },
        ],
      },
      model: "kimi-code/k3",
      reasoningEffort: "low",
      now: 1000,
    });

    expect(selection?.currentModelId).toBeUndefined();
    expect(selection).toEqual({
      configValues: {
        model: "kimi-code/k3",
        thinking: "low",
      },
      reasoningEffort: "low",
      updatedAt: 1000,
    });
  });

  it("keeps a currentModelId that already names the selected model", () => {
    // An unadvertised model is not ours to claim through the models API, but
    // the runtime already holds this one, so dropping it would lose a true
    // selection rather than a stale one.
    expect(
      withAcpModelRuntimeSelection({
        runtime: {
          currentModelId: "grok-4.5",
          updatedAt: 500,
        },
        runtimeCapabilities: {
          schemaVersion: 1,
          status: "discovered",
          checkedAt: 1000,
          models: {
            currentModelId: "grok-4.5",
            availableModels: [],
          },
        },
        model: "grok-4.5",
        reasoningEffort: "high",
        now: 1000,
      }),
    ).toEqual({
      currentModelId: "grok-4.5",
      reasoningEffort: "high",
      updatedAt: 1000,
    });
  });

  it("suppresses hardcoded execution modes for Kimi once it advertises runtime modes (#658)", () => {
    // Kimi exposes its own Default/Plan/Auto/Yolo runtime modes. Surfacing the
    // hardcoded Default/Full Access modes too produced a second, overlapping
    // dropdown — and the legacy /yolo path they drove is rejected by current
    // kimi. The runtime modes must be the single source.
    const backend = describeInstalledAcpBackend({
      ...buildInstalledAgent(),
      backendId: "acp:kimi" as AcpBackendId,
      registryId: "kimi",
      name: "Kimi Code CLI",
      runtimeCapabilities: {
        schemaVersion: 1,
        status: "discovered",
        checkedAt: 1000,
        configOptions: [
          {
            id: "approval-mode",
            label: "Permission mode",
            type: "select",
            category: "mode",
            currentValue: "default",
            values: [
              { value: "default", label: "Default" },
              { value: "yolo", label: "Yolo" },
            ],
          },
        ],
      },
    });

    expect(backend.executionModes).toEqual([]);
  });

  it("suppresses hardcoded execution modes when Kimi advertises modes via SessionModeState (#658)", () => {
    // Kimi's real shape: modes arrive as an ACP SessionModeState
    // (runtimeCapabilities.modes.availableModes), NOT as a configOptions entry.
    // The suppression must cover this form too, or the duplicate dropdown
    // survives on actual kimi.
    const backend = describeInstalledAcpBackend({
      ...buildInstalledAgent(),
      backendId: "acp:kimi" as AcpBackendId,
      registryId: "kimi",
      name: "Kimi Code CLI",
      runtimeCapabilities: {
        schemaVersion: 1,
        status: "discovered",
        checkedAt: 1000,
        modes: {
          currentModeId: "default",
          availableModes: [
            { id: "default", label: "Default" },
            { id: "yolo", label: "Yolo" },
          ],
        },
      },
    });

    expect(backend.executionModes).toEqual([]);
  });

  it("keeps Grok permission controls when only a planning config selector is advertised", () => {
    const backend = describeInstalledAcpBackend({
      ...buildInstalledAgent(),
      backendId: "acp:grok",
      registryId: "grok",
      name: "Grok",
      runtimeCapabilities: {
        schemaVersion: 1,
        status: "discovered",
        configOptions: [{
          id: "planning_mode",
          category: "mode",
          label: "Planning",
          type: "select",
          currentValue: "default",
          values: [{ value: "default", label: "Default" }, { value: "plan", label: "Plan" }],
        }],
      },
    });
    expect(backend.executionModes.map((mode) => mode.mode)).toEqual(["default", "auto", "full-access"]);
  });

  it("keeps execution modes when only a single runtime mode is advertised", () => {
    // Mainline kimi advertises ONLY "default" (a single mode = no real
    // selector), so there's no runtime dropdown to defer to.
    const backend = describeInstalledAcpBackend({
      ...buildInstalledAgent(),
      backendId: "acp:kimi" as AcpBackendId,
      registryId: "kimi",
      name: "Kimi Code CLI",
      runtimeCapabilities: {
        schemaVersion: 1,
        status: "discovered",
        checkedAt: 1000,
        modes: {
          currentModeId: "default",
          availableModes: [{ id: "default", label: "Default" }],
        },
      },
    });

    expect(backend.executionModes.map((mode) => mode.mode)).toEqual([
      "default",
      "full-access",
    ]);
  });

  it.each([
    { registryId: "kimi", name: "Kimi Code CLI", expected: ["default", "full-access"] },
    { registryId: "grok", name: "Grok CLI", expected: ["default", "auto", "full-access"] },
  ])("falls back to hardcoded execution modes for $name with no runtime mode selector", ({
    registryId,
    name,
    expected,
  }) => {
    const backend = describeInstalledAcpBackend({
      ...buildInstalledAgent(),
      backendId: `acp:${registryId}` as AcpBackendId,
      registryId,
      name,
    });

    expect(backend.executionModes.map((mode) => mode.mode)).toEqual(expected);
  });
});

describe("acpSessionToThreadSummary", () => {
  const session: AcpSessionMetadata = {
    backendId: "acp:kimi",
    sessionId: "kimi-1",
    title: "Untitled thread",
    createdAt: 1,
    updatedAt: 1,
    executionMode: "default",
    status: "idle",
  };

  it("reports the working directory as the thread's projectKey", () => {
    // A peer files the thread under the linked directory projectKey names,
    // so a directory `@`-referenced later cannot move it.
    const cwd = "/Users/peer/github/PwrAgnt";
    expect(acpSessionToThreadSummary({ ...session, cwd })).toMatchObject({
      projectKey: cwd,
      linkedDirectories: [{ path: cwd }],
    });
    expect(acpSessionToThreadSummary(session)).not.toHaveProperty("projectKey");
  });
});

describe("isAcpSessionMissingForProjectError", () => {
  it("treats provider Unknown sessionId errors as rebindable missing sessions", () => {
    expect(
      isAcpSessionMissingForProjectError(
        new Error(
          'json-rpc error (-32602): Invalid params: Unknown sessionId: stable-thread-id: {"sessionId":"stable-thread-id"}',
        ),
      ),
    ).toBe(true);
  });
});

describe("AcpBackendAdapter", () => {
  it("requires Outpost OpenCode launch config for the requested execution mode", async () => {
    const childProcess = ChildProcess.prototype as unknown as { spawn(options: unknown): unknown };
    using spawn = vi.spyOn(childProcess, "spawn").mockImplementation(() => {
      throw new Error("fixture stops before launching the CLI");
    });
    const command = path.resolve("fixture-opencode");
    const resolveOpenCodeRuntimeConfig = vi.fn(async () => undefined);
    const adapter = createTestAcpBackendAdapter({
      runtimePolicy: createOutpostRuntimePolicy({
        PWRAGENT_OUTPOST_OPENCODE: "on",
        PWRAGENT_OPENCODE_COMMAND: command,
        PWRAGENT_OUTPOST_EXECUTION_MODES: "default,auto",
      }),
      acpSessionStore: { getSession: () => undefined, listSessions: () => [], upsertSession: vi.fn() },
      captureStores: [],
      emit: async () => {},
      handleServerRequest: async () => ({}),
      resolveBaseEnv: () => ({ OPENCODE_CONFIG: path.resolve("fixture-unmanaged-opencode.json") }),
      resolveOpenCodeRuntimeConfig,
    });
    vi.spyOn(adapter, "resolveInstalledAgent").mockResolvedValue({
      ...buildInstalledAgent(),
      backendId: "acp:opencode",
      registryId: "opencode",
      launchDescriptor: {
        backendId: "acp:opencode", registryId: "opencode", distributionKind: "local", command, args: ["acp"], env: {},
      },
    });
    try {
      await expect(adapter.getClient("acp:opencode", "auto"))
        .rejects.toThrow("Outpost OpenCode requires a staged runtime policy configuration.");
      expect(resolveOpenCodeRuntimeConfig).toHaveBeenCalledExactlyOnceWith({ executionMode: "auto" });
      expect(spawn).not.toHaveBeenCalled();
    } finally {
      await adapter.close();
    }
  });

  it.skipIf(process.platform === "win32")("applies OpenCode startup configuration through the default ACP transport", async () => {
    const childProcess = ChildProcess.prototype as unknown as { spawn(options: unknown): unknown };
    using spawn = vi.spyOn(childProcess, "spawn").mockImplementation(() => {
      throw new Error("fixture stops before launching the CLI");
    });
    const ensureBridgeStarted = vi.fn(async () => {});
    const resolveOpenCodeSkillRoots = vi.fn(async () => ["/fixture/pwragent/skills"]);
    const resolveProviderEnvOverlay = vi.fn(async () => ({ problems: [] }));
    const resolveOpenCodeRuntimeConfig = vi.fn(() => buildOpenCodeProviderConfig({
      providers: [{ id: "fixture", name: "Fixture", baseUrl: "http://127.0.0.1:8080/v1", models: ["text"] }],
      providerKeys: {},
    }));
    const adapter = createTestAcpBackendAdapter({
      acpSessionStore: { getSession: () => undefined, listSessions: () => [], upsertSession: vi.fn() },
      captureStores: [],
      emit: async () => {},
      handleServerRequest: async () => ({}),
      resolveBaseEnv: () => ({}),
      resolveProviderEnvOverlay,
      resolveOpenCodeRuntimeConfig,
      opencodeTokenMiserHook: { bridgeDescriptorPath: "/fixture/token-miser-bridge.json", ensureBridgeStarted },
      resolveOpenCodeSkillRoots,
    });
    vi.spyOn(adapter, "resolveInstalledAgent").mockResolvedValue({
      ...buildInstalledAgent(),
      backendId: "acp:opencode",
      registryId: "opencode",
      launchDescriptor: {
        backendId: "acp:opencode", registryId: "opencode", distributionKind: "local", command: "fixture", args: ["acp"], env: {},
      },
    });
    try {
      await expect(adapter.getClient("acp:opencode")).rejects.toThrow("fixture stops before launching the CLI");
      expect(ensureBridgeStarted).toHaveBeenCalledOnce();
      expect(resolveOpenCodeSkillRoots).toHaveBeenCalledOnce();
      expect(resolveProviderEnvOverlay).toHaveBeenCalledExactlyOnceWith("acp:opencode");
      expect(spawn).toHaveBeenCalledOnce();
      await expect(adapter.resolveImageInput("acp:opencode", "thread", "fixture/text", { useRecordedConfig: true }))
        .resolves.toBe("unviewable");
      expect(resolveOpenCodeRuntimeConfig).toHaveBeenCalledOnce();
    } finally {
      await adapter.close();
    }
  });

  it.each([
    ["93.7.1-rc.2+fixture", "93.7.1-rc.2+fixture"],
    ["", "0.0.0"],
  ])("reports the owner version %j on ACP negotiation and fallback", async (hostVersion, version) => {
    using _packaged = vi.spyOn(getOwnerHostServices().application, "isPackaged", "get").mockReturnValue(Boolean(hostVersion));
    const host = vi.spyOn(getOwnerHostServices().application, "getVersion").mockReturnValue(hostVersion);
    const transport = new class extends FakeAcpAgentTransport {
      override async request(method: string, params?: Record<string, unknown>): Promise<unknown> {
        const result = await super.request(method, params);
        if (method === "initialize" && params?.protocolVersion === 2) throw new Error("Unsupported protocol version 2");
        return result;
      }
    }();
    const adapter = createTestAcpBackendAdapter({
      acpSessionStore: { getSession: () => undefined, listSessions: () => [], upsertSession: vi.fn() },
      captureStores: [], createAcpTransport: () => transport,
      emit: async () => {}, handleServerRequest: async () => ({}),
    });
    vi.spyOn(adapter, "resolveInstalledAgent").mockResolvedValue({
      ...buildInstalledAgent(),
      launchDescriptor: { backendId: "acp:gemini", registryId: "gemini", distributionKind: "local", command: "fixture", args: [], env: {} },
    });
    try {
      await adapter.getClient("acp:gemini");
      const info = { name: "pwragent", title: "PwrAgent", version };
      expect(transport.requests.filter(({ method }) => method === "initialize").map(({ params }) => params)).toMatchObject([
        { protocolVersion: 2, clientInfo: info, info },
        { protocolVersion: 1, clientInfo: info },
      ]);
    } finally {
      host.mockRestore();
      await adapter.close();
    }
  });

  it("recovers managed fallback for old records with automatic selection provenance", async () => {
    await fc.assert(fc.asyncProperty(
      fc.constantFrom("override", "path", "fallback", undefined),
      fc.boolean(),
      fc.option(fc.boolean(), { nil: undefined }),
      async (source, managed, fallback) => {
        const command = "/fixture/pruned-agy";
        const agent: AcpInstalledAgentRecord = {
          ...buildInstalledAgent(),
          backendId: "acp:antigravity",
          registryId: "antigravity",
          activeCommand: command,
          instances: source ? [{ command, source }] : [],
          launchDescriptor: {
            backendId: "acp:antigravity", registryId: "antigravity", distributionKind: "local",
            command, args: ["acp"], env: managed ? { AGY_CLI_DISABLE_AUTO_UPDATE: "true" } : {},
            managedAntigravityFallback: fallback,
          },
        };
        const discoverLocalAcpAgents = vi.fn(async () => []);
        const adapter = createTestAcpBackendAdapter({
          acpAgentStore: { getInstalledAgent: () => agent, listInstalledAgents: () => [agent], upsertInstalledAgent: vi.fn() },
          acpSessionStore: null,
          acpRolloutStore: null,
          captureStores: [],
          discoverLocalAcpAgents,
          emit: async () => {},
          handleServerRequest: async () => ({}),
        });
        try {
          const launch = (await adapter.resolveInstalledAgent("acp:antigravity")).launchDescriptor;
          const automatic = source === "path" || source === "fallback";
          expect(launch?.managedAntigravityFallback).toBe(fallback ?? (managed && automatic ? true : undefined));
          expect(discoverLocalAcpAgents).not.toHaveBeenCalled();
        } finally {
          await adapter.close();
        }
      },
    ), {
      examples: [["path", true, undefined], ["override", true, undefined]],
      numRuns: 20,
    });
  });

  function antigravityErrorFixture(version: string, boundary: "newline" | "message" | "chunk" = "newline") {
    const backend = "acp:antigravity" as const;
    const agent = buildAntigravityQuotaAgent("/fixture/agy");
    const root = mkdtempSync(path.join(os.tmpdir(), "agy-error-"));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const sessions = new Map<string, AcpSessionMetadata>();
    const prompt = "Inspect the changes";
    const partial = boundary === "newline" ? "I checked the first file.\n" : "I checked the first file.";
    const warning = "⚠ INVALID_ARGUMENT (code 400): Request contains an invalid argument.";
    const terminals: AgentEvent["notification"][] = [];
    const terminal = Promise.withResolvers<void>();
    const createTransport = () => {
      const transport = new FakeAcpAgentTransport({
        initialize: {
          protocolVersion: 1,
          agentInfo: { name: "antigravity", version },
          agentCapabilities: { loadSession: true },
        },
      });
      const request = transport.request.bind(transport);
      transport.request = async (method, params, timeout) => {
        if (method !== "session/prompt" && method !== "session/load") return request(method, params, timeout);
        if (method === "session/load") {
          transport.emitSessionUpdate("session-1", {
            sessionUpdate: "user_message_chunk", content: { type: "text", text: prompt },
          });
        }
        for (const [index, text] of [partial, warning.slice(0, 10), warning.slice(10)].entries()) {
          transport.emitSessionUpdate("session-1", {
            messageId: boundary === "message" && index > 0 ? "diagnostic" : "reply",
            sessionUpdate: "agent_message_chunk", content: { type: "text", text },
          });
        }
        if (boundary === "message") {
          transport.emitSessionUpdate("session-1", {
            sessionUpdate: "agent_message_chunk", messageId: "trailing", content: { type: "text", text: "\n" },
          });
        }
        return method === "session/prompt" ? { stopReason: "end_turn" } : {};
      };
      return transport;
    };
    const makeAdapter = () => createTestAcpBackendAdapter({
      captureStores: [],
      acpAgentStore: {
        getInstalledAgent: () => agent, listInstalledAgents: () => [agent], upsertInstalledAgent: vi.fn(),
      },
      acpSessionStore: {
        getSession: (_backend, id) => sessions.get(id), listSessions: () => [...sessions.values()],
        upsertSession: row => { sessions.set(row.sessionId, row); },
      },
      acpRolloutStore: new AcpRolloutStore(root),
      createAcpTransport: createTransport,
      emit: async event => {
        if (event.notification.method === "turn/failed" || event.notification.method === "turn/completed") {
          terminals.push(event.notification);
          terminal.resolve();
        }
      },
      handleServerRequest: async () => ({}),
    });
    return { backend, root, prompt, partial, warning, makeAdapter, sessions, terminals, settled: terminal.promise };
  }

  it.each([
    ["control", "newline"], ["control", "message"], ["control", "chunk"],
    ["ephemeral", "newline"], ["ephemeral", "message"], ["ephemeral", "chunk"],
  ] as const)("classifies Antigravity %s errors at a %s boundary", async (kind, boundary) => {
    const { backend, root, prompt, partial, warning, makeAdapter } = antigravityErrorFixture("1.5.20", boundary);
    const adapter = makeAdapter();
    try {
      const run = async () => {
        if (kind === "ephemeral") {
          return adapter.runEphemeralPrompt(backend, {
            cwd: root, prompt, timeoutMs: 5_000, maxOutputChars: 1_000,
          });
        }
        const client = await adapter.getClient(backend);
        const { sessionId } = await client.startSession({ cwd: root, executionMode: "default" });
        return client.sendControlPrompt!({ sessionId, prompt });
      };
      if (boundary === "chunk") {
        await expect(run()).resolves.toMatchObject({ text: partial + warning });
      } else {
        await expect(run()).rejects.toThrow(warning);
      }
    } finally {
      await adapter.close();
    }
  });

  // Cover both full local rollouts and the lifecycle overlay on native session/load.
  it.each(["1.5.18", "1.5.20"])("fails an Antigravity inline API error live and after reload (%s)", async (version) => {
    const { backend, root, prompt, partial, warning, makeAdapter, sessions, terminals, settled } =
      antigravityErrorFixture(version);
    const adapter = makeAdapter();
    const turnId = "failed-turn";
    const expected = [
      { text: prompt, turn: { id: turnId, status: "failed" } },
      { text: partial + warning, turn: { id: turnId, status: "failed" } },
    ];
    try {
      const client = await adapter.getClient(backend);
      const { sessionId } = await client.startSession({ cwd: root, executionMode: "default" });
      await client.startPrompt({ sessionId, prompt, turnId });
      await settled;
      expect(terminals).toMatchObject([{
        method: "turn/failed",
        params: { turnId, turn: { status: "failed", error: { message: warning } } },
      }]);
      expect(client.readReplay(sessionId).entries.filter(entry => entry.type === "message")).toMatchObject(expected);
      expect(sessions.get(sessionId)?.lastError).toBe("Antigravity reported an API error.");
    } finally {
      await adapter.close();
    }
    const cold = makeAdapter();
    try {
      const client = await cold.getClient(backend);
      const replay = await client.loadSession(sessions.get("session-1")!);
      expect(replay.entries.filter(entry => entry.type === "message")).toMatchObject(expected);
      expect(replay.entries).toContainEqual(expect.objectContaining({ summary: "Turn failed", status: "failed" }));
    } finally {
      await cold.close();
    }
  });

  it("skips process launch when helper admission changes during installed-agent lookup", async () => {
    const agent = buildAntigravityQuotaAgent("/fixture/agent");
    const lookup = Promise.withResolvers<AcpInstalledAgentRecord>();
    const createAcpTransport = vi.fn(() => new FakeAcpAgentTransport());
    const adapter = createTestAcpBackendAdapter({
      captureStores: [], createAcpTransport, emit: async () => {}, handleServerRequest: async () => ({}),
    });
    vi.spyOn(adapter, "resolveInstalledAgent").mockReturnValue(lookup.promise);
    let enabled = true;
    try {
      const run = adapter.runEphemeralPrompt(agent.backendId, {
        cwd: "/fixture", prompt: "fixture", timeoutMs: 5000, maxOutputChars: 100, allowPrompt: () => enabled,
      });
      enabled = false;
      lookup.resolve(agent);
      await expect(run).rejects.toThrow("disabled");
      expect(createAcpTransport).not.toHaveBeenCalled();
    } finally { await adapter.close(); }
  });

  it("remembers failed ephemeral disposal after the prompt has already settled", async () => {
    const agent = { ...buildInstalledAgent(), launchDescriptor: {
      backendId: "acp:gemini" as const, registryId: "gemini", distributionKind: "local" as const,
      command: "/fixture/gemini", args: [], env: {},
    } };
    const transport = new FakeAcpAgentTransport({ "session/prompt": { stopReason: "end_turn" } });
    vi.spyOn(transport, "close").mockRejectedValue(new Error("fixture ephemeral child still running"));
    const adapter = createTestAcpBackendAdapter({
      captureStores: [], createAcpTransport: () => transport,
      emit: async () => {}, handleServerRequest: async () => ({}),
    });
    vi.spyOn(adapter, "resolveInstalledAgent").mockResolvedValue(agent);
    await expect(adapter.runEphemeralPrompt("acp:gemini", {
      cwd: "/fixture", prompt: "fixture", timeoutMs: 5_000, maxOutputChars: 100,
    })).rejects.toThrow("fixture ephemeral child still running");
    await expect(adapter.close()).rejects.toThrow("ACP backend close failed");
    expect(transport.close).toHaveBeenCalledOnce();
  });

  it.each([false, true] as const)("propagates every incomplete pooled shutdown instead of reporting a successful drain [%#]", async (fails) => {
    vi.useFakeTimers();
    try {
      const agent = buildInstalledAgent();
      const dispose = vi.fn(() => fails
        ? Promise.reject(new Error("fixture dispose failed"))
        : new Promise<void>(() => undefined));
      const adapter = createTestAcpBackendAdapter({
        acpAgentStore: { getInstalledAgent: () => agent, listInstalledAgents: () => [agent], upsertInstalledAgent: vi.fn() },
        captureStores: [], closeTimeoutMs: 25,
        createAcpClient: () => ({ initialize: async () => {}, dispose }) as never,
        emit: async () => {}, handleServerRequest: async () => ({}),
      });
      await adapter.getClient("acp:gemini");
      const result = adapter.close().then(() => "success", () => "incomplete");
      await vi.advanceTimersByTimeAsync(25);
      expect(await result).toBe("incomplete");
      expect(dispose).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); }
  });

  it.each(["lookup", "prompt", "dispose"] as const)("drains admitted ephemeral runs across lookup, prompt and disposal shutdown interleavings [%#]", async (phase) => {
    const agent = { ...buildInstalledAgent(), launchDescriptor: {
      backendId: "acp:gemini" as const, registryId: "gemini", distributionKind: "local" as const,
      command: "/fixture/gemini", args: [], env: {},
    } };
    const lookup = Promise.withResolvers<AcpInstalledAgentRecord>();
    const prompt = Promise.withResolvers<unknown>();
    const promptEntered = Promise.withResolvers<void>();
    const disposal = Promise.withResolvers<void>();
    const disposalEntered = Promise.withResolvers<void>();
    const transport = new FakeAcpAgentTransport();
    const rawRequest = transport.request.bind(transport);
    vi.spyOn(transport, "request").mockImplementation(async (method, ...args) => {
      if (method === "session/prompt") { promptEntered.resolve(); return await prompt.promise; }
      return await rawRequest(method, ...args);
    });
    vi.spyOn(transport, "close").mockImplementation(async () => {
      disposalEntered.resolve();
      prompt.reject(new Error("fixture transport stopped"));
      await disposal.promise;
    });
    const createAcpTransport = vi.fn(() => transport);
    const adapter = createTestAcpBackendAdapter({
      captureStores: [], createAcpTransport, emit: async () => {}, handleServerRequest: async () => ({}),
    });
    vi.spyOn(adapter, "resolveInstalledAgent").mockImplementation(() => lookup.promise);
    const run = adapter.runEphemeralPrompt("acp:gemini", {
      cwd: "/fixture", prompt: "fixture", timeoutMs: 5_000, maxOutputChars: 100,
    }).catch(error => error);
    if (phase !== "lookup") {
      lookup.resolve(agent);
      await promptEntered.promise;
    }
    if (phase === "dispose") {
      prompt.resolve({ stopReason: "end_turn" });
      await disposalEntered.promise;
    }
    let closed = false;
    const closing = adapter.close().then(() => { closed = true; });
    await Promise.resolve();
    await Promise.resolve();
    expect(closed).toBe(false);
    if (phase === "lookup") lookup.resolve(agent);
    disposal.resolve();
    await run;
    await closing;
    expect(createAcpTransport).toHaveBeenCalledTimes(phase === "lookup" ? 0 : 1);
    expect(transport.close).toHaveBeenCalledTimes(phase === "lookup" ? 0 : 1);
  });

  it("checks profile owner admission before pooled and ephemeral ACP provider startup", async () => {
    const agent = { ...buildInstalledAgent(), launchDescriptor: {
      backendId: "acp:gemini" as const, registryId: "gemini", distributionKind: "local" as const,
      command: "/fixture/gemini", args: [], env: {},
    } };
    const createAcpClient = vi.fn();
    const createAcpTransport = vi.fn();
    const adapter = createTestAcpBackendAdapter({
      acpAgentStore: { getInstalledAgent: () => agent, listInstalledAgents: () => [agent], upsertInstalledAgent: vi.fn() },
      captureStores: [], createAcpClient, createAcpTransport,
      assertOwnerAdmission: () => { throw new Error("fixture profile owner"); },
      emit: vi.fn(async () => undefined), handleServerRequest: vi.fn(async () => ({})),
    });
    try {
      await expect(adapter.getClient("acp:gemini")).rejects.toThrow("fixture profile owner");
      await expect(adapter.runEphemeralPrompt("acp:gemini", { cwd: "/fixture", prompt: "fixture" } as never)).rejects.toThrow("fixture profile owner");
      expect(createAcpClient).not.toHaveBeenCalled();
      expect(createAcpTransport).not.toHaveBeenCalled();
    } finally { await adapter.close(); }
  });

  it("excludes retired Claude ACP records from discovery and backend selection", async () => {
    const legacyAgent: AcpInstalledAgentRecord = {
      ...buildInstalledAgent(),
      backendId: "acp:claude-acp", registryId: "claude-acp", name: "Claude Agent",
    };
    const supportedAgent = buildInstalledAgent();
    const upsertInstalledAgent = vi.fn();
    const createAcpTransport = vi.fn();
    const adapter = createTestAcpBackendAdapter({
      acpAgentStore: {
        getInstalledAgent: (backend) => backend === legacyAgent.backendId ? legacyAgent : supportedAgent,
        listInstalledAgents: () => [legacyAgent, supportedAgent],
        upsertInstalledAgent,
      },
      captureStores: [],
      discoverLocalAcpAgents: async () => [legacyAgent, supportedAgent],
      createAcpTransport,
      emit: vi.fn(async () => undefined),
      handleServerRequest: vi.fn(async () => ({ decision: "accept" })),
    });
    try {
      await expect(adapter.listAvailableAgents()).resolves.toEqual([supportedAgent]);
      await adapter.discoverAvailableAgents(issueProviderDiscoveryPermit("settings-user-action"));
      expect((await adapter.describeInstalledBackends()).map((backend) => backend.kind)).toEqual(["acp:gemini"]);
      expect(upsertInstalledAgent).not.toHaveBeenCalledWith(legacyAgent);
      await expect(adapter.getClient("acp:claude-acp")).rejects.toThrow("ACP backend is not installed");
      expect(createAcpTransport).not.toHaveBeenCalled();
    } finally {
      await adapter.close();
    }
  });

  it("steers official Grok via _x.ai/interject and transfers sessions across permission mode slots", async () => {
    const backendId = "acp:grok";
    let agent: AcpInstalledAgentRecord = {
      ...buildInstalledAgent(),
      backendId,
      registryId: "grok",
      name: "Grok",
      version: "1.0.92",
      launchDescriptor: {
        backendId,
        registryId: "grok",
        distributionKind: "local",
        command: "/fixture/grok",
        args: ["agent", "stdio"],
        env: {},
      },
    };
    let session: AcpSessionMetadata = {
      backendId,
      sessionId: "session-1",
      title: "Grok fixture",
      createdAt: 1000,
      updatedAt: 1000,
      executionMode: "default",
      status: "active",
    };
    const transportsByArgs: Array<{ args: string[]; transport: FakeAcpAgentTransport }> = [];
    const adapter = createTestAcpBackendAdapter({
      acpAgentStore: {
        getInstalledAgent: () => agent,
        listInstalledAgents: () => [agent],
        upsertInstalledAgent: vi.fn((updated: AcpInstalledAgentRecord) => { agent = updated; }),
      },
      acpSessionStore: {
        listSessions: () => [session],
        getSession: () => session,
        upsertSession: vi.fn((updated: AcpSessionMetadata) => { session = updated; }),
      },
      captureStores: [],
      createAcpTransport: (spawnedAgent) => {
        const transport = new FakeAcpAgentTransport({
          initialize: {
            protocolVersion: 1,
            agentInfo: { name: "grok", version: "1.0.92" },
            agentCapabilities: { loadSession: true, sessionCapabilities: { close: {} } },
          },
          "session/load": { configOptions: [] },
          "session/close": {},
          "_x.ai/interject": { result: { status: "queued" } },
        });
        transportsByArgs.push({ args: [...(spawnedAgent.launchDescriptor?.args ?? [])], transport });
        return transport;
      },
      emit: vi.fn(async () => undefined),
      handleServerRequest: vi.fn(async () => ({ decision: "accept" })),
    });
    try {
      await lookupSessionClient(adapter, backendId, session.sessionId);
      expect(transportsByArgs).toHaveLength(1);
      expect(grokExecutionModeFromArgs(transportsByArgs[0]!.args)).toBe("default");
      expect(describeInstalledAcpBackend(agent).capabilities.steerTurn).toBe(true);

      await expect(adapter.steerSession({
        backend: backendId,
        sessionId: session.sessionId,
        text: "Add berries",
        content: [{ type: "text", text: "Add berries" }],
        interjectionId: "steer-1",
      })).resolves.toEqual({ delivery: "currentTurn" });
      expect(transportsByArgs[0]!.transport.requests.filter((request) => request.method === "_x.ai/interject"))
        .toHaveLength(1);

      // Move session to auto slot once idle: closes on default slot and loads on auto slot.
      session = { ...session, status: "idle" };
      await adapter.moveGrokSession(session.sessionId, "auto");
      expect(transportsByArgs).toHaveLength(2);
      expect(grokExecutionModeFromArgs(transportsByArgs[1]!.args)).toBe("auto");
      expect(session.executionMode).toBe("auto");
      expect(transportsByArgs[0]!.transport.requests.some((request) => request.method === "session/close")).toBe(true);
      expect(transportsByArgs[1]!.transport.requests.some((request) => request.method === "session/load")).toBe(true);

      // Move session to full-access slot: closes on auto slot and loads on --always-approve slot.
      await adapter.moveGrokSession(session.sessionId, "full-access");
      expect(transportsByArgs).toHaveLength(3);
      expect(grokExecutionModeFromArgs(transportsByArgs[2]!.args)).toBe("full-access");
      expect(session.executionMode).toBe("full-access");
      expect(transportsByArgs[1]!.transport.requests.some((request) => request.method === "session/close")).toBe(true);
      expect(transportsByArgs[2]!.transport.requests.some((request) => request.method === "session/load")).toBe(true);
    } finally {
      await adapter.close();
    }
  });

  it("publishes provider timers across prompt boundaries and clears them when the client closes", async () => {
    const agent = buildAntigravityQuotaAgent("/fixture/agy");
    const sessions = new Map<string, AcpSessionMetadata>();
    const events: AgentEvent[] = [];
    const finish = Promise.withResolvers<{ stopReason: string }>();
    const settled = Promise.withResolvers<void>();
    const transport = new FakeAcpAgentTransport({
      initialize: { protocolVersion: 1, agentInfo: { name: "Antigravity", version: "1.5.19" } },
      "session/new": { sessionId: "agy-session" },
      "session/prompt": finish.promise,
    });
    const adapter = createTestAcpBackendAdapter({
      acpAgentStore: {
        getInstalledAgent: () => agent, listInstalledAgents: () => [agent], upsertInstalledAgent: vi.fn(),
      },
      acpSessionStore: {
        listSessions: () => [...sessions.values()],
        getSession: (_backend, id) => sessions.get(id),
        upsertSession: row => { sessions.set(row.sessionId, row); },
      },
      captureStores: [],
      createAcpTransport: () => transport,
      emit: async event => {
        events.push(event);
        if (event.notification.method === "turn/completed") settled.resolve();
        if (event.notification.method === "turn/failed") settled.reject(new Error(JSON.stringify(event.notification.params)));
      },
      handleServerRequest: async () => ({}),
    });
    try {
      const client = await adapter.getClient("acp:antigravity");
      const { sessionId } = await client.startSession({ cwd: "/repo", executionMode: "default" });
      const start = {
        sessionUpdate: "tool_call", name: "schedule", title: "Run schedule", status: "in_progress",
        kind: "other", toolCallId: "timer", rawInput: { DurationSeconds: 960, Prompt: "Check build" },
      };
      transport.emitSessionUpdate(sessionId, { ...start, _meta: { isReplay: true } });
      expect(adapter.antigravitySchedules(sessionId)).toBeUndefined();
      await client.startPrompt({ sessionId, prompt: "Check the build later", turnId: "build" });
      transport.emitSessionUpdate(sessionId, start);
      transport.emitSessionUpdate(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Timer set" } });
      transport.emitSessionUpdate(sessionId, { sessionUpdate: "usage_update", used: 12, size: 1024 });
      finish.resolve({ stopReason: "end_turn" });
      await settled.promise;
      const state = adapter.antigravitySchedules(sessionId);
      expect(state?.summary).toMatchObject({ waiting: true, recurring: false });
      expect(state?.summary?.at).toBe(state!.wakes[0]!.createdAt! + 960_000);
      expect(state?.wakes[0]?.prompt).toBe("Check build");
      transport.emitSessionUpdate(sessionId, { sessionUpdate: "tool_call_update", toolCallId: "timer", status: "completed" });
      expect(adapter.antigravitySchedules(sessionId)).toBeUndefined();
      const offset = events.length;
      // Later timers change the detail list, but only the first changes the row.
      const count = 8;
      for (let i = 1; i <= count; i++) {
        transport.emitSessionUpdate(sessionId, {
          ...start, toolCallId: String(i), rawInput: { DurationSeconds: i, Prompt: "Follow up" },
        });
      }
      const notices = events.slice(offset).flatMap(({ notification }) =>
        notification.method === "thread/sessionWakes/updated" ? [notification.params] : []);
      expect(notices).toHaveLength(count);
      expect(notices.filter(notice => notice.navigationChanged)).toHaveLength(1);
      expect(notices.every(notice => notice.wakes === undefined)).toBe(true);
      const detail = adapter.antigravitySchedules(sessionId)?.wakes;
      expect(detail).toHaveLength(count);
      expect(adapter.antigravitySchedules(sessionId)?.wakes).toBe(detail);
    } finally {
      await adapter.close();
    }
    expect(adapter.antigravitySchedules("agy-session")).toBeUndefined();
    const notices = events.filter(event => event.notification.method === "thread/sessionWakes/updated");
    expect(notices.at(-1)?.notification.params).toMatchObject({ threadId: "agy-session", wakes: [], navigationChanged: true });
  });

  it("advertises steerTurn for Antigravity and emits item/completed userMessage on overlapping-prompt steer", async () => {
    const backendId = "acp:antigravity" as AcpBackendId;
    let agent: AcpInstalledAgentRecord = {
      ...buildInstalledAgent(),
      backendId,
      registryId: "antigravity",
      name: "Antigravity",
      version: "1.5.15",
      // Simulate an older persisted record whose cached capabilities had steerTurn: false.
      capabilities: {
        conversationRewind: false,
        liveWorkspaceHandoff: false,
        managedReview: false,
        steerTurn: false,
      },
      launchDescriptor: {
        backendId,
        registryId: "antigravity",
        distributionKind: "local",
        command: "/fixture/agy",
        args: ["acp", "--process-per-session"],
        env: {},
      },
    };
    const sessions = new Map<string, AcpSessionMetadata>();
    const prompts: Array<{ resolve: (value: unknown) => void; reject: (error: unknown) => void }> = [];
    const transport = new FakeAcpAgentTransport({
      initialize: {
        protocolVersion: 1,
        agentInfo: { name: "Antigravity ACP Server", version: "1.5.15" },
      },
      "session/new": { sessionId: "agy-session-1" },
    });
    const baseRequest = transport.request.bind(transport);
    transport.request = async (method, params, timeoutMs) => {
      if (method === "session/prompt") {
        transport.requests.push({ method, params, timeoutMs });
        return await new Promise((resolve, reject) => {
          prompts.push({ resolve, reject });
        });
      }
      return await baseRequest(method, params, timeoutMs);
    };
    const events: AgentEvent[] = [];
    const adapter = createTestAcpBackendAdapter({
      acpAgentStore: {
        getInstalledAgent: () => agent,
        listInstalledAgents: () => [agent],
        upsertInstalledAgent: vi.fn((updated: AcpInstalledAgentRecord) => { agent = updated; }),
      },
      acpSessionStore: {
        listSessions: () => [...sessions.values()],
        getSession: (_backendId, sessionId) => sessions.get(sessionId),
        upsertSession: (metadata) => { sessions.set(metadata.sessionId, metadata); },
      },
      captureStores: [],
      createAcpTransport: () => transport,
      emit: async (event) => { events.push(event); },
      handleServerRequest: vi.fn(async () => ({ decision: "accept" })),
    });

    try {
      expect(describeInstalledAcpBackend(agent).capabilities.steerTurn).toBe(true);
      const client = await adapter.getClient(backendId);
      const session = await client.startSession({ cwd: "/repo", executionMode: "default" });
      await client.startPrompt({
        sessionId: session.sessionId,
        prompt: "Write a poem",
        turnId: "turn-1",
      });

      const steerPromise = adapter.steerSession({
        backend: backendId,
        sessionId: session.sessionId,
        text: "Say PINEAPPLE",
        prompt: "Say PINEAPPLE",
        parts: [{ type: "text", text: "Say PINEAPPLE" }],
        content: [{ type: "text", text: "Say PINEAPPLE" }],
        interjectionId: "agy-steer-1",
      });
      await vi.waitFor(() => expect(prompts).toHaveLength(2));
      prompts[0]!.resolve({ stopReason: "end_turn" });
      await new Promise<void>((resolve) => setImmediate(resolve));
      transport.emitSessionUpdate("agy-session-1", {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "PINEAPPLE" },
      });

      await expect(steerPromise).resolves.toEqual({ delivery: "currentTurn" });
      await vi.waitFor(() => {
        expect(events.some((event) => event.notification.method === "item/completed")).toBe(true);
      });
      expect(events.filter((event) => event.notification.method === "turn/completed")).toHaveLength(0);
      expect(events.find((event) => event.notification.method === "item/completed")).toMatchObject({
        backend: backendId,
        notification: {
          method: "item/completed",
          params: {
            threadId: session.sessionId,
            turnId: "turn-1",
            item: {
              id: "user:turn-1:steer:agy-steer-1",
              type: "userMessage",
              text: "Say PINEAPPLE",
              // Joins the running turn; it must not stand in for its prompt.
              steered: true,
              content: [{ type: "text", text: "Say PINEAPPLE" }],
            },
          },
        },
      });

      prompts[1]!.resolve({ stopReason: "end_turn" });
      await vi.waitFor(() => {
        expect(events.filter((event) => event.notification.method === "turn/completed")).toHaveLength(1);
      });
    } finally {
      await adapter.close();
    }
  });

  it("replaces a stale stored launch descriptor with the actively discovered executable", async () => {
    const backendId = "acp:grok" as AcpBackendId;
    const stored: AcpInstalledAgentRecord[] = [
      {
        ...buildInstalledAgent(),
        backendId,
        registryId: "grok",
        name: "Grok",
        version: "1.0.70",
        launchDescriptor: {
          backendId,
          registryId: "grok",
          distributionKind: "local",
          command: "/Users/test/.grok/bin/grok",
          args: ["agent", "stdio"],
          env: {},
        },
        runtimeCapabilities: {
          schemaVersion: 1,
          status: "discovered",
          checkedAt: 1000,
          agentCapabilities: {
            prompt: {
              image: false,
            },
          },
        },
        update: {
          status: "available",
          checkedAt: 1000,
          currentVersion: "1.0.70",
          latestVersion: "1.0.92",
          dismissedAt: 1100,
        },
        updateCommand: "/Users/test/.grok/bin/grok",
      },
    ];
    const discovered: AcpInstalledAgentRecord = {
      ...buildInstalledAgent(),
      backendId,
      registryId: "grok",
      name: "Grok",
      version: "1.0.92",
      updatedAt: 2000,
      launchDescriptor: {
        backendId,
        registryId: "grok",
        distributionKind: "local",
        command: "/tmp/pwragent-grok-arm64/grok",
        args: ["agent", "stdio"],
        env: {},
      },
    };
    const createAcpClient = vi.fn((agent: AcpInstalledAgentRecord) => ({
      initialize: vi.fn(async () => undefined),
      dispose: vi.fn(async () => undefined),
      agent,
    }));
    const adapter = createTestAcpBackendAdapter({
      acpAgentStore: {
        getInstalledAgent: () => stored[0],
        listInstalledAgents: () => stored,
        upsertInstalledAgent: (record) => {
          stored[0] = record;
        },
      },
      acpSessionStore: null,
      captureStores: [],
      createAcpClient: createAcpClient as never,
      discoverLocalAcpAgents: async () => [discovered],
      emit: vi.fn(async () => undefined),
      handleServerRequest: vi.fn(async () => ({ decision: "accept" })),
    });

    const [available] = await adapter.discoverAvailableAgents(issueProviderDiscoveryPermit("settings-user-action"));
    expect(available?.launchDescriptor?.command).toBe(
      "/tmp/pwragent-grok-arm64/grok",
    );
    expect(available?.runtimeCapabilities).toBeUndefined();
    expect(available?.update).toBeUndefined();
    expect(available?.updateCommand).toBeUndefined();

    await adapter.getClient(backendId);
    expect(createAcpClient).toHaveBeenCalledWith(
      expect.objectContaining({
        launchDescriptor: expect.objectContaining({
          command: "/tmp/pwragent-grok-arm64/grok",
        }),
      }),
    );

    await adapter.close();
  });

  it("keeps cached runtime capabilities for the same discovered executable version", async () => {
    const backendId = "acp:grok" as AcpBackendId;
    const runtimeCapabilities = {
      schemaVersion: 1 as const,
      status: "discovered" as const,
      checkedAt: 1000,
      agentCapabilities: {
        prompt: {
          image: true,
        },
      },
    };
    const stored: AcpInstalledAgentRecord[] = [
      {
        ...buildInstalledAgent(),
        backendId,
        registryId: "grok",
        name: "Grok",
        version: "1.0.92",
        launchDescriptor: {
          backendId,
          registryId: "grok",
          distributionKind: "local",
          command: "/tmp/pwragent-grok-arm64/grok",
          args: ["agent", "stdio"],
          env: {},
        },
        runtimeCapabilities,
        lastDiscoveredAt: 1000,
      },
    ];
    const adapter = createTestAcpBackendAdapter({
      acpAgentStore: {
        getInstalledAgent: () => stored[0],
        listInstalledAgents: () => stored,
        upsertInstalledAgent: (record) => {
          stored[0] = record;
        },
      },
      acpSessionStore: null,
      captureStores: [],
      discoverLocalAcpAgents: async () => [
        {
          ...stored[0]!,
          runtimeCapabilities: undefined,
          lastDiscoveredAt: undefined,
          updatedAt: 2000,
        },
      ],
      emit: vi.fn(async () => undefined),
      handleServerRequest: vi.fn(async () => ({ decision: "accept" })),
    });

    const [available] = await adapter.discoverAvailableAgents(issueProviderDiscoveryPermit("settings-user-action"));
    expect(available?.runtimeCapabilities).toEqual(runtimeCapabilities);
    expect(available?.lastDiscoveredAt).toBe(1000);

    await adapter.close();
  });

  it("probes a changed runtime once at startup to restore its model catalog", async () => {
    const backendId = "acp:kimi" as AcpBackendId;
    const launchDescriptor = {
      backendId,
      registryId: "kimi",
      distributionKind: "local" as const,
      command: "/Users/test/.kimi-code/bin/kimi",
      args: ["acp"],
      env: {},
    };
    const previousCapabilities = {
      schemaVersion: 1 as const,
      status: "discovered" as const,
      checkedAt: 1000,
    };
    const probedCapabilities = {
      schemaVersion: 1 as const,
      status: "discovered" as const,
      checkedAt: 3000,
      models: { availableModels: [{ id: "kimi-k3", label: "Kimi K3" }] },
    };
    const stored = new Map<AcpBackendId, AcpInstalledAgentRecord>([
      [
        backendId,
        {
          ...buildInstalledAgent(),
          backendId,
          registryId: "kimi",
          name: "Kimi Code CLI",
          version: "0.31.1",
          launchDescriptor,
          runtimeCapabilities: previousCapabilities,
          lastDiscoveredAt: 1000,
        },
      ],
    ]);
    const discovered: AcpInstalledAgentRecord = {
      ...stored.get(backendId)!,
      version: "2.0.0",
      runtimeCapabilities: undefined,
      lastDiscoveredAt: undefined,
      updatedAt: 2000,
    };
    const probe = vi.fn(async (agent: AcpInstalledAgentRecord) => ({
      ...agent,
      runtimeCapabilities: probedCapabilities,
      lastDiscoveredAt: 3000,
      updatedAt: 3000,
    }));
    const emit = vi.fn(async () => undefined);
    const adapter = createTestAcpBackendAdapter({
      acpAgentStore: {
        getInstalledAgent: (id) => stored.get(id as AcpBackendId),
        listInstalledAgents: () => [...stored.values()],
        upsertInstalledAgent: (record) => {
          stored.set(record.backendId, record);
        },
      },
      acpSessionStore: null,
      captureStores: [],
      discoverLocalAcpAgents: async () => [discovered],
      probeAcpRuntimeCapabilities: probe,
      emit,
      handleServerRequest: vi.fn(async () => ({ decision: "accept" })),
    });

    const [available] = await adapter.discoverAvailableAgents(
      issueProviderDiscoveryPermit("startup"),
    );
    // The upgrade drops the 0.31.1 catalog; the probe must not see it.
    expect(available?.runtimeCapabilities).toBeUndefined();
    expect(probe).toHaveBeenCalledOnce();
    expect(probe).toHaveBeenCalledWith(
      expect.objectContaining({ backendId, version: "2.0.0" }),
      expect.any(Function),
      expect.any(AbortSignal),
    );
    await vi.waitFor(() => {
      expect(emit).toHaveBeenCalledWith({
        backend: backendId,
        notification: {
          method: "backend/acpRuntimeCapabilities/updated",
          params: { backend: backendId },
        },
      });
    });
    expect(stored.get(backendId)).toMatchObject({
      version: "2.0.0",
      runtimeCapabilities: probedCapabilities,
      lastDiscoveredAt: 3000,
    });

    // The next launch finds the same runtime already probed.
    adapter.invalidateLocalAgentDiscovery();
    const [relaunched] = await adapter.discoverAvailableAgents(
      issueProviderDiscoveryPermit("startup"),
    );
    expect(relaunched?.runtimeCapabilities).toEqual(probedCapabilities);
    expect(probe).toHaveBeenCalledOnce();

    await adapter.close();
  });

  it("leaves capability probes to Settings outside the startup special case", async () => {
    const backendId = "acp:kimi" as AcpBackendId;
    const discovered: AcpInstalledAgentRecord = {
      ...buildInstalledAgent(),
      backendId,
      registryId: "kimi",
      name: "Kimi Code CLI",
      version: "2.0.0",
      launchDescriptor: {
        backendId,
        registryId: "kimi",
        distributionKind: "local",
        command: "/Users/test/.kimi-code/bin/kimi",
        args: ["acp"],
        env: {},
      },
    };
    // The legacy diagnostic the misclassified 2.0.0 install was stored as.
    const legacyRecord: AcpInstalledAgentRecord = {
      ...discovered,
      installStatus: "unavailable",
      launchDescriptor: undefined,
    };
    const probeWith = async (params: {
      stored: AcpInstalledAgentRecord[];
      intent: "startup" | "settings-user-action";
      enabled?: boolean;
    }) => {
      const stored = new Map(
        params.stored.map((record) => [record.backendId, record]),
      );
      const probe = vi.fn(async (agent: AcpInstalledAgentRecord) => agent);
      const adapter = createTestAcpBackendAdapter({
        acpAgentStore: {
          getInstalledAgent: (id) => stored.get(id as AcpBackendId),
          listInstalledAgents: () => [...stored.values()],
          upsertInstalledAgent: (record) => {
            stored.set(record.backendId, record);
          },
        },
        acpSessionStore: null,
        captureStores: [],
        discoverLocalAcpAgents: async () => [discovered],
        isAcpAgentEnabled: () => params.enabled ?? true,
        probeAcpRuntimeCapabilities: probe,
        emit: vi.fn(async () => undefined),
        handleServerRequest: vi.fn(async () => ({ decision: "accept" })),
      });
      await adapter.discoverAvailableAgents(
        issueProviderDiscoveryPermit(params.intent),
      );
      await adapter.close();
      return probe;
    };

    // The trigger itself: a legacy record giving way to a launchable install.
    expect(
      await probeWith({ stored: [legacyRecord], intent: "startup" }),
    ).toHaveBeenCalledOnce();
    // Settings runs its own probe; this path must not add a second one.
    expect(
      await probeWith({ stored: [legacyRecord], intent: "settings-user-action" }),
    ).not.toHaveBeenCalled();
    // First discovery of an agent belongs to Settings and setup.
    expect(
      await probeWith({ stored: [], intent: "startup" }),
    ).not.toHaveBeenCalled();
    expect(
      await probeWith({ stored: [legacyRecord], intent: "startup", enabled: false }),
    ).not.toHaveBeenCalled();
  });

  it("keeps Grok update state for the same discovered executable", async () => {
    const backendId = "acp:grok" as AcpBackendId;
    const update = {
      status: "available" as const,
      checkedAt: 1000,
      currentVersion: "1.0.0-pwragent.1",
      latestVersion: "1.0.1",
      dismissedAt: 1100,
      snoozedUntil: 2000,
    };
    let stored: AcpInstalledAgentRecord = {
      ...buildInstalledAgent(),
      backendId,
      registryId: "grok",
      name: "Grok",
      version: "1.0.0-pwragent.1",
      launchDescriptor: {
        backendId,
        registryId: "grok",
        distributionKind: "local",
        command: "/app/resources/agents/grok/grok",
        args: ["agent", "stdio"],
        env: {},
      },
      update,
      updateCommand: "/app/resources/agents/grok/grok",
    };
    const adapter = createTestAcpBackendAdapter({
      acpAgentStore: {
        getInstalledAgent: () => stored,
        listInstalledAgents: () => [stored],
        upsertInstalledAgent: (record) => {
          stored = record;
        },
      },
      acpSessionStore: null,
      captureStores: [],
      discoverLocalAcpAgents: async () => [{
        ...stored,
        update: undefined,
        updateCommand: undefined,
        updatedAt: 2000,
      }],
      emit: vi.fn(async () => undefined),
      handleServerRequest: vi.fn(async () => ({ decision: "accept" })),
    });

    const [available] = await adapter.discoverAvailableAgents(issueProviderDiscoveryPermit("settings-user-action"));
    expect(available?.update).toEqual(update);
    expect(available?.updateCommand).toBe(
      "/app/resources/agents/grok/grok",
    );
    expect(stored.update).toEqual(update);
    expect(stored.updateCommand).toBe("/app/resources/agents/grok/grok");

    await adapter.close();
  });

  it("passes the installed agent name to ACP approval prompts", async () => {
    const backendId = "acp:kimi" as AcpBackendId;
    const transport = new FakeAcpAgentTransport();
    const events: AgentEvent[] = [];
    const sessions: AcpSessionMetadata[] = [];
    const requests: AppServerPendingRequestNotification[] = [];
    const agent: AcpInstalledAgentRecord = {
      backendId,
      registryId: "kimi",
      name: "Kimi Code CLI",
      version: "0.30.0",
      distributionKind: "local",
      distributionSource: "kimi acp",
      installStatus: "installed",
      authStatus: "not-required",
      verificationStatus: "not-applicable",
      allowlistRuleId: "local-kimi-cli",
      installedAt: 1000,
      updatedAt: 1000,
      launchDescriptor: {
        backendId,
        registryId: "kimi",
        distributionKind: "local",
        command: "kimi",
        args: ["acp"],
        env: {},
      },
    };
    const adapter = createTestAcpBackendAdapter({
      acpAgentStore: {
        getInstalledAgent: () => agent,
        listInstalledAgents: () => [agent],
        upsertInstalledAgent: vi.fn(),
      },
      acpSessionStore: {
        listSessions: () => sessions,
        getSession: (_backendId, sessionId) =>
          sessions.find((session) => session.sessionId === sessionId),
        upsertSession: (metadata) => {
          const index = sessions.findIndex(
            (session) => session.sessionId === metadata.sessionId,
          );
          if (index >= 0) {
            sessions[index] = metadata;
          } else {
            sessions.push(metadata);
          }
        },
      },
      captureStores: [],
      createAcpTransport: () => transport,
      emit: async (event) => {
        events.push(event);
      },
      handleServerRequest: async (_requestBackend, request) => {
        requests.push(request);
        return { decision: "accept" };
      },
    });

    const client = await adapter.getClient(backendId);
    const session = await client.startSession({
      cwd: "/repo",
      executionMode: "default",
    });
    client.startPrompt({
      sessionId: session.sessionId,
      prompt: "Run npm view openclaw",
      turnId: "turn-1",
    });

    await transport.emitRequest(
      "session/request_permission",
      {
        sessionId: session.sessionId,
        toolCall: {
          toolCallId: "run_shell_command_1",
          kind: "execute",
          title: "npm view openclaw",
        },
        options: [{ optionId: "proceed_once", kind: "allow_once" }],
      },
      0,
    );

    expect(requests[0]?.params.prompt).toBe(
      "Kimi Code CLI wants to run a command",
    );
    expect(requests[0]?.params.reason).toBe(
      "Kimi Code CLI wants to run a command",
    );

    transport.emitSessionUpdate(session.sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: {
        type: "text",
        text: "You only live once! All actions will be auto-approved.",
      },
    });
    await vi.waitFor(() => {
      expect(sessions[0]?.executionMode).toBe("full-access");
    });
    expect(events).toContainEqual({
      backend: backendId,
      notification: {
        method: "thread/executionMode/updated",
        params: {
          threadId: session.sessionId,
          executionMode: "full-access",
        },
      },
    });

    await adapter.close();
  });

  it("coalesces unchanged ACP live tool notifications", async () => {
    const backendId = "acp:kimi" as AcpBackendId;
    const transport = new FakeAcpAgentTransport();
    const events: AgentEvent[] = [];
    const sessions: AcpSessionMetadata[] = [];
    const agent: AcpInstalledAgentRecord = {
      ...buildInstalledAgent(),
      backendId,
      registryId: "kimi",
      name: "Kimi Code CLI",
      launchDescriptor: {
        backendId,
        registryId: "kimi",
        distributionKind: "local",
        command: "kimi",
        args: ["acp"],
        env: {},
      },
    };
    const adapter = createTestAcpBackendAdapter({
      acpAgentStore: {
        getInstalledAgent: () => agent,
        listInstalledAgents: () => [agent],
        upsertInstalledAgent: vi.fn(),
      },
      acpSessionStore: {
        listSessions: () => sessions,
        getSession: (_backendId, sessionId) =>
          sessions.find((session) => session.sessionId === sessionId),
        upsertSession: (metadata) => {
          const index = sessions.findIndex(
            (session) => session.sessionId === metadata.sessionId,
          );
          if (index >= 0) {
            sessions[index] = metadata;
          } else {
            sessions.push(metadata);
          }
        },
      },
      captureStores: [],
      createAcpTransport: () => transport,
      emit: async (event) => {
        events.push(event);
      },
      handleServerRequest: async () => ({ decision: "accept" }),
    });

    const client = await adapter.getClient(backendId);
    const session = await client.startSession({
      cwd: "/repo",
      executionMode: "default",
    });
    client.startPrompt({
      sessionId: session.sessionId,
      prompt: "Build",
      turnId: "turn-1",
    });

    for (let index = 0; index < 5; index += 1) {
      transport.emitSessionUpdate(session.sessionId, {
        session_update: "tool_call_update",
        tool_call_id: "turn-1:tool-1",
        title: "pnpm build",
        status: "in_progress",
      });
    }

    const itemStartedEvents = events.filter(
      (event) => event.notification.method === "item/started",
    );
    expect(itemStartedEvents).toHaveLength(1);
    expect(itemStartedEvents[0]?.notification.params).toEqual(
      expect.objectContaining({
        item: expect.objectContaining({
          id: "turn-1:tool-1",
          status: "in_progress",
        }),
      }),
    );

    transport.emitSessionUpdate(session.sessionId, {
      session_update: "tool_call_update",
      tool_call_id: "turn-1:tool-1",
      status: "completed",
      content: { type: "text", text: "Build succeeded" },
    });

    transport.emitSessionUpdate(session.sessionId, {
      sessionUpdate: "turn_completed",
      outputText: "Build succeeded",
      usage: {
        inputTokens: 1_200,
        cachedReadTokens: 1_000,
        outputTokens: 50,
        reasoningTokens: 10,
        totalTokens: 1_250,
        modelUsage: {
          "grok-4.5-build": {
            inputTokens: 1_200,
            outputTokens: 50,
          },
        },
      },
    });

    await vi.waitFor(() => {
      const completedToolEvents = events.filter(
        (event) => event.notification.method === "item/completed",
      );
      expect(completedToolEvents).toHaveLength(1);
      expect(completedToolEvents[0]).toMatchObject({
        notification: {
          params: {
            item: {
              command: "pnpm build",
            },
          },
        },
      });
      expect(events).toContainEqual({
        backend: backendId,
        notification: {
          method: "thread/tokenUsage/updated",
          params: {
            threadId: session.sessionId,
            turnId: "turn-1",
            model: "grok-4.5-build",
            tokenUsage: {
              last_token_usage: {
                input_tokens: 1_200,
                cached_input_tokens: 1_000,
                output_tokens: 50,
                reasoning_output_tokens: 10,
                total_tokens: 1_250,
              },
            },
          },
        },
      });
    });

    await adapter.close();
  });

  it("reports Grok model retries and the recovery for stream notices", async () => {
    const backendId = "acp:grok" as AcpBackendId;
    const transport = new FakeAcpAgentTransport();
    const events: AgentEvent[] = [];
    const sessions: AcpSessionMetadata[] = [];
    const agent: AcpInstalledAgentRecord = {
      ...buildInstalledAgent(),
      backendId,
      registryId: "grok",
      name: "Grok",
      launchDescriptor: {
        backendId,
        registryId: "grok",
        distributionKind: "local",
        command: "grok",
        args: ["agent", "stdio"],
        env: {},
      },
    };
    const adapter = createTestAcpBackendAdapter({
      acpAgentStore: {
        getInstalledAgent: () => agent,
        listInstalledAgents: () => [agent],
        upsertInstalledAgent: vi.fn(),
      },
      acpSessionStore: {
        listSessions: () => sessions,
        getSession: (_backendId, sessionId) =>
          sessions.find((session) => session.sessionId === sessionId),
        upsertSession: (metadata) => {
          const index = sessions.findIndex(
            (session) => session.sessionId === metadata.sessionId,
          );
          if (index >= 0) {
            sessions[index] = metadata;
          } else {
            sessions.push(metadata);
          }
        },
      },
      captureStores: [],
      createAcpTransport: () => transport,
      emit: async (event) => {
        events.push(event);
      },
      handleServerRequest: async () => ({ decision: "accept" }),
    });

    const client = await adapter.getClient(backendId);
    const session = await client.startSession({
      cwd: "/repo",
      executionMode: "default",
    });
    client.startPrompt({
      sessionId: session.sessionId,
      prompt: "Research MCP tasks",
      turnId: "turn-1",
    });

    transport.emitSessionUpdate(session.sessionId, {
      sessionUpdate: "retry_state",
      type: "retrying",
      attempt: 1,
      max_retries: 15,
      reason: "API error (status 500 Internal Server Error): Service temporarily unavailable.",
      error_type: "api",
    });
    // Grok hides thoughts, so no message delta follows this; only the
    // recovery signal tells the renderer the model answered.
    transport.emitSessionUpdate(session.sessionId, {
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: "Reading the spec." },
    });

    const streamNotices = () => events
      .map((event) => event.notification)
      .filter((notification) =>
        notification.method === "error" || notification.method === "turn/recovered"
      );
    await vi.waitFor(() => {
      expect(streamNotices()).toEqual([
        {
          method: "error",
          params: {
            threadId: session.sessionId,
            turnId: "turn-1",
            willRetry: true,
            error: {
              message: "API error (status 500 Internal Server Error): Service temporarily unavailable.",
              additionalDetails: "Attempt 1 of 15.",
            },
          },
        },
        {
          method: "turn/recovered",
          params: { threadId: session.sessionId, turnId: "turn-1" },
        },
      ]);
    });
    expect(events.some((event) =>
      event.notification.method === "item/agentMessage/delta"
    )).toBe(false);

    await adapter.close();
  });

  it("emits ACP thought chunks with the same commentary phase used in replay", async () => {
    const backendId = "acp:kimi" as AcpBackendId;
    const transport = new FakeAcpAgentTransport();
    const events: AgentEvent[] = [];
    const sessions: AcpSessionMetadata[] = [];
    const agent: AcpInstalledAgentRecord = {
      ...buildInstalledAgent(),
      backendId,
      registryId: "kimi",
      name: "Kimi Code CLI",
      launchDescriptor: {
        backendId,
        registryId: "kimi",
        distributionKind: "local",
        command: "kimi",
        args: ["acp"],
        env: {},
      },
    };
    const adapter = createTestAcpBackendAdapter({
      acpAgentStore: {
        getInstalledAgent: () => agent,
        listInstalledAgents: () => [agent],
        upsertInstalledAgent: vi.fn(),
      },
      acpSessionStore: {
        listSessions: () => sessions,
        getSession: (_backendId, sessionId) =>
          sessions.find((session) => session.sessionId === sessionId),
        upsertSession: (metadata) => {
          const index = sessions.findIndex(
            (session) => session.sessionId === metadata.sessionId,
          );
          if (index >= 0) {
            sessions[index] = metadata;
          } else {
            sessions.push(metadata);
          }
        },
      },
      captureStores: [],
      createAcpTransport: () => transport,
      emit: async (event) => {
        events.push(event);
      },
      handleServerRequest: async () => ({ decision: "accept" }),
    });

    const client = await adapter.getClient(backendId);
    const session = await client.startSession({
      cwd: "/repo",
      executionMode: "default",
    });
    client.startPrompt({
      sessionId: session.sessionId,
      prompt: "Inspect this",
      turnId: "turn-1",
    });

    transport.emitSessionUpdate(session.sessionId, {
      session_update: "agent_thought_chunk",
      content: { type: "text", text: "I should inspect the build setup." },
    });
    transport.emitSessionUpdate(session.sessionId, {
      session_update: "agent_message_chunk",
      content: { type: "text", text: "The build setup is straightforward." },
    });

    await vi.waitFor(() => {
      expect(
        events
          .filter(
            (event) => event.notification.method === "item/reasoning/textDelta",
          )
          .map((event) =>
            event.notification.method === "item/reasoning/textDelta"
              ? event.notification.params
              : undefined,
          ),
      ).toEqual([
        {
          threadId: session.sessionId,
          turnId: "turn-1",
          itemId: "reasoning:turn-1:0",
          contentIndex: 0,
          delta: "I should inspect the build setup.",
        },
      ]);
      expect(
        events
          .filter(
            (event) => event.notification.method === "item/agentMessage/delta",
          )
          .map((event) =>
            event.notification.method === "item/agentMessage/delta"
              ? event.notification.params
              : undefined,
          ),
      ).toEqual([
        {
          threadId: session.sessionId,
          turnId: "turn-1",
          itemId: "assistant:turn-1:0",
          delta: "The build setup is straightforward.",
          phase: "final",
        },
      ]);
    });
    await expect(
      adapter.readReplay(backendId, session.sessionId),
    ).resolves.toMatchObject({
      entries: [
        expect.objectContaining({
          id: "user:turn-1",
          role: "user",
          text: "Inspect this",
        }),
        expect.objectContaining({
          type: "reasoning",
          id: "reasoning:turn-1:0",
          status: "completed",
          content: ["I should inspect the build setup."],
        }),
        expect.objectContaining({
          id: "assistant:turn-1:0",
          role: "assistant",
          phase: "final",
          text: "The build setup is straightforward.",
        }),
      ],
    });

    await adapter.close();
  });

  it("does not emit Grok thoughts as live or replayable text", async () => {
    const backendId = "acp:grok" as AcpBackendId;
    const transport = new FakeAcpAgentTransport();
    const events: AgentEvent[] = [];
    const sessions: AcpSessionMetadata[] = [];
    const agent: AcpInstalledAgentRecord = {
      ...buildInstalledAgent(),
      backendId,
      registryId: "grok",
      name: "Grok CLI",
      launchDescriptor: {
        backendId,
        registryId: "grok",
        distributionKind: "local",
        command: "grok",
        args: ["agent", "stdio"],
        env: {},
      },
    };
    const adapter = createTestAcpBackendAdapter({
      acpAgentStore: {
        getInstalledAgent: () => agent,
        listInstalledAgents: () => [agent],
        upsertInstalledAgent: vi.fn(),
      },
      acpSessionStore: {
        listSessions: () => sessions,
        getSession: (_backendId, sessionId) =>
          sessions.find((session) => session.sessionId === sessionId),
        upsertSession: (metadata) => {
          const index = sessions.findIndex(
            (session) => session.sessionId === metadata.sessionId,
          );
          if (index >= 0) {
            sessions[index] = metadata;
          } else {
            sessions.push(metadata);
          }
        },
      },
      captureStores: [],
      createAcpTransport: () => transport,
      emit: async (event) => {
        events.push(event);
      },
      handleServerRequest: async () => ({ decision: "accept" }),
    });

    const client = await adapter.getClient(backendId);
    const session = await client.startSession({
      cwd: "/repo",
      executionMode: "default",
    });
    client.startPrompt({
      sessionId: session.sessionId,
      prompt: "Inspect this",
      turnId: "turn-1",
    });

    const firstThoughtChunks = [
      "The ",
      "code ",
      "seems ",
      "to ",
      "be ",
      "over ",
      "here",
      ".",
    ];
    for (const [index, text] of firstThoughtChunks.entries()) {
      transport.emitSessionUpdate(session.sessionId, {
        session_update: "agent_thought_chunk",
        content: { type: "text", text },
      });
      if (index === 0) {
        transport.emitSessionUpdate(session.sessionId, {
          session_update: "available_commands_update",
          available_commands: [
            {
              name: "review",
              description: "Review the current changes",
            },
          ],
        });
      }
    }
    const completedToolUpdate = {
      session_update: "tool_call",
      tool_call_id: "tool-1",
      title: "cat package.json",
      status: "completed",
    };
    transport.emitSessionUpdate(session.sessionId, completedToolUpdate);
    transport.emitSessionUpdate(session.sessionId, {
      session_update: "agent_message_chunk",
      content: { type: "text", text: "\n" },
    });
    for (const [index, text] of [
      "So ",
      "the ",
      "key ",
      "logic is:\n```",
    ].entries()) {
      transport.emitSessionUpdate(session.sessionId, {
        session_update: "agent_thought_chunk",
        content: { type: "text", text },
      });
      if (index === 0) {
        transport.emitSessionUpdate(session.sessionId, completedToolUpdate);
      }
    }
    transport.emitSessionUpdate(session.sessionId, {
      session_update: "agent_message_chunk",
      content: { type: "text", text: "The image flag is disabled." },
    });

    await vi.waitFor(() => {
      expect(
        events
          .filter(
            (event) => event.notification.method === "item/agentMessage/delta",
          )
          .map((event) => event.notification),
      ).toEqual([
        {
          method: "item/agentMessage/delta",
          params: {
            threadId: session.sessionId,
            turnId: "turn-1",
            itemId: "assistant:turn-1:0",
            delta: "The image flag is disabled.",
            phase: "final",
          },
        },
      ]);
    });
    expect(
      events.filter(
        (event) =>
          event.notification.method === "item/transientMessage/updated",
      ),
    ).toEqual([]);
    expect(
      events.filter(
        (event) =>
          event.notification.method === "thread/availableCommands/updated",
      ),
    ).toHaveLength(1);
    expect(
      events.filter(
        (event) =>
          event.notification.method === "item/completed"
          && (event.notification.params as { item?: { type?: string } }).item?.type !== "agentMessage"
          && (event.notification.params as { item?: { type?: string } }).item?.type !== "reasoning",
      ),
    ).toHaveLength(1);
    expect(
      events.filter(
        (event) => event.notification.method === "item/reasoning/textDelta",
      ).length,
    ).toBeGreaterThan(0);
    expect(client.readReplay(session.sessionId).messages).toEqual([
      expect.objectContaining({
        role: "user",
        text: "Inspect this",
      }),
      expect.objectContaining({
        role: "assistant",
        text: "The image flag is disabled.",
      }),
    ]);

    await adapter.close();
  });

  // Scaling regression: mid-response reopened thoughts must not resend the
  // accumulated prior reasoning buffer over IPC on every reopen (O(m * N)).
  it("reopens interleaved ACP reasoning in O(1) IPC bytes without resending prior thought history", async () => {
    const backendId = "acp:grok" as AcpBackendId;
    const transport = new FakeAcpAgentTransport();
    const events: AgentEvent[] = [];
    const sessions: AcpSessionMetadata[] = [];
    const agent: AcpInstalledAgentRecord = {
      ...buildInstalledAgent(),
      backendId,
      registryId: "grok",
      name: "Grok CLI",
      launchDescriptor: {
        backendId,
        registryId: "grok",
        distributionKind: "local",
        command: "grok",
        args: ["agent", "stdio"],
        env: {},
      },
    };
    const adapter = createTestAcpBackendAdapter({
      acpAgentStore: {
        getInstalledAgent: () => agent,
        listInstalledAgents: () => [agent],
        upsertInstalledAgent: vi.fn(),
      },
      acpSessionStore: {
        listSessions: () => sessions,
        getSession: (_backendId, sessionId) =>
          sessions.find((session) => session.sessionId === sessionId),
        upsertSession: (metadata) => {
          const index = sessions.findIndex(
            (session) => session.sessionId === metadata.sessionId,
          );
          if (index >= 0) {
            sessions[index] = metadata;
          } else {
            sessions.push(metadata);
          }
        },
      },
      captureStores: [],
      createAcpTransport: () => transport,
      emit: async (event) => {
        events.push(event);
      },
      handleServerRequest: async () => ({ decision: "accept" }),
    });

    const client = await adapter.getClient(backendId);
    const session = await client.startSession({
      cwd: "/repo",
      executionMode: "default",
    });
    client.startPrompt({
      sessionId: session.sessionId,
      prompt: "Inspect build rows",
      turnId: "turn-1",
    });

    const largeInitialThought = "A".repeat(4_000);
    transport.emitSessionUpdate(session.sessionId, {
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: largeInitialThought },
      _meta: { streamStartMs: 1_000 },
    });
    for (let index = 0; index < 3; index += 1) {
      transport.emitSessionUpdate(session.sessionId, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: `part ${index} ` },
        _meta: { streamStartMs: 1_000 },
      });
      transport.emitSessionUpdate(session.sessionId, {
        sessionUpdate: "agent_thought_chunk",
        content: { type: "text", text: `check-${index}` },
        _meta: { streamStartMs: 1_000 },
      });
    }

    await vi.waitFor(() => {
      expect(
        events.filter((event) => event.notification.method === "item/reasoning/textDelta"),
      ).toHaveLength(4);
    });

    const reopenedStartedEvents = events.filter(
      (event) =>
        event.notification.method === "item/started"
        && (event.notification.params as { item?: { type?: string } }).item?.type === "reasoning",
    );
    expect(reopenedStartedEvents).toHaveLength(3);
    for (const event of reopenedStartedEvents) {
      const item = (event.notification.params as { item: { content: string[]; summary: string[] } }).item;
      // Prior 4KB thought buffer must not be re-serialized on every reopen.
      expect(item.content).toEqual([]);
      expect(item.summary).toEqual([]);
    }
    const deltaPayloads = events
      .filter((event) => event.notification.method === "item/reasoning/textDelta")
      .map((event) => (event.notification.params as { delta: string }).delta);
    expect(deltaPayloads).toEqual([largeInitialThought, "check-0", "check-1", "check-2"]);

    await adapter.close();
  });

  it("does not emit replayed ACP assistant text without a live turn", async () => {
    const backendId = "acp:kimi" as AcpBackendId;
    const transport = new FakeAcpAgentTransport();
    const events: AgentEvent[] = [];
    const sessions: AcpSessionMetadata[] = [];
    const agent: AcpInstalledAgentRecord = {
      ...buildInstalledAgent(),
      backendId,
      registryId: "kimi",
      name: "Kimi Code CLI",
      launchDescriptor: {
        backendId,
        registryId: "kimi",
        distributionKind: "local",
        command: "kimi",
        args: ["acp"],
        env: {},
      },
    };
    const adapter = createTestAcpBackendAdapter({
      acpAgentStore: {
        getInstalledAgent: () => agent,
        listInstalledAgents: () => [agent],
        upsertInstalledAgent: vi.fn(),
      },
      acpSessionStore: {
        listSessions: () => sessions,
        getSession: (_backendId, sessionId) =>
          sessions.find((session) => session.sessionId === sessionId),
        upsertSession: (metadata) => {
          const index = sessions.findIndex(
            (session) => session.sessionId === metadata.sessionId,
          );
          if (index >= 0) {
            sessions[index] = metadata;
          } else {
            sessions.push(metadata);
          }
        },
      },
      captureStores: [],
      createAcpTransport: () => transport,
      emit: async (event) => {
        events.push(event);
      },
      handleServerRequest: async () => ({ decision: "accept" }),
    });

    const client = await adapter.getClient(backendId);
    const session = await client.startSession({
      cwd: "/repo",
      executionMode: "default",
    });

    transport.emitSessionUpdate(session.sessionId, {
      session_update: "agent_thought_chunk",
      content: { type: "text", text: "This is prior turn thinking." },
    });
    transport.emitSessionUpdate(session.sessionId, {
      session_update: "agent_message_chunk",
      content: { type: "text", text: "This is a prior turn answer." },
    });
    await Promise.resolve();

    expect(
      events.filter(
        (event) => event.notification.method === "item/agentMessage/delta",
      ),
    ).toEqual([]);

    await adapter.close();
  });

  it("does not emit Qwen thought chunks as live assistant response text", async () => {
    const backendId = "acp:qwen" as AcpBackendId;
    const transport = new FakeAcpAgentTransport();
    const events: AgentEvent[] = [];
    const sessions: AcpSessionMetadata[] = [];
    const agent: AcpInstalledAgentRecord = {
      ...buildInstalledAgent(),
      backendId,
      registryId: "qwen",
      name: "Qwen Code",
      launchDescriptor: {
        backendId,
        registryId: "qwen",
        distributionKind: "local",
        command: "qwen",
        args: ["--experimental-acp"],
        env: {},
      },
    };
    const adapter = createTestAcpBackendAdapter({
      acpAgentStore: {
        getInstalledAgent: () => agent,
        listInstalledAgents: () => [agent],
        upsertInstalledAgent: vi.fn(),
      },
      acpSessionStore: {
        listSessions: () => sessions,
        getSession: (_backendId, sessionId) =>
          sessions.find((session) => session.sessionId === sessionId),
        upsertSession: (metadata) => {
          const index = sessions.findIndex(
            (session) => session.sessionId === metadata.sessionId,
          );
          if (index >= 0) {
            sessions[index] = metadata;
          } else {
            sessions.push(metadata);
          }
        },
      },
      captureStores: [],
      createAcpTransport: () => transport,
      emit: async (event) => {
        events.push(event);
      },
      handleServerRequest: async () => ({ decision: "accept" }),
    });

    const client = await adapter.getClient(backendId);
    const session = await client.startSession({
      cwd: "/repo",
      executionMode: "full-access",
    });
    client.startPrompt({
      sessionId: session.sessionId,
      prompt: "Does it build?",
      turnId: "turn-1",
    });

    transport.emitSessionUpdate(session.sessionId, {
      session_update: "agent_thought_chunk",
      content: { type: "text", text: "I should run the build first." },
    });
    transport.emitSessionUpdate(session.sessionId, {
      session_update: "agent_message_chunk",
      content: { type: "text", text: "Yes, it builds." },
    });

    await vi.waitFor(() => {
      expect(events).toContainEqual({
        backend: backendId,
        notification: {
          method: "item/agentMessage/delta",
          params: {
            threadId: session.sessionId,
            turnId: "turn-1",
            itemId: "assistant:turn-1:0",
            delta: "Yes, it builds.",
            phase: "final",
          },
        },
      });
    });
    expect(
      events.filter(
        (event) =>
          event.notification.method === "item/agentMessage/delta" &&
          event.notification.params.delta === "I should run the build first.",
      ),
    ).toEqual([]);

    await adapter.close();
  });

  it("reports an ACP usage_update as context window fill, not token usage", async () => {
    // Kimi Code 2.0.0 sends usage_update (context `used` of `size`) after the
    // prompt response and reports no token counts anywhere on the wire.
    const backendId = "acp:kimi" as AcpBackendId;
    const transport = new FakeAcpAgentTransport();
    const events: AgentEvent[] = [];
    const sessions: AcpSessionMetadata[] = [];
    const agent: AcpInstalledAgentRecord = {
      ...buildInstalledAgent(),
      backendId,
      registryId: "kimi",
      name: "Kimi Code CLI",
      launchDescriptor: {
        backendId,
        registryId: "kimi",
        distributionKind: "local",
        command: "kimi",
        args: ["acp"],
        env: {},
      },
    };
    const adapter = createTestAcpBackendAdapter({
      acpAgentStore: {
        getInstalledAgent: () => agent,
        listInstalledAgents: () => [agent],
        upsertInstalledAgent: vi.fn(),
      },
      acpSessionStore: {
        listSessions: () => sessions,
        getSession: (_backendId, sessionId) =>
          sessions.find((session) => session.sessionId === sessionId),
        upsertSession: (metadata) => {
          const index = sessions.findIndex(
            (session) => session.sessionId === metadata.sessionId,
          );
          if (index >= 0) {
            sessions[index] = metadata;
          } else {
            sessions.push(metadata);
          }
        },
      },
      captureStores: [],
      createAcpTransport: () => transport,
      emit: async (event) => {
        events.push(event);
      },
      handleServerRequest: async () => ({ decision: "accept" }),
    });

    const client = await adapter.getClient(backendId);
    const session = await client.startSession({
      cwd: "/repo",
      executionMode: "default",
    });
    transport.emitSessionUpdate(session.sessionId, {
      sessionUpdate: "usage_update",
      used: 20209,
      size: 262144,
    });

    await vi.waitFor(() => {
      expect(
        events.filter(
          (event) =>
            event.notification.method === "thread/contextWindow/updated",
        ),
      ).toEqual([
        {
          backend: backendId,
          notification: {
            method: "thread/contextWindow/updated",
            params: {
              threadId: session.sessionId,
              usedTokens: 20209,
              modelContextWindow: 262144,
            },
          },
        },
      ]);
    });
    expect(
      events.filter(
        (event) => event.notification.method === "thread/tokenUsage/updated",
      ),
    ).toEqual([]);

    await adapter.close();
  });

  it("reports Grok's envelope token count against the selected model's window", async () => {
    // Grok Build sends no usage_update. It stamps the session's context size
    // on every session/update envelope as `_meta.totalTokens`, repeating one
    // value across a turn's chunks, and lists each model's window.
    const backendId = "acp:grok" as AcpBackendId;
    const transport = new FakeAcpAgentTransport();
    const events: AgentEvent[] = [];
    const sessions: AcpSessionMetadata[] = [];
    const agent: AcpInstalledAgentRecord = {
      ...buildInstalledAgent(),
      backendId,
      registryId: "grok",
      name: "Grok",
      version: "1.0.70",
      launchDescriptor: {
        backendId,
        registryId: "grok",
        distributionKind: "local",
        command: "grok",
        args: ["agent", "stdio"],
        env: {},
      },
      runtimeCapabilities: {
        schemaVersion: 1,
        status: "discovered",
        checkedAt: 1000,
        models: {
          currentModelId: "grok-4.6",
          availableModels: [
            { id: "grok-4.6", label: "Grok 4.6", contextWindow: 500000 },
            { id: "grok-4.5", label: "Grok 4.5", contextWindow: 256000 },
          ],
        },
      },
    };
    const getInstalledAgent = vi.fn(() => agent);
    const adapter = createTestAcpBackendAdapter({
      acpAgentStore: {
        getInstalledAgent,
        listInstalledAgents: () => [agent],
        upsertInstalledAgent: vi.fn(),
      },
      acpSessionStore: {
        listSessions: () => sessions,
        getSession: (_backendId, sessionId) =>
          sessions.find((session) => session.sessionId === sessionId),
        upsertSession: (metadata) => {
          const index = sessions.findIndex(
            (session) => session.sessionId === metadata.sessionId,
          );
          if (index >= 0) {
            sessions[index] = metadata;
          } else {
            sessions.push(metadata);
          }
        },
      },
      captureStores: [],
      createAcpTransport: () => transport,
      emit: async (event) => {
        events.push(event);
      },
      handleServerRequest: async () => ({ decision: "accept" }),
    });
    const contextEvents = () =>
      events
        .filter(
          (event) =>
            event.notification.method === "thread/contextWindow/updated",
        )
        .map((event) => event.notification.params);

    const client = await adapter.getClient(backendId);
    const session = await client.startSession({
      cwd: "/repo",
      executionMode: "default",
    });
    const lookupsBeforeUpdates = getInstalledAgent.mock.calls.length;
    for (const [text, totalTokens] of [
      ["Thinking", 1817],
      ["more", 1817],
      ["ok", 1817],
    ] as const) {
      transport.emitSessionUpdate(
        session.sessionId,
        {
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text },
        },
        { totalTokens, eventId: `event-${text}` },
      );
    }
    transport.emitSessionUpdate(
      session.sessionId,
      { sessionUpdate: "available_commands_update", availableCommands: [] },
      { totalTokens: 17962 },
    );

    await vi.waitFor(() => {
      expect(contextEvents()).toHaveLength(2);
    });
    expect(contextEvents()).toEqual([
      {
        threadId: session.sessionId,
        usedTokens: 1817,
        modelContextWindow: 500000,
      },
      {
        threadId: session.sessionId,
        usedTokens: 17962,
        modelContextWindow: 500000,
      },
    ]);
    // The window is looked up once per count change, not once per update.
    expect(getInstalledAgent.mock.calls.length - lookupsBeforeUpdates).toBe(2);
    expect(
      events.filter(
        (event) => event.notification.method === "thread/tokenUsage/updated",
      ),
    ).toEqual([]);

    await adapter.close();
  });

  it("emits cumulative Qwen usage across fixture-backed model calls", async () => {
    const backendId = "acp:qwen" as AcpBackendId;
    const transport = new FakeAcpAgentTransport();
    const events: AgentEvent[] = [];
    const sessions: AcpSessionMetadata[] = [];
    const agent: AcpInstalledAgentRecord = {
      ...buildInstalledAgent(),
      backendId,
      registryId: "qwen",
      name: "Qwen Code",
      launchDescriptor: {
        backendId,
        registryId: "qwen",
        distributionKind: "local",
        command: "qwen",
        args: ["--experimental-acp"],
        env: {},
      },
    };
    const adapter = createTestAcpBackendAdapter({
      acpAgentStore: {
        getInstalledAgent: () => agent,
        listInstalledAgents: () => [agent],
        upsertInstalledAgent: vi.fn(),
      },
      acpSessionStore: {
        listSessions: () => sessions,
        getSession: (_backendId, sessionId) =>
          sessions.find((session) => session.sessionId === sessionId),
        upsertSession: (metadata) => {
          const index = sessions.findIndex(
            (session) => session.sessionId === metadata.sessionId,
          );
          if (index >= 0) {
            sessions[index] = metadata;
          } else {
            sessions.push(metadata);
          }
        },
      },
      captureStores: [],
      createAcpTransport: () => transport,
      emit: async (event) => {
        events.push(event);
      },
      handleServerRequest: async () => ({ decision: "accept" }),
    });

    const client = await adapter.getClient(backendId);
    const session = await client.startSession({
      cwd: "/repo",
      executionMode: "full-access",
      acpRuntime: {
        currentModelId: "qwen3-coder-plus",
      },
    });
    client.startPrompt({
      sessionId: session.sessionId,
      prompt: "What is this project?",
      turnId: "turn-usage",
    });
    const updates = JSON.parse(
      readFileSync(path.join(fixtureDir, "qwen-tool-usage.json"), "utf8"),
    ) as Array<Record<string, unknown>>;
    for (const update of updates) {
      transport.emitSessionUpdate(session.sessionId, update);
    }

    // One event per model call as it lands, then the authoritative turn total.
    // Banking everything until `turn_finished` is what left long ACP turns —
    // a managed review runs for minutes — reporting no usage at all while the
    // operator watched them run.
    await vi.waitFor(() => {
      expect(
        events.filter(
          (event) =>
            event.notification.method === "thread/tokenUsage/updated",
        ),
      ).toHaveLength(3);
    });
    const usageEvents = events.filter(
      (event) => event.notification.method === "thread/tokenUsage/updated",
    );
    // Each live event carries this call's own usage plus the running turn
    // total, which is the pair `deriveLiveThreadTokenUsage` needs to seed a
    // per-turn baseline and report growth against it.
    // Partitioned rather than positional: this harness fires the whole canned
    // fixture without awaiting the adapter's async emit pipeline, so the
    // interleaving between model calls and prompt resolution is a property of
    // the test, not of the protocol.
    //
    // A live model-call event is the pair `deriveLiveThreadTokenUsage` needs —
    // this call's own usage plus the running turn total — so it can seed a
    // per-turn baseline and report growth against it.
    const liveEvents = usageEvents.filter(
      (event) =>
        "tokenUsage" in event.notification.params
        && Boolean(
          (event.notification.params.tokenUsage as Record<string, unknown>)
            .total_token_usage,
        ),
    );
    expect(
      liveEvents.map((event) => event.notification.params),
    ).toEqual([
      {
        threadId: session.sessionId,
        turnId: "turn-usage",
        model: "qwen3-coder-plus",
        tokenUsage: {
          last_token_usage: {
            input_tokens: 23_851,
            cached_input_tokens: 0,
            output_tokens: 222,
            reasoning_output_tokens: 29,
            total_tokens: 24_073,
          },
          total_token_usage: {
            input_tokens: 23_851,
            cached_input_tokens: 0,
            output_tokens: 222,
            reasoning_output_tokens: 29,
            total_tokens: 24_073,
          },
        },
      },
      {
        threadId: session.sessionId,
        turnId: "turn-usage",
        model: "qwen3-coder-plus",
        tokenUsage: {
          last_token_usage: {
            input_tokens: 25_000,
            cached_input_tokens: 20_000,
            output_tokens: 100,
            reasoning_output_tokens: 20,
            total_tokens: 25_100,
          },
          total_token_usage: {
            input_tokens: 48_851,
            cached_input_tokens: 20_000,
            output_tokens: 322,
            reasoning_output_tokens: 49,
            total_tokens: 49_173,
          },
        },
      },
    ]);
    // The turn total stays authoritative and still arrives without a
    // `total_token_usage` companion, so it overwrites the turn's line rather
    // than folding onto it — and `foldObservedContextReplay` ignores it, which
    // is what keeps the live events from being counted twice as replays.
    expect(
      usageEvents.filter((event) => !liveEvents.includes(event)),
    ).toEqual([
      {
        backend: backendId,
        notification: {
          method: "thread/tokenUsage/updated",
          params: {
            threadId: session.sessionId,
            turnId: "turn-usage",
            model: "qwen3-coder-plus",
            tokenUsage: {
              last_token_usage: {
                input_tokens: 48_851,
                cached_input_tokens: 20_000,
                output_tokens: 322,
                reasoning_output_tokens: 49,
                total_tokens: 49_173,
              },
            },
          },
        },
      },
    ]);

    await adapter.close();
  });

  // ACP has no turn id on the wire. The client mints `pending:<session>:<ms>`
  // for each prompt, and that is the turn's permanent id: usage and the
  // terminal event both carry it, so the pricing ledger row can be completed.
  // The terminal comes from the session/prompt request settling, whatever the
  // agent does or does not send when the turn is cancelled or its process ends.
  // A cancelled prompt ends as turn/cancelled, never as a completed turn.
  it.each([
    ["cancelled prompt", "turn/cancelled"],
    ["agent process exit", "turn/failed"],
  ] as const)("ends a %s under the pending turn id its usage carried", async (ending, terminal) => {
    const backendId = "acp:qwen" as AcpBackendId;
    let settlePrompt!: { resolve: (value: unknown) => void; reject: (error: Error) => void };
    const transport = new FakeAcpAgentTransport();
    const request = transport.request.bind(transport);
    transport.request = async (method, params, timeoutMs) => {
      if (method !== "session/prompt") return await request(method, params, timeoutMs);
      void request(method, params, timeoutMs);
      return await new Promise((resolve, reject) => { settlePrompt = { resolve, reject }; });
    };
    const events: AgentEvent[] = [];
    const sessions: AcpSessionMetadata[] = [];
    const agent: AcpInstalledAgentRecord = {
      ...buildInstalledAgent(),
      backendId,
      registryId: "qwen",
      name: "Qwen Code",
      launchDescriptor: {
        backendId,
        registryId: "qwen",
        distributionKind: "local",
        command: "qwen",
        args: ["--experimental-acp"],
        env: {},
      },
    };
    const adapter = createTestAcpBackendAdapter({
      acpAgentStore: {
        getInstalledAgent: () => agent,
        listInstalledAgents: () => [agent],
        upsertInstalledAgent: vi.fn(),
      },
      acpSessionStore: {
        listSessions: () => sessions,
        getSession: (_backendId, sessionId) =>
          sessions.find((session) => session.sessionId === sessionId),
        upsertSession: (metadata) => {
          const index = sessions.findIndex(
            (session) => session.sessionId === metadata.sessionId,
          );
          if (index >= 0) {
            sessions[index] = metadata;
          } else {
            sessions.push(metadata);
          }
        },
      },
      captureStores: [],
      createAcpTransport: () => transport,
      emit: async (event) => {
        events.push(event);
      },
      handleServerRequest: async () => ({ decision: "accept" }),
    });

    const client = await adapter.getClient(backendId);
    const session = await client.startSession({ cwd: "/repo", executionMode: "default" });
    const { turnId } = await client.startPrompt({ sessionId: session.sessionId, prompt: "Summarize" });
    expect(turnId).toMatch(new RegExp(`^pending:${session.sessionId}:\\d+$`));
    const [firstCall] = JSON.parse(
      readFileSync(path.join(fixtureDir, "qwen-tool-usage.json"), "utf8"),
    ) as Array<Record<string, unknown>>;
    transport.emitSessionUpdate(session.sessionId, firstCall!);
    await vi.waitFor(() => {
      expect(events.some((event) => event.notification.method === "thread/tokenUsage/updated")).toBe(true);
    });
    if (ending === "cancelled prompt") {
      // The quit path: session/cancel through the running client only.
      await expect(adapter.cancelRunningSession(backendId, session.sessionId))
        .resolves.toBe(true);
      expect(transport.notifications).toContainEqual({
        method: "session/cancel",
        params: { sessionId: session.sessionId },
      });
      settlePrompt.resolve({ stopReason: "cancelled" });
    } else {
      settlePrompt.reject(new Error("json-rpc transport closed"));
    }

    await vi.waitFor(() => {
      expect(events.some((event) => event.notification.method === terminal)).toBe(true);
    });
    const turnIdsFor = (method: string) => events
      .filter((event) => event.notification.method === method)
      .map((event) => (event.notification.params as { turnId?: string }).turnId);
    expect(new Set(turnIdsFor("thread/tokenUsage/updated"))).toEqual(new Set([turnId]));
    expect(turnIdsFor(terminal)).toEqual([turnId]);
    expect(turnIdsFor("turn/completed")).toEqual([]);

    await adapter.close();
    await expect(adapter.cancelRunningSession(backendId, session.sessionId))
      .resolves.toBe(false);
  });

  async function grokUsageSession(responses: Record<string, unknown> = {}) {
    const backendId = "acp:grok" as AcpBackendId;
    const transport = new FakeAcpAgentTransport(responses);
    const events: AgentEvent[] = [];
    const sessions: AcpSessionMetadata[] = [];
    const agent: AcpInstalledAgentRecord = {
      ...buildInstalledAgent(),
      backendId,
      registryId: "grok",
      name: "Grok",
      launchDescriptor: {
        backendId,
        registryId: "grok",
        distributionKind: "local",
        command: "grok",
        args: ["acp"],
        env: {},
      },
    };
    const adapter = createTestAcpBackendAdapter({
      acpAgentStore: {
        getInstalledAgent: () => agent,
        listInstalledAgents: () => [agent],
        upsertInstalledAgent: vi.fn(),
      },
      acpSessionStore: {
        listSessions: () => sessions,
        getSession: (_backendId, sessionId) =>
          sessions.find((session) => session.sessionId === sessionId),
        upsertSession: (metadata) => {
          const index = sessions.findIndex(
            (session) => session.sessionId === metadata.sessionId,
          );
          if (index >= 0) {
            sessions[index] = metadata;
          } else {
            sessions.push(metadata);
          }
        },
      },
      captureStores: [],
      createAcpTransport: () => transport,
      emit: async (event) => {
        events.push(event);
      },
      handleServerRequest: async () => ({ decision: "accept" }),
    });

    const client = await adapter.getClient(backendId, "full-access");
    const session = await client.startSession({
      cwd: "/repo",
      executionMode: "full-access",
      acpRuntime: { currentModelId: "grok-4.5-build" },
    });
    return { adapter, client, session, transport, events };
  }

  it.each(["background", "scheduled"])("owns the captured %s wake after the operator reply", async (scenario) => {
    const reply = Promise.withResolvers<unknown>();
    const { adapter, client, session, transport, events } = await grokUsageSession({ "session/prompt": reply.promise });
    const id = scenario === "background" ? "task-completed-work" : "subagent-completed-work";
    try {
      await client.startPrompt({ sessionId: session.sessionId, prompt: "Arm the test", turnId: "desktop" });
      const frames = readFileSync(path.join(fixtureDir, "../grok-native-wakes", scenario + ".jsonl"), "utf8")
        .trim().split("\n").map((line) => JSON.parse(line) as {
          method: string; params: Record<string, unknown>; result?: unknown;
        });
      for (const frame of frames) {
        if (frame.method === "session/load") break;
        if (frame.result) {
          reply.resolve(frame.result);
          // Deliberately keep reading the batch before the prompt promise runs.
          continue;
        }
        transport.emitNotification(frame.method, frame.params);
        if (frame.params.runningPromptId === id || JSON.stringify(frame.params).includes(id)
          || (frame.params.update as { signature?: string } | undefined)?.signature) {
          transport.emitNotification(frame.method, frame.params);
        }
      }
      await vi.waitFor(() => expect(events.filter(e => e.notification.method === "turn/completed")).toHaveLength(2));
      const wakeEvents = events.filter(({ notification }) => {
        const p = notification.params as { turnId?: string; turn?: { id: string } };
        return (p.turnId ?? p.turn?.id) === id;
      }).map(e => e.notification);
      expect(wakeEvents[0]?.method).toBe("turn/started");
      expect(wakeEvents.at(-1)?.method).toBe("turn/completed");
      expect(wakeEvents.filter(n => n.method === "item/agentMessage/delta").map(n => (n.params as { delta: string }).delta).join("")).toBe("DONE");
      const tokens = scenario === "background" ? 19264 : 20313;
      expect(wakeEvents.filter(n => n.method === "thread/tokenUsage/updated").map(n => n.params)).toMatchObject([
        { turnId: id, tokenUsage: { last_token_usage: { total_tokens: tokens }, total_token_usage: { total_tokens: tokens } } },
        { turnId: id, tokenUsage: { last_token_usage: { total_tokens: tokens } } },
      ]);
      expect(events.filter(e => e.notification.method === "turn/started")).toHaveLength(1);
      expect(client.readReplay(session.sessionId).entries.filter(e => e.type === "message" && e.turn?.id === id))
        .toMatchObject([{ role: "assistant", text: "DONE", turn: { status: "completed" } }]);
      expect(transport.requests.filter(r => r.method === "session/prompt")).toHaveLength(1);
    } finally {
      await adapter.close();
    }
  });

  it("reports Grok model-call usage while a turn is still running", async () => {
    // Grok Build reports usage only on `response_completed`, a transient
    // extension update. It was read by nothing, so a long Grok turn produced
    // no usage event at all until it finished — the reason a managed review's
    // sub-agent card sat blank for minutes while Codex's showed live spend.
    const { adapter, client, session, transport, events } = await grokUsageSession();
    client.startPrompt({
      sessionId: session.sessionId,
      prompt: "Review the current checkout against base branch 'main'.",
      turnId: "review-turn",
    });
    // Two model calls of a still-running review. `input_tokens` is the
    // uncached remainder; cached reads and cache creation are reported apart.
    transport.emitSessionUpdate(session.sessionId, {
      sessionUpdate: "response_completed",
      message_id: "msg_1",
      stop_reason: "tool_use",
      usage: {
        input_tokens: 300,
        cache_read_input_tokens: 900,
        cache_creation_input_tokens: 100,
        output_tokens: 40,
        reasoning_tokens: 12,
      },
    });
    transport.emitSessionUpdate(session.sessionId, {
      sessionUpdate: "response_completed",
      message_id: "msg_2",
      stop_reason: "tool_use",
      usage: {
        input_tokens: 250,
        cache_read_input_tokens: 1_800,
        cache_creation_input_tokens: 0,
        output_tokens: 60,
        reasoning_tokens: 30,
      },
    });

    await vi.waitFor(() => {
      expect(
        events.filter(
          (event) => event.notification.method === "thread/tokenUsage/updated",
        ).length,
      ).toBeGreaterThanOrEqual(2);
    });
    const liveUsage = events
      .filter(
        (event) => event.notification.method === "thread/tokenUsage/updated",
      )
      .map((event) => event.notification.params)
      .filter(
        (params) =>
          "tokenUsage" in params
          && Boolean(
            (params.tokenUsage as Record<string, unknown>).total_token_usage,
          ),
      );

    expect(liveUsage).toEqual([
      {
        threadId: session.sessionId,
        turnId: "review-turn",
        model: "grok-4.5-build",
        tokenUsage: {
          last_token_usage: {
            input_tokens: 1_300,
            cached_input_tokens: 900,
            output_tokens: 40,
            reasoning_output_tokens: 12,
            total_tokens: 1_340,
          },
          total_token_usage: {
            input_tokens: 1_300,
            cached_input_tokens: 900,
            output_tokens: 40,
            reasoning_output_tokens: 12,
            total_tokens: 1_340,
          },
        },
      },
      {
        threadId: session.sessionId,
        turnId: "review-turn",
        model: "grok-4.5-build",
        tokenUsage: {
          last_token_usage: {
            input_tokens: 2_050,
            cached_input_tokens: 1_800,
            output_tokens: 60,
            reasoning_output_tokens: 30,
            total_tokens: 2_110,
          },
          total_token_usage: {
            input_tokens: 3_350,
            cached_input_tokens: 2_700,
            output_tokens: 100,
            reasoning_output_tokens: 42,
            total_tokens: 3_450,
          },
        },
      },
    ]);

    await adapter.close();
  });

  it("restarts the ACP running total on each turn", async () => {
    // Per turn, not per session — the ACP convention, matching every agent
    // known to report (Grok per `response_completed`, Qwen per
    // `agent_message_chunk._meta.usage`). Codex sends the same field meaning a
    // session-cumulative total, so consumers subtract against it; see the note
    // on `AcpUsageEnvelope`. Pinned here so a change to cumulative fails at
    // the seam that defines the convention rather than downstream.
    const backendId = "acp:grok" as AcpBackendId;
    const transport = new FakeAcpAgentTransport();
    const events: AgentEvent[] = [];
    const sessions: AcpSessionMetadata[] = [];
    const agent: AcpInstalledAgentRecord = {
      ...buildInstalledAgent(),
      backendId,
      registryId: "grok",
      name: "Grok",
      launchDescriptor: {
        backendId,
        registryId: "grok",
        distributionKind: "local",
        command: "grok",
        args: ["acp"],
        env: {},
      },
    };
    const adapter = createTestAcpBackendAdapter({
      acpAgentStore: {
        getInstalledAgent: () => agent,
        listInstalledAgents: () => [agent],
        upsertInstalledAgent: vi.fn(),
      },
      acpSessionStore: {
        listSessions: () => sessions,
        getSession: (_backendId, sessionId) =>
          sessions.find((session) => session.sessionId === sessionId),
        upsertSession: (metadata) => {
          const index = sessions.findIndex(
            (session) => session.sessionId === metadata.sessionId,
          );
          if (index >= 0) {
            sessions[index] = metadata;
          } else {
            sessions.push(metadata);
          }
        },
      },
      captureStores: [],
      createAcpTransport: () => transport,
      emit: async (event) => {
        events.push(event);
      },
      handleServerRequest: async () => ({ decision: "accept" }),
    });

    const client = await adapter.getClient(backendId, "full-access");
    const session = await client.startSession({
      cwd: "/repo",
      executionMode: "full-access",
      acpRuntime: { currentModelId: "grok-4.5-build" },
    });
    const responseCompleted = (usage: Record<string, number>) => ({
      sessionUpdate: "response_completed",
      stop_reason: "tool_use",
      usage: {
        cache_creation_input_tokens: 0,
        reasoning_tokens: 0,
        ...usage,
      },
    });
    const liveTotalsFor = (turnId: string) =>
      events
        .filter(
          (event) =>
            event.notification.method === "thread/tokenUsage/updated"
            && "turnId" in event.notification.params
            && event.notification.params.turnId === turnId,
        )
        .flatMap((event) => {
          const usage = (
            event.notification.params as {
              tokenUsage?: Record<string, unknown>;
            }
          ).tokenUsage;
          const total = usage?.total_token_usage as
            | { input_tokens?: number }
            | undefined;
          return total ? [total.input_tokens] : [];
        });

    client.startPrompt({
      sessionId: session.sessionId,
      prompt: "First turn",
      turnId: "turn-one",
    });
    // Assistant text is what makes the prompt count as answered, which is what
    // lets the turn finish cleanly. No `_meta.usage`, so it adds no envelope.
    transport.emitSessionUpdate(session.sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "First answer." },
    });
    transport.emitSessionUpdate(
      session.sessionId,
      responseCompleted({
        input_tokens: 100,
        cache_read_input_tokens: 900,
        output_tokens: 10,
      }),
    );
    transport.emitSessionUpdate(
      session.sessionId,
      responseCompleted({
        input_tokens: 200,
        cache_read_input_tokens: 1_800,
        output_tokens: 20,
      }),
    );
    await vi.waitFor(() => {
      expect(liveTotalsFor("turn-one")).toEqual([1_000, 3_000]);
    });
    // The client ends its tracked turn when the `session/prompt` request
    // resolves, which is also what makes the adapter emit `turn/completed`.
    // Wait for that rather than firing a synthetic `turn_finished`, or the
    // next prompt races the first turn's teardown.
    await vi.waitFor(() => {
      expect(
        events.some(
          (event) => event.notification.method === "turn/completed",
        ),
      ).toBe(true);
    });

    client.startPrompt({
      sessionId: session.sessionId,
      prompt: "Second turn",
      turnId: "turn-two",
    });
    transport.emitSessionUpdate(session.sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Second answer." },
    });
    transport.emitSessionUpdate(
      session.sessionId,
      responseCompleted({
        input_tokens: 50,
        cache_read_input_tokens: 450,
        output_tokens: 5,
      }),
    );

    // Turn two starts from its own zero rather than continuing turn one's
    // 3,000 — each turn's usage line reports that turn's spend.
    await vi.waitFor(() => {
      expect(liveTotalsFor("turn-two")).toEqual([500]);
    });
    expect(liveTotalsFor("turn-one")).toEqual([1_000, 3_000]);

    await adapter.close();
  });

  it("uses separate live assistant item ids for ACP text separated by tools", async () => {
    const backendId = "acp:kimi" as AcpBackendId;
    const transport = new FakeAcpAgentTransport();
    const events: AgentEvent[] = [];
    const sessions: AcpSessionMetadata[] = [];
    const agent: AcpInstalledAgentRecord = {
      ...buildInstalledAgent(),
      backendId,
      registryId: "kimi",
      name: "Kimi Code CLI",
      launchDescriptor: {
        backendId,
        registryId: "kimi",
        distributionKind: "local",
        command: "kimi",
        args: ["acp"],
        env: {},
      },
    };
    const adapter = createTestAcpBackendAdapter({
      acpAgentStore: {
        getInstalledAgent: () => agent,
        listInstalledAgents: () => [agent],
        upsertInstalledAgent: vi.fn(),
      },
      acpSessionStore: {
        listSessions: () => sessions,
        getSession: (_backendId, sessionId) =>
          sessions.find((session) => session.sessionId === sessionId),
        upsertSession: (metadata) => {
          const index = sessions.findIndex(
            (session) => session.sessionId === metadata.sessionId,
          );
          if (index >= 0) {
            sessions[index] = metadata;
          } else {
            sessions.push(metadata);
          }
        },
      },
      captureStores: [],
      createAcpTransport: () => transport,
      emit: async (event) => {
        events.push(event);
      },
      handleServerRequest: async () => ({ decision: "accept" }),
    });

    const client = await adapter.getClient(backendId);
    const session = await client.startSession({
      cwd: "/repo",
      executionMode: "default",
    });
    client.startPrompt({
      sessionId: session.sessionId,
      prompt: "does it build?",
      turnId: "turn-1",
    });

    transport.emitSessionUpdate(session.sessionId, {
      session_update: "agent_thought_chunk",
      content: { type: "text", text: "I will inspect the scripts." },
    });
    transport.emitSessionUpdate(session.sessionId, {
      session_update: "tool_call",
      tool_call_id: "tool-1",
      title: "cat package.json",
      status: "completed",
    });
    transport.emitSessionUpdate(session.sessionId, {
      session_update: "agent_thought_chunk",
      content: { type: "text", text: "Now I will run the build." },
    });

    await vi.waitFor(() => {
      expect(
        events
          .filter(
            (event) => event.notification.method === "item/reasoning/textDelta",
          )
          .map((event) =>
            event.notification.method === "item/reasoning/textDelta"
              ? event.notification.params.itemId
              : undefined,
          ),
      ).toEqual(["reasoning:turn-1:0", "reasoning:turn-1:1"]);
    });
    expect(
      events.filter(
        (event) => event.notification.method === "item/agentMessage/delta",
      ),
    ).toEqual([]);

    await adapter.close();
  });

  // Settings saved new environment rows and probed with them while a process
  // started under the old rows was still coming up. That process's reply
  // must not leave the old rows' menus looking like the new rows' probe.
  it("re-probes when a process started under other environment rows reports capabilities", async () => {
    const backendId = "acp:kimi" as AcpBackendId;
    const initialized = Promise.withResolvers<unknown>();
    const transport = new FakeAcpAgentTransport();
    const fakeRequest = transport.request.bind(transport);
    const initializing = Promise.withResolvers<void>();
    transport.request = async (method, params, timeoutMs) => {
      if (method !== "initialize") return await fakeRequest(method, params, timeoutMs);
      initializing.resolve();
      return await initialized.promise;
    };
    let revision = "rev-old";
    let stored: AcpInstalledAgentRecord = {
      ...buildInstalledAgent(),
      backendId,
      registryId: "kimi",
      name: "Kimi Code CLI",
      launchDescriptor: { backendId, registryId: "kimi", distributionKind: "local", command: "kimi", args: ["acp"], env: {} },
    };
    const adapter = createTestAcpBackendAdapter({
      acpAgentStore: {
        getInstalledAgent: () => stored,
        listInstalledAgents: () => [stored],
        upsertInstalledAgent: (record: AcpInstalledAgentRecord) => { stored = record; },
      },
      acpSessionStore: { listSessions: () => [], getSession: () => undefined, upsertSession: vi.fn() },
      captureStores: [],
      createAcpTransport: () => transport,
      providerEnvRevision: () => revision,
      emit: async () => {},
      handleServerRequest: async () => ({ decision: "accept" }),
    });
    try {
      const client = adapter.getClient(backendId);
      await initializing.promise;
      // Settings saves new rows and probes with them.
      revision = "rev-new";
      stored = { ...stored, providerEnvRevision: "rev-new", lastDiscoveredAt: Date.now() };
      initialized.resolve({
        protocolVersion: 1,
        models: { currentModelId: "old-rows-model", availableModels: [{ modelId: "old-rows-model", name: "Old rows" }] },
      });
      await client;
      expect(shouldReprobeAcpCapabilities(stored, stored.version, Date.now(), { providerEnvRevision: "rev-new" })).toBe(true);
    } finally {
      await adapter.close();
    }
  });

  it("emits a backend update when ACP runtime capabilities are discovered", async () => {
    const backendId = "acp:kimi" as AcpBackendId;
    const transport = new FakeAcpAgentTransport({
      initialize: {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
        },
        models: {
          currentModelId: "kimi-code/kimi-for-coding,thinking",
          availableModels: [
            {
              modelId: "kimi-code/kimi-for-coding,thinking",
              name: "kimi-for-coding (thinking)",
            },
          ],
        },
      },
    });
    const events: AgentEvent[] = [];
    const agent: AcpInstalledAgentRecord = {
      ...buildInstalledAgent(),
      backendId,
      registryId: "kimi",
      name: "Kimi Code CLI",
      launchDescriptor: {
        backendId,
        registryId: "kimi",
        distributionKind: "local",
        command: "kimi",
        args: ["acp"],
        env: {},
      },
    };
    const adapter = createTestAcpBackendAdapter({
      acpAgentStore: {
        getInstalledAgent: () => agent,
        listInstalledAgents: () => [agent],
        upsertInstalledAgent: vi.fn(),
      },
      acpSessionStore: {
        listSessions: () => [],
        getSession: () => undefined,
        upsertSession: vi.fn(),
      },
      captureStores: [],
      createAcpTransport: () => transport,
      emit: async (event) => {
        events.push(event);
      },
      handleServerRequest: async () => ({ decision: "accept" }),
    });

    await adapter.getClient(backendId);

    expect(events).toContainEqual({
      backend: backendId,
      notification: {
        method: "backend/acpRuntimeCapabilities/updated",
        params: {
          backend: backendId,
        },
      },
    });

    await adapter.close();
  });

  it("does not make a thread newly active when session/load refreshes ACP runtime", async () => {
    const backendId = "acp:grok" as AcpBackendId;
    const transport = new FakeAcpAgentTransport({
      initialize: {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
        },
      },
      "session/load": {
        models: {
          currentModelId: "grok-4.5",
          availableModels: [{ modelId: "grok-4.5" }],
        },
      },
    });
    const sessions: AcpSessionMetadata[] = [
      {
        backendId,
        sessionId: "session-1",
        title: "Grok session",
        cwd: "/repo",
        createdAt: 900,
        updatedAt: 950,
        executionMode: "default",
        status: "idle",
      },
    ];
    const agent: AcpInstalledAgentRecord = {
      ...buildInstalledAgent(),
      backendId,
      registryId: "grok",
      name: "Grok",
      launchDescriptor: {
        backendId,
        registryId: "grok",
        distributionKind: "local",
        command: "grok",
        args: [],
        env: {},
      },
    };
    const adapter = createTestAcpBackendAdapter({
      acpAgentStore: {
        getInstalledAgent: () => agent,
        listInstalledAgents: () => [agent],
        upsertInstalledAgent: vi.fn(),
      },
      acpSessionStore: {
        listSessions: () => sessions,
        getSession: (_backend, sessionId) =>
          sessions.find((session) => session.sessionId === sessionId),
        upsertSession: (metadata) => {
          const index = sessions.findIndex(
            (session) => session.sessionId === metadata.sessionId,
          );
          sessions[index] = metadata;
        },
      },
      captureStores: [],
      createAcpTransport: () => ({
        request: async (method, params, timeoutMs) => {
          if (method === "session/load") {
            transport.emitSessionUpdate("session-1", {
              kind: "current_mode_update",
              currentModeId: "yolo",
            });
          }
          return await transport.request(method, params, timeoutMs);
        },
        notify: async (method, params) => await transport.notify(method, params),
        close: async () => await transport.close(),
        onNotification: (listener) => transport.onNotification(listener),
        onRequest: (listener) => transport.onRequest(listener),
      }),
      emit: vi.fn(async () => undefined),
      handleServerRequest: vi.fn(async () => ({ decision: "accept" })),
    });

    const client = await adapter.getClient(backendId);
    await client.loadSession(sessions[0]!);
    expect(transport.requests.map((request) => request.method)).toEqual([
      "initialize",
      "session/load",
    ]);

    await vi.waitFor(() => {
      expect(sessions[0]).toMatchObject({
        acpRuntime: {
          currentModelId: "grok-4.5",
          currentModeId: "yolo",
        },
        updatedAt: 950,
      });
    });
    await adapter.close();
  });

  it("does not emit live tool notifications while replaying session/load history", async () => {
    const backendId = "acp:grok" as AcpBackendId;
    const transport = new FakeAcpAgentTransport({
      initialize: {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
        },
      },
    });
    const events: AgentEvent[] = [];
    const sessions: AcpSessionMetadata[] = [
      {
        backendId,
        sessionId: "session-1",
        title: "Grok session",
        cwd: "/repo",
        createdAt: 900,
        updatedAt: 950,
        executionMode: "default",
        status: "idle",
        hasConversationHistory: true,
      },
    ];
    const agent: AcpInstalledAgentRecord = {
      ...buildInstalledAgent(),
      backendId,
      registryId: "grok",
      name: "Grok",
      launchDescriptor: {
        backendId,
        registryId: "grok",
        distributionKind: "local",
        command: "grok",
        args: [],
        env: {},
      },
    };
    const adapter = createTestAcpBackendAdapter({
      acpAgentStore: {
        getInstalledAgent: () => agent,
        listInstalledAgents: () => [agent],
        upsertInstalledAgent: vi.fn(),
      },
      acpSessionStore: {
        listSessions: () => sessions,
        getSession: (_backend, sessionId) =>
          sessions.find((session) => session.sessionId === sessionId),
        upsertSession: (metadata) => {
          sessions[0] = metadata;
        },
      },
      captureStores: [],
      createAcpTransport: () => ({
        request: async (method, params, timeoutMs) => {
          if (method === "session/load") {
            transport.emitSessionUpdate("session-1", {
              session_update: "tool_call",
              tool_call_id: "tool-1",
              title: "Read README.md",
              kind: "read",
              status: "in_progress",
            });
            transport.emitSessionUpdate("session-1", {
              session_update: "tool_call_update",
              tool_call_id: "tool-1",
              title: "Read README.md",
              kind: "read",
              status: "completed",
            });
          }
          return await transport.request(method, params, timeoutMs);
        },
        notify: async (method, params) => await transport.notify(method, params),
        close: async () => await transport.close(),
        onNotification: (listener) => transport.onNotification(listener),
        onRequest: (listener) => transport.onRequest(listener),
      }),
      emit: async (event) => {
        events.push(event);
      },
      handleServerRequest: vi.fn(async () => ({ decision: "accept" })),
    });

    const client = await adapter.getClient(backendId);
    const replay = await client.loadSession(sessions[0]!);

    expect(replay.entries).toEqual([
      expect.objectContaining({
        type: "activity",
        id: "tool-1",
        createdAt: expect.any(Number),
        status: "completed",
      }),
    ]);
    expect(
      events.filter((event) =>
        event.notification.method === "item/started"
        || event.notification.method === "item/completed",
      ),
    ).toEqual([]);

    await adapter.close();
  });

  it("retains fallback rollout history until provider replay is verified", async () => {
    for (const registryId of ["grok", "qwen", "kimi"] as const) {
      const backendId = `acp:${registryId}` as AcpBackendId;
      const appendUpdate = vi.fn();
      const transport = new FakeAcpAgentTransport();
      const sessions: AcpSessionMetadata[] = [];
      const agent: AcpInstalledAgentRecord = {
        ...buildInstalledAgent(),
        backendId,
        registryId,
        name: registryId,
        launchDescriptor: {
          backendId,
          registryId,
          distributionKind: "local",
          command: registryId,
          args: [],
          env: {},
        },
      };
      const adapter = createTestAcpBackendAdapter({
        acpAgentStore: {
          getInstalledAgent: () => agent,
          listInstalledAgents: () => [agent],
          upsertInstalledAgent: vi.fn(),
        },
        acpRolloutStore: {
          appendUpdate,
          readUpdates: vi.fn(() => []),
          readReplay: vi.fn(() => ({
            entries: [],
            messages: [],
            pagination: {
              supportsPagination: false,
              hasPreviousPage: false,
            },
          })),
        },
        acpSessionStore: {
          listSessions: () => sessions,
          getSession: (_backend, sessionId) =>
            sessions.find((session) => session.sessionId === sessionId),
          upsertSession: (metadata) => {
            const index = sessions.findIndex(
              (session) => session.sessionId === metadata.sessionId,
            );
            if (index >= 0) {
              sessions[index] = metadata;
            } else {
              sessions.push(metadata);
            }
          },
        },
        captureStores: [],
        createAcpTransport: () => transport,
        discoverLocalAcpAgents: async () => [],
        emit: vi.fn(async () => undefined),
        handleServerRequest: vi.fn(async () => ({ decision: "accept" })),
      });

      const client = await adapter.getClient(backendId);
      const session = await client.startSession({
        cwd: "/repo",
        executionMode: "default",
      });
      client.startPrompt({
        sessionId: session.sessionId,
        prompt: "Tell me about this project",
        turnId: "turn-1",
      });
      await vi.waitFor(() => {
        expect(
          transport.requests.some((request) => request.method === "session/prompt"),
        ).toBe(true);
      });

      expect(appendUpdate).toHaveBeenCalled();
      await adapter.close();
    }
  });

  it("adds Grok billing metadata from an active ACP connection", async () => {
    const backendId = "acp:grok" as AcpBackendId;
    const transport = new FakeAcpAgentTransport({
      initialize: {
        protocolVersion: 1,
        agentInfo: {
          name: "Grok",
          version: "0.2.113",
        },
      },
      "_x.ai/billing": {
        config: {
          creditUsagePercent: 42.5,
          currentPeriod: {
            type: "USAGE_PERIOD_TYPE_WEEKLY",
            end: "2099-08-03T00:00:00Z",
          },
        },
        subscription_tier: "SuperGrok Heavy",
      },
    });
    const agent: AcpInstalledAgentRecord = {
      ...buildInstalledAgent(),
      backendId,
      registryId: "grok",
      name: "Grok",
      launchDescriptor: {
        backendId,
        registryId: "grok",
        distributionKind: "local",
        command: "grok",
        args: ["agent", "stdio"],
        env: {},
      },
    };
    const emit = vi.fn(async () => undefined);
    const adapter = createTestAcpBackendAdapter({
      acpAgentStore: {
        getInstalledAgent: () => agent,
        listInstalledAgents: () => [agent],
        upsertInstalledAgent: vi.fn(),
      },
      acpSessionStore: {
        listSessions: () => [],
        getSession: () => undefined,
        upsertSession: vi.fn(),
      },
      captureStores: [],
      createAcpTransport: () => transport,
      discoverLocalAcpAgents: async () => [],
      emit,
      handleServerRequest: async () => ({ decision: "accept" }),
      isAcpAgentEnabled: () => true,
    });

    await adapter.getClient(backendId);
    const [initialSummary] = await adapter.describeInstalledBackends();
    expect(initialSummary?.account).toBeUndefined();

    await vi.waitFor(() => {
      expect(emit).toHaveBeenCalledWith({
        backend: backendId,
        notification: {
          method: "backend/providerStatus/updated",
          params: { backend: backendId },
        },
      });
    });
    const [summary] = await adapter.describeInstalledBackends();

    expect(summary).toMatchObject({
      account: {
        type: "provider",
        label: "Grok account",
        planType: "SuperGrok Heavy",
      },
      rateLimits: [
        {
          name: "Weekly limit",
          usedPercent: 42.5,
          resetAt: Date.parse("2099-08-03T00:00:00Z"),
        },
      ],
    });
    expect(transport.requests).toContainEqual({
      method: "_x.ai/billing",
      params: {},
      timeoutMs: 20_000,
    });
    expect(
      transport.requests.filter((request) => request.method === "_x.ai/billing"),
    ).toHaveLength(1);

    await adapter.close();
  });

  it.each([
    { legacy: false, thirdPartyUsed: 100 },
    { legacy: true, thirdPartyUsed: 0 },
    { legacy: true, thirdPartyUsed: 100 },
  ])("recovers only matching durable holds on an explicit quota read ($legacy, $thirdPartyUsed)", async ({ legacy, thirdPartyUsed }) => {
    const agent = buildAntigravityQuotaAgent("/fake/agy");
    const backend = agent.backendId;
    const until = Date.now() + 604_800_000;
    const deadlines = legacy ? [{ backend, until }] : [
      { backend, until, pool: "gemini" }, { backend, until, pool: "claude-gpt" },
    ];
    let raw = JSON.stringify({ deadlines });
    const adapter = createTestAcpBackendAdapter({
      captureStores: [],
      acpAgentStore: { getInstalledAgent: () => agent, listInstalledAgents: () => [agent], upsertInstalledAgent: vi.fn() },
      quotaHoldStorage: { read: () => raw, update: (fn) => { raw = fn(raw) ?? raw; } },
      readAntigravityUsage: async () => ({ rateLimits: [
        { name: "Weekly Gemini limit", limitId: "gemini-weekly", usedPercent: 20 },
        { name: "Weekly Claude/GPT limit", limitId: "3p-weekly", usedPercent: thirdPartyUsed },
      ] }),
      emit: async () => {}, handleServerRequest: async () => ({}),
    });
    try {
      expect((await adapter.describeInstalledBackends())[0]?.quotaHeldUntil).toBe(until);
      const [summary] = await adapter.describeInstalledBackends(true);
      expect(summary?.quotaHeldUntilByPool?.gemini).toBeUndefined();
      expect(summary?.quotaHeldUntilByPool?.["claude-gpt"]).toBe(thirdPartyUsed < 100 ? undefined : until);
      expect(JSON.parse(raw).deadlines).toEqual(thirdPartyUsed < 100 ? [] : [{ backend, until, pool: "claude-gpt" }]);
      expect(() => adapter.assertQuotaAvailable(backend, undefined, "gemini-4-neon")).not.toThrow();
      expect(adapter.quotaHeldUntil(backend, undefined, "claude-sonnet-5-5")).toBe(thirdPartyUsed < 100 ? undefined : until);
    } finally {
      await adapter.close();
    }
  });

  it("keeps an unreadable reported weekly window from clearing its pool", async () => {
    const agent = buildAntigravityQuotaAgent("/fake/agy");
    const backend = agent.backendId;
    const until = Date.now() + 60_000;
    let raw = JSON.stringify({ deadlines: ["gemini", "claude-gpt"].map(pool => ({ backend, until, pool })) });
    const adapter = createTestAcpBackendAdapter({
      captureStores: [],
      acpAgentStore: { getInstalledAgent: () => agent, listInstalledAgents: () => [agent], upsertInstalledAgent: vi.fn() },
      quotaHoldStorage: { read: () => raw, update: fn => { raw = fn(raw) ?? raw; } },
      readAntigravityUsage: async () => normalizeAntigravityUsageStatus({
        status: "SUCCESS", command: { name: "usage", data: { groups: [
          { name: "Gemini Models", buckets: [
            { id: "gemini-5h", window: "5h", remaining_fraction: 1 },
            { id: "gemini-weekly", window: "weekly" },
          ] },
          { name: "Claude and GPT models", buckets: [{ id: "3p-5h", window: "5h", remaining_fraction: 1 }] },
        ] } },
      }),
      emit: async () => {}, handleServerRequest: async () => ({}),
    });
    try {
      const [summary] = await adapter.describeInstalledBackends(true);
      expect(summary?.quotaHeldUntilByPool).toEqual({ gemini: until });
      expect(adapter.quotaHeldUntil(backend, undefined, "gemini-4-neon")).toBe(until);
      expect(adapter.quotaHeldUntil(backend, undefined, "claude-sonnet-5-5")).toBeUndefined();
    } finally {
      await adapter.close();
    }
  });

  it("routes Grok startup health to its app thread and publishes one catalog write per wire change", async () => {
    vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
    const root = await mkdtemp(path.join(os.tmpdir(), "pwragent-grok-wire-"));
    const db = StateDb.open(path.join(root, "state.db"));
    const store = new AcpAgentStore(db);
    const backendId = "acp:grok";
    store.upsertInstalledAgent({
      ...buildInstalledAgent(), backendId, registryId: "grok",
      launchDescriptor: { backendId, registryId: "grok", distributionKind: "local", command: "/fake/grok", args: [], env: {} },
    });
    const events: AgentEvent[] = [];
    const sessions = new Map<string, AcpSessionMetadata>();
    const transport = new FakeAcpAgentTransport();
    const adapter = createTestAcpBackendAdapter({
      captureStores: [], acpAgentStore: store,
      acpSessionStore: {
        getSession: (_backend, id) => sessions.get(id), listSessions: () => [...sessions.values()],
        upsertSession: row => { sessions.set(row.sessionId, row); },
      },
      createAcpTransport: () => transport, emit: async event => { events.push(event); },
      handleServerRequest: async () => ({}),
    });
    try {
      const client = await adapter.getClient(backendId);
      const health = (sessionId: string, status: string) => transport.emitNotification("_x.ai/mcp/server_status", {
        sessionId, name: "workspace-tools", source: "local", status, reason: "handshake_failed", tools: null,
      });
      const request = transport.request.bind(transport);
      vi.spyOn(transport, "request").mockImplementation(async (method, params, timeout) => {
        if (method !== "session/new") return await request(method, params, timeout);
        health("wire", "initializing");
        health("wire", "unavailable");
        health("unrelated", "ready");
        return { sessionId: "wire" };
      });
      await client.startSession({ sessionId: "app", executionMode: "default" });
      health("wire", "ready");
      expect(events.flatMap(({ notification }) => notification.method === "mcpServer/startupStatus/updated"
        ? [[notification.params.threadId, notification.params.name, notification.params.status]] : [])).toEqual([
        ["app", "workspace-tools", "failed"], ["app", "workspace-tools", "ready"],
      ]);
      const { writes } = await measureSqliteWrites(async () => {
        for (let i = 0; i < 32; i++) transport.emitNotification("_x.ai/models/update", {
          currentModelId: "grok-b", availableModels: [{ modelId: "grok-b", name: "B" }],
        });
      });
      expect(adapter.getLaunchpadOptions(backendId)?.models?.map(model => model.id)).toEqual(["grok-b"]);
      expectSqliteWriteBudget({ scenario: "grok-wire-model-catalog", writes,
        note: "One changed model menu and 31 duplicate Grok pushes. Session setup excluded." });
      transport.emitNotification("_x.ai/models/update", { availableModels: [{}] });
      expect(adapter.getLaunchpadOptions(backendId)?.models?.map(model => model.id)).toEqual(["grok-b"]);
      transport.emitNotification("_x.ai/models/update", { availableModels: [] });
      expect(adapter.getLaunchpadOptions(backendId)?.models).toEqual([]);
      transport.emitNotification("_x.ai/task_completed", { sessionId: "wire", update: {
        sessionUpdate: "task_completed", task_snapshot: { task_id: "bg", description: "Check", exit_code: 7, completed: true },
      } });
      await vi.waitFor(() => expect(events).toContainEqual(expect.objectContaining({
        notification: { method: "item/completed", params: {
          threadId: "app", item: expect.objectContaining({ id: "acp-task:app:bg", status: "failed" }),
        } },
      })));
    } finally {
      await adapter.close();
      db.close();
      await rm(root, { recursive: true, force: true });
      vi.unstubAllEnvs();
    }
  });

  it.each(["new model", "unknown model", "sparse reply", "sparse probe", "shutdown"])("bounds Antigravity catalog discovery on a fresh runtime (%s)", async (trigger) => {
    const agent = buildAntigravityQuotaAgent("/fake/agy");
    agent.lastDiscoveredAt = Date.now();
    vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
    const root = await mkdtemp(path.join(os.tmpdir(), "pwragent-agy-catalog-"));
    const db = StateDb.open(path.join(root, "state.db"));
    const store = new AcpAgentStore(db);
    store.upsertInstalledAgent(agent);
    const current = "gemini-4-neon";
    const added = "gemini-4-hydrogen";
    const retired = "gemini-4-argon";
    const later: string[] = [];
    const unknownModel = trigger === "unknown model" || trigger === "sparse reply";
    const ids = unknownModel ? [current] : [current, added, retired];
    const sessionReply = { sessionId: "catalog", configOptions: [{
      id: "model", name: "Model", category: "model", type: "select", currentValue: current,
      options: ids.map(value => ({ value, name: value })),
    }] };
    const transport = new FakeAcpAgentTransport({ "session/new": sessionReply });
    const request = transport.request.bind(transport);
    vi.spyOn(transport, "request").mockImplementation(async (method, params, timeout) => {
      if (method === "session/set_config_option") {
        if (params?.value === current) return { configOptions: [{
          ...sessionReply.configOptions[0], options: [current, added, ...later].map(value => ({ value, name: value })),
        }] };
        throw new Error("Unknown model: gemini-3.8-flash");
      }
      return await request(method, params, timeout);
    });
    const finish = Promise.withResolvers<void>();
    const probe = vi.fn(async (record: AcpInstalledAgentRecord, _canProbe: () => boolean, signal: AbortSignal) => {
      await finish.promise;
      signal.throwIfAborted();
      if (trigger === "sparse probe") return { ...record, runtimeCapabilities: {
        schemaVersion: 1 as const, status: "discovered" as const, protocolVersion: 2,
      } };
      return { ...record, runtimeCapabilities: {
        ...record.runtimeCapabilities!, models: { currentModelId: current, availableModels: [
          { id: current }, ...(trigger === "new model" && !later.length ? [{ id: retired }] : []), { id: added, supportsReasoning: true, reasoningEfforts: ["low", "high"] },
          ...later.map(id => ({ id, supportsReasoning: true, reasoningEfforts: ["high"] })),
        ] }, configOptions: undefined,
      } };
    });
    const sessions = new Map<string, AcpSessionMetadata>();
    const adapter = createTestAcpBackendAdapter({
      captureStores: [],
      acpAgentStore: store,
      acpSessionStore: {
        getSession: (_backend, id) => sessions.get(id), listSessions: () => [...sessions.values()],
        upsertSession: row => { sessions.set(row.sessionId, row); },
      },
      createAcpTransport: () => transport, probeAcpRuntimeCapabilities: probe,
      emit: async () => {}, handleServerRequest: async () => ({}),
    });
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    try {
      const client = await adapter.getClient(agent.backendId);
      const session = await client.startSession({ executionMode: "default" });
      expect(probe).toHaveBeenCalledTimes(unknownModel ? 0 : 1);
      const attempts = trigger === "unknown model" ? 1 : 3;
      for (let retry = 0; retry < attempts; retry++) {
        await expect(client.setRuntimeOption?.({
          sessionId: session.sessionId, source: "model", optionId: "model", value: "gemini-3.8-flash",
        })).rejects.toThrow("Unknown model");
      }
      expect(probe).toHaveBeenCalledTimes(1);
      if (trigger === "shutdown") {
        const closing = adapter.close();
        expect(probe.mock.calls[0]?.[2].aborted).toBe(true);
        finish.resolve();
        await closing;
        expect(store.getInstalledAgent(agent.backendId)?.lastDiscoveredAt).toBe(agent.lastDiscoveredAt);
        return;
      }
      if (trigger === "sparse reply") {
        await client.loadSession({ ...session, sessionId: "sparse-load" });
        expect(transport.requests.some(({ method }) => method === "session/load")).toBe(true);
      } else if (trigger !== "unknown model") {
        await client.setRuntimeOption?.({ sessionId: session.sessionId, source: "model", optionId: "model", value: current });
      }
      const { writes } = await measureSqliteWrites(async () => {
        finish.resolve();
        await new Promise<void>(resolve => setImmediate(resolve));
      });
      expectSqliteWriteBudget({
        scenario: "antigravity-catalog-reprobe",
        note: "One catalog publication after overlapping drift signals. Session setup excluded.",
        writes,
      });
      const models = adapter.getLaunchpadOptions(agent.backendId)?.models;
      expect(models?.map(model => model.id)).toEqual([current, added]);
      if (trigger === "sparse probe") {
        expect(store.getInstalledAgent(agent.backendId)?.runtimeCapabilities?.protocolVersion).toBe(2);
        return;
      }
      expect(models?.find(model => model.id === added)?.reasoningEfforts)
        .toEqual(["low", "high"]);
      await expect(client.setRuntimeOption?.({
        sessionId: session.sessionId, source: "model", optionId: "model", value: "gemini-3.8-flash",
      })).rejects.toThrow("Unknown model");
      expect(probe).toHaveBeenCalledOnce();
      if (unknownModel) {
        await vi.advanceTimersByTimeAsync(5 * 60_000);
        expect(probe).toHaveBeenCalledTimes(2);
        await vi.advanceTimersByTimeAsync(5 * 60_000);
        expect(probe).toHaveBeenCalledTimes(2);
      }
      if (trigger === "new model") {
        later.push("gemini-4-carbon");
        await client.setRuntimeOption?.({ sessionId: session.sessionId, source: "model", optionId: "model", value: current });
        await vi.advanceTimersByTimeAsync(5 * 60_000 - 1);
        expect(probe).toHaveBeenCalledOnce();
        await vi.advanceTimersByTimeAsync(1);
        expect(probe).toHaveBeenCalledTimes(2);
        expect(adapter.getLaunchpadOptions(agent.backendId)?.models?.find(model => model.id === later[0])?.reasoningEfforts)
          .toEqual(["high"]);
      }
    } finally {
      finish.resolve();
      await adapter.close();
      vi.useRealTimers();
      db.close();
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("publishes Antigravity quota on explicit refresh before any ACP session starts", async () => {
    const agent = buildAntigravityQuotaAgent("/fake/agy");
    const reading = Promise.withResolvers<{ rateLimits: BackendRateLimitSummary[] }>();
    const readAntigravityUsage = vi.fn(() => reading.promise);
    const emit = vi.fn(async () => undefined);
    const createAcpClient = vi.fn(() => { throw new Error("Quota started an ACP client"); });
    const adapter = createTestAcpBackendAdapter({
      captureStores: [],
      acpAgentStore: {
        getInstalledAgent: () => agent,
        listInstalledAgents: () => [agent],
        upsertInstalledAgent: vi.fn(),
      },
      createAcpClient,
      readAntigravityUsage,
      emit,
      handleServerRequest: async () => ({}),
    });
    try {
      expect((await adapter.describeInstalledBackends())[0]?.rateLimits).toBeUndefined();
      expect(readAntigravityUsage).not.toHaveBeenCalled();
      const first = adapter.describeInstalledBackends(true);
      const second = adapter.describeInstalledBackends(true);
      await vi.waitFor(() => expect(readAntigravityUsage)
        .toHaveBeenCalledExactlyOnceWith(agent.launchDescriptor, expect.any(AbortSignal)));
      expect(createAcpClient).not.toHaveBeenCalled();
      const rateLimits = [
        { name: "Weekly Gemini limit", limitId: "gemini-weekly", usedPercent: 20 },
        { name: "Weekly Claude/GPT limit", limitId: "3p-weekly", usedPercent: 45 },
      ];
      reading.resolve({ rateLimits });
      expect((await first)[0]?.rateLimits).toEqual(rateLimits);
      expect((await second)[0]?.rateLimits).toEqual(rateLimits);
      await vi.waitFor(() => expect(emit).toHaveBeenCalledWith({
        backend: agent.backendId,
        notification: { method: "backend/providerStatus/updated", params: { backend: agent.backendId } },
      }));
      expect((await adapter.describeInstalledBackends())[0]?.rateLimits).toEqual(rateLimits);
    } finally {
      reading.resolve({ rateLimits: [] });
      await adapter.close();
    }
  });

  it("lets the admitted owner read immediately after a different owner was refused", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pwragent-test-agy-admission-"));
    onTestFinished(async () => { await rm(root, { recursive: true, force: true }); });
    const agent = buildAntigravityQuotaAgent("/fake/agy");
    const readAntigravityUsage = vi.fn(async () => ({ rateLimits: [] }));
    const denied = Promise.withResolvers<void>();
    const makeOwner = (assertOwnerAdmission?: () => void) => createTestAcpBackendAdapter({
      antigravityUsageRoot: root,
      captureStores: [],
      acpAgentStore: {
        getInstalledAgent: () => agent,
        listInstalledAgents: () => [agent],
        upsertInstalledAgent: vi.fn(),
      },
      assertOwnerAdmission,
      readAntigravityUsage,
      emit: async () => {},
      handleServerRequest: async () => ({}),
    });
    const first = makeOwner(() => {
      denied.resolve();
      throw new Error("Another owner holds the lease");
    });
    const second = makeOwner();
    try {
      await first.describeInstalledBackends(true);
      await denied.promise;
      const [closed] = await Promise.allSettled([first.close()]);
      expect(readAntigravityUsage).not.toHaveBeenCalled();
      await second.describeInstalledBackends(true);
      await vi.waitFor(() => expect(readAntigravityUsage).toHaveBeenCalledOnce());
      expect(closed?.status).toBe("fulfilled");
    } finally {
      await Promise.allSettled([first.close(), second.close()]);
    }
  });

  it("binds Antigravity quota to the account selected when each probe starts", async () => {
    const group = fc.option(fc.uuid(), { nil: undefined });
    await fc.assert(fc.asyncProperty(group, group, async (first, second) => {
      fc.pre(first !== second);
      const clock = vi.spyOn(Date, "now").mockReturnValue(1_800_000_000_000);
      const agent = buildAntigravityQuotaAgent("/fake/agy");
      const started = Promise.withResolvers<void>();
      const initial = Promise.withResolvers<{ rateLimits: BackendRateLimitSummary[] }>();
      const weekly = { name: "Weekly Gemini limit", limitId: "gemini", usedPercent: 20 };
      const readAntigravityUsage = vi.fn()
        .mockImplementationOnce(() => {
          started.resolve();
          return initial.promise;
        })
        .mockResolvedValueOnce({ rateLimits: [weekly] });
      let accountKey = first;
      const adapter = createTestAcpBackendAdapter({
        captureStores: [],
        acpAgentStore: {
          getInstalledAgent: () => agent,
          listInstalledAgents: () => [agent],
          upsertInstalledAgent: vi.fn(),
        },
        readAntigravityUsage,
        emit: async () => {},
        handleServerRequest: async () => ({}),
        resolveAntigravityUsageAccountKey: () => accountKey,
      });
      try {
        const requested = adapter.describeInstalledBackends(true);
        await started.promise;
        accountKey = second;
        initial.resolve({ rateLimits: [weekly, { ...weekly, name: "Weekly Claude/GPT limit", limitId: "claude-gpt" }] });
        await requested;
        expect(adapter.limitObservation(agent.backendId)?.accountKey).toBe(first);
        expect((await adapter.describeInstalledBackends())[0]?.rateLimitsObservedAt).toBe(1_800_000_000_000);

        clock.mockReturnValue(1_800_000_900_000);
        await adapter.describeInstalledBackends(true);
        const next = adapter.limitObservation(agent.backendId);
        expect(next?.accountKey).toBe(second);
        expect(next?.limits.map((limit) => limit.limitId)).toEqual(["gemini"]);
        expect((await adapter.describeInstalledBackends())[0]?.rateLimitsObservedAt).toBe(1_800_000_900_000);
      } finally {
        initial.resolve({ rateLimits: [] });
        await adapter.close();
        clock.mockRestore();
      }
    }), { numRuns: Number(process.env.MBT_RUNS ?? 5), examples: [["account-a", undefined], [undefined, "account-b"]] });
  });

  it("clears a prior Antigravity 5h resetAt when a newer probe resets the bucket to idle before that timestamp passes", async () => {
    const baseNow = 1_800_000_000_000;
    const staleResetAt = baseNow + 20 * 60_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(baseNow);
    const agent = buildAntigravityQuotaAgent("/fake/agy");
    const active: BackendRateLimitSummary = {
      name: "5h Gemini limit",
      limitId: "gemini-5h",
      usedPercent: 25,
      windowMinutes: 300,
      resetAt: staleResetAt,
    };
    const idle: BackendRateLimitSummary = {
      name: "5h Gemini limit",
      limitId: "gemini-5h",
      usedPercent: 0,
      windowMinutes: 300,
    };
    const readAntigravityUsage = vi.fn()
      .mockResolvedValueOnce({ rateLimits: [active] })
      .mockResolvedValueOnce({ rateLimits: [idle] });
    const adapter = createTestAcpBackendAdapter({
      captureStores: [],
      acpAgentStore: {
        getInstalledAgent: () => agent,
        listInstalledAgents: () => [agent],
        upsertInstalledAgent: vi.fn(),
      },
      readAntigravityUsage,
      emit: async () => {},
      handleServerRequest: async () => ({}),
    });
    try {
      await adapter.describeInstalledBackends(true);
      await vi.waitFor(() => expect(adapter.limitObservation(agent.backendId)?.limits).toEqual([
        expect.objectContaining({ limitId: "gemini-5h", usedPercent: 25, resetAt: staleResetAt }),
      ]));

      // Second probe arrives before the local clock reaches staleResetAt and omits resetAt.
      clock.mockReturnValue(baseNow + 15 * 60_000);
      await adapter.describeInstalledBackends(true);
      await vi.waitFor(() => expect(adapter.limitObservation(agent.backendId)?.observedAt).toBe(baseNow + 15 * 60_000));

      const describedAfterIdle = (await adapter.describeInstalledBackends())[0]?.rateLimits;
      expect(describedAfterIdle).toEqual([idle]);
      expect("resetAt" in describedAfterIdle![0]!).toBe(false);
      expect(adapter.limitObservation(agent.backendId)?.limits).toEqual([
        expect.objectContaining({ limitId: "gemini-5h", usedPercent: 0, resetAt: undefined }),
      ]);

      // Advancing past the old reset timestamp must keep the freshly-idle bucket live.
      clock.mockReturnValue(staleResetAt + 60_000);
      expect((await adapter.describeInstalledBackends())[0]?.rateLimits).toEqual([idle]);
      expect(adapter.limitObservation(agent.backendId)?.limits).toEqual([
        expect.objectContaining({ limitId: "gemini-5h", usedPercent: 0, resetAt: undefined }),
      ]);
    } finally {
      await adapter.close();
      clock.mockRestore();
    }
  });

  it.each([false, true] as const)("only shows quota from the selected Antigravity executable, including when a retired read finishes late [%#]", async (oldReadCompleted) => {
    const oldLimits = [{ name: "Weekly Gemini limit", limitId: "gemini-weekly", usedPercent: 20 }];
    // Selecting another executable clears its predecessor's quota without
    // granting another CLI attempt while the predecessor drains or cools down.
    let agent = buildAntigravityQuotaAgent("/old/agy");
    const oldRead = Promise.withResolvers<{ rateLimits: BackendRateLimitSummary[] }>();
    const readAntigravityUsage = vi.fn((launch: AcpLaunchDescriptor, _signal: AbortSignal) =>
      launch.command === "/old/agy" ? oldRead.promise : Promise.resolve(undefined));
    const adapter = createTestAcpBackendAdapter({
      captureStores: [],
      acpAgentStore: {
        getInstalledAgent: () => agent,
        listInstalledAgents: () => [agent],
        upsertInstalledAgent: vi.fn(),
      },
      createAcpClient: () => ({
        initialize: async () => undefined,
        dispose: async () => undefined,
      }) as never,
      readAntigravityUsage,
      emit: async () => undefined,
      handleServerRequest: async () => ({}),
    });
    try {
      await adapter.getClient(agent.backendId);
      const retired = adapter.describeInstalledBackends(true);
      await vi.waitFor(() => expect(readAntigravityUsage).toHaveBeenCalledOnce());
      if (oldReadCompleted) {
        oldRead.resolve({ rateLimits: oldLimits });
        await vi.waitFor(async () => expect((await adapter.describeInstalledBackends())[0]?.rateLimits).toEqual(oldLimits));
      }
      agent = buildAntigravityQuotaAgent("/new/agy");
      expect((await adapter.describeInstalledBackends())[0]?.rateLimits).toBeUndefined();
      expect(readAntigravityUsage.mock.calls.map(([launch]) => launch.command)).toEqual(["/old/agy"]);
      expect(readAntigravityUsage.mock.calls[0]?.[1].aborted).toBe(true);
      oldRead.resolve({ rateLimits: oldLimits });
      if (!oldReadCompleted) expect((await retired)[0]?.rateLimits).toBeUndefined();
      expect((await adapter.describeInstalledBackends(true))[0]?.rateLimits).toBeUndefined();
    } finally {
      oldRead.resolve({ rateLimits: oldLimits });
      await adapter.close();
    }
  });

  it("aborts Antigravity quota and keeps ACP close pending until the probe drains", async () => {
    const agent = buildAntigravityQuotaAgent("/fake/agy");
    const cleanup = Promise.withResolvers<undefined>();
    const controllerObserved: AbortSignal[] = [];
    const adapter = createTestAcpBackendAdapter({
      captureStores: [],
      acpAgentStore: {
        getInstalledAgent: () => agent,
        listInstalledAgents: () => [agent],
        upsertInstalledAgent: vi.fn(),
      },
      createAcpClient: () => ({
        initialize: async () => undefined,
        dispose: async () => undefined,
      }) as never,
      readAntigravityUsage: async (_launch, signal) => {
        controllerObserved.push(signal);
        return await cleanup.promise;
      },
      emit: async () => undefined,
      handleServerRequest: async () => ({}),
    });
    await adapter.getClient(agent.backendId);
    const requested = adapter.describeInstalledBackends(true);
    await vi.waitFor(() => expect(controllerObserved).toHaveLength(1));
    const settled = vi.fn();
    const closing = adapter.close().then(settled);
    try {
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(controllerObserved.map((signal) => signal?.aborted)).toEqual([true]);
      expect(settled).not.toHaveBeenCalled();
    } finally {
      cleanup.resolve(undefined);
      await closing;
      await requested;
    }
    expect(settled).toHaveBeenCalledTimes(1);
  });

  it("does not probe Antigravity quota after install before account access is verified", async () => {
    const freshlyInstalled: AcpInstalledAgentRecord = {
      ...buildAntigravityQuotaAgent("/fake/agy"),
      lastDiscoveredAt: undefined,
      lastDiscoveryError: undefined,
      runtimeCapabilities: undefined,
    };
    const readAntigravityUsage = vi.fn(async () => ({ rateLimits: [] }));
    const adapter = createTestAcpBackendAdapter({
      captureStores: [],
      acpAgentStore: {
        getInstalledAgent: () => freshlyInstalled,
        listInstalledAgents: () => [freshlyInstalled],
        upsertInstalledAgent: vi.fn(),
      },
      readAntigravityUsage,
      emit: async () => undefined,
      handleServerRequest: async () => ({}),
    });
    try {
      await adapter.describeInstalledBackends(true);
      expect(readAntigravityUsage).not.toHaveBeenCalled();
    } finally {
      await adapter.close();
    }
  });

  it.each(
    [undefined, 1_800_000_000_000].flatMap((lastDiscoveredAt) =>
      [undefined, "Authentication required", "ACP probe timed out"].flatMap((lastDiscoveryError) =>
        ([undefined, "stale", "discovered"] as const).map((capabilityStatus) => ({
          lastDiscoveredAt,
          lastDiscoveryError,
          capabilityStatus,
        })),
      ),
    ),
  )("only probes Antigravity quota when account access has been confirmed without discovery errors [%#]", async ({
    lastDiscoveredAt,
    lastDiscoveryError,
    capabilityStatus,
  }) => {
    const enterCooldown = vi.spyOn(antigravityUsageCooldown, "withAntigravityUsageCooldown");
    const agent: AcpInstalledAgentRecord = {
      ...buildAntigravityQuotaAgent("/fake/agy"),
      lastDiscoveredAt,
      lastDiscoveryError,
      runtimeCapabilities: capabilityStatus
        ? { schemaVersion: 1, status: capabilityStatus }
        : undefined,
    };
    const readAntigravityUsage = vi.fn(async () => ({ rateLimits: [] }));
    const adapter = createTestAcpBackendAdapter({
      captureStores: [],
      acpAgentStore: {
        getInstalledAgent: () => agent,
        listInstalledAgents: () => [agent],
        upsertInstalledAgent: vi.fn(),
      },
      readAntigravityUsage,
      emit: async () => undefined,
      handleServerRequest: async () => ({}),
    });
    try {
      await adapter.describeInstalledBackends(true);
      const shouldProbe = lastDiscoveryError === undefined
        && (lastDiscoveredAt !== undefined || capabilityStatus === "discovered");
      expect(enterCooldown).toHaveBeenCalledTimes(Number(shouldProbe));
      expect(readAntigravityUsage).toHaveBeenCalledTimes(Number(shouldProbe));
    } finally {
      await adapter.close();
      enterCooldown.mockRestore();
    }
  });

  it("does not block backend discovery while Grok billing is pending", async () => {
    const backendId = "acp:grok" as AcpBackendId;
    const agent: AcpInstalledAgentRecord = {
      ...buildInstalledAgent(),
      backendId,
      registryId: "grok",
      name: "Grok",
    };
    const readProviderStatus = vi.fn(
      async () => await new Promise<never>(() => undefined),
    );
    const adapter = createTestAcpBackendAdapter({
      acpAgentStore: {
        getInstalledAgent: () => agent,
        listInstalledAgents: () => [agent],
        upsertInstalledAgent: vi.fn(),
      },
      acpSessionStore: {
        listSessions: () => [],
        getSession: () => undefined,
        upsertSession: vi.fn(),
      },
      captureStores: [],
      createAcpClient: () =>
        ({
          initialize: vi.fn(async () => undefined),
          readProviderStatus,
          dispose: vi.fn(async () => undefined),
        }) as never,
      discoverLocalAcpAgents: async () => [],
      emit: vi.fn(async () => undefined),
      handleServerRequest: async () => ({ decision: "accept" }),
      isAcpAgentEnabled: () => true,
    });

    await adapter.getClient(backendId);
    const [summary] = await adapter.describeInstalledBackends();
    await adapter.describeInstalledBackends();

    expect(summary?.kind).toBe(backendId);
    expect(summary?.account).toBeUndefined();
    expect(readProviderStatus).toHaveBeenCalledTimes(1);

    await adapter.close();
  });

  it("reports Grok's billing limit as a Usage Activity reading while Grok is enabled", async () => {
    const backendId = "acp:grok" as AcpBackendId;
    const agent: AcpInstalledAgentRecord = {
      ...buildInstalledAgent(),
      backendId,
      registryId: "grok",
      name: "Grok",
    };
    let enabled = true;
    const adapter = createTestAcpBackendAdapter({
      acpAgentStore: {
        getInstalledAgent: () => agent,
        listInstalledAgents: () => [agent],
        upsertInstalledAgent: vi.fn(),
      },
      acpSessionStore: {
        listSessions: () => [],
        getSession: () => undefined,
        upsertSession: vi.fn(),
      },
      captureStores: [],
      createAcpClient: () =>
        ({
          initialize: vi.fn(async () => undefined),
          readProviderStatus: vi.fn(async () => ({
            account: { type: "provider", label: "Grok account", planType: "SuperGrok" },
            rateLimits: [{ name: "Monthly limit", usedPercent: 18, resetAt: 1_800_000_000_000 }],
          })),
          dispose: vi.fn(async () => undefined),
        }) as never,
      discoverLocalAcpAgents: async () => [],
      emit: vi.fn(async () => undefined),
      handleServerRequest: async () => ({ decision: "accept" }),
      isAcpAgentEnabled: () => enabled,
    });

    expect(adapter.limitObservation(backendId)).toBeUndefined();
    const before = Date.now();
    await adapter.getClient(backendId);
    await adapter.describeInstalledBackends();
    await vi.waitFor(() => expect(adapter.limitObservation(backendId)).toBeDefined());
    const reading = adapter.limitObservation(backendId)!;
    expect(reading).toEqual({
      observedAt: expect.any(Number), provider: "xai", planType: "SuperGrok",
      limits: [{ name: "Monthly limit", limitId: undefined, usedPercent: 18, resetAt: 1_800_000_000_000,
        windowMinutes: undefined }],
    });
    expect(reading.observedAt).toBeGreaterThanOrEqual(before);
    enabled = false;
    expect(adapter.limitObservation(backendId)).toBeUndefined();

    await adapter.close();
  });

  it("keeps Grok's billing limit through a sparse read, a new period and a plan change", async () => {
    const backendId = "acp:grok" as AcpBackendId;
    const agent: AcpInstalledAgentRecord = {
      ...buildInstalledAgent(),
      backendId,
      registryId: "grok",
      name: "Grok",
    };
    const day = 86_400_000;
    const periodEnd = Date.now() + 10 * day;
    const statuses = [
      { planType: "SuperGrok", rateLimits: [{ name: "Monthly limit", usedPercent: 40, resetAt: periodEnd }] },
      // A read that leaves the limit out does not flash it away.
      { planType: "SuperGrok", rateLimits: undefined },
      // The next billing period starts over.
      { planType: "SuperGrok", rateLimits: [{ name: "Monthly limit", usedPercent: 2, resetAt: periodEnd + 30 * day }] },
      // A plan change has a new allowance.
      { planType: "SuperGrok Heavy", rateLimits: [{ name: "Monthly limit", usedPercent: 1, resetAt: periodEnd + 30 * day }] },
    ];
    const readProviderStatus = vi.fn(async () => {
      const { planType, rateLimits } = statuses.shift()!;
      return {
        account: { type: "provider" as const, label: "Grok account", planType },
        ...(rateLimits ? { rateLimits } : {}),
      };
    });
    const emit = vi.fn(async (_event: { notification: { method: string } }) => undefined);
    const adapter = createTestAcpBackendAdapter({
      acpAgentStore: {
        getInstalledAgent: () => agent,
        listInstalledAgents: () => [agent],
        upsertInstalledAgent: vi.fn(),
      },
      acpSessionStore: {
        listSessions: () => [],
        getSession: () => undefined,
        upsertSession: vi.fn(),
      },
      captureStores: [],
      createAcpClient: () =>
        ({
          initialize: vi.fn(async () => undefined),
          readProviderStatus,
          dispose: vi.fn(async () => undefined),
        }) as never,
      discoverLocalAcpAgents: async () => [],
      emit,
      handleServerRequest: async () => ({ decision: "accept" }),
    });
    const realNow = Date.now.bind(Date);
    let elapsed = 0;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => realNow() + elapsed);
    const statusUpdates = () => emit.mock.calls
      .filter(([event]) => event.notification.method === "backend/providerStatus/updated").length;
    const read = async () => {
      // Billing reads are throttled to one a minute.
      elapsed += 61_000;
      const updates = statusUpdates();
      await adapter.describeInstalledBackends();
      // Each read reports itself once it is recorded.
      await vi.waitFor(() => expect(statusUpdates()).toBe(updates + 1));
      return (await adapter.describeInstalledBackends())[0];
    };
    try {
      await adapter.getClient(backendId);
      expect((await read()).rateLimits).toEqual([{ name: "Monthly limit", usedPercent: 40, resetAt: periodEnd }]);
      expect((await read()).rateLimits).toEqual([{ name: "Monthly limit", usedPercent: 40, resetAt: periodEnd }]);
      expect((await read()).rateLimits)
        .toEqual([{ name: "Monthly limit", usedPercent: 2, resetAt: periodEnd + 30 * day }]);
      const replanned = await read();
      expect(replanned.account?.planType).toBe("SuperGrok Heavy");
      expect(replanned.rateLimits)
        .toEqual([{ name: "Monthly limit", usedPercent: 1, resetAt: periodEnd + 30 * day }]);
      expect(adapter.limitObservation(backendId)).toMatchObject({ planType: "SuperGrok Heavy" });
      expect(readProviderStatus).toHaveBeenCalledTimes(4);
    } finally {
      clock.mockRestore();
      await adapter.close();
    }
  });

  it("checks Grok updates in the background and persists one daily result", async () => {
    const backendId = "acp:grok" as AcpBackendId;
    let stored: AcpInstalledAgentRecord = {
      ...buildInstalledAgent(),
      backendId,
      registryId: "grok",
      name: "Grok",
      version: "0.2.118",
      activeCommand: "/opt/grok",
    };
    const upsertInstalledAgent = vi.fn((record: AcpInstalledAgentRecord) => {
      stored = record;
    });
    const updateCheck = vi.fn(async () => ({
      status: "available" as const,
      checkedAt: Date.now(),
      currentVersion: "0.2.118",
      latestVersion: "1.0.0",
      channel: "stable",
    }));
    const emit = vi.fn(async () => undefined);
    const adapter = createTestAcpBackendAdapter({
      acpAgentStore: {
        getInstalledAgent: () => stored,
        listInstalledAgents: () => [stored],
        upsertInstalledAgent,
      },
      captureStores: [],
      checkGrokCliUpdate: updateCheck,
      discoverLocalAcpAgents: async () => [stored],
      emit,
      handleServerRequest: async () => ({ decision: "accept" }),
      isAcpAgentEnabled: () => true,
    });

    await adapter.discoverAvailableAgents(
      issueProviderDiscoveryPermit("settings-user-action"),
    );
    const [summary] = await adapter.describeInstalledBackends();
    expect(summary?.kind).toBe(backendId);
    expect(updateCheck).toHaveBeenCalledOnce();
    await vi.waitFor(() => {
      expect(emit).toHaveBeenCalledWith({
        backend: backendId,
        notification: {
          method: "backend/acpUpdateStatus/updated",
          params: { backend: backendId },
        },
      });
    });
    expect(upsertInstalledAgent).toHaveBeenCalledWith(
      expect.objectContaining({
        update: expect.objectContaining({ latestVersion: "1.0.0" }),
        updateCommand: "/opt/grok",
      }),
    );

    await adapter.discoverAvailableAgents(
      issueProviderDiscoveryPermit("settings-user-action"),
    );
    expect(updateCheck).toHaveBeenCalledOnce();
    await adapter.close();
  });

  it("does not run the vendor updater for a PwrAgent-owned Grok runtime", async () => {
    const stored: AcpInstalledAgentRecord = {
      ...buildInstalledAgent(),
      backendId: "acp:grok",
      registryId: "grok",
      name: "Grok",
      activeCommand: "/pwragent/agents/grok/versions/latest/grok",
      launchDescriptor: {
        backendId: "acp:grok",
        registryId: "grok",
        distributionKind: "local",
        command: "/pwragent/agents/grok/versions/latest/grok",
        args: ["agent", "stdio"],
        env: { GROK_INSTALLER: "pwragent" },
      },
    };
    const updateCheck = vi.fn();
    const adapter = createTestAcpBackendAdapter({
      acpAgentStore: {
        getInstalledAgent: () => stored,
        listInstalledAgents: () => [stored],
        upsertInstalledAgent: vi.fn(),
      },
      captureStores: [],
      checkGrokCliUpdate: updateCheck,
      discoverLocalAcpAgents: async () => [],
      emit: async () => undefined,
      handleServerRequest: async () => ({ decision: "accept" }),
      isAcpAgentEnabled: () => true,
    });

    await adapter.discoverAvailableAgents(
      issueProviderDiscoveryPermit("settings-user-action"),
    );

    expect(updateCheck).not.toHaveBeenCalled();
    await adapter.close();
  });

  it("drops a cached vendor update status once a PwrAgent build is the runtime", async () => {
    const launchDescriptor = {
      backendId: "acp:grok" as AcpBackendId,
      registryId: "grok",
      distributionKind: "local" as const,
      command: "/pwragent/agents/grok/versions/latest/grok",
      args: ["agent", "stdio"],
      env: { GROK_INSTALLER: "pwragent" },
    };
    // Same runtime as the discovery result, so the merge carries cached fields
    // forward — except the vendor update status, which belongs to the vendor
    // binary that was active when the check ran.
    let stored: AcpInstalledAgentRecord = {
      ...buildInstalledAgent(),
      backendId: "acp:grok",
      registryId: "grok",
      name: "Grok",
      version: "1.0.4-pwragent.2",
      activeCommand: launchDescriptor.command,
      launchDescriptor,
      update: {
        status: "available",
        checkedAt: 1000,
        currentVersion: "1.0.3",
        latestVersion: "1.0.5",
      },
      updateCommand: "/Users/me/.grok/bin/grok",
    };
    const upsertInstalledAgent = vi.fn((record: AcpInstalledAgentRecord) => {
      stored = record;
    });
    const adapter = createTestAcpBackendAdapter({
      acpAgentStore: {
        getInstalledAgent: () => stored,
        listInstalledAgents: () => [stored],
        upsertInstalledAgent,
      },
      captureStores: [],
      checkGrokCliUpdate: vi.fn(),
      discoverLocalAcpAgents: async () => [
        {
          ...buildInstalledAgent(),
          backendId: "acp:grok" as AcpBackendId,
          registryId: "grok",
          name: "Grok",
          version: "1.0.4-pwragent.2",
          activeCommand: launchDescriptor.command,
          launchDescriptor,
        },
      ],
      emit: async () => undefined,
      handleServerRequest: async () => ({ decision: "accept" }),
      isAcpAgentEnabled: () => true,
    });

    const [agent] = await adapter.discoverAvailableAgents(issueProviderDiscoveryPermit("settings-user-action"));

    expect(agent?.update).toBeUndefined();
    expect(agent?.updateCommand).toBeUndefined();
    expect(upsertInstalledAgent).toHaveBeenCalledWith(
      expect.objectContaining({ backendId: "acp:grok" }),
    );
    expect(stored.update).toBeUndefined();
    await adapter.close();
  });

  it.each([
    {
      change: "selected command",
      installedVersion: "0.2.118",
      command: "/new/grok",
      previousCommand: "/old/grok",
    },
    {
      change: "installed version",
      installedVersion: "1.0.0",
      command: "/opt/grok",
      previousCommand: "/opt/grok",
    },
  ])("does not reuse update state after a $change change", async ({
    installedVersion,
    command,
    previousCommand,
  }) => {
    const backendId = "acp:grok" as AcpBackendId;
    let stored: AcpInstalledAgentRecord = {
      ...buildInstalledAgent(),
      backendId,
      registryId: "grok",
      name: "Grok",
      version: installedVersion,
      activeCommand: command,
      update: {
        status: "available",
        checkedAt: 100,
        currentVersion: "0.2.118",
        latestVersion: "1.0.0",
      },
      updateCommand: previousCommand,
    };
    const updateCheck = vi.fn(async (
      _command: string,
      options?: {
        installedVersion?: string;
        previous?: AcpAgentUpdateStatus;
      },
    ): Promise<AcpAgentUpdateStatus> => ({
      status: "failed",
      checkedAt: 500,
      currentVersion: options?.installedVersion ?? "unknown",
      error: "offline",
    }));
    const emit = vi.fn(async () => undefined);
    const adapter = createTestAcpBackendAdapter({
      acpAgentStore: {
        getInstalledAgent: () => stored,
        listInstalledAgents: () => [stored],
        upsertInstalledAgent: (record) => {
          stored = record;
        },
      },
      captureStores: [],
      checkGrokCliUpdate: updateCheck,
      discoverLocalAcpAgents: async () => [],
      emit,
      handleServerRequest: async () => ({ decision: "accept" }),
      isAcpAgentEnabled: () => true,
    });

    await adapter.discoverAvailableAgents(
      issueProviderDiscoveryPermit("settings-user-action"),
    );
    await vi.waitFor(() => {
      expect(emit).toHaveBeenCalledOnce();
    });

    expect(updateCheck).toHaveBeenCalledWith(command, {
      installedVersion,
      previous: undefined,
    });
    expect(stored.version).toBe(installedVersion);
    expect(stored.update).toMatchObject({
      status: "failed",
      currentVersion: installedVersion,
      error: "offline",
    });
    await adapter.close();
  });

  it("preserves an acknowledgement committed while an update check runs", async () => {
    const backendId = "acp:grok" as AcpBackendId;
    let stored: AcpInstalledAgentRecord = {
      ...buildInstalledAgent(),
      backendId,
      registryId: "grok",
      name: "Grok",
      version: "0.2.118",
      activeCommand: "/opt/grok",
      update: {
        status: "available",
        checkedAt: 100,
        currentVersion: "0.2.118",
        latestVersion: "1.0.0",
      },
      updateCommand: "/opt/grok",
    };
    let finishUpdate: ((update: AcpAgentUpdateStatus) => void) | undefined;
    const updateCheck = vi.fn(async () =>
      await new Promise<AcpAgentUpdateStatus>((resolve) => {
        finishUpdate = resolve;
      }),
    );
    const emit = vi.fn(async () => undefined);
    const adapter = createTestAcpBackendAdapter({
      acpAgentStore: {
        getInstalledAgent: () => stored,
        listInstalledAgents: () => [stored],
        upsertInstalledAgent: (record) => {
          stored = record;
        },
      },
      captureStores: [],
      checkGrokCliUpdate: updateCheck,
      discoverLocalAcpAgents: async () => [stored],
      emit,
      handleServerRequest: async () => ({ decision: "accept" }),
      isAcpAgentEnabled: () => true,
    });

    await adapter.discoverAvailableAgents(
      issueProviderDiscoveryPermit("settings-user-action"),
    );
    await vi.waitFor(() => {
      expect(updateCheck).toHaveBeenCalledOnce();
    });
    stored = {
      ...stored,
      update: {
        ...stored.update!,
        dismissedAt: 400,
      },
    };
    finishUpdate?.({
      status: "available",
      checkedAt: 500,
      currentVersion: "0.2.118",
      latestVersion: "1.0.0",
    });
    await vi.waitFor(() => {
      expect(emit).toHaveBeenCalledOnce();
    });

    expect(stored.update).toMatchObject({
      checkedAt: 500,
      latestVersion: "1.0.0",
      dismissedAt: 400,
    });
    await adapter.close();
  });

  it("registers the agent-tool HTTP MCP from initialize capabilities", async () => {
    const backendId = "acp:kimi" as AcpBackendId;
    const transport = new FakeAcpAgentTransport({
      initialize: {
        protocolVersion: 1,
        agentCapabilities: {
          mcpCapabilities: {
            http: true,
          },
        },
      },
    });
    const sessions: AcpSessionMetadata[] = [];
    const bindThread = vi.fn();
    const registerClient = vi.fn(async () => ({
      server: {
        name: "pwragent",
        type: "http" as const,
        url: "http://127.0.0.1:43210/mcp",
        headers: [
          {
            name: "Authorization",
            value: "Bearer test-token",
          },
        ],
      },
      bindThread,
    }));
    const closeMcpServer = vi.fn(async () => undefined);
    const agent: AcpInstalledAgentRecord = {
      ...buildInstalledAgent(),
      backendId,
      registryId: "kimi",
      name: "Kimi Code CLI",
      launchDescriptor: {
        backendId,
        registryId: "kimi",
        distributionKind: "local",
        command: "kimi",
        args: ["acp"],
        env: {},
      },
    };
    const adapter = createTestAcpBackendAdapter({
      acpAgentStore: {
        getInstalledAgent: () => agent,
        listInstalledAgents: () => [agent],
        upsertInstalledAgent: vi.fn(),
      },
      acpSessionStore: {
        listSessions: () => sessions,
        getSession: (_backendId, sessionId) =>
          sessions.find((session) => session.sessionId === sessionId),
        upsertSession: (metadata) => {
          sessions.push(metadata);
        },
      },
      agentToolMcpServer: {
        registerClient,
        close: closeMcpServer,
      },
      captureStores: [],
      createAcpTransport: () => transport,
      emit: vi.fn(async () => undefined),
      handleServerRequest: vi.fn(async () => ({ decision: "accept" })),
    });

    const client = await adapter.getClient(backendId);
    const session = await client.startSession({
      cwd: "/repo",
      executionMode: "default",
    });

    expect(registerClient).toHaveBeenCalledWith({
      backend: backendId,
      threadId: undefined,
    });
    expect(
      transport.requests.find((request) => request.method === "session/new")
        ?.params,
    ).toEqual({
      cwd: "/repo",
      mcpServers: [
        {
          name: "pwragent",
          type: "http",
          url: "http://127.0.0.1:43210/mcp",
          headers: [
            {
              name: "Authorization",
              value: "Bearer test-token",
            },
          ],
        },
      ],
    });
    expect(bindThread).toHaveBeenCalledWith(session.sessionId);

    await adapter.close();
    // The registry owns this endpoint and waits for all providers before closing it.
    expect(closeMcpServer).not.toHaveBeenCalled();
  });

  // Rule: every MCP server PwrAgent offers an ACP session is either the
  // authenticated agent-tool server (direct HTTP or stdio), governed by member
  // containment, or an operator MCP connection. The adapter never adds a
  // server of its own that could carry PwrAgent tools past that gate. This
  // holds for a session started now (session/new) and for one stored before
  // the member became contained (session/load restarts its servers).
  it.each(["grok", "antigravity"] as const)("offers only the permitted MCP servers to %s", async (registryId) => {
    const backendId = `acp:${registryId}` as const;
    const agent: AcpInstalledAgentRecord = {
      ...buildInstalledAgent(),
      backendId,
      registryId,
      name: registryId,
      launchDescriptor: {
        backendId,
        registryId,
        distributionKind: "local",
        command: registryId,
        args: [],
        env: {},
      },
    };
    // The input space is finite, so check every case rather than a sample.
    const transportFlags = [true, false, undefined] as const;
    const cases = transportFlags.flatMap((http) =>
      transportFlags.flatMap((sse) =>
        (["absent", "registers", "fails"] as const).flatMap((agentToolServer) =>
          [true, false].map((operatorConnection) => ({
            http,
            sse,
            agentToolServer,
            operatorConnection,
          })))));
    expect(cases).toHaveLength(54);
    // The removed stdio bridge took its command from this env var and from
    // the adapter option below. Supplying both makes the rule fail if the
    // bridge comes back through either of them.
    vi.stubEnv("PWRAGENT_AUTOMATION_INSPECTION_MCP_COMMAND", "/usr/local/bin/pwragent");
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    for (const { http, sse, agentToolServer, operatorConnection } of cases) {
      const mcpCapabilities: Record<string, boolean> = {};
      if (http !== undefined) mcpCapabilities.http = http;
      if (sse !== undefined) mcpCapabilities.sse = sse;
      const transport = new FakeAcpAgentTransport({
        initialize: {
          protocolVersion: 1,
          agentCapabilities: { loadSession: true, mcpCapabilities },
        },
      });
      const sessions: AcpSessionMetadata[] = [
        {
          backendId,
          sessionId: "session-earlier",
          title: "Started before containment",
          cwd: "/repo",
          createdAt: 900,
          updatedAt: 950,
          executionMode: "default",
          status: "idle",
        },
      ];
      const legacyStdioBridge: Record<string, unknown> = {
        automationInspectionMcpCommand: "/usr/local/bin/pwragent",
      };
      const adapter = createTestAcpBackendAdapter({
        ...legacyStdioBridge,
        managedMcpGatewayAvailable: true,
        acpAgentStore: {
          getInstalledAgent: () => agent,
          listInstalledAgents: () => [agent],
          upsertInstalledAgent: vi.fn(),
        },
        acpSessionStore: {
          listSessions: () => sessions,
          getSession: (_backendId, sessionId) =>
            sessions.find((session) => session.sessionId === sessionId),
          upsertSession: (metadata) => {
            const index = sessions.findIndex(
              (session) => session.sessionId === metadata.sessionId,
            );
            if (index === -1) sessions.push(metadata);
            else sessions[index] = metadata;
          },
        },
        ...(agentToolServer === "absent" ? {} : {
          agentToolMcpServer: {
            registerClient: async () => {
              if (agentToolServer === "fails") {
                throw new Error("agent-tool MCP server did not start");
              }
              return {
                server: {
                  name: "pwragent",
                  type: "http" as const,
                  url: "http://127.0.0.1:43210/mcp",
                  headers: [{ name: "Authorization", value: "Bearer fixture" }],
                },
                bindThread: () => undefined,
              };
            },
            close: async () => undefined,
          },
        }),
        resolveMcpConnectionServers: async () =>
          operatorConnection
            ? {
                servers: [{
                  name: "operator-connection",
                  command: "operator-mcp",
                  args: [],
                }],
              }
            : undefined,
        captureStores: [],
        createAcpTransport: () => transport,
        emit: vi.fn(async () => undefined),
        handleServerRequest: vi.fn(async () => ({ decision: "accept" })),
      });
      try {
        const client = await adapter.getClient(backendId);
        await client.loadSession(sessions[0]!);
        await client.startSession({ cwd: "/repo", executionMode: "default" });
        const offered = transport.requests
          .filter((request) =>
            request.method === "session/new" || request.method === "session/load")
          .map((request) => ({
            method: request.method,
            servers: (
              request.params as { mcpServers?: Array<{ name: string }> } | undefined
            )?.mcpServers?.map((server) => server.name) ?? [],
          }));
        const registered = agentToolServer === "registers";
        const expected = [
          ...(registered ? ["pwragent"] : []),
          // A working Antigravity PwrAgent server provides the live gateway
          // for selected connections without adding their native catalogs.
          ...(operatorConnection && !(registryId === "antigravity" && registered) ? ["operator-connection"] : []),
        ];
        expect(
          offered,
          JSON.stringify({ http, sse, agentToolServer, operatorConnection }),
        ).toEqual([
          { method: "session/load", servers: expected },
          { method: "session/new", servers: expected },
        ]);
      } finally {
        await adapter.close();
      }
    }
  });

  it("reads Kimi replay from local rollout history instead of session/load", async () => {
    const backendId = "acp:kimi" as AcpBackendId;
    const agent: AcpInstalledAgentRecord = {
      ...buildInstalledAgent(),
      backendId,
      registryId: "kimi",
      name: "Kimi Code CLI",
      runtimeCapabilities: {
        schemaVersion: 1,
        status: "discovered",
        agentCapabilities: {
          loadSession: false,
        },
      },
    };
    const session: AcpSessionMetadata = {
      backendId,
      sessionId: "session-1",
      title: "Kimi thread",
      createdAt: 1000,
      updatedAt: 1000,
      executionMode: "default",
      status: "idle",
      hasConversationHistory: true,
    };
    const replay = {
      entries: [
        {
          type: "message" as const,
          id: "assistant:1",
          role: "assistant" as const,
          text: "Restored from rollout",
          createdAt: 1001,
        },
      ],
      messages: [
        {
          id: "assistant:1",
          role: "assistant" as const,
          text: "Restored from rollout",
          createdAt: 1001,
        },
      ],
      lastAssistantMessage: "Restored from rollout",
      pagination: {
        supportsPagination: false,
        hasPreviousPage: false,
      },
      threadStatus: "idle" as const,
    };
    const loadSession = vi.fn();
    const adapter = createTestAcpBackendAdapter({
      acpAgentStore: {
        getInstalledAgent: () => agent,
        listInstalledAgents: () => [agent],
        upsertInstalledAgent: vi.fn(),
      },
      acpRolloutStore: {
        appendUpdate: vi.fn(),
        readUpdates: vi.fn(() => []),
        readReplay: vi.fn(() => replay),
      },
      acpSessionStore: {
        listSessions: () => [session],
        getSession: () => session,
        upsertSession: vi.fn(),
      },
      captureStores: [],
      createAcpClient: () =>
        ({
          initialize: vi.fn(async () => undefined),
          loadSession,
          readReplay: vi.fn(() => ({
            entries: [],
            messages: [],
            pagination: {
              supportsPagination: false,
              hasPreviousPage: false,
            },
            threadStatus: "idle",
          })),
        }) as never,
      emit: vi.fn(async () => undefined),
      handleServerRequest: vi.fn(async () => ({ decision: "accept" })),
    });

    await expect(adapter.readReplay(backendId, "session-1")).resolves.toMatchObject({
      lastAssistantMessage: "Restored from rollout",
    });
    expect(loadSession).not.toHaveBeenCalled();

    await adapter.close();
  });

  it("reads Gemini history from rollout, not its session/load <session_context> replay", async () => {
    // Regression: Gemini advertises loadSession=true but does NOT replay the
    // transcript on session/load — it only re-emits its <session_context>
    // boilerplate as a single user message. On a cold reload (no cached
    // client) the adapter used to trust that 1-entry provider replay and show
    // ONLY the session_context, dropping the whole conversation. Because Gemini
    // lacks sessionHistoryReplay, the adapter must prefer our durable rollout
    // (which captured the real turns) over that bogus provider replay. (It
    // still calls session/load to RESUME the agent session for continuation —
    // it just doesn't trust its replay as history.)
    const backendId = "acp:gemini" as AcpBackendId;
    const agent: AcpInstalledAgentRecord = {
      ...buildInstalledAgent(),
      backendId,
      registryId: "gemini",
      name: "Gemini CLI",
      runtimeCapabilities: {
        schemaVersion: 1,
        status: "discovered",
        agentCapabilities: {
          // Can resume the session (for continuing the chat) but does not
          // replay history — exactly Gemini's shape.
          loadSession: true,
        },
      },
    };
    const session: AcpSessionMetadata = {
      backendId,
      sessionId: "session-1",
      title: "Gemini thread",
      createdAt: 1000,
      updatedAt: 1000,
      executionMode: "default",
      status: "idle",
      hasConversationHistory: true,
    };
    const rolloutReplay = {
      entries: [
        {
          type: "message" as const,
          id: "user:1",
          role: "user" as const,
          text: "What is this project?",
          createdAt: 1001,
        },
        {
          type: "message" as const,
          id: "assistant:1",
          role: "assistant" as const,
          text: "It is PwrSnap.",
          createdAt: 1002,
        },
      ],
      messages: [
        {
          id: "user:1",
          role: "user" as const,
          text: "What is this project?",
          createdAt: 1001,
        },
        {
          id: "assistant:1",
          role: "assistant" as const,
          text: "It is PwrSnap.",
          createdAt: 1002,
        },
      ],
      lastAssistantMessage: "It is PwrSnap.",
      pagination: {
        supportsPagination: false,
        hasPreviousPage: false,
      },
      threadStatus: "idle" as const,
    };
    // What Gemini's session/load returns: just the boilerplate context, as a
    // single user message. If the adapter ever trusts this, the test fails.
    const loadSession = vi.fn(async () => ({
      entries: [
        {
          type: "message" as const,
          id: "user:ctx",
          role: "user" as const,
          text: "<session_context>…</session_context>",
          createdAt: 999,
        },
      ],
      messages: [
        {
          id: "user:ctx",
          role: "user" as const,
          text: "<session_context>…</session_context>",
          createdAt: 999,
        },
      ],
      lastAssistantMessage: undefined,
      pagination: {
        supportsPagination: false,
        hasPreviousPage: false,
      },
      threadStatus: "idle" as const,
    }));
    const adapter = createTestAcpBackendAdapter({
      acpAgentStore: {
        getInstalledAgent: () => agent,
        listInstalledAgents: () => [agent],
        upsertInstalledAgent: vi.fn(),
      },
      acpRolloutStore: {
        appendUpdate: vi.fn(),
        readUpdates: vi.fn(() => []),
        readReplay: vi.fn(() => rolloutReplay),
      },
      acpSessionStore: {
        listSessions: () => [session],
        getSession: () => session,
        upsertSession: vi.fn(),
      },
      captureStores: [],
      createAcpClient: () =>
        ({
          initialize: vi.fn(async () => undefined),
          loadSession,
          readReplay: vi.fn(() => ({
            entries: [],
            messages: [],
            pagination: {
              supportsPagination: false,
              hasPreviousPage: false,
            },
            threadStatus: "idle",
          })),
          dispose: vi.fn(async () => undefined),
          refreshSession: vi.fn(async () => undefined),
        }) as never,
      emit: vi.fn(async () => undefined),
      handleServerRequest: vi.fn(async () => ({ decision: "accept" })),
    });

    const result = await adapter.readReplay(backendId, "session-1");
    // The real conversation from the rollout — not the lone session_context.
    expect(result.messages).toHaveLength(2);
    expect(result.lastAssistantMessage).toBe("It is PwrSnap.");
    expect(
      result.messages.some((message) =>
        message.text?.includes("session_context"),
      ),
    ).toBe(false);
    // session/load is still invoked to resume the agent session, but its
    // bogus <session_context> replay is discarded in favor of the rollout.
    expect(loadSession).toHaveBeenCalled();

    await adapter.close();
  });

  it("prefers session/load history observed through ACP notifications", async () => {
    const backendId = "acp:grok" as AcpBackendId;
    const agent: AcpInstalledAgentRecord = {
      ...buildInstalledAgent(),
      backendId,
      registryId: "grok",
      name: "Grok",
      runtimeCapabilities: {
        schemaVersion: 1,
        status: "discovered",
        agentCapabilities: {
          loadSession: true,
        },
      },
    };
    const session: AcpSessionMetadata = {
      backendId,
      sessionId: "session-1",
      title: "Grok thread",
      createdAt: 1000,
      updatedAt: 1000,
      executionMode: "default",
      status: "idle",
      hasConversationHistory: true,
    };
    const rolloutReplay = {
      entries: [
        {
          type: "message" as const,
          id: "assistant:rollout",
          role: "assistant" as const,
          text: "Stale rollout reply",
          createdAt: 1001,
        },
      ],
      messages: [
        {
          id: "assistant:rollout",
          role: "assistant" as const,
          text: "Stale rollout reply",
          createdAt: 1001,
        },
      ],
      lastAssistantMessage: "Stale rollout reply",
      pagination: {
        supportsPagination: false,
        hasPreviousPage: false,
      },
      threadStatus: "idle" as const,
    };
    const providerReplay = {
      entries: [
        {
          type: "message" as const,
          id: "user:provider",
          role: "user" as const,
          text: "Timestamped provider prompt",
          createdAt: 1001,
        },
        {
          type: "message" as const,
          id: "assistant:provider",
          role: "assistant" as const,
          phase: "final" as const,
          text: "Timestamped provider reply",
          createdAt: 1002,
        },
      ],
      messages: [
        {
          id: "user:provider",
          role: "user" as const,
          text: "Timestamped provider prompt",
          createdAt: 1001,
        },
        {
          id: "assistant:provider",
          role: "assistant" as const,
          text: "Timestamped provider reply",
          createdAt: 1002,
        },
      ],
      lastUserMessage: "Timestamped provider prompt",
      lastAssistantMessage: "Timestamped provider reply",
      pagination: {
        supportsPagination: false,
        hasPreviousPage: false,
      },
      threadStatus: "idle" as const,
    };
    const loadSession = vi.fn(async () => providerReplay);
    const adapter = createTestAcpBackendAdapter({
      acpAgentStore: {
        getInstalledAgent: () => agent,
        listInstalledAgents: () => [agent],
        upsertInstalledAgent: vi.fn(),
      },
      acpRolloutStore: {
        appendUpdate: vi.fn(),
        readUpdates: vi.fn(() => []),
        readReplay: vi.fn(() => rolloutReplay),
      },
      acpSessionStore: {
        listSessions: () => [session],
        getSession: () => session,
        upsertSession: vi.fn(),
      },
      captureStores: [],
      createAcpClient: () =>
        ({
          didSessionLoadReplayHistory: () => true,
          dispose: vi.fn(async () => undefined),
          initialize: vi.fn(async () => undefined),
          loadSession,
          readReplay: vi.fn(() => ({
            entries: [],
            messages: [],
            pagination: {
              supportsPagination: false,
              hasPreviousPage: false,
            },
            threadStatus: "idle",
          })),
          refreshSession: vi.fn(async () => undefined),
        }) as never,
      emit: vi.fn(async () => undefined),
      handleServerRequest: vi.fn(async () => ({ decision: "accept" })),
    });

    const replay = await adapter.readReplay(backendId, "session-1");
    expect(replay).toMatchObject({
      lastAssistantMessage: "Timestamped provider reply",
    });
    expect(replay.entries.map((entry) => entry.turn)).toEqual([
      {
        id: "inferred:user:provider",
        status: "completed",
        startedAt: 1001,
        completedAt: 1002,
        durationMs: 1,
      },
      {
        id: "inferred:user:provider",
        status: "completed",
        startedAt: 1001,
        completedAt: 1002,
        durationMs: 1,
      },
    ]);
    expect(loadSession).toHaveBeenCalledOnce();

    await adapter.close();
  });

  it("falls back to rollout history when Kimi session/load returns no replay", async () => {
    const backendId = "acp:kimi" as AcpBackendId;
    const agent: AcpInstalledAgentRecord = {
      ...buildInstalledAgent(),
      backendId,
      registryId: "kimi",
      name: "Kimi Code CLI",
      runtimeCapabilities: {
        schemaVersion: 1,
        status: "discovered",
        agentCapabilities: {
          // Real Kimi replays history via session/load, so the adapter calls
          // it; this case exercises the empty-replay -> rollout fallback.
          loadSession: true,
          sessionHistoryReplay: true,
        },
      },
    };
    const session: AcpSessionMetadata = {
      backendId,
      sessionId: "session-1",
      title: "Kimi thread",
      createdAt: 1000,
      updatedAt: 1000,
      executionMode: "default",
      status: "idle",
      hasConversationHistory: true,
    };
    const replay = {
      entries: [
        {
          type: "message" as const,
          id: "assistant:1",
          role: "assistant" as const,
          text: "Restored from rollout",
          createdAt: 1001,
        },
      ],
      messages: [
        {
          id: "assistant:1",
          role: "assistant" as const,
          text: "Restored from rollout",
          createdAt: 1001,
        },
      ],
      lastAssistantMessage: "Restored from rollout",
      pagination: {
        supportsPagination: false,
        hasPreviousPage: false,
      },
      threadStatus: "idle" as const,
    };
    const loadSession = vi.fn(async () => ({
      entries: [],
      messages: [],
      pagination: {
        supportsPagination: false,
        hasPreviousPage: false,
      },
      threadStatus: "idle" as const,
    }));
    const adapter = createTestAcpBackendAdapter({
      acpAgentStore: {
        getInstalledAgent: () => agent,
        listInstalledAgents: () => [agent],
        upsertInstalledAgent: vi.fn(),
      },
      acpRolloutStore: {
        appendUpdate: vi.fn(),
        readUpdates: vi.fn(() => []),
        readReplay: vi.fn(() => replay),
      },
      acpSessionStore: {
        listSessions: () => [session],
        getSession: () => session,
        upsertSession: vi.fn(),
      },
      captureStores: [],
      createAcpClient: () =>
        ({
          initialize: vi.fn(async () => undefined),
          loadSession,
          readReplay: vi.fn(() => ({
            entries: [],
            messages: [],
            pagination: {
              supportsPagination: false,
              hasPreviousPage: false,
            },
            threadStatus: "idle",
          })),
          dispose: vi.fn(async () => undefined),
          refreshSession: vi.fn(async () => undefined),
        }) as never,
      emit: vi.fn(async () => undefined),
      handleServerRequest: vi.fn(async () => ({ decision: "accept" })),
    });

    await expect(adapter.readReplay(backendId, "session-1")).resolves.toMatchObject({
      lastAssistantMessage: "Restored from rollout",
    });
    expect(loadSession).toHaveBeenCalled();

    await adapter.close();
  });

  it("bounds close while ACP initialization is pending", async () => {
    vi.useFakeTimers();
    try {
      const backendId = "acp:gemini" as AcpBackendId;
      const agent = buildInstalledAgent();
      const initialize = vi.fn(() => new Promise<void>(() => undefined));
      const dispose = vi.fn(async () => undefined);
      const adapter = createTestAcpBackendAdapter({
        acpAgentStore: {
          getInstalledAgent: () => agent,
          listInstalledAgents: () => [agent],
          upsertInstalledAgent: vi.fn(),
        },
        captureStores: [],
        closeTimeoutMs: 25,
        createAcpClient: () => ({ initialize, dispose }) as never,
        discoverLocalAcpAgents: async () => [],
        emit: vi.fn(async () => undefined),
        handleServerRequest: vi.fn(async () => ({ decision: "accept" })),
      });

      void adapter.getClient(backendId).catch(() => undefined);
      await vi.waitFor(() => expect(initialize).toHaveBeenCalledOnce());
      const close = adapter.close().then(() => undefined, error => error);
      await vi.waitFor(() => expect(dispose).toHaveBeenCalledOnce());
      await vi.advanceTimersByTimeAsync(25);

      expect(await close).toMatchObject({ message: "ACP backend close timed out" });
      await expect(adapter.getClient(backendId)).rejects.toThrow(
        "ACP backend adapter is closed",
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps non-loadable sessions on their owner while new sessions use a replacement client", async () => {
    const backendId = "acp:kimi" as AcpBackendId;
    const firstAgent: AcpInstalledAgentRecord = {
      ...buildInstalledAgent(),
      backendId,
      registryId: "kimi",
      name: "Kimi Code CLI",
      activeCommand: "/path/kimi",
      launchDescriptor: {
        backendId,
        registryId: "kimi",
        distributionKind: "local",
        command: "/path/kimi",
        args: ["acp"],
        env: {},
      },
    };
    const overrideAgent: AcpInstalledAgentRecord = {
      ...firstAgent,
      activeCommand: "/override/kimi",
      launchDescriptor: {
        ...firstAgent.launchDescriptor!,
        command: "/override/kimi",
      },
    };
    let discovered = firstAgent;
    const firstDispose = vi.fn(async () => undefined);
    const firstClient = {
      dispose: firstDispose,
      hasActiveOperations: () => false,
      hasActiveTurns: () => false,
      hasRetainableSessions: () => true,
      initialize: vi.fn(async () => undefined),
      ownsSession: (sessionId: string) => sessionId === "session-1",
      supportsSessionLoad: () => false,
    };
    const secondOwnedSessions = new Set<string>();
    const secondDispose = vi.fn(async () => undefined);
    const secondClient = {
      dispose: secondDispose,
      hasActiveOperations: () => false,
      hasActiveTurns: () => false,
      hasRetainableSessions: () => secondOwnedSessions.size > 0,
      initialize: vi.fn(async () => undefined),
      ownsSession: (sessionId: string) => secondOwnedSessions.has(sessionId),
      supportsSessionLoad: () => false,
      startSession: vi.fn(async () => {
        secondOwnedSessions.add("session-2");
        return { sessionId: "session-2" };
      }),
    };
    const createAcpClient = vi
      .fn()
      .mockReturnValueOnce(firstClient)
      .mockReturnValueOnce(secondClient);
    const adapter = createTestAcpBackendAdapter({
      acpAgentStore: null,
      captureStores: [],
      createAcpClient: createAcpClient as never,
      discoverLocalAcpAgents: async () => [discovered],
      emit: vi.fn(async () => undefined),
      handleServerRequest: vi.fn(async () => ({ decision: "accept" })),
    });

    await adapter.discoverAvailableAgents(
      issueProviderDiscoveryPermit("startup"),
    );
    await expect(adapter.getClient(backendId)).resolves.toBe(firstClient);
    discovered = overrideAgent;
    adapter.invalidateLocalAgentDiscovery();
    await adapter.discoverAvailableAgents(
      issueProviderDiscoveryPermit("settings-user-action"),
    );

    await expect(
      lookupSessionClient(adapter, backendId, "session-1"),
    ).resolves.toBe(firstClient);
    expect(firstDispose).not.toHaveBeenCalled();
    await expect(adapter.getClient(backendId)).resolves.toBe(secondClient);
    expect(createAcpClient).toHaveBeenNthCalledWith(2, overrideAgent);

    await secondClient.startSession();
    await expect(
      lookupSessionClient(adapter, backendId, "session-2"),
    ).resolves.toBe(secondClient);

    await adapter.close();
    await adapter.close();
    expect(firstDispose).toHaveBeenCalledOnce();
    expect(secondDispose).toHaveBeenCalledOnce();
  });

  it("blocks new ACP launches after config invalidation without stranding an existing session", async () => {
    const backendId = "acp:gemini" as AcpBackendId;
    let currentFingerprint = "gemini-one";
    const firstAgent: AcpInstalledAgentRecord = {
      ...buildInstalledAgent(),
      configDependencyFingerprint: currentFingerprint,
      activeCommand: "/path/gemini-one",
      launchDescriptor: {
        backendId,
        registryId: "gemini",
        distributionKind: "local",
        command: "/path/gemini-one",
        args: ["--acp", "--skip-trust"],
        env: {},
      },
    };
    const replacementAgent: AcpInstalledAgentRecord = {
      ...firstAgent,
      configDependencyFingerprint: "gemini-two",
      activeCommand: "/path/gemini-two",
      launchDescriptor: {
        ...firstAgent.launchDescriptor!,
        command: "/path/gemini-two",
      },
    };
    let discovered = firstAgent;
    const firstClient = {
      dispose: vi.fn(async () => undefined),
      hasActiveOperations: () => false,
      hasActiveTurns: () => false,
      hasRetainableSessions: () => true,
      initialize: vi.fn(async () => undefined),
      ownsSession: (sessionId: string) => sessionId === "session-1",
      supportsSessionLoad: () => false,
    };
    const secondClient = {
      dispose: vi.fn(async () => undefined),
      hasActiveOperations: () => false,
      hasActiveTurns: () => false,
      hasRetainableSessions: () => false,
      initialize: vi.fn(async () => undefined),
      ownsSession: () => false,
      supportsSessionLoad: () => false,
    };
    const createAcpClient = vi
      .fn()
      .mockReturnValueOnce(firstClient)
      .mockReturnValueOnce(secondClient);
    const adapter = createTestAcpBackendAdapter({
      acpAgentStore: null,
      captureStores: [],
      createAcpClient: createAcpClient as never,
      discoverLocalAcpAgents: async () => [discovered],
      resolveProviderDependencyFingerprint: () => currentFingerprint,
      emit: vi.fn(async () => undefined),
      handleServerRequest: vi.fn(async () => ({ decision: "accept" })),
    });

    await adapter.discoverAvailableAgents(
      issueProviderDiscoveryPermit("startup"),
    );
    await expect(adapter.getClient(backendId)).resolves.toBe(firstClient);
    currentFingerprint = "gemini-two";
    adapter.invalidateRuntimeSelections(["gemini"]);

    await expect(adapter.getClient(backendId)).rejects.toThrow(
      "Refresh this provider in Settings before starting new work",
    );
    await expect(
      lookupSessionClient(adapter, backendId, "session-1"),
    ).resolves.toBe(firstClient);
    expect(firstClient.dispose).not.toHaveBeenCalled();

    discovered = replacementAgent;
    await adapter.discoverAvailableAgents(
      issueProviderDiscoveryPermit("settings-user-action"),
    );
    await expect(adapter.getClient(backendId)).resolves.toBe(secondClient);
    expect(createAcpClient).toHaveBeenNthCalledWith(2, replacementAgent);

    await adapter.close();
  });

  it("adopts a newer durable launch identity over stale local discovery", async () => {
    const backendId = "acp:kimi" as AcpBackendId;
    const firstAgent: AcpInstalledAgentRecord = {
      ...buildInstalledAgent(),
      backendId,
      registryId: "kimi",
      name: "Kimi Code CLI",
      activeCommand: "/path/kimi",
      launchDescriptor: {
        backendId,
        registryId: "kimi",
        distributionKind: "local",
        command: "/path/kimi",
        args: ["acp"],
        env: {},
      },
    };
    const replacementAgent: AcpInstalledAgentRecord = {
      ...firstAgent,
      updatedAt: firstAgent.updatedAt + 1,
      activeCommand: "/replacement/kimi",
      launchDescriptor: {
        ...firstAgent.launchDescriptor!,
        command: "/replacement/kimi",
      },
    };
    let durableAgent = firstAgent;
    const firstClient = {
      dispose: vi.fn(async () => undefined),
      hasActiveOperations: () => false,
      hasActiveTurns: () => false,
      initialize: vi.fn(async () => undefined),
    };
    const secondClient = {
      dispose: vi.fn(async () => undefined),
      hasActiveOperations: () => false,
      hasActiveTurns: () => false,
      initialize: vi.fn(async () => undefined),
    };
    const createAcpClient = vi
      .fn()
      .mockReturnValueOnce(firstClient)
      .mockReturnValueOnce(secondClient);
    const adapter = createTestAcpBackendAdapter({
      acpAgentStore: {
        getInstalledAgent: () => durableAgent,
        listInstalledAgents: () => [durableAgent],
        upsertInstalledAgent: (agent) => {
          durableAgent = agent;
        },
      },
      captureStores: [],
      createAcpClient: createAcpClient as never,
      discoverLocalAcpAgents: async () => [firstAgent],
      emit: vi.fn(async () => undefined),
      handleServerRequest: vi.fn(async () => ({ decision: "accept" })),
    });

    await adapter.discoverAvailableAgents(
      issueProviderDiscoveryPermit("startup"),
    );
    await expect(adapter.getClient(backendId)).resolves.toBe(firstClient);

    // Settings discovery owns its own explicit probe and writes the shared
    // durable cache. The adapter's earlier local snapshot must not override it.
    durableAgent = replacementAgent;
    await expect(adapter.listAvailableAgents()).resolves.toEqual([
      expect.objectContaining({ activeCommand: "/replacement/kimi" }),
    ]);
    await expect(adapter.getClient(backendId)).resolves.toBe(secondClient);
    expect(createAcpClient).toHaveBeenNthCalledWith(2, replacementAgent);
    expect(firstClient.dispose).toHaveBeenCalledOnce();

    await adapter.close();
  });

  it("isolates changed session environments and restores defaults when cleared", async () => {
    const backendId = "acp:gemini" as AcpBackendId;
    const agent = {
      ...buildInstalledAgent(),
      launchDescriptor: {
        backendId,
        registryId: "gemini",
        distributionKind: "local" as const,
        command: "/fixture/gemini",
        args: [],
        env: { ORIGINAL: "yes" },
      },
    };
    const session = { backendId, sessionId: "session-1", status: "idle", cwd: "/fixture" } as AcpSessionMetadata;
    const makeClient = () => ({
      initialize: vi.fn(async () => undefined),
      ensureSession: vi.fn(async () => undefined),
      dispose: vi.fn(async () => undefined),
      ownsSession: () => true,
      supportsSessionLoad: vi.fn(() => true),
    });
    const original = makeClient();
    const failed = makeClient();
    failed.ensureSession.mockRejectedValueOnce(new Error("load failed"));
    const changed = makeClient();
    const cleared = makeClient();
    const createAcpClient = vi.fn()
      .mockReturnValueOnce(original)
      .mockReturnValueOnce(failed)
      .mockReturnValueOnce(changed)
      .mockReturnValueOnce(cleared);
    const adapter = createTestAcpBackendAdapter({
      acpAgentStore: null,
      acpSessionStore: {
        listSessions: () => [session],
        getSession: () => session,
        upsertSession: vi.fn(),
      },
      captureStores: [],
      createAcpClient: createAcpClient as never,
      discoverLocalAcpAgents: async () => [agent],
      emit: vi.fn(async () => undefined),
      handleServerRequest: vi.fn(async () => ({ decision: "accept" })),
    });
    try {
      await adapter.discoverAvailableAgents(issueProviderDiscoveryPermit("startup"));
      original.supportsSessionLoad.mockReturnValue(false);
      await expect(adapter.prepareSessionEnvironment(backendId, session.sessionId, { PATH: "/fixture/node/bin" }))
        .rejects.toThrow("cannot reload");
      expect(createAcpClient).toHaveBeenCalledOnce();
      original.supportsSessionLoad.mockReturnValue(true);
      await expect(adapter.prepareSessionEnvironment(backendId, session.sessionId, { PATH: "/fixture/node/bin" }))
        .rejects.toThrow("load failed");
      expect(failed.dispose).toHaveBeenCalledOnce();
      await expect(lookupSessionClient(adapter, backendId, session.sessionId)).resolves.toBe(original);
      await adapter.prepareSessionEnvironment(backendId, session.sessionId, { PATH: "/fixture/node/bin" });
      expect(createAcpClient.mock.calls[2][0].launchDescriptor.env).toEqual({
        ORIGINAL: "yes", PATH: "/fixture/node/bin",
      });
      expect(changed.ensureSession).toHaveBeenCalledWith(session);
      await expect(lookupSessionClient(adapter, backendId, session.sessionId)).resolves.toBe(changed);
      await expect(lookupSessionClient(adapter, backendId, "other-session")).resolves.toBe(original);
      await adapter.prepareSessionEnvironment(backendId, session.sessionId, { PATH: "/fixture/node/bin" });
      expect(createAcpClient).toHaveBeenCalledTimes(3);
      await adapter.prepareSessionEnvironment(backendId, session.sessionId);
      expect(createAcpClient.mock.calls[3][0].launchDescriptor.env).toEqual({ ORIGINAL: "yes" });
      expect(changed.dispose).toHaveBeenCalledOnce();
      expect(original.dispose).not.toHaveBeenCalled();
      await expect(lookupSessionClient(adapter, backendId, session.sessionId)).resolves.toBe(cleared);
    } finally {
      await adapter.close();
    }
    expect(original.dispose).toHaveBeenCalledOnce();
    expect(cleared.dispose).toHaveBeenCalledOnce();
  });

  it.each([false, true])("restores interleaved monitor output and includes late results (changed reply: %s)", async (changed) => {
    const root = await mkdtemp(path.join(os.tmpdir(), "agy-archive-monitor-"));
    const backendId = "acp:antigravity";
    const sessionId = "archive-monitor";
    const started = 1_795_600_000_000;
    let session: AcpSessionMetadata = {
      backendId, sessionId, status: "idle", cwd: root, title: "Monitor archive", createdAt: started,
      updatedAt: started + 300, archivedAt: started + 400, executionMode: "default", hasConversationHistory: true,
    };
    const rollout = new AcpRolloutStore(root);
    const makeReplay = (replyAt: number, reply: string, interleave: boolean) => {
      const normalizer = new AcpSessionReplayNormalizer();
      normalizer.recordUserPrompt({ sessionId, turnId: "turn", receivedAt: started, prompt: "Prompt" });
      if (interleave) normalizer.apply({
        sessionId, receivedAt: started + 100, update: {
          sessionUpdate: "agent_message_chunk", messageId: "monitor",
          content: { type: "text", text: "Monitor finished" },
        },
      });
      normalizer.apply({
        sessionId, receivedAt: replyAt, update: {
          sessionUpdate: "agent_message_chunk", messageId: "reply", content: { type: "text", text: reply },
        },
      });
      return normalizer.recordTurnFinished("turn", started + 300);
    };
    const candidate = makeReplay(started, changed ? "Changed reply" : "Reply", false);
    const agent = buildAntigravityQuotaAgent(process.execPath);
    const adapter = createTestAcpBackendAdapter({
      acpAgentStore: null, acpRolloutStore: rollout,
      acpSessionStore: { listSessions: () => [session], getSession: () => session },
      captureStores: [], discoverLocalAcpAgents: async () => [agent],
      createAcpClient: () => ({
        initialize: async () => {}, dispose: async () => {}, ensureSession: async () => {},
        supportsArchivedSessionRestore: () => true, ownsSession: () => true,
        supportsSessionLoad: () => true, readReplay: () => candidate,
      }) as never,
      emit: async () => {}, handleServerRequest: async () => ({}),
    });
    try {
      await adapter.discoverAvailableAgents(issueProviderDiscoveryPermit("startup"));
      const archivedAt = session.archivedAt!;
      const original = makeReplay(started + 200, "Reply", true);
      // Runtime monitor rows are normalized independently from provider turns.
      const archived = { ...original, entries: original.entries.map((entry) =>
        entry.id === "monitor" ? { ...entry, turn: undefined } : entry) };
      await rollout.writeArchiveReplay({ backendId, sessionId, archivedAt, replay: archived });
      for (const [messageId, receivedAt, text] of [
        ["monitor", started + 100, "Monitor finished"], ["late", archivedAt + 1, "Late result"],
      ] as const) {
        adapter.persistSyntheticAssistantMessage({
          backend: backendId, sessionId, messageId, receivedAt, text, source: "pwragent_task_monitor",
        });
      }
      const displayed = await adapter.readReplay(backendId, sessionId);
      if (changed) {
        await expect(adapter.restoreWorktreeSession(backendId, sessionId)).rejects.toThrow("did not reproduce");
        return;
      }
      await adapter.restoreWorktreeSession(backendId, sessionId);
      session = { ...session, archivedAt: undefined };
      await adapter.discardAntigravityArchiveReplay(session, archivedAt);
      const expected = ["Prompt", "Monitor finished", "Reply", "Late result"];
      expect(displayed.messages.map(({ text }) => text)).toEqual(expected);
      expect((await adapter.readReplay(backendId, sessionId)).messages.map(({ text }) => text)).toEqual(expected);
      const metadata = new AcpRolloutStore(root).readUpdates(session).find(({ update }) =>
        update.kind === "pwragent_synthetic_archive_positions"
      );
      expect(metadata?.update.positions).toEqual([["monitor", "message:user:turn"], ["late", "message:reply"]]);
    } finally {
      await adapter.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  async function expectAntigravitySessionUpdaterGuard(managed: boolean, shellValue: string | undefined) {
    const root = await mkdtemp(path.join(os.tmpdir(), "agy-session-env-test-"));
    vi.stubEnv("PWRAGENT_HOME", root);
    try {
      const binary = managed
        ? path.join(root, "agents", "antigravity", "versions", `1.5.14-${"a".repeat(128)}`, "agy")
        : path.join(root, "standalone");
      await mkdir(path.dirname(binary), { recursive: true });
      await writeFile(binary, "fixture binary", { mode: 0o700 });
      const command = path.join(root, "agy");
      await symlink(binary, command);
      const backendId = "acp:antigravity";
      const agent: AcpInstalledAgentRecord = {
        ...buildInstalledAgent(),
        backendId,
        registryId: "antigravity",
        launchDescriptor: {
          backendId, registryId: "antigravity", distributionKind: "local",
          command, args: ["acp"],
          env: managed ? { AGY_CLI_DISABLE_AUTO_UPDATE: "true" } : {},
        },
      };
      const session: AcpSessionMetadata = {
        backendId, sessionId: "session-1", status: "idle", cwd: root,
        title: "Fixture session", createdAt: 1000, updatedAt: 1000, executionMode: "default",
      };
      const createAcpClient = vi.fn((_agent: AcpInstalledAgentRecord) => ({
        initialize: vi.fn(async () => undefined),
        ensureSession: vi.fn(async () => undefined),
        closeSessionForTransfer: vi.fn(async () => undefined),
        dispose: vi.fn(async () => undefined),
        ownsSession: () => true,
        supportsSessionLoad: () => true,
        supportsArchivedSessionRestore: () => true,
      }));
      const adapter = createTestAcpBackendAdapter({
        acpAgentStore: null,
        acpSessionStore: { listSessions: () => [session], getSession: () => session },
        captureStores: [],
        createAcpClient: createAcpClient as never,
        discoverLocalAcpAgents: async () => [agent],
        emit: async () => {},
        handleServerRequest: async () => ({ decision: "accept" }),
      });
      try {
        await adapter.discoverAvailableAgents(issueProviderDiscoveryPermit("startup"));
        const shellEnvironment = {
          PROFILE: "fixture",
          ...(shellValue !== undefined ? { AGY_CLI_DISABLE_AUTO_UPDATE: shellValue } : {}),
        };
        await adapter.prepareSessionEnvironment(backendId, session.sessionId, shellEnvironment);
        const prepared = createAcpClient.mock.lastCall?.[0].launchDescriptor;
        session.archivedAt = 1000;
        await adapter.restoreWorktreeSession(backendId, session.sessionId);
        const restored = createAcpClient.mock.lastCall?.[0].launchDescriptor;
        for (const descriptor of [prepared, restored]) {
          expect(descriptor?.command).toBe(command);
          expect(descriptor?.env.PROFILE).toBe("fixture");
          expect(descriptor?.env.AGY_CLI_DISABLE_AUTO_UPDATE).toBe(managed ? "true" : shellValue);
        }
      } finally {
        await adapter.close();
      }
    } finally {
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    }
  }

  it.skipIf(process.platform === "win32")("keeps the updater disabled when a managed thread setup exports false", async () => {
    await expectAntigravitySessionUpdaterGuard(true, "false");
  });

  it.skipIf(process.platform === "win32")("preserves updater ownership across prepared and restored session environments", async () => {
    await fc.assert(fc.asyncProperty(
      fc.boolean(),
      fc.option(fc.string({ maxLength: 12 }), { nil: undefined }),
      expectAntigravitySessionUpdaterGuard,
    ), { numRuns: 20 });
  });

  it.skipIf(process.platform === "win32")("resolves baseEnv during session environment preparation only for bare Antigravity commands that still need updater detection", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "acp-session-base-env-prop-"));
    vi.stubEnv("PWRAGENT_HOME", root);
    try {
      const managedBinDir = path.join(root, "managed-bin");
      const managedTarget = path.join(root, "agents", "antigravity", "versions", `1.6.7-${"b".repeat(128)}`, "agy");
      await mkdir(managedBinDir, { recursive: true });
      await mkdir(path.dirname(managedTarget), { recursive: true });
      await writeFile(managedTarget, "fixture binary", { mode: 0o700 });
      await symlink(managedTarget, path.join(managedBinDir, "agy"));

      const cases = (["acp:antigravity", "acp:grok", "acp:gemini"] as const).flatMap((backendId) =>
        (["bare", "path"] as const).flatMap((commandShape) =>
          ([undefined, "true", "false"] as const).map((shellUpdaterValue) => ({
            backendId,
            commandShape,
            shellUpdaterValue,
          })),
        ),
      );

      for (const { backendId, commandShape, shellUpdaterValue } of cases) {
        const registryId = backendId === "acp:antigravity"
          ? "antigravity"
          : backendId === "acp:grok"
            ? "grok"
            : "gemini";
        const command = commandShape === "bare"
          ? (backendId === "acp:antigravity" ? "agy" : registryId)
          : (backendId === "acp:antigravity" ? managedTarget : path.join(root, registryId));
        const agent: AcpInstalledAgentRecord = {
          ...buildInstalledAgent(),
          backendId,
          registryId,
          launchDescriptor: {
            backendId,
            registryId,
            distributionKind: "local",
            command,
            args: backendId === "acp:antigravity" ? ["acp"] : [],
            env: {},
          },
        };
        const session: AcpSessionMetadata = {
          backendId,
          sessionId: "session-env-lazy-1",
          status: "idle",
          cwd: root,
          title: "Fixture session",
          createdAt: 1000,
          updatedAt: 1000,
          executionMode: "default",
        };
        const resolveBaseEnv = vi.fn(async () => ({ PATH: managedBinDir }));
        const createAcpClient = vi.fn((_agent: AcpInstalledAgentRecord) => ({
          initialize: vi.fn(async () => undefined),
          ensureSession: vi.fn(async () => undefined),
          closeSessionForTransfer: vi.fn(async () => undefined),
          dispose: vi.fn(async () => undefined),
          ownsSession: () => true,
          supportsSessionLoad: () => true,
          readReplay: () => new AcpSessionReplayNormalizer().replay(),
        }));
        const adapter = createTestAcpBackendAdapter({
          acpAgentStore: null,
          acpSessionStore: { listSessions: () => [session], getSession: () => session },
          captureStores: [],
          createAcpClient: createAcpClient as never,
          discoverLocalAcpAgents: async () => [agent],
          emit: async () => {},
          handleServerRequest: async () => ({ decision: "accept" }),
          resolveBaseEnv,
        });
        try {
          await adapter.discoverAvailableAgents(issueProviderDiscoveryPermit("startup"));
          const shellEnvironment = {
            PROFILE: "fixture",
            ...(shellUpdaterValue !== undefined ? { AGY_CLI_DISABLE_AUTO_UPDATE: shellUpdaterValue } : {}),
          };
          await adapter.prepareSessionEnvironment(backendId, session.sessionId, shellEnvironment);
          const expectedBaseEnvNeeded = backendId === "acp:antigravity"
            && commandShape === "bare"
            && shellUpdaterValue !== "true";
          expect(resolveBaseEnv).toHaveBeenCalledTimes(expectedBaseEnvNeeded ? 1 : 0);
          const prepared = createAcpClient.mock.lastCall?.[0].launchDescriptor;
          if (backendId === "acp:antigravity") {
            expect(prepared?.env.AGY_CLI_DISABLE_AUTO_UPDATE).toBe("true");
          }
        } finally {
          await adapter.close();
        }
      }
    } finally {
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each([false, true])("reconciles provider changes for idle environment clients (selection cleared: %s)", async (cleared) => {
    const backendId = "acp:gemini" as AcpBackendId;
    let agent: AcpInstalledAgentRecord = {
      ...buildInstalledAgent(),
      launchDescriptor: {
        backendId, registryId: "gemini", distributionKind: "local",
        command: "/fixture/gemini", args: [], env: { PROVIDER: "original" },
      },
    };
    const session = { backendId, sessionId: "session-1", status: "idle", cwd: "/fixture" } as AcpSessionMetadata;
    const makeClient = () => ({
      initialize: vi.fn(async () => undefined),
      ensureSession: vi.fn(async () => undefined),
      dispose: vi.fn(async () => undefined),
      ownsSession: () => true,
      hasActiveTurns: vi.fn(() => false),
      hasActiveOperations: vi.fn(() => false),
      supportsSessionLoad: () => true,
    });
    const clients: ReturnType<typeof makeClient>[] = [];
    const createAcpClient = vi.fn(() => {
      const client = makeClient();
      clients.push(client);
      return client;
    });
    const adapter = createTestAcpBackendAdapter({
      acpAgentStore: null,
      acpSessionStore: { listSessions: () => [session], getSession: () => session, upsertSession: vi.fn() },
      captureStores: [],
      createAcpClient: createAcpClient as never,
      discoverLocalAcpAgents: async () => [agent],
      emit: vi.fn(async () => undefined),
      handleServerRequest: vi.fn(async () => ({ decision: "accept" })),
    });
    try {
      await adapter.discoverAvailableAgents(issueProviderDiscoveryPermit("startup"));
      await adapter.prepareSessionEnvironment(backendId, session.sessionId, { PATH: "/fixture/node/bin" });
      if (cleared) await adapter.prepareSessionEnvironment(backendId, session.sessionId);
      const previous = clients.at(-1)!;
      const previousCount = clients.length;
      previous.hasActiveTurns.mockReturnValue(true);
      agent = {
        ...agent,
        activeCommand: "/replacement/gemini",
        launchDescriptor: {
          ...agent.launchDescriptor!, command: "/replacement/gemini", args: ["--new-option"], env: { PROVIDER: "updated" },
        },
      };
      adapter.invalidateLocalAgentDiscovery();
      await adapter.discoverAvailableAgents(issueProviderDiscoveryPermit("settings-user-action"));
      await expect(lookupSessionClient(adapter, backendId, session.sessionId)).resolves.toBe(previous);
      previous.hasActiveTurns.mockReturnValue(false);
      previous.hasActiveOperations.mockReturnValue(true);
      await expect(lookupSessionClient(adapter, backendId, session.sessionId)).resolves.toBe(previous);
      expect(previous.dispose).not.toHaveBeenCalled();
      expect(clients).toHaveLength(previousCount);
      previous.hasActiveOperations.mockReturnValue(false);
      const failed = makeClient();
      failed.ensureSession.mockRejectedValueOnce(new Error("replacement could not load session"));
      createAcpClient.mockImplementationOnce(() => {
        clients.push(failed);
        return failed;
      });
      await expect(lookupSessionClient(adapter, backendId, session.sessionId)).resolves.toBe(previous);
      expect(failed.dispose).toHaveBeenCalledOnce();
      expect(previous.dispose).not.toHaveBeenCalled();
      // Concurrent lookups and turn preparation must load exactly one replacement.
      const [first, second] = await Promise.all([
        lookupSessionClient(adapter, backendId, session.sessionId),
        lookupSessionClient(adapter, backendId, session.sessionId),
        adapter.prepareSessionEnvironment(backendId, session.sessionId, cleared ? undefined : { PATH: "/fixture/node/bin" }),
      ]);
      expect(clients).toHaveLength(previousCount + 2);
      expect(first).toBe(clients.at(-1));
      expect(second).toBe(first);
      expect(clients.at(-1)!.ensureSession).toHaveBeenCalledWith(session);
      expect(previous.dispose).toHaveBeenCalledOnce();
      expect(createAcpClient).toHaveBeenLastCalledWith(expect.objectContaining({
        launchDescriptor: expect.objectContaining({
          command: "/replacement/gemini", args: ["--new-option"],
          env: cleared ? { PROVIDER: "updated" } : { PROVIDER: "updated", PATH: "/fixture/node/bin" },
        }),
      }));
    } finally {
      await adapter.close();
    }
  });

  it("replaces the owner of a loadable session after launch identity changes", async () => {
    const backendId = "acp:gemini" as AcpBackendId;
    const firstAgent: AcpInstalledAgentRecord = {
      ...buildInstalledAgent(),
      activeCommand: "/path/gemini",
      launchDescriptor: {
        backendId,
        registryId: "gemini",
        distributionKind: "local",
        command: "/path/gemini",
        args: ["--acp", "--skip-trust"],
        env: {},
      },
      runtimeCapabilities: {
        schemaVersion: 1,
        status: "discovered",
        agentCapabilities: {
          loadSession: true,
        },
      },
    };
    const overrideAgent: AcpInstalledAgentRecord = {
      ...firstAgent,
      activeCommand: "/override/gemini",
      launchDescriptor: {
        ...firstAgent.launchDescriptor!,
        command: "/override/gemini",
      },
    };
    let discovered = firstAgent;
    const firstDispose = vi.fn(async () => undefined);
    const firstClient = {
      dispose: firstDispose,
      hasActiveOperations: () => false,
      hasActiveTurns: () => false,
      hasRetainableSessions: () => true,
      initialize: vi.fn(async () => undefined),
      ownsSession: (sessionId: string) => sessionId === "session-1",
      supportsSessionLoad: () => true,
    };
    const secondDispose = vi.fn(async () => undefined);
    const secondClient = {
      dispose: secondDispose,
      hasActiveOperations: () => false,
      hasActiveTurns: () => false,
      hasRetainableSessions: () => false,
      initialize: vi.fn(async () => undefined),
      ownsSession: () => false,
      supportsSessionLoad: () => true,
    };
    const adapter = createTestAcpBackendAdapter({
      acpAgentStore: null,
      captureStores: [],
      createAcpClient: vi
        .fn()
        .mockReturnValueOnce(firstClient)
        .mockReturnValueOnce(secondClient) as never,
      discoverLocalAcpAgents: async () => [discovered],
      emit: vi.fn(async () => undefined),
      handleServerRequest: vi.fn(async () => ({ decision: "accept" })),
    });

    await adapter.discoverAvailableAgents(
      issueProviderDiscoveryPermit("startup"),
    );
    await expect(adapter.getClient(backendId)).resolves.toBe(firstClient);
    discovered = overrideAgent;
    adapter.invalidateLocalAgentDiscovery();
    await adapter.discoverAvailableAgents(
      issueProviderDiscoveryPermit("settings-user-action"),
    );

    await expect(
      lookupSessionClient(adapter, backendId, "session-1"),
    ).resolves.toBe(secondClient);
    expect(firstDispose).toHaveBeenCalledOnce();

    await adapter.close();
    expect(secondDispose).toHaveBeenCalledOnce();
  });

  it("keeps a stale client alive until its active turn finishes", async () => {
    const backendId = "acp:gemini" as AcpBackendId;
    const firstAgent: AcpInstalledAgentRecord = {
      ...buildInstalledAgent(),
      version: "1.0.0",
      activeCommand: "/path/gemini",
      launchDescriptor: {
        backendId,
        registryId: "gemini",
        distributionKind: "local",
        command: "/path/gemini",
        args: ["--acp", "--skip-trust"],
        env: {},
      },
    };
    const overrideAgent: AcpInstalledAgentRecord = {
      ...firstAgent,
      activeCommand: "/override/gemini",
      launchDescriptor: {
        ...firstAgent.launchDescriptor!,
        command: "/override/gemini",
      },
    };
    let discovered = firstAgent;
    let active = true;
    const firstDispose = vi.fn(async () => undefined);
    const secondDispose = vi.fn(async () => undefined);
    const firstClient = {
      dispose: firstDispose,
      hasActiveTurns: () => active,
      initialize: vi.fn(async () => undefined),
    };
    const secondClient = {
      dispose: secondDispose,
      hasActiveTurns: () => false,
      initialize: vi.fn(async () => undefined),
    };
    const createAcpClient = vi
      .fn()
      .mockReturnValueOnce(firstClient)
      .mockReturnValueOnce(secondClient);
    const adapter = createTestAcpBackendAdapter({
      acpAgentStore: {
        getInstalledAgent: () => firstAgent,
        listInstalledAgents: () => [firstAgent],
        upsertInstalledAgent: vi.fn(),
      },
      captureStores: [],
      createAcpClient: createAcpClient as never,
      discoverLocalAcpAgents: async () => [discovered],
      emit: vi.fn(async () => undefined),
      handleServerRequest: vi.fn(async () => ({ decision: "accept" })),
    });

    await adapter.discoverAvailableAgents(
      issueProviderDiscoveryPermit("startup"),
    );
    await expect(adapter.getClient(backendId)).resolves.toBe(firstClient);
    discovered = overrideAgent;
    adapter.invalidateLocalAgentDiscovery();
    await adapter.discoverAvailableAgents(
      issueProviderDiscoveryPermit("settings-user-action"),
    );

    await expect(adapter.getClient(backendId)).resolves.toBe(firstClient);
    expect(firstDispose).not.toHaveBeenCalled();
    expect(createAcpClient).toHaveBeenCalledOnce();

    active = false;
    await expect(adapter.getClient(backendId)).resolves.toBe(secondClient);
    expect(firstDispose).toHaveBeenCalledOnce();
    expect(createAcpClient).toHaveBeenCalledTimes(2);

    await adapter.close();
    expect(secondDispose).toHaveBeenCalledOnce();
  });

  it("keeps a stale client alive until its non-turn RPCs finish", async () => {
    const backendId = "acp:gemini" as AcpBackendId;
    const firstAgent: AcpInstalledAgentRecord = {
      ...buildInstalledAgent(),
      activeCommand: "/path/gemini",
      launchDescriptor: {
        backendId,
        registryId: "gemini",
        distributionKind: "local",
        command: "/path/gemini",
        args: ["--acp", "--skip-trust"],
        env: {},
      },
    };
    const overrideAgent: AcpInstalledAgentRecord = {
      ...firstAgent,
      activeCommand: "/override/gemini",
      launchDescriptor: {
        ...firstAgent.launchDescriptor!,
        command: "/override/gemini",
      },
    };
    let discovered = firstAgent;
    let activeOperations = 0;
    let finishSession!: () => void;
    let finishRuntimeOption!: () => void;
    const firstDispose = vi.fn(async () => undefined);
    const firstClient = {
      dispose: firstDispose,
      hasActiveOperations: () => activeOperations > 0,
      hasActiveTurns: () => false,
      initialize: vi.fn(async () => undefined),
      startSession: vi.fn(() => {
        activeOperations += 1;
        return new Promise<void>((resolve) => {
          finishSession = resolve;
        }).finally(() => {
          activeOperations -= 1;
        });
      }),
      setRuntimeOption: vi.fn(() => {
        activeOperations += 1;
        return new Promise<void>((resolve) => {
          finishRuntimeOption = resolve;
        }).finally(() => {
          activeOperations -= 1;
        });
      }),
    };
    const secondClient = {
      dispose: vi.fn(async () => undefined),
      hasActiveOperations: () => false,
      hasActiveTurns: () => false,
      initialize: vi.fn(async () => undefined),
    };
    const createAcpClient = vi
      .fn()
      .mockReturnValueOnce(firstClient)
      .mockReturnValueOnce(secondClient);
    const adapter = createTestAcpBackendAdapter({
      acpAgentStore: null,
      captureStores: [],
      createAcpClient: createAcpClient as never,
      discoverLocalAcpAgents: async () => [discovered],
      emit: vi.fn(async () => undefined),
      handleServerRequest: vi.fn(async () => ({ decision: "accept" })),
    });

    await adapter.discoverAvailableAgents(
      issueProviderDiscoveryPermit("startup"),
    );
    await expect(adapter.getClient(backendId)).resolves.toBe(firstClient);
    const session = firstClient.startSession();
    const runtimeOption = firstClient.setRuntimeOption();
    discovered = overrideAgent;
    adapter.invalidateLocalAgentDiscovery();
    await adapter.discoverAvailableAgents(
      issueProviderDiscoveryPermit("settings-user-action"),
    );

    await expect(adapter.getClient(backendId)).resolves.toBe(firstClient);
    expect(firstDispose).not.toHaveBeenCalled();

    finishSession();
    await session;
    await expect(adapter.getClient(backendId)).resolves.toBe(firstClient);
    expect(firstDispose).not.toHaveBeenCalled();

    finishRuntimeOption();
    await runtimeOption;
    await expect(adapter.getClient(backendId)).resolves.toBe(secondClient);
    expect(firstDispose).toHaveBeenCalledOnce();

    await adapter.close();
  });

  it("restarts invalidated discovery before returning or persisting results", async () => {
    const staleAgent: AcpInstalledAgentRecord = {
      ...buildInstalledAgent(),
      activeCommand: "/stale/gemini",
      launchDescriptor: {
        backendId: "acp:gemini" as AcpBackendId,
        registryId: "gemini",
        distributionKind: "local",
        command: "/stale/gemini",
        args: ["--acp", "--skip-trust"],
        env: {},
      },
    };
    const currentAgent: AcpInstalledAgentRecord = {
      ...staleAgent,
      activeCommand: "/current/gemini",
      launchDescriptor: {
        ...staleAgent.launchDescriptor!,
        command: "/current/gemini",
      },
    };
    const discoveries: Array<{
      resolve: (agents: AcpInstalledAgentRecord[]) => void;
      promise: Promise<AcpInstalledAgentRecord[]>;
    }> = [];
    const discoverLocalAcpAgents = vi.fn(() => {
      let resolve!: (agents: AcpInstalledAgentRecord[]) => void;
      const promise = new Promise<AcpInstalledAgentRecord[]>((done) => {
        resolve = done;
      });
      discoveries.push({ promise, resolve });
      return promise;
    });
    const upsertInstalledAgent = vi.fn();
    const adapter = createTestAcpBackendAdapter({
      acpAgentStore: {
        getInstalledAgent: () => undefined,
        listInstalledAgents: () => [],
        upsertInstalledAgent,
      },
      captureStores: [],
      discoverLocalAcpAgents,
      emit: vi.fn(async () => undefined),
      handleServerRequest: vi.fn(async () => ({ decision: "accept" })),
    });

    const preInvalidationListing = adapter.discoverAvailableAgents(issueProviderDiscoveryPermit("settings-user-action"));
    await vi.waitFor(() => expect(discoveries).toHaveLength(1));
    adapter.invalidateLocalAgentDiscovery();
    const postInvalidationListing = adapter.discoverAvailableAgents(issueProviderDiscoveryPermit("settings-user-action"));
    await vi.waitFor(() => expect(discoveries).toHaveLength(2));

    discoveries[0]!.resolve([staleAgent]);
    await Promise.resolve();
    expect(upsertInstalledAgent).not.toHaveBeenCalled();

    discoveries[1]!.resolve([currentAgent]);
    await expect(preInvalidationListing).resolves.toEqual([currentAgent]);
    await expect(postInvalidationListing).resolves.toEqual([currentAgent]);
    expect(upsertInstalledAgent).toHaveBeenCalled();
    expect(upsertInstalledAgent).not.toHaveBeenCalledWith(staleAgent);
    for (const [persisted] of upsertInstalledAgent.mock.calls) {
      expect(persisted).toEqual(currentAgent);
    }

    await adapter.close();
  });

  it("rechecks discovery after invalidation queued behind its completion", async () => {
    const staleAgent: AcpInstalledAgentRecord = {
      ...buildInstalledAgent(),
      activeCommand: "/stale/gemini",
      launchDescriptor: {
        backendId: "acp:gemini" as AcpBackendId,
        registryId: "gemini",
        distributionKind: "local",
        command: "/stale/gemini",
        args: ["--acp", "--skip-trust"],
        env: {},
      },
    };
    const currentAgent: AcpInstalledAgentRecord = {
      ...staleAgent,
      activeCommand: "/current/gemini",
      launchDescriptor: {
        ...staleAgent.launchDescriptor!,
        command: "/current/gemini",
      },
    };
    const discoveries: Array<{
      resolve: (agents: AcpInstalledAgentRecord[]) => void;
      promise: Promise<AcpInstalledAgentRecord[]>;
    }> = [];
    const discoverLocalAcpAgents = vi.fn(() => {
      let resolve!: (agents: AcpInstalledAgentRecord[]) => void;
      const promise = new Promise<AcpInstalledAgentRecord[]>((done) => {
        resolve = done;
      });
      discoveries.push({ promise, resolve });
      return promise;
    });
    const upsertInstalledAgent = vi.fn();
    const adapter = createTestAcpBackendAdapter({
      acpAgentStore: {
        getInstalledAgent: () => undefined,
        listInstalledAgents: () => [],
        upsertInstalledAgent,
      },
      captureStores: [],
      discoverLocalAcpAgents,
      emit: vi.fn(async () => undefined),
      handleServerRequest: vi.fn(async () => ({ decision: "accept" })),
    });

    const listing = adapter.discoverAvailableAgents(issueProviderDiscoveryPermit("settings-user-action"));
    await vi.waitFor(() => expect(discoveries).toHaveLength(1));
    discoveries[0]!.resolve([staleAgent]);
    await Promise.resolve();
    queueMicrotask(() => adapter.invalidateLocalAgentDiscovery());

    await vi.waitFor(() => expect(discoveries).toHaveLength(2));
    expect(upsertInstalledAgent).not.toHaveBeenCalled();
    discoveries[1]!.resolve([currentAgent]);

    await expect(listing).resolves.toEqual([currentAgent]);
    expect(upsertInstalledAgent).toHaveBeenCalledOnce();
    expect(upsertInstalledAgent).toHaveBeenCalledWith(currentAgent);

    await adapter.close();
  });

  it("merges discovery with agent metadata written while discovery was pending", async () => {
    const backendId = "acp:gemini" as AcpBackendId;
    const launchDescriptor = {
      backendId,
      registryId: "gemini",
      distributionKind: "local" as const,
      command: "/path/gemini",
      args: ["--acp", "--skip-trust"],
      env: {},
    };
    const discovered: AcpInstalledAgentRecord = {
      ...buildInstalledAgent(),
      version: "1.0.0",
      activeCommand: launchDescriptor.command,
      launchDescriptor,
      updatedAt: 2000,
    };
    let cached: AcpInstalledAgentRecord = {
      ...discovered,
      updatedAt: 1000,
    };
    let finishDiscovery:
      | ((agents: AcpInstalledAgentRecord[]) => void)
      | undefined;
    const upsertInstalledAgent = vi.fn((record: AcpInstalledAgentRecord) => {
      cached = record;
    });
    const adapter = createTestAcpBackendAdapter({
      acpAgentStore: {
        getInstalledAgent: () => cached,
        listInstalledAgents: () => [cached],
        upsertInstalledAgent,
      },
      captureStores: [],
      discoverLocalAcpAgents: () =>
        new Promise((resolve) => {
          finishDiscovery = resolve;
        }),
      emit: vi.fn(async () => undefined),
      handleServerRequest: vi.fn(async () => ({ decision: "accept" })),
    });

    const listing = adapter.discoverAvailableAgents(issueProviderDiscoveryPermit("settings-user-action"));
    await vi.waitFor(() => expect(finishDiscovery).toBeDefined());
    cached = {
      ...cached,
      updatedAt: 4000,
      lastDiscoveredAt: 4000,
      runtimeCapabilities: {
        schemaVersion: 1,
        status: "discovered",
        checkedAt: 4000,
        models: {
          currentModelId: "gemini-2.5-pro",
          availableModels: [
            { id: "gemini-2.5-pro", label: "Gemini 2.5 Pro" },
          ],
        },
      },
      update: {
        status: "up-to-date",
        checkedAt: 4000,
        currentVersion: "1.0.0",
      },
      updateCommand: launchDescriptor.command,
    };
    finishDiscovery?.([discovered]);

    await expect(listing).resolves.toEqual([
      expect.objectContaining({
        updatedAt: 4000,
        lastDiscoveredAt: 4000,
        runtimeCapabilities: cached.runtimeCapabilities,
        update: cached.update,
        updateCommand: launchDescriptor.command,
      }),
    ]);
    expect(upsertInstalledAgent).not.toHaveBeenCalledWith(
      expect.objectContaining({ updatedAt: 2000 }),
    );

    await adapter.close();
  });

  it("replaces a cached Kimi model catalog with a legacy-CLI diagnostic", async () => {
    const backendId = "acp:kimi" as AcpBackendId;
    const cached: AcpInstalledAgentRecord = {
      ...buildInstalledAgent(),
      backendId,
      registryId: "kimi",
      name: "Kimi Code CLI",
      version: "1.46.0",
      activeCommand: "/Users/me/.local/bin/kimi",
      launchDescriptor: {
        backendId,
        registryId: "kimi",
        distributionKind: "local",
        command: "/Users/me/.local/bin/kimi",
        args: ["acp"],
        env: {},
      },
      runtimeCapabilities: {
        schemaVersion: 1,
        status: "discovered",
        models: {
          currentModelId: "kimi-code/kimi-for-coding",
          availableModels: [
            { id: "kimi-code/kimi-for-coding", label: "Kimi for Coding" },
          ],
        },
      },
    };
    const diagnostic: AcpInstalledAgentRecord = {
      backendId,
      registryId: "kimi",
      name: "Kimi Code CLI",
      version: "1.46.0",
      distributionKind: "local",
      distributionSource: "/Users/me/.local/bin/kimi (legacy kimi-cli ignored)",
      installStatus: "unavailable",
      authStatus: "not-required",
      verificationStatus: "not-applicable",
      allowlistRuleId: "local-kimi-cli",
      installedAt: 2000,
      updatedAt: 2000,
      lastError: "Legacy Python kimi-cli was found and ignored.",
      instances: [],
      incompatibleInstances: [
        {
          command: "/Users/me/.local/bin/kimi",
          version: "1.46.0",
          source: "path",
        },
      ],
    };
    const upsertInstalledAgent = vi.fn();
    const adapter = createTestAcpBackendAdapter({
      acpAgentStore: {
        getInstalledAgent: () => cached,
        listInstalledAgents: () => [cached],
        upsertInstalledAgent,
      },
      captureStores: [],
      discoverLocalAcpAgents: async () => [diagnostic],
      emit: vi.fn(async () => undefined),
      handleServerRequest: vi.fn(async () => ({ decision: "accept" })),
    });

    await adapter.discoverAvailableAgents(
      issueProviderDiscoveryPermit("settings-user-action"),
    );
    await expect(adapter.describeInstalledBackends()).resolves.toEqual([
      expect.objectContaining({
        kind: backendId,
        available: false,
        unavailableReason: diagnostic.lastError,
        acp: expect.objectContaining({
          installStatus: "unavailable",
          runtime: undefined,
        }),
        launchpadOptions: undefined,
      }),
    ]);
    expect(upsertInstalledAgent).toHaveBeenCalledWith(
      expect.objectContaining({
        installStatus: "unavailable",
        incompatibleInstances: diagnostic.incompatibleInstances,
      }),
    );

    await adapter.close();
  });

  it("does not create an ACP client when discovery finishes after close", async () => {
    const backendId = "acp:gemini" as AcpBackendId;
    const agent = buildInstalledAgent();
    let finishDiscovery:
      | ((agents: AcpInstalledAgentRecord[]) => void)
      | undefined;
    const createAcpClient = vi.fn();
    const adapter = createTestAcpBackendAdapter({
      acpAgentStore: null,
      captureStores: [],
      createAcpClient,
      discoverLocalAcpAgents: () =>
        new Promise((resolve) => {
          finishDiscovery = resolve;
        }),
      emit: vi.fn(async () => undefined),
      handleServerRequest: vi.fn(async () => ({ decision: "accept" })),
    });

    const pendingClient = adapter.discoverAvailableAgents(
      issueProviderDiscoveryPermit("settings-user-action"),
    ).then(async () => await adapter.getClient(backendId));
    await Promise.resolve();
    await adapter.close();
    finishDiscovery?.([agent]);

    await expect(pendingClient).rejects.toThrow("ACP backend adapter is closed");
    expect(createAcpClient).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform === "win32")(
    "passes DesktopSettingsService hydrated login-shell PATH to spawned ACP transports while stripping bundled Git for Antigravity",
    async () => {
      const tempRoot = await mkdtemp(path.join(os.tmpdir(), "pwragent-acp-adapter-hydrated-env-"));
      const home = path.join(tempRoot, "home");
      const cargoBin = path.join(home, ".cargo", "bin");
      const configPath = path.join(tempRoot, "config.toml");
      const envCapturePath = path.join(tempRoot, "captured-env.jsonl");
      const fixtureScriptPath = path.join(tempRoot, "acp-env-fixture.cjs");
      await mkdir(home, { recursive: true });
      await writeFile(
        fixtureScriptPath,
        [
          "const fs = require('node:fs');",
          "const readline = require('node:readline');",
          `const capturePath = ${JSON.stringify(envCapturePath)};`,
          "const label = process.argv[2] || 'unknown';",
          "fs.appendFileSync(capturePath, JSON.stringify({ label, env: process.env }) + '\\n');",
          "const lines = readline.createInterface({ input: process.stdin });",
          "lines.on('line', (line) => {",
          "  const msg = JSON.parse(line);",
          "  if (msg.id === undefined) return;",
          "  if (msg.method === 'initialize') {",
          "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } }) + '\\n');",
          "  } else if (msg.method === 'session/new') {",
          "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-1' } }) + '\\n');",
          "  } else if (msg.method === 'session/prompt') {",
          "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } } } }) + '\\n');",
          "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } }) + '\\n');",
          "  } else {",
          "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\\n');",
          "  }",
          "});",
        ].join("\n"),
        "utf8",
      );

      const settingsService = new DesktopSettingsService({
        configPath,
        env: {
          HOME: home,
          PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
        } as NodeJS.ProcessEnv,
        secretStore: new MemoryDesktopSecretStore(),
        resolveCodexShellEnv: () => ({
          HOME: home,
          CARGO_HOME: path.join(home, ".cargo"),
          PATH: [cargoBin, "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(":"),
        }),
      });

      const antigravityAgent: AcpInstalledAgentRecord = {
        ...buildAntigravityQuotaAgent(process.execPath),
        launchDescriptor: {
          backendId: "acp:antigravity",
          registryId: "antigravity",
          distributionKind: "local",
          command: process.execPath,
          args: [fixtureScriptPath, "antigravity"],
          env: {},
          cwd: tempRoot,
        },
      };
      const geminiAgent: AcpInstalledAgentRecord = {
        ...buildInstalledAgent(),
        launchDescriptor: {
          backendId: "acp:gemini",
          registryId: "gemini",
          distributionKind: "local",
          command: process.execPath,
          args: [fixtureScriptPath, "gemini"],
          env: {},
          cwd: tempRoot,
        },
      };

      const sessions = new Map<string, AcpSessionMetadata>();
      const agents = new Map<AcpBackendId, AcpInstalledAgentRecord>([
        ["acp:antigravity", antigravityAgent],
        ["acp:gemini", geminiAgent],
      ]);
      const adapter = createTestAcpBackendAdapter({
        acpAgentStore: {
          getInstalledAgent: (backendId) => agents.get(backendId),
          listInstalledAgents: () => [...agents.values()],
          upsertInstalledAgent: vi.fn(),
        },
        acpSessionStore: {
          listSessions: () => [...sessions.values()],
          getSession: (_backend, id) => sessions.get(id),
          upsertSession: (session) => { sessions.set(session.sessionId, session); },
        },
        acpRolloutStore: null,
        captureStores: [],
        resolveBaseEnv: () => settingsService.resolveTerminalSpawnEnvAsync(),
        emit: async () => {},
        handleServerRequest: async () => ({}),
      });

      vi.stubEnv("PATH", "/usr/bin:/bin:/usr/sbin:/sbin");
      try {
        await adapter.getClient("acp:antigravity");
        await adapter.runEphemeralPrompt("acp:antigravity", {
          cwd: tempRoot,
          prompt: "hello",
          maxOutputChars: 1_000,
          timeoutMs: 10_000,
        });
        await adapter.getClient("acp:gemini");

        const records = readFileSync(envCapturePath, "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as { label: string; env: Record<string, string | undefined> });
        const antigravityRecords = records.filter((record) => record.label === "antigravity");
        const geminiRecord = records.find((record) => record.label === "gemini");

        expect(antigravityRecords).toHaveLength(2);
        for (const record of antigravityRecords) {
          const entries = (record.env.PATH ?? "").split(":").filter(Boolean);
          expect(record.env.CARGO_HOME).toBe(path.join(home, ".cargo"));
          expect(entries).toContain(cargoBin);
          expect(entries.indexOf("/opt/homebrew/bin")).toBeGreaterThanOrEqual(0);
          expect(entries.indexOf("/opt/homebrew/bin")).toBeLessThan(entries.indexOf("/usr/bin"));
          expect(entries.filter((entry) => isPwrAgentGitPath(entry))).toEqual([]);
          for (const key of ["GIT_CONFIG_SYSTEM", "GIT_EXEC_PATH", "GIT_TEMPLATE_DIR", "LOCAL_GIT_DIRECTORY"]) {
            const value = record.env[key];
            if (value) {
              expect(
                isInsideDirectory(resolvePwragentRoot(), path.resolve(value))
                  || isPwrAgentGitPath(value),
              ).toBe(false);
            }
          }
        }

        expect(geminiRecord).toBeDefined();
        const geminiEntries = (geminiRecord!.env.PATH ?? "").split(":").filter(Boolean);
        expect(geminiRecord!.env.CARGO_HOME).toBe(path.join(home, ".cargo"));
        expect(geminiEntries).toContain(cargoBin);
        expect(geminiEntries.indexOf("/opt/homebrew/bin")).toBeGreaterThanOrEqual(0);
        expect(geminiEntries.indexOf("/opt/homebrew/bin")).toBeLessThan(geminiEntries.indexOf("/usr/bin"));
        expect(
          geminiRecord!.env.GIT_EXEC_PATH && isPwrAgentGitPath(geminiRecord!.env.GIT_EXEC_PATH),
        ).toBe(true);
      } finally {
        vi.unstubAllEnvs();
        await adapter.close();
        await rm(tempRoot, { recursive: true, force: true });
      }
    },
  );
});

/**
 * `discoverLocalAcpAgents` is required on the adapter so no caller inherits
 * machine-wide discovery by omission; it stays optional here so this helper can
 * keep supplying the inert default a test wants by default.
 */
function createTestAcpBackendAdapter(
  options:
    Omit<AcpBackendAdapterOptions, "discoverLocalAcpAgents">
    & Partial<Pick<AcpBackendAdapterOptions, "discoverLocalAcpAgents">>,
): AcpBackendAdapter {
  const readUsage = options.readAntigravityUsage;
  const antigravityUsageRoot = readUsage && !options.antigravityUsageRoot
    ? mkdtempSync(path.join(os.tmpdir(), "pwragent-test-agy-cooldown-")) : undefined;
  if (antigravityUsageRoot) {
    onTestFinished(() => rmSync(antigravityUsageRoot, { recursive: true, force: true }));
  }
  return new AcpBackendAdapter({
    antigravityUsageRoot,
    ...options,
    readAntigravityUsage: readUsage && ((launch, signal, processOptions) => {
      processOptions?.onStarted?.();
      return readUsage(launch, signal);
    }),
    discoverLocalAcpAgents: options.discoverLocalAcpAgents ?? (async () => []),
  });
}

function buildInstalledAgent(): AcpInstalledAgentRecord {
  return {
    backendId: "acp:gemini" as AcpBackendId,
    registryId: "gemini",
    name: "Gemini CLI",
    distributionKind: "local",
    distributionSource: "gemini",
    installStatus: "installed",
    authStatus: "not-required",
    verificationStatus: "not-applicable",
    allowlistRuleId: "local-gemini-cli",
    installedAt: 1000,
    updatedAt: 1000,
  };
}

function buildAntigravityQuotaAgent(command: string): AcpInstalledAgentRecord {
  return {
    ...buildInstalledAgent(),
    backendId: "acp:antigravity",
    registryId: "antigravity",
    name: "Antigravity",
    lastDiscoveredAt: 1000,
    launchDescriptor: {
      backendId: "acp:antigravity",
      registryId: "antigravity",
      distributionKind: "local",
      command,
      args: ["acp", "--process-per-session"],
      env: {},
    },
  };
}
