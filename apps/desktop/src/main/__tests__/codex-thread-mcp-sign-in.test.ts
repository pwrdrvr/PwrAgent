import { describe, expect, it, vi } from "vitest";
import type { BackendClient } from "../app-server/backend-registry-types";
import { signInCodexThreadServer } from "../app-server/codex-thread-mcp-sign-in";

function fixture(url = "https://login.example.com/authorize") {
  let report: Parameters<BackendClient["onNotification"]>[0] | undefined;
  const open = vi.fn(async () => undefined);
  const cleanup = vi.fn();
  const reload = vi.fn(async () => undefined);
  const login = vi.fn(async () => ({ authorizationUrl: url }));
  const client = {
    onNotification: (listener: NonNullable<typeof report>) => {
      report = listener;
      return cleanup;
    },
    listMcpServers: async () => [{ name: "atlas", tools: [], authStatus: "notLoggedIn" }],
    reloadMcpConfig: reload,
    startMcpServerOAuthLogin: login,
  } as unknown as BackendClient;
  return { login, open, reload, cleanup,
    start: (name = "atlas") => signInCodexThreadServer(client, { threadId: "thread", name }, open),
    complete: (name: string, success: boolean) => report?.({ method: "mcpServer/oauthLogin/completed", params: { name, success } }),
  };
}

describe("thread Codex OAuth", () => {
  it("matches completion on the originating client and server before reloading", async () => {
    const peer = fixture();
    const pending = peer.start();
    await expect(peer.start()).rejects.toThrow("already in progress");
    expect(peer.open).toHaveBeenCalledOnce();
    peer.complete("another-server", true);
    expect(peer.reload).not.toHaveBeenCalled();
    peer.complete("atlas", true);
    await pending;
    expect(peer.reload).toHaveBeenCalledOnce();
    expect(peer.cleanup).toHaveBeenCalledOnce();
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
