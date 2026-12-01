import { describe, expect, it, vi } from "vitest";
import type { BackendClient } from "../app-server/backend-registry-types";
import { signInCodexThreadServer } from "../app-server/codex-thread-mcp-sign-in";

function fixture(url = "https://login.example.com/authorize", environmentId: string | null | undefined = "dev") {
  let report: Parameters<BackendClient["onNotification"]>[0] | undefined;
  const open = vi.fn(async () => undefined);
  const cleanup = vi.fn();
  const reload = vi.fn(async () => undefined);
  const login = vi.fn(async () => ({ authorizationUrl: url, loginId: "current" }));
  const client = {
    onNotification: (listener: NonNullable<typeof report>) => {
      report = listener;
      return cleanup;
    },
    listMcpServers: async () => [{ name: "atlas", environmentId, tools: [], authStatus: "notLoggedIn" }],
    reloadMcpConfig: reload,
    startMcpServerOAuthLogin: login,
  } as unknown as BackendClient;
  return { login, open, reload, cleanup,
    start: (name = "atlas") => signInCodexThreadServer(client, { threadId: "thread", name, environmentId: "dev" }, open),
    complete: (name: string, success: boolean, loginId = "current", threadId: string | null = "thread") => report?.({ method: "mcpServer/oauthLogin/completed", params: { name, success, loginId, threadId } }),
  };
}

describe("thread Codex OAuth", () => {
  it("matches completion on the originating client and server before reloading", async () => {
    const peer = fixture();
    const pending = peer.start();
    await expect(peer.start()).rejects.toThrow("already in progress");
    expect(peer.open).toHaveBeenCalledOnce();
    expect(peer.login).toHaveBeenCalledWith({ name: "atlas", environmentId: "dev", threadId: "thread" });
    peer.complete("atlas", false, "settings", null);
    peer.complete("atlas", false, "timed-out");
    peer.complete("another-server", true);
    expect(peer.reload).not.toHaveBeenCalled();
    peer.complete("atlas", true);
    await pending;
    expect(peer.reload).toHaveBeenCalledOnce();
    expect(peer.cleanup).toHaveBeenCalledOnce();
  });

  it("withholds browser login when the thread registration has changed", async () => {
    const peer = fixture(undefined, "replacement");
    await expect(peer.start()).rejects.toThrow("inventory");
    expect(peer.login).not.toHaveBeenCalled();
    expect(peer.open).not.toHaveBeenCalled();
  });

  it("ignores a late completion from the timed-out attempt after a retry starts", async () => {
    vi.useFakeTimers();
    try {
      const peer = fixture();
      peer.login.mockResolvedValueOnce({ authorizationUrl: "https://login.example/first", loginId: "first" });
      const timeout = expect(peer.start()).rejects.toThrow("timed out");
      await vi.advanceTimersByTimeAsync(120_000);
      await timeout;
      const retry = peer.start();
      await vi.advanceTimersByTimeAsync(0);
      peer.complete("atlas", false, "first");
      peer.complete("atlas", true);
      await expect(retry).resolves.toBeUndefined();
      expect(peer.reload).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects unknown servers, invalid links and provider denial", async () => {
    const peer = fixture();
    await expect(peer.start("invented")).rejects.toThrow("inventory");
    expect(peer.login).not.toHaveBeenCalled();
    const pending = peer.start();
    await Promise.resolve();
    peer.complete("atlas", false);
    await expect(pending).rejects.toThrow("did not complete");
    expect(peer.reload).not.toHaveBeenCalled();
    const invalid = fixture("file:///fixture");
    await expect(invalid.start()).rejects.toThrow("unsupported");
    expect(invalid.open).not.toHaveBeenCalled();
    expect(invalid.cleanup).toHaveBeenCalledOnce();
  });
});
