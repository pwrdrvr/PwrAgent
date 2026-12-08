import "@testing-library/jest-dom/vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "../../../test/phase-probes";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { McpConnectionStatus } from "@pwragent/shared/contracts/mcp-connections";
import type { DesktopSettingsSnapshot } from "@pwragent/shared/contracts/settings";
import type { DesktopApi } from "../../../lib/desktop-api";
import { PluginsSettings } from "../PluginsSettings";
import {
  cleanMcpErrorMessage,
  isProbeableMcpUrl,
  suggestDistinctConnectionName,
} from "../McpAddServerCard";

beforeEach(() => {
  vi.stubGlobal("__pwragentHomeDir", "/Users/operator");
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const ATLASSIAN = "https://mcp.atlassian.com/v2/mcp";

const CODEX_HOME = "/Users/operator/.codex/profiles/work";

function createSnapshot(): DesktopSettingsSnapshot {
  return {
    general: { mcpGatewayEnabled: { value: true, source: "default" } },
    runtime: { messaging: { disabled: false } },
    models: {
      codex: {
        profiles: {
          profileRoot: "/Users/operator/.codex/profiles",
          effectiveCodexHome: CODEX_HOME,
          profiles: [{
            name: "work",
            displayName: "work",
            codexHome: CODEX_HOME,
            source: "directory",
            exists: true,
            selected: true,
            hasAuthFile: true,
            hasConfigFile: true,
          }],
        },
      },
    },
  } as unknown as DesktopSettingsSnapshot;
}

function remote(overrides: Partial<McpConnectionStatus> = {}): McpConnectionStatus {
  return {
    id: "atlassian-rovo-acme",
    displayName: "Atlassian Rovo - Acme",
    serverUrl: ATLASSIAN,
    authMode: "oauth",
    kind: "remote",
    enabled: true,
    configured: true,
    state: "ready",
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

function createApi(existing: McpConnectionStatus[], overrides: Partial<DesktopApi> = {}) {
  let connections = [...existing];
  const api = {
    listCodexMcpServers: vi.fn(async () => ({ codexHome: CODEX_HOME, detail: "toolsAndAuthOnly" as const, servers: [] })),
    listMcpConnections: vi.fn(async () => ({ connections })),
    probeMcpConnection: vi.fn(async ({ serverUrl }: { serverUrl: string }) => ({
      ok: true as const,
      serverUrl,
      authMode: "oauth" as const,
      serverName: "Atlassian Rovo",
    })),
    createMcpConnection: vi.fn(async (request: { displayName: string; serverUrl?: string }) => {
      const connection = remote({
        id: request.displayName.toLowerCase().replace(/[^a-z0-9]+/g, "-"),
        displayName: request.displayName,
        serverUrl: request.serverUrl ?? ATLASSIAN,
        configured: false,
        state: "disconnected",
      });
      connections = [...connections, connection];
      return { connection };
    }),
    authorizeMcpConnection: vi.fn(async ({ connectionId }: { connectionId: string }) => ({
      connection: connections.find((connection) => connection.id === connectionId)!,
    })),
    onMcpConnectionsChanged: () => () => undefined,
    ...overrides,
  };
  return api as typeof api & DesktopApi;
}

function frontDoor(): HTMLElement {
  return screen.getByRole("textbox", { name: "Add an MCP server: URL, command, or config" });
}

function addCard(): HTMLElement {
  return screen.getByRole("form", { name: "Add MCP server" });
}

function pasteInto(element: HTMLElement, text: string) {
  fireEvent.paste(element, {
    clipboardData: { getData: (type: string) => (type === "text/plain" ? text : "") },
  });
}

describe("Add server card", () => {
  it("opens from the page header with Server focused, whatever the frame timing", async () => {
    // Electron can run a frame before React renders the opened card; jsdom
    // under act() never does. Running frame callbacks at once reproduces the
    // order the app sees, so focus must not hang on a frame.
    const raf = vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      callback(0);
      return 0;
    });
    onTestFinished(() => raf.mockRestore());
    const api = createApi([]);
    render(<PluginsSettings desktopApi={api} snapshot={createSnapshot()} onMcpGatewayEnabledChange={async () => undefined} />);
    await waitFor(() => expect(api.listMcpConnections).toHaveBeenCalled());

    const header = document.querySelector<HTMLElement>(".settings-head")!;
    fireEvent.click(within(header).getByRole("button", { name: "Add server" }));
    const card = await screen.findByRole("form", { name: "Add MCP server" });
    await waitFor(() => expect(within(card).getByLabelText("Server")).toHaveFocus());
  });

  it("focuses Client ID when a press before the probe learns the server needs one", async () => {
    const raf = vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      callback(0);
      return 0;
    });
    onTestFinished(() => raf.mockRestore());
    const api = createApi([], {
      probeMcpConnection: vi.fn(async ({ serverUrl }: { serverUrl: string }) => ({
        ok: true as const,
        serverUrl,
        authMode: "oauth" as const,
        requiresCustomOAuthClient: true,
        issuer: "https://login.example.com",
      })),
    });
    render(<PluginsSettings desktopApi={api} snapshot={createSnapshot()} onMcpGatewayEnabledChange={async () => undefined} />);
    await waitFor(() => expect(api.listMcpConnections).toHaveBeenCalled());

    pasteInto(frontDoor(), "https://mcp.internal.example.com/mcp");
    const card = addCard();
    // Pressed at once: the Custom OAuth client section opens in the same
    // update that asks for focus, so its field has to exist first.
    fireEvent.click(within(card).getByRole("button", { name: "Add & sign in" }));
    await waitFor(() => expect(within(card).getByLabelText("Client ID")).toHaveFocus());
    expect(api.createMcpConnection).not.toHaveBeenCalled();
  });

  it("adds a second account at an address that already has one", async () => {
    const api = createApi([remote({ displayName: "Atlassian Rovo", id: "atlassian-rovo" })]);
    render(<PluginsSettings desktopApi={api} snapshot={createSnapshot()} onMcpGatewayEnabledChange={async () => undefined} />);
    await screen.findByText("Atlassian Rovo");

    pasteInto(frontDoor(), ATLASSIAN);
    const card = addCard();
    // Allowed, and said plainly: which connection already uses the address.
    expect(await within(card).findByText(/Already connected as/)).toHaveTextContent(
      "Already connected as Atlassian Rovo. Give this one its own name to sign in with another account.",
    );
    // The server's own name is taken at this address, so the suggestion is not.
    await waitFor(() => expect(within(card).getByLabelText("Name")).toHaveValue("Atlassian Rovo 2"));

    fireEvent.change(within(card).getByLabelText("Name"), { target: { value: "Atlassian Rovo - Globex" } });
    fireEvent.click(within(card).getByRole("button", { name: "Add & sign in" }));
    await waitFor(() => expect(api.createMcpConnection).toHaveBeenCalledWith({
      displayName: "Atlassian Rovo - Globex",
      serverUrl: ATLASSIAN,
    }));
    await waitFor(() => expect(api.authorizeMcpConnection).toHaveBeenCalledWith({
      connectionId: "atlassian-rovo-globex",
    }));
  });

  it("refuses the same address under the same name inline, with a one-click fix", async () => {
    const api = createApi([remote()]);
    render(<PluginsSettings desktopApi={api} snapshot={createSnapshot()} onMcpGatewayEnabledChange={async () => undefined} />);
    await screen.findByText("Atlassian Rovo - Acme");

    pasteInto(frontDoor(), ATLASSIAN);
    const card = addCard();
    fireEvent.change(within(card).getByLabelText("Name"), { target: { value: "atlassian rovo - acme" } });
    fireEvent.click(within(card).getByRole("button", { name: "Add & sign in" }));

    expect(await within(card).findByRole("alert")).toHaveTextContent(
      "Atlassian Rovo - Acme already uses this name for this address.",
    );
    expect(api.createMcpConnection).not.toHaveBeenCalled();
    fireEvent.click(within(card).getByRole("button", { name: "Use “atlassian rovo - acme 2”" }));
    expect(within(card).getByLabelText("Name")).toHaveValue("atlassian rovo - acme 2");
  });

  it("shows a failed add once, in the card, without Electron's IPC prefix", async () => {
    const api = createApi([], {
      createMcpConnection: vi.fn(async () => {
        throw new Error("Error invoking remote method 'mcp-connection:create': Error: The profile database is busy.");
      }),
    });
    render(<PluginsSettings desktopApi={api} snapshot={createSnapshot()} onMcpGatewayEnabledChange={async () => undefined} />);
    await waitFor(() => expect(api.listMcpConnections).toHaveBeenCalled());

    pasteInto(frontDoor(), "https://mcp.linear.app/mcp");
    const card = addCard();
    fireEvent.change(within(card).getByLabelText("Name"), { target: { value: "Linear" } });
    fireEvent.click(within(card).getByRole("button", { name: "Add & sign in" }));

    expect(await within(card).findByText("Couldn’t add Linear: The profile database is busy."))
      .toBeInTheDocument();
    expect(screen.getAllByText(/The profile database is busy/)).toHaveLength(1);
    expect(screen.queryByText(/Error invoking remote method/)).not.toBeInTheDocument();
  });

  it("opens the card at a row's address for another account, with no secrets copied", async () => {
    const api = createApi([remote({
      headers: [{ name: "X-Tenant", secret: false, value: "acme" }, { name: "X-Api-Key", secret: true }],
    })]);
    render(<PluginsSettings desktopApi={api} snapshot={createSnapshot()} onMcpGatewayEnabledChange={async () => undefined} />);
    const row = (await screen.findByText("Atlassian Rovo - Acme")).closest<HTMLElement>(".settings-mcp-row")!;
    fireEvent.click(within(row).getByRole("button", { name: /Atlassian Rovo - Acme/, expanded: false }));

    fireEvent.click(await within(row).findByRole("button", { name: "Add another account" }));
    const card = await screen.findByRole("form", { name: "Add MCP server" });
    expect(within(card).getByLabelText("Server")).toHaveValue(ATLASSIAN);
    expect(within(card).getByLabelText("Name")).toHaveValue("Atlassian Rovo - Acme 2");
    expect(within(card).getByLabelText("X-Tenant value")).toHaveValue("acme");
    // The first account's key is not the second account's key.
    expect(within(card).getByLabelText("X-Api-Key value")).toHaveValue("");
  });
});

describe("Add server card helpers", () => {
  it.each([
    ["Error invoking remote method 'mcp-connection:create': Error: Atlassian Rovo - Acme already uses this name.", "Atlassian Rovo - Acme already uses this name."],
    ["Error: plain", "plain"],
    ["TypeError: Failed to fetch", "Failed to fetch"],
    ["Nothing to strip.", "Nothing to strip."],
  ])("cleans %j", (raw, clean) => {
    expect(cleanMcpErrorMessage(new Error(raw))).toBe(clean);
  });

  it.each([
    ["https://mcp.atlassian.com/v2/mcp", true],
    ["http://localhost:3000/mcp", true],
    ["unix:///tmp/server.sock#/mcp", true],
    ["https://mcp", false],
    ["https://", false],
    ["npx -y server", false],
    ["https://mcp.example.com/mcp extra", false],
  ])("probes %j: %s", (value, probeable) => {
    expect(isProbeableMcpUrl(value)).toBe(probeable);
  });

  it("suggests the next free name at an address", () => {
    const at = (displayName: string) => remote({ displayName });
    expect(suggestDistinctConnectionName("Atlassian Rovo", [])).toBe("Atlassian Rovo");
    expect(suggestDistinctConnectionName("Atlassian Rovo", [at("atlassian rovo")])).toBe("Atlassian Rovo 2");
    expect(suggestDistinctConnectionName("Atlassian Rovo", [at("Atlassian Rovo"), at("Atlassian Rovo 2")]))
      .toBe("Atlassian Rovo 3");
  });
});
