import { createHmac } from "node:crypto";
import net from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fc from "fast-check";
import {
  MESSAGING_CALLBACK_HANDLE_TTL_MS,
  type MessagingCallbackHandleRecord,
  type MessagingInboundEvent,
  type MessagingRejectedInboundEvent,
  type MessagingSurfaceIntent,
} from "@pwragent/messaging-interface";
import { checkAttachmentDownload, failingInboundRejectedListeners } from "@pwragent/messaging-interface/testing";
import {
  LineAdapter,
  createLineApi,
  bindAddressFromCallbackUrl,
  verifyLineSignature,
  type LineApi,
} from "../line-adapter.ts";
import type { LineMessagingConfig } from "../line-config.ts";
import { postLineWebhook, webhookUrl } from "./helpers/line-webhook.ts";
import { takeEveryReleasedPort } from "./helpers/take-every-released-port.ts";

describe("LineAdapter", () => {
  const adapters: LineAdapter[] = [];
  // Every test runs as if another worker takes each port this process
  // releases, so a test that reserves a port and hands it to the adapter
  // later fails with EADDRINUSE instead of passing until CI is busy.
  let adversary: ReturnType<typeof takeEveryReleasedPort>;

  beforeEach(() => {
    adversary = takeEveryReleasedPort();
  });

  afterEach(async () => {
    await Promise.all(adapters.map((adapter) => adapter.stop().catch(() => undefined)));
    adapters.length = 0;
    await adversary.restore();
  });

  it("does not bind a webhook after startup is stopped during identity lookup", async () => {
    let resolveBotInfo!: (value: {
      displayName?: string;
      userId: string;
    }) => void;
    const pendingBotInfo = new Promise<{
      displayName?: string;
      userId: string;
    }>((resolve) => {
      resolveBotInfo = resolve;
    });
    const api = createApi();
    api.getBotInfo = vi.fn(async () => await pendingBotInfo);
    const adapter = new LineAdapter({
      listenPort: 0,
      api,
      callbackHandleStore: createCallbackStore(),
      config: createConfig(),
    });
    adapters.push(adapter);
    const listen = vi.spyOn(net.Server.prototype, "listen");

    const startPromise = adapter.start(async () => undefined);
    await vi.waitFor(() => {
      expect(api.getBotInfo).toHaveBeenCalledTimes(1);
    });
    await adapter.stop();
    resolveBotInfo({ userId: "Uffffffffffffffffffffffffffffffff" });
    await startPromise;

    expect(listen).not.toHaveBeenCalled();
    expect(adapter.listeningPort).toBeUndefined();
    listen.mockRestore();
  });

  it("does not let stale identity lookup stop a newer lifecycle", async () => {
    let resolveFirstBotInfo!: (value: {
      displayName?: string;
      userId: string;
    }) => void;
    const firstBotInfo = new Promise<{
      displayName?: string;
      userId: string;
    }>((resolve) => {
      resolveFirstBotInfo = resolve;
    });
    const api = createApi();
    const botInfo = {
      displayName: "PwrAgent",
      userId: "Uffffffffffffffffffffffffffffffff",
    };
    api.getBotInfo = vi.fn()
      .mockImplementationOnce(async () => await firstBotInfo)
      .mockResolvedValueOnce(botInfo);
    const adapter = new LineAdapter({
      listenPort: 0,
      api,
      callbackHandleStore: createCallbackStore(),
      config: createConfig(),
    });
    adapters.push(adapter);

    const staleStart = adapter.start(async () => undefined);
    await vi.waitFor(() => {
      expect(api.getBotInfo).toHaveBeenCalledTimes(1);
    });
    await adapter.stop();

    const currentStart = adapter.start(async () => undefined);
    await currentStart;
    resolveFirstBotInfo(botInfo);
    await staleStart;

    const response = await fetch(webhookUrl(adapter));
    expect(response.status).toBe(405);
  });

  it("verifies X-Line-Signature before processing webhook bodies", () => {
    const body = Buffer.from(JSON.stringify({ events: [] }));
    const signature = createHmac("sha256", "secret").update(body).digest("base64");
    expect(verifyLineSignature(body, signature, "secret")).toBe(true);
    expect(verifyLineSignature(body, signature, "wrong")).toBe(false);
  });

  it("rejects unsigned webhook bodies before JSON parsing", async () => {
    const listener = vi.fn();
    const rejected = vi.fn();
    const adapter = new LineAdapter({
      listenPort: 0,
      api: createApi(),
      callbackHandleStore: createCallbackStore(),
      config: createConfig(),
      now: () => 1_000,
    });
    adapters.push(adapter);
    adapter.onInboundRejected(rejected);
    await adapter.start(listener);

    const response = await fetch(webhookUrl(adapter), {
      body: "{",
      method: "POST",
      headers: { "x-line-signature": "bad" },
    });

    expect(response.status).toBe(401);
    expect(listener).not.toHaveBeenCalled();
    expect(rejected.mock.calls).toEqual([[{
      kind: "validation",
      reason: "webhook-authentication",
      receivedAt: 1_000,
    }]]);
  });

  it("starts the webhook listener with only a channel secret", async () => {
    const adapter = new LineAdapter({
      listenPort: 0,
      callbackHandleStore: createCallbackStore(),
      config: createConfig({
        channelAccessToken: undefined,
      }),
    });
    adapters.push(adapter);
    await adapter.start(async () => {});

    const rawBody = JSON.stringify({ events: [] });
    const signature = createHmac("sha256", "secret").update(rawBody).digest("base64");
    const response = await fetch(webhookUrl(adapter), {
      body: rawBody,
      method: "POST",
      headers: { "x-line-signature": signature },
    });

    expect(response.status).toBe(200);
  });

  it("takes the bind address from the callback URL; port 0 or none means the default", () => {
    expect(bindAddressFromCallbackUrl("http://0.0.0.0:4321/")).toEqual({ host: "0.0.0.0", port: 4321 });
    expect(bindAddressFromCallbackUrl("http://127.0.0.1/")).toEqual({ host: "127.0.0.1", port: 47822 });
    // An operator's port 0 is not a request for an ephemeral port.
    expect(bindAddressFromCallbackUrl("http://127.0.0.1:0/")).toEqual({ host: "127.0.0.1", port: 47822 });
  });

  it("rejects an invalid explicit listen port", () => {
    for (const listenPort of [-1, 1.5, 65_536, Number.NaN]) {
      expect(() => new LineAdapter({
        callbackHandleStore: createCallbackStore(),
        config: createConfig(),
        listenPort,
      })).toThrow(RangeError);
    }
  });

  it("binds the webhook listener to the configured local host and logs the bound port", async () => {
    const logger = { info: vi.fn() };
    const adapter = new LineAdapter({
      listenPort: 0,
      callbackHandleStore: createCallbackStore(),
      config: createConfig({
        callbackBaseUrl: "http://0.0.0.0:47822/",
        channelAccessToken: undefined,
      }),
      logger,
    });
    adapters.push(adapter);
    await adapter.start(async () => {});

    expect(adapter.listeningPort).toBeGreaterThan(0);
    expect(logger.info).toHaveBeenCalledWith(
      "line webhook listener started",
      expect.objectContaining({
        host: "0.0.0.0",
        port: adapter.listeningPort,
      }),
    );
  });

  it("hot-applies authorization and rendering preferences", async () => {
    const adapter = new LineAdapter({
      callbackHandleStore: createCallbackStore(),
      config: createConfig({
        authorizedGroupIds: [
          { id: "C0123456789abcdef0123456789abcdef", displayName: "Old group" },
        ],
        authorizedRoomIds: [
          { id: "R0123456789abcdef0123456789abcdef", displayName: "Old room" },
        ],
        streamingResponses: false,
      }),
    });
    adapters.push(adapter);

    await adapter.updateAuthorization({
      authorizedActorIds: ["U22222222222222222222222222222222"],
      authorizedConversationIds: [
        "C22222222222222222222222222222222",
        "R22222222222222222222222222222222",
      ],
    });
    await adapter.updateRenderingPreferences({ streamingResponses: true });

    expect(adapter.authorizedActorIds).toEqual([
      "U22222222222222222222222222222222",
    ]);
    expect(lineAdapterConfig(adapter)).toMatchObject({
      authorizedActorIds: [
        { id: "U22222222222222222222222222222222", displayName: "" },
      ],
      authorizedGroupIds: [
        { id: "C22222222222222222222222222222222", displayName: "" },
      ],
      authorizedRoomIds: [
        { id: "R22222222222222222222222222222222", displayName: "" },
      ],
      streamingResponses: true,
    });
  });

  it("reports outbound delivery as failed until a channel access token is configured", async () => {
    const adapter = new LineAdapter({
      callbackHandleStore: createCallbackStore(),
      config: createConfig({ channelAccessToken: undefined }),
      now: () => 1234,
    });
    adapters.push(adapter);

    const result = await adapter.deliver({
      id: "intent-1",
      kind: "message",
      role: "assistant",
      parts: [{ type: "text", text: "Ready" }],
      audit: {
        actor: { platformUserId: "U0123456789abcdef0123456789abcdef" },
        channel: {
          channel: "line",
          conversation: {
            id: "U0123456789abcdef0123456789abcdef",
            kind: "dm",
          },
        },
        occurredAt: 1234,
      },
      createdAt: 1234,
    });

    expect(result).toMatchObject({
      channel: "line",
      outcome: "failed",
      errorMessage: "LINE channel access token is required to send messages",
    });
  });

  it("splits a long message into multiple text messages across batched pushes", async () => {
    const api = createApi();
    const adapter = new LineAdapter({
      api,
      callbackHandleStore: createCallbackStore(),
      config: createConfig(),
      now: () => 1234,
    });
    adapters.push(adapter);
    // ~30k chars → 6+ chunks at the 5000-char limit → more than one 5-message
    // push, so nothing is dropped by LINE's per-push cap.
    const longText = "This is a full sentence that keeps going. ".repeat(720);

    const result = await adapter.deliver({
      id: "intent-long",
      kind: "message",
      role: "assistant",
      parts: [{ type: "text", text: longText }],
      audit: {
        actor: { platformUserId: "U0123456789abcdef0123456789abcdef" },
        channel: {
          channel: "line",
          conversation: { id: "U0123456789abcdef0123456789abcdef", kind: "dm" },
        },
        occurredAt: 1234,
      },
      createdAt: 1234,
    } as unknown as MessagingSurfaceIntent);

    expect(result.outcome).toBe("presented");
    // More than one push (batched), and every text message is within the limit.
    expect(api.pushMessage.mock.calls.length).toBeGreaterThan(1);
    const allMessages = api.pushMessage.mock.calls.flatMap(([call]) => call.messages);
    const textMessages = allMessages.filter((m) => m.type === "text");
    expect(textMessages.length).toBeGreaterThan(1);
    for (const message of textMessages) {
      expect((message as { text: string }).text.length).toBeLessThanOrEqual(5000);
    }
  });

  it("rejects attachment downloads until a channel access token is configured", async () => {
    const adapter = new LineAdapter({
      callbackHandleStore: createCallbackStore(),
      config: createConfig({ channelAccessToken: undefined }),
    });
    adapters.push(adapter);

    await expect(adapter.downloadAttachment({
      attachment: {
        id: "123",
        kind: "file",
        name: "file.bin",
        disposition: "available",
      },
      maxBytes: 10,
    })).rejects.toThrow(/channel access token/);
  });

  it("delivers text and action chips as LINE push messages", async () => {
    const api = createApi();
    const store = createCallbackStore();
    const adapter = new LineAdapter({
      api,
      callbackHandleStore: store,
      config: createConfig(),
      now: () => 1234,
    });
    adapters.push(adapter);

    const result = await adapter.deliver({
      id: "intent-1",
      kind: "confirmation",
      browseSessionId: "browse-1",
      title: "Confirm",
      body: "Run it?",
      actions: [{ id: "confirm:yes", label: "Approve" }],
      allowedActorIds: ["U0123456789abcdef0123456789abcdef"],
      audit: {
        actor: { platformUserId: "U0123456789abcdef0123456789abcdef" },
        channel: {
          channel: "line",
          conversation: {
            id: "U0123456789abcdef0123456789abcdef",
            kind: "dm",
          },
        },
        occurredAt: 1234,
      },
      createdAt: 1234,
    });

    expect(result.outcome).toBe("presented");
    expect(api.pushMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        to: "U0123456789abcdef0123456789abcdef",
        messages: expect.arrayContaining([
          expect.objectContaining({ type: "text", text: "Confirm\n\nRun it?" }),
          expect.objectContaining({ type: "flex" }),
        ]),
      }),
    );
    expect(store.upsertCallbackHandle).toHaveBeenCalledWith(
      expect.objectContaining({
        actionId: "confirm:yes",
        allowedActorIds: ["U0123456789abcdef0123456789abcdef"],
        bindingId: undefined,
        browseSessionId: "browse-1",
        expiresAt: 1234 + MESSAGING_CALLBACK_HANDLE_TTL_MS,
        handle: expect.stringMatching(/^line:[A-Za-z0-9_-]{18}$/),
      }),
    );
  });

  it("stores browse session ids for single-select callback handles", async () => {
    const api = createApi();
    const store = createCallbackStore();
    const adapter = new LineAdapter({
      api,
      callbackHandleStore: store,
      config: createConfig(),
      now: () => 1234,
    });
    adapters.push(adapter);

    await adapter.deliver({
      id: "environment-picker",
      kind: "single_select",
      browseSessionId: "browse-env-1",
      createdAt: 1234,
      fallbackText: "Pick an environment.",
      prompt: "Select Environment",
      choices: [
        {
          id: "browse:new:set-environment",
          label: "Dev",
          value: { environmentId: "dev" },
        },
      ],
      audit: lineDmAudit(),
    });

    expect(store.upsertCallbackHandle).toHaveBeenCalledWith(
      expect.objectContaining({
        actionId: "browse:new:set-environment",
        browseSessionId: "browse-env-1",
        value: { environmentId: "dev" },
      }),
    );
  });

  it("uses concise LINE flex titles instead of repeating full picker fallback text", async () => {
    const api = createApi();
    const adapter = new LineAdapter({
      api,
      callbackHandleStore: createCallbackStore(),
      config: createConfig(),
      now: () => 1234,
    });
    adapters.push(adapter);

    await adapter.deliver({
      id: "intent-picker",
      kind: "thread_picker",
      createdAt: 1234,
      fallbackText: [
        "Showing recent PwrAgent threads. Page 1/7.",
        "1. First thread",
        "Reply with a number, or reply next, projects, new, or cancel.",
      ].join("\n"),
      navigation: {
        backend: "all",
        fetchedAt: 1234,
        unchanged: false,
      },
      page: {
        actions: [{ id: "browse:select-thread", label: "1. First thread" }],
        items: [],
        pageIndex: 0,
        pageSize: 8,
        totalItems: 1,
      },
      prompt: "Showing recent PwrAgent threads. Page 1/7.",
      audit: lineDmAudit(),
    });

    const messages = api.pushMessage.mock.calls[0]?.[0].messages ?? [];
    const textMessage = messages.find((message) => message.type === "text");
    const flexMessage = messages.find((message) => message.type === "flex");
    const title = flexMessage?.type === "flex"
      ? flexMessage.contents.body?.contents[0]
      : undefined;

    expect(textMessage?.type === "text" ? textMessage.text : "").toBe([
      "Showing recent PwrAgent threads. Page 1/7.",
      "1. First thread",
      "Reply with a number, or reply next, projects, new, or cancel.",
    ].join("\n"));
    expect(title?.type === "text" ? title.text : "").toBe(
      "Showing recent PwrAgent threads. Page 1/7.",
    );
  });

  it("discards LINE status updates that would require editing an old message", async () => {
    const api = createApi();
    const adapter = new LineAdapter({
      api,
      callbackHandleStore: createCallbackStore(),
      config: createConfig(),
      now: () => 1234,
    });
    adapters.push(adapter);

    const result = await adapter.deliver({
      id: "status-update",
      kind: "status",
      status: "working",
      text: "Turn: working",
      actions: [{ id: "status:refresh", label: "Refresh" }],
      createdAt: 1234,
      delivery: {
        mode: "update",
        fallback: "present_new",
      },
      targetSurface: {
        channel: "line",
        id: "sent-1",
        state: {
          opaque: {
            conversationId: "U0123456789abcdef0123456789abcdef",
            conversationKind: "dm",
          },
        },
      },
      audit: lineDmAudit(),
    });

    expect(result).toMatchObject({
      channel: "line",
      outcome: "discarded",
    });
    expect(api.pushMessage).not.toHaveBeenCalled();
  });

  it("uses LINE loading animation for DM activity instead of sending Working text", async () => {
    const api = createApi();
    const adapter = new LineAdapter({
      api,
      callbackHandleStore: createCallbackStore(),
      config: createConfig(),
      now: () => 1234,
    });
    adapters.push(adapter);

    const result = await adapter.deliver({
      id: "activity-1",
      kind: "activity",
      activity: "typing",
      state: "active",
      leaseMs: 11_000,
      createdAt: 1234,
      audit: lineDmAudit(),
    });

    expect(result).toMatchObject({
      channel: "line",
      outcome: "signaled",
    });
    expect(api.showLoadingAnimation).toHaveBeenCalledWith({
      chatId: "U0123456789abcdef0123456789abcdef",
      loadingSeconds: 15,
    });
    expect(api.pushMessage).not.toHaveBeenCalled();
  });

  it("discards LINE group activity because loading animation is DM-only", async () => {
    const api = createApi();
    const adapter = new LineAdapter({
      api,
      callbackHandleStore: createCallbackStore(),
      config: createConfig(),
      now: () => 1234,
    });
    adapters.push(adapter);

    const result = await adapter.deliver({
      id: "activity-1",
      kind: "activity",
      activity: "typing",
      state: "active",
      createdAt: 1234,
      audit: lineGroupAudit(),
    });

    expect(result).toMatchObject({
      channel: "line",
      outcome: "discarded",
    });
    expect(api.showLoadingAnimation).not.toHaveBeenCalled();
    expect(api.pushMessage).not.toHaveBeenCalled();
  });

  it("persists callback handles with audit fallback actor and binding scope", async () => {
    const api = createApi();
    const store = createCallbackStore();
    const adapter = new LineAdapter({
      api,
      callbackHandleStore: store,
      config: createConfig(),
      now: () => 1234,
    });
    adapters.push(adapter);

    await adapter.deliver({
      id: "intent-1",
      bindingId: "stale-binding",
      kind: "confirmation",
      browseSessionId: "browse-2",
      title: "Confirm",
      body: "Run it?",
      actions: [{ id: "confirm:yes", label: "Approve" }],
      audit: {
        actor: { platformUserId: "U0123456789abcdef0123456789abcdef" },
        bindingId: "binding-1",
        channel: {
          channel: "line",
          conversation: {
            id: "C0123456789abcdef0123456789abcdef",
            kind: "channel",
            parentId: "parent-1",
          },
        },
        occurredAt: 1234,
      },
      createdAt: 1234,
    });

    expect(store.records).toHaveLength(1);
    expect(store.records[0]).toMatchObject({
      allowedActorIds: ["U0123456789abcdef0123456789abcdef"],
      bindingId: "binding-1",
      browseSessionId: "browse-2",
      channel: {
        conversation: {
          id: "C0123456789abcdef0123456789abcdef",
          kind: "channel",
          parentId: "parent-1",
        },
      },
    });
    expect(store.records[0]?.id).toContain(store.records[0]?.handle);
  });

  it("resolves persisted postbacks across adapter restarts", async () => {
    const config = createConfig();
    const store = createCallbackStore();
    const firstApi = createApi();
    const firstAdapter = new LineAdapter({
      listenPort: 0,
      api: firstApi,
      callbackHandleStore: store,
      config,
      now: () => 1234,
    });
    adapters.push(firstAdapter);
    await firstAdapter.deliver({
      id: "intent-1",
      kind: "confirmation",
      title: "Confirm",
      body: "Run it?",
      actions: [{ id: "confirm:yes", label: "Approve", value: "yes" }],
      audit: {
        actor: { platformUserId: "U0123456789abcdef0123456789abcdef" },
        channel: {
          channel: "line",
          conversation: {
            id: "U0123456789abcdef0123456789abcdef",
            kind: "dm",
          },
        },
        occurredAt: 1234,
      },
      createdAt: 1234,
    });
    await firstAdapter.stop();

    const postbackData = extractFirstPostbackData(firstApi);
    const secondAdapter = new LineAdapter({
      listenPort: 0,
      api: createApi(),
      callbackHandleStore: store,
      config,
      now: () => 2234,
    });
    adapters.push(secondAdapter);
    const events: MessagingInboundEvent[] = [];
    await secondAdapter.start(async (event) => {
      events.push(event);
    });

    await postLineWebhook(secondAdapter, config.channelSecret, {
      events: [{
        type: "postback",
        timestamp: 2_000,
        webhookEventId: "event-1",
        source: {
          type: "user",
          userId: "U0123456789abcdef0123456789abcdef",
        },
        postback: { data: postbackData },
      }],
    });
    await waitFor(() => events.length === 1);

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      kind: "callback",
      actionId: "confirm:yes",
      providerSentAt: 2_000,
      receivedAt: 2_234,
      value: "yes",
    });
  });

  it("preserves each approval card's durable identity across adapter restarts", async () => {
    await fc.assert(fc.asyncProperty(fc.constantFrom("accept", "decline", "cancel"), fc.uuid(), async (decision, id) => {
      const store = createCallbackStore();
      const api = createApi();
      const config = createConfig();
      const first = new LineAdapter({ listenPort: 0, api, callbackHandleStore: store, config, now: () => 1000 });
      adapters.push(first);
      await first.deliver({ id, kind: "approval", createdAt: 1000, title: "Confirm", body: "Fixture proposal",
        decisions: [{ id: `approval:mcp:${decision}`, label: decision, decision }],
        audit: { actor: { platformUserId: config.authorizedActorIds[0]!.id }, occurredAt: 1000,
          channel: { channel: "line", conversation: { id: config.authorizedActorIds[0]!.id, kind: "dm" } } },
      });
      const record = store.records.find((candidate) => candidate.pendingIntentId === id)!;
      expect(record).toBeDefined();
      const second = new LineAdapter({ listenPort: 0, api: createApi(), callbackHandleStore: store, config, now: () => 2000 });
      adapters.push(second);
      const events: MessagingInboundEvent[] = [];
      await second.start(async (event) => { events.push(event); });
      try {
        await postLineWebhook(second, config.channelSecret, { events: [{ type: "postback", webhookEventId: id,
          source: { type: "user", userId: config.authorizedActorIds[0]!.id },
          postback: { data: extractFirstPostbackData(api) },
        }] });
        expect(events).toHaveLength(1);
        expect(events[0]).toMatchObject({ kind: "callback", actionId: record.actionId,
          interaction: { id: record.handle } });
      } finally {
        await second.stop();
      }
    }), { numRuns: 6 });
  });

  it.each(["group", "room"] as const)("observes unmentioned %s messages and sends results to the same surface", async (kind) => {
    const conversationId = `${kind === "group" ? "C" : "R"}0123456789abcdef0123456789abcdef`;
    const config = createConfig({
      authorizedGroupIds: [{ id: conversationId, displayName: "Group" }],
      authorizedRoomIds: [{ id: conversationId, displayName: "Room" }],
    });
    const api = createApi();
    const adapter = new LineAdapter({ listenPort: 0, api, config, callbackHandleStore: createCallbackStore() });
    adapters.push(adapter);
    const events: MessagingInboundEvent[] = [];
    await adapter.start(async (event) => { events.push(event); });
    await postLineWebhook(adapter, config.channelSecret, { events: [{
      ...(lineGroupTextEvent({ text: "An alert without a mention" }) as Record<string, unknown>),
      source: { type: kind, userId: config.authorizedActorIds[0]!.id, [kind === "group" ? "groupId" : "roomId"]: conversationId },
    }] });
    await waitFor(() => events.length === 1);
    expect(events[0]).toMatchObject({ kind: "text", observedOnly: true, channel: { conversation: { id: conversationId, kind: "channel" } } });
    await adapter.deliver({
      id: "result", kind: "message", role: "assistant", createdAt: 1,
      parts: [{ type: "text", text: "Completed" }],
      audit: { channel: events[0]!.channel, actor: events[0]!.actor, occurredAt: 1 },
    });
    expect(api.pushMessage).toHaveBeenCalledWith(expect.objectContaining({ to: conversationId }));
  });

  describe("observed groups", () => {
    // Before the observed set, a LINE group automation fired only for
    // authorized contacts: everyone else's messages were dropped here.
    const GROUP_ID = "C0123456789abcdef0123456789abcdef";
    const OTHER_GROUP_ID = "C1123456789abcdef0123456789abcdef";
    const OUTSIDER = "U9999999999abcdef0123456789abcdef";

    const startObserved = async (observed: string[]) => {
      const config = createConfig({
        authorizedGroupIds: [
          { id: GROUP_ID, displayName: "Ops" },
          { id: OTHER_GROUP_ID, displayName: "Lab" },
        ],
      });
      const adapter = new LineAdapter({
        listenPort: 0,
        api: createApi(),
        config,
        callbackHandleStore: createCallbackStore(),
      });
      adapters.push(adapter);
      adapter.updateObservedConversations(observed);
      const events: MessagingInboundEvent[] = [];
      const rejections: MessagingRejectedInboundEvent[] = [];
      adapter.onInboundRejected((event) => { rejections.push(event); });
      await adapter.start(async (event) => { events.push(event); });
      const message = (params: { text: string; userId: string; groupId?: string }) => ({
        ...(lineGroupTextEvent({ text: params.text }) as Record<string, unknown>),
        source: { type: "group", userId: params.userId, groupId: params.groupId ?? GROUP_ID },
      });
      return { adapter, config, events, message, rejections };
    };

    it("forwards an outside sender's message in a watched group as observed only", async () => {
      const { adapter, config, events, message } = await startObserved([GROUP_ID]);

      await postLineWebhook(adapter, config.channelSecret, {
        events: [message({ text: "Deploy failed on prod", userId: OUTSIDER })],
      });
      await waitFor(() => events.length === 1);

      expect(events[0]).toMatchObject({
        kind: "text",
        observedOnly: true,
        actor: { platformUserId: OUTSIDER },
        channel: { conversation: { id: GROUP_ID } },
      });
    });

    it("still drops an outside sender in a group nothing watches", async () => {
      const { adapter, config, events, message, rejections } = await startObserved([GROUP_ID]);

      // One webhook, processed in order: if the first were forwarded it would
      // arrive before the authorized control message.
      await postLineWebhook(adapter, config.channelSecret, {
        events: [
          message({ text: "chatter", userId: OUTSIDER, groupId: OTHER_GROUP_ID }),
          message({ text: "control", userId: config.authorizedActorIds[0]!.id }),
        ],
      });
      await waitFor(() => events.length === 1);

      expect(events[0]).toMatchObject({ text: "control" });
      expect(rejections).toEqual([]);
    });

    it("rejects an outside sender's command in a watched group", async () => {
      // Observation is not authorization, and it must not hide the attempt.
      const { adapter, config, events, message, rejections } = await startObserved([GROUP_ID]);

      await postLineWebhook(adapter, config.channelSecret, {
        events: [message({ text: "/status", userId: OUTSIDER })],
      });
      await waitFor(() => rejections.length === 1);

      expect(events).toEqual([]);
      expect(rejections[0]).toMatchObject({ kind: "command", reason: "unauthorized-actor" });
    });
  });

  it("rejects shared conversation events when no group allowlist is configured", async () => {
    const config = createConfig();
    const adapter = new LineAdapter({
      listenPort: 0,
      api: createApi(),
      callbackHandleStore: createCallbackStore(),
      config,
    });
    adapters.push(adapter);
    const events: MessagingInboundEvent[] = [];
    const rejections: MessagingRejectedInboundEvent[] = [];
    adapter.onInboundRejected((event) => {
      rejections.push(event);
    });
    await adapter.start(async (event) => {
      events.push(event);
    });

    await postLineWebhook(adapter, config.channelSecret, {
      events: [lineGroupTextEvent({ text: "/status" })],
    });
    await waitFor(() => rejections.length === 1);

    expect(events).toHaveLength(0);
    expect(rejections[0]).toMatchObject({
      kind: "command",
      reason: "unauthorized-conversation",
      channel: {
        conversation: {
          id: "C0123456789abcdef0123456789abcdef",
          kind: "channel",
        },
      },
    });
  });

  it("keeps notifying after an inbound-rejected listener throws or rejects, and logs both", async () => {
    const config = createConfig();
    const warn = vi.fn();
    const adapter = new LineAdapter({
      listenPort: 0,
      api: createApi(),
      callbackHandleStore: createCallbackStore(),
      config,
      logger: { warn },
    });
    adapters.push(adapter);
    const probe = failingInboundRejectedListeners();
    for (const listener of probe.listeners) adapter.onInboundRejected(listener);
    await adapter.start(async () => undefined);
    probe.watch();

    await postLineWebhook(adapter, config.channelSecret, {
      events: [lineGroupTextEvent({ text: "/status" })],
    });
    await waitFor(() => probe.received.length === 1);
    await probe.settle();

    expect(probe.received[0]).toMatchObject({ reason: "unauthorized-conversation" });
    expect(probe.unhandled).toEqual([]);
    for (const error of probe.errors) {
      expect(warn).toHaveBeenCalledWith("line inbound-rejected listener failed", {
        error: error.message,
        kind: "command",
        reason: "unauthorized-conversation",
      });
    }
  });

  it("marks rejected LINE self-mentions as explicit bot mentions", async () => {
    const config = createConfig();
    const adapter = new LineAdapter({
      listenPort: 0,
      api: createApi(),
      callbackHandleStore: createCallbackStore(),
      config,
    });
    adapters.push(adapter);
    const rejections: MessagingRejectedInboundEvent[] = [];
    adapter.onInboundRejected((event) => {
      rejections.push(event);
    });
    await adapter.start(async () => undefined);

    await postLineWebhook(adapter, config.channelSecret, {
      events: [lineGroupTextEvent({
        text: "@PwrAgent status please",
        mentionSelf: true,
      })],
    });
    await waitFor(() => rejections.length === 1);

    expect(rejections[0]).toMatchObject({
      botMention: true,
      kind: "text",
      reason: "unauthorized-conversation",
    });
  });

  it("dispatches LINE /monitor text as a generic command event", async () => {
    const config = createConfig({
      authorizedGroupIds: [
        { id: "C0123456789abcdef0123456789abcdef", displayName: "Team" },
      ],
    });
    const adapter = new LineAdapter({
      listenPort: 0,
      api: createApi(),
      callbackHandleStore: createCallbackStore(),
      config,
    });
    adapters.push(adapter);
    const events: MessagingInboundEvent[] = [];
    await adapter.start(async (event) => {
      events.push(event);
    });

    await postLineWebhook(adapter, config.channelSecret, {
      events: [lineGroupTextEvent({ text: "/monitor refresh" })],
    });
    await waitFor(() => events.length === 1);

    expect(events).toEqual([
      expect.objectContaining({
        kind: "command",
        command: "monitor",
        args: ["refresh"],
        rawText: "/monitor refresh",
      }),
    ]);
  });

  it("allows pairing tokens from shared conversations before group authorization", async () => {
    const config = createConfig();
    const adapter = new LineAdapter({
      listenPort: 0,
      api: createApi(),
      callbackHandleStore: createCallbackStore(),
      config,
    });
    adapters.push(adapter);
    const events: MessagingInboundEvent[] = [];
    await adapter.start(async (event) => {
      events.push(event);
    });

    const token = "123456789ABCDEFGHJKLMNPQRSTUVWXY";
    await postLineWebhook(adapter, config.channelSecret, {
      events: [lineGroupTextEvent({ text: `pair ${token}` })],
    });
    await waitFor(() => events.length === 1);

    expect(events[0]).toMatchObject({
      kind: "text",
      text: `pair ${token}`,
      channel: {
        conversation: {
          id: "C0123456789abcdef0123456789abcdef",
          kind: "channel",
        },
      },
    });
  });

  it("drops group join lifecycle events without a source user id", async () => {
    const config = createConfig({
      authorizedGroupIds: [
        { id: "C0123456789abcdef0123456789abcdef", displayName: "Team" },
      ],
    });
    const logger = { debug: vi.fn() };
    const adapter = new LineAdapter({
      listenPort: 0,
      api: createApi(),
      callbackHandleStore: createCallbackStore(),
      config,
      logger,
      now: () => 1234,
    });
    adapters.push(adapter);
    const events: MessagingInboundEvent[] = [];
    await adapter.start(async (event) => {
      events.push(event);
    });

    await postLineWebhook(adapter, config.channelSecret, {
      events: [{
        type: "join",
        webhookEventId: "event-join",
        source: {
          type: "group",
          groupId: "C0123456789abcdef0123456789abcdef",
        },
      }],
    });
    await waitFor(() => events.length > 0 || logger.debug.mock.calls.length > 0);

    expect(events).toHaveLength(0);
    expect(logger.debug).toHaveBeenCalledWith(
      "line lifecycle event ignored without source user",
      {
        conversationId: "C0123456789abcdef0123456789abcdef",
        eventType: "join",
      },
    );
  });

  it("rejects attachments over request and provider download limits before fetching", async () => {
    const api = createApi();
    const adapter = new LineAdapter({
      api,
      callbackHandleStore: createCallbackStore(),
      config: createConfig(),
    });
    adapters.push(adapter);

    for (const { maxBytes, sizeBytes } of [
      { maxBytes: 10, sizeBytes: 11 },
      // The request allows 300 MiB, so only LINE's advertised 200 MiB cap
      // rejects this case. The previous 200 MiB request duplicated the first
      // branch and did not actually distinguish the provider cap.
      { maxBytes: 300 * 1024 * 1024, sizeBytes: 201 * 1024 * 1024 },
    ]) {
      await expect(adapter.downloadAttachment({
        attachment: {
          id: "123",
          kind: "file",
          name: "large.bin",
          disposition: "available",
          sizeBytes,
        },
        maxBytes,
      })).rejects.toThrow(/download limit/);
    }
    expect(api.downloadMessageContent).not.toHaveBeenCalled();
  });

  it("rejects downloaded attachments over the request limit when LINE omits size", async () => {
    const api = createApi();
    api.downloadMessageContent.mockResolvedValueOnce(new Uint8Array(11));
    const adapter = new LineAdapter({
      api,
      callbackHandleStore: createCallbackStore(),
      config: createConfig(),
    });
    adapters.push(adapter);

    await expect(adapter.downloadAttachment({
      attachment: {
        id: "123",
        kind: "file",
        name: "large.bin",
        disposition: "available",
      },
      maxBytes: 10,
    })).rejects.toThrow(/download limit/);
    expect(api.downloadMessageContent).toHaveBeenCalledWith("123", 10, undefined);
  });

  it("allows attachments under the request download limit", async () => {
    const api = createApi();
    api.downloadMessageContent.mockResolvedValueOnce(new Uint8Array(10));
    const adapter = new LineAdapter({
      api,
      callbackHandleStore: createCallbackStore(),
      config: createConfig(),
    });
    adapters.push(adapter);

    await expect(adapter.downloadAttachment({
      attachment: {
        id: "123",
        kind: "file",
        name: "small.bin",
        disposition: "available",
        sizeBytes: 10,
      },
      maxBytes: 10,
    })).resolves.toMatchObject({
      fileName: "small.bin",
      sizeBytes: 10,
    });
  });
});

function createConfig(overrides: Partial<LineMessagingConfig> = {}): LineMessagingConfig {
  return {
    authorizedActorIds: [
      { id: "U0123456789abcdef0123456789abcdef", displayName: "Operator" },
    ],
    callbackBaseUrl: "http://127.0.0.1:47822/",
    channel: "line",
    channelAccessToken: "token",
    channelSecret: "secret",
    ...overrides,
  };
}

function createApi(): LineApi & {
  downloadMessageContent: ReturnType<typeof vi.fn<LineApi["downloadMessageContent"]>>;
  pushMessage: ReturnType<typeof vi.fn<LineApi["pushMessage"]>>;
  showLoadingAnimation: ReturnType<
    typeof vi.fn<NonNullable<LineApi["showLoadingAnimation"]>>
  >;
} {
  return {
    downloadMessageContent: vi.fn(async () => new Uint8Array([1, 2, 3])),
    getBotInfo: vi.fn(async () => ({
      userId: "Uffffffffffffffffffffffffffffffff",
      displayName: "PwrAgent",
    })),
    pushMessage: vi.fn(async () => ({
      sentMessages: [{ id: "sent-1" }],
    })),
    showLoadingAnimation: vi.fn(async () => undefined),
  };
}

function lineDmAudit() {
  return {
    actor: { platformUserId: "U0123456789abcdef0123456789abcdef" },
    channel: {
      channel: "line" as const,
      conversation: {
        id: "U0123456789abcdef0123456789abcdef",
        kind: "dm" as const,
      },
    },
    occurredAt: 1234,
  };
}

function lineGroupAudit() {
  return {
    actor: { platformUserId: "U0123456789abcdef0123456789abcdef" },
    channel: {
      channel: "line" as const,
      conversation: {
        id: "C0123456789abcdef0123456789abcdef",
        kind: "channel" as const,
      },
    },
    occurredAt: 1234,
  };
}

function lineAdapterConfig(adapter: LineAdapter): LineMessagingConfig {
  return (adapter as unknown as { config: LineMessagingConfig }).config;
}

function createCallbackStore() {
  const records: MessagingCallbackHandleRecord[] = [];
  return {
    records,
    resolveCallbackHandle: vi.fn(async ({ actorId, channel, handle, now }) =>
      records.find((record) =>
        record.handle === handle
        && record.allowedActorIds.includes(actorId)
        && record.channel.channel === channel.channel
        && record.channel.conversation.id === channel.conversation.id
        && (!record.expiresAt || record.expiresAt > (now ?? Date.now())),
      ),
    ),
    upsertCallbackHandle: vi.fn(
      async (record: MessagingCallbackHandleRecord) => {
        records.push(record);
        return record;
      },
    ),
  };
}

function lineGroupTextEvent(params: {
  mentionSelf?: boolean;
  text: string;
}): unknown {
  return {
    type: "message",
    webhookEventId: "event-group-text",
    source: {
      type: "group",
      groupId: "C0123456789abcdef0123456789abcdef",
      userId: "U0123456789abcdef0123456789abcdef",
    },
    message: {
      id: "12345",
      type: "text",
      text: params.text,
      ...(params.mentionSelf
        ? {
            mention: {
              mentionees: [{ isSelf: true, type: "user" }],
            },
          }
        : {}),
    },
  };
}

function extractFirstPostbackData(api: ReturnType<typeof createApi>): string {
  const messages = api.pushMessage.mock.calls[0]?.[0].messages ?? [];
  const flex = messages.find((message) => message.type === "flex");
  const row = flex?.type === "flex" ? flex.contents.footer?.contents[0] : undefined;
  const button = row?.type === "box" ? row.contents[0] : undefined;
  const data = button?.type === "button" ? button.action.data : undefined;
  if (!data) throw new Error("missing LINE postback data");
  return data;
}

async function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 1_000;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error("timed out waiting for LINE webhook event");
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}


describe("line automation DM addressing", () => {
  it("resolves a contact and delivers through the provider", async () => {
    const userId = "U0123456789abcdef0123456789abcdef";
    const api = createApi();
    const send = vi.spyOn(api, "pushMessage");
    const adapter = new LineAdapter({
      api, callbackHandleStore: createCallbackStore(), config: createConfig(),
    });
    const resolved = await adapter.resolveDirectConversation(userId);
    expect(resolved).toMatchObject({ outcome: "resolved", conversation: { id: userId, kind: "dm" } });
    const result = await adapter.deliver({
      id: "automation-dm", kind: "message", role: "assistant", createdAt: 1,
      parts: [{ type: "text", text: "Automation completed" }],
      audit: { actor: { platformUserId: "automation" }, channel: { channel: "line", conversation: resolved.conversation! }, occurredAt: 1 },
    });
    expect(result.outcome).toMatch(/presented/);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ to: userId }));
    expect(await adapter.resolveDirectConversation("invalid recipient !")).toMatchObject({ outcome: "failed" });
    await adapter.stop();
  });
});

it("cancels oversized downloads and preserves metadata at the byte limit", async () => {
  const adapter = new LineAdapter({
    api: createLineApi("token"), callbackHandleStore: createCallbackStore(), config: createConfig(),
  });
  const fetchSpy = vi.spyOn(globalThis, "fetch");
  try {
    await checkAttachmentDownload((request, response) => {
      fetchSpy.mockImplementationOnce(async (_, init) => {
        expect(init?.signal).toBe(request.signal);
        return response;
      });
      return adapter.downloadAttachment(request);
    });
  } finally {
    fetchSpy.mockRestore();
  }
});
