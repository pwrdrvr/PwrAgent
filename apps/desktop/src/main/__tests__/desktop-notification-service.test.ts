import { beforeEach, describe, expect, it, vi } from "vitest";
import fc from "fast-check";
import type { MessagingApprovalIntent } from "@pwragent/messaging-interface";
import type { NativeAlertObservation } from "../../shared/operator-alert-history";
import { buildApprovalIntent } from "../messaging/core/messaging-approval-renderer";
import { DesktopNotificationService } from "../shell/notifications/desktop-notification-service";

const {
  shownNotifications,
  getAllWindows,
  MockNotification,
} = vi.hoisted(() => {
  const shown: Array<{
    title: string;
    body: string;
    actions?: Array<{ type: string; text: string }>;
    instance: NotificationMock;
  }> = [];
  const windows = vi.fn(() => [] as Array<{
    isDestroyed: () => boolean;
    isFocused: () => boolean;
    isMinimized: () => boolean;
  }>);

  class NotificationMock {
    static isSupported = vi.fn(() => true);
    private actionHandler?: (
      details: { actionIndex?: number; preventDefault?: () => void },
      actionIndex: number,
      selectionIndex: number,
    ) => void;
    private clickHandler?: () => void;
    private closeHandler?: () => void;
    private failedHandler?: (error: string) => void;
    private showHandler?: () => void;

    constructor(
      private readonly payload: {
        title: string;
        body: string;
        actions?: Array<{ type: string; text: string }>;
      },
    ) {}

    on(
      event: "action" | "click" | "close" | "failed" | "show",
      handler: (
        details: { actionIndex?: number; preventDefault?: () => void },
        actionIndex: number,
        selectionIndex: number,
      ) => void,
    ): void {
      if (event === "show") {
        this.showHandler = () => {
          (handler as unknown as () => void)();
        };
        return;
      }
      if (event === "action") {
        this.actionHandler = handler;
        return;
      }
      if (event === "click") {
        this.clickHandler = () => {
          (handler as unknown as () => void)();
        };
        return;
      }
      if (event === "close") {
        this.closeHandler = () => {
          (handler as unknown as () => void)();
        };
        return;
      }
      if (event === "failed") {
        this.failedHandler = (error) => {
          (handler as unknown as (event: object, error: string) => void)({}, error);
        };
      }
    }

    show(): void {
      shown.push({
        title: this.payload.title,
        body: this.payload.body,
        actions: this.payload.actions,
        instance: this,
      });
    }

    emitAction(actionIndex: number): void {
      const event = { actionIndex, preventDefault: vi.fn() };
      this.actionHandler?.(event, actionIndex, -1);
    }

    emitClick(): void {
      this.clickHandler?.();
    }

    emitShow(): void {
      this.showHandler?.();
    }

    emitClose(): void {
      this.closeHandler?.();
    }

    emitFailed(error: string): void {
      this.failedHandler?.(error);
    }

    close(): void {
      this.emitClose();
    }
  }

  return {
    shownNotifications: shown,
    getAllWindows: windows,
    MockNotification: NotificationMock,
  };
});

vi.mock("electron", () => ({
  Notification: MockNotification,
  BrowserWindow: {
    getAllWindows,
  },
}));

function approvalIntent(params?: {
  body?: string;
  decisions?: MessagingApprovalIntent["decisions"];
}): MessagingApprovalIntent {
  return {
    id: "approval-intent-1",
    kind: "approval",
    createdAt: 1000,
    title: "Command Approval",
    body:
      params?.body ??
      [
        "Run command?",
        "Command:",
        "```shell",
        "npm view eslint",
        "```",
        "Reply with \"1\", \"2\", \"yes\", \"yes for this session\", \"no\", or use a button.",
      ].join("\n"),
    fallbackText: "Reply yes, yes for this session, no, cancel, or a choice number.",
    decisions:
      params?.decisions ??
      [
        {
          id: "approval:accept",
          label: "Approve once",
          decision: "accept",
          style: "primary",
          fallbackText: "1",
        },
        {
          id: "approval:decline",
          label: "Decline",
          decision: "decline",
          style: "danger",
          fallbackText: "no",
        },
      ],
  };
}

describe("DesktopNotificationService", () => {
  beforeEach(() => {
    shownNotifications.length = 0;
    MockNotification.isSupported.mockReturnValue(true);
    getAllWindows.mockReturnValue([]);
  });

  it("shows two routine notices and all three approvals across 30 completions in 30 minutes", () => {
    let now = 0;
    const service = new DesktopNotificationService(() => now);

    for (let minute = 0; minute < 30; minute++) {
      now = minute === 1 ? 0 : minute * 60_000;
      service.notifyTerminal({
        enabled: true,
        key: `codex:thread-${minute}:turn-terminal`,
        status: "completed",
        title: "PwrAgent turn completed",
        body: `Thread ${minute} completed`,
      });
      if (minute === 7 || minute === 14 || minute === 21) {
        service.notifyApproval({
          enabled: true,
          key: `codex:approval-${minute}`,
          intent: approvalIntent({ body: `Request ${minute}` }),
        });
      }
    }

    expect(shownNotifications.map(({ body }) => body)).toEqual([
      "Thread 0 completed",
      "Command Approval: Request 7",
      "Command Approval: Request 14",
      "Thread 15 completed",
      "Command Approval: Request 21",
    ]);
  });

  it("spends the shared 15-minute cooldown only on eligible, fresh routine terminal notifications", () => {
    const cooldownMs = 15 * 60_000;
    const event = fc.record({
      kind: fc.constantFrom("completed", "cancelled", "failed", "input"),
      enabled: fc.boolean(),
      focused: fc.boolean(),
      supported: fc.boolean(),
      elapsed: fc.oneof(fc.nat(cooldownMs), fc.constantFrom(0, cooldownMs - 1, cooldownMs)),
      redeliver: fc.boolean(),
    });

    fc.assert(fc.property(fc.array(event, { maxLength: 30, size: "max" }), (events) => {
      shownNotifications.length = 0;
      let now = 0;
      let lastRoutine: number | undefined;
      const expected: string[] = [];
      const service = new DesktopNotificationService(() => now);

      for (const [index, event] of events.entries()) {
        now += event.elapsed;
        const notice = {
          key: `thread-${index}`,
          enabled: event.enabled,
          title: event.kind,
          body: `Event ${index}`,
        };
        getAllWindows.mockReturnValue([
          { isDestroyed: () => false, isFocused: () => event.focused, isMinimized: () => false },
        ]);
        MockNotification.isSupported.mockReturnValue(event.supported);

        if (event.kind === "input") {
          service.notifyAttention(notice);
        } else {
          service.notifyTerminal({ ...notice, turnId: "turn-1", status: event.kind });
        }

        if (event.enabled && !event.focused && event.supported) {
          if (event.kind === "input" || event.kind === "failed") {
            expected.push(notice.body);
          } else if (lastRoutine === undefined || now - lastRoutine >= cooldownMs) {
            expected.push(notice.body);
            lastRoutine = now;
          } else if (event.redeliver) {
            now = lastRoutine + cooldownMs;
            service.notifyTerminal({ ...notice, turnId: "turn-1", status: event.kind });
          }
        }
      }

      expect(shownNotifications.map(({ body }) => body)).toEqual(expected);
    }));
  });

  it("drops a repeated ACP cancellation after cooldown without swallowing fresh turns or failures", () => {
    const cooldownMs = 15 * 60_000;
    let now = 0;
    const service = new DesktopNotificationService(() => now);
    const cancellation = {
      enabled: true,
      key: "acp:grok:thread-1:turn-terminal",
      turnId: "turn-1",
      status: "cancelled" as const,
      title: "Turn cancelled",
      body: "Cancelled",
    };
    const otherThread = { ...cancellation, key: "acp:grok:thread-2:turn-terminal" };
    service.notifyTerminal({
      enabled: true,
      status: "completed",
      title: "Turn completed",
      body: "First completion",
    });

    now = cooldownMs - 1;
    service.notifyTerminal(cancellation);
    service.notifyTerminal(otherThread);
    service.notifyTerminal({ ...otherThread, status: "failed", title: "Turn failed", body: "Failure" });

    now = cooldownMs;
    service.clearAttentionKey(cancellation.key);
    service.notifyTerminal(cancellation);
    service.notifyTerminal({
      ...cancellation,
      turnId: "turn-2",
      status: "completed",
      title: "Turn completed",
      body: "Fresh completion",
    });

    expect(shownNotifications.map(({ body }) => body)).toEqual([
      "First completion",
      "Failure",
      "Fresh completion",
    ]);
  });

  it.each([-3_600_000, 3_600_000])("expires at 15 elapsed minutes when the wall clock shifts by %i ms", (shiftMs) => {
    const cooldownMs = 15 * 60_000;
    let elapsedMs = 0;
    let wallAdjustmentMs = 0;
    const wallClock = vi.spyOn(Date, "now")
      .mockImplementation(() => 1_700_000_000_000 + elapsedMs + wallAdjustmentMs);
    const elapsedClock = vi.spyOn(performance, "now").mockImplementation(() => elapsedMs);
    try {
      const service = new DesktopNotificationService();
      const notify = (body: string) => service.notifyTerminal({
        enabled: true,
        status: "completed",
        title: "Turn completed",
        body,
      });
      notify("First completion");

      elapsedMs = cooldownMs - 1;
      wallAdjustmentMs = shiftMs;
      notify("Early completion");

      elapsedMs = cooldownMs;
      notify("On-time completion");

      expect(shownNotifications.map(({ body }) => body)).toEqual(["First completion", "On-time completion"]);
    } finally {
      elapsedClock.mockRestore();
      wallClock.mockRestore();
    }
  });

  it("emits attention notifications only once per key", () => {
    const service = new DesktopNotificationService();
    getAllWindows.mockReturnValue([
      { isDestroyed: () => false, isFocused: () => false, isMinimized: () => false },
    ]);

    service.notifyAttention({
      enabled: true,
      key: "codex:thread-1:req-1",
      title: "Approval needed",
      body: "Please approve",
    });
    service.notifyAttention({
      enabled: true,
      key: "codex:thread-1:req-1",
      title: "Approval needed",
      body: "Please approve",
    });

    expect(shownNotifications).toEqual([
      {
        title: "Approval needed",
        body: "Please approve",
        actions: undefined,
        instance: shownNotifications[0]?.instance,
      },
    ]);
  });

  it.each([
    {
      kind: "terminal",
      notify: (service: DesktopNotificationService) => service.notifyTerminal({
        enabled: true,
        status: "completed",
        title: "Turn completed",
        body: "Done",
      }),
    },
    {
      kind: "attention",
      notify: (service: DesktopNotificationService) => service.notifyAttention({
        enabled: true,
        key: "codex:thread-1:req-focused",
        title: "Approval needed",
        body: "Please approve",
      }),
    },
    {
      kind: "approval",
      notify: (service: DesktopNotificationService) => service.notifyApproval({
        enabled: true,
        key: "codex:thread-1:req-focused-approval",
        intent: approvalIntent(),
        onDecision: vi.fn(),
      }),
    },
  ])("does not emit $kind notifications while a window is focused", ({ notify }) => {
    const service = new DesktopNotificationService();
    getAllWindows.mockReturnValue([
      { isDestroyed: () => false, isFocused: () => true, isMinimized: () => false },
    ]);

    notify(service);

    expect(shownNotifications).toEqual([]);
  });

  it("renders terminal notifications as body-click notifications until explicit cleanup", () => {
    let now = 0;
    const service = new DesktopNotificationService(() => now);
    const onShow = vi.fn();
    getAllWindows.mockReturnValue([
      { isDestroyed: () => false, isFocused: () => false, isMinimized: () => false },
    ]);
    const serviceWithActionButtons = service as unknown as {
      supportsActionButtons: () => boolean;
    };
    const serviceWithLiveNotifications = service as unknown as {
      attentionKeys: Set<string>;
      liveNotifications: Set<unknown>;
    };
    vi.spyOn(
      serviceWithActionButtons,
      "supportsActionButtons",
    ).mockReturnValue(true);

    service.notifyTerminal({
      enabled: true,
      key: "codex:thread-1:turn-terminal",
      status: "completed",
      title: "PwrAgent turn completed",
      body: "PwrAgent > npm view eslint · turn completed.",
      onShow,
    });

    expect(shownNotifications[0]?.actions).toBeUndefined();
    expect(serviceWithLiveNotifications.liveNotifications.size).toBe(1);
    expect(
      serviceWithLiveNotifications.attentionKeys.has(
        "codex:thread-1:turn-terminal",
      ),
    ).toBe(true);

    shownNotifications[0]?.instance.emitClick();

    expect(onShow).toHaveBeenCalledTimes(1);
    expect(serviceWithLiveNotifications.liveNotifications.size).toBe(0);
    expect(
      serviceWithLiveNotifications.attentionKeys.has(
        "codex:thread-1:turn-terminal",
      ),
    ).toBe(true);

    now += 15 * 60_000;
    service.notifyTerminal({
      enabled: true,
      key: "codex:thread-1:turn-terminal",
      status: "completed",
      title: "PwrAgent turn completed",
      body: "PwrAgent > npm view eslint · turn completed again.",
      onShow,
    });
    expect(shownNotifications).toHaveLength(1);

    service.clearAttentionKey("codex:thread-1:turn-terminal");
    expect(
      serviceWithLiveNotifications.attentionKeys.has(
        "codex:thread-1:turn-terminal",
      ),
    ).toBe(false);
  });

  it("renders approval intents with a native approve action and opens the thread on click", () => {
    const service = new DesktopNotificationService();
    const onDecision = vi.fn();
    const onShow = vi.fn();
    getAllWindows.mockReturnValue([
      { isDestroyed: () => false, isFocused: () => false, isMinimized: () => false },
    ]);
    const serviceWithActionButtons = service as unknown as {
      supportsActionButtons: () => boolean;
    };
    vi.spyOn(
      serviceWithActionButtons,
      "supportsActionButtons",
    ).mockReturnValue(true);

    service.notifyApproval({
      enabled: true,
      key: "codex:thread-1:req-2",
      intent: approvalIntent(),
      onDecision,
      onShow,
    });

    expect(shownNotifications[0]?.actions).toEqual([
      { type: "button", text: "Approve" },
    ]);
    expect(shownNotifications[0]?.title).toBe("PwrAgent approval needed");
    expect(shownNotifications[0]?.body).toContain("Command Approval");
    expect(shownNotifications[0]?.body).toContain("npm view eslint");
    expect(shownNotifications[0]?.body).not.toContain("```shell");
    expect(shownNotifications[0]?.body).not.toContain("Reply with");

    shownNotifications[0]?.instance.emitClick();
    expect(onShow).toHaveBeenCalledTimes(1);
    expect(onDecision).not.toHaveBeenCalled();

    service.notifyApproval({
      enabled: true,
      key: "codex:thread-1:req-2b",
      intent: approvalIntent(),
      onDecision,
      onShow,
    });
    shownNotifications[1]?.instance.emitAction(0);
    shownNotifications[1]?.instance.emitClick();

    expect(onDecision).toHaveBeenCalledTimes(1);
    expect(onDecision).toHaveBeenLastCalledWith("accept");
    expect(onShow).toHaveBeenCalledTimes(1);
  });

  it("shows the transcript's MCP tool and target in chat and native approvals", () => {
    const service = new DesktopNotificationService();
    const onDecision = vi.fn();
    getAllWindows.mockReturnValue([
      { isDestroyed: () => false, isFocused: () => false, isMinimized: () => false },
    ]);
    vi.spyOn(service as unknown as { supportsActionButtons: () => boolean },
      "supportsActionButtons").mockReturnValue(true);

    fc.assert(fc.property(
      fc.stringMatching(/^[a-z][a-z0-9_]{2,24}$/),
      fc.integer({ min: 1, max: 1000 }),
      (name, number) => {
        const toolName = `mcp_pwragent_${name}`;
        const prompt = `Read pull request #${number}.`;
        const key = `request-${shownNotifications.length}`;
        const intent = buildApprovalIntent({
          createdAt: 0,
          id: key,
          request: {
            method: "item/commandExecution/requestApproval",
            params: {
              threadId: "thread-1",
              requestId: key,
              acpMcpToolName: toolName,
              prompt,
              acpPermissionOptions: [
                { optionId: "allow", name: "Allow", kind: "allow_once" },
              ],
            },
          },
        });
        service.notifyApproval({ enabled: true, key, intent, onDecision });
        expect(intent.title).toBe("MCP Tool Approval");
        expect(intent.body).toContain(toolName);
        expect(intent.body).toContain(prompt);
        const notification = shownNotifications.at(-1);
        expect(notification?.body).toBe(`MCP Tool Approval: ${toolName} · ${prompt}`);
        expect(notification?.actions).toEqual([{ type: "button", text: "Approve" }]);
        notification?.instance.emitClose();
      },
    ));
  });

  it("keeps the native approve action when a fallback prompt includes command details", () => {
    const service = new DesktopNotificationService();
    const onDecision = vi.fn();
    getAllWindows.mockReturnValue([
      { isDestroyed: () => false, isFocused: () => false, isMinimized: () => false },
    ]);
    const serviceWithActionButtons = service as unknown as {
      supportsActionButtons: () => boolean;
    };
    vi.spyOn(
      serviceWithActionButtons,
      "supportsActionButtons",
    ).mockReturnValue(true);

    service.notifyApproval({
      enabled: true,
      key: "codex:thread-1:req-fallback-command",
      intent: approvalIntent({
        body: [
          "Approve this action?",
          "Command:",
          "```shell",
          "npm view eslint",
          "```",
          "Reply with \"1\", \"2\", \"yes\", \"yes for this session\", \"no\", or use a button.",
        ].join("\n\n"),
      }),
      onDecision,
    });

    expect(shownNotifications[0]?.actions).toEqual([
      { type: "button", text: "Approve" },
    ]);
    expect(shownNotifications[0]?.body).toContain("npm view eslint");
    expect(shownNotifications[0]?.body).not.toContain("Approve this action?");
  });

  it("hides approve when approval details are truncated", () => {
    const service = new DesktopNotificationService();
    const onDecision = vi.fn();
    const onShow = vi.fn();
    getAllWindows.mockReturnValue([
      { isDestroyed: () => false, isFocused: () => false, isMinimized: () => false },
    ]);
    const serviceWithActionButtons = service as unknown as {
      supportsActionButtons: () => boolean;
    };
    vi.spyOn(
      serviceWithActionButtons,
      "supportsActionButtons",
    ).mockReturnValue(true);

    service.notifyApproval({
      enabled: true,
      key: "codex:thread-1:req-long-command",
      intent: approvalIntent({
        body: [
          "Run command?",
          "Command:",
          "```shell",
          `npm run deploy -- --target production ${"x".repeat(260)} --dangerous-flag`,
          "```",
          "Reply with \"1\", \"2\", \"yes\", \"yes for this session\", \"no\", or use a button.",
        ].join("\n"),
      }),
      onDecision,
      onShow,
    });

    expect(shownNotifications[0]?.body).toMatch(/\.\.\.$/);
    expect(shownNotifications[0]?.body).not.toContain("--dangerous-flag");
    expect(shownNotifications[0]?.actions).toBeUndefined();

    shownNotifications[0]?.instance.emitAction(0);
    expect(onDecision).not.toHaveBeenCalled();
    expect(onDecision).not.toHaveBeenCalledWith("accept");
  });

  it("retains live notifications until the native notification resolves", () => {
    const service = new DesktopNotificationService();
    const onDecision = vi.fn();
    getAllWindows.mockReturnValue([
      { isDestroyed: () => false, isFocused: () => false, isMinimized: () => false },
    ]);
    const serviceWithActionButtons = service as unknown as {
      supportsActionButtons: () => boolean;
    };
    const serviceWithLiveNotifications = service as unknown as {
      liveNotifications: Set<unknown>;
    };
    vi.spyOn(serviceWithActionButtons, "supportsActionButtons").mockReturnValue(true);

    service.notifyApproval({
      enabled: true,
      key: "codex:thread-1:req-live",
      intent: approvalIntent(),
      onDecision,
    });

    expect(serviceWithLiveNotifications.liveNotifications.size).toBe(1);

    shownNotifications[0]?.instance.emitAction(0);
    expect(serviceWithLiveNotifications.liveNotifications.size).toBe(0);

    service.notifyApproval({
      enabled: true,
      key: "codex:thread-1:req-click",
      intent: approvalIntent(),
      onDecision,
    });

    expect(serviceWithLiveNotifications.liveNotifications.size).toBe(1);
    shownNotifications[1]?.instance.emitClick();
    expect(serviceWithLiveNotifications.liveNotifications.size).toBe(0);
  });

  it("records Electron display, click, close and failure separately from submission", () => {
    const observations: NativeAlertObservation[] = [];
    const service = new DesktopNotificationService(undefined, (event) => observations.push(event));
    const options = { enabled: true, title: "private fixture title", body: "private fixture body" };
    service.notifyAttention({ ...options, key: "private-fixture-key" });
    service.notifyAttention({ ...options, key: "private-fixture-key" });
    service.notifyTerminal({ ...options, status: "failed" });
    expect(observations.map(({ phase }) => phase)).toEqual(["submitted", "submitted"]);
    shownNotifications[0]?.instance.emitShow();
    shownNotifications[0]?.instance.emitClick();
    shownNotifications[0]?.instance.emitClose();
    shownNotifications[1]?.instance.emitFailed("private fixture error");

    expect(observations.map(({ identity, ...event }) => ({
      ...event,
      attempt: identity === observations[0]?.identity ? 1 : 2,
    }))).toEqual([
      { category: "attention", surface: "native", phase: "submitted", attempt: 1 },
      { category: "turn-failed", surface: "native", phase: "submitted", attempt: 2 },
      { category: "attention", surface: "native", phase: "displayed", attempt: 1 },
      { category: "attention", surface: "native", phase: "clicked", attempt: 1 },
      { category: "attention", surface: "native", phase: "closed", attempt: 1 },
      { category: "turn-failed", surface: "native", phase: "failed", attempt: 2 },
    ]);
    expect(JSON.stringify(observations)).not.toContain("private");
  });

  it("releases a notification the OS refuses to show", () => {
    const service = new DesktopNotificationService();
    const serviceWithLiveNotifications = service as unknown as {
      liveNotifications: Set<unknown>;
    };

    service.notifyTerminal({
      enabled: true,
      status: "completed",
      title: "Turn complete",
      body: "Fixture thread finished.",
    });
    expect(serviceWithLiveNotifications.liveNotifications.size).toBe(1);

    shownNotifications[0]?.instance.emitFailed("Notifications are not allowed");
    expect(serviceWithLiveNotifications.liveNotifications.size).toBe(0);
  });

  it("closes a live attention notification when its key is cleared", () => {
    const service = new DesktopNotificationService();
    getAllWindows.mockReturnValue([
      { isDestroyed: () => false, isFocused: () => false, isMinimized: () => false },
    ]);
    const serviceWithLiveNotifications = service as unknown as {
      liveNotifications: Set<unknown>;
    };

    service.notifyAttention({
      enabled: true,
      key: "codex:thread-1:req-clear",
      title: "Approval needed",
      body: "Please approve",
    });

    expect(serviceWithLiveNotifications.liveNotifications.size).toBe(1);

    service.clearAttentionKey("codex:thread-1:req-clear");

    expect(serviceWithLiveNotifications.liveNotifications.size).toBe(0);

    service.notifyAttention({
      enabled: true,
      key: "codex:thread-1:req-clear",
      title: "Approval needed",
      body: "Please approve again",
    });

    expect(shownNotifications.at(-1)?.body).toBe("Please approve again");
  });

  it("focuses the relevant thread when clicking an attention notification", () => {
    const service = new DesktopNotificationService();
    const onShow = vi.fn();
    getAllWindows.mockReturnValue([
      { isDestroyed: () => false, isFocused: () => false, isMinimized: () => false },
    ]);

    service.notifyAttention({
      enabled: true,
      key: "codex:thread-1:req-input",
      title: "Input needed",
      body: "A turn needs your input.",
      onShow,
    });

    shownNotifications[0]?.instance.emitClick();

    expect(onShow).toHaveBeenCalledTimes(1);
  });

  it("falls back to a passive approval notification when action buttons are unsupported", () => {
    const service = new DesktopNotificationService();
    const onDecision = vi.fn();
    getAllWindows.mockReturnValue([
      { isDestroyed: () => false, isFocused: () => false, isMinimized: () => false },
    ]);
    const serviceWithActionButtons = service as unknown as {
      supportsActionButtons: () => boolean;
    };
    vi.spyOn(
      serviceWithActionButtons,
      "supportsActionButtons",
    ).mockReturnValue(false);

    service.notifyApproval({
      enabled: true,
      key: "codex:thread-1:req-3",
      intent: approvalIntent(),
      onDecision,
    });

    expect(shownNotifications[0]?.actions).toBeUndefined();
    shownNotifications[0]?.instance.emitAction(0);
    expect(onDecision).not.toHaveBeenCalled();
  });

  it("keeps approval notifications passive when the intent lacks details", () => {
    const service = new DesktopNotificationService();
    const onDecision = vi.fn();
    const onShow = vi.fn();
    getAllWindows.mockReturnValue([
      { isDestroyed: () => false, isFocused: () => false, isMinimized: () => false },
    ]);
    const serviceWithActionButtons = service as unknown as {
      supportsActionButtons: () => boolean;
    };
    vi.spyOn(
      serviceWithActionButtons,
      "supportsActionButtons",
    ).mockReturnValue(true);

    service.notifyApproval({
      enabled: true,
      key: "codex:thread-1:req-generic",
      intent: approvalIntent({
        body: [
          "Approve this action?",
          "Reply with \"1\", \"2\", \"yes\", \"yes for this session\", \"no\", or use a button.",
        ].join("\n\n"),
      }),
      onDecision,
      onShow,
    });

    expect(shownNotifications[0]?.actions).toBeUndefined();
    shownNotifications[0]?.instance.emitClick();
    expect(onShow).toHaveBeenCalledTimes(1);
    expect(onDecision).not.toHaveBeenCalled();

    shownNotifications[0]?.instance.emitAction(0);
    expect(onDecision).not.toHaveBeenCalled();
  });

  it("surfaces outside-sandbox warnings and reasons in native desktop approval notifications", () => {
    const service = new DesktopNotificationService();
    getAllWindows.mockReturnValue([
      { isDestroyed: () => false, isFocused: () => false, isMinimized: () => false },
    ]);

    const intent = buildApprovalIntent({
      id: "acp:antigravity:thread-1:req-bypass",
      createdAt: 1000,
      request: {
        method: "item/commandExecution/requestApproval",
        params: {
          threadId: "thread-1",
          requestId: "req-bypass",
          prompt: "Antigravity wants to run a command",
          reason: "Antigravity wants to run a command",
          command: ".local/bench/target/release/profile_tree /",
          bypassSandbox: true,
        },
      },
    });

    service.notifyApproval({
      enabled: true,
      key: "acp:antigravity:thread-1:req-bypass",
      intent,
    });

    expect(shownNotifications).toHaveLength(1);
    expect(shownNotifications[0]?.body).toContain("Requested to run outside the sandbox.");
    expect(shownNotifications[0]?.body).toContain(".local/bench/target/release/profile_tree /");
  });
});
