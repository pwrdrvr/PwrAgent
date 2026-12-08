import fc from "fast-check";
import type {
  MessagingDeliveryResult,
  MessagingInboundEvent,
  MessagingQuestionnaireIntent,
  MessagingSurfaceIntent,
} from "../index";
import {
  MESSAGING_COMMAND_CATALOG,
  MESSAGING_HELP_ACTION_COMMANDS,
  MESSAGING_SURFACE_INTENT_KINDS,
  extractMessagingPairingToken,
  formatMessagingQuestionnaireText,
  looksLikePairingAttempt,
  messagingQuestionnaireAnswerDisplay,
  messagingMultiAnswerWithCustom,
  messagingQuestionnaireActions,
  messagingQuestionnaireAnswerComplete,
  normalizeMessagingQuestionnaireIntent,
  matchMessagingCommandVerb,
  toggleMessagingQuestionnaireOption,
} from "../index";

type FakeProvider = {
  deliver(intent: MessagingSurfaceIntent): Promise<MessagingDeliveryResult>;
  start(listener: (event: MessagingInboundEvent) => Promise<void>): Promise<void>;
};

describe("messaging interface package", () => {
  it("exposes one canonical command surface to orchestration and providers", () => {
    expect(MESSAGING_COMMAND_CATALOG.map((command) => command.verb)).toEqual([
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
    expect(MESSAGING_HELP_ACTION_COMMANDS.map((command) => command.verb)).toEqual([
      "resume",
      "agent",
      "new",
      "status",
      "detach",
      "monitor",
      "scheduled",
      "help",
    ]);
    expect(matchMessagingCommandVerb(" /SCHEDULE ")).toBe("schedule");
  });

  it("exports provider-facing contracts from a single entry point", async () => {
    const provider: FakeProvider = {
      async deliver(intent) {
        return {
          channel: intent.kind === "dismiss" ? intent.targetSurface.channel : "telegram",
          deliveredAt: 1000,
          outcome: "presented",
        };
      },
      async start(listener) {
        await listener({
          actor: {
            platformUserId: "user-1",
          },
          channel: {
            channel: "telegram",
            conversation: {
              id: "chat-1",
              kind: "dm",
            },
          },
          id: "event-1",
          kind: "text",
          receivedAt: 1000,
          text: "hello",
        });
      },
    };

    const seen: MessagingInboundEvent[] = [];
    await provider.start(async (event) => {
      seen.push(event);
    });

    await expect(
      provider.deliver({
        createdAt: 1000,
        id: "intent-1",
        kind: "message",
        parts: [
          {
            markdown: "plain",
            text: "hello",
            type: "text",
          },
        ],
      }),
    ).resolves.toMatchObject({
      channel: "telegram",
      outcome: "presented",
    });
    expect(seen).toMatchObject([
      {
        kind: "text",
        text: "hello",
      },
    ]);
    expect(MESSAGING_SURFACE_INTENT_KINDS).toContain("message");
    expect(MESSAGING_SURFACE_INTENT_KINDS).toContain("stream_update");
  });

  it("extracts pairing tokens from plain text, mention, and legacy forms", () => {
    const token = "123456789ABCDEFGHJKLMNPQRSTUVWXY";

    expect(extractMessagingPairingToken(`pair ${token}`)).toBe(token);
    expect(extractMessagingPairingToken(`@PwrAgentBot pair ${token}`)).toBe(token);
    expect(extractMessagingPairingToken(`please pair ${token}`)).toBe(token);
    expect(extractMessagingPairingToken(`pwragent_pair ${token}`)).toBe(token);
    expect(extractMessagingPairingToken(`/pair ${token}`)).toBe(token);
    expect(extractMessagingPairingToken(`/pwragent_pair ${token}`)).toBe(token);
  });

  it("treats Unicode whitespace between command and token as a separator", () => {
    // U+00A0 NO-BREAK SPACE — Telegram iOS / some clipboard pipelines
    // substitute this for a plain space when pasting. Before the
    // tokenizer learned to recognize Unicode whitespace, a paste like
    // this would tokenize as one big "pair <token>" blob and
    // `extractMessagingPairingToken` would return undefined — silently
    // dropping the operator's pairing attempt.
    const token = "123456789ABCDEFGHJKLMNPQRSTUVWXY";
    expect(extractMessagingPairingToken(`pair\u00a0${token}`)).toBe(token);
    expect(extractMessagingPairingToken(`pair\u202f${token}`)).toBe(token);
    expect(extractMessagingPairingToken(`pair\u2009${token}`)).toBe(token);
    expect(extractMessagingPairingToken(`pair\u3000${token}`)).toBe(token);
  });

  it("looksLikePairingAttempt routes typo'd / malformed tokens through", () => {
    // Source of truth: the runtime's `handlePairingInbound` runs the
    // strict token validation, not the adapter. Adapters use this
    // looser predicate so a `pair <garbage>` typed in a fresh group
    // routes to the runtime (which replies with "That PwrAgent
    // pairing token is invalid or expired.") instead of being silently
    // dropped at the conversation-authorization check.
    expect(looksLikePairingAttempt("pair garbage")).toBe(true);
    expect(looksLikePairingAttempt("pair x")).toBe(true);
    expect(looksLikePairingAttempt("/pair anything")).toBe(true);
    expect(looksLikePairingAttempt("@PwrAgentBot pair anything")).toBe(true);
    expect(looksLikePairingAttempt("pwragent_pair anything")).toBe(true);
    // Negative cases: no pairing keyword, or keyword with no follow-up.
    expect(looksLikePairingAttempt("hello world")).toBe(false);
    expect(looksLikePairingAttempt("pair")).toBe(false);
    expect(looksLikePairingAttempt("")).toBe(false);
    // Mid-sentence "pair" followed by another word IS a false-positive
    // by design — we'd rather route an over-broad match to the runtime
    // (which replies with a friendly "invalid or expired" if it's not
    // a real pairing) than silently drop a real pairing attempt at the
    // adapter. Verifying the over-broad behavior so it isn't tightened
    // later without a conscious trade-off.
    expect(looksLikePairingAttempt("the word pair appears here")).toBe(true);
  });

  it("bounds pairing scans over untrusted message text", () => {
    const token = "123456789ABCDEFGHJKLMNPQRSTUVWXY";
    const largePayload = "x".repeat(1_000_000);

    expect(extractMessagingPairingToken(`pair ${token} ${largePayload}`)).toBe(token);
    expect(extractMessagingPairingToken(`${largePayload} pair ${token}`)).toBeUndefined();
    expect(extractMessagingPairingToken(`pair ${largePayload}`)).toBeUndefined();
  });

  it("normalizes legacy questionnaire intents before deriving actions", () => {
    const legacyIntent = {
      id: "intent-questionnaire-legacy",
      kind: "questionnaire",
      createdAt: 1000,
      currentIndex: 0,
      questions: [
        {
          id: "q1",
          question: "First?",
          options: [
            {
              id: "q1:option:1",
              label: "First option",
            },
          ],
        },
      ],
    } as unknown as MessagingQuestionnaireIntent;

    expect(normalizeMessagingQuestionnaireIntent(legacyIntent)).toMatchObject({
      answers: [null],
      currentIndex: 0,
      phase: "answering",
    });
    expect(messagingQuestionnaireActions(legacyIntent)).toEqual([
      expect.objectContaining({
        id: "q1:option:1",
        label: "First option",
      }),
    ]);
  });

  it("lets an asked-without-pausing questionnaire be skipped and asks for typed answers", () => {
    const intent: MessagingQuestionnaireIntent = {
      id: "intent-async-question",
      kind: "questionnaire",
      createdAt: 1000,
      answers: [null],
      asyncReply: { backend: "codex", itemId: "call-question", threadId: "thread-1" },
      currentIndex: 0,
      phase: "answering",
      questions: [{
        id: "q1",
        question: "Which endpoints does the profile list?",
        options: [],
        allowFreeform: true,
      }],
    };

    expect(messagingQuestionnaireActions(intent)).toEqual([
      expect.objectContaining({ id: "questionnaire:skip", label: "Skip", fallbackText: "skip" }),
    ]);
    expect(formatMessagingQuestionnaireText(intent)).toContain("Reply with your answer.");
    expect(formatMessagingQuestionnaireText(intent)).not.toContain("Other:");

    const skipped = { ...intent, phase: "skipped" as const };
    expect(messagingQuestionnaireActions(skipped)).toEqual([]);
    expect(formatMessagingQuestionnaireText(skipped)).toBe(
      "Skipped questions\n\n1. Which endpoints does the profile list?",
    );
    expect(messagingQuestionnaireActions({ ...intent, asyncReply: undefined })).toEqual([]);
  });

  it("masks secret questionnaire answers in provider-visible text", () => {
    const intent = {
      id: "intent-questionnaire-secret",
      kind: "questionnaire",
      createdAt: 1000,
      currentIndex: 0,
      phase: "review",
      answers: [
        {
          kind: "custom",
          value: "sk-live-secret",
        },
        {
          kind: "custom",
          value: "normal answer",
        },
      ],
      questions: [
        {
          id: "token",
          question: "Token?",
          options: [],
          allowFreeform: true,
          secret: true,
        },
        {
          id: "note",
          question: "Note?",
          options: [],
          allowFreeform: true,
        },
      ],
    } satisfies MessagingQuestionnaireIntent;

    const reviewText = formatMessagingQuestionnaireText(intent);
    expect(reviewText).toContain("Secret answer provided");
    expect(reviewText).toContain("Custom: normal answer");
    expect(reviewText).not.toContain("sk-live-secret");

    const answeringText = formatMessagingQuestionnaireText({
      ...intent,
      currentIndex: 0,
      phase: "answering",
    });
    expect(answeringText).toContain("Current answer: Secret answer provided");
    expect(answeringText).not.toContain("sk-live-secret");
  });

  it("shows option labels even when a questionnaire question is secret", () => {
    expect(
      messagingQuestionnaireAnswerDisplay(
        {
          kind: "option",
          optionId: "precedence:option:1",
          value: "Project setting wins",
        },
        { secret: true },
      ),
    ).toBe("Project setting wins");
    expect(
      messagingQuestionnaireAnswerDisplay(
        {
          kind: "custom",
          value: "private explanation",
        },
        { secret: true },
      ),
    ).toBe("Secret answer provided");
  });

  it("shows secret-question option labels in questionnaire answer summaries", () => {
    const intent = {
      id: "intent-questionnaire-secret-option",
      kind: "questionnaire",
      createdAt: 1000,
      currentIndex: 0,
      phase: "answering",
      answers: [
        {
          kind: "option",
          optionId: "precedence:option:1",
          value: "Project setting wins",
        },
      ],
      questions: [
        {
          id: "precedence",
          question: "Which setting takes precedence?",
          options: [
            {
              id: "precedence:option:1",
              label: "Project setting wins",
            },
          ],
          allowFreeform: true,
          secret: true,
        },
      ],
    } satisfies MessagingQuestionnaireIntent;

    expect(formatMessagingQuestionnaireText(intent)).toContain(
      "Current answer: Project setting wins",
    );
    expect(
      formatMessagingQuestionnaireText({ ...intent, phase: "review" }),
    ).toContain("Answer: Project setting wins");
    const submittedText = formatMessagingQuestionnaireText({
      ...intent,
      phase: "submitted",
    });
    expect(submittedText).toContain("Submitted answers");
    expect(submittedText).toContain("Answer: Project setting wins");
    expect(submittedText).not.toContain("Secret answer provided");
  });

  it("does not throw on fuzzed pairing-like payloads", () => {
    let seed = 0x5eed;
    const next = () => {
      seed = (seed * 1_103_515_245 + 12_345) & 0x7fffffff;
      return seed;
    };
    const alphabet = "pair/PWRAGENT_  \t\r\n'\";--0123456789ABCDEFGHJKLMNPQRSTUVWXYZxyz";

    for (let caseIndex = 0; caseIndex < 500; caseIndex += 1) {
      const length = next() % 2048;
      let payload = "";
      for (let index = 0; index < length; index += 1) {
        payload += alphabet[next() % alphabet.length];
      }
      expect(() => extractMessagingPairingToken(payload)).not.toThrow();
    }
  });
});

describe("multi-select questionnaire answers", () => {
  it("hold exactly the toggled options, in listed order, beside the last custom answer (model)", () => {
    const question = {
      id: "fruits",
      question: "Pick fruits",
      multiSelect: true,
      allowFreeform: true,
      options: ["Apple", "Pear", "Plum"].map((label, index) => ({
        id: `fruits:option:${index + 1}`, label, value: label, fallbackText: String(index + 1),
      })),
    };
    const step = fc.oneof(
      fc.record({ toggle: fc.constantFrom("fruits:option:1", "fruits:option:2", "fruits:option:3", "other:option:1") }),
      fc.record({ custom: fc.constantFrom("", " Kiwi ", "Fig") }),
    );
    fc.assert(fc.property(fc.array(step, { maxLength: 10 }), (steps) => {
      let answer: ReturnType<typeof messagingMultiAnswerWithCustom> | null = null;
      const chosen = new Set<string>();
      let custom = "";
      for (const next of steps) {
        if ("toggle" in next) {
          const toggled = toggleMessagingQuestionnaireOption(question, answer, next.toggle);
          if (next.toggle.startsWith("other:")) {
            // An option the question does not list changes nothing.
            expect(toggled).toBeUndefined();
            continue;
          }
          answer = toggled!;
          if (chosen.has(next.toggle)) chosen.delete(next.toggle);
          else chosen.add(next.toggle);
        } else {
          answer = messagingMultiAnswerWithCustom(question, answer, next.custom);
          custom = next.custom.trim();
        }
      }
      const optionIds = question.options.filter((option) => chosen.has(option.id)).map((option) => option.id);
      const values = question.options.filter((option) => chosen.has(option.id)).map((option) => option.label);
      if (answer === null) return;
      expect(answer).toEqual({
        kind: "multi",
        optionIds,
        values,
        ...(custom ? { custom } : {}),
        value: [...values, ...(custom ? [custom] : [])].join(", "),
      });
      expect(messagingQuestionnaireAnswerComplete(answer)).toBe(values.length > 0 || custom.length > 0);
    }));
  });
});
