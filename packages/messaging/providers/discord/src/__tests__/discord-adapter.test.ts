import {
  MESSAGING_CALLBACK_HANDLE_TTL_MS,
  type MessagingAuditContext,
  type MessagingCallbackHandleRecord,
  type MessagingCallbackHandleStore,
  type MessagingInboundEvent,
  type MessagingInboundChannelMetadataUpdate,
  type MessagingRejectedInboundEvent,
  type MessagingStatusIntent,
} from "@pwragent/messaging-interface";
import { checkAttachmentDownload, failingInboundRejectedListeners } from "@pwragent/messaging-interface/testing";
import { describe, expect, it, vi } from "vitest";
import { RateLimitError } from "discord.js";
import {
  DISCORD_GLOBAL_RATE_LIMIT_BUCKET_ID,
  DiscordAdapter,
  DiscordJsGatewayConnection,
  stripDiscordBotMention,
  type DiscordApi,
  type DiscordChannelInfo,
  type DiscordGatewayConnection,
  type DiscordGatewayEvent,
  type DiscordGatewayListener,
  type DiscordInteractionCreateDispatch,
  type DiscordMessageCreateDispatch,
} from "../discord-adapter.ts";
import {
  DISCORD_APPLICATION_COMMANDS,
  type DiscordApplicationCommand,
} from "../discord-commands.ts";

const unknownChannelError = new Error("DiscordAPIError[10003]: Unknown Channel");
const TEST_APPLICATION_ID = "1480556454498009351";
const TEST_CHANNEL_ID = "1480556454498009352";
const TEST_GUILD_ID = "1480556454498009353";
const TEST_MESSAGE_ID = "1480556454498009354";
const TEST_SURFACE_MESSAGE_ID = "1480556454498009357";
const TEST_USER_ID = "1480556454498009355";
const TEST_OTHER_USER_ID = "1480556454498009356";
const TEST_AUTHORIZED_GUILD_IDS = [{ id: TEST_GUILD_ID, displayName: "" }];

describe("discord adapter", () => {
  it("cancels gateway discovery before a stopped login can connect", async () => {
    let resolveGateway!: (value: unknown) => void;
    const pendingGateway = new Promise<unknown>((resolve) => {
      resolveGateway = resolve;
    });
    const connect = vi.fn();
    const getGateway = vi.fn(async () => await pendingGateway);
    const rest = { get: getGateway };
    const client = {
      destroy: vi.fn(async () => undefined),
      login: vi.fn(async () => {
        await rest.get();
        connect();
        return "token";
      }),
      on: vi.fn(),
      removeAllListeners: vi.fn(),
      rest,
    };
    const gateway = new DiscordJsGatewayConnection(
      {
        authorizedActorIds: [{ id: TEST_USER_ID, displayName: "" }],
        botToken: "token",
        channel: "discord",
      },
      client as never,
    );

    const startPromise = gateway.start();
    await vi.waitFor(() => {
      expect(getGateway).toHaveBeenCalledTimes(1);
    });
    await gateway.close();
    resolveGateway({ url: "wss://gateway.example.test" });

    await expect(startPromise).rejects.toThrow(
      "Discord gateway startup was cancelled.",
    );
    expect(connect).not.toHaveBeenCalled();
  });

  it("does not open the gateway after a stop during command reconciliation", async () => {
    let resolveCommands!: (value: DiscordApplicationCommand[]) => void;
    const pendingCommands = new Promise<DiscordApplicationCommand[]>((resolve) => {
      resolveCommands = resolve;
    });
    const listApplicationCommands = vi.fn(async () => await pendingCommands);
    const gateway: DiscordGatewayConnection = {
      close: vi.fn(async () => undefined),
      onEvent: vi.fn(() => () => undefined),
      start: vi.fn(async () => undefined),
    };
    const adapter = new DiscordAdapter({
      api: createApi({ listApplicationCommands }),
      config: {
        applicationId: TEST_CHANNEL_ID,
        authorizedActorIds: [{ id: TEST_USER_ID, displayName: "" }],
        botToken: "token",
        channel: "discord",
      },
      gateway,
    });

    const startPromise = adapter.start(async () => undefined);
    await vi.waitFor(() => {
      expect(listApplicationCommands).toHaveBeenCalledTimes(1);
    });
    await adapter.stop();
    resolveCommands([]);
    await startPromise;

    expect(gateway.start).not.toHaveBeenCalled();
    expect(gateway.close).toHaveBeenCalledTimes(1);
  });

  it("does not let stale reconciliation stop a newer lifecycle", async () => {
    let resolveFirstCommands!: (value: DiscordApplicationCommand[]) => void;
    let resolveSecondCommands!: (value: DiscordApplicationCommand[]) => void;
    const firstCommands = new Promise<DiscordApplicationCommand[]>((resolve) => {
      resolveFirstCommands = resolve;
    });
    const secondCommands = new Promise<DiscordApplicationCommand[]>((resolve) => {
      resolveSecondCommands = resolve;
    });
    const listApplicationCommands = vi.fn()
      .mockImplementationOnce(async () => await firstCommands)
      .mockImplementationOnce(async () => await secondCommands);
    let gatewayOpen = false;
    const gateway: DiscordGatewayConnection = {
      close: vi.fn(async () => {
        gatewayOpen = false;
      }),
      onEvent: vi.fn(() => () => undefined),
      start: vi.fn(async () => {
        gatewayOpen = true;
      }),
    };
    const adapter = new DiscordAdapter({
      api: createApi({ listApplicationCommands }),
      config: {
        applicationId: TEST_CHANNEL_ID,
        authorizedActorIds: [{ id: TEST_USER_ID, displayName: "" }],
        botToken: "token",
        channel: "discord",
      },
      gateway,
    });

    const staleStart = adapter.start(async () => undefined);
    await vi.waitFor(() => {
      expect(listApplicationCommands).toHaveBeenCalledTimes(1);
    });
    await adapter.stop();

    const currentStart = adapter.start(async () => undefined);
    await vi.waitFor(() => {
      expect(listApplicationCommands).toHaveBeenCalledTimes(2);
    });
    resolveSecondCommands([]);
    await currentStart;
    resolveFirstCommands([]);
    await staleStart;

    expect(gateway.start).toHaveBeenCalledTimes(1);
    expect(gateway.close).toHaveBeenCalledTimes(1);
    expect(gatewayOpen).toBe(true);
  });

  it("declares backend-owned scheduling as Discord application commands", () => {
    expect(DISCORD_APPLICATION_COMMANDS.map((command) => command.name)).toEqual([
      "resume",
      "agent",
      "new",
      "status",
      "todos",
      "continue",
      "detach",
      "monitor",
      "schedule",
      "scheduled",
      "p",
      "help",
    ]);
  });

  it("advertises leading bot-mention reporting for response-mode controls", () => {
    const adapter = new DiscordAdapter({
      config: {
        applicationId: TEST_CHANNEL_ID,
        authorizedActorIds: [{ id: TEST_USER_ID, displayName: "" }],
        botToken: "token",
        channel: "discord",
      },
    });

    expect(adapter.capabilityProfile.conversationInput).toEqual({
      reportsBotMention: true,
    });
  });

  it("does not advertise bot-mention reporting without a valid application ID", () => {
    for (const applicationId of [undefined, "not-a-snowflake"]) {
      const adapter = new DiscordAdapter({
        config: {
          applicationId,
          authorizedActorIds: [{ id: TEST_USER_ID, displayName: "" }],
          botToken: "token",
          channel: "discord",
        },
      });

      expect(adapter.capabilityProfile.conversationInput).toBeUndefined();
    }
  });

  it("discovers the application ID before commands and mention reporting start", async () => {
    const getCurrentApplicationId = vi.fn(async () => TEST_APPLICATION_ID);
    const listApplicationCommands = vi.fn(async () => []);
    const gateway: DiscordGatewayConnection = {
      close: vi.fn(async () => undefined),
      onEvent: vi.fn(() => () => undefined),
      start: vi.fn(async () => undefined),
    };
    const config = {
      authorizedActorIds: [{ id: TEST_USER_ID, displayName: "" }],
      botToken: "token",
      channel: "discord" as const,
    };
    const adapter = new DiscordAdapter({
      api: createApi({ getCurrentApplicationId, listApplicationCommands }),
      config,
      gateway,
    });

    expect(adapter.capabilityProfile.conversationInput).toBeUndefined();
    await adapter.start(async () => undefined);

    expect(getCurrentApplicationId).toHaveBeenCalledOnce();
    expect(listApplicationCommands).toHaveBeenCalledWith(TEST_APPLICATION_ID);
    expect(adapter.capabilityProfile.conversationInput).toEqual({
      reportsBotMention: true,
    });
    expect(config).not.toHaveProperty("applicationId");
    expect(gateway.start).toHaveBeenCalledOnce();
  });

  it("starts the gateway when application ID discovery fails", async () => {
    const discoveryError = Object.assign(new Error(), { retryAfter: 750 });
    const logger = { debug: vi.fn(), warn: vi.fn() };
    const gateway: DiscordGatewayConnection = {
      close: vi.fn(async () => undefined),
      onEvent: vi.fn(() => () => undefined),
      start: vi.fn(async () => undefined),
    };
    const adapter = new DiscordAdapter({
      api: createApi({
        getCurrentApplicationId: vi.fn().mockRejectedValue(discoveryError),
      }),
      config: {
        authorizedActorIds: [{ id: TEST_USER_ID, displayName: "" }],
        botToken: "token",
        channel: "discord",
      },
      gateway,
      logger,
    });

    await adapter.start(async () => undefined);

    expect(gateway.start).toHaveBeenCalledOnce();
    expect(adapter.capabilityProfile.conversationInput).toBeUndefined();
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining("application ID discovery failed"),
      { error: "Discord API rate limit (retry after 750 ms)." },
    );
  });

  it("starts the gateway when slash command reconciliation fails", async () => {
    const reconciliationError = Object.assign(new Error(), { retryAfter: 750 });
    const logger = { debug: vi.fn(), warn: vi.fn() };
    const gateway: DiscordGatewayConnection = {
      close: vi.fn(async () => undefined),
      onEvent: vi.fn(() => () => undefined),
      start: vi.fn(async () => undefined),
    };
    const adapter = new DiscordAdapter({
      api: createApi({
        getCurrentApplicationId: vi.fn(async () => TEST_APPLICATION_ID),
        listApplicationCommands: vi.fn().mockRejectedValue(reconciliationError),
      }),
      config: {
        authorizedActorIds: [{ id: TEST_USER_ID, displayName: "" }],
        botToken: "token",
        channel: "discord",
      },
      gateway,
      logger,
    });

    await adapter.start(async () => undefined);

    expect(gateway.start).toHaveBeenCalledOnce();
    expect(adapter.capabilityProfile.conversationInput).toEqual({
      reportsBotMention: true,
    });
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining("slash command reconciliation failed"),
      { error: "Discord API rate limit (retry after 750 ms)." },
    );
  });

  it("does not continue startup after application discovery is cancelled", async () => {
    let resolveApplicationId!: (value: string) => void;
    const applicationId = new Promise<string>((resolve) => {
      resolveApplicationId = resolve;
    });
    const getCurrentApplicationId = vi.fn(async () => await applicationId);
    const listApplicationCommands = vi.fn(async () => []);
    const gateway: DiscordGatewayConnection = {
      close: vi.fn(async () => undefined),
      onEvent: vi.fn(() => () => undefined),
      start: vi.fn(async () => undefined),
    };
    const adapter = new DiscordAdapter({
      api: createApi({ getCurrentApplicationId, listApplicationCommands }),
      config: {
        authorizedActorIds: [{ id: TEST_USER_ID, displayName: "" }],
        botToken: "token",
        channel: "discord",
      },
      gateway,
    });

    const startPromise = adapter.start(async () => undefined);
    await vi.waitFor(() => {
      expect(getCurrentApplicationId).toHaveBeenCalledOnce();
    });
    await adapter.stop();
    resolveApplicationId(TEST_APPLICATION_ID);
    await startPromise;

    expect(listApplicationCommands).not.toHaveBeenCalled();
    expect(gateway.start).not.toHaveBeenCalled();
    expect(adapter.capabilityProfile.conversationInput).toBeUndefined();
  });

  it("returns a failed delivery when a stale channel rejects new messages", async () => {
    const logger = { debug: vi.fn(), warn: vi.fn() };
    const adapter = new DiscordAdapter({
      api: createApi({
        createMessage: vi.fn().mockRejectedValue(unknownChannelError),
      }),
      config: {
        authorizedActorIds: [{ id: TEST_USER_ID, displayName: "" }],
        authorizedGuildIds: TEST_AUTHORIZED_GUILD_IDS,
        botToken: "token",
        channel: "discord",
      },
      logger,
      now: () => 1234,
    });

    await expect(
      adapter.deliver({
        audit: discordAudit(),
        createdAt: 1234,
        id: "approval-1",
        kind: "approval",
        title: "Command Approval",
        body: "Approve this action?",
        decisions: [],
      }),
    ).resolves.toMatchObject({
      channel: "discord",
      deliveredAt: 1234,
      errorMessage: "DiscordAPIError[10003]: Unknown Channel",
      outcome: "failed",
    });
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining("discord deliver failed kind=approval"),
    );
  });

  it("returns structured rate-limit feedback when Discord REST rejects a send", async () => {
    const rateLimitError = Object.assign(new Error("Too Many Requests"), {
      retryAfter: 500,
    });
    const adapter = new DiscordAdapter({
      api: createApi({
        createMessage: vi.fn().mockRejectedValue(rateLimitError),
      }),
      config: {
        authorizedActorIds: [{ id: TEST_USER_ID, displayName: "" }],
        botToken: "token",
        channel: "discord",
      },
      now: () => 1234,
    });
    const observed: unknown[] = [];
    adapter.onRateLimit((info) => {
      observed.push(info);
    });

    await expect(
      adapter.deliver({
        audit: discordAudit(),
        createdAt: 1234,
        id: "message-1",
        kind: "message",
        role: "assistant",
        parts: [{ type: "text", text: "Final answer" }],
      }),
    ).resolves.toMatchObject({
      channel: "discord",
      deliveredAt: 1234,
      errorMessage: "Too Many Requests",
      outcome: "failed",
      rateLimit: {
        retryAfterMs: 500,
        retryable: true,
        scope: {
          id: "discord:channel:channel-1",
        },
      },
    });
    expect(observed).toEqual([
      expect.objectContaining({
        retryAfterMs: 500,
        retryable: true,
        scope: expect.objectContaining({
          id: "discord:channel:channel-1",
        }),
      }),
    ]);
  });

  it("cools off every channel only for Discord's global limit", async () => {
    // `@discordjs/rest` rejects with this error when `rejectOnRateLimit`
    // is set, as `DiscordRestApi` does.
    const rateLimitError = (scope: "global" | "shared" | "user") =>
      new RateLimitError({
        global: scope === "global",
        hash: "hash",
        limit: 1,
        majorParameter: "channel-1",
        method: "POST",
        retryAfter: 500,
        route: "/channels/:id/messages",
        scope,
        sublimitTimeout: 0,
        timeToReset: 500,
        url: "https://discord.com/api/v10/channels/channel-1/messages",
      });
    const deliver = async (error: Error) => {
      const adapter = new DiscordAdapter({
        api: createApi({ createMessage: vi.fn().mockRejectedValue(error) }),
        config: {
          authorizedActorIds: [{ id: TEST_USER_ID, displayName: "" }],
          botToken: "token",
          channel: "discord",
        },
        now: () => 1234,
      });
      return await adapter.deliver({
        audit: discordAudit(),
        createdAt: 1234,
        id: "message-1",
        kind: "message",
        role: "assistant",
        parts: [{ type: "text", text: "Final answer" }],
      });
    };

    const global = await deliver(rateLimitError("global"));
    expect(global.rateLimit).toMatchObject({
      appliesTo: "bucket",
      scope: { bucketId: DISCORD_GLOBAL_RATE_LIMIT_BUCKET_ID },
    });
    for (const scope of ["shared", "user"] as const) {
      const routeLimited = await deliver(rateLimitError(scope));
      expect(routeLimited.rateLimit?.retryAfterMs).toBe(500);
      expect(routeLimited.rateLimit?.appliesTo).toBeUndefined();
    }
  });

  it("converts Discord API retry_after seconds without scaling REST retryAfter milliseconds", async () => {
    const restRateLimitError = Object.assign(new Error("REST bucket"), {
      retryAfter: 750,
    });
    const apiRateLimitError = Object.assign(new Error("API body"), {
      retry_after: 2,
    });
    const createMessage = vi.fn()
      .mockRejectedValueOnce(restRateLimitError)
      .mockRejectedValueOnce(apiRateLimitError);
    const adapter = new DiscordAdapter({
      api: createApi({ createMessage }),
      config: {
        authorizedActorIds: [{ id: TEST_USER_ID, displayName: "" }],
        botToken: "token",
        channel: "discord",
      },
      now: () => 1234,
    });

    const intent = {
      audit: discordAudit(),
      createdAt: 1234,
      id: "message-1",
      kind: "message" as const,
      role: "assistant" as const,
      parts: [{ type: "text" as const, text: "Final answer" }],
    };
    await expect(adapter.deliver(intent)).resolves.toMatchObject({
      rateLimit: { retryAfterMs: 750 },
    });
    await expect(adapter.deliver({ ...intent, id: "message-2" })).resolves.toMatchObject({
      rateLimit: { retryAfterMs: 2000 },
    });
  });

  it("marks chunked Discord sends non-retryable after a visible partial send", async () => {
    const rateLimitError = Object.assign(new Error("Too Many Requests"), {
      retryAfter: 500,
    });
    const createMessage = vi.fn()
      .mockResolvedValueOnce({ channel_id: "channel-1", id: "message-1" })
      .mockRejectedValueOnce(rateLimitError);
    const adapter = new DiscordAdapter({
      api: createApi({ createMessage }),
      config: {
        authorizedActorIds: [{ id: TEST_USER_ID, displayName: "" }],
        botToken: "token",
        channel: "discord",
      },
      now: () => 1234,
    });

    await expect(
      adapter.deliver({
        audit: discordAudit(),
        createdAt: 1234,
        id: "message-1",
        kind: "message",
        role: "assistant",
        parts: [{ type: "text", text: `${"a".repeat(2000)}${"b".repeat(2000)}` }],
      }),
    ).resolves.toMatchObject({
      outcome: "failed",
      rateLimit: {
        retryAfterMs: 500,
        retryable: false,
      },
    });
  });

  it("returns a failed delivery when updating a stale message fails", async () => {
    const adapter = new DiscordAdapter({
      api: createApi({
        updateMessage: vi.fn().mockRejectedValue(unknownChannelError),
      }),
      config: {
        authorizedActorIds: [{ id: TEST_USER_ID, displayName: "" }],
        botToken: "token",
        channel: "discord",
      },
      now: () => 1234,
    });

    await expect(
      adapter.deliver({
        audit: discordAudit(),
        createdAt: 1234,
        delivery: { mode: "update", fallback: "fail" },
        id: "status-1",
        kind: "status",
        status: "waiting",
        targetSurface: {
          channel: "discord",
          id: "message-1",
          state: {
            opaque: {
              channelId: "channel-1",
              messageId: "message-1",
            },
          },
        },
        text: "Waiting for approval",
      }),
    ).resolves.toMatchObject({
      channel: "discord",
      deliveredAt: 1234,
      errorMessage: "DiscordAPIError[10003]: Unknown Channel",
      outcome: "failed",
      surface: {
        channel: "discord",
        id: "message-1",
      },
    });
  });

  it("renames Discord threads without allowing plain channel renames", async () => {
    const updateChannelName = vi.fn(async () => {});
    const adapter = new DiscordAdapter({
      api: createApi({ updateChannelName }),
      config: {
        authorizedActorIds: [{ id: TEST_USER_ID, displayName: "" }],
        botToken: "token",
        channel: "discord",
      },
      now: () => 1234,
    });
    const threadChannel = {
      channel: "discord" as const,
      conversation: {
        id: "thread-channel-1",
        kind: "channel" as const,
        parentId: "guild-1",
      },
    };
    const threadRoutingState = {
      opaque: {
        channelType: 11,
        isThread: true,
      },
    };

    expect(adapter.supportsConversationTitle({
      channel: threadChannel,
      routingState: threadRoutingState,
    })).toBe(true);

    await expect(
      adapter.setConversationTitle({
        channel: threadChannel,
        routingState: threadRoutingState,
        title: "Thread one",
      }),
    ).resolves.toMatchObject({
      outcome: "updated",
      title: "Thread one",
    });
    expect(updateChannelName).toHaveBeenCalledWith("thread-channel-1", {
      name: "Thread one",
    });

    expect(adapter.supportsConversationTitle({
      channel: {
        channel: "discord",
        conversation: {
          id: "plain-channel-1",
          kind: "channel",
          parentId: "guild-1",
        },
      },
    })).toBe(false);

    await expect(
      adapter.setConversationTitle({
        channel: {
          channel: "discord",
          conversation: {
            id: "plain-channel-1",
            kind: "channel",
            parentId: "guild-1",
          },
        },
        title: "Thread one",
      }),
    ).resolves.toMatchObject({
      outcome: "unsupported",
    });
    expect(updateChannelName).toHaveBeenCalledTimes(1);
  });

  it("creates a public Discord thread from the inbound source message", async () => {
    const createThreadFromMessage = vi.fn(async () => ({
      id: "1480556454498009358",
      name: "Investigate reply support",
      parent_id: TEST_CHANNEL_ID,
    }));
    const getThreadPermissions = vi.fn(async () => ({
      botId: "1480556454498009351",
      channelId: TEST_CHANNEL_ID,
      checkedAt: 0,
      durationMs: 0,
      guildId: TEST_GUILD_ID,
      permissions: [
        {
          granted: true,
          id: "view_channel" as const,
          label: "View Channel",
        },
        {
          granted: true,
          id: "send_messages" as const,
          label: "Send Messages",
        },
        {
          granted: true,
          id: "create_public_threads" as const,
          label: "Create Public Threads",
        },
        {
          granted: true,
          id: "send_messages_in_threads" as const,
          label: "Send Messages in Threads",
        },
      ],
      status: "ok" as const,
    }));
    const adapter = new DiscordAdapter({
      api: createApi({ createThreadFromMessage, getThreadPermissions }),
      config: {
        authorizedActorIds: [{ id: TEST_USER_ID, displayName: "" }],
        botToken: "token",
        channel: "discord",
      },
      now: () => 1234,
    });
    const parent = {
      channel: "discord" as const,
      conversation: {
        id: TEST_CHANNEL_ID,
        kind: "channel" as const,
        workspaceId: TEST_GUILD_ID,
      },
    };
    const routingState = {
      opaque: {
        channelId: TEST_CHANNEL_ID,
        guildId: TEST_GUILD_ID,
        isThread: false,
      },
    };
    const sourceSurface = {
      channel: "discord" as const,
      id: TEST_MESSAGE_ID,
      state: {
        opaque: {
          channelId: TEST_CHANNEL_ID,
          guildId: TEST_GUILD_ID,
          messageId: TEST_MESSAGE_ID,
        },
      },
    };

    await expect(adapter.getManagedConversationRights({
      channel: parent,
      routingState,
      sourceSurface,
    })).resolves.toMatchObject({
      operations: [{ operation: "create_child", supported: true }],
      outcome: "ok",
    });
    await expect(adapter.createManagedConversation({
      parent,
      routingState,
      sourceSurface,
      title: "Investigate reply support",
    })).resolves.toMatchObject({
      conversation: {
        id: "1480556454498009358",
        kind: "thread",
        parentConversationId: TEST_CHANNEL_ID,
      },
      outcome: "created",
      routingState: {
        opaque: {
          channelId: "1480556454498009358",
          guildId: TEST_GUILD_ID,
          isThread: true,
          parentChannelId: TEST_CHANNEL_ID,
          parentMessageId: TEST_MESSAGE_ID,
        },
      },
    });
    expect(createThreadFromMessage).toHaveBeenCalledWith(
      TEST_CHANNEL_ID,
      TEST_MESSAGE_ID,
      { name: "Investigate reply support" },
    );
  });

  it.each([
    {
      errorMessage: "Discord returned an invalid created thread.",
      name: "malformed thread ID",
      thread: {
        id: "not-a-snowflake",
        parent_id: TEST_CHANNEL_ID,
      },
    },
    {
      errorMessage: "Discord returned a thread for an unexpected parent channel.",
      name: "mismatched parent channel",
      thread: {
        id: "1480556454498009358",
        parent_id: "1480556454498009359",
      },
    },
    {
      errorMessage: "Discord returned an invalid created thread parent.",
      name: "malformed parent channel ID",
      thread: {
        id: "1480556454498009358",
        parent_id: "not-a-snowflake",
      },
    },
  ])("rejects a created Discord thread with a $name", async ({
    errorMessage: expectedError,
    thread,
  }) => {
    const logger = { debug: vi.fn(), warn: vi.fn() };
    const adapter = new DiscordAdapter({
      api: createApi({
        createThreadFromMessage: async () => thread,
      }),
      config: {
        authorizedActorIds: [{ id: TEST_USER_ID, displayName: "" }],
        botToken: "token",
        channel: "discord",
      },
      logger,
      now: () => 1234,
    });

    await expect(adapter.createManagedConversation({
      parent: {
        channel: "discord",
        conversation: {
          id: TEST_CHANNEL_ID,
          kind: "channel",
          workspaceId: TEST_GUILD_ID,
        },
      },
      routingState: {
        opaque: {
          channelId: TEST_CHANNEL_ID,
          guildId: TEST_GUILD_ID,
        },
      },
      sourceSurface: {
        channel: "discord",
        id: TEST_MESSAGE_ID,
        state: {
          opaque: {
            channelId: TEST_CHANNEL_ID,
            guildId: TEST_GUILD_ID,
            messageId: TEST_MESSAGE_ID,
          },
        },
      },
      title: "Investigate reply support",
    })).resolves.toMatchObject({
      errorMessage: expectedError,
      outcome: "failed",
    });
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  it("reports the missing Discord thread permission before creating a thread", async () => {
    const createThreadFromMessage = vi.fn();
    const adapter = new DiscordAdapter({
      api: createApi({
        createThreadFromMessage,
        getThreadPermissions: async ({ channelId, guildId }) => ({
          channelId,
          checkedAt: 0,
          durationMs: 0,
          guildId,
          permissions: [
            {
              granted: true,
              id: "view_channel",
              label: "View Channel",
            },
            {
              granted: true,
              id: "send_messages",
              label: "Send Messages",
            },
            {
              granted: false,
              id: "create_public_threads",
              label: "Create Public Threads",
            },
            {
              granted: true,
              id: "send_messages_in_threads",
              label: "Send Messages in Threads",
            },
          ],
          status: "ok",
        }),
      }),
      config: {
        authorizedActorIds: [{ id: TEST_USER_ID, displayName: "" }],
        botToken: "token",
        channel: "discord",
      },
      now: () => 1234,
    });

    await expect(adapter.createManagedConversation({
      parent: {
        channel: "discord",
        conversation: {
          id: TEST_CHANNEL_ID,
          kind: "channel",
          workspaceId: TEST_GUILD_ID,
        },
      },
      routingState: {
        opaque: {
          channelId: TEST_CHANNEL_ID,
          guildId: TEST_GUILD_ID,
        },
      },
      sourceSurface: {
        channel: "discord",
        id: TEST_MESSAGE_ID,
        state: {
          opaque: {
            channelId: TEST_CHANNEL_ID,
            guildId: TEST_GUILD_ID,
            messageId: TEST_MESSAGE_ID,
          },
        },
      },
      title: "Investigate reply support",
    })).resolves.toMatchObject({
      errorMessage: "Discord bot is missing Create Public Threads in this channel.",
      outcome: "failed",
    });
    expect(createThreadFromMessage).not.toHaveBeenCalled();
  });

  it("sends file message intents as Discord upload files", async () => {
    const createMessage = vi.fn(async (channelId: string) => ({
      channel_id: channelId,
      id: "message-2",
    }));
    const adapter = new DiscordAdapter({
      api: createApi({ createMessage }),
      config: {
        authorizedActorIds: [{ id: TEST_USER_ID, displayName: "" }],
        botToken: "token",
        channel: "discord",
      },
      now: () => 1234,
    });
    const data = new Uint8Array([1, 2, 3]);

    await expect(
      adapter.deliver({
        audit: discordAudit(),
        createdAt: 1234,
        id: "message-file-1",
        kind: "message",
        parts: [
          {
            text: "Generated log",
            type: "text",
          },
          {
            data,
            mimeType: "text/plain",
            name: "streaming-logs.txt",
            sizeBytes: data.byteLength,
            type: "file",
          },
        ],
        role: "assistant",
      }),
    ).resolves.toMatchObject({
      channel: "discord",
      deliveredAt: 1234,
      outcome: "presented",
    });

    expect(createMessage).toHaveBeenCalledWith(
      "channel-1",
      expect.objectContaining({
        content: "Generated log",
        files: [
          {
            data,
            name: "streaming-logs.txt",
          },
        ],
      }),
    );
  });

  it("uploads data URL image message intents instead of embedding them", async () => {
    const createMessage = vi.fn(async (channelId: string) => ({
      channel_id: channelId,
      id: "message-2",
    }));
    const adapter = new DiscordAdapter({
      api: createApi({ createMessage }),
      config: {
        authorizedActorIds: [{ id: TEST_USER_ID, displayName: "" }],
        botToken: "token",
        channel: "discord",
      },
      now: () => 1234,
    });

    await adapter.deliver({
      audit: discordAudit(),
      createdAt: 1234,
      id: "message-image-data-url",
      kind: "message",
      parts: [
        {
          text: "Rendered image",
          type: "text",
        },
        {
          type: "image",
          url: "data:image/png;base64,AQID",
        },
      ],
      role: "assistant",
    });

    expect(createMessage).toHaveBeenCalledWith(
      "channel-1",
      expect.objectContaining({
        content: "Rendered image",
        embeds: undefined,
        files: [
          {
            data: new Uint8Array([1, 2, 3]),
            name: "assistant-image.png",
          },
        ],
      }),
    );
  });

  it("uploads a bytes-backed image without a data URL, keeping its name", async () => {
    const createMessage = vi.fn(async (channelId: string) => ({
      channel_id: channelId,
      id: "message-image-bytes",
    }));
    const adapter = new DiscordAdapter({
      api: createApi({ createMessage }),
      config: {
        authorizedActorIds: [{ id: TEST_USER_ID, displayName: "" }],
        botToken: "token",
        channel: "discord",
      },
      now: () => 1234,
    });

    await adapter.deliver({
      audit: discordAudit(),
      createdAt: 1234,
      delivery: { requireAttachments: true },
      id: "message-image-bytes",
      kind: "message",
      parts: [
        { type: "text", text: "Rendered image" },
        {
          type: "image",
          url: "",
          data: new Uint8Array([1, 2, 3]),
          mimeType: "image/png",
          name: "q4-revenue.png",
        },
      ],
      role: "assistant",
    });

    expect(createMessage).toHaveBeenCalledWith(
      "channel-1",
      expect.objectContaining({
        content: "Rendered image",
        // The empty url must not become a remote embed.
        embeds: undefined,
        files: [
          {
            data: new Uint8Array([1, 2, 3]),
            name: "q4-revenue.png",
          },
        ],
      }),
    );
  });

  it("delivers every final image as an upload or remote embed", async () => {
    const createMessage = vi.fn(async (channelId: string) => ({
      channel_id: channelId,
      id: "message-images",
    }));
    const adapter = new DiscordAdapter({
      api: createApi({ createMessage }),
      config: {
        authorizedActorIds: [{ id: TEST_USER_ID, displayName: "" }],
        botToken: "token",
        channel: "discord",
      },
      now: () => 1234,
    });

    await adapter.deliver({
      audit: discordAudit(),
      createdAt: 1234,
      id: "message-images",
      kind: "message",
      parts: [
        { type: "text", text: "Rendered images" },
        { type: "image", url: "data:image/png;base64,AQID" },
        { type: "image", url: "data:image/jpeg;base64,BAUG" },
        { type: "image", url: "https://example.com/one.png" },
        { type: "image", url: "https://example.com/two.png" },
      ],
      role: "assistant",
    });

    expect(createMessage).toHaveBeenCalledWith(
      "channel-1",
      expect.objectContaining({
        embeds: [
          { image: { url: "https://example.com/one.png" } },
          { image: { url: "https://example.com/two.png" } },
        ],
        files: [
          {
            data: new Uint8Array([1, 2, 3]),
            name: "assistant-image.png",
          },
          {
            data: new Uint8Array([4, 5, 6]),
            name: "assistant-image-2.jpg",
          },
        ],
      }),
    );
  });

  it("resolves persisted component handles after an adapter restart", async () => {
    const store = createCallbackHandleStore();
    let createdRequest: Parameters<DiscordApi["createMessage"]>[1] | undefined;
    const createMessage = vi.fn(async (channelId: string, request) => {
      createdRequest = request;
      return {
        channel_id: channelId,
        id: "message-2",
      };
    });
    const adapter = new DiscordAdapter({
      api: createApi({ createMessage }),
      config: {
        authorizedActorIds: [{ id: TEST_USER_ID, displayName: "" }],
        botToken: "token",
        channel: "discord",
      },
      now: () => 1234,
      store,
    });

    await adapter.deliver({
      audit: {
        action: "intent.deliver",
        actor: {
          displayName: "Harold",
          platformUserId: TEST_USER_ID,
          username: "fixtureuser",
        },
        channel: {
          channel: "discord",
          conversation: {
            id: TEST_CHANNEL_ID,
            kind: "channel",
            parentId: TEST_GUILD_ID,
          },
        },
        bindingId: "binding-1",
        occurredAt: 1234,
      },
      allowedActorIds: [TEST_USER_ID, TEST_OTHER_USER_ID],
      actions: [
        {
          id: "permissions",
          label: "Permissions",
          value: { mode: "review" },
        },
      ],
      createdAt: 1234,
      id: "status-1",
      kind: "status",
      status: "waiting",
      text: "Ready",
    });

    const customId = createdRequest?.components?.[0]?.components[0]?.custom_id;
    expect(customId).toMatch(/^dc:/);
    expect(store.upsertCallbackHandle).toHaveBeenCalledWith(
      expect.objectContaining({
        actionId: "permissions",
        allowedActorIds: [TEST_USER_ID, TEST_OTHER_USER_ID],
        bindingId: "binding-1",
        expiresAt: 1234 + MESSAGING_CALLBACK_HANDLE_TTL_MS,
        handle: customId,
        value: { mode: "review" },
      }),
    );

    const events: MessagingInboundEvent[] = [];
    const gateway = new TestDiscordGateway();
    const createInteractionResponse = vi.fn(async () => {});
    const restartedAdapter = new DiscordAdapter({
      api: createApi({ createInteractionResponse }),
      config: {
        authorizedActorIds: [
          { id: TEST_USER_ID, displayName: "" },
          { id: TEST_OTHER_USER_ID, displayName: "" },
        ],
        authorizedGuildIds: TEST_AUTHORIZED_GUILD_IDS,
        botToken: "token",
        channel: "discord",
      },
      gateway,
      now: () => 1235,
      store,
    });
    await restartedAdapter.start(async (event) => {
      events.push(event);
    });

    await gateway.emit({
      op: 0,
      t: "INTERACTION_CREATE",
      d: {
        channel_id: TEST_CHANNEL_ID,
        data: {
          custom_id: customId,
        },
        guild_id: TEST_GUILD_ID,
        id: TEST_MESSAGE_ID,
        message: {
          id: TEST_SURFACE_MESSAGE_ID,
        },
        token: "token_ABC.123",
        type: 3,
        user: {
          id: TEST_OTHER_USER_ID,
          username: "pwrdrvr",
        },
      },
    });

    expect(createInteractionResponse).toHaveBeenCalledWith(TEST_MESSAGE_ID, "token_ABC.123", {
      type: 6,
    });
    expect(events).toEqual([
      expect.objectContaining({
        actionId: "permissions",
        kind: "callback",
        sourceSurface: {
          channel: "discord",
          id: TEST_SURFACE_MESSAGE_ID,
          state: {
            opaque: {
              channelId: TEST_CHANNEL_ID,
              guildId: TEST_GUILD_ID,
              messageId: TEST_SURFACE_MESSAGE_ID,
            },
          },
        },
        value: { mode: "review" },
      }),
    ]);
    await restartedAdapter.stop();
  });

  it("stores browse session ids for single-select component handles", async () => {
    const store = createCallbackHandleStore();
    let createdRequest: Parameters<DiscordApi["createMessage"]>[1] | undefined;
    const createMessage = vi.fn(async (channelId: string, request) => {
      createdRequest = request;
      return {
        channel_id: channelId,
        id: "message-2",
      };
    });
    const adapter = new DiscordAdapter({
      api: createApi({ createMessage }),
      config: {
        authorizedActorIds: [{ id: TEST_USER_ID, displayName: "" }],
        botToken: "token",
        channel: "discord",
      },
      now: () => 1234,
      store,
    });

    await adapter.deliver({
      audit: discordAudit(),
      browseSessionId: "browse-env-1",
      choices: [
        {
          id: "browse:new:set-environment",
          label: "Dev",
          value: { environmentId: "dev" },
        },
      ],
      createdAt: 1234,
      fallbackText: "Pick an environment.",
      id: "environment-picker",
      kind: "single_select",
      prompt: "Select Environment",
    });

    const customId = createdRequest?.components?.[0]?.components[0]?.custom_id;
    expect(store.upsertCallbackHandle).toHaveBeenCalledWith(
      expect.objectContaining({
        actionId: "browse:new:set-environment",
        browseSessionId: "browse-env-1",
        handle: customId,
        value: { environmentId: "dev" },
      }),
    );
  });

  it("validates live component clicks against persisted callback actor scope", async () => {
    const store = createCallbackHandleStore();
    let createdRequest: Parameters<DiscordApi["createMessage"]>[1] | undefined;
    const createMessage = vi.fn(async (channelId: string, request) => {
      createdRequest = request;
      return {
        channel_id: channelId,
        id: "message-2",
      };
    });
    const gateway = new TestDiscordGateway();
    const createInteractionResponse = vi.fn(async () => {});
    const adapter = new DiscordAdapter({
      api: createApi({ createInteractionResponse, createMessage }),
      config: {
        authorizedActorIds: [
          { id: TEST_USER_ID, displayName: "" },
          { id: TEST_OTHER_USER_ID, displayName: "" },
        ],
        authorizedGuildIds: TEST_AUTHORIZED_GUILD_IDS,
        botToken: "token",
        channel: "discord",
      },
      gateway,
      now: () => 1235,
      store,
    });

    await adapter.deliver({
      audit: {
        action: "intent.deliver",
        actor: {
          platformUserId: TEST_USER_ID,
        },
        channel: {
          channel: "discord",
          conversation: {
            id: TEST_CHANNEL_ID,
            kind: "channel",
            parentId: TEST_GUILD_ID,
          },
        },
        bindingId: "binding-1",
        occurredAt: 1234,
      },
      allowedActorIds: [TEST_USER_ID],
      actions: [
        {
          id: "permissions",
          label: "Permissions",
          value: { mode: "review" },
        },
      ],
      createdAt: 1234,
      id: "status-1",
      kind: "status",
      status: "waiting",
      text: "Ready",
    });

    const customId = createdRequest?.components?.[0]?.components[0]?.custom_id;
    expect(customId).toMatch(/^dc:/);

    const events: MessagingInboundEvent[] = [];
    await adapter.start(async (event) => {
      events.push(event);
    });

    await gateway.emit({
      op: 0,
      t: "INTERACTION_CREATE",
      d: {
        channel_id: TEST_CHANNEL_ID,
        data: {
          custom_id: customId,
        },
        guild_id: TEST_GUILD_ID,
        id: TEST_MESSAGE_ID,
        token: "token_ABC.123",
        type: 3,
        user: {
          id: TEST_OTHER_USER_ID,
          username: "pwrdrvr",
        },
      },
    });

    expect(store.resolveCallbackHandle).toHaveBeenCalledWith({
      actorId: TEST_OTHER_USER_ID,
      channel: expect.objectContaining({
        conversation: expect.objectContaining({ id: TEST_CHANNEL_ID }),
      }),
      handle: customId,
      now: 1235,
    });
    expect(createInteractionResponse).toHaveBeenCalledWith(TEST_MESSAGE_ID, "token_ABC.123", {
      type: 6,
    });
    expect(events).toEqual([
      expect.objectContaining({
        actionId: undefined,
        kind: "callback",
        value: undefined,
      }),
    ]);
    await adapter.stop();
  });

  it("keeps persisted handles for fan-out deliveries in separate conversations", async () => {
    const store = createCallbackHandleStore();
    const firstChannelId = TEST_CHANNEL_ID;
    const secondChannelId = "1480556454498009360";
    const createdRequests = new Map<string, Parameters<DiscordApi["createMessage"]>[1]>();
    const createMessage = vi.fn(async (channelId: string, request) => {
      createdRequests.set(channelId, request);
      return {
        channel_id: channelId,
        id: `message-${channelId}`,
      };
    });
    const adapter = new DiscordAdapter({
      api: createApi({ createMessage }),
      config: {
        authorizedActorIds: [{ id: TEST_USER_ID, displayName: "" }],
        authorizedGuildIds: TEST_AUTHORIZED_GUILD_IDS,
        botToken: "token",
        channel: "discord",
      },
      now: () => 1234,
      store,
    });
    const baseIntent: Omit<MessagingStatusIntent, "audit" | "bindingId"> = {
      allowedActorIds: [TEST_USER_ID],
      actions: [
        {
          id: "cancel",
          label: "Cancel",
          value: { queue: "permissions" },
        },
      ],
      createdAt: 1234,
      id: "queued-permissions-1",
      kind: "status",
      status: "waiting",
      text: "Permissions change queued",
    };

    await adapter.deliver({
      ...baseIntent,
      audit: {
        action: "intent.deliver",
        actor: { platformUserId: TEST_USER_ID },
        bindingId: "binding-1",
        channel: {
          channel: "discord",
          conversation: {
            id: firstChannelId,
            kind: "channel",
            parentId: TEST_GUILD_ID,
          },
        },
        occurredAt: 1234,
      },
    });
    await adapter.deliver({
      ...baseIntent,
      audit: {
        action: "intent.deliver",
        actor: { platformUserId: TEST_USER_ID },
        bindingId: "binding-2",
        channel: {
          channel: "discord",
          conversation: {
            id: secondChannelId,
            kind: "channel",
            parentId: TEST_GUILD_ID,
          },
        },
        occurredAt: 1234,
      },
    });

    const firstCustomId =
      createdRequests.get(firstChannelId)?.components?.[0]?.components[0]?.custom_id;
    const secondCustomId =
      createdRequests.get(secondChannelId)?.components?.[0]?.components[0]?.custom_id;
    expect(firstCustomId).toMatch(/^dc:/);
    expect(secondCustomId).toBe(firstCustomId);
    expect(store.upsertCallbackHandle).toHaveBeenCalledTimes(2);
    expect(store.upsertCallbackHandle).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        bindingId: "binding-1",
      }),
    );
    expect(store.upsertCallbackHandle).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        bindingId: "binding-2",
      }),
    );

    const events: MessagingInboundEvent[] = [];
    const gateway = new TestDiscordGateway();
    const restartedAdapter = new DiscordAdapter({
      api: createApi(),
      config: {
        authorizedActorIds: [{ id: TEST_USER_ID, displayName: "" }],
        authorizedGuildIds: TEST_AUTHORIZED_GUILD_IDS,
        botToken: "token",
        channel: "discord",
      },
      gateway,
      now: () => 1235,
      store,
    });
    await restartedAdapter.start(async (event) => {
      events.push(event);
    });

    await gateway.emit({
      op: 0,
      t: "INTERACTION_CREATE",
      d: {
        channel_id: firstChannelId,
        data: {
          custom_id: firstCustomId,
        },
        guild_id: TEST_GUILD_ID,
        id: TEST_MESSAGE_ID,
        token: "token_ABC.123",
        type: 3,
        user: {
          id: TEST_USER_ID,
          username: "fixtureuser",
        },
      },
    });

    expect(events).toEqual([
      expect.objectContaining({
        actionId: "cancel",
        channel: expect.objectContaining({
          conversation: expect.objectContaining({ id: firstChannelId }),
        }),
        kind: "callback",
        value: { queue: "permissions" },
      }),
    ]);
    await restartedAdapter.stop();
  });

  it.each([
    {
      data: { name: "resume" },
      expectedKind: "command",
      label: "slash commands",
      responseType: 5,
      type: 2,
    },
    {
      data: { custom_id: "dc:abcdefghijklmnopqrstuvwx" },
      expectedKind: "callback",
      label: "component interactions",
      responseType: 6,
      type: 3,
    },
  ])("dispatches $label before breadcrumb REST enrichment", async ({
    data,
    expectedKind,
    responseType,
    type,
  }) => {
    const parentChannelId = "1480556454498009357";
    const events: MessagingInboundEvent[] = [];
    const metadataUpdates: MessagingInboundChannelMetadataUpdate[] = [];
    const gateway = new TestDiscordGateway();
    const createInteractionResponse = vi.fn(async () => {});
    let resolveThreadChannel!: (value: DiscordChannelInfo) => void;
    const pendingThreadChannel = new Promise<DiscordChannelInfo>((resolve) => {
      resolveThreadChannel = resolve;
    });
    const getChannel = vi.fn(async (id: string) => id === TEST_CHANNEL_ID
      ? await pendingThreadChannel
      : { id, name: "project-parent" });
    const adapter = new DiscordAdapter({
      api: createApi({ createInteractionResponse, getChannel }),
      config: {
        authorizedActorIds: [{ id: TEST_USER_ID, displayName: "" }],
        authorizedGuildIds: TEST_AUTHORIZED_GUILD_IDS,
        botToken: "token",
        channel: "discord",
      },
      gateway,
      now: () => 1234,
    });
    await adapter.start(async (event) => {
      events.push(event);
    });
    adapter.onInboundChannelMetadata((update) => {
      metadataUpdates.push(update);
    });

    const emitted = gateway.emit({
      op: 0,
      t: "INTERACTION_CREATE",
      d: {
        channel_id: TEST_CHANNEL_ID,
        channel_type: 11,
        data,
        guild_id: TEST_GUILD_ID,
        id: TEST_MESSAGE_ID,
        is_thread: true,
        parent_id: parentChannelId,
        token: "token_ABC.123",
        type,
        user: {
          id: TEST_USER_ID,
          username: "fixtureuser",
        },
      } as DiscordInteractionCreateDispatch & { parent_id: string },
    });

    await vi.waitFor(() => {
      expect(getChannel).toHaveBeenCalledWith(TEST_CHANNEL_ID);
    });
    const visibleBeforeEnrichment = events.length;
    resolveThreadChannel({
      id: TEST_CHANNEL_ID,
      name: "project-thread",
      parentId: parentChannelId,
    });
    await emitted;

    expect(createInteractionResponse).toHaveBeenCalledWith(
      TEST_MESSAGE_ID,
      "token_ABC.123",
      { type: responseType },
    );
    expect(visibleBeforeEnrichment).toBe(1);
    expect(events[0]).toMatchObject({
      channel: {
        conversation: {
          id: TEST_CHANNEL_ID,
          kind: "thread",
          parentConversationId: parentChannelId,
          parentConversationParentId: TEST_GUILD_ID,
        },
      },
      kind: expectedKind,
      receivedAt: 1234,
    });
    await vi.waitFor(() => {
      expect(metadataUpdates).toHaveLength(1);
    });
    await adapter.stop();
  });

  describe("stripDiscordBotMention", () => {
    const BOT_ID = "1480556454498009352";

    it("strips a leading <@id> mention and returns the verb remainder", () => {
      expect(stripDiscordBotMention(`<@${BOT_ID}> help`, BOT_ID)).toBe("help");
    });

    it("accepts the legacy <@!id> nickname-alias form", () => {
      expect(stripDiscordBotMention(`<@!${BOT_ID}> resume`, BOT_ID)).toBe("resume");
    });

    it("preserves args after the verb", () => {
      expect(stripDiscordBotMention(`<@${BOT_ID}> resume thread-42`, BOT_ID)).toBe(
        "resume thread-42",
      );
    });

    it("tolerates leading whitespace before the mention", () => {
      expect(stripDiscordBotMention(`   <@${BOT_ID}> help`, BOT_ID)).toBe("help");
    });

    it("returns an empty string when the mention is the entire message", () => {
      expect(stripDiscordBotMention(`<@${BOT_ID}>`, BOT_ID)).toBe("");
      expect(stripDiscordBotMention(`<@${BOT_ID}>   `, BOT_ID)).toBe("");
    });

    it("returns undefined when the message doesn't start with the mention", () => {
      expect(stripDiscordBotMention(`hi <@${BOT_ID}> help`, BOT_ID)).toBeUndefined();
      expect(stripDiscordBotMention("just text", BOT_ID)).toBeUndefined();
    });

    it("returns undefined when a different user is mentioned", () => {
      expect(stripDiscordBotMention("<@9999999> help", BOT_ID)).toBeUndefined();
    });

    it("returns undefined when botUserId is unset", () => {
      expect(stripDiscordBotMention(`<@${BOT_ID}> help`, undefined)).toBeUndefined();
    });
  });

  describe("text mention dispatch", () => {
    it("dispatches before breadcrumb REST enrichment and preserves receipt provenance", async () => {
      const providerSentAt = Date.parse("2026-08-31T17:13:26.477Z");
      const events: MessagingInboundEvent[] = [];
      const gateway = new TestDiscordGateway();
      let clock = providerSentAt + 25;
      let resolveChannel!: (value: DiscordChannelInfo) => void;
      const pendingChannel = new Promise<DiscordChannelInfo>((resolve) => {
        resolveChannel = resolve;
      });
      const getChannel = vi.fn(async () => {
        clock = providerSentAt + 14_600;
        return await pendingChannel;
      });
      const adapter = new DiscordAdapter({
        api: createApi({ getChannel }),
        config: {
          authorizedActorIds: [{ id: TEST_USER_ID, displayName: "" }],
          authorizedGuildIds: TEST_AUTHORIZED_GUILD_IDS,
          botToken: "token",
          channel: "discord",
        },
        gateway,
        now: () => clock,
      });

      await adapter.start(async (event) => {
        events.push(event);
      });
      const dispatch = {
        ...messageDispatch({
          authorBot: false,
          content: "investigate ingress latency",
          id: "latency-regression",
        }),
        timestamp: "2026-08-31T17:13:26.477Z",
      } as DiscordMessageCreateDispatch;
      const emitted = gateway.emit({
        op: 0,
        t: "MESSAGE_CREATE",
        d: dispatch,
      });

      await vi.waitFor(() => {
        expect(getChannel).toHaveBeenCalledTimes(1);
      });
      const visibleBeforeEnrichment = events.length;
      resolveChannel({ id: TEST_CHANNEL_ID, name: "latency-lab" });
      await emitted;

      expect(visibleBeforeEnrichment).toBe(1);
      expect(events[0]).toMatchObject({
        providerSentAt,
        receivedAt: providerSentAt + 25,
      });
      await adapter.stop();
    });

    it("dispatches pairing tokens from unauthorized actors before allowlist checks", async () => {
      const events: MessagingInboundEvent[] = [];
      const rejectedEvents: MessagingRejectedInboundEvent[] = [];
      const gateway = new TestDiscordGateway();
      const logger = { debug: vi.fn(), warn: vi.fn() };
      const adapter = new DiscordAdapter({
        api: createApi(),
        config: {
          authorizedActorIds: [{ id: "1480556454498009999", displayName: "" }],
          authorizedGuildIds: [{ id: "1480556454498010000", displayName: "" }],
          botToken: "token",
          channel: "discord",
        },
        gateway,
        logger,
        now: () => 1234,
      });

      await adapter.start(async (event) => {
        events.push(event);
      });
      adapter.onInboundRejected((event) => {
        rejectedEvents.push(event);
      });
      const inboundMessage = messageDispatch({
        authorBot: false,
        content: "pair 123456789ABCDEFGHJKLMNPQRSTUVWXY",
        id: "pairing-msg",
      });
      await gateway.emit({
        op: 0,
        t: "MESSAGE_CREATE",
        d: inboundMessage,
      });

      expect(events).toEqual([
        expect.objectContaining({
          actor: expect.objectContaining({ platformUserId: TEST_USER_ID }),
          channel: expect.objectContaining({
            conversation: expect.objectContaining({
              id: TEST_CHANNEL_ID,
              parentId: TEST_GUILD_ID,
            }),
          }),
          kind: "text",
          routingState: expect.objectContaining({
            opaque: expect.objectContaining({
              channelId: TEST_CHANNEL_ID,
              guildId: TEST_GUILD_ID,
            }),
          }),
          sourceSurface: {
            channel: "discord",
            id: inboundMessage.id,
            state: {
              opaque: {
                channelId: TEST_CHANNEL_ID,
                guildId: TEST_GUILD_ID,
                messageId: inboundMessage.id,
              },
            },
          },
          text: "pair 123456789ABCDEFGHJKLMNPQRSTUVWXY",
        }),
      ]);
      expect(events[0]?.routingState?.opaque).not.toHaveProperty("messageId");
      expect(rejectedEvents).toEqual([]);
      expect(logger.warn).not.toHaveBeenCalledWith(
        "discord inbound ignored unauthorized server",
        expect.anything(),
      );
      await adapter.stop();
    });

    it("dispatches mention pairing commands from unauthorized actors before allowlist checks", async () => {
      const BOT_ID = "1480556454498009352";
      const events: MessagingInboundEvent[] = [];
      const rejectedEvents: MessagingRejectedInboundEvent[] = [];
      const gateway = new TestDiscordGateway();
      const logger = { debug: vi.fn(), warn: vi.fn() };
      const adapter = new DiscordAdapter({
        api: createApi(),
        config: {
          applicationId: BOT_ID,
          authorizedActorIds: [{ id: "1480556454498009999", displayName: "" }],
          authorizedGuildIds: [{ id: "1480556454498010000", displayName: "" }],
          botToken: "token",
          channel: "discord",
        },
        gateway,
        logger,
        now: () => 1234,
      });

      await adapter.start(async (event) => {
        events.push(event);
      });
      adapter.onInboundRejected((event) => {
        rejectedEvents.push(event);
      });
      await gateway.emit({
        op: 0,
        t: "MESSAGE_CREATE",
        d: messageDispatch({
          authorBot: false,
          content: `<@${BOT_ID}> pair 123456789ABCDEFGHJKLMNPQRSTUVWXY`,
          id: "pairing-mention-msg",
        }),
      });

      expect(events).toEqual([
        expect.objectContaining({
          actor: expect.objectContaining({ platformUserId: TEST_USER_ID }),
          botMention: true,
          channel: expect.objectContaining({
            conversation: expect.objectContaining({
              id: TEST_CHANNEL_ID,
              parentId: TEST_GUILD_ID,
            }),
          }),
          kind: "text",
          text: "pair 123456789ABCDEFGHJKLMNPQRSTUVWXY",
        }),
      ]);
      expect(rejectedEvents).toEqual([]);
      expect(logger.warn).not.toHaveBeenCalledWith(
        "discord inbound ignored unauthorized server",
        expect.anything(),
      );
      await adapter.stop();
    });

    it("admits every channel and native thread inside an authorized server", async () => {
      // Authorization is server-wide: there is no channel allowlist, so one
      // authorized server ID has to cover each of its channels and native
      // threads, while a second server stays denied.
      const otherGuildId = "1480556454498009888";
      const secondChannelId = "1480556454498009777";
      const nativeThreadId = "1480556454498009666";
      const events: MessagingInboundEvent[] = [];
      const gateway = new TestDiscordGateway();
      const adapter = new DiscordAdapter({
        api: createApi(),
        config: {
          authorizedActorIds: [{ id: TEST_USER_ID, displayName: "" }],
          authorizedGuildIds: [{ id: TEST_GUILD_ID, displayName: "Test server" }],
          botToken: "token",
          channel: "discord",
        },
        gateway,
        now: () => 1234,
      });

      await adapter.start(async (event) => {
        events.push(event);
      });

      for (const dispatch of [
        { channelId: TEST_CHANNEL_ID, id: "authorized-channel", isThread: false },
        { channelId: secondChannelId, id: "authorized-second", isThread: false },
        { channelId: nativeThreadId, id: "authorized-thread", isThread: true },
      ]) {
        await gateway.emit({
          op: 0,
          t: "MESSAGE_CREATE",
          d: {
            ...messageDispatch({
              authorBot: false,
              content: "/status",
              id: dispatch.id,
            }),
            channel_id: dispatch.channelId,
            channel_type: dispatch.isThread ? 11 : 0,
            is_thread: dispatch.isThread,
          },
        });
      }

      await gateway.emit({
        op: 0,
        t: "MESSAGE_CREATE",
        d: {
          ...messageDispatch({
            authorBot: false,
            content: "/status",
            id: "other-server",
          }),
          guild_id: otherGuildId,
        },
      });

      expect(events.map((event) => event.channel.conversation.id)).toEqual([
        TEST_CHANNEL_ID,
        secondChannelId,
        nativeThreadId,
      ]);
      await adapter.stop();
    });

    it("admits an unmentioned message from a mention_only server row", async () => {
      // Response behavior and access are separate decisions, and "mention_only"
      // is the setting most likely to be mistaken for an admission gate. The
      // adapter must still hand the message up; whether PwrAgent replies is
      // decided later by resolveMessagingResponseModeForChannel. One adapter is
      // enough — the adapter reads only `id`, so this guards a future change
      // that starts reading `responseMode` here, not today's behavior.
      const events: MessagingInboundEvent[] = [];
      const gateway = new TestDiscordGateway();
      const adapter = new DiscordAdapter({
        api: createApi(),
        config: {
          authorizedActorIds: [{ id: TEST_USER_ID, displayName: "" }],
          authorizedGuildIds: [
            {
              id: TEST_GUILD_ID,
              displayName: "Test server",
              responseMode: "mention_only",
            },
          ],
          botToken: "token",
          channel: "discord",
        },
        gateway,
        now: () => 1234,
      });
      await adapter.start(async (event) => {
        events.push(event);
      });
      await gateway.emit({
        op: 0,
        t: "MESSAGE_CREATE",
        d: messageDispatch({
          authorBot: false,
          content: "no mention here",
          id: "mention-only-server-row",
        }),
      });

      expect(events).toHaveLength(1);
      await adapter.stop();
    });

    it("drops messages from unauthorized guilds before listener dispatch", async () => {
      const events: MessagingInboundEvent[] = [];
      const rejectedEvents: MessagingRejectedInboundEvent[] = [];
      const gateway = new TestDiscordGateway();
      const logger = { debug: vi.fn(), warn: vi.fn() };
      const adapter = new DiscordAdapter({
        api: createApi(),
        config: {
          authorizedActorIds: [{ id: TEST_USER_ID, displayName: "" }],
          authorizedGuildIds: [{ id: "1480556454498009999", displayName: "" }],
          botToken: "token",
          channel: "discord",
        },
        gateway,
        logger,
        now: () => 1234,
      });

      await adapter.start(async (event) => {
        events.push(event);
      });
      adapter.onInboundRejected((event) => {
        rejectedEvents.push(event);
      });
      await gateway.emit({
        op: 0,
        t: "MESSAGE_CREATE",
        d: messageDispatch({
          authorBot: false,
          content: "/status",
          id: "unauthorized-guild-msg",
        }),
      });

      expect(events).toHaveLength(0);
      expect(rejectedEvents).toEqual([
        expect.objectContaining({
          actor: expect.objectContaining({ platformUserId: TEST_USER_ID }),
          channel: expect.objectContaining({
            conversation: expect.objectContaining({
              id: TEST_CHANNEL_ID,
              parentId: TEST_GUILD_ID,
            }),
          }),
          kind: "command",
          reason: "unauthorized-conversation",
        }),
      ]);
      expect(logger.warn).toHaveBeenCalledWith(
        "discord inbound ignored unauthorized server",
        expect.objectContaining({ guildId: TEST_GUILD_ID }),
      );
      await adapter.stop();
    });

    it("drops guild messages when the authorized guild list is empty", async () => {
      const events: MessagingInboundEvent[] = [];
      const rejectedEvents: MessagingRejectedInboundEvent[] = [];
      const gateway = new TestDiscordGateway();
      const logger = { debug: vi.fn(), warn: vi.fn() };
      const adapter = new DiscordAdapter({
        api: createApi(),
        config: {
          authorizedActorIds: [{ id: TEST_USER_ID, displayName: "" }],
          botToken: "token",
          channel: "discord",
        },
        gateway,
        logger,
        now: () => 1234,
      });

      await adapter.start(async (event) => {
        events.push(event);
      });
      adapter.onInboundRejected((event) => {
        rejectedEvents.push(event);
      });
      await gateway.emit({
        op: 0,
        t: "MESSAGE_CREATE",
        d: messageDispatch({
          authorBot: false,
          content: "/status",
          id: "empty-guild-list-msg",
        }),
      });

      expect(events).toEqual([]);
      expect(rejectedEvents).toEqual([
        expect.objectContaining({
          kind: "command",
          reason: "unauthorized-conversation",
        }),
      ]);
      expect(logger.warn).toHaveBeenCalledWith(
        "discord inbound ignored unauthorized server",
        expect.objectContaining({ guildId: TEST_GUILD_ID }),
      );
      await adapter.stop();
    });

    it("drops non-guild group DM messages", async () => {
      const events: MessagingInboundEvent[] = [];
      const rejectedEvents: MessagingRejectedInboundEvent[] = [];
      const gateway = new TestDiscordGateway();
      const logger = { debug: vi.fn(), warn: vi.fn() };
      const adapter = new DiscordAdapter({
        api: createApi(),
        config: {
          authorizedActorIds: [{ id: TEST_USER_ID, displayName: "" }],
          botToken: "token",
          channel: "discord",
        },
        gateway,
        logger,
        now: () => 1234,
      });

      await adapter.start(async (event) => {
        events.push(event);
      });
      adapter.onInboundRejected((event) => {
        rejectedEvents.push(event);
      });
      const groupDmMessage = {
        ...messageDispatch({
          authorBot: false,
          content: "/status",
          id: "group-dm-msg",
        }),
        channel_type: 3,
      };
      Reflect.deleteProperty(groupDmMessage, "guild_id");
      await gateway.emit({
        op: 0,
        t: "MESSAGE_CREATE",
        d: groupDmMessage,
      });

      expect(events).toEqual([]);
      expect(rejectedEvents).toEqual([
        expect.objectContaining({
          channel: expect.objectContaining({
            conversation: expect.objectContaining({ kind: "channel" }),
          }),
          kind: "command",
          reason: "unauthorized-conversation",
        }),
      ]);
      expect(logger.warn).toHaveBeenCalledWith(
        "discord inbound ignored unauthorized non-server conversation",
        expect.objectContaining({ channelType: 3 }),
      );
      await adapter.stop();
    });

    it("drops malformed component IDs before acknowledging the interaction", async () => {
      const events: MessagingInboundEvent[] = [];
      const createInteractionResponse = vi.fn(async () => {});
      const gateway = new TestDiscordGateway();
      const logger = { debug: vi.fn(), warn: vi.fn() };
      const adapter = new DiscordAdapter({
        api: createApi({ createInteractionResponse }),
        config: {
          applicationId: TEST_CHANNEL_ID,
          authorizedActorIds: [{ id: TEST_USER_ID, displayName: "" }],
          botToken: "token",
          channel: "discord",
        },
        gateway,
        logger,
        now: () => 1234,
      });

      await adapter.start(async (event) => {
        events.push(event);
      });
      await gateway.emit({
        op: 0,
        t: "INTERACTION_CREATE",
        d: {
          channel_id: TEST_CHANNEL_ID,
          data: {
            custom_id: "bad\r\ncustom-id",
          },
          guild_id: TEST_GUILD_ID,
          id: TEST_MESSAGE_ID,
          token: "token_ABC.123",
          type: 3,
          user: {
            id: TEST_USER_ID,
            username: "fixtureuser",
          },
        },
      });

      expect(createInteractionResponse).not.toHaveBeenCalled();
      expect(events).toHaveLength(0);
      expect(logger.warn).toHaveBeenCalledWith(
        "messaging inbound identifier rejected",
        expect.objectContaining({
          platform: "discord",
          identifier_field: "custom_id",
        }),
      );
      await adapter.stop();
    });

    it("acknowledges valid component interactions from unauthorized guilds before dropping them", async () => {
      const events: MessagingInboundEvent[] = [];
      const rejectedEvents: MessagingRejectedInboundEvent[] = [];
      const createInteractionResponse = vi.fn(async () => {});
      const gateway = new TestDiscordGateway();
      const logger = { debug: vi.fn(), warn: vi.fn() };
      const adapter = new DiscordAdapter({
        api: createApi({ createInteractionResponse }),
        config: {
          applicationId: TEST_CHANNEL_ID,
          authorizedActorIds: [{ id: TEST_USER_ID, displayName: "" }],
          authorizedGuildIds: [{ id: "1480556454498009999", displayName: "" }],
          botToken: "token",
          channel: "discord",
        },
        gateway,
        logger,
        now: () => 1234,
      });

      await adapter.start(async (event) => {
        events.push(event);
      });
      adapter.onInboundRejected((event) => {
        rejectedEvents.push(event);
      });
      await gateway.emit({
        op: 0,
        t: "INTERACTION_CREATE",
        d: {
          channel_id: TEST_CHANNEL_ID,
          data: {
            custom_id: "dc:abcdefghijklmnopqrstuvwx",
          },
          guild_id: TEST_GUILD_ID,
          id: TEST_MESSAGE_ID,
          token: "token_ABC.123",
          type: 3,
          user: {
            id: TEST_USER_ID,
            username: "fixtureuser",
          },
        },
      });

      expect(createInteractionResponse).toHaveBeenCalledWith(TEST_MESSAGE_ID, "token_ABC.123", {
        type: 6,
      });
      expect(events).toHaveLength(0);
      expect(rejectedEvents).toEqual([
        expect.objectContaining({
          actor: expect.objectContaining({ platformUserId: TEST_USER_ID }),
          channel: expect.objectContaining({
            conversation: expect.objectContaining({
              id: TEST_CHANNEL_ID,
              parentId: TEST_GUILD_ID,
            }),
          }),
          kind: "callback",
          reason: "unauthorized-conversation",
        }),
      ]);
      expect(logger.warn).toHaveBeenCalledWith(
        "discord inbound ignored unauthorized server",
        expect.objectContaining({ guildId: TEST_GUILD_ID, surface: "interaction" }),
      );
      await adapter.stop();
    });

    it("defers valid slash commands from unauthorized actors before dropping them", async () => {
      const events: MessagingInboundEvent[] = [];
      const createInteractionResponse = vi.fn(async () => {});
      const gateway = new TestDiscordGateway();
      const logger = { debug: vi.fn(), warn: vi.fn() };
      const adapter = new DiscordAdapter({
        api: createApi({ createInteractionResponse }),
        config: {
          applicationId: TEST_CHANNEL_ID,
          authorizedActorIds: [{ id: "1480556454498009999", displayName: "" }],
          authorizedGuildIds: TEST_AUTHORIZED_GUILD_IDS,
          botToken: "token",
          channel: "discord",
        },
        gateway,
        logger,
        now: () => 1234,
      });

      await adapter.start(async (event) => {
        events.push(event);
      });
      await gateway.emit({
        op: 0,
        t: "INTERACTION_CREATE",
        d: {
          channel_id: TEST_CHANNEL_ID,
          data: {
            name: "resume",
          },
          guild_id: TEST_GUILD_ID,
          id: TEST_MESSAGE_ID,
          token: "token_ABC.123",
          type: 2,
          user: {
            id: TEST_USER_ID,
            username: "fixtureuser",
          },
        },
      });

      expect(createInteractionResponse).toHaveBeenCalledWith(TEST_MESSAGE_ID, "token_ABC.123", {
        type: 5,
      });
      expect(events).toHaveLength(0);
      expect(logger.warn).toHaveBeenCalledWith(
        "discord interaction ignored unauthorized actor",
        expect.objectContaining({
          actorId: TEST_USER_ID,
          interactionKind: "command",
        }),
      );
      await adapter.stop();
    });

    it("normalizes `<@bot> resume` as addressed text for core command matching", async () => {
      const BOT_ID = "1480556454498009352";
      const events: MessagingInboundEvent[] = [];
      const gateway = new TestDiscordGateway();
      const adapter = new DiscordAdapter({
        api: createApi(),
        config: {
          applicationId: BOT_ID,
          authorizedActorIds: [{ id: TEST_USER_ID, displayName: "" }],
          authorizedGuildIds: TEST_AUTHORIZED_GUILD_IDS,
          botToken: "token",
          channel: "discord",
        },
        gateway,
        now: () => 1234,
      });

      await adapter.start(async (event) => {
        events.push(event);
      });

      await gateway.emit({
        op: 0,
        t: "MESSAGE_CREATE",
        d: messageDispatch({
          authorBot: false,
          content: `<@${BOT_ID}> resume`,
          id: "msg-1",
        }),
      });

      expect(events).toHaveLength(1);
      const dispatched = events[0];
      expect(dispatched).toMatchObject({
        botMention: true,
        kind: "text",
        text: "resume",
      });
      await adapter.stop();
    });

    it("keeps the guild name above a categorized Discord channel", async () => {
      const BOT_ID = "1480556454498009352";
      const categoryId = "1480556454498009357";
      const events: MessagingInboundEvent[] = [];
      const metadataUpdates: MessagingInboundChannelMetadataUpdate[] = [];
      const gateway = new TestDiscordGateway();
      const adapter = new DiscordAdapter({
        api: createApi({
          getChannel: async (id) => id === TEST_CHANNEL_ID
            ? {
                id,
                name: "general",
                parentId: categoryId,
              }
            : {
                id,
                name: "Text Channels",
              },
          getGuild: async (id) => ({
            id,
            name: "PwrDrvr",
          }),
        }),
        config: {
          applicationId: BOT_ID,
          authorizedActorIds: [{ id: TEST_USER_ID, displayName: "" }],
          authorizedGuildIds: TEST_AUTHORIZED_GUILD_IDS,
          botToken: "token",
          channel: "discord",
        },
        gateway,
        now: () => 1234,
      });
      await adapter.start(async (event) => {
        events.push(event);
      });
      adapter.onInboundChannelMetadata((update) => {
        metadataUpdates.push(update);
      });

      await gateway.emit({
        op: 0,
        t: "MESSAGE_CREATE",
        d: {
          ...messageDispatch({
            authorBot: false,
            content: `<@${BOT_ID}> investigate this`,
            id: "categorized-channel-message",
          }),
          channel_type: 0,
          is_thread: false,
        },
      });

      expect(events[0]).toMatchObject({
        channel: {
          channel: "discord",
          conversation: {
            id: TEST_CHANNEL_ID,
            kind: "channel",
            workspaceId: TEST_GUILD_ID,
          },
        },
      });
      await vi.waitFor(() => {
        expect(metadataUpdates).toHaveLength(1);
      });
      expect(metadataUpdates[0]).toMatchObject({
        channel: {
          channel: "discord",
          conversation: {
            ancestorTitle: "PwrDrvr",
            id: TEST_CHANNEL_ID,
            kind: "channel",
            parentTitle: "Text Channels",
            title: "general",
            workspaceId: TEST_GUILD_ID,
          },
        },
      });
      await adapter.stop();
    });

    it("normalizes addressed Discord threads as bindable child conversations", async () => {
      const BOT_ID = "1480556454498009352";
      const parentChannelId = "1480556454498009357";
      const events: MessagingInboundEvent[] = [];
      const metadataUpdates: MessagingInboundChannelMetadataUpdate[] = [];
      const gateway = new TestDiscordGateway();
      const adapter = new DiscordAdapter({
        api: createApi({
          getChannel: async (id) => id === TEST_CHANNEL_ID
            ? {
                id,
                name: "Search signals",
                parentId: parentChannelId,
              }
            : {
                id,
                name: "p-search-signals-project",
              },
          getGuild: async (id) => ({
            id,
            name: "PwrDrvr",
          }),
        }),
        config: {
          applicationId: BOT_ID,
          authorizedActorIds: [{ id: TEST_USER_ID, displayName: "" }],
          authorizedGuildIds: TEST_AUTHORIZED_GUILD_IDS,
          botToken: "token",
          channel: "discord",
        },
        gateway,
        now: () => 1234,
      });
      await adapter.start(async (event) => {
        events.push(event);
      });
      adapter.onInboundChannelMetadata((update) => {
        metadataUpdates.push(update);
      });

      await gateway.emit({
        op: 0,
        t: "MESSAGE_CREATE",
        d: {
          ...messageDispatch({
            authorBot: false,
            content: `<@${BOT_ID}> investigate this`,
            id: "thread-msg",
          }),
          channel_type: 11,
          is_thread: true,
          parent_id: parentChannelId,
        } as DiscordMessageCreateDispatch & { parent_id: string },
      });

      expect(events[0]).toMatchObject({
        botMention: true,
        channel: {
          channel: "discord",
          conversation: {
            id: TEST_CHANNEL_ID,
            kind: "thread",
            parentConversationId: parentChannelId,
            parentConversationParentId: TEST_GUILD_ID,
            workspaceId: TEST_GUILD_ID,
          },
        },
        kind: "text",
        text: "investigate this",
      });
      await vi.waitFor(() => {
        expect(metadataUpdates).toHaveLength(1);
      });
      expect(metadataUpdates[0]).toMatchObject({
        channel: {
          channel: "discord",
          conversation: {
            ancestorTitle: "PwrDrvr",
            id: TEST_CHANNEL_ID,
            kind: "thread",
            parentConversationId: parentChannelId,
            parentConversationParentId: TEST_GUILD_ID,
            parentTitle: "p-search-signals-project",
            workspaceId: TEST_GUILD_ID,
          },
        },
      });
      await adapter.stop();
    });

    it("normalizes `<@bot> help args` as addressed text", async () => {
      const BOT_ID = "1480556454498009352";
      const events: MessagingInboundEvent[] = [];
      const gateway = new TestDiscordGateway();
      const adapter = new DiscordAdapter({
        api: createApi(),
        config: {
          applicationId: BOT_ID,
          authorizedActorIds: [{ id: TEST_USER_ID, displayName: "" }],
          authorizedGuildIds: TEST_AUTHORIZED_GUILD_IDS,
          botToken: "token",
          channel: "discord",
        },
        gateway,
        now: () => 1234,
      });

      await adapter.start(async (event) => {
        events.push(event);
      });
      await gateway.emit({
        op: 0,
        t: "MESSAGE_CREATE",
        d: messageDispatch({
          authorBot: false,
          content: `<@${BOT_ID}> help foo bar`,
          id: "msg-2",
        }),
      });

      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        botMention: true,
        kind: "text",
        text: "help foo bar",
      });
      await adapter.stop();
    });

    it("normalizes a bare `<@bot>` mention to addressed help text", async () => {
      const BOT_ID = "1480556454498009352";
      const events: MessagingInboundEvent[] = [];
      const gateway = new TestDiscordGateway();
      const adapter = new DiscordAdapter({
        api: createApi(),
        config: {
          applicationId: BOT_ID,
          authorizedActorIds: [{ id: TEST_USER_ID, displayName: "" }],
          authorizedGuildIds: TEST_AUTHORIZED_GUILD_IDS,
          botToken: "token",
          channel: "discord",
        },
        gateway,
        now: () => 1234,
      });

      await adapter.start(async (event) => {
        events.push(event);
      });
      await gateway.emit({
        op: 0,
        t: "MESSAGE_CREATE",
        d: messageDispatch({
          authorBot: false,
          content: `<@${BOT_ID}>`,
          id: "msg-bare-mention",
        }),
      });

      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        botMention: true,
        kind: "text",
        text: "help",
      });
      await adapter.stop();
    });

    it("normalizes a caption like `<@bot> resume` for core command matching", async () => {
      const BOT_ID = "1480556454498009352";
      const events: MessagingInboundEvent[] = [];
      const gateway = new TestDiscordGateway();
      const adapter = new DiscordAdapter({
        api: createApi(),
        config: {
          applicationId: BOT_ID,
          authorizedActorIds: [{ id: TEST_USER_ID, displayName: "" }],
          authorizedGuildIds: TEST_AUTHORIZED_GUILD_IDS,
          botToken: "token",
          channel: "discord",
        },
        gateway,
        now: () => 1234,
      });

      await adapter.start(async (event) => {
        events.push(event);
      });
      await gateway.emit({
        op: 0,
        t: "MESSAGE_CREATE",
        d: messageDispatch({
          attachments: [
            {
              filename: "screenshot.png",
              id: "att-1",
              size: 100,
              url: "https://cdn.discordapp.com/.../screenshot.png",
            },
          ],
          authorBot: false,
          content: `<@${BOT_ID}> resume`,
          id: "msg-cap-1",
        }),
      });

      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        botMention: true,
        kind: "media",
        text: "resume",
      });
      await adapter.stop();
    });

    it("preserves media dispatch when an attachment caption is only a bare bot mention", async () => {
      const BOT_ID = "1480556454498009352";
      const events: MessagingInboundEvent[] = [];
      const gateway = new TestDiscordGateway();
      const adapter = new DiscordAdapter({
        api: createApi(),
        config: {
          applicationId: BOT_ID,
          authorizedActorIds: [{ id: TEST_USER_ID, displayName: "" }],
          authorizedGuildIds: TEST_AUTHORIZED_GUILD_IDS,
          botToken: "token",
          channel: "discord",
        },
        gateway,
        now: () => 1234,
      });

      await adapter.start(async (event) => {
        events.push(event);
      });
      await gateway.emit({
        op: 0,
        t: "MESSAGE_CREATE",
        d: messageDispatch({
          attachments: [
            {
              filename: "screenshot.png",
              id: "att-bare-mention",
              size: 100,
              url: "https://cdn.discordapp.com/.../screenshot.png",
            },
          ],
          authorBot: false,
          content: `<@${BOT_ID}>`,
          id: "msg-cap-bare-mention",
        }),
      });

      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        botMention: true,
        kind: "media",
        text: "",
        attachments: [
          expect.objectContaining({
            kind: "file",
            name: "screenshot.png",
          }),
        ],
      });
      await adapter.stop();
    });

    it("preserves media dispatch when the caption isn't a recognized mention command", async () => {
      const BOT_ID = "1480556454498009352";
      const events: MessagingInboundEvent[] = [];
      const gateway = new TestDiscordGateway();
      const adapter = new DiscordAdapter({
        api: createApi(),
        config: {
          applicationId: BOT_ID,
          authorizedActorIds: [{ id: TEST_USER_ID, displayName: "" }],
          authorizedGuildIds: TEST_AUTHORIZED_GUILD_IDS,
          botToken: "token",
          channel: "discord",
        },
        gateway,
        now: () => 1234,
      });

      await adapter.start(async (event) => {
        events.push(event);
      });
      await gateway.emit({
        op: 0,
        t: "MESSAGE_CREATE",
        d: messageDispatch({
          attachments: [
            {
              filename: "logs.txt",
              id: "att-2",
              size: 12,
              url: "https://cdn.discordapp.com/.../logs.txt",
            },
          ],
          authorBot: false,
          content: "see the attached logs",
          id: "msg-cap-2",
        }),
      });

      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        kind: "media",
        text: "see the attached logs",
      });
      await adapter.stop();
    });

    it("falls through to a text event when the mention isn't ours", async () => {
      const BOT_ID = "1480556454498009352";
      const events: MessagingInboundEvent[] = [];
      const gateway = new TestDiscordGateway();
      const adapter = new DiscordAdapter({
        api: createApi(),
        config: {
          applicationId: BOT_ID,
          authorizedActorIds: [{ id: TEST_USER_ID, displayName: "" }],
          authorizedGuildIds: TEST_AUTHORIZED_GUILD_IDS,
          botToken: "token",
          channel: "discord",
        },
        gateway,
        now: () => 1234,
      });

      await adapter.start(async (event) => {
        events.push(event);
      });
      await gateway.emit({
        op: 0,
        t: "MESSAGE_CREATE",
        d: messageDispatch({
          authorBot: false,
          content: "hey <@9999999> what's up",
          id: "msg-3",
        }),
      });

      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        kind: "text",
        text: "hey <@9999999> what's up",
      });
      await adapter.stop();
    });
  });
});

class TestDiscordGateway implements DiscordGatewayConnection {
  private readonly listeners = new Set<DiscordGatewayListener>();

  async start(): Promise<void> {}
  async close(): Promise<void> {
    this.listeners.clear();
  }
  onEvent(listener: DiscordGatewayListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
  async emit(event: DiscordGatewayEvent): Promise<void> {
    await Promise.all([...this.listeners].map(async (listener) => listener(event)));
  }
}

function messageDispatch(params: {
  attachments?: DiscordMessageCreateDispatch["attachments"];
  authorBot: boolean;
  content: string;
  id: string;
}): DiscordMessageCreateDispatch {
  return {
    attachments: params.attachments?.map((attachment) => ({
      ...attachment,
      id: snowflakeForTestId(attachment.id),
    })),
    author: {
      bot: params.authorBot,
      id: TEST_USER_ID,
      username: "fixtureuser",
    },
    channel_id: TEST_CHANNEL_ID,
    channel_type: 0,
    content: params.content,
    guild_id: TEST_GUILD_ID,
    id: snowflakeForTestId(params.id),
    is_thread: false,
  };
}

function snowflakeForTestId(id: string): string {
  let hash = 0n;
  for (let index = 0; index < id.length; index += 1) {
    hash = (hash * 31n + BigInt(id.charCodeAt(index))) & 0xfffffn;
  }
  return String(1480556454498009352n + hash);
}

function discordAudit(): MessagingAuditContext {
  return {
    action: "intent.deliver",
    actor: {
      displayName: "Harold",
      platformUserId: "user-1",
      username: "fixtureuser",
    },
    channel: {
      channel: "discord",
      conversation: {
        id: "channel-1",
        kind: "channel",
        parentId: "guild-1",
      },
    },
    occurredAt: 1234,
  };
}

function createCallbackHandleStore(): MessagingCallbackHandleStore {
  const records = new Map<string, MessagingCallbackHandleRecord>();
  return {
    resolveCallbackHandle: vi.fn(async ({ actorId, channel, handle, now = Date.now() }) => {
      const record = [...records.values()]
        .filter(
          (candidate) =>
            candidate.handle === handle
            && candidate.expiresAt > now
            && candidate.allowedActorIds.includes(actorId)
            && candidate.channel.channel === channel.channel
            && candidate.channel.conversation.id === channel.conversation.id,
        )
        .sort((left, right) => right.updatedAt - left.updatedAt)[0];
      if (!record || record.expiresAt <= now) {
        return undefined;
      }
      return record;
    }),
    upsertCallbackHandle: vi.fn(async (record: MessagingCallbackHandleRecord) => {
      records.set(record.id, record);
      return record;
    }),
  };
}

function createApi(overrides: Partial<DiscordApi> = {}): DiscordApi {
  return {
    createApplicationCommand: async () => applicationCommand(),
    createInteractionResponse: async () => {},
    createMessage: async (channelId) => ({
      channel_id: channelId,
      id: "message-2",
    }),
    createThreadFromMessage: async (channelId) => ({
      id: "1480556454498009358",
      parent_id: channelId,
    }),
    deleteApplicationCommand: async () => {},
    getChannel: async (id: string) => ({ id }),
    getCurrentApplicationId: async () => TEST_APPLICATION_ID,
    getGuild: async (id: string) => ({ id }),
    getThreadPermissions: async ({ channelId, guildId }) => ({
      botId: "123456789012345678",
      channelId,
      checkedAt: 0,
      durationMs: 0,
      guildId,
      permissions: [
        {
          granted: true,
          id: "view_channel",
          label: "View Channel",
        },
        {
          granted: true,
          id: "send_messages",
          label: "Send Messages",
        },
        {
          granted: true,
          id: "create_public_threads",
          label: "Create Public Threads",
        },
        {
          granted: true,
          id: "send_messages_in_threads",
          label: "Send Messages in Threads",
        },
      ],
      status: "ok",
    }),
    listApplicationCommands: async () => [],
    pinMessage: async () => {},
    sendTyping: async () => {},
    unpinMessage: async () => {},
    updateChannelName: async () => {},
    updateApplicationCommand: async () => applicationCommand(),
    updateInteractionOriginalResponse: async () => ({
      channel_id: TEST_CHANNEL_ID,
      id: "message-1",
    }),
    updateMessage: async (channelId, messageId) => ({
      channel_id: channelId,
      id: messageId,
    }),
    ...overrides,
  };
}

function applicationCommand(): DiscordApplicationCommand {
  return {
    description: "Choose a PwrAgent thread to control from this conversation.",
    id: "command-1",
    name: "resume",
    type: 1,
  };
}


describe("Discord automation DM addressing", () => {
  it("opens the user's DM and sends to the returned channel", async () => {
    const createDirectConversation = vi.fn(async () => ({ id: TEST_CHANNEL_ID }));
    const createMessage = vi.fn(async () => ({ id: TEST_MESSAGE_ID, channel_id: TEST_CHANNEL_ID }));
    const gateway = new TestDiscordGateway();
    const adapter = new DiscordAdapter({
      api: createApi({ createDirectConversation, createMessage }),
      gateway,
      config: { channel: "discord", botToken: "token", authorizedActorIds: [{ id: TEST_USER_ID, displayName: "Peer" }] },
    });
    const events: MessagingInboundEvent[] = [];
    await adapter.start(async (event) => { events.push(event); });
    const dm = { ...messageDispatch({ authorBot: false, content: "DM alert", id: TEST_MESSAGE_ID }), channel_type: 1 };
    Reflect.deleteProperty(dm, "guild_id");
    await gateway.emit({ op: 0, t: "MESSAGE_CREATE", d: dm });
    expect(events[0]).toMatchObject({ kind: "text", actor: { platformUserId: TEST_USER_ID }, channel: { conversation: { id: TEST_CHANNEL_ID, kind: "dm" } } });
    const resolved = await adapter.resolveDirectConversation(TEST_USER_ID);
    expect(createDirectConversation).toHaveBeenCalledWith(TEST_USER_ID);
    expect(resolved.conversation).toMatchObject({ id: TEST_CHANNEL_ID, kind: "dm" });
    await adapter.deliver({
      id: "automation-dm", kind: "message", role: "assistant", createdAt: 1,
      parts: [{ type: "text", text: "Automation completed" }],
      audit: { actor: { platformUserId: "automation" }, channel: { channel: "discord", conversation: resolved.conversation! }, occurredAt: 1 },
    });
    expect(createMessage).toHaveBeenCalledWith(TEST_CHANNEL_ID, expect.objectContaining({ content: "Automation completed" }));
    expect(await adapter.resolveDirectConversation("invalid recipient !")).toMatchObject({ outcome: "failed" });
    expect(createDirectConversation).toHaveBeenCalledTimes(1);
    await adapter.stop();
  });

  it("forwards authorized bot messages but suppresses its own messages", async () => {
    const gateway = new TestDiscordGateway();
    const events: MessagingInboundEvent[] = [];
    const adapter = new DiscordAdapter({
      api: createApi(), gateway,
      config: { channel: "discord", botToken: "token", applicationId: TEST_APPLICATION_ID, authorizedActorIds: [{ id: TEST_USER_ID, displayName: "Bot" }], authorizedGuildIds: TEST_AUTHORIZED_GUILD_IDS },
    });
    await adapter.start(async (event) => { events.push(event); });
    const message = messageDispatch({ authorBot: true, content: "alert", id: TEST_MESSAGE_ID });
    await gateway.emit({ op: 0, t: "MESSAGE_CREATE", d: message });
    await gateway.emit({ op: 0, t: "MESSAGE_CREATE", d: { ...message, author: { ...message.author, id: TEST_APPLICATION_ID } } });
    expect(events).toEqual([expect.objectContaining({ kind: "text", actor: expect.objectContaining({ isBot: true }) })]);
    await adapter.stop();
  });
});

/**
 * A channel automation is fed mostly by senders who are not authorized
 * contacts — an alert bot, a teammate. Before the observed set, every one of
 * their messages died at the actor gate and a Discord channel automation could
 * only ever fire for the people allowed to command the bot.
 */
describe("observed channels", () => {
  const OBSERVED_THREAD_ID = "1480556454498009360";

  const startObservedAdapter = async (observed: string[]) => {
    const gateway = new TestDiscordGateway();
    const events: MessagingInboundEvent[] = [];
    const rejectedEvents: MessagingRejectedInboundEvent[] = [];
    const adapter = new DiscordAdapter({
      api: createApi(),
      gateway,
      config: {
        channel: "discord",
        botToken: "token",
        applicationId: TEST_APPLICATION_ID,
        authorizedActorIds: [{ id: TEST_OTHER_USER_ID, displayName: "" }],
        authorizedGuildIds: TEST_AUTHORIZED_GUILD_IDS,
      },
    });
    adapter.updateObservedConversations(observed);
    await adapter.start(async (event) => {
      events.push(event);
    });
    adapter.onInboundRejected((event) => {
      rejectedEvents.push(event);
    });
    return { adapter, events, gateway, rejectedEvents };
  };

  it("forwards an unauthorized sender's message in a watched channel as observed only", async () => {
    const { adapter, events, gateway, rejectedEvents } =
      await startObservedAdapter([TEST_CHANNEL_ID]);

    await gateway.emit({
      op: 0,
      t: "MESSAGE_CREATE",
      d: messageDispatch({ authorBot: true, content: "ERROR build 4821", id: "observed-alert" }),
    });

    expect(events).toEqual([
      expect.objectContaining({
        kind: "text",
        observedOnly: true,
        text: "ERROR build 4821",
        actor: expect.objectContaining({ platformUserId: TEST_USER_ID, isBot: true }),
      }),
    ]);
    expect(rejectedEvents).toEqual([]);
    await adapter.stop();
  });

  it("forwards a reply in a thread under a watched channel", async () => {
    const { adapter, events, gateway } = await startObservedAdapter([TEST_CHANNEL_ID]);

    await gateway.emit({
      op: 0,
      t: "MESSAGE_CREATE",
      d: {
        ...messageDispatch({ authorBot: false, content: "same here", id: "observed-reply" }),
        channel_id: OBSERVED_THREAD_ID,
        channel_type: 11,
        is_thread: true,
        parent_id: TEST_CHANNEL_ID,
      },
    });

    expect(events).toEqual([expect.objectContaining({ observedOnly: true })]);
    await adapter.stop();
  });

  it("still drops an unauthorized sender in a channel nothing watches", async () => {
    const { adapter, events, gateway } = await startObservedAdapter(["1480556454498009399"]);

    await gateway.emit({
      op: 0,
      t: "MESSAGE_CREATE",
      d: messageDispatch({ authorBot: false, content: "hello", id: "unwatched" }),
    });

    expect(events).toEqual([]);
    await adapter.stop();
  });

  it("rejects an observed sender's slash command as it would anywhere", async () => {
    // Observation is not authorization, and it must not hide the attempt: the
    // rejection is how an operator sees who is trying to steer the bot.
    const { adapter, events, gateway, rejectedEvents } =
      await startObservedAdapter([TEST_CHANNEL_ID]);

    await gateway.emit({
      op: 0,
      t: "MESSAGE_CREATE",
      d: messageDispatch({ authorBot: false, content: "/status", id: "observed-command" }),
    });

    expect(events).toEqual([]);
    expect(rejectedEvents).toEqual([
      expect.objectContaining({ kind: "command", reason: "unauthorized-actor" }),
    ]);
    await adapter.stop();
  });

  it("does not flag an authorized sender's message in a watched channel", async () => {
    const { adapter, events, gateway } = await startObservedAdapter([TEST_CHANNEL_ID]);

    await gateway.emit({
      op: 0,
      t: "MESSAGE_CREATE",
      d: {
        ...messageDispatch({ authorBot: false, content: "deploy", id: "authorized-in-watched" }),
        author: { bot: false, id: TEST_OTHER_USER_ID, username: "operator" },
      },
    });

    expect(events).toEqual([expect.objectContaining({ kind: "text", text: "deploy" })]);
    expect(events[0]).not.toHaveProperty("observedOnly");
    await adapter.stop();
  });

  it("drops every bot post while its own application ID is unknown", async () => {
    // Discovery failed, so the adapter cannot tell its own posts from another
    // bot's. Admitting them would let an automation posting into a channel it
    // watches see its own result as observed traffic and re-trigger itself.
    const gateway = new TestDiscordGateway();
    const events: MessagingInboundEvent[] = [];
    const api = createApi();
    api.getCurrentApplicationId = vi.fn(async () => {
      throw new Error("Discord unavailable");
    });
    const adapter = new DiscordAdapter({
      api,
      gateway,
      config: {
        channel: "discord",
        botToken: "token",
        authorizedActorIds: [{ id: TEST_OTHER_USER_ID, displayName: "" }],
        authorizedGuildIds: TEST_AUTHORIZED_GUILD_IDS,
      },
    });
    adapter.updateObservedConversations([TEST_CHANNEL_ID]);
    await adapter.start(async (event) => {
      events.push(event);
    });

    await gateway.emit({
      op: 0,
      t: "MESSAGE_CREATE",
      d: messageDispatch({ authorBot: true, content: "Result: ERROR resolved", id: "own-post" }),
    });
    await gateway.emit({
      op: 0,
      t: "MESSAGE_CREATE",
      d: messageDispatch({ authorBot: false, content: "a person", id: "human-post" }),
    });

    expect(events).toEqual([
      expect.objectContaining({ text: "a person", observedOnly: true }),
    ]);
    await adapter.stop();
  });

  it("keeps the server gate: a watched channel in an unauthorized server stays dropped", async () => {
    const gateway = new TestDiscordGateway();
    const events: MessagingInboundEvent[] = [];
    const adapter = new DiscordAdapter({
      api: createApi(),
      gateway,
      config: {
        channel: "discord",
        botToken: "token",
        applicationId: TEST_APPLICATION_ID,
        authorizedActorIds: [{ id: TEST_OTHER_USER_ID, displayName: "" }],
        authorizedGuildIds: [{ id: "1480556454498009999", displayName: "" }],
      },
    });
    adapter.updateObservedConversations([TEST_CHANNEL_ID]);
    await adapter.start(async (event) => {
      events.push(event);
    });

    await gateway.emit({
      op: 0,
      t: "MESSAGE_CREATE",
      d: messageDispatch({ authorBot: true, content: "alert", id: "other-server" }),
    });

    expect(events).toEqual([]);
    await adapter.stop();
  });
});

describe("DiscordAdapter inbound-rejected listeners", () => {
  it("keeps notifying after a listener throws or rejects, and logs both", async () => {
    const gateway = new TestDiscordGateway();
    const logger = { debug: vi.fn(), warn: vi.fn() };
    const adapter = new DiscordAdapter({
      api: createApi(),
      config: {
        authorizedActorIds: [{ id: TEST_USER_ID, displayName: "" }],
        botToken: "token",
        channel: "discord",
      },
      gateway,
      logger,
      now: () => 1234,
    });
    await adapter.start(async () => {});
    const probe = failingInboundRejectedListeners();
    for (const listener of probe.listeners) adapter.onInboundRejected(listener);
    probe.watch();

    await gateway.emit({
      op: 0,
      t: "MESSAGE_CREATE",
      d: messageDispatch({ authorBot: false, content: "/status", id: "listener-failure-msg" }),
    });
    await probe.settle();

    expect(probe.received).toEqual([
      expect.objectContaining({ reason: "unauthorized-conversation" }),
    ]);
    expect(probe.unhandled).toEqual([]);
    for (const error of probe.errors) {
      expect(logger.warn).toHaveBeenCalledWith("discord inbound-rejected listener failed", {
        error: error.message,
        kind: "command",
        reason: "unauthorized-conversation",
      });
    }
    await adapter.stop();
  });
});

it("cancels oversized downloads and preserves metadata at the byte limit", async () => {
  const adapter = new DiscordAdapter({
    api: createApi(),
    config: {
      applicationId: TEST_CHANNEL_ID,
      authorizedActorIds: [],
      botToken: "token",
      channel: "discord",
    },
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
        attachment: { ...request.attachment, state: { opaque: { url: "https://example.test/file" } } },
      });
    });
  } finally {
    fetchSpy.mockRestore();
  }
});
