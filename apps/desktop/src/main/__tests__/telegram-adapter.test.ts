import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import fc from "fast-check";
import { MessagingController } from "../messaging/core/messaging-controller";
import { MessagingStore } from "../messaging/core/messaging-store";
import { boundedMessagingNavigation } from "./fixtures/bounded-messaging-navigation";
import type {
  MessagingInboundEvent,
  MessagingSurfaceIntent,
} from "@pwragent/messaging-interface";
import type { AgentEvent, InterruptTurnRequest, StartTurnRequest } from "@pwragent/shared/contracts/agent";
import type { NavigationSnapshot } from "@pwragent/shared/contracts/navigation";
import { TelegramAdapter } from "@pwragent/messaging-provider-telegram";
import type {
  TelegramBotApi,
  TelegramBotLike,
  TelegramEditForumTopicRequest,
  TelegramEditMessageTextRequest,
  TelegramPinChatMessageRequest,
  TelegramSendChatActionRequest,
  TelegramSendDocumentRequest,
  TelegramSendMessageRequest,
  TelegramSendPhotoRequest,
  TelegramUnpinChatMessageRequest,
} from "@pwragent/messaging-provider-telegram";
import { TELEGRAM_CALLBACK_DATA_LIMIT_BYTES } from "@pwragent/messaging-provider-telegram";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map(async (tempDir) => {
      await rm(tempDir, { recursive: true, force: true });
    }),
  );
});

describe("TelegramAdapter", () => {
  it("checks the current group grant for every named Telegram send, including a stored topic target", async () => {
    await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 500 }), fc.boolean(), async (number, storedTarget) => {
      const id = `-100${number}`;
      const api = createApi();
      const adapter = new TelegramAdapter({
        api: api as unknown as TelegramBotApi, pollOnStart: false,
        config: {
          channel: "telegram", botToken: "100:fixture", configuredConnectionId: "ops",
          expectedBotAccountId: "100", authorizedActorIds: [],
          authorizedSupergroupIds: [{ id, displayName: "" }],
        },
      });
      await adapter.start(async () => {});
      try {
        const intent: MessagingSurfaceIntent = {
          id: "bound-reply", kind: "message", bindingId: "binding", createdAt: 1,
          audit: {
            action: "thread.reply", actor: { platformUserId: "42" }, occurredAt: 1,
            channel: { channel: "telegram", connectionId: "ops", conversation: { kind: "topic", id: "101", parentId: id } },
          },
          parts: [{ type: "text", text: "Fixture reply" }],
          ...(storedTarget ? {
            delivery: { mode: "update" as const },
            targetSurface: { channel: "telegram" as const, id: "3", state: { opaque: { chatId: Number(id), messageId: 3 } } },
          } : {}),
        };
        const send = storedTarget ? api.editMessageText : api.sendMessage;
        await adapter.deliver(intent);
        expect(send).toHaveBeenCalledTimes(1);
        await adapter.updateAuthorization({ authorizedActorIds: [], authorizedConversationIds: [] });
        await expect(adapter.deliver(intent)).resolves.toMatchObject({ outcome: "discarded" });
        expect(send).toHaveBeenCalledTimes(1);
      } finally {
        await adapter.stop();
      }
    }), { numRuns: 8 });
  });

  it("rechecks the allowlist for unsolicited notices to the parent of a forum topic", async () => {
    const adapter = new TelegramAdapter({
      api: createApi() as unknown as TelegramBotApi, pollOnStart: false,
      config: { channel: "telegram", botToken: "12345:fake-token", authorizedActorIds: [],
        authorizedSupergroupIds: [{ id: "-100777", displayName: "Fixture group" }] },
    });
    const destination = { channel: "telegram", conversation: { kind: "topic", id: "101", parentId: "-100777" } } as const;
    expect(adapter.isAuthorizedNoticeDestination(destination)).toBe(true);
    await adapter.updateAuthorization({ authorizedActorIds: [], authorizedConversationIds: [] });
    expect(adapter.isAuthorizedNoticeDestination(destination)).toBe(false);
  });

  it("uses a sliding minute delivery budget for direct messages", () => {
    const adapter = new TelegramAdapter({
      api: createApi() as unknown as TelegramBotApi,
      config: {
        channel: "telegram",
        botToken: "12345:test-token",
        authorizedActorIds: [{ id: "42", displayName: "" }],
      },
      now: () => 1000,
      pollOnStart: false,
    });

    const scope = adapter.resolveDeliveryScope({
      audit: {
        actor: {
          platformUserId: "42",
        },
        channel: {
          channel: "telegram",
          conversation: {
            id: "777",
            kind: "dm",
          },
        },
        occurredAt: 1000,
      },
      actions: [],
      body: "Hello",
      createdAt: 1000,
      id: "intent-dm-budget",
      kind: "confirmation",
      title: "Hello",
    });

    expect(scope).toMatchObject({
      id: "telegram:bot:12345:dm:777",
      kind: "dm",
      budget: {
        limit: 60,
        intervalMs: 60_000,
      },
    });
  });

  it("shares the DM budget with private topics and isolates different bot accounts", () => {
    const scopeFor = (expectedBotAccountId: string | undefined, conversation: { id: string; kind: "dm" | "topic"; parentId?: string }) => {
      const adapter = new TelegramAdapter({
        api: createApi() as unknown as TelegramBotApi,
        config: {
          channel: "telegram", botToken: "12345:test-token", expectedBotAccountId,
          authorizedActorIds: [],
        },
        pollOnStart: false,
      });
      return adapter.resolveDeliveryScope({
        id: "reply", kind: "message", role: "assistant", createdAt: 1_000, parts: [],
        audit: {
          actor: { platformUserId: "42" },
          channel: { channel: "telegram", conversation },
          occurredAt: 1_000,
        },
      });
    };
    const dm = { kind: "dm", id: "777" } as const;
    const topic = { kind: "topic", id: "101", parentId: "777" } as const;
    expect(scopeFor("12345", dm)).toEqual(scopeFor("12345", topic));
    expect(scopeFor(undefined, dm)).toEqual(scopeFor("12345", dm));
    expect(scopeFor("12345", dm)?.id).not.toBe(scopeFor("23456", dm)?.id);
  });

  it("registers a Telegram bot error handler for polling middleware failures", async () => {
    const api = createApi();
    const logger = {
      debug: vi.fn(),
      warn: vi.fn(),
    };
    const catchHandler = vi.fn<(handler: (error: unknown) => void) => void>();
    const onHandler = vi.fn<
      (filter: string, handler: (context: unknown) => void | Promise<void>) => void
    >();
    const start = vi.fn<(options?: { allowed_updates?: string[] }) => Promise<void>>(
      async () => {},
    );
    const stop = vi.fn<() => void>();
    const bot: TelegramBotLike = {
      api: api as unknown as TelegramBotApi,
      catch: catchHandler,
      on: onHandler,
      start,
      stop,
    };
    const adapter = new TelegramAdapter({
      bot,
      config: {
        channel: "telegram",
        botToken: "12345:test-token",
        authorizedActorIds: [{ id: "42", displayName: "" }],
      },
      logger,
      now: () => 1000,
      pollOnStart: false,
    });

    await adapter.start(async () => {});
    expect(catchHandler).toHaveBeenCalledTimes(1);

    const handler = catchHandler.mock.calls[0]?.[0];
    handler?.(new Error("middleware failed"));

    expect(logger.warn).toHaveBeenCalledWith("telegram bot middleware failed", {
      error: "middleware failed",
    });
  });

  it("fans out a runtime-error event when the polling loop rejects after start", async () => {
    const api = createApi();
    const logger = {
      debug: vi.fn(),
      warn: vi.fn(),
    };
    let rejectStart: ((error: Error) => void) | undefined;
    const startPromise = new Promise<void>((_resolve, reject) => {
      rejectStart = reject;
    });
    const bot: TelegramBotLike = {
      api: api as unknown as TelegramBotApi,
      catch: vi.fn(),
      on: vi.fn(),
      start: vi.fn(async () => startPromise),
      stop: vi.fn(),
    };
    const adapter = new TelegramAdapter({
      bot,
      config: {
        channel: "telegram",
        botToken: "12345:test-token",
        authorizedActorIds: [{ id: "42", displayName: "" }],
      },
      logger,
      now: () => 1000,
    });
    const reasons: string[] = [];
    adapter.onRuntimeError((reason) => reasons.push(reason));

    await adapter.start(async () => {});
    rejectStart?.(
      new Error(
        "Call to 'getUpdates' failed! (409: Conflict: terminated by other getUpdates request; make sure that only one bot instance is running)",
      ),
    );
    for (let i = 0; i < 5; i += 1) {
      await Promise.resolve();
    }

    expect(reasons).toHaveLength(1);
    expect(reasons[0]).toContain("409");
    expect(logger.warn).toHaveBeenCalledWith(
      "telegram polling loop exited with error",
      expect.objectContaining({
        error: expect.stringContaining("409"),
      }),
    );
  });

  it("does not fire a runtime-error event when the polling loop unwinds during stop()", async () => {
    const api = createApi();
    const logger = {
      debug: vi.fn(),
      warn: vi.fn(),
    };
    let rejectStart: ((error: Error) => void) | undefined;
    const startPromise = new Promise<void>((_resolve, reject) => {
      rejectStart = reject;
    });
    const bot: TelegramBotLike = {
      api: api as unknown as TelegramBotApi,
      catch: vi.fn(),
      on: vi.fn(),
      start: vi.fn(async () => startPromise),
      stop: vi.fn(() => {
        rejectStart?.(new Error("polling stopped"));
      }),
    };
    const adapter = new TelegramAdapter({
      bot,
      config: {
        channel: "telegram",
        botToken: "12345:test-token",
        authorizedActorIds: [{ id: "42", displayName: "" }],
      },
      logger,
      now: () => 1000,
    });
    const reasons: string[] = [];
    adapter.onRuntimeError((reason) => reasons.push(reason));

    await adapter.start(async () => {});
    await adapter.stop();

    expect(reasons).toHaveLength(0);
  });

  it("absorbs a failed final getUpdates request during stop()", async () => {
    const api = createApi();
    const logger = {
      debug: vi.fn(),
      warn: vi.fn(),
    };
    let resolveStart: (() => void) | undefined;
    const startPromise = new Promise<void>((resolve) => {
      resolveStart = resolve;
    });
    const stopError = new Error("Network request for 'getUpdates' failed!");
    const bot: TelegramBotLike = {
      api: api as unknown as TelegramBotApi,
      catch: vi.fn(),
      on: vi.fn(),
      start: vi.fn(async () => startPromise),
      stop: vi.fn(async () => {
        resolveStart?.();
        throw stopError;
      }),
    };
    const adapter = new TelegramAdapter({
      bot,
      config: {
        channel: "telegram",
        botToken: "12345:test-token",
        authorizedActorIds: [{ id: "42", displayName: "" }],
      },
      logger,
      now: () => 1000,
    });
    const reasons: string[] = [];
    adapter.onRuntimeError((reason) => reasons.push(reason));

    await adapter.start(async () => {});
    await expect(adapter.stop()).resolves.toBeUndefined();

    expect(reasons).toHaveLength(0);
    expect(logger.warn).toHaveBeenCalledWith("telegram bot stop failed", {
      error: "Network request for 'getUpdates' failed!",
    });
  });

  it("normalizes /resume and renders a thread picker with inline keyboard handles", async () => {
    const harness = await createControllerHarness();

    await harness.adapter.start((event) => harness.controller.handleInboundEvent(event));
    await harness.adapter.handleUpdate({
      update_id: 1,
      message: {
        chat: {
          id: 777,
          type: "private",
        },
        date: 1,
        from: {
          first_name: "Ada",
          id: 42,
          is_bot: false,
          username: "mutable_username",
        },
        message_id: 100,
        text: "/resume",
      },
    });

    expect(harness.api.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        chat_id: 777,
        parse_mode: "HTML",
        reply_markup: {
          inline_keyboard: [
            [
              expect.objectContaining({
                text: "1. Thread one",
              }),
            ],
            [
              expect.objectContaining({
                text: "2. Thread two",
              }),
            ],
            [
              expect.objectContaining({
                text: "Projects",
              }),
              expect.objectContaining({
                text: "Agents",
              }),
              expect.objectContaining({
                text: "New",
              }),
              expect.objectContaining({
                text: "Cancel",
              }),
            ],
          ],
        },
      }),
    );
    const request = harness.api.sendMessage.mock.calls.at(-1)?.[0];
    expect(request?.text).toContain("Choose a thread to resume");
    expect(request?.text).not.toContain("1. Thread one");
    const callbackData = request?.reply_markup?.inline_keyboard[0]?.[0]?.callback_data;
    const secondCallbackData =
      request?.reply_markup?.inline_keyboard[1]?.[0]?.callback_data;
    expect(callbackData).toMatch(/^tg:/);
    expect(Buffer.byteLength(callbackData ?? "", "utf8")).toBeLessThanOrEqual(
      TELEGRAM_CALLBACK_DATA_LIMIT_BYTES,
    );
    expect(callbackData).not.toContain("thread-1");
    expect(secondCallbackData).toMatch(/^tg:/);
    expect(secondCallbackData).not.toBe(callbackData);
    await expect(
      harness.store.resolveCallbackHandle({
        actorId: "42",
        channel: {
          channel: "telegram",
          conversation: {
            id: "777",
            kind: "dm",
          },
        },
        handle: callbackData ?? "",
        now: 1000,
      }),
    ).resolves.toMatchObject({
      actionId: "browse:select-thread",
      browseSessionId: expect.stringMatching(/^browse:/),
    });
  });

  it("stores browse session ids for single-select callback handles", async () => {
    const harness = await createControllerHarness();

    await harness.adapter.deliver({
      id: "environment-picker",
      kind: "single_select",
      browseSessionId: "browse-env-1",
      createdAt: 1000,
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
        actor: { platformUserId: "42" },
        channel: {
          channel: "telegram",
          conversation: { id: "777", kind: "dm" },
        },
        occurredAt: 1000,
      },
    });

    const request = harness.api.sendMessage.mock.calls.at(-1)?.[0];
    const callbackData = request?.reply_markup?.inline_keyboard[0]?.[0]?.callback_data;
    await expect(
      harness.store.resolveCallbackHandle({
        actorId: "42",
        channel: {
          channel: "telegram",
          conversation: {
            id: "777",
            kind: "dm",
          },
        },
        handle: callbackData ?? "",
        now: 1000,
      }),
    ).resolves.toMatchObject({
      actionId: "browse:new:set-environment",
      browseSessionId: "browse-env-1",
      value: { environmentId: "dev" },
    });
  });

  it("treats `@PwrAgentBot resume` as the /resume command", async () => {
    const harness = await createControllerHarness();
    await harness.adapter.start((event) => harness.controller.handleInboundEvent(event));
    await harness.adapter.handleUpdate({
      update_id: 1,
      message: {
        chat: {
          id: 777,
          type: "private",
        },
        date: 1,
        from: {
          first_name: "Ada",
          id: 42,
          is_bot: false,
          username: "mutable_username",
        },
        message_id: 100,
        text: "@PwrAgentBot resume",
      },
    });

    // Same outbound shape as /resume — the inbound mention path
    // synthesizes a `MessagingInboundCommandEvent` with command =
    // "resume" so the controller's existing dispatcher sees an
    // identical event.
    expect(harness.api.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        chat_id: 777,
        reply_markup: {
          inline_keyboard: expect.arrayContaining([
            [
              expect.objectContaining({ text: "1. Thread one" }),
            ],
          ]),
        },
      }),
    );
    const request = harness.api.sendMessage.mock.calls.at(-1)?.[0];
    expect(request?.text).toContain("Choose a thread to resume");
  });

  it("marks a photo caption like `@PwrAgentBot resume` as mentioned media", async () => {
    const harness = await createControllerHarness();
    const events: MessagingInboundEvent[] = [];
    await harness.adapter.start(async (event) => {
      events.push(event);
    });

    await harness.adapter.handleUpdate({
      update_id: 1,
      message: {
        caption: "@PwrAgentBot resume",
        chat: {
          id: 777,
          type: "private",
        },
        date: 1,
        from: {
          first_name: "Ada",
          id: 42,
          is_bot: false,
          username: "mutable_username",
        },
        message_id: 100,
        photo: [
          {
            file_id: "AgADBA",
            height: 480,
            width: 640,
          },
        ],
      },
    });

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      kind: "media",
      botMention: true,
      text: "resume",
    });
  });

  it("preserves media dispatch when a photo caption is only a bare bot mention", async () => {
    const harness = await createControllerHarness();
    const events: MessagingInboundEvent[] = [];
    await harness.adapter.start(async (event) => {
      events.push(event);
    });

    await harness.adapter.handleUpdate({
      update_id: 1,
      message: {
        caption: "@PwrAgentBot",
        chat: {
          id: 777,
          type: "private",
        },
        date: 1,
        from: {
          first_name: "Ada",
          id: 42,
          is_bot: false,
          username: "mutable_username",
        },
        message_id: 100,
        photo: [
          {
            file_id: "AgADBA",
            height: 480,
            width: 640,
          },
        ],
      },
    });

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      kind: "media",
      botMention: true,
      text: "",
      attachments: [
        expect.objectContaining({
          id: "telegram:photo:AgADBA",
          kind: "image",
          name: "telegram-photo.jpg",
        }),
      ],
    });
  });

  it("marks `@PwrAgentBot help` as mentioned text and a non-leading mention as text", async () => {
    const harness = await createControllerHarness();
    const events: MessagingInboundEvent[] = [];
    await harness.adapter.start(async (event) => {
      events.push(event);
    });

    await harness.adapter.handleUpdate({
      update_id: 1,
      message: {
        chat: {
          id: 777,
          type: "private",
        },
        date: 1,
        from: {
          first_name: "Ada",
          id: 42,
          is_bot: false,
          username: "mutable_username",
        },
        message_id: 100,
        text: "@PwrAgentBot help",
      },
    });
    await harness.adapter.handleUpdate({
      update_id: 2,
      message: {
        chat: {
          id: 777,
          type: "private",
        },
        date: 2,
        from: {
          first_name: "Ada",
          id: 42,
          is_bot: false,
          username: "mutable_username",
        },
        message_id: 101,
        text: "hi there @PwrAgentBot",
      },
    });

    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({
      kind: "text",
      botMention: true,
      text: "help",
    });
    expect(events[1]).toMatchObject({
      kind: "text",
      text: "hi there @PwrAgentBot",
    });
  });

  it("treats a bare leading bot mention as the help command", async () => {
    const harness = await createControllerHarness();
    const events: MessagingInboundEvent[] = [];
    await harness.adapter.start(async (event) => {
      events.push(event);
    });

    await harness.adapter.handleUpdate({
      update_id: 1,
      message: {
        chat: {
          id: 777,
          type: "private",
        },
        date: 1,
        from: {
          first_name: "Ada",
          id: 42,
          is_bot: false,
          username: "mutable_username",
        },
        message_id: 100,
        text: "@PwrAgentBot",
      },
    });

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      kind: "command",
      command: "help",
      args: [],
      rawText: "/help",
    });
  });

  it("renders the generic help menu for unbound Telegram text without Markdown artifacts", async () => {
    const harness = await createControllerHarness();

    await harness.adapter.start((event) => harness.controller.handleInboundEvent(event));
    await harness.adapter.handleUpdate({
      update_id: 1,
      message: {
        chat: {
          id: 777,
          type: "private",
        },
        date: 1,
        from: {
          first_name: "Ada",
          id: 42,
          is_bot: false,
          username: "mutable_username",
        },
        message_id: 100,
        text: "hi",
      },
    });

    expect(harness.startTurn).not.toHaveBeenCalled();
    const request = harness.api.sendMessage.mock.calls.at(-1)?.[0];
    expect(request).toMatchObject({
      chat_id: 777,
      parse_mode: "HTML",
      text: expect.stringContaining("PwrAgent commands"),
    });
    expect(request?.text).toContain("/resume - choose a thread");
    expect(request?.text).toContain("@bot new");
    expect(request?.text).not.toContain("`");
    const buttonRows = request?.reply_markup?.inline_keyboard.map(
      (row: Array<{ text: string }>) => row.map((button) => button.text),
    );
    expect(buttonRows).toEqual([
      ["Resume", "Agent"],
      ["New", "Status"],
      ["Detach", "Monitor"],
      ["Scheduled", "Help"],
    ]);
  });

  it("signals typing activity without rendering a visible Telegram message", async () => {
    const api = createApi();
    const adapter = new TelegramAdapter({
      api: api as unknown as TelegramBotApi,
      config: {
        channel: "telegram",
        botToken: "12345:test-token",
        authorizedActorIds: [{ id: "42", displayName: "" }],
      },
      now: () => 1000,
    });

    const activeResult = await adapter.deliver({
      id: "activity-1",
      kind: "activity",
      activity: "typing",
      createdAt: 1000,
      state: "active",
      audit: {
        actor: {
          platformUserId: "42",
        },
        channel: {
          channel: "telegram",
          conversation: {
            id: "777",
            kind: "dm",
          },
        },
        occurredAt: 1000,
      },
    });
    const idleResult = await adapter.deliver({
      id: "activity-2",
      kind: "activity",
      activity: "typing",
      createdAt: 1000,
      state: "idle",
      audit: {
        actor: {
          platformUserId: "42",
        },
        channel: {
          channel: "telegram",
          conversation: {
            id: "777",
            kind: "dm",
          },
        },
        occurredAt: 1000,
      },
    });

    expect(activeResult.outcome).toBe("signaled");
    expect(idleResult.outcome).toBe("signaled");
    expect(api.sendChatAction).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "typing",
        chat_id: 777,
      }),
    );
    expect(api.sendMessage).not.toHaveBeenCalled();
  });

  it("uses General topic routing state for typing without threading message sends", async () => {
    const api = createApi();
    const adapter = new TelegramAdapter({
      api: api as unknown as TelegramBotApi,
      config: {
        channel: "telegram",
        botToken: "12345:test-token",
        authorizedActorIds: [{ id: "42", displayName: "" }],
      },
      now: () => 1000,
    });
    const audit = {
      actor: {
        platformUserId: "42",
      },
      channel: {
        channel: "telegram" as const,
        conversation: {
          id: "-1003711601984",
          kind: "channel" as const,
          title: "PwrDrvr",
        },
      },
      occurredAt: 1000,
    };
    const generalTopicSurface = {
      channel: "telegram" as const,
      id: "binding:general",
      state: {
        opaque: {
          chatId: -1003711601984,
          messageThreadId: 1,
        },
      },
    };

    await adapter.deliver({
      id: "activity-1",
      kind: "activity",
      activity: "typing",
      createdAt: 1000,
      state: "active",
      audit,
      targetSurface: generalTopicSurface,
    });
    await adapter.deliver({
      id: "message-1",
      kind: "message",
      createdAt: 1000,
      audit,
      targetSurface: generalTopicSurface,
      parts: [{ type: "text", text: "Done", markdown: "plain" }],
      role: "assistant",
    });

    expect(api.sendChatAction).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "typing",
        chat_id: -1003711601984,
        message_thread_id: 1,
      }),
    );
    expect(api.sendMessage).toHaveBeenCalledWith(
      expect.not.objectContaining({
        message_thread_id: expect.any(Number),
      }),
    );
  });

  it("returns failed delivery results instead of throwing Telegram API errors", async () => {
    const api = createApi();
    const logger = {
      debug: vi.fn(),
      warn: vi.fn(),
    };
    api.sendMessage.mockRejectedValueOnce(
      new Error("Call to 'sendMessage' failed! (429: Too Many Requests)"),
    );
    const adapter = new TelegramAdapter({
      api: api as unknown as TelegramBotApi,
      config: {
        channel: "telegram",
        botToken: "12345:test-token",
        authorizedActorIds: [{ id: "42", displayName: "" }],
      },
      logger,
      now: () => 1000,
    });

    await expect(
      adapter.deliver({
        id: "message-1",
        kind: "message",
        createdAt: 1000,
        parts: [
          {
            type: "text",
            text: "Hello",
          },
        ],
        audit: {
          actor: {
            platformUserId: "42",
          },
          channel: {
            channel: "telegram",
            conversation: {
              id: "777",
              kind: "dm",
            },
          },
          occurredAt: 1000,
        },
      }),
    ).resolves.toMatchObject({
      outcome: "failed",
      errorMessage: "Call to 'sendMessage' failed! (429: Too Many Requests)",
    });
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining("telegram deliver failed kind=message"),
    );
  });

  it("discards stream updates unless streaming responses are enabled", async () => {
    const api = createApi();
    const adapter = new TelegramAdapter({
      api: api as unknown as TelegramBotApi,
      config: {
        channel: "telegram",
        botToken: "12345:test-token",
        authorizedActorIds: [{ id: "42", displayName: "" }],
      },
      now: () => 1000,
    });

    const result = await adapter.deliver({
      audit: {
        actor: {
          platformUserId: "42",
        },
        channel: {
          channel: "telegram",
          conversation: {
            id: "777",
            kind: "dm",
          },
        },
        occurredAt: 1000,
      },
      bindingId: "binding-1",
      createdAt: 1000,
      id: "stream-1",
      kind: "stream_update",
      markdown: "plain",
      role: "assistant",
      stream: {
        isFinal: false,
        key: "stream-key-1",
        sequence: 1,
      },
      text: "Hello",
    } satisfies MessagingSurfaceIntent);

    expect(result).toMatchObject({
      channel: "telegram",
      outcome: "discarded",
    });
    expect(api.sendMessage).not.toHaveBeenCalled();
    expect(api.editMessageText).not.toHaveBeenCalled();
  });

  it("creates and updates one Telegram message for enabled stream updates", async () => {
    const api = createApi();
    let now = 1000;
    const adapter = new TelegramAdapter({
      api: api as unknown as TelegramBotApi,
      config: {
        channel: "telegram",
        botToken: "12345:test-token",
        authorizedActorIds: [{ id: "42", displayName: "" }],
        streamingResponses: true,
      },
      now: () => now,
      waitForReplyDelay: async (ms) => { now += ms; },
    });
    const baseIntent = {
      audit: {
        actor: {
          platformUserId: "42",
        },
        channel: {
          channel: "telegram",
          conversation: {
            id: "777",
            kind: "dm",
          },
        },
        occurredAt: 1000,
      },
      bindingId: "binding-1",
      createdAt: 1000,
      id: "stream-1",
      kind: "stream_update",
      markdown: "plain",
      role: "assistant",
      stream: {
        isFinal: false,
        key: "stream-key-1",
        sequence: 1,
      },
      text: "Hello",
    } satisfies MessagingSurfaceIntent;

    const first = await adapter.deliver(baseIntent);
    const second = await adapter.deliver({
      ...baseIntent,
      id: "stream-2",
      markdown: "markdown",
      stream: {
        ...baseIntent.stream,
        isFinal: true,
        sequence: 2,
      },
      text: "**Hello** world",
    } satisfies MessagingSurfaceIntent);

    expect(first).toMatchObject({
      outcome: "presented",
      surface: {
        id: "200",
      },
    });
    expect(second).toMatchObject({
      outcome: "updated",
      surface: {
        id: "200",
      },
    });
    expect(api.sendMessage).toHaveBeenCalledTimes(1);
    expect(api.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        chat_id: 777,
        parse_mode: "HTML",
        text: "Hello",
      }),
    );
    expect(api.editMessageText).toHaveBeenCalledWith(
      expect.objectContaining({
        chat_id: 777,
        message_id: 200,
        parse_mode: "HTML",
        text: expect.stringContaining("Hello"),
      }),
    );
  });

  it("treats Telegram unchanged final stream edits as successful updates", async () => {
    const api = createApi({
      editMessageText: vi.fn(async () => {
        throw new Error("Bad Request: message is not modified");
      }),
    });
    let now = 1000;
    const adapter = new TelegramAdapter({
      api: api as unknown as TelegramBotApi,
      config: {
        channel: "telegram",
        botToken: "12345:test-token",
        authorizedActorIds: [{ id: "42", displayName: "" }],
        streamingResponses: true,
      },
      now: () => now,
      waitForReplyDelay: async (ms) => { now += ms; },
    });
    const baseIntent = {
      audit: {
        actor: {
          platformUserId: "42",
        },
        channel: {
          channel: "telegram",
          conversation: {
            id: "777",
            kind: "dm",
          },
        },
        occurredAt: 1000,
      },
      bindingId: "binding-1",
      createdAt: 1000,
      id: "stream-1",
      kind: "stream_update",
      markdown: "plain",
      role: "assistant",
      stream: {
        isFinal: false,
        key: "stream-key-1",
        sequence: 1,
      },
      text: "Hello",
    } satisfies MessagingSurfaceIntent;

    const first = await adapter.deliver(baseIntent);
    // Final text differs from the first chunk, so an edit is actually attempted
    // (Telegram can still report "not modified" after HTML normalization, which
    // the adapter treats as a successful update rather than a failure).
    const final = await adapter.deliver({
      ...baseIntent,
      id: "stream-2",
      stream: {
        ...baseIntent.stream,
        isFinal: true,
        sequence: 2,
      },
      text: "Hello world",
    } satisfies MessagingSurfaceIntent);

    expect(first).toMatchObject({
      outcome: "presented",
      surface: {
        id: "200",
      },
    });
    expect(final).toMatchObject({
      outcome: "updated",
      surface: {
        id: "200",
      },
    });
    expect(final).not.toHaveProperty("errorMessage");
    expect(api.sendMessage).toHaveBeenCalledTimes(1);
    expect(api.editMessageText).toHaveBeenCalledTimes(1);
  });

  it("uses a stream target surface to edit even when the stream key changes", async () => {
    const api = createApi();
    let now = 1000;
    const adapter = new TelegramAdapter({
      api: api as unknown as TelegramBotApi,
      config: {
        channel: "telegram",
        botToken: "12345:test-token",
        authorizedActorIds: [{ id: "42", displayName: "" }],
        streamingResponses: true,
      },
      now: () => now,
    });
    const baseIntent = {
      audit: {
        actor: {
          platformUserId: "42",
        },
        channel: {
          channel: "telegram",
          conversation: {
            id: "777",
            kind: "dm",
          },
        },
        occurredAt: 1000,
      },
      bindingId: "binding-1",
      createdAt: 1000,
      id: "stream-1",
      kind: "stream_update",
      markdown: "plain",
      role: "assistant",
      stream: {
        isFinal: false,
        key: "stream-key-1",
        sequence: 1,
      },
      text: "Hello",
    } satisfies MessagingSurfaceIntent;

    const first = await adapter.deliver(baseIntent);
    if (!first.surface) {
      throw new Error("expected first stream surface");
    }
    now += 1000;
    await adapter.deliver({
      ...baseIntent,
      delivery: {
        mode: "update",
        fallback: "fail",
      },
      id: "stream-2",
      stream: {
        ...baseIntent.stream,
        key: "stream-key-2",
        sequence: 2,
      },
      targetSurface: first.surface,
      text: "Hello again",
    } satisfies MessagingSurfaceIntent);

    expect(api.sendMessage).toHaveBeenCalledTimes(1);
    expect(api.editMessageText).toHaveBeenCalledWith(
      expect.objectContaining({
        chat_id: 777,
        message_id: 200,
        text: "Hello again",
      }),
    );
  });

  it("throttles non-final Telegram group stream updates adaptively", async () => {
    const api = createApi();
    let now = 1000;
    const adapter = new TelegramAdapter({
      api: api as unknown as TelegramBotApi,
      config: {
        channel: "telegram",
        botToken: "12345:test-token",
        authorizedActorIds: [{ id: "42", displayName: "" }],
        streamingResponses: true,
      },
      now: () => now,
    });
    const baseIntent = {
      audit: {
        actor: {
          platformUserId: "42",
        },
        channel: {
          channel: "telegram",
          conversation: {
            id: "5642",
            kind: "topic",
            parentId: "-1003841603622",
          },
        },
        occurredAt: 1000,
      },
      bindingId: "binding-1",
      createdAt: 1000,
      id: "stream-1",
      kind: "stream_update",
      markdown: "plain",
      role: "assistant",
      stream: {
        isFinal: false,
        key: "stream-key-1",
        sequence: 1,
      },
      text: "The",
    } satisfies MessagingSurfaceIntent;

    await adapter.deliver(baseIntent);
    now += 1000;
    await adapter.deliver({
      ...baseIntent,
      id: "stream-2",
      stream: {
        ...baseIntent.stream,
        sequence: 2,
      },
      text: "The bagels",
    } satisfies MessagingSurfaceIntent);
    now += 1000;
    await adapter.deliver({
      ...baseIntent,
      id: "stream-3",
      stream: {
        ...baseIntent.stream,
        sequence: 3,
      },
      text: "The bagels wait",
    } satisfies MessagingSurfaceIntent);
    now += 1000;
    const throttled = await adapter.deliver({
      ...baseIntent,
      id: "stream-4",
      stream: {
        ...baseIntent.stream,
        sequence: 4,
      },
      text: "The bagels wait behind",
    } satisfies MessagingSurfaceIntent);
    now += 1000;
    await adapter.deliver({
      ...baseIntent,
      id: "stream-5",
      stream: {
        ...baseIntent.stream,
        sequence: 5,
      },
      text: "The bagels wait behind the glass",
    } satisfies MessagingSurfaceIntent);

    expect(throttled).toMatchObject({
      outcome: "discarded",
    });
    expect(api.sendMessage).toHaveBeenCalledTimes(1);
    expect(api.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        chat_id: -1003841603622,
        message_thread_id: 5642,
      }),
    );
    expect(api.editMessageText).toHaveBeenCalledTimes(3);
    expect(api.editMessageText).toHaveBeenLastCalledWith(
      expect.objectContaining({
        text: "The bagels wait behind the glass",
      }),
    );
  });

  it("honors Telegram retry_after before sending more stream updates", async () => {
    const retryAfterError = {
      error: {
        parameters: {
          retry_after: 2,
        },
      },
    };
    const api = createApi({
      editMessageText: vi
        .fn()
        .mockRejectedValueOnce(retryAfterError)
        .mockResolvedValue({
          chat: {
            id: 777,
            type: "private",
          },
          message_id: 200,
        }),
    });
    let now = 1000;
    const adapter = new TelegramAdapter({
      api: api as unknown as TelegramBotApi,
      config: {
        channel: "telegram",
        botToken: "12345:test-token",
        authorizedActorIds: [{ id: "42", displayName: "" }],
        streamingResponses: true,
      },
      now: () => now,
    });
    const baseIntent = {
      audit: {
        actor: {
          platformUserId: "42",
        },
        channel: {
          channel: "telegram",
          conversation: {
            id: "777",
            kind: "dm",
          },
        },
        occurredAt: 1000,
      },
      bindingId: "binding-1",
      createdAt: 1000,
      id: "stream-1",
      kind: "stream_update",
      markdown: "plain",
      role: "assistant",
      stream: {
        isFinal: false,
        key: "stream-key-1",
        sequence: 1,
      },
      text: "Hello",
    } satisfies MessagingSurfaceIntent;

    await adapter.deliver(baseIntent);
    now += 1000;
    await expect(
      adapter.deliver({
        ...baseIntent,
        id: "stream-2",
        stream: {
          ...baseIntent.stream,
          sequence: 2,
        },
        text: "Hello there",
      } satisfies MessagingSurfaceIntent),
    ).resolves.toMatchObject({
      outcome: "failed",
    });

    now += 1000;
    await expect(
      adapter.deliver({
        ...baseIntent,
        id: "stream-3",
        stream: {
          ...baseIntent.stream,
          sequence: 3,
        },
        text: "Hello there again",
      } satisfies MessagingSurfaceIntent),
    ).resolves.toMatchObject({
      outcome: "discarded",
    });

    now += 3000;
    await expect(
      adapter.deliver({
        ...baseIntent,
        id: "stream-4",
        stream: {
          ...baseIntent.stream,
          sequence: 4,
        },
        text: "Hello there again.",
      } satisfies MessagingSurfaceIntent),
    ).resolves.toMatchObject({
      outcome: "updated",
    });
    expect(api.editMessageText).toHaveBeenCalledTimes(2);
  });

  it("delivers final Telegram stream edits at the request floor without waiting for adaptive preview pacing", async () => {
    const api = createApi();
    let now = 1000;
    const adapter = new TelegramAdapter({
      api: api as unknown as TelegramBotApi,
      config: {
        channel: "telegram",
        botToken: "12345:test-token",
        authorizedActorIds: [{ id: "42", displayName: "" }],
        streamingResponses: true,
      },
      now: () => now,
      waitForReplyDelay: async (ms) => { now += ms; },
    });
    const baseIntent = {
      audit: {
        actor: {
          platformUserId: "42",
        },
        channel: {
          channel: "telegram",
          conversation: {
            id: "5642",
            kind: "topic",
            parentId: "-1003841603622",
          },
        },
        occurredAt: 1000,
      },
      bindingId: "binding-1",
      createdAt: 1000,
      id: "stream-1",
      kind: "stream_update",
      markdown: "plain",
      role: "assistant",
      stream: {
        isFinal: false,
        key: "stream-key-1",
        sequence: 1,
      },
      text: "The coffee",
    } satisfies MessagingSurfaceIntent;

    await adapter.deliver(baseIntent);
    now += 100;
    await expect(
      adapter.deliver({
        ...baseIntent,
        id: "stream-2",
        stream: {
          ...baseIntent.stream,
          isFinal: true,
          sequence: 2,
        },
        text: "The coffee wakes before the sun.",
      } satisfies MessagingSurfaceIntent),
    ).resolves.toMatchObject({
      outcome: "updated",
    });

    expect(now).toBe(2100);
    expect(api.sendMessage).toHaveBeenCalledTimes(1);
    expect(api.editMessageText).toHaveBeenCalledTimes(1);
  });

  it("renames Telegram forum topics without allowing plain chat renames", async () => {
    const api = createApi();
    const adapter = new TelegramAdapter({
      api: api as unknown as TelegramBotApi,
      config: {
        channel: "telegram",
        botToken: "12345:test-token",
        authorizedActorIds: [{ id: "42", displayName: "" }],
      },
      now: () => 1000,
    });

    await expect(
      adapter.setConversationTitle({
        channel: {
          channel: "telegram",
          conversation: {
            id: "9",
            kind: "topic",
            parentId: "777",
          },
        },
        title: "Thread one",
      }),
    ).resolves.toMatchObject({
      outcome: "updated",
      title: "Thread one",
    });
    expect(api.editForumTopic).toHaveBeenCalledWith({
      chat_id: 777,
      message_thread_id: 9,
      name: "Thread one",
    });

    await expect(
      adapter.setConversationTitle({
        channel: {
          channel: "telegram",
          conversation: {
            id: "777",
            kind: "channel",
          },
        },
        title: "Thread one",
      }),
    ).resolves.toMatchObject({
      outcome: "unsupported",
    });
    expect(api.editForumTopic).toHaveBeenCalledTimes(1);
  });

  it("expires Telegram typing activity when no idle signal arrives", async () => {
    vi.useFakeTimers();
    try {
      const api = createApi();
      const adapter = new TelegramAdapter({
        api: api as unknown as TelegramBotApi,
        config: {
          channel: "telegram",
          botToken: "12345:test-token",
          authorizedActorIds: [{ id: "42", displayName: "" }],
        },
        now: () => 1000,
      });

      await adapter.deliver({
        id: "activity-1",
        kind: "activity",
        activity: "typing",
        createdAt: 1000,
        leaseMs: 1000,
        state: "active",
        audit: {
          actor: {
            platformUserId: "42",
          },
          channel: {
            channel: "telegram",
            conversation: {
              id: "777",
              kind: "dm",
            },
          },
          occurredAt: 1000,
        },
      });
      await adapter.deliver({
        id: "activity-2",
        kind: "activity",
        activity: "typing",
        createdAt: 1000,
        leaseMs: 1000,
        state: "active",
        audit: {
          actor: {
            platformUserId: "42",
          },
          channel: {
            channel: "telegram",
            conversation: {
              id: "777",
              kind: "dm",
            },
          },
          occurredAt: 1000,
        },
      });

      expect(api.sendChatAction).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(5_000);

      expect(api.sendChatAction).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("cancels a Telegram typing start that is still waiting on sendChatAction", async () => {
    vi.useFakeTimers();
    try {
      const api = createApi();
      const pendingTyping = deferred<boolean>();
      api.sendChatAction.mockImplementationOnce(
        async (_request: TelegramSendChatActionRequest) => await pendingTyping.promise,
      );
      const adapter = new TelegramAdapter({
        api: api as unknown as TelegramBotApi,
        config: {
          channel: "telegram",
          botToken: "12345:test-token",
          authorizedActorIds: [{ id: "42", displayName: "" }],
        },
        now: () => 1000,
      });
      const audit = {
        actor: {
          platformUserId: "42",
        },
        channel: {
          channel: "telegram" as const,
          conversation: {
            id: "777",
            kind: "dm" as const,
          },
        },
        occurredAt: 1000,
      };

      const activeDelivery = adapter.deliver({
        id: "activity-1",
        kind: "activity",
        activity: "typing",
        createdAt: 1000,
        leaseMs: 1000,
        state: "active",
        audit,
      });
      await Promise.resolve();

      await adapter.deliver({
        id: "activity-2",
        kind: "activity",
        activity: "typing",
        createdAt: 1000,
        state: "idle",
        audit,
      });
      pendingTyping.resolve(true);
      await activeDelivery;
      await vi.advanceTimersByTimeAsync(5_000);

      expect(api.sendChatAction).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("continues Telegram typing after assistant text until terminal completion", async () => {
    vi.useFakeTimers();
    try {
      const harness = await createControllerHarness();
      await harness.store.upsertBinding({
        id: "binding:telegram:dm:777:codex:thread-1",
        authorizedActorIds: ["42"],
        backend: "codex",
        channel: {
          channel: "telegram",
          conversation: {
            id: "777",
            kind: "dm",
          },
        },
        createdAt: 1000,
        threadId: "thread-1",
        updatedAt: 1000,
      });
      await harness.adapter.start((event) => harness.controller.handleInboundEvent(event));
      await harness.adapter.handleUpdate({
        update_id: 3,
        message: {
          chat: {
            id: 777,
            type: "private",
          },
          from: {
            id: 42,
            is_bot: false,
          },
          message_id: 102,
          text: "who are you",
        },
      });

      expect(harness.api.sendChatAction).toHaveBeenCalledTimes(1);

      await harness.controller.handleBackendEvent({
        backend: "codex",
        notification: {
          method: "item/completed",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            item: {
              id: "item-1",
              type: "agentMessage",
              text: "I am Codex.",
            },
          },
        },
      } satisfies AgentEvent);
      await harness.controller.handleBackendEvent({
        backend: "codex",
        notification: {
          method: "item/started",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            item: {
              id: "reasoning-1",
              type: "reasoning",
            },
          },
        },
      } satisfies AgentEvent);
      await vi.advanceTimersByTimeAsync(10_000);

      expect(harness.api.sendChatAction.mock.calls.length).toBeGreaterThan(1);

      await harness.controller.handleBackendEvent({
        backend: "codex",
        notification: {
          method: "turn/completed",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            turn: {
              id: "turn-1",
              status: "completed",
              output: [],
            },
          },
        },
      } satisfies AgentEvent);
      const callsAfterCompletion = harness.api.sendChatAction.mock.calls.length;
      await vi.advanceTimersByTimeAsync(10_000);

      expect(harness.api.sendChatAction).toHaveBeenCalledTimes(callsAfterCompletion);
    } finally {
      vi.useRealTimers();
    }
  });

  it("clears an existing webhook before starting local long polling", async () => {
    const api = createApi();
    api.getWebhookInfo.mockResolvedValueOnce({
      url: "https://example.com/telegram-webhook",
    });
    const adapter = new TelegramAdapter({
      api: api as unknown as TelegramBotApi,
      config: {
        channel: "telegram",
        botToken: "telegram-token",
        authorizedActorIds: [{ id: "42", displayName: "" }],
      },
      pollOnStart: false,
    });

    await adapter.start(async () => {});

    expect(api.deleteWebhook).toHaveBeenCalledWith({
      drop_pending_updates: false,
    }, expect.any(AbortSignal));
  });

  it("clears Telegram webhook on startup even when webhook info is empty", async () => {
    const api = createApi();
    api.getWebhookInfo.mockResolvedValueOnce({ url: "" });
    const adapter = new TelegramAdapter({
      api: api as unknown as TelegramBotApi,
      config: {
        channel: "telegram",
        botToken: "telegram-token",
        authorizedActorIds: [{ id: "42", displayName: "" }],
      },
      pollOnStart: false,
    });

    await adapter.start(async () => {});

    expect(api.deleteWebhook).toHaveBeenCalledWith({
      drop_pending_updates: false,
    }, expect.any(AbortSignal));
  });

  it("registers PwrAgent bot commands on startup", async () => {
    const api = createApi();
    const adapter = new TelegramAdapter({
      api: api as unknown as TelegramBotApi,
      config: {
        channel: "telegram",
        botToken: "telegram-token",
        authorizedActorIds: [{ id: "42", displayName: "" }],
      },
      pollOnStart: false,
    });

    await adapter.start(async () => {});

    expect(api.setMyCommands).toHaveBeenCalledWith({
      commands: [
        {
          command: "resume",
          description: "Resume or start a PwrAgent thread",
        },
        {
          command: "agent",
          description: "Choose or create a PwrAgent Agent",
        },
        {
          command: "new",
          description: "Start a new PwrAgent thread",
        },
        {
          command: "status",
          description: "Show the current PwrAgent binding",
        },
        {
          command: "todos",
          description: "Show open to-do cards for this thread",
        },
        {
          command: "continue",
          description: "Continue a Claude thread after its session was deleted",
        },
        {
          command: "detach",
          description: "Detach this chat from PwrAgent",
        },
        {
          command: "monitor",
          description: "Monitor recent PwrAgent threads",
        },
        {
          command: "schedule",
          description: "Schedule a message for this thread",
        },
        {
          command: "scheduled",
          description: "List or manage scheduled messages",
        },
        {
          command: "p",
          description: "Send a saved prompt to this thread",
        },
        {
          command: "help",
          description: "Show available PwrAgent commands",
        },
      ],
    }, expect.any(AbortSignal));
  });

  it("logs safe token diagnostics before Telegram startup", async () => {
    const api = createApi();
    const logger = {
      debug: vi.fn(),
      warn: vi.fn(),
    };
    const adapter = new TelegramAdapter({
      api: api as unknown as TelegramBotApi,
      config: {
        channel: "telegram",
        botToken: " 12345:test-token ",
        authorizedActorIds: [{ id: "42", displayName: "" }],
      },
      logger,
      pollOnStart: false,
    });

    await adapter.start(async () => {});

    expect(logger.debug).toHaveBeenCalledWith("telegram startup token diagnostics", {
      length: 18,
      trimmedLength: 16,
      hasColon: true,
      hasSurroundingWhitespace: true,
      hasAnyWhitespace: true,
      botIdLength: 5,
      botIdIsNumeric: true,
      secretLength: 10,
      secretPresent: true,
      matchesExpectedShape: true,
    });
    expect(JSON.stringify(logger.debug.mock.calls)).not.toContain("test-token");
  });

  it("logs Telegram startup HTTP status and token shape when getWebhookInfo fails", async () => {
    const api = createApi();
    const logger = {
      debug: vi.fn(),
      warn: vi.fn(),
    };
    const httpError = Object.assign(new Error("Network request for 'getWebhookInfo' failed!"), {
      name: "HttpError",
      error: {
        status: 502,
        statusText: "Bad Gateway",
      },
    });
    api.getWebhookInfo.mockRejectedValueOnce(httpError);
    const adapter = new TelegramAdapter({
      api: api as unknown as TelegramBotApi,
      config: {
        channel: "telegram",
        botToken: "bad token",
        authorizedActorIds: [{ id: "42", displayName: "" }],
      },
      logger,
      pollOnStart: false,
    });

    await expect(adapter.start(async () => {})).rejects.toThrow(httpError.message);

    expect(logger.warn).toHaveBeenCalledWith("telegram getWebhookInfo failed", {
      error: "Network request for 'getWebhookInfo' failed!",
      status: 502,
      statusText: "Bad Gateway",
      token: {
        length: 9,
        trimmedLength: 9,
        hasColon: false,
        hasSurroundingWhitespace: false,
        hasAnyWhitespace: true,
        botIdLength: 9,
        botIdIsNumeric: false,
        secretLength: 0,
        secretPresent: false,
        matchesExpectedShape: false,
      },
    });
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain("bad token");
  });

  it("edits target Telegram messages for managed surface updates", async () => {
    const api = createApi();
    const adapter = new TelegramAdapter({
      api: api as unknown as TelegramBotApi,
      config: {
        channel: "telegram",
        botToken: "telegram-token",
        authorizedActorIds: [{ id: "42", displayName: "" }],
      },
      now: () => 1000,
      pollOnStart: false,
    });

    const result = await adapter.deliver({
      audit: {
        actor: {
          platformUserId: "42",
        },
        channel: {
          channel: "telegram",
          conversation: {
            id: "777",
            kind: "dm",
          },
        },
        occurredAt: 1000,
      },
      createdAt: 1000,
      delivery: {
        mode: "update",
        fallback: "present_new",
      },
      id: "intent-update",
      kind: "confirmation",
      targetSurface: {
        channel: "telegram",
        id: "200",
        state: {
          opaque: {
            chatId: 777,
            messageId: 200,
          },
        },
      },
      title: "Updated",
      body: "This was edited.",
      actions: [],
    });

    expect(api.editMessageText).toHaveBeenCalledWith(
      expect.objectContaining({
        chat_id: 777,
        message_id: 200,
        text: expect.stringContaining("Updated"),
      }),
    );
    expect(api.sendMessage).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      outcome: "updated",
      surface: {
        id: "200",
      },
    });
  });

  it("clears Telegram inline keyboard when an update replaces markup without actions", async () => {
    const api = createApi();
    const adapter = new TelegramAdapter({
      api: api as unknown as TelegramBotApi,
      config: {
        channel: "telegram",
        botToken: "telegram-token",
        authorizedActorIds: [{ id: "42", displayName: "" }],
      },
      now: () => 1000,
    });

    await adapter.deliver({
      audit: {
        actor: {
          platformUserId: "42",
        },
        channel: {
          channel: "telegram",
          conversation: {
            id: "777",
            kind: "dm",
          },
        },
        occurredAt: 1000,
      },
      body: "No thread binding changed.",
      createdAt: 1000,
      delivery: {
        mode: "update",
        replaceMarkup: true,
      },
      id: "intent-clear-markup",
      kind: "confirmation",
      targetSurface: {
        channel: "telegram",
        id: "200",
        state: {
          opaque: {
            chatId: 777,
            messageId: 200,
          },
        },
      },
      title: "Resume cancelled",
      actions: [],
    });

    expect(api.editMessageText).toHaveBeenCalledWith(
      expect.objectContaining({
        chat_id: 777,
        message_id: 200,
        reply_markup: {
          inline_keyboard: [],
        },
        text: expect.stringContaining("Resume cancelled"),
      }),
    );
  });

  it("falls back to a new message when Telegram edit fails", async () => {
    const api = createApi();
    api.editMessageText.mockRejectedValueOnce(
      Object.assign(new Error("message is not editable anymore"), { error_code: 400 }),
    );
    let now = 1000;
    const adapter = new TelegramAdapter({
      api: api as unknown as TelegramBotApi,
      config: {
        channel: "telegram",
        botToken: "telegram-token",
        authorizedActorIds: [{ id: "42", displayName: "" }],
      },
      now: () => now,
      waitForReplyDelay: async (ms) => { now += ms; },
      pollOnStart: false,
    });

    const result = await adapter.deliver({
      audit: {
        actor: {
          platformUserId: "42",
        },
        channel: {
          channel: "telegram",
          conversation: {
            id: "777",
            kind: "dm",
          },
        },
        occurredAt: 1000,
      },
      createdAt: 1000,
      delivery: {
        mode: "update",
        fallback: "present_new",
      },
      id: "intent-update",
      kind: "confirmation",
      targetSurface: {
        channel: "telegram",
        id: "200",
        state: {
          opaque: {
            chatId: 777,
            messageId: 200,
          },
        },
      },
      title: "Updated",
      body: "This was reposted.",
      actions: [],
    });

    expect(api.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        chat_id: 777,
        text: expect.stringContaining("Updated"),
      }),
    );
    expect(result).toMatchObject({
      outcome: "presented_new",
      surface: {
        id: "200",
      },
    });
  });

  it("pins and unpins Telegram status surfaces when requested", async () => {
    const api = createApi();
    const adapter = new TelegramAdapter({
      api: api as unknown as TelegramBotApi,
      config: {
        channel: "telegram",
        botToken: "telegram-token",
        authorizedActorIds: [{ id: "42", displayName: "" }],
      },
      now: () => 1000,
      pollOnStart: false,
    });

    const pinResult = await adapter.deliver({
      audit: {
        actor: {
          platformUserId: "42",
        },
        channel: {
          channel: "telegram",
          conversation: {
            id: "777",
            kind: "dm",
          },
        },
        occurredAt: 1000,
      },
      createdAt: 1000,
      delivery: {
        pin: true,
      },
      id: "intent-status",
      kind: "status",
      status: "idle",
      text: "Binding: active",
    });

    expect(api.pinChatMessage).toHaveBeenCalledWith({
      chat_id: 777,
      disable_notification: true,
      message_id: 200,
    });
    expect(pinResult.outcome).toBe("pinned");

    const unpinResult = await adapter.deliver({
      createdAt: 1000,
      delivery: {
        unpin: true,
      },
      id: "intent-dismiss",
      kind: "dismiss",
      reason: "detached",
      targetSurface: {
        channel: "telegram",
        id: "200",
        state: {
          opaque: {
            chatId: 777,
            messageId: 200,
          },
        },
      },
    });

    expect(api.unpinChatMessage).toHaveBeenCalledWith({
      chat_id: 777,
      message_id: 200,
    });
    expect(unpinResult.outcome).toBe("unpinned");
  });

  it("resolves callback handles and acknowledges callback queries", async () => {
    const harness = await createControllerHarness();

    await harness.adapter.start((event) => harness.controller.handleInboundEvent(event));
    await harness.adapter.handleUpdate({
      update_id: 1,
      message: {
        chat: {
          id: 777,
          type: "private",
        },
        from: {
          id: 42,
          is_bot: false,
        },
        message_id: 100,
        text: "/resume",
      },
    });
    const callbackData =
      harness.api.sendMessage.mock.calls.at(-1)?.[0].reply_markup?.inline_keyboard[0]?.[0]
        ?.callback_data ?? "";

    await harness.adapter.handleUpdate({
      callback_query: {
        data: callbackData,
        from: {
          id: 42,
          is_bot: false,
        },
        id: "callback-1",
        message: {
          chat: {
            id: 777,
            type: "private",
          },
          message_id: 101,
        },
      },
      update_id: 2,
    });

    expect(harness.api.answerCallbackQuery).toHaveBeenCalledWith({
      callback_query_id: "callback-1",
    });
    await expect(
      harness.store.findActiveBindingForChannel({
        channel: "telegram",
        conversation: {
          id: "777",
          kind: "dm",
        },
      }),
    ).resolves.toMatchObject({
      backend: "codex",
      threadId: "thread-1",
    });
  });

  it("routes a persisted Telegram status Stop button after controller restart", async () => {
    const harness = await createControllerHarness();

    await harness.adapter.start((event) => harness.controller.handleInboundEvent(event));
    await harness.adapter.handleUpdate({
      update_id: 1,
      message: {
        chat: {
          id: 777,
          type: "private",
        },
        from: {
          id: 42,
          is_bot: false,
        },
        message_id: 100,
        text: "/resume",
      },
    });
    const bindCallbackData =
      harness.api.sendMessage.mock.calls.at(-1)?.[0].reply_markup?.inline_keyboard[0]?.[0]
        ?.callback_data ?? "";
    await harness.adapter.handleUpdate({
      callback_query: {
        data: bindCallbackData,
        from: {
          id: 42,
          is_bot: false,
        },
        id: "callback-bind",
        message: {
          chat: {
            id: 777,
            type: "private",
          },
          message_id: 101,
        },
      },
      update_id: 2,
    });

    await harness.adapter.handleUpdate({
      update_id: 3,
      message: {
        chat: {
          id: 777,
          type: "private",
        },
        from: {
          id: 42,
          is_bot: false,
        },
        message_id: 102,
        text: "start work",
      },
    });

    const stopCallbackData =
      harness.api.editMessageText.mock.calls.at(-1)?.[0].reply_markup
        ?.inline_keyboard.flat()
        .find((button: { text?: string }) => button.text === "Stop")
        ?.callback_data ?? "";
    expect(stopCallbackData).toMatch(/^tg:/);

    const restartedInterruptTurn = vi.fn(
      async (request: InterruptTurnRequest) => request,
    );
    const restartedController = new MessagingController({
      adapter: harness.adapter,
      authorizedActorIds: ["42"],
      backend: {
        getNavigationSnapshot: async () => buildNavigationSnapshot(),
        ...boundedMessagingNavigation(buildNavigationSnapshot),
        getThreadAdmissionState: async () => ({
          thread: buildNavigationSnapshot().threads[0],
        }),
        interruptTurn: restartedInterruptTurn,
        startTurn: async (request: StartTurnRequest) => ({
          backend: request.backend,
          threadId: request.threadId,
          turnId: "turn-1",
        }),
      },
      inputDebounceMs: 0,
      now: () => 1000,
      store: harness.store,
    });
    await harness.adapter.start((event) =>
      restartedController.handleInboundEvent(event),
    );

    await harness.adapter.handleUpdate({
      callback_query: {
        data: stopCallbackData,
        from: {
          id: 42,
          is_bot: false,
        },
        id: "callback-stop-after-restart",
        message: {
          chat: {
            id: 777,
            type: "private",
          },
          message_id: 101,
        },
      },
      update_id: 4,
    });

    expect(restartedInterruptTurn).toHaveBeenCalledWith({
      backend: "codex",
      threadId: "thread-1",
      turnId: "turn-1",
    });
  });

  it("edits the topic resume picker when a thread is selected", async () => {
    const harness = await createControllerHarness();

    await harness.adapter.start((event) => harness.controller.handleInboundEvent(event));
    await harness.adapter.handleUpdate({
      update_id: 1,
      message: {
        chat: {
          id: -100777,
          title: "PwrAgent",
          type: "supergroup",
        },
        date: 1,
        from: {
          first_name: "Ada",
          id: 42,
          is_bot: false,
        },
        message_id: 100,
        message_thread_id: 55,
        text: "/resume",
      },
    });
    const callbackData =
      harness.api.sendMessage.mock.calls.at(-1)?.[0].reply_markup?.inline_keyboard[0]?.[0]
        ?.callback_data ?? "";

    await harness.adapter.handleUpdate({
      callback_query: {
        data: callbackData,
        from: {
          id: 42,
          is_bot: false,
        },
        id: "callback-1",
        message: {
          chat: {
            id: -100777,
            title: "PwrAgent",
            type: "supergroup",
          },
          message_id: 200,
          message_thread_id: 55,
        },
      },
      update_id: 2,
    });

    expect(harness.api.editMessageText).toHaveBeenCalledWith(
      expect.objectContaining({
        chat_id: -100777,
        message_id: 200,
        message_thread_id: 55,
        reply_markup: {
          inline_keyboard: [],
        },
        text: expect.stringContaining("Thread bound"),
      }),
    );
  });

  it("resolves persisted callback handles after adapter restart", async () => {
    const harness = await createControllerHarness();

    await harness.adapter.start((event) => harness.controller.handleInboundEvent(event));
    await harness.adapter.handleUpdate({
      update_id: 1,
      message: {
        chat: {
          id: 777,
          type: "private",
        },
        from: {
          id: 42,
          is_bot: false,
        },
        message_id: 100,
        text: "/resume",
      },
    });
    const callbackData =
      harness.api.sendMessage.mock.calls.at(-1)?.[0].reply_markup?.inline_keyboard[0]?.[0]
        ?.callback_data ?? "";
    const restartedAdapter = new TelegramAdapter({
      api: harness.api as unknown as TelegramBotApi,
      config: {
        channel: "telegram",
        botToken: "telegram-token",
        authorizedActorIds: [{ id: "42", displayName: "" }],
      },
      now: () => 1000,
      pollOnStart: false,
      store: harness.store,
    });
    await restartedAdapter.start((event) => harness.controller.handleInboundEvent(event));

    await restartedAdapter.handleUpdate({
      callback_query: {
        data: callbackData,
        from: {
          id: 42,
          is_bot: false,
        },
        id: "callback-1",
        message: {
          chat: {
            id: 777,
            type: "private",
          },
          message_id: 101,
        },
      },
      update_id: 2,
    });

    await expect(
      harness.store.findActiveBindingForChannel({
        channel: "telegram",
        conversation: {
          id: "777",
          kind: "dm",
        },
      }),
    ).resolves.toMatchObject({
      backend: "codex",
      threadId: "thread-1",
    });
  });

  it("routes free-form text from a persisted binding by stable Telegram user id", async () => {
    const harness = await createControllerHarness();

    await harness.store.upsertBinding({
      id: "binding:telegram:dm:777:codex:thread-1",
      authorizedActorIds: ["42"],
      backend: "codex",
      channel: {
        channel: "telegram",
        conversation: {
          id: "777",
          kind: "dm",
        },
      },
      createdAt: 1000,
      threadId: "thread-1",
      updatedAt: 1000,
    });
    await harness.adapter.start((event) => harness.controller.handleInboundEvent(event));
    await harness.adapter.handleUpdate({
      update_id: 3,
      message: {
        chat: {
          id: 777,
          type: "private",
        },
        from: {
          id: 42,
          is_bot: false,
          username: "new_username",
        },
        message_id: 102,
        text: "run the focused tests",
      },
    });

    expect(harness.startTurn).toHaveBeenCalledWith(expect.objectContaining({
      backend: "codex",
      input: [
        {
          text: "run the focused tests",
          type: "text",
        },
      ],
      messageOrigin: {
        kind: "messaging",
        fullAccessCleared: true,
        messaging: {
          actor: {
            platformUserId: "42",
            username: "new_username",
          },
          platform: "telegram",
          sourceUrl: "https://t.me/pwragentbot",
          surface: {
            id: "777",
            kind: "dm",
          },
        },
      },
      threadId: "thread-1",
    }));
  });

  it("links private Telegram messages to the bot when the actor has no username", async () => {
    const events: MessagingInboundEvent[] = [];
    const adapter = new TelegramAdapter({
      api: createApi() as unknown as TelegramBotApi,
      config: {
        channel: "telegram",
        botToken: "telegram-token",
        authorizedActorIds: [{ id: "42", displayName: "" }],
      },
      pollOnStart: false,
    });

    await adapter.start(async (event) => {
      events.push(event);
    });
    await adapter.handleUpdate({
      update_id: 4,
      message: {
        chat: {
          id: 777,
          type: "private",
        },
        from: {
          id: 42,
          is_bot: false,
        },
        message_id: 103,
        text: "show status",
      },
    });

    expect(events.at(-1)).toMatchObject({
      kind: "text",
      sourceUrl: "https://t.me/pwragentbot",
      text: "show status",
    });
  });

  it("drops matching usernames with different Telegram numeric ids before controller dispatch", async () => {
    const harness = await createControllerHarness();

    await harness.adapter.start((event) => harness.controller.handleInboundEvent(event));
    await harness.adapter.handleUpdate({
      update_id: 4,
      message: {
        chat: {
          id: 777,
          type: "private",
        },
        from: {
          id: 99,
          is_bot: false,
          username: "mutable_username",
        },
        message_id: 103,
        text: "/resume",
      },
    });

    expect(harness.getNavigationSnapshot).not.toHaveBeenCalled();
    expect(harness.api.sendMessage).not.toHaveBeenCalled();
  });

  it.each([
    ["secret.txt", "text/plain"],
    ["archive.zip", "application/zip"],
    ["unknown.bin", "application/octet-stream"],
  ])("admits an original document %s without downloading before controller authorization", async (filename, mimeType) => {
    const events: MessagingInboundEvent[] = [];
    const api = createApi();
    const adapter = new TelegramAdapter({
      api: api as unknown as TelegramBotApi,
      config: {
        channel: "telegram",
        botToken: "telegram-token",
        authorizedActorIds: [{ id: "42", displayName: "" }],
      },
      pollOnStart: false,
    });

    await adapter.start(async (event) => {
      events.push(event);
    });
    await adapter.handleUpdate({
      update_id: 5,
      message: {
        chat: {
          id: 777,
          type: "private",
        },
        document: {
          file_id: "file-1",
          file_name: filename,
          mime_type: mimeType,
        },
        from: {
          id: 42,
          is_bot: false,
        },
        message_id: 104,
      },
    });

    expect(events.at(-1)).toMatchObject({
      disposition: "available",
      kind: "media",
      attachments: [
        expect.objectContaining({
          disposition: "available",
          kind: "file",
          name: filename,
        }),
      ],
      media: {
        name: filename,
      },
    });
    expect(api.getFile).not.toHaveBeenCalled();
  });

  it("links inbound Telegram forum messages to their exact private post", async () => {
    const events: MessagingInboundEvent[] = [];
    const adapter = new TelegramAdapter({
      api: createApi() as unknown as TelegramBotApi,
      config: {
        channel: "telegram",
        botToken: "telegram-token",
        authorizedActorIds: [{ id: "42", displayName: "" }],
        authorizedSupergroupIds: [{ id: "-100123", displayName: "Ops" }],
      },
      pollOnStart: false,
    });

    await adapter.start(async (event) => {
      events.push(event);
    });
    await adapter.handleUpdate({
      update_id: 6,
      message: {
        chat: {
          id: -100123,
          is_forum: true,
          title: "Ops",
          type: "supergroup",
        },
        from: {
          id: 42,
          is_bot: false,
        },
        is_topic_message: true,
        message_id: 107,
        message_thread_id: 77,
        text: "Investigate the alert",
      },
    });

    expect(events).toEqual([
      expect.objectContaining({
        kind: "text",
        sourceUrl: "https://t.me/c/123/107?thread=77",
        text: "Investigate the alert",
      }),
    ]);
  });

  it("ignores Telegram pin service messages", async () => {
    const events: MessagingInboundEvent[] = [];
    const api = createApi();
    const adapter = new TelegramAdapter({
      api: api as unknown as TelegramBotApi,
      config: {
        channel: "telegram",
        botToken: "telegram-token",
        authorizedActorIds: [{ id: "42", displayName: "" }],
      },
      pollOnStart: false,
    });

    await adapter.start(async (event) => {
      events.push(event);
    });
    await adapter.handleUpdate({
      update_id: 6,
      message: {
        chat: {
          id: 777,
          type: "private",
        },
        from: {
          id: 42,
          is_bot: false,
        },
        message_id: 105,
        pinned_message: {
          chat: {
            id: 777,
            type: "private",
          },
          from: {
            first_name: "Claw",
            id: 8378950683,
            is_bot: true,
            username: "fixtureuser_bot",
          },
          message_id: 104,
          text: "Binding: Thread one",
        },
      },
    });

    expect(events).toEqual([]);
  });

  it("ignores Telegram forum topic rename service messages", async () => {
    const events: MessagingInboundEvent[] = [];
    const api = createApi();
    const logger = {
      debug: vi.fn(),
      info: vi.fn(),
    };
    const adapter = new TelegramAdapter({
      api: api as unknown as TelegramBotApi,
      config: {
        channel: "telegram",
        botToken: "telegram-token",
        authorizedActorIds: [{ id: "42", displayName: "" }],
      },
      logger,
      pollOnStart: false,
    });

    await adapter.start(async (event) => {
      events.push(event);
    });
    await adapter.handleUpdate({
      update_id: 7,
      message: {
        chat: {
          id: -100777,
          title: "PwrAgent topics",
          type: "supergroup",
        },
        forum_topic_edited: {
          name: "Renamed topic",
        },
        from: {
          first_name: "Ada",
          id: 42,
          is_bot: false,
        },
        message_id: 106,
        message_thread_id: 12,
      },
    });

    expect(events).toEqual([]);
    expect(logger.info).toHaveBeenCalledWith(
      "telegram inbound ignored service message",
      {
        chatId: -100777,
        messageId: 106,
        messageThreadId: 12,
        reason: "forum_topic_edited",
        updateId: 7,
      },
    );
  });

  it("preserves Telegram General topic id in opaque routing state", async () => {
    const events: MessagingInboundEvent[] = [];
    const api = createApi();
    const adapter = new TelegramAdapter({
      api: api as unknown as TelegramBotApi,
      config: {
        channel: "telegram",
        botToken: "telegram-token",
        authorizedActorIds: [{ id: "42", displayName: "" }],
        authorizedSupergroupIds: [{ id: "-1003711601984", displayName: "PwrDrvr" }],
      },
      pollOnStart: false,
    });

    await adapter.start(async (event) => {
      events.push(event);
    });
    await adapter.handleUpdate({
      update_id: 7,
      message: {
        chat: {
          id: -1003711601984,
          is_forum: true,
          title: "PwrDrvr",
          type: "supergroup",
        },
        from: {
          first_name: "Ada",
          id: 42,
          is_bot: false,
        },
        message_id: 106,
        text: "/status",
      },
    });

    expect(events).toEqual([
      expect.objectContaining({
        kind: "command",
        channel: {
          channel: "telegram",
          conversation: {
            id: "-1003711601984",
            kind: "channel",
            title: "PwrDrvr",
          },
        },
        routingState: {
          opaque: {
            chatId: -1003711601984,
            messageThreadId: 1,
          },
        },
      }),
    ]);
  });

  it("ignores Telegram messages authored by the configured bot", async () => {
    const events: MessagingInboundEvent[] = [];
    const api = createApi();
    const adapter = new TelegramAdapter({
      api: api as unknown as TelegramBotApi,
      config: {
        channel: "telegram",
        botToken: "8378950683:telegram-token",
        authorizedActorIds: [{ id: "42", displayName: "" }],
      },
      pollOnStart: false,
    });

    await adapter.start(async (event) => {
      events.push(event);
    });
    await adapter.handleUpdate({
      update_id: 8,
      message: {
        chat: {
          id: 777,
          type: "private",
        },
        from: {
          first_name: "Claw",
          id: 8378950683,
          is_bot: true,
          username: "fixtureuser_bot",
        },
        message_id: 107,
        text: "Binding: Thread one",
      },
    });

    expect(events).toEqual([]);
  });

  it("drops Telegram messages authored by unauthorized bot users", async () => {
    const events: MessagingInboundEvent[] = [];
    const api = createApi();
    const adapter = new TelegramAdapter({
      api: api as unknown as TelegramBotApi,
      config: {
        channel: "telegram",
        botToken: "8378950683:telegram-token",
        authorizedActorIds: [{ id: "42", displayName: "" }],
      },
      pollOnStart: false,
    });

    await adapter.start(async (event) => {
      events.push(event);
    });
    await adapter.handleUpdate({
      update_id: 9,
      message: {
        chat: {
          id: 777,
          type: "private",
        },
        from: {
          first_name: "Other Bot",
          id: 12345,
          is_bot: true,
          username: "other_bot",
        },
        message_id: 108,
        text: "hello from another bot",
      },
    });

    expect(events).toHaveLength(0);
  });

  it("sends image message intents through sendPhoto", async () => {
    const api = createApi();
    const adapter = new TelegramAdapter({
      api: api as unknown as TelegramBotApi,
      config: {
        channel: "telegram",
        botToken: "telegram-token",
        authorizedActorIds: [{ id: "42", displayName: "" }],
      },
      now: () => 1000,
      pollOnStart: false,
    });

    await adapter.deliver({
      audit: {
        actor: {
          platformUserId: "42",
        },
        channel: {
          channel: "telegram",
          conversation: {
            id: "777",
            kind: "dm",
          },
        },
        occurredAt: 1000,
      },
      createdAt: 1000,
      id: "intent-image",
      kind: "message",
      parts: [
        {
          type: "image",
          url: "https://example.com/image.png",
        },
        {
          markdown: "plain",
          text: "Rendered image",
          type: "text",
        },
      ],
    });

    expect(api.sendPhoto).toHaveBeenCalledWith(
      expect.objectContaining({
        caption: "Rendered image",
        chat_id: 777,
        photo: "https://example.com/image.png",
      }),
    );
  });

  it("uploads data URL image message intents through sendPhoto", async () => {
    const api = createApi();
    const adapter = new TelegramAdapter({
      api: api as unknown as TelegramBotApi,
      config: {
        channel: "telegram",
        botToken: "telegram-token",
        authorizedActorIds: [{ id: "42", displayName: "" }],
      },
      now: () => 1000,
      pollOnStart: false,
    });

    await adapter.deliver({
      audit: {
        actor: {
          platformUserId: "42",
        },
        channel: {
          channel: "telegram",
          conversation: {
            id: "777",
            kind: "dm",
          },
        },
        occurredAt: 1000,
      },
      createdAt: 1000,
      id: "intent-data-image",
      kind: "message",
      parts: [
        {
          type: "image",
          url: "data:image/png;base64,AQID",
        },
        {
          markdown: "plain",
          text: "Rendered image",
          type: "text",
        },
      ],
    });

    expect(api.sendPhoto).toHaveBeenCalledWith(
      expect.objectContaining({
        caption: "Rendered image",
        chat_id: 777,
        filename: "assistant-image.png",
        photo: new Uint8Array([1, 2, 3]),
      }),
    );
  });

  it("sends file message intents through sendDocument", async () => {
    const api = createApi();
    const adapter = new TelegramAdapter({
      api: api as unknown as TelegramBotApi,
      config: {
        channel: "telegram",
        botToken: "telegram-token",
        authorizedActorIds: [{ id: "42", displayName: "" }],
      },
      now: () => 1000,
      pollOnStart: false,
    });
    const data = new Uint8Array([1, 2, 3]);

    await adapter.deliver({
      audit: {
        actor: {
          platformUserId: "42",
        },
        channel: {
          channel: "telegram",
          conversation: {
            id: "777",
            kind: "dm",
          },
        },
        occurredAt: 1000,
      },
      createdAt: 1000,
      id: "intent-file",
      kind: "message",
      parts: [
        {
          markdown: "plain",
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
    });

    expect(api.sendDocument).toHaveBeenCalledWith(
      expect.objectContaining({
        caption: "Generated log",
        chat_id: 777,
        document: data,
        filename: "streaming-logs.txt",
      }),
    );
    expect(api.sendMessage).not.toHaveBeenCalled();
  });
});

async function createControllerHarness(): Promise<{
  adapter: TelegramAdapter;
  api: ReturnType<typeof createApi>;
  controller: MessagingController;
  getNavigationSnapshot: ReturnType<typeof vi.fn>;
  startTurn: ReturnType<typeof vi.fn>;
  store: MessagingStore;
}> {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "pwragent-telegram-"));
  tempDirs.push(tempDir);
  const store = new MessagingStore(path.join(tempDir, "messaging-state.json"));
  const api = createApi();
  const getNavigationSnapshot = vi.fn(async () => buildNavigationSnapshot());
  const startTurn = vi.fn(async (request: StartTurnRequest) => ({
    backend: request.backend,
    threadId: request.threadId,
    turnId: "turn-1",
  }));
  let adapterNow = 1000;
  const adapter = new TelegramAdapter({
    api: api as unknown as TelegramBotApi,
    config: {
      channel: "telegram",
      botToken: "telegram-token",
      authorizedActorIds: [{ id: "42", displayName: "" }],
      authorizedSupergroupIds: [{ id: "-100777", displayName: "PwrAgent" }],
    },
    now: () => adapterNow,
    waitForReplyDelay: async (ms) => { adapterNow += ms; },
    pollOnStart: false,
    store,
  });
  const controller = new MessagingController({
    adapter,
    authorizedActorIds: ["42"],
    backend: {
      getNavigationSnapshot,
      ...boundedMessagingNavigation(buildNavigationSnapshot),
      getThreadAdmissionState: async () => ({
        thread: buildNavigationSnapshot().threads[0],
      }),
      startTurn,
    },
    inputDebounceMs: 0,
    now: () => 1000,
    store,
  });

  return {
    adapter,
    api,
    controller,
    getNavigationSnapshot,
    startTurn,
    store,
  };
}

function createApi(overrides?: Partial<{
  answerCallbackQuery: ReturnType<typeof vi.fn>;
  deleteWebhook: ReturnType<typeof vi.fn>;
  editForumTopic: ReturnType<typeof vi.fn>;
  editMessageText: ReturnType<typeof vi.fn>;
  getMe: ReturnType<typeof vi.fn>;
  getWebhookInfo: ReturnType<typeof vi.fn>;
  getFile: ReturnType<typeof vi.fn>;
  pinChatMessage: ReturnType<typeof vi.fn>;
  sendChatAction: ReturnType<typeof vi.fn>;
  sendDocument: ReturnType<typeof vi.fn>;
  sendMessage: ReturnType<typeof vi.fn>;
  sendPhoto: ReturnType<typeof vi.fn>;
  setMyCommands: ReturnType<typeof vi.fn>;
  unpinChatMessage: ReturnType<typeof vi.fn>;
}>): {
  answerCallbackQuery: ReturnType<typeof vi.fn>;
  deleteWebhook: ReturnType<typeof vi.fn>;
  editForumTopic: ReturnType<typeof vi.fn>;
  editMessageText: ReturnType<typeof vi.fn>;
  getMe: ReturnType<typeof vi.fn>;
  getWebhookInfo: ReturnType<typeof vi.fn>;
  getFile: ReturnType<typeof vi.fn>;
  pinChatMessage: ReturnType<typeof vi.fn>;
  sendChatAction: ReturnType<typeof vi.fn>;
  sendDocument: ReturnType<typeof vi.fn>;
  sendMessage: ReturnType<typeof vi.fn>;
  sendPhoto: ReturnType<typeof vi.fn>;
  setMyCommands: ReturnType<typeof vi.fn>;
  unpinChatMessage: ReturnType<typeof vi.fn>;
} {
  return {
    answerCallbackQuery: vi.fn(async () => true),
    deleteWebhook: vi.fn(async () => true),
    editForumTopic: vi.fn(async (_request: TelegramEditForumTopicRequest) => true),
    editMessageText: vi.fn(async (request: TelegramEditMessageTextRequest) => ({
      chat: {
        id: Number(request.chat_id),
        type: "private",
      },
      message_id: request.message_id,
    })),
    getMe: vi.fn(async () => ({ id: 100, is_bot: true, username: "PwrAgentBot" })),
    getWebhookInfo: vi.fn(async () => ({ url: "" })),
    getFile: vi.fn(async () => ({ file_path: "documents/streaming-logs.txt" })),
    pinChatMessage: vi.fn(async (_request: TelegramPinChatMessageRequest) => true),
    sendChatAction: vi.fn(async (_request: TelegramSendChatActionRequest) => true),
    sendDocument: vi.fn(async (request: TelegramSendDocumentRequest) => ({
      chat: {
        id: Number(request.chat_id),
        type: "private",
      },
      message_id: 202,
    })),
    sendMessage: vi.fn(async (request: TelegramSendMessageRequest) => ({
      chat: {
        id: Number(request.chat_id),
        type: "private",
      },
      message_id: 200,
    })),
    sendPhoto: vi.fn(async (request: TelegramSendPhotoRequest) => ({
      chat: {
        id: Number(request.chat_id),
        type: "private",
      },
      message_id: 201,
    })),
    setMyCommands: vi.fn(async () => true),
    unpinChatMessage: vi.fn(async (_request: TelegramUnpinChatMessageRequest) => true),
    ...overrides,
  };
}

function deferred<T>(): {
  promise: Promise<T>;
  reject: (error: unknown) => void;
  resolve: (value: T) => void;
} {
  let reject!: (error: unknown) => void;
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((promiseResolve, promiseReject) => {
    resolve = promiseResolve;
    reject = promiseReject;
  });
  return {
    promise,
    reject,
    resolve,
  };
}

function buildNavigationSnapshot(): NavigationSnapshot {
  return {
    backend: "all",
    directories: [],
    fetchedAt: 1000,
    inboxThreadKeys: [],
    launchpadDefaults: {
      backend: "codex",
      executionMode: "default",
    },
    threads: [
      {
        id: "thread-1",
        inbox: {
          inInbox: false,
        },
        linkedDirectories: [],
        source: "codex",
        title: "Thread one",
        titleSource: "explicit",
      },
      {
        id: "thread-2",
        inbox: {
          inInbox: false,
        },
        linkedDirectories: [],
        source: "codex",
        title: "Thread two",
        titleSource: "explicit",
      },
    ],
    unchanged: false,
  };
}
