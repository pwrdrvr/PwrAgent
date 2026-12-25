import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FederationCapability } from "@pwragent/shared/contracts/federation";
import type {
  MessagingThreadBindingSummary,
  NavigationThreadSummary,
} from "@pwragent/shared/contracts/navigation";
import type { DesktopApi } from "../desktop-api";
import {
  buildUnbindMessagingThreadRequest,
  useMessagingBindingUnbind,
  windowOwnerTakesMessagingUnbind,
} from "../useMessagingBindingUnbind";

afterEach(() => {
  cleanup();
  delete (window as typeof window & { __pwragentFederationTarget?: unknown }).__pwragentFederationTarget;
});

const binding = {
  bindingId: "binding-1",
  connectionId: "telegram-1",
  platform: "telegram",
} as MessagingThreadBindingSummary;

const local: NavigationThreadSummary = {
  id: "thread-1", title: "Thread", titleSource: "explicit", source: "codex", updatedAt: 1,
  inbox: { inInbox: false }, linkedDirectories: [], threadStatus: "idle", messagingBindings: [binding],
};

const peer = {
  ...local,
  federation: {
    ref: { target: { scope: "remote", instanceId: "peer" }, backend: "codex", threadId: "thread-1" },
    instanceLabel: "Peer",
  },
} as NavigationThreadSummary;

const takes: FederationCapability[] = ["messaging_binding_revoke_v1", "turn_control"];

describe("useMessagingBindingUnbind", () => {
  it("names the binding, its thread and a peer row's owner", () => {
    expect(buildUnbindMessagingThreadRequest(local, binding)).toEqual({
      bindingId: "binding-1", connectionId: "telegram-1", backend: "codex", threadId: "thread-1",
    });
    expect(buildUnbindMessagingThreadRequest(peer, { bindingId: "binding-1" })).toEqual({
      bindingId: "binding-1", backend: "codex", threadId: "thread-1",
      federationTarget: { scope: "remote", instanceId: "peer" },
    });
  });

  it("lets a peer's window owner decide, and leaves this instance's windows to each row", () => {
    const health = { peers: [{ id: "peer", capabilities: takes }] } as never;
    expect(windowOwnerTakesMessagingUnbind(undefined, health)).toBeUndefined();
    expect(windowOwnerTakesMessagingUnbind({ instanceId: "peer" }, health)).toBe(true);
    expect(windowOwnerTakesMessagingUnbind({ instanceId: "peer" },
      { peers: [{ id: "peer", capabilities: ["turn_control"] }] } as never)).toBe(false);
    expect(windowOwnerTakesMessagingUnbind({ instanceId: "other" }, health)).toBe(false);
  });

  it("offers no handler in a peer's window whose owner cannot take Unbind", () => {
    (window as typeof window & { __pwragentFederationTarget?: unknown }).__pwragentFederationTarget =
      { scope: "remote", instanceId: "peer" };
    const desktopApi = { unbindMessagingThread: vi.fn() } as unknown as DesktopApi;
    const older = renderHook(() => useMessagingBindingUnbind({
      desktopApi, health: { peers: [{ id: "peer", capabilities: ["turn_control"] }] } as never,
      showAppNotice: vi.fn(), refreshNavigation: undefined,
    }));
    expect(older.result.current).toBeUndefined();
    const current = renderHook(() => useMessagingBindingUnbind({
      desktopApi, health: { peers: [{ id: "peer", capabilities: takes }] } as never,
      showAppNotice: vi.fn(), refreshNavigation: undefined,
    }));
    expect(current.result.current).toBeTypeOf("function");
  });

  it.each([
    ["a revoke", async () => ({ revoked: true, bindingId: "binding-1" }), undefined],
    ["a binding already gone", async () => ({ revoked: false, bindingId: "binding-1" }), {
      title: "Already unbound from Telegram",
      message: "The machine that holds this conversation had already detached it from the thread.",
    }],
    ["an offline owner", async () => {
      throw new Error("Error invoking remote method 'messaging:unbind-thread': Error: "
        + "The owning instance is offline. Unbind the conversation once it reconnects.");
    }, {
      title: "Couldn't unbind from Telegram",
      message: "The owning instance is offline. Unbind the conversation once it reconnects.",
    }],
  ])("reports %s and refreshes navigation", async (_case, unbindMessagingThread, notice) => {
    const showAppNotice = vi.fn();
    const refreshNavigation = vi.fn(async () => undefined);
    const desktopApi = { unbindMessagingThread: vi.fn(unbindMessagingThread) } as unknown as DesktopApi;
    const hook = renderHook(() => useMessagingBindingUnbind({
      desktopApi, health: undefined, showAppNotice, refreshNavigation,
    }));
    await act(async () => { await hook.result.current!(peer, binding); });
    expect(desktopApi.unbindMessagingThread).toHaveBeenCalledExactlyOnceWith({
      bindingId: "binding-1", connectionId: "telegram-1", backend: "codex", threadId: "thread-1",
      federationTarget: { scope: "remote", instanceId: "peer" },
    });
    if (notice) expect(showAppNotice).toHaveBeenCalledExactlyOnceWith({ id: "messaging-unbind:binding-1", ...notice });
    else expect(showAppNotice).not.toHaveBeenCalled();
    expect(refreshNavigation).toHaveBeenCalledExactlyOnceWith("action/messaging-unbind");
  });
});
