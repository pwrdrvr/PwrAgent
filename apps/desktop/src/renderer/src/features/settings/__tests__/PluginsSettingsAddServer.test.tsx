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
import type {
  McpConnectionStatus,
  MutateMcpConnectionResponse,
  ProbeMcpConnectionResponse,
} from "@pwragent/shared/contracts/mcp-connections";
import type { DesktopSettingsSnapshot } from "@pwragent/shared/contracts/settings";
import type { DesktopApi } from "../../../lib/desktop-api";
import { PluginsSettings } from "../PluginsSettings";
import {
  cleanMcpErrorMessage,
  isProbeableMcpUrl,
  McpAddServerCard,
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

  it.each([
    { edit: undefined, expected: "Project Atlas" },
    { edit: "Work account", expected: "Work account" },
  ])("replaces only an untouched hostname before OAuth sign-in ($expected)", async ({ edit, expected }) => {
    const serverUrl = "https://console.example.com/mcp";
    let resolveProbe!: (value: ProbeMcpConnectionResponse) => void;
    const probe = new Promise<ProbeMcpConnectionResponse>((resolve) => { resolveProbe = resolve; });
    const api = createApi([], { probeMcpConnection: vi.fn(() => probe) });
    render(<PluginsSettings desktopApi={api} snapshot={createSnapshot()} onMcpGatewayEnabledChange={async () => undefined} />);

    pasteInto(frontDoor(), serverUrl);
    const card = within(addCard());
    const name = card.getByLabelText("Name");
    expect(name).toHaveValue("Console");
    if (edit) fireEvent.change(name, { target: { value: edit } });
    resolveProbe({ ok: true, serverUrl, authMode: "oauth", serverName: "Project Atlas" });
    await card.findByText(/Project Atlas · signs in with your browser/);
    expect(name).toHaveValue(expected);
    expect(api.createMcpConnection).not.toHaveBeenCalled();
    expect(api.authorizeMcpConnection).not.toHaveBeenCalled();

    fireEvent.click(card.getByRole("button", { name: "Add & sign in" }));
    await waitFor(() => expect(api.createMcpConnection).toHaveBeenCalledWith({ displayName: expected, serverUrl }));
  });

  it("reuses the address index across pastes and probe answers", async () => {
    const api = createApi([]);
    const readUrl = vi.fn(() => ATLASSIAN);
    const unrelated = { ...remote(), get serverUrl() { return readUrl(); } };
    render(<McpAddServerCard
      desktopApi={api}
      connections={[unrelated]}
      busy={false}
      githubAvailable={false}
      request={{ seq: 0 }}
      onAdded={vi.fn()}
      onBatchAdded={vi.fn()}
      onOpenGithub={vi.fn()}
      onShowConnection={vi.fn()}
    />);
    pasteInto(frontDoor(), "https://console.example.com/mcp");
    const card = within(addCard());
    await waitFor(() => expect(card.getByLabelText("Name")).toHaveValue("Atlassian Rovo"));
    expect(readUrl).toHaveBeenCalledTimes(1);
  });

  it("keeps the discovered name when the same URL is pasted again", async () => {
    const api = createApi([]);
    render(<PluginsSettings desktopApi={api} snapshot={createSnapshot()} onMcpGatewayEnabledChange={async () => undefined} />);
    pasteInto(frontDoor(), ATLASSIAN);
    const card = within(addCard());
    const name = card.getByLabelText("Name");
    await waitFor(() => expect(name).toHaveValue("Atlassian Rovo"));
    const source = card.getByLabelText<HTMLTextAreaElement>("Server");
    source.select();
    pasteInto(source, ATLASSIAN);
    expect(name).toHaveValue("Atlassian Rovo");
    expect(api.probeMcpConnection).toHaveBeenCalledTimes(1);
  });

  it("restarts discovery after clearing and restoring a URL during a probe", async () => {
    let finishFirst!: (value: ProbeMcpConnectionResponse) => void;
    const first = new Promise<ProbeMcpConnectionResponse>((resolve) => { finishFirst = resolve; });
    const probeMcpConnection = vi.fn<NonNullable<DesktopApi["probeMcpConnection"]>>()
      .mockReturnValueOnce(first)
      .mockResolvedValue({ ok: true, authMode: "oauth", serverUrl: ATLASSIAN, serverName: "Current" });
    const api = createApi([], { probeMcpConnection });
    render(<PluginsSettings desktopApi={api} snapshot={createSnapshot()} onMcpGatewayEnabledChange={async () => undefined} />);
    pasteInto(frontDoor(), ATLASSIAN);
    const card = within(addCard());
    await waitFor(() => expect(probeMcpConnection).toHaveBeenCalledTimes(1));
    const source = card.getByLabelText("Server");
    fireEvent.change(source, { target: { value: "" } });
    pasteInto(source, ATLASSIAN);
    finishFirst({ ok: true, authMode: "oauth", serverUrl: ATLASSIAN, serverName: "Stale" });
    await waitFor(() => expect(card.getByLabelText("Name")).toHaveValue("Current"));
    expect(probeMcpConnection).toHaveBeenCalledTimes(2);
  });

  it("clears the old suggestion with its URL but can reuse a completed answer", async () => {
    const api = createApi([]);
    render(<PluginsSettings desktopApi={api} snapshot={createSnapshot()} onMcpGatewayEnabledChange={async () => undefined} />);
    pasteInto(frontDoor(), ATLASSIAN);
    const card = within(addCard());
    const source = card.getByLabelText("Server");
    const name = card.getByLabelText("Name");
    await waitFor(() => expect(name).toHaveValue("Atlassian Rovo"));
    fireEvent.change(source, { target: { value: "" } });
    expect(name).toHaveValue("");
    pasteInto(source, ATLASSIAN);
    expect(name).toHaveValue("Atlassian Rovo");
    expect(api.probeMcpConnection).toHaveBeenCalledTimes(1);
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
      probeMcpConnection: vi.fn(async ({ serverUrl }: { serverUrl: string }) => ({
        ok: true as const,
        serverUrl,
        authMode: "oauth" as const,
        serverName: "Linear",
      })),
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

  it("canceling during a submit-time probe unblocks the card and ignores stale probe completions", async () => {
    const probes: Array<{
      url: string;
      resolve: (value: ProbeMcpConnectionResponse) => void;
    }> = [];
    const api = createApi([], {
      probeMcpConnection: vi.fn(({ serverUrl }: { serverUrl: string }) => new Promise<ProbeMcpConnectionResponse>((resolve) => {
        probes.push({ url: serverUrl, resolve });
      })),
    });
    render(<PluginsSettings desktopApi={api} snapshot={createSnapshot()} onMcpGatewayEnabledChange={async () => undefined} />);
    await waitFor(() => expect(api.listMcpConnections).toHaveBeenCalled());

    fireEvent.click(within(frontDoor().parentElement!).getByRole("button", { name: "Add server" }));
    const card = addCard();
    fireEvent.change(within(card).getByLabelText("Server"), { target: { value: "https://first.example.com/mcp" } });
    fireEvent.change(within(card).getByLabelText("Name"), { target: { value: "First Server" } });
    // Submit immediately while probe has not completed.
    fireEvent.click(within(card).getByRole("button", { name: "Add & sign in" }));
    await waitFor(() => expect(probes).toHaveLength(1));
    expect(within(card).getByLabelText("Server")).toBeDisabled();

    // Cancel while the submit-time probe is still in flight.
    fireEvent.click(within(card).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("form", { name: "Add MCP server" })).not.toBeInTheDocument();

    // Reopen and paste a different URL; its probe completing must NOT wake the canceled submit.
    pasteInto(frontDoor(), "https://second.example.com/mcp");
    const reopened = addCard();
    await waitFor(() => expect(probes).toHaveLength(2));
    probes[1]!.resolve({
      ok: true,
      serverUrl: "https://second.example.com/mcp",
      authMode: "oauth",
      serverName: "Second Server",
    });
    // Resolve the stale first probe as well.
    probes[0]!.resolve({
      ok: true,
      serverUrl: "https://first.example.com/mcp",
      authMode: "oauth",
      serverName: "First Server",
    });

    await waitFor(() => expect(within(reopened).getByLabelText("Name")).toHaveValue("Second Server"));
    expect(api.createMcpConnection).not.toHaveBeenCalled();
    // Primary button must be usable, not deadlocked in "Adding…".
    expect(within(reopened).getByRole("button", { name: "Add & sign in" })).not.toHaveAttribute("aria-disabled", "true");
    fireEvent.click(within(reopened).getByRole("button", { name: "Add & sign in" }));
    await waitFor(() => expect(api.createMcpConnection).toHaveBeenCalledWith({
      displayName: "Second Server",
      serverUrl: "https://second.example.com/mcp",
    }));
  });

  it("ignores submit when another connection action is busy on the page", async () => {
    let finishAvailability!: () => void;
    const api = createApi([remote()], {
      setMcpConnectionEnabled: vi.fn(() => new Promise<MutateMcpConnectionResponse>((resolve) => {
        const updated = remote({ enabled: false });
        finishAvailability = () => resolve({ connectionId: updated.id, connection: updated });
      })),
    });
    render(<PluginsSettings desktopApi={api} snapshot={createSnapshot()} onMcpGatewayEnabledChange={async () => undefined} />);
    const row = (await screen.findByText("Atlassian Rovo - Acme")).closest<HTMLElement>(".settings-mcp-row")!;

    pasteInto(frontDoor(), "https://mcp.linear.app/mcp");
    const card = addCard();
    await waitFor(() => expect(within(card).getByLabelText("Name")).toHaveValue("Atlassian Rovo"));

    // Start a page-level connection mutation so props.busy becomes true.
    fireEvent.click(within(row).getByRole("button", { name: /Atlassian Rovo - Acme/, expanded: false }));
    fireEvent.click(within(row).getByRole("switch", { name: /Enable Atlassian Rovo - Acme/i }));

    const primary = within(card).getByRole("button", { name: "Add & sign in" });
    await waitFor(() => expect(primary).toHaveAttribute("aria-disabled", "true"));
    fireEvent.click(primary);
    await Promise.resolve();
    await Promise.resolve();
    expect(api.createMcpConnection).not.toHaveBeenCalled();

    finishAvailability();
    await waitFor(() => expect(primary).not.toHaveAttribute("aria-disabled", "true"));
    expect(api.createMcpConnection).not.toHaveBeenCalled();
  });

  it.each([
    "{bad json}",
    "claude mcp add",
    "mcp.example.com",
    "datadog",
  ])("reports a parse error instead of converting invalid non-URL text %j to a local command", async (invalidText) => {
    const api = createApi([]);
    render(<PluginsSettings desktopApi={api} snapshot={createSnapshot()} onMcpGatewayEnabledChange={async () => undefined} />);
    await waitFor(() => expect(api.listMcpConnections).toHaveBeenCalled());

    fireEvent.click(within(frontDoor().parentElement!).getByRole("button", { name: "Add server" }));
    const card = addCard();
    const server = within(card).getByLabelText("Server");
    fireEvent.change(server, { target: { value: invalidText } });
    fireEvent.click(within(card).getByRole("button", { name: "Add & sign in" }));

    expect(within(card).getByRole("radio", { name: /Server URL/ })).toHaveAttribute("aria-checked", "true");
    expect(within(card).getByRole("alert")).toBeInTheDocument();
    await waitFor(() => expect(within(card).getByLabelText("Server")).toHaveFocus());
    expect(api.createMcpConnection).not.toHaveBeenCalled();
  });

  it("re-tests a local command when submitting after a failed test", async () => {
    const testStdio = vi.fn()
      .mockResolvedValueOnce({
        ok: false as const,
        problem: "spawn_failed" as const,
        message: "Command not found.",
      })
      .mockResolvedValueOnce({
        ok: true as const,
        command: "/opt/bin/npx",
        serverName: "Project files",
        toolCount: 2,
        durationMs: 120,
      });
    const api = createApi([], { testMcpStdioConnection: testStdio });
    render(<PluginsSettings desktopApi={api} snapshot={createSnapshot()} onMcpGatewayEnabledChange={async () => undefined} />);
    await waitFor(() => expect(api.listMcpConnections).toHaveBeenCalled());

    pasteInto(frontDoor(), "npx -y @modelcontextprotocol/server-filesystem /tmp");
    const card = addCard();
    fireEvent.click(within(card).getByRole("button", { name: "Add server" }));

    await waitFor(() => expect(testStdio).toHaveBeenCalledTimes(1));
    expect(await within(card).findByRole("button", { name: "Add anyway" })).toBeInTheDocument();
    expect(api.createMcpConnection).not.toHaveBeenCalled();

    // Clicking the primary button after a failure must re-test rather than no-op.
    fireEvent.click(within(card).getByRole("button", { name: "Add server" }));
    await waitFor(() => expect(testStdio).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(api.createMcpConnection).toHaveBeenCalledWith({
      displayName: "Project files",
      stdio: {
        command: "npx",
        args: ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"],
        env: [],
      },
    }));
  });

  it("does not append Authorization or steal focus on 401 when a secret header is already prefilled", async () => {
    const api = createApi([remote({
      headers: [{ name: "X-Api-Key", secret: true }],
    })], {
      probeMcpConnection: vi.fn(async ({ serverUrl }: { serverUrl: string }) => ({
        ok: true as const,
        serverUrl,
        authMode: "none" as const,
        requiresHeaders: true,
        httpStatus: 401,
      })),
    });
    render(<PluginsSettings desktopApi={api} snapshot={createSnapshot()} onMcpGatewayEnabledChange={async () => undefined} />);
    const row = (await screen.findByText("Atlassian Rovo - Acme")).closest<HTMLElement>(".settings-mcp-row")!;
    fireEvent.click(within(row).getByRole("button", { name: /Atlassian Rovo - Acme/, expanded: false }));
    fireEvent.click(await within(row).findByRole("button", { name: "Add another account" }));

    const card = await screen.findByRole("form", { name: "Add MCP server" });
    await waitFor(() => expect(api.probeMcpConnection).toHaveBeenCalled());
    await waitFor(() => expect(within(card).getByText(/Answered 401/)).toBeInTheDocument());

    expect(within(card).getByLabelText("X-Api-Key value")).toHaveValue("");
    expect(within(card).queryByLabelText("Authorization value")).not.toBeInTheDocument();
    expect(within(card).getByLabelText("Name")).toHaveFocus();
  });

  it("deduplicates the derived name cleanly when submitting a typed duplicate URL before probe completes", async () => {
    const api = createApi([remote({ displayName: "Atlassian Rovo", id: "atlassian-rovo" })]);
    render(<PluginsSettings desktopApi={api} snapshot={createSnapshot()} onMcpGatewayEnabledChange={async () => undefined} />);
    await screen.findByText("Atlassian Rovo");

    fireEvent.click(within(frontDoor().parentElement!).getByRole("button", { name: "Add server" }));
    const card = addCard();
    // Type (do not paste) the already-connected URL and immediately submit before the 600ms probe runs.
    fireEvent.change(within(card).getByLabelText("Server"), { target: { value: ATLASSIAN } });
    fireEvent.click(within(card).getByRole("button", { name: "Add & sign in" }));

    await waitFor(() => expect(api.createMcpConnection).toHaveBeenCalledWith({
      displayName: "Atlassian Rovo 2",
      serverUrl: ATLASSIAN,
    }));
    expect(screen.queryByText(/already uses this name/)).not.toBeInTheDocument();
  });

  it("re-parses edited batch source instead of submitting stale drafts, and keeps blocked placeholder rows disabled", async () => {
    const api = createApi([]);
    render(<PluginsSettings desktopApi={api} snapshot={createSnapshot()} onMcpGatewayEnabledChange={async () => undefined} />);
    await waitFor(() => expect(api.listMcpConnections).toHaveBeenCalled());

    const initialBatch = JSON.stringify({
      mcpServers: {
        Alpha: { url: "https://alpha.example.com/mcp" },
        Beta: { url: "https://beta.example.com/mcp", headers: { Authorization: "Bearer YOUR_API_KEY" } },
      },
    });
    pasteInto(frontDoor(), initialBatch);
    const card = addCard();
    const checkboxes = await within(card).findAllByRole("checkbox");
    expect(checkboxes).toHaveLength(2);
    expect(checkboxes[0]).toBeChecked();
    expect(checkboxes[1]).not.toBeChecked();
    // Blocked placeholder row cannot be toggled on until replaced in the pasted config.
    expect(checkboxes[1]).toBeDisabled();

    // Replace the placeholder right in the Server textarea and blur: batch must re-parse.
    const editedBatch = initialBatch.replace("YOUR_API_KEY", "sk-real-token-999");
    const sourceField = within(card).getByLabelText("Server");
    fireEvent.change(sourceField, { target: { value: editedBatch } });
    fireEvent.blur(sourceField);

    const updatedCheckboxes = within(card).getAllByRole("checkbox");
    expect(updatedCheckboxes[1]).not.toBeDisabled();
    expect(updatedCheckboxes[1]).toBeChecked();

    fireEvent.click(within(card).getByRole("button", { name: "Add 2 servers" }));
    await waitFor(() => expect(api.createMcpConnection).toHaveBeenCalledTimes(2));
    expect(api.createMcpConnection).toHaveBeenLastCalledWith(expect.objectContaining({
      displayName: "Beta",
      headers: [{ name: "Authorization", secret: true, value: "Bearer sk-real-token-999" }],
    }));
  });

  it("stops an in-flight batch submit when a new prefill opens and never clobbers the new card", async () => {
    let resolveFirst!: (value: { connectionId: string; connection: McpConnectionStatus }) => void;
    const createMcpConnection = vi.fn(
      (req: { displayName: string; serverUrl?: string }) => {
        if (req.displayName === "Alpha") {
          return new Promise<{ connectionId: string; connection: McpConnectionStatus }>((resolve) => {
            resolveFirst = resolve;
          });
        }
        const created = remote({ id: req.displayName.toLowerCase(), displayName: req.displayName, serverUrl: req.serverUrl });
        return Promise.resolve({ connectionId: created.id, connection: created });
      },
    );
    const api = createApi([remote({ id: "atlassian-work", displayName: "Atlassian Work" })], { createMcpConnection });
    render(<PluginsSettings desktopApi={api} snapshot={createSnapshot()} onMcpGatewayEnabledChange={async () => undefined} />);
    const row = (await screen.findByText("Atlassian Work")).closest<HTMLElement>(".settings-mcp-row")!;

    pasteInto(
      frontDoor(),
      JSON.stringify({
        mcpServers: {
          Alpha: { url: "https://alpha.example.com/mcp" },
          Beta: { url: "https://beta.example.com/mcp" },
        },
      }),
    );
    const card = addCard();
    fireEvent.click(within(card).getByRole("button", { name: "Add 2 servers" }));
    await waitFor(() => expect(createMcpConnection).toHaveBeenCalledTimes(1));

    // User opens "Add another account" on an existing row while the first batch create is still pending.
    fireEvent.click(within(row).getByRole("button", { name: /Atlassian Work/, expanded: false }));
    fireEvent.click(await within(row).findByRole("button", { name: "Add another account" }));
    await waitFor(() => expect(within(addCard()).getByLabelText("Name")).toHaveValue("Atlassian Work 2"));

    // Resolve the first batch call: Beta must NOT be created and the new prefilled card must stay open.
    resolveFirst({
      connectionId: "alpha",
      connection: remote({ id: "alpha", displayName: "Alpha", serverUrl: "https://alpha.example.com/mcp" }),
    });
    await waitFor(() => expect(api.listMcpConnections).toHaveBeenCalledTimes(2));
    expect(createMcpConnection).toHaveBeenCalledTimes(1);
    expect(within(addCard()).getByLabelText("Name")).toHaveValue("Atlassian Work 2");
  });

  it("uses the probe's serverName and redirected URL when submitting after paste before probe completes", async () => {
    let resolveProbe!: (value: ProbeMcpConnectionResponse) => void;
    const probeMcpConnection = vi.fn(
      () => new Promise<ProbeMcpConnectionResponse>((resolve) => {
        resolveProbe = resolve;
      }),
    );
    const api = createApi([remote({ id: "rovo", displayName: "Atlassian Rovo", serverUrl: ATLASSIAN })], {
      probeMcpConnection,
    });
    render(<PluginsSettings desktopApi={api} snapshot={createSnapshot()} onMcpGatewayEnabledChange={async () => undefined} />);
    await screen.findByText("Atlassian Rovo");

    // Pasting fills Name with the pre-redirect hostname ("Short") with nameTouched=false and probes immediately.
    pasteInto(frontDoor(), "https://short.example.com/mcp");
    const card = addCard();
    expect(within(card).getByLabelText("Name")).toHaveValue("Short");
    await waitFor(() => expect(probeMcpConnection).toHaveBeenCalledTimes(1));
    fireEvent.click(within(card).getByRole("button", { name: "Add & sign in" }));

    resolveProbe({
      ok: true,
      serverUrl: ATLASSIAN,
      authMode: "oauth",
      serverName: "Atlassian Rovo",
    });

    await waitFor(() => expect(api.createMcpConnection).toHaveBeenCalledWith({
      displayName: "Atlassian Rovo 2",
      serverUrl: ATLASSIAN,
    }));
  });

  it("ignores a late probe from an earlier URL after editing to a different URL", async () => {
    const pendingProbes: Array<{ serverUrl: string; resolve: (value: ProbeMcpConnectionResponse) => void }> = [];
    const probeMcpConnection = vi.fn(
      ({ serverUrl }: { serverUrl: string }) => new Promise<ProbeMcpConnectionResponse>((resolve) => {
        pendingProbes.push({ serverUrl, resolve });
      }),
    );
    const api = createApi([], { probeMcpConnection });
    render(<PluginsSettings desktopApi={api} snapshot={createSnapshot()} onMcpGatewayEnabledChange={async () => undefined} />);
    await waitFor(() => expect(api.listMcpConnections).toHaveBeenCalled());

    pasteInto(frontDoor(), "https://first.example.com/mcp");
    const card = addCard();
    await waitFor(() => expect(pendingProbes).toHaveLength(1));

    // Paste a second URL while the first probe is still in flight.
    pasteInto(within(card).getByLabelText("Server"), "https://second.example.com/mcp");
    await waitFor(() => expect(pendingProbes).toHaveLength(2));

    // Late failure from first URL must be ignored completely.
    pendingProbes[0]!.resolve({ ok: false, problem: "not_mcp", message: "Old server failed" });
    await Promise.resolve();
    expect(within(card).queryByText("Old server failed")).not.toBeInTheDocument();

    pendingProbes[1]!.resolve({
      ok: true,
      serverUrl: "https://second.example.com/mcp",
      authMode: "oauth",
      serverName: "Second Server",
    });
    expect(await within(card).findByText(/Second Server · signs in with your browser/)).toBeInTheDocument();
  });

  it("clears remote name-clash errors and cancels in-flight probes when switching to Local command", async () => {
    const api = createApi([remote({ id: "rovo", displayName: "Atlassian Rovo", serverUrl: ATLASSIAN })]);
    render(<PluginsSettings desktopApi={api} snapshot={createSnapshot()} onMcpGatewayEnabledChange={async () => undefined} />);
    await screen.findByText("Atlassian Rovo");

    pasteInto(frontDoor(), ATLASSIAN);
    const card = addCard();
    await waitFor(() => expect(within(card).getByText(/signs in with your browser/)).toBeInTheDocument());

    // Type a whitespace-variant duplicate name and submit to trigger the inline clash alert.
    fireEvent.change(within(card).getByLabelText("Name"), { target: { value: "Atlassian   Rovo" } });
    fireEvent.click(within(card).getByRole("button", { name: "Add & sign in" }));
    expect(await within(card).findByText(/already uses this name for this address/)).toBeInTheDocument();

    // Switch to Local command: the remote clash alert must disappear.
    fireEvent.click(within(card).getByRole("radio", { name: /Local command/i }));
    expect(within(card).queryByText(/already uses this name for this address/)).not.toBeInTheDocument();
  });

  it("keeps the command-derived name instead of generic SDK placeholder 'rmcp' when adding /usr/local/bin/1password-mcp", async () => {
    const testStdio = vi.fn().mockResolvedValue({
      ok: true as const,
      command: "/usr/local/bin/1password-mcp",
      serverName: "rmcp",
      serverVersion: "1.8.0",
      toolCount: 8,
      elapsedMs: 120,
    });
    const api = createApi([], { testMcpStdioConnection: testStdio });
    render(<PluginsSettings desktopApi={api} snapshot={createSnapshot()} onMcpGatewayEnabledChange={async () => undefined} />);
    await waitFor(() => expect(api.listMcpConnections).toHaveBeenCalled());

    pasteInto(frontDoor(), "/usr/local/bin/1password-mcp");
    const card = addCard();
    expect(within(card).getByLabelText("Name")).toHaveValue("1Password");

    fireEvent.click(within(card).getByRole("button", { name: "Add server" }));
    await waitFor(() => expect(api.createMcpConnection).toHaveBeenCalledWith({
      displayName: "1Password",
      stdio: {
        command: "/usr/local/bin/1password-mcp",
        args: [],
        env: [],
      },
    }));
  });

  it.each([
    ["available", "Game was added with MCP Events."],
    ["unavailable", "Game was added. The server does not offer MCP Events."],
    ["legacy", "Game was added. MCP Events was not found."],
    [undefined, undefined],
  ] as const)("keeps the %s Events outcome on screen after an untested add closes the form", async (eventDiscovery, message) => {
    const testStdio = vi.fn().mockResolvedValue({
      ok: true as const, command: "/opt/game", serverName: "Game", toolCount: 1, elapsedMs: 40,
      ...(eventDiscovery ? { eventDiscovery } : {}),
    });
    const api = createApi([], { testMcpStdioConnection: testStdio });
    render(<PluginsSettings desktopApi={api} snapshot={createSnapshot()} onMcpGatewayEnabledChange={async () => undefined} />);
    await waitFor(() => expect(api.listMcpConnections).toHaveBeenCalled());
    pasteInto(frontDoor(), "/opt/game --stdio");
    const card = addCard();
    fireEvent.change(within(card).getByLabelText("Name"), { target: { value: "Game" } });
    if (eventDiscovery) fireEvent.click(within(card).getByRole("switch", { name: "MCP Events" }));
    fireEvent.click(within(card).getByRole("button", { name: "Add server" }));
    await waitFor(() => expect(api.createMcpConnection).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(card).not.toBeInTheDocument());
    if (message) expect(await screen.findByText(message, { exact: false })).toHaveTextContent(message);
    else expect(screen.queryByText(/MCP Events/)).not.toBeInTheDocument();
  });

  it("keeps the config key as the name over the server's own name, with Name above Command", async () => {
    const testStdio = vi.fn().mockResolvedValue({
      ok: true as const,
      command: "/usr/local/bin/1password-mcp",
      serverName: "1password-mcp",
      serverVersion: "1.8.0",
      toolCount: 8,
      elapsedMs: 120,
    });
    const api = createApi([], { testMcpStdioConnection: testStdio });
    render(<PluginsSettings desktopApi={api} snapshot={createSnapshot()} onMcpGatewayEnabledChange={async () => undefined} />);
    await waitFor(() => expect(api.listMcpConnections).toHaveBeenCalled());

    pasteInto(frontDoor(), JSON.stringify({ mcpServers: { "1password": { command: "1password-mcp" } } }));
    const card = addCard();
    const nameInput = within(card).getByLabelText("Name");
    expect(nameInput).toHaveValue("1password");
    const commandInput = within(card).getByLabelText(/^Command/);
    expect(nameInput.compareDocumentPosition(commandInput) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    fireEvent.click(within(card).getByRole("button", { name: "Add server" }));
    await waitFor(() => expect(api.createMcpConnection).toHaveBeenCalledWith(
      expect.objectContaining({ displayName: "1password" }),
    ));
    expect(testStdio).toHaveBeenCalled();
  });

  it("replaces a config's name when a different server is pasted, and keeps it while the command is edited", async () => {
    const api = createApi([]);
    render(<PluginsSettings desktopApi={api} snapshot={createSnapshot()} onMcpGatewayEnabledChange={async () => undefined} />);
    await waitFor(() => expect(api.listMcpConnections).toHaveBeenCalled());

    pasteInto(frontDoor(), JSON.stringify({ mcpServers: { "1password": { command: "1password-mcp" } } }));
    let card = addCard();
    expect(within(card).getByLabelText("Name")).toHaveValue("1password");
    fireEvent.change(within(card).getByLabelText(/^Command/), { target: { value: "1password-mcp --verbose" } });
    expect(within(card).getByLabelText("Name")).toHaveValue("1password");

    fireEvent.click(within(card).getByRole("radio", { name: /Server URL/i }));
    card = addCard();
    expect(within(card).getByLabelText("Name")).toHaveValue("");
    const server = within(card).getByLabelText("Server");
    fireEvent.change(server, { target: { value: "" } });
    pasteInto(server, JSON.stringify({ mcpServers: { linear: { url: "https://mcp.linear.app/mcp" } } }));
    expect(within(addCard()).getByLabelText("Name")).toHaveValue("linear");
  });

  it("clears a stale untouched URL or command name when switching to Local command or editing the command line", async () => {
    const testStdio = vi.fn().mockResolvedValue({
      ok: true as const,
      command: "/usr/local/bin/1password-mcp",
      serverName: "rmcp",
      serverVersion: "1.8.0",
      toolCount: 8,
      elapsedMs: 120,
    });
    const api = createApi([], { testMcpStdioConnection: testStdio });
    render(<PluginsSettings desktopApi={api} snapshot={createSnapshot()} onMcpGatewayEnabledChange={async () => undefined} />);
    await waitFor(() => expect(api.listMcpConnections).toHaveBeenCalled());

    // Start from a pasted remote URL (populates untouched name "Atlassian").
    pasteInto(frontDoor(), ATLASSIAN);
    const card = addCard();
    expect(within(card).getByLabelText("Name")).toHaveValue("Atlassian");

    // Switch to Local command: untouched URL name must be cleared, not carried over.
    fireEvent.click(within(card).getByRole("radio", { name: /Local command/i }));
    expect(within(card).getByLabelText("Name")).toHaveValue("");

    const commandInput = within(card).getByLabelText(/^Command line/i);
    fireEvent.change(commandInput, { target: { value: "/usr/local/bin/1password-mcp" } });
    fireEvent.click(within(card).getByRole("button", { name: "Add server" }));
    await waitFor(() => expect(api.createMcpConnection).toHaveBeenCalledWith({
      displayName: "1Password",
      stdio: {
        command: "/usr/local/bin/1password-mcp",
        args: [],
        env: [],
      },
    }));

    // Editing the command line after pasting one local command also clears the untouched name.
    pasteInto(frontDoor(), "/usr/local/bin/1password-mcp");
    const card2 = addCard();
    expect(within(card2).getByLabelText("Name")).toHaveValue("1Password");
    fireEvent.change(within(card2).getByLabelText(/^Command line/i), {
      target: { value: "/Applications/PwrDisk.app/Contents/MacOS/pwrdisk mcp" },
    });
    expect(within(card2).getByLabelText("Name")).toHaveValue("");
  });

  it("requests owning-app icons via resolveMcpConnectionIcons for local stdio connections as well as remote ones", async () => {
    const stdioConn: McpConnectionStatus = {
      id: "pwrdisk",
      displayName: "PwrDisk",
      serverUrl: "",
      authMode: "none",
      kind: "stdio",
      stdio: { command: "/Applications/PwrDisk.app/Contents/MacOS/pwrdisk", args: ["mcp"], env: [] },
      enabled: true,
      configured: true,
      state: "ready",
      createdAt: 1,
      updatedAt: 1,
    };
    const fakeIcon = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
    const resolveMcpConnectionIcons = vi.fn(async () => ({ icons: { pwrdisk: fakeIcon } }));
    const api = createApi([stdioConn], { resolveMcpConnectionIcons });

    render(<PluginsSettings desktopApi={api} snapshot={createSnapshot()} onMcpGatewayEnabledChange={async () => undefined} />);
    await waitFor(() => expect(resolveMcpConnectionIcons).toHaveBeenCalledWith({ connectionIds: ["pwrdisk"] }));
    const row = (await screen.findByText("PwrDisk")).closest<HTMLElement>(".settings-mcp-row")!;
    await waitFor(() => {
      const img = row.querySelector<HTMLImageElement>(".settings-mcp-icon img");
      expect(img?.getAttribute("src")).toBe(fakeIcon);
    });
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

  it("keeps whole Unicode characters when making room for an account suffix", () => {
    const prefix = "a".repeat(77);
    const displayName = prefix + "🚀";
    expect(suggestDistinctConnectionName(displayName, [remote({ displayName })])).toBe(prefix + " 2");
  });

  it("suggests the next free name at an address", () => {
    const at = (displayName: string) => remote({ displayName });
    expect(suggestDistinctConnectionName("Atlassian Rovo", [])).toBe("Atlassian Rovo");
    expect(suggestDistinctConnectionName("Atlassian Rovo", [at("atlassian rovo")])).toBe("Atlassian Rovo 2");
    expect(suggestDistinctConnectionName("Atlassian Rovo", [at("Atlassian Rovo"), at("Atlassian Rovo 2")]))
      .toBe("Atlassian Rovo 3");
  });
});
