import { describe, expect, it } from "vitest";
import {
  appNoticeReducer,
  INITIAL_APP_NOTICE_STATE,
  type AppNoticeState,
} from "../app-notice-state";
import type { AppNoticeToastNotice } from "../AppNoticeToast";

describe("appNoticeReducer", () => {
  it("restores a batch in arrival order and preserves unrelated notice identities", () => {
    const notice = (id: string, message: string) => ({ id, message, title: id, autoDismiss: false as const });
    let unrelatedIdReads = 0;
    const unrelated = {
      ...notice("other", "unchanged"),
      get id() { unrelatedIdReads += 1; return "other"; },
    };
    const first = notice("first", "original");
    const replaced = notice("first", "live offer replaced");
    const added = notice("new", "new offer");
    const state = { durable: [first, unrelated], transient: [{ ...added, autoDismiss: true }] };

    const restored = appNoticeReducer(state, {
      type: "show-durable-batch",
      notices: [notice("new", "superseded"), replaced, added],
    });
    expect(unrelatedIdReads).toBe(1);
    expect(restored.durable).toEqual([replaced, unrelated, added]);
    expect(restored.durable[1]).toBe(unrelated);
    expect(restored.transient).toEqual([]);
    unrelatedIdReads = 0;
    const dismissed = appNoticeReducer(restored, {
      type: "dismiss-ids", ids: [replaced.id, added.id, added.id],
    });
    expect(unrelatedIdReads).toBe(1);
    expect(dismissed.durable).toEqual([unrelated]);
  });

  it("applies a Rearm result only while its capture notice remains open", () => {
    const notice = {
      id: "cpu-final",
      title: "Main CPU profile captured",
      message: "Capture limit reached",
      autoDismiss: false,
    };
    const state = appNoticeReducer(INITIAL_APP_NOTICE_STATE, { type: "show", notice });
    const update = { type: "update-durable" as const, notice: { ...notice, message: "Rearmed" } };
    expect(appNoticeReducer(state, update).durable).toEqual([update.notice]);

    const dismissed = appNoticeReducer(state, { type: "dismiss", id: notice.id });
    expect(appNoticeReducer(dismissed, update)).toBe(dismissed);
  });

  it("keeps failed turns in arrival order instead of overwriting them", () => {
    let state: AppNoticeState = INITIAL_APP_NOTICE_STATE;
    state = appNoticeReducer(state, {
      type: "backend-error",
      signal: {
        kind: "turn-failed",
        backend: "codex",
        threadId: "thread-a",
        turnId: "turn-1",
        errorMessage: "The token budget was exhausted.",
        threadLabel: "Repair PR 1",
      },
    });
    state = appNoticeReducer(state, {
      type: "backend-error",
      signal: {
        kind: "turn-failed",
        backend: "codex",
        threadId: "thread-b",
        turnId: "turn-2",
        errorMessage: "The context window was exceeded.",
        threadLabel: "Repair PR 2",
      },
    });

    expect(state.durable.map((notice) => notice.id)).toEqual([
      "turn-failed:codex:thread-a:turn-1",
      "turn-failed:codex:thread-b:turn-2",
    ]);
    expect(state.durable[0]?.message).toBe("The token budget was exhausted.");
  });

  it("does not add a generic system error behind a richer same-thread failure", () => {
    let state = appNoticeReducer(INITIAL_APP_NOTICE_STATE, {
      type: "backend-error",
      signal: {
        kind: "turn-failed",
        backend: "codex",
        threadId: "thread-a",
        turnId: "turn-1",
        errorMessage: "provider error",
        threadLabel: "Repair PR",
      },
    });
    state = appNoticeReducer(state, {
      type: "backend-error",
      signal: {
        kind: "system-error",
        backend: "codex",
        threadId: "thread-a",
        threadLabel: "Repair PR",
      },
    });

    expect(state.durable).toHaveLength(1);
    expect(state.durable[0]?.message).toBe("provider error");
  });

  it("updates a notice in place and moves repaired success to transient", () => {
    const repairingSignal = {
      kind: "codex-invalid-id-recovery" as const,
      status: "repairing" as const,
      threadId: "thread-a",
      turnId: "turn-1",
      failureMessage: "invalid message id",
      threadLabel: "Repair PR",
    };
    let state = appNoticeReducer(INITIAL_APP_NOTICE_STATE, {
      type: "backend-error",
      signal: repairingSignal,
    });
    state = appNoticeReducer(state, {
      type: "backend-error",
      signal: { ...repairingSignal, status: "succeeded" },
    });

    expect(state.durable).toEqual([]);
    expect(state.transient).toHaveLength(1);
    expect(state.transient[0]).toMatchObject({
      id: "codex-invalid-id-recovery:codex:thread-a:turn-1",
      title: "Codex thread repaired",
      autoDismiss: true,
    });
  });

  it("retires same-incident failure notices when recovery starts", () => {
    let state: AppNoticeState = {
      durable: [
        {
          autoDismiss: false,
          id: "turn-failed:codex:thread-a:turn-1",
          message: "invalid message id",
          title: "Turn failed",
        },
        {
          autoDismiss: false,
          id: "system-error:codex:thread-a",
          message: "The active turn may have stopped.",
          title: "Agent backend error",
        },
        {
          autoDismiss: false,
          id: "turn-failed:codex:thread-a:turn-older",
          message: "unrelated earlier failure",
          title: "Turn failed",
        },
        {
          autoDismiss: false,
          id: "turn-failed:codex:thread-b:turn-1",
          message: "unrelated thread failure",
          title: "Turn failed",
        },
      ],
      transient: [],
    };

    state = appNoticeReducer(state, {
      type: "backend-error",
      signal: {
        kind: "codex-invalid-id-recovery",
        failureMessage: "invalid message id",
        status: "repairing",
        threadId: "thread-a",
        threadLabel: "Repair PR",
        turnId: "turn-1",
      },
    });

    expect(state.durable.map((notice) => notice.id)).toEqual([
      "turn-failed:codex:thread-a:turn-older",
      "turn-failed:codex:thread-b:turn-1",
      "codex-invalid-id-recovery:codex:thread-a:turn-1",
    ]);
  });

  it("leaves only auto-dismissing success after repairing a failed turn", () => {
    let state = appNoticeReducer(INITIAL_APP_NOTICE_STATE, {
      type: "backend-error",
      signal: {
        kind: "turn-failed",
        backend: "codex",
        threadId: "thread-a",
        turnId: "turn-1",
        errorMessage: "invalid message id",
        threadLabel: "Repair PR",
      },
    });
    const recoverySignal = {
      kind: "codex-invalid-id-recovery" as const,
      failureMessage: "invalid message id",
      threadId: "thread-a",
      threadLabel: "Repair PR",
      turnId: "turn-1",
    };
    state = appNoticeReducer(state, {
      type: "backend-error",
      signal: { ...recoverySignal, status: "repairing" },
    });
    state = appNoticeReducer(state, {
      type: "backend-error",
      signal: { ...recoverySignal, status: "succeeded" },
    });

    expect(state.durable).toEqual([]);
    expect(state.transient).toEqual([
      expect.objectContaining({
        autoDismiss: true,
        id: "codex-invalid-id-recovery:codex:thread-a:turn-1",
        title: "Codex thread repaired",
      }),
    ]);
  });

  it("leaves one durable repair failure instead of the superseded turn failure", () => {
    let state = appNoticeReducer(INITIAL_APP_NOTICE_STATE, {
      type: "backend-error",
      signal: {
        kind: "turn-failed",
        backend: "codex",
        threadId: "thread-a",
        turnId: "turn-1",
        errorMessage: "invalid message id",
        threadLabel: "Repair PR",
      },
    });
    state = appNoticeReducer(state, {
      type: "backend-error",
      signal: {
        kind: "codex-invalid-id-recovery",
        failureMessage: "invalid message id",
        recoveryError: "repair target did not match",
        status: "failed",
        threadId: "thread-a",
        threadLabel: "Repair PR",
        turnId: "turn-1",
      },
    });

    expect(state.durable).toEqual([
      expect.objectContaining({
        autoDismiss: false,
        id: "codex-invalid-id-recovery:codex:thread-a:turn-1",
        title: "Codex repair failed",
      }),
    ]);
  });

  it("replaces transient notices from the same producer slot", () => {
    let state = appNoticeReducer(INITIAL_APP_NOTICE_STATE, {
      type: "show",
      notice: {
        id: "composer-notice-1",
        title: "First warning",
        message: "First",
        transientSlot: "composer",
      },
    });
    state = appNoticeReducer(state, {
      type: "show",
      notice: {
        id: "repair-succeeded",
        title: "Repair complete",
        message: "Repaired",
      },
    });
    state = appNoticeReducer(state, {
      type: "show",
      notice: {
        id: "composer-notice-2",
        title: "Second warning",
        message: "Second",
        transientSlot: "composer",
      },
    });

    expect(state.transient.map((notice) => notice.id)).toEqual([
      "composer-notice-2",
      "repair-succeeded",
    ]);
  });

  it("dismisses one durable notice without disturbing the rest", () => {
    let state: AppNoticeState = {
      durable: [
        { id: "first", title: "First", message: "One", autoDismiss: false },
        { id: "second", title: "Second", message: "Two", autoDismiss: false },
      ],
      transient: [],
    };
    state = appNoticeReducer(state, { type: "dismiss", id: "first" });

    expect(state.durable.map((notice) => notice.id)).toEqual(["second"]);
  });

  it("keeps only the highest-priority cost notice for each thread", () => {
    let state = appNoticeReducer(INITIAL_APP_NOTICE_STATE, {
      type: "show",
      notice: costNotice({
        id: "tool-accounting:codex:thread-a",
        priority: 0,
        threadKey: "local:codex:thread-a",
        title: "Tool output hit the cap",
      }),
    });
    state = appNoticeReducer(state, {
      type: "show",
      notice: costNotice({
        id: "spend-alert:active-turn:codex:thread-a:turn-1:5000000",
        priority: 1,
        threadKey: "local:codex:thread-a",
        title: "Active turn spend threshold reached",
      }),
    });
    state = appNoticeReducer(state, {
      type: "show",
      notice: costNotice({
        id: "spend-alert:thread:codex:thread-a:25000000",
        priority: 2,
        threadKey: "local:codex:thread-a",
        title: "Thread spend threshold reached",
      }),
    });

    expect(state.durable).toEqual([
      expect.objectContaining({
        id: "spend-alert:thread:codex:thread-a:25000000",
      }),
    ]);
  });

  it("does not let a late lower-priority event replace a worse cost notice", () => {
    let state = appNoticeReducer(INITIAL_APP_NOTICE_STATE, {
      type: "show",
      notice: costNotice({
        id: "thread-cost-notice:remote:remote-a:spend-alert:thread:codex:thread-a:25000000",
        priority: 2,
        threadKey: "remote-a:codex:thread-a",
        title: "Thread spend threshold reached",
      }),
    });
    state = appNoticeReducer(state, {
      type: "show",
      notice: costNotice({
        id: "thread-cost-notice:remote:remote-a:tool-accounting:codex:thread-a",
        priority: 0,
        threadKey: "remote-a:codex:thread-a",
        title: "Tool output hit the cap",
      }),
    });

    expect(state.durable.map((notice) => notice.title)).toEqual([
      "Thread spend threshold reached",
    ]);
  });

  it("replaces an earlier active-turn cost notice from the same thread", () => {
    let state = appNoticeReducer(INITIAL_APP_NOTICE_STATE, {
      type: "show",
      notice: costNotice({
        id: "thread-cost-notice:remote:remote-a:spend-alert:active-turn:codex:thread-a:turn-1:5000000",
        priority: 1,
        threadKey: "remote-a:codex:thread-a",
        title: "First active turn",
      }),
    });
    state = appNoticeReducer(state, {
      type: "show",
      notice: costNotice({
        id: "thread-cost-notice:remote:remote-a:spend-alert:active-turn:codex:thread-a:turn-2:5000000",
        priority: 1,
        threadKey: "remote-a:codex:thread-a",
        title: "Second active turn",
      }),
    });

    expect(state.durable.map((notice) => notice.title)).toEqual([
      "Second active turn",
    ]);
  });

  it("coalesces a remote viewer per owning instance without merging peers", () => {
    let state = appNoticeReducer(INITIAL_APP_NOTICE_STATE, {
      type: "show",
      notice: costNotice({
        id: "thread-cost-notice:remote:remote-a:tool-accounting:codex:thread-a",
        priority: 0,
        threadKey: "remote-a:codex:thread-a",
        title: "Remote A tool output",
      }),
    });
    state = appNoticeReducer(state, {
      type: "show",
      notice: costNotice({
        id: "thread-cost-notice:remote:remote-a:spend-alert:active-turn:codex:thread-a:turn-1:5000000",
        priority: 1,
        threadKey: "remote-a:codex:thread-a",
        title: "Remote A turn spend",
      }),
    });
    state = appNoticeReducer(state, {
      type: "show",
      notice: costNotice({
        id: "thread-cost-notice:remote:remote-b:tool-accounting:codex:thread-a",
        priority: 0,
        threadKey: "remote-b:codex:thread-a",
        title: "Remote B tool output",
      }),
    });

    expect(state.durable.map((notice) => notice.title)).toEqual([
      "Remote A turn spend",
      "Remote B tool output",
    ]);
    expect(new Set(state.durable.map((notice) => notice.id))).toHaveLength(2);
  });
});

function costNotice(params: {
  id: string;
  priority: number;
  threadKey: string;
  title: string;
}): AppNoticeToastNotice {
  return {
    autoDismiss: false,
    coalescing: {
      key: `thread-cost:${params.threadKey}`,
      priority: params.priority,
    },
    dismissGroup: {
      key: "thread-cost",
      label: "cost notices",
    },
    id: params.id,
    message: params.title,
    title: params.title,
  } as AppNoticeToastNotice;
}


describe("ACP stream notices", () => {
  // Grok reports upstream model retries over ACP. Main turns them into the
  // same `error` + `willRetry` shape Codex sends, plus `turn/recovered` once
  // the model answers, because Grok's first answer is often a hidden thought.
  const event = (method: string, params: Record<string, unknown> = {}) => ({
    type: "codex-stream-event" as const,
    backend: "acp:grok" as const,
    notification: {
      method,
      params: { threadId: "session-a", turnId: "turn-1", ...params },
    },
    threadLabel: "MCP Tasks research",
  });
  const retry = (params: Record<string, unknown> = {}) => event("error", {
    willRetry: true,
    error: {
      message: "API error (status 500 Internal Server Error): The model is currently at capacity.",
      additionalDetails: "Attempt 4 of 15.",
    },
    ...params,
  });

  it("names the provider and links the ACP thread", () => {
    const state = appNoticeReducer(INITIAL_APP_NOTICE_STATE, retry());
    expect(state.durable).toEqual([
      expect.objectContaining({
        title: "Grok is retrying",
        message: "API error (status 500 Internal Server Error): The model is currently at capacity.\nAttempt 4 of 15.",
        tone: "warning",
        autoDismiss: false,
        status: {
          label: "The turn is still active. Grok will retry automatically.",
          state: "progress",
        },
        threadLink: expect.objectContaining({ backend: "acp:grok", threadId: "session-a" }),
      }),
    ]);
  });

  it("reports recovery when main says the model answered", () => {
    let state = appNoticeReducer(INITIAL_APP_NOTICE_STATE, retry());
    state = appNoticeReducer(state, event("turn/recovered"));
    expect(state.durable).toEqual([]);
    expect(state.transient).toEqual([
      expect.objectContaining({
        title: "Grok resumed",
        message: "Grok is producing output again.",
        tone: "success",
        autoDismiss: true,
      }),
    ]);
  });

  it("reports a completed turn with the provider's name", () => {
    let state = appNoticeReducer(INITIAL_APP_NOTICE_STATE, retry());
    state = appNoticeReducer(state, event("turn/completed", { turn: { status: "completed" } }));
    expect(state.transient[0]).toMatchObject({ title: "Grok turn completed" });
  });

  it("dismisses the retry when the turn fails", () => {
    let state = appNoticeReducer(INITIAL_APP_NOTICE_STATE, retry());
    state = appNoticeReducer(state, event("turn/failed"));
    expect(state.durable).toEqual([]);
    expect(state.transient).toEqual([]);
  });

  it("keeps a Codex thread's notice separate from an ACP thread with the same IDs", () => {
    let state = appNoticeReducer(INITIAL_APP_NOTICE_STATE, retry());
    state = appNoticeReducer(state, { ...retry(), backend: "codex" as const });
    expect(state.durable.map((notice) => notice.title))
      .toEqual(["Grok is retrying", "Codex is retrying"]);
    state = appNoticeReducer(state, event("turn/recovered"));
    expect(state.durable.map((notice) => notice.title)).toEqual(["Codex is retrying"]);
  });
});

describe("Codex stream notices", () => {
  const event = (method: string, params: Record<string, unknown> = {}) => ({
    type: "codex-stream-event" as const,
    notification: {
      method,
      params: { threadId: "thread-a", turnId: "turn-1", ...params },
    },
    threadLabel: "Fix connectivity",
  });
  const retry = (params: Record<string, unknown> = {}) => event("error", {
    willRetry: true,
    error: { message: "Reconnecting... 2/5", additionalDetails: "stream disconnected" },
    ...params,
  });

  it("keeps three affected threads visible and updates retry attempts in place", () => {
    let state = INITIAL_APP_NOTICE_STATE;
    for (const threadId of ["thread-a", "thread-b", "thread-c"]) {
      state = appNoticeReducer(state, retry({ threadId }));
    }
    state = appNoticeReducer(state, retry({ error: { message: "Reconnecting... 3/5" } }));
    expect(state.durable).toHaveLength(3);
    expect(state.durable[0]).toMatchObject({
      title: "Codex is retrying",
      message: "Reconnecting... 3/5",
      autoDismiss: false,
      tone: "warning",
      threadLink: { threadId: "thread-a" },
    });
  });

  it("shows details and keeps retrying through local tool output and unrelated turns", () => {
    const state = appNoticeReducer(INITIAL_APP_NOTICE_STATE, retry());
    expect(state.durable[0]?.message).toContain("stream disconnected");
    for (const notification of [
      event("item/commandExecution/outputDelta"),
      event("item/completed"),
      event("thread/status/changed", { status: { type: "active" } }),
      event("item/agentMessage/delta", { turnId: "old-turn", delta: "text" }),
    ]) {
      expect(appNoticeReducer(state, notification)).toBe(state);
    }
  });

  it.each(["item/agentMessage/delta", "item/reasoning/textDelta", "turn/completed"])(
    "reports recovery on %s for the affected turn only", (method) => {
      let state = appNoticeReducer(INITIAL_APP_NOTICE_STATE, retry());
      state = appNoticeReducer(state, retry({ threadId: "thread-b" }));
      state = appNoticeReducer(state, event(method, {
        delta: "back online",
        ...(method === "turn/completed" ? { turn: { status: "completed" } } : {}),
      }));
      expect(state.durable).toHaveLength(1);
      expect(state.durable[0]?.threadLink?.threadId).toBe("thread-b");
      expect(state.transient[0]).toMatchObject({
        title: method === "turn/completed" ? "Codex turn completed" : "Codex resumed",
        autoDismiss: true,
        tone: "success",
      });
    },
  );

  it.each(["interrupted", "cancelled", "failed"])(
    "dismisses a retry on %s completion without reporting recovery", (status) => {
      let state = appNoticeReducer(INITIAL_APP_NOTICE_STATE, retry());
      state = appNoticeReducer(state, retry({ threadId: "thread-b" }));
      state = appNoticeReducer(state, event("turn/completed", {
        turn: { id: "turn-1", status },
      }));
      expect(state.durable).toHaveLength(1);
      expect(state.durable[0]?.threadLink?.threadId).toBe("thread-b");
      expect(state.transient).toEqual([]);
    },
  );

  it.each([undefined, "inProgress", "unknown"])(
    "does not infer recovery from completion status %s", (status) => {
      const state = appNoticeReducer(INITIAL_APP_NOTICE_STATE, retry());
      expect(appNoticeReducer(state, event("turn/completed", {
        turn: { status },
      }))).toBe(state);
    },
  );

  it("replaces retrying with an error when retries stop, then retires it for the durable failure", () => {
    let state = appNoticeReducer(INITIAL_APP_NOTICE_STATE, retry());
    state = appNoticeReducer(state, event("error", {
      willRetry: false, error: { message: "retry limit exceeded" },
    }));
    expect(state.durable).toHaveLength(1);
    expect(state.durable[0]).toMatchObject({ title: "Codex error", tone: "error" });
    state = appNoticeReducer(state, event("turn/failed"));
    expect(state.durable).toEqual([]);
    expect(state.transient).toEqual([]);
  });

  it("surfaces transport fallback warnings without claiming the turn failed", () => {
    const state = appNoticeReducer(INITIAL_APP_NOTICE_STATE, event("warning", {
      turnId: undefined, message: "Falling back from WebSockets to HTTPS transport.",
    }));
    expect(state.durable).toEqual([]);
    expect(state.transient[0]).toMatchObject({
      title: "Codex warning", tone: "warning", autoDismiss: true,
    });
  });

  it("isolates peers with identical thread and turn IDs", () => {
    let state = appNoticeReducer(INITIAL_APP_NOTICE_STATE, retry());
    state = appNoticeReducer(state, { ...retry(), instanceId: "peer-a" });
    state = appNoticeReducer(state, event("turn/completed", { turn: { status: "completed" } }));
    expect(state.durable).toHaveLength(1);
    expect(state.durable[0]?.threadLink?.instanceId).toBe("peer-a");
  });

  it("ignores malformed error payloads and does not invent recovery without an incident", () => {
    for (const notification of [event("error"), event("warning"), event("turn/completed")]) {
      expect(appNoticeReducer(INITIAL_APP_NOTICE_STATE, notification)).toBe(INITIAL_APP_NOTICE_STATE);
    }
  });
});
