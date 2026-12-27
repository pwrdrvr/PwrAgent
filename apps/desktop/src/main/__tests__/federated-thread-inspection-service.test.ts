import { describe, expect, it, vi } from "vitest";
import type {
  NavigationSelectedDetailRequest,
  NavigationThreadSummary,
} from "@pwragent/shared/contracts/navigation";
import type { DesktopFederationRuntime } from "../federation/federation-runtime";
import { createFederatedThreadInspectionHandler } from "../federation/federated-thread-inspection-service";

const threadId = "019fdc10-799b-7540-8884-87899f896ebc";

function buildRuntime(params: {
  peers: Array<{
    instanceId: string;
    label: string;
    ownsThread?: boolean;
    capabilities?: Array<
      "thread_navigation" | "thread_detail" | "turn_control"
    >;
  }>;
}) {
  const readFixtureSummary = vi.fn(
    async (): Promise<NavigationThreadSummary | undefined> => undefined,
  );
  const backends = new Map(
    params.peers.map((peer) => {
      const thread = {
        source: "codex" as const,
        id: threadId,
        title: "Remote collector result",
        linkedDirectories: [],
      };
      const resolveThread = vi.fn(async () =>
        peer.ownsThread ? { thread } : {},
      );
      const readThread = vi.fn(async () => ({
        backend: "codex" as const,
        fetchedAt: 2_000,
        threadId,
        replay: {
          entries: [],
          messages: [],
          lastAssistantMessage: "Sanitized result",
          pagination: {
            supportsPagination: false,
            hasPreviousPage: false,
          },
          threadStatus: "idle" as const,
        },
        threadStatus: "idle" as const,
      }));
      const listThreads = vi.fn(async () => ({
        backend: "codex" as const,
        fetchedAt: 2_000,
        threads: [],
      }));
      const readThreadMetadata = vi.fn(async () => peer.ownsThread ? {
        thread: { ...thread, titleSource: "explicit", inbox: { inInbox: false } }, pending: false, archived: false,
        assertCurrent: () => {},
      } : { thread: undefined, assertCurrent: () => {} });
      return [peer.instanceId, { listThreads, readThread, resolveThread, readThreadMetadata }] as const;
    }),
  );
  const selectedDetail = vi.fn<DesktopFederationRuntime["remoteNavigationSelectedDetail"]>(async (_target, request) => {
    const thread = await readFixtureSummary();
    return { protocol: 2, ref: request.ref, revision: "fixture", readiness: "ready", identity: thread ? "present" : "unresolved", thread };
  });
  const runtime = {
    remoteNavigationSelectedDetail: selectedDetail,
    connectedPeerTargets: () =>
      params.peers.map((peer) => ({
        target: { scope: "remote" as const, instanceId: peer.instanceId },
        label: peer.label,
        capabilities:
          peer.capabilities ?? ["thread_navigation", "thread_detail"],
      })),
    remoteBackend: (target: { instanceId: string }) =>
      backends.get(target.instanceId),
    remoteThreadSummaries: vi.fn(() => { throw new Error("Legacy navigation cache is forbidden"); }),
  } as unknown as DesktopFederationRuntime;
  return { backends, runtime, readFixtureSummary, selectedDetail };
}

describe("federated thread inspection service", () => {
  it("discovers an owning peer and reads its transcript without instanceId", async () => {
    const { backends, runtime } = buildRuntime({
      peers: [
        { instanceId: "pwr_other", label: "Other Mac" },
        {
          instanceId: "pwr_owner",
          label: "Owner Mac",
          ownsThread: true,
        },
      ],
    });
    const rememberRemoteThreadTarget = vi.fn(async (target) => target);
    const handler = createFederatedThreadInspectionHandler({
      runtime: () => runtime,
      targetStore: {
        listRemoteThreadTargets: vi.fn(async () => []),
        rememberRemoteThreadTarget,
      },
    });

    await expect(handler({
      backend: "codex",
      threadId,
      limit: 10,
      includeTurns: true,
    })).resolves.toMatchObject({
      instanceId: "pwr_owner",
      instanceLabel: "Owner Mac",
      thread: { id: threadId },
      read: {
        threadId,
        threadStatus: "idle",
      },
    });
    expect(backends.get("pwr_owner")?.readThread).toHaveBeenCalledWith({
      backend: "codex",
      threadId,
      includeTurns: true,
      limit: 10,
      viewOnly: true,
    });
    expect(rememberRemoteThreadTarget).toHaveBeenCalledWith({
      backend: "codex",
      instanceId: "pwr_owner",
      instanceLabel: "Owner Mac",
      threadId,
    });
  });

  it("routes directly to an explicit instance", async () => {
    const { backends, runtime } = buildRuntime({
      peers: [
        { instanceId: "pwr_other", label: "Other Mac" },
        {
          instanceId: "pwr_owner",
          label: "Owner Mac",
          ownsThread: true,
        },
      ],
    });
    const handler = createFederatedThreadInspectionHandler({
      runtime: () => runtime,
    });

    await expect(handler({
      backend: "codex",
      threadId,
      instanceId: "pwr_owner",
      kind: "metadata",
    })).resolves.toMatchObject({ instanceId: "pwr_owner" });
    expect(backends.get("pwr_other")?.resolveThread).not.toHaveBeenCalled();
    expect(backends.get("pwr_owner")?.readThreadMetadata).toHaveBeenCalledOnce();
    expect(backends.get("pwr_owner")?.readThread).not.toHaveBeenCalled();
  });

  it("includes the enriched owner navigation summary when available", async () => {
    const { runtime, readFixtureSummary, selectedDetail } = buildRuntime({
      peers: [{
        instanceId: "pwr_owner",
        label: "Owner Mac",
        ownsThread: true,
      }],
    });
    readFixtureSummary.mockResolvedValue({
      source: "codex",
      id: threadId,
      title: "Remote collector result",
      titleSource: "explicit",
      linkedDirectories: [],
      inbox: { inInbox: false },
      agent: {
        name: "Collector",
        instructionLineCount: 1,
        instructionsTooLong: false,
        updatedAt: 1_000,
      },
      prs: [{
        provider: "github.com",
        org: "pwrdrvr",
        repo: "PwrAgent",
        number: 1317,
        state: "passing",
        url: "https://github.com/pwrdrvr/PwrAgent/pull/1317",
      }],
    });
    const handler = createFederatedThreadInspectionHandler({
      runtime: () => runtime,
    });

    await expect(handler({
      backend: "codex",
      threadId,
      instanceId: "pwr_owner",
      limit: 10,
      includeTurns: true,
    })).resolves.toMatchObject({
      summary: {
        id: threadId,
        agent: { name: "Collector" },
        prs: [{ number: 1317 }],
      },
    });
    expect(selectedDetail).toHaveBeenCalledWith({ scope: "remote", instanceId: "pwr_owner" }, {
      protocol: 2, ref: { backend: "codex", threadId, ownerInstanceId: "pwr_owner" },
      federationTarget: { scope: "remote", instanceId: "pwr_owner" },
    }, expect.objectContaining({ signal: expect.any(AbortSignal), deadlineAt: expect.any(Number) }));
    expect(runtime.remoteThreadSummaries).not.toHaveBeenCalled();
  });

  it("requires thread_detail on the owning peer", async () => {
    const { runtime } = buildRuntime({
      peers: [
        {
          instanceId: "pwr_navigation_only",
          label: "Navigation-only Mac",
          ownsThread: true,
          capabilities: ["thread_navigation"],
        },
      ],
    });
    const handler = createFederatedThreadInspectionHandler({
      runtime: () => runtime,
    });

    await expect(handler({
      backend: "codex",
      threadId,
      limit: 10,
      includeTurns: true,
    })).rejects.toThrow(
      "owns thread 019fdc10-799b-7540-8884-87899f896ebc but does not grant thread_detail",
    );
  });

  it.each(["owner", "thread"])("rejects selected detail with a mismatched %s before reading a transcript", async (mismatch) => {
    const { runtime, backends, selectedDetail } = buildRuntime({ peers: [{ instanceId: "pwr_owner", label: "Owner", ownsThread: true }] });
    selectedDetail.mockResolvedValueOnce({ protocol: 2, revision: "wrong", readiness: "ready", identity: "present",
      ref: { backend: "codex", threadId, ownerInstanceId: mismatch === "owner" ? "another-owner" : "pwr_owner" },
      thread: { source: "codex", id: mismatch === "thread" ? "another-thread" : threadId, title: "Wrong result",
        titleSource: "explicit", linkedDirectories: [], inbox: { inInbox: false } },
    });
    const handler = createFederatedThreadInspectionHandler({ runtime: () => runtime });
    await expect(handler({ backend: "codex", threadId, instanceId: "pwr_owner", limit: 10, includeTurns: true }))
      .rejects.toThrow("does not match the requested thread owner");
    expect(backends.get("pwr_owner")?.readThread).not.toHaveBeenCalled();
    expect(runtime.remoteThreadSummaries).not.toHaveBeenCalled();
  });

  it.each([undefined, 3_000])("resolves an archived thread on its explicit remote owner (archive timestamp: %s)", async (archivedAt) => {
    const archivedThread = {
      source: "codex" as const,
      id: threadId,
      title: "Archived collector result",
      ...(archivedAt !== undefined ? { archivedAt } : {}),
      linkedDirectories: [],
    };
    const listThreads = vi.fn();
    const lookupArchivedThreads = vi.fn(async () => ({ threads: [archivedThread] }));
    const readThread = vi.fn(async () => ({
      backend: "codex" as const,
      fetchedAt: 2_000,
      threadId,
      replay: {
        entries: [],
        messages: [],
        pagination: {
          supportsPagination: false,
          hasPreviousPage: false,
        },
        threadStatus: "idle" as const,
      },
      threadStatus: "idle" as const,
    }));
    const runtime = {
      remoteNavigationSelectedDetail: vi.fn(async (_target, request: NavigationSelectedDetailRequest) => ({
        protocol: 2, ref: request.ref, revision: "fixture", readiness: "ready", identity: "archived",
      })),
      connectedPeerTargets: () => [{
        target: { scope: "remote" as const, instanceId: "pwr_owner" },
        label: "Owner Mac",
        capabilities: ["thread_navigation", "thread_detail"],
      }],
      remoteBackend: () => ({
        resolveThread: vi.fn(async () => ({})),
        lookupArchivedThreads,
        listThreads,
        readThread,
      }),
    } as unknown as DesktopFederationRuntime;
    const handler = createFederatedThreadInspectionHandler({
      runtime: () => runtime,
    });

    await expect(handler({
      backend: "codex",
      threadId,
      instanceId: "pwr_owner",
      limit: 10,
      includeTurns: true,
    })).resolves.toMatchObject({
      instanceId: "pwr_owner",
      archived: true,
      thread: { id: threadId },
    });
    expect(listThreads).not.toHaveBeenCalled();
    expect(lookupArchivedThreads).toHaveBeenCalledWith({
      backend: "codex",
      threadIds: [threadId],
    }, {
      deadlineAt: expect.any(Number),
    });
  });

  it("returns peer_unavailable for a remembered disconnected owner", async () => {
    const runtime = {
      connectedPeerTargets: () => [],
      health: vi.fn(async () => ({ peers: [] })),
    } as unknown as DesktopFederationRuntime;
    const handler = createFederatedThreadInspectionHandler({
      runtime: () => runtime,
      targetStore: {
        listRemoteThreadTargets: vi.fn(async () => [{
          instanceId: "pwr_offline",
          instanceLabel: "Offline Mac",
          backend: "codex" as const,
          threadId,
          firstSeenAt: 1_000,
          lastSeenAt: 2_000,
        }]),
        rememberRemoteThreadTarget: vi.fn(),
      },
    });

    await expect(handler({
      backend: "codex",
      threadId,
      limit: 10,
      includeTurns: true,
    })).rejects.toMatchObject({
      code: "peer_unavailable",
      message: expect.stringContaining("Offline Mac"),
    });
  });
});
