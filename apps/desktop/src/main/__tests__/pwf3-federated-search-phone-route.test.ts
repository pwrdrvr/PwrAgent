import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { FederationRpcEndpoint } from "@pwragent/federation/federation-rpc";
import { WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import { commands, queries } from "@pwragent/shared/contracts/pwf3-registry";
import { isAppServerBackendKind } from "@pwragent/shared/contracts/navigation";
import type { AppServerThreadSummary } from "@pwragent/shared/contracts/normalized-app-server";
import type { PwrAgentThreadInspectionRequest } from "@pwragent/shared/contracts/thread-tools";
import { ThreadInspectionTools, type ThreadInspectionToolsHost } from "../app-server/thread-inspection-tools";
import { createFederationAgentToolsHandler } from "../federation/federation-agent-tools-service";
import { searchFederatedThreadsOnOwner } from "../federation/federated-search-service";
import { allowsTargetBackend, DesktopRemoteBackend } from "../federation/pwf3-desktop-engine";
import { network } from "./helpers/pwf3-desktop-network";
import { drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";
import { talk, voiceGateway } from "./helpers/phone-voice";
import { gatewayId } from "./helpers/connect-topology";

vi.mock("../settings/desktop-settings-singleton", () => ({
  getDesktopSettingsService: () => ({ readFederationConfig: () => ({ instanceLabel: "M4 Mini" }) }),
}));
vi.mock("../app-server/navigation-query-source", () => ({ loadLocalNavigationQueryIndex: async () => ({ threads: [], directories: [] }) }));
vi.mock("../app-server/backend-registry", () => ({ getDesktopBackendRegistry: () => ({}) }));
vi.mock("../storage/desktop-overlay-store", () => ({ getDesktopOverlayStore: () => ({}) }));

function remoteThread(overrides: Partial<AppServerThreadSummary> & Pick<AppServerThreadSummary, "id" | "source" | "title">): AppServerThreadSummary {
  return {
    titleSource: "explicit",
    linkedDirectories: [],
    updatedAt: 1_798_600_000_000,
    ...overrides,
  };
}

async function setupPhoneGatewaySearch(grant: 0 | 3 | 7, ownerAdvertisesSearch: boolean) {
  const gateway = await voiceGateway(grant, true, ["M2 Max", "Studio 2"]);
  const owner = gateway.owners[0]!;
  owner.state.search = ownerAdvertisesSearch;
  const remoteThreads: AppServerThreadSummary[] = [
    remoteThread({
      id: "wave-18-rgit",
      source: "codex",
      title: "Wave 18 rgit settle review",
      projectKey: "rgit",
      linkedDirectories: [{ id: "dir:rgit", kind: "local", label: "rgit", path: "/work/rgit" }],
      updatedAt: 1_798_600_005_000,
    }),
    remoteThread({
      id: "pwragnt-coordinator",
      source: "claude",
      title: "Release coordinator thread",
      projectKey: "PwrAgnt",
      linkedDirectories: [{ id: "dir:pwragnt", kind: "local", label: "PwrAgnt", path: "/work/PwrAgnt" }],
      updatedAt: 1_798_600_004_000,
    }),
    remoteThread({
      id: "pwrgit-merged",
      source: "acp:antigravity",
      title: "Merged child work cleanup",
      projectKey: "PwrGit",
      linkedDirectories: [{ id: "dir:pwrgit", kind: "local", label: "PwrGit", path: "/work/PwrGit" }],
      updatedAt: 1_798_600_003_000,
    }),
  ];
  const listThreads = vi.fn(async (request: { backend?: string; archived?: boolean } = {}) => ({
    backend: (request.backend ?? "all") as "all",
    fetchedAt: 1_798_600_006_000,
    threads: request.archived ? [] : remoteThreads.filter(t => !request.backend || t.source === request.backend),
  }));
  Object.assign(owner.backend, {
    searchFederatedThreads: searchFederatedThreadsOnOwner.bind(null, { listThreads }),
  });

  const app = gateway.gateway.app;
  if (!("client" in app)) throw new Error("Expected desktop gateway engine");
  const legacy = vi.fn();
  const remoteBackend = new DesktopRemoteBackend(
    () => app.client(owner.id),
    () => [],
    new FederationRpcEndpoint({ localInstanceId: gatewayId, remoteInstanceId: owner.id, sendEnvelope: legacy }),
    async response => response,
  );
  const runtime = {
    health: async () => ({
      instanceId: gatewayId,
      instanceLabel: "M4 Mini",
      peers: [{
        id: owner.id,
        label: "M2 Max",
        status: "connected",
        capabilities: ["thread_navigation", "thread_detail", "federated_search", "thread_search_filter_v1"],
      }],
    }),
    connectedPeerTargets: () => [{
      target: { scope: "remote", instanceId: owner.id },
      label: "M2 Max",
      capabilities: ["thread_navigation", "thread_detail", "federated_search", "thread_search_filter_v1"],
    }],
    localBackend: () => ({ listThreads: async () => ({ backend: "all", fetchedAt: 0, threads: [] }) }),
    remoteBackend: () => remoteBackend,
  };
  const federationHandler = createFederationAgentToolsHandler({
    runtime: () => runtime as unknown as ReturnType<NonNullable<NonNullable<Parameters<typeof createFederationAgentToolsHandler>[0]>["runtime"]>>,
    collectHostInfo: async () => ({ platform: "darwin", arch: "arm64", hostname: "m4-mini" }),
  });

  const inspectionHost = {
    federationHandler,
    ownerRelativeInstanceId: (instanceId: string) => (instanceId === gatewayId ? undefined : instanceId),
    listThreads: async () => ({ backend: "all", fetchedAt: 0, threads: [] }),
    getPendingThreadHandoffsForInspection: () => [],
    getPendingThreadWorkspaceMovesForInspection: () => [],
  } as unknown as ThreadInspectionToolsHost;
  const inspection = new ThreadInspectionTools(
    {} as never,
    {} as never,
    { forgeToolBridge: {} as never, threadInspectionSearchService: null },
    () => inspectionHost,
  );

  const forwardSearch = async (args: unknown) => {
    const response = await inspection.handleThreadInspectionRequest({
      operation: "search_threads",
      context: { backend: "codex", threadId: "director-thread" },
      args: args as Record<string, unknown>,
    } as PwrAgentThreadInspectionRequest);
    return {
      success: response.ok,
      contentItems: [{
        type: "inputText",
        text: JSON.stringify(response.ok ? response.data : response.error),
      }],
    };
  };

  return { gateway, owner, listThreads, legacy, forwardSearch };
}

describe("PWF3 federated thread search (phone gateway -> remote owner)", () => {
  it("routes authorized phone metadata and available searches to the remote owner without backend=all 514 errors", async () => {
    const { gateway, owner, listThreads, legacy, forwardSearch } = await setupPhoneGatewaySearch(7, true);
    await talk(await gateway.dial());

    for (const [query, contentMode, expectedIds] of [
      ["Wave 18", "metadata", ["wave-18-rgit"]],
      ["@rgit", "metadata", ["wave-18-rgit"]],
      ["@PwrAgnt", "metadata", ["pwragnt-coordinator"]],
      ["@PwrGit", "metadata", ["pwrgit-merged"]],
      ["coordinator", "metadata", ["pwragnt-coordinator"]],
      ["rgit OR merged", "available", ["wave-18-rgit", "pwrgit-merged"]],
    ] as const) {
      const res = await gateway.voice.tool("search_threads", {
        instanceId: owner.id,
        query,
        contentMode,
      }, forwardSearch);
      expect(res.ok, `${query} (${contentMode})`).toBe(true);
      expect(res.value.federationFailures, `${query} (${contentMode})`).toEqual([]);
      expect(
        (res.value.threads as Array<{ threadId: string }>).map(t => t.threadId).sort(),
        `${query} (${contentMode})`,
      ).toEqual([...expectedIds].sort());
    }

    // Explicit backend filter still scopes results to that backend.
    const codexOnly = await gateway.voice.tool("search_threads", {
      instanceId: owner.id,
      query: "coordinator",
      backend: "codex",
      contentMode: "metadata",
    }, forwardSearch);
    expect(codexOnly.ok).toBe(true);
    expect(codexOnly.value.federationFailures).toEqual([]);
    expect(codexOnly.value.threads).toEqual([]);

    expect(listThreads).toHaveBeenCalled();
    expect(legacy).not.toHaveBeenCalled();
  });

  it("refuses phone search when the remote owner does not share threads with the phone", async () => {
    const { gateway, owner, listThreads, legacy, forwardSearch } = await setupPhoneGatewaySearch(0, true);
    await talk(await gateway.dial());
    const res = await gateway.voice.tool("search_threads", {
      instanceId: owner.id,
      query: "Wave 18",
      contentMode: "metadata",
    }, forwardSearch);
    expect(res.ok).toBe(false);
    expect(res.value.message).toContain("M2 Max doesn’t share its threads with this phone");
    expect(listThreads).not.toHaveBeenCalled();
    expect(legacy).not.toHaveBeenCalled();
  });

  it("still denies search with 514 when the remote owner omits federated_search capability", async () => {
    const { gateway, owner, listThreads, legacy, forwardSearch } = await setupPhoneGatewaySearch(7, false);
    await talk(await gateway.dial());
    const res = await gateway.voice.tool("search_threads", {
      instanceId: owner.id,
      query: "Wave 18",
      contentMode: "metadata",
    }, forwardSearch);
    expect(res.ok).toBe(true);
    expect(res.value.threads).toEqual([]);
    expect(res.value.federationFailures).toEqual([
      expect.objectContaining({
        instanceId: owner.id,
        error: "PWF3 request failed (514)",
      }),
    ]);
    expect(listThreads).not.toHaveBeenCalled();
    expect(legacy).not.toHaveBeenCalled();
  });

  it.each([false, true])("accepts search.metadata and navigation.workspace backend='all' without widening concrete-thread targets (routed %s)", async routed => {
    const { backend, owner, client, legacy } = await network(routed);
    const search = vi.fn(async (_request: unknown) => ({ threads: [], totalCount: 0, truncated: false }));
    const workspace = vi.fn(async (_request: unknown) => ({
      protocol: 2,
      queryKey: "k",
      generation: "g",
      countsRevision: "c",
      ownerEpoch: "e",
      coverage: { state: "complete" },
      counts: { total: 0, active: 0, unread: 0, review: 0 },
      entries: [],
      directories: [],
      complete: true,
    }));
    Object.assign(owner.desktop.backend, {
      searchFederatedThreads: search,
      getNavigationQueryPage: workspace,
    });

    // Legacy/un-upgraded caller sending explicit backend="all" directly over PWF3 succeeds on fixed owner.
    const rawSearch = await client.read({
      tag: "search.metadata",
      selector: { query: "coordinator", limit: 10, backend: "all", rankedMetadata: true },
    });
    expect(rawSearch).toMatchObject({ totalCount: 0, truncated: false, matches: [] });

    const rawWorkspace = await client.read({
      tag: "navigation.workspace",
      selector: {
        consumer: "main-sidebar",
        query: { kind: "directory-index" },
        backend: "all",
      },
    });
    expect(rawWorkspace).toMatchObject({ threads: [], directories: [] });

    // Upgraded caller omits backend="all" on the wire for compatibility with un-upgraded owners.
    search.mockClear();
    await backend.searchFederatedThreads({ query: "coordinator", limit: 10, backend: "all" });
    expect(search.mock.calls[0]?.[0]).toEqual({ query: "coordinator", limit: 10 });

    workspace.mockClear();
    await backend.getNavigationQueryPage({
      protocol: 2,
      consumer: "main-sidebar",
      query: { kind: "directory-index" },
      backend: "all",
    });
    expect(workspace.mock.calls[0]?.[0]).not.toHaveProperty("backend");

    // Invalid backend string is still denied on search.metadata and navigation.workspace.
    await expect(client.read({
      tag: "search.metadata",
      selector: { query: "coordinator", limit: 10, backend: "not-a-backend", rankedMetadata: true },
    })).rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });

    await expect(client.read({
      tag: "navigation.workspace",
      selector: { consumer: "main-sidebar", query: { kind: "directory-index" }, backend: "not-a-backend" },
    })).rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });

    // Concrete-thread queries and commands must NEVER accept backend="all".
    await expect(client.read({
      tag: "thread.admission",
      selector: { threadId: "t", backend: "all" },
    })).rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });

    await expect(client.read({
      tag: "agent.memory",
      selector: { threadId: "t", backend: "all" },
    })).rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });

    await expect(backend.renameThread({
      backend: "all" as never,
      threadId: "t",
      name: "renamed",
    })).rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });

    // Jump search rejects backend="all" with ERR_INVALID_REQUEST, matching concrete backends.
    await expect(client.read({
      tag: "search.metadata",
      selector: { query: "coordinator", limit: 10, jump: true, backend: "all" },
    })).rejects.toMatchObject({ code: E.ERR_INVALID_REQUEST });

    expect(legacy).not.toHaveBeenCalled();
  });

  it.each(["none", "gateway-grant", "owner-search-cap"] as const)(
    "enforces backend filtering and mid-flight revocation across interleaved async search seams (DST: %s)",
    async fault => {
      const backends = [undefined, "all", "codex", "claude"] as const;
      await fc.assert(
        fc.asyncProperty(
          fc.scheduler(),
          fc.array(fc.constantFrom(...backends), { minLength: 2, maxLength: 4 }),
          async (scheduler, requestedBackends) => {
            const { gateway, owner, forwardSearch } = await setupPhoneGatewaySearch(7, true);
            const phone = await gateway.dial();
            const line = await talk(phone);
            try {
              const original = owner.backend as unknown as { searchFederatedThreads: (req: unknown, opts?: unknown) => Promise<unknown> };
              const delegate = original.searchFederatedThreads;
              let started = 0;
              original.searchFederatedThreads = async (request, options) => {
                started += 1;
                if (started === 1) {
                  if (fault === "gateway-grant") gateway.gateway.grants.set(owner.id, 0);
                  if (fault === "owner-search-cap") owner.state.search = false;
                }
                await scheduler.schedule(Promise.resolve(), `search-${started}`);
                return await delegate(request, options);
              };

              let settled = 0;
              const outcomes = Promise.all(
                requestedBackends.map(async backend => {
                  try {
                    return {
                      backend,
                      res: await gateway.voice.tool("search_threads", {
                        instanceId: owner.id,
                        query: "e",
                        contentMode: "metadata",
                        ...(backend !== undefined ? { backend } : {}),
                      }, forwardSearch),
                    };
                  } finally {
                    settled += 1;
                  }
                }),
              );
              await drainSchedulerUntil(scheduler, () => settled === requestedBackends.length);
              const results = await outcomes;
              if (fault === "gateway-grant") {
                for (const { res } of results) {
                  expect(res.ok).toBe(false);
                  expect(res.value.threads).toBeUndefined();
                }
                expect(line.events.some(event => event.kind === "threads")).toBe(false);
              } else if (fault === "owner-search-cap") {
                // DesktopDispatcher.read re-runs check() after super.read(), so every search
                // (including the one already in flight when capability was revoked) must fail with 514.
                for (const { res } of results) {
                  expect(res.ok).toBe(true);
                  expect(res.value.federationFailures).toEqual([
                    expect.objectContaining({ instanceId: owner.id, error: "PWF3 request failed (514)" }),
                  ]);
                  expect(res.value.threads).toEqual([]);
                }
                expect(line.events.some(event => event.kind === "threads")).toBe(false);
              } else {
                for (const { backend, res } of results) {
                  expect(res.ok).toBe(true);
                  expect(res.value.federationFailures).toEqual([]);
                  const returned = res.value.threads as Array<{ backend: string; threadId: string }>;
                  if (backend === "codex" || backend === "claude") {
                    expect(returned.every(row => row.backend === backend)).toBe(true);
                    expect(returned.length).toBeGreaterThan(0);
                  } else {
                    expect(new Set(returned.map(row => row.backend))).toEqual(new Set(["codex", "claude", "acp:antigravity"]));
                  }
                }
              }
            } finally {
              line.on = false;
              phone.close();
              gateway.peer.close();
              await gateway.gateway.stop();
              await Promise.all(gateway.owners.map(node => node.stop()));
            }
          },
        ),
        { numRuns: dstRunCount(2) },
      );
    },
  );

  it("keeps PWF3 search RPC and owner listThreads work O(1) per search as owner thread count scales", async () => {
    const { gateway, owner, legacy, forwardSearch } = await setupPhoneGatewaySearch(7, true);
    await talk(await gateway.dial());

    for (const count of [25, 50, 100]) {
      const threads = Array.from({ length: count }, (_, index) =>
        remoteThread({
          id: `wave-${count}-${index}`,
          source: index % 2 === 0 ? "codex" : "claude",
          title: `Wave 18 item ${index}`,
          projectKey: "rgit",
          updatedAt: 1_798_600_000_000 + index,
        }));
      const listThreads = vi.fn(async () => ({ backend: "all" as const, fetchedAt: 1, threads }));
      Object.assign(owner.backend, {
        searchFederatedThreads: searchFederatedThreadsOnOwner.bind(null, { listThreads }),
      });

      const res = await gateway.voice.tool("search_threads", {
        instanceId: owner.id,
        query: "Wave 18",
        contentMode: "metadata",
        limit: 20,
      }, forwardSearch);
      expect(res.ok).toBe(true);
      expect(res.value.federationFailures).toEqual([]);
      expect(res.value.totalCount).toBe(count);
      expect((res.value.threads as unknown[]).length).toBe(20);
      // Exactly one owner active-thread listing per search regardless of inventory size.
      expect(listThreads).toHaveBeenCalledTimes(1);
    }
    expect(legacy).not.toHaveBeenCalled();
  });

  it("allows backend='all' only on search.metadata and navigation.workspace across every PWF3 tag", () => {
    const queryTags = Object.keys(queries) as Array<keyof typeof queries>;
    const commandTags = Object.keys(commands) as Array<keyof typeof commands>;
    const allTags = [...queryTags, ...commandTags];
    const scopeReadTags = new Set<string>(["search.metadata", "navigation.workspace"]);

    fc.assert(
      fc.property(
        fc.constantFrom(...allTags),
        fc.oneof(
          fc.constant("all"),
          fc.constant("codex"),
          fc.constant("claude"),
          fc.constant("acp:antigravity"),
          fc.constant("acp:"),
          fc.constant(""),
          fc.constant("ALL"),
          fc.string({ maxLength: 24 }),
          fc.constantFrom(undefined, null, 0, true, {}),
        ),
        (tag, backend) => {
          const expected = typeof backend === "string"
            && (isAppServerBackendKind(backend) || (backend === "all" && scopeReadTags.has(tag)));
          expect(allowsTargetBackend(tag, backend)).toBe(expected);
        },
      ),
      { numRuns: dstRunCount(100) },
    );

    for (const tag of allTags) {
      expect(allowsTargetBackend(tag, "all"), tag).toBe(scopeReadTags.has(tag));
      expect(allowsTargetBackend(tag, "codex"), tag).toBe(true);
      expect(allowsTargetBackend(tag, "claude"), tag).toBe(true);
      expect(allowsTargetBackend(tag, "acp:antigravity"), tag).toBe(true);
      expect(allowsTargetBackend(tag, "invalid"), tag).toBe(false);
    }
  });
});
