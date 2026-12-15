import { describe, expect, it, vi } from "vitest";
import type { AppNoticeToastNotice } from "../AppNoticeToast";
import {
  resolveBackendErrorNotice,
  type BackendErrorSignal,
} from "../backend-error-notice";

describe("resolveBackendErrorNotice", () => {
  it("names a turn a content filter ended, keeping the provider text to copy", () => {
    const reason =
      "stream disconnected before completion: Incomplete response returned, reason: content_filter";
    expect(resolveBackendErrorNotice({
      kind: "turn-failed",
      backend: "codex",
      threadId: "thread-1",
      turnId: "turn-1",
      threadLabel: "Bar jokes",
      errorMessage: reason,
      block: "contentFilter",
      originLabel: "This machine",
    }, undefined)).toMatchObject({
      title: "Turn blocked by content filter",
      message: "The model provider's content filter blocked the response, and the turn ended.",
      copyText: reason,
    });
  });

  it("names a failed automation and links its visible Agent thread", () => {
    const notice = resolveBackendErrorNotice({
      kind: "turn-failed",
      backend: "codex",
      threadId: "headless-thread",
      turnId: "turn-1",
      threadLabel: "Search/Signals Agent",
      errorMessage: "Spend cap",
      originLabel: "This machine",
      errorNoticeContext: {
        backend: "codex",
        threadId: "agent-thread",
        title: "Search/Signals Agent",
        automationName: "Search Bots",
      },
    }, undefined);
    expect(notice).toMatchObject({
      title: "Automation failed",
      status: { label: "Automation: Search Bots · This machine" },
      message: "Spend cap",
      threadLink: {
        backend: "codex",
        threadId: "agent-thread",
        title: "Search/Signals Agent",
      },
    });
  });

  it.each([undefined, "peer-fixture"])("links a failed monitor to its parent on instance %s", (instanceId) => {
    const signal: BackendErrorSignal = {
      kind: "turn-failed",
      backend: "codex",
      threadId: "private-monitor",
      turnId: "monitor-turn",
      threadLabel: "Release fixture",
      errorMessage: "Selected model is at capacity.",
      instanceId,
      originLabel: instanceId ? `Remote instance: ${instanceId}` : "This machine",
      errorNoticeContext: {
        backend: "codex",
        threadId: "parent-thread",
        title: "Release fixture",
        taskMonitor: true,
      },
    };
    const failed = resolveBackendErrorNotice(signal, undefined);
    expect(failed).toMatchObject({
      id: "turn-failed:codex:private-monitor:monitor-turn"
        + (instanceId ? `:instance:${instanceId}` : ""),
      title: "Task monitor failed",
      status: { label: signal.originLabel },
      threadLink: {
        backend: "codex",
        threadId: "parent-thread",
        title: "Release fixture",
        ...(instanceId ? { instanceId } : {}),
      },
    });
    const systemError: BackendErrorSignal = { ...signal, kind: "system-error" };
    expect(resolveBackendErrorNotice(systemError, undefined)?.threadLink).toEqual(failed?.threadLink);
    expect(resolveBackendErrorNotice(systemError, failed)).toBe(failed);
  });

  it("offers local Codex login for a rejected token, without logging in to a peer's profile", () => {
    const onCodexLogin = vi.fn();
    const signal = {
      kind: "turn-failed" as const,
      backend: "codex" as const,
      threadId: "thread-1",
      turnId: "turn-1",
      threadLabel: "Fixture thread",
      errorMessage: "Your access token could not be refreshed. Please log out and sign in again.",
      onCodexLogin,
    };
    const notice = resolveBackendErrorNotice(signal, undefined);
    expect(notice?.actions?.[0]?.label).toBe("Login");
    notice?.actions?.[0]?.onClick();
    expect(onCodexLogin).toHaveBeenCalledOnce();
    expect(resolveBackendErrorNotice({ ...signal, instanceId: "peer-1" }, undefined)?.actions).toBeUndefined();
    expect(resolveBackendErrorNotice({ ...signal, errorMessage: "Connection timed out" }, undefined)?.actions).toBeUndefined();
  });

  it("offers to continue a Claude thread in a new session only when its session is gone, and only locally", () => {
    const onContinueClaudeSession = vi.fn();
    const signal = {
      kind: "turn-failed" as const,
      backend: "claude" as const,
      threadId: "thread-1",
      turnId: "turn-1",
      threadLabel: "Fixture thread",
      errorMessage: "Claude no longer has this conversation, so it cannot continue it.",
      recovery: "claudeSessionGone" as const,
      onContinueClaudeSession,
    };
    const notice = resolveBackendErrorNotice(signal, undefined);
    expect(notice?.actions?.map((action) => action.label)).toEqual(["Continue in a new session"]);
    notice?.actions?.[0]?.onClick();
    expect(onContinueClaudeSession).toHaveBeenCalledOnce();
    expect(resolveBackendErrorNotice({ ...signal, instanceId: "peer-1" }, undefined)?.actions).toBeUndefined();
    expect(resolveBackendErrorNotice({ ...signal, recovery: undefined }, undefined)?.actions).toBeUndefined();
    expect(resolveBackendErrorNotice({ ...signal, backend: "codex" as const }, undefined)?.actions).toBeUndefined();
  });

  const invalidIdFailure =
    "[ApiIdParam] [input[169].id] [invalid_id_prefix] "
    + "Invalid 'input[169].id': 'review_rollout_user'. "
    + "Expected an ID that begins with 'msg'.";

  it("offers recovery tools for a local Codex launch failure during a turn", () => {
    const onOpenCodexSettings = vi.fn();
    const signal: BackendErrorSignal = {
      kind: "turn-failed",
      backend: "codex",
      threadId: "thread-1",
      turnId: "turn-1",
      threadLabel: "Fixture thread",
      errorMessage: "spawn /opt/homebrew/lib/node_modules/@openai/codex/vendor/aarch64-apple-darwin/codex/codex ENOENT",
      onOpenCodexSettings,
    };
    const notice = resolveBackendErrorNotice(signal, undefined);
    expect(notice?.actions?.[0]?.label).toBe("Open Codex settings");
    expect(notice?.body).toBeDefined();
    notice?.actions?.[0]?.onClick();
    expect(onOpenCodexSettings).toHaveBeenCalledOnce();
    expect(resolveBackendErrorNotice({ ...signal, instanceId: "peer-1" }, undefined)?.actions).toBeUndefined();
    expect(resolveBackendErrorNotice({ ...signal, backend: "acp:gemini" }, undefined)?.actions).toBeUndefined();
    expect(resolveBackendErrorNotice({ ...signal, errorMessage: "spawn /usr/bin/bash ENOENT" }, undefined)?.actions).toBeUndefined();
  });

  it.each([
    [1, "another thread finishes its turn"],
    [3, "3 other threads finish their turns"],
    [undefined, "other threads finish their turns"],
  ])("says a repair is waiting for %s other running thread(s)", (count, others) => {
    const waiting = resolveBackendErrorNotice(
      {
        kind: "codex-invalid-id-recovery",
        failureMessage: invalidIdFailure,
        status: "waiting",
        threadId: "thread-1",
        threadLabel: "Fix the flaky test",
        turnId: "turn-9",
        ...(count === undefined ? {} : { waitingForThreadCount: count }),
      },
      undefined,
    );
    expect(waiting).toMatchObject({
      autoDismiss: false,
      id: "codex-invalid-id-recovery:codex:thread-1:turn-9",
      status: {
        label:
          `Repairing the saved thread history restarts Codex, so PwrAgent is waiting until ${others}. Your message will be retried after the repair.`,
        state: "progress",
      },
      title: "Known Codex issue",
      tone: "warning",
    });
  });

  it("tracks a known Codex repair from progress through auto-dismissing success", () => {
    const repairing = resolveBackendErrorNotice(
      {
        kind: "codex-invalid-id-recovery",
        failureMessage: invalidIdFailure,
        status: "repairing",
        threadId: "thread-1",
        threadLabel: "Fix the flaky test",
        turnId: "turn-9",
      },
      undefined,
    );
    expect(repairing).toEqual({
      autoDismiss: false,
      backendErrorScope: "system-error:codex:thread-1",
      detail: "Fix the flaky test",
      id: "codex-invalid-id-recovery:codex:thread-1:turn-9",
      message: invalidIdFailure,
      status: {
        label:
          "PwrAgent is repairing the saved thread history and will retry your message.",
        state: "progress",
      },
      title: "Known Codex issue",
      tone: "warning",
      threadLink: {
        backend: "codex",
        threadId: "thread-1",
        title: "Fix the flaky test",
      },
    });

    const succeeded = resolveBackendErrorNotice(
      {
        kind: "codex-invalid-id-recovery",
        failureMessage: invalidIdFailure,
        status: "succeeded",
        threadId: "thread-1",
        threadLabel: "Fix the flaky test",
        turnId: "turn-9",
      },
      repairing,
    );
    expect(succeeded).toMatchObject({
      autoDismiss: true,
      id: repairing?.id,
      status: {
        label: "Saved history repaired. Your message was retried.",
        state: "success",
      },
      title: "Codex thread repaired",
      tone: "success",
    });
  });

  it("keeps a failed Codex repair sticky and uses the complete notice copy", () => {
    const notice = resolveBackendErrorNotice(
      {
        kind: "codex-invalid-id-recovery",
        failureMessage: invalidIdFailure,
        recoveryError: "rollout path did not belong to the requested thread",
        status: "failed",
        threadId: "thread-1",
        threadLabel: "Fix the flaky test",
        turnId: "turn-9",
      },
      undefined,
    );
    expect(notice).toMatchObject({
      autoDismiss: false,
      message: invalidIdFailure,
      status: {
        label:
          "Automatic repair failed: rollout path did not belong to the requested thread",
        state: "error",
      },
      title: "Codex repair failed",
      tone: "error",
    });
    expect(notice).not.toHaveProperty("copyText");
  });

  it("builds a sticky, thread-scoped, copyable notice for a failed turn", () => {
    const notice = resolveBackendErrorNotice(
      {
        kind: "turn-failed",
        backend: "codex",
        threadId: "thread-1",
        turnId: "turn-9",
        errorMessage: "stream disconnected before completion",
        threadLabel: "Fix the flaky test",
      },
      undefined,
    );
    expect(notice).toEqual({
      autoDismiss: false,
      backendErrorScope: "system-error:codex:thread-1",
      id: "turn-failed:codex:thread-1:turn-9",
      title: "Turn failed",
      message: "stream disconnected before completion",
      detail: "Fix the flaky test",
      threadLink: {
        backend: "codex",
        threadId: "thread-1",
        title: "Fix the flaky test",
      },
      copyText: "stream disconnected before completion",
    });
  });

  it("uses the same failed-turn notice for ACP providers", () => {
    const notice = resolveBackendErrorNotice(
      {
        kind: "turn-failed",
        backend: "acp:grok",
        threadId: "grok-thread-1",
        turnId: "pending:grok-thread-1:1000",
        errorMessage: "Grok Build could not reach the provider.",
        threadLabel: "Investigate outage",
      },
      undefined,
    );

    expect(notice).toMatchObject({
      autoDismiss: false,
      id: "turn-failed:acp:grok:grok-thread-1:pending:grok-thread-1:1000",
      title: "Turn failed",
      message: "Grok Build could not reach the provider.",
      threadLink: {
        backend: "acp:grok",
        threadId: "grok-thread-1",
      },
    });
  });

  it("builds a generic system-error notice when nothing is showing", () => {
    const notice = resolveBackendErrorNotice(
      {
        kind: "system-error",
        backend: "codex",
        threadId: "thread-1",
        threadLabel: "Codex thread",
      },
      undefined,
    );
    expect(notice).toMatchObject({
      autoDismiss: false,
      id: "system-error:codex:thread-1",
      title: "Agent backend error",
      detail: "Codex thread",
      threadLink: {
        backend: "codex",
        threadId: "thread-1",
        title: "Codex thread",
      },
    });
  });

  it("does NOT downgrade a same-thread turn/failed notice with the generic message", () => {
    const current: AppNoticeToastNotice = {
      autoDismiss: false,
      id: "turn-failed:codex:thread-1:turn-9",
      title: "Turn failed",
      message: "the real error",
    };
    const next = resolveBackendErrorNotice(
      {
        kind: "system-error",
        backend: "codex",
        threadId: "thread-1",
        threadLabel: "Codex thread",
      },
      current,
    );
    expect(next).toBe(current);
  });

  it("does NOT downgrade a same-thread Codex recovery with a generic system error", () => {
    const current = resolveBackendErrorNotice(
      {
        kind: "codex-invalid-id-recovery",
        failureMessage: invalidIdFailure,
        status: "repairing",
        threadId: "thread-1",
        threadLabel: "Codex thread",
        turnId: "turn-9",
      },
      undefined,
    );
    const next = resolveBackendErrorNotice(
      {
        kind: "system-error",
        backend: "codex",
        threadId: "thread-1",
        threadLabel: "Codex thread",
      },
      current,
    );
    expect(next).toBe(current);
  });

  it("does NOT suppress a different thread's system error behind an old toast", () => {
    // The regression this fixes: a stale turn-failed toast from thread A
    // must not swallow a fresh systemError from thread B.
    const current: AppNoticeToastNotice = {
      autoDismiss: false,
      id: "turn-failed:codex:thread-A:turn-1",
      title: "Turn failed",
      message: "thread A error",
    };
    const next = resolveBackendErrorNotice(
      {
        kind: "system-error",
        backend: "codex",
        threadId: "thread-B",
        threadLabel: "Thread B",
      },
      current,
    );
    expect(next).not.toBe(current);
    expect(next?.id).toBe("system-error:codex:thread-B");
  });

  it("treats the same turnId on different threads as distinct notices", () => {
    const a = resolveBackendErrorNotice(
      {
        kind: "turn-failed",
        backend: "codex",
        threadId: "thread-A",
        turnId: "turn-1",
        errorMessage: "e",
        threadLabel: "A",
      },
      undefined,
    );
    const b = resolveBackendErrorNotice(
      {
        kind: "turn-failed",
        backend: "codex",
        threadId: "thread-B",
        turnId: "turn-1",
        errorMessage: "e",
        threadLabel: "B",
      },
      undefined,
    );
    expect(a?.id).not.toBe(b?.id);
  });

  it("preserves remote federation identity for every backend error path", () => {
    const base = {
      instanceId: "remote-gateway",
      threadId: "thread-1",
      threadLabel: "Remote thread",
    };
    const signals: BackendErrorSignal[] = [
      {
        ...base,
        kind: "turn-failed",
        backend: "codex",
        errorMessage: "turn failed",
        turnId: "turn-1",
      },
      {
        ...base,
        kind: "codex-invalid-id-recovery",
        failureMessage: invalidIdFailure,
        status: "failed",
        turnId: "turn-1",
      },
      {
        ...base,
        kind: "system-error",
        backend: "codex",
      },
    ];

    for (const signal of signals) {
      expect(resolveBackendErrorNotice(signal, undefined)?.threadLink)
        .toMatchObject({ instanceId: "remote-gateway" });
    }
  });
});
