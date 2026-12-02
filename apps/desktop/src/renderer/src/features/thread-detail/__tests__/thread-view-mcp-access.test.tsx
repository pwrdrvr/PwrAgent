import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildFederatedThreadRef } from "@pwragent/shared/contracts/federation";
import { type McpConnectionStatus } from "@pwragent/shared/contracts/mcp-connections";
import { type NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import type { DesktopApi } from "../../../lib/desktop-api";
import { useIntegratedTerminals } from "../../../lib/useIntegratedTerminals";
import {
  ThreadView as ThreadViewWithTerminals,
  type ThreadViewProps,
} from "../ThreadView";

function ThreadView(props: Omit<ThreadViewProps, "terminals">): ReactElement {
  const terminals = useIntegratedTerminals(props.desktopApi);
  return <ThreadViewWithTerminals {...props} terminals={terminals} />;
}

afterEach(() => {
  cleanup();
});

const baseProps: Omit<ThreadViewProps, "terminals"> = {
  addOptimisticUserMessage: () => "optimistic-1",
  backends: [],
  clearPendingRequest: () => undefined,
  composerDisabled: false,
  loading: false,
  loadingMore: false,
  messageCount: 0,
  skills: [],
  transcriptEntries: [],
  onLoadOlder: async () => undefined,
  removeOptimisticMessage: () => undefined,
};

const target = { scope: "remote" as const, instanceId: "owner" };
const remoteThread: NavigationThreadSummary = {
  id: "thread-1", source: "codex", title: "Example", titleSource: "explicit",
  linkedDirectories: [], inbox: { inInbox: false },
  federation: {
    ref: buildFederatedThreadRef({ instanceId: target.instanceId, backend: "codex", threadId: "thread-1" }),
    instanceLabel: "Studio", peerStatus: "connected",
    capabilities: ["thread_detail", "turn_control", "thread_mcp_connections"],
  },
};

describe("ThreadView remote MCP access", () => {
  it.each([false, true])("opens the owner's connections from a remote thread (remote window: %s)", async (remoteWindow) => {
    const sandboxer: McpConnectionStatus = {
      id: "builtin:sandboxer", displayName: "Sandboxer", kind: "sandboxer",
      authMode: "local_cli", serverUrl: "", enabled: true,
      createdAt: 0, updatedAt: 0, configured: true, state: "ready",
    };
    const read: NonNullable<DesktopApi["readThreadMcpConnections"]> = vi.fn(async (request) => ({
      connectionIds: request.federationTarget?.instanceId === target.instanceId ? [] : [sandboxer.id],
      providerServersEnabled: true,
    }));
    const list: NonNullable<DesktopApi["listMcpConnections"]> = vi.fn(async (request) => ({
      connections: [request?.federationTarget?.instanceId === target.instanceId
        ? { ...sandboxer, configured: false, state: "disconnected" as const, detail: "Sandboxer is not set up on Studio." }
        : sandboxer],
    }));
    const openSettings = vi.fn();
    render(<ThreadView
      {...baseProps}
      selectedThread={remoteThread}
      activeFederationTarget={remoteWindow ? target : undefined}
      desktopApi={{ readThreadMcpConnections: read, listMcpConnections: list }}
      onOpenPluginSettings={openSettings}
    />);
    fireEvent.click(screen.getByRole("button", { name: "Thread options" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: /PwrAgent MCPs/ }));
    await waitFor(() => expect(screen.getByRole("complementary", { name: "PwrAgent MCPs" })).toBeInTheDocument());
    await waitFor(() => expect(list).toHaveBeenCalledWith({ federationTarget: target }));
    expect(read).toHaveBeenCalledWith({ backend: "codex", threadId: "thread-1", federationTarget: target });
    expect(await screen.findByText("Sandboxer is not set up on Studio.")).toBeInTheDocument();
    expect(screen.queryByRole("switch", { name: "Use Sandboxer in this thread" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Set up in Settings" })).toBeDisabled();
    expect(screen.queryByRole("button", { name: "Manage connections" })).not.toBeInTheDocument();
    expect(openSettings).not.toHaveBeenCalled();
  });

  it("reads only the composer badge when switching away from an open access panel", async () => {
    const readThreadMcpConnections = vi.fn<NonNullable<DesktopApi["readThreadMcpConnections"]>>(async () => ({
      connectionIds: [],
      providerServersEnabled: true,
    }));
    const desktopApi = { readThreadMcpConnections };
    const view = (id: string) => <ThreadView
      {...baseProps}
      desktopApi={desktopApi}
      selectedThread={{ ...remoteThread, federation: undefined, id }}
    />;
    const { rerender } = render(view("first"));
    fireEvent.click(screen.getByRole("button", { name: "Thread options" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: /PwrAgent MCPs/ }));
    expect(screen.getByRole("complementary", { name: "PwrAgent MCPs" })).toBeInTheDocument();
    readThreadMcpConnections.mockClear();

    await act(async () => rerender(view("second")));
    expect(readThreadMcpConnections).toHaveBeenCalledExactlyOnceWith({ backend: "codex", threadId: "second" });
    expect(screen.queryByRole("complementary", { name: "PwrAgent MCPs" })).not.toBeInTheDocument();
    await act(async () => rerender(view("first")));
    expect(screen.queryByRole("complementary", { name: "PwrAgent MCPs" })).not.toBeInTheDocument();
  });

  it("keeps an open access panel's owner reads stable across an equivalent summary refresh", async () => {
    const desktopApi = {
      readThreadMcpConnections: vi.fn(async () => ({ connectionIds: [], providerServersEnabled: true })),
      listMcpConnections: vi.fn(async () => ({ connections: [] })),
      describeThreadMcpConnections: vi.fn(async () => ({
        backend: "codex" as const, threadId: remoteThread.id, connections: [],
        providerServersEnabled: true, appliesAt: "next_turn" as const, agentInventoryAvailable: true,
      })),
    };
    const view = (selectedThread: NavigationThreadSummary) => (
      <ThreadView {...baseProps} desktopApi={desktopApi} selectedThread={selectedThread} />
    );
    const { rerender } = render(view(remoteThread));
    fireEvent.click(screen.getByRole("button", { name: "Thread options" }));
    const menuItem = await screen.findByRole("menuitem", { name: /PwrAgent MCPs/ });
    await act(async () => { fireEvent.click(menuItem); });
    expect(desktopApi.describeThreadMcpConnections).toHaveBeenCalledOnce();
    for (const read of Object.values(desktopApi)) read.mockClear();

    await act(async () => rerender(view(structuredClone(remoteThread))));
    expect(screen.getByRole("complementary", { name: "PwrAgent MCPs" })).toBeInTheDocument();
    for (const read of Object.values(desktopApi)) expect(read).not.toHaveBeenCalled();
  });

  it.each([/^Codex MCPs/, /^PwrAgent MCPs/])("closes %s on an owner-only switch", async (drawer) => {
    const readThreadMcpConnections = vi.fn<NonNullable<DesktopApi["readThreadMcpConnections"]>>(async () => ({
      connectionIds: [],
      providerServersEnabled: true,
    }));
    const listThreadMcpServers = vi.fn<NonNullable<DesktopApi["listThreadMcpServers"]>>(async () => ({
      backend: "codex", threadId: remoteThread.id, detail: "toolsAndAuthOnly", servers: [],
    }));
    const desktopApi = { readThreadMcpConnections, listThreadMcpServers };
    const localThread = { ...remoteThread, federation: undefined };
    const view = (selectedThread: NavigationThreadSummary) => (
      <ThreadView {...baseProps} desktopApi={desktopApi} selectedThread={selectedThread} />
    );
    const { rerender } = render(view(localThread));
    fireEvent.click(screen.getByRole("button", { name: "Thread options" }));
    const menuItem = await screen.findByRole("menuitem", { name: drawer });
    await act(async () => { fireEvent.click(menuItem); });
    expect(screen.getByRole("complementary", { name: drawer })).toBeInTheDocument();
    listThreadMcpServers.mockClear();
    readThreadMcpConnections.mockClear();

    await act(async () => rerender(view(remoteThread)));
    expect(listThreadMcpServers).not.toHaveBeenCalled();
    expect(readThreadMcpConnections).toHaveBeenCalledExactlyOnceWith({
      backend: remoteThread.source, threadId: remoteThread.id, federationTarget: target,
    });
    expect(screen.queryByRole("complementary", { name: drawer })).not.toBeInTheDocument();
    await act(async () => rerender(view(localThread)));
    expect(screen.queryByRole("complementary", { name: drawer })).not.toBeInTheDocument();
  });

  it("keeps gateway controls hidden for an owner without protocol support", () => {
    const read = vi.fn();
    render(<ThreadView
      {...baseProps}
      selectedThread={{ ...remoteThread, federation: { ...remoteThread.federation!, capabilities: ["thread_detail", "turn_control"] } }}
      activeFederationTarget={target}
      desktopApi={{ readThreadMcpConnections: read }}
    />);
    fireEvent.click(screen.getByRole("button", { name: "Thread options" }));
    expect(screen.queryByRole("menuitem", { name: /PwrAgent MCPs/ })).not.toBeInTheDocument();
    expect(read).not.toHaveBeenCalled();
  });
});
