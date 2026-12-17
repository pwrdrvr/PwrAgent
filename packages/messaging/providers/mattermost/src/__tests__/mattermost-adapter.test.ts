import { describe, expect, it, vi } from "vitest";
import { MattermostAdapter, stripBotMention, summarizeThreadRoot } from "../mattermost-adapter.ts";
import type {
  MessagingCallbackHandleRecord,
  MessagingCallbackHandleStore,
  MessagingChannelRef,
  MessagingInboundEvent,
  MessagingRejectedInboundEvent,
  MessagingSurfaceIntent,
} from "@pwragent/messaging-interface";
import type { MattermostMessageAttachment } from "../mattermost-formatting.ts";
import type { Client4, WebSocketClient } from "@mattermost/client";
import { checkAttachmentDownload, failingInboundRejectedListeners } from "@pwragent/messaging-interface/testing";

const fakeStore: MessagingCallbackHandleStore = {
  resolveCallbackHandle: async () => undefined,
  upsertCallbackHandle: async (record) => record,
};

const silentLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
};

const baseConfig = {
  channel: "mattermost" as const,
  botToken: "test-token",
  serverUrl: "https://chat.example.com",
  callbackBaseUrl: "https://callback.example.com/cb",
  callbackHmacSecret: "test-secret",
  authorizedActorIds: [{ id: "user-1", displayName: "" }],
};

/**
 * Stubs that satisfy the Client4 / WebSocketClient surface the adapter
 * touches at construction + delivery time. Cast through `unknown` because
 * the real classes have ~hundreds of methods and we only need a handful.
 */
type WebSocketHooks = {
  fireMessage(message: { event: string; data?: Record<string, unknown> }): void;
  /** Simulate a websocket close. The adapter latches `wsErroredLatched`
   *  and fires `onRuntimeError` once `connectFailCount` reaches the
   *  threshold; tests fire incrementally to exercise both paths. */
  fireClose(connectFailCount: number): void;
};

function fakeWebSocketClient(
  spies?: { userTyping: string[] },
  hooks?: WebSocketHooks,
): WebSocketClient {
  let messageListener: ((m: { event: string; data?: Record<string, unknown> }) => void) | undefined;
  let closeListener: ((connectFailCount: number) => void) | undefined;
  if (hooks) {
    hooks.fireMessage = (m) => {
      messageListener?.(m);
    };
    hooks.fireClose = (count) => {
      closeListener?.(count);
    };
  }
  return {
    addMessageListener: (listener: typeof messageListener) => {
      messageListener = listener;
    },
    addCloseListener: (listener: typeof closeListener) => {
      closeListener = listener;
    },
    addErrorListener: () => {},
    initialize: () => {},
    close: () => {},
    userTyping: (channelId: string) => {
      spies?.userTyping.push(channelId);
    },
  } as unknown as WebSocketClient;
}

type CreatedPost = {
  channel_id: string;
  message: string;
  root_id?: string;
  props?: { attachments?: unknown[] };
  file_ids?: string[];
};

type PatchedPost = {
  id: string;
  message: string;
  props?: { attachments?: unknown[] };
  file_ids?: string[];
};

function fakeClient4(spies: {
  createdPosts: CreatedPost[];
  patchedPosts: PatchedPost[];
  postsSinceResults?: Array<{
    id: string;
    user_id: string;
    root_id?: string;
    create_at: number;
  }>;
  uploadFile?: (formData: FormData) => Promise<{ file_infos?: Array<{ id?: string }> }>;
  uploadedFiles?: FormData[];
}): Client4 {
  return {
    setUrl: () => {},
    setToken: () => {},
    setUserAgent: () => {},
    getMe: async () => ({ id: "bot-user-id", username: "pwragent" }),
    createPost: async (post: CreatedPost) => {
      spies.createdPosts.push(post);
      return { id: `post-${spies.createdPosts.length}` };
    },
    patchPost: async (post: PatchedPost) => {
      spies.patchedPosts.push(post);
      return { id: post.id };
    },
    pinPost: async () => undefined,
    getPostsSince: async () => ({
      posts: Object.fromEntries(
        (spies.postsSinceResults ?? []).map((p) => [p.id, p]),
      ),
      order: (spies.postsSinceResults ?? []).map((p) => p.id),
    }),
    uploadFile: async (formData: FormData) => {
      spies.uploadedFiles?.push(formData);
      if (spies.uploadFile) {
        return await spies.uploadFile(formData);
      }
      return { file_infos: [{ id: `file-${(spies.uploadedFiles?.length ?? 1)}` }] };
    },
    // Stubs sufficient for `adapter.start()` to complete without
    // throwing — slash-command reconciliation runs against an empty
    // team list, the WS init is no-op'd by the websocket fake.
    getMyTeams: async () => [],
    getCustomTeamCommands: async () => [],
    addCommand: async (cmd: { trigger: string }) => ({
      id: `cmd-${cmd.trigger}`,
      token: `token-${cmd.trigger}`,
      ...cmd,
    }),
    editCommand: async (cmd: { id: string }) => cmd,
    deleteCommand: async () => ({ status: "OK" }),
  } as unknown as Client4;
}

describe("MattermostAdapter — capability profile", () => {
  it("stops a callback server while bot identity startup is still pending", async () => {
    let rejectGetMe!: (reason?: unknown) => void;
    const getMe = new Promise<never>((_resolve, reject) => {
      rejectGetMe = reject;
    });
    const client = fakeClient4({ createdPosts: [], patchedPosts: [] });
    client.getMe = vi.fn(async () => await getMe) as never;
    const callbackServer = {
      start: vi.fn(async () => {}),
      stop: vi.fn(async () => {}),
      signContext: () => ({ hmac: "x", issuedAt: 0 }),
    };
    const websocketClient = fakeWebSocketClient();
    const adapter = new MattermostAdapter({
      callbackHandleStore: fakeStore,
      callbackServer: callbackServer as never,
      client,
      config: baseConfig,
      logger: silentLogger,
      websocketClient,
    });

    const startPromise = adapter.start(async () => {});
    await vi.waitFor(() => {
      expect(callbackServer.start).toHaveBeenCalledTimes(1);
      expect(client.getMe).toHaveBeenCalledTimes(1);
    });
    await adapter.stop();

    expect(callbackServer.stop).toHaveBeenCalledTimes(1);
    rejectGetMe(new Error("identity rejected after stop"));
    await expect(startPromise).rejects.toThrow("identity rejected after stop");
  });

  it("does not let stale identity lookup stop a newer lifecycle", async () => {
    let resolveFirstGetMe!: (value: { id: string; username: string }) => void;
    const firstGetMe = new Promise<{ id: string; username: string }>((resolve) => {
      resolveFirstGetMe = resolve;
    });
    const client = fakeClient4({ createdPosts: [], patchedPosts: [] });
    const identity = { id: "bot-user-id", username: "pwragent" };
    client.getMe = vi.fn()
      .mockImplementationOnce(async () => await firstGetMe)
      .mockResolvedValueOnce(identity) as never;
    let callbackServerOpen = false;
    const callbackServer = {
      start: vi.fn(async () => {
        callbackServerOpen = true;
      }),
      stop: vi.fn(async () => {
        callbackServerOpen = false;
      }),
      signContext: () => ({ hmac: "x", issuedAt: 0 }),
    };
    const adapter = new MattermostAdapter({
      callbackHandleStore: fakeStore,
      callbackServer: callbackServer as never,
      client,
      config: baseConfig,
      logger: silentLogger,
      websocketClient: fakeWebSocketClient(),
    });

    const staleStart = adapter.start(async () => undefined);
    await vi.waitFor(() => {
      expect(client.getMe).toHaveBeenCalledTimes(1);
    });
    await adapter.stop();

    const currentStart = adapter.start(async () => undefined);
    await currentStart;
    resolveFirstGetMe(identity);
    await staleStart;

    expect(callbackServer.stop).toHaveBeenCalledTimes(1);
    expect(callbackServerOpen).toBe(true);
  });

  it("declares Mattermost capability profile with documented limits", () => {
    const adapter = new MattermostAdapter({
      callbackHandleStore: fakeStore,
      config: baseConfig,
      logger: silentLogger,
      websocketClient: fakeWebSocketClient(),
    });

    const profile = adapter.capabilityProfile;
    expect(profile.actions?.maxActions).toBe(25);
    expect(profile.actions?.supportsLayoutHints).toBe(false);
    expect(profile.actions?.supportsDisabled).toBe(false);
    expect(profile.actions?.supportsStyles).toBe(true);
    expect(profile.text.maxLength).toBe(16_383);
    expect(profile.text.encoding).toBe("characters");
    expect(profile.text.markdownDialect).toBe("markdown");
    expect(profile.outboundAttachments?.supportsFileUpload).toBe(true);
    expect(profile.outboundAttachments?.maxUploadBytes).toBe(100 * 1024 * 1024);
    expect(profile.inboundAttachments?.maxAttachmentCount).toBe(10);
  });

  it("exposes the configured authorized actor IDs", () => {
    const adapter = new MattermostAdapter({
      callbackHandleStore: fakeStore,
      config: { ...baseConfig, authorizedActorIds: [{ id: "alice", displayName: "" }, { id: "bob", displayName: "" }] },
      logger: silentLogger,
      websocketClient: fakeWebSocketClient(),
    });
    expect(adapter.authorizedActorIds).toEqual(["alice", "bob"]);
  });

  it("declares the channel kind 'mattermost'", () => {
    const adapter = new MattermostAdapter({
      callbackHandleStore: fakeStore,
      config: baseConfig,
      logger: silentLogger,
      websocketClient: fakeWebSocketClient(),
    });
    expect(adapter.channel).toBe("mattermost");
    expect(adapter.clientRateLimitStrategy).toBe("direct");
  });

  it("normalizes team IDs for workspace default routing", async () => {
    const wsHooks: WebSocketHooks = {
      fireMessage: () => {},
      fireClose: () => {},
    };
    const actorId = "useruseruseruseruseruser12";
    const teamId = "teamteamteamteamteamteam12";
    const events: MessagingInboundEvent[] = [];
    const adapter = new MattermostAdapter({
      callbackHandleStore: fakeStore,
      client: fakeClient4({ createdPosts: [], patchedPosts: [] }),
      config: {
        ...baseConfig,
        authorizedActorIds: [{ id: actorId, displayName: "" }],
        authorizedTeamIds: [{ id: teamId, displayName: "" }],
      },
      logger: silentLogger,
      websocketClient: fakeWebSocketClient(undefined, wsHooks),
      callbackServer: {
        start: async () => {},
        stop: async () => {},
        signContext: () => ({ hmac: "x", issuedAt: 0 }),
      } as never,
    });
    await adapter.start(async (event) => {
      events.push(event);
    });

    wsHooks.fireMessage({
      event: "posted",
      data: {
        channel_type: "O",
        channel_display_name: "Development",
        sender_name: "Harold",
        team_id: teamId,
        post: JSON.stringify({
          id: "postpostpostpostpostpost12",
          channel_id: "channelchannelchannel12345",
          user_id: actorId,
          message: "/help",
        }),
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    await adapter.stop();

    expect(events).toHaveLength(1);
    expect(events[0]?.channel.conversation).toMatchObject({
      id: "channelchannelchannel12345",
      kind: "channel",
      workspaceId: teamId,
    });
  });

  it("emits rejected activity for unauthorized actionable posts", async () => {
    const wsHooks: WebSocketHooks = {
      fireMessage: () => {},
      fireClose: () => {},
    };
    const rejectedEvents: MessagingRejectedInboundEvent[] = [];
    const adapter = new MattermostAdapter({
      callbackHandleStore: fakeStore,
      client: fakeClient4({
        createdPosts: [],
        patchedPosts: [],
      }),
      config: {
        ...baseConfig,
        authorizedActorIds: [
          { id: "haroldabcdefghijklmnopqr12", displayName: "" },
        ],
      },
      logger: silentLogger,
      websocketClient: fakeWebSocketClient(undefined, wsHooks),
      callbackServer: {
        start: async () => {},
        stop: async () => {},
        signContext: () => ({ hmac: "x", issuedAt: 0 }),
      } as never,
      now: () => 1_700_000_000_000,
    });
    adapter.onInboundRejected((event) => {
      rejectedEvents.push(event);
    });
    await adapter.start(async () => {});

    wsHooks.fireMessage({
      event: "posted",
      data: {
        channel_type: "O",
        channel_display_name: "Development",
        sender_name: "mallory",
        post: JSON.stringify({
          id: "postpostabcdefghijklmn1234",
          channel_id: "channelabcdefghijklmn12345",
          user_id: "otheruserabcdefghijklmn123",
          message: "/status",
        }),
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 5));

    expect(rejectedEvents).toEqual([
      expect.objectContaining({
        actor: expect.objectContaining({ platformUserId: "otheruserabcdefghijklmn123" }),
        channel: expect.objectContaining({
          conversation: expect.objectContaining({
            id: "channelabcdefghijklmn12345",
            kind: "channel",
          }),
        }),
        kind: "command",
        reason: "unauthorized-actor",
      }),
    ]);
  });

  it("dispatches a bare leading bot mention as the help command", async () => {
    const wsHooks: WebSocketHooks = {
      fireMessage: () => {},
      fireClose: () => {},
    };
    const events: Array<{ kind: string; command?: string; rawText?: string }> = [];
    const adapter = new MattermostAdapter({
      callbackHandleStore: fakeStore,
      client: fakeClient4({
        createdPosts: [],
        patchedPosts: [],
      }),
      config: {
        ...baseConfig,
        authorizedActorIds: [
          { id: "haroldabcdefghijklmnopqr12", displayName: "" },
        ],
      },
      logger: silentLogger,
      websocketClient: fakeWebSocketClient(undefined, wsHooks),
      callbackServer: {
        start: async () => {},
        stop: async () => {},
        signContext: () => ({ hmac: "x", issuedAt: 0 }),
      } as never,
      now: () => 1_700_000_000_000,
    });
    await adapter.start(async (event) => {
      events.push({
        kind: event.kind,
        command: event.kind === "command" ? event.command : undefined,
        rawText: event.kind === "command" ? event.rawText : undefined,
      });
    });

    wsHooks.fireMessage({
      event: "posted",
      data: {
        channel_type: "D",
        channel_display_name: "PwrAgent",
        sender_name: "harold",
        post: JSON.stringify({
          id: "postpostabcdefghijklmn1234",
          channel_id: "channelabcdefghijklmn12345",
          user_id: "haroldabcdefghijklmnopqr12",
          message: "@pwragent",
        }),
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 5));

    expect(events).toEqual([
      expect.objectContaining({
        kind: "command",
        command: "help",
        rawText: "/help",
      }),
    ]);
  });

  it("dispatches natural language after a leading bot mention as addressed text", async () => {
    const wsHooks: WebSocketHooks = {
      fireMessage: () => {},
      fireClose: () => {},
    };
    const events: MessagingInboundEvent[] = [];
    const adapter = new MattermostAdapter({
      callbackHandleStore: fakeStore,
      client: fakeClient4({
        createdPosts: [],
        patchedPosts: [],
      }),
      config: {
        ...baseConfig,
        authorizedActorIds: [
          { id: "haroldabcdefghijklmnopqr12", displayName: "" },
        ],
      },
      logger: silentLogger,
      websocketClient: fakeWebSocketClient(undefined, wsHooks),
      callbackServer: {
        start: async () => {},
        stop: async () => {},
        signContext: () => ({ hmac: "x", issuedAt: 0 }),
      } as never,
      now: () => 1_700_000_000_000,
    });
    await adapter.start(async (event) => {
      events.push(event);
    });

    wsHooks.fireMessage({
      event: "posted",
      data: {
        channel_type: "D",
        channel_display_name: "PwrAgent",
        sender_name: "harold",
        post: JSON.stringify({
          id: "postpostabcdefghijklmn1234",
          channel_id: "channelabcdefghijklmn12345",
          user_id: "haroldabcdefghijklmnopqr12",
          message: "@pwragent new phone who dis?",
          create_at: 1_699_999_999_500,
        }),
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 5));

    expect(events).toEqual([
      expect.objectContaining({
        botMention: true,
        kind: "text",
        providerSentAt: 1_699_999_999_500,
        receivedAt: 1_700_000_000_000,
        text: "new phone who dis?",
      }),
    ]);
  });

  it("rejects group DM posts from authorized actors when no workspace or conversation is authorized", async () => {
    const wsHooks: WebSocketHooks = {
      fireMessage: () => {},
      fireClose: () => {},
    };
    const events: Array<{ kind: string }> = [];
    const rejectedEvents: MessagingRejectedInboundEvent[] = [];
    const adapter = new MattermostAdapter({
      callbackHandleStore: fakeStore,
      client: fakeClient4({
        createdPosts: [],
        patchedPosts: [],
      }),
      config: {
        ...baseConfig,
        authorizedActorIds: [
          { id: "haroldabcdefghijklmnopqr12", displayName: "" },
        ],
      },
      logger: silentLogger,
      websocketClient: fakeWebSocketClient(undefined, wsHooks),
      callbackServer: {
        start: async () => {},
        stop: async () => {},
        signContext: () => ({ hmac: "x", issuedAt: 0 }),
      } as never,
      now: () => 1_700_000_000_000,
    });
    adapter.onInboundRejected((event) => {
      rejectedEvents.push(event);
    });
    await adapter.start(async (event) => {
      events.push({ kind: event.kind });
    });

    wsHooks.fireMessage({
      event: "posted",
      data: {
        channel_type: "G",
        channel_display_name: "Harold, Dana",
        sender_name: "harold",
        post: JSON.stringify({
          id: "postpostabcdefghijklmn1234",
          channel_id: "channelabcdefghijklmn12345",
          user_id: "haroldabcdefghijklmnopqr12",
          message: "/status",
        }),
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 5));

    expect(events).toEqual([]);
    expect(rejectedEvents).toEqual([
      expect.objectContaining({
        actor: expect.objectContaining({
          platformUserId: "haroldabcdefghijklmnopqr12",
        }),
        kind: "command",
        reason: "unauthorized-conversation",
      }),
    ]);
  });
});

/**
 * Regression coverage for `resolveTarget` — the audit-channel path was
 * previously reading from a nonexistent `intent.requestContext.channel`
 * field. Telegram and Discord both read from `intent.audit?.channel`;
 * Mattermost must too.
 */
describe("MattermostAdapter — outbound deliver", () => {
  function makeAdapter(spies: {
    createdPosts: CreatedPost[];
    patchedPosts: PatchedPost[];
    uploadFile?: (formData: FormData) => Promise<{ file_infos?: Array<{ id?: string }> }>;
    uploadedFiles?: FormData[];
  }) {
    return new MattermostAdapter({
      callbackHandleStore: fakeStore,
      client: fakeClient4(spies),
      config: baseConfig,
      logger: silentLogger,
      websocketClient: fakeWebSocketClient(),
      now: () => 1_700_000_000_000,
    });
  }

  function dmChannel(id = "dm-channel-id"): MessagingChannelRef {
    return {
      channel: "mattermost",
      conversation: { id, kind: "dm" },
    };
  }

  function threadChannel(): MessagingChannelRef {
    return {
      channel: "mattermost",
      conversation: {
        id: "channel-id",
        kind: "thread",
        parentId: "root-post-id",
      },
    };
  }

  it("reports channel-header title support", () => {
    const adapter = makeAdapter({ createdPosts: [], patchedPosts: [] });

    expect(adapter.supportsConversationTitle({
      channel: dmChannel(),
    })).toBe(true);
  });

  function makeMessageIntent(
    audit: { channel: MessagingChannelRef; actor?: { platformUserId: string } },
  ): MessagingSurfaceIntent {
    return {
      id: "intent-msg-1",
      kind: "message",
      createdAt: 1_700_000_000_000,
      capabilityProfile: { text: { maxLength: 16_383, encoding: "characters" } },
      parts: [{ type: "text", text: "hello" }],
      audit,
    } as unknown as MessagingSurfaceIntent;
  }

  it("resolves outbound target via intent.audit.channel (regression: f0974752)", async () => {
    const spies = { createdPosts: [] as CreatedPost[], patchedPosts: [] as PatchedPost[] };
    const adapter = makeAdapter(spies);

    const result = await adapter.deliver(
      makeMessageIntent({
        channel: dmChannel("dm-1"),
        actor: { platformUserId: "user-1" },
      }),
    );

    expect(result.outcome).toBe("presented");
    expect(spies.createdPosts).toHaveLength(1);
    expect(spies.createdPosts[0].channel_id).toBe("dm-1");
    expect(spies.createdPosts[0].message).toBe("hello");
    expect(spies.createdPosts[0].root_id).toBeUndefined();
  });

  it("uploads data images and embeds remote images in Mattermost posts", async () => {
    const spies = {
      createdPosts: [] as CreatedPost[],
      patchedPosts: [] as PatchedPost[],
      uploadedFiles: [] as FormData[],
    };
    const adapter = makeAdapter(spies);

    await adapter.deliver({
      id: "intent-images",
      kind: "message",
      createdAt: 1_700_000_000_000,
      parts: [
        { type: "text", text: "Final screenshots" },
        {
          type: "image",
          url: "data:image/png;base64,AQID",
          alt: "Local screenshot",
        },
        {
          type: "image",
          url: "https://example.com/remote-1.png",
          alt: "Remote screenshot 1",
        },
        {
          type: "image",
          url: "https://example.com/remote-2.png",
          alt: "Remote screenshot 2",
        },
      ],
      audit: {
        channel: dmChannel("dm-1"),
        actor: { platformUserId: "user-1" },
      },
    } as unknown as MessagingSurfaceIntent);

    expect(spies.uploadedFiles).toHaveLength(1);
    const uploaded = spies.uploadedFiles[0]?.get("files");
    expect(uploaded).toBeInstanceOf(Blob);
    expect(uploaded).toMatchObject({ size: 3, type: "image/png" });
    expect(spies.createdPosts).toEqual([
      expect.objectContaining({
        channel_id: "dm-1",
        file_ids: ["file-1"],
        message: "Final screenshots",
        props: {
          attachments: [
            expect.objectContaining({
              image_url: "https://example.com/remote-1.png",
            }),
            expect.objectContaining({
              image_url: "https://example.com/remote-2.png",
            }),
          ],
        },
      }),
    ]);
  });

  function makeStreamIntent(params: {
    id: string;
    text: string;
    isFinal: boolean;
    sequence: number;
    policy?: "inherit" | "enabled" | "disabled";
    audit: { channel: MessagingChannelRef; actor?: { platformUserId: string } };
  }): MessagingSurfaceIntent {
    return {
      id: params.id,
      kind: "stream_update",
      createdAt: 1_700_000_000_000,
      role: "assistant",
      markdown: params.isFinal ? "markdown" : "plain",
      policy: params.policy ?? "enabled",
      text: params.text,
      stream: {
        key: "codex:thread-1:turn-1",
        isFinal: params.isFinal,
        sequence: params.sequence,
      },
      audit: params.audit,
    } as unknown as MessagingSurfaceIntent;
  }

  it("discards stream updates when streaming is off without touching the channel", async () => {
    const spies = { createdPosts: [] as CreatedPost[], patchedPosts: [] as PatchedPost[] };
    const adapter = makeAdapter(spies); // baseConfig: streaming off

    const result = await adapter.deliver(
      makeStreamIntent({
        id: "assistant-stream-1",
        text: "partial",
        isFinal: false,
        sequence: 1,
        policy: "inherit",
        audit: { channel: dmChannel("dm-1"), actor: { platformUserId: "user-1" } },
      }),
    );

    expect(result.outcome).toBe("discarded");
    expect(spies.createdPosts).toHaveLength(0);
    expect(spies.patchedPosts).toHaveLength(0);
  });

  it("posts the first stream chunk then patches it for the rest of the turn", async () => {
    const spies = { createdPosts: [] as CreatedPost[], patchedPosts: [] as PatchedPost[] };
    const adapter = new MattermostAdapter({
      callbackHandleStore: fakeStore,
      client: fakeClient4(spies),
      config: { ...baseConfig, streamingResponses: true },
      logger: silentLogger,
      websocketClient: fakeWebSocketClient(),
      now: () => 1_700_000_000_000,
    });
    const audit = { channel: dmChannel("dm-1"), actor: { platformUserId: "user-1" } };

    const first = await adapter.deliver(
      makeStreamIntent({ id: "s1", text: "Partial", isFinal: false, sequence: 1, audit }),
    );
    expect(first.outcome).toBe("presented");

    const second = await adapter.deliver(
      makeStreamIntent({ id: "s2", text: "Partial answer", isFinal: false, sequence: 2, audit }),
    );
    expect(second.outcome).toBe("updated");

    const final = await adapter.deliver(
      makeStreamIntent({ id: "s3", text: "Partial answer, done.", isFinal: true, sequence: 3, audit }),
    );
    expect(final.outcome).toBe("updated");

    // One created post, patched twice — a single Mattermost post.
    expect(spies.createdPosts).toHaveLength(1);
    expect(spies.createdPosts[0].channel_id).toBe("dm-1");
    expect(spies.patchedPosts).toHaveLength(2);
    expect(spies.patchedPosts.every((p) => p.id === "post-1")).toBe(true);
  });

  it("splits a long text-only message across multiple posts", async () => {
    const spies = { createdPosts: [] as CreatedPost[], patchedPosts: [] as PatchedPost[] };
    const adapter = makeAdapter(spies);
    const longText = "This is a full sentence that keeps going. ".repeat(500); // ~21k chars

    const result = await adapter.deliver({
      id: "intent-long",
      kind: "message",
      createdAt: 1_700_000_000_000,
      capabilityProfile: { text: { maxLength: 16_383, encoding: "characters" } },
      parts: [{ type: "text", text: longText }],
      audit: {
        channel: dmChannel("dm-1"),
        actor: { platformUserId: "user-1" },
      },
    } as unknown as MessagingSurfaceIntent);

    expect(result.outcome).toBe("presented");
    expect(spies.createdPosts.length).toBeGreaterThan(1);
    for (const post of spies.createdPosts) {
      expect(post.message.length).toBeLessThanOrEqual(16_383);
    }
  });

  it("splits long text with images and attaches them to the final post", async () => {
    const spies = {
      createdPosts: [] as CreatedPost[],
      patchedPosts: [] as PatchedPost[],
      uploadedFiles: [] as FormData[],
    };
    const adapter = makeAdapter(spies);
    const longText = `${"This is a full sentence that keeps going. ".repeat(500)}END`;

    const result = await adapter.deliver({
      id: "intent-long-images",
      kind: "message",
      createdAt: 1_700_000_000_000,
      parts: [
        { type: "text", text: longText },
        { type: "image", url: "data:image/png;base64,AQID", alt: "Local" },
        { type: "image", url: "https://example.com/remote.png", alt: "Remote" },
      ],
      audit: {
        channel: dmChannel("dm-1"),
        actor: { platformUserId: "user-1" },
      },
    } as unknown as MessagingSurfaceIntent);

    expect(result.outcome).toBe("presented");
    expect(spies.createdPosts.length).toBeGreaterThan(1);
    expect(spies.uploadedFiles).toHaveLength(1);
    for (const post of spies.createdPosts.slice(0, -1)) {
      expect(post.file_ids).toBeUndefined();
      expect(post.props).toBeUndefined();
      expect(post.message.length).toBeLessThanOrEqual(16_383);
    }
    expect(spies.createdPosts.at(-1)).toMatchObject({
      file_ids: ["file-1"],
      message: expect.stringContaining("END"),
      props: {
        attachments: [
          expect.objectContaining({
            image_url: "https://example.com/remote.png",
          }),
        ],
      },
    });
  });

  it("returns failed outcome when neither audit.channel nor opaque postId is present", async () => {
    const spies = { createdPosts: [] as CreatedPost[], patchedPosts: [] as PatchedPost[] };
    const adapter = makeAdapter(spies);

    const result = await adapter.deliver({
      id: "intent-orphan",
      kind: "message",
      createdAt: 1_700_000_000_000,
      capabilityProfile: { text: { maxLength: 16_383, encoding: "characters" } },
      parts: [{ type: "text", text: "orphan" }],
    } as unknown as MessagingSurfaceIntent);

    expect(result.outcome).toBe("failed");
    expect(spies.createdPosts).toHaveLength(0);
  });

  it("threads replies under root_id when conversation.kind is thread", async () => {
    const spies = { createdPosts: [] as CreatedPost[], patchedPosts: [] as PatchedPost[] };
    const adapter = makeAdapter(spies);

    await adapter.deliver(
      makeMessageIntent({
        channel: threadChannel(),
        actor: { platformUserId: "user-1" },
      }),
    );

    expect(spies.createdPosts[0].channel_id).toBe("channel-id");
    expect(spies.createdPosts[0].root_id).toBe("root-post-id");
  });

  it("fails artifact delivery when file upload returns no file id", async () => {
    const spies = {
      createdPosts: [] as CreatedPost[],
      patchedPosts: [] as PatchedPost[],
      uploadedFiles: [] as FormData[],
      uploadFile: async () => ({ file_infos: [] }),
    };
    const adapter = makeAdapter(spies);

    const result = await adapter.deliver({
      id: "artifact-1",
      kind: "message",
      artifactDelivery: {
        kind: "plan",
        mode: "attachment_summary",
      },
      createdAt: 1_700_000_000_000,
      parts: [
        { type: "text", text: "Open the attachment for the full artifact." },
        {
          type: "file",
          name: "plan.md",
          data: new TextEncoder().encode("# Plan\n\nFull content"),
          mimeType: "text/markdown",
          sizeBytes: 20,
        },
      ],
      audit: {
        channel: dmChannel("dm-1"),
        actor: { platformUserId: "user-1" },
      },
    } as unknown as MessagingSurfaceIntent);

    expect(result.outcome).toBe("failed");
    expect(result.errorMessage).toContain("uploaded 0/1 artifact files");
    expect(spies.uploadedFiles).toHaveLength(1);
    expect(spies.createdPosts).toHaveLength(0);
  });

  it("clears attachments on patchPost when delivery.replaceMarkup is true and intent has no buttons", async () => {
    const spies = { createdPosts: [] as CreatedPost[], patchedPosts: [] as PatchedPost[] };
    const adapter = makeAdapter(spies);

    // First, produce a surface to update — gives us a targetSurface with opaque state.
    const initial = await adapter.deliver(
      makeMessageIntent({
        channel: dmChannel(),
        actor: { platformUserId: "user-1" },
      }),
    );
    expect(initial.outcome).toBe("presented");
    expect(initial.surface).toBeDefined();

    // Now an update intent with replaceMarkup: true — our patch must
    // explicitly send props.attachments=[] so Mattermost actually drops
    // the existing buttons (PATCH semantics keep missing fields as-is).
    const update: MessagingSurfaceIntent = {
      id: "intent-update-1",
      kind: "message",
      createdAt: 1_700_000_000_000,
      capabilityProfile: { text: { maxLength: 16_383, encoding: "characters" } },
      parts: [{ type: "text", text: "edited" }],
      delivery: { mode: "update", replaceMarkup: true },
      targetSurface: initial.surface,
    } as unknown as MessagingSurfaceIntent;

    const patched = await adapter.deliver(update);
    expect(patched.outcome).toBe("updated");
    expect(spies.patchedPosts).toHaveLength(1);
    expect(spies.patchedPosts[0].props).toBeDefined();
    expect(spies.patchedPosts[0].props?.attachments).toEqual([]);
  });
});

describe("MattermostAdapter — typing indicator", () => {
  it("emits userTyping using audit.channel when the producer omits targetSurface", async () => {
    const wsSpies = { userTyping: [] as string[] };
    const adapter = new MattermostAdapter({
      callbackHandleStore: fakeStore,
      client: fakeClient4({ createdPosts: [], patchedPosts: [] }),
      config: baseConfig,
      logger: silentLogger,
      websocketClient: fakeWebSocketClient(wsSpies),
      now: () => 1_700_000_000_000,
    });

    const result = await adapter.deliver({
      id: "intent-typing-1",
      kind: "activity",
      activity: "typing",
      state: "active",
      createdAt: 1_700_000_000_000,
      audit: {
        channel: { channel: "mattermost", conversation: { id: "dm-typing", kind: "dm" } },
      },
    } as unknown as MessagingSurfaceIntent);

    expect(result.outcome).toBe("signaled");
    expect(wsSpies.userTyping).toEqual(["dm-typing"]);
  });

  it("does not call userTyping when state is idle (Mattermost has no stop-typing RPC)", async () => {
    const wsSpies = { userTyping: [] as string[] };
    const adapter = new MattermostAdapter({
      callbackHandleStore: fakeStore,
      client: fakeClient4({ createdPosts: [], patchedPosts: [] }),
      config: baseConfig,
      logger: silentLogger,
      websocketClient: fakeWebSocketClient(wsSpies),
      now: () => 1_700_000_000_000,
    });

    const result = await adapter.deliver({
      id: "intent-typing-idle",
      kind: "activity",
      activity: "typing",
      state: "idle",
      createdAt: 1_700_000_000_000,
      audit: {
        channel: { channel: "mattermost", conversation: { id: "dm-typing", kind: "dm" } },
      },
    } as unknown as MessagingSurfaceIntent);

    expect(result.outcome).toBe("signaled");
    expect(wsSpies.userTyping).toEqual([]);
  });
});

/**
 * Regression coverage for the conversation-kind round-trip. Mattermost's
 * interactive callback body has `channel_id` but no channel type; the
 * handle store keys on `channel:kind:parentId:id`, so we stash the kind
 * in `integration.context.channelKind` at delivery time and read it back
 * at callback time. (Commit 7e9c2a2d.)
 */
describe("MattermostAdapter — conversation kind round-trip", () => {
  it("persists callback handle with the correct conversation kind for DMs", async () => {
    const persisted: MessagingCallbackHandleRecord[] = [];
    const trackingStore: MessagingCallbackHandleStore = {
      resolveCallbackHandle: async () => undefined,
      upsertCallbackHandle: async (record) => {
        persisted.push(record);
        return record;
      },
    };

    const spies = { createdPosts: [] as CreatedPost[], patchedPosts: [] as PatchedPost[] };
    const adapter = new MattermostAdapter({
      callbackHandleStore: trackingStore,
      client: fakeClient4(spies),
      config: baseConfig,
      logger: silentLogger,
      websocketClient: fakeWebSocketClient(),
      now: () => 1_700_000_000_000,
    });

    // confirmation intent has actions[] — that drives a button render
    // which exercises the callback context builder.
    const intent: MessagingSurfaceIntent = {
      id: "intent-confirm-1",
      kind: "confirmation",
      createdAt: 1_700_000_000_000,
      capabilityProfile: {
        text: { maxLength: 16_383, encoding: "characters" },
        actions: { maxActions: 25, maxLabelLength: 40 },
      },
      title: "Choose",
      body: "Pick one",
      actions: [{ id: "action-resume", label: "Resume" }],
      allowedActorIds: ["user-1", "user-2"],
      audit: {
        channel: { channel: "mattermost", conversation: { id: "dm-id", kind: "dm" } },
        actor: { platformUserId: "user-1" },
        bindingId: "binding-1",
      },
    } as unknown as MessagingSurfaceIntent;

    await adapter.deliver(intent);

    // Allow the fire-and-forget upsert to settle.
    await new Promise((r) => setTimeout(r, 0));

    expect(persisted).toHaveLength(1);
    expect(persisted[0].channel.conversation.kind).toBe("dm");
    expect(persisted[0].channel.conversation.id).toBe("dm-id");
    expect(persisted[0].actionId).toBe("action-resume");
    expect(persisted[0].allowedActorIds).toEqual(["user-1", "user-2"]);
    expect(persisted[0].bindingId).toBe("binding-1");
  });

  it("keeps shared refresh handles scoped per routed binding", async () => {
    const persisted: MessagingCallbackHandleRecord[] = [];
    const trackingStore: MessagingCallbackHandleStore = {
      resolveCallbackHandle: async () => undefined,
      upsertCallbackHandle: async (record) => {
        persisted.push(record);
        return record;
      },
    };
    const spies = { createdPosts: [] as CreatedPost[], patchedPosts: [] as PatchedPost[] };
    const adapter = new MattermostAdapter({
      callbackHandleStore: trackingStore,
      client: fakeClient4(spies),
      config: baseConfig,
      logger: silentLogger,
      websocketClient: fakeWebSocketClient(),
      now: () => 1_700_000_000_000,
    });
    const baseIntent: MessagingSurfaceIntent = {
      id: "fanout-confirmation",
      kind: "confirmation",
      createdAt: 1_700_000_000_000,
      title: "Choose",
      body: "Pick one",
      allowedActorIds: ["user-1"],
      actions: [{ id: "status:refresh", label: "Refresh" }],
    };

    await adapter.deliver({
      ...baseIntent,
      audit: {
        channel: { channel: "mattermost", conversation: { id: "channel-1", kind: "channel" } },
        actor: { platformUserId: "user-1" },
        bindingId: "binding-1",
      },
    } as MessagingSurfaceIntent);
    await adapter.deliver({
      ...baseIntent,
      audit: {
        channel: { channel: "mattermost", conversation: { id: "channel-2", kind: "channel" } },
        actor: { platformUserId: "user-1" },
        bindingId: "binding-2",
      },
    } as MessagingSurfaceIntent);

    await new Promise((r) => setTimeout(r, 0));

    expect(persisted).toHaveLength(2);
    expect(persisted[0]?.handle).toBe(persisted[1]?.handle);
    expect(persisted[0]?.id).not.toBe(persisted[1]?.id);
    expect(persisted.map((record) => record.bindingId)).toEqual([
      "binding-1",
      "binding-2",
    ]);
  });
});

/**
 * Regression coverage for the slash-command response_url path.
 * Mattermost v10.11 doesn't propagate `root_id` to outgoing webhook
 * bodies, so we route the first delivery in response to a slash
 * command via Mattermost's `response_url` endpoint instead — the
 * server posts our payload with `RootId = args.RootId` set
 * server-side, preserving thread context.
 */
describe("MattermostAdapter — slash command response_url", () => {
  it("posts to response_url and recovers post_id + root_id from getPostsSince", async () => {
    const fetchCalls: Array<{ url: string; body: unknown }> = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (url: unknown, init?: { body?: string }) => {
      fetchCalls.push({
        url: String(url),
        body: init?.body ? JSON.parse(init.body) : undefined,
      });
      return { ok: true, status: 200 } as Response;
    }) as typeof fetch;

    try {
      const spies = {
        createdPosts: [] as CreatedPost[],
        patchedPosts: [] as PatchedPost[],
        // Simulate Mattermost having posted our payload server-side
        // to a thread reply. Mattermost stamps the post with
        // `args.UserId` (invoker = harold), not the bot, and adds
        // `from_webhook = "true"` because we override `username` in
        // the response_url payload.
        postsSinceResults: [
          {
            id: "picker-post-1",
            user_id: "harold-user-id",
            root_id: "thread-root-1",
            create_at: 1_700_000_000_500,
            props: { from_webhook: "true" },
          },
        ],
      };
      const adapter = new MattermostAdapter({
        callbackHandleStore: fakeStore,
        client: fakeClient4(spies),
        config: { ...baseConfig, authorizedActorIds: [{ id: "harold-user-id", displayName: "" }] },
        logger: silentLogger,
        websocketClient: fakeWebSocketClient(),
        callbackServer: { start: async () => {}, stop: async () => {}, signContext: () => ({ hmac: "x", issuedAt: 0 }) } as never,
        now: () => 1_700_000_000_000,
      });
      // start() populates botUserId via getMe() — required because
      // the response_url post-recovery filters by bot user id.
      await adapter.start(async () => {});
      // Simulate the controller delivering an intent whose
      // targetSurface carries the response_url stash from the slash
      // command. handleSlashCommand → routingState → controller →
      // intent.targetSurface.state.opaque.responseUrl.
      const intent: MessagingSurfaceIntent = {
        id: "intent-picker-1",
        kind: "thread_picker",
        createdAt: 1_700_000_000_000,
        capabilityProfile: { text: { maxLength: 16_383, encoding: "characters" } },
        prompt: "Choose a thread",
        page: { actions: [], items: [], pageIndex: 0, pageSize: 10, totalItems: 0 },
        audit: {
          channel: { channel: "mattermost", conversation: { id: "channel-1", kind: "channel" } },
          actor: { platformUserId: "harold-user-id" },
        },
        targetSurface: {
          channel: "mattermost",
          id: "slashcmd-event-1",
          state: {
            opaque: {
              responseUrl: "https://mattermost.example.com/hooks/commands/abc123",
              responseUrlInvokerUserId: "harold-user-id",
            },
          },
        },
      } as unknown as MessagingSurfaceIntent;

      const result = await adapter.deliver(intent);

      expect(result.outcome).toBe("presented");
      expect(spies.createdPosts).toHaveLength(0); // did NOT use createPost
      expect(fetchCalls).toHaveLength(1);
      expect(fetchCalls[0].url).toBe(
        "https://mattermost.example.com/hooks/commands/abc123",
      );
      expect(fetchCalls[0].body).toMatchObject({
        response_type: "in_channel",
      });
      // Surface ref should reflect the recovered post_id + root_id
      // so subsequent updates target the right post in the thread.
      const opaque = (result.surface?.state?.opaque ?? {}) as Record<string, unknown>;
      expect(opaque.postId).toBe("picker-post-1");
      expect(opaque.rootId).toBe("thread-root-1");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("falls back to createPost when response_url POST returns non-2xx", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      ({ ok: false, status: 410 } as Response)) as typeof fetch;

    try {
      const spies = {
        createdPosts: [] as CreatedPost[],
        patchedPosts: [] as PatchedPost[],
      };
      const adapter = new MattermostAdapter({
        callbackHandleStore: fakeStore,
        client: fakeClient4(spies),
        config: baseConfig,
        logger: silentLogger,
        websocketClient: fakeWebSocketClient(),
        callbackServer: { start: async () => {}, stop: async () => {}, signContext: () => ({ hmac: "x", issuedAt: 0 }) } as never,
        now: () => 1_700_000_000_000,
      });
      await adapter.start(async () => {});
      const intent: MessagingSurfaceIntent = {
        id: "intent-fallback-1",
        kind: "thread_picker",
        createdAt: 1_700_000_000_000,
        capabilityProfile: { text: { maxLength: 16_383, encoding: "characters" } },
        prompt: "Choose a thread",
        page: { actions: [], items: [], pageIndex: 0, pageSize: 10, totalItems: 0 },
        audit: {
          channel: { channel: "mattermost", conversation: { id: "channel-1", kind: "channel" } },
          actor: { platformUserId: "user-1" },
        },
        targetSurface: {
          channel: "mattermost",
          id: "slashcmd-event-2",
          state: {
            opaque: {
              responseUrl: "https://mattermost.example.com/hooks/commands/expired",
            },
          },
        },
      } as unknown as MessagingSurfaceIntent;

      const result = await adapter.deliver(intent);

      expect(result.outcome).toBe("presented");
      expect(spies.createdPosts).toHaveLength(1); // fallback fired
      expect(spies.createdPosts[0].channel_id).toBe("channel-1");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe("summarizeThreadRoot", () => {
  it("returns short messages unchanged", () => {
    expect(summarizeThreadRoot("Wood chuck joke")).toBe("Wood chuck joke");
  });

  it("collapses internal whitespace and newlines to single spaces", () => {
    expect(summarizeThreadRoot("Wood chuck\n\njoke   how much")).toBe(
      "Wood chuck joke how much",
    );
  });

  it("trims leading and trailing whitespace", () => {
    expect(summarizeThreadRoot("   spaced   ")).toBe("spaced");
  });

  it("truncates messages over 50 chars with an ellipsis", () => {
    const long = "How much wood would a woodchuck chuck if a woodchuck could chuck wood?";
    const result = summarizeThreadRoot(long);
    expect(result.endsWith("…")).toBe(true);
    expect(result.length).toBeLessThanOrEqual(50);
  });

  it("returns empty string for empty / whitespace-only input", () => {
    expect(summarizeThreadRoot("")).toBe("");
    expect(summarizeThreadRoot("   \n\n\t  ")).toBe("");
  });
});

describe("stripBotMention", () => {
  it("returns undefined when text doesn't start with the mention", () => {
    expect(stripBotMention("hello world", "pwragent")).toBeUndefined();
    expect(stripBotMention("user said: @pwragent resume", "pwragent")).toBeUndefined();
  });

  it("strips the @<botUsername> prefix and returns the remainder", () => {
    expect(stripBotMention("@pwragent resume", "pwragent")).toBe("resume");
    expect(stripBotMention("@pwragent status with args", "pwragent")).toBe(
      "status with args",
    );
  });

  it("is case-insensitive on the username", () => {
    expect(stripBotMention("@PwrAgent resume", "pwragent")).toBe("resume");
    expect(stripBotMention("@pwragent resume", "PwrAgent")).toBe("resume");
  });

  it("ignores leading whitespace before the mention", () => {
    expect(stripBotMention("  @pwragent help", "pwragent")).toBe("help");
  });

  it("requires a word boundary so similar usernames don't false-match", () => {
    // `@pwragent2` is a DIFFERENT user; must not match `@pwragent`.
    expect(stripBotMention("@pwragent2 resume", "pwragent")).toBeUndefined();
  });

  it("returns an empty string when only the mention appears", () => {
    expect(stripBotMention("@pwragent", "pwragent")).toBe("");
    expect(stripBotMention("@pwragent   ", "pwragent")).toBe("");
  });

  it("returns undefined when botUsername is not yet set", () => {
    expect(stripBotMention("@pwragent resume", undefined)).toBeUndefined();
  });

  it("trims trailing whitespace from the remainder", () => {
    expect(stripBotMention("@pwragent  resume   ", "pwragent")).toBe("resume");
  });
});

/**
 * Regression coverage for the response_url echo loop. Mattermost's
 * server-side response_url handler stamps the resulting post with
 * the **invoking user's** user_id (not the bot's). When that post
 * broadcasts back via the WebSocket `posted` event, the standard
 * `post.user_id === botUserId` filter misses it — without additional
 * dedup, the bot's own status surface gets routed back into the
 * bound thread as inbound user text and the agent starts a turn
 * responding to its own status block.
 *
 * Verified against Mattermost release-10.11 source
 * (server/channels/app/command.go):
 *   post.UserId = args.UserId   // invoker, not bot
 *   if isBotPost { post.AddProp(PostPropsFromWebhook, "true") }
 */
describe("MattermostAdapter — response_url echo dedup", () => {
  it("does not dispatch a text event for posts we created via response_url", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => ({ ok: true, status: 200 } as Response)) as typeof fetch;

    try {
      const spies = {
        createdPosts: [] as CreatedPost[],
        patchedPosts: [] as PatchedPost[],
        // Mattermost's response_url posts have user_id = invoker
        // (harold), not the bot. Recovery filter must accommodate.
        postsSinceResults: [
          {
            id: "echoed-post-1",
            user_id: "harold-user-id",
            root_id: "thread-root-1",
            create_at: 1_700_000_000_500,
          },
        ],
      };
      const wsHooks: WebSocketHooks = {
        fireMessage: () => {},
        fireClose: () => {},
      };
      const inboundEvents: Array<{ kind: string }> = [];
      const adapter = new MattermostAdapter({
        callbackHandleStore: fakeStore,
        client: fakeClient4(spies),
        config: { ...baseConfig, authorizedActorIds: [{ id: "harold-user-id", displayName: "" }] },
        logger: silentLogger,
        websocketClient: fakeWebSocketClient(undefined, wsHooks),
        callbackServer: {
          start: async () => {},
          stop: async () => {},
          signContext: () => ({ hmac: "x", issuedAt: 0 }),
        } as never,
        now: () => 1_700_000_000_000,
      });
      await adapter.start(async (event) => {
        inboundEvents.push({ kind: event.kind });
      });

      // Step 1: deliver a status surface via response_url.
      // Mattermost creates a post server-side with
      // UserId = invoker (harold).
      const intent: MessagingSurfaceIntent = {
        id: "intent-status-1",
        kind: "status",
        createdAt: 1_700_000_000_000,
        capabilityProfile: { text: { maxLength: 16_383, encoding: "characters" } },
        text: "Binding: Wood chuck joke (codex)",
        audit: {
          channel: { channel: "mattermost", conversation: { id: "channel-1", kind: "channel" } },
          actor: { platformUserId: "harold-user-id" },
        },
        targetSurface: {
          channel: "mattermost",
          id: "slashcmd-event-1",
          state: {
            opaque: {
              responseUrl: "https://mattermost.example.com/hooks/commands/abc123",
              responseUrlInvokerUserId: "harold-user-id",
            },
          },
        },
      } as unknown as MessagingSurfaceIntent;
      await adapter.deliver(intent);

      // Step 2: Mattermost broadcasts the post via WS posted. The
      // post is attributed to harold (not the bot). props.from_webhook
      // is "true" because the response_url payload set the username
      // override (which Mattermost recognizes as a bot post).
      wsHooks.fireMessage({
        event: "posted",
        data: {
          channel_type: "O",
          channel_display_name: "Development",
          sender_name: "harold",
          post: JSON.stringify({
            id: "echoed-post-1",
            channel_id: "channel-1",
            user_id: "harold-user-id",
            message: "Binding: Wood chuck joke (codex)",
            root_id: "thread-root-1",
            props: { from_webhook: "true" },
          }),
        },
      });
      // Allow the async listener path to settle.
      await new Promise((r) => setTimeout(r, 5));

      // Step 3: we should NOT have dispatched a text event for the
      // echoed post — it's our own response, not user input.
      const textEvents = inboundEvents.filter((e) => e.kind === "text");
      expect(textEvents).toHaveLength(0);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

/**
 * Runtime-error fan-out — sustained websocket disconnect (bad URL,
 * server unreachable, mid-run network drop) drives `onRuntimeError`,
 * which the desktop runtime uses to flip platform health to `errored`.
 * The renderer then turns the status-bar dot red. The Mattermost icon
 * itself stays unaltered (brand guidelines require it) — that's an
 * `<img>`-vs-`<svg>` render-shape concern handled in the renderer.
 */
describe("MattermostAdapter — onRuntimeError", () => {
  function buildHooks(): WebSocketHooks {
    return {
      fireMessage: () => {},
      fireClose: () => {},
    };
  }

  async function startedAdapter(hooks: WebSocketHooks) {
    const adapter = new MattermostAdapter({
      callbackHandleStore: fakeStore,
      config: baseConfig,
      logger: silentLogger,
      // Stub the callback server so adapter.start() doesn't try to
      // bind a real HTTP listener. The cast is intentional — we only
      // exercise the websocket lifecycle here.
      callbackServer: {
        start: async () => {},
        stop: async () => {},
      } as unknown as ConstructorParameters<
        typeof MattermostAdapter
      >[0]["callbackServer"],
      websocketClient: fakeWebSocketClient(undefined, hooks),
      client: fakeClient4({ createdPosts: [], patchedPosts: [] }),
    });
    await adapter.start(async () => {});
    return adapter;
  }

  it("does not fire on transient closes below the failure threshold", async () => {
    const hooks = buildHooks();
    const adapter = await startedAdapter(hooks);
    const reasons: string[] = [];
    adapter.onRuntimeError((reason) => reasons.push(reason));

    hooks.fireClose(1);
    hooks.fireClose(2);

    expect(reasons).toEqual([]);
    await adapter.stop();
  });

  it("fires once with a descriptive reason at the threshold", async () => {
    const hooks = buildHooks();
    const adapter = await startedAdapter(hooks);
    const reasons: string[] = [];
    adapter.onRuntimeError((reason) => reasons.push(reason));

    hooks.fireClose(1);
    hooks.fireClose(2);
    hooks.fireClose(3);

    expect(reasons).toHaveLength(1);
    expect(reasons[0]).toContain("websocket disconnected");
    expect(reasons[0]).toContain("3");
    await adapter.stop();
  });

  it("latches — does not double-fire when retries continue past the threshold", async () => {
    const hooks = buildHooks();
    const adapter = await startedAdapter(hooks);
    const reasons: string[] = [];
    adapter.onRuntimeError((reason) => reasons.push(reason));

    hooks.fireClose(3);
    hooks.fireClose(4);
    hooks.fireClose(8);

    expect(reasons).toHaveLength(1);
    await adapter.stop();
  });

  it("suppresses fan-out for closes that happen as part of stop()", async () => {
    const hooks = buildHooks();
    const adapter = await startedAdapter(hooks);
    const reasons: string[] = [];
    adapter.onRuntimeError((reason) => reasons.push(reason));

    // Real WebSocketClient.close() during stop() fires the close
    // listener too; we don't want stop()-induced closes to flap the
    // health indicator.
    let closedDuringStop = false;
    const stopPromise = adapter.stop().then(() => {
      closedDuringStop = true;
    });
    hooks.fireClose(7); // happens after stopping = true
    await stopPromise;
    expect(closedDuringStop).toBe(true);
    expect(reasons).toEqual([]);
  });

  it("re-arms after stop + start so a subsequent run can flip to errored again", async () => {
    const hooks = buildHooks();
    const adapter = await startedAdapter(hooks);
    const reasons: string[] = [];
    adapter.onRuntimeError((reason) => reasons.push(reason));

    hooks.fireClose(3);
    expect(reasons).toHaveLength(1);

    await adapter.stop();
    // stop() clears the listener set, so we must re-subscribe.
    await adapter.start(async () => {});
    adapter.onRuntimeError((reason) => reasons.push(reason));
    hooks.fireClose(3);

    expect(reasons).toHaveLength(2);
    await adapter.stop();
  });
});


describe("Mattermost automation surfaces", () => {
  it.each(["D", "G"])("normalizes %s messages and replies, then sends to the conversation", async (channelType) => {
    const userId = "haroldabcdefghijklmnopqr12";
    const channelId = "channelabcdefghijklmn12345";
    const rootId = "postpostabcdefghijklmn1234";
    const spies = { createdPosts: [] as CreatedPost[], patchedPosts: [] as PatchedPost[] };
    const client = fakeClient4(spies);
    client.createDirectChannel = vi.fn(async () => ({ id: channelId })) as unknown as typeof client.createDirectChannel;
    client.getPost = vi.fn(async () => ({ message: "Root message" })) as unknown as typeof client.getPost;
    const hooks = {} as WebSocketHooks;
    const adapter = new MattermostAdapter({
      client, websocketClient: fakeWebSocketClient(undefined, hooks),
      callbackHandleStore: fakeStore,
      callbackServer: { start: async () => {}, stop: async () => {}, signContext: () => ({ hmac: "x", issuedAt: 0 }) } as never,
      config: { ...baseConfig, authorizedActorIds: [{ id: userId, displayName: "Peer" }], authorizedConversationIds: channelType === "G" ? [{ id: channelId, displayName: "Group DM" }] : [] },
      logger: silentLogger,
    });
    const events: MessagingInboundEvent[] = [];
    await adapter.start(async (event) => { events.push(event); });
    for (const root of [undefined, rootId]) {
      hooks.fireMessage({ event: "posted", data: {
        channel_type: channelType, sender_name: "Peer",
        post: JSON.stringify({ id: "replyabcdefghijklmnopqr123", channel_id: channelId, user_id: userId, root_id: root, message: "Alert" }),
      } });
    }
    await vi.waitFor(() => expect(events).toHaveLength(2));
    expect(events[0]?.channel.conversation).toMatchObject({ id: channelId, kind: channelType === "D" ? "dm" : "channel" });
    expect(events[1]?.channel.conversation).toMatchObject({ id: channelId, kind: "thread", parentConversationId: channelId });
    if (channelType === "D") {
      expect(events[1]?.channel.conversation.isDirectMessage).toBe(true);
      const resolved = await adapter.resolveDirectConversation(userId);
      expect(client.createDirectChannel).toHaveBeenCalledWith(["bot-user-id", userId]);
      expect(resolved.conversation).toMatchObject({ id: channelId, kind: "dm" });
    }
    await adapter.deliver({
      id: "result", kind: "message", role: "assistant", createdAt: 1,
      parts: [{ type: "text", text: "Completed" }],
      audit: { channel: events[0]!.channel, actor: events[0]!.actor, occurredAt: 1 },
    });
    expect(spies.createdPosts.at(-1)).toMatchObject({ channel_id: channelId, message: expect.stringContaining("Completed") });
    await adapter.stop();
  });
});

/**
 * Before the observed set, a Mattermost channel automation fired only for
 * authorized contacts: every other sender's post was dropped at the actor
 * gate.
 */
describe("observed channels", () => {
  const OPERATOR = "haroldabcdefghijklmnopqr12";
  const OUTSIDER = "outsiderabcdefghijklmnop12";
  const CHANNEL = "channelabcdefghijklmn12345";
  const OTHER_CHANNEL = "otherchanabcdefghijklm1234";

  const startObserved = async (observed: string[]) => {
    const hooks = {} as WebSocketHooks;
    const adapter = new MattermostAdapter({
      client: fakeClient4({ createdPosts: [], patchedPosts: [] }),
      websocketClient: fakeWebSocketClient(undefined, hooks),
      callbackHandleStore: fakeStore,
      callbackServer: { start: async () => {}, stop: async () => {}, signContext: () => ({ hmac: "x", issuedAt: 0 }) } as never,
      config: {
        ...baseConfig,
        authorizedActorIds: [{ id: OPERATOR, displayName: "Operator" }],
        authorizedConversationIds: [
          { id: CHANNEL, displayName: "alerts" },
          { id: OTHER_CHANNEL, displayName: "general" },
        ],
      },
      logger: silentLogger,
    });
    adapter.updateObservedConversations(observed);
    const events: MessagingInboundEvent[] = [];
    const rejected: MessagingRejectedInboundEvent[] = [];
    adapter.onInboundRejected((event) => { rejected.push(event); });
    await adapter.start(async (event) => { events.push(event); });
    let postNumber = 0;
    const post = (params: { userId: string; message: string; channelId?: string; rootId?: string }) => {
      postNumber += 1;
      hooks.fireMessage({ event: "posted", data: {
        channel_type: "O", sender_name: params.userId === OPERATOR ? "Operator" : "Alertbot",
        post: JSON.stringify({
          id: `post${String(postNumber).padStart(22, "0")}`,
          channel_id: params.channelId ?? CHANNEL,
          user_id: params.userId,
          ...(params.rootId ? { root_id: params.rootId } : {}),
          message: params.message,
        }),
      } });
    };
    return { adapter, events, post, rejected };
  };

  it("forwards an outside sender's post in a watched channel as observed only", async () => {
    const { adapter, events, post, rejected } = await startObserved([CHANNEL]);

    post({ userId: OUTSIDER, message: "Deploy failed on prod" });
    await vi.waitFor(() => expect(events).toHaveLength(1));

    expect(events[0]).toMatchObject({
      kind: "text",
      observedOnly: true,
      text: "Deploy failed on prod",
      actor: { platformUserId: OUTSIDER },
    });
    expect(rejected).toEqual([]);
    await adapter.stop();
  });

  it("drops an outside sender in a channel nothing watches, silently", async () => {
    const { adapter, events, post, rejected } = await startObserved([CHANNEL]);

    post({ userId: OUTSIDER, message: "chatter", channelId: OTHER_CHANNEL });
    post({ userId: OPERATOR, message: "control", channelId: OTHER_CHANNEL });
    await vi.waitFor(() => expect(events).toHaveLength(1));

    expect(events[0]).toMatchObject({ text: "control" });
    expect(rejected).toEqual([]);
    await adapter.stop();
  });

  it.each(["/status", "@pwragent"])(
    "rejects an outside sender's command %j in a watched channel",
    async (message) => {
      // Observation is not authorization, and it must not hide the attempt.
      const { adapter, events, post, rejected } = await startObserved([CHANNEL]);

      post({ userId: OUTSIDER, message });
      await vi.waitFor(() => expect(rejected).toHaveLength(1));

      expect(events).toEqual([]);
      expect(rejected[0]).toMatchObject({ kind: "command", reason: "unauthorized-actor" });
      await adapter.stop();
    },
  );

  it("keeps the channel gate: a watched but unauthorized channel stays silent", async () => {
    const unauthorized = "strangerabcdefghijklmn1234";
    const { adapter, events, post, rejected } = await startObserved([unauthorized]);

    post({ userId: OUTSIDER, message: "alert", channelId: unauthorized });
    post({ userId: OPERATOR, message: "control" });
    await vi.waitFor(() => expect(events).toHaveLength(1));

    expect(events[0]).toMatchObject({ text: "control" });
    expect(rejected).toEqual([]);
    await adapter.stop();
  });
});

describe("MattermostAdapter — inbound-rejected listeners", () => {
  it("keeps notifying after a listener throws or rejects, and logs both", async () => {
    const wsHooks: WebSocketHooks = { fireMessage: () => {}, fireClose: () => {} };
    const warn = vi.fn();
    const adapter = new MattermostAdapter({
      callbackHandleStore: fakeStore,
      client: fakeClient4({ createdPosts: [], patchedPosts: [] }),
      config: {
        ...baseConfig,
        authorizedActorIds: [{ id: "haroldabcdefghijklmnopqr12", displayName: "" }],
      },
      logger: { ...silentLogger, warn },
      websocketClient: fakeWebSocketClient(undefined, wsHooks),
      callbackServer: {
        start: async () => {},
        stop: async () => {},
        signContext: () => ({ hmac: "x", issuedAt: 0 }),
      } as never,
      now: () => 1_700_000_000_000,
    });
    const probe = failingInboundRejectedListeners();
    for (const listener of probe.listeners) adapter.onInboundRejected(listener);
    await adapter.start(async () => {});
    probe.watch();

    wsHooks.fireMessage({
      event: "posted",
      data: {
        channel_type: "O",
        channel_display_name: "Development",
        sender_name: "mallory",
        post: JSON.stringify({
          id: "postpostabcdefghijklmn1234",
          channel_id: "channelabcdefghijklmn12345",
          user_id: "otheruserabcdefghijklmn123",
          message: "/status",
        }),
      },
    });
    await probe.settle();

    expect(probe.received).toEqual([
      expect.objectContaining({ reason: "unauthorized-actor" }),
    ]);
    expect(probe.unhandled).toEqual([]);
    for (const error of probe.errors) {
      expect(warn).toHaveBeenCalledWith("mattermost inbound-rejected listener failed", {
        error: error.message,
        kind: "command",
        reason: "unauthorized-actor",
      });
    }
  });
});

it("cancels oversized downloads and preserves metadata at the byte limit", async () => {
  const adapter = new MattermostAdapter({
    callbackHandleStore: fakeStore, config: baseConfig, logger: silentLogger,
  });
  const fetchSpy = vi.spyOn(globalThis, "fetch");
  try {
    await checkAttachmentDownload((request, response) => {
      fetchSpy.mockImplementationOnce(async (_, init) => {
        expect(init?.signal).toBe(request.signal);
        return response;
      });
      return adapter.downloadAttachment({
        ...request,
        attachment: { ...request.attachment, state: { opaque: { fileId: "file" } } },
      });
    });
  } finally {
    fetchSpy.mockRestore();
  }
});

describe("signed Mattermost button delivery", () => {
  it("dispatches each fresh mutation once across retries and restarts, but allows repeated navigation", async () => {
    const actor = "defghijklmnopqrstu12345678";
    const channel = "abcdefghijklmnopqrstu12345";
    const callbackBaseUrl = "http://127.0.0.1:47982/";
    const records = new Map<string, MessagingCallbackHandleRecord>();
    const store = {
      async upsertCallbackHandle(record: MessagingCallbackHandleRecord) {
        records.set(record.id, record);
        return record;
      },
      async resolveCallbackHandle({ handle, nonce }: { handle: string; nonce?: string }) {
        return [...records.values()].reverse().find((item) =>
          item.handle === handle && (nonce === undefined || item.nonce === nonce),
        );
      },
      async consumeCallbackNonce(id: string, nonce: string) {
        const record = records.get(id);
        if (!record || record.nonce !== nonce) return false;
        delete record.nonce;
        return true;
      },
    };
    const spies = { createdPosts: [] as CreatedPost[], patchedPosts: [] as PatchedPost[] };
    const issued = 1_700_000_000_000;
    let now = issued;
    const client = fakeClient4(spies);
    const createAdapter = () => new MattermostAdapter({
      callbackHandleStore: store,
      client,
      config: { ...baseConfig, callbackBaseUrl, authorizedActorIds: [{ id: actor, displayName: "" }] },
      logger: silentLogger,
      websocketClient: fakeWebSocketClient(),
      now: () => now,
    });
    const events: MessagingInboundEvent[] = [];
    const listener = async (event: MessagingInboundEvent) => { events.push(event); };
    let adapter = createAdapter();
    await adapter.start(listener);
    try {
      const mutations = [
        "approval:mcp:accept", "status:set-runtime-mode", "status:set-permissions",
        "queued-turn:retry:1", "queued-turn:steer:1", "unknown",
      ];
      const navigation = ["status:refresh", "browse:page:next", "help:page:prev", "todo:refresh"];
      const actions = [...mutations, ...navigation, "status:permissions", "status:stop"];
      const deliver = async (bindingId: string) => adapter.deliver({
        id: "signed-buttons", kind: "confirmation", createdAt: issued, browseSessionId: "browser",
        title: "Choose", body: "Pick one", allowedActorIds: [actor],
        actions: actions.map((id) => ({ id, label: id })),
        audit: {
          bindingId,
          channel: { channel: "mattermost", conversation: { id: channel, kind: "dm" } },
          actor: { platformUserId: actor },
        },
      } as MessagingSurfaceIntent);
      // Click the original delivery after a second binding receives the same intent.
      await deliver("first");
      await deliver("second");
      // Re-rendering the same binding must leave the visible buttons
      // usable when Mattermost rejects the replacement.
      vi.spyOn(client, "createPost").mockRejectedValueOnce(new Error("delivery failed"));
      expect((await deliver("first")).outcome).toBe("failed");
      const attachments = spies.createdPosts[0]?.props?.attachments as MattermostMessageAttachment[];
      const contexts = attachments.flatMap((item) => item.actions?.map((button) => button.integration.context) ?? []);
      expect(contexts).toHaveLength(actions.length);
      const submit = async (actionId: string, overrides = {}, user = actor) => {
        const context = contexts.find((item) => item.actionId === actionId);
        const response = await fetch(callbackBaseUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json", Connection: "close" },
          body: JSON.stringify({
            user_id: user, channel_id: channel, post_id: "bcdefghijklmnopqrstu123456",
            context: { ...context, ...overrides },
          }),
        });
        expect(response.status).toBe(200);
        await response.text();
      };
      await submit(mutations[0], {}, "bcdefghijklmnopqrstu123456");
      await submit(mutations[0], { handle: contexts[1].handle });
      expect.soft(events).toHaveLength(0);
      events.length = 0;
      for (const id of mutations) {
        await Promise.all([submit(id), submit(id)]);
        expect.soft(events.splice(0), id).toMatchObject([{ kind: "callback", actionId: id }]);
      }
      await adapter.stop();
      adapter = createAdapter();
      await adapter.start(listener);
      for (const id of mutations) await submit(id);
      expect.soft(events.splice(0)).toHaveLength(0);
      now = issued - 60_001;
      await submit("status:stop");
      now = issued + 15 * 60_000 + 1;
      await submit("status:permissions");
      expect.soft(events.splice(0)).toHaveLength(0);
      for (const id of navigation) {
        await submit(id);
        await submit(id);
        if (id === "browse:page:next") {
          for (const event of events) {
            if (event.kind !== "callback") throw new Error("Expected a navigation callback");
            // The controller resolves interaction.id again to load the clicked session.
            const clicked = await store.resolveCallbackHandle({ handle: event.interaction.id });
            expect(clicked?.browseSessionId).toBe("browser");
          }
        }
        expect(new Set(events.splice(0).map((event) => event.id)).size).toBe(2);
      }
      // Old records had no session id. The controller falls back to the
      // active browser only when the interaction id misses the handle store.
      for (const record of records.values()) delete record.browseSessionId;
      await submit("browse:page:next");
      expect(events.splice(0)).toMatchObject([{
        kind: "callback", interaction: { id: "bcdefghijklmnopqrstu123456" },
      }]);
      now = issued + 30 * 86_400_000 + 1;
      await submit("status:refresh");
      expect(events).toHaveLength(0);
    } finally {
      await adapter.stop();
    }
  });
});
