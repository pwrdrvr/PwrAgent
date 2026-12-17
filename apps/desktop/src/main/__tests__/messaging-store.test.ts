import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  MessagingBindingRecord,
  MessagingBrowseSessionRecord,
  MessagingCallbackHandleRecord,
  MessagingDefaultAgentAssignmentRecord,
  MessagingManagedTopicRecord,
  MessagingPendingIntentRecord,
  MessagingThreadTopicLinkRecord,
  MessagingTopicCleanupProposalRecord,
} from "@pwragent/messaging-interface";
import { migrateMessagingStoreData } from "../messaging/core/messaging-migrations";
import { MessagingStore } from "../messaging/core/messaging-store";

const tempDirs: string[] = [];

async function createStore(): Promise<{ filePath: string; store: MessagingStore }> {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "pwragent-messaging-store-"));
  tempDirs.push(tempDir);
  const filePath = path.join(tempDir, "messaging-state.json");
  return {
    filePath,
    store: new MessagingStore(filePath),
  };
}

function buildBinding(
  overrides: Partial<MessagingBindingRecord> = {},
): MessagingBindingRecord {
  return {
    id: "binding-1",
    channel: {
      channel: "telegram",
      conversation: {
        id: "chat-1",
        kind: "dm",
      },
    },
    backend: "codex",
    threadId: "thread-1",
    authorizedActorIds: ["user-1"],
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides,
  };
}

function buildDefaultAgentAssignment(
  overrides: Partial<MessagingDefaultAgentAssignmentRecord> = {},
): MessagingDefaultAgentAssignmentRecord {
  return {
    id: "default-agent-1",
    scope: {
      kind: "conversation",
      channel: buildBinding().channel,
    },
    target: {
      kind: "agent",
      backend: "codex",
      threadId: "agent-thread-1",
    },
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides,
  };
}

function buildManagedTopic(
  overrides: Partial<MessagingManagedTopicRecord> = {},
): MessagingManagedTopicRecord {
  return {
    id: "topic:telegram:-1001:100",
    authorizedActorIds: ["user-1"],
    channel: "telegram",
    conversation: {
      id: "100",
      kind: "topic",
      parentId: "-1001",
      title: "PwrAgent",
    },
    createdAt: 1000,
    lifecycle: "open",
    source: "owned",
    supergroupId: "-1001",
    title: "PwrAgent",
    topicId: "100",
    updatedAt: 1000,
    ...overrides,
  };
}

function buildTopicLink(
  overrides: Partial<MessagingThreadTopicLinkRecord> = {},
): MessagingThreadTopicLinkRecord {
  return {
    id: "topic-link:telegram:-1001:codex:thread-1",
    backend: "codex",
    channel: "telegram",
    createdAt: 1000,
    supergroupId: "-1001",
    threadId: "thread-1",
    topicRecordId: "topic:telegram:-1001:100",
    updatedAt: 1000,
    ...overrides,
  };
}

function buildCleanupProposal(
  overrides: Partial<MessagingTopicCleanupProposalRecord> = {},
): MessagingTopicCleanupProposalRecord {
  return {
    id: "proposal-1",
    authorizedActorIds: ["user-1"],
    channel: "telegram",
    createdAt: 1000,
    items: [
      {
        id: "100",
        action: "close",
        reason: "inactive",
        topicRecordId: "topic:telegram:-1001:100",
      },
    ],
    status: "pending",
    supergroupId: "-1001",
    updatedAt: 1000,
    ...overrides,
  };
}

function buildPendingIntent(
  overrides: Partial<MessagingPendingIntentRecord> = {},
): MessagingPendingIntentRecord {
  return {
    id: "intent-1",
    bindingId: "binding-1",
    allowedActorIds: ["user-1"],
    createdAt: 1000,
    expiresAt: 2000,
    intent: {
      id: "surface-1",
      kind: "single_select",
      createdAt: 1000,
      prompt: "Choose",
      choices: [
        {
          id: "choice-a",
          label: "Choice A",
        },
      ],
    },
    ...overrides,
  };
}

function buildBrowseSession(
  overrides: Partial<MessagingBrowseSessionRecord> = {},
): MessagingBrowseSessionRecord {
  return {
    id: "browse-1",
    allowedActorIds: ["user-1"],
    bindingId: "binding-1",
    channel: {
      channel: "telegram",
      conversation: {
        id: "chat-1",
        kind: "dm",
      },
    },
    createdAt: 1000,
    updatedAt: 1000,
    expiresAt: 2000,
    launchAction: "resume_thread",
    mode: "recents",
    pageIndex: 0,
    pageSize: 5,
    selectedProject: {
      label: "PwrAgent",
      directoryKey: "directory:pwragent",
    },
    surface: {
      channel: "telegram",
      id: "message-1",
      state: {
        opaque: {
          chatId: 777,
          messageId: 123,
        },
      },
    },
    ...overrides,
  };
}

function buildCallbackHandle(
  overrides: Partial<MessagingCallbackHandleRecord> = {},
): MessagingCallbackHandleRecord {
  return {
    id: "callback-1",
    actionId: "browse:select:1",
    allowedActorIds: ["user-1"],
    bindingId: "binding-1",
    browseSessionId: "browse-1",
    channel: {
      channel: "telegram",
      conversation: {
        id: "chat-1",
        kind: "dm",
      },
    },
    createdAt: 1000,
    updatedAt: 1000,
    expiresAt: 2000,
    handle: "tg:short",
    surface: {
      channel: "telegram",
      id: "message-1",
    },
    value: {
      backend: "codex",
      threadId: "thread-1",
    },
    ...overrides,
  };
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map(async (tempDir) => {
      await rm(tempDir, { recursive: true, force: true });
    }),
  );
});

describe("MessagingStore", () => {
  it("holds a write until a read in progress has finished with the file", async () => {
    const { store } = await createStore();
    await store.upsertBinding(buildBinding());
    // Windows refuses to rename a temp file over a file another handle has
    // open, so a write must not start while a read still holds the file.
    const internals = MessagingStore.prototype as unknown as {
      readData: () => Promise<unknown>;
      writeData: (data: unknown) => Promise<void>;
    };
    const readData = internals.readData;
    const reading = Promise.withResolvers<void>();
    let holdNextRead = true;
    const readSpy = vi.spyOn(internals, "readData").mockImplementation(async function (this: unknown) {
      if (holdNextRead) {
        holdNextRead = false;
        await reading.promise;
      }
      return await readData.call(this);
    });
    const writeSpy = vi.spyOn(internals, "writeData");
    try {
      const read = store.getBinding("binding-1");
      const write = store.upsertBinding(buildBinding({ id: "binding-2" }));
      for (let tick = 0; tick < 5; tick += 1) await new Promise((resolve) => setImmediate(resolve));
      expect(readSpy).toHaveBeenCalledTimes(1);
      expect(writeSpy).not.toHaveBeenCalled();

      reading.resolve();
      await expect(read).resolves.toMatchObject({ id: "binding-1" });
      await write;
      expect(writeSpy).toHaveBeenCalledOnce();
      expect(await store.getBinding("binding-2")).toMatchObject({ id: "binding-2" });
    } finally {
      reading.resolve();
      readSpy.mockRestore();
      writeSpy.mockRestore();
    }
  });

  it("waits in whenIdle for queued writes, including ones queued while it waits", async () => {
    const { filePath, store } = await createStore();
    // An owner that removes the store's directory waits here first. A write
    // still queued would otherwise rename its temp file into a missing
    // directory, which fails with ENOENT on Windows.
    const internals = MessagingStore.prototype as unknown as {
      writeData: (data: unknown) => Promise<void>;
    };
    const writeData = internals.writeData;
    const writing = Promise.withResolvers<void>();
    const firstWriteHeld = Promise.withResolvers<void>();
    let holdNextWrite = true;
    const writeSpy = vi.spyOn(internals, "writeData").mockImplementation(async function (this: unknown, data: unknown) {
      if (holdNextWrite) {
        holdNextWrite = false;
        firstWriteHeld.resolve();
        await writing.promise;
      }
      await writeData.call(this, data);
    });
    try {
      const firstWrite = store.upsertBinding(buildBinding());
      let idle = false;
      const whenIdle = store.whenIdle().then(() => {
        idle = true;
      });
      // A second store on the same file shares its queue.
      const laterWrite = new MessagingStore(filePath).upsertBinding(buildBinding({ id: "binding-2" }));
      // The first write reads the file before it writes, and that read is
      // real I/O, so a fixed number of ticks can end before it gets here.
      await firstWriteHeld.promise;
      for (let tick = 0; tick < 5; tick += 1) await new Promise((resolve) => setImmediate(resolve));
      expect(writeSpy).toHaveBeenCalledOnce();
      expect(idle).toBe(false);

      writing.resolve();
      await whenIdle;
      expect(writeSpy).toHaveBeenCalledTimes(2);
      await Promise.all([firstWrite, laterWrite]);
      const stored = JSON.parse(await readFile(filePath, "utf8")) as {
        bindings: Record<string, unknown>;
      };
      expect(Object.keys(stored.bindings).sort()).toEqual(["binding-1", "binding-2"]);
    } finally {
      writing.resolve();
      // Drain before afterEach removes the directory, even when an assertion
      // failed with writes still queued.
      await store.whenIdle();
      writeSpy.mockRestore();
    }
  });

  it("matches a thread's bindings by the shared backend rule", async () => {
    const { store } = await createStore();
    // One conversation holds one binding, so each needs its own chat.
    const inChat = (id: string, overrides: Partial<MessagingBindingRecord> = {}) => buildBinding({
      id,
      channel: { channel: "telegram", conversation: { id: `${id}:chat`, kind: "dm" } },
      ...overrides,
    });
    // This store's loader drops a binding without a backend, so only the
    // backend half of the rule can apply here.
    await store.upsertBinding(inChat("codex-binding"));
    await store.upsertBinding(inChat("grok-binding", { backend: "acp:grok" }));
    await store.upsertBinding(inChat("other-thread", { threadId: "thread-2" }));

    const bindings = await store.findActiveBindingsForThread({ backend: "codex", threadId: "thread-1" });

    expect(bindings.map((binding) => binding.id)).toEqual(["codex-binding"]);
  });

  it("persists bindings and pending intents across store instances", async () => {
    const { filePath, store } = await createStore();
    await store.upsertBinding(buildBinding());
    await store.upsertPendingIntent(buildPendingIntent());
    await store.upsertBrowseSession(buildBrowseSession());
    await store.upsertCallbackHandle(buildCallbackHandle());

    const reloaded = new MessagingStore(filePath);

    await expect(reloaded.getBinding("binding-1")).resolves.toMatchObject({
      id: "binding-1",
      backend: "codex",
      threadId: "thread-1",
      targetKind: "thread",
    });
    await expect(reloaded.getPendingIntent("intent-1", { now: 1500 })).resolves
      .toMatchObject({
        id: "intent-1",
        bindingId: "binding-1",
      });
    await expect(reloaded.getBrowseSession("browse-1", { now: 1500 })).resolves
      .toMatchObject({
        id: "browse-1",
        mode: "recents",
        selectedProject: {
          label: "PwrAgent",
        },
      });
    await expect(
      reloaded.resolveCallbackHandle({
        actorId: "user-1",
        channel: buildBinding().channel,
        handle: "tg:short",
        now: 1500,
      }),
    ).resolves.toMatchObject({
      actionId: "browse:select:1",
      value: {
        threadId: "thread-1",
      },
    });
  });

  it("persists Agent-thread binding targets", async () => {
    const { filePath, store } = await createStore();
    await store.upsertBinding(
      buildBinding({
        targetKind: "agent_thread",
      }),
    );

    const reloaded = new MessagingStore(filePath);

    await expect(reloaded.getBinding("binding-1")).resolves.toMatchObject({
      id: "binding-1",
      targetKind: "agent_thread",
    });
  });

  it("persists pending skill selections on bindings", async () => {
    const { filePath, store } = await createStore();
    await store.upsertBinding(
      buildBinding({
        pendingSkillSelection: {
          cwd: "/repo/pwragent",
          description: "Create implementation plans",
          name: "ce:plan",
          path: "/skills/ce-plan/SKILL.md",
          selectedActorId: "user-1",
          selectedAt: 1000,
        },
      }),
    );

    const reloaded = new MessagingStore(filePath);

    await expect(reloaded.getBinding("binding-1")).resolves.toMatchObject({
      pendingSkillSelection: {
        name: "ce:plan",
        path: "/skills/ce-plan/SKILL.md",
      },
    });
  });

  it("drops deprecated cached thread display and active turn data from bindings", async () => {
    const { filePath, store } = await createStore();
    await store.upsertBinding(
      buildBinding({
        activeTurn: {
          status: "working",
          turnId: "turn-1",
          updatedAt: 1000,
        },
        threadDisplay: {
          directoryPath: "/old/path",
          projectLabel: "Old Project",
          threadTitle: "Old cached title",
          worktreePath: "/old/worktree",
        },
      }),
    );

    await expect(store.getBinding("binding-1")).resolves.toEqual(
      expect.not.objectContaining({
        activeTurn: expect.anything(),
        threadDisplay: expect.anything(),
      }),
    );

    await writeFile(
      filePath,
      JSON.stringify({
        version: 2,
        browseSessions: {},
        bindings: {
          "binding-1": buildBinding({
            activeTurn: {
              status: "working",
              turnId: "turn-1",
              updatedAt: 1000,
            },
            threadDisplay: {
              threadTitle: "Old cached title",
            },
          }),
        },
        callbackHandles: {},
        pendingIntents: {},
        deliveries: {},
      }),
      "utf8",
    );

    const reloaded = new MessagingStore(filePath);
    await expect(reloaded.getBinding("binding-1")).resolves.toEqual(
      expect.not.objectContaining({
        activeTurn: expect.anything(),
        threadDisplay: expect.anything(),
      }),
    );
  });

  it("finds active bindings by stable channel conversation and ignores revoked records", async () => {
    const { store } = await createStore();
    await store.upsertBinding(buildBinding());

    await expect(
      store.findActiveBindingForChannel({
        channel: "telegram",
        conversation: {
          id: "chat-1",
          kind: "dm",
        },
      }),
    ).resolves.toMatchObject({ id: "binding-1" });

    await store.revokeBinding({ bindingId: "binding-1", revokedAt: 3000 });

    await expect(
      store.findActiveBindingForChannel({
        channel: "telegram",
        conversation: {
          id: "chat-1",
          kind: "dm",
        },
      }),
    ).resolves.toBeUndefined();
  });

  it("finds a legacy channel-shaped binding from its normalized thread surface", async () => {
    const { store } = await createStore();
    await store.upsertBinding(buildBinding({
      channel: {
        channel: "discord",
        conversation: {
          id: "thread-channel-1",
          kind: "channel",
          parentId: "guild-1",
        },
      },
    }));

    await expect(
      store.findActiveBindingForChannel({
        channel: "discord",
        conversation: {
          id: "thread-channel-1",
          kind: "thread",
          parentConversationId: "parent-channel-1",
          parentId: "guild-1",
          workspaceId: "guild-1",
        },
      }),
    ).resolves.toMatchObject({
      id: "binding-1",
      threadId: "thread-1",
    });
  });

  it("finds a root DM binding from an Agent Session thread surface", async () => {
    const { store } = await createStore();
    await store.upsertBinding(buildBinding({
      channel: {
        channel: "slack",
        conversation: {
          id: "D012ABCDEF0",
          isDirectMessage: true,
          kind: "dm",
        },
      },
    }));

    await expect(
      store.findActiveBindingForChannel({
        channel: "slack",
        conversation: {
          id: "D012ABCDEF0",
          isDirectMessage: true,
          kind: "thread",
          parentConversationId: "D012ABCDEF0",
          parentId: "1782234671.392669",
        },
      }),
    ).resolves.toMatchObject({
      id: "binding-1",
      threadId: "thread-1",
    });
  });

  it("replaces the active binding when a conversation is rebound", async () => {
    const { store } = await createStore();
    await store.upsertBinding(buildBinding({ id: "binding-old", threadId: "thread-old" }));
    await store.upsertBinding(
      buildBinding({
        id: "binding-new",
        threadId: "thread-new",
        createdAt: 2000,
        updatedAt: 2000,
      }),
    );

    await expect(store.findActiveBindingForChannel(buildBinding().channel)).resolves
      .toMatchObject({
        id: "binding-new",
        threadId: "thread-new",
      });
    await expect(store.getBinding("binding-old")).resolves.toMatchObject({
      revokedAt: 2000,
    });
  });

  it("keeps default Agent assignments separate from active bindings", async () => {
    const { store } = await createStore();
    await store.upsertBinding(buildBinding({ threadId: "work-thread-1" }));
    await store.upsertDefaultAgentAssignment(buildDefaultAgentAssignment());

    await expect(store.findActiveBindingForChannel(buildBinding().channel)).resolves
      .toMatchObject({
        id: "binding-1",
        threadId: "work-thread-1",
      });
    await expect(
      store.findActiveDefaultAgentAssignmentForChannel(buildBinding().channel),
    ).resolves.toMatchObject({
      id: "default-agent-1",
      target: { threadId: "agent-thread-1" },
    });
  });

  it("lists only active default Agent assignments and bindings", async () => {
    const { store } = await createStore();
    await store.upsertDefaultAgentAssignment(buildDefaultAgentAssignment());
    await store.upsertDefaultAgentAssignment(
      buildDefaultAgentAssignment({
        id: "profile-default",
        scope: { kind: "profile" },
        createdAt: 2000,
        updatedAt: 2000,
      }),
    );
    await store.revokeDefaultAgentAssignment({
      assignmentId: "default-agent-1",
      revokedAt: 3000,
    });
    await store.upsertBinding(buildBinding());
    await store.upsertBinding(
      buildBinding({
        id: "binding-2",
        channel: {
          channel: "slack",
          conversation: { id: "channel-2", kind: "channel" },
        },
        createdAt: 2000,
        updatedAt: 2000,
      }),
    );
    await store.revokeBinding({ bindingId: "binding-1", revokedAt: 3000 });

    await expect(store.findActiveDefaultAgentAssignments()).resolves.toEqual([
      expect.objectContaining({ id: "profile-default" }),
    ]);
    await expect(store.findActiveBindings()).resolves.toEqual([
      expect.objectContaining({ id: "binding-2" }),
    ]);
  });

  it("resolves the most specific active default Agent assignment", async () => {
    const { store } = await createStore();
    await store.upsertDefaultAgentAssignment(
      buildDefaultAgentAssignment({
        id: "profile-default",
        scope: { kind: "profile" },
        target: { kind: "agent", backend: "codex", threadId: "profile-agent" },
      }),
    );
    await store.upsertDefaultAgentAssignment(
      buildDefaultAgentAssignment({
        id: "provider-default",
        scope: { kind: "provider", channel: "telegram" },
        target: { kind: "agent", backend: "codex", threadId: "provider-agent" },
        createdAt: 1100,
        updatedAt: 1100,
      }),
    );
    await store.upsertDefaultAgentAssignment(
      buildDefaultAgentAssignment({
        id: "conversation-default",
        target: {
          kind: "agent",
          backend: "codex",
          threadId: "conversation-agent",
        },
        createdAt: 1200,
        updatedAt: 1200,
      }),
    );

    await expect(
      store.findActiveDefaultAgentAssignmentForChannel(buildBinding().channel),
    ).resolves.toMatchObject({
      id: "conversation-default",
      target: { threadId: "conversation-agent" },
    });

    await store.revokeDefaultAgentAssignment({
      assignmentId: "conversation-default",
      revokedAt: 1300,
    });

    await expect(
      store.findActiveDefaultAgentAssignmentForChannel(buildBinding().channel),
    ).resolves.toMatchObject({
      id: "provider-default",
      target: { threadId: "provider-agent" },
    });
  });

  it("replaces active default Agent assignments within the same scope", async () => {
    const { store } = await createStore();
    await store.upsertDefaultAgentAssignment(buildDefaultAgentAssignment());
    await store.upsertDefaultAgentAssignment(
      buildDefaultAgentAssignment({
        id: "default-agent-2",
        target: { kind: "agent", backend: "codex", threadId: "agent-thread-2" },
        createdAt: 2000,
        updatedAt: 2000,
      }),
    );

    await expect(
      store.findActiveDefaultAgentAssignmentForChannel(buildBinding().channel),
    ).resolves.toMatchObject({
      id: "default-agent-2",
      target: { threadId: "agent-thread-2" },
    });
    await expect(store.getDefaultAgentAssignment("default-agent-1")).resolves
      .toMatchObject({
        revokedAt: 2000,
      });
  });

  it("resolves parent and workspace defaults in specificity order", async () => {
    const { store } = await createStore();
    const channel = {
      channel: "discord" as const,
      conversation: {
        id: "thread-1",
        kind: "thread" as const,
        parentId: "legacy-thread-parent",
        parentConversationId: "channel-1",
        workspaceId: "guild-1",
      },
    };
    const records = [
      buildDefaultAgentAssignment({
        id: "workspace-default",
        scope: { kind: "workspace", channel: "discord", workspaceId: "guild-1" },
        target: { kind: "agent", backend: "codex", threadId: "workspace-agent" },
      }),
      buildDefaultAgentAssignment({
        id: "parent-default",
        scope: { kind: "parent", channel: "discord", conversationId: "channel-1" },
        target: { kind: "agent", backend: "codex", threadId: "parent-agent" },
      }),
      buildDefaultAgentAssignment({
        id: "exact-default",
        scope: { kind: "conversation", channel },
        target: { kind: "agent", backend: "codex", threadId: "exact-agent" },
      }),
    ];
    for (const record of records) {
      await store.upsertDefaultAgentAssignment(record);
    }

    await expect(store.findActiveDefaultAgentAssignmentsForChannel(channel))
      .resolves.toMatchObject([
        { id: "exact-default" },
        { id: "parent-default" },
        { id: "workspace-default" },
      ]);
  });

  it("inherits a parent channel conversation default in a child thread", async () => {
    const { store } = await createStore();
    const parentChannel = {
      channel: "slack" as const,
      conversation: {
        id: "C012SEARCH",
        kind: "channel" as const,
        workspaceId: "T012WORKSPACE",
      },
    };
    const threadChannel = {
      channel: "slack" as const,
      conversation: {
        id: "C012SEARCH",
        kind: "thread" as const,
        parentId: "1786655046.300089",
        parentConversationId: "C012SEARCH",
        workspaceId: "T012WORKSPACE",
      },
    };
    await store.upsertDefaultAgentAssignment(
      buildDefaultAgentAssignment({
        id: "parent-channel-default",
        scope: { kind: "conversation", channel: parentChannel },
        target: {
          kind: "agent",
          backend: "codex",
          threadId: "parent-channel-agent",
        },
      }),
    );

    await expect(store.findActiveDefaultAgentAssignmentsForChannel(threadChannel))
      .resolves.toMatchObject([
        {
          id: "parent-channel-default",
          target: { threadId: "parent-channel-agent" },
        },
      ]);
  });

  it("preserves Discord parent identity when inheriting a channel default", async () => {
    const { store } = await createStore();
    const parentChannel = {
      channel: "discord" as const,
      conversation: {
        id: "parent-channel-1",
        kind: "channel" as const,
        parentId: "guild-1",
        workspaceId: "guild-1",
      },
    };
    const threadChannel = {
      channel: "discord" as const,
      conversation: {
        id: "thread-channel-1",
        kind: "thread" as const,
        parentConversationId: "parent-channel-1",
        parentConversationParentId: "guild-1",
        parentId: "guild-1",
        workspaceId: "guild-1",
      },
    };
    await store.upsertDefaultAgentAssignment(
      buildDefaultAgentAssignment({
        id: "discord-parent-channel-default",
        scope: { kind: "conversation", channel: parentChannel },
        target: {
          kind: "agent",
          backend: "codex",
          threadId: "discord-parent-channel-agent",
        },
      }),
    );

    await expect(store.findActiveDefaultAgentAssignmentsForChannel(threadChannel))
      .resolves.toMatchObject([
        {
          id: "discord-parent-channel-default",
          target: { threadId: "discord-parent-channel-agent" },
        },
      ]);
  });

  it("rejects malformed persisted assignment scopes instead of widening them", () => {
    const migrated = migrateMessagingStoreData({
      version: 2,
      defaultAgentAssignments: {
        malformed: {
          id: "malformed",
          scope: { kind: "workspace", channel: "slack" },
          target: { kind: "agent", backend: "codex", threadId: "agent-1" },
          createdAt: 1000,
          updatedAt: 1000,
        },
      },
    });

    expect(migrated.defaultAgentAssignments).toEqual({});
    expect(migrated.version).toBe(3);
  });

  it("preserves valid per-route Working Updates overrides and rejects invalid ones", () => {
    const valid = buildDefaultAgentAssignment({ toolUpdateMode: "show_more" });
    const migrated = migrateMessagingStoreData({
      version: 3,
      defaultAgentAssignments: {
        valid,
        invalid: {
          ...valid,
          id: "invalid",
          toolUpdateMode: "show_everything",
        },
      },
    });

    expect(migrated.defaultAgentAssignments.valid).toMatchObject({
      id: valid.id,
      toolUpdateMode: "show_more",
    });
    expect(migrated.defaultAgentAssignments.invalid).toBeUndefined();
  });

  it("migrates pre-merge default Agent assignment records", () => {
    const channel = buildBinding().channel;
    const migrated = migrateMessagingStoreData({
      version: 2,
      defaultAgentAssignments: {
        legacy: {
          id: "legacy",
          scopeKind: "conversation",
          backend: "codex",
          threadId: "agent-legacy",
          channelKind: "telegram",
          channel,
          createdAt: 1000,
          updatedAt: 2000,
          routingState: { opaque: { apiToken: "not-retained" } },
        },
      },
    });

    expect(migrated.defaultAgentAssignments.legacy).toEqual({
      id: "legacy",
      scope: { kind: "conversation", channel },
      target: {
        kind: "agent",
        backend: "codex",
        threadId: "agent-legacy",
      },
      createdAt: 1000,
      updatedAt: 2000,
    });
  });

  it("sweeps binding and channel state when a binding is revoked", async () => {
    const { store } = await createStore();
    await store.upsertBinding(buildBinding());
    await store.upsertPendingIntent(buildPendingIntent());
    await store.upsertPendingIntent(
      buildPendingIntent({
        id: "channel-intent",
        bindingId: undefined,
        channel: buildBinding().channel,
      }),
    );
    await store.upsertPendingIntent(
      buildPendingIntent({
        id: "other-channel-intent",
        bindingId: undefined,
        channel: {
          channel: "telegram",
          conversation: {
            id: "other-chat",
            kind: "dm",
          },
        },
      }),
    );
    await store.upsertBrowseSession(buildBrowseSession());
    await store.upsertCallbackHandle(buildCallbackHandle());
    await store.upsertCallbackHandle(
      buildCallbackHandle({
        id: "other-callback",
        bindingId: "binding-2",
        handle: "tg:other",
      }),
    );

    await store.revokeBinding({ bindingId: "binding-1", revokedAt: 3000 });

    await expect(store.getPendingIntent("intent-1", { now: 1500 })).resolves
      .toBeUndefined();
    await expect(store.getPendingIntent("channel-intent", { now: 1500 })).resolves
      .toBeUndefined();
    await expect(
      store.getPendingIntent("other-channel-intent", { now: 1500 }),
    ).resolves.toMatchObject({
      id: "other-channel-intent",
    });
    await expect(store.getBrowseSession("browse-1", { now: 1500 })).resolves
      .toBeUndefined();
    await expect(store.getCallbackHandle("callback-1", { now: 1500 })).resolves
      .toBeUndefined();
    await expect(store.getCallbackHandle("other-callback", { now: 1500 })).resolves
      .toMatchObject({
        id: "other-callback",
      });
    await expect(store.getBinding("binding-1")).resolves.toMatchObject({
      revokedAt: 3000,
    });
  });

  it("deletes pending intents scoped to a thread", async () => {
    const { store } = await createStore();
    await store.upsertBinding(buildBinding({ id: "binding-1", threadId: "thread-1" }));
    await store.upsertBinding(buildBinding({ id: "binding-2", threadId: "thread-2" }));
    await store.upsertPendingIntent(
      buildPendingIntent({
        id: "intent-binding",
        bindingId: "binding-1",
      }),
    );
    await store.upsertPendingIntent(
      buildPendingIntent({
        id: "intent-request",
        bindingId: undefined,
        intent: {
          id: "approval-thread-1",
          kind: "single_select",
          createdAt: 1000,
          prompt: "Choose",
          choices: [{ id: "choice-a", label: "Choice A" }],
          requestContext: {
            backend: "codex",
            method: "approval/request",
            threadId: "thread-1",
            requestId: "request-1",
          },
        },
      }),
    );
    await store.upsertPendingIntent(
      buildPendingIntent({
        id: "intent-other-thread",
        bindingId: "binding-2",
      }),
    );

    await expect(
      store.deletePendingIntentsForThread({
        backend: "codex",
        threadId: "thread-1",
      }),
    ).resolves.toEqual(["intent-binding", "intent-request"]);
    await expect(store.getPendingIntent("intent-binding")).resolves.toBeUndefined();
    await expect(store.getPendingIntent("intent-request")).resolves.toBeUndefined();
    await expect(store.getPendingIntent("intent-other-thread", { now: 1500 })).resolves
      .toBeDefined();
  });

  it("finds active bindings scoped to a backend", async () => {
    const { store } = await createStore();
    await store.upsertBinding(buildBinding({ id: "binding-codex" }));
    await store.upsertBinding(
      buildBinding({
        id: "binding-grok",
        backend: "acp:grok",
        channel: {
          channel: "telegram",
          conversation: { id: "chat-grok", kind: "dm" },
        },
        threadId: "thread-grok",
      }),
    );
    await store.revokeBinding({ bindingId: "binding-grok", revokedAt: 3000 });

    await expect(
      store.findActiveBindingsForBackend({ backend: "codex" }),
    ).resolves.toEqual([
      expect.objectContaining({ id: "binding-codex" }),
    ]);
  });

  it("can delete callback handles for a binding without revoking it", async () => {
    const { store } = await createStore();
    await store.upsertCallbackHandle(buildCallbackHandle());
    await store.upsertCallbackHandle(
      buildCallbackHandle({
        id: "other-callback",
        bindingId: "binding-2",
        handle: "tg:other",
      }),
    );

    await expect(
      store.deleteCallbackHandlesForBinding({ bindingId: "binding-1" }),
    ).resolves.toEqual(["callback-1"]);
    await expect(store.getCallbackHandle("callback-1", { now: 1500 })).resolves
      .toBeUndefined();
    await expect(store.getCallbackHandle("other-callback", { now: 1500 })).resolves
      .toMatchObject({
        id: "other-callback",
      });
  });

  it("ignores and cleans up expired pending intents and browse state without deleting active records", async () => {
    const { store } = await createStore();
    await store.upsertPendingIntent(buildPendingIntent({ id: "expired", expiresAt: 1500 }));
    await store.upsertPendingIntent(buildPendingIntent({ id: "active", expiresAt: 2500 }));
    await store.upsertBrowseSession(buildBrowseSession({ id: "expired-browse", expiresAt: 1500 }));
    await store.upsertBrowseSession(buildBrowseSession({ id: "active-browse", expiresAt: 2500 }));
    await store.upsertCallbackHandle(
      buildCallbackHandle({
        id: "expired-callback",
        browseSessionId: undefined,
        expiresAt: 1500,
      }),
    );
    await store.upsertCallbackHandle(
      buildCallbackHandle({
        id: "active-callback",
        browseSessionId: undefined,
        expiresAt: 2500,
      }),
    );

    await expect(store.getPendingIntent("expired", { now: 2000 })).resolves
      .toBeUndefined();
    await expect(store.cleanupExpiredPendingIntents({ now: 2000 })).resolves.toEqual([
      "expired",
    ]);
    await expect(store.getPendingIntent("active", { now: 2000 })).resolves.toMatchObject({
      id: "active",
    });
    await expect(store.getBrowseSession("expired-browse", { now: 2000 })).resolves
      .toBeUndefined();
    await expect(store.cleanupExpiredBrowseSessions({ now: 2000 })).resolves.toEqual([
      "expired-browse",
    ]);
    await expect(store.getBrowseSession("active-browse", { now: 2000 })).resolves
      .toMatchObject({
        id: "active-browse",
      });
    await expect(store.getCallbackHandle("expired-callback", { now: 2000 })).resolves
      .toBeUndefined();
    await expect(store.cleanupExpiredCallbackHandles({ now: 2000 })).resolves.toEqual([
      "expired-callback",
    ]);
    await expect(store.getCallbackHandle("active-callback", { now: 2000 })).resolves
      .toMatchObject({
        id: "active-callback",
      });
  });

  it("resolves the signed delivery before selecting the newest matching callback", async () => {
    const { store } = await createStore();
    await store.upsertCallbackHandle(buildCallbackHandle({ nonce: "older" }));
    await store.upsertCallbackHandle(buildCallbackHandle({
      id: "callback-2", bindingId: "binding-2", nonce: "newer", updatedAt: 1100,
    }));
    const lookup = { actorId: "user-1", channel: buildBinding().channel, handle: "tg:short", now: 1500 };
    expect((await store.resolveCallbackHandle({ ...lookup, nonce: "older" }))?.id).toBe("callback-1");
    expect(await store.consumeCallbackNonce("callback-1", "older")).toBe(true);
    expect(await store.resolveCallbackHandle({ ...lookup, nonce: "older" })).toBeUndefined();
    expect((await store.resolveCallbackHandle(lookup))?.id).toBe("callback-2");
  });

  it("fails callback handle resolution closed for wrong actor, channel, or expiry", async () => {
    const { store } = await createStore();
    await store.upsertCallbackHandle(buildCallbackHandle());

    await expect(
      store.resolveCallbackHandle({
        actorId: "other-user",
        channel: buildBinding().channel,
        handle: "tg:short",
        now: 1500,
      }),
    ).resolves.toBeUndefined();
    await expect(
      store.resolveCallbackHandle({
        actorId: "user-1",
        channel: {
          channel: "telegram",
          conversation: {
            id: "other-chat",
            kind: "dm",
          },
        },
        handle: "tg:short",
        now: 1500,
      }),
    ).resolves.toBeUndefined();
    await expect(
      store.resolveCallbackHandle({
        actorId: "user-1",
        channel: buildBinding().channel,
        handle: "tg:short",
        now: 2500,
      }),
    ).resolves.toBeUndefined();
  });

  it("migrates malformed and older-version store data to safe defaults", async () => {
    const { filePath } = await createStore();
    await writeFile(
      filePath,
      JSON.stringify({
        version: 0,
        bindings: {
          valid: buildBinding({ id: "valid" }),
          invalid: {
            id: "invalid",
          },
        },
        browseSessions: {
          valid: buildBrowseSession({ id: "valid-browse" }),
          invalid: {
            id: "invalid-browse",
          },
        },
        callbackHandles: {
          valid: buildCallbackHandle({ id: "valid-callback" }),
          invalid: {
            id: "invalid-callback",
          },
        },
        pendingIntents: {
          valid: buildPendingIntent({ id: "valid-intent" }),
          invalid: {
            id: "invalid-intent",
          },
        },
        deliveries: {
          valid: {
            id: "delivery-1",
            channel: "telegram",
            outcome: "presented",
            deliveredAt: 1000,
          },
        },
      }),
      "utf8",
    );

    const store = new MessagingStore(filePath);

    await expect(store.readSnapshot()).resolves.toMatchObject({
      version: 3,
      bindings: {
        valid: {
          id: "valid",
        },
      },
      browseSessions: {
        valid: {
          id: "valid-browse",
        },
      },
      callbackHandles: {
        valid: {
          id: "valid-callback",
        },
      },
      pendingIntents: {
        valid: {
          id: "valid-intent",
        },
      },
      deliveries: {
        valid: {
          id: "delivery-1",
        },
      },
    });
  });

  it("serializes concurrent writes without dropping bindings", async () => {
    const { store } = await createStore();

    await Promise.all([
      store.upsertBinding(buildBinding({ id: "binding-a", threadId: "thread-a" })),
      store.upsertBinding(buildBinding({ id: "binding-b", threadId: "thread-b" })),
    ]);

    await expect(store.readSnapshot()).resolves.toMatchObject({
      bindings: {
        "binding-a": {
          threadId: "thread-a",
        },
        "binding-b": {
          threadId: "thread-b",
        },
      },
    });
  });

  it("redacts secret-like adapter state before writing to disk", async () => {
    const { filePath, store } = await createStore();
    await store.upsertBinding(
      buildBinding({
        pinnedStatusSurface: {
          channel: "telegram",
          id: "pin-1",
          state: {
            opaque: {
              token: "status-secret",
            },
          },
        },
        routingState: {
          opaque: {
            botToken: "telegram-secret-token",
            nested: {
              api_key: "api-secret",
              safe: "kept",
            },
          },
        },
      }),
    );
    await store.upsertCallbackHandle(
      buildCallbackHandle({
        value: {
          authorization: "callback-secret",
          safe: "kept-callback",
        },
      }),
    );

    const raw = await readFile(filePath, "utf8");

    expect(raw).not.toContain("telegram-secret-token");
    expect(raw).not.toContain("api-secret");
    expect(raw).not.toContain("status-secret");
    expect(raw).not.toContain("callback-secret");
    expect(raw).toContain("[REDACTED]");
    expect(raw).toContain("kept");
    expect(raw).toContain("kept-callback");
  });

  it("does not trust mutable usernames as authorization identity", async () => {
    const { store } = await createStore();
    await store.upsertBinding(
      buildBinding({
        authorizedActorIds: ["stable-user-id"],
        displayName: "Mutable Username",
      }),
    );

    const binding = await store.getBinding("binding-1");

    expect(binding?.authorizedActorIds).toEqual(["stable-user-id"]);
    expect(binding?.authorizedActorIds).not.toContain("Mutable Username");
  });

  it("persists managed topics, thread-topic links, and cleanup proposals", async () => {
    const { store } = await createStore();

    await store.upsertManagedTopic(buildManagedTopic());
    await store.upsertThreadTopicLink(buildTopicLink());
    await store.upsertTopicCleanupProposal(buildCleanupProposal());

    await expect(
      store.findManagedTopicByConversation({
        channel: "telegram",
        supergroupId: "-1001",
        topicId: "100",
      }),
    ).resolves.toMatchObject({
      id: "topic:telegram:-1001:100",
      source: "owned",
    });
    await expect(
      store.findThreadTopicLink({
        backend: "codex",
        channel: "telegram",
        supergroupId: "-1001",
        threadId: "thread-1",
      }),
    ).resolves.toMatchObject({
      topicRecordId: "topic:telegram:-1001:100",
    });
    await expect(store.getTopicCleanupProposal("proposal-1")).resolves.toMatchObject({
      status: "pending",
      items: [expect.objectContaining({ action: "close" })],
    });
  });
});
