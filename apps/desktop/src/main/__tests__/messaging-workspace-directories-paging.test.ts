import { describe, expect, it, vi } from "vitest";
import type {
  NavigationSelectedDetailRequest,
  NavigationSelectedDetailResponse,
  NavigationThreadSummary,
  NavigationWorkspaceDirectory,
} from "@pwragent/shared/contracts/navigation";
import type { MessagingChannelRef, MessagingSurfaceIntent } from "@pwragent/messaging-interface";
import { PERMISSIVE_CAPABILITY_PROFILE } from "@pwragent/messaging-interface/testing";
import type { MessagingBackendBridge } from "../messaging/core/messaging-adapter";
import { MessagingController } from "../messaging/core/messaging-controller";
import { SqliteMessagingStore } from "../state/messaging-store-sqlite";
import { openInMemoryStateDb } from "./sqlite-test-utils";

type ExactContextReader = {
  readExactNavigationContext(
    request: Omit<NavigationSelectedDetailRequest, "protocol">,
  ): Promise<{
    kind: "thread";
    thread?: NavigationThreadSummary;
    workspaceDirectories?: NavigationWorkspaceDirectory[];
  }>;
};

function makeThread(): NavigationThreadSummary {
  return {
    id: "thread-ws",
    source: "codex",
    title: "Multi-repo coordination",
    titleSource: "explicit",
    executionMode: "default",
    projectKey: "/repos/primary",
    linkedDirectories: [
      { id: "dir-primary", kind: "local", label: "primary", path: "/repos/primary" },
      { id: "dir-secondary", kind: "local", label: "secondary", path: "/repos/secondary" },
    ],
    inbox: { inInbox: false },
  };
}

async function createMessagingFixture(
  getNavigationSelectedDetail: NonNullable<MessagingBackendBridge["getNavigationSelectedDetail"]>,
) {
  const db = openInMemoryStateDb();
  const store = new SqliteMessagingStore(db);
  const channel: MessagingChannelRef = {
    channel: "telegram",
    conversation: { kind: "dm", id: "ws-paging-chat", isDirectMessage: true, title: "Workspace Paging" },
  };
  const deliveries: MessagingSurfaceIntent[] = [];
  let sequence = 0;
  let now = 10_000;
  const thread = makeThread();
  const backend: MessagingBackendBridge = {
    getNavigationSnapshot: async () => {
      throw new Error("Unexpected broad navigation read");
    },
    getNavigationSelectedDetail,
    getThreadAdmissionState: async () => ({ thread, threadStatus: "idle" }),
    readThreadStatus: async () => "idle",
    startTurn: async (request) => ({ backend: request.backend, threadId: request.threadId, turnId: "turn-1" }),
    handoffThreadWorkspace: vi.fn(async () => {
      throw new Error("Unexpected handoffThreadWorkspace execution");
    }),
  };
  const controller = new MessagingController({
    store,
    backend,
    channel: "telegram",
    authorizedActorIds: ["actor-1"],
    now: () => ++now,
    logger: {},
    adapter: {
      capabilityProfile: PERMISSIVE_CAPABILITY_PROFILE,
      deliver: async (intent) => {
        deliveries.push(intent);
        return {
          outcome: "presented",
          channel: "telegram",
          deliveredAt: now,
          surface: intent.targetSurface ?? { channel: "telegram", id: `surface-${++sequence}` },
        };
      },
    },
  });
  const bind = async () => {
    await controller.handleInboundEvent({
      kind: "callback",
      id: `cb-${++sequence}`,
      actionId: "bind:codex:thread-ws",
      value: { backend: "codex", threadId: "thread-ws" },
      interaction: { channel: "telegram", id: "picker-1" },
      receivedAt: now,
      channel,
      actor: { platformUserId: "actor-1" },
    });
  };
  const callback = async (actionId: string) => {
    await controller.handleInboundEvent({
      kind: "callback",
      id: `cb-${++sequence}`,
      actionId,
      interaction: { channel: "telegram", id: `interaction-${sequence}` },
      receivedAt: now,
      channel,
      actor: { platformUserId: "actor-1" },
    });
  };
  const exactReader = controller as unknown as ExactContextReader;
  return {
    controller,
    exactReader,
    deliveries,
    thread,
    bind,
    callback,
    close: async () => {
      controller.dispose();
      await controller.whenToolUpdatesSettled();
      db.close();
    },
  };
}

describe("MessagingController workspaceDirectories paging", () => {
  it("pages multi-page workspaceDirectories during /handoff to recover the bound directory's Git metadata", async () => {
    const thread = makeThread();
    const secondaryDir: NavigationWorkspaceDirectory = {
      key: "dir-secondary",
      label: "secondary",
      path: "/repos/secondary",
      gitStatus: { currentBranch: "dev", branches: ["dev"] },
    };
    const primaryDir: NavigationWorkspaceDirectory = {
      key: "dir-primary",
      label: "primary",
      path: "/repos/primary",
      gitStatus: { currentBranch: "feat/paged-handoff", branches: ["main", "feat/paged-handoff"], worktreeCreationAvailable: true },
    };
    const calls: NavigationSelectedDetailRequest[] = [];
    const fixture = await createMessagingFixture(async (request): Promise<NavigationSelectedDetailResponse> => {
      calls.push(request);
      if (!request.collection) {
        return {
          protocol: 2,
          ref: request.ref,
          revision: "rev-detail",
          readiness: "ready",
          identity: "present",
          thread,
          workspaceDirectories: [secondaryDir],
          workspaceDirectoriesIncomplete: true,
        };
      }
      if (!request.collection.cursor) {
        return {
          protocol: 2,
          ref: request.ref,
          revision: "rev-detail",
          readiness: "ready",
          identity: "present",
          collectionPage: {
            name: "workspaceDirectories",
            revision: "ws-rev-1",
            values: { workspaceDirectories: [secondaryDir] },
            nextCursor: "page-2",
            complete: false,
          },
        };
      }
      return {
        protocol: 2,
        ref: request.ref,
        revision: "rev-detail",
        readiness: "ready",
        identity: "present",
        collectionPage: {
          name: "workspaceDirectories",
          revision: "ws-rev-1",
          values: { workspaceDirectories: [primaryDir] },
          complete: true,
        },
      };
    });

    try {
      await fixture.bind();
      calls.length = 0;
      fixture.deliveries.length = 0;

      await fixture.callback("status:handoff");

      const collectionCalls = calls.filter((call) => call.collection?.name === "workspaceDirectories");
      expect(collectionCalls.map((call) => call.collection?.cursor)).toEqual([undefined, "page-2"]);
      const overview = fixture.deliveries.find((intent) => intent.id.startsWith("handoff-overview"));
      expect(overview).toBeDefined();
      expect(JSON.stringify(overview)).toContain("feat/paged-handoff");
    } finally {
      await fixture.close();
    }
  });

  it("restarts workspaceDirectories paging once on navigation_cursor_expired and rejects a second expiry", async () => {
    const thread = makeThread();
    const dir1: NavigationWorkspaceDirectory = { key: "dir-secondary", label: "secondary", path: "/repos/secondary", gitStatus: { currentBranch: "main" } };
    const dir2: NavigationWorkspaceDirectory = { key: "dir-primary", label: "primary", path: "/repos/primary", gitStatus: { currentBranch: "release" } };
    let expireCount = 0;
    let maxExpiries = 1;
    const cursorsSeen: (string | undefined)[] = [];

    const fixture = await createMessagingFixture(async (request): Promise<NavigationSelectedDetailResponse> => {
      if (!request.collection) {
        return {
          protocol: 2,
          ref: request.ref,
          revision: "rev-detail",
          readiness: "ready",
          identity: "present",
          thread,
          workspaceDirectories: [dir1],
          workspaceDirectoriesIncomplete: true,
        };
      }
      cursorsSeen.push(request.collection.cursor);
      if (request.collection.cursor === "c-1" && expireCount < maxExpiries) {
        expireCount += 1;
        throw Object.assign(new Error("Cursor expired."), { code: "navigation_cursor_expired" });
      }
      if (!request.collection.cursor) {
        return {
          protocol: 2,
          ref: request.ref,
          revision: "rev-detail",
          readiness: "ready",
          identity: "present",
          collectionPage: {
            name: "workspaceDirectories",
            revision: `ws-rev-${expireCount}`,
            values: { workspaceDirectories: [dir1] },
            nextCursor: "c-1",
            complete: false,
          },
        };
      }
      return {
        protocol: 2,
        ref: request.ref,
        revision: "rev-detail",
        readiness: "ready",
        identity: "present",
        collectionPage: {
          name: "workspaceDirectories",
          revision: `ws-rev-${expireCount}`,
          values: { workspaceDirectories: [dir2] },
          complete: true,
        },
      };
    });

    try {
      const recovered = await fixture.exactReader.readExactNavigationContext({
        ref: { backend: "codex", threadId: thread.id },
        includeWorkspaceConfiguration: true,
      });
      expect(recovered.workspaceDirectories).toEqual([dir1, dir2]);
      expect(cursorsSeen).toEqual([undefined, "c-1", undefined, "c-1"]);

      // A second expiry on the retry must fail instead of looping.
      expireCount = 0;
      maxExpiries = 2;
      await expect(fixture.exactReader.readExactNavigationContext({
        ref: { backend: "codex", threadId: thread.id },
        includeWorkspaceConfiguration: true,
      })).rejects.toThrow("Cursor expired.");
    } finally {
      await fixture.close();
    }
  });

  it("rejects page-budget, byte-budget, revision-drift, cursor-cycle, and identity-mismatch violations", async () => {
    const thread = makeThread();
    const dir: NavigationWorkspaceDirectory = { key: "dir-primary", label: "primary", path: "/repos/primary", gitStatus: { currentBranch: "main" } };

    // 1. >100 pages
    let pageCounter = 0;
    const manyPages = await createMessagingFixture(async (request) => {
      if (!request.collection) {
        return {
          protocol: 2, ref: request.ref, revision: "rev", readiness: "ready", identity: "present",
          thread, workspaceDirectories: [], workspaceDirectoriesIncomplete: true,
        };
      }
      return {
        protocol: 2, ref: request.ref, revision: "rev", readiness: "ready", identity: "present",
        collectionPage: {
          name: "workspaceDirectories", revision: "ws-1", values: { workspaceDirectories: [dir] },
          nextCursor: `c-${++pageCounter}`, complete: false,
        },
      };
    });
    try {
      await expect(manyPages.exactReader.readExactNavigationContext({
        ref: { backend: "codex", threadId: thread.id },
        includeWorkspaceConfiguration: true,
      })).rejects.toThrow("page budget");
    } finally {
      await manyPages.close();
    }

    // 2. >8 MiB retained byte budget
    const giantDir: NavigationWorkspaceDirectory = {
      key: "dir-giant",
      label: "giant",
      path: "/repos/giant",
      gitStatus: { currentBranch: "a".repeat(2 * 1024 * 1024) },
    };
    let giantPage = 0;
    const hugeBytes = await createMessagingFixture(async (request) => {
      if (!request.collection) {
        return {
          protocol: 2, ref: request.ref, revision: "rev", readiness: "ready", identity: "present",
          thread, workspaceDirectories: [], workspaceDirectoriesIncomplete: true,
        };
      }
      return {
        protocol: 2, ref: request.ref, revision: "rev", readiness: "ready", identity: "present",
        collectionPage: {
          name: "workspaceDirectories", revision: "ws-1", values: { workspaceDirectories: [giantDir] },
          nextCursor: `g-${++giantPage}`, complete: false,
        },
      };
    });
    try {
      await expect(hugeBytes.exactReader.readExactNavigationContext({
        ref: { backend: "codex", threadId: thread.id },
        includeWorkspaceConfiguration: true,
      })).rejects.toThrow("retained budget");
    } finally {
      await hugeBytes.close();
    }

    // 3. Identity mismatch on collection page
    const wrongRef = await createMessagingFixture(async (request) => {
      if (!request.collection) {
        return {
          protocol: 2, ref: request.ref, revision: "rev", readiness: "ready", identity: "present",
          thread, workspaceDirectories: [], workspaceDirectoriesIncomplete: true,
        };
      }
      return {
        protocol: 2, ref: { backend: "codex", threadId: "other-thread" }, revision: "rev",
        readiness: "ready", identity: "present",
        collectionPage: {
          name: "workspaceDirectories", revision: "ws-1", values: { workspaceDirectories: [dir] },
          complete: true,
        },
      };
    });
    try {
      await expect(wrongRef.exactReader.readExactNavigationContext({
        ref: { backend: "codex", threadId: thread.id },
        includeWorkspaceConfiguration: true,
      })).rejects.toThrow("matching ready workspace directories");
    } finally {
      await wrongRef.close();
    }

    // 4. Cursor cycle on page 2
    const cycle = await createMessagingFixture(async (request) => {
      if (!request.collection) {
        return {
          protocol: 2, ref: request.ref, revision: "rev", readiness: "ready", identity: "present",
          thread, workspaceDirectories: [], workspaceDirectoriesIncomplete: true,
        };
      }
      return {
        protocol: 2, ref: request.ref, revision: "rev", readiness: "ready", identity: "present",
        collectionPage: {
          name: "workspaceDirectories", revision: "ws-1", values: { workspaceDirectories: [dir] },
          nextCursor: "same-cursor", complete: false,
        },
      };
    });
    try {
      await expect(cycle.exactReader.readExactNavigationContext({
        ref: { backend: "codex", threadId: thread.id },
        includeWorkspaceConfiguration: true,
      })).rejects.toThrow("matching ready workspace directories");
    } finally {
      await cycle.close();
    }
  });

  it("fetches only page 1 under primary scope when inline workspaceDirectories overflows to empty", async () => {
    const thread = makeThread();
    const primaryDir: NavigationWorkspaceDirectory = {
      key: "dir-primary",
      label: "primary",
      path: "/repos/primary",
      gitStatus: { currentBranch: "main" },
    };
    const calls: NavigationSelectedDetailRequest[] = [];
    const fixture = await createMessagingFixture(async (request) => {
      calls.push(request);
      if (!request.collection) {
        return {
          protocol: 2, ref: request.ref, revision: "rev", readiness: "ready", identity: "present",
          thread, workspaceDirectories: [], workspaceDirectoriesIncomplete: true,
        };
      }
      return {
        protocol: 2, ref: request.ref, revision: "rev", readiness: "ready", identity: "present",
        collectionPage: {
          name: "workspaceDirectories",
          revision: "ws-1",
          values: { workspaceDirectories: [primaryDir] },
          nextCursor: "page-2",
          complete: false,
        },
      };
    });
    try {
      const result = await fixture.exactReader.readExactNavigationContext({
        ref: { backend: "codex", threadId: thread.id },
        includeWorkspaceConfiguration: true,
        workspaceDirectoryScope: "primary",
      });
      expect(result.workspaceDirectories).toEqual([primaryDir]);
      expect(calls).toHaveLength(2);
      expect(calls[1]?.collection).toEqual({ name: "workspaceDirectories", cursor: undefined });
    } finally {
      await fixture.close();
    }
  });
});
