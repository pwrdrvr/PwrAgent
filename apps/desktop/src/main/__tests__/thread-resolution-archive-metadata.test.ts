import { createOverlayStoreMock, flushAsync } from "./helpers/backend-registry-fixture";
import { expect, it, onTestFinished, vi } from "vitest";
import { ArchiveDisplayDemand } from "../app-server/archive-display-demand";
import { createDesktopBackendRegistry } from "../app-server/backend-registry-wiring";
import { CodexAppServerClient } from "../codex-app-server/desktop-client";
import { ArchiveCleanupTransport } from "./fixtures/archive-cleanup-transport";
import { retainedOwnerFixture } from "./helpers/retained-owner-fixture";

async function fixture(withRetention: boolean) {
  const owner = withRetention ? retainedOwnerFixture(false, []) : undefined;
  const client = new CodexAppServerClient({ directoryResolver: async () => [] });
  const registry = createDesktopBackendRegistry({
    codexClient: client,
    messagingStore: null,
    retainedOwnerThreadStorage: owner?.retained ?? null,
    overlayStore: owner?.overlay ?? createOverlayStoreMock(),
    providerThreadSnapshotStore: null,
    useMachineAcpDiscovery: false,
    useMachineClaudeDiscovery: false,
    resolveCodexRuntimeCommand: async () => ({ command: "/fixture/codex", version: "0.160.0" }),
  });
  onTestFinished(async () => {
    await registry.close();
    owner?.close();
  });
  await client.getInitializeResult();
  const transport = ArchiveCleanupTransport.latest;
  transport.rows = {
    active: [{ id: "target", cwd: "/fixture/active" }],
    archived: [{ id: "other", cwd: "/fixture/archive" }],
  };
  return { client, registry, transport };
}

it.each([
  { backend: "codex", retained: false, reason: "thread-id-lookup" },
  { backend: "codex", retained: true, reason: "thread-id-lookup" },
  { backend: undefined, retained: true, reason: "thread-id-lookup" },
  { backend: "codex", retained: true, reason: "durable-turn-ownership" },
] as const)("resolves active ownership without an archive walk ($backend, retained=$retained, $reason)", async ({ backend, retained, reason }) => {
  const { registry, transport } = await fixture(retained);
  const identity = { backend, threadId: "target" };
  expect(await registry.resolveThread(identity, reason)).toMatchObject({ source: "codex", id: "target" });
  await flushAsync();
  expect(transport.listings.filter(page => page.archived)).toHaveLength(0);

  const display = await registry.listThreads({ backend: "codex", callerReason: "federation-navigation-query" });
  expect(display.map(row => row.id)).toContain("target");
  await flushAsync();
  expect(transport.listings.filter(page => page.archived)).toHaveLength(1);
});

it("uses same-ID archive metadata observed during a forced active ownership read", async () => {
  const { client, registry, transport } = await fixture(true);
  transport.listReply = ({ archived, sourceKinds }) => ({ result: {
    data: sourceKinds?.includes("subAgentThreadSpawn") ? [] : archived
      ? [{ id: "target", name: "Archived title", cwd: "/fixture/archive", updatedAt: 2,
        gitInfo: { branch: "archive", originUrl: "https://example.org/archive.git" } }]
      : [{ id: "target", name: "Active title", cwd: "/fixture/active", updatedAt: 1 }],
    nextCursor: null,
  } });
  transport.holdNextListing(false);
  const lookup = registry.resolveThread({ backend: "codex", threadId: "target" });
  try {
    await transport.whenListing(false);
    await client.listThreads({ archived: true, enrichDirectories: false });
  } finally {
    transport.releaseListings(false);
  }
  expect(await lookup).toMatchObject({
    id: "target", title: "Archived title", projectKey: "/fixture/archive",
    gitBranch: "archive", gitOriginUrl: "https://example.org/archive.git",
  });
});

it.each([false, true])("takes fresh ownership evidence across a pending non-forced read (cache-only=%s)", async cacheOnlyArchivedMetadata => {
  const { registry, transport } = await fixture(false);
  transport.holdNextListing(false);
  const older = registry.listThreads({
    backend: "codex", enrichDirectories: false, cacheOnlyArchivedMetadata,
  });
  try {
    await transport.whenListing(false);
    transport.rows!.active = [{ id: "new", cwd: "/fixture/new" }];
    const identity = { backend: "codex", threadId: "new" } as const;
    expect(await registry.resolveThread(identity)).toMatchObject({ id: "new" });
  } finally {
    transport.releaseListings(false);
  }
  expect((await older).map(row => row.id)).toEqual(["target"]);
  expect(await registry.resolveThread({ backend: "codex", threadId: "target" })).toBeUndefined();
  expect(transport.listings.filter(page => page.archived)).toHaveLength(0);
});

it.each(["codex", undefined] as const)("resolves %s ownership independently of a failing startup read", async backend => {
  const { registry, client } = await fixture(false);
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  vi.spyOn(client, "listThreads").mockImplementation(async () => {
    started.resolve();
    await release.promise;
    throw new Error("Codex unavailable");
  });
  const claude = { source: "claude" as const, id: "other-owner", title: "Other owner",
    titleSource: "explicit" as const, linkedDirectories: [] };
  vi.spyOn(registry["claudeBackend"], "listThreads").mockResolvedValue([claude]);
  const startup = expect(registry.listThreads({ backend: "codex", forceRefresh: true,
    enrichDirectories: false, cacheOnlyArchivedMetadata: true, callerReason: "startup-provider-refresh",
  })).rejects.toThrow("Codex unavailable");
  await started.promise;
  const lookup = registry.resolveThread({ backend, threadId: claude.id });
  try {
    await flushAsync();
  } finally {
    release.resolve();
  }
  await startup;
  expect((await lookup)?.source).toBe(backend ? undefined : "claude");
});

it("keeps a cached display bound when a full passive inventory follows a retained point lookup", async () => {
  const { client, registry, transport } = await fixture(true);
  const schedule = vi.spyOn(client, "scheduleArchivedThreadMetadataRefresh");
  const display = new ArchiveDisplayDemand();
  const params = { backend: "codex" as const, enrichDirectories: false, cacheOnlyArchivedMetadata: true };
  await registry.listThreads({ ...params, archiveDisplay: display });
  expect(await registry.resolveThread({ backend: "codex", threadId: "missing" })).toBeUndefined();
  await registry.listThreads(params);
  expect(transport.listings.filter(page => page.archived)).toHaveLength(0);
  display.request("federation-navigation-query");
  await Promise.resolve();
  expect(schedule).toHaveBeenCalledTimes(1);
  await transport.whenListing(true);
  expect(transport.listings.filter(page => page.archived)).toHaveLength(1);
});
