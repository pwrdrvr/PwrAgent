import "@testing-library/jest-dom/vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildFederatedThreadRef } from "@pwragent/shared/contracts/federation";
import type { DesktopApi } from "../../../lib/desktop-api";
import { McpInventoryPanel } from "../McpInventoryPanel";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  delete (window as typeof window & {
    __pwragentFederationTarget?: unknown;
  }).__pwragentFederationTarget;
});

const thread = {
  id: "thread-1",
  title: "MCP inventory",
  titleSource: "explicit" as const,
  source: "codex" as const,
  executionMode: "default" as const,
  linkedDirectories: [],
  inbox: { inInbox: false },
};

describe("McpInventoryPanel", () => {
  it.each([false, true])("preserves the continuation outcome after sign-in (refresh fails=%s)", async (fails) => {
    const done = Promise.withResolvers<void>();
    const retry = vi.fn(async () => true);
    const signInThreadMcpServer = vi.fn(() => done.promise);
    const onOpenImport = vi.fn();
    const listThreadMcpServers = vi.fn()
      .mockResolvedValueOnce({
        backend: "codex" as const,
        threadId: thread.id,
        detail: "toolsAndAuthOnly" as const,
        servers: [{ name: "atlas", environmentId: "dev", tools: [], authStatus: "notLoggedIn" as const }],
      });
    if (fails) {
      listThreadMcpServers.mockRejectedValueOnce(new Error("offline"));
    } else {
      listThreadMcpServers.mockResolvedValueOnce({
        backend: "codex" as const,
        threadId: thread.id,
        detail: "toolsAndAuthOnly" as const,
        servers: [{ name: "atlas", environmentId: "dev", tools: ["search"], authStatus: "oAuth" as const }],
      });
    }
    render(<McpInventoryPanel
      desktopApi={{ signInThreadMcpServer, listThreadMcpServers }}
      thread={thread}
      onDismiss={vi.fn()}
      onOpenImport={onOpenImport}
      onRetry={retry}
      request={{ detail: "toolsAndAuthOnly", requestId: 1 }}
    />);
    fireEvent.click(await screen.findByRole("button", { name: "Copy into PwrAgent…" }));
    expect(onOpenImport).toHaveBeenCalledOnce();
    expect(signInThreadMcpServer).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Sign in & retry" }));
    expect(retry).not.toHaveBeenCalled();
    await act(async () => done.resolve());
    expect(retry).toHaveBeenCalledOnce();
    expect(screen.getByRole("status")).toHaveTextContent(fails ? "Signed in. Retry requested. Inventory could not be refreshed." : "Signed in. Retry requested.");
    expect(signInThreadMcpServer).toHaveBeenCalledWith({ threadId: thread.id, name: "atlas", environmentId: "dev" });
  });

  it("shows the bounded tools-and-auth inventory", async () => {
    const listThreadMcpServers = vi.fn(async () => ({
      backend: "codex" as const,
      threadId: "thread-1",
      detail: "toolsAndAuthOnly" as const,
      servers: [
        {
          name: "atlassian-rovo",
          authStatus: "oAuth" as const,
          tools: ["fetch", "search"],
        },
      ],
    }));

    render(
      <McpInventoryPanel
        desktopApi={{ listThreadMcpServers }}
        onDismiss={vi.fn()}
        request={{ detail: "toolsAndAuthOnly", requestId: 1 }}
        thread={thread}
      />,
    );

    expect(screen.getByText("Reading MCP inventory…")).toBeInTheDocument();
    expect(await screen.findByText("atlassian-rovo")).toBeInTheDocument();
    expect(screen.getByText("fetch, search")).toBeInTheDocument();
    // Shared vocabulary (`formatMcpAuthStatus`): the chip names the state the
    // operator is in, not the protocol that produced it.
    expect(screen.getByText("Signed in")).toBeInTheDocument();
    expect(listThreadMcpServers).toHaveBeenCalledWith({
      backend: "codex",
      threadId: "thread-1",
      detail: "toolsAndAuthOnly",
    });
  });

  it("names Claude's own MCPs and offers no Codex reload", async () => {
    const listThreadMcpServers = vi.fn(async () => ({
      backend: "claude" as const,
      threadId: "thread-1",
      detail: "toolsAndAuthOnly" as const,
      servers: [{ name: "acme-docs", authStatus: "unsupported" as const, tools: ["search_docs"] }],
    }));

    render(
      <McpInventoryPanel
        desktopApi={{ listThreadMcpServers, reloadCodexMcpConfig: vi.fn() }}
        onDismiss={vi.fn()}
        request={{ detail: "toolsAndAuthOnly", requestId: 1 }}
        thread={{ ...thread, source: "claude" }}
      />,
    );

    expect(await screen.findByRole("complementary", {
      name: "Claude MCPs · 1 server · 1 tool",
    })).toHaveTextContent("Gateway connections are under PwrAgent MCPs.");
    expect(screen.queryByRole("button", { name: "Reload Config" })).not.toBeInTheDocument();
    expect(listThreadMcpServers).toHaveBeenCalledWith({
      backend: "claude",
      threadId: "thread-1",
      detail: "toolsAndAuthOnly",
    });
  });

  it("shows an unknown authentication status without hiding the inventory", async () => {
    render(
      <McpInventoryPanel
        desktopApi={{
          listThreadMcpServers: async () => ({
            backend: "codex",
            threadId: "thread-1",
            detail: "toolsAndAuthOnly",
            servers: [
              {
                name: "offline-local-server",
                authStatus: "unknown",
                tools: [],
              },
            ],
          }),
        }}
        onDismiss={vi.fn()}
        request={{ detail: "toolsAndAuthOnly", requestId: 1 }}
        thread={thread}
      />,
    );

    expect(await screen.findByText("offline-local-server")).toBeInTheDocument();
    expect(screen.getByText("Sign-in state unknown")).toBeInTheDocument();
  });

  it("holds confirmed reload feedback and explains the next-turn boundary", async () => {
    const reloadCodexMcpConfig = vi.fn(async () => ({
      backend: "codex" as const,
      threadId: "thread-1",
      queued: true as const,
    }));
    const desktopApi: DesktopApi = {
      listThreadMcpServers: async () => ({
        backend: "codex",
        threadId: "thread-1",
        detail: "full",
        servers: [],
      }),
      reloadCodexMcpConfig,
    };

    render(
      <McpInventoryPanel
        desktopApi={desktopApi}
        onDismiss={vi.fn()}
        request={{ detail: "full", requestId: 1 }}
        thread={thread}
      />,
    );

    const reload = screen.getByRole("button", { name: "Reload Config" });
    fireEvent.mouseEnter(reload);
    expect(await screen.findByRole("tooltip")).toHaveTextContent(
      "Re-read installed MCP configuration",
    );
    vi.useFakeTimers();
    await act(async () => {
      fireEvent.click(reload);
      await Promise.resolve();
    });

    expect(reloadCodexMcpConfig).toHaveBeenCalledWith({
      backend: "codex",
      threadId: "thread-1",
    });
    const confirmed = screen.getByRole("button", { name: "Reload queued" });
    expect(confirmed).toBeDisabled();
    expect(screen.getByRole("status")).toHaveTextContent(
      "applies when the next turn starts",
    );

    await act(async () => {
      vi.advanceTimersByTime(4_999);
    });
    expect(screen.getByRole("button", { name: "Reload queued" })).toBeDisabled();

    await act(async () => {
      vi.advanceTimersByTime(1);
    });
    expect(screen.getByRole("button", { name: "Reload Config" })).toBeEnabled();
  });

  it("collapses large server catalogs into expandable previews", async () => {
    const tools = Array.from({ length: 10 }, (_, index) => `tool-${index + 1}`);
    const resources = Array.from({ length: 4 }, (_, index) => ({
      name: `resource-${index + 1}`,
      uri: `plugin://resource-${index + 1}`,
    }));

    render(
      <McpInventoryPanel
        desktopApi={{
          listThreadMcpServers: async () => ({
            backend: "codex",
            threadId: "thread-1",
            detail: "full",
            servers: [
              {
                name: "codex_apps",
                authStatus: "oAuth",
                tools,
                resources,
                resourceTemplates: [],
              },
            ],
          }),
        }}
        onDismiss={vi.fn()}
        request={{ detail: "full", requestId: 1 }}
        thread={thread}
      />,
    );

    const panel = await screen.findByRole("complementary", {
      name: "Codex MCPs · 1 server · 10 tools",
    });
    expect(panel).toHaveTextContent("tool-8");
    expect(panel).not.toHaveTextContent("tool-9");
    expect(panel).toHaveTextContent("resource-3");
    expect(panel).not.toHaveTextContent("resource-4");

    fireEvent.click(screen.getByRole("button", { name: "Show 2 more Tools" }));
    expect(panel).toHaveTextContent("tool-10");
    fireEvent.click(screen.getByRole("button", { name: "Show fewer Tools" }));
    expect(panel).not.toHaveTextContent("tool-9");

    fireEvent.click(
      screen.getByRole("button", { name: "Show 1 more Resources" }),
    );
    expect(panel).toHaveTextContent("resource-4");
  });

  it("keeps loaded inventory across summary refreshes and reads again on an owner change", async () => {
    const listThreadMcpServers = vi.fn<NonNullable<DesktopApi["listThreadMcpServers"]>>(async (request) => ({
      backend: request.backend,
      threadId: request.threadId,
      detail: "toolsAndAuthOnly",
      servers: [],
    }));
    const desktopApi = { listThreadMcpServers };
    const view = (instanceId?: string) => (
      <McpInventoryPanel
        desktopApi={desktopApi}
        onDismiss={vi.fn()}
        request={{ detail: "toolsAndAuthOnly", requestId: 1 }}
        thread={{
          ...thread,
          federation: {
            ref: buildFederatedThreadRef({ backend: thread.source, threadId: thread.id, instanceId }),
            instanceLabel: instanceId ?? "Local",
            peerStatus: "connected",
          },
        }}
      />
    );
    const { rerender } = render(view("first"));
    expect(await screen.findByText("No MCP servers available.")).toBeInTheDocument();
    rerender(view("first"));
    expect(listThreadMcpServers).toHaveBeenCalledTimes(1);
    expect(screen.getByText("No MCP servers available.")).toBeInTheDocument();

    rerender(view("second"));
    expect(screen.getByText("Reading MCP inventory…")).toBeInTheDocument();
    expect(await screen.findByText("No MCP servers available.")).toBeInTheDocument();
    rerender(view());
    expect(await screen.findByText("No MCP servers available.")).toBeInTheDocument();
    rerender(view());
    expect(listThreadMcpServers.mock.calls.map(([request]) => request.federationTarget)).toEqual([
      { scope: "remote", instanceId: "first" },
      { scope: "remote", instanceId: "second" },
      { scope: "local" },
    ]);
  });

  it("keeps the federation-window target stable across state updates", async () => {
    (window as typeof window & {
      __pwragentFederationTarget?: {
        scope: "remote";
        instanceId: string;
      };
    }).__pwragentFederationTarget = {
      scope: "remote",
      instanceId: "owner-instance",
    };
    const listThreadMcpServers = vi.fn(async () => ({
      backend: "codex" as const,
      threadId: "thread-1",
      detail: "toolsAndAuthOnly" as const,
      servers: [],
    }));

    render(
      <McpInventoryPanel
        desktopApi={{ listThreadMcpServers }}
        onDismiss={vi.fn()}
        request={{ detail: "toolsAndAuthOnly", requestId: 1 }}
        thread={thread}
      />,
    );

    expect(await screen.findByText("No MCP servers available.")).toBeInTheDocument();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    expect(listThreadMcpServers).toHaveBeenCalledTimes(1);
    expect(listThreadMcpServers).toHaveBeenCalledWith({
      backend: "codex",
      federationTarget: {
        scope: "remote",
        instanceId: "owner-instance",
      },
      threadId: "thread-1",
      detail: "toolsAndAuthOnly",
    });
  });
});
