import { describe, expect, it, vi } from "vitest";
import type { DesktopFederationRuntime } from "../federation/federation-runtime";
import { createFederatedThreadMutationHandler } from "../federation/federated-thread-mutation-service";

describe("federated thread mutation service", () => {
  it("routes every requested mutation to the owning peer", async () => {
    const thread = {
      source: "codex" as const,
      id: "remote-thread",
      title: "Remote thread",
      linkedDirectories: [],
    };
    const backend = {
      resolveThread: vi.fn(async () => ({ thread })),
      renameThread: vi.fn(async (request) => request),
      setThreadModelSettings: vi.fn(async (request) => request),
      setThreadExecutionMode: vi.fn(async (request) => request),
    };
    const runtime = {
      connectedPeerTargets: () => [{
        target: { scope: "remote" as const, instanceId: "pwr_owner" },
        label: "Owner Mac",
        capabilities: ["thread_navigation", "turn_control"],
      }],
      remoteBackend: () => backend,
    } as unknown as DesktopFederationRuntime;
    const handler = createFederatedThreadMutationHandler({
      runtime: () => runtime,
    });

    await expect(handler({
      backend: "codex",
      threadId: "remote-thread",
      title: "Renamed remotely",
      modelSettings: { model: "gpt-5.6", fastMode: true },
      executionMode: "full-access",
      dryRun: false,
    })).resolves.toEqual({
      instanceId: "pwr_owner",
      instanceLabel: "Owner Mac",
    });
    expect(backend.renameThread).toHaveBeenCalledWith({
      backend: "codex",
      threadId: "remote-thread",
      name: "Renamed remotely",
    });
    expect(backend.setThreadModelSettings).toHaveBeenCalledWith({
      backend: "codex",
      threadId: "remote-thread",
      model: "gpt-5.6",
      fastMode: true,
    });
    expect(backend.setThreadExecutionMode).toHaveBeenCalledWith({
      backend: "codex",
      threadId: "remote-thread",
      executionMode: "full-access",
    });
  });

  it("resolves and validates a remote dry run without mutating it", async () => {
    const backend = {
      resolveThread: vi.fn(async () => ({
        thread: {
          source: "codex" as const,
          id: "remote-thread",
          title: "Remote thread",
          linkedDirectories: [],
        },
      })),
      renameThread: vi.fn(),
      setThreadModelSettings: vi.fn(),
      setThreadExecutionMode: vi.fn(),
    };
    const runtime = {
      connectedPeerTargets: () => [{
        target: { scope: "remote" as const, instanceId: "pwr_owner" },
        label: "Owner Mac",
        capabilities: ["thread_navigation", "turn_control"],
      }],
      remoteBackend: () => backend,
    } as unknown as DesktopFederationRuntime;
    const handler = createFederatedThreadMutationHandler({
      runtime: () => runtime,
    });

    await handler({
      backend: "codex",
      threadId: "remote-thread",
      title: "Dry run",
      dryRun: true,
    });

    expect(backend.renameThread).not.toHaveBeenCalled();
  });

  describe("parent changes", () => {
    function setup(capabilities = ["thread_navigation", "thread_grouping", "thread_parent_mutation_v1"]) {
      const backend = {
        resolveThread: vi.fn(async () => ({ thread: {
          source: "codex" as const, id: "remote-thread", title: "Remote thread", linkedDirectories: [],
        } })),
        mutateThreadParentV1: vi.fn(async () => ({ ok: true as const, data: {} })),
        setThreadParent: vi.fn(),
        renameThread: vi.fn(),
      };
      const runtime = {
        connectedPeerTargets: () => [{
          target: { scope: "remote" as const, instanceId: "pwr_owner" }, label: "Owner Mac", capabilities,
        }],
        remoteBackend: vi.fn(() => backend),
      };
      return { backend, runtime, handler: createFederatedThreadMutationHandler({
        runtime: () => runtime as unknown as DesktopFederationRuntime,
      }) };
    }

    it.each([false, true])("sends parent changes and detach to the owner, including dryRun=%s", async (dryRun) => {
      const { backend, handler } = setup();
      expect(await handler({ backend: "codex", threadId: "remote-thread", instanceId: "pwr_owner",
        parentThreadId: "parent", parentBackend: "claude", dryRun }))
        .toEqual({ instanceId: "pwr_owner", instanceLabel: "Owner Mac" });
      expect(backend.mutateThreadParentV1).toHaveBeenLastCalledWith({
        backend: "codex", threadId: "remote-thread", parentThreadId: "parent", parentBackend: "claude", dryRun,
      });
      await handler({ backend: "codex", threadId: "remote-thread", parentThreadId: "parent", dryRun });
      expect(backend.mutateThreadParentV1).toHaveBeenLastCalledWith({
        backend: "codex", threadId: "remote-thread", parentThreadId: "parent", parentBackend: "codex", dryRun,
      });
      await handler({ backend: "codex", threadId: "remote-thread", detachFromParent: true, dryRun });
      expect(backend.mutateThreadParentV1).toHaveBeenLastCalledWith({
        backend: "codex", threadId: "remote-thread", detachFromParent: true, dryRun,
      });
      expect(backend.setThreadParent).not.toHaveBeenCalled();
    });

    it.each(["thread_grouping", "thread_parent_mutation_v1"])("refuses a peer without %s before changing any field", async (missing) => {
      const { backend, handler } = setup(["thread_navigation", "thread_grouping", "thread_parent_mutation_v1", "turn_control"]
        .filter((capability) => capability !== missing));
      await expect(handler({ backend: "codex", threadId: "remote-thread", parentThreadId: "parent",
        title: "Must stay unchanged", dryRun: false })).rejects.toThrow(missing);
      expect(backend.mutateThreadParentV1).not.toHaveBeenCalled();
      expect(backend.renameThread).not.toHaveBeenCalled();
      expect(backend.setThreadParent).not.toHaveBeenCalled();
    });

    it.each(["not_found", "invalid_arguments"] as const)("preserves owner refusal %s before other mutations", async (code) => {
      const { backend, handler } = setup(["thread_navigation", "thread_grouping", "thread_parent_mutation_v1", "turn_control"]);
      backend.mutateThreadParentV1.mockResolvedValueOnce({ ok: false, error: { code, message: "Owner refused parent" } } as never);
      await expect(handler({ backend: "codex", threadId: "remote-thread", parentThreadId: "parent",
        title: "Must stay unchanged", dryRun: false })).rejects.toMatchObject({ code, message: "Owner refused parent" });
      expect(backend.renameThread).not.toHaveBeenCalled();
    });

    it("keeps the selected owner when peers report the same thread id", async () => {
      const { backend, runtime, handler } = setup();
      const other = { ...backend, mutateThreadParentV1: vi.fn() };
      runtime.connectedPeerTargets = () => ["pwr_owner", "pwr_other"].map((instanceId) => ({
        target: { scope: "remote" as const, instanceId }, label: instanceId,
        capabilities: ["thread_navigation", "thread_grouping", "thread_parent_mutation_v1"],
      }));
      runtime.remoteBackend.mockImplementation((target?: { instanceId: string }) => target?.instanceId === "pwr_other" ? other : backend);
      await handler({ backend: "codex", threadId: "remote-thread", instanceId: "pwr_owner", detachFromParent: true, dryRun: false });
      expect(backend.mutateThreadParentV1).toHaveBeenCalledOnce();
      expect(other.mutateThreadParentV1).not.toHaveBeenCalled();
      await expect(handler({ backend: "codex", threadId: "remote-thread", detachFromParent: true, dryRun: false }))
        .rejects.toThrow(/multiple federation instances/);
      expect(backend.mutateThreadParentV1).toHaveBeenCalledOnce();
      expect(other.mutateThreadParentV1).not.toHaveBeenCalled();
    });
  });

  describe("archive, restore, pins, read state and project moves", () => {
    function peerOwning(
      threadStatus: "active" | "idle",
      options: {
        archivedAt?: number;
        updatedAt?: number;
        capabilities?: string[];
      } = {},
    ) {
      const backend = {
        lookupArchivedThreads: vi.fn(async () => ({ threads: options.archivedAt === undefined ? [] : [{
          source: "codex" as const, id: "remote-thread", title: "Remote thread", linkedDirectories: [],
        }] })),
        resolveThread: vi.fn(async () => ({
          thread: {
            source: "codex" as const,
            id: "remote-thread",
            title: "Remote thread",
            linkedDirectories: [],
            threadStatus,
            ...(options.archivedAt !== undefined
              ? { archivedAt: options.archivedAt }
              : {}),
            ...(options.updatedAt !== undefined
              ? { updatedAt: options.updatedAt }
              : {}),
          },
        })),
        renameThread: vi.fn(async (request) => request),
        archiveThread: vi.fn(async () => ({
          backend: "codex",
          threadId: "remote-thread",
          archivedAt: 1,
          cleanup: [],
        })),
        restoreThread: vi.fn(async () => ({
          backend: "codex",
          threadId: "remote-thread",
          restoredAt: 2,
        })),
        setThreadPin: vi.fn(async (request) => request),
        markThreadSeen: vi.fn(async (request) => request),
        handoffThreadWorkspace: vi.fn(async () => ({})),
        setThreadLock: vi.fn(async (request: { locked: boolean }) => ({
          backend: "codex",
          threadId: "remote-thread",
          ...(request.locked ? {} : {
            previousLock: { note: "Parked", lockedAt: 1, source: "operator" },
          }),
        })),
      };
      const target = { scope: "remote" as const, instanceId: "pwr_owner" };
      const runtime = {
        connectedPeerTargets: () => [{
          target,
          label: "Owner Mac",
          capabilities: options.capabilities ?? ["thread_navigation", "turn_control"],
        }],
        remoteBackend: () => backend,
        assertRemoteNavigationQueryProtocol: vi.fn(),
      };
      return {
        backend,
        runtime,
        target,
        handler: createFederatedThreadMutationHandler({
          runtime: () => runtime as unknown as DesktopFederationRuntime,
        }),
      };
    }

    it("archives on the peer that owns the thread", async () => {
      const { backend, handler } = peerOwning("idle");

      await handler({
        backend: "codex",
        threadId: "remote-thread",
        archive: true,
        dryRun: false,
      });

      expect(backend.archiveThread).toHaveBeenCalledWith({
        backend: "codex",
        threadId: "remote-thread",
        acceptsRefusal: true,
      });
    });

    it("forwards backgroundCleanup and reports cleanupPending on remote archive", async () => {
      const { backend, handler } = peerOwning("idle");
      backend.archiveThread.mockResolvedValueOnce({
        backend: "codex",
        threadId: "remote-thread",
        archivedAt: 1,
        cleanup: [],
        cleanupPending: true,
      } as never);

      await expect(handler({
        backend: "codex",
        threadId: "remote-thread",
        archive: true,
        backgroundCleanup: true,
        dryRun: false,
      })).resolves.toEqual({
        instanceId: "pwr_owner",
        instanceLabel: "Owner Mac",
        cleanupPending: true,
      });

      expect(backend.archiveThread).toHaveBeenCalledWith({
        backend: "codex",
        threadId: "remote-thread",
        acceptsRefusal: true,
        backgroundCleanup: true,
      });
    });

    it("maps a peer busy refusal on remote archive to forbidden with framing", async () => {
      const { backend, handler } = peerOwning("idle");
      backend.archiveThread.mockResolvedValueOnce({
        backend: "codex",
        threadId: "remote-thread",
        archivedAt: 0,
        cleanup: [],
        refusal: "queued",
      } as never);

      await expect(handler({
        backend: "codex",
        threadId: "remote-thread",
        archive: true,
        backgroundCleanup: true,
        dryRun: false,
      })).rejects.toMatchObject({
        code: "forbidden",
        message: expect.stringContaining("Thread codex:remote-thread on Owner Mac was not archived:"),
      });
    });

    it("refuses a peer's thread with a turn running, as it does locally", async () => {
      const { backend, handler } = peerOwning("active");

      await expect(handler({
        backend: "codex",
        threadId: "remote-thread",
        archive: true,
        dryRun: true,
      })).rejects.toMatchObject({ code: "forbidden" });
      expect(backend.archiveThread).not.toHaveBeenCalled();
    });

    it("restores an archived thread on its owner, and only an archived one", async () => {
      const archived = peerOwning("idle", { archivedAt: 1_000 });
      const live = peerOwning("idle");

      await archived.handler({
        backend: "codex",
        threadId: "remote-thread",
        archive: false,
        dryRun: false,
      });
      await expect(live.handler({
        backend: "codex",
        threadId: "remote-thread",
        archive: false,
        dryRun: false,
      })).rejects.toMatchObject({ code: "invalid_arguments" });
      await expect(archived.handler({
        backend: "codex",
        threadId: "remote-thread",
        archive: true,
        dryRun: false,
      })).rejects.toMatchObject({ code: "invalid_arguments" });

      expect(archived.backend.restoreThread).toHaveBeenCalledWith({
        backend: "codex",
        threadId: "remote-thread",
      });
      expect(live.backend.restoreThread).not.toHaveBeenCalled();
      expect(archived.backend.archiveThread).not.toHaveBeenCalled();
    });

    it("sends the operator to Settings when the peer is too old to restore", async () => {
      const { backend, handler } = peerOwning("idle", { archivedAt: 1_000 });
      backend.restoreThread.mockRejectedValueOnce(
        Object.assign(new Error("Unknown method backend.restoreThread"), {
          code: "method_not_found",
        }),
      );

      await expect(handler({
        backend: "codex",
        threadId: "remote-thread",
        archive: false,
        dryRun: false,
      })).rejects.toMatchObject({
        code: "invalid_arguments",
        message: expect.stringContaining("Settings → Archived Threads"),
      });
    });

    it("pre-flight validates federated settled capability and active turn on dryRun and avoids partial lock on refusal", async () => {
      // Missing setThreadSettledV1 must fail on dryRun without mutating.
      const olderPeer = peerOwning("idle");
      await expect(olderPeer.handler({
        backend: "codex",
        threadId: "remote-thread",
        settled: true,
        dryRun: true,
      })).rejects.toMatchObject({
        code: "invalid_arguments",
        message: expect.stringContaining("too old to settle"),
      });

      // Active peer thread must fail on dryRun when settled=true.
      const busyPeer = peerOwning("active");
      (busyPeer.backend as unknown as { setThreadSettledV1?: unknown }).setThreadSettledV1 = vi.fn(async () => ({
        backend: "codex",
        threadId: "remote-thread",
        settled: true,
      }));
      await expect(busyPeer.handler({
        backend: "codex",
        threadId: "remote-thread",
        locked: true,
        settled: true,
        dryRun: true,
      })).rejects.toMatchObject({
        code: "invalid_arguments",
        message: expect.stringContaining("running"),
      });
      expect(busyPeer.backend.setThreadLock).not.toHaveBeenCalled();

      // Combined { locked: true, settled: true } refusal from peer must not apply lock.
      const refusingPeer = peerOwning("idle");
      const setThreadSettledV1 = vi.fn(async () => ({
        backend: "codex",
        threadId: "remote-thread",
        refusal: "subthread-working",
      }));
      (refusingPeer.backend as unknown as { setThreadSettledV1?: unknown }).setThreadSettledV1 = setThreadSettledV1;
      await expect(refusingPeer.handler({
        backend: "codex",
        threadId: "remote-thread",
        locked: true,
        settled: true,
        dryRun: false,
      })).rejects.toMatchObject({
        code: "invalid_arguments",
        message: expect.stringContaining("subthread-working"),
      });
      expect(setThreadSettledV1).toHaveBeenCalledOnce();
      expect(refusingPeer.backend.setThreadLock).not.toHaveBeenCalled();
    });

    it("pins and marks read on a peer that grants navigation alone", async () => {
      // Pin and read state are the owner's browse-level calls: asking for
      // turn control too would refuse a peer that allows exactly these.
      const { backend, handler, runtime, target } = peerOwning("idle", {
        updatedAt: 5_000,
        capabilities: ["thread_navigation"],
      });

      await handler({
        backend: "codex",
        threadId: "remote-thread",
        pinned: true,
        unread: true,
        dryRun: false,
      });

      expect(runtime.assertRemoteNavigationQueryProtocol)
        .toHaveBeenCalledWith(target);
      expect(backend.setThreadPin).toHaveBeenCalledWith({
        backend: "codex",
        threadId: "remote-thread",
        pinned: true,
      });
      expect(backend.markThreadSeen).toHaveBeenCalledWith({
        backend: "codex",
        threadId: "remote-thread",
        seenUpdatedAt: 4_999,
      });
    });

    it("still needs turn control for an archive", async () => {
      const { backend, handler } = peerOwning("idle", {
        capabilities: ["thread_navigation"],
      });

      await expect(handler({
        backend: "codex",
        threadId: "remote-thread",
        archive: true,
        dryRun: false,
      })).rejects.toThrow("does not grant turn_control");
      expect(backend.archiveThread).not.toHaveBeenCalled();
      expect(backend.lookupArchivedThreads).not.toHaveBeenCalled();
    });

    it("moves on the peer before anything else changes", async () => {
      // The destination path only means something on the peer's own disk,
      // so the peer is the one that checks it - and a refusal there must not
      // leave the rename below already applied.
      const { backend, handler } = peerOwning("idle");
      backend.handoffThreadWorkspace.mockRejectedValueOnce(
        new Error("Move to Project requires an existing directory."),
      );

      await expect(handler({
        backend: "codex",
        threadId: "remote-thread",
        projectPath: "/Users/studio/repos/app",
        title: "Moved",
        dryRun: false,
      })).rejects.toThrow("requires an existing directory");
      expect(backend.handoffThreadWorkspace).toHaveBeenCalledWith({
        backend: "codex",
        threadId: "remote-thread",
        direction: "to-project",
        targetPath: "/Users/studio/repos/app",
      });
      expect(backend.renameThread).not.toHaveBeenCalled();
    });

    it("locks the peer's thread again with its note when an unlock's move is refused", async () => {
      const { backend, handler } = peerOwning("idle");
      backend.handoffThreadWorkspace.mockRejectedValueOnce(
        new Error("Move to Project requires an existing directory."),
      );

      await expect(handler({
        backend: "codex",
        threadId: "remote-thread",
        locked: false,
        projectPath: "/Users/studio/repos/app",
        dryRun: false,
      })).rejects.toThrow("requires an existing directory");
      expect(backend.setThreadLock.mock.calls.map(([request]) => request)).toEqual([
        { backend: "codex", threadId: "remote-thread", locked: false },
        { backend: "codex", threadId: "remote-thread", locked: true, note: "Parked" },
      ]);
    });
  });
});
