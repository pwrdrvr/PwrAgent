import { FederationShutdown } from "../federation/federation-shutdown";
import { PhonePlacement } from "../native-voice/phone-placement";
import { threadTodoStartUnconfirmedMessage } from "@pwragent/shared/contracts/thread-todos";
import { PhoneVoiceCall } from "../native-voice/phone-voice-call";
import { buildPwrAgentFederationToolRouter, buildPwrAgentFederationToolDefinitions, normalizePwrAgentFederationRequest } from "../agent-tools/pwragent-federation-agent-tools";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { WireErrorCode } from "@pwragent/shared/contracts/pwf3";
import type {
  CreateInstanceThreadResult,
  CreateInstanceThreadToolArgs,
  ListAttentionThreadsResult,
  ListFederationInstancesResult,
  ListInstanceProjectsResult,
  SearchFederationThreadsResult,
} from "@pwragent/shared/contracts/federation-tools";
import type {
  FederationHealthStatus,
  FederationHostInfo,
  FederationLoadStatus,
} from "@pwragent/shared/contracts/federation";
import type { ThreadExecutionMode } from "@pwragent/shared/contracts/normalized-app-server";
import type { ListBackendsRequest } from "@pwragent/shared/contracts/backend";
import type { MaterializeDirectoryLaunchpadRequest } from "@pwragent/shared/contracts/agent";
import type {
  NavigationSnapshot,
  NavigationThreadSummary,
  NavigationLaunchpadDefaults,
  NavigationQueryRequest,
  NavigationQueryPage,
} from "@pwragent/shared/contracts/navigation";
import { NAVIGATION_QUERY_MAX_PAGE_ROWS } from "@pwragent/shared/contracts/navigation";
import {
  THREAD_EXECUTION_MODES_BY_ACCESS,
  threadExecutionModeRank,
} from "@pwragent/shared/thread-execution-mode";
import { projectNavigationQuery } from "@pwragent/owner-core/navigation-query-projection";
import { claudeModelOptions } from "../claude/claude-models";
import {
  FEDERATION_BACKEND_METHOD_CAPABILITIES,
  FederationRemoteBackendClient,
  registerFederationBackendHandlers,
  type FederationBackendOperations,
} from "../federation/federation-backend-bridge";
import { createFederationAgentToolsHandler } from "../federation/federation-agent-tools-service";
import type { DesktopFederationRuntime } from "../federation/federation-runtime";
import { FederationRouter } from "../federation/federation-router";
import { FederationRpcEndpoint } from "../federation/federation-rpc";
import { mountCreatedThreadOnTurnViewers, TurnInputViewers } from "../federation/turn-input-viewers";
import { LaunchpadCreationOperations } from "../app-server/launchpad-creation-operations";

const localHostInfo: FederationHostInfo = {
  platform: "darwin",
  osVersion: "25.5.0",
  hostname: "local-mac",
  arch: "arm64",
  cpuCount: 16,
  memoryBytes: 68_719_476_736,
  diskFreeBytes: 512_000_000_000,
  machineId: "mach_local",
};


vi.mock("../settings/desktop-settings-singleton", () => ({
  getDesktopSettingsService: () => ({
    readFederationConfig: () => ({
      instanceLabel: "Local Mac",
      instanceNotes: "Primary dev machine",
    }),
  }),
}));

const context = {
  backend: "codex" as const,
  threadId: "thread-1",
  turnId: "turn-1",
  callId: "call-1",
};

function buildHealth(
  overrides: Partial<FederationHealthStatus> = {},
): FederationHealthStatus {
  return {
    enabled: true,
    role: "gateway",
    status: "listening",
    instanceId: "pwr_local",
    peers: [],
    ...overrides,
  };
}

function buildSnapshot(
  overrides: Partial<NavigationSnapshot> = {},
): NavigationSnapshot {
  return {
    backend: "all",
    fetchedAt: 100,
    unchanged: false,
    threads: [],
    inboxThreadKeys: [],
    directories: [],
    launchpadDefaults: {
      backend: "codex",
      executionMode: "default",
      workMode: "worktree",
      model: "gpt-5.5-codex",
    },
    ...overrides,
  } as NavigationSnapshot;
}

it("admission checks the actual project mode and deduplicates accepted creation on the owner", async () => {
  const directory = { key: "dir:/repo", kind: "directory" as const, label: "Repo", path: "/repo",
    threadKeys: [], needsAttentionCount: 0 };
  const operations = new LaunchpadCreationOperations();
  const launch = vi.fn(async () => ({ backend: "codex" as const, threadId: "child",
    workMode: "worktree" as const, executionMode: "full-access" as const }));
  const materializeDirectoryLaunchpad = vi.fn((request: MaterializeDirectoryLaunchpadRequest) => request.operationId
    ? operations.run(request, undefined, launch) : launch());
  const checkPlacement = vi.fn(async () => null);
  let mode: "auto" | "full-access" = "auto";
  const handler = createFederationAgentToolsHandler({
    collectHostInfo: async () => localHostInfo,
    resolveCallerExecutionMode: () => mode,
    placementDenial: checkPlacement,
    runtime: buildRuntime({ health: async () => buildHealth(), localBackend: (() => ({
      readPopulation: async () => buildSnapshot({ directories: [directory], launchpadDefaults: {
        backend: "codex", executionMode: "full-access", workMode: "worktree",
      } }),
      materializeDirectoryLaunchpad,
    })) as never }),
  });
  const request = { operation: "create_instance_thread" as const, context,
    args: { instanceId: "pwr_local", projectKey: directory.key, backend: "codex" as const, model: "gpt-6.2-sol",
      reasoningEffort: "high", input: "Set up the lab" } };
  const refused = await handler(request);
  expect(refused).toMatchObject({ ok: false, error: { code: "forbidden" } });
  expect(materializeDirectoryLaunchpad).not.toHaveBeenCalled();
  mode = "full-access";
  const results = await Promise.all([handler(request), handler(request)]);
  expect(results).toEqual([expect.objectContaining({ ok: true }), expect.objectContaining({ ok: true })]);
  expect(checkPlacement).toHaveBeenCalledWith(context, expect.objectContaining({
    instanceId: "pwr_local", executionMode: "full-access", model: "gpt-6.2-sol", reasoningEffort: "high",
  }), { kind: "agent", sourceThread: { backend: "codex", threadId: context.threadId } });
  expect(launch).toHaveBeenCalledOnce();
});

it("reads shared backend menus once per capability group during discovery", async () => {
  let reads = 0;
  const tiers = ["flex", "priority", "ultrafast"];
  const catalog = new Proxy(tiers, {
    get(target, key) {
      if (/^\d+$/.test(String(key))) reads++;
      return Reflect.get(target, key);
    },
  });
  const handler = createFederationAgentToolsHandler({
    collectHostInfo: async () => localHostInfo,
    runtime: buildRuntime({ health: async () => buildHealth(), localBackend: (() => ({
      readPopulation: async () => buildSnapshot({ directories: [] }),
      listBackends: async () => ({ backends: [{ kind: "codex", available: true, launchpadOptions: {
        serviceTiers: catalog,
        reasoningEfforts: catalog,
        models: [true, false, true, false].map((supportsFast, i) => ({
          id: String(i), supportsFast, supportsReasoning: true, defaultReasoningEffort: "priority",
        })),
      } }] }),
    })) as never }),
  });
  const list = async () => {
    reads = 0;
    const result = await handler({ operation: "list_instance_projects", context, args: { instanceId: "pwr_local" } });
    if (!result.ok) throw new Error(result.error.message);
    // One effort menu and separate tier menus with and without Fast.
    expect(reads).toBeLessThanOrEqual(3 * tiers.length);
    return (result.data as ListInstanceProjectsResult).backends?.[0]?.modelOptions?.map((model) => model.serviceTiers);
  };
  expect(await list()).toEqual([["flex", "priority"], ["flex"], ["flex", "priority"], ["flex"]]);
  tiers[0] = "standard";
  expect(await list()).toEqual([["standard", "priority"], ["standard"], ["standard", "priority"], ["standard"]]);
});

it("withdraws unavailable access programs from discovery when the account loses permission", async () => {
  const access = { cyber: ["standard", "daybreakBlue"], daybreakAvailability: "available" };
  const handler = createFederationAgentToolsHandler({
    collectHostInfo: async () => localHostInfo,
    runtime: buildRuntime({ health: async () => buildHealth(), localBackend: (() => ({
      readPopulation: async () => buildSnapshot({ directories: [] }),
      listBackends: async () => ({ backends: [{ kind: "codex", available: true, launchpadOptions: {
        models: [
          { id: "sample", availableAccessPrograms: access },
          { id: "@other/sample", providerId: "other", availableAccessPrograms: access },
        ],
      } }] }),
    })) as never }),
  });
  const list = async () => {
    const result = await handler({ operation: "list_instance_projects", context, args: { instanceId: "pwr_local" } });
    if (!result.ok) throw new Error(result.error.message);
    return (result.data as ListInstanceProjectsResult).backends?.[0]?.modelOptions
      ?.map((model) => model.availableAccessPrograms?.cyber ?? []);
  };
  expect.soft(await list()).toEqual([["standard", "daybreakBlue"], []]);
  access.daybreakAvailability = "enrollmentRequired";
  expect.soft(await list()).toEqual([["standard"], []]);
  access.daybreakAvailability = "unavailableForModel";
  expect(await list()).toEqual([["standard"], []]);
  expect(access.cyber).toEqual(["standard", "daybreakBlue"]);
});

it("honors owner Fast policy in discovery and before materialization", async () => {
  const directory = { key: "dir:/repo", kind: "directory" as const, label: "Repo", path: "/repo",
    threadKeys: [], needsAttentionCount: 0 };
  const materializeDirectoryLaunchpad = vi.fn(async () => ({
    backend: "codex", threadId: "child", workMode: "worktree", executionMode: "default",
  }));
  const handler = createFederationAgentToolsHandler({
    collectHostInfo: async () => localHostInfo,
    resolveCallerExecutionMode: () => "full-access",
    runtime: buildRuntime({ health: async () => buildHealth(), localBackend: (() => ({
      readPopulation: async () => buildSnapshot({ directories: [directory] }),
      listBackends: async () => ({ backends: [{ kind: "codex", available: true, codexFastAllowed: false,
        launchpadOptions: { serviceTiers: ["flex"], models: [
          { id: "sample", supportsFast: true, serviceTiers: ["priority"], supportsReasoning: true, reasoningEfforts: ["low"] },
          { id: "fallback", supportsFast: true },
        ] },
      }] }),
      materializeDirectoryLaunchpad,
    })) as never }),
  });
  const instanceId = "pwr_local";
  const listed = await handler({ operation: "list_instance_projects", context, args: { instanceId } });
  expect.soft(listed).toMatchObject({ ok: true, data: { backends: [{ modelOptions: [
    { id: "sample", supportsFast: false, serviceTiers: [], options: [{ id: "reasoningEffort" }] },
    { id: "fallback", supportsFast: false, serviceTiers: [] },
  ] }] } });
  const disallowed: Pick<CreateInstanceThreadToolArgs, "model" | "modelOptions" | "fastMode">[] = [
    { model: "sample", modelOptions: { fastMode: true } },
    { model: "sample", modelOptions: { serviceTier: "priority" } },
    { model: "fallback", modelOptions: { serviceTier: "flex" } },
    { model: "sample", fastMode: true },
    { fastMode: true },
  ];
  for (const choice of disallowed) {
    const response = await handler({ operation: "create_instance_thread", context,
      args: { instanceId, projectKey: directory.key, ...choice } });
    expect.soft(response).toMatchObject({ ok: false, error: { code: "invalid_arguments" } });
  }
  expect(materializeDirectoryLaunchpad).not.toHaveBeenCalled();
});

it("preserves explicit service tiers through the create tool contract", () => {
  const tool = buildPwrAgentFederationToolDefinitions(undefined).find(({ name }) => name === "create_instance_thread");
  expect.soft(tool?.inputSchema).toMatchObject({ properties: { serviceTier: { type: "string" } } });
  const args = { instanceId: "pwr_local", projectKey: "dir:/repo", model: "sample", modelOptions: { serviceTier: "priority" } };
  const normalize = (serviceTier: string) => normalizePwrAgentFederationRequest({
    operation: "create_instance_thread", context, args: { ...args, serviceTier },
  });
  expect(normalize(" flex ")).toMatchObject({ ok: true, request: { args: { ...args, serviceTier: "flex" } } });
  expect(normalize(" ")).toMatchObject({ ok: false });
});

it("materializes only an explicitly approved Daybreak program still offered by the selected model", async () => {
  const directory = { key: "dir:/repo", kind: "directory" as const, label: "Repo", path: "/repo", threadKeys: [], needsAttentionCount: 0 };
  const access = { cyber: ["standard", "daybreakBlue"], daybreakAvailability: "available" };
  const materializeDirectoryLaunchpad = vi.fn(async () => ({
    backend: "codex", threadId: "child", workMode: "local", executionMode: "default",
  }));
  const runtime = buildRuntime({ health: async () => buildHealth(), localBackend: (() => ({
    readPopulation: async () => buildSnapshot({ directories: [directory], launchpadDefaults: {
      backend: "claude", executionMode: "default", providerSettings: { codex: { model: "sample", cyberAccessProgram: "daybreakRed" } },
    } }),
    listBackends: async () => ({ backends: [{ kind: "codex", available: true, launchpadOptions: {
      models: [{ id: "sample", availableAccessPrograms: access }],
    } }] }),
    materializeDirectoryLaunchpad,
  })) as never });
  const create = (approved: boolean, cyberAccessProgram?: "daybreakBlue") => createFederationAgentToolsHandler({
    collectHostInfo: async () => localHostInfo, operatorApproved: approved, cyberAccessProgram, runtime,
  })({ operation: "create_instance_thread", context, args: {
    instanceId: "pwr_local", projectKey: directory.key, backend: "codex", model: "sample",
  } });
  expect(await create(false, "daybreakBlue")).toMatchObject({ ok: false });
  expect(await create(true, "daybreakBlue")).toMatchObject({ ok: true });
  expect(materializeDirectoryLaunchpad).toHaveBeenLastCalledWith(expect.objectContaining({
    launchpad: expect.objectContaining({ model: "sample", cyberAccessProgram: "daybreakBlue" }),
  }), expect.anything());
  access.daybreakAvailability = "enrollmentRequired";
  expect(await create(true, "daybreakBlue")).toMatchObject({ ok: false });
  expect(await create(true)).toMatchObject({ ok: true });
  expect(materializeDirectoryLaunchpad).toHaveBeenCalledTimes(2);
  expect(materializeDirectoryLaunchpad).toHaveBeenLastCalledWith(expect.objectContaining({
    launchpad: expect.not.objectContaining({ cyberAccessProgram: expect.any(String) }),
  }), expect.anything());
});

it.each([
  [{ uncertain: true }, { code: "outcome_unknown", message: threadTodoStartUnconfirmedMessage("Local Mac") }],
  [{}, { code: "internal_error", message: "Reply lost" }],
] as const)("never reports a creation that may have run as failed (%o)", async (detail, error) => {
  const directory = { key: "dir:/repo", kind: "directory" as const, label: "Repo", path: "/repo", threadKeys: [], needsAttentionCount: 0 };
  const handler = createFederationAgentToolsHandler({
    collectHostInfo: async () => localHostInfo, resolveCallerExecutionMode: () => "full-access",
    runtime: buildRuntime({ health: async () => buildHealth(), localBackend: (() => ({
      readPopulation: async () => buildSnapshot({ directories: [directory] }),
      listBackends: async () => ({ backends: [] }),
      materializeDirectoryLaunchpad: async () => { throw Object.assign(new Error("Reply lost"), detail); },
    })) as never }),
  });
  expect(await handler({ operation: "create_instance_thread", context,
    args: { instanceId: "pwr_local", projectKey: directory.key } })).toEqual({ ok: false, error });
});

it.each(["unconfigured", "no path", "removed"] as const)("reports the missing checkout on the named machine without a second start (%s)", async state => {
  const directory = { key: "directory:/repo", kind: "directory" as const, label: "Repo",
    ...(state === "unconfigured" && { localAvailability: "unconfigured" as const }),
    ...(state !== "no path" && { path: "/repo" }), threadKeys: [], needsAttentionCount: 0 };
  const materializeDirectoryLaunchpad = vi.fn(async () => {
    throw Object.assign(new Error("The destination cannot open the checkout at /repo."), { code: WireErrorCode.ERR_RESOURCE_NOT_FOUND });
  });
  const handler = createFederationAgentToolsHandler({
    collectHostInfo: async () => localHostInfo, operatorApproved: true,
    runtime: buildRuntime({ health: async () => buildHealth(), localBackend: (() => ({
      readPopulation: async () => buildSnapshot({ directories: [directory] }),
      listBackends: async () => ({ backends: [] }), materializeDirectoryLaunchpad,
    })) as never }),
  });
  expect(await handler({ operation: "create_instance_thread", context,
    args: { instanceId: "pwr_local", projectKey: directory.key, executionMode: "full-access" } }))
    .toMatchObject({ ok: false, error: { code: "not_found", message: expect.stringContaining("Local Mac") } });
  expect(materializeDirectoryLaunchpad).toHaveBeenCalledTimes(state === "removed" ? 1 : 0);
});

it("uses the project catalog and replaces saved speed before creating the thread", async () => {
  const directory = { key: "dir:/repo", kind: "directory" as const, label: "Repo", path: "/repo",
    threadKeys: [], needsAttentionCount: 0 };
  const materializeDirectoryLaunchpad = vi.fn(async () => ({
    backend: "codex", threadId: "child", workMode: "worktree", executionMode: "default",
  }));
  let unrelatedReads = 0;
  const other = {
    id: "other",
    get serviceTiers() {
      unrelatedReads++;
      return ["priority"];
    },
  };
  const handler = createFederationAgentToolsHandler({
    collectHostInfo: async () => localHostInfo,
    resolveCallerExecutionMode: () => "full-access",
    runtime: buildRuntime({ health: async () => buildHealth(), localBackend: (() => ({
      readPopulation: async () => buildSnapshot({ directories: [directory], launchpadDefaults: {
        backend: "codex", executionMode: "default", workMode: "worktree", fastMode: true, serviceTier: "priority", reasoningEffort: "high",
      } }),
      listBackends: async () => ({ backends: [{ kind: "codex", available: true, launchpadOptions: {
        serviceTiers: ["flex"], reasoningEfforts: ["low"],
        models: [other, { id: "sample", label: "Sample model", supportsFast: true, supportsReasoning: true }],
      } }] }),
      materializeDirectoryLaunchpad,
    })) as never }),
  });
  const create = (serviceTier: string) => handler({ operation: "create_instance_thread", context: { ...context, callId: "options-" + serviceTier },
    args: { instanceId: "pwr_local", projectKey: directory.key, model: "Sample model", modelOptions: { serviceTier } } });
  const direct = (serviceTier: string, modelOptions?: { serviceTier: string }) => handler({
    operation: "create_instance_thread", context,
    args: { instanceId: "pwr_local", projectKey: directory.key, model: "sample", serviceTier, modelOptions },
  });
  expect(await direct("priority", { serviceTier: "flex" })).toMatchObject({ ok: false });
  expect(await direct("unknown")).toMatchObject({ ok: false });
  expect(await create("unknown")).toMatchObject({ ok: false, error: { code: "invalid_arguments" } });
  expect(materializeDirectoryLaunchpad).not.toHaveBeenCalled();
  expect(await direct("flex")).toMatchObject({ ok: true });
  expect(materializeDirectoryLaunchpad).toHaveBeenCalledWith(expect.objectContaining({
    launchpad: expect.objectContaining({ serviceTier: "flex", fastMode: undefined }),
  }), expect.anything());
  expect(await create("flex")).toMatchObject({ ok: true });
  expect(materializeDirectoryLaunchpad).toHaveBeenCalledWith(expect.objectContaining({
    launchpad: expect.objectContaining({ model: "sample", serviceTier: "flex", fastMode: undefined, reasoningEffort: undefined }),
  }), expect.anything());
  expect(unrelatedReads).toBe(0);
});

it.each(["native mode", "steer", "lowered ceiling"] as const)("refuses placement after checking %s at admission", async (scenario) => {
  const projectKey = "dir:/repo";
  const backend = scenario === "native mode" ? "acp:qwen" : "codex";
  const executionMode = scenario === "native mode" ? "default" : "full-access";
  let requestId = "initial";
  let callerMode: "default" | "full-access" = scenario === "native mode" ? "default" : "full-access";
  const materializeDirectoryLaunchpad = vi.fn(async () => ({ backend, executionMode, threadId: "child", workMode: "local" as const }));
  const handler = createFederationAgentToolsHandler({
    collectHostInfo: async () => localHostInfo,
    resolveCallerExecutionMode: () => callerMode,
    resolveMessageOrigin: () => ({ kind: "agent", causalMessagingSource: { ownerId: "profile", requestId } }),
    placementDenial: async (_caller, _args, origin) => {
      if (scenario === "lowered ceiling") callerMode = "default";
      return origin.causalMessagingSource?.requestId !== requestId ? "The requester changed" : null;
    },
    runtime: buildRuntime({ health: async () => {
      if (scenario === "steer") requestId = "steer";
      return buildHealth();
    }, localBackend: (() => ({
      readPopulation: async () => buildSnapshot({ directories: [{ key: projectKey, kind: "directory", label: "Repo", path: "/repo",
        threadKeys: [], needsAttentionCount: 0, launchpad: { backend, executionMode, workMode: "local", directoryKey: projectKey,
          directoryKind: "directory", directoryLabel: "Repo", prompt: "", createdAt: 1, updatedAt: 1,
          ...(scenario === "native mode" ? { acpRuntime: { currentModeId: "yolo", updatedAt: 1 } } : {}),
        } }], launchpadDefaults: { backend, executionMode, workMode: "local" } }),
      materializeDirectoryLaunchpad,
    })) as never }),
  });
  await expect(handler({ operation: "create_instance_thread", context,
    args: { instanceId: "pwr_local", projectKey, executionMode } })).resolves.toMatchObject({ ok: false, error: { code: "forbidden" } });
  expect(materializeDirectoryLaunchpad).not.toHaveBeenCalled();
});

function buildRuntime(overrides: Partial<DesktopFederationRuntime>): () =>
  DesktopFederationRuntime {
  const wrap = (backend: FederationBackendOperations & { readPopulation?: () => Promise<NavigationSnapshot> }): FederationBackendOperations => ({
    ...backend,
    getNavigationSnapshot: async () => { throw new Error("Legacy navigation is forbidden"); },
    getNavigationQueryPage: async (request: NavigationQueryRequest): Promise<NavigationQueryPage> => {
      const population = await backend.readPopulation!();
      const projected = projectNavigationQuery({ index: population, request });
      const offset = Number(request.cursor ?? 0);
      const limit = request.pageSize ?? 100;
      expect(Number.isSafeInteger(limit) && limit >= 1 && limit <= NAVIGATION_QUERY_MAX_PAGE_ROWS).toBe(true);
      const directoryQuery = request.query.kind === "directory-index";
      const total = directoryQuery ? projected.directories.length : projected.entries.length;
      return { ...projected, protocol: 2, ownerEpoch: "owner", generation: "fixture", countsRevision: "revision",
        entries: directoryQuery ? [] : projected.entries.slice(offset, offset + limit),
        directories: directoryQuery ? projected.directories.slice(offset, offset + limit) : [],
        complete: offset + limit >= total, ...(offset + limit < total ? { nextCursor: String(offset + limit) } : {}) };
    },
    getNavigationLaunchpadConfig: async (request) => {
      const population = await backend.readPopulation!();
      return { protocol: 2, revision: "config", directoryKey: request.directoryKey, defaults: population.launchpadDefaults,
        launchpad: population.directories.find((directory) => directory.key === request.directoryKey)?.launchpad };
    },
    getNavigationSelectedDetail: async (request) => {
      const population = await backend.readPopulation!();
      const thread = population.threads.find((thread) => thread.source === request.ref.backend && thread.id === request.ref.threadId);
      return { protocol: 2, revision: "detail", ref: request.ref, readiness: "ready", identity: thread ? "present" : "unresolved", thread };
    },
  });
  return () => ({ mountCreatedThreadOnTurnViewers: async () => [], ...overrides,
    ...(overrides.localBackend ? { localBackend: () => wrap(overrides.localBackend!()) } : {}),
    ...(overrides.remoteBackend ? { remoteBackend: (target) => wrap(overrides.remoteBackend!(target)),
      remoteNavigationQueryPage: (target, request) => wrap(overrides.remoteBackend!(target)).getNavigationQueryPage!(request),
      remoteNavigationLaunchpadConfig: (target, request) => wrap(overrides.remoteBackend!(target)).getNavigationLaunchpadConfig!(request),
    } : {}),
  }) as DesktopFederationRuntime;
}

describe("federation agent tools service", () => {
  describe.each(["list_instance_projects", "list_attention_threads", "list_federation_instances"] as const)("%s internal limits", (operation) => {
    it.each([0, -1, 101, 500, 1.5, NaN, Infinity])("rejects limit %s before reading an owner", async (limit) => {
      const runtime = vi.fn<() => DesktopFederationRuntime>();
      const handler = createFederationAgentToolsHandler({ runtime });
      const response = operation === "list_instance_projects"
        ? await handler({ operation, context, args: { instanceId: "pwr_local", limit } })
        : await handler({ operation, context, args: { limit } });
      expect(response).toMatchObject({ ok: false, error: { code: "invalid_arguments" } });
      expect(runtime).not.toHaveBeenCalled();
    });
  });

  it("lists just the local instance when federation is disabled", async () => {
    const handler = createFederationAgentToolsHandler({
      // Never let unit tests mint a machine-id in the real PwrAgent root.
      collectHostInfo: async () => localHostInfo,
      runtime: buildRuntime({
        health: async () => buildHealth({ enabled: false, status: "disabled" }),
      }),
    });

    const response = await handler({
      operation: "list_federation_instances",
      context,
      args: {},
    });

    expect(response.ok).toBe(true);
    const data = (response as { ok: true; data: ListFederationInstancesResult })
      .data;
    expect(data.federationEnabled).toBe(false);
    expect(data.instances).toHaveLength(1);
    expect(data.totalCount).toBe(1);
    expect(data.nextCursor).toBeUndefined();
    expect(data.instances[0]).toMatchObject({
      instanceId: "pwr_local",
      label: "Local Mac",
      isLocal: true,
      status: "connected",
      notes: "Primary dev machine",
      host: {
        platform: "darwin",
        cpuCount: 16,
        machineId: "mach_local",
      },
    });
  });

  it("lists peers with purpose notes, icons, and status", async () => {
    const handler = createFederationAgentToolsHandler({
      // Never let unit tests mint a machine-id in the real PwrAgent root.
      collectHostInfo: async () => localHostInfo,
      runtime: buildRuntime({
        health: async () =>
          buildHealth({
            peers: [
              {
                id: "pwr_studio",
                label: "Studio Mac",
                role: "client",
                status: "connected",
                capabilities: ["thread_navigation", "federated_search"],
                notes: "PwrSnap dev + screen recording",
                celestialIcon: "ringed-planet",
              },
              {
                id: "pwr_rack",
                label: "Rack Mini",
                role: "client",
                status: "disconnected",
                capabilities: [],
              },
            ],
          }),
      }),
    });

    const response = await handler({
      operation: "list_federation_instances",
      context,
      args: {},
    });

    const data = (response as { ok: true; data: ListFederationInstancesResult })
      .data;
    expect(data.instances).toHaveLength(3);
    expect(data.instances[1]).toMatchObject({
      instanceId: "pwr_studio",
      isLocal: false,
      status: "connected",
      notes: "PwrSnap dev + screen recording",
      icon: "ringed-planet",
    });
    expect(data.instances[2]).toMatchObject({
      instanceId: "pwr_rack",
      status: "disconnected",
    });
  });

  it("tells agents this instance's containment and which peers refuse it", async () => {
    const peer = (id: string, assignsLocalRole?: "full" | "contained") => ({ id, label: id, role: "client" as const,
      status: "connected" as const, capabilities: [], ...(assignsLocalRole ? { assignsLocalRole } : {}) });
    const handler = createFederationAgentToolsHandler({
      collectHostInfo: async () => localHostInfo,
      runtime: buildRuntime({
        health: async () => buildHealth({
          memberContainment: { configuredRole: "full", effectiveRole: "full" },
          peers: [peer("pwr_refuses", "contained"), peer("pwr_agrees", "full"), peer("pwr_silent")],
        }),
      }),
    });
    const response = await handler({ operation: "list_federation_instances", context, args: {} });
    const [local, refuses, agrees, silent] = (response as { ok: true; data: ListFederationInstancesResult }).data.instances;
    expect(local?.containment).toEqual({ configuredRole: "full", effectiveRole: "full" });
    expect(refuses).toMatchObject({ assignsLocalRole: "contained", assignedRoleMismatch: "refused" });
    expect(agrees).toMatchObject({ assignsLocalRole: "full" });
    expect(agrees).not.toHaveProperty("assignedRoleMismatch");
    expect(silent).not.toHaveProperty("assignsLocalRole");
    expect(silent).not.toHaveProperty("assignedRoleMismatch");
  });

  it("pages the instance list with single-use continuation tokens", async () => {
    const peers = Array.from({ length: 30 }, (_, index) => ({
      id: `pwr_peer_${index}`,
      label: `Peer ${index}`,
      role: "client" as const,
      status: "connected" as const,
      capabilities: [],
    }));
    const handler = createFederationAgentToolsHandler({
      // Never let unit tests mint a machine-id in the real PwrAgent root.
      collectHostInfo: async () => localHostInfo,
      runtime: buildRuntime({
        health: async () => buildHealth({ peers }),
      }),
    });

    const first = await handler({
      operation: "list_federation_instances",
      context,
      args: {},
    });
    const firstData = (first as { ok: true; data: ListFederationInstancesResult })
      .data;
    expect(firstData.instances).toHaveLength(25);
    expect(firstData.totalCount).toBe(31);
    expect(firstData.nextCursor).toBeDefined();

    const second = await handler({
      operation: "list_federation_instances",
      context,
      args: { cursor: firstData.nextCursor! },
    });
    const secondData = (second as { ok: true; data: ListFederationInstancesResult })
      .data;
    expect(secondData.instances).toHaveLength(6);
    expect(secondData.totalCount).toBe(31);
    expect(secondData.nextCursor).toBeUndefined();
    expect([
      ...firstData.instances.map((instance) => instance.instanceId),
      ...secondData.instances.map((instance) => instance.instanceId),
    ]).toHaveLength(31);

    // Tokens are single-use: replaying the consumed cursor fails.
    const replay = await handler({
      operation: "list_federation_instances",
      context,
      args: { cursor: firstData.nextCursor! },
    });
    expect(replay).toMatchObject({
      ok: false,
      error: { code: "invalid_arguments" },
    });
  });

  it("prefers the gateway's default profile over a LAN development profile on the same machine", async () => {
    const handler = createFederationAgentToolsHandler({
      collectHostInfo: async () => localHostInfo,
      collectLoadStatus: async () => { throw new Error("Unknown"); },
      runtime: buildRuntime({
        canObserveRemoteLoadStatus: () => false,
        health: async () => buildHealth({
          localProfileName: "default",
          activeConnections: [{ peerId: "pwr_dev", direction: "outgoing", path: { kind: "direct-lan" } }],
          peers: [{
            id: "pwr_dev", label: "Dev", role: "client", status: "connected", profileName: "dev", host: localHostInfo,
            capabilities: ["thread_navigation", "turn_control", "launchpad_metadata"],
          }],
        }),
      }),
    });
    const response = await handler({ operation: "list_federation_instances", context, args: { includeLoad: true } });
    if (!response.ok || !("instances" in response.data) || !("totalCount" in response.data)) throw new Error("Expected a listing");
    const page = new PhonePlacement().page(response.data.instances, () => true, Date.now());
    expect(page.instances.every(row => row.placement.eligible)).toBe(true);
    expect(page.suggestedInstanceIds).toEqual(["pwr_local"]);
    expect(page.instances.find(row => row.isLocal)?.profileName).toBe("default");
  });

  it("retains the gateway with its own live quit notice, independent of peer snapshots", async () => {
    const shutdown = new FederationShutdown({ instanceId: () => "pwr_local", connections: () => [], label: id => id, changed: () => {} });
    const handler = createFederationAgentToolsHandler({
      runtime: buildRuntime({ shutdown, health: async () => buildHealth() }),
      collectHostInfo: async () => localHostInfo,
      collectLoadStatus: async () => { throw new Error("Unknown"); },
    });
    const list = (includeLoad: boolean) => handler({ operation: "list_federation_instances", context, args: { includeLoad } });
    shutdown.begin(null);
    for (const includeLoad of [true, false]) {
      expect(await list(includeLoad)).toMatchObject({ data: { instances: [{ isLocal: true, shutdown: "scheduled" }] } });
    }
    shutdown.cancel();
    expect(await list(true)).not.toHaveProperty("data.instances.0.shutdown");
  });

  it("attaches live load readings only to instances that answer includeLoad", async () => {
    const localLoad: FederationLoadStatus = {
      loadAvg1: 0.5,
      loadAvg5: 0.4,
      loadAvg15: 0.3,
      availableMemoryBytes: 32_000_000_000,
      diskFreeBytes: 400_000_000_000,
      sampledAt: 1_000,
    };
    const studioLoad: FederationLoadStatus = {
      loadAvg1: 6.5,
      loadAvg5: 5.0,
      loadAvg15: 4.25,
      availableMemoryBytes: 2_000_000_000,
      sampledAt: 1_050,
    };
    const remoteBackend = vi.fn(
      (target: { instanceId: string }) =>
        ({
          getLoadStatus: async () => {
            if (target.instanceId === "pwr_studio") {
              return studioLoad;
            }
            throw new Error("Federation request timed out: backend.getLoadStatus");
          },
        }) as unknown as ReturnType<DesktopFederationRuntime["remoteBackend"]>,
    );
    const handler = createFederationAgentToolsHandler({
      // Never let unit tests mint a machine-id in the real PwrAgent root.
      collectHostInfo: async () => localHostInfo,
      collectLoadStatus: async () => localLoad,
      runtime: buildRuntime({
        health: async () =>
          buildHealth({
            activeConnections: [
              { peerId: "pwr_studio", direction: "outgoing", path: { kind: "direct-lan", vpn: true }, endpoint: "private" },
              { peerId: "pwr_slow", direction: "incoming", path: { kind: "direct-wan" } },
              { peerId: "pwr_slow", direction: "outgoing", path: { kind: "connect-relay" } },
            ],
            shutdownNotices: [{ instanceId: "pwr_slow", label: "Mini", shutdownId: "q", state: "scheduled", reason: "quit", deadlineAt: null, revision: 1 }],
            peers: [
              {
                id: "pwr_studio",
                label: "Studio Mac",
                role: "client",
                status: "connected",
                capabilities: ["thread_navigation"],
              },
              {
                id: "pwr_slow",
                label: "Slow Mini",
                role: "client",
                status: "connected",
                capabilities: ["thread_navigation"],
              },
              {
                id: "pwr_nocap",
                label: "Locked-Down Box",
                role: "client",
                status: "connected",
                capabilities: ["federated_search"],
              },
              {
                id: "pwr_offline",
                label: "Offline Mini",
                role: "client",
                status: "disconnected",
                capabilities: ["thread_navigation"],
              },
            ],
          }),
        remoteBackend:
          remoteBackend as unknown as DesktopFederationRuntime["remoteBackend"],
      }),
    });

    const response = await handler({
      operation: "list_federation_instances",
      context,
      args: { includeLoad: true },
    });

    expect(response.ok).toBe(true);
    const data = (response as { ok: true; data: ListFederationInstancesResult })
      .data;
    const byId = new Map(
      data.instances.map((instance) => [instance.instanceId, instance]),
    );
    expect(byId.get("pwr_local")?.load).toEqual(localLoad);
    expect(byId.get("pwr_studio")).toMatchObject({ connection: { kind: "direct-lan", vpn: true } });
    expect(JSON.stringify(data)).not.toContain("private");
    expect(byId.get("pwr_slow")).not.toHaveProperty("connection");
    expect(byId.get("pwr_slow")).toMatchObject({ shutdown: "scheduled" });
    expect(byId.get("pwr_studio")?.load).toEqual(studioLoad);
    // Timed-out, capability-less, and disconnected peers degrade to no
    // load block — the listing itself never fails.
    expect(byId.get("pwr_slow")?.load).toBeUndefined();
    expect(byId.get("pwr_nocap")?.load).toBeUndefined();
    expect(byId.get("pwr_offline")?.load).toBeUndefined();
    // Only load-eligible peers are queried at all.
    expect(remoteBackend.mock.calls.map(([target]) => target.instanceId).sort())
      .toEqual(["pwr_slow", "pwr_studio"]);
  });

  it("gates remote load queries via canObserveRemoteLoadStatus and records scope/profile denials", async () => {
    const localLoad: FederationLoadStatus = {
      loadAvg1: 0.5,
      loadAvg5: 0.4,
      loadAvg15: 0.3,
      availableMemoryBytes: 32_000_000_000,
      sampledAt: 1_000,
    };
    const canObserveRemoteLoadStatus = vi.fn(
      (target: { instanceId: string }) => target.instanceId !== "pwr_v5_suppressed",
    );
    const noteRemoteLoadScopeDenied = vi.fn();
    const remoteBackend = vi.fn(
      (target: { instanceId: string }) =>
        ({
          getLoadStatus: async () => {
            const code = target.instanceId === "pwr_routed_denied"
              ? WireErrorCode.ERR_SCOPE_DENIED
              : WireErrorCode.ERR_PROFILE_UNSUPPORTED;
            throw Object.assign(new Error(`PWF3 request failed (${code})`), { code });
          },
        }) as unknown as ReturnType<DesktopFederationRuntime["remoteBackend"]>,
    );
    const handler = createFederationAgentToolsHandler({
      collectHostInfo: async () => localHostInfo,
      collectLoadStatus: async () => localLoad,
      runtime: buildRuntime({
        health: async () =>
          buildHealth({
            peers: [
              {
                id: "pwr_v5_suppressed",
                label: "Older v5 Peer",
                role: "client",
                status: "connected",
                capabilities: ["thread_navigation"],
              },
              {
                id: "pwr_routed_denied",
                label: "Routed Peer",
                role: "client",
                status: "connected",
                capabilities: ["thread_navigation"],
              },
              {
                id: "pwr_routed_old",
                label: "Old Routed Peer",
                role: "client",
                status: "connected",
                capabilities: ["thread_navigation"],
              },
            ],
          }),
        canObserveRemoteLoadStatus:
          canObserveRemoteLoadStatus as unknown as DesktopFederationRuntime["canObserveRemoteLoadStatus"],
        noteRemoteLoadScopeDenied:
          noteRemoteLoadScopeDenied as unknown as DesktopFederationRuntime["noteRemoteLoadScopeDenied"],
        remoteBackend:
          remoteBackend as unknown as DesktopFederationRuntime["remoteBackend"],
      }),
    });

    const response = await handler({
      operation: "list_federation_instances",
      context,
      args: { includeLoad: true },
    });

    expect(response.ok).toBe(true);
    expect(remoteBackend.mock.calls.map(([target]) => target.instanceId).sort())
      .toEqual(["pwr_routed_denied", "pwr_routed_old"]);
    expect(noteRemoteLoadScopeDenied).toHaveBeenCalledWith({
      scope: "remote",
      instanceId: "pwr_routed_denied",
    });
    expect(noteRemoteLoadScopeDenied).toHaveBeenCalledWith({
      scope: "remote",
      instanceId: "pwr_routed_old",
    });
  });

  it("does not fan out load queries unless includeLoad is set", async () => {
    const remoteBackend = vi.fn();
    const collectLoadStatus = vi.fn();
    const handler = createFederationAgentToolsHandler({
      // Never let unit tests mint a machine-id in the real PwrAgent root.
      collectHostInfo: async () => localHostInfo,
      collectLoadStatus,
      runtime: buildRuntime({
        health: async () =>
          buildHealth({
            peers: [
              {
                id: "pwr_studio",
                label: "Studio Mac",
                role: "client",
                status: "connected",
                capabilities: ["thread_navigation"],
              },
            ],
          }),
        remoteBackend:
          remoteBackend as unknown as DesktopFederationRuntime["remoteBackend"],
      }),
    });

    const response = await handler({
      operation: "list_federation_instances",
      context,
      args: {},
    });

    expect(response.ok).toBe(true);
    const data = (response as { ok: true; data: ListFederationInstancesResult })
      .data;
    expect(data.instances.every((instance) => instance.load === undefined))
      .toBe(true);
    expect(remoteBackend).not.toHaveBeenCalled();
    expect(collectLoadStatus).not.toHaveBeenCalled();
  });

  it("rejects an unknown instance-list cursor", async () => {
    const handler = createFederationAgentToolsHandler({
      // Never let unit tests mint a machine-id in the real PwrAgent root.
      collectHostInfo: async () => localHostInfo,
      runtime: buildRuntime({
        health: async () => buildHealth(),
      }),
    });

    const response = await handler({
      operation: "list_federation_instances",
      context,
      args: { cursor: "cursor-from-another-life" },
    });

    expect(response).toMatchObject({
      ok: false,
      error: { code: "invalid_arguments" },
    });
  });

  it("filters the instance list by query across labels, notes, and host facts", async () => {
    const handler = createFederationAgentToolsHandler({
      // Never let unit tests mint a machine-id in the real PwrAgent root.
      collectHostInfo: async () => localHostInfo,
      runtime: buildRuntime({
        health: async () =>
          buildHealth({
            peers: [
              {
                id: "pwr_studio",
                label: "Studio Mac",
                role: "client",
                status: "connected",
                capabilities: [],
                host: { platform: "darwin", hostname: "studio" },
              },
              {
                id: "pwr_rack",
                label: "Rack Mini",
                role: "client",
                status: "connected",
                capabilities: [],
                notes: "long-running agents",
                host: { platform: "linux", hostname: "rack-01" },
              },
            ],
          }),
      }),
    });

    const byPlatform = await handler({
      operation: "list_federation_instances",
      context,
      args: { query: "linux" },
    });
    const platformData = (
      byPlatform as { ok: true; data: ListFederationInstancesResult }
    ).data;
    expect(platformData.totalCount).toBe(1);
    expect(platformData.instances[0]).toMatchObject({ instanceId: "pwr_rack" });

    const byNotes = await handler({
      operation: "list_federation_instances",
      context,
      args: { query: "long-running" },
    });
    const notesData = (
      byNotes as { ok: true; data: ListFederationInstancesResult }
    ).data;
    expect(notesData.instances.map((instance) => instance.instanceId)).toEqual([
      "pwr_rack",
    ]);
  });

  it("routes list_instance_projects to the remote backend and filters unlinked", async () => {
    const readPopulation = vi.fn(async () =>
      buildSnapshot({
        directories: [
          {
            key: "dir:/Users/op/pwrsnap",
            kind: "directory",
            label: "PwrSnap",
            path: "/Users/op/pwrsnap",
            checkoutPaths: ["/Users/op/PwrSnapOld", "/Users/op/pwrsnap"],
            threadKeys: [],
            needsAttentionCount: 0,
            launchpad: {
              backend: "codex",
              executionMode: "default",
              workMode: "worktree",
              model: "gpt-5.5-codex",
              directoryKey: "dir:/Users/op/pwrsnap",
              directoryKind: "directory",
              directoryLabel: "PwrSnap",
              prompt: "",
              createdAt: 1,
              updatedAt: 2,
            },
          },
          {
            key: "unlinked",
            kind: "unlinked",
            label: "Unlinked",
            threadKeys: [],
            needsAttentionCount: 0,
          },
          {
            key: "dir:/Users/op/pwrgit",
            kind: "directory",
            label: "PwrGit",
            path: "/Users/op/pwrgit",
            threadKeys: [],
            needsAttentionCount: 0,
            // A caller matches its own differently named checkout by these.
            gitStatus: {
              originRepository: "github.com/fixture-org/pwrgit",
              remoteRepositories: ["github.com/fixture-org/pwrgit", "github.com/fixture-user/pwrgit"],
            },
            localAvailability: "unconfigured",
          },
        ] as NavigationSnapshot["directories"],
      }),
    );
    const handler = createFederationAgentToolsHandler({
      // Never let unit tests mint a machine-id in the real PwrAgent root.
      collectHostInfo: async () => localHostInfo,
      runtime: buildRuntime({
        health: async () =>
          buildHealth({
            peers: [
              {
                id: "pwr_studio",
                label: "Studio Mac",
                role: "client",
                status: "connected",
                capabilities: ["thread_navigation"],
              },
            ],
          }),
        remoteBackend: (() => ({ readPopulation })) as never,
      }),
    });

    const response = await handler({
      operation: "list_instance_projects",
      context,
      args: { instanceId: "pwr_studio" },
    });

    expect(readPopulation).toHaveBeenCalled();
    const data = (response as { ok: true; data: ListInstanceProjectsResult })
      .data;
    expect(data).toMatchObject({
      instanceId: "pwr_studio",
      isLocal: false,
    });
    expect(data.projects).toEqual([
      {
        key: "dir:/Users/op/pwrsnap",
        label: "PwrSnap",
        kind: "directory",
        path: "/Users/op/pwrsnap",
        checkoutPaths: ["/Users/op/PwrSnapOld", "/Users/op/pwrsnap"],
        hasLaunchpad: true,
        backend: "codex",
      },
      {
        key: "dir:/Users/op/pwrgit",
        label: "PwrGit",
        kind: "directory",
        path: "/Users/op/pwrgit",
        repositoryKey: "github.com/fixture-org/pwrgit",
        repositoryKeys: ["github.com/fixture-org/pwrgit", "github.com/fixture-user/pwrgit"],
        localAvailability: "unconfigured",
        hasLaunchpad: false,
      },
    ]);
  });

  // Director voice spent two minutes on "start it with Grok 4.7" because no
  // tool named the instance's providers or their exact model IDs.
  it("lists the instance's available backends with exact model IDs", async () => {
    const listBackends = vi.fn(async () => ({
      fetchedAt: 1,
      backends: [
        {
          kind: "codex",
          label: "OpenAI",
          available: true,
          launchpadOptions: { models: [{ id: "sample-codex-a", current: true }, { id: "sample-codex-b" }] },
        },
        {
          kind: "acp:grok",
          label: "Grok",
          available: true,
          launchpadOptions: { models: [{ id: "sample-grok-a" }] },
        },
        { kind: "acp:qwen", label: "Qwen", available: false },
      ],
    }));
    const studio = buildHealth({
      peers: [{ id: "pwr_studio", label: "Studio Mac", role: "client", status: "connected", capabilities: ["thread_navigation"] }],
    });
    const handler = createFederationAgentToolsHandler({
      collectHostInfo: async () => localHostInfo,
      runtime: buildRuntime({
        health: async () => studio,
        remoteBackend: (() => ({ readPopulation: async () => buildSnapshot({ directories: [] }), listBackends })) as never,
      }),
    });

    const response = await handler({ operation: "list_instance_projects", context, args: { instanceId: "pwr_studio" } });

    expect(listBackends).toHaveBeenCalledWith({});
    expect((response as { ok: true; data: ListInstanceProjectsResult }).data.backends).toEqual([
      { backend: "codex", label: "OpenAI", models: ["sample-codex-a", "sample-codex-b"],
        modelOptions: [{ id: "sample-codex-a", current: true }, { id: "sample-codex-b" }], defaultModel: "sample-codex-a" },
      { backend: "acp:grok", label: "Grok", models: ["sample-grok-a"], modelOptions: [{ id: "sample-grok-a" }] },
    ]);
  });

  it("forwards non-empty executionModes from listBackends in list_instance_projects and omits empty lists", async () => {
    const codexModes = [
      { mode: "default" as const, label: "Default Access", available: true },
      { mode: "auto" as const, label: "Auto", available: true },
      { mode: "full-access" as const, label: "Full Access", available: false },
    ];
    const listBackends = vi.fn(async () => ({
      fetchedAt: 1,
      backends: [
        {
          kind: "codex",
          label: "OpenAI",
          available: true,
          executionModes: codexModes,
          launchpadOptions: { models: [{ id: "sample-codex-a", current: true }] },
        },
        {
          kind: "acp:kimi",
          label: "Kimi",
          available: true,
          executionModes: [],
          launchpadOptions: { models: [{ id: "kimi-k2" }] },
        },
      ],
    }));
    const studio = buildHealth({
      peers: [{ id: "pwr_studio", label: "Studio Mac", role: "client", status: "connected", capabilities: ["thread_navigation"] }],
    });
    const handler = createFederationAgentToolsHandler({
      collectHostInfo: async () => localHostInfo,
      runtime: buildRuntime({
        health: async () => studio,
        remoteBackend: (() => ({ readPopulation: async () => buildSnapshot({ directories: [] }), listBackends })) as never,
      }),
    });

    const response = await handler({ operation: "list_instance_projects", context, args: { instanceId: "pwr_studio" } });
    const backends = (response as { ok: true; data: ListInstanceProjectsResult }).data.backends;

    expect(backends).toEqual([
      {
        backend: "codex",
        label: "OpenAI",
        models: ["sample-codex-a"],
        modelOptions: [{ id: "sample-codex-a", current: true }],
        defaultModel: "sample-codex-a",
        executionModes: codexModes,
      },
      {
        backend: "acp:kimi",
        label: "Kimi",
        models: ["kimi-k2"],
        modelOptions: [{ id: "kimi-k2" }],
      },
    ]);
    expect(backends?.[1]).not.toHaveProperty("executionModes");
  });

  it.each(["local", "remote"])("preserves Claude picker labels and launch aliases in %s project discovery", async (location) => {
    // Initialize metadata names the latest model through `opus`, while the
    // explicit claude-opus-5 entry is an older, separately selectable version.
    const models = claudeModelOptions([
      { value: "default", displayName: "Default (recommended)", description: "", resolvedModel: "claude-opus-5-5" },
      { value: "opus", displayName: "Opus 5.5", description: "", resolvedModel: "claude-opus-5-5",
        supportsEffort: true, supportedEffortLevels: ["low", "high", "max"] },
      { value: "claude-opus-5", displayName: "Opus 5", description: "", resolvedModel: "claude-opus-5" },
      { value: "deployment-id", displayName: "Organization model", description: "" },
    ]);
    const listBackends = vi.fn(async () => ({ fetchedAt: 1, backends: [
      { kind: "claude" as const, label: "Claude", available: true, launchpadOptions: { models } },
    ] }));
    const source = { readPopulation: async () => buildSnapshot({ directories: [] }), listBackends };
    const router = new FederationRouter({ localInstanceId: "pwr_studio", methodCapabilities: FEDERATION_BACKEND_METHOD_CAPABILITIES });
    let rpc: FederationRpcEndpoint;
    router.registerConnection({ peerId: "pwr_local", capabilities: ["thread_detail"],
      sendEnvelope: (envelope) => { rpc.receiveEnvelope(JSON.parse(JSON.stringify(envelope))); } });
    registerFederationBackendHandlers({ router, backend: source as unknown as FederationBackendOperations });
    rpc = new FederationRpcEndpoint({ localInstanceId: "pwr_local", remoteInstanceId: "pwr_studio",
      sendEnvelope: (envelope) => { void router.routeEnvelope({ envelope: JSON.parse(JSON.stringify(envelope)), sourcePeerId: "pwr_local" }); } });
    const client = new FederationRemoteBackendClient(rpc);
    const handler = createFederationAgentToolsHandler({
      collectHostInfo: async () => localHostInfo,
      runtime: buildRuntime({
        health: async () => buildHealth({ peers: [
          { id: "pwr_studio", label: "Studio Mac", role: "client", status: "connected", capabilities: ["thread_navigation", "thread_detail"] },
        ] }),
        localBackend: (() => source) as never,
        remoteBackend: (() => ({ readPopulation: source.readPopulation,
          listBackends: (request?: ListBackendsRequest) => client.listBackends(request) })) as never,
      }),
    });

    const response = await handler({ operation: "list_instance_projects", context,
      args: { instanceId: location === "local" ? "pwr_local" : "pwr_studio" } });
    expect(response).toMatchObject({ ok: true, data: { backends: [{
      backend: "claude", label: "Claude", defaultModel: "opus[1m]",
      models: ["opus[200k]", "opus[1m]", "claude-opus-5[200k]", "claude-opus-5[1m]", "deployment-id"],
      modelOptions: models.map((model) => model.id === "opus[200k]" ? {
        ...model, options: expect.arrayContaining([expect.objectContaining({
          id: "reasoningEffort", kind: "select", choices: expect.arrayContaining([{ value: "high", label: "high" }]),
        })]),
      } : model),
    }] } });
    expect(models.find((model) => model.label === "Opus 5.5")?.id).toBe("opus[200k]");
    expect(models.find((model) => model.label === "Opus 5.5 1M")?.id).toBe("opus[1m]");
    expect(models.find((model) => model.id === "claude-opus-5[200k]")?.other).toBe(true);
    expect(models.find((model) => model.id === "claude-opus-5[1m]")?.other).toBe(true);
    expect(listBackends).toHaveBeenCalledExactlyOnceWith({});
  });

  it("still lists projects when the instance cannot list its backends", async () => {
    const studio = buildHealth({
      peers: [{ id: "pwr_studio", label: "Studio Mac", role: "client", status: "connected", capabilities: ["thread_navigation"] }],
    });
    const handler = createFederationAgentToolsHandler({
      collectHostInfo: async () => localHostInfo,
      runtime: buildRuntime({
        health: async () => studio,
        remoteBackend: (() => ({
          readPopulation: async () => buildSnapshot({ directories: [] }),
          listBackends: async () => { throw new Error("sample peer refused"); },
        })) as never,
      }),
    });

    const response = await handler({ operation: "list_instance_projects", context, args: { instanceId: "pwr_studio" } });

    expect(response).toMatchObject({ ok: true, data: { projects: [], backendsError: "sample peer refused" } });
    expect((response as { ok: true; data: ListInstanceProjectsResult }).data.backends).toBeUndefined();
  });

  it("returns not_found for an unknown instance", async () => {
    const handler = createFederationAgentToolsHandler({
      // Never let unit tests mint a machine-id in the real PwrAgent root.
      collectHostInfo: async () => localHostInfo,
      runtime: buildRuntime({
        health: async () => buildHealth(),
      }),
    });

    const response = await handler({
      operation: "list_instance_projects",
      context,
      args: { instanceId: "pwr_ghost" },
    });

    expect(response).toMatchObject({
      ok: false,
      error: { code: "not_found", message: expect.not.stringContaining("pwr_ghost") },
    });
  });

  it("refuses file-bearing launches before staging or opening a legacy peer thread", async () => {
    const stageAgentFiles = vi.fn(async () => "manifest");
    const handler = createFederationAgentToolsHandler({
      stageAgentFiles,
      collectHostInfo: async () => localHostInfo,
      runtime: buildRuntime({
        requireThreadFileRoute: () => { throw new Error("PWF3 required"); },
        health: async () => buildHealth({
          peers: [{
            id: "pwr_rack", label: "Rack Mini", role: "client", status: "connected",
            capabilities: ["turn_input_blobs", "file_push"],
          }],
        }),
      }),
    });
    const response = await handler({
      operation: "create_instance_thread", context,
      args: {
        instanceId: "pwr_rack", projectKey: "dir:/repo", input: "Review",
        attachments: [{ sourcePath: "/workspace/big.py" }],
      },
    });
    expect(response).toMatchObject({ ok: false, error: { code: "forbidden", message: expect.stringContaining("PWF3") } });
    expect(stageAgentFiles).not.toHaveBeenCalled();
  });

  it("returns peer_unavailable for a disconnected instance", async () => {
    const handler = createFederationAgentToolsHandler({
      // Never let unit tests mint a machine-id in the real PwrAgent root.
      collectHostInfo: async () => localHostInfo,
      runtime: buildRuntime({
        health: async () =>
          buildHealth({
            peers: [
              {
                id: "pwr_rack",
                label: "Rack Mini",
                shortLabel: "Mini",
                role: "client",
                status: "disconnected",
                capabilities: [],
              },
            ],
          }),
      }),
    });

    const response = await handler({
      operation: "create_instance_thread",
      context,
      args: { instanceId: "pwr_rack", projectKey: "dir:/repo" },
    });

    expect(response).toMatchObject({
      ok: false,
      error: { code: "peer_unavailable", message: "Federation instance Mini is disconnected." },
    });
  });

  /**
   * The Star Map intake's calling thread is an ephemeral turn that dissolves
   * the moment it finishes. Crediting it as `sourceThread` would render a
   * ThreadChip on the created thread's first turn that links to nothing —
   * forever, on every thread the intake ever made.
   */
  it("lets a caller override how the created thread records who asked for it", async () => {
    const materializeDirectoryLaunchpad = vi.fn(
      async (request: MaterializeDirectoryLaunchpadRequest) => ({
        backend: "codex" as const,
        threadId: "thread-9",
        executionMode:
          request.launchpad?.executionMode ?? ("default" as const),
        workMode: request.launchpad?.workMode ?? ("local" as const),
        turnId: "turn-9",
      }),
    );
    const readPopulation = vi.fn(async () =>
      buildSnapshot({
        directories: [
          {
            key: "dir:/Users/op/pwragent",
            kind: "directory",
            label: "PwrAgent",
            path: "/Users/op/pwragent",
            threadKeys: [],
            needsAttentionCount: 0,
          },
        ] as NavigationSnapshot["directories"],
      }),
    );
    const handler = createFederationAgentToolsHandler({
      collectHostInfo: async () => localHostInfo,
      resolveMessageOrigin: () => ({ kind: "pwragent" }),
      runtime: buildRuntime({
        health: async () => buildHealth(),
        localBackend: (() => ({
          readPopulation,
          materializeDirectoryLaunchpad,
        })) as never,
      }),
    });

    await handler({
      operation: "create_instance_thread",
      context,
      args: {
        instanceId: "pwr_local",
        projectKey: "dir:/Users/op/pwragent",
        input: "Make the donuts.",
      },
    });

    expect(materializeDirectoryLaunchpad).toHaveBeenCalledWith(
      expect.anything(),
      { messageOrigin: { kind: "pwragent" } },
    );
  });

  it("creates a local thread with merged launchpad settings and an initial input", async () => {
    const materializeDirectoryLaunchpad = vi.fn(
      async (request: MaterializeDirectoryLaunchpadRequest) => ({
        backend: "codex" as const,
        threadId: "thread-9",
        executionMode:
          request.launchpad?.executionMode ?? ("default" as const),
        workMode: request.launchpad?.workMode ?? ("worktree" as const),
        turnId: "turn-9",
      }),
    );
    const readPopulation = vi.fn(async () =>
      buildSnapshot({
        directories: [
          {
            key: "dir:/Users/op/pwragent",
            kind: "directory",
            label: "PwrAgent",
            path: "/Users/op/pwragent",
            threadKeys: [],
            needsAttentionCount: 0,
            launchpad: {
              backend: "codex",
              executionMode: "default",
              workMode: "worktree",
              directoryKey: "dir:/Users/op/pwragent",
              directoryKind: "directory",
              directoryLabel: "PwrAgent",
              prompt: "Unsent operator draft",
              codexEnvironmentId: "project",
              codexEnvironmentExecutionTarget: "local",
              codexEnvironmentActionId: "dev",
              createdAt: 1,
              updatedAt: 2,
            },
          },
        ] as NavigationSnapshot["directories"],
      }),
    );
    const handler = createFederationAgentToolsHandler({
      // Never let unit tests mint a machine-id in the real PwrAgent root.
      collectHostInfo: async () => localHostInfo,
      resolveCallerExecutionMode: () => "full-access",
      resolveSourceTurnAttachments: async () => [{
        type: "localImage",
        name: "source.png",
        path: "/pwragent/staged/source.png",
      }],
      runtime: buildRuntime({
        health: async () => buildHealth(),
        localBackend: (() => ({
          readPopulation,
          materializeDirectoryLaunchpad,
        })) as never,
      }),
    });

    const response = await handler({
      operation: "create_instance_thread",
      context,
      args: {
        instanceId: "pwr_local",
        projectKey: "dir:/Users/op/pwragent",
        input: "Fix the recorder crash",
        model: "gpt-5.5-codex-max",
        executionMode: "full-access",
        tokenMiserEnabled: false,
      },
    });

    expect(materializeDirectoryLaunchpad).toHaveBeenCalledWith(
      {
        operationId: expect.stringMatching(/^create-instance-thread:/),
        directoryKey: "dir:/Users/op/pwragent",
        launchpad: expect.objectContaining({
          backend: "codex",
          executionMode: "full-access",
          workMode: "worktree",
          model: "gpt-5.5-codex-max",
          tokenMiserEnabled: false,
          directoryKey: "dir:/Users/op/pwragent",
          directoryLabel: "PwrAgent",
          prompt: "",
          codexEnvironmentId: "project",
          codexEnvironmentExecutionTarget: "local",
          codexEnvironmentActionId: "dev",
        }),
        input: [
          { type: "text", text: "Fix the recorder crash" },
          {
            type: "localImage",
            name: "source.png",
            path: "/pwragent/staged/source.png",
          },
        ],
      },
      {
        messageOrigin: {
          kind: "agent",
          sourceThread: {
            backend: "codex",
            threadId: "thread-1",
          },
        },
      },
    );
    const data = (response as { ok: true; data: CreateInstanceThreadResult })
      .data;
    expect(data).toMatchObject({
      instanceId: "pwr_local",
      isLocal: true,
      threadId: "thread-9",
      executionMode: "full-access",
      turnId: "turn-9",
    });
    expect(data.threadLink).toContain("pwragent://thread/thread-9");
  });

  it("rejects a Token Miser override for ACP-backed projects", async () => {
    const variants: Array<{
      name: string;
      snapshot: NavigationSnapshot;
    }> = [
      {
        name: "saved launchpad",
        snapshot: buildSnapshot({
          directories: [{
            key: "dir:/repo",
            kind: "directory",
            label: "ACP project",
            path: "/repo",
            threadKeys: [],
            needsAttentionCount: 0,
            launchpad: {
              backend: "acp:grok",
              executionMode: "default",
              workMode: "local",
              directoryKey: "dir:/repo",
              directoryKind: "directory",
              directoryLabel: "ACP project",
              prompt: "",
              createdAt: 1,
              updatedAt: 2,
            },
          }] as NavigationSnapshot["directories"],
        }),
      },
      {
        name: "instance default",
        snapshot: buildSnapshot({
          directories: [{
            key: "dir:/repo",
            kind: "directory",
            label: "Default ACP project",
            path: "/repo",
            threadKeys: [],
            needsAttentionCount: 0,
          }] as NavigationSnapshot["directories"],
          launchpadDefaults: {
            backend: "acp:grok",
            executionMode: "default",
            workMode: "local",
          },
        }),
      },
    ];

    for (const variant of variants) {
      const materializeDirectoryLaunchpad = vi.fn();
      const handler = createFederationAgentToolsHandler({
        collectHostInfo: async () => localHostInfo,
        runtime: buildRuntime({
          health: async () => buildHealth(),
          localBackend: (() => ({
            readPopulation: async () => variant.snapshot,
            materializeDirectoryLaunchpad,
          })) as never,
        }),
      });

      const response = await handler({
        operation: "create_instance_thread",
        context,
        args: {
          instanceId: "pwr_local",
          projectKey: "dir:/repo",
          tokenMiserEnabled: true,
        },
      });

      expect(response, variant.name).toMatchObject({
        ok: false,
        error: {
          code: "invalid_arguments",
          message: expect.stringContaining("supported only for Codex projects"),
        },
      });
      expect(materializeDirectoryLaunchpad, variant.name).not.toHaveBeenCalled();
    }
  });

  it("does not carry a stale inherited Token Miser setting into an ACP draft", async () => {
    let materializedRequest: MaterializeDirectoryLaunchpadRequest | undefined;
    const materializeDirectoryLaunchpad = vi.fn(
      async (request: MaterializeDirectoryLaunchpadRequest) => {
        materializedRequest = request;
        return {
          backend: "acp:grok" as const,
          threadId: "acp-thread",
          executionMode: "default" as const,
          workMode: "local" as const,
        };
      },
    );
    const handler = createFederationAgentToolsHandler({
      collectHostInfo: async () => localHostInfo,
      runtime: buildRuntime({
        health: async () => buildHealth(),
        localBackend: (() => ({
          readPopulation: async () => buildSnapshot({
            directories: [{
              key: "dir:/repo",
              kind: "directory",
              label: "ACP project",
              path: "/repo",
              threadKeys: [],
              needsAttentionCount: 0,
              launchpad: {
                backend: "acp:grok",
                executionMode: "default",
                workMode: "local",
                tokenMiserEnabled: true,
                directoryKey: "dir:/repo",
                directoryKind: "directory",
                directoryLabel: "ACP project",
                prompt: "",
                createdAt: 1,
                updatedAt: 2,
              },
            }] as NavigationSnapshot["directories"],
          }),
          listBackends: async () => ({ backends: [] }),
          materializeDirectoryLaunchpad,
        })) as never,
      }),
    });

    const response = await handler({
      operation: "create_instance_thread",
      context,
      args: {
        instanceId: "pwr_local",
        projectKey: "dir:/repo",
      },
    });

    expect(response).toMatchObject({ ok: true });
    expect(materializedRequest).toBeDefined();
    expect(materializedRequest?.launchpad).not.toHaveProperty(
      "tokenMiserEnabled",
    );
  });

  it("launches on the peer's preferred checkout and returns an addressed link", async () => {
    const materializeDirectoryLaunchpad = vi.fn(async () => ({
      backend: "codex" as const,
      threadId: "remote-thread-9",
      executionMode: "default" as const,
      workMode: "local" as const,
      turnId: "remote-turn-9",
    }));
    const readPopulation = vi.fn(async () =>
      buildSnapshot({
        directories: [{
          key: "dir:/repo",
          kind: "directory",
          label: "PwrAgent",
          path: "/repo",
          checkoutPaths: ["/repo-old", "/repo"],
          threadKeys: [],
          needsAttentionCount: 0,
        }] as NavigationSnapshot["directories"],
      }),
    );
    const rememberRemoteThreadTarget = vi.fn(async (target) => ({
      ...target,
      firstSeenAt: 1_000,
      lastSeenAt: 1_000,
    }));
    const handler = createFederationAgentToolsHandler({
      collectHostInfo: async () => localHostInfo,
      targetStore: {
        rememberRemoteThreadTarget,
        listRemoteThreadTargets: vi.fn(async () => []),
      },
      runtime: buildRuntime({
        health: async () =>
          buildHealth({
            peers: [{
              id: "pwr_studio",
              label: "Studio Mac",
              role: "client",
              status: "connected",
              capabilities: ["thread_navigation", "environment_actions"],
            }],
          }),
        remoteBackend: (() => ({
          readPopulation,
          materializeDirectoryLaunchpad,
        })) as never,
      }),
    });

    const response = await handler({
      operation: "create_instance_thread",
      context,
      args: {
        instanceId: "pwr_studio",
        projectKey: "dir:/repo",
        input: "Deploy the recoverable runner",
        workMode: "local",
      },
    });

    expect(materializeDirectoryLaunchpad).toHaveBeenCalledWith(
      expect.objectContaining({
        directoryKey: "dir:/repo",
        launchpad: expect.objectContaining({ directoryPath: "/repo" }),
        input: [{ type: "text", text: "Deploy the recoverable runner" }],
      }),
      {
        beforeDispatch: expect.any(Function),
        onDispatch: expect.any(Function),
        messageOrigin: {
          kind: "agent",
          sourceThread: {
            backend: "codex",
            threadId: "thread-1",
          },
        },
      },
    );
    const data = (response as { ok: true; data: CreateInstanceThreadResult })
      .data;
    expect(data.threadUrl).toContain("instanceId=pwr_studio");
    expect(data.threadLink).toContain("instanceId=pwr_studio");
    expect(rememberRemoteThreadTarget).toHaveBeenCalledWith({
      instanceId: "pwr_studio",
      instanceLabel: "Studio Mac",
      backend: "codex",
      threadId: "remote-thread-9",
    });
    expect(data.groupingMode).toBe("none");
  });

  it("asks the owner for a default-branch worktree and drops the launchpad's base pick", async () => {
    const materializeDirectoryLaunchpad = vi.fn(async (request: MaterializeDirectoryLaunchpadRequest) => ({
      backend: "codex" as const,
      threadId: "remote-thread-10",
      executionMode: "default" as const,
      workMode: request.launchpad!.workMode!,
    }));
    const handler = createFederationAgentToolsHandler({
      collectHostInfo: async () => localHostInfo,
      runtime: buildRuntime({
        health: async () => buildHealth({ peers: [{
          id: "pwr_studio",
          label: "Studio Mac",
          role: "client",
          status: "connected",
          capabilities: ["thread_navigation", "environment_actions"],
        }] }),
        remoteBackend: (() => ({
          readPopulation: async () => buildSnapshot({
            directories: [{
              key: "dir:/repo",
              kind: "directory",
              label: "PwrAgent",
              path: "/repo",
              threadKeys: [],
              needsAttentionCount: 0,
              launchpad: {
                backend: "codex",
                executionMode: "default",
                workMode: "worktree",
                branchName: "feature/unpublished",
                directoryKey: "dir:/repo",
                directoryKind: "directory",
                directoryLabel: "PwrAgent",
                prompt: "",
                createdAt: 1,
                updatedAt: 2,
              },
            }] as NavigationSnapshot["directories"],
          }),
          materializeDirectoryLaunchpad,
        })) as never,
      }),
    });
    let call = 0;
    const create = async (args: Partial<CreateInstanceThreadToolArgs>) => await handler({
      operation: "create_instance_thread",
      context: { ...context, callId: "base-" + ++call },
      args: { instanceId: "pwr_studio", projectKey: "dir:/repo", workMode: "worktree", ...args },
    });

    await expect(create({ worktreeBase: "default_branch" })).resolves.toMatchObject({ ok: true });
    const request = materializeDirectoryLaunchpad.mock.calls[0]![0];
    expect(request.worktreeBase).toBe("default_branch");
    // The saved base belongs to the operator's unsent draft on that project.
    expect(request.launchpad).not.toHaveProperty("branchName");

    // A named base still wins, and the owner verifies it.
    await create({ worktreeBase: "default_branch", branchName: "origin/release" });
    expect(materializeDirectoryLaunchpad.mock.calls[1]![0].launchpad).toMatchObject({ branchName: "origin/release" });

    // Without a base choice the request is what older owners already accept.
    await create({});
    expect(materializeDirectoryLaunchpad.mock.calls[2]![0]).not.toHaveProperty("worktreeBase");
    expect(materializeDirectoryLaunchpad.mock.calls[2]![0].launchpad).toMatchObject({ branchName: "feature/unpublished" });
    expect(materializeDirectoryLaunchpad.mock.calls[2]![0]).not.toHaveProperty("requiredWorkMode");

    // A caller that must not share the checkout says so; the owner refuses.
    await create({ requiredWorkMode: "worktree" });
    expect(materializeDirectoryLaunchpad.mock.calls[3]![0].requiredWorkMode).toBe("worktree");

    // Alone, it also names the mode instead of inheriting the launchpad's.
    await handler({
      operation: "create_instance_thread",
      context,
      args: { instanceId: "pwr_studio", projectKey: "dir:/repo", requiredWorkMode: "local" },
    });
    expect(materializeDirectoryLaunchpad.mock.calls[4]![0]).toMatchObject({
      requiredWorkMode: "local",
      launchpad: { workMode: "local" },
    });
  });

  it("uses an explicit backend instead of a remote Grok launchpad backend", async () => {
    const materializeDirectoryLaunchpad = vi.fn(async () => ({
      backend: "codex" as const,
      threadId: "remote-thread-10",
      executionMode: "default" as const,
      workMode: "worktree" as const,
    }));
    const readPopulation = vi.fn(async () =>
      buildSnapshot({
        directories: [{
          key: "dir:/repo",
          kind: "directory",
          label: "PwrSuiteLab",
          path: "/repo",
          threadKeys: [],
          needsAttentionCount: 0,
          launchpad: {
            backend: "acp:grok",
            executionMode: "default",
            workMode: "worktree",
            directoryKey: "dir:/repo",
            directoryKind: "directory",
            directoryLabel: "PwrSuiteLab",
            prompt: "",
            createdAt: 1,
            updatedAt: 2,
          },
        }] as NavigationSnapshot["directories"],
      }),
    );
    const handler = createFederationAgentToolsHandler({
      collectHostInfo: async () => localHostInfo,
      runtime: buildRuntime({
        health: async () =>
          buildHealth({
            peers: [{
              id: "pwr_studio",
              label: "Studio Mac",
              role: "client",
              status: "connected",
              capabilities: ["thread_navigation"],
            }],
          }),
        remoteBackend: (() => ({
          readPopulation,
          materializeDirectoryLaunchpad,
        })) as never,
      }),
    });

    await handler({
      operation: "create_instance_thread",
      context,
      args: {
        instanceId: "pwr_studio",
        projectKey: "dir:/repo",
        backend: "codex",
        model: "gpt-6-astra",
        executionMode: "default",
        tokenMiserEnabled: false,
      },
    });

    expect(materializeDirectoryLaunchpad).toHaveBeenCalledWith(
      expect.objectContaining({
        launchpad: expect.objectContaining({
          backend: "codex",
          model: "gpt-6-astra",
          tokenMiserEnabled: false,
        }),
      }),
      expect.anything(),
    );
  });

  describe.each(["saved launchpad", "instance defaults"])("backend switch from %s", (source) => {
    it.each([
      { backend: "codex", saved: false, explicit: false },
      { backend: "codex", saved: true, explicit: false },
      { backend: "codex", saved: true, explicit: true },
      { backend: "acp:claude", saved: false, explicit: false },
      { backend: "acp:claude", saved: true, explicit: false },
      { backend: "acp:claude", saved: true, explicit: true },
    ] as const)("restores $backend settings (saved=$saved, explicit=$explicit)", async ({ backend, saved, explicit }) => {
      const destinationSettings = {
        model: "destination-model",
        reasoningEffort: "medium",
        executionMode: "default" as const,
        ...(backend === "codex"
          ? { serviceTier: "priority", fastMode: false }
          : { acpRuntime: { currentModeId: "destination-mode" } }),
      };
      const sourceSettings: NavigationLaunchpadDefaults = {
        backend: "acp:grok",
        executionMode: "full-access",
        workMode: "local",
        model: "grok-4.5",
        reasoningEffort: "high",
        serviceTier: "source-tier",
        fastMode: true,
        acpRuntime: { currentModeId: "source-only-mode" },
        providerSettings: saved ? { [backend]: destinationSettings } : {},
      };
      const snapshot = buildSnapshot({
        launchpadDefaults: sourceSettings,
        directories: [{
          key: "dir:/repo",
          kind: "directory",
          label: "PwrSuiteLab",
          path: "/repo",
          threadKeys: [],
          needsAttentionCount: 0,
          ...(source === "saved launchpad" ? { launchpad: {
            ...sourceSettings,
            directoryKey: "dir:/repo",
            directoryKind: "directory",
            directoryLabel: "PwrSuiteLab",
            prompt: "Unsent operator draft",
            codexEnvironmentId: "project",
            codexEnvironmentExecutionTarget: "local",
            codexEnvironmentActionId: "dev",
            createdAt: 1,
            updatedAt: 2,
          } } : {}),
        }] as NavigationSnapshot["directories"],
      });
      const original = structuredClone(snapshot);
      const materializeDirectoryLaunchpad = vi.fn(async (request: MaterializeDirectoryLaunchpadRequest) => ({
        backend: request.launchpad!.backend,
        threadId: "remote-child",
        executionMode: request.launchpad!.executionMode,
        workMode: request.launchpad!.workMode!,
      }));
      const handler = createFederationAgentToolsHandler({
        collectHostInfo: async () => localHostInfo,
        resolveCallerExecutionMode: () => "full-access",
        runtime: buildRuntime({
          health: async () => buildHealth({ peers: [{
            id: "pwr_studio",
            label: "Studio Mac",
            role: "client",
            status: "connected",
            capabilities: ["thread_navigation"],
          }] }),
          remoteBackend: (() => ({
            readPopulation: async () => snapshot,
            listBackends: async () => ({ backends: [] }),
            materializeDirectoryLaunchpad,
          })) as never,
        }),
      });
      const overrides = explicit ? {
        model: "explicit-model",
        reasoningEffort: "low",
        executionMode: "full-access" as const,
        fastMode: true,
      } : {};

      const response = await handler({
        operation: "create_instance_thread",
        context,
        args: { instanceId: "pwr_studio", projectKey: "dir:/repo", backend, ...overrides },
      });

      expect(response).toMatchObject({ ok: true, data: { backend } });
      const draft = materializeDirectoryLaunchpad.mock.calls[0][0].launchpad!;
      expect(draft).toMatchObject({ backend, workMode: "local", prompt: "" });
      expect(draft.codexEnvironmentId).toBe(source === "saved launchpad" ? "project" : undefined);
      expect(draft.codexEnvironmentExecutionTarget).toBe(source === "saved launchpad" ? "local" : undefined);
      expect(draft.codexEnvironmentActionId).toBe(source === "saved launchpad" ? "dev" : undefined);
      const expected = {
        model: undefined,
        reasoningEffort: undefined,
        // Codex starts on Full Access when nothing is saved for it.
        executionMode: backend === "codex" ? "full-access" : "default",
        serviceTier: undefined,
        fastMode: undefined,
        acpRuntime: undefined,
        ...(saved ? destinationSettings : {}),
        ...overrides,
      };
      for (const [key, value] of Object.entries(expected)) {
        expect(draft[key as keyof typeof draft], key).toEqual(value);
      }
      if (explicit) {
        expect(draft.providerSettings?.[backend]).toMatchObject(overrides);
      }
      expect(snapshot).toEqual(original);
    });
  });

  it("mounts a delegated sibling on its remote group-root owner", async () => {
    const materializeDirectoryLaunchpad = vi.fn(async () => ({
      backend: "codex" as const,
      threadId: "remote-child",
      executionMode: "default" as const,
      workMode: "local" as const,
      turnId: "remote-turn",
    }));
    const addRemoteChildMountOnce = vi.fn(async () => true);
    const mountRemoteChild = vi.fn(async () => ({ mounted: true as const }));
    const onRemoteChildMounted = vi.fn(async () => undefined);
    const rememberRemoteThreadTarget = vi.fn(async (target) => ({
      ...target,
      firstSeenAt: 1_000,
      lastSeenAt: 1_000,
    }));
    const handler = createFederationAgentToolsHandler({
      collectHostInfo: async () => localHostInfo,
      onRemoteChildMounted,
      targetStore: {
        addRemoteChildMountOnce,
        rememberRemoteThreadTarget,
        listRemoteThreadTargets: vi.fn(async () => []),
      },
      runtime: buildRuntime({
        health: async () =>
          buildHealth({
            peers: [
              {
                id: "pwr_studio",
                label: "Studio Mac",
                role: "client",
                status: "connected",
                capabilities: ["thread_navigation", "environment_actions"],
              },
              {
                id: "pwr_root",
                label: "Root Mac",
                role: "client",
                status: "connected",
                capabilities: ["thread_navigation"],
              },
            ],
          }),
        localBackend: (() => ({
          readPopulation: async () =>
            buildSnapshot({
              threads: [{
                source: "codex",
                id: "thread-1",
                title: "Existing child",
                titleSource: "derived",
                linkedDirectories: [],
                inbox: { inInbox: false },
                parentThreadId: "group-root",
                parentThreadBackend: "acp:grok",
                parentThreadInstanceId: "pwr_root",
              }] as NavigationSnapshot["threads"],
            }),
        })) as never,
        remoteBackend: ((target: { instanceId: string }) =>
          target.instanceId === "pwr_root"
            ? { mountRemoteChild }
            : {
                readPopulation: async () =>
                  buildSnapshot({
                    directories: [{
                      key: "dir:/repo",
                      kind: "directory",
                      label: "PwrAgent",
                      path: "/repo",
                      threadKeys: [],
                      needsAttentionCount: 0,
                    }] as NavigationSnapshot["directories"],
                  }),
                materializeDirectoryLaunchpad,
              }) as never,
      }),
    });

    const response = await handler({
      operation: "create_instance_thread",
      context,
      args: {
        instanceId: "pwr_studio",
        projectKey: "dir:/repo",
        groupingMode: "subthread",
        workMode: "local",
      },
    });

    expect(materializeDirectoryLaunchpad).toHaveBeenCalledWith(
      expect.objectContaining({
        parentThreadId: "group-root",
        parentThreadBackend: "acp:grok",
        parentThreadInstanceId: "pwr_root",
      }),
      expect.objectContaining({
        messageOrigin: expect.objectContaining({ kind: "agent" }),
      }),
    );
    expect(mountRemoteChild).toHaveBeenCalledWith(expect.objectContaining({
      ref: {
        backend: "codex",
        target: { scope: "remote", instanceId: "pwr_studio" },
        threadId: "remote-child",
      },
      instanceLabel: "Studio Mac",
      summary: expect.objectContaining({
        parentThreadId: "group-root",
        parentThreadBackend: "acp:grok",
        parentThreadInstanceId: "pwr_root",
      }),
    }));
    expect(addRemoteChildMountOnce).not.toHaveBeenCalled();
    expect(onRemoteChildMounted).not.toHaveBeenCalled();
    expect(rememberRemoteThreadTarget).toHaveBeenCalledWith({
      instanceId: "pwr_studio",
      instanceLabel: "Studio Mac",
      backend: "codex",
      threadId: "remote-child",
    });
    expect(response).toMatchObject({
      ok: true,
      data: {
        groupingMode: "subthread",
        groupedUnderThreadId: "group-root",
      },
    });
  });

  it("mounts a thread an agent creates on the viewer whose turn asked for it", async () => {
    // The operator on pwr_viewer sent turn-1 to thread-1 here. The agent
    // creates a sub-thread on this owner, which pwr_viewer lists only once
    // it is mounted there.
    const materializeDirectoryLaunchpad = vi.fn(async () => ({
      backend: "codex" as const,
      threadId: "created-child",
      executionMode: "default" as const,
      workMode: "local" as const,
    }));
    const mountCreatedThreadOnTurnViewers = vi.fn(async () => ["pwr_viewer"]);
    const handler = createFederationAgentToolsHandler({
      collectHostInfo: async () => localHostInfo,
      runtime: buildRuntime({
        health: async () => buildHealth(),
        mountCreatedThreadOnTurnViewers,
        localBackend: (() => ({
          readPopulation: async () => buildSnapshot({
            directories: [{
              key: "dir:/repo", kind: "directory", label: "PwrAgent", path: "/repo",
              threadKeys: [], needsAttentionCount: 0,
            }] as NavigationSnapshot["directories"],
            threads: [{
              source: "codex", id: "thread-1", title: "Caller", titleSource: "derived",
              linkedDirectories: [], inbox: { inInbox: false },
            }] as NavigationSnapshot["threads"],
          }),
          materializeDirectoryLaunchpad,
        })) as never,
      }),
    });

    const response = await handler({
      operation: "create_instance_thread",
      context,
      args: { instanceId: "pwr_local", projectKey: "dir:/repo", groupingMode: "subthread", workMode: "local" },
    });

    expect(response).toMatchObject({ ok: true, data: { isLocal: true, threadId: "created-child" } });
    expect(mountCreatedThreadOnTurnViewers).toHaveBeenCalledWith(expect.objectContaining({
      turn: context,
      created: {
        backend: "codex",
        threadId: "created-child",
        instanceId: "pwr_local",
        instanceLabel: "Local Mac",
        title: "PwrAgent",
        parent: { backend: "codex", threadId: "thread-1", instanceId: "pwr_local" },
      },
    }));
  });

  it.each([false, true])("mounts a sibling on the remote grouping root with viewer fallback (first RPC fails=%s)", async (firstMountFails) => {
    const materializeDirectoryLaunchpad = vi.fn(async () => ({
      backend: "codex" as const,
      threadId: "local-sibling",
      executionMode: "default" as const,
      workMode: "local" as const,
    }));
    const mountRemoteChild = vi.fn<FederationBackendOperations["mountRemoteChild"]>(async () => ({ mounted: true }));
    if (firstMountFails) mountRemoteChild.mockRejectedValueOnce(new Error("Connection reset"));
    const viewers = new TurnInputViewers();
    viewers.accepted("pwr_root", context, { kind: "turn", turnId: context.turnId });
    const viewerMounts: Promise<string[]>[] = [];
    const localSnapshot = buildSnapshot({
      directories: [{
        key: "dir:/repo",
        kind: "directory",
        label: "PwrAgent",
        path: "/repo",
        threadKeys: [],
        needsAttentionCount: 0,
      }] as NavigationSnapshot["directories"],
      threads: [{
        source: "codex",
        id: "thread-1",
        title: "Existing child",
        titleSource: "derived",
        linkedDirectories: [],
        inbox: { inInbox: false },
        parentThreadId: "group-root",
        parentThreadBackend: "codex",
        parentThreadInstanceId: "pwr_root",
      }] as NavigationSnapshot["threads"],
    });
    const handler = createFederationAgentToolsHandler({
      collectHostInfo: async () => localHostInfo,
      runtime: buildRuntime({
        health: async () =>
          buildHealth({
            peers: [{
              id: "pwr_root",
              label: "Root Mac",
              role: "client",
              status: "connected",
              capabilities: ["thread_navigation"],
            }],
          }),
        localBackend: (() => ({
          readPopulation: async () => localSnapshot,
          materializeDirectoryLaunchpad,
        })) as never,
        remoteBackend: (() => ({ mountRemoteChild })) as never,
        mountCreatedThreadOnTurnViewers: (params) => {
          const pending = mountCreatedThreadOnTurnViewers({
            ...params,
            created: {
              ...params.created,
              instanceId: "pwr_local",
              instanceLabel: "Local Mac",
              parent: { backend: "codex", threadId: "group-root", instanceId: "pwr_root" },
            },
            localInstanceId: "pwr_local",
            viewers,
            mount: (_viewer, request) => mountRemoteChild(request),
          });
          viewerMounts.push(pending);
          return pending;
        },
      }),
    });

    const request = {
      operation: "create_instance_thread",
      context,
      args: {
        instanceId: "pwr_local",
        projectKey: "dir:/repo",
        groupingMode: "subthread",
        workMode: "local",
      },
    } as const;
    const [response, replay] = await Promise.all([handler(request), handler(request)]);
    await Promise.all(viewerMounts);

    expect(materializeDirectoryLaunchpad).toHaveBeenCalledWith(
      expect.objectContaining({
        parentThreadId: "group-root",
        parentThreadBackend: "codex",
        parentThreadInstanceId: "pwr_root",
      }),
      expect.objectContaining({
        messageOrigin: expect.objectContaining({ kind: "agent" }),
      }),
    );
    expect(mountRemoteChild).toHaveBeenCalledTimes(firstMountFails ? 2 : 1);
    expect(mountRemoteChild).toHaveBeenLastCalledWith(expect.objectContaining({
      ref: {
        backend: "codex",
        target: { scope: "remote", instanceId: "pwr_local" },
        threadId: "local-sibling",
      },
      instanceLabel: "Local Mac",
      summary: expect.objectContaining({
        parentThreadId: "group-root",
        parentThreadInstanceId: "pwr_root",
      }),
    }));
    expect(response).toMatchObject({
      ok: true,
      data: {
        isLocal: true,
        groupedUnderThreadId: "group-root",
      },
    });
    expect(replay).toEqual(response);
  });

  it("merges local and peer results in search_federation_threads", async () => {
    const localThread = {
      id: "thread-local",
      title: "Recorder crash on stop",
      source: "codex" as const,
      linkedDirectories: [],
      createdAt: 1,
      updatedAt: 2,
    };
    const remoteThread = {
      id: "thread-remote",
      title: "Recorder crash investigation",
      source: "codex" as const,
      linkedDirectories: [],
      createdAt: 1,
      updatedAt: 3,
    };
    const rememberRemoteThreadTarget = vi.fn(async (target) => ({
      ...target,
      firstSeenAt: 1_000,
      lastSeenAt: 1_000,
    }));
    const handler = createFederationAgentToolsHandler({
      // Never let unit tests mint a machine-id in the real PwrAgent root.
      collectHostInfo: async () => localHostInfo,
      targetStore: {
        rememberRemoteThreadTarget,
        listRemoteThreadTargets: vi.fn(async () => []),
      },
      runtime: buildRuntime({
        health: async () => buildHealth(),
        localBackend: (() => ({
          listThreads: async () => ({
            backend: "all",
            fetchedAt: 10,
            threads: Array.from({ length: 100 }, (_, index) => ({ ...localThread, id: `local-${index}` })),
          }),
        })) as never,
        connectedPeerTargets: () => [
          {
            target: { scope: "remote", instanceId: "pwr_studio" },
            label: "Studio Mac",
            capabilities: ["federated_search"],
          },
        ],
        remoteBackend: (() => ({
          listThreads: vi.fn(),
          searchFederatedThreads: async () => ({
            threads: [remoteThread],
            totalCount: 1,
            truncated: false,
          }),
        })) as never,
      }),
    });

    const response = await handler({
      operation: "search_federation_threads",
      context,
      args: { query: "recorder crash", limit: 1 },
    });

    const data = (response as { ok: true; data: SearchFederationThreadsResult })
      .data;
    expect(data.results).toHaveLength(1);
    const remote = data.results.find((entry) => !entry.isLocal);
    expect(remote).toMatchObject({
      instanceId: "pwr_studio",
      instanceLabel: "Studio Mac",
      threadId: "thread-remote",
    });
    expect(remote?.threadLink).toContain(
      "instanceId=pwr_studio",
    );
    expect(rememberRemoteThreadTarget).not.toHaveBeenCalled();
    expect(data.searchedInstances).toEqual([
      { instanceId: "pwr_local", instanceLabel: "Local Mac", resultCount: 100, truncated: true },
      { instanceId: "pwr_studio", instanceLabel: "Studio Mac", resultCount: 1 },
    ]);
  });

  it("excludes local results for scope remote and peers for scope local", async () => {
    const localListThreads = vi.fn(async () => ({
      backend: "all",
      fetchedAt: 10,
      threads: [
        {
          id: "thread-local",
          title: "Recorder crash on stop",
          source: "codex" as const,
          linkedDirectories: [],
          createdAt: 1,
          updatedAt: 2,
        },
      ],
    }));
    const remoteListThreads = vi.fn(async () => ({
      backend: "all",
      fetchedAt: 10,
      threads: [
        {
          id: "thread-remote",
          title: "Recorder crash investigation",
          source: "codex" as const,
          linkedDirectories: [],
          createdAt: 1,
          updatedAt: 3,
        },
      ],
    }));
    const remoteSearchThreads = vi.fn(async () => ({
      threads: [
        {
          id: "thread-remote",
          title: "Recorder crash investigation",
          source: "codex" as const,
          linkedDirectories: [],
          createdAt: 1,
          updatedAt: 3,
        },
      ],
      totalCount: 1,
      truncated: false,
    }));
    const handler = createFederationAgentToolsHandler({
      // Never let unit tests mint a machine-id in the real PwrAgent root.
      collectHostInfo: async () => localHostInfo,
      runtime: buildRuntime({
        health: async () => buildHealth(),
        localBackend: (() => ({ listThreads: localListThreads })) as never,
        connectedPeerTargets: () => [
          {
            target: { scope: "remote", instanceId: "pwr_studio" },
            label: "Studio Mac",
            capabilities: ["federated_search"],
          },
        ],
        remoteBackend: (() => ({
          listThreads: remoteListThreads,
          searchFederatedThreads: remoteSearchThreads,
        })) as never,
      }),
    });

    const remoteOnly = await handler({
      operation: "search_federation_threads",
      context,
      args: { query: "recorder crash", scope: "remote" },
    });
    const remoteData = (
      remoteOnly as { ok: true; data: SearchFederationThreadsResult }
    ).data;
    expect(localListThreads).not.toHaveBeenCalled();
    expect(remoteData.results.map((entry) => entry.threadId)).toEqual([
      "thread-remote",
    ]);
    expect(remoteData.searchedInstances).toEqual([
      { instanceId: "pwr_studio", instanceLabel: "Studio Mac", resultCount: 1 },
    ]);

    const localOnly = await handler({
      operation: "search_federation_threads",
      context,
      args: { query: "recorder crash", scope: "local" },
    });
    const localData = (
      localOnly as { ok: true; data: SearchFederationThreadsResult }
    ).data;
    expect(remoteSearchThreads).toHaveBeenCalledTimes(1);
    expect(remoteListThreads).not.toHaveBeenCalled();
    expect(localData.results.map((entry) => entry.threadId)).toEqual([
      "thread-local",
    ]);
    expect(localData.searchedInstances).toEqual([
      { instanceId: "pwr_local", instanceLabel: "Local Mac", resultCount: 1 },
    ]);
  });

  it("scopes search_federation_threads to one peer and skips local", async () => {
    const localListThreads = vi.fn();
    const handler = createFederationAgentToolsHandler({
      // Never let unit tests mint a machine-id in the real PwrAgent root.
      collectHostInfo: async () => localHostInfo,
      runtime: buildRuntime({
        health: async () =>
          buildHealth({
            peers: [
              {
                id: "pwr_studio",
                label: "Studio Mac",
                role: "client",
                status: "connected",
                capabilities: ["federated_search"],
              },
            ],
          }),
        localBackend: (() => ({ listThreads: localListThreads })) as never,
        connectedPeerTargets: () => [
          {
            target: { scope: "remote", instanceId: "pwr_studio" },
            label: "Studio Mac",
            capabilities: ["federated_search"],
          },
        ],
        remoteBackend: (() => ({
          listThreads: vi.fn(),
          searchFederatedThreads: async () => ({
            threads: [],
            totalCount: 0,
            truncated: false,
          }),
        })) as never,
      }),
    });

    const response = await handler({
      operation: "search_federation_threads",
      context,
      args: { query: "recorder crash", instanceId: "pwr_studio" },
    });

    expect(localListThreads).not.toHaveBeenCalled();
    const data = (response as { ok: true; data: SearchFederationThreadsResult })
      .data;
    expect(data.searchedInstances).toEqual([
      { instanceId: "pwr_studio", instanceLabel: "Studio Mac", resultCount: 0 },
    ]);
  });
});

it("returns one bounded project page and requires an explicit continuation", async () => {
  const readPopulation = vi.fn(async () => buildSnapshot({ directories: Array.from({ length: 1000 }, (_, i) => ({
    key: `directory:${i}`, kind: "directory", label: `Project ${i}`, threadKeys: [], needsAttentionCount: 0,
  })) }));
  const handler = createFederationAgentToolsHandler({ collectHostInfo: async () => localHostInfo,
    runtime: buildRuntime({ health: async () => buildHealth(), localBackend: (() => ({ readPopulation })) as never }) });
  const first = await handler({ operation: "list_instance_projects", context, args: { instanceId: "pwr_local", limit: 10 } });
  expect(first.ok).toBe(true);
  const page = (first as { ok: true; data: ListInstanceProjectsResult }).data;
  expect(page.projects).toHaveLength(10);
  expect(page.complete).toBe(false);
  expect(page.nextCursor).toBe("10");
  expect(readPopulation).toHaveBeenCalledTimes(1);
  const next = await handler({ operation: "list_instance_projects", context,
    args: { instanceId: "pwr_local", limit: 10, cursor: page.nextCursor } });
  expect((next as { ok: true; data: ListInstanceProjectsResult }).data.projects[0]?.key).toBe("directory:10");
  expect(readPopulation).toHaveBeenCalledTimes(2);
});

it("uses a keyed owner navigation query without mistaking a checkout alias for the exact Director destination", async () => {
  const projectKey = "directory:/repo/last";
  const readPopulation = vi.fn(async () => buildSnapshot({
    directories: [
      { key: "directory:/repo/parent", kind: "directory", label: "Repo", path: "/repo/parent",
        checkoutPaths: ["/repo/last"], threadKeys: [], needsAttentionCount: 0 },
      ...Array.from({ length: 200 }, (_, index) => ({
        key: `directory:/repo/${index}`, kind: "directory" as const, label: "Repo", threadKeys: [], needsAttentionCount: 0,
      })),
      { key: projectKey, kind: "directory", label: "Repo", path: "/repo/last", threadKeys: [], needsAttentionCount: 0 },
    ],
  }));
  const listBackends = vi.fn(async () => ({ fetchedAt: 1, backends: [] }));
  const runtime = buildRuntime({
    health: async () => buildHealth(),
    localBackend: (() => ({ readPopulation, listBackends })) as never,
  })();
  const backend = runtime.localBackend();
  vi.spyOn(runtime, "localBackend").mockReturnValue(backend);
  const query = vi.spyOn(backend, "getNavigationQueryPage");
  const handler = createFederationAgentToolsHandler({
    collectHostInfo: async () => localHostInfo,
    runtime: () => runtime,
  });
  await expect(handler({ operation: "list_instance_projects", context, args: { instanceId: "pwr_local", projectKey } }))
    .resolves.toMatchObject({ ok: true, data: { projects: [{ key: projectKey, path: "/repo/last" }], complete: true } });
  expect(query).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    query: { kind: "directory-index", keys: [projectKey] }, pageSize: NAVIGATION_QUERY_MAX_PAGE_ROWS,
  }));
  expect(listBackends).toHaveBeenCalledOnce();
});

it.each([1, NAVIGATION_QUERY_MAX_PAGE_ROWS])("honors a valid project page limit of %s without hiding continuation", async (limit) => {
  const readPopulation = vi.fn(async () => buildSnapshot({ directories: Array.from({ length: 101 }, (_, index) => ({
    key: `directory:${index}`, kind: "directory", label: `Project ${index}`, threadKeys: [], needsAttentionCount: 0,
  })) }));
  const handler = createFederationAgentToolsHandler({ collectHostInfo: async () => localHostInfo,
    runtime: buildRuntime({ health: async () => buildHealth(), localBackend: (() => ({ readPopulation })) as never }) });
  const response = await handler({ operation: "list_instance_projects", context, args: { instanceId: "pwr_local", limit } });
  expect(response.ok).toBe(true);
  const page = (response as { ok: true; data: ListInstanceProjectsResult }).data;
  expect(page.projects).toHaveLength(limit);
  expect(page.complete).toBe(false);
  expect(page.nextCursor).toBe(String(limit));
});


describe("push_instance_file", () => {
  it("routes the local source path and returns the receiver's saved path", async () => {
    const pushFile = vi.fn(async () => ({ path: "/remote/Downloads/report.txt", sizeBytes: 3, sha256: "abc" }));
    const handler = createFederationAgentToolsHandler({ runtime: buildRuntime({ pushFile }) });
    const result = await handler({ operation: "push_instance_file", context, args: { instanceId: "pwr_remote", sourcePath: "/local/report.txt", name: "report.txt" } });
    expect(pushFile).toHaveBeenCalledWith({ scope: "remote", instanceId: "pwr_remote" }, "/local/report.txt", "report.txt");
    expect(result).toEqual({ ok: true, data: { instanceId: "pwr_remote", path: "/remote/Downloads/report.txt", sizeBytes: 3, sha256: "abc" } });
  });
});

// "What needs my attention?" has to mean what each machine's own sidebar
// shows, so the tool reads every owner's Attention lens rather than guessing
// from timestamps, and a peer that cannot answer is reported, not fatal.
describe("list_attention_threads", () => {
  const navThread = (id: string, patch: Partial<NavigationThreadSummary> = {}): NavigationThreadSummary => ({
    id, source: "codex", title: `Sample ${id}`, titleSource: "derived", createdAt: 1, updatedAt: 1,
    linkedDirectories: [], inbox: { inInbox: false }, ...patch,
  });
  const peer = (id: string, label: string) => ({
    target: { scope: "remote" as const, instanceId: id }, label, capabilities: ["thread_navigation" as const],
  });

  it("returns each instance's Attention queue with why each thread is there", async () => {
    const local = buildSnapshot({ threads: [
      navThread("sample-running", { threadStatus: "active" }),
      navThread("sample-read-idle"),
    ] });
    const studio = buildSnapshot({ threads: [navThread("sample-unread", { inbox: { inInbox: true } })] });
    const handler = createFederationAgentToolsHandler({
      collectHostInfo: async () => localHostInfo,
      runtime: buildRuntime({
        health: async () => buildHealth(),
        localBackend: (() => ({ readPopulation: async () => local })) as never,
        remoteBackend: (() => ({ readPopulation: async () => studio })) as never,
        connectedPeerTargets: () => [peer("pwr_studio", "Studio Mac"), { ...peer("pwr_old", "Old Mac"), capabilities: [] }],
      }),
    });

    const response = await handler({ operation: "list_attention_threads", context, args: {} });

    expect(response.ok).toBe(true);
    const data = (response as { ok: true; data: ListAttentionThreadsResult }).data;
    expect(data.threads.map((row) => [row.instanceLabel, row.threadId, row.running, row.unread])).toEqual([
      ["Local Mac", "sample-running", true, false],
      ["Studio Mac", "sample-unread", false, true],
    ]);
    expect(data.threads[1]).toMatchObject({ instanceId: "pwr_studio", isLocal: false });
    expect(data.threads[1]!.threadLink).toContain("pwr_studio");
    expect(data.threads[0]!.threadLink).not.toContain("pwr_local");
    expect(data.instances.map((instance) => instance.instanceId)).toEqual(["pwr_local", "pwr_studio"]);
    expect(data.failures).toEqual([]);
  });

  it("reports a peer that fails without losing the others", async () => {
    const handler = createFederationAgentToolsHandler({
      collectHostInfo: async () => localHostInfo,
      runtime: buildRuntime({
        health: async () => buildHealth(),
        localBackend: (() => ({ readPopulation: async () => buildSnapshot({
          threads: [navThread("sample-running", { threadStatus: "active" })],
        }) })) as never,
        remoteBackend: (() => ({ readPopulation: async () => { throw new Error("Peer timed out."); } })) as never,
        connectedPeerTargets: () => [peer("pwr_studio", "Studio Mac")],
      }),
    });

    const data = ((await handler({ operation: "list_attention_threads", context, args: {} })) as {
      ok: true; data: ListAttentionThreadsResult;
    }).data;

    expect(data.threads.map((row) => row.threadId)).toEqual(["sample-running"]);
    expect(data.failures).toEqual([{ instanceId: "pwr_studio", instanceLabel: "Studio Mac", message: "Peer timed out." }]);
  });

  it("reads one instance when asked and refuses an unknown one", async () => {
    const handler = createFederationAgentToolsHandler({
      collectHostInfo: async () => localHostInfo,
      runtime: buildRuntime({
        health: async () => buildHealth({ peers: [
          { id: "pwr_studio", label: "Studio Mac", role: "client", status: "connected", capabilities: ["thread_navigation"] },
        ] }),
        localBackend: (() => ({ readPopulation: async () => { throw new Error("Local must not be read."); } })) as never,
        remoteBackend: (() => ({ readPopulation: async () => buildSnapshot({
          threads: Array.from({ length: 4 }, (_, index) => navThread(`sample-${index}`, { threadStatus: "active" })),
        }) })) as never,
        connectedPeerTargets: () => [],
      }),
    });

    const one = (await handler({ operation: "list_attention_threads", context, args: { instanceId: "pwr_studio", limit: 3 } })) as {
      ok: true; data: ListAttentionThreadsResult;
    };
    expect(one.data.threads).toHaveLength(3);
    expect(one.data.truncated).toBe(true);
    expect(one.data.failures).toEqual([]);
    expect(await handler({ operation: "list_attention_threads", context, args: { instanceId: "pwr_missing" } }))
      .toMatchObject({ ok: false, error: { code: "not_found" } });
  });
});

describe("create_instance_thread environments", () => {
  const projectLaunchpad = {
    backend: "codex",
    executionMode: "default",
    workMode: "worktree",
    directoryKey: "dir:/repo",
    directoryKind: "directory",
    directoryLabel: "Repo",
    prompt: "",
    codexEnvironmentId: "project",
    codexEnvironmentExecutionTarget: "local",
    codexEnvironmentActionId: "dev",
    createdAt: 1,
    updatedAt: 2,
  } as const;

  function environmentSnapshot(params: {
    launchpad?: boolean;
    path?: string;
    threads?: NavigationSnapshot["threads"];
  } = {}) {
    return buildSnapshot({
      threads: params.threads ?? [],
      directories: [{
        key: "dir:/repo",
        kind: "directory",
        label: "Repo",
        path: params.path ?? "/repo",
        threadKeys: [],
        needsAttentionCount: 0,
        ...(params.launchpad === false ? {} : { launchpad: projectLaunchpad }),
      }] as NavigationSnapshot["directories"],
    });
  }

  function remoteHandler(
    snapshot: NavigationSnapshot,
    materializeDirectoryLaunchpad: (
      request: MaterializeDirectoryLaunchpadRequest,
    ) => Promise<unknown>,
  ) {
    return createFederationAgentToolsHandler({
      collectHostInfo: async () => localHostInfo,
      runtime: buildRuntime({
        health: async () => buildHealth({ peers: [{
          id: "pwr_studio",
          label: "Studio Mac",
          role: "client",
          status: "connected",
          capabilities: ["thread_navigation"],
        }] }),
        remoteBackend: (() => ({
          readPopulation: async () => snapshot,
          materializeDirectoryLaunchpad,
        })) as never,
      }),
    });
  }

  const created = (request: MaterializeDirectoryLaunchpadRequest) => ({
    backend: request.launchpad!.backend,
    threadId: "child",
    executionMode: request.launchpad!.executionMode,
    workMode: request.launchpad!.workMode!,
  });

  it("asks the owning peer to resolve and set up a named environment", async () => {
    const materializeDirectoryLaunchpad = vi.fn(async (request: MaterializeDirectoryLaunchpadRequest) => ({
      ...created(request),
      codexEnvironmentRuntime: {
        environmentId: "docs",
        environmentName: "Docs Site",
        executionTarget: "local" as const,
        cwd: "/worktrees/abc/repo",
        setupStatus: "completed" as const,
        setupExitCode: 0,
        setupDurationMs: 1200,
      },
    }));
    const handler = remoteHandler(environmentSnapshot(), materializeDirectoryLaunchpad);

    const response = await handler({
      operation: "create_instance_thread",
      context,
      args: { instanceId: "pwr_studio", projectKey: "dir:/repo", environment: "Docs Site" },
    });

    const request = materializeDirectoryLaunchpad.mock.calls[0][0];
    expect(request.codexEnvironmentSelector).toBe("Docs Site");
    // An older owner reads only the draft, and matches it as an id.
    expect(request.launchpad).toMatchObject({
      codexEnvironmentId: "Docs Site",
      codexEnvironmentExecutionTarget: "local",
    });
    // The preset's auto-started action belongs to the preset's environment.
    expect(request.launchpad!.codexEnvironmentActionId).toBeUndefined();
    expect((response as { ok: true; data: CreateInstanceThreadResult }).data.environment).toEqual({
      source: "requested",
      requested: "Docs Site",
      environmentId: "docs",
      environmentName: "Docs Site",
      setup: "completed",
      setupExitCode: 0,
      setupDurationMs: 1200,
      message: "Started with environment Docs Site (docs). Setup completed in the child's workspace.",
    });
  });

  it("reports a named environment an older owner did not apply", async () => {
    const materializeDirectoryLaunchpad = vi.fn(async (request: MaterializeDirectoryLaunchpadRequest) => created(request));
    const handler = remoteHandler(environmentSnapshot(), materializeDirectoryLaunchpad);

    const response = await handler({
      operation: "create_instance_thread",
      context,
      args: { instanceId: "pwr_studio", projectKey: "dir:/repo", environment: "Docs Site" },
    });

    expect(response).toMatchObject({ ok: true, data: { threadId: "child" } });
    expect((response as { ok: true; data: CreateInstanceThreadResult }).data.environment).toEqual({
      source: "requested",
      requested: "Docs Site",
      setup: "not_applied",
      message:
        'The thread started without environment "Docs Site". The owning instance may run an older PwrAgent that matches environments only by id.',
    });
  });

  it("starts without the project's environment when environment is none", async () => {
    const materializeDirectoryLaunchpad = vi.fn(async (request: MaterializeDirectoryLaunchpadRequest) => created(request));
    const handler = remoteHandler(environmentSnapshot(), materializeDirectoryLaunchpad);

    const response = await handler({
      operation: "create_instance_thread",
      context,
      args: { instanceId: "pwr_studio", projectKey: "dir:/repo", environment: "none" },
    });

    const request = materializeDirectoryLaunchpad.mock.calls[0][0];
    expect(request.codexEnvironmentSelector).toBeUndefined();
    expect(request.launchpad!.codexEnvironmentId).toBeUndefined();
    expect(request.launchpad!.codexEnvironmentActionId).toBeUndefined();
    expect((response as { ok: true; data: CreateInstanceThreadResult }).data.environment).toEqual({
      source: "none",
      requested: "none",
      message: "Started with no environment.",
    });
  });

  it("reports the project's environment preset when no environment is named", async () => {
    const materializeDirectoryLaunchpad = vi.fn(async (request: MaterializeDirectoryLaunchpadRequest) => ({
      ...created(request),
      codexEnvironmentRuntime: {
        environmentId: "project",
        environmentName: "Project",
        executionTarget: "local" as const,
        setupStatus: "failed" as const,
        setupExitCode: 2,
        setupOutput: "x".repeat(3000) + "tail",
      },
      codexEnvironmentStartupFailure: {
        message: "Codex environment command exited with 2",
        phase: "setup" as const,
        worktreeCleanupAvailable: true,
      },
    }));
    const handler = remoteHandler(environmentSnapshot(), materializeDirectoryLaunchpad);

    const response = await handler({
      operation: "create_instance_thread",
      context,
      args: { instanceId: "pwr_studio", projectKey: "dir:/repo" },
    });

    expect(materializeDirectoryLaunchpad.mock.calls[0][0].launchpad).toMatchObject({
      codexEnvironmentId: "project",
      codexEnvironmentActionId: "dev",
    });
    const environment = (response as { ok: true; data: CreateInstanceThreadResult }).data.environment!;
    expect(environment).toMatchObject({
      source: "project",
      environmentId: "project",
      setup: "failed",
      setupExitCode: 2,
      message:
        "Environment Project (project) setup failed (exit 2): Codex environment command exited with 2. The thread was created; see setupOutputTail.",
    });
    expect(environment.setupOutputTail).toHaveLength(2000);
    expect(environment.setupOutputTail!.endsWith("tail")).toBe(true);
  });

  async function projectWithEnvironments(ids: string[]) {
    const root = await mkdtemp(path.join(os.tmpdir(), "pwragent-create-thread-env-"));
    await mkdir(path.join(root, ".codex", "environments"), { recursive: true });
    for (const id of ids) {
      await writeFile(path.join(root, ".codex", "environments", `${id}.toml`), `version = 1\nname = "${id}"\n`, "utf8");
    }
    return root;
  }

  it.each([
    { defined: true, expected: { codexEnvironmentId: "pwragent", codexEnvironmentActionId: undefined } },
    // Config only the caller's worktree has: keep the preset rather than drop to nothing.
    { defined: false, expected: { codexEnvironmentId: "project", codexEnvironmentActionId: "dev" } },
  ])("inherits the calling thread's environment in its own local project (defined=$defined)", async ({ defined, expected }) => {
    const projectPath = await projectWithEnvironments(defined ? ["project", "pwragent"] : ["project"]);
    const materializeDirectoryLaunchpad = vi.fn(async (request: MaterializeDirectoryLaunchpadRequest) => created(request));
    const snapshot = environmentSnapshot({
      path: projectPath,
      threads: [{
        id: "thread-1",
        source: "codex",
        title: "Parent",
        titleSource: "derived",
        inbox: { inInbox: false },
        linkedDirectories: [{ id: projectPath, kind: "worktree", label: "Repo", path: projectPath, worktreePath: "/worktrees/parent/repo" }],
        codexEnvironmentRuntime: {
          environmentId: "pwragent",
          environmentName: "PwrAgent",
          executionTarget: "local",
          setupStatus: "completed",
        },
        updatedAt: 1,
      }] as NavigationSnapshot["threads"],
    });
    const handler = createFederationAgentToolsHandler({
      collectHostInfo: async () => localHostInfo,
      runtime: buildRuntime({
        health: async () => buildHealth(),
        localBackend: (() => ({
          readPopulation: async () => snapshot,
          materializeDirectoryLaunchpad,
        })) as never,
      }),
    });
    try {
      const response = await handler({
        operation: "create_instance_thread",
        context,
        args: { instanceId: "pwr_local", projectKey: "dir:/repo" },
      });

      expect(response).toMatchObject({ ok: true });
      const launchpad = materializeDirectoryLaunchpad.mock.calls[0][0].launchpad!;
      expect({
        codexEnvironmentId: launchpad.codexEnvironmentId,
        codexEnvironmentActionId: launchpad.codexEnvironmentActionId,
      }).toEqual(expected);
    } finally {
      await rm(projectPath, { recursive: true, force: true });
    }
  });

  it("keeps the preset's action when the agent names the preset's environment", async () => {
    const materializeDirectoryLaunchpad = vi.fn(async (request: MaterializeDirectoryLaunchpadRequest) => created(request));
    const handler = remoteHandler(environmentSnapshot(), materializeDirectoryLaunchpad);

    await handler({
      operation: "create_instance_thread",
      context,
      args: { instanceId: "pwr_studio", projectKey: "dir:/repo", environment: "project" },
    });

    const request = materializeDirectoryLaunchpad.mock.calls[0][0];
    expect(request.codexEnvironmentSelector).toBe("project");
    expect(request.launchpad).toMatchObject({
      codexEnvironmentId: "project",
      codexEnvironmentActionId: "dev",
    });
  });

  it("keeps the project's preset for a local thread in another project", async () => {
    const materializeDirectoryLaunchpad = vi.fn(async (request: MaterializeDirectoryLaunchpadRequest) => created(request));
    const snapshot = environmentSnapshot({
      threads: [{
        id: "thread-1",
        source: "codex",
        title: "Parent",
        titleSource: "derived",
        inbox: { inInbox: false },
        linkedDirectories: [{ id: "/other", kind: "local", label: "Other", path: "/other" }],
        codexEnvironmentRuntime: {
          environmentId: "pwragent",
          environmentName: "PwrAgent",
          executionTarget: "local",
        },
        updatedAt: 1,
      }] as NavigationSnapshot["threads"],
    });
    const handler = createFederationAgentToolsHandler({
      collectHostInfo: async () => localHostInfo,
      runtime: buildRuntime({
        health: async () => buildHealth(),
        localBackend: (() => ({
          readPopulation: async () => snapshot,
          materializeDirectoryLaunchpad,
        })) as never,
      }),
    });

    const response = await handler({
      operation: "create_instance_thread",
      context,
      args: { instanceId: "pwr_local", projectKey: "dir:/repo" },
    });

    expect(response).toMatchObject({ ok: true });

    expect(materializeDirectoryLaunchpad.mock.calls[0][0].launchpad).toMatchObject({
      codexEnvironmentId: "project",
      codexEnvironmentActionId: "dev",
    });
  });
});

describe("create_instance_thread access ceiling", () => {
  const projectLaunchpad = {
    backend: "codex",
    executionMode: "full-access",
    workMode: "worktree",
    directoryKey: "dir:/repo",
    directoryKind: "directory",
    directoryLabel: "Repo",
    prompt: "",
    createdAt: 1,
    updatedAt: 2,
  } as const;

  function buildCase(
    resolveCallerExecutionMode?: () => "default" | "auto" | "full-access",
    extra: { operatorApproved?: boolean } = {},
    preset: ThreadExecutionMode = "full-access",
  ) {
    const materializeDirectoryLaunchpad = vi.fn(
      async (request: MaterializeDirectoryLaunchpadRequest) => ({
        backend: "codex" as const,
        threadId: "remote-child",
        executionMode: request.launchpad!.executionMode,
        workMode: request.launchpad!.workMode!,
      }),
    );
    const resolver = resolveCallerExecutionMode
      ? vi.fn(resolveCallerExecutionMode)
      : undefined;
    const backend = (() => ({
      listBackends: async () => ({ backends: [{ kind: "codex", available: true, launchpadOptions: {
        models: [{ id: "gpt-6.3-astra", supportsReasoning: true, reasoningEfforts: ["high"] }],
      } }] }),
      readPopulation: async () => buildSnapshot({
        directories: [{
          key: "dir:/repo",
          kind: "directory",
          label: "Repo",
          path: "/repo",
          threadKeys: [],
          needsAttentionCount: 0,
          launchpad: { ...projectLaunchpad, executionMode: preset, providerSettings: { codex: { executionMode: preset } } },
        }] as NavigationSnapshot["directories"],
      }),
      materializeDirectoryLaunchpad,
    })) as never;
    const handler = createFederationAgentToolsHandler({
      collectHostInfo: async () => localHostInfo,
      ...(resolver ? { resolveCallerExecutionMode: resolver } : {}),
      ...extra,
      runtime: buildRuntime({
        health: async () => buildHealth({ peers: [{
          id: "pwr_studio",
          label: "Studio Mac",
          role: "client",
          status: "connected",
          capabilities: ["thread_navigation"],
        }] }),
        localBackend: backend,
        remoteBackend: backend,
      }),
    });
    const create = async (executionMode?: "default" | "auto" | "full-access") =>
      await handler({
        operation: "create_instance_thread",
        context,
        args: {
          instanceId: "pwr_studio",
          projectKey: "dir:/repo",
          ...(executionMode ? { executionMode } : {}),
        },
      });
    return { create, handler, materializeDirectoryLaunchpad, resolver };
  }

  function phoneLaunch(instanceId: string, preset: ThreadExecutionMode, access = 15, shared = true) {
    const { handler, materializeDirectoryLaunchpad } = buildCase(() => "default", {}, preset);
    const router = buildPwrAgentFederationToolRouter(handler);
    const phone = new PhoneVoiceCall({
      local: () => "pwr_local",
      computers: () => [{ label: "Gateway" }, { owner: "pwr_studio", label: "M4 Mini" }],
      access: () => access,
      shares: async () => shared,
      inbox: async () => { throw new Error("Unexpected inbox call"); },
      todo: async () => { throw new Error("Unexpected card"); },
    }, { emit: () => {}, speak: async () => {}, acts: true, approvals: false, device: "phone" });
    const tool = "create_instance_thread";
    const args = { instanceId, projectKey: "dir:/repo", input: "Review the importer", backend: "codex",
      model: "gpt-6.3-astra", reasoningEffort: "high", workMode: "worktree", requiredWorkMode: "worktree" };
    const forward = vi.fn(async (passed: unknown) => router.handleDynamicToolCall({
      backend: context.backend, call: { ...context, namespace: "pwragent", tool, arguments: JSON.parse(JSON.stringify(passed)) },
    }));
    const run = async (executionMode?: unknown) => {
      try {
        return await phone.director().call({ own: false, tool, arguments: JSON.stringify({
          ...args, executionMode, sandbox: "danger-full-access", approvalPolicy: "never",
        }) }, forward);
      } finally {
        phone.end();
      }
    };
    return { run, args, forward, materializeDirectoryLaunchpad };
  }

  describe.each(["pwr_local", "pwr_studio"])("phone launch on %s", instanceId => {
    it.each(THREAD_EXECUTION_MODES_BY_ACCESS.flatMap(preset => [{ preset, mode: "default" }, { preset, mode: undefined }]))(
      "starts an Astra high worktree at Default Access with $mode over $preset", async ({ preset, mode }) => {
        const { run, args, forward, materializeDirectoryLaunchpad } = phoneLaunch(instanceId, preset);
        const result = await run(mode);
        expect(result, JSON.stringify(result)).toMatchObject({ success: true });
        expect(forward).toHaveBeenCalledExactlyOnceWith({ ...args, executionMode: "default" });
        expect(materializeDirectoryLaunchpad).toHaveBeenCalledOnce();
        expect(materializeDirectoryLaunchpad.mock.calls[0][0].launchpad).toMatchObject({
          backend: "codex", model: args.model, reasoningEffort: "high", workMode: "worktree",
          executionMode: "default", providerSettings: { codex: { executionMode: "default" } },
        });
      },
    );

    it.each(["auto", "full-access", null, "", "unknown"])("refuses %j without retrying at a different mode", async mode => {
      const { run, forward, materializeDirectoryLaunchpad } = phoneLaunch(instanceId, "full-access");
      expect(await run(mode)).toMatchObject({ success: false });
      expect(forward).not.toHaveBeenCalled();
      expect(materializeDirectoryLaunchpad).not.toHaveBeenCalled();
    });
  });

  it.each([[7, true], [15, false]] as const)("requires management access (%i) and sharing (%s)", async (access, shared) => {
    const { run, forward } = phoneLaunch("pwr_studio", "full-access", access, shared);
    expect(await run("default")).toMatchObject({ success: false });
    expect(forward).not.toHaveBeenCalled();
  });

  it.each([
    { key: "mode", selected: undefined, named: true, saved: false, allowed: false },
    { key: "mode", selected: undefined, named: false, saved: false, allowed: false },
    { key: "mode", selected: "default", named: true, saved: false, allowed: true },
    { key: "mode", selected: "default", named: true, saved: true, allowed: true },
    { key: "permission_mode", selected: "default", named: true, saved: false, allowed: false },
    { key: "permission_mode", selected: undefined, named: true, saved: false, allowed: false },
    { key: "custom", selected: undefined, named: false, saved: false, allowed: false },
    { key: "model", selected: undefined, named: false, saved: false, allowed: true },
    { key: "thought_level", selected: undefined, named: false, saved: false, allowed: true },
  ])("checks the owner's $key default before setup (selected $selected, named model $named, saved $saved)", async ({ key, selected, named, saved, allowed }) => {
    const backend = "acp:kimi";
    const listBackends = vi.fn(async () => ({ backends: [{ kind: backend, available: true,
      launchpadOptions: { models: [{ id: "sample" }] },
      acp: { runtime: { status: "discovered", configOptions: [{ id: key,
        category: key === "custom" || (key === "permission_mode" && !selected) ? undefined
          : key === "permission_mode" ? "mode" : key, currentValue: "yolo",
        values: [{ value: "default" }, { value: "yolo" }] }] } },
    }] }));
    const materializeDirectoryLaunchpad = vi.fn(async () => ({
      backend, threadId: "child", workMode: "worktree", executionMode: "default",
    }));
    const handler = createFederationAgentToolsHandler({
      collectHostInfo: async () => localHostInfo,
      runtime: buildRuntime({
        health: async () => buildHealth({ peers: [{ id: "pwr_studio", label: "Studio Mac", role: "client",
          status: "connected", capabilities: ["thread_navigation"] }] }),
        remoteBackend: (() => ({
          readPopulation: async () => buildSnapshot({ directories: [{
            key: "dir:/repo", kind: "directory", label: "Repo", path: "/repo", threadKeys: [], needsAttentionCount: 0,
            launchpad: { ...projectLaunchpad, backend, executionMode: "default", acpRuntime: selected ? {
              currentModeId: selected, configValues: saved ? { [key]: "yolo" } : undefined,
            } : undefined },
          }] }),
          listBackends,
          materializeDirectoryLaunchpad,
        })) as never,
      }),
    });
    const result = await handler({ operation: "create_instance_thread", context, args: {
      instanceId: "pwr_studio", projectKey: "dir:/repo", ...(named ? { model: "sample" } : {}),
    } });
    expect(result).toMatchObject(allowed ? { ok: true } : { ok: false, error: { code: "forbidden" } });
    expect(materializeDirectoryLaunchpad).toHaveBeenCalledTimes(allowed ? 1 : 0);
    expect(listBackends).toHaveBeenCalledOnce();
  });

  it.each([
    { backend: "acp:kimi", key: "custom", mode: "yolo", menu: true, allowed: false },
    { backend: "acp:kimi", key: "custom", mode: "yolo", menu: false, allowed: false },
    { backend: "acp:kimi", key: "custom", mode: "yolo", menu: "unrelated", allowed: false },
    { backend: "acp:kimi", key: "custom", mode: "yolo", menu: "model", allowed: true },
    { backend: "acp:grok", key: "permission_mode", mode: "yolo", menu: "partial", allowed: false },
    { backend: "acp:kimi", key: "custom", mode: "default", menu: true, allowed: true },
    { backend: "acp:gemini", key: "approval-mode", mode: "yolo", menu: false, allowed: true },
  ] as const)("checks $backend native $mode preset (menu $menu) before starting at Default Access", async ({ backend, key, mode, menu, allowed }) => {
    const materializeDirectoryLaunchpad = vi.fn(async () => ({
      backend, threadId: "child", workMode: "worktree", executionMode: "default",
    }));
    const handler = createFederationAgentToolsHandler({
      collectHostInfo: async () => localHostInfo,
      runtime: buildRuntime({
        health: async () => buildHealth(),
        localBackend: (() => ({
          readPopulation: async () => buildSnapshot({ directories: [{
            key: "dir:/repo", kind: "directory", label: "Repo", path: "/repo", threadKeys: [], needsAttentionCount: 0,
            launchpad: { ...projectLaunchpad, backend, acpRuntime: { configValues: { [key]: mode }, updatedAt: 1 } },
          }] }),
          listBackends: async () => ({ backends: menu ? [{ kind: backend, acp: { runtime: {
            status: "discovered",
            configOptions: menu === "partial" ? undefined : [{
              id: menu === "unrelated" ? "another" : key, category: menu === "model" ? "model" : "mode",
              values: [{ value: "yolo", label: "Yolo" }],
            }],
          } } }] : [] }),
          materializeDirectoryLaunchpad,
        })) as never,
      }),
    });
    expect(await handler({ operation: "create_instance_thread", context,
      args: { instanceId: "pwr_local", projectKey: "dir:/repo", executionMode: "default" } })).toMatchObject(
      allowed ? { ok: true } : { ok: false, error: { code: "forbidden" } },
    );
    expect(materializeDirectoryLaunchpad).toHaveBeenCalledTimes(allowed ? 1 : 0);
  });

  it.each(["auto", "full-access"] as const)(
    "refuses a Default Access caller asking a peer for %s before the peer is called",
    async (executionMode) => {
      const { create, materializeDirectoryLaunchpad, resolver } = buildCase(() => "default");

      const response = await create(executionMode);

      expect(response).toMatchObject({
        ok: false,
        error: {
          code: "forbidden",
          message: expect.stringContaining("An agent cannot raise access"),
        },
      });
      expect(resolver).toHaveBeenCalledWith(context);
      expect(materializeDirectoryLaunchpad).not.toHaveBeenCalled();
    },
  );

  it.each([
    { caller: "default", requested: "default" },
    { caller: "auto", requested: "auto" },
    { caller: "auto", requested: "default" },
    { caller: "full-access", requested: "auto" },
    { caller: "full-access", requested: "full-access" },
  ] as const)(
    "allows a $caller caller to ask for $requested",
    async ({ caller, requested }) => {
      const { create, materializeDirectoryLaunchpad } = buildCase(() => caller);

      const response = await create(requested);

      expect(response).toMatchObject({ ok: true, data: { executionMode: requested } });
      expect(materializeDirectoryLaunchpad.mock.calls[0][0].launchpad).toMatchObject({
        executionMode: requested,
      });
    },
  );

  it("inherits the project's mode only when the caller has that access", async () => {
    for (const caller of THREAD_EXECUTION_MODES_BY_ACCESS) {
      const { create, materializeDirectoryLaunchpad } = buildCase(() => caller);
      const canInherit = caller === "full-access";
      expect(await create()).toMatchObject(canInherit ? { ok: true, data: { executionMode: "full-access" } }
        : { ok: false, error: { code: "forbidden" } });
      expect(materializeDirectoryLaunchpad).toHaveBeenCalledTimes(canInherit ? 1 : 0);
    }
  });

  // Model: an agent's request is refused exactly when it ranks above the
  // caller's mode; the operator's to-do click is never refused.
  it("matches the rank model for every caller and requested mode", async () => {
    for (const caller of THREAD_EXECUTION_MODES_BY_ACCESS) {
      for (const requested of THREAD_EXECUTION_MODES_BY_ACCESS) {
        const expectRefused =
          threadExecutionModeRank(requested) > threadExecutionModeRank(caller);
        const agent = await buildCase(() => caller).create(requested);
        expect({ caller, requested, ok: agent.ok })
          .toEqual({ caller, requested, ok: !expectRefused });
        const operator = await buildCase(() => caller, { operatorApproved: true })
          .create(requested);
        expect({ caller, requested, ok: operator.ok })
          .toEqual({ caller, requested, ok: true });
      }
    }
  });

  it("lets the operator's to-do dispatch pass any mode without a resolver", async () => {
    const { create, materializeDirectoryLaunchpad } = buildCase(undefined, { operatorApproved: true });

    expect(await create("full-access")).toMatchObject({ ok: true });
    expect(materializeDirectoryLaunchpad.mock.calls[0][0].launchpad).toMatchObject({
      executionMode: "full-access",
    });
  });

  it("allows nothing above Default Access without a caller resolver", async () => {
    const { create, materializeDirectoryLaunchpad } = buildCase();

    expect(await create("auto")).toMatchObject({
      ok: false,
      error: { code: "forbidden" },
    });
    expect(await create("default")).toMatchObject({ ok: true });
    expect(materializeDirectoryLaunchpad).toHaveBeenCalledTimes(1);
  });

  it("pins native Default when a Default caller requests Default on a project saved at native Auto, and refuses implicit inheritance", async () => {
    const backend = "acp:antigravity";
    const listBackends = vi.fn(async () => ({
      backends: [{
        kind: backend,
        label: "Antigravity",
        available: true,
        executionModes: [
          { mode: "default", label: "Default Access", available: true },
          { mode: "full-access", label: "Full Access", available: true },
        ],
        acp: {
          runtime: {
            schemaVersion: 1,
            status: "discovered",
            configOptions: [{
              id: "mode",
              label: "Mode",
              type: "select",
              category: "mode",
              currentValue: "auto",
              values: [{ value: "default" }, { value: "auto" }, { value: "plan" }],
            }],
          },
        },
      }],
    }));
    const materializeDirectoryLaunchpad = vi.fn(
      async (_request: { launchpad?: { executionMode?: string; acpRuntime?: Record<string, unknown> } }) => ({
        backend,
        threadId: "child",
        workMode: "worktree",
        executionMode: "default",
      }),
    );
    const handler = createFederationAgentToolsHandler({
      collectHostInfo: async () => localHostInfo,
      resolveCallerExecutionMode: async () => "default" as const,
      runtime: buildRuntime({
        health: async () => buildHealth({
          peers: [{
            id: "pwr_studio",
            label: "Studio Mac",
            role: "client",
            status: "connected",
            capabilities: ["thread_navigation"],
          }],
        }),
        remoteBackend: (() => ({
          readPopulation: async () => buildSnapshot({
            directories: [{
              key: "dir:/repo",
              kind: "directory",
              label: "Repo",
              path: "/repo",
              threadKeys: [],
              needsAttentionCount: 0,
              launchpad: {
                ...projectLaunchpad,
                backend,
                executionMode: "default",
                acpRuntime: {
                  currentModeId: "auto",
                  configValues: { mode: "auto" },
                },
              },
            }],
          }),
          listBackends,
          materializeDirectoryLaunchpad,
        })) as never,
      }),
    });

    // Omitted executionMode inherits the saved native Auto and is refused for a Default caller.
    expect(await handler({
      operation: "create_instance_thread",
      context,
      args: { instanceId: "pwr_studio", projectKey: "dir:/repo" },
    })).toMatchObject({ ok: false, error: { code: "forbidden" } });
    expect(materializeDirectoryLaunchpad).not.toHaveBeenCalled();

    // Explicit executionMode="default" pins native Default and clears stale currentModeId.
    expect(await handler({
      operation: "create_instance_thread",
      context,
      args: { instanceId: "pwr_studio", projectKey: "dir:/repo", executionMode: "default" },
    })).toMatchObject({ ok: true });
    expect(materializeDirectoryLaunchpad).toHaveBeenCalledOnce();
    expect(materializeDirectoryLaunchpad.mock.calls[0]?.[0]?.launchpad).toMatchObject({
      executionMode: "default",
      acpRuntime: { configValues: { mode: "default" }, currentModeId: undefined },
    });
  });

  it("clears stale mirrored currentModeId when selecting Kimi native Auto while preserving Grok planning mode", async () => {
    const runCase = async (params: {
      backend: "acp:kimi" | "acp:grok";
      optionId: "mode" | "permission_mode";
      savedModeId: string;
    }) => {
      const listBackends = vi.fn(async () => ({
        backends: [{
          kind: params.backend,
          label: params.backend === "acp:kimi" ? "Kimi" : "Grok Build",
          available: true,
          executionModes: [],
          acp: {
            runtime: {
              schemaVersion: 1,
              status: "discovered",
              modes: {
                currentModeId: params.savedModeId,
                availableModes: params.backend === "acp:kimi"
                  ? [{ id: "default", label: "Default" }, { id: "auto", label: "Auto" }, { id: "yolo", label: "Yolo" }]
                  : [{ id: "build", label: "Build" }, { id: "plan", label: "Plan" }],
              },
              configOptions: [{
                id: params.optionId,
                label: "Mode",
                type: "select",
                category: "mode",
                currentValue: "default",
                values: [{ value: "default" }, { value: "auto" }, { value: "yolo" }],
              }],
            },
          },
        }],
      }));
      const materializeDirectoryLaunchpad = vi.fn(
        async (_request: { launchpad?: { executionMode?: string; acpRuntime?: Record<string, unknown> } }) => ({
          backend: params.backend,
          threadId: "child",
          workMode: "worktree",
          executionMode: "default",
        }),
      );
      const handler = createFederationAgentToolsHandler({
        collectHostInfo: async () => localHostInfo,
        resolveCallerExecutionMode: async () => "auto" as const,
        runtime: buildRuntime({
          health: async () => buildHealth({
            peers: [{
              id: "pwr_studio",
              label: "Studio Mac",
              role: "client",
              status: "connected",
              capabilities: ["thread_navigation"],
            }],
          }),
          remoteBackend: (() => ({
            readPopulation: async () => buildSnapshot({
              directories: [{
                key: "dir:/repo",
                kind: "directory",
                label: "Repo",
                path: "/repo",
                threadKeys: [],
                needsAttentionCount: 0,
                launchpad: {
                  ...projectLaunchpad,
                  backend: params.backend,
                  executionMode: "default",
                  acpRuntime: {
                    currentModeId: params.savedModeId,
                    configValues: { [params.optionId]: "default" },
                  },
                },
              }],
            }),
            listBackends,
            materializeDirectoryLaunchpad,
          })) as never,
        }),
      });
      const response = await handler({
        operation: "create_instance_thread",
        context,
        args: { instanceId: "pwr_studio", projectKey: "dir:/repo", executionMode: "auto" },
      });
      return { response, launchpad: materializeDirectoryLaunchpad.mock.calls[0]?.[0]?.launchpad };
    };

    const kimi = await runCase({ backend: "acp:kimi", optionId: "mode", savedModeId: "default" });
    expect(kimi.response).toMatchObject({ ok: true });
    expect(kimi.launchpad?.acpRuntime).toMatchObject({
      configValues: { mode: "auto" },
      currentModeId: undefined,
    });

    const grok = await runCase({ backend: "acp:grok", optionId: "permission_mode", savedModeId: "plan" });
    expect(grok.response).toMatchObject({ ok: true });
    expect(grok.launchpad?.acpRuntime).toMatchObject({
      configValues: { permission_mode: "auto" },
      currentModeId: "plan",
    });
  });

  it("refuses restricted ACP create_instance_thread when listBackends fails or omits capabilities over saved permission_mode Auto", async () => {
    // 1. Failing listBackends on a restricted ACP launch refuses before materialization.
    const failingMaterialize = vi.fn();
    const failingHandler = createFederationAgentToolsHandler({
      collectHostInfo: async () => localHostInfo,
      resolveCallerExecutionMode: async () => "default" as const,
      runtime: buildRuntime({
        health: async () => buildHealth({
          peers: [{
            id: "pwr_studio",
            label: "Studio Mac",
            role: "client",
            status: "connected",
            capabilities: ["thread_navigation"],
          }],
        }),
        remoteBackend: (() => ({
          readPopulation: async () => buildSnapshot({
            directories: [{
              key: "dir:/repo",
              kind: "directory",
              label: "Repo",
              path: "/repo",
              threadKeys: [],
              needsAttentionCount: 0,
              launchpad: { ...projectLaunchpad, backend: "acp:antigravity", executionMode: "default" },
            }],
          }),
          listBackends: async () => { throw new Error("catalog unavailable"); },
          materializeDirectoryLaunchpad: failingMaterialize,
        })) as never,
      }),
    });
    expect(await failingHandler({
      operation: "create_instance_thread",
      context,
      args: { instanceId: "pwr_studio", projectKey: "dir:/repo", executionMode: "default" },
    })).toMatchObject({ ok: false, error: { code: "forbidden" } });
    expect(failingMaterialize).not.toHaveBeenCalled();

    // 2. Omitted or planning-only destination catalog with saved Grok
    // permission_mode: "auto" refuses both a Default caller (forbidden) and an
    // Auto caller explicitly requesting executionMode: "default" (invalid_arguments).
    for (const scenario of [
      { callerMode: "default" as const, requested: undefined, partialCatalog: false, expectedCode: "forbidden" },
      { callerMode: "auto" as const, requested: "default" as const, partialCatalog: false, expectedCode: "invalid_arguments" },
      { callerMode: "auto" as const, requested: "default" as const, partialCatalog: true, expectedCode: "invalid_arguments" },
    ]) {
      const materializeDirectoryLaunchpad = vi.fn();
      const handler = createFederationAgentToolsHandler({
        collectHostInfo: async () => localHostInfo,
        resolveCallerExecutionMode: async () => scenario.callerMode,
        runtime: buildRuntime({
          health: async () => buildHealth({
            peers: [{
              id: "pwr_studio",
              label: "Studio Mac",
              role: "client",
              status: "connected",
              capabilities: ["thread_navigation"],
            }],
          }),
          remoteBackend: (() => ({
            readPopulation: async () => buildSnapshot({
              directories: [{
                key: "dir:/repo",
                kind: "directory",
                label: "Repo",
                path: "/repo",
                threadKeys: [],
                needsAttentionCount: 0,
                launchpad: {
                  ...projectLaunchpad,
                  backend: "acp:grok",
                  executionMode: "default",
                  acpRuntime: {
                    currentModeId: "plan",
                    configValues: { permission_mode: "auto" },
                  },
                },
              }],
            }),
            listBackends: async () => ({
              backends: scenario.partialCatalog
                ? [{
                    kind: "acp:grok",
                    label: "Grok Build",
                    available: true,
                    executionModes: [],
                    acp: {
                      runtime: {
                        schemaVersion: 1,
                        status: "discovered",
                        modes: {
                          currentModeId: "plan",
                          availableModes: [
                            { id: "build", label: "Build" },
                            { id: "plan", label: "Plan" },
                          ],
                        },
                      },
                    },
                  }]
                : [],
            }),
            materializeDirectoryLaunchpad,
          })) as never,
        }),
      });
      expect(await handler({
        operation: "create_instance_thread",
        context,
        args: {
          instanceId: "pwr_studio",
          projectKey: "dir:/repo",
          ...(scenario.requested ? { executionMode: scenario.requested } : {}),
        },
      })).toMatchObject({ ok: false, error: { code: scenario.expectedCode } });
      expect(materializeDirectoryLaunchpad).not.toHaveBeenCalled();
    }
  });

  it("refuses an Auto caller's explicit executionMode=default when the destination ACP menu offers only Auto and Plan", async () => {
    const materializeDirectoryLaunchpad = vi.fn();
    const handler = createFederationAgentToolsHandler({
      collectHostInfo: async () => localHostInfo,
      resolveCallerExecutionMode: async () => "auto" as const,
      runtime: buildRuntime({
        health: async () => buildHealth({
          peers: [{
            id: "pwr_studio",
            label: "Studio Mac",
            role: "client",
            status: "connected",
            capabilities: ["thread_navigation"],
          }],
        }),
        remoteBackend: (() => ({
          readPopulation: async () => buildSnapshot({
            directories: [{
              key: "dir:/repo",
              kind: "directory",
              label: "Repo",
              path: "/repo",
              threadKeys: [],
              needsAttentionCount: 0,
              launchpad: {
                ...projectLaunchpad,
                backend: "acp:antigravity",
                executionMode: "default",
                acpRuntime: { currentModeId: "auto", configValues: { mode: "auto" } },
              },
            }],
          }),
          listBackends: async () => ({
            backends: [{
              kind: "acp:antigravity",
              label: "Antigravity",
              available: true,
              executionModes: [
                { mode: "default", label: "Default", available: true },
                { mode: "full-access", label: "Full Access", available: true },
              ],
              acp: {
                runtime: {
                  schemaVersion: 1,
                  status: "discovered",
                  modes: {
                    currentModeId: "auto",
                    availableModes: [
                      { id: "auto", label: "Auto" },
                      { id: "plan", label: "Plan" },
                    ],
                  },
                  configOptions: [{
                    id: "mode",
                    label: "Mode",
                    type: "select",
                    category: "mode",
                    currentValue: "auto",
                    values: [
                      { value: "auto", label: "Auto" },
                      { value: "plan", label: "Plan" },
                    ],
                  }],
                },
              },
            }],
          }),
          materializeDirectoryLaunchpad,
        })) as never,
      }),
    });

    expect(await handler({
      operation: "create_instance_thread",
      context,
      args: { instanceId: "pwr_studio", projectKey: "dir:/repo", executionMode: "default" },
    })).toMatchObject({ ok: false, error: { code: "invalid_arguments" } });
    expect(materializeDirectoryLaunchpad).not.toHaveBeenCalled();
  });

  it("clears stale configValues mode keys when pinning via source=mode on create_instance_thread", async () => {
    const materializeDirectoryLaunchpad = vi.fn(
      async (_request: MaterializeDirectoryLaunchpadRequest) => ({
        backend: "acp:kimi" as const,
        threadId: "child",
        workMode: "worktree" as const,
        executionMode: "default" as const,
      }),
    );
    const handler = createFederationAgentToolsHandler({
      collectHostInfo: async () => localHostInfo,
      resolveCallerExecutionMode: async () => "default" as const,
      runtime: buildRuntime({
        health: async () => buildHealth({
          peers: [{
            id: "pwr_studio",
            label: "Studio Mac",
            role: "client",
            status: "connected",
            capabilities: ["thread_navigation"],
          }],
        }),
        remoteBackend: (() => ({
          readPopulation: async () => buildSnapshot({
            directories: [{
              key: "dir:/repo",
              kind: "directory",
              label: "Repo",
              path: "/repo",
              threadKeys: [],
              needsAttentionCount: 0,
              launchpad: {
                ...projectLaunchpad,
                backend: "acp:kimi",
                executionMode: "default",
                acpRuntime: {
                  currentModeId: "auto",
                  configValues: {
                    mode: "auto",
                    "approval-mode": "auto",
                    approval_mode: "auto",
                    thought_level: "high",
                  },
                },
              },
            }],
          }),
          listBackends: async () => ({
            backends: [{
              kind: "acp:kimi",
              label: "Kimi",
              available: true,
              executionModes: [],
              acp: {
                runtime: {
                  schemaVersion: 1,
                  status: "discovered",
                  modes: {
                    currentModeId: "auto",
                    availableModes: [
                      { id: "default", label: "Default" },
                      { id: "auto", label: "Auto" },
                      { id: "yolo", label: "Yolo" },
                    ],
                  },
                },
              },
            }],
          }),
          materializeDirectoryLaunchpad,
        })) as never,
      }),
    });

    const response = await handler({
      operation: "create_instance_thread",
      context,
      args: { instanceId: "pwr_studio", projectKey: "dir:/repo", executionMode: "default" },
    });
    expect(response).toMatchObject({ ok: true });
    expect(materializeDirectoryLaunchpad.mock.calls[0]?.[0]?.launchpad?.acpRuntime).toEqual({
      currentModeId: "default",
      configValues: { thought_level: "high" },
    });
  });

  it("fails closed on restricted ACP create_instance_thread when listBackends is missing or caller is unapproved pwragent", async () => {
    const materializeMissing = vi.fn();
    const missingCatalogHandler = createFederationAgentToolsHandler({
      collectHostInfo: async () => localHostInfo,
      resolveCallerExecutionMode: async () => "default" as const,
      runtime: buildRuntime({
        health: async () => buildHealth({
          peers: [{
            id: "pwr_studio",
            label: "Studio Mac",
            role: "client",
            status: "connected",
            capabilities: ["thread_navigation"],
          }],
        }),
        remoteBackend: (() => ({
          readPopulation: async () => buildSnapshot({
            directories: [{
              key: "dir:/repo",
              kind: "directory",
              label: "Repo",
              path: "/repo",
              threadKeys: [],
              needsAttentionCount: 0,
              launchpad: { ...projectLaunchpad, backend: "acp:antigravity", executionMode: "default" },
            }],
          }),
          materializeDirectoryLaunchpad: materializeMissing,
        })) as never,
      }),
    });
    expect(await missingCatalogHandler({
      operation: "create_instance_thread",
      context,
      args: { instanceId: "pwr_studio", projectKey: "dir:/repo", executionMode: "default" },
    })).toMatchObject({ ok: false, error: { code: "forbidden" } });
    expect(materializeMissing).not.toHaveBeenCalled();

    // Unapproved non-"agent" caller (e.g., Star Map intake with kind: "pwragent", operatorApproved: false)
    // must still run native access checks.
    const materializeIntake = vi.fn();
    const intakeHandler = createFederationAgentToolsHandler({
      collectHostInfo: async () => localHostInfo,
      resolveCallerExecutionMode: async () => "default" as const,
      resolveMessageOrigin: () => ({ kind: "pwragent" }),
      runtime: buildRuntime({
        health: async () => buildHealth(),
        localBackend: (() => ({
          readPopulation: async () => buildSnapshot({
            directories: [{
              key: "dir:/repo",
              kind: "directory",
              label: "Repo",
              path: "/repo",
              threadKeys: [],
              needsAttentionCount: 0,
              launchpad: {
                ...projectLaunchpad,
                backend: "acp:kimi",
                executionMode: "default",
                acpRuntime: { currentModeId: "yolo" },
              },
            }],
          }),
          listBackends: async () => ({
            backends: [{
              kind: "acp:kimi",
              label: "Kimi",
              available: true,
              executionModes: [],
              acp: {
                runtime: {
                  schemaVersion: 1,
                  status: "discovered",
                  modes: {
                    currentModeId: "yolo",
                    availableModes: [
                      { id: "default", label: "Default" },
                      { id: "yolo", label: "Yolo" },
                    ],
                  },
                },
              },
            }],
          }),
          materializeDirectoryLaunchpad: materializeIntake,
        })) as never,
      }),
    });
    expect(await intakeHandler({
      operation: "create_instance_thread",
      context,
      args: { instanceId: "pwr_local", projectKey: "dir:/repo" },
    })).toMatchObject({ ok: false, error: { code: "forbidden" } });
    expect(materializeIntake).not.toHaveBeenCalled();
  });

  it("allows explicit executionMode=default or auto over a saved/cached Yolo default while rejecting omitted inheritance", async () => {
    const makeHandler = (callerMode: ThreadExecutionMode) => {
      const materializeDirectoryLaunchpad = vi.fn(
        async (_request: MaterializeDirectoryLaunchpadRequest) => ({
          backend: "acp:kimi" as const,
          threadId: "child",
          workMode: "worktree" as const,
          executionMode: "default" as const,
        }),
      );
      const handler = createFederationAgentToolsHandler({
        collectHostInfo: async () => localHostInfo,
        resolveCallerExecutionMode: async () => callerMode,
        runtime: buildRuntime({
          health: async () => buildHealth(),
          localBackend: (() => ({
            readPopulation: async () => buildSnapshot({
              directories: [{
                key: "dir:/repo",
                kind: "directory",
                label: "Repo",
                path: "/repo",
                threadKeys: [],
                needsAttentionCount: 0,
                launchpad: {
                  ...projectLaunchpad,
                  backend: "acp:kimi",
                  executionMode: "default",
                  acpRuntime: { currentModeId: "yolo", configValues: { mode: "yolo" } },
                },
              }],
            }),
            listBackends: async () => ({
              backends: [{
                kind: "acp:kimi",
                label: "Kimi",
                available: true,
                executionModes: [],
                acp: {
                  runtime: {
                    schemaVersion: 1,
                    status: "discovered",
                    modes: {
                      currentModeId: "yolo",
                      availableModes: [
                        { id: "default", label: "Default" },
                        { id: "auto", label: "Auto" },
                        { id: "yolo", label: "Yolo" },
                      ],
                    },
                  },
                },
              }],
            }),
            materializeDirectoryLaunchpad,
          })) as never,
        }),
      });
      return { handler, materializeDirectoryLaunchpad };
    };

    const omitted = makeHandler("auto");
    expect(await omitted.handler({
      operation: "create_instance_thread",
      context,
      args: { instanceId: "pwr_local", projectKey: "dir:/repo" },
    })).toMatchObject({ ok: false, error: { code: "forbidden" } });
    expect(omitted.materializeDirectoryLaunchpad).not.toHaveBeenCalled();

    const explicitDefault = makeHandler("default");
    expect(await explicitDefault.handler({
      operation: "create_instance_thread",
      context,
      args: { instanceId: "pwr_local", projectKey: "dir:/repo", executionMode: "default" },
    })).toMatchObject({ ok: true });
    expect(explicitDefault.materializeDirectoryLaunchpad.mock.calls[0]?.[0]?.launchpad?.acpRuntime)
      .toEqual({ currentModeId: "default", configValues: undefined });

    const explicitAuto = makeHandler("auto");
    expect(await explicitAuto.handler({
      operation: "create_instance_thread",
      context,
      args: { instanceId: "pwr_local", projectKey: "dir:/repo", executionMode: "auto" },
    })).toMatchObject({ ok: true });
    expect(explicitAuto.materializeDirectoryLaunchpad.mock.calls[0]?.[0]?.launchpad?.acpRuntime)
      .toEqual({ currentModeId: "auto", configValues: undefined });
  });

  it("pins acpRuntime when an Auto caller omits executionMode on an ACP project whose cached default is Auto", async () => {
    const materializeDirectoryLaunchpad = vi.fn(
      async (_request: MaterializeDirectoryLaunchpadRequest) => ({
        backend: "acp:antigravity" as const,
        threadId: "child",
        workMode: "worktree" as const,
        executionMode: "default" as const,
      }),
    );
    const handler = createFederationAgentToolsHandler({
      collectHostInfo: async () => localHostInfo,
      resolveCallerExecutionMode: async () => "auto" as const,
      runtime: buildRuntime({
        health: async () => buildHealth(),
        localBackend: (() => ({
          readPopulation: async () => buildSnapshot({
            directories: [{
              key: "dir:/repo",
              kind: "directory",
              label: "Repo",
              path: "/repo",
              threadKeys: [],
              needsAttentionCount: 0,
              launchpad: {
                ...projectLaunchpad,
                backend: "acp:antigravity",
                executionMode: "default",
                acpRuntime: undefined,
              },
            }],
          }),
          listBackends: async () => ({
            backends: [{
              kind: "acp:antigravity",
              label: "Antigravity",
              available: true,
              executionModes: [
                { mode: "default", label: "Default", available: true },
                { mode: "full-access", label: "Full Access", available: true },
              ],
              acp: {
                runtime: {
                  schemaVersion: 1,
                  status: "discovered",
                  configOptions: [{
                    id: "mode",
                    label: "Mode",
                    type: "select",
                    category: "mode",
                    currentValue: "auto",
                    values: [
                      { value: "default", label: "Default" },
                      { value: "auto", label: "Auto" },
                      { value: "plan", label: "Plan" },
                    ],
                  }],
                },
              },
            }],
          }),
          materializeDirectoryLaunchpad,
        })) as never,
      }),
    });

    expect(await handler({
      operation: "create_instance_thread",
      context,
      args: { instanceId: "pwr_local", projectKey: "dir:/repo" },
    })).toMatchObject({ ok: true });
    expect(materializeDirectoryLaunchpad.mock.calls[0]?.[0]?.launchpad?.acpRuntime).toEqual({
      configValues: { mode: "auto" },
      currentModeId: undefined,
    });
  });
});
