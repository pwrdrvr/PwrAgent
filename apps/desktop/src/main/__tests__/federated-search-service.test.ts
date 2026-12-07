import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  AppServerListThreadsResponse,
  AppServerThreadSummary,
} from "@pwragent/shared/contracts/normalized-app-server";
import type {
  FederationProtocolEnvelope,
  FederationThreadSearchResponse,
} from "@pwragent/shared/contracts/federation";
import {
  FEDERATION_BACKEND_METHODS,
  FederationRemoteBackendClient,
} from "../federation/federation-backend-bridge";
import { FederatedSearchService, searchFederatedThreadsOnOwner } from "../federation/federated-search-service";
import { FederationRpcEndpoint } from "../federation/federation-rpc";

afterEach(() => {
  vi.useRealTimers();
});

function thread(
  id: string,
  title: string,
  updatedAt: number,
): AppServerThreadSummary {
  return {
    id,
    title,
    titleSource: "explicit",
    updatedAt,
    linkedDirectories: [],
    source: "codex",
  };
}

describe("FederatedSearchService", () => {
  it("finds either quoted alternative on the owning peer", async () => {
    const listThreads = vi.fn(async () => ({
      threads: [thread("first", "Ad hoc", 1), thread("second", "White oak", 2), thread("miss", "White tall oak", 3)],
      backend: "codex" as const, fetchedAt: 1000,
    }));
    const result = await searchFederatedThreadsOnOwner({ listThreads }, { query: '"ad hoc" | "white oak"', limit: 2 });
    expect(result.threads.map(({ id }) => id)).toEqual(["second", "first"]);
    expect(result.totalCount).toBe(2);
  });

  it("scores a visible title once even when sorting requires comparisons", async () => {
    const titles = ["Build report", "Build", "Rebuild", "Build", "Job build"];
    const readTitle = vi.fn((index: number) => titles[index]!);
    const listThreads = vi.fn(async () => ({
      threads: titles.map((_, index) => ({
        ...thread(String(index), "", index),
        get title() { return readTitle(index); },
      })),
      backend: "codex" as const, fetchedAt: 1000,
    }));
    const result = await searchFederatedThreadsOnOwner({ listThreads }, { query: "build", limit: 3 });
    expect(result.threads.map(({ id }) => id)).toEqual(["3", "1", "0"]);
    expect(readTitle.mock.calls.map(([index]) => index)).toEqual([0, 1, 2, 3, 4]);
  });

  it("matches quoted literal mentions and phrases on the owner without requiring quotes", async () => {
    const listThreads = vi.fn(async () => ({
      threads: [
        { ...thread("literal", "Fix @disk handling", 3000), projectKey: "Other" },
        { ...thread("quoted", 'Fix "@disk" handling', 2000), projectKey: "Other" },
        { ...thread("project", "Unrelated", 1000), projectKey: "DiskHound" },
        { ...thread("phrase", "An ad hoc task", 1000), projectKey: "Other" },
        { ...thread("separate", "An ad with hoc later", 1000), projectKey: "Other" },
      ], backend: "codex" as const, fetchedAt: 1000,
    }));
    for (const query of ['"@disk"', '"@disk" @other']) {
      const result = await searchFederatedThreadsOnOwner({ listThreads }, { query, limit: 20 });
      expect(result.threads.map((thread) => thread.id)).toEqual(["literal", "quoted"]);
    }
    const phrase = await searchFederatedThreadsOnOwner({ listThreads }, { query: '"ad hoc"', limit: 20 });
    expect(phrase.threads.map((thread) => thread.id)).toEqual(["phrase"]);
    const project = await searchFederatedThreadsOnOwner({ listThreads }, { query: "@disk", limit: 20 });
    expect(project.threads.map((thread) => thread.id)).toEqual(["project"]);
  });

  it("applies project mentions on the owner before the remote result limit", async () => {
    const listThreads = vi.fn(async () => ({
      threads: [
        { ...thread("other", "Build", 3000), projectKey: "/repos/Other" },
        { ...thread("disk", "Build", 1000), projectKey: "/repos/DiskHound" },
      ],
      backend: "codex" as const,
      fetchedAt: 1000,
    }));
    for (const query of ["build @disk", "build in:@disk", "@disk"]) {
      const response = await searchFederatedThreadsOnOwner({ listThreads }, { query, limit: 1 });
      expect(response.threads.map((thread) => thread.id)).toEqual(["disk"]);
      expect(response.totalCount).toBe(1);
    }
  });

  it("retains mentions during fan-out and excludes out-of-scope legacy peer hits", async () => {
    const searchFederatedThreads = vi.fn(async () => ({
      threads: [
        { ...thread("disk", "Build", 1000), projectKey: "DiskHound" },
        { ...thread("other", "Build", 3000), projectKey: "Other" },
      ], totalCount: 2, truncated: false,
    }));
    const service = new FederatedSearchService({
      includeLocal: false,
      local: { listThreads: vi.fn() },
      peers: () => [{ instanceId: "peer", label: "Peer", backend: {
        listThreads: vi.fn(), searchFederatedThreads,
      } }],
    });
    const response = await service.search({ query: "build @disk" });
    expect(searchFederatedThreads).toHaveBeenCalledWith(
      expect.objectContaining({ query: "build @disk" }), expect.anything(),
    );
    expect(response.results.map((result) => result.thread.id)).toEqual(["disk"]);
    expect(response.searchedInstances?.[0].resultCount).toBe(1);
  });

  it("returns a healthy peer when local search fails", async () => {
    const service = new FederatedSearchService({
      local: { listThreads: vi.fn(), searchFederatedThreads: vi.fn(async () => { throw new Error("local unavailable"); }) },
      peers: () => [{ instanceId: "healthy", label: "Healthy", backend: {
        listThreads: vi.fn(), searchFederatedThreads: vi.fn(async () => ({
          threads: [thread("peer-result", "Needle", 1)], totalCount: 1, truncated: false,
        })),
      } }],
    });
    expect(await service.search({ query: "needle" })).toMatchObject({
      results: [{ thread: { id: "peer-result" } }],
      localSearch: { error: "local unavailable", totalCount: 0 },
    });
  });

  it("bounds a hung local owner by the same search budget", async () => {
    vi.useFakeTimers();
    const service = new FederatedSearchService({ peerTimeoutMs: 25,
      local: { listThreads: vi.fn(), searchFederatedThreads: vi.fn(() => new Promise<never>(() => {})) },
      peers: () => [],
    });
    const pending = service.search({ query: "needle" });
    await vi.advanceTimersByTimeAsync(25);
    expect(await pending).toMatchObject({ localSearch: { error: "Local federated search timed out." } });
  });

  it("uses the read-only bounded owner path for a pasted thread UUID", async () => {
    const threadId = "019fd821-1450-7952-85ca-3bb8e5d150da";
    const localListThreads = vi.fn();
    const remoteListThreads = vi.fn();
    const service = new FederatedSearchService({
      local: {
        listThreads: localListThreads,
        searchFederatedThreads: vi.fn(async () => ({ threads: [], totalCount: 0, truncated: false })),
        resolveThread: vi.fn(async () => ({})),
      },
      peers: () => [
        {
          instanceId: "pwr_harold",
          label: "Harold-Mac-Mini-M4",
          backend: {
            listThreads: remoteListThreads,
            searchFederatedThreads: vi.fn(async () => ({
              threads: [thread(threadId, "Thread list stays disabled after reconnect", 3_000)],
              totalCount: 1,
              truncated: false,
            })),
            resolveThread: vi.fn(async () => ({
              thread: thread(
                threadId,
                "Thread list stays disabled after reconnect",
                3_000,
              ),
            })),
          },
        },
      ],
    });

    const response = await service.search({ query: threadId, backend: "codex" });

    expect(response.results).toHaveLength(1);
    expect(response.results[0]).toMatchObject({
      ref: {
        backend: "codex",
        target: { scope: "remote", instanceId: "pwr_harold" },
        threadId,
      },
      instanceLabel: "Harold-Mac-Mini-M4",
    });
    expect(localListThreads).not.toHaveBeenCalled();
    expect(remoteListThreads).not.toHaveBeenCalled();
  });

  it("reports unsupported bounded search for an exact-id query", async () => {
    const threadId = "019fd821-1450-7952-85ca-3bb8e5d150da";
    const service = new FederatedSearchService({
      includeLocal: false,
      local: { listThreads: vi.fn() },
      peers: () => [
        {
          instanceId: "pwr_older",
          label: "Older Mac",
          backend: {
            searchFederatedThreads: vi.fn(async () => {
              throw Object.assign(new Error("Unsupported federation method"), {
                code: "method_not_found",
              });
            }),
            resolveThread: vi.fn(async () => {
              throw Object.assign(new Error("Unsupported federation method"), {
                code: "method_not_found",
              });
            }),
            listThreads: vi.fn(async () => ({
              backend: "codex" as const,
              fetchedAt: 1_000,
              threads: [thread(threadId, "Reconnect fix", 3_000)],
            })),
          },
        },
      ],
    });

    await expect(
      service.search({ query: threadId, backend: "codex" }),
    ).resolves.toMatchObject({
      results: [],
      failures: [{ instanceId: "pwr_older", error: expect.stringContaining("Upgrade this PwrAgent peer") }],
    });
  });

  it("uses bounded owner search for an archived exact-id resolve miss", async () => {
    const threadId = "019fd821-1450-7952-85ca-3bb8e5d150da";
    const listThreads = vi.fn();
    const searchFederatedThreads = vi.fn(async () => ({
      threads: [{
        ...thread(threadId, "Archived reconnect fix", 3_000),
        archivedAt: 4_000,
      }],
      totalCount: 1,
      truncated: false,
    }));
    const service = new FederatedSearchService({
      includeLocal: false,
      local: { listThreads: vi.fn() },
      peers: () => [{
        instanceId: "pwr_current",
        label: "Current Mac",
        backend: {
          listThreads,
          resolveThread: vi.fn(async () => ({})),
          searchFederatedThreads,
        },
      }],
    });

    await expect(service.search({
      query: threadId,
      backend: "codex",
      includeArchived: true,
      limit: 5,
    })).resolves.toMatchObject({
      results: [{ thread: { id: threadId, archivedAt: 4_000 } }],
      failures: [],
    });
    expect(searchFederatedThreads).toHaveBeenCalledWith({
      query: threadId,
      backend: "codex",
      includeArchived: true,
      limit: 5,
    }, expect.objectContaining({ deadlineAt: expect.any(Number) }));
    expect(listThreads).not.toHaveBeenCalled();
  });

  it("does not amplify an exact owner search failure into full active and archive scans", async () => {
    const threadId = "019fd821-1450-7952-85ca-3bb8e5d150da";
    const listThreads = vi.fn();
    const service = new FederatedSearchService({
      includeLocal: false,
      local: { listThreads: vi.fn() },
      peers: () => [{
        instanceId: "pwr_broken",
        label: "Broken Mac",
        backend: {
          searchFederatedThreads: vi.fn(async () => {
            throw Object.assign(new Error("Remote handler failed"), {
              code: "handler_failed",
            });
          }),
          listThreads,
        },
      }],
    });

    await expect(service.search({
      query: threadId,
      backend: "codex",
      includeArchived: true,
    })).resolves.toMatchObject({
      results: [],
      failures: [{
        instanceId: "pwr_broken",
        error: "Remote handler failed",
      }],
    });
    expect(listThreads).not.toHaveBeenCalled();
  });

  it("fans out to local and remote peers and preserves source identity", async () => {
    const service = new FederatedSearchService({
      now: () => 10_000,
      local: {
        listThreads: vi.fn(async () => ({
          backend: "codex" as const,
          fetchedAt: 1_000,
          threads: [thread("local-1", "Build remote control", 1_000)],
        })),
      },
      peers: () => [
        {
          instanceId: "child_one",
          label: "Laptop",
          status: "connected",
          backend: {
            listThreads: vi.fn(async () => ({
              backend: "codex" as const,
              fetchedAt: 1_000,
              threads: [thread("remote-1", "Remote control design", 2_000)],
            })),
            searchFederatedThreads: vi.fn(async () => ({
              threads: [thread("remote-1", "Remote control design", 2_000)],
              totalCount: 1,
              truncated: false,
            })),
          },
        },
      ],
    });

    await expect(
      service.search({ query: "remote", limit: 10 }),
    ).resolves.toMatchObject({
      query: "remote",
      searchedAt: 10_000,
      failures: [],
      results: [
        {
          ref: {
            backend: "codex",
            target: { scope: "remote", instanceId: "child_one" },
            threadId: "remote-1",
          },
          instanceLabel: "Laptop",
          peerStatus: "connected",
        },
        {
          ref: {
            backend: "codex",
            target: { scope: "local" },
            threadId: "local-1",
          },
          instanceLabel: "This Mac",
        },
      ],
    });
  });

  it("returns successful peers when another peer fails", async () => {
    const service = new FederatedSearchService({
      local: {
        listThreads: vi.fn(async () => ({
          backend: "codex" as const,
          fetchedAt: 1_000,
          threads: [],
        })),
      },
      peers: () => [
        {
          instanceId: "child_one",
          label: "Laptop",
          backend: {
            listThreads: vi.fn(),
            searchFederatedThreads: vi.fn(async () => {
              throw new Error("offline");
            }),
          },
        },
        {
          instanceId: "child_two",
          label: "Desktop",
          backend: {
            listThreads: vi.fn(),
            searchFederatedThreads: vi.fn(async () => ({
              threads: [thread("remote-2", "Search survives failure", 3_000)],
              totalCount: 1,
              truncated: false,
            })),
          },
        },
      ],
    });

    await expect(service.search({ query: "search" })).resolves.toMatchObject({
      results: [
        {
          ref: {
            target: { scope: "remote", instanceId: "child_two" },
            threadId: "remote-2",
          },
          instanceLabel: "Desktop",
        },
      ],
      failures: [
        {
          instanceId: "child_one",
          instanceLabel: "Laptop",
          error: "offline",
        },
      ],
      searchedInstances: [
        {
          instanceId: "child_two",
          instanceLabel: "Desktop",
          resultCount: 1,
        },
      ],
    });
  });

  it("reports an actionable upgrade without full-list compatibility", async () => {
    const listThreads = vi.fn(async (request?: {
      archived?: boolean;
      backend?: string;
      filter?: string;
    }) => ({
      backend: "all" as const,
      fetchedAt: 1_000,
      threads: request?.archived
        ? [{
            ...thread("archived-match", "Collector result", 5_000),
            archivedAt: 6_000,
            projectKey: "PwrSuiteLab",
          }]
        : Array.from({ length: 10 }, (_, index) => ({
            ...thread(`wrong-project-${index}`, "Collector result", 5_000),
            projectKey: "OtherProject",
          })),
    }));
    const service = new FederatedSearchService({
      includeLocal: false,
      local: { listThreads: vi.fn() },
      peers: () => [{
        instanceId: "pwr_remote",
        label: "Remote Mac",
        backend: {
          listThreads,
          searchFederatedThreads: vi.fn(async () => {
            throw Object.assign(new Error("Older peer"), {
              code: "method_not_found",
            });
          }),
        },
      }],
    });

    await expect(service.search({
      query: "collector",
      backend: "codex",
      includeArchived: true,
      projectKeys: ["PwrSuiteLab"],
      updatedAfter: 4_000,
      updatedBefore: 6_000,
      limit: 1,
    })).resolves.toMatchObject({
      results: [],
      totalCount: 0,
      truncated: false,
      failures: [{ instanceId: "pwr_remote", error: expect.stringContaining("Upgrade this PwrAgent peer") }],
    });
    expect(listThreads).not.toHaveBeenCalled();
  });

  it("keeps the bounded search deadline without retrying an old peer with full lists", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    const searchFederatedThreads = vi.fn(
      (
        _request: unknown,
        _rpcOptions?: { deadlineAt?: number },
      ) => new Promise<FederationThreadSearchResponse>((_resolve, reject) => {
        setTimeout(() => reject(Object.assign(new Error("Older peer"), {
          code: "method_not_found",
        })), 40);
      }),
    );
    const listThreads = vi.fn((
      request?: { archived?: boolean },
      _rpcOptions?: { deadlineAt?: number },
    ) =>
      request?.archived
        ? new Promise<AppServerListThreadsResponse>(() => {})
        : new Promise<AppServerListThreadsResponse>((resolve) => {
            setTimeout(() => resolve({
              backend: "codex",
              fetchedAt: 1_000,
              threads: [],
            }), 40);
          }));
    const service = new FederatedSearchService({
      includeLocal: false,
      peerTimeoutMs: 100,
      local: { listThreads: vi.fn() },
      peers: () => [{
        instanceId: "pwr_older",
        label: "Older Mac",
        backend: { listThreads, searchFederatedThreads },
      }],
    });

    const search = service.search({
      query: "collector",
      includeArchived: true,
    });
    await vi.advanceTimersByTimeAsync(100);
    await expect(search).resolves.toMatchObject({
      failures: [{
        instanceId: "pwr_older",
        error: expect.stringContaining("Upgrade this PwrAgent peer"),
      }],
    });
    expect(searchFederatedThreads.mock.calls[0]?.[1]).toEqual({
      deadlineAt: 1_100,
    });
    expect(listThreads).not.toHaveBeenCalled();
  });

  it("forwards filters and the global limit to bounded owner-side search", async () => {
    const listThreads = vi.fn(async () => ({
      backend: "codex" as const,
      fetchedAt: 1_000,
      threads: [thread("legacy-full-list", "Collector result", 4_500)],
    }));
    const searchFederatedThreads = vi.fn(async () => ({
      threads: [{
        ...thread("bounded-match", "Collector result", 5_000),
        archivedAt: 6_000,
        projectKey: "PwrSuiteLab",
      }],
      totalCount: 37,
      truncated: true,
    }));
    const remoteBackend = {
      listThreads,
      searchFederatedThreads,
    };
    const service = new FederatedSearchService({
      includeLocal: false,
      local: { listThreads: vi.fn() },
      peers: () => [{
        instanceId: "pwr_remote",
        label: "Remote Mac",
        backend: remoteBackend,
      }],
    });

    await expect(service.search({
      query: "  collector  ",
      backend: "codex",
      includeArchived: true,
      projectKeys: ["PwrSuiteLab"],
      updatedAfter: 4_000,
      updatedBefore: 6_000,
      limit: 1,
    })).resolves.toMatchObject({
      results: [{ thread: { id: "bounded-match" } }],
      totalCount: 37,
      truncated: true,
      searchedInstances: [{
        instanceId: "pwr_remote",
        resultCount: 37,
      }],
    });
    expect(searchFederatedThreads).toHaveBeenCalledWith({
      query: "collector",
      backend: "codex",
      includeArchived: true,
      projectKeys: ["PwrSuiteLab"],
      updatedAfter: 4_000,
      updatedBefore: 6_000,
      limit: 1,
    }, expect.objectContaining({ deadlineAt: expect.any(Number) }));
    expect(listThreads).not.toHaveBeenCalled();
  });

  it("does not fall back to full lists after bounded owner search fails", async () => {
    const listThreads = vi.fn(async () => ({
      backend: "codex" as const,
      fetchedAt: 1_000,
      threads: [thread("should-not-load", "Collector result", 5_000)],
    }));
    const remoteBackend = {
      listThreads,
      searchFederatedThreads: vi.fn(async () => {
        throw Object.assign(new Error("Remote handler failed"), {
          code: "handler_failed",
        });
      }),
    };
    const service = new FederatedSearchService({
      includeLocal: false,
      local: { listThreads: vi.fn() },
      peers: () => [{
        instanceId: "pwr_broken",
        label: "Broken Mac",
        backend: remoteBackend,
      }],
    });

    await expect(service.search({ query: "collector" })).resolves.toMatchObject({
      results: [],
      failures: [{
        instanceId: "pwr_broken",
        error: "Remote handler failed",
      }],
    });
    expect(listThreads).not.toHaveBeenCalled();
  });

  it("reports totalCount and truncation before slicing the result page", async () => {
    const service = new FederatedSearchService({
      includeLocal: false,
      local: { listThreads: vi.fn() },
      peers: () => [{
        instanceId: "pwr_remote",
        label: "Remote Mac",
        backend: {
          listThreads: vi.fn(),
          searchFederatedThreads: vi.fn(async () => ({
            threads: Array.from({ length: 10 }, (_, index) =>
              thread(`remote-${index}`, "Collector result", index)),
            totalCount: 11,
            truncated: true,
          })),
        },
      }],
    });

    const response = await service.search({
      query: "collector",
      limit: 10,
    });
    expect(response).toMatchObject({
      results: expect.any(Array),
      totalCount: 11,
      truncated: true,
    });
    expect(response.results).toHaveLength(10);
  });

  it("uses recency as a tie-breaker instead of an empty-query score", async () => {
    const service = new FederatedSearchService({
      includeLocal: false,
      local: { listThreads: vi.fn() },
      peers: () => [{
        instanceId: "pwr_remote",
        label: "Remote Mac",
        backend: {
          listThreads: vi.fn(),
          searchFederatedThreads: vi.fn(async () => ({
            threads: [
              thread("older", "Older", 1_000),
              thread("newer", "Newer", 2_000),
            ],
            totalCount: 2,
            truncated: false,
          })),
        },
      }],
    });

    const response = await service.search({ query: "", limit: 10 });

    expect(response.results.map((entry) => entry.thread.id)).toEqual([
      "newer",
      "older",
    ]);
    expect(response.results.map((entry) => entry.score)).toEqual([0, 0]);
  });

  it("times out a hung peer instead of stalling the search", async () => {
    const service = new FederatedSearchService({
      peerTimeoutMs: 25,
      local: {
        listThreads: vi.fn(async () => ({
          backend: "codex" as const,
          fetchedAt: 1_000,
          threads: [thread("local-1", "Timeout resilience", 1_000)],
        })),
      },
      peers: () => [
        {
          instanceId: "child_hung",
          label: "Hung Peer",
          backend: {
            // Never resolves — simulates a peer that accepted the RPC
            // but will not answer within the interactive window.
            listThreads: vi.fn(),
            searchFederatedThreads: vi.fn(
              () => new Promise<FederationThreadSearchResponse>(() => {}),
            ),
          },
        },
      ],
    });

    await expect(service.search({ query: "timeout" })).resolves.toMatchObject({
      results: [{ ref: { target: { scope: "local" }, threadId: "local-1" } }],
      failures: [
        {
          instanceId: "child_hung",
          instanceLabel: "Hung Peer",
          error: "Federated search timed out after 0s.",
        },
      ],
      searchedInstances: [],
    });
  });

  it("terminates the underlying peer RPC at the search deadline", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    const sent: FederationProtocolEnvelope[] = [];
    const endpoint = new FederationRpcEndpoint({
      localInstanceId: "client_one",
      remoteInstanceId: "child_hung",
      sendEnvelope: (envelope) => sent.push(envelope),
    });
    const service = new FederatedSearchService({
      includeLocal: false,
      peerTimeoutMs: 25,
      local: { listThreads: vi.fn() },
      peers: () => [{
        instanceId: "child_hung",
        label: "Hung Peer",
        backend: new FederationRemoteBackendClient(endpoint),
      }],
    });

    const search = service.search({ query: "timeout" });
    await vi.advanceTimersByTimeAsync(25);
    await expect(search).resolves.toMatchObject({
      failures: [{ instanceId: "child_hung" }],
    });
    expect(sent[0]).toMatchObject({
      deadlineAt: 1_025,
      method: FEDERATION_BACKEND_METHODS.searchFederatedThreads,
    });
    expect(
      (endpoint as unknown as { pending: Map<string, unknown> }).pending.size,
    ).toBe(0);
  });
});
