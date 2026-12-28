import { isTransientMessagingConnectionError } from "@pwragent/messaging-interface";
import { createCipheriv, createHash } from "node:crypto";
import { IncomingMessage, ServerResponse } from "node:http";
import { Socket, type AddressInfo } from "node:net";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createFeishuApi,
  FeishuAdapter,
  parseFeishuCommandText,
  type FeishuApi,
} from "../feishu-adapter.ts";
import type {
  MessagingCallbackHandleRecord,
  MessagingCallbackHandleStore,
  MessagingChannelRef,
  MessagingAdapterDiagnosticEvent,
  MessagingAdapterValidationRejectionReason,
  MessagingInboundEvent,
  MessagingRejectedInboundEvent,
  MessagingSurfaceIntent,
} from "@pwragent/messaging-interface";
import { checkAttachmentDownload, failingInboundRejectedListeners } from "@pwragent/messaging-interface/testing";

const baseConfig = {
  appId: "cli_test",
  appSecret: "secret",
  authorizedActorIds: [{ id: "ou_user", displayName: "Alice" }],
  channel: "feishu" as const,
  inboundMode: "webhook" as const,
  tenantUrl: "https://open.feishu.cn",
  verificationToken: "verify-token",
};

// The HTTP response must already be ended when the synchronous audit starts.
async function expectFeishuValidationAfterResponse(
  adapter: FeishuAdapter,
  payload: Parameters<FeishuAdapter["handleWebhookPayload"]>[0],
  statusCode: number,
  reason: MessagingAdapterValidationRejectionReason,
): Promise<void> {
  const request = new IncomingMessage(new Socket());
  request.method = "POST";
  request.push(Buffer.from(JSON.stringify(payload)));
  request.push(null);
  const response = new ServerResponse(request);
  const observed: Array<{ ended: boolean; event: MessagingRejectedInboundEvent }> = [];
  const unsubscribe = adapter.onInboundRejected((event) => {
    observed.push({ ended: response.writableEnded, event });
  });
  try {
    await adapter["handleWebhookRequest"](request, response);
    expect(response.statusCode).toBe(statusCode);
    expect(observed).toEqual([{
      ended: true,
      event: { kind: "validation", reason, receivedAt: 1_700_000_000_000 },
    }]);
  } finally {
    unsubscribe();
  }
}

function fakeStore(): MessagingCallbackHandleStore & {
  records: MessagingCallbackHandleRecord[];
} {
  const records: MessagingCallbackHandleRecord[] = [];
  return {
    records,
    resolveCallbackHandle: async (params) =>
      records.find(
        (record) =>
          record.handle === params.handle
          && record.allowedActorIds.includes(params.actorId)
          && conversationKey(record.channel) === conversationKey(params.channel),
      ),
    upsertCallbackHandle: async (record) => {
      records.push(record);
      return record;
    },
  };
}

function conversationKey(channel: MessagingChannelRef): string {
  return [
    channel.channel,
    channel.conversation.kind,
    channel.conversation.parentId ?? "",
    channel.conversation.id,
  ].join(":");
}

function encryptFeishuPayload(payload: unknown, encryptKey: string): string {
  const keyHash = createHash("sha256");
  keyHash.update(encryptKey);
  const key = keyHash.digest();
  const iv = Buffer.alloc(16, 1);
  const cipher = createCipheriv("aes-256-cbc", key, iv);
  return Buffer.concat([
    iv,
    cipher.update(JSON.stringify(payload), "utf8"),
    cipher.final(),
  ]).toString("base64");
}

/**
 * Feishu's documented signature, written out independently of the adapter:
 * sha256 over timestamp, nonce, Encrypt Key and the exact request body.
 */
function signFeishuBody(params: {
  body: string;
  encryptKey: string;
  nonce: string;
  timestamp: string;
}): string {
  return createHash("sha256")
    .update(params.timestamp + params.nonce + params.encryptKey + params.body)
    .digest("hex");
}

function signedFeishuHeaders(
  body: string,
  encryptKey: string,
): Record<string, string> {
  const timestamp = "1700000000";
  const nonce = "nonce-1";
  return {
    "content-type": "application/json",
    "x-lark-request-nonce": nonce,
    "x-lark-request-timestamp": timestamp,
    "x-lark-signature": signFeishuBody({ body, encryptKey, nonce, timestamp }),
  };
}

function webhookServerPort(adapter: FeishuAdapter): number {
  const address = (adapter as unknown as {
    server: { address(): AddressInfo | string | null };
  }).server.address();
  if (!address || typeof address === "string") {
    throw new Error("Expected Feishu test webhook server to listen on TCP");
  }
  return address.port;
}

function fakeApi(spies: {
  deleted?: string[];
  downloaded?: unknown[];
  uploaded?: unknown[];
  sent?: unknown[];
  updated?: unknown[];
}): FeishuApi {
  return {
    deleteMessage: async ({ messageId }) => {
      spies.deleted?.push(messageId);
    },
    downloadFile: async (params) => {
      spies.downloaded?.push(params);
      return new Uint8Array([1, 2, 3]);
    },
    getBotInfo: async () => ({
      appName: "PwrAgent",
      openId: "ou_bot",
      tenantKey: "tenant_1",
    }),
    uploadImage: async (params) => {
      spies.uploaded?.push(params);
      return { imageKey: `img_${spies.uploaded?.length ?? 1}` };
    },
    sendMessage: async (params) => {
      spies.sent?.push(params);
      return { messageId: "om_sent", chatId: params.receiveId };
    },
    updateMessage: async (params) => {
      spies.updated?.push(params);
      return { messageId: params.messageId };
    },
  };
}

describe("FeishuAdapter", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("closes a persistent connection while startup is still pending", async () => {
    let rejectStart!: (reason?: unknown) => void;
    const pendingStart = new Promise<never>((_resolve, reject) => {
      rejectStart = reject;
    });
    const close = vi.fn();
    const startConnection = vi.fn(async () => await pendingStart);
    const { inboundMode: _inboundMode, ...persistentConfig } = baseConfig;
    const adapter = new FeishuAdapter({
      config: persistentConfig,
      callbackHandleStore: fakeStore(),
      api: fakeApi({}),
      wsClientFactory: () => ({
        close,
        start: startConnection,
      }),
    });

    const startPromise = adapter.start(async () => undefined);
    await vi.waitFor(() => {
      expect(startConnection).toHaveBeenCalledTimes(1);
    });
    await adapter.stop();

    expect(close).toHaveBeenCalledWith({ force: true });
    rejectStart(new Error("persistent connection rejected after stop"));
    await expect(startPromise).rejects.toThrow(
      "persistent connection rejected after stop",
    );
  });

  it("does not let stale identity lookup stop a newer lifecycle", async () => {
    let resolveFirstBotInfo!: (value: Awaited<ReturnType<FeishuApi["getBotInfo"]>>) => void;
    const firstBotInfo = new Promise<Awaited<ReturnType<FeishuApi["getBotInfo"]>>>(
      (resolve) => {
        resolveFirstBotInfo = resolve;
      },
    );
    const api = fakeApi({});
    const botInfo = await api.getBotInfo();
    api.getBotInfo = vi.fn()
      .mockImplementationOnce(async () => await firstBotInfo)
      .mockResolvedValueOnce(botInfo);
    let connectionOpen = false;
    const close = vi.fn(() => {
      connectionOpen = false;
    });
    const { inboundMode: _inboundMode, ...persistentConfig } = baseConfig;
    const adapter = new FeishuAdapter({
      config: persistentConfig,
      callbackHandleStore: fakeStore(),
      api,
      wsClientFactory: () => ({
        close,
        start: vi.fn(async () => {
          connectionOpen = true;
        }),
      }),
    });

    const staleStart = adapter.start(async () => undefined);
    await vi.waitFor(() => {
      expect(api.getBotInfo).toHaveBeenCalledTimes(1);
    });
    await adapter.stop();

    const currentStart = adapter.start(async () => undefined);
    await currentStart;
    resolveFirstBotInfo(botInfo);
    await staleStart;

    expect(close).not.toHaveBeenCalled();
    expect(connectionOpen).toBe(true);
  });

  it("declares Feishu capabilities", () => {
    const adapter = new FeishuAdapter({
      config: baseConfig,
      callbackHandleStore: fakeStore(),
      api: fakeApi({}),
    });

    expect(adapter.channel).toBe("feishu");
    expect(adapter.authorizedActorIds).toEqual(["ou_user"]);
    expect(adapter.clientRateLimitStrategy).toBe("direct");
    expect(adapter.capabilityProfile.actions?.maxActions).toBe(20);
    expect(adapter.capabilityProfile.text.markdownDialect).toBe("feishu-md");
    expect(adapter.capabilityProfile.outboundAttachments?.supportsImageUpload).toBe(true);
  });

  it("uploads assistant images and renders them in an interactive card", async () => {
    const spies: { sent: unknown[]; uploaded: unknown[] } = {
      sent: [],
      uploaded: [],
    };
    const adapter = new FeishuAdapter({
      config: baseConfig,
      callbackHandleStore: fakeStore(),
      api: fakeApi(spies),
      now: () => 1_700_000_000_000,
    });

    await adapter.deliver({
      id: "assistant-images",
      kind: "message",
      createdAt: 1,
      role: "assistant",
      parts: [
        { type: "text", text: "Final screenshot" },
        {
          type: "image",
          url: "data:image/png;base64,AQID",
          alt: "Worktrees overview",
        },
      ],
      audit: {
        actor: { platformUserId: "ou_user" },
        channel: {
          channel: "feishu",
          conversation: { id: "ou_user", kind: "dm" },
        },
        occurredAt: 1,
      },
    });

    expect(spies.uploaded).toHaveLength(1);
    expect(spies.uploaded[0]).toMatchObject({
      mimeType: "image/png",
      name: "assistant-image-2.png",
    });
    expect(Array.from((spies.uploaded[0] as { data: Uint8Array }).data)).toEqual([
      1,
      2,
      3,
    ]);
    expect(spies.sent).toEqual([
      expect.objectContaining({
        card: expect.objectContaining({
          elements: expect.arrayContaining([
            {
              tag: "img",
              img_key: "img_1",
              alt: { tag: "plain_text", content: "Worktrees overview" },
            },
          ]),
        }),
        text: undefined,
      }),
    ]);
  });

  function streamIntent(params: {
    id: string;
    text: string;
    isFinal: boolean;
    sequence: number;
    policy?: "inherit" | "enabled" | "disabled";
  }) {
    return {
      id: params.id,
      kind: "stream_update" as const,
      createdAt: 1,
      role: "assistant" as const,
      markdown: params.isFinal ? ("markdown" as const) : ("plain" as const),
      policy: params.policy ?? ("enabled" as const),
      text: params.text,
      stream: {
        key: "codex:thread-1:turn-1",
        isFinal: params.isFinal,
        sequence: params.sequence,
      },
      audit: {
        actor: { platformUserId: "ou_user" },
        bindingId: "binding-1",
        channel: {
          channel: "feishu" as const,
          conversation: { id: "ou_user", kind: "dm" as const },
        },
        occurredAt: 1,
      },
    };
  }

  it("discards stream updates when streaming is off without touching the chat", async () => {
    const spies: { sent: unknown[]; updated: unknown[] } = { sent: [], updated: [] };
    const adapter = new FeishuAdapter({
      config: baseConfig, // streaming off
      callbackHandleStore: fakeStore(),
      api: fakeApi(spies),
      now: () => 1_700_000_000_000,
    });

    await expect(
      adapter.deliver(
        streamIntent({ id: "s1", text: "partial", isFinal: false, sequence: 1, policy: "inherit" }),
      ),
    ).resolves.toMatchObject({ channel: "feishu", outcome: "discarded" });
    expect(spies.sent).toEqual([]);
    expect(spies.updated).toEqual([]);
  });

  it("sends the first stream chunk then updates it for the rest of the turn", async () => {
    const spies: { sent: unknown[]; updated: Array<{ messageId: string }> } = {
      sent: [],
      updated: [],
    };
    const adapter = new FeishuAdapter({
      config: { ...baseConfig, streamingResponses: true },
      callbackHandleStore: fakeStore(),
      api: fakeApi(spies),
      now: () => 1_700_000_000_000,
    });

    await expect(
      adapter.deliver(streamIntent({ id: "s1", text: "Partial", isFinal: false, sequence: 1 })),
    ).resolves.toMatchObject({ channel: "feishu", outcome: "presented" });
    await expect(
      adapter.deliver(streamIntent({ id: "s2", text: "Partial answer", isFinal: false, sequence: 2 })),
    ).resolves.toMatchObject({ channel: "feishu", outcome: "updated" });
    await expect(
      adapter.deliver(streamIntent({ id: "s3", text: "Partial answer, done.", isFinal: true, sequence: 3 })),
    ).resolves.toMatchObject({ channel: "feishu", outcome: "updated" });

    // One send (first chunk), two updates — a single Feishu card message.
    expect(spies.sent).toHaveLength(1);
    expect(spies.updated).toHaveLength(2);
    expect(spies.updated.every((u) => u.messageId === "om_sent")).toBe(true);
  });

  it("reports a rate limit even when a rate-limit listener throws", async () => {
    const api = fakeApi({});
    api.sendMessage = async () => {
      throw Object.assign(new Error("Too Many Requests"), { retryAfter: 3 });
    };
    const adapter = new FeishuAdapter({
      config: baseConfig,
      callbackHandleStore: fakeStore(),
      api,
      now: () => 1_700_000_000_000,
    });
    const observed: unknown[] = [];
    adapter.onRateLimit(() => {
      throw new Error("listener failed");
    });
    adapter.onRateLimit((info) => observed.push(info));

    const result = await adapter.deliver({
      id: "assistant-message-1",
      kind: "message",
      createdAt: 1,
      role: "assistant",
      parts: [{ type: "text", text: "Final answer" }],
      audit: {
        actor: { platformUserId: "ou_user" },
        bindingId: "binding-1",
        channel: {
          channel: "feishu",
          conversation: { id: "ou_user", kind: "dm" },
        },
        occurredAt: 1,
      },
    } as unknown as MessagingSurfaceIntent);

    expect(result).toMatchObject({
      outcome: "failed",
      rateLimit: { retryAfterMs: 3_000, retryable: true },
    });
    expect(observed).toEqual([result.rateLimit]);
  });

  it("splits a long text-only message across multiple sends", async () => {
    const spies: { sent: unknown[]; updated: unknown[] } = { sent: [], updated: [] };
    const adapter = new FeishuAdapter({
      config: baseConfig,
      callbackHandleStore: fakeStore(),
      api: fakeApi(spies),
      now: () => 1_700_000_000_000,
    });
    const longText = "This is a full sentence that keeps going. ".repeat(900); // ~38k chars

    await expect(
      adapter.deliver({
        id: "assistant-message-1",
        kind: "message",
        createdAt: 1,
        role: "assistant",
        parts: [{ type: "text", text: longText }],
        audit: {
          actor: { platformUserId: "ou_user" },
          bindingId: "binding-1",
          channel: {
            channel: "feishu",
            conversation: { id: "ou_user", kind: "dm" },
          },
          occurredAt: 1,
        },
      } as unknown as MessagingSurfaceIntent),
    ).resolves.toMatchObject({ channel: "feishu", outcome: "presented" });

    expect(spies.sent.length).toBeGreaterThan(1);
  });

  it("splits long text with an uploaded image and attaches it to the final card", async () => {
    const sent: Array<{
      card?: {
        elements: Array<{
          alt?: { content?: string };
          img_key?: string;
          tag: string;
          text?: { content?: string };
        }>;
      };
      text?: string;
    }> = [];
    const uploaded: unknown[] = [];
    const adapter = new FeishuAdapter({
      config: baseConfig,
      callbackHandleStore: fakeStore(),
      api: fakeApi({ sent, uploaded }),
      now: () => 1_700_000_000_000,
    });
    const longText = `${"This is a full sentence that keeps going. ".repeat(240)}END`;

    await expect(adapter.deliver({
      id: "assistant-message-with-image",
      kind: "message",
      createdAt: 1,
      role: "assistant",
      parts: [
        { type: "text", text: longText, markdown: "markdown" },
        { type: "image", url: "data:image/png;base64,AQID", alt: "Screenshot" },
      ],
      audit: {
        actor: { platformUserId: "ou_user" },
        bindingId: "binding-1",
        channel: {
          channel: "feishu",
          conversation: { id: "ou_user", kind: "dm" },
        },
        occurredAt: 1,
      },
    } satisfies MessagingSurfaceIntent)).resolves.toMatchObject({
      channel: "feishu",
      outcome: "presented",
    });

    expect(sent.length).toBeGreaterThan(1);
    expect(uploaded).toHaveLength(1);
    expect(
      sent.slice(0, -1).flatMap((message) => message.card?.elements ?? [])
        .some((element) => element.tag === "img"),
    ).toBe(false);
    expect(sent.at(-1)?.card?.elements).toEqual(expect.arrayContaining([
      expect.objectContaining({
        tag: "img",
        img_key: "img_1",
      }),
    ]));
    expect(
      sent.at(-1)?.card?.elements.find((element) => element.tag === "div")
        ?.text?.content,
    ).toContain("END");
  });

  it("sends interactive cards with persisted callback handles", async () => {
    const store = fakeStore();
    const spies: { sent: unknown[] } = { sent: [] };
    const adapter = new FeishuAdapter({
      config: baseConfig,
      callbackHandleStore: store,
      api: fakeApi(spies),
      now: () => 1_700_000_000_000,
    });

    await expect(adapter.deliver({
      id: "status-1",
      kind: "status",
      createdAt: 1,
      status: "waiting",
      text: "Approve?",
      actions: [{ id: "approve", label: "Approve", value: "yes" }],
      audit: {
        actor: { platformUserId: "ou_user" },
        bindingId: "binding-1",
        channel: {
          channel: "feishu",
          conversation: { id: "ou_user", kind: "dm" },
        },
        occurredAt: 1,
      },
    })).resolves.toMatchObject({
      channel: "feishu",
      outcome: "presented",
      surface: { id: "om_sent" },
    });
    expect(store.records).toHaveLength(1);
    expect(spies.sent[0]).toMatchObject({
      receiveId: "ou_user",
      receiveIdType: "open_id",
      card: {
        elements: expect.arrayContaining([
          expect.objectContaining({ tag: "action" }),
        ]),
      },
    });
  });

  it("sends markdown table messages as Lark markdown cards", async () => {
    const spies: { sent: Array<{ card?: { elements?: unknown[] }; text?: string }> } = {
      sent: [],
    };
    const adapter = new FeishuAdapter({
      config: baseConfig,
      callbackHandleStore: fakeStore(),
      api: fakeApi(spies),
      now: () => 1_700_000_000_000,
    });
    const table = [
      "| Cool thing | Where |",
      "|---|---|",
      "| Volcanoes | Hawai'i Island |",
    ].join("\n");

    await expect(adapter.deliver({
      id: "message-1",
      kind: "message",
      createdAt: 1,
      role: "assistant",
      parts: [{ type: "text", text: table, markdown: "markdown" }],
      audit: {
        actor: { platformUserId: "ou_user" },
        bindingId: "binding-1",
        channel: {
          channel: "feishu",
          conversation: { id: "oc_chat", kind: "channel" },
        },
        occurredAt: 1,
      },
    })).resolves.toMatchObject({
      channel: "feishu",
      outcome: "presented",
    });

    expect(spies.sent[0]).toMatchObject({
      receiveId: "oc_chat",
      receiveIdType: "chat_id",
      text: undefined,
      card: {
        elements: [
          expect.objectContaining({
            tag: "div",
            text: {
              tag: "lark_md",
              content: table,
            },
          }),
        ],
      },
    });
  });

  it("persists browse session ids on picker callback handles", async () => {
    const store = fakeStore();
    const spies: { sent: unknown[] } = { sent: [] };
    const adapter = new FeishuAdapter({
      config: baseConfig,
      callbackHandleStore: store,
      api: fakeApi(spies),
      now: () => 1_700_000_000_000,
    });

    await adapter.deliver({
      id: "resume-picker",
      kind: "thread_picker",
      browseSessionId: "browse-1",
      createdAt: 1,
      fallbackText: "Reply next.",
      navigation: {
        backend: "all",
        fetchedAt: 1,
        unchanged: false,
      },
      page: {
        actions: [{ id: "browse:page:next", label: "Next", value: { pageIndex: 1 } }],
        items: [],
        pageIndex: 0,
        pageSize: 8,
        totalItems: 16,
      },
      prompt: "Choose a thread",
      audit: {
        actor: { platformUserId: "ou_user" },
        channel: {
          channel: "feishu",
          conversation: { id: "ou_user", kind: "dm" },
        },
        occurredAt: 1,
      },
    });

    expect(store.records).toHaveLength(1);
    expect(store.records[0]).toMatchObject({
      actionId: "browse:page:next",
      browseSessionId: "browse-1",
      pendingIntentId: "resume-picker",
    });
  });

  it("stores browse session ids for single-select callback handles", async () => {
    const store = fakeStore();
    const spies: { sent: unknown[] } = { sent: [] };
    const adapter = new FeishuAdapter({
      config: baseConfig,
      callbackHandleStore: store,
      api: fakeApi(spies),
      now: () => 1_700_000_000_000,
    });

    await adapter.deliver({
      id: "environment-picker",
      kind: "single_select",
      browseSessionId: "browse-env-1",
      createdAt: 1,
      fallbackText: "Pick an environment.",
      prompt: "Select Environment",
      choices: [
        {
          id: "browse:new:set-environment",
          label: "Dev",
          value: { environmentId: "dev" },
        },
      ],
      audit: {
        actor: { platformUserId: "ou_user" },
        channel: {
          channel: "feishu",
          conversation: { id: "ou_user", kind: "dm" },
        },
        occurredAt: 1,
      },
    });

    expect(store.records).toHaveLength(1);
    expect(store.records[0]).toMatchObject({
      actionId: "browse:new:set-environment",
      browseSessionId: "browse-env-1",
      pendingIntentId: "environment-picker",
      value: { environmentId: "dev" },
    });
  });

  it("normalizes authorized webhook text events", async () => {
    const adapter = new FeishuAdapter({
      config: baseConfig,
      callbackHandleStore: fakeStore(),
      api: fakeApi({}),
      now: () => 1_700_000_000_000,
    });
    const events: MessagingInboundEvent[] = [];
    await adapter.start(async (event) => {
      events.push(event);
    });

    await adapter.handleWebhookPayload({
      header: {
        event_id: "evt_1",
        event_type: "im.message.receive_v1",
        tenant_key: "tenant_1",
        token: "verify-token",
      },
      event: {
        sender: {
          sender_id: { open_id: "ou_user" },
          tenant_key: "tenant_1",
        },
        message: {
          chat_id: "oc_chat",
          chat_type: "p2p",
          content: JSON.stringify({ text: "hello" }),
          message_id: "om_message",
          message_type: "text",
        },
      },
    });
    await adapter.stop();

    expect(events).toEqual([
      expect.objectContaining({
        kind: "text",
        text: "hello",
        actor: { platformUserId: "ou_user" },
      }),
    ]);
  });

  it("normalizes authorized rich-text post events", async () => {
    const adapter = new FeishuAdapter({
      config: {
        ...baseConfig,
        authorizedChatIds: [{ id: "oc_chat", displayName: "Development" }],
      },
      callbackHandleStore: fakeStore(),
      api: fakeApi({}),
      now: () => 1_700_000_000_000,
    });
    const events: MessagingInboundEvent[] = [];
    await adapter.start(async (event) => {
      events.push(event);
    });

    await adapter.handleWebhookPayload({
      header: {
        event_id: "evt_post",
        event_type: "im.message.receive_v1",
        tenant_key: "tenant_1",
        token: "verify-token",
      },
      event: {
        sender: {
          sender_id: { open_id: "ou_user" },
          tenant_key: "tenant_1",
        },
        message: {
          chat_id: "oc_chat",
          chat_type: "group",
          content: JSON.stringify({
            content: [
              [
                { tag: "at", user_id: "ou_bot", user_name: "PwrAgent" },
                { tag: "text", text: " Run " },
                { tag: "text", text: "npm view openclaw" },
                { tag: "text", text: " with " },
                { tag: "at", user_id: "ou_alice", user_name: "Alice" },
                { tag: "text", text: " again" },
              ],
            ],
          }),
          mentions: [
            {
              id: { open_id: "ou_bot" },
              key: "@_user_1",
              name: "PwrAgent",
            },
            {
              id: { open_id: "ou_alice" },
              key: "@_user_2",
              name: "Alice",
            },
          ],
          message_id: "om_post",
          message_type: "post",
        },
      },
    });
    await adapter.stop();

    expect(events).toEqual([
      expect.objectContaining({
        actor: { platformUserId: "ou_user" },
        kind: "text",
        text: "Run npm view openclaw with @Alice again",
      }),
    ]);
  });

  it("normalizes rich-text post images into downloadable media events", async () => {
    const adapter = new FeishuAdapter({
      config: {
        ...baseConfig,
        authorizedChatIds: [{ id: "oc_chat", displayName: "Development" }],
      },
      callbackHandleStore: fakeStore(),
      api: fakeApi({}),
      now: () => 1_700_000_000_000,
    });
    const events: MessagingInboundEvent[] = [];
    await adapter.start(async (event) => {
      events.push(event);
    });

    await adapter.handleWebhookPayload({
      header: {
        event_id: "evt_post_image",
        event_type: "im.message.receive_v1",
        tenant_key: "tenant_1",
        token: "verify-token",
      },
      event: {
        sender: {
          sender_id: { open_id: "ou_user" },
          tenant_key: "tenant_1",
        },
        message: {
          chat_id: "oc_chat",
          chat_type: "group",
          content: JSON.stringify({
            content: [
              [
                { tag: "at", user_id: "ou_bot", user_name: "PwrAgent" },
                { tag: "img", image_key: "img_v3_inline" },
              ],
              [{ tag: "text", text: "What's in this image?" }],
            ],
          }),
          message_id: "om_post_image",
          message_type: "post",
        },
      },
    });
    await adapter.stop();

    expect(events).toEqual([
      expect.objectContaining({
        attachments: [
          expect.objectContaining({
            disposition: "available",
            id: "feishu:image:img_v3_inline",
            kind: "image",
            state: {
              opaque: {
                fileKey: "img_v3_inline",
                messageId: "om_post_image",
                provider: "feishu",
                resourceType: "image",
              },
            },
          }),
        ],
        kind: "media",
        text: "What's in this image?",
      }),
    ]);
  });

  it("marks rich-text post media attachments as unsupported without using cover images", async () => {
    const adapter = new FeishuAdapter({
      config: {
        ...baseConfig,
        authorizedChatIds: [{ id: "oc_chat", displayName: "Development" }],
      },
      callbackHandleStore: fakeStore(),
      api: fakeApi({}),
      now: () => 1_700_000_000_000,
    });
    const events: MessagingInboundEvent[] = [];
    await adapter.start(async (event) => {
      events.push(event);
    });

    await adapter.handleWebhookPayload({
      header: {
        event_id: "evt_post_media",
        event_type: "im.message.receive_v1",
        tenant_key: "tenant_1",
        token: "verify-token",
      },
      event: {
        sender: {
          sender_id: { open_id: "ou_user" },
          tenant_key: "tenant_1",
        },
        message: {
          chat_id: "oc_chat",
          chat_type: "group",
          content: JSON.stringify({
            content: [
              [
                { tag: "at", user_id: "ou_bot", user_name: "PwrAgent" },
                {
                  tag: "media",
                  file_key: "file_v3_inline_video",
                  file_name: "clip.mp4",
                  image_key: "img_v3_cover",
                },
              ],
              [{ tag: "text", text: "Can you use this clip?" }],
            ],
          }),
          message_id: "om_post_media",
          message_type: "post",
        },
      },
    });
    await adapter.stop();

    expect(events).toEqual([
      expect.objectContaining({
        attachments: [
          expect.objectContaining({
            disposition: "unsupported",
            id: "feishu:media:file_v3_inline_video",
            kind: "video",
            name: "clip.mp4",
            reason: "media attachments are not supported",
            state: {
              opaque: {
                fileKey: "file_v3_inline_video",
                messageId: "om_post_media",
                provider: "feishu",
                resourceType: "file",
              },
            },
          }),
        ],
        disposition: "unsupported",
        kind: "media",
        text: "Can you use this clip?",
      }),
    ]);
    const mediaEvent = events[0];
    expect(mediaEvent?.kind).toBe("media");
    if (mediaEvent?.kind !== "media") throw new Error("expected media event");
    expect(mediaEvent.attachments).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "feishu:image:img_v3_cover",
        }),
      ]),
    );
  });

  it("normalizes authorized image messages into downloadable media events", async () => {
    const adapter = new FeishuAdapter({
      config: baseConfig,
      callbackHandleStore: fakeStore(),
      api: fakeApi({}),
      now: () => 1_700_000_000_000,
    });
    const events: MessagingInboundEvent[] = [];
    await adapter.start(async (event) => {
      events.push(event);
    });

    await adapter.handleWebhookPayload({
      header: {
        event_id: "evt_image",
        event_type: "im.message.receive_v1",
        tenant_key: "tenant_1",
        token: "verify-token",
      },
      event: {
        sender: {
          sender_id: { open_id: "ou_user" },
          tenant_key: "tenant_1",
        },
        message: {
          chat_id: "oc_chat",
          chat_type: "p2p",
          content: JSON.stringify({ image_key: "img_v3_123" }),
          message_id: "om_image",
          message_type: "image",
        },
      },
    });
    await adapter.stop();

    expect(events).toEqual([
      expect.objectContaining({
        kind: "media",
        disposition: "available",
        attachments: [
          expect.objectContaining({
            disposition: "available",
            id: "feishu:image:img_v3_123",
            kind: "image",
            state: {
              opaque: {
                fileKey: "img_v3_123",
                messageId: "om_image",
                provider: "feishu",
                resourceType: "image",
              },
            },
          }),
        ],
      }),
    ]);
  });

  it("downloads Feishu image resources with message id and resource type", async () => {
    const spies: { downloaded: unknown[] } = { downloaded: [] };
    const adapter = new FeishuAdapter({
      config: baseConfig,
      callbackHandleStore: fakeStore(),
      api: fakeApi(spies),
    });

    await expect(adapter.downloadAttachment({
      attachment: {
        id: "feishu:image:img_v3_123",
        kind: "image",
        name: "lark-image",
        disposition: "available",
        state: {
          opaque: {
            fileKey: "img_v3_123",
            messageId: "om_image",
            resourceType: "image",
          },
        },
      },
      maxBytes: 10,
    })).resolves.toMatchObject({
      fileName: "lark-image",
      sizeBytes: 3,
    });

    expect(spies.downloaded).toEqual([
      {
        fileKey: "img_v3_123",
        maxBytes: 10,
        messageId: "om_image",
        resourceType: "image",
      },
    ]);
  });

  it.each([
    ["a gateway error page", () => new Response("<h1>Bad Gateway</h1>", { status: 502 }), true],
    ["a refused app secret", () => Response.json({ code: 10014, msg: "app secret invalid" }), false],
  ])("tells %s apart when it reads the bot", async (_name, answer, transient) => {
    vi.stubGlobal("fetch", vi.fn(async () => answer()));
    const failure = await createFeishuApi(baseConfig).getBotInfo().catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    expect(isTransientMessagingConnectionError(failure)).toBe(transient);
  });

  it("calls the Feishu message resource endpoint with type when downloading", async () => {
    const fetchMock = vi.fn(async (
      input: RequestInfo | URL,
      _init?: RequestInit,
    ) => {
      const url = String(input);
      if (url.endsWith("/open-apis/auth/v3/tenant_access_token/internal")) {
        return new Response(JSON.stringify({
          code: 0,
          expire: 3600,
          tenant_access_token: "tenant-token",
        }), { status: 200 });
      }
      return new Response(new Uint8Array([1, 2, 3]), {
        headers: { "content-length": "3" },
        status: 200,
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    const api = createFeishuApi(baseConfig);

    await expect(api.downloadFile({
      fileKey: "img_v3_123",
      maxBytes: 10,
      messageId: "om_message",
      resourceType: "image",
    })).resolves.toEqual(new Uint8Array([1, 2, 3]));

    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      "https://open.feishu.cn/open-apis/im/v1/messages/om_message/resources/img_v3_123?type=image",
      {
        headers: { authorization: "Bearer tenant-token" },
      },
    );
  });

  it("uploads message images through the Feishu image resource endpoint", async () => {
    const fetchMock = vi.fn(async (
      input: RequestInfo | URL,
      _init?: RequestInit,
    ) => {
      const url = String(input);
      if (url.endsWith("/open-apis/auth/v3/tenant_access_token/internal")) {
        return new Response(JSON.stringify({
          code: 0,
          expire: 3600,
          tenant_access_token: "tenant-token",
        }), { status: 200 });
      }
      return new Response(JSON.stringify({
        code: 0,
        data: { image_key: "img_uploaded" },
      }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);

    await expect(createFeishuApi(baseConfig).uploadImage({
      data: new Uint8Array([1, 2, 3]),
      mimeType: "image/png",
      name: "assistant-image.png",
    })).resolves.toEqual({ imageKey: "img_uploaded" });

    const uploadCall = fetchMock.mock.calls[1];
    expect(String(uploadCall?.[0])).toBe(
      "https://open.feishu.cn/open-apis/im/v1/images",
    );
    const init = uploadCall?.[1] as RequestInit;
    expect(init.method).toBe("POST");
    expect(init.headers).toEqual({ authorization: "Bearer tenant-token" });
    expect(init.body).toBeInstanceOf(FormData);
    const formData = init.body as FormData;
    expect(formData.get("image_type")).toBe("message");
    expect(formData.get("image")).toMatchObject({ size: 3, type: "image/png" });
  });

  it("decrypts encrypted webhook event envelopes", async () => {
    const encryptKey = "encrypt-key";
    const adapter = new FeishuAdapter({
      config: {
        ...baseConfig,
        callbackBaseUrl: "http://127.0.0.1:0",
        encryptKey,
      },
      callbackHandleStore: fakeStore(),
      api: fakeApi({}),
      now: () => 1_700_000_000_000,
    });
    const events: MessagingInboundEvent[] = [];
    await adapter.start(async (event) => {
      events.push(event);
    });
    try {
      const address = (adapter as unknown as {
        server: { address(): AddressInfo | string | null };
      }).server.address();
      if (!address || typeof address === "string") {
        throw new Error("Expected Feishu test webhook server to listen on TCP");
      }
      const payload = {
        header: {
          event_id: "evt_encrypted",
          event_type: "im.message.receive_v1",
          tenant_key: "tenant_1",
          token: "verify-token",
        },
        event: {
          sender: {
            sender_id: { open_id: "ou_user" },
            tenant_key: "tenant_1",
          },
          message: {
            chat_id: "oc_chat",
            chat_type: "p2p",
            content: JSON.stringify({ text: "encrypted hello" }),
            message_id: "om_encrypted",
            message_type: "text",
          },
        },
      };

      const body = JSON.stringify({ encrypt: encryptFeishuPayload(payload, encryptKey) });
      const response = await fetch(`http://127.0.0.1:${address.port}`, {
        method: "POST",
        body,
        headers: signedFeishuHeaders(body, encryptKey),
      });

      expect(response.status).toBe(200);
      expect(events).toEqual([
        expect.objectContaining({
          kind: "text",
          text: "encrypted hello",
          actor: { platformUserId: "ou_user" },
        }),
      ]);
    } finally {
      await adapter.stop();
    }
  });

  it("uses Lark persistent connection events by default", async () => {
    let started = false;
    let closed = false;
    let dispatcher: { invoke(data: unknown, params?: { needCheck?: boolean }): Promise<unknown> }
      | undefined;
    const { inboundMode: _inboundMode, ...persistentConfig } = baseConfig;
    const adapter = new FeishuAdapter({
      config: persistentConfig,
      callbackHandleStore: fakeStore(),
      api: fakeApi({}),
      now: () => 1_700_000_000_000,
      wsClientFactory: () => ({
        close: () => {
          closed = true;
        },
        start: async (params) => {
          started = true;
          dispatcher = params.eventDispatcher;
        },
      }),
    });
    const events: MessagingInboundEvent[] = [];
    await adapter.start(async (event) => {
      events.push(event);
    });

    await dispatcher?.invoke({
      schema: "2.0",
      header: {
        event_id: "evt_ws",
        event_type: "im.message.receive_v1",
        tenant_key: "tenant_1",
      },
      event: {
        sender: {
          sender_id: { open_id: "ou_user" },
          tenant_key: "tenant_1",
        },
        message: {
          chat_id: "oc_chat",
          chat_type: "p2p",
          content: JSON.stringify({ text: "/help" }),
          message_id: "om_message",
          message_type: "text",
        },
      },
    }, { needCheck: false });
    await dispatcher?.invoke({
      schema: "2.0",
      header: {
        event_id: "evt_entered",
        event_type: "im.chat.access_event.bot_p2p_chat_entered_v1",
        tenant_key: "tenant_1",
      },
      event: {},
    }, { needCheck: false });
    await adapter.stop();

    expect(started).toBe(true);
    expect(closed).toBe(true);
    expect(events).toEqual([
      expect.objectContaining({
        kind: "command",
        command: "help",
        rawText: "/help",
      }),
    ]);
  });

  it("logs every persistent event before SDK dispatch", async () => {
    let dispatcher: { invoke(data: unknown, params?: { needCheck?: boolean }): Promise<unknown> }
      | undefined;
    const logs: Array<{ data?: Record<string, unknown>; message: string }> = [];
    const { inboundMode: _inboundMode, ...persistentConfig } = baseConfig;
    const adapter = new FeishuAdapter({
      config: persistentConfig,
      callbackHandleStore: fakeStore(),
      api: fakeApi({}),
      logger: {
        info: (message, data) => {
          logs.push({ message, ...(data ? { data } : {}) });
        },
      },
      wsClientFactory: () => ({
        close: () => undefined,
        start: async (params) => {
          dispatcher = params.eventDispatcher;
        },
      }),
    });
    await adapter.start(async () => undefined);

    await dispatcher?.invoke({
      schema: "2.0",
      header: {
        event_id: "evt_unknown",
        event_type: "custom.event",
        tenant_key: "tenant_1",
      },
      event: {
        chat_id: "oc_chat",
        operator_id: { open_id: "ou_user" },
      },
    }, { needCheck: false });
    await adapter.stop();

    expect(logs).toEqual(expect.arrayContaining([
      {
        message: "feishu event received",
        data: expect.objectContaining({
          actorId: "ou_user",
          chatId: "oc_chat",
          eventId: "evt_unknown",
          eventType: "custom.event",
          tenantKey: "tenant_1",
          transport: "persistent",
        }),
      },
    ]));
  });

  it("normalizes persistent message events when the SDK forwards the full envelope", async () => {
    let dispatcher: { invoke(data: unknown, params?: { needCheck?: boolean }): Promise<unknown> }
      | undefined;
    const { inboundMode: _inboundMode, ...persistentConfig } = baseConfig;
    const adapter = new FeishuAdapter({
      config: persistentConfig,
      callbackHandleStore: fakeStore(),
      api: fakeApi({}),
      now: () => 1_700_000_000_000,
      wsClientFactory: () => ({
        close: () => undefined,
        start: async (params) => {
          dispatcher = params.eventDispatcher;
        },
      }),
    });
    const events: MessagingInboundEvent[] = [];
    await adapter.start(async (event) => {
      events.push(event);
    });

    await dispatcher?.invoke({
      schema: "2.0",
      header: {
        event_id: "evt_full_envelope",
        event_type: "im.message.receive_v1",
        tenant_key: "tenant_1",
      },
      event: {
        sender: {
          sender_id: { open_id: "ou_user" },
          tenant_key: "tenant_1",
        },
        message: {
          chat_id: "oc_chat",
          chat_type: "p2p",
          content: JSON.stringify({ text: "pair 11111111111111111111111111111111" }),
          create_time: "1699999999500",
          message_id: "om_message",
          message_type: "text",
        },
      },
    }, { needCheck: false });
    await adapter.stop();

    expect(events).toEqual([
      expect.objectContaining({
        id: "evt_full_envelope",
        kind: "command",
        command: "pair",
        args: ["11111111111111111111111111111111"],
        providerSentAt: 1_699_999_999_500,
        receivedAt: 1_700_000_000_000,
      }),
    ]);
  });

  it("surfaces persistent p2p chat-entered events as diagnostics", async () => {
    let dispatcher: { invoke(data: unknown, params?: { needCheck?: boolean }): Promise<unknown> }
      | undefined;
    const { inboundMode: _inboundMode, ...persistentConfig } = baseConfig;
    const adapter = new FeishuAdapter({
      config: persistentConfig,
      callbackHandleStore: fakeStore(),
      api: fakeApi({}),
      now: () => 1_700_000_000_000,
      wsClientFactory: () => ({
        close: () => undefined,
        start: async (params) => {
          dispatcher = params.eventDispatcher;
        },
      }),
    });
    const events: MessagingInboundEvent[] = [];
    const diagnostics: MessagingAdapterDiagnosticEvent[] = [];
    adapter.onDiagnostic((event) => {
      diagnostics.push(event);
    });
    await adapter.start(async (event) => {
      events.push(event);
    });

    await dispatcher?.invoke({
      schema: "2.0",
      header: {
        event_id: "evt_entered",
        event_type: "im.chat.access_event.bot_p2p_chat_entered_v1",
        tenant_key: "tenant_1",
      },
      event: {
        operator_id: { open_id: "ou_user" },
        chat_id: "oc_chat",
        tenant_key: "tenant_1",
      },
    }, { needCheck: false });
    await adapter.stop();

    expect(events).toEqual([]);
    expect(diagnostics).toEqual([
      expect.objectContaining({
        id: "evt_entered",
        platform: "feishu",
        summary: "Feishu / Lark DM opened; waiting for message receive event.",
        actor: { platformUserId: "ou_user" },
        channel: expect.objectContaining({
          conversation: expect.objectContaining({
            id: "ou_user",
            kind: "dm",
            parentId: "tenant_1",
          }),
        }),
      }),
    ]);
  });

  it("strips bot mentions before parsing group chat commands", async () => {
    const adapter = new FeishuAdapter({
      config: {
        ...baseConfig,
        authorizedChatIds: [{ id: "oc_chat", displayName: "Ops" }],
      },
      callbackHandleStore: fakeStore(),
      api: fakeApi({}),
      now: () => 1_700_000_000_000,
    });
    const events: MessagingInboundEvent[] = [];
    await adapter.start(async (event) => {
      events.push(event);
    });

    await adapter.handleWebhookPayload({
      header: {
        event_id: "evt_mention",
        event_type: "im.message.receive_v1",
        tenant_key: "tenant_1",
        token: "verify-token",
      },
      event: {
        sender: {
          sender_id: { open_id: "ou_user" },
          tenant_key: "tenant_1",
        },
        message: {
          chat_id: "oc_chat",
          chat_type: "group",
          content: JSON.stringify({ text: "@_user_1 /help threads" }),
          mentions: [{ key: "@_user_1", id: { open_id: "ou_bot" }, name: "PwrAgent" }],
          message_id: "om_message",
          message_type: "text",
        },
      },
    });
    await adapter.stop();

    expect(events).toEqual([
      expect.objectContaining({
        kind: "command",
        command: "help",
        args: ["threads"],
        rawText: "/help threads",
        channel: expect.objectContaining({
          conversation: expect.objectContaining({
            workspaceId: "tenant_1",
          }),
        }),
      }),
    ]);
  });

  it("ignores duplicate message webhook deliveries", async () => {
    const logger = {
      info: vi.fn(),
    };
    const adapter = new FeishuAdapter({
      config: {
        ...baseConfig,
        authorizedChatIds: [{ id: "oc_chat", displayName: "Ops" }],
      },
      callbackHandleStore: fakeStore(),
      api: fakeApi({}),
      logger,
      now: () => 1_700_000_000_000,
    });
    const events: MessagingInboundEvent[] = [];
    await adapter.start(async (event) => {
      events.push(event);
    });
    const payload: Parameters<FeishuAdapter["handleWebhookPayload"]>[0] = {
      header: {
        event_id: "evt_retry",
        event_type: "im.message.receive_v1",
        tenant_key: "tenant_1",
        token: "verify-token",
      },
      event: {
        sender: {
          sender_id: { open_id: "ou_user" },
          tenant_key: "tenant_1",
        },
        message: {
          chat_id: "oc_chat",
          chat_type: "group",
          content: JSON.stringify({ text: "@_user_1 /detach" }),
          mentions: [{ key: "@_user_1", id: { open_id: "ou_bot" }, name: "PwrAgent" }],
          message_id: "om_retry",
          message_type: "text",
        },
      },
    };

    await adapter.handleWebhookPayload(payload);
    await adapter.handleWebhookPayload(payload);
    await adapter.stop();

    expect(events).toEqual([
      expect.objectContaining({
        kind: "command",
        command: "detach",
        rawText: "/detach",
      }),
    ]);
    expect(logger.info).toHaveBeenCalledWith(
      "feishu duplicate inbound message ignored",
      expect.objectContaining({
        dedupKey: "event:evt_retry",
        messageId: "om_retry",
      }),
    );
  });

  it("does not redispatch a retry after downstream handling fails", async () => {
    const logger = {
      info: vi.fn(),
    };
    const adapter = new FeishuAdapter({
      config: {
        ...baseConfig,
        authorizedChatIds: [{ id: "oc_chat", displayName: "Ops" }],
      },
      callbackHandleStore: fakeStore(),
      api: fakeApi({}),
      logger,
      now: () => 1_700_000_000_000,
    });
    const listener = vi.fn(async () => {
      throw new Error("runtime unavailable");
    });
    await adapter.start(listener);
    const payload: Parameters<FeishuAdapter["handleWebhookPayload"]>[0] = {
      header: {
        event_id: "evt_retry_after_failure",
        event_type: "im.message.receive_v1",
        tenant_key: "tenant_1",
        token: "verify-token",
      },
      event: {
        sender: {
          sender_id: { open_id: "ou_user" },
          tenant_key: "tenant_1",
        },
        message: {
          chat_id: "oc_chat",
          chat_type: "group",
          content: JSON.stringify({ text: "@_user_1 /detach" }),
          mentions: [{ key: "@_user_1", id: { open_id: "ou_bot" }, name: "PwrAgent" }],
          message_id: "om_retry_after_failure",
          message_type: "text",
        },
      },
    };

    await expect(adapter.handleWebhookPayload(payload)).rejects.toThrow("runtime unavailable");
    await expect(adapter.handleWebhookPayload(payload)).resolves.toEqual({ status: 200 });
    await adapter.stop();

    expect(listener).toHaveBeenCalledTimes(1);
    expect(logger.info).toHaveBeenCalledWith(
      "feishu duplicate inbound message ignored",
      expect.objectContaining({
        dedupKey: "event:evt_retry_after_failure",
        messageId: "om_retry_after_failure",
      }),
    );
  });

  it("lets pairing-token messages reach the runtime before authorization", async () => {
    const adapter = new FeishuAdapter({
      config: {
        ...baseConfig,
        authorizedActorIds: [],
      },
      callbackHandleStore: fakeStore(),
      api: fakeApi({}),
      now: () => 1_700_000_000_000,
    });
    const events: MessagingInboundEvent[] = [];
    const rejected: MessagingRejectedInboundEvent[] = [];
    adapter.onInboundRejected((event) => {
      rejected.push(event);
    });
    await adapter.start(async (event) => {
      events.push(event);
    });

    await adapter.handleWebhookPayload({
      header: {
        event_id: "evt_pair",
        event_type: "im.message.receive_v1",
        tenant_key: "tenant_1",
        token: "verify-token",
      },
      event: {
        sender: {
          sender_id: { open_id: "ou_new_user" },
          tenant_key: "tenant_1",
        },
        message: {
          chat_id: "oc_chat",
          chat_type: "p2p",
          content: JSON.stringify({ text: "pair 11111111111111111111111111111111" }),
          message_id: "om_message",
          message_type: "text",
        },
      },
    });
    await adapter.stop();

    expect(rejected).toEqual([]);
    expect(events).toEqual([
      expect.objectContaining({
        kind: "command",
        command: "pair",
        args: ["11111111111111111111111111111111"],
        actor: { platformUserId: "ou_new_user" },
      }),
    ]);
  });

  it("resolves group chat card callbacks against the delivered chat channel", async () => {
    const store = fakeStore();
    const spies: { sent: Array<{ card?: { elements?: unknown[] } }> } = { sent: [] };
    const adapter = new FeishuAdapter({
      config: {
        ...baseConfig,
        authorizedChatIds: [{ id: "oc_chat", displayName: "Ops" }],
      },
      callbackHandleStore: store,
      api: fakeApi(spies),
      now: () => 1_700_000_000_000,
    });
    await adapter.deliver({
      id: "approval-1",
      kind: "status",
      createdAt: 1,
      status: "waiting",
      text: "Ship it?",
      actions: [{ id: "approve", label: "Approve", value: "yes" }],
      audit: {
        actor: { platformUserId: "ou_user" },
        bindingId: "binding-1",
        channel: {
          channel: "feishu",
          conversation: { id: "oc_chat", kind: "channel", parentId: "tenant_1" },
        },
        occurredAt: 1,
      },
    });

    const card = spies.sent[0]?.card as {
      elements: Array<{ actions?: Array<{ value?: { handle?: string } }> }>;
    };
    const actionElement = card.elements.find((element) => Array.isArray(element.actions));
    const handle = actionElement?.actions?.[0]?.value?.handle;
    expect(handle).toEqual(expect.any(String));

    const events: MessagingInboundEvent[] = [];
    await adapter.start(async (event) => {
      events.push(event);
    });
    const payload = {
      header: {
        event_id: "evt_card",
        event_type: "card.action.trigger",
        tenant_key: "tenant_1",
        token: "verify-token",
      },
      event: {
        operator: { open_id: "ou_user" },
        tenant_key: "tenant_1",
        context: {
          open_chat_id: "oc_chat",
          open_message_id: "om_sent",
        },
        action: {
          value: { handle },
        },
      },
    };
    await expect(adapter.handleWebhookPayload(payload)).resolves.toEqual({
      body: {
        toast: {
          content: "PwrAgent received this action.",
          type: "info",
        },
      },
      status: 200,
    });
    await vi.waitFor(() => {
      expect(events).toHaveLength(1);
    });
    store.records.length = 0;
    await expectFeishuValidationAfterResponse(adapter, payload, 200, "callback-handle-unavailable");
    await adapter.stop();

    expect(events).toEqual([
      expect.objectContaining({
        kind: "callback",
        actionId: "approve",
        sourceSurface: {
          channel: "feishu",
          id: "om_sent",
          state: {
            opaque: {
              messageId: "om_sent",
              receiveId: "oc_chat",
              receiveIdType: "chat_id",
              tenantKey: "tenant_1",
            },
          },
        },
        channel: {
          channel: "feishu",
          conversation: { id: "oc_chat", kind: "channel", parentId: "tenant_1" },
        },
      }),
    ]);
  });

  it("acknowledges card callbacks without waiting for downstream handling", async () => {
    const store = fakeStore();
    const spies: { sent: Array<{ card?: { elements?: unknown[] } }> } = { sent: [] };
    const adapter = new FeishuAdapter({
      config: {
        ...baseConfig,
        authorizedChatIds: [{ id: "oc_chat", displayName: "Ops" }],
      },
      callbackHandleStore: store,
      api: fakeApi(spies),
      now: () => 1_700_000_000_000,
    });
    await adapter.deliver({
      id: "resume-picker",
      kind: "status",
      createdAt: 1,
      status: "waiting",
      text: "Choose a thread",
      actions: [{ id: "bind:codex:thread-1", label: "Resume" }],
      audit: {
        actor: { platformUserId: "ou_user" },
        channel: {
          channel: "feishu",
          conversation: { id: "oc_chat", kind: "channel", parentId: "tenant_1" },
        },
        occurredAt: 1,
      },
    });

    const card = spies.sent[0]?.card as {
      elements: Array<{ actions?: Array<{ value?: { handle?: string } }> }>;
    };
    const actionElement = card.elements.find((element) => Array.isArray(element.actions));
    const handle = actionElement?.actions?.[0]?.value?.handle;
    let releaseListener: (() => void) | undefined;
    const listenerDone = new Promise<void>((resolve) => {
      releaseListener = resolve;
    });
    const events: MessagingInboundEvent[] = [];
    await adapter.start(async (event) => {
      events.push(event);
      await listenerDone;
    });

    await expect(adapter.handleWebhookPayload({
      header: {
        event_id: "evt_resume",
        event_type: "card.action.trigger",
        tenant_key: "tenant_1",
        token: "verify-token",
      },
      event: {
        operator: { open_id: "ou_user" },
        tenant_key: "tenant_1",
        context: {
          open_chat_id: "oc_chat",
          open_message_id: "om_sent",
        },
        action: {
          value: { handle },
        },
      },
    })).resolves.toEqual({
      body: {
        toast: {
          content: "PwrAgent received this action.",
          type: "info",
        },
      },
      status: 200,
    });
    await vi.waitFor(() => {
      expect(events).toHaveLength(1);
    });
    releaseListener?.();
    await adapter.stop();
  });

  it("requests low-permission bot identity on startup", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async (input) => {
      const url = String(input);
      if (url.endsWith("/open-apis/auth/v3/tenant_access_token/internal")) {
        return new Response(JSON.stringify({
          code: 0,
          tenant_access_token: "tenant-token",
        }));
      }
      if (url.endsWith("/open-apis/bot/v3/info")) {
        return new Response(JSON.stringify({
          code: 0,
          bot: {
            app_name: "PwrAgent",
            avatar_url: "https://example.com/avatar.png",
            open_id: "ou_bot",
          },
        }));
      }
      return new Response(JSON.stringify({ code: 99992402, msg: "unexpected URL" }), {
        status: 400,
      });
    });
    vi.stubGlobal("fetch", fetch);

    await expect(createFeishuApi(baseConfig).getBotInfo()).resolves.toEqual({
      appName: "PwrAgent",
      avatarUrl: "https://example.com/avatar.png",
      openId: "ou_bot",
      tenantKey: undefined,
    });
    expect(fetch).toHaveBeenCalledWith(
      "https://open.feishu.cn/open-apis/bot/v3/info",
      expect.objectContaining({
        headers: expect.objectContaining({
          authorization: "Bearer tenant-token",
        }),
      }),
    );
  });

  it("parses Feishu approval click command bodies", () => {
    expect(parseFeishuCommandText("/cas_click abc123")).toEqual({
      command: "cas_click",
      args: ["abc123"],
    });
    expect(parseFeishuCommandText("/help threads")).toEqual({
      command: "help",
      args: ["threads"],
    });
  });
});


describe("feishu automation DM addressing", () => {
  it("resolves a contact and delivers through the provider", async () => {
    const userId = "ou_user";
    const api = fakeApi({});
    const send = vi.spyOn(api, "sendMessage");
    const adapter = new FeishuAdapter({
      api, callbackHandleStore: fakeStore(), config: baseConfig,
    });
    const resolved = await adapter.resolveDirectConversation(userId);
    expect(resolved).toMatchObject({ outcome: "resolved", conversation: { id: userId, kind: "dm" } });
    const result = await adapter.deliver({
      id: "automation-dm", kind: "message", role: "assistant", createdAt: 1,
      parts: [{ type: "text", text: "Automation completed" }],
      audit: { actor: { platformUserId: "automation" }, channel: { channel: "feishu", conversation: resolved.conversation! }, occurredAt: 1 },
    });
    expect(result.outcome).toMatch(/presented/);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ receiveId: userId, receiveIdType: "open_id" }));
    expect(await adapter.resolveDirectConversation("invalid recipient !")).toMatchObject({ outcome: "failed" });
    await adapter.stop();
  });
});

/**
 * Before the observed set, a Feishu group automation fired only for
 * authorized contacts: every other sender's message was rejected at the actor
 * gate.
 */
describe("observed group chats", () => {
  const startObserved = async (observed: string[]) => {
    const adapter = new FeishuAdapter({
      config: {
        ...baseConfig,
        authorizedChatIds: [
          { id: "oc_chat", displayName: "Ops" },
          { id: "oc_other", displayName: "Lab" },
        ],
      },
      callbackHandleStore: fakeStore(),
      api: fakeApi({}),
      now: () => 1_700_000_000_000,
    });
    adapter.updateObservedConversations(observed);
    const events: MessagingInboundEvent[] = [];
    const rejected: MessagingRejectedInboundEvent[] = [];
    adapter.onInboundRejected((event) => {
      rejected.push(event);
    });
    await adapter.start(async (event) => {
      events.push(event);
    });
    let n = 0;
    const send = async (params: { text: string; openId?: string; chatId?: string }) => {
      n += 1;
      await adapter.handleWebhookPayload({
        header: {
          event_id: `evt_observed_${n}`,
          event_type: "im.message.receive_v1",
          tenant_key: "tenant_1",
          token: "verify-token",
        },
        event: {
          sender: {
            sender_id: { open_id: params.openId ?? "ou_outsider" },
            tenant_key: "tenant_1",
          },
          message: {
            chat_id: params.chatId ?? "oc_chat",
            chat_type: "group",
            content: JSON.stringify({ text: params.text }),
            message_id: `om_observed_${n}`,
            message_type: "text",
          },
        },
      });
    };
    return { adapter, events, rejected, send };
  };

  it("forwards an outside sender's message in a watched chat as observed only", async () => {
    const { adapter, events, rejected, send } = await startObserved(["oc_chat"]);

    await send({ text: "Deploy failed on prod" });
    await adapter.stop();

    expect(events).toEqual([
      expect.objectContaining({
        kind: "text",
        observedOnly: true,
        text: "Deploy failed on prod",
        actor: expect.objectContaining({ platformUserId: "ou_outsider" }),
      }),
    ]);
    expect(rejected).toEqual([]);
  });

  it("still rejects an outside sender in a chat nothing watches", async () => {
    const { adapter, events, rejected, send } = await startObserved(["oc_chat"]);

    await send({ text: "chatter", chatId: "oc_other" });
    await adapter.stop();

    expect(events).toEqual([]);
    expect(rejected).toEqual([
      expect.objectContaining({ reason: "unauthorized-actor" }),
    ]);
  });

  it("rejects an outside sender's command in a watched chat", async () => {
    // Observation is not authorization, and it must not hide the attempt.
    const { adapter, events, rejected, send } = await startObserved(["oc_chat"]);

    await send({ text: "/status" });
    await adapter.stop();

    expect(events).toEqual([]);
    expect(rejected).toEqual([
      expect.objectContaining({ kind: "command", reason: "unauthorized-actor" }),
    ]);
  });

  it("keeps the chat gate: a watched but unauthorized chat is still rejected", async () => {
    const { adapter, events, rejected, send } = await startObserved(["oc_stranger"]);

    await send({ text: "alert", chatId: "oc_stranger" });
    await adapter.stop();

    expect(events).toEqual([]);
    expect(rejected).toEqual([
      expect.objectContaining({ reason: "unauthorized-actor" }),
    ]);
  });
});

describe("FeishuAdapter inbound-rejected listeners", () => {
  it("keeps notifying after a listener throws or rejects, and logs both", async () => {
    const warn = vi.fn();
    const adapter = new FeishuAdapter({
      config: {
        ...baseConfig,
        authorizedActorIds: [],
      },
      callbackHandleStore: fakeStore(),
      api: fakeApi({}),
      logger: { warn },
      now: () => 1_700_000_000_000,
    });
    const probe = failingInboundRejectedListeners();
    for (const listener of probe.listeners) adapter.onInboundRejected(listener);
    await adapter.start(async () => {});
    probe.watch();

    // A failing listener must not fail the webhook either.
    await adapter.handleWebhookPayload({
      header: {
        event_id: "evt_listener_failure",
        event_type: "im.message.receive_v1",
        tenant_key: "tenant_1",
        token: "verify-token",
      },
      event: {
        sender: {
          sender_id: { open_id: "ou_new_user" },
          tenant_key: "tenant_1",
        },
        message: {
          chat_id: "oc_chat",
          chat_type: "p2p",
          content: JSON.stringify({ text: "/status" }),
          message_id: "om_listener_failure",
          message_type: "text",
        },
      },
    });
    // Feishu waits for its listeners, so the event has arrived by now.
    const receivedBeforeSettle = [...probe.received];
    await probe.settle();
    await adapter.stop();

    expect(receivedBeforeSettle).toEqual([
      expect.objectContaining({ reason: "unauthorized-actor" }),
    ]);
    expect(probe.unhandled).toEqual([]);
    for (const error of probe.errors) {
      expect(warn).toHaveBeenCalledWith("feishu inbound-rejected listener failed", {
        error: error.message,
        kind: "command",
        reason: "unauthorized-actor",
      });
    }
  });
});

describe("FeishuAdapter webhook authentication", () => {
  const encryptKey = "encrypt-key";
  let messageSequence = 0;

  // Each event gets its own message id, so the adapter's duplicate filter can
  // never be what drops a forged request.
  function messageEvent(text: string, messageId = `om_signed_${++messageSequence}`) {
    return {
      schema: "2.0",
      header: {
        event_id: `evt_${messageId}`,
        event_type: "im.message.receive_v1",
        tenant_key: "tenant_1",
        token: "verify-token",
      },
      event: {
        sender: {
          sender_id: { open_id: "ou_user" },
          tenant_key: "tenant_1",
        },
        message: {
          chat_id: "oc_chat",
          chat_type: "p2p" as const,
          content: JSON.stringify({ text }),
          message_id: messageId,
          message_type: "text",
        },
      },
    };
  }

  function retryFixture() {
    let now = 1_700_000_000_000;
    const adapter = new FeishuAdapter({
      config: baseConfig,
      callbackHandleStore: fakeStore(),
      api: fakeApi({}),
      now: () => now,
    });
    const cache = adapter["recentlyHandledInboundKeys"];
    let visits = 0;
    const entries = cache.entries.bind(cache);
    Object.defineProperty(cache, Symbol.iterator, {
      value: function* () {
        for (const entry of entries()) {
          visits++;
          yield entry;
        }
      },
    });
    return {
      adapter,
      advance: (ms: number) => { now += ms; },
      visits: () => visits,
    };
  }

  it("bounds retry cache visits across a burst of authenticated deliveries", async () => {
    const { adapter, visits } = retryFixture();
    const events: MessagingInboundEvent[] = [];
    await adapter.start(async (event) => { events.push(event); });
    try {
      for (let i = 0; i < 16; i++) {
        const payload = messageEvent("burst");
        await adapter.handleWebhookPayload(payload);
        await adapter.handleWebhookPayload(payload);
      }
      expect(events).toHaveLength(16);
      expect(visits()).toBeLessThanOrEqual(32);
    } finally {
      await adapter.stop();
    }
  });

  it("expires retries independently when the clock moves backwards", async () => {
    const { adapter, advance } = retryFixture();
    const events: MessagingInboundEvent[] = [];
    await adapter.start(async (event) => { events.push(event); });
    try {
      const first = messageEvent("first");
      const second = messageEvent("second");
      await adapter.handleWebhookPayload(first);
      advance(-1000);
      await adapter.handleWebhookPayload(second);
      advance(600_000);
      await adapter.handleWebhookPayload(first);
      await adapter.handleWebhookPayload(second);
      expect(events).toHaveLength(3);
      expect(events[2]).toMatchObject({ text: "second" });
    } finally {
      await adapter.stop();
    }
  });

  async function withWebhookAdapter(
    config: { encryptKey?: string; verificationToken?: string },
    run: (params: {
      events: MessagingInboundEvent[];
      rejections: MessagingRejectedInboundEvent[];
      post: (body: string, headers?: Record<string, string>) => Promise<Response>;
    }) => Promise<void>,
  ): Promise<void> {
    const adapter = webhookAdapter(config);
    const events: MessagingInboundEvent[] = [];
    const rejections: MessagingRejectedInboundEvent[] = [];
    adapter.onInboundRejected((event) => { rejections.push(event); });
    await adapter.start(async (event) => {
      events.push(event);
    });
    try {
      const port = webhookServerPort(adapter);
      await run({
        events,
        rejections,
        post: (body, headers = { "content-type": "application/json" }) =>
          fetch(`http://127.0.0.1:${port}`, { method: "POST", body, headers }),
      });
    } finally {
      await adapter.stop();
    }
  }

  const unusableSecrets = [{}, { verificationToken: "" }, { verificationToken: "  " }]
    .flatMap((token) => [{}, { encryptKey: "" }, { encryptKey: "  " }]
      .map((key) => ({ ...token, ...key })));

  function webhookAdapter(secrets: { encryptKey?: string; verificationToken?: string }) {
    const { verificationToken: _token, ...config } = baseConfig;
    return new FeishuAdapter({
      config: { ...config, ...secrets, callbackBaseUrl: "http://127.0.0.1:0" },
      callbackHandleStore: fakeStore(),
      api: fakeApi({}),
      now: () => 1_700_000_000_000,
    });
  }

  it.each(unusableSecrets)("refuses to start without webhook authentication %j", async (secrets) => {
    const adapter = webhookAdapter(secrets);
    try {
      await expect(adapter.start(async () => {})).rejects.toThrow(/Verification Token or Encryption Key/);
      expect(adapter["server"]).toBeUndefined();
    } finally {
      await adapter.stop();
    }
  });

  it.each(unusableSecrets)("rejects unsigned callbacks without authentication %j", async (secrets) => {
    const adapter = webhookAdapter(secrets);
    const event = messageEvent("unsigned");
    const { token: _token, ...header } = event.header;
    const unsigned = { ...event, header };
    await expect(adapter.handleWebhookPayload(unsigned)).resolves.toEqual({ status: 401 });
    await expect(adapter.handleWebhookPayload(event)).resolves.toEqual({ status: 401 });
    await expectFeishuValidationAfterResponse(adapter, unsigned, 401, "webhook-authentication");
  });

  it("requires a verified envelope when only the Encryption Key is set", async () => {
    const message = messageEvent("key only");
    const { token: _token, ...header } = message.header;
    const event = { ...message, header };
    await expect(webhookAdapter({ encryptKey }).handleWebhookPayload(event))
      .resolves.toEqual({ status: 401 });
    await withWebhookAdapter({ encryptKey }, async ({ events, post }) => {
      const body = JSON.stringify({ encrypt: encryptFeishuPayload(event, encryptKey) });
      expect((await post(JSON.stringify(event))).status).toBe(401);
      expect((await post(body)).status).toBe(401);
      expect(events).toEqual([]);
      expect((await post(body, signedFeishuHeaders(body, encryptKey))).status).toBe(200);
      expect(events).toHaveLength(1);
    });
  });

  it("checks the configured token even on signed encrypted events", async () => {
    await withWebhookAdapter({ encryptKey, verificationToken: "different-token" }, async ({ events, post }) => {
      const body = JSON.stringify({ encrypt: encryptFeishuPayload(messageEvent("mismatch"), encryptKey) });
      expect((await post(body, signedFeishuHeaders(body, encryptKey))).status).toBe(401);
      expect(events).toEqual([]);
    });
  });

  // Rule: with an Encrypt Key configured, nothing reaches dispatch unless the
  // request carries Feishu's signature over its exact body. The verification
  // token rides inside every payload, so it can never stand in for the
  // signature.
  it("dispatches a signed request and rejects every unsigned or altered variant", async () => {
    await withWebhookAdapter({ encryptKey, verificationToken: "verify-token" }, async ({
      events,
      post,
      rejections,
    }) => {
      const mutations = [
        "plaintext-with-token",
        "no-signature-headers",
        "wrong-key",
        "other-timestamp",
        "other-nonce",
        "other-ciphertext",
        "missing-one-header",
      ] as const;
      await fc.assert(
        fc.asyncProperty(
          fc.string({ minLength: 1, maxLength: 40 }).filter((text) => text.trim().length > 0),
          fc.integer({ min: 1_600_000_000, max: 1_900_000_000 }).map(String),
          fc.string({ minLength: 1, maxLength: 16 }).filter((nonce) => /^[\x21-\x7e]+$/.test(nonce)),
          fc.constantFrom(...mutations),
          async (text, timestamp, nonce, mutation) => {
            events.length = 0;
            rejections.length = 0;
            const event = messageEvent(`hello ${text}`);
            const body = JSON.stringify({ encrypt: encryptFeishuPayload(event, encryptKey) });
            const signature = signFeishuBody({ body, encryptKey, nonce, timestamp });
            const headers = {
              "content-type": "application/json",
              "x-lark-request-nonce": nonce,
              "x-lark-request-timestamp": timestamp,
              "x-lark-signature": signature,
            };

            const accepted = await post(body, headers);
            expect(accepted.status).toBe(200);
            expect(events).toHaveLength(1);
            expect(rejections).toEqual([]);

            events.length = 0;
            let forged: Response;
            switch (mutation) {
              case "plaintext-with-token":
                forged = await post(JSON.stringify(event));
                break;
              case "no-signature-headers":
                forged = await post(body);
                break;
              case "wrong-key":
                forged = await post(body, {
                  ...headers,
                  "x-lark-signature": signFeishuBody({
                    body,
                    encryptKey: "not-the-key",
                    nonce,
                    timestamp,
                  }),
                });
                break;
              case "other-timestamp":
                forged = await post(body, {
                  ...headers,
                  "x-lark-request-timestamp": `${timestamp}0`,
                });
                break;
              case "other-nonce":
                forged = await post(body, { ...headers, "x-lark-request-nonce": `${nonce}x` });
                break;
              case "other-ciphertext":
                forged = await post(
                  JSON.stringify({
                    encrypt: encryptFeishuPayload(messageEvent(`hello ${text}!`), encryptKey),
                  }),
                  headers,
                );
                break;
              case "missing-one-header": {
                const { "x-lark-request-nonce": _nonce, ...partial } = headers;
                forged = await post(body, partial);
                break;
              }
            }
            expect(forged.status).toBe(401);
            expect(events).toEqual([]);
            expect(rejections).toEqual([{
              kind: "validation",
              reason: "webhook-authentication",
              receivedAt: 1_700_000_000_000,
            }]);
          },
        ),
        { numRuns: 40 },
      );
    });
  });

  it("accepts a signature over the compact JSON form of a reformatted body", async () => {
    await withWebhookAdapter({ encryptKey, verificationToken: "verify-token" }, async ({
      events,
      post,
    }) => {
      const compact = JSON.stringify({
        encrypt: encryptFeishuPayload(messageEvent("spaced"), encryptKey),
      });
      const spaced = JSON.stringify(JSON.parse(compact), null, 2);

      const response = await post(spaced, signedFeishuHeaders(compact, encryptKey));

      expect(response.status).toBe(200);
      expect(events).toHaveLength(1);
    });
  });

  it("answers an unsigned encrypted URL challenge without dispatching anything", async () => {
    await withWebhookAdapter({ encryptKey, verificationToken: "verify-token" }, async ({
      events,
      post,
    }) => {
      const response = await post(JSON.stringify({
        encrypt: encryptFeishuPayload({
          challenge: "challenge-1",
          token: "verify-token",
          type: "url_verification",
        }, encryptKey),
      }));

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({ challenge: "challenge-1" });
      expect(events).toEqual([]);
    });
  });

  it("refuses unsigned challenge-typed bodies that are not a bare challenge", async () => {
    await withWebhookAdapter({ encryptKey, verificationToken: "verify-token" }, async ({
      events,
      post,
    }) => {
      const event = messageEvent("riding along");
      const noChallenge = await post(JSON.stringify({
        encrypt: encryptFeishuPayload({ ...event, type: "url_verification" }, encryptKey),
      }));
      expect(noChallenge.status).toBe(401);

      const withChallenge = await post(JSON.stringify({
        encrypt: encryptFeishuPayload({
          ...messageEvent("riding along again"),
          challenge: "challenge-2",
          token: "verify-token",
          type: "url_verification",
        }, encryptKey),
      }));
      expect(withChallenge.status).toBe(200);
      await expect(withChallenge.json()).resolves.toEqual({ challenge: "challenge-2" });

      // A ciphertext that does not decrypt answers exactly like a missing
      // signature, so unsigned input learns nothing about the decryption.
      const garbage = await post(JSON.stringify({
        encrypt: Buffer.alloc(48, 7).toString("base64"),
      }));
      expect(garbage.status).toBe(401);
      expect(events).toEqual([]);
    });
  });

  it("keeps the in-body token check when only a verification token is configured", async () => {
    await withWebhookAdapter({ verificationToken: "verify-token" }, async ({ events, post }) => {
      const event = messageEvent("token only", "om_token_only");
      const forged = await post(JSON.stringify({
        ...event,
        header: { ...event.header, token: "wrong-token" },
      }));
      expect(forged.status).toBe(401);
      expect(events).toEqual([]);

      const accepted = await post(JSON.stringify(event));
      expect(accepted.status).toBe(200);
      expect(events).toHaveLength(1);
    });
  });

  it("sends token rejection responses before auditing", async () => {
    const adapter = new FeishuAdapter({
      config: baseConfig,
      callbackHandleStore: fakeStore(),
      api: fakeApi({}),
      now: () => 1_700_000_000_000,
    });
    const event = messageEvent("token only");
    await expectFeishuValidationAfterResponse(adapter, {
      ...event,
      header: { ...event.header, token: "wrong-token" },
    }, 401, "webhook-authentication");
    await expectFeishuValidationAfterResponse(adapter, {
      type: "url_verification",
      challenge: "fixture",
    }, 401, "webhook-authentication");
  });
});

it("cancels oversized Feishu downloads at the first excess chunk or header", async () => {
  const adapter = new FeishuAdapter({
    config: baseConfig, callbackHandleStore: fakeStore(), api: createFeishuApi(baseConfig),
  });
  const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
    Response.json({ code: 0, tenant_access_token: "test", expire: 3600 }),
  );
  try {
    await checkAttachmentDownload((request, response) => {
      fetchSpy.mockImplementationOnce(async (_, init) => {
        expect(init?.signal).toBe(request.signal);
        expect(fetchSpy.mock.calls[0]?.[1]?.signal).toBe(request.signal);
        return response;
      });
      return adapter.downloadAttachment({
        ...request,
        attachment: { ...request.attachment, state: { opaque: { fileKey: "file", messageId: "om_file" } } },
      });
    });
  } finally {
    fetchSpy.mockRestore();
  }
});
