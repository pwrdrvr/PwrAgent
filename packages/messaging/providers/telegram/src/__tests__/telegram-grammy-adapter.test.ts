import { afterEach, describe, expect, it, vi } from "vitest";
import fc from "fast-check";
import { InputFile } from "grammy";
import {
  adaptGrammyBot,
  TelegramAdapter,
  type TelegramEditMessageTextRequest,
  type TelegramGrammyBotLike,
  type TelegramBotApi,
  type TelegramPinChatMessageRequest,
  type TelegramSendChatActionRequest,
  type TelegramSendDocumentRequest,
  type TelegramSendMessageRequest,
  type TelegramSendRichMessageRequest,
  type TelegramSendPhotoRequest,
  type TelegramUnpinChatMessageRequest,
} from "../telegram-adapter.ts";
import {
  MESSAGING_CALLBACK_HANDLE_TTL_MS,
  type MessagingApprovalIntent,
  type MessagingCallbackHandleRecord,
  type MessagingCallbackHandleStore,
  type MessagingInboundEvent,
  type MessagingRejectedInboundEvent,
  type MessagingStatusIntent,
  type MessagingStreamUpdateIntent,
} from "@pwragent/messaging-interface";

describe("adaptGrammyBot", () => {
  it("uploads rich media through grammY InputFile for both sends and edits", async () => {
    const grammyBot = createGrammyBot();
    grammyBot.api.sendRichMessage = vi.fn(async () => ({ chat: { id: 42, type: "private" as const }, message_id: 9 }));
    const bot = adaptGrammyBot(grammyBot);
    const rich = {
      html: '<img src="tg://photo?id=photo"/><tg-document src="tg://document?id=file"></tg-document>',
      media: [
        { id: "photo", media: { type: "photo" as const, media: new Uint8Array([1, 2]), filename: "screenshot.png" } },
        { id: "file", media: { type: "document" as const, media: new Uint8Array([3, 4]), filename: "report.csv" } },
        { id: "remote", media: { type: "photo" as const, media: "https://example.com/chart.png" } },
      ],
    };
    await bot.api.sendRichMessage!({ chat_id: 42, rich_message: rich });
    await bot.api.editMessageText({ chat_id: 42, message_id: 9, text: "Fallback", rich_message: rich });
    for (const request of [grammyBot.api.sendRichMessage.mock.calls[0]?.[1], grammyBot.api.editMessageText.mock.calls[0]?.[2]]) {
      expect(request).toMatchObject({ html: rich.html });
      const media = (request as { media: Array<{ media: { media: unknown } }> }).media;
      expect(media[0]?.media.media).toBeInstanceOf(InputFile);
      expect(media[0]?.media.media).toMatchObject({ filename: "screenshot.png" });
      expect(media[1]?.media.media).toBeInstanceOf(InputFile);
      expect(media[1]?.media.media).toMatchObject({ filename: "report.csv" });
      expect(media[2]?.media.media).toBe("https://example.com/chart.png");
    }
  });

  it("maps object-shaped adapter calls to grammY positional API calls", async () => {
    const grammyBot = createGrammyBot();
    const bot = adaptGrammyBot(grammyBot);

    await bot.api.setMyCommands({
      commands: [
        {
          command: "resume",
          description: "Resume or start a PwrAgent thread",
        },
      ],
    });
    await bot.api.sendMessage({
      chat_id: 42,
      disable_web_page_preview: true,
      parse_mode: "HTML",
      text: "Choose a thread",
    });
    await bot.api.sendRichMessage!({
      chat_id: 42,
      message_thread_id: 9,
      disable_notification: true,
      reply_parameters: { message_id: 200 },
      rich_message: { html: "<h1>Stats</h1>" },
    });
    await bot.api.createForumTopic({
      chat_id: 42,
      name: "Thread topic",
    });
    await bot.api.closeForumTopic({
      chat_id: 42,
      message_thread_id: 9,
    });
    await bot.api.reopenForumTopic({
      chat_id: 42,
      message_thread_id: 9,
    });
    await bot.api.deleteForumTopic({
      chat_id: 42,
      message_thread_id: 9,
    });
    await bot.api.deleteMessage!({ chat_id: 42, message_id: 8 });
    await bot.api.getChatMember(42, 123);
    await bot.api.editMessageText({
      chat_id: 42,
      message_id: 7,
      parse_mode: "HTML",
      text: "Binding active",
    });
    await bot.api.editMessageText({
      chat_id: 42,
      message_id: 7,
      text: "Readable API fallback",
      rich_message: { html: "<h1>Stats</h1>" },
    });
    await bot.api.editForumTopic({
      chat_id: 42,
      message_thread_id: 9,
      name: "Thread one",
    });
    await bot.api.sendPhoto({
      caption: "image",
      chat_id: 42,
      photo: "https://example.com/image.png",
    });
    await bot.api.sendDocument({
      caption: "file",
      chat_id: 42,
      document: new Uint8Array([1, 2, 3]),
      filename: "streaming-logs.txt",
    });
    await bot.api.answerCallbackQuery({
      callback_query_id: "callback-1",
      text: "Done",
    });
    await bot.api.pinChatMessage({
      chat_id: 42,
      disable_notification: true,
      message_id: 7,
    });
    await bot.api.sendChatAction({
      action: "typing",
      chat_id: 42,
      message_thread_id: 9,
    });
    await bot.api.unpinChatMessage({
      chat_id: 42,
      message_id: 7,
    });

    expect(grammyBot.api.setMyCommands).toHaveBeenCalledWith([
      {
        command: "resume",
        description: "Resume or start a PwrAgent thread",
      },
    ], undefined, undefined);
    expect(grammyBot.api.sendMessage).toHaveBeenCalledWith(
      42,
      "Choose a thread",
      {
        disable_web_page_preview: true,
        parse_mode: "HTML",
      },
    );
    expect(grammyBot.api.sendRichMessage).toHaveBeenCalledWith(
      42,
      { html: "<h1>Stats</h1>" },
      { message_thread_id: 9, disable_notification: true, reply_parameters: { message_id: 200 } },
    );
    expect(grammyBot.api.createForumTopic).toHaveBeenCalledWith(
      42,
      "Thread topic",
    );
    expect(grammyBot.api.closeForumTopic).toHaveBeenCalledWith(42, 9);
    expect(grammyBot.api.reopenForumTopic).toHaveBeenCalledWith(42, 9);
    expect(grammyBot.api.deleteForumTopic).toHaveBeenCalledWith(42, 9);
    expect(grammyBot.api.deleteMessage).toHaveBeenCalledWith(42, 8);
    expect(grammyBot.api.getChatMember).toHaveBeenCalledWith(42, 123);
    expect(grammyBot.api.editMessageText).toHaveBeenCalledWith(
      42,
      7,
      "Binding active",
      {
        parse_mode: "HTML",
      },
    );
    expect(grammyBot.api.editForumTopic).toHaveBeenCalledWith(
      42,
      9,
      {
        name: "Thread one",
      },
    );
    expect(grammyBot.api.sendPhoto).toHaveBeenCalledWith(
      42,
      "https://example.com/image.png",
      {
        caption: "image",
      },
    );
    expect(grammyBot.api.sendDocument).toHaveBeenCalledWith(
      42,
      expect.objectContaining({
        filename: "streaming-logs.txt",
      }),
      {
        caption: "file",
      },
    );
    expect(grammyBot.api.answerCallbackQuery).toHaveBeenCalledWith("callback-1", {
      text: "Done",
    });
    expect(grammyBot.api.editMessageText).toHaveBeenCalledWith(42, 7, { html: "<h1>Stats</h1>" }, {});
    expect(grammyBot.api.pinChatMessage).toHaveBeenCalledWith(42, 7, {
      disable_notification: true,
    });
    expect(grammyBot.api.sendChatAction).toHaveBeenCalledWith(42, "typing", {
      message_thread_id: 9,
    });
    expect(grammyBot.api.unpinChatMessage).toHaveBeenCalledWith(42, 7, {});
  });
});

describe("TelegramAdapter rich messages", () => {
  const adapters: TelegramAdapter[] = [];
  afterEach(async () => {
    await Promise.all(adapters.splice(0).map((adapter) => adapter.stop()));
    vi.useRealTimers();
  });
  const markdown = "# Downloads\n\n| Asset | Count |\n| --- | ---: |\n| ZIP | **177** |\n\n- [x] Reported";
  const intent = {
    id: "stats", kind: "message" as const, createdAt: 1,
    role: "assistant" as const,
    parts: [{ type: "text" as const, text: markdown, markdown: "markdown" as const }],
    audit: {
      actor: { platformUserId: "42" },
      channel: {
        channel: "telegram" as const,
        conversation: { id: "77", kind: "topic" as const, parentId: "-100123" },
      },
      occurredAt: 1,
    },
  };

  function harness(
    now?: () => number,
    advance?: (ms: number) => void | Promise<void>,
  ) {
    let clock = 1000;
    const api = fakeTelegramApi();
    const send = vi.spyOn(api, "sendMessage");
    const edit = vi.spyOn(api, "editMessageText");
    const rich = vi.fn(async (_request: TelegramSendRichMessageRequest) => ({
      chat: { id: -100123, type: "supergroup" as const }, message_id: 300,
    }));
    api.sendRichMessage = rich;
    const store = fakeCallbackStore();
    const adapter = new TelegramAdapter({
      api,
      config: { botToken: "test-token", channel: "telegram", authorizedActorIds: [], streamingResponses: true },
      now: now ?? (() => clock),
      waitForReplyDelay: async (ms) => {
        if (advance) await advance(ms);
        else if (now) vi.setSystemTime(Date.now() + ms);
        else clock += ms;
      },
      store,
    });
    adapters.push(adapter);
    return { api, adapter, send, edit, rich, store };
  }

  async function seedPreviewAnchors(
    adapter: TelegramAdapter,
    stream: MessagingStreamUpdateIntent,
    advance: (ms: number) => void,
    chunks = 2,
  ) {
    let result = await adapter.deliver(stream);
    for (let index = 1; index < chunks; index += 1) {
      advance(3100);
      result = await adapter.deliver(stream);
    }
    return result;
  }

  it("combines text, photos, documents and a native footer in content order", async () => {
    const { api, adapter, rich, send } = harness();
    const photo = vi.spyOn(api, "sendPhoto");
    const file = vi.spyOn(api, "sendDocument");
    const imageBytes = new Uint8Array([1, 2, 3]);
    const fileBytes = new Uint8Array([4, 5]);
    const result = await adapter.deliver({
      ...intent, attribution: { label: "Agent: Reporter" },
      parts: [
        { type: "text", text: "Evidence **below**", markdown: "markdown" },
        { type: "image", url: "", data: imageBytes, mimeType: "image/png", name: "chart.png", alt: "Chart <caption>" },
        { type: "text", text: "Download the data:", markdown: "plain" },
        { type: "file", name: "stats.csv", data: fileBytes, description: "Raw & complete" },
      ],
    });
    expect(result.outcome).toBe("presented");
    expect(result.surface?.id).toBe("300");
    expect(rich).toHaveBeenCalledTimes(1);
    const message = rich.mock.calls[0]![0].rich_message;
    expect(message.html).toBe('<p>Evidence <b>below</b></p>\n<figure><img src="tg://photo?id=part_1"/><figcaption>Chart &lt;caption&gt;</figcaption></figure>\n<p>Download the data:</p>\n<figure><tg-document src="tg://document?id=part_3"></tg-document><figcaption>stats.csv — Raw &amp; complete</figcaption></figure>\n<footer><i>Agent: Reporter</i></footer>');
    expect(message.media).toEqual([
      { id: "part_1", media: { type: "photo", media: imageBytes, filename: "chart.png" } },
      { id: "part_3", media: { type: "document", media: fileBytes, filename: "stats.csv" } },
    ]);
    expect(send).not.toHaveBeenCalled();
    expect(photo).not.toHaveBeenCalled();
    expect(file).not.toHaveBeenCalled();
  });

  it("falls back with every mixed attachment after definite rich rejection", async () => {
    const { api, adapter, rich, send } = harness();
    const photo = vi.spyOn(api, "sendPhoto");
    const file = vi.spyOn(api, "sendDocument");
    rich.mockRejectedValue({ error_code: 400, description: "Rich uploads unsupported" });
    const result = await adapter.deliver({
      ...intent,
      parts: [
        { type: "text", text: "**Evidence**", markdown: "markdown" },
        { type: "image", url: "data:image/png;base64,AQID", name: "chart.png" },
        { type: "file", name: "report.csv", data: new Uint8Array([4, 5]), description: "Full & raw" },
        { type: "image", url: "https://example.com/second.png" },
      ],
    });
    expect(result.outcome).toBe("presented");
    expect(send).not.toHaveBeenCalled();
    expect(photo).toHaveBeenCalledTimes(2);
    expect(file).toHaveBeenCalledTimes(1);
    expect(photo.mock.calls[0]?.[0]).toMatchObject({ caption: "<b>Evidence</b>\n\nreport.csv: Full &amp; raw", filename: "chart.png", photo: new Uint8Array([1, 2, 3]) });
    expect(file.mock.calls[0]?.[0]).toMatchObject({ filename: "report.csv", document: new Uint8Array([4, 5]) });
    expect(photo.mock.invocationCallOrder[0]).toBeLessThan(file.mock.invocationCallOrder[0]!);
    expect(file.mock.invocationCallOrder[0]).toBeLessThan(photo.mock.invocationCallOrder[1]!);
  });

  it("keeps standalone media regular and declines oversized media bundles", async () => {
    const { api, adapter, rich } = harness();
    const photo = vi.spyOn(api, "sendPhoto");
    await adapter.deliver({ ...intent, parts: [{ type: "image", url: "https://example.com/one.png", alt: "Standalone" }] });
    await adapter.deliver({ ...intent, parts: [
      { type: "text", text: "Collection" },
      ...Array.from({ length: 51 }, (_, index) => ({ type: "image" as const, url: `https://example.com/${index}.png` })),
    ] });
    expect(rich).not.toHaveBeenCalled();
    expect(photo).toHaveBeenCalledTimes(52);
  });

  it("sends one rich message directly in the same topic and pins its surface", async () => {
    const { api, adapter, send, rich } = harness();
    const pin = vi.spyOn(api, "pinChatMessage");
    const result = await adapter.deliver({ ...intent, delivery: { pin: true } });
    expect(result.outcome).toBe("pinned");
    expect(result.surface?.id).toBe("300");
    expect(send).not.toHaveBeenCalled();
    expect(rich).toHaveBeenCalledTimes(1);
    expect(rich).toHaveBeenCalledWith(expect.objectContaining({
      chat_id: -100123, message_thread_id: 77,
      rich_message: { html: expect.stringContaining("<table bordered striped compact>") },
    }));
    expect(rich.mock.calls[0]?.[0]).not.toHaveProperty("reply_parameters");
    expect(rich.mock.calls[0]?.[0]).not.toHaveProperty("disable_notification");
    expect(pin).toHaveBeenCalledWith(expect.objectContaining({ message_id: 300 }));
  });

  it.each([400, 404, 501])("sends readable text only after rich API rejection %s", async (errorCode) => {
    const { adapter, send, rich } = harness();
    rich.mockRejectedValue({ error_code: errorCode, description: "Unsupported rich message" });
    const result = await adapter.deliver({ ...intent, attribution: { label: "Agent: Downloads" } });
    expect(result.outcome).toBe("presented");
    expect(result.surface?.id).toBe("200");
    expect(send).toHaveBeenCalledTimes(1);
    expect(rich).toHaveBeenCalledTimes(1);
    expect(rich.mock.invocationCallOrder[0]).toBeLessThan(send.mock.invocationCallOrder[0]!);
    expect(send.mock.calls[0]?.[0].text).toBe("<b>Downloads</b>\n\n• ZIP\n  Count: <b>177</b>\n\n☑ Reported\n\n<i>Agent: Downloads</i>");
  });

  it("includes bound Agent attribution in a single rich DM response", async () => {
    const { adapter, send, rich } = harness();
    await adapter.deliver({
      ...intent, attribution: { label: "Agent: Messaging helper" },
      audit: {
        ...intent.audit,
        channel: { channel: "telegram", conversation: { id: "42", kind: "dm" } },
      },
    });
    expect(send).not.toHaveBeenCalled();
    expect(rich).toHaveBeenCalledWith(expect.objectContaining({
      chat_id: 42, message_thread_id: undefined,
      rich_message: { html: expect.stringContaining("<footer><i>Agent: Messaging helper</i></footer>") },
    }));
  });

  it("reports failure when both rich and regular fallback delivery fail", async () => {
    const { adapter, send, rich } = harness();
    send.mockRejectedValue(new Error("fallback failed"));
    rich.mockRejectedValue({ error_code: 400, description: "Unsupported rich message" });
    expect((await adapter.deliver(intent)).outcome).toBe("failed");
    expect(rich).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("honours rich retry_after without immediately sending a second request", async () => {
    const { adapter, send, rich } = harness(() => 1000);
    const onRateLimit = vi.fn();
    adapter.onRateLimit(onRateLimit);
    rich.mockRejectedValue({ error_code: 429, parameters: { retry_after: 2 } });
    expect((await adapter.deliver(intent)).outcome).toBe("failed");
    expect(onRateLimit).toHaveBeenCalledWith(expect.objectContaining({ retryAfterMs: 2000, retryable: true }));
    const update = await adapter.deliver({
      id: "next-stream", kind: "stream_update", createdAt: 1,
      audit: intent.audit, text: "Working", markdown: "markdown",
      stream: { key: "next-stream", sequence: 1, isFinal: false },
    });
    expect(update.outcome).toBe("discarded");
    expect(send).not.toHaveBeenCalled();
    expect(rich).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])("never posts a replacement after an ambiguous or already-applied edit (%s)", async (alreadyApplied) => {
    const { adapter, edit, send } = harness();
    edit.mockRejectedValueOnce(alreadyApplied
      ? Object.assign(new Error("message is not modified"), { error_code: 400 })
      : new Error("socket timed out"));
    send.mockRejectedValueOnce({ error_code: 429, parameters: { retry_after: 2 } });
    const result = await adapter.deliver({
      ...intent,
      parts: [{ type: "text", markdown: "plain", text: "Updated" }],
      delivery: { mode: "update", fallback: "present_new" },
      targetSurface: { channel: "telegram", id: "7", state: { opaque: { chatId: -100123, messageId: 7 } } },
    });
    expect(result.outcome).toBe(alreadyApplied ? "updated" : "failed");
    expect(result.rateLimit).toBeUndefined();
    expect(send).not.toHaveBeenCalled();
  });

  it("writes callback handles once across any number of safe 429 retries", async () => {
    await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 8 }), async (retries) => {
      const { adapter, send, store } = harness();
      const upsert = vi.spyOn(store, "upsertCallbackHandle");
      for (let attempt = 0; attempt < retries; attempt++) {
        send.mockRejectedValueOnce({ error_code: 429, parameters: { retry_after: 2 } });
      }
      const button = { id: "confirm", label: "Confirm" };
      const card = {
        ...intent, kind: "confirmation" as const, title: "Confirm", body: "Confirm the action", actions: [button],
      };
      for (let attempt = 0; attempt < retries; attempt++) {
        expect((await adapter.deliver(card)).rateLimit?.retryable).toBe(true);
      }
      expect((await adapter.deliver(card)).outcome).toBe("presented");
      expect(upsert).toHaveBeenCalledTimes(1);
    }), { numRuns: 12 });
  });

  it("hands an unexpired stream retry_after to the adapter that replaces it", async () => {
    let now = 1000;
    const first = harness(() => now);
    first.rich.mockRejectedValue({ error_code: 429, parameters: { retry_after: 2 } });
    expect((await first.adapter.deliver(intent)).outcome).toBe("failed");
    const carryover = first.adapter.exportRateLimitCarryover();
    expect(carryover.blocks).toHaveLength(1);

    const replacement = harness(() => now);
    replacement.adapter.restoreRateLimitCarryover(carryover);
    const streamUpdate = (sequence: number) => ({
      id: `next-stream-${sequence}`, kind: "stream_update" as const, createdAt: sequence,
      audit: intent.audit, text: "Working", markdown: "markdown" as const,
      stream: { key: "next-stream", sequence, isFinal: false },
    });
    expect((await replacement.adapter.deliver(streamUpdate(1))).outcome).toBe("discarded");
    expect(replacement.send).not.toHaveBeenCalled();
    expect(replacement.rich).not.toHaveBeenCalled();

    now += 10_000;
    expect(replacement.adapter.exportRateLimitCarryover().blocks).toEqual([]);
  });

  it("does not duplicate an ambiguously delivered rich message after a timeout", async () => {
    const { adapter, send, rich } = harness();
    rich.mockRejectedValue(new Error("Request timed out after sending"));
    expect((await adapter.deliver(intent)).outcome).toBe("failed");
    expect(send).not.toHaveBeenCalled();
  });

  it("supports injected older APIs without the rich endpoint", async () => {
    const { api, adapter, send, rich } = harness();
    delete api.sendRichMessage;
    expect((await adapter.deliver(intent)).outcome).toBe("presented");
    expect(send).toHaveBeenCalledTimes(1);
    expect(rich).not.toHaveBeenCalled();
  });

  it("leaves ordinary formatting and oversized structured messages on the regular path", async () => {
    const { adapter, send, rich } = harness();
    await adapter.deliver({ ...intent, parts: [{ type: "text", text: "**bold** and `code`", markdown: "markdown" }] });
    await adapter.deliver({ ...intent, parts: [{ type: "text", text: `# Large\n\n${"x".repeat(32768)}`, markdown: "markdown" }] });
    expect(send.mock.calls.length).toBeGreaterThan(2);
    expect(send.mock.calls.every(([request]) => Buffer.byteLength(request.text, "utf8") <= 4096)).toBe(true);
    expect(rich).not.toHaveBeenCalled();
  });

  it("delivers 32768 Unicode characters in one rich message", async () => {
    const { adapter, send, rich } = harness();
    const text = "🙂".repeat(32768);
    const result = await adapter.deliver({ ...intent, parts: [{ type: "text", text: `# ${text}`, markdown: "markdown" }] });
    expect(result.outcome).toBe("presented");
    expect(rich).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ rich_message: { html: `<h1>${text}</h1>` } }));
    expect(send).not.toHaveBeenCalled();
  });

  it("delivers a long regular response without attempting an empty trailing chunk", async () => {
    const { adapter, send } = harness();
    send.mockImplementation(async (request) => {
      if (!request.text.trim()) throw new Error("Telegram rejects empty text.");
      return { chat: { id: Number(request.chat_id), type: "supergroup" }, message_id: 200 };
    });
    const result = await adapter.deliver({
      ...intent, parts: [{ type: "text", text: `${"x".repeat(4090)}\n${" ".repeat(30)}`, markdown: "plain" }],
    });
    expect(result.outcome).toBe("presented");
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("updates the rich surface without sending another bubble", async () => {
    const { adapter, edit, rich } = harness();
    const result = await adapter.deliver(intent);
    await adapter.deliver({ ...intent, targetSurface: result.surface, delivery: { mode: "update" } });
    expect(edit).toHaveBeenCalledWith(expect.objectContaining({
      message_id: 300,
      rich_message: { html: expect.stringContaining("<table bordered striped compact>") },
    }));
    expect(rich).toHaveBeenCalledTimes(1);
  });

  it("replaces the partial stream with final rich content in the same bubble", async () => {
    const { adapter, send, edit, rich } = harness();
    const stream = {
      id: "stream", kind: "stream_update" as const, createdAt: 1,
      audit: intent.audit, text: markdown, markdown: "markdown" as const,
      stream: { key: "stats-stream", sequence: 1, isFinal: false },
    };
    await adapter.deliver(stream);
    expect(send).toHaveBeenCalledTimes(1);
    expect(rich).not.toHaveBeenCalled();
    const result = await adapter.deliver({
      ...stream, text: `${markdown}\n\nComplete.`,
      attribution: { label: "Bound thread: Downloads" },
      stream: { ...stream.stream, sequence: 2, isFinal: true },
    });
    expect(result.surface?.id).toBe("200");
    expect(edit).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledTimes(1);
    expect(rich).not.toHaveBeenCalled();
    expect(edit.mock.calls[0]?.[0].text).not.toContain("|");
    expect(edit.mock.calls[0]?.[0].text).toContain("<i>Bound thread: Downloads</i>");
    expect(edit.mock.calls[0]?.[0].rich_message?.html).toContain("<table bordered striped compact>");
    expect(edit.mock.calls[0]?.[0].rich_message?.html).toContain("<footer><i>Bound thread: Downloads</i></footer>");
  });

  it("finalizes 32768 Unicode characters in the existing stream bubble", async () => {
    const { adapter, send, edit, rich } = harness();
    const stream = {
      id: "long-stream", kind: "stream_update" as const, createdAt: 1,
      audit: intent.audit, text: "Starting", markdown: "markdown" as const,
      stream: { key: "long-stream", sequence: 1, isFinal: false },
    };
    await adapter.deliver(stream);
    const text = "界".repeat(32768);
    const result = await adapter.deliver({ ...stream, text, stream: { ...stream.stream, sequence: 2, isFinal: true } });
    expect(result.outcome).toBe("updated");
    expect(result.surface?.id).toBe("200");
    expect(edit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message_id: 200, rich_message: { html: `<p>${text}</p>` } }));
    expect(send).toHaveBeenCalledTimes(1);
    expect(rich).not.toHaveBeenCalled();
  });

  it("uses one request for rich final content in the last group stream budget slot", async () => {
    const { adapter, send, rich } = harness();
    for (let index = 0; index < 20; index += 1) {
      const result = await adapter.deliver({
        id: `stream-${index}`, kind: "stream_update", createdAt: 1,
        audit: intent.audit, text: index === 19 ? markdown : "Complete.", markdown: "markdown",
        stream: { key: `stream-${index}`, sequence: 1, isFinal: true },
      });
      expect(result.outcome).toBe("presented");
    }
    expect(send).toHaveBeenCalledTimes(19);
    expect(rich).toHaveBeenCalledTimes(1);
  });

  it("sends final rich content directly when no partial stream was delivered", async () => {
    const { adapter, send, edit, rich } = harness();
    const result = await adapter.deliver({
      id: "final-only", kind: "stream_update", createdAt: 1,
      audit: intent.audit, text: markdown, markdown: "markdown",
      stream: { key: "final-only", sequence: 1, isFinal: true },
    });
    expect(result.surface?.id).toBe("300");
    expect(rich).toHaveBeenCalledTimes(1);
    expect(send).not.toHaveBeenCalled();
    expect(edit).not.toHaveBeenCalled();
  });

  it("waits for the hard group budget before regular fallback after a rejected rich call", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1000);
    try {
      const { adapter, send, rich } = harness(() => Date.now(), (ms) => {
        if (ms <= 1100) vi.setSystemTime(Date.now() + ms);
        else return new Promise<void>((resolve) => setTimeout(resolve, ms));
      });
      rich.mockRejectedValue({ error_code: 400, description: "Unsupported rich message" });
      for (let index = 0; index < 19; index += 1) {
        await adapter.deliver({
          id: `budget-${index}`, kind: "stream_update", createdAt: 1,
          audit: intent.audit, text: "Complete.", markdown: "markdown",
          stream: { key: `budget-${index}`, sequence: 1, isFinal: true },
        });
      }
      const pending = adapter.deliver({
        id: "budget-fallback", kind: "stream_update", createdAt: 1,
        audit: intent.audit, text: markdown, markdown: "markdown",
        stream: { key: "budget-fallback", sequence: 1, isFinal: true },
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(rich).toHaveBeenCalledTimes(1);
      expect(send).toHaveBeenCalledTimes(19);
      await vi.advanceTimersToNextTimerAsync();
      expect((await pending).outcome).toBe("presented");
      expect(send).toHaveBeenCalledTimes(20);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the same partial bubble when a final rich edit needs regular fallback", async () => {
    const { adapter, send, edit, rich } = harness();
    const stream = {
      id: "fallback-stream", kind: "stream_update" as const, createdAt: 1,
      audit: intent.audit, text: "Working", markdown: "plain" as const,
      stream: { key: "fallback-stream", sequence: 1, isFinal: false },
    };
    await adapter.deliver(stream);
    edit.mockRejectedValueOnce({ error_code: 400, description: "Unsupported rich message" });
    const result = await adapter.deliver({
      ...stream, text: markdown, markdown: "markdown",
      stream: { ...stream.stream, sequence: 2, isFinal: true },
    });
    expect(result.outcome).toBe("updated");
    expect(result.surface?.id).toBe("200");
    expect(edit).toHaveBeenCalledTimes(2);
    expect(edit.mock.calls[0]?.[0].rich_message?.html).toContain("<table bordered striped compact>");
    expect(edit.mock.calls[1]?.[0]).toMatchObject({ message_id: 200, parse_mode: "HTML" });
    expect(edit.mock.calls[1]?.[0]).not.toHaveProperty("rich_message");
    expect(edit.mock.calls[1]?.[0].text).not.toContain("|");
    expect(send).toHaveBeenCalledTimes(1);
    expect(rich).not.toHaveBeenCalled();
  });

  it("preserves successful rich final delivery and retries cleanup without another final update", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1000);
    const { api, adapter, send, edit, rich } = harness(() => Date.now());
    let messageId = 200;
    send.mockImplementation(async (request) => ({
      chat: { id: Number(request.chat_id), type: "supergroup" }, message_id: messageId++,
    }));
    const remove = vi.fn(async () => true).mockRejectedValueOnce(new Error("Deletion failed."));
    api.deleteMessage = remove;
    const stream = {
      id: "rich-cleanup", kind: "stream_update" as const, createdAt: 1,
      audit: intent.audit, text: `# Downloads\n\n${"x".repeat(4200)}`, markdown: "markdown" as const,
      stream: { key: "rich-cleanup", sequence: 1, isFinal: false },
    };
    await seedPreviewAnchors(adapter, stream, (ms) => vi.setSystemTime(Date.now() + ms));
    const final = { ...stream, stream: { ...stream.stream, sequence: 2, isFinal: true } };
    const result = await adapter.deliver(final);
    expect(result.outcome).toBe("updated");
    expect(result.surface?.id).toBe("200");
    expect(result.errorMessage).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1000);
    expect(remove.mock.calls).toEqual([
      [{ chat_id: -100123, message_id: 201 }],
      [{ chat_id: -100123, message_id: 201 }],
    ]);
    expect(send).toHaveBeenCalledTimes(2);
    expect(edit).toHaveBeenCalledTimes(1);
    expect(edit.mock.calls[0]?.[0].rich_message?.html).toContain("<h1>Downloads</h1>");
    expect(rich).not.toHaveBeenCalled();
  });

  it.each([false, true])("deletes obsolete streamed messages when a link completes (final=%s)", async (isFinal) => {
    let now = 1000;
    const { api, adapter, send, edit } = harness(() => now, (ms) => { now += ms; });
    let messageId = 200;
    send.mockImplementation(async (request) => ({
      chat: { id: Number(request.chat_id), type: "supergroup" },
      message_id: messageId++,
    }));
    const remove = vi.fn(async () => true);
    api.deleteMessage = remove;
    const text = `${"x".repeat(4080)}\n\n[file](${"f".repeat(100)}`;
    const stream = {
      id: "contracting-stream", kind: "stream_update" as const, createdAt: 1,
      audit: intent.audit, text, markdown: "markdown" as const,
      stream: { key: "contracting-stream", sequence: 1, isFinal: false },
    };
    await seedPreviewAnchors(adapter, stream, (ms) => { now += ms; });
    expect(send).toHaveBeenCalledTimes(2);
    now += 5000;
    const result = await adapter.deliver({
      ...stream, text: `${text})`, stream: { ...stream.stream, sequence: 2, isFinal },
    });
    expect(result.outcome).toBe("updated");
    expect(result.surface?.id).toBe("200");
    expect(remove).toHaveBeenCalledExactlyOnceWith({ chat_id: -100123, message_id: 201 });
    expect(edit.mock.calls.at(-1)?.[0]).toMatchObject({ message_id: 200, text: `${"x".repeat(4080)}\n\nfile` });
    if (!isFinal) {
      now += 5000;
      await adapter.deliver({ ...stream, stream: { ...stream.stream, sequence: 3 } });
      now += 5000;
      await adapter.deliver({ ...stream, stream: { ...stream.stream, sequence: 4 } });
      expect(send).toHaveBeenCalledTimes(3);
      expect(edit.mock.calls.some(([request]) => request.message_id === 201)).toBe(false);
    }
  });

  it.each([false, true])("preserves successful regular final delivery while cleanup retries (already absent=%s)", async (alreadyAbsent) => {
    vi.useFakeTimers();
    vi.setSystemTime(1000);
    const { api, adapter, send, edit } = harness(() => Date.now());
    let messageId = 200;
    send.mockImplementation(async (request) => ({
      chat: { id: Number(request.chat_id), type: "supergroup" }, message_id: messageId++,
    }));
    const remove = vi.fn(async () => true).mockRejectedValueOnce(new Error("Deletion failed."));
    if (alreadyAbsent) remove.mockRejectedValueOnce({ description: "Bad Request: message to delete not found" });
    api.deleteMessage = remove;
    const text = `${"x".repeat(4080)}\n\n[file](${"f".repeat(100)}`;
    const stream = {
      id: "retry-cleanup", kind: "stream_update" as const, createdAt: 1,
      audit: intent.audit, text, markdown: "markdown" as const,
      stream: { key: "retry-cleanup", sequence: 1, isFinal: false },
    };
    await seedPreviewAnchors(adapter, stream, (ms) => vi.setSystemTime(Date.now() + ms));
    const final = { ...stream, text: `${text})`, stream: { ...stream.stream, sequence: 2, isFinal: true } };
    const result = await adapter.deliver(final);
    expect(result).toMatchObject({ outcome: "updated", surface: { id: "200" } });
    expect(result.errorMessage).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1000);
    expect(remove.mock.calls).toEqual([
      [{ chat_id: -100123, message_id: 201 }],
      [{ chat_id: -100123, message_id: 201 }],
    ]);
    expect(send).toHaveBeenCalledTimes(2);
    expect(edit).toHaveBeenCalledTimes(1);
  });

  it("does not reuse a message owned by deferred cleanup when a partial response regrows", async () => {
    vi.useFakeTimers();
    let now = 1000;
    const { api, adapter, send, edit } = harness(() => now, (ms) => { now += ms; });
    let messageId = 200;
    send.mockImplementation(async (request) => ({
      chat: { id: Number(request.chat_id), type: "supergroup" }, message_id: messageId++,
    }));
    const remove = vi.fn(async () => true).mockRejectedValueOnce(new Error("Deletion failed."));
    api.deleteMessage = remove;
    const stream = {
      id: "regrowth-cleanup", kind: "stream_update" as const, createdAt: 1,
      audit: intent.audit, text: "x".repeat(4200), markdown: "plain" as const,
      stream: { key: "regrowth-cleanup", sequence: 1, isFinal: false },
    };
    await seedPreviewAnchors(adapter, stream, (ms) => { now += ms; });
    now += 5000;
    expect((await adapter.deliver({
      ...stream, text: "Short", stream: { ...stream.stream, sequence: 2 },
    })).outcome).toBe("updated");
    now += 5000;
    await adapter.deliver({ ...stream, stream: { ...stream.stream, sequence: 3 } });
    now += 5000;
    await adapter.deliver({ ...stream, stream: { ...stream.stream, sequence: 4 } });
    expect(send).toHaveBeenCalledTimes(3);
    expect(edit.mock.calls.some(([request]) => request.message_id === 201)).toBe(false);
    expect(remove.mock.calls).toEqual([
      [{ chat_id: -100123, message_id: 201 }],
      [{ chat_id: -100123, message_id: 201 }],
    ]);
  });

  it("returns the finalized answer before cleanup and honors the hard budget before each deletion", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1000);
    const { api, adapter, send, edit } = harness(() => Date.now());
    let messageId = 200;
    send.mockImplementation(async (request) => {
      const id = messageId++;
      if (id === 200) vi.setSystemTime(2000);
      return { chat: { id: Number(request.chat_id), type: "supergroup" }, message_id: id };
    });
    const remove = vi.fn(async () => true);
    api.deleteMessage = remove;
    const stream = {
      id: "budget-cleanup", kind: "stream_update" as const, createdAt: 1,
      audit: intent.audit, text: "x".repeat(8200), markdown: "plain" as const,
      stream: { key: "budget-cleanup", sequence: 1, isFinal: false },
    };
    await seedPreviewAnchors(adapter, stream, (ms) => vi.setSystemTime(Date.now() + ms), 3);
    for (let index = 0; index < 16; index += 1) {
      await adapter.deliver({
        ...stream, text: "Complete.",
        stream: { key: `budget-fill-${index}`, sequence: 1, isFinal: true },
      });
    }
    const result = await adapter.deliver({
      ...stream, text: markdown, markdown: "markdown",
      stream: { ...stream.stream, sequence: 2, isFinal: true },
    });
    expect(result).toMatchObject({ outcome: "updated", surface: { id: "200" } });
    expect(edit.mock.calls[0]?.[0].rich_message?.html).toContain("<table bordered striped compact>");
    expect(remove).not.toHaveBeenCalled();
    await vi.advanceTimersToNextTimerAsync();
    expect(remove).toHaveBeenCalledExactlyOnceWith({ chat_id: -100123, message_id: 202 });
    await vi.advanceTimersToNextTimerAsync();
    expect(remove.mock.calls).toEqual([
      [{ chat_id: -100123, message_id: 202 }],
      [{ chat_id: -100123, message_id: 201 }],
    ]);
    expect(send).toHaveBeenCalledTimes(19);
    expect(edit).toHaveBeenCalledTimes(1);
  });

  it("cancels cleanup timers on stop and resumes pending cleanup on start", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1000);
    const { api, adapter, send } = harness(() => Date.now());
    let messageId = 200;
    send.mockImplementation(async (request) => ({
      chat: { id: Number(request.chat_id), type: "supergroup" }, message_id: messageId++,
    }));
    const remove = vi.fn(async () => true).mockRejectedValueOnce(new Error("Deletion failed."));
    api.deleteMessage = remove;
    const stream = {
      id: "stopped-cleanup", kind: "stream_update" as const, createdAt: 1,
      audit: intent.audit, text: "x".repeat(4200), markdown: "plain" as const,
      stream: { key: "stopped-cleanup", sequence: 1, isFinal: false },
    };
    await seedPreviewAnchors(adapter, stream, (ms) => vi.setSystemTime(Date.now() + ms));
    await adapter.deliver({ ...stream, text: "# Final", markdown: "markdown", stream: { ...stream.stream, isFinal: true, sequence: 2 } });
    await adapter.stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(remove).toHaveBeenCalledTimes(1);
    await adapter.start(async () => undefined);
    await vi.advanceTimersToNextTimerAsync();
    expect(remove).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("preserves final delivery and honors cleanup retry_after without retrying the answer", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1000);
    const { api, adapter, send, edit } = harness(() => Date.now());
    let messageId = 200;
    send.mockImplementation(async (request) => ({
      chat: { id: Number(request.chat_id), type: "supergroup" }, message_id: messageId++,
    }));
    const remove = vi.fn(async () => true).mockRejectedValueOnce({ error_code: 429, parameters: { retry_after: 2 } });
    api.deleteMessage = remove;
    const onRateLimit = vi.fn();
    adapter.onRateLimit(onRateLimit);
    const stream = {
      id: "limited-cleanup", kind: "stream_update" as const, createdAt: 1,
      audit: intent.audit, text: "x".repeat(4200), markdown: "plain" as const,
      stream: { key: "limited-cleanup", sequence: 1, isFinal: false },
    };
    await seedPreviewAnchors(adapter, stream, (ms) => vi.setSystemTime(Date.now() + ms));
    const result = await adapter.deliver({ ...stream, text: "Final", stream: { ...stream.stream, isFinal: true, sequence: 2 } });
    expect(result).toMatchObject({ outcome: "updated", surface: { id: "200" } });
    expect(result.rateLimit).toBeUndefined();
    expect(result.errorMessage).toBeUndefined();
    expect(onRateLimit).toHaveBeenCalledWith(expect.objectContaining({ retryAfterMs: 2000, retryable: false }));
    await vi.advanceTimersByTimeAsync(2000);
    expect(remove).toHaveBeenCalledTimes(1);
    await vi.advanceTimersToNextTimerAsync();
    expect(remove).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenCalledTimes(2);
    expect(edit).toHaveBeenCalledTimes(1);
  });

  it("retries cleanup through an older edit-only API without changing final delivery", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1000);
    const { adapter, send, edit } = harness(() => Date.now());
    let messageId = 200;
    send.mockImplementation(async (request) => ({
      chat: { id: Number(request.chat_id), type: "supergroup" }, message_id: messageId++,
    }));
    let cleanupAttempts = 0;
    edit.mockImplementation(async (request) => {
      if (request.message_id === 201) {
        cleanupAttempts += 1;
        if (cleanupAttempts === 1) throw new Error("Cleanup edit failed.");
        throw new Error("Bad Request: message is not modified");
      }
      return { chat: { id: Number(request.chat_id), type: "supergroup" }, message_id: request.message_id };
    });
    const stream = {
      id: "edit-only-cleanup", kind: "stream_update" as const, createdAt: 1,
      audit: intent.audit, text: "x".repeat(4200), markdown: "plain" as const,
      stream: { key: "edit-only-cleanup", sequence: 1, isFinal: false },
    };
    await seedPreviewAnchors(adapter, stream, (ms) => vi.setSystemTime(Date.now() + ms));
    const result = await adapter.deliver({ ...stream, text: "Final", stream: { ...stream.stream, isFinal: true, sequence: 2 } });
    expect(result).toMatchObject({ outcome: "updated", surface: { id: "200" } });
    await vi.advanceTimersByTimeAsync(1000);
    expect(edit.mock.calls.filter(([request]) => request.message_id === 200)).toHaveLength(1);
    expect(edit.mock.calls.filter(([request]) => request.message_id === 201)).toHaveLength(2);
    expect(send).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("stops issuing cleanup requests after shutdown during an in-flight deletion", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1000);
    const { api, adapter, send } = harness(() => Date.now());
    let messageId = 200;
    send.mockImplementation(async (request) => ({
      chat: { id: Number(request.chat_id), type: "supergroup" }, message_id: messageId++,
    }));
    let releaseDelete!: (value: boolean) => void;
    const remove = vi.fn(() => new Promise<boolean>((resolve) => { releaseDelete = resolve; }));
    api.deleteMessage = remove;
    const stream = {
      id: "in-flight-cleanup", kind: "stream_update" as const, createdAt: 1,
      audit: intent.audit, text: "x".repeat(8200), markdown: "plain" as const,
      stream: { key: "in-flight-cleanup", sequence: 1, isFinal: false },
    };
    await seedPreviewAnchors(adapter, stream, (ms) => vi.setSystemTime(Date.now() + ms), 3);
    const final = adapter.deliver({ ...stream, text: "# Final", markdown: "markdown", stream: { ...stream.stream, isFinal: true, sequence: 2 } });
    await vi.advanceTimersByTimeAsync(0);
    expect(remove).toHaveBeenCalledTimes(1);
    await adapter.stop();
    releaseDelete(true);
    expect((await final).outcome).toBe("updated");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(remove).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("clears stale text through the edit seam when an injected API cannot delete messages", async () => {
    let now = 1000;
    const { adapter, send, edit } = harness(() => now, (ms) => { now += ms; });
    let messageId = 200;
    send.mockImplementation(async (request) => ({
      chat: { id: Number(request.chat_id), type: "supergroup" }, message_id: messageId++,
    }));
    const text = `${"x".repeat(4080)}\n\n[file](${"f".repeat(100)}`;
    const stream = {
      id: "edit-cleanup", kind: "stream_update" as const, createdAt: 1,
      audit: intent.audit, text, markdown: "markdown" as const,
      stream: { key: "edit-cleanup", sequence: 1, isFinal: false },
    };
    await seedPreviewAnchors(adapter, stream, (ms) => { now += ms; });
    now += 5000;
    const result = await adapter.deliver({
      ...stream, text: `${text})`, stream: { ...stream.stream, sequence: 2, isFinal: true },
    });
    expect(result.outcome).toBe("updated");
    expect(edit).toHaveBeenCalledWith(expect.objectContaining({ message_id: 201, text: "Response updated above." }));
  });

  it.each([false, true])("removes all previous stream messages when the response becomes blank (final=%s)", async (isFinal) => {
    let now = 1000;
    const { api, adapter, send, edit } = harness(() => now, (ms) => { now += ms; });
    let messageId = 200;
    send.mockImplementation(async (request) => ({
      chat: { id: Number(request.chat_id), type: "supergroup" }, message_id: messageId++,
    }));
    const remove = vi.fn(async () => true);
    api.deleteMessage = remove;
    const stream = {
      id: "blank-stream", kind: "stream_update" as const, createdAt: 1,
      audit: intent.audit, text: "x".repeat(4200), markdown: "plain" as const,
      stream: { key: "blank-stream", sequence: 1, isFinal: false },
    };
    const first = await seedPreviewAnchors(adapter, stream, (ms) => { now += ms; });
    now += 5000;
    const result = await adapter.deliver({
      ...stream, text: " \n\t", targetSurface: first.surface,
      stream: { ...stream.stream, sequence: 2, isFinal },
    });
    expect(result).toMatchObject({ outcome: "updated" });
    expect(result.surface).toBeUndefined();
    expect(remove.mock.calls).toEqual([
      [{ chat_id: -100123, message_id: 201 }],
      [{ chat_id: -100123, message_id: 200 }],
    ]);
    expect(edit).not.toHaveBeenCalled();
    if (!isFinal) {
      now += 5000;
      const resumed = await adapter.deliver({
        ...stream, text: "Fresh content", targetSurface: first.surface,
        stream: { ...stream.stream, sequence: 3, isFinal: false },
      });
      expect(resumed.surface?.id).toBe("202");
      expect(send).toHaveBeenCalledTimes(3);
      expect(edit).not.toHaveBeenCalled();
    }
  });
});

describe("TelegramAdapter lifecycle", () => {
  it("does not continue webhook startup after a stop during identity lookup", async () => {
    let resolveGetMe!: (value: {
      id: number;
      is_bot: true;
      username: string;
    }) => void;
    const pendingGetMe = new Promise<{
      id: number;
      is_bot: true;
      username: string;
    }>((resolve) => {
      resolveGetMe = resolve;
    });
    const api = fakeTelegramApi();
    api.getMe = vi.fn(async () => await pendingGetMe);
    api.getWebhookInfo = vi.fn(async () => ({ url: "" }));
    const adapter = new TelegramAdapter({
      api,
      config: {
        authorizedActorIds: [{ id: "user-1", displayName: "" }],
        botToken: "token",
        channel: "telegram",
      },
      pollOnStart: false,
      store: fakeCallbackStore(),
    });

    const startPromise = adapter.start(async () => undefined);
    await vi.waitFor(() => {
      expect(api.getMe).toHaveBeenCalledTimes(1);
    });
    await adapter.stop();
    resolveGetMe({ id: 123, is_bot: true, username: "TestBot" });
    await startPromise;

    expect(api.getWebhookInfo).not.toHaveBeenCalled();
  });

  it("does not let stale identity lookup stop a newer lifecycle", async () => {
    let resolveFirstGetMe!: (value: {
      id: number;
      is_bot: true;
      username: string;
    }) => void;
    const firstGetMe = new Promise<{
      id: number;
      is_bot: true;
      username: string;
    }>((resolve) => {
      resolveFirstGetMe = resolve;
    });
    const api = fakeTelegramApi();
    const identity = { id: 123, is_bot: true as const, username: "TestBot" };
    api.getMe = vi.fn()
      .mockImplementationOnce(async () => await firstGetMe)
      .mockResolvedValueOnce(identity);
    const stop = vi.fn(async () => undefined);
    const adapter = new TelegramAdapter({
      bot: { api, stop },
      config: {
        authorizedActorIds: [{ id: "user-1", displayName: "" }],
        botToken: "token",
        channel: "telegram",
      },
      pollOnStart: false,
      store: fakeCallbackStore(),
    });

    const staleStart = adapter.start(async () => undefined);
    await vi.waitFor(() => {
      expect(api.getMe).toHaveBeenCalledTimes(1);
    });
    await adapter.stop();

    const currentStart = adapter.start(async () => undefined);
    await currentStart;
    resolveFirstGetMe(identity);
    await staleStart;

    expect(stop).toHaveBeenCalledTimes(1);
  });
});

describe("TelegramAdapter callback persistence", () => {
  it("sends every assistant image", async () => {
    const api = fakeTelegramApi();
    const sendPhoto = vi.spyOn(api, "sendPhoto");
    let now = 1_700_000_000_000;
    const adapter = new TelegramAdapter({
      api,
      config: {
        authorizedActorIds: [{ id: "user-1", displayName: "" }],
        botToken: "token",
        channel: "telegram",
      },
      now: () => now,
      waitForReplyDelay: async (ms) => { now += ms; },
      store: fakeCallbackStore(),
    });

    await adapter.deliver({
      id: "assistant-images",
      kind: "message",
      createdAt: 1,
      role: "assistant",
      parts: [
        { type: "text", text: "Two screenshots" },
        { type: "image", url: "data:image/png;base64,AQID", alt: "One" },
        { type: "image", url: "https://example.com/two.png", alt: "Two" },
      ],
      audit: {
        actor: { platformUserId: "user-1" },
        channel: {
          channel: "telegram",
          conversation: { id: "42", kind: "dm" },
        },
        occurredAt: 1,
      },
    });

    expect(sendPhoto).toHaveBeenCalledTimes(2);
    expect(sendPhoto.mock.calls[0]?.[0]).toMatchObject({
      caption: expect.stringContaining("Two screenshots"),
      chat_id: 42,
      photo: new Uint8Array([1, 2, 3]),
    });
    expect(sendPhoto.mock.calls[1]?.[0]).toMatchObject({
      caption: undefined,
      chat_id: 42,
      photo: "https://example.com/two.png",
    });
  });

  it("registers Agent, Monitor, and scheduled messages with Telegram bot commands", async () => {
    const grammyBot = createGrammyBot();
    const adapter = new TelegramAdapter({
      api: adaptGrammyBot(grammyBot).api,
      config: {
        authorizedActorIds: [{ id: "user-1", displayName: "" }],
        botToken: "token",
        channel: "telegram",
      },
      now: () => 1_700_000_000_000,
      store: fakeCallbackStore(),
    });

    await adapter.start(async () => {});

    expect(grammyBot.api.setMyCommands).toHaveBeenCalledWith([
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
    ], undefined, expect.any(AbortSignal));
  });

  it("persists routed actor and binding metadata in callback handles", async () => {
    const store = fakeCallbackStore();
    const adapter = new TelegramAdapter({
      api: fakeTelegramApi(),
      config: {
        authorizedActorIds: [{ id: "user-1", displayName: "" }],
        botToken: "token",
        channel: "telegram",
      },
      now: () => 1_700_000_000_000,
      store,
    });

    await adapter.deliver({
      id: "status-1",
      kind: "status",
      createdAt: 1,
      status: "waiting",
      text: "Choose",
      allowedActorIds: ["user-1", "user-2"],
      audit: {
        actor: { platformUserId: "user-1" },
        bindingId: "binding-1",
        channel: {
          channel: "telegram",
          conversation: { id: "chat-1", kind: "dm" },
        },
        occurredAt: 1,
      },
      actions: [{ id: "permissions", label: "Permissions" }],
    });

    expect(store.records).toHaveLength(1);
    expect(store.records[0]).toMatchObject({
      actionId: "permissions",
      allowedActorIds: ["user-1", "user-2"],
      bindingId: "binding-1",
      channel: {
        conversation: { id: "chat-1" },
      },
      expiresAt: 1_700_000_000_000 + MESSAGING_CALLBACK_HANDLE_TTL_MS,
    });
  });

  it("persists separate records when two connections use the same callback handle", async () => {
    const store = fakeCallbackStore();
    const adapter = new TelegramAdapter({
      api: fakeTelegramApi(),
      config: { authorizedActorIds: [], botToken: "token", channel: "telegram" },
      store,
    });

    for (const connectionId of ["connection-a", "connection-b", "connection-a"]) {
      await adapter.deliver({
        id: "shared-status",
        kind: "status",
        createdAt: 1,
        status: "waiting",
        text: "Choose",
        audit: {
          actor: { platformUserId: "user-1" },
          channel: {
            channel: "telegram",
            connectionId,
            conversation: { id: "1234", kind: "dm" },
          },
          occurredAt: 1,
        },
        actions: [{ id: "permissions", label: "Permissions" }],
      });
    }

    expect(store.records).toHaveLength(3);
    const [first, second, repeated] = store.records;
    expect(first.handle).toBe(second.handle);
    expect(first.id).not.toBe(second.id);
    expect(repeated.id).toBe(first.id);
  });

  it("uses long-lived sqlite callback handles for approval buttons", async () => {
    const store = fakeCallbackStore();
    const adapter = new TelegramAdapter({
      api: fakeTelegramApi(),
      config: {
        authorizedActorIds: [{ id: "user-1", displayName: "" }],
        botToken: "token",
        channel: "telegram",
      },
      now: () => 1_700_000_000_000,
      store,
    });
    const intent = {
      id: "approval-1",
      kind: "approval",
      createdAt: 1,
      title: "Command Approval",
      body: "Approve?",
      audit: {
        actor: { platformUserId: "user-1" },
        bindingId: "binding-1",
        channel: {
          channel: "telegram",
          conversation: { id: "chat-1", kind: "dm" },
        },
        occurredAt: 1,
      },
      decisions: [{ id: "approval:accept", label: "Approve", decision: "accept" }],
    } satisfies MessagingApprovalIntent;

    await adapter.deliver(intent);

    expect(store.records[0]).toMatchObject({
      actionId: "approval:accept",
      expiresAt: 1_700_000_000_000 + MESSAGING_CALLBACK_HANDLE_TTL_MS,
      pendingIntentId: "approval-1",
    });
  });

  it("keeps fan-out callback records scoped per routed binding", async () => {
    const store = fakeCallbackStore();
    const adapter = new TelegramAdapter({
      api: fakeTelegramApi(),
      config: {
        authorizedActorIds: [{ id: "user-1", displayName: "" }],
        botToken: "token",
        channel: "telegram",
      },
      now: () => 1_700_000_000_000,
      store,
    });
    const baseIntent: Omit<MessagingStatusIntent, "audit" | "bindingId"> = {
      id: "fanout-status",
      kind: "status",
      createdAt: 1,
      status: "waiting",
      text: "Queued",
      allowedActorIds: ["user-1"],
      actions: [{ id: "cancel", label: "Cancel" }],
    };

    await adapter.deliver({
      ...baseIntent,
      audit: {
        actor: { platformUserId: "user-1" },
        bindingId: "binding-1",
        channel: {
          channel: "telegram",
          conversation: { id: "chat-1", kind: "dm" },
        },
        occurredAt: 1,
      },
    });
    await adapter.deliver({
      ...baseIntent,
      audit: {
        actor: { platformUserId: "user-1" },
        bindingId: "binding-2",
        channel: {
          channel: "telegram",
          conversation: { id: "chat-2", kind: "dm" },
        },
        occurredAt: 1,
      },
    });

    expect(store.records).toHaveLength(2);
    expect(store.records[0]?.handle).toBe(store.records[1]?.handle);
    expect(store.records[0]?.id).not.toBe(store.records[1]?.id);
    expect(store.records.map((record) => record.bindingId)).toEqual([
      "binding-1",
      "binding-2",
    ]);
  });

  it("validates live callbacks against persisted callback actor scope", async () => {
    const store = fakeCallbackStore();
    let sentRequest: TelegramSendMessageRequest | undefined;
    const api: TelegramBotApi = {
      ...fakeTelegramApi(),
      sendMessage: async (request) => {
        sentRequest = request;
        return {
          chat: {
            id: Number(request.chat_id),
            type: "private",
          },
          message_id: 200,
        };
      },
    };
    const adapter = new TelegramAdapter({
      api,
      config: {
        authorizedActorIds: [
          { id: "42", displayName: "" },
          { id: "99", displayName: "" },
        ],
        botToken: "token",
        channel: "telegram",
      },
      now: () => 1_700_000_000_000,
      store,
    });

    await adapter.deliver({
      id: "status-1",
      kind: "status",
      createdAt: 1,
      status: "waiting",
      text: "Choose",
      allowedActorIds: ["42"],
      audit: {
        actor: { platformUserId: "42" },
        bindingId: "binding-1",
        channel: {
          channel: "telegram",
          conversation: { id: "42", kind: "dm" },
        },
        occurredAt: 1,
      },
      actions: [{ id: "permissions", label: "Permissions" }],
    });

    const callbackData =
      sentRequest?.reply_markup?.inline_keyboard[0]?.[0]?.callback_data;
    expect(callbackData).toMatch(/^tg:/);

    const events: MessagingInboundEvent[] = [];
    await adapter.start(async (event) => {
      events.push(event);
    });

    await adapter.handleUpdate({
      update_id: 99,
      callback_query: {
        id: "callback-1",
        data: callbackData,
        from: {
          id: 99,
          first_name: "Other",
        },
        message: {
          chat: {
            id: 42,
            type: "private",
          },
          message_id: 200,
          text: "Choose",
        },
      },
    });

    expect(events).toEqual([
      expect.objectContaining({
        actionId: undefined,
        kind: "callback",
        sourceSurface: {
          channel: "telegram",
          id: "200",
          state: {
            opaque: {
              chatId: 42,
              messageId: 200,
              messageThreadId: null,
            },
          },
        },
        value: undefined,
      }),
    ]);
  });

  it("rejects supergroup messages after hot-removing the authorized supergroup", async () => {
    const adapter = new TelegramAdapter({
      api: fakeTelegramApi(),
      config: {
        authorizedActorIds: [{ id: "42", displayName: "" }],
        authorizedSupergroupIds: [{ id: "-100123", displayName: "Claw Dev" }],
        botToken: "token",
        channel: "telegram",
      },
      now: () => 1_700_000_000_000,
      store: fakeCallbackStore(),
    });
    const events: MessagingInboundEvent[] = [];
    const rejected: string[] = [];
    adapter.onInboundRejected?.((event) => {
      rejected.push(event.reason);
    });
    await adapter.start(async (event) => {
      events.push(event);
    });

    await adapter.handleUpdate({
      update_id: 100,
      message: {
        chat: {
          id: -100123,
          title: "Claw Dev",
          type: "supergroup",
        },
        date: 1_700_000_000,
        from: {
          first_name: "Harold",
          id: 42,
          username: "fixtureuser",
        },
        message_id: 500,
        text: "before",
      },
    });
    await adapter.updateAuthorization({
      authorizedActorIds: ["42"],
      authorizedConversationIds: [],
    });
    await adapter.handleUpdate({
      update_id: 101,
      message: {
        chat: {
          id: -100123,
          title: "Claw Dev",
          type: "supergroup",
        },
        date: 1_700_000_001,
        from: {
          first_name: "Harold",
          id: 42,
          username: "fixtureuser",
        },
        message_id: 501,
        text: "after",
      },
    });

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      kind: "text",
      text: "before",
      providerSentAt: 1_700_000_000_000,
      receivedAt: 1_700_000_000_000,
    });
    expect(rejected).toEqual(["unauthorized-conversation"]);
  });

  it("normalizes Telegram topics with their containing conversation", async () => {
    const adapter = new TelegramAdapter({
      api: fakeTelegramApi(),
      config: {
        authorizedActorIds: [{ id: "42", displayName: "" }],
        authorizedSupergroupIds: [{ id: "-100123", displayName: "Claw Dev" }],
        botToken: "token",
        channel: "telegram",
      },
      now: () => 1_700_000_000_000,
      store: fakeCallbackStore(),
    });
    const events: MessagingInboundEvent[] = [];
    await adapter.start(async (event) => {
      events.push(event);
    });

    await adapter.handleUpdate({
      update_id: 102,
      message: {
        chat: {
          id: -100123,
          title: "Claw Dev",
          type: "supergroup",
        },
        date: 1_700_000_002,
        from: {
          first_name: "Harold",
          id: 42,
          username: "fixtureuser",
        },
        message_id: 502,
        message_thread_id: 77,
        text: "topic request",
      },
    });

    expect(events[0]).toMatchObject({
      channel: {
        channel: "telegram",
        conversation: {
          id: "77",
          kind: "topic",
          parentConversationId: "-100123",
          parentId: "-100123",
          parentTitle: "Claw Dev",
        },
      },
      kind: "text",
      text: "topic request",
    });
  });

  it("requires a thread ID before dispatching any update marked as a topic message", async () => {
    await fc.assert(fc.asyncProperty(
      fc.integer({ min: 2, max: 2_000_000 }),
      fc.constantFrom("command", "callback"),
      fc.constantFrom("general", "topic", "missing"),
      async (id, kind, route) => {
        const answerCallbackQuery = vi.fn(async () => true);
        const sendMessage = vi.fn(fakeTelegramApi().sendMessage);
        const warn = vi.fn();
        const listener = vi.fn(async (_event: MessagingInboundEvent) => {});
        const adapter = new TelegramAdapter({
          api: { ...fakeTelegramApi(), answerCallbackQuery, sendMessage },
          config: {
            channel: "telegram",
            botToken: "token",
            authorizedActorIds: [{ id: "42", displayName: "" }],
            authorizedSupergroupIds: [{ id: "-100123", displayName: "Ops" }],
          },
          logger: { debug: vi.fn(), warn },
          pollOnStart: false,
        });
        await adapter.start(listener);
        const actor = { id: 42 };
        const message = {
          chat: { id: -100123, type: "supergroup" as const, is_forum: true as const },
          from: actor,
          message_id: id + 1,
          text: "/resume@TestBot",
          ...(route === "general" ? {} : { is_topic_message: true as const }),
          ...(route === "topic" ? { message_thread_id: id } : {}),
        };
        await adapter.handleUpdate(kind === "command"
          ? { update_id: id, message }
          : {
              update_id: id,
              callback_query: { id: String(id), data: "tg:012345678901234567", from: actor, message },
            });

        if (route === "missing") {
          expect(listener).not.toHaveBeenCalled();
          expect(warn).toHaveBeenCalledWith("telegram inbound ignored: topic ID is missing", {
            updateId: id,
            messageId: id + 1,
          });
          if (kind === "callback") {
            expect(answerCallbackQuery).toHaveBeenCalledWith({
              callback_query_id: String(id),
              text: "Telegram did not identify this topic. Reopen it and try again.",
            });
          }
        } else {
          expect(listener).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
            kind,
            channel: expect.objectContaining({
              conversation: expect.objectContaining(route === "topic"
                ? { kind: "topic", id: String(id), parentId: "-100123" }
                : { kind: "channel", id: "-100123" }),
            }),
          }));
        }
        expect(sendMessage).not.toHaveBeenCalled();
      },
    ));
  });

  it("silently drops chatter with a missing topic ID if the actor or group is unauthorized", async () => {
    await fc.assert(fc.asyncProperty(
      fc.integer({ min: 2, max: 2_000_000 }),
      fc.constantFrom("actor", "group", "both"),
      async (id, unauthorized) => {
        const warn = vi.fn();
        const listener = vi.fn(async () => {});
        const adapter = new TelegramAdapter({
          api: fakeTelegramApi(),
          config: {
            channel: "telegram",
            botToken: "token",
            authorizedActorIds: [{ id: "42", displayName: "" }],
            authorizedSupergroupIds: [{ id: "-100123", displayName: "Ops" }],
          },
          logger: { debug: vi.fn(), warn },
          pollOnStart: false,
        });
        await adapter.start(listener);
        await adapter.handleUpdate({
          update_id: id,
          message: {
            chat: { id: unauthorized === "actor" ? -100123 : -100124, type: "supergroup", is_forum: true },
            from: { id: unauthorized === "group" ? 42 : 43 },
            is_topic_message: true,
            message_id: id + 1,
            text: "ordinary conversation",
          },
        });

        expect(listener).not.toHaveBeenCalled();
        expect(warn).not.toHaveBeenCalled();
      },
    ));
  });
});

describe("TelegramAdapter source-relative delivery", () => {
  function adapterWithCapture(): {
    adapter: TelegramAdapter;
    sent: TelegramSendMessageRequest[];
  } {
    const sent: TelegramSendMessageRequest[] = [];
    const api: TelegramBotApi = {
      ...fakeTelegramApi(),
      sendMessage: async (request) => {
        sent.push(request);
        return {
          chat: { id: Number(request.chat_id), type: "supergroup" },
          message_id: 500,
        };
      },
    };
    const adapter = new TelegramAdapter({
      api,
      config: {
        authorizedActorIds: [{ id: "42", displayName: "" }],
        authorizedSupergroupIds: [{ id: "-100123", displayName: "Ops" }],
        botToken: "token",
        channel: "telegram",
      },
      now: () => 1_700_000_000_000,
      store: fakeCallbackStore(),
    });
    return { adapter, sent };
  }

  function topicReplyIntent(sourceRelative: "source_thread" | "source_channel") {
    return {
      id: `automation-reply-${sourceRelative}`,
      kind: "message" as const,
      createdAt: 1,
      role: "assistant" as const,
      delivery: { sourceRelative },
      parts: [{ type: "text" as const, text: "Investigated alert" }],
      audit: {
        actor: { platformUserId: "42" },
        channel: {
          channel: "telegram" as const,
          conversation: {
            id: "77",
            kind: "topic" as const,
            parentId: "-100123",
            title: "Incidents",
            parentTitle: "Ops",
          },
        },
        occurredAt: 1,
      },
    };
  }

  it("replies inside the originating forum topic for source_thread", async () => {
    const { adapter, sent } = adapterWithCapture();

    await adapter.deliver(topicReplyIntent("source_thread"));

    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      chat_id: -100123,
      message_thread_id: 77,
    });
    expect(sent[0]?.text).toContain("Investigated alert");
  });

  it.each([
    ["Bad Request: message thread not found", "Telegram could not find the target topic."],
    ["Bad Request: TOPIC_DELETED", "Telegram could not find the target topic."],
    ["Bad Request: TOPIC_CLOSED", "The target Telegram topic is closed."],
  ])("reports %s without sending outside the topic", async (description, errorMessage) => {
    const sendMessage = vi.fn().mockRejectedValue(new Error(description));
    const adapter = new TelegramAdapter({
      api: { ...fakeTelegramApi(), sendMessage },
      config: { channel: "telegram", botToken: "token", authorizedActorIds: [] },
    });

    const result = await adapter.deliver(topicReplyIntent("source_thread"));

    expect(sendMessage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      chat_id: -100123,
      message_thread_id: 77,
    }));
    expect(result).toMatchObject({ outcome: "failed", errorMessage });
  });

  it("replies at the supergroup level (no topic) for source_channel", async () => {
    const { adapter, sent } = adapterWithCapture();

    await adapter.deliver(topicReplyIntent("source_channel"));

    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ chat_id: -100123 });
    expect(sent[0]?.message_thread_id).toBeUndefined();
  });

  it("reports title support only for forum topics", () => {
    const { adapter } = adapterWithCapture();

    expect(adapter.supportsConversationTitle({
      channel: topicReplyIntent("source_thread").audit.channel,
    })).toBe(true);
    expect(adapter.supportsConversationTitle({
      channel: {
        channel: "telegram",
        conversation: {
          id: "-100123",
          kind: "channel",
        },
      },
    })).toBe(false);
  });
});

function createGrammyBot(): TelegramGrammyBotLike & {
  api: {
    answerCallbackQuery: ReturnType<typeof vi.fn>;
    closeForumTopic: ReturnType<typeof vi.fn>;
    createForumTopic: ReturnType<typeof vi.fn>;
    deleteWebhook: ReturnType<typeof vi.fn>;
    deleteForumTopic: ReturnType<typeof vi.fn>;
    deleteMessage: ReturnType<typeof vi.fn>;
    editForumTopic: ReturnType<typeof vi.fn>;
    editMessageText: ReturnType<typeof vi.fn>;
    getFile: ReturnType<typeof vi.fn>;
    getChatMember: ReturnType<typeof vi.fn>;
    getMe: ReturnType<typeof vi.fn>;
    getWebhookInfo: ReturnType<typeof vi.fn>;
    pinChatMessage: ReturnType<typeof vi.fn>;
    sendChatAction: ReturnType<typeof vi.fn>;
    sendDocument: ReturnType<typeof vi.fn>;
    sendMessage: ReturnType<typeof vi.fn>;
    sendRichMessage: ReturnType<typeof vi.fn>;
    sendPhoto: ReturnType<typeof vi.fn>;
    reopenForumTopic: ReturnType<typeof vi.fn>;
    setMyCommands: ReturnType<typeof vi.fn>;
    unpinChatMessage: ReturnType<typeof vi.fn>;
  };
} {
  return {
    api: {
      answerCallbackQuery: vi.fn(async () => true),
      closeForumTopic: vi.fn(async () => true),
      createForumTopic: vi.fn(async (_chatId, name) => ({
        message_thread_id: 44,
        name,
      })),
      deleteWebhook: vi.fn(async () => true),
      deleteForumTopic: vi.fn(async () => true),
      deleteMessage: vi.fn(async () => true),
      editForumTopic: vi.fn(async () => true),
      editMessageText: vi.fn(
        async (
          chatId: number | string,
          messageId: number,
          _text: Parameters<TelegramGrammyBotLike["api"]["editMessageText"]>[2],
          _other?: Omit<
            TelegramEditMessageTextRequest,
            "chat_id" | "message_id" | "text"
          >,
        ) => ({
          chat: {
            id: Number(chatId),
            type: "private" as const,
          },
          message_id: messageId,
        }),
      ),
      getFile: vi.fn(async () => ({ file_path: "documents/file.txt" })),
      getChatMember: vi.fn(async () => ({
        can_delete_messages: true,
        can_manage_topics: true,
        status: "administrator" as const,
      })),
      getMe: vi.fn(async () => ({ id: 123, is_bot: true, username: "TestBot" })),
      getWebhookInfo: vi.fn(async () => ({ url: "" })),
      pinChatMessage: vi.fn(
        async (
          _chatId: number | string,
          _messageId: number,
          _other?: Omit<TelegramPinChatMessageRequest, "chat_id" | "message_id">,
        ) => true,
      ),
      sendChatAction: vi.fn(
        async (
          _chatId: number | string,
          _action: TelegramSendChatActionRequest["action"],
          _other?: Omit<TelegramSendChatActionRequest, "chat_id" | "action">,
        ) => true,
      ),
      sendDocument: vi.fn(
        async (
          chatId: number | string,
          _document: unknown,
          _other?: Omit<
            TelegramSendDocumentRequest,
            "chat_id" | "document" | "filename"
          >,
        ) => ({
          chat: {
            id: Number(chatId),
            type: "private" as const,
          },
          message_id: 202,
        }),
      ),
      sendMessage: vi.fn(
        async (
          chatId: number | string,
          _text: string,
          _other?: Omit<TelegramSendMessageRequest, "chat_id" | "text">,
        ) => ({
          chat: {
            id: Number(chatId),
            type: "private" as const,
          },
          message_id: 200,
        }),
      ),
      sendRichMessage: vi.fn(async (chatId: number | string) => ({
        chat: { id: Number(chatId), type: "private" as const }, message_id: 300,
      })),
      sendPhoto: vi.fn(
        async (
          chatId: number | string,
          _photo: string,
          _other?: Omit<TelegramSendPhotoRequest, "chat_id" | "photo" | "filename">,
        ) => ({
          chat: {
            id: Number(chatId),
            type: "private" as const,
          },
          message_id: 201,
        }),
      ),
      reopenForumTopic: vi.fn(async () => true),
      setMyCommands: vi.fn(async () => true),
      unpinChatMessage: vi.fn(
        async (
          _chatId: number | string,
          _messageId?: number,
          _other?: Omit<TelegramUnpinChatMessageRequest, "chat_id" | "message_id">,
        ) => true,
      ),
    },
  };
}

function fakeCallbackStore(): MessagingCallbackHandleStore & {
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
          && record.channel.conversation.id === params.channel.conversation.id,
      ),
    upsertCallbackHandle: async (record) => {
      records.push(record);
      return record;
    },
  };
}

function fakeTelegramApi(): TelegramBotApi {
  return {
    answerCallbackQuery: async () => true,
    closeForumTopic: async () => true,
    createForumTopic: async (request) => ({
      message_thread_id: 44,
      name: request.name,
    }),
    deleteWebhook: async () => true,
    deleteForumTopic: async () => true,
    editForumTopic: async () => true,
    editMessageText: async (request) => ({
      chat: {
        id: Number(request.chat_id),
        type: "private",
      },
      message_id: request.message_id,
    }),
    getFile: async () => ({ file_path: "documents/file.txt" }),
    getChatMember: async () => ({
      can_delete_messages: true,
      can_manage_topics: true,
      status: "administrator",
    }),
    getMe: async () => ({ id: 123, is_bot: true, username: "TestBot" }),
    getWebhookInfo: async () => ({ url: "" }),
    pinChatMessage: async () => true,
    sendChatAction: async () => true,
    sendDocument: async (request) => ({
      chat: {
        id: Number(request.chat_id),
        type: "private",
      },
      message_id: 202,
    }),
    sendMessage: async (request) => ({
      chat: {
        id: Number(request.chat_id),
        type: "private",
      },
      message_id: 200,
    }),
    sendPhoto: async (request) => ({
      chat: {
        id: Number(request.chat_id),
        type: "private",
      },
      message_id: 201,
    }),
    reopenForumTopic: async () => true,
    setMyCommands: async () => true,
    unpinChatMessage: async () => true,
  };
}


describe("telegram automation DM addressing", () => {
  it("resolves a contact and delivers through the provider", async () => {
    const userId = "42";
    const api = fakeTelegramApi();
    const send = vi.spyOn(api, "sendMessage");
    const adapter = new TelegramAdapter({
      api, store: fakeCallbackStore(),
      config: { channel: "telegram", botToken: "token", authorizedActorIds: [{ id: "42", displayName: "Peer" }] },
    });
    const events: MessagingInboundEvent[] = [];
    await adapter.start(async (event) => { events.push(event); });
    await adapter.handleUpdate({ update_id: 10, message: {
      message_id: 20, chat: { id: 42, type: "private" },
      from: { id: 42, first_name: "Peer" }, text: "DM alert",
    } });
    expect(events[0]).toMatchObject({ kind: "text", channel: { conversation: { id: userId, kind: "dm" } } });
    const resolved = await adapter.resolveDirectConversation(userId);
    expect(resolved).toMatchObject({ outcome: "resolved", conversation: { id: userId, kind: "dm" } });
    const result = await adapter.deliver({
      id: "automation-dm", kind: "message", role: "assistant", createdAt: 1,
      parts: [{ type: "text", text: "Automation completed" }],
      audit: { actor: { platformUserId: "automation" }, channel: { channel: "telegram", conversation: resolved.conversation! }, occurredAt: 1 },
    });
    expect(result.outcome).toMatch(/presented/);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ chat_id: 42 }));
    expect(await adapter.resolveDirectConversation("invalid recipient !")).toMatchObject({ outcome: "failed" });
    await adapter.stop();
  });
});

/**
 * Before the observed set, a Telegram group automation fired only for
 * authorized contacts: every other sender's message was dropped at the actor
 * gate, including the alert bots such automations usually watch.
 */
describe("observed groups", () => {
  const GROUP = { id: -100123, title: "Ops", type: "supergroup" as const };
  const OUTSIDER = { first_name: "Alertbot", id: 777, is_bot: true, username: "alertbot" };

  const startObserved = async (observed: string[]) => {
    const adapter = new TelegramAdapter({
      api: fakeTelegramApi(),
      config: {
        authorizedActorIds: [{ id: "42", displayName: "" }],
        authorizedSupergroupIds: [{ id: "-100123", displayName: "Ops" }],
        botToken: "token",
        channel: "telegram",
      },
      now: () => 1_700_000_000_000,
      store: fakeCallbackStore(),
    });
    const events: MessagingInboundEvent[] = [];
    const rejected: MessagingRejectedInboundEvent[] = [];
    adapter.onInboundRejected?.((event) => {
      rejected.push(event);
    });
    await adapter.start(async (event) => {
      events.push(event);
    });
    adapter.updateObservedConversations(observed);
    let messageId = 900;
    const send = async (text: string, chat: { id: number; title: string; type: "supergroup" } = GROUP) =>
      await adapter.handleUpdate({
        update_id: messageId,
        message: { chat, date: 1_700_000_000, from: OUTSIDER, message_id: messageId++, text },
      });
    return { events, rejected, send };
  };

  it("forwards an outside sender's message in a watched group as observed only", async () => {
    const { events, rejected, send } = await startObserved(["-100123"]);

    await send("ERROR: disk full on db-3");

    expect(events).toEqual([
      expect.objectContaining({
        kind: "text",
        observedOnly: true,
        text: "ERROR: disk full on db-3",
        actor: expect.objectContaining({ platformUserId: "777" }),
      }),
    ]);
    expect(rejected).toEqual([]);
  });

  it("still drops an outside sender in a group nothing watches", async () => {
    const { events, send } = await startObserved([]);

    await send("chatter");

    expect(events).toEqual([]);
  });

  // `fakeTelegramApi` answers getMe as @TestBot.
  it.each(["/status", "@TestBot /status", "@TestBot"])(
    "rejects an outside sender's command %j in a watched group",
    async (text) => {
      // Observation is not authorization, and it must not hide the attempt.
      const { events, rejected, send } = await startObserved(["-100123"]);

      await send(text);

      expect(events).toEqual([]);
      expect(rejected).toEqual([
        expect.objectContaining({ kind: "command", reason: "unauthorized-actor" }),
      ]);
    },
  );

  it("keeps the group gate: a watched but unauthorized group stays dropped", async () => {
    const { events, send } = await startObserved(["-100999"]);

    await send("alert", { id: -100999, title: "Elsewhere", type: "supergroup" });

    expect(events).toEqual([]);
  });

  it("warns once when group privacy hides a watched group's messages", async () => {
    // With Group Privacy on, Telegram never delivers ordinary group messages
    // to the bot at all. No adapter change fixes that, so it is logged.
    const api = fakeTelegramApi();
    api.getMe = vi.fn(async () => ({
      id: 1,
      is_bot: true,
      username: "PwrAgentBot",
      can_read_all_group_messages: false,
    }));
    const logger = { debug: vi.fn(), warn: vi.fn() };
    const adapter = new TelegramAdapter({
      api,
      config: {
        authorizedActorIds: [{ id: "42", displayName: "" }],
        botToken: "token",
        channel: "telegram",
      },
      logger,
      now: () => 1_700_000_000_000,
      store: fakeCallbackStore(),
    });
    await adapter.start(async () => undefined);
    const privacyWarnings = () =>
      logger.warn.mock.calls.filter(([message]) => String(message).includes("group privacy"));

    adapter.updateObservedConversations(["42"]);
    expect(privacyWarnings()).toHaveLength(0);
    adapter.updateObservedConversations(["-100123"]);
    adapter.updateObservedConversations(["-100123", "-100456"]);
    expect(privacyWarnings()).toEqual([
      [expect.stringContaining("group privacy is on"), { groupIds: ["-100123"] }],
    ]);
    await adapter.stop();
  });
});
