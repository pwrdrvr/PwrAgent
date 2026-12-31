import "@testing-library/jest-dom/vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "../../../test/phase-probes";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AgentMcpImportCandidate,
  AuthorizeMcpConnectionResponse,
  BoatSignInProgress,
  ListMcpConnectionToolsResponse,
  McpConnectionAccess,
  McpConnectionAccessWorkspace,
  McpConnectionStatus,
} from "@pwragent/shared/contracts/mcp-connections";
import type { CodexMcpServerSummary } from "@pwragent/shared/contracts/agent";
import type { DesktopSettingsSnapshot } from "@pwragent/shared/contracts/settings";
import type { DesktopApi } from "../../../lib/desktop-api";
import { PluginsSettings as PluginsSettingsComponent } from "../PluginsSettings";
import { McpServerIconBadge } from "../McpServerIconBadge";
import { hasFlaggedRemoteHeaders, inspectRemoteHeaderRow } from "../RemoteConnectionFields";
import {
  resetCachedGithubEnterpriseHosts,
  writeCachedGithubEnterpriseHosts,
} from "../github-enterprise-discovery-cache";
import { pressEscape, tabEscapes } from "../../../test/tab-walk";
import { chooseSelectOption, selectOptionLabels } from "../../../test/select";

beforeEach(() => {
  vi.stubGlobal("__pwragentHomeDir", "/Users/operator");
  resetCachedGithubEnterpriseHosts();
});

afterEach(() => {
  cleanup();
  resetCachedGithubEnterpriseHosts();
  vi.unstubAllGlobals();
});

const CODEX_HOME = "/Users/operator/.codex/profiles/work";
const DEFAULT_CODEX_HOME = "/Users/operator/.codex";
const onMcpGatewayEnabledChange = vi.fn(async () => undefined);

function PluginsSettings(props: {
  desktopApi?: DesktopApi;
  revealConnectionId?: string;
  snapshot: DesktopSettingsSnapshot;
}) {
  return (
    <PluginsSettingsComponent
      {...props}
      onMcpGatewayEnabledChange={onMcpGatewayEnabledChange}
    />
  );
}

/**
 * The pane reads three things off the snapshot. Building the whole
 * `DesktopSettingsSnapshot` here would be ~200 lines of unrelated defaults, so
 * this narrows to what it actually consumes; the cast is what keeps that
 * honest rather than a partial type that would hide a new read.
 */
function createSnapshot(options: {
  codexHome?: string;
  managedCodexVersion?: string;
  profileName?: string;
} = {}): DesktopSettingsSnapshot {
  const profileName = options.profileName ?? "work";
  const codexHome = options.codexHome ?? CODEX_HOME;
  return {
    general: {
      // The setting's shape, not a bare boolean: the pane reads `.value`, so
      // `true` here ran every test in this file with the gateway off.
      mcpGatewayEnabled: { value: true, source: "default" },
    },
    runtime: {
      messaging: { disabled: false },
      tokenMiser: {
        managedCodex: {
          state: "ready",
          version: options.managedCodexVersion ?? "pwragent-v0.149.0",
        },
      },
    },
    models: {
      codex: {
        profiles: {
          profileRoot: `${DEFAULT_CODEX_HOME}/profiles`,
          effectiveCodexHome: codexHome,
          profiles: [
            {
              name: "",
              displayName: "System default",
              codexHome: DEFAULT_CODEX_HOME,
              source: "default",
              exists: true,
              selected: profileName === "",
              hasAuthFile: true,
              hasConfigFile: true,
            },
            {
              name: "work",
              displayName: "work",
              codexHome: CODEX_HOME,
              source: "directory",
              exists: true,
              selected: profileName === "work",
              hasAuthFile: true,
              hasConfigFile: true,
            },
          ],
        },
      },
    },
  } as unknown as DesktopSettingsSnapshot;
}

function server(
  overrides: Partial<CodexMcpServerSummary> & { name: string },
): CodexMcpServerSummary {
  return {
    authStatus: "unsupported",
    tools: [],
    ...overrides,
  };
}

function createDesktopApi(
  servers: CodexMcpServerSummary[],
  codexHome = CODEX_HOME,
): DesktopApi {
  return {
    listCodexMcpServers: vi.fn().mockResolvedValue({
      codexHome,
      detail: "toolsAndAuthOnly",
      servers,
    }),
    reloadCodexMcpServers: vi.fn().mockResolvedValue({ codexHome, queued: true }),
    removeCodexMcpServer: vi.fn(),
    startCodexMcpServerLogin: vi.fn(),
    onAgentEvent: vi.fn().mockReturnValue(() => {}),
  } as unknown as DesktopApi;
}

/**
 * A working row keeps its sign-in, Disconnect, Edit and Remove in its drawer.
 * Opens every closed row once the list has rendered.
 */
async function openRowDrawers(): Promise<void> {
  await waitFor(() => {
    expect(document.querySelector(".settings-mcp-row__toggle")).not.toBeNull();
  });
  for (const toggle of document.querySelectorAll<HTMLButtonElement>(
    ".settings-mcp-row__toggle[aria-expanded='false']",
  )) {
    fireEvent.click(toggle);
  }
}

/** The PwrGit row in Settings → Plugins & MCPs. It has no URL to find it by. */

/** Open the Add server card from its front door at the top of the Installed list. */
async function openCustomServerForm(): Promise<void> {
  const composer = await screen.findByRole("textbox", { name: "Add an MCP server: URL, command, or config" });
  fireEvent.click(within(composer.parentElement!).getByRole("button", { name: "Add server" }));
  await screen.findByRole("form", { name: "Add MCP server" });
}

async function findPwrGitRow(): Promise<HTMLElement> {
  return await waitFor(() => {
    const found = screen.getAllByText("PwrGit")
      .map((element) => element.closest("article.settings-mcp-row"))
      .find((element): element is HTMLElement => element instanceof HTMLElement);
    expect(found).toBeDefined();
    return found!;
  });
}

function pwrGitRecord(configured: boolean) {
  return {
    id: "pwrgit", displayName: "PwrGit", serverUrl: "stdio:pwrgit",
    kind: "pwrgit", authMode: "none", enabled: true, configured,
    state: "ready", createdAt: 0, updatedAt: 0,
  } as const;
}

describe("PluginsSettings", () => {
  // PwrGit has nothing to sign in to: the next step is always the app itself
  // (get it, update it to a release with the relay, open it), and a running
  // PwrGit with its relay needs no action at all.
  it.each([
    ["not_installed", false, "Get PwrGit"],
    ["installed", false, "Update PwrGit"],
    ["installed", true, "Open PwrGit"],
    ["running", false, "Update PwrGit"],
    ["running", true, undefined],
  ] as const)("offers managed PwrGit actions for %s (configured=%s)", async (availability, configured, action) => {
    const api = createDesktopApi([]);
    const status = { connectionId: "pwrgit", displayName: "PwrGit", availability, configured } as const;
    api.readPwrGitConnectionStatus = vi.fn().mockResolvedValue(status);
    api.connectPwrGit = vi.fn().mockResolvedValue({ outcome: "connected", status: { ...status, configured: true } });
    api.openPwrGit = vi.fn().mockResolvedValue({ opened: true });
    api.openPwrGitDownload = vi.fn().mockResolvedValue({ opened: true });
    api.setMcpConnectionEnabled = vi.fn();
    api.listMcpConnections = vi.fn().mockResolvedValue({ connections: [pwrGitRecord(configured)] });
    render(<PluginsSettings desktopApi={api} snapshot={createSnapshot()} />);
    const row = within(await findPwrGitRow());
    await waitFor(() => expect(api.readPwrGitConnectionStatus).toHaveBeenCalled());
    for (const stale of ["Connect", "Authorize", "Reauthorize"]) {
      expect(row.queryByRole("button", { name: stale })).not.toBeInTheDocument();
    }
    expect(row.queryByRole("button", { name: "Remove" })).not.toBeInTheDocument();
    // The availability switch is withheld until PwrAgent actually holds
    // credentials. `enabled` defaults to true, so rendering it unconditionally
    // put an `On` switch beside a `Not connected` state — both true, and
    // together a promise nothing could keep.
    const availabilitySwitch = row.queryByRole("switch", {
      name: "Enable PwrGit",
    });
    if (configured) {
      expect(availabilitySwitch).toBeChecked();
    } else {
      expect(availabilitySwitch).not.toBeInTheDocument();
    }
    if (!action) {
      expect(row.queryByRole("button", { name: /PwrGit$/ })).not.toBeInTheDocument();
      return;
    }
    fireEvent.click(await row.findByRole("button", { name: action }));
    const invoked = action === "Open PwrGit" ? api.openPwrGit : api.openPwrGitDownload;
    await waitFor(() => expect(invoked).toHaveBeenCalled());
    expect(api.connectPwrGit).not.toHaveBeenCalled();
  });

  // PwrGit signs in to nothing: it approves each session itself. `configured`
  // means this machine's PwrGit ships the relay. Only states the Codex list
  // has no word for -- missing, not running, too old -- keep a headline chip.
  // Before its relay is found PwrGit is a suggestion: one line with its next
  // step, below the installed connections, with no switches to set yet.
  it.each([
    ["not_installed", "Get PwrGit"],
    ["installed", "Update PwrGit"],
    ["running", "Update PwrGit"],
  ] as const)("lists PwrGit as a suggestion while %s without its relay", async (availability, action) => {
    const api = createDesktopApi([]);
    api.readPwrGitConnectionStatus = vi.fn().mockResolvedValue({
      connectionId: "pwrgit", displayName: "PwrGit", availability, configured: false,
    });
    api.listMcpConnections = vi.fn().mockResolvedValue({ connections: [pwrGitRecord(false)] });
    render(<PluginsSettings desktopApi={api} snapshot={createSnapshot()} />);
    const article = await findPwrGitRow();
    const row = within(article);
    expect(await row.findByRole("button", { name: action })).toBeInTheDocument();
    expect(article.querySelectorAll(".settings-pathrow__chip")).toHaveLength(0);
    expect(row.queryByRole("switch")).not.toBeInTheDocument();
    expect(
      screen.getByRole("heading", { name: "Suggested" }).compareDocumentPosition(article)
        & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(screen.getByRole("group", { name: "Give your agents tools" })).toBeInTheDocument();
  });

  it.each([
    ["installed", true, true, ["Not running", "Approves in PwrGit"]],
    ["running", true, true, ["Approves in PwrGit"]],
  ] as const)(
    "resolves one state line for %s (configured=%s, gateway=%s)",
    async (availability, configured, gatewayEnabled, chips) => {
      const api = createDesktopApi([]);
      const status = { connectionId: "pwrgit", displayName: "PwrGit", availability, configured } as const;
      api.readPwrGitConnectionStatus = vi.fn().mockResolvedValue(status);
      api.setMcpConnectionEnabled = vi.fn();
      api.listMcpConnections = vi.fn().mockResolvedValue({ connections: [pwrGitRecord(configured)] });
      const snapshot = createSnapshot();
      render(
        <PluginsSettings
          desktopApi={api}
          snapshot={{
            ...snapshot,
            general: {
              ...snapshot.general,
              mcpGatewayEnabled: { value: gatewayEnabled, source: "default" },
            },
          }}
        />,
      );
      const article = await findPwrGitRow();
      const row = within(article);
      expect(await row.findByText(chips[0])).toBeInTheDocument();
      expect(row.queryByText("stdio:pwrgit")).not.toBeInTheDocument();
      expect(
        Array.from(
          article.querySelectorAll(".settings-mcp-row__chips > .settings-pathrow__chip"),
        ).map((chip) => chip.textContent),
      ).toEqual(chips);
      // Exactly one claim: the chip pair that used to contradict itself is
      // gone.
      expect(row.queryByText("Not connected")).not.toBeInTheDocument();
    },
  );

  it("says the gateway is the reason, in the row that is affected by it", async () => {
    const api = createDesktopApi([]);
    api.readPwrGitConnectionStatus = vi.fn().mockResolvedValue({
      connectionId: "pwrgit", displayName: "PwrGit", availability: "running", configured: true,
    });
    api.setMcpConnectionEnabled = vi.fn();
    api.listMcpConnections = vi.fn().mockResolvedValue({ connections: [pwrGitRecord(true)] });
    const snapshot = createSnapshot();
    render(
      <PluginsSettings
        desktopApi={api}
        snapshot={{
          ...snapshot,
          general: {
            ...snapshot.general,
            mcpGatewayEnabled: { value: false, source: "default" },
          },
        }}
      />,
    );
    const row = within(await findPwrGitRow());
    // The switch went dim with the reason stated 400px away, at the section
    // top. A row-level consequence needs a row-level reason.
    expect(await row.findByText("Gateway off")).toBeInTheDocument();
    expect(row.queryByText("Ready")).not.toBeInTheDocument();
  });

  it("shows each server's tools instead of only counting them", async () => {
    const tools = Array.from({ length: 28 }, (_, index) => `tool_${index + 1}`);
    render(
      <PluginsSettings
        desktopApi={createDesktopApi([
          server({ name: "datadog", authStatus: "oAuth", tools }),
        ])}
        snapshot={createSnapshot()}
      />,
    );

    const toggle = await screen.findByRole("button", { name: /^datadog/ });
    // Collapsed, the row still only claims a count — the defect was that this
    // was the *only* thing the pane ever said about 206 tools.
    expect(screen.queryByText(/tool_1,/)).not.toBeInTheDocument();

    fireEvent.click(toggle);

    expect(screen.getByText(/tool_1, tool_2/)).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Show 16 more Tools" }),
    ).toBeInTheDocument();
  });

  it("tells a server that publishes nothing apart from one that never started", async () => {
    render(
      <PluginsSettings
        desktopApi={createDesktopApi([
          server({ name: "awsdocs", startupStatus: "ready" }),
          server({ name: "atlassian", authStatus: "notLoggedIn" }),
          server({
            name: "broken",
            startupStatus: "failed",
            startupError: "spawn ENOENT",
          }),
        ])}
        snapshot={createSnapshot()}
      />,
    );

    expect(
      await screen.findByText("ready — no tools published"),
    ).toBeInTheDocument();
    expect(screen.getByText("no tools — sign-in required")).toBeInTheDocument();
    expect(screen.getByText("no tools — failed to start")).toBeInTheDocument();
    expect(screen.getByText("spawn ENOENT")).toBeInTheDocument();
  });

  it("names the sign-in state rather than the mechanism", async () => {
    render(
      <PluginsSettings
        desktopApi={createDesktopApi([
          server({ name: "datadog", authStatus: "oAuth", tools: ["a"] }),
          server({ name: "codex_apps", authStatus: "bearerToken", tools: ["b"] }),
          server({ name: "awsdocs", startupStatus: "ready" }),
        ])}
        snapshot={createSnapshot()}
      />,
    );

    expect(await screen.findByText("Signed in")).toBeInTheDocument();
    expect(screen.getByText("Signed in · token")).toBeInTheDocument();
    expect(screen.getByText("No sign-in needed")).toBeInTheDocument();
    expect(screen.queryByText("OAuth")).not.toBeInTheDocument();
    expect(screen.queryByText("No login")).not.toBeInTheDocument();
  });

  it("counts health, not configuration", async () => {
    render(
      <PluginsSettings
        desktopApi={createDesktopApi([
          server({ name: "a", authStatus: "oAuth", tools: ["t1", "t2"] }),
          server({ name: "b", authStatus: "notLoggedIn" }),
          server({
            name: "c",
            startupStatus: "failed",
            startupError: "boom",
          }),
        ])}
        snapshot={createSnapshot()}
      />,
    );

    expect(await screen.findByText("3 servers · 2 tools")).toBeInTheDocument();
    expect(screen.getByText("1 ready")).toBeInTheDocument();
    expect(screen.getByText("1 need sign-in")).toBeInTheDocument();
    expect(screen.getByText("1 failed")).toBeInTheDocument();
    expect(screen.queryByText("3 configured")).not.toBeInTheDocument();
  });

  it("offers Sign in only where the operator has something to do", async () => {
    render(
      <PluginsSettings
        desktopApi={createDesktopApi([
          server({ name: "signed-in", authStatus: "oAuth", tools: ["t"] }),
          server({ name: "needs-login", authStatus: "notLoggedIn" }),
        ])}
        snapshot={createSnapshot()}
      />,
    );

    await screen.findByRole("button", { name: /^needs-login/ });
    expect(screen.getAllByRole("button", { name: "Sign in" })).toHaveLength(1);
  });

  it("keeps Remove out of the collapsed row", async () => {
    render(
      <PluginsSettings
        desktopApi={createDesktopApi([
          server({ name: "datadog", authStatus: "oAuth", tools: ["t"] }),
        ])}
        snapshot={createSnapshot()}
      />,
    );

    await screen.findByRole("button", { name: /^datadog/ });
    // It used to render on all twelve rows at full prominence — the most
    // destructive verb on the pane was also its most available one.
    expect(screen.queryByRole("button", { name: /^Remove/ })).not.toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "More actions for datadog" }),
    ).toBeInTheDocument();
    const trigger = screen.getByRole("button", { name: "More actions for datadog" });
    fireEvent.click(trigger);
    expect(screen.getByRole("menu")).toHaveClass("settings-mcp-context-menu");
    expect(trigger).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("menuitem", { name: "Remove datadog" })).toBeInTheDocument();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(trigger);
    fireEvent.click(document.body);
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });

  it("does not dismiss an open menu for clicks on its invoker", async () => {
    render(
      <PluginsSettings
        desktopApi={createDesktopApi([
          server({ name: "pwrsnap" }),
          server({ name: "context7" }),
        ])}
        snapshot={createSnapshot()}
      />,
    );

    const trigger = await screen.findByRole("button", { name: "More actions for pwrsnap" });
    fireEvent.click(trigger);
    // Exercise an invoker click with the window dismiss listener installed.
    // Browsers can install it during the opening click, before it reaches
    // window; fireEvent's act batching postpones that until after dispatch.
    fireEvent.click(within(trigger).getByText("···"));
    expect(screen.getByRole("menuitem", { name: "Remove pwrsnap" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "More actions for context7" }));
    expect(screen.queryByRole("menuitem", { name: "Remove pwrsnap" })).not.toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "Remove context7" })).toBeInTheDocument();
  });

  it("filters by server name and by tool name", async () => {
    render(
      <PluginsSettings
        desktopApi={createDesktopApi([
          server({ name: "datadog", authStatus: "oAuth", tools: ["aggregate_spans"] }),
          server({ name: "context7", tools: ["resolve-library-id"] }),
        ])}
        snapshot={createSnapshot()}
      />,
    );

    const filter = await screen.findByLabelText("Filter MCP servers and tools");

    fireEvent.change(filter, { target: { value: "context" } });
    expect(screen.queryByRole("button", { name: /^datadog/ })).not.toBeInTheDocument();

    fireEvent.change(filter, { target: { value: "aggregate_spans" } });
    expect(screen.getByRole("button", { name: /^datadog/ })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^context7/ })).not.toBeInTheDocument();
  });

  it("names the Codex profile and build the list came from", async () => {
    render(
      <PluginsSettings
        desktopApi={createDesktopApi([server({ name: "a", tools: ["t"] })])}
        snapshot={createSnapshot()}
      />,
    );

    expect(await screen.findByText("~/.codex/profiles/work")).toBeInTheDocument();
    expect(screen.getByText("PwrAgent managed")).toBeInTheDocument();
    expect(screen.getByText("pwragent-v0.149.0")).toBeInTheDocument();
    expect(
      screen.getByText(/have its own separate sign-ins|separate\s+sign-ins/),
    ).toBeInTheDocument();
  });

  it.each([
    "/Volumes/work/.codex",
    "/srv/shared/.codex/profiles/ci",
    "/Users/operator/projects/app/.codex",
  ])("shows a custom Codex home in full: %s", async (codexHome) => {
    render(
      <PluginsSettings
        desktopApi={createDesktopApi([], codexHome)}
        snapshot={createSnapshot({ codexHome })}
      />,
    );

    expect(await screen.findByText(codexHome, { selector: "code" })).toBeInTheDocument();
  });

  it("keeps the Codex home in full when preload has no home directory", async () => {
    vi.stubGlobal("__pwragentHomeDir", undefined);
    render(
      <PluginsSettings
        desktopApi={createDesktopApi([])}
        snapshot={createSnapshot()}
      />,
    );

    expect(await screen.findByText(CODEX_HOME, { selector: "code" })).toBeInTheDocument();
  });

  it("does not warn about a split that does not exist on System default", async () => {
    render(
      <PluginsSettings
        desktopApi={createDesktopApi(
          [server({ name: "a", tools: ["t"] })],
          DEFAULT_CODEX_HOME,
        )}
        snapshot={createSnapshot({
          codexHome: DEFAULT_CODEX_HOME,
          profileName: "",
        })}
      />,
    );

    // System default *is* `~/.codex`, so PwrAgent and a bare `codex` share one
    // store. Warning about separate sign-ins there would be false.
    expect(await screen.findByText("System default")).toBeInTheDocument();
    expect(screen.queryByText(/separate\s+sign-ins/)).not.toBeInTheDocument();
  });

  it("keeps row health current from startup notifications after mount", async () => {
    let emit: ((event: { notification: { method: string; params: Record<string, unknown> } }) => void) | undefined;
    const desktopApi = {
      ...createDesktopApi([server({ name: "flaky" })]),
      onAgentEvent: vi.fn((listener: typeof emit) => {
        emit = listener;
        return () => {};
      }),
    } as unknown as DesktopApi;

    render(<PluginsSettings desktopApi={desktopApi} snapshot={createSnapshot()} />);

    expect(
      await screen.findByText("no tools reported — not started yet"),
    ).toBeInTheDocument();

    // The pane used to consume these only while a sign-in was in flight, so a
    // server that died on launch stayed indistinguishable from a quiet one.
    act(() => {
      emit?.({
        notification: {
          method: "mcpServer/startupStatus/updated",
          params: { name: "flaky", status: "failed", error: "connect ECONNREFUSED" },
        },
      });
    });

    await waitFor(() => {
      expect(screen.getByText("no tools — failed to start")).toBeInTheDocument();
    });
    expect(screen.getByText("connect ECONNREFUSED")).toBeInTheDocument();
    const counts = screen.getByText("1 failed");
    expect(within(counts).queryByText("0")).not.toBeInTheDocument();
  });

  it("finishes a sign-in whose server reports starting before it reports ready", async () => {
    let emit: ((event: { notification: { method: string; params: Record<string, unknown> } }) => void) | undefined;
    const desktopApi = {
      ...createDesktopApi([
        server({ name: "datadog", authStatus: "notLoggedIn" }),
      ]),
      startCodexMcpServerLogin: vi.fn().mockResolvedValue({ ok: true }),
      onAgentEvent: vi.fn((listener: typeof emit) => {
        emit = listener;
        return () => {};
      }),
    } as unknown as DesktopApi;

    render(<PluginsSettings desktopApi={desktopApi} snapshot={createSnapshot()} />);

    const signIn = await screen.findByRole("button", { name: "Sign in" });
    await act(async () => {
      fireEvent.click(signIn);
    });
    await waitFor(() => {
      expect(desktopApi.startCodexMcpServerLogin).toHaveBeenCalled();
    });

    act(() => {
      emit?.({
        notification: {
          method: "mcpServer/oauthLogin/completed",
          params: { serverName: "datadog", success: true },
        },
      });

      // A reload reports `starting` before it reports `ready`. Treating that as
      // a terminal answer disarmed the waiter without resolving it, so the
      // promise the pane awaits never settled and every control on the row
      // stayed disabled for the life of the window.
      emit?.({
        notification: {
          method: "mcpServer/startupStatus/updated",
          params: { name: "datadog", status: "starting" },
        },
      });
      emit?.({
        notification: {
          method: "mcpServer/startupStatus/updated",
          params: { name: "datadog", status: "ready" },
        },
      });
    });

    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: "More actions for datadog" }),
      ).toBeEnabled();
    });
  });

  /**
   * A Codex sign-in held the pane's one latch, like the managed card's did:
   * every row went dim for as long as the browser took, and its Cancel was a
   * banner at the top of the card.
   */
  it("waits on the Codex row that is signing in and leaves the others live", async () => {
    type Emit = (event: {
      notification: { method: string; params: Record<string, unknown> };
    }) => void;
    let emit: Emit | undefined;
    const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);
    const startLogin = vi.fn(async (request: { name: string }) => ({
      codexHome: CODEX_HOME,
      name: request.name,
      authorizationUrl: `https://example.test/${request.name}-login`,
    }));
    const desktopApi = {
      ...createDesktopApi([
        server({ name: "atlassian", authStatus: "notLoggedIn" }),
        server({ name: "datadog", authStatus: "notLoggedIn" }),
      ]),
      startCodexMcpServerLogin: startLogin,
      // Without it the managed card raises an alert of its own.
      listMcpConnections: vi.fn().mockResolvedValue({ connections: [] }),
      onAgentEvent: vi.fn((listener: Emit) => {
        emit = listener;
        return () => {};
      }),
    } as unknown as DesktopApi;
    render(<PluginsSettings desktopApi={desktopApi} snapshot={createSnapshot()} />);

    const datadog = within(
      (await screen.findByText("datadog")).closest("article")!,
    );
    const atlassian = within(screen.getByText("atlassian").closest("article")!);
    // Focused first, the way a keyboard press leaves it: the button it lands
    // on is about to be replaced by the wait.
    const signIn = datadog.getByRole("button", { name: "Sign in" });
    signIn.focus();
    fireEvent.click(signIn);

    const cancel = await datadog.findByRole("button", {
      name: "Cancel sign-in to datadog",
    });
    expect(datadog.getByRole("status")).toHaveTextContent("Waiting for sign-in…");
    expect(
      datadog.getByText("Finish signing in to datadog in your browser."),
    ).toBeInTheDocument();
    expect(cancel).toHaveFocus();
    await waitFor(() => {
      expect(openSpy).toHaveBeenCalledWith(
        "https://example.test/datadog-login",
        "_blank",
        "noopener,noreferrer",
      );
    });
    // Nothing else is held, and nothing is said anywhere but the row.
    expect(atlassian.getByRole("button", { name: "Sign in" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Reload config" })).toBeEnabled();
    expect(screen.queryByText(/sign-in to complete/)).not.toBeInTheDocument();

    fireEvent.click(atlassian.getByRole("button", { name: "Sign in" }));
    expect(
      await atlassian.findByRole("button", { name: "Cancel sign-in to atlassian" }),
    ).toBeInTheDocument();
    expect(startLogin).toHaveBeenCalledTimes(2);

    // A failure is written under the row it belongs to.
    act(() => {
      emit?.({
        notification: {
          method: "mcpServer/oauthLogin/completed",
          params: { name: "atlassian", success: false, error: "access_denied" },
        },
      });
    });
    expect(await atlassian.findByRole("alert")).toHaveTextContent(
      "Sign-in failed: access_denied",
    );
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    expect(datadog.getByRole("button", { name: "Cancel sign-in to datadog" }))
      .toBeInTheDocument();

    fireEvent.click(datadog.getByRole("button", { name: "Cancel sign-in to datadog" }));
    expect(await datadog.findByRole("button", { name: "Sign in" })).toBeEnabled();
    expect(datadog.queryByRole("status")).not.toBeInTheDocument();
    openSpy.mockRestore();
  });

  /**
   * Codex has no request to call a login off, and reports each one by server
   * name alone. A login the operator walked away from keeps running until
   * Codex times it out, and that timeout used to land on the retry: it ended
   * a live sign-in and blamed it for a failure it never had.
   */
  it.each([false, true])("does not blame a retry for the Codex sign-in the operator called off (attempt IDs=%s)", async (correlated) => {
    let nextId = 0;
    type Emit = (event: {
      notification: { method: string; params: Record<string, unknown> };
    }) => void;
    let emit: Emit | undefined;
    const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);
    const reload = vi.fn().mockResolvedValue({ codexHome: CODEX_HOME, queued: true });
    const desktopApi = {
      ...createDesktopApi([server({ name: "datadog", authStatus: "notLoggedIn" })]),
      reloadCodexMcpServers: reload,
      startCodexMcpServerLogin: vi.fn(async () => ({
        ...(correlated ? { loginId: String(++nextId) } : {}),
        codexHome: CODEX_HOME,
        name: "datadog",
        authorizationUrl: "https://example.test/datadog-login",
      })),
      onAgentEvent: vi.fn((listener: Emit) => {
        emit = listener;
        return () => {};
      }),
    } as unknown as DesktopApi;
    render(<PluginsSettings desktopApi={desktopApi} snapshot={createSnapshot()} />);

    const row = within((await screen.findByText("datadog")).closest("article")!);
    fireEvent.click(row.getByRole("button", { name: "Sign in" }));
    fireEvent.click(
      await row.findByRole("button", { name: "Cancel sign-in to datadog" }),
    );
    fireEvent.click(await row.findByRole("button", { name: "Sign in" }));
    await row.findByRole("button", { name: "Cancel sign-in to datadog" });
    await waitFor(() => {
      expect(desktopApi.startCodexMcpServerLogin).toHaveBeenCalledTimes(2);
    });

    act(() => {
      emit?.({ notification: { method: "mcpServer/oauthLogin/completed", params: {
        name: "datadog", threadId: "other-thread", loginId: "thread-login", success: true,
      } } });
    });
    expect(reload).not.toHaveBeenCalled();
    // The called-off login times out first; the retry keeps waiting.
    act(() => {
      emit?.({
        notification: {
          method: "mcpServer/oauthLogin/completed",
          params: { name: "datadog", success: correlated, ...(correlated ? { loginId: "1" } : {}), error: "timed out" },
        },
      });
    });
    expect(row.queryByRole("alert")).not.toBeInTheDocument();
    expect(row.getByRole("button", { name: "Cancel sign-in to datadog" }))
      .toBeInTheDocument();

    // And the retry's own success still finishes it.
    act(() => {
      emit?.({
        notification: {
          method: "mcpServer/oauthLogin/completed",
          params: { name: "datadog", success: true, ...(correlated ? { loginId: "2" } : {}) },
        },
      });
    });
    expect(await row.findByRole("status")).toHaveTextContent("Starting…");
    act(() => {
      emit?.({
        notification: {
          method: "mcpServer/startupStatus/updated",
          params: { name: "datadog", status: "ready" },
        },
      });
    });
    expect(await row.findByRole("button", { name: "Sign in" })).toBeEnabled();
    expect(row.queryByRole("status")).not.toBeInTheDocument();
    expect(row.queryByRole("alert")).not.toBeInTheDocument();
    expect(reload).toHaveBeenCalledWith({ codexHome: CODEX_HOME });
    openSpy.mockRestore();
  });
  /**
   * An OAuth round trip leaves for the browser, and the pane cannot see what
   * happens there. The wait used to hold the card's one latch: every button on
   * every row went dim, the add form with them, and the only way out was a
   * Stop waiting at the top of the card -- a screen away from the row it
   * stopped on a long list. The wait now belongs to its row.
   */
  it("waits on the row that is signing in, with its way out beside it", async () => {
    const api = createDesktopApi([]);
    const cancel = vi.fn().mockResolvedValue({ connectionId: "rovo" });
    const rovo: McpConnectionStatus = {
      id: "rovo", displayName: "Atlassian Rovo",
      serverUrl: "https://mcp.atlassian.com/v2/mcp",
      kind: "remote", authMode: "oauth", enabled: true, configured: false,
      state: "disconnected", createdAt: 0, updatedAt: 0,
    };
    const datadog: McpConnectionStatus = {
      id: "datadog", displayName: "Datadog",
      serverUrl: "https://mcp.datadoghq.com/v1/mcp",
      kind: "remote", authMode: "oauth", enabled: true, configured: true,
      state: "ready", createdAt: 0, updatedAt: 0,
    };
    // Each attempt is held open so the test can settle it *after* its row
    // has moved on, which is what an abandoned browser round trip does.
    const attempts: Array<{
      connectionId: string;
      reject: (cause: Error) => void;
    }> = [];
    const authorize = vi.fn(
      (request: { connectionId: string }) =>
        new Promise<AuthorizeMcpConnectionResponse>((_resolve, reject) => {
          attempts.push({ connectionId: request.connectionId, reject });
        }),
    );
    api.authorizeMcpConnection = authorize;
    api.cancelMcpConnectionAuthorization = cancel;
    api.listMcpConnections = vi.fn().mockResolvedValue({
      connections: [rovo, datadog],
    });
    render(<PluginsSettings desktopApi={api} snapshot={createSnapshot()} />);

    const rovoRow = within(
      (await screen.findByText(rovo.serverUrl)).closest("article")!,
    );
    const datadogRow = within(
      screen.getByText(datadog.serverUrl).closest("article")!,
    );
    fireEvent.click(rovoRow.getByRole("button", { name: "Authorize" }));

    // The wait and its Cancel stand where Authorize was.
    expect(await rovoRow.findByRole("status")).toHaveTextContent(
      "Waiting for sign-in…",
    );
    expect(
      rovoRow.getByRole("button", { name: "Cancel sign-in to Atlassian Rovo" }),
    ).toBeEnabled();
    expect(
      rovoRow.getByText("Finish signing in to Atlassian Rovo in your browser."),
    ).toBeInTheDocument();
    expect(rovoRow.queryByRole("button", { name: "Authorize" }))
      .not.toBeInTheDocument();
    expect(rovoRow.queryByRole("button", { name: "Edit" }))
      .not.toBeInTheDocument();
    expect(rovoRow.queryByRole("button", { name: "Remove" }))
      .not.toBeInTheDocument();
    // Nothing is said about it anywhere but its row.
    expect(screen.queryByText(/authorization to complete/))
      .not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Stop waiting" }))
      .not.toBeInTheDocument();

    // Every other row, and the plugin store, stay usable.
    await openRowDrawers();
    for (const name of ["Reauthorize", "Disconnect", "Edit", "Remove"]) {
      expect(datadogRow.getByRole("button", { name })).toBeEnabled();
    }
    expect(screen.getByRole("button", { name: "Browse catalog" })).toBeEnabled();

    // So a second sign-in can run beside the first.
    fireEvent.click(datadogRow.getByRole("button", { name: "Reauthorize" }));
    expect(
      await datadogRow.findByRole("button", { name: "Cancel sign-in to Datadog" }),
    ).toBeEnabled();
    expect(authorize).toHaveBeenCalledTimes(2);

    fireEvent.click(
      rovoRow.getByRole("button", { name: "Cancel sign-in to Atlassian Rovo" }),
    );
    await waitFor(() => {
      expect(rovoRow.getByRole("button", { name: "Authorize" })).toBeEnabled();
    });
    expect(cancel).toHaveBeenCalledWith({ connectionId: "rovo" });
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(rovoRow.getByRole("button", { name: "Edit" })).toBeEnabled();
    expect(rovoRow.queryByRole("status")).not.toBeInTheDocument();
    // Cancelling one sign-in is not cancelling the other.
    expect(
      datadogRow.getByRole("button", { name: "Cancel sign-in to Datadog" }),
    ).toBeInTheDocument();

    // A fresh attempt, then the main process ends the abandoned one the way
    // it does: by rejecting it. Landing on a stale attempt, that is neither a
    // failure to report nor the end of the wait that replaced it.
    fireEvent.click(rovoRow.getByRole("button", { name: "Authorize" }));
    expect(
      await rovoRow.findByRole("button", { name: "Cancel sign-in to Atlassian Rovo" }),
    ).toBeInTheDocument();
    const abandoned = attempts.find((entry) => entry.connectionId === "rovo")!;
    await act(async () => {
      abandoned.reject(new Error("Atlassian Rovo authorization was cancelled."));
    });
    expect(rovoRow.queryByRole("alert")).not.toBeInTheDocument();
    expect(
      rovoRow.getByRole("button", { name: "Cancel sign-in to Atlassian Rovo" }),
    ).toBeInTheDocument();
    expect(authorize).toHaveBeenCalledTimes(3);
  });

  /**
   * A failure used to land in the card's notice, a screen away from the row
   * on a long list -- and it pushed every row down as it appeared.
   */
  it("writes a failed sign-in under the row that tried it", async () => {
    const api = createDesktopApi([]);
    const rovo: McpConnectionStatus = {
      id: "rovo", displayName: "Atlassian Rovo",
      serverUrl: "https://mcp.atlassian.com/v2/mcp",
      kind: "remote", authMode: "oauth", enabled: true, configured: false,
      state: "disconnected", createdAt: 0, updatedAt: 0,
    };
    api.authorizeMcpConnection = vi.fn()
      .mockRejectedValueOnce(new Error("The server refused the redirect URL."))
      .mockReturnValueOnce(new Promise(() => {}));
    api.listMcpConnections = vi.fn().mockResolvedValue({ connections: [rovo] });
    render(<PluginsSettings desktopApi={api} snapshot={createSnapshot()} />);

    const article = (await screen.findByText(rovo.serverUrl)).closest("article")!;
    const row = within(article);
    fireEvent.click(row.getByRole("button", { name: "Authorize" }));

    expect(await row.findByRole("alert")).toHaveTextContent(
      "Sign-in failed: The server refused the redirect URL.",
    );
    // The row's alert is the only one.
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    expect(row.getByRole("button", { name: "Authorize" })).toBeEnabled();

    // Trying again retires the old failure rather than stacking under it.
    fireEvent.click(row.getByRole("button", { name: "Authorize" }));
    expect(
      await row.findByRole("button", { name: "Cancel sign-in to Atlassian Rovo" }),
    ).toBeInTheDocument();
    expect(row.queryByRole("alert")).not.toBeInTheDocument();
  });

  /**
   * The endpoint is the one thing in the row an operator hands to something
   * else verbatim — a `curl`, a bug report, the agent's own config when a
   * server turns out to belong there instead. It was selectable text in a row
   * full of buttons, which in practice means a drag that catches the row.
   */
  it("copies each connection's endpoint through the shared affordance", async () => {
    const api = createDesktopApi([]);
    const copyText = vi.fn().mockResolvedValue(undefined);
    api.copyText = copyText;
    api.listMcpConnections = vi.fn().mockResolvedValue({ connections: [
      {
        id: "rovo", displayName: "Atlassian Rovo",
        serverUrl: "https://mcp.atlassian.com/v2/mcp",
        kind: "remote", authMode: "oauth", enabled: true, configured: false,
        state: "disconnected", createdAt: 0, updatedAt: 0,
      },
      {
        id: "datadog", displayName: "Datadog",
        serverUrl: "https://mcp.datadoghq.com/api/unstable/mcp-server/mcp",
        kind: "remote", authMode: "oauth", enabled: true, configured: true,
        state: "ready", createdAt: 0, updatedAt: 0,
      },
    ] });
    render(<PluginsSettings desktopApi={api} snapshot={createSnapshot()} />);

    // Named per connection: a row full of identical "Copy" buttons is
    // unusable by anything that reads names rather than sees positions.
    const copy = await screen.findByRole("button", {
      name: "Copy Atlassian Rovo MCP URL",
    });
    fireEvent.click(copy);
    await waitFor(() => {
      expect(copyText).toHaveBeenCalledWith("https://mcp.atlassian.com/v2/mcp");
    });
    // The acknowledgement is what tells the operator it landed; the endpoint
    // is invisible in the clipboard, so a silent button reads as a dead one.
    expect(await screen.findByRole("button", {
      name: "Copy Atlassian Rovo MCP URL",
    })).toHaveTextContent("Copied");

    fireEvent.click(
      screen.getByRole("button", { name: "Copy Datadog MCP URL" }),
    );
    await waitFor(() => {
      expect(copyText).toHaveBeenLastCalledWith(
        "https://mcp.datadoghq.com/api/unstable/mcp-server/mcp",
      );
    });
  });
  /**
   * Disconnect and Remove differ only in whether the row survives, and the
   * row said nothing about which was which — two destructive-looking buttons
   * side by side, one of which is recoverable and one of which is not.
   */
  it("says what Disconnect keeps and Remove does not", async () => {
    const api = createDesktopApi([]);
    api.listMcpConnections = vi.fn().mockResolvedValue({ connections: [{
      id: "rovo", displayName: "Atlassian Rovo",
      serverUrl: "https://mcp.atlassian.com/v2/mcp",
      kind: "remote", authMode: "oauth", enabled: true, configured: true,
      state: "ready", createdAt: 0, updatedAt: 0,
    }] });
    render(<PluginsSettings desktopApi={api} snapshot={createSnapshot()} />);

    await openRowDrawers();
    const disconnect = await screen.findByRole("button", { name: "Disconnect" });
    // The recoverable one has to say it is recoverable; that is the whole
    // distinction an operator is choosing between.
    expect(disconnect).toHaveAttribute(
      "title",
      expect.stringContaining("stays in this list"),
    );
    expect(screen.getByRole("button", { name: "Remove" })).toHaveAttribute(
      "title",
      expect.stringContaining("entirely"),
    );
  });

  describe("PwrAgent-managed rows", () => {
    function managed(
      overrides: Partial<McpConnectionStatus> = {},
    ): McpConnectionStatus {
      return {
        id: "datadog",
        displayName: "Datadog",
        serverUrl: "https://mcp.example.com/mcp",
        kind: "remote",
        authMode: "oauth",
        enabled: true,
        configured: true,
        state: "ready",
        createdAt: 0,
        updatedAt: 0,
        ...overrides,
      };
    }

    function managedApi(
      connections: McpConnectionStatus[],
      tools: string[] = [],
    ): DesktopApi {
      const api = createDesktopApi([]);
      api.listMcpConnections = vi.fn().mockResolvedValue({ connections });
      api.listMcpConnectionTools = vi.fn(async (request) => ({
        connectionId: request.connectionId,
        tools,
        fetchedAt: 1,
      }));
      api.setMcpConnectionEnabled = vi.fn();
      api.setMcpConnectionSelectForNewThreads = vi.fn();
      api.setMcpConnectionToolApproval = vi.fn();
      api.setMcpConnectionProjectToolApproval = vi.fn();
      return api;
    }

    async function findRow(name: string) {
      const endpoint = await screen.findByText("https://mcp.example.com/mcp");
      const article = endpoint.closest("article")!;
      expect(within(article).getByText(name)).toBeInTheDocument();
      return article;
    }

    /** A row's policy past Offer lives in its drawer, closed until opened. */
    function openDrawer(article: HTMLElement): HTMLElement {
      const toggle = article.querySelector<HTMLButtonElement>(".settings-mcp-row__toggle")!;
      if (toggle.getAttribute("aria-expanded") !== "true") fireEvent.click(toggle);
      return article;
    }

    /**
     * The Codex list below has always shown every tool of every server; a
     * managed connection showed a name and a URL. The gateway can read the
     * list itself, so the row now says what the Codex row says.
     */
    it("shows a managed connection's tools the way the Codex list does", async () => {
      const tools = Array.from({ length: 15 }, (_, index) => `tool_${index + 1}`);
      const api = managedApi([managed()], tools);
      render(<PluginsSettings desktopApi={api} snapshot={createSnapshot()} />);

      const article = await findRow("Datadog");
      const row = within(article);
      expect(await row.findByText("15 tools")).toBeInTheDocument();
      const toggle = row.getByRole("button", { name: /^Datadog/ });
      expect(article).toHaveAttribute("data-health", "ready");
      expect(api.listMcpConnectionTools).toHaveBeenCalledWith({
        connectionId: "datadog",
      });

      fireEvent.click(toggle);
      expect(row.getByText(/tool_1, tool_2/)).toBeInTheDocument();
      expect(
        row.getByRole("button", { name: "Show 3 more Tools" }),
      ).toBeInTheDocument();

      // A managed list is read once and kept, so a server that gained a tool
      // needs a way to be asked again.
      fireEvent.click(row.getByRole("button", { name: "Test connection" }));
      await waitFor(() => {
        expect(api.listMcpConnectionTools).toHaveBeenLastCalledWith({
          connectionId: "datadog",
          refresh: true,
        });
      });
    });

    it.each([false, true])("checks an Events command only on request when saving an edit (tested %s)", async (tested) => {
      const game = managed({
        id: "game", displayName: "Game", serverUrl: "", kind: "stdio", authMode: "none",
        stdio: { command: "/opt/game", args: [], env: [] },
      });
      const api = managedApi([game]);
      const updated = { ...game, updatedAt: 2, stdio: { ...game.stdio!, mcpEvents: true },
        discovery: { state: "untested" as const, revision: 2 } };
      api.updateMcpConnection = vi.fn(async () => {
        vi.mocked(api.listMcpConnections!).mockResolvedValue({ connections: [updated] });
        return { connectionId: game.id, connection: updated };
      });
      api.testMcpStdioConnection = vi.fn(async () => ({
        ok: true as const, command: "/opt/game", elapsedMs: 100, eventDiscovery: "available" as const, toolCount: 2,
      }));
      render(<PluginsSettings desktopApi={api} snapshot={createSnapshot()} />);
      await openRowDrawers();
      fireEvent.click(screen.getByRole("button", { name: "Edit" }));
      const dialog = within(screen.getByRole("dialog", { name: "Edit connection" }));
      fireEvent.click(dialog.getByRole("switch", { name: "MCP Events" }));
      vi.mocked(api.listMcpConnectionTools!).mockClear();
      if (tested) {
        fireEvent.click(dialog.getByRole("button", { name: "Test" }));
        await dialog.findByText(/MCP Events is available/);
      }
      fireEvent.click(dialog.getByRole("button", { name: "Save" }));
      const notice = await screen.findByText(/Game was updated/);
      expect(api.testMcpStdioConnection).toHaveBeenCalledTimes(tested ? 1 : 0);
      expect(api.listMcpConnectionTools).not.toHaveBeenCalled();
      expect(notice).toHaveTextContent(tested ? "MCP Events is available." : /MCP Events.*Test connection/);
      expect(await screen.findByText(/test to list tools/)).toBeInTheDocument();
      expect(screen.getByText(/Choose Test connection to list/)).toBeInTheDocument();
      expect(screen.queryByText(/reading tools/i)).not.toBeInTheDocument();
      vi.mocked(api.listMcpConnectionTools!).mockResolvedValueOnce({
        connectionId: game.id, tools: ["look"], fetchedAt: 1, eventDiscovery: "late",
      });
      fireEvent.click(screen.getByRole("button", { name: "Test connection" }));
      await screen.findByText(/Connection test passed.*MCP Events too late/);
      expect(api.listMcpConnectionTools).toHaveBeenCalledExactlyOnceWith({ connectionId: game.id, refresh: true });
      expect(screen.queryByText(/Game was updated/)).not.toBeInTheDocument();
    });

    it("tests a collapsed connection, shows progress, and retries a failure", async () => {
      const api = managedApi([managed()], ["search"]);
      render(<PluginsSettings desktopApi={api} snapshot={createSnapshot()} />);
      const article = await findRow("Datadog");
      const row = within(article);
      expect(await row.findByText("1 tool")).toBeInTheDocument();
      expect(row.getByRole("button", { name: /^Datadog/ })).toHaveAttribute("aria-expanded", "false");
      let rejectTest!: (error: Error) => void;
      vi.mocked(api.listMcpConnectionTools!).mockImplementationOnce(async () => await new Promise((_resolve, reject) => { rejectTest = reject; }));
      fireEvent.click(row.getByRole("button", { name: "Test connection" }));
      expect(row.getByRole("button", { name: "Testing..." })).toBeDisabled();
      expect(row.getByRole("status")).toHaveTextContent("Testing Datadog...");
      expect(api.listMcpConnectionTools).toHaveBeenLastCalledWith({ connectionId: "datadog", refresh: true });
      await act(async () => { rejectTest(new Error("datadog: initialize — upstream HTTP 504")); });
      expect(row.getByRole("status")).toHaveTextContent(/Connection test failed after/);
      expect(row.getByText("datadog: initialize — upstream HTTP 504")).toBeInTheDocument();
      expect(article).toHaveAttribute("data-health", "failed");
      fireEvent.click(row.getByRole("button", { name: "Test connection" }));
      await waitFor(() => expect(row.getByRole("status")).toHaveTextContent(/Connection test passed · 1 tool · [0-9.]+ s/));
      expect(article).toHaveAttribute("data-health", "ready");
      expect(api.listMcpConnectionTools).toHaveBeenCalledTimes(3);
    });

    // The line under the box says a blank box keeps the stored token. Main
    // trims, so spaces alone sent as a token deleted it instead.
    it("keeps a stored IPC token when only spaces were typed", async () => {
      const connection = managed({
        id: "native-app", displayName: "Native app", authMode: "none",
        serverUrl: "unix:///tmp/private/server.sock#/mcp", updatedAt: 1,
      });
      const api = managedApi([connection]);
      api.listMcpConnections = vi.fn(async () => ({ connections: [connection] }));
      api.updateMcpConnection = vi.fn(async () => ({ connectionId: connection.id, connection }));
      await act(async () => {
        render(<PluginsSettings desktopApi={api} snapshot={createSnapshot()} />);
      });
      const article = (await screen.findByText("Native app", { exact: true })).closest("article")!;
      await openRowDrawers();
      fireEvent.click(within(article).getByRole("button", { name: "Edit" }));
      const dialog = within(screen.getByRole("dialog", { name: "Edit connection" }));
      const token = dialog.getByLabelText("Session bearer token");
      fireEvent.change(token, { target: { value: "   " } });
      expect(token).toHaveAccessibleDescription("A saved value is never shown. Leave this blank to keep one.");
      fireEvent.click(dialog.getByRole("button", { name: "Save" }));
      await screen.findByText("Native app was updated.");
      expect(api.updateMcpConnection).toHaveBeenCalledWith(
        expect.not.objectContaining({ ipcBearerToken: expect.anything() }),
      );
    });

    it.each([
      { token: "replacement-ticket", pending: false },
      { token: "", pending: false },
      { token: "", pending: true },
    ])("retires an IPC test after saving token '$token' (pending: $pending) without consuming a new session", async ({ token, pending }) => {
      let connection = managed({
        id: "native-app", displayName: "Native app", authMode: "none",
        serverUrl: "unix:///tmp/private/server.sock#/mcp", updatedAt: 1,
        discovery: { state: "ready", lastSuccessAt: 1 },
      });
      const api = managedApi([connection], ["old_tool"]);
      api.listMcpConnections = vi.fn(async () => ({ connections: [connection] }));
      api.updateMcpConnection = vi.fn(async () => {
        // Token changes retain URL/configured state, but revise the row.
        connection = { ...connection, updatedAt: 2, discovery: { state: "untested" } };
        return { connectionId: connection.id, connection };
      });
      // Finish loading the row and its mount effects before starting a test.
      // The IPC effect retires earlier reads without opening a session.
      await act(async () => {
        render(<PluginsSettings desktopApi={api} snapshot={createSnapshot()} />);
      });
      const article = (await screen.findByText("Native app", { exact: true })).closest("article")!;
      const row = within(article);
      expect(api.listMcpConnectionTools).not.toHaveBeenCalled();
      fireEvent.click(row.getByRole("button", { name: "Test connection" }));
      await waitFor(() => expect(row.getByRole("status")).toHaveTextContent(/Connection test passed/));
      expect(row.getByText("1 tool")).toBeInTheDocument();
      let finishOldTest: (() => void) | undefined;
      if (pending) {
        vi.mocked(api.listMcpConnectionTools!).mockImplementationOnce(async () => await new Promise((done) => {
          finishOldTest = () => done({ connectionId: connection.id, tools: ["stale_tool"], fetchedAt: 1 });
        }));
        fireEvent.click(row.getByRole("button", { name: "Test connection" }));
        expect(row.getByRole("status")).toHaveTextContent("Testing Native app...");
      }
      const reads = vi.mocked(api.listMcpConnectionTools!).mock.calls.length;
      await openRowDrawers();
      fireEvent.click(row.getByRole("button", { name: "Edit" }));
      const dialog = within(screen.getByRole("dialog", { name: "Edit connection" }));
      if (token) fireEvent.change(dialog.getByLabelText("Session bearer token"), { target: { value: token } });
      else {
        fireEvent.click(dialog.getByRole("button", { name: "Remove saved session bearer token" }));
        // Removal waits for Save, and the line under the box says so.
        expect(dialog.getByText("Not removed yet. Removed when you save.")).toBeInTheDocument();
      }
      fireEvent.click(dialog.getByRole("button", { name: "Save" }));
      await screen.findByText("Native app was updated.");
      expect(api.updateMcpConnection).toHaveBeenCalledWith(expect.objectContaining({ ipcBearerToken: token }));
      await waitFor(() => expect(row.queryByRole("status")).toBeNull());
      expect(row.queryByText("1 tool")).toBeNull();
      expect(article).toHaveAttribute("data-health", "unknown");
      if (finishOldTest) await act(async () => { finishOldTest!(); });
      expect(row.queryByRole("status")).toBeNull();
      expect(api.listMcpConnectionTools).toHaveBeenCalledTimes(reads);
      // A new session still requires an explicit operator action.
      fireEvent.click(row.getByRole("button", { name: "Test connection" }));
      await waitFor(() => expect(row.getByRole("status")).toHaveTextContent(/Connection test passed/));
      expect(api.listMcpConnectionTools).toHaveBeenCalledTimes(reads + 1);
    });

    it("keeps a later opt-out when saving an unrelated edit", async () => {
      const connection = managed({ autoReauthorize: true });
      const api = managedApi([connection]);
      api.updateMcpConnection = vi.fn(async () => ({ connectionId: connection.id, connection }));
      render(<PluginsSettings desktopApi={api} snapshot={createSnapshot()} />);
      await openRowDrawers();
      fireEvent.click(within(await findRow("Datadog")).getByRole("button", { name: "Edit" }));
      const dialog = within(screen.getByRole("dialog", { name: "Edit connection" }));
      fireEvent.change(dialog.getByRole("textbox", { name: "Name" }), { target: { value: "Renamed" } });
      fireEvent.click(dialog.getByRole("button", { name: "Save" }));
      await waitFor(() => expect(api.updateMcpConnection).toHaveBeenCalled());
      expect(vi.mocked(api.updateMcpConnection).mock.calls[0][0]).not.toHaveProperty("autoReauthorize");
    });

    it("does not probe a parked server awaiting OAuth", async () => {
      const api = managedApi([managed({ enabled: false, configured: false, state: "disconnected", autoReauthorize: true })]);
      render(<PluginsSettings desktopApi={api} snapshot={createSnapshot()} />);
      await findRow("Datadog");
      expect(api.listMcpConnectionTools).not.toHaveBeenCalled();
    });

    it("does not ask a connection that cannot answer", async () => {
      const api = managedApi([
        managed({ configured: false, state: "disconnected" }),
      ]);
      render(<PluginsSettings desktopApi={api} snapshot={createSnapshot()} />);

      const row = within(await findRow("Datadog"));
      // The same words the Codex list uses for a server in this state.
      expect(row.getByText("no tools — sign-in required")).toBeInTheDocument();
      expect(row.getByText("Sign-in required")).toBeInTheDocument();
      expect(api.listMcpConnectionTools).not.toHaveBeenCalled();
      expect(row.getByRole("button", { name: "Test connection" })).toBeDisabled();
    });

    it.each([false, true])("refreshes authentication after a rejected tool listing (refresh=%s)", async (refresh) => {
      const connection = managed();
      const api = managedApi([connection]);
      let configured = true;
      api.listMcpConnections = vi.fn(async () => ({
        connections: [{ ...connection, configured, state: configured ? "ready" as const : "disconnected" as const }],
      }));
      let rejectListing!: (error: Error) => void;
      const listing = vi.fn(() => new Promise<never>((_resolve, reject) => {
        rejectListing = reject;
      }));
      api.listMcpConnectionTools = refresh
        ? vi.fn().mockResolvedValueOnce({ connectionId: "datadog", tools: ["fixture_tool"], fetchedAt: 1 })
          .mockImplementation(listing)
        : listing;
      render(<PluginsSettings desktopApi={api} snapshot={createSnapshot()} />);

      const row = within(await findRow("Datadog"));
      expect(row.getByText("Signed in")).toBeInTheDocument();
      expect(screen.getByText("1 ready")).toBeInTheDocument();
      if (refresh) {
        await row.findByText("1 tool");
        fireEvent.click(row.getByRole("button", { name: /^Datadog/ }));
        fireEvent.click(row.getByRole("button", { name: "Test connection" }));
      }
      await waitFor(() => expect(listing).toHaveBeenCalledOnce());
      await act(async () => {
        configured = false;
        rejectListing(new Error("Datadog rejected this connection's authorization."));
      });

      expect(await row.findByText("Sign-in required")).toBeInTheDocument();
      expect(row.queryByText("Signed in")).not.toBeInTheDocument();
      expect(row.getByRole("button", { name: "Authorize" })).toBeInTheDocument();
      expect(screen.getByText("0 ready · 1 to set up")).toBeInTheDocument();
      expect(api.listMcpConnections).toHaveBeenCalledTimes(2);
      expect(row.queryByText("fixture_tool")).not.toBeInTheDocument();
    });

    /**
     * A working row keeps its sign-in, Disconnect, Edit and Remove in its
     * drawer; a row that needs one of them keeps them on the row. A
     * background token refresh is still a working row, and a failed tool
     * listing is not.
     */
    it.each([
      { name: "signed in and listing", overrides: {}, failListing: false, onRow: false },
      { name: "refreshing its token", overrides: { state: "refreshing" as const }, failListing: false, onRow: false },
      { name: "not offered (parked)", overrides: { enabled: false }, failListing: false, onRow: false },
      { name: "signed in but its listing failed", overrides: {}, failListing: true, onRow: true },
      { name: "a lapsed sign-in", overrides: { state: "reauthorization_required" as const }, failListing: false, onRow: true },
      { name: "never signed in", overrides: { configured: false, state: "disconnected" as const }, failListing: false, onRow: true },
    ])("puts Edit and Remove on the row only when it needs them: $name", async ({ overrides, failListing, onRow }) => {
      const api = managedApi([managed(overrides)]);
      if (failListing) {
        api.listMcpConnectionTools = vi.fn(async () => {
          throw new Error("upstream answered 502");
        });
      }
      render(<PluginsSettings desktopApi={api} snapshot={createSnapshot()} />);

      const article = await findRow("Datadog");
      if (failListing) {
        await waitFor(() => expect(article).toHaveAttribute("data-health", "failed"));
      } else {
        // Rows without working credentials never list tools; let any
        // listing that does start settle before reading the row.
        await act(async () => {
          await Promise.resolve();
        });
      }
      const header = within(article.querySelector<HTMLElement>(".settings-mcp-row__main")!);
      for (const action of ["Edit", "Remove"]) {
        expect(header.queryByRole("button", { name: action }) !== null).toBe(onRow);
      }
      // Either way the actions are reachable once the row is open.
      openDrawer(article);
      expect(within(article).getByRole("button", { name: "Edit" })).toBeInTheDocument();
      expect(within(article).getAllByRole("button", { name: "Remove" })).toHaveLength(1);
    });

    it("says when a listing failed, instead of claiming an empty server", async () => {
      const api = managedApi([managed()]);
      api.listMcpConnectionTools = vi.fn(async () => {
        throw new Error("upstream answered 502");
      });
      render(<PluginsSettings desktopApi={api} snapshot={createSnapshot()} />);

      const article = await findRow("Datadog");
      const row = within(article);
      expect(
        await row.findByText("no tools — could not list them"),
      ).toBeInTheDocument();
      expect(row.getByText("upstream answered 502")).toBeInTheDocument();
      expect(article).toHaveAttribute("data-health", "failed");
      await waitFor(() => expect(api.listMcpConnections).toHaveBeenCalledTimes(2));
      expect(row.getByText("Signed in")).toBeInTheDocument();
      expect(api.listMcpConnectionTools).toHaveBeenCalledOnce();
    });

    /**
     * Two switches on one row, one per question. Offer decides whether a
     * thread may use the connection at all; the other decides whether a new
     * thread starts with it already chosen.
     */
    it("shows Enabled and In new threads on the row, apart from each other", async () => {
      const api = managedApi([managed()]);
      render(<PluginsSettings desktopApi={api} snapshot={createSnapshot()} />);

      // Both on the closed row: the switch that decides whether a new thread
      // gets the server used to wait in the drawer.
      const article = await findRow("Datadog");
      expect(
        article.querySelector(".settings-mcp-row__toggle")?.getAttribute("aria-expanded"),
      ).toBe("false");
      const row = within(article);
      const enabled = row.getByRole("switch", { name: "Enable Datadog" });
      const newThreads = row.getByRole("switch", {
        name: "Turn Datadog on in new threads",
      });
      expect(enabled).toBeChecked();
      expect(newThreads).not.toBeChecked();
      expect(row.getByText("Enabled")).toBeInTheDocument();
      expect(row.getByText("In new threads")).toBeInTheDocument();
      expect(row.getByText(/^Off in new threads/)).toBeInTheDocument();

      fireEvent.click(newThreads);
      await waitFor(() => {
        expect(api.setMcpConnectionSelectForNewThreads).toHaveBeenCalledWith({
          connectionId: "datadog",
          selectForNewThreads: true,
        });
      });
      // New threads only: the notice says so, because the obvious fear is a
      // running thread quietly gaining a server.
      expect(
        await screen.findByText(
          "New threads start with Datadog on. Existing threads keep their own choice.",
        ),
      ).toBeInTheDocument();
      expect(api.setMcpConnectionEnabled).not.toHaveBeenCalled();
    });

    it("chooses when a connection's tools ask first", async () => {
      const api = managedApi([managed()]);
      render(<PluginsSettings desktopApi={api} snapshot={createSnapshot()} />);

      const row = within(openDrawer(await findRow("Datadog")));
      const field = row.getByRole("combobox", { name: "Tool approval" });
      // Absent reads as Codex's own rule, and its line says what that means.
      expect(field).toHaveTextContent("Ask before changes");
      expect(field).toHaveAccessibleDescription(
        "Read-only tools run without asking. Full Access threads never ask.",
      );
      expect(selectOptionLabels(field)).toEqual([
        "Ask before changes",
        "Ask for every tool",
        "Allow all tools",
      ]);

      chooseSelectOption(field, "Allow all tools");
      await waitFor(() => {
        expect(api.setMcpConnectionToolApproval).toHaveBeenCalledWith({
          connectionId: "datadog",
          toolApproval: "approve",
        });
      });
      expect(
        await screen.findByText("Datadog runs every tool without asking."),
      ).toBeInTheDocument();
      expect(api.setMcpConnectionSelectForNewThreads).not.toHaveBeenCalled();
    });

    it("gives a project its own tool approval and takes it away", async () => {
      const api = managedApi([managed({
        projectToolApprovals: [{ repository: "github.com/pwrdrvr/pwrapps", toolApproval: "approve" }],
      })]);
      render(<PluginsSettings desktopApi={api} snapshot={createSnapshot()} />);

      const row = within(openDrawer(await findRow("Datadog")));
      const projects = within(row.getByRole("group", { name: "Projects" }));
      // Without the Directories lens a project shows as owner/repo.
      const field = projects.getByRole("combobox", { name: "Tool approval in pwrdrvr/pwrapps" });
      expect(field).toHaveTextContent("Allow all tools");
      expect(projects.getByText("github.com/pwrdrvr/pwrapps")).toBeInTheDocument();

      chooseSelectOption(field, "Ask for every tool");
      await waitFor(() => {
        expect(api.setMcpConnectionProjectToolApproval).toHaveBeenCalledWith({
          connectionId: "datadog", repository: "github.com/pwrdrvr/pwrapps", toolApproval: "prompt",
        });
      });
      expect(await screen.findByText("Datadog asks before every tool in pwrdrvr/pwrapps.")).toBeInTheDocument();

      fireEvent.click(projects.getByRole("button", { name: "Remove pwrdrvr/pwrapps" }));
      await waitFor(() => {
        expect(api.setMcpConnectionProjectToolApproval).toHaveBeenLastCalledWith({
          connectionId: "datadog", repository: "github.com/pwrdrvr/pwrapps", toolApproval: null,
        });
      });
      expect(await screen.findByText("Threads in pwrdrvr/pwrapps follow Datadog's Tool approval again.")).toBeInTheDocument();

      fireEvent.click(projects.getByRole("button", { name: "Add project" }));
      fireEvent.change(projects.getByRole("textbox", { name: "Repository" }), {
        target: { value: "github.com/pwrdrvr/PwrAgent" },
      });
      fireEvent.click(projects.getByRole("button", { name: "Add project" }));
      await waitFor(() => {
        expect(api.setMcpConnectionProjectToolApproval).toHaveBeenLastCalledWith({
          connectionId: "datadog", repository: "github.com/pwrdrvr/pwragent", toolApproval: "approve",
        });
      });
      // The connection's own mode never moved.
      expect(api.setMcpConnectionToolApproval).not.toHaveBeenCalled();
    });

    it("keeps a listed project's mode when Add project names it again", async () => {
      const api = managedApi([managed({
        projectToolApprovals: [{ repository: "github.com/pwrdrvr/pwrapps", toolApproval: "prompt" }],
      })]);
      render(<PluginsSettings desktopApi={api} snapshot={createSnapshot()} />);
      const projects = within(within(openDrawer(await findRow("Datadog"))).getByRole("group", { name: "Projects" }));
      fireEvent.click(projects.getByRole("button", { name: "Add project" }));
      fireEvent.change(projects.getByRole("textbox", { name: "Repository" }), {
        target: { value: "https://github.com/pwrdrvr/PwrApps" },
      });
      fireEvent.click(projects.getByRole("button", { name: "Add project" }));
      await waitFor(() => expect(projects.queryByRole("textbox", { name: "Repository" })).not.toBeInTheDocument());
      expect(api.setMcpConnectionProjectToolApproval).not.toHaveBeenCalled();
    });

    it("shows a connection an agent added without a manual refresh", async () => {
      const api = managedApi([managed()]);
      vi.mocked(api.listMcpConnections!)
        .mockResolvedValueOnce({ connections: [managed()] })
        .mockResolvedValue({
          connections: [
            managed(),
            managed({ id: "linear", displayName: "Linear", serverUrl: "https://mcp.linear.app/mcp" }),
          ],
        });
      let announce: ((event: { connectionIds: string[] }) => void) | undefined;
      api.onMcpConnectionsChanged = vi.fn((listener) => {
        announce = listener;
        return () => undefined;
      });
      render(<PluginsSettings desktopApi={api} snapshot={createSnapshot()} />);
      await findRow("Datadog");
      expect(screen.queryByText("Linear")).toBeNull();

      await act(async () => {
        announce?.({ connectionIds: ["linear"] });
      });
      expect(await screen.findByText("Linear")).toBeInTheDocument();
    });

    it("keeps an action's notice when a background re-read fails", async () => {
      const api = managedApi([managed()]);
      let announce: ((event: { connectionIds: string[] }) => void) | undefined;
      api.onMcpConnectionsChanged = vi.fn((listener) => {
        announce = listener;
        return () => undefined;
      });
      render(<PluginsSettings desktopApi={api} snapshot={createSnapshot()} />);
      const row = within(openDrawer(await findRow("Datadog")));
      chooseSelectOption(row.getByRole("combobox", { name: "Tool approval" }), "Allow all tools");
      const notice = await screen.findByText("Datadog runs every tool without asking.");

      vi.mocked(api.listMcpConnections!).mockRejectedValueOnce(new Error("Broker restarting"));
      await act(async () => {
        announce?.({ connectionIds: ["datadog"] });
      });
      expect(notice).toBeInTheDocument();
      expect(screen.queryByText("Broker restarting")).toBeNull();
    });

    /** Holds each list read until the test answers it, oldest first unless told otherwise. */
    function heldListReads(api: DesktopApi) {
      const held: Array<(connections: McpConnectionStatus[]) => void> = [];
      vi.mocked(api.listMcpConnections!).mockImplementation(
        () => new Promise((resolve) => {
          held.push((connections) => resolve({ connections }));
        }),
      );
      return held;
    }

    it("shares list reads across a burst of change events", async () => {
      const api = managedApi([managed()]);
      let announce: ((event: { connectionIds: string[] }) => void) | undefined;
      api.onMcpConnectionsChanged = vi.fn((listener) => {
        announce = listener;
        return () => undefined;
      });
      render(<PluginsSettings desktopApi={api} snapshot={createSnapshot()} />);
      await findRow("Datadog");
      const before = vi.mocked(api.listMcpConnections!).mock.calls.length;
      const held = heldListReads(api);

      // Before the fix each event started its own full list read.
      await act(async () => {
        for (let event = 0; event < 5; event++) announce?.({ connectionIds: ["datadog"] });
      });
      expect(vi.mocked(api.listMcpConnections!).mock.calls.length - before).toBe(1);

      // The events that came in while it ran share one more read.
      await act(async () => held[0]!([managed()]));
      expect(vi.mocked(api.listMcpConnections!).mock.calls.length - before).toBe(2);
      await act(async () => held[1]!([managed()]));
      expect(vi.mocked(api.listMcpConnections!).mock.calls.length - before).toBe(2);
    });

    it("keeps a newer list answer when an older read answers last", async () => {
      const api = managedApi([managed()]);
      let announce: ((event: { connectionIds: string[] }) => void) | undefined;
      api.onMcpConnectionsChanged = vi.fn((listener) => {
        announce = listener;
        return () => undefined;
      });
      render(<PluginsSettings desktopApi={api} snapshot={createSnapshot()} />);
      const row = within(openDrawer(await findRow("Datadog")));
      const held = heldListReads(api);
      const linear = managed({ id: "linear", displayName: "Linear", serverUrl: "https://mcp.linear.app/mcp" });

      // A background read starts, then an action's read starts after it and answers first.
      await act(async () => {
        announce?.({ connectionIds: ["datadog"] });
      });
      chooseSelectOption(row.getByRole("combobox", { name: "Tool approval" }), "Allow all tools");
      await waitFor(() => expect(held).toHaveLength(2));
      await act(async () => held[1]!([managed(), linear]));
      expect(await screen.findByText("Linear")).toBeInTheDocument();

      // Before the fix the older answer replaced the newer one and Linear vanished.
      await act(async () => held[0]!([managed()]));
      expect(screen.getByText("Linear")).toBeInTheDocument();
    });

    const linearConnection = (overrides: Partial<McpConnectionStatus> = {}) =>
      managed({
        id: "linear", displayName: "Linear", serverUrl: "https://mcp.linear.app/mcp",
        linearPasteImages: true,
        ...overrides,
      });

    async function findLinearRow() {
      const endpoint = await screen.findByText("https://mcp.linear.app/mcp");
      return endpoint.closest("article")!;
    }

    it("offers attaching pasted Linear images on the Linear connection's row only", async () => {
      let enabled = true;
      const api = managedApi([managed(), linearConnection()]);
      api.listMcpConnections = vi.fn(async () => ({
        connections: [managed(), linearConnection({ linearPasteImages: enabled })],
        linearPasteImages: enabled,
      }));
      api.setLinearPasteImages = vi.fn(async (request: { enabled: boolean }) => {
        enabled = request.enabled;
      });
      render(<PluginsSettings desktopApi={api} snapshot={createSnapshot()} />);

      const row = openDrawer(await findLinearRow());
      const toggle = within(row).getByRole("switch", {
        name: "Attach images in text pasted from Linear",
      });
      expect(toggle).toBeChecked();
      // One control, on Linear's row: not page-wide, not on another row.
      expect(screen.getAllByRole("switch", {
        name: "Attach images in text pasted from Linear",
      })).toHaveLength(1);
      expect(within(await findRow("Datadog")).queryByRole("switch", {
        name: "Attach images in text pasted from Linear",
      })).toBeNull();

      fireEvent.click(toggle);
      await waitFor(() => {
        expect(api.setLinearPasteImages).toHaveBeenCalledWith({ enabled: false });
      });
      expect(
        await screen.findByText("Text pasted from Linear is left as it is."),
      ).toBeInTheDocument();
      await waitFor(() => {
        expect(within(row).getByRole("switch", {
          name: "Attach images in text pasted from Linear",
        })).not.toBeChecked();
      });
    });

    it("says older Linear links download through an offered Linear connection", async () => {
      const api = managedApi([linearConnection()]);
      api.setLinearPasteImages = vi.fn(async () => undefined);
      render(<PluginsSettings desktopApi={api} snapshot={createSnapshot()} />);

      expect(
        within(openDrawer(await findLinearRow())).getByText(/download through this connection/),
      ).toBeInTheDocument();
    });

    it("does not promise older Linear links through a connection no thread is offered", async () => {
      const api = managedApi([linearConnection({ enabled: false })]);
      api.setLinearPasteImages = vi.fn(async () => undefined);
      render(<PluginsSettings desktopApi={api} snapshot={createSnapshot()} />);

      const row = openDrawer(await findLinearRow());
      expect(within(row).getByText(/Enable this connection to attach older ones/)).toBeInTheDocument();
      expect(within(row).queryByText(/download through this connection/)).toBeNull();
    });

    it("keeps the Linear setting on a signed-out Linear row, which says to sign in", async () => {
      // The row withholds Offer and the rest of its policy until it is
      // signed in, but a fresh paste still attaches images, so the switch
      // that turns that off stays.
      const api = managedApi([
        linearConnection({ configured: false, state: "disconnected", enabled: false }),
      ]);
      api.setLinearPasteImages = vi.fn(async () => undefined);
      render(<PluginsSettings desktopApi={api} snapshot={createSnapshot()} />);

      const row = openDrawer(await findLinearRow());
      expect(within(row).getByRole("switch", {
        name: "Attach images in text pasted from Linear",
      })).toBeChecked();
      expect(within(row).queryByRole("switch", { name: "Enable Linear" })).toBeNull();
      expect(within(row).getByText(/Sign in to Linear to attach older ones/)).toBeInTheDocument();
    });

    it("says to turn on the gateway, not to offer the connection, when the gateway is off", async () => {
      const api = managedApi([linearConnection()]);
      api.setLinearPasteImages = vi.fn(async () => undefined);
      const snapshot = createSnapshot();
      snapshot.general.mcpGatewayEnabled = { value: false, source: "config" } as never;
      render(<PluginsSettings desktopApi={api} snapshot={snapshot} />);

      const row = openDrawer(await findLinearRow());
      expect(within(row).getByText(/Turn on the managed MCP gateway/)).toBeInTheDocument();
      expect(within(row).queryByText(/Enable this connection to attach/)).toBeNull();
    });

    it("offers no Linear setting without a Linear connection that reports it", async () => {
      // A peer's list, or an older owner's, leaves the field off the row.
      const api = managedApi([managed(), linearConnection({ linearPasteImages: undefined })]);
      api.listMcpConnections = vi.fn(async () => ({
        connections: [managed(), linearConnection({ linearPasteImages: undefined })],
        linearPasteImages: true,
      }));
      api.setLinearPasteImages = vi.fn(async () => undefined);
      render(<PluginsSettings desktopApi={api} snapshot={createSnapshot()} />);

      await findLinearRow();
      expect(screen.queryByRole("switch", {
        name: "Attach images in text pasted from Linear",
      })).toBeNull();
    });

    /**
     * Reauthorizing a working connection can switch accounts while its URL and
     * its `configured` flag stay the same, which is all the row watched. The
     * read after a sign-in skips the main-process cache, because PwrSnap and
     * PwrGit sign in outside the path that invalidates it.
     */
    it("re-reads the tools after a sign-in, past any cached list", async () => {
      const api = managedApi([managed()], ["from_the_old_account"]);
      api.authorizeMcpConnection = vi.fn(async () => ({
        connectionId: "datadog",
        connection: managed(),
      }));
      render(<PluginsSettings desktopApi={api} snapshot={createSnapshot()} />);

      const row = within(await findRow("Datadog"));
      expect(await row.findByText("1 tool")).toBeInTheDocument();
      expect(api.listMcpConnectionTools).toHaveBeenLastCalledWith({
        connectionId: "datadog",
      });

      await openRowDrawers();
      fireEvent.click(row.getByRole("button", { name: "Reauthorize" }));

      await waitFor(() => {
        expect(api.listMcpConnectionTools).toHaveBeenLastCalledWith({
          connectionId: "datadog",
          refresh: true,
        });
      });
    });

    it("says a connection waiting on a sign-in needs it, not that new threads get it", async () => {
      const api = managedApi([
        managed({
          selectForNewThreads: true,
          state: "reauthorization_required",
        }),
      ]);
      render(<PluginsSettings desktopApi={api} snapshot={createSnapshot()} />);

      const row = within(await findRow("Datadog"));
      // The preference stands, but seeding skips a connection whose sign-in
      // stopped working, so the row must not promise the next thread it.
      expect(
        row.getByRole("switch", { name: "Turn Datadog on in new threads" }),
      ).toBeChecked();
      expect(row.getByText(/Authorize this connection again/)).toBeInTheDocument();
      expect(row.queryByText(/On in every new thread/)).not.toBeInTheDocument();
    });

    it("keeps a disabled connection's new-thread choice in view, dimmed, for when it comes back", async () => {
      const api = managedApi([
        managed({ enabled: false, selectForNewThreads: true }),
      ]);
      // A signed-in parked row still loads its tool list after the row appears.
      await act(async () => {
        render(<PluginsSettings desktopApi={api} snapshot={createSnapshot()} />);
      });

      const row = within(await findRow("Datadog"));
      const newThreads = row.getByRole("switch", {
        name: "Turn Datadog on in new threads",
      });
      // Enabling the connection again brings this choice back, so it shows
      // as stored, dimmed beside the Enabled switch that holds it. Shown off,
      // it would turn itself on when the connection came back.
      expect(newThreads).toBeChecked();
      expect(newThreads).toBeDisabled();
      expect(row.getByRole("switch", { name: "Enable Datadog" })).not.toBeChecked();
      expect(row.getByText("Disabled")).toBeInTheDocument();
      expect(row.getByText(/until you enable it again/)).toBeInTheDocument();
    });

    describe("after a sign-in somewhere else", () => {
      const reported = (workspaces: McpConnectionAccessWorkspace[]): McpConnectionAccess => ({
        state: "reported",
        source: "list_workspaces",
        workspaces,
      });
      const allPermissions = ["apps:read", "apps:write", "versions:reserve", "versions:preview", "versions:promote", "versions:rollback"];
      const threeWorkspaces: McpConnectionAccessWorkspace[] = [
        { id: "personal", name: "Personal", role: "owner", permissions: allPermissions },
        { id: "demos", name: "PwrApps demos", role: "owner", permissions: allPermissions },
        { id: "pwrdrvr", name: "PwrDrvr", role: "owner", permissions: allPermissions },
      ];
      const platform: McpConnectionAccessWorkspace = {
        id: "platform",
        name: "PwrApps platform",
        role: "operator",
        platform: true,
        permissions: allPermissions,
      };

      function announcingApi(
        connection: McpConnectionStatus,
        answers: Partial<ListMcpConnectionToolsResponse>[],
      ) {
        const api = managedApi([connection]);
        let announce: ((event: { connectionIds: string[] }) => void) | undefined;
        api.onMcpConnectionsChanged = vi.fn((listener) => {
          announce = listener;
          return () => undefined;
        });
        api.listMcpConnectionTools = vi.fn(async (request) => ({
          connectionId: request.connectionId,
          tools: ["list_apps", "list_workspaces"],
          fetchedAt: 1,
          ...(answers.length > 1 ? answers.shift() : answers[0]),
        }));
        return {
          api,
          announce: async (next: McpConnectionStatus) => {
            vi.mocked(api.listMcpConnections!).mockResolvedValue({ connections: [next] });
            await act(async () => {
              announce?.({ connectionIds: [next.id] });
            });
          },
        };
      }

      /**
       * PwrAgent 1.6.27: reauthorizing in another window, or through an
       * agent, added a workspace, but the row still showed the old account
       * because the tool list and `configured` were unchanged.
       */
      it("re-reads a row whose catalog revision changed, though its tools did not", async () => {
        const before = managed({ discovery: { state: "ready", revision: 1 } });
        const { api, announce } = announcingApi(before, [
          { access: reported(threeWorkspaces) },
          { access: reported([...threeWorkspaces, platform]) },
        ]);
        render(<PluginsSettings desktopApi={api} snapshot={createSnapshot()} />);
        const article = await findRow("Datadog");
        const row = within(openDrawer(article));
        expect(await row.findByText("3 workspaces")).toBeInTheDocument();

        await announce(managed({ discovery: { state: "ready", revision: 2 } }));

        expect(await row.findByText("4 workspaces")).toBeInTheDocument();
        expect(row.getByText("2 tools")).toBeInTheDocument();
        const entry = row.getByText("PwrApps platform").closest("li")!;
        expect(within(entry).getByText("Platform")).toBeInTheDocument();
        expect(within(entry).getByText("operator")).toBeInTheDocument();
        expect(within(entry).getByText(allPermissions.join(", "))).toBeInTheDocument();
        expect(within(entry).queryByText("Production")).toBeNull();
        // Server-granted rights are not PwrAgent's approval setting.
        expect(row.getByText(/Granted by the server to the signed-in account/)).toBeInTheDocument();
        expect(api.listMcpConnectionTools).toHaveBeenCalledTimes(2);
      });

      it("does not re-read for an announcement that changed nothing it shows", async () => {
        const connection = managed({ discovery: { state: "ready", revision: 4 } });
        const { api, announce } = announcingApi(connection, [{ access: reported(threeWorkspaces) }]);
        render(<PluginsSettings desktopApi={api} snapshot={createSnapshot()} />);
        const row = within(openDrawer(await findRow("Datadog")));
        expect(await row.findByText("3 workspaces")).toBeInTheDocument();

        await announce(managed({ discovery: { state: "ready", revision: 4 } }));
        expect(api.listMcpConnectionTools).toHaveBeenCalledTimes(1);
      });

      it("re-reads when Tool approval changes, which decides whether access is read unasked", async () => {
        const connection = managed({ discovery: { state: "ready", revision: 3 }, toolApproval: "prompt" });
        const { api, announce } = announcingApi(connection, [
          { access: { state: "needs_confirmation", source: "list_workspaces" } },
          { access: reported(threeWorkspaces) },
        ]);
        render(<PluginsSettings desktopApi={api} snapshot={createSnapshot()} />);
        const row = within(openDrawer(await findRow("Datadog")));
        expect(await row.findByText(/PwrAgent reads it when you check/)).toBeInTheDocument();

        await announce(managed({ discovery: { state: "ready", revision: 3 }, toolApproval: "auto" }));
        expect(await row.findByText("3 workspaces")).toBeInTheDocument();
        expect(api.listMcpConnectionTools).toHaveBeenCalledTimes(2);
        expect(api.listMcpConnectionTools).toHaveBeenLastCalledWith({ connectionId: "datadog" });
      });

      it("drops an answer from before the revision changed", async () => {
        const { api, announce } = announcingApi(managed({ discovery: { state: "ready", revision: 1 } }), []);
        let answerOld!: (value: ListMcpConnectionToolsResponse) => void;
        vi.mocked(api.listMcpConnectionTools!)
          .mockImplementationOnce(async () => await new Promise((resolve) => {
            answerOld = resolve;
          }))
          .mockImplementationOnce(async (request) => ({
            connectionId: request.connectionId,
            tools: ["list_workspaces"],
            fetchedAt: 2,
            access: reported([...threeWorkspaces, platform]),
          }));
        render(<PluginsSettings desktopApi={api} snapshot={createSnapshot()} />);
        const row = within(openDrawer(await findRow("Datadog")));
        await waitFor(() => expect(api.listMcpConnectionTools).toHaveBeenCalledTimes(1));

        await announce(managed({ discovery: { state: "ready", revision: 2 } }));
        expect(await row.findByText("4 workspaces")).toBeInTheDocument();
        await act(async () => {
          answerOld({
            connectionId: "datadog",
            tools: ["list_workspaces"],
            fetchedAt: 1,
            access: reported(threeWorkspaces.slice(0, 1)),
          });
        });
        expect(row.getByText("4 workspaces")).toBeInTheDocument();
        expect(row.queryByText("1 workspace")).toBeNull();
      });

      it("checks access only when asked, wherever approval would ask first", async () => {
        const { api } = announcingApi(managed({ discovery: { state: "ready", revision: 1 } }), [
          { access: { state: "needs_confirmation", source: "list_workspaces" } },
          { access: reported([{ id: "personal", name: "Personal", permissions: [] }]) },
        ]);
        render(<PluginsSettings desktopApi={api} snapshot={createSnapshot()} />);
        const row = within(openDrawer(await findRow("Datadog")));
        expect(await row.findByText(/PwrAgent reads it when you check/)).toBeInTheDocument();

        fireEvent.click(row.getByRole("button", { name: "Check access" }));
        await waitFor(() => {
          expect(api.listMcpConnectionTools).toHaveBeenLastCalledWith({
            connectionId: "datadog",
            refresh: true,
            readAccess: true,
          });
        });
        expect(await row.findByText("1 workspace")).toBeInTheDocument();
        expect(row.getByText("No permissions")).toBeInTheDocument();
        expect(row.getByRole("button", { name: "Check again" })).toBeInTheDocument();
      });

      it("marks production only where the server says so, and says when a check failed", async () => {
        const { api, announce } = announcingApi(managed({ discovery: { state: "ready", revision: 1 } }), [
          { access: reported([{ id: "live", name: "Live", production: true, permissions: ["apps:read"] }]) },
          { access: { state: "failed", source: "list_workspaces", message: "The server did not answer the access check." } },
        ]);
        render(<PluginsSettings desktopApi={api} snapshot={createSnapshot()} />);
        const row = within(openDrawer(await findRow("Datadog")));
        const entry = (await row.findByText("Live")).closest("li")!;
        expect(within(entry).getByText("Production")).toBeInTheDocument();

        await announce(managed({ discovery: { state: "ready", revision: 2 } }));
        expect(await row.findByText("The server did not answer the access check.")).toBeInTheDocument();
        expect(row.queryByText("Live")).toBeNull();
      });

      it("shows no Access line for a server that does not report it", async () => {
        const api = managedApi([managed({ discovery: { state: "ready", revision: 1 } })], ["search"]);
        render(<PluginsSettings desktopApi={api} snapshot={createSnapshot()} />);
        const row = within(openDrawer(await findRow("Datadog")));
        expect(await row.findByText("1 tool")).toBeInTheDocument();
        expect(row.queryByText("Access")).toBeNull();
        expect(row.queryByRole("button", { name: /Check access/ })).toBeNull();
      });

      it("offers the server's own name for an address label, and renames without reconnecting", async () => {
        const saved = managed({ displayName: "Example", discovery: { state: "ready", revision: 1 } });
        const { api } = announcingApi(saved, [{ serverName: "Example Cloud" }]);
        api.updateMcpConnection = vi.fn(async () => ({
          connectionId: "datadog",
          connection: { ...saved, displayName: "Example Cloud" },
        }));
        render(<PluginsSettings desktopApi={api} snapshot={createSnapshot()} />);
        const article = await screen.findByText("https://mcp.example.com/mcp").then((node) => node.closest("article")!);
        const row = within(openDrawer(article));
        expect(await row.findByText(/This server calls itself Example Cloud/)).toBeInTheDocument();

        vi.mocked(api.listMcpConnections!).mockResolvedValue({
          connections: [{ ...saved, displayName: "Example Cloud" }],
        });
        fireEvent.click(row.getByRole("button", { name: "Rename to Example Cloud" }));
        await waitFor(() => {
          expect(api.updateMcpConnection).toHaveBeenCalledWith({
            connectionId: "datadog",
            displayName: "Example Cloud",
          });
        });
        expect(await screen.findByText("Example is now Example Cloud.")).toBeInTheDocument();
      });

      it("leaves a name the operator chose alone", async () => {
        const { api } = announcingApi(managed({ discovery: { state: "ready", revision: 1 } }), [{ serverName: "Example Cloud" }]);
        render(<PluginsSettings desktopApi={api} snapshot={createSnapshot()} />);
        const row = within(openDrawer(await findRow("Datadog")));
        expect(await row.findByText("2 tools")).toBeInTheDocument();
        expect(row.queryByText(/This server calls itself/)).toBeNull();
      });
    });
  });
});

describe("PluginsSettings dialogs, keyboard", () => {
  function openFrom(button: HTMLElement): void {
    button.focus();
    act(() => button.click());
  }

  it("keeps the connection dialogs contained and returns focus to their buttons", async () => {
    const api = createDesktopApi([]);
    api.listMcpConnections = vi.fn().mockResolvedValue({ connections: [{
      id: "rovo", displayName: "Atlassian Rovo",
      serverUrl: "https://mcp.atlassian.com/v2/mcp",
      kind: "remote", authMode: "oauth", enabled: true, configured: true,
      state: "ready", createdAt: 0, updatedAt: 0,
    }] });
    render(<PluginsSettings desktopApi={api} snapshot={createSnapshot()} />);

    await openRowDrawers();
    const edit = await screen.findByRole("button", { name: "Edit" });
    openFrom(edit);
    const editDialog = screen.getByRole("dialog", { name: "Edit connection" });
    expect(editDialog.contains(document.activeElement)).toBe(true);
    expect(tabEscapes(editDialog)).toEqual({ forward: [], backward: [] });
    pressEscape();
    expect(editDialog).not.toBeInTheDocument();
    expect(document.activeElement).toBe(edit);

    const remove = screen.getByRole("button", { name: "Remove" });
    openFrom(remove);
    const removeDialog = screen.getByRole("dialog", { name: "Remove connection?" });
    expect(
      within(removeDialog).getByRole("button", { name: "Remove connection" }),
    ).toHaveClass("button--danger");
    expect(removeDialog.contains(document.activeElement)).toBe(true);
    expect(tabEscapes(removeDialog)).toEqual({ forward: [], backward: [] });
    pressEscape();
    expect(removeDialog).not.toBeInTheDocument();
    expect(document.activeElement).toBe(remove);
  });

  it("keeps Remove MCP server contained and returns focus to the row's menu button", async () => {
    render(
      <PluginsSettings
        desktopApi={createDesktopApi([server({ name: "linear" })])}
        snapshot={createSnapshot()}
      />,
    );
    const more = await screen.findByRole("button", { name: "More actions for linear" });
    openFrom(more);
    const item = screen.getByRole("menuitem", { name: "Remove linear" });
    item.focus();
    act(() => item.click());
    const dialog = screen.getByRole("dialog", { name: "Remove MCP server?" });
    expect(dialog.contains(document.activeElement)).toBe(true);
    expect(tabEscapes(dialog)).toEqual({ forward: [], backward: [] });
    pressEscape();
    expect(dialog).not.toBeInTheDocument();
    expect(document.activeElement).toBe(more);
  });
});

describe("PluginsSettings GitHub connection", () => {
  function githubApi(overrides: Partial<Record<string, unknown>> = {}) {
    return {
      ...createDesktopApi([]),
      listMcpConnections: vi.fn().mockResolvedValue({ connections: [] }),
      probeMcpConnection: vi.fn().mockResolvedValue({
        ok: false,
        problem: "github_server",
        message: "That is GitHub's MCP server.",
      }),
      inspectGithubMcpSetup: vi.fn().mockResolvedValue({
        cli: { source: "gh_cli", state: "ready", login: "octo-dev", scopes: ["repo", "read:org", "workflow", "gist"] },
      }),
      testGithubMcpConnection: vi.fn().mockResolvedValue({
        ok: true,
        account: { source: "gh_cli", state: "ready", login: "octo-dev", scopes: ["repo", "read:org", "workflow", "gist"] },
        toolCount: 52,
        skillCount: 14,
        elapsedMs: 900,
      }),
      createMcpConnection: vi.fn().mockResolvedValue({ connection: {} }),
      ...overrides,
    } as unknown as DesktopApi;
  }

  function status(overrides: Partial<McpConnectionStatus> = {}): McpConnectionStatus {
    return {
      id: "datadog",
      displayName: "Datadog",
      serverUrl: "https://mcp.example.com/mcp",
      kind: "remote",
      authMode: "oauth",
      enabled: true,
      configured: true,
      state: "ready",
      createdAt: 0,
      updatedAt: 0,
      ...overrides,
    };
  }

  function githubConnection(): McpConnectionStatus {
    return status({
      id: "github",
      displayName: "GitHub",
      serverUrl: "github:github",
      kind: "github",
      authMode: "none",
      github: {
        account: "gh_cli",
        server: "hosted",
        toolsets: ["context", "repos", "issues", "users"],
        readOnly: false,
        skills: true,
      },
    });
  }

  function rowNames() {
    return screen.getAllByRole("article")
      .map((row) => row.querySelector(".settings-mcp-row__name")?.textContent);
  }

  it("lists set-up connections, then the built-ins that are not, with GitHub suggested until added", async () => {
    const desktopApi = githubApi({
      listMcpConnections: vi.fn().mockResolvedValue({
        connections: [
          status({ id: "builtin:pwrsnap", displayName: "PwrSnap", kind: "pwrsnap", authMode: "none", configured: false }),
          status({ id: "builtin:pwrgit", displayName: "PwrGit", kind: "pwrgit", authMode: "none" }),
          status(),
        ],
      }),
    });
    render(<PluginsSettings desktopApi={desktopApi} snapshot={createSnapshot()} />);

    const setUp = await screen.findByRole("button", { name: "Set up GitHub" });
    expect(rowNames()).toEqual(["PwrGit", "Datadog", "PwrSnap", "GitHub", "GitHub Enterprise"]);
    const suggested = screen.getByRole("heading", { name: "Suggested" });
    expect(suggested.compareDocumentPosition(screen.getByText("PwrSnap")) & Node.DOCUMENT_POSITION_FOLLOWING)
      .toBeTruthy();
    // No add form in the card: adding starts from the plugin store.
    expect(screen.queryByRole("radiogroup", { name: "Server type" })).not.toBeInTheDocument();
    // Nothing runs gh until setup opens.
    expect(desktopApi.inspectGithubMcpSetup).not.toHaveBeenCalled();

    fireEvent.click(setUp);
    const store = screen.getByRole("dialog", { name: "GitHub" });
    const setup = within(store).getByRole("form", { name: "Set up GitHub" });
    expect(within(setup).getByPlaceholderText("GitHub")).toHaveFocus();
    expect(await within(setup).findByText("Signed in as @octo-dev")).toBeInTheDocument();

    fireEvent.click(within(store).getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    // Opening it again reads gh again: the operator may have signed in since.
    fireEvent.click(screen.getByRole("button", { name: "Set up GitHub" }));
    await waitFor(() => expect(desktopApi.inspectGithubMcpSetup).toHaveBeenCalledTimes(2));
  });

  it("offers the known plugins and a custom server in the plugin store", async () => {
    const desktopApi = githubApi({
      listMcpConnections: vi.fn().mockResolvedValue({
        connections: [
          status({ id: "builtin:pwrsnap", displayName: "PwrSnap", kind: "pwrsnap", authMode: "none", configured: false }),
          status({ id: "builtin:pwrgit", displayName: "PwrGit", kind: "pwrgit", authMode: "none" }),
        ],
      }),
    });
    render(<PluginsSettings desktopApi={desktopApi} snapshot={createSnapshot()} />);
    fireEvent.click(await screen.findByRole("button", { name: "Browse catalog" }));
    const store = screen.getByRole("dialog", { name: "Plugin store" });
    expect(within(store).getAllByRole("region").map((tile) => tile.getAttribute("aria-label")))
      .toEqual(["PwrSnap", "PwrGit", "GitHub", "GitHub Enterprise", "Custom server"]);
    // Each known plugin wears its own published mark; Custom server is not
    // one product, so it has none.
    expect(within(store).getAllByRole("region").map((tile) =>
      tile.querySelector("img.plugin-store__tile-icon") !== null))
      .toEqual([true, true, true, true, false]);
    expect(within(within(store).getByRole("region", { name: "PwrGit" })).getByText("Installed"))
      .toBeInTheDocument();
    expect(within(store).getByRole("button", { name: "Add GitHub" })).toBeInTheDocument();

    // Custom server hands off to the Add server card on the page: there is
    // no second form inside the store to get lost in.
    fireEvent.click(within(store).getByRole("button", { name: "Add server" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    const custom = await screen.findByRole("form", { name: "Add MCP server" });
    const types = within(within(custom).getByRole("radiogroup", { name: "Server type" })).getAllByRole("radio");
    expect(types.map((radio) => radio.textContent)).toEqual([
      expect.stringMatching(/^Server URL/),
      expect.stringMatching(/^Local command/),
    ]);

    // Show closes the store onto the row.
    fireEvent.click(screen.getByRole("button", { name: "Browse catalog" }));
    fireEvent.click(within(screen.getByRole("dialog", { name: "Plugin store" }))
      .getByRole("button", { name: "Show PwrGit" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    await waitFor(() => expect(document.activeElement?.closest("[data-connection-id]"))
      .toHaveAttribute("data-connection-id", "builtin:pwrgit"));
  });

  it("adds another GitHub connection from the plugin store", async () => {
    const desktopApi = githubApi({
      listMcpConnections: vi.fn().mockResolvedValue({
        connections: [
          status(),
          githubConnection(),
          status({ id: "builtin:pwrgit", displayName: "PwrGit", kind: "pwrgit", authMode: "none" }),
        ],
      }),
    });
    render(<PluginsSettings desktopApi={desktopApi} snapshot={createSnapshot()} />);

    fireEvent.click(await screen.findByRole("button", { name: "Browse catalog" }));
    expect(rowNames()).toEqual(["PwrGit", "GitHub", "Datadog", "GitHub Enterprise"]);
    expect(screen.queryByRole("button", { name: "Set up GitHub" })).not.toBeInTheDocument();
    const store = screen.getByRole("dialog", { name: "Plugin store" });
    const tile = within(store).getByRole("region", { name: "GitHub" });
    expect(within(tile).getByText("1 added")).toBeInTheDocument();

    fireEvent.click(within(tile).getByRole("button", { name: "Add another GitHub connection" }));
    const setup = screen.getByRole("form", { name: "New GitHub connection" });
    expect(within(setup).getByText("Already added")).toBeInTheDocument();
    expect(within(setup).getByPlaceholderText("GitHub")).toHaveFocus();
    fireEvent.change(within(setup).getByPlaceholderText("GitHub"), { target: { value: "GitHub (bot)" } });
    fireEvent.click(await within(setup).findByRole("button", { name: "Test" }));
    expect(await within(setup).findByText(/Read 52 tools and 14 skills/)).toBeInTheDocument();
    fireEvent.click(within(setup).getByRole("button", { name: "Add" }));
    await waitFor(() => expect(desktopApi.createMcpConnection).toHaveBeenCalledWith(
      expect.objectContaining({ displayName: "GitHub (bot)" }),
    ));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });

  it("narrows the plugin store as you type and points anything else at Custom server", async () => {
    const desktopApi = githubApi({
      listMcpConnections: vi.fn().mockResolvedValue({
        connections: [
          status({ id: "builtin:pwrsnap", displayName: "PwrSnap", kind: "pwrsnap", authMode: "none" }),
          status({ id: "builtin:pwrgit", displayName: "PwrGit", kind: "pwrgit", authMode: "none" }),
        ],
      }),
    });
    render(<PluginsSettings desktopApi={desktopApi} snapshot={createSnapshot()} />);
    fireEvent.click(await screen.findByRole("button", { name: "Browse catalog" }));
    const store = screen.getByRole("dialog", { name: "Plugin store" });
    const search = within(store).getByRole("searchbox", { name: "Search plugins" });
    expect(search).toHaveFocus();
    const tiles = () => within(store).getAllByRole("region").map((tile) => tile.getAttribute("aria-label"));

    fireEvent.change(search, { target: { value: "git" } });
    expect(tiles()).toEqual(["PwrGit", "GitHub", "GitHub Enterprise", "Custom server"]);
    fireEvent.change(search, { target: { value: "screenshots" } });
    expect(tiles()).toEqual(["PwrSnap", "Custom server"]);
    fireEvent.change(search, { target: { value: "datadog" } });
    expect(tiles()).toEqual(["Custom server"]);
    expect(within(store).getByRole("status")).toHaveTextContent("No plugin matches \u201cdatadog\u201d. Add it as a custom server");
    // The query goes with it into the Add server card.
    fireEvent.click(within(store).getByRole("button", { name: "Add it as a custom server" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    const card = await screen.findByRole("form", { name: "Add MCP server" });
    expect(within(card).getByLabelText("Server")).toHaveValue("datadog");
  });

  it("names who each GitHub connection acts as, and flags a CLI sign-in already in use", async () => {
    const desktopApi = githubApi({
      listMcpConnections: vi.fn().mockResolvedValue({
        connections: [{ ...githubConnection(), githubAccount: { source: "gh_cli", state: "ready", login: "octo-dev" } }],
      }),
    });
    render(<PluginsSettings desktopApi={desktopApi} snapshot={createSnapshot()} />);
    fireEvent.click(await screen.findByRole("button", { name: "Browse catalog" }));
    fireEvent.click(screen.getByRole("button", { name: "Add another GitHub connection" }));
    const setup = screen.getByRole("form", { name: "New GitHub connection" });
    expect(await within(setup).findByText("Signed in as @octo-dev")).toBeInTheDocument();
    expect(within(setup).getByRole("listitem")).toHaveTextContent(
      "GitHub Acts as @octo-dev through your GitHub CLI sign-in. Toolsets: context, repos, issues, users.",
    );
    expect(within(setup).getByRole("radio", { name: /GitHub CLI sign-in/ }))
      .toHaveTextContent("Already used by GitHub. Choose it again only for different toolsets or access.");
  });

  describe("a route-named row", () => {
    let scrolls: Array<{ element: Element; options: unknown }>;
    let originalScrollIntoView: typeof Element.prototype.scrollIntoView;
    beforeEach(() => {
      scrolls = [];
      originalScrollIntoView = Element.prototype.scrollIntoView;
      Element.prototype.scrollIntoView = function (this: Element, options?: unknown) {
        scrolls.push({ element: this, options });
      };
    });
    afterEach(() => {
      Element.prototype.scrollIntoView = originalScrollIntoView;
    });
    const scrollsOf = (row: Element) => scrolls.filter((scroll) => scroll.element === row);

    async function revealedRow() {
      return waitFor(() => {
        const element = document.querySelector<HTMLElement>("[data-connection-id='builtin:pwrgit']");
        expect(element).toHaveClass("settings-mcp-row--revealed");
        return element!;
      });
    }

    it("scrolls to the top of the pane, below its section's pinned header", async () => {
      const originalRect = Element.prototype.getBoundingClientRect;
      Element.prototype.getBoundingClientRect = function (this: Element) {
        const height = this.classList.contains("settings-section__header-button") ? 96 : 0;
        return { x: 0, y: 0, top: 0, left: 0, right: 0, bottom: height, width: 0, height, toJSON: () => ({}) };
      };
      try {
        const desktopApi = githubApi({
          listMcpConnections: vi.fn().mockResolvedValue({
            connections: [status({ id: "builtin:pwrgit", displayName: "PwrGit", kind: "pwrgit", authMode: "none" })],
          }),
        });
        render(<PluginsSettings desktopApi={desktopApi} revealConnectionId="builtin:pwrgit" snapshot={createSnapshot()} />);
        const row = await revealedRow();
        expect(scrollsOf(row)).toEqual([{ element: row, options: { block: "start" } }]);
        expect(row.style.scrollMarginTop).toBe("108px");
      } finally {
        Element.prototype.getBoundingClientRect = originalRect;
      }
    });

    /** Reveal the row inside a settings pane while the Codex list is still loading. */
    async function revealWhileCodexLoads() {
      let finishCodexLoad!: () => void;
      const desktopApi = githubApi({
        listMcpConnections: vi.fn().mockResolvedValue({
          connections: [status({ id: "builtin:pwrgit", displayName: "PwrGit", kind: "pwrgit", authMode: "none" })],
        }),
        listCodexMcpServers: vi.fn(() => new Promise((resolve) => {
          finishCodexLoad = () => resolve({ codexHome: "/tmp/codex", servers: [] });
        })),
      });
      const pane = document.body.appendChild(document.createElement("div"));
      pane.className = "settings-content";
      render(<PluginsSettings desktopApi={desktopApi} revealConnectionId="builtin:pwrgit" snapshot={createSnapshot()} />, {
        container: pane,
      });
      const row = await revealedRow();
      expect(screen.getByText("Loading MCP servers...")).toBeInTheDocument();
      expect(scrollsOf(row)).toHaveLength(1);
      return { row, pane, finishCodexLoad };
    }

    it("scrolls to the top again once the Codex list fills in the pane below it", async () => {
      const { row, finishCodexLoad } = await revealWhileCodexLoads();
      expect(row).toContainElement(document.activeElement as HTMLElement);
      await act(async () => finishCodexLoad());
      expect(screen.queryByText("Loading MCP servers...")).not.toBeInTheDocument();
      expect(scrollsOf(row)).toHaveLength(2);
    });

    it("leaves the pane where the operator scrolled it while the Codex list loaded", async () => {
      const { row, pane, finishCodexLoad } = await revealWhileCodexLoads();
      Object.defineProperty(pane, "scrollTop", { configurable: true, value: 400 });
      await act(async () => finishCodexLoad());
      expect(screen.queryByText("Loading MCP servers...")).not.toBeInTheDocument();
      expect(row).toContainElement(document.activeElement as HTMLElement);
      expect(scrollsOf(row)).toHaveLength(1);
    });

    it("leaves the pane where it is when focus has left the row", async () => {
      const { row, finishCodexLoad } = await revealWhileCodexLoads();
      screen.getByRole("button", { name: "Browse catalog" }).focus();
      await act(async () => finishCodexLoad());
      expect(screen.queryByText("Loading MCP servers...")).not.toBeInTheDocument();
      expect(scrollsOf(row)).toHaveLength(1);
    });
  });

  it("outlines the row a store tile pointed at, then lets it go", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const desktopApi = githubApi({
        listMcpConnections: vi.fn().mockResolvedValue({
          connections: [status({ id: "builtin:pwrgit", displayName: "PwrGit", kind: "pwrgit", authMode: "none" })],
        }),
      });
      render(<PluginsSettings desktopApi={desktopApi} snapshot={createSnapshot()} />);
      fireEvent.click(await screen.findByRole("button", { name: "Browse catalog" }));
      fireEvent.click(screen.getByRole("button", { name: "Show PwrGit" }));
      const row = document.querySelector("[data-connection-id='builtin:pwrgit']")!;
      await waitFor(() => expect(row).toHaveClass("settings-mcp-row--revealed"));
      act(() => {
        vi.advanceTimersByTime(2_500);
      });
      expect(row).not.toHaveClass("settings-mcp-row--revealed");
    } finally {
      vi.useRealTimers();
    }
  });

  describe("a Suggested row set up here", () => {
    let scrolled: Element[];
    let originalScrollIntoView: typeof Element.prototype.scrollIntoView;
    beforeEach(() => {
      scrolled = [];
      originalScrollIntoView = Element.prototype.scrollIntoView;
      Element.prototype.scrollIntoView = function (this: Element) {
        scrolled.push(this);
      };
    });
    afterEach(() => {
      Element.prototype.scrollIntoView = originalScrollIntoView;
    });

    /** Boat under Suggested until `connected`, then in Installed. */
    function boatApi(overrides: Partial<Record<string, unknown>> = {}) {
      const state: { cli: boolean; connected: boolean; signIn?: BoatSignInProgress } = {
        cli: false,
        connected: false,
      };
      const boat = () => status({
        id: "builtin:boat",
        displayName: "Boat",
        kind: "boat",
        authMode: "api_key",
        serverUrl: "https://api.boat.example",
        enabled: false,
        configured: state.connected,
        state: state.connected ? "ready" : "disconnected",
        boatCliAvailable: state.cli,
        ...(state.signIn ? { boatSignIn: state.signIn } : {}),
      });
      const desktopApi = githubApi({
        listMcpConnections: vi.fn(async () => ({ connections: [status(), boat()] })),
        connectBoat: vi.fn(async () => {
          state.connected = true;
          return { connectionId: "builtin:boat", connection: boat() };
        }),
        // Starting only issues the code; the sign-in ends on Boat's page.
        startBoatSignIn: vi.fn(async () => {
          state.signIn = { state: "waiting", method: "github", userCode: "ABCD-1234", expiresAt: Date.now() + 600_000 };
        }),
        setMcpConnectionEnabled: vi.fn(async () => undefined),
        ...overrides,
      });
      return { desktopApi, state };
    }

    /** Reload the list for an unrelated reason, as another switch does. */
    async function reloadFromElsewhere(): Promise<void> {
      fireEvent.click(screen.getByRole("switch", { name: "Enable Datadog" }));
      await settleReveal();
    }

    /** A reveal lands an effect or two after the row does; let it. */
    async function settleReveal(): Promise<void> {
      for (let tick = 0; tick < 3; tick += 1) {
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 0));
        });
      }
    }

    function boatRow(): HTMLElement | null {
      return document.querySelector<HTMLElement>("[data-connection-id='builtin:boat']");
    }

    // Set up, the row leaves Suggested for its place in Installed, far above.
    // The key form vanished and the pane stayed put, so nothing on screen said
    // where Boat went.
    it("follows Boat up into Installed and lands on its Enabled switch", async () => {
      const { desktopApi } = boatApi();
      render(<PluginsSettings desktopApi={desktopApi} snapshot={createSnapshot()} />);

      fireEvent.change(await screen.findByLabelText("Boat API key"), {
        target: { value: "boat_fixturekey123" },
      });
      fireEvent.click(screen.getByRole("button", { name: "Connect with key" }));

      const row = await waitFor(() => {
        const element = boatRow();
        expect(element).toHaveClass("settings-mcp-row--revealed");
        return element!;
      });
      expect(scrolled).toContain(row);
      expect(document.activeElement).toBe(
        within(row).getByRole("switch", { name: "Enable Boat" }),
      );
      expect(
        screen.getByText(/Turn on Enabled to let threads use it\./),
      ).toBeInTheDocument();
    });

    it("leaves the pane alone when a row it was not asked about sets itself up", async () => {
      const { desktopApi, state } = boatApi();
      render(<PluginsSettings desktopApi={desktopApi} snapshot={createSnapshot()} />);
      await screen.findByLabelText("Boat API key");

      // Set up somewhere else, then picked up by a reload this pane made for
      // its own reasons.
      state.connected = true;
      fireEvent.click(screen.getByRole("switch", { name: "Enable Datadog" }));
      await waitFor(() => {
        expect(screen.getByRole("switch", { name: "Enable Boat" })).toBeInTheDocument();
      });
      await settleReveal();
      expect(boatRow()).not.toHaveClass("settings-mcp-row--revealed");
      expect(scrolled).not.toContain(boatRow());
    });

    // A rejected key ends the setup started here. Boat set up some other way
    // later must not pull the pane, and focus, away from what is open then.
    it("lets go of a setup that failed", async () => {
      const { desktopApi, state } = boatApi({
        connectBoat: vi.fn(async () => {
          throw new Error("Boat rejected that key.");
        }),
      });
      render(<PluginsSettings desktopApi={desktopApi} snapshot={createSnapshot()} />);

      fireEvent.change(await screen.findByLabelText("Boat API key"), {
        target: { value: "boat_fixturekey123" },
      });
      fireEvent.click(screen.getByRole("button", { name: "Connect with key" }));
      expect(await screen.findByText("Boat rejected that key.")).toBeInTheDocument();

      state.connected = true;
      fireEvent.click(screen.getByRole("switch", { name: "Enable Datadog" }));
      await waitFor(() => {
        expect(screen.getByRole("switch", { name: "Enable Boat" })).toBeInTheDocument();
      });
      await settleReveal();
      expect(boatRow()).not.toHaveClass("settings-mcp-row--revealed");
      expect(scrolled).not.toContain(boatRow());
    });

    it("follows a browser sign-in that completes", async () => {
      const { desktopApi, state } = boatApi();
      state.cli = true;
      render(<PluginsSettings desktopApi={desktopApi} snapshot={createSnapshot()} />);

      fireEvent.click(await screen.findByRole("button", { name: "Sign in with GitHub" }));
      expect(await screen.findByText("ABCD-1234")).toBeInTheDocument();

      state.signIn = undefined;
      state.connected = true;
      await reloadFromElsewhere();
      await waitFor(() => expect(boatRow()).toHaveClass("settings-mcp-row--revealed"));
      expect(scrolled).toContain(boatRow());
    });

    // Starting a browser sign-in only fetches the code, so its promise
    // resolves long before the sign-in can fail. Found by modeling the
    // follow: a failed or cancelled sign-in kept Boat followed, and Boat set
    // up later from another window pulled this pane to it.
    it.each([
      ["fails", { state: "failed", error: "Boat sign-in expired." } as const],
      ["is cancelled", undefined],
    ])("lets go of a browser sign-in that %s", async (_label, ended) => {
      const { desktopApi, state } = boatApi();
      state.cli = true;
      render(<PluginsSettings desktopApi={desktopApi} snapshot={createSnapshot()} />);

      fireEvent.click(await screen.findByRole("button", { name: "Sign in with GitHub" }));
      expect(await screen.findByText("ABCD-1234")).toBeInTheDocument();

      state.signIn = ended;
      await reloadFromElsewhere();
      expect(screen.queryByText("ABCD-1234")).not.toBeInTheDocument();

      state.signIn = undefined;
      state.connected = true;
      await reloadFromElsewhere();
      expect(screen.getByRole("switch", { name: "Enable Boat" })).toBeInTheDocument();
      expect(boatRow()).not.toHaveClass("settings-mcp-row--revealed");
      expect(scrolled).not.toContain(boatRow());
    });
  });

  it("offers GitHub for its hosted URL, then tests and adds it with the defaults", async () => {
    const desktopApi = githubApi();
    render(<PluginsSettings desktopApi={desktopApi} snapshot={createSnapshot()} />);

    await openCustomServerForm();
    const addForm = screen.getByRole("form", { name: "Add MCP server" });
    const server = within(addForm).getByLabelText("Server");
    fireEvent.change(server, { target: { value: "https://api.githubcopilot.com/mcp/" } });
    fireEvent.blur(server);
    expect(await within(addForm).findByText(
      "GitHub\u2019s server is built in and uses your GitHub sign-in.",
    )).toBeInTheDocument();
    // The forward action names the built-in setup instead of a dead end.
    fireEvent.click(within(addForm).getByRole("button", { name: "Set up GitHub" }));

    // The store opens on GitHub's form, and the Add server card folds away.
    const setup = within(await screen.findByRole("dialog", { name: "GitHub" }))
      .getByRole("form", { name: "Set up GitHub" });
    expect(within(setup).getByPlaceholderText("GitHub")).toHaveFocus();
    expect(screen.queryByRole("form", { name: "Add MCP server" })).not.toBeInTheDocument();
    expect(await screen.findByText("Signed in as @octo-dev")).toBeInTheDocument();
    expect(desktopApi.inspectGithubMcpSetup).toHaveBeenCalledTimes(1);
    const account = screen.getByRole("radio", { name: /GitHub CLI sign-in/ });
    expect(account).toHaveAttribute("aria-checked", "true");
    expect(screen.getByRole("radio", { name: /GitHub-hosted/ })).toHaveAttribute("aria-checked", "true");
    const pressed = screen.getAllByRole("button", { pressed: true }).map((button) => button.textContent);
    expect(pressed).toEqual(["context", "repos", "issues", "users"]);
    expect(screen.getByRole("button", { name: /pull_requests/ })).toHaveAttribute("aria-pressed", "false");
    expect(screen.getByRole("switch", { name: "Workflow skills" })).toHaveAttribute("aria-checked", "true");
    expect(screen.getByRole("switch", { name: "Read-only" })).toHaveAttribute("aria-checked", "false");

    // The projects toolset needs a scope gh's default login lacks.
    fireEvent.click(screen.getByRole("button", { name: "projects" }));
    expect(screen.getByText(/gh auth refresh -s project/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "projects" }));

    fireEvent.click(screen.getByRole("button", { name: "Test" }));
    expect(await screen.findByText(/Read 52 tools and 14 skills, then disconnected/)).toBeInTheDocument();
    expect(desktopApi.testGithubMcpConnection).toHaveBeenCalledWith({
      github: {
        account: "gh_cli",
        server: "hosted",
        toolsets: ["context", "repos", "issues", "users"],
        readOnly: false,
        skills: true,
      },
    });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    await waitFor(() => expect(desktopApi.createMcpConnection).toHaveBeenCalledWith({
      displayName: "GitHub",
      github: {
        account: "gh_cli",
        server: "hosted",
        toolsets: ["context", "repos", "issues", "users"],
        readOnly: false,
        skills: true,
      },
    }));
  });

  it("toggles GitHub MCP artifact preview feature flags and hints when pull_requests toolset is off", async () => {
    const desktopApi = githubApi();
    render(<PluginsSettings desktopApi={desktopApi} snapshot={createSnapshot()} />);
    fireEvent.click(await screen.findByRole("button", { name: "Set up GitHub" }));
    await screen.findByText("Signed in as @octo-dev");

    const prArtifactsSwitch = screen.getByRole("switch", { name: "Pull request artifacts" });
    const issueArtifactsSwitch = screen.getByRole("switch", { name: "Issue artifacts" });
    expect(prArtifactsSwitch).toHaveAttribute("aria-checked", "false");
    expect(issueArtifactsSwitch).toHaveAttribute("aria-checked", "false");
    expect(screen.getByText(/Requires the pull_requests toolset above/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /pull_requests/ }));
    expect(screen.queryByText(/Requires the pull_requests toolset above/)).not.toBeInTheDocument();

    fireEvent.click(prArtifactsSwitch);
    fireEvent.click(issueArtifactsSwitch);
    expect(prArtifactsSwitch).toHaveAttribute("aria-checked", "true");
    expect(issueArtifactsSwitch).toHaveAttribute("aria-checked", "true");

    fireEvent.click(screen.getByRole("button", { name: "Test" }));
    expect(await screen.findByText(/Read 52 tools and 14 skills, then disconnected/)).toBeInTheDocument();
    expect(desktopApi.testGithubMcpConnection).toHaveBeenCalledWith({
      github: {
        account: "gh_cli",
        server: "hosted",
        toolsets: ["context", "repos", "issues", "users", "pull_requests"],
        readOnly: false,
        skills: true,
        pullRequestArtifacts: true,
        issueArtifacts: true,
      },
    });

    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    await waitFor(() => expect(desktopApi.createMcpConnection).toHaveBeenCalledWith({
      displayName: "GitHub",
      github: {
        account: "gh_cli",
        server: "hosted",
        toolsets: ["context", "repos", "issues", "users", "pull_requests"],
        readOnly: false,
        skills: true,
        pullRequestArtifacts: true,
        issueArtifacts: true,
      },
    }));
  });

  it("names the fix for a signed-out CLI and keeps a pasted token out of everything but the request", async () => {
    const desktopApi = githubApi({
      inspectGithubMcpSetup: vi.fn().mockResolvedValue({ cli: { source: "gh_cli", state: "signed_out" } }),
      testGithubMcpConnection: vi.fn().mockResolvedValue({
        ok: false,
        problem: "account",
        message: "GitHub rejected the token (401). It may have expired or been revoked. Paste a new one.",
        account: { source: "token", state: "rejected" },
      }),
    });
    render(<PluginsSettings desktopApi={desktopApi} snapshot={createSnapshot()} />);
    fireEvent.click(await screen.findByRole("button", { name: "Set up GitHub" }));

    expect(await screen.findByText("Not signed in")).toBeInTheDocument();
    expect(screen.getByText(/gh is installed but not signed in to github\.com/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Check again" }));
    await waitFor(() => expect(desktopApi.inspectGithubMcpSetup).toHaveBeenCalledTimes(2));

    // Arrow keys move the choice, as in a radio group.
    const cli = screen.getByRole("radio", { name: /GitHub CLI sign-in/ });
    cli.focus();
    fireEvent.keyDown(cli, { key: "ArrowDown" });
    const token = screen.getByRole("radio", { name: /Personal access token/ });
    expect(token).toHaveAttribute("aria-checked", "true");
    expect(token).toHaveFocus();
    expect(screen.getByRole("button", { name: "Test" })).toBeDisabled();

    fireEvent.change(screen.getByLabelText("Personal access token"), { target: { value: " ghp_pasted " } });
    fireEvent.click(screen.getByRole("button", { name: "Test" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("GitHub rejected the token (401).");
    expect(desktopApi.testGithubMcpConnection).toHaveBeenCalledWith({
      github: expect.objectContaining({ account: "token", token: "ghp_pasted" }),
    });
    expect(desktopApi.createMcpConnection).not.toHaveBeenCalled();
  });

  it("shows GitHub Enterprise under Suggested with cached gh hosts and lets the user add a GHE.com tenant", async () => {
    writeCachedGithubEnterpriseHosts(["acme.ghe.com", "github.acme.com"]);
    const desktopApi = githubApi({
      listMcpConnections: vi.fn().mockResolvedValue({
        connections: [githubConnection()],
      }),
      inspectGithubMcpSetup: vi.fn().mockResolvedValue({
        cli: { source: "gh_cli", state: "ready", login: "slee_acme", scopes: ["repo", "read:org"] },
        enterpriseHosts: [
          { host: "acme.ghe.com", deployment: "tenant", login: "slee_acme", accounts: ["slee_acme"] },
          { host: "github.acme.com", deployment: "server", login: "slee", accounts: ["slee"] },
        ],
        discovery: "ready",
      }),
      testGithubMcpConnection: vi.fn().mockResolvedValue({
        ok: true,
        account: { source: "gh_cli", state: "ready", login: "slee_acme", scopes: ["repo", "read:org"] },
        toolCount: 41,
        skillCount: 6,
        elapsedMs: 120,
      }),
      createMcpConnection: vi.fn().mockResolvedValue({
        connection: {
          ...githubConnection(),
          id: "github-acme-ghe",
          displayName: "GitHub · acme.ghe.com",
          github: {
            host: "acme.ghe.com",
            account: "gh_cli",
            server: "hosted",
            toolsets: ["context", "repos", "issues", "users"],
            readOnly: false,
            skills: true,
          },
        },
      }),
    });
    render(<PluginsSettings desktopApi={desktopApi} snapshot={createSnapshot()} />);

    const addGhe = await screen.findByRole("button", { name: "Add GitHub Enterprise" });
    expect(screen.queryByRole("button", { name: "Set up GitHub" })).not.toBeInTheDocument();
    // Only the Enterprise action row remains under Suggested, so "not set up yet" hides.
    expect(screen.queryByText("not set up yet")).not.toBeInTheDocument();
    expect(screen.getByText(/is signed in to/)).toHaveTextContent("gh is signed in to acme.ghe.com and github.acme.com");
    expect(desktopApi.inspectGithubMcpSetup).not.toHaveBeenCalled();

    fireEvent.click(addGhe);
    const dialog = screen.getByRole("dialog", { name: "GitHub Enterprise" });
    const form = within(dialog).getByRole("form", { name: "Set up GitHub Enterprise" });

    // Default choice picks the first discovered unadded host (acme.ghe.com).
    const tenantHost = await within(form).findByRole("radio", { name: /acme\.ghe\.com/ });
    await waitFor(() => expect(tenantHost).toHaveAttribute("aria-checked", "true"));
    expect(within(form).getByRole("radio", { name: /GitHub-hosted/ })).toHaveTextContent("copilot-api.acme.ghe.com");

    fireEvent.click(within(form).getByRole("button", { name: "Test" }));
    expect(await within(form).findByText(/Signed in to acme\.ghe\.com as @slee_acme\. Read 41 tools and 6 skills/)).toBeInTheDocument();
    expect(desktopApi.testGithubMcpConnection).toHaveBeenCalledWith({
      github: expect.objectContaining({ host: "acme.ghe.com", account: "gh_cli", server: "hosted" }),
    });

    fireEvent.click(within(form).getByRole("button", { name: "Add" }));
    await waitFor(() => expect(desktopApi.createMcpConnection).toHaveBeenCalledWith({
      displayName: "GitHub · acme.ghe.com",
      github: expect.objectContaining({ host: "acme.ghe.com", account: "gh_cli", server: "hosted" }),
    }));
  });

  it("shows a fixed local server card for self-hosted Enterprise Server and handles missing github-mcp-server", async () => {
    const inspectGithubMcpSetup = vi.fn().mockImplementation(async (request?: { host?: string; discoverOnly?: boolean }) => ({
      ...(request?.discoverOnly
        ? {}
        : { cli: { source: "gh_cli" as const, state: "ready" as const, login: "slee", scopes: ["repo"] } }),
      enterpriseHosts: [],
      discovery: "ready" as const,
    }));
    const desktopApi = githubApi({ inspectGithubMcpSetup });
    render(<PluginsSettings desktopApi={desktopApi} snapshot={createSnapshot()} />);

    fireEvent.click(await screen.findByRole("button", { name: "Add GitHub Enterprise" }));
    const dialog = screen.getByRole("dialog", { name: "GitHub Enterprise" });
    const form = within(dialog).getByRole("form", { name: "Set up GitHub Enterprise" });

    // Before a host is chosen, Enterprise setup uses discoverOnly and hides Account/Server/footer
    // so github.com details never leak into the Enterprise form.
    await waitFor(() => expect(inspectGithubMcpSetup).toHaveBeenCalledWith({ discoverOnly: true }));
    expect(within(form).getByText("Choose a host to see the account and server options.")).toBeInTheDocument();
    expect(within(form).queryByText("api.githubcopilot.com")).not.toBeInTheDocument();
    expect(within(form).queryByText(/Signed in as/)).not.toBeInTheDocument();

    // Empty host disables Test until a valid Enterprise host is chosen.
    expect(within(form).getByRole("button", { name: "Test" })).toBeDisabled();

    // Rapid partial keystrokes do NOT trigger inspect for partial hosts (`github.a`, `github.ac`).
    const hostInput = within(form).getByRole("textbox", { name: "Host" });
    inspectGithubMcpSetup.mockClear();
    fireEvent.change(hostInput, { target: { value: "github.a" } });
    fireEvent.change(hostInput, { target: { value: "github.ac" } });
    fireEvent.change(hostInput, { target: { value: "github.acme.com" } });
    expect(inspectGithubMcpSetup).not.toHaveBeenCalled();

    // Pressing Enter during the debounce commits the typed host without submitting stale host state.
    fireEvent.keyDown(hostInput, { key: "Enter" });
    expect(desktopApi.testGithubMcpConnection).not.toHaveBeenCalled();
    await waitFor(() => expect(inspectGithubMcpSetup).toHaveBeenCalledWith({ host: "github.acme.com" }));
    expect(inspectGithubMcpSetup).toHaveBeenCalledTimes(1);
    expect(within(form).getByRole("button", { name: "Test" })).toBeEnabled();
    expect(within(form).queryByRole("radiogroup", { name: "Server" })).not.toBeInTheDocument();
    expect(within(form).getByText(/GitHub hosts MCP servers for github\.com and GHE\.com tenants only/)).toBeInTheDocument();
    expect(await within(form).findByText(/Enterprise Server needs/)).toBeInTheDocument();

    // Expanding "Use a copy at another path" reveals the Program input.
    fireEvent.click(within(form).getByRole("button", { name: "Use a copy at another path" }));
    expect(within(form).getByLabelText("Program")).toBeInTheDocument();

    // A host with an explicit port switches to Personal access token and disables GitHub CLI sign-in.
    fireEvent.change(hostInput, { target: { value: "git.acme.internal:8443" } });
    fireEvent.blur(hostInput);
    const cliRadio = await within(form).findByRole("radio", { name: /GitHub CLI sign-in/ });
    expect(cliRadio).toBeDisabled();
    expect(within(form).getByRole("radio", { name: /Personal access token/ })).toHaveAttribute("aria-checked", "true");

    // Typing github.com + blur flags public GitHub and offers switching to the public GitHub view.
    fireEvent.change(hostInput, { target: { value: "github.com" } });
    fireEvent.blur(hostInput);
    fireEvent.click(await within(form).findByRole("button", { name: "Set up GitHub instead" }));
    const publicDialog = screen.getByRole("dialog", { name: "GitHub" });
    expect(await within(publicDialog).findByText("Signed in as @slee")).toBeInTheDocument();
  });

  it("clears CLI status to Checking… while switching Enterprise hosts and avoids double Copy prefixes or redundant row host meta", async () => {
    let resolveSecondInspect!: (value: {
      cli: { source: "gh_cli"; state: "signed_out" };
      enterpriseHosts: Array<{ host: string; deployment: "tenant" | "server"; login: string; accounts: string[] }>;
      discovery: "ready";
    }) => void;
    const discovered = [
      { host: "acme.ghe.com", deployment: "tenant" as const, login: "slee_acme", accounts: ["slee_acme"] },
      { host: "github.acme.com", deployment: "server" as const, login: "slee", accounts: ["slee"] },
    ];
    const inspectGithubMcpSetup = vi.fn().mockImplementation((request?: { host?: string; discoverOnly?: boolean }) => {
      if (request?.discoverOnly) {
        return Promise.resolve({ enterpriseHosts: discovered, discovery: "ready" as const });
      }
      if (request?.host === "github.acme.com") {
        return new Promise((resolve) => {
          resolveSecondInspect = resolve;
        });
      }
      return Promise.resolve({
        cli: { source: "gh_cli" as const, state: "ready" as const, login: "slee_acme", scopes: ["repo"] },
        enterpriseHosts: discovered,
        discovery: "ready" as const,
      });
    });

    const desktopApi = githubApi({
      listMcpConnections: vi.fn().mockResolvedValue({
        connections: [
          {
            ...githubConnection(),
            id: "ghes-default-name",
            displayName: "GitHub · github.acme.com",
            configured: false,
            github: {
              host: "github.acme.com",
              account: "gh_cli",
              server: "local",
              toolsets: ["context", "repos", "issues", "users"],
              readOnly: false,
              skills: false,
            },
            githubAccount: { source: "gh_cli", state: "signed_out" },
          },
          {
            ...githubConnection(),
            id: "tenant-custom-name",
            displayName: "Acme GitHub",
            github: {
              host: "acme.ghe.com",
              account: "gh_cli",
              server: "hosted",
              toolsets: ["context", "repos", "issues", "users"],
              readOnly: false,
              skills: true,
            },
            githubAccount: { source: "gh_cli", state: "ready", login: "slee_acme" },
          },
        ],
      }),
      inspectGithubMcpSetup,
    });

    render(<PluginsSettings desktopApi={desktopApi} snapshot={createSnapshot()} />);

    // Default-named row omits redundant host in meta; custom-named row keeps host in meta.
    const defaultRow = (await screen.findByText("GitHub · github.acme.com")).closest<HTMLElement>(".settings-mcp-row")!;
    expect(defaultRow.querySelector(".settings-mcp-row__meta")).toHaveTextContent("on this computer");
    expect(defaultRow.querySelector(".settings-mcp-row__meta code")).toBeNull();
    // Copy button label does not double-prefix "Copy Copy ...".
    expect(within(defaultRow).getByRole("button", { name: "Copy sign-in command for github.acme.com" })).toBeInTheDocument();

    const customRow = screen.getByText("Acme GitHub").closest<HTMLElement>(".settings-mcp-row")!;
    expect(customRow.querySelector(".settings-mcp-row__meta code")).toHaveTextContent("acme.ghe.com");

    // Open Enterprise modal and switch from acme.ghe.com to github.acme.com while inspect is pending.
    fireEvent.click(screen.getByRole("button", { name: "Add GitHub Enterprise" }));
    const dialog = screen.getByRole("dialog", { name: "GitHub Enterprise" });
    const hostGroup = await within(dialog).findByRole("radiogroup", { name: /^Host/ });
    // Both discovered hosts are already added, so Another host starts selected with aria-label "Another host".
    await waitFor(() => expect(within(dialog).getByRole("textbox", { name: "Another host" })).toBeInTheDocument());

    fireEvent.click(within(hostGroup).getByRole("radio", { name: /acme\.ghe\.com/ }));
    expect(await within(dialog).findByText("Signed in as @slee_acme")).toBeInTheDocument();

    // Switching to Another host (empty) and then re-selecting acme.ghe.com must re-inspect
    // and settle instead of hanging permanently on "Checking…".
    fireEvent.click(within(hostGroup).getByRole("radio", { name: /Another host/ }));
    expect(within(dialog).getByText("Choose a host to see the account and server options.")).toBeInTheDocument();
    fireEvent.click(within(hostGroup).getByRole("radio", { name: /acme\.ghe\.com/ }));
    expect(await within(dialog).findByText("Signed in as @slee_acme")).toBeInTheDocument();

    fireEvent.click(within(hostGroup).getByRole("radio", { name: /github\.acme\.com/ }));
    expect(within(dialog).getByRole("radio", { name: /GitHub CLI sign-in/ })).toHaveTextContent("Checking…");
    expect(within(dialog).queryByText("Couldn't check")).not.toBeInTheDocument();

    resolveSecondInspect({
      cli: { source: "gh_cli", state: "signed_out" },
      enterpriseHosts: discovered,
      discovery: "ready",
    });
    expect(await within(dialog).findByRole("button", { name: "Copy sign-in command for github.acme.com" })).toBeInTheDocument();

    // Closing Enterprise modal and switching between two Edit dialogs clears stale githubInspect.cli.
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    await openRowDrawers();
    fireEvent.click(within(customRow).getByRole("button", { name: "Edit" }));
    const editTenant = screen.getByRole("dialog", { name: /Edit/ });
    expect(await within(editTenant).findByText("Signed in as @slee_acme")).toBeInTheDocument();
    fireEvent.click(within(editTenant).getByRole("button", { name: "Cancel" }));

    fireEvent.click(within(defaultRow).getByRole("button", { name: "Edit" }));
    const editGhes = screen.getByRole("dialog", { name: /Edit/ });
    expect(within(editGhes).getByRole("radio", { name: /GitHub CLI sign-in/ })).toHaveTextContent("Checking…");
    expect(within(editGhes).queryByText("Signed in as @slee_acme")).not.toBeInTheDocument();
    resolveSecondInspect({
      cli: { source: "gh_cli", state: "signed_out" },
      enterpriseHosts: discovered,
      discovery: "ready",
    });
    expect(await within(editGhes).findByRole("button", { name: "Copy sign-in command for github.acme.com" })).toBeInTheDocument();
  });

  it("hands off a probed GHE.com tenant URL from Custom server into GitHub Enterprise setup", async () => {
    const desktopApi = githubApi({
      probeMcpConnection: vi.fn().mockResolvedValue({
        ok: false,
        problem: "github_server",
        githubHost: "acme.ghe.com",
        message: "That is GitHub's MCP server for acme.ghe.com. Set it up as GitHub Enterprise, which signs in with gh for acme.ghe.com or a token.",
      }),
      inspectGithubMcpSetup: vi.fn().mockResolvedValue({
        cli: { source: "gh_cli", state: "ready", login: "slee_acme", scopes: ["repo"] },
        enterpriseHosts: [],
        discovery: "ready",
      }),
    });
    render(<PluginsSettings desktopApi={desktopApi} snapshot={createSnapshot()} />);

    await openCustomServerForm();
    const addForm = screen.getByRole("form", { name: "Add MCP server" });
    const server = within(addForm).getByLabelText("Server");
    fireEvent.change(server, { target: { value: "https://copilot-api.acme.ghe.com/mcp" } });
    fireEvent.blur(server);

    const handoff = await within(addForm).findByRole("button", { name: "Set up GitHub Enterprise" });
    fireEvent.click(handoff);

    const gheDialog = await screen.findByRole("dialog", { name: "GitHub Enterprise" });
    expect(within(gheDialog).getByRole("textbox", { name: "Host" })).toHaveValue("acme.ghe.com");
    expect(within(gheDialog).getByRole("radio", { name: /GitHub-hosted/ })).toHaveAttribute("aria-checked", "true");
    expect(await within(gheDialog).findByText("Signed in as @slee_acme")).toBeInTheDocument();
  });

  it("shows read-only host in Edit dialog and forces GHES edit to local server", async () => {
    const desktopApi = githubApi({
      listMcpConnections: vi.fn().mockResolvedValue({
        connections: [
          {
            ...githubConnection(),
            id: "ghes-1",
            displayName: "GitHub · github.acme.com",
            configured: false,
            githubSetupProblem: "needs_local_server",
            github: {
              host: "github.acme.com",
              account: "gh_cli",
              server: "hosted",
              toolsets: ["context", "repos", "issues", "users"],
              readOnly: false,
              skills: true,
            },
          },
        ],
      }),
      inspectGithubMcpSetup: vi.fn().mockResolvedValue({
        cli: { source: "gh_cli", state: "ready", login: "slee", scopes: ["repo"] },
        localCommand: "/opt/homebrew/bin/github-mcp-server",
        enterpriseHosts: [],
        discovery: "ready",
      }),
    });
    render(<PluginsSettings desktopApi={desktopApi} snapshot={createSnapshot()} />);

    expect(await screen.findByText("Needs a local server")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    const editDialog = screen.getByRole("dialog", { name: /Edit/ });
    const fixedHost = editDialog.querySelector(".settings-github-fixedhost") as HTMLElement;
    expect(fixedHost).not.toBeNull();
    expect(within(fixedHost).getByText("github.acme.com")).toBeInTheDocument();
    expect(within(fixedHost).getByText("Enterprise Server")).toBeInTheDocument();
    expect(within(editDialog).getByText("A connection keeps its host. To use another, add a new connection.")).toBeInTheDocument();
    expect(await within(editDialog).findByText("Signed in as @slee")).toBeInTheDocument();
  });
});

describe("inspectRemoteHeaderRow", () => {
  it("recognizes valid ${ENV_VAR} header references without flagging them as doc placeholders", () => {
    const rows = [
      { key: "h1", name: "X-Tenant", value: "${ACME_TENANT:-default}", secret: false, stored: false },
      { key: "h2", name: "Authorization", value: "Bearer ${ACME_API_KEY}", secret: false, stored: false },
      { key: "h3", name: "X-Org", value: "${env:ACME_ORG}", secret: false, stored: false },
    ];
    expect(inspectRemoteHeaderRow(rows[0]!, rows)).toEqual({
      kind: "env_ref",
      varName: "ACME_TENANT",
      defaultValue: "default",
    });
    expect(inspectRemoteHeaderRow(rows[1]!, rows)).toEqual({
      kind: "env_ref",
      varName: "ACME_API_KEY",
    });
    expect(inspectRemoteHeaderRow(rows[2]!, rows)).toEqual({
      kind: "env_ref",
      varName: "ACME_ORG",
    });
    expect(hasFlaggedRemoteHeaders(rows)).toBe(false);
  });

  it("still flags doc placeholder tokens and placeholder env var names", () => {
    const rows = [
      { key: "p1", name: "Authorization", value: "Bearer ${YOUR_API_KEY}", secret: true, stored: false },
      { key: "p2", name: "X-Tenant", value: "${ACME_TENANT:-<YOUR_TENANT>}", secret: false, stored: false },
      { key: "p3", name: "X-Api-Key", value: "<YOUR_TOKEN>", secret: true, stored: false },
    ];
    expect(inspectRemoteHeaderRow(rows[0]!, rows)).toEqual({
      kind: "placeholder",
      hasBearerPrefix: true,
    });
    expect(inspectRemoteHeaderRow(rows[1]!, rows)).toEqual({
      kind: "placeholder",
      hasBearerPrefix: false,
    });
    expect(inspectRemoteHeaderRow(rows[2]!, rows)).toEqual({
      kind: "placeholder",
      hasBearerPrefix: false,
    });
    expect(hasFlaggedRemoteHeaders(rows)).toBe(true);
  });

  it("never reports env_ref expansion for secret HTTP headers containing ${...}", () => {
    const rows = [
      { key: "s1", name: "Authorization", value: "Bearer tok_${foo}_bar", secret: true, stored: false },
      { key: "s2", name: "X-Api-Key", value: "${ACME_KEY}", secret: true, stored: false, secretPinned: true },
    ];
    expect(inspectRemoteHeaderRow(rows[0]!, rows)).toBeUndefined();
    expect(inspectRemoteHeaderRow(rows[1]!, rows)).toBeUndefined();
    expect(hasFlaggedRemoteHeaders(rows)).toBe(false);
  });
});

describe("Remote MCP gateway UI review regressions", () => {
  it("asks for a key after a 401 without stealing focus, re-probes on its own, and will not save past an issuer pin", async () => {
    const probeMcpConnection = vi.fn()
      .mockResolvedValueOnce({
        ok: true,
        serverUrl: "https://mcp.acme.example/mcp",
        authMode: "none",
        requiresHeaders: true,
        httpStatus: 401,
      })
      .mockResolvedValueOnce({
        ok: true,
        serverUrl: "https://mcp.acme.example/mcp",
        authMode: "oauth",
        issuer: "https://accounts.google.com",
      })
      .mockResolvedValueOnce({
        ok: true,
        serverUrl: "https://mcp.acme.example/mcp",
        authMode: "oauth",
        issuer: "https://accounts.google.com",
      });
    const createMcpConnection = vi.fn();
    const desktopApi = {
      listMcpConnections: vi.fn().mockResolvedValue({ connections: [] }),
      probeMcpConnection,
      createMcpConnection,
      onMcpConnectionsChanged: () => () => undefined,
    } as unknown as DesktopApi;

    render(<PluginsSettings desktopApi={desktopApi} snapshot={createSnapshot()} />);
    await openCustomServerForm();
    const form = screen.getByRole("form", { name: "Add MCP server" });
    const nameInput = within(form).getByLabelText("Name");
    const server = within(form).getByLabelText("Server");
    fireEvent.change(nameInput, { target: { value: "Acme" } });
    fireEvent.change(server, { target: { value: "https://mcp.acme.example/mcp" } });
    fireEvent.blur(server);

    // A 401 with no OAuth offer opens the headers with an Authorization row
    // and focuses its value once; typing in Name afterwards keeps focus.
    const authValueInput = await within(form).findByLabelText("Authorization value");
    await waitFor(() => expect(authValueInput).toHaveFocus());
    expect(within(form).getByText(/Answered 401 and offers no OAuth sign-in/)).toBeInTheDocument();
    nameInput.focus();
    fireEvent.change(nameInput, { target: { value: "Acme Renamed" } });
    expect(nameInput).toHaveFocus();
    // The empty `Bearer ` it put in is not a key: nothing re-probes with it.
    expect(probeMcpConnection).toHaveBeenCalledTimes(1);

    // Pasting the key checks the address again, without a Check button.
    fireEvent.change(authValueInput, { target: { value: "Bearer key-1" } });
    await waitFor(() => expect(probeMcpConnection).toHaveBeenCalledTimes(2));
    expect(probeMcpConnection).toHaveBeenLastCalledWith({
      serverUrl: "https://mcp.acme.example/mcp",
      headers: [{ name: "Authorization", secret: true, value: "Bearer key-1" }],
    });

    // A client secret bound for a third-party sign-in site needs an explicit
    // pin. The primary does not save past it; Pin re-probes.
    fireEvent.click(within(form).getByRole("button", { name: /Custom OAuth client/i }));
    fireEvent.change(within(form).getByLabelText("Client ID"), { target: { value: "cid-1" } });
    fireEvent.change(within(form).getByLabelText(/Client secret/i), { target: { value: "csecret-1" } });
    expect(await within(form).findByText("Signs in at accounts.google.com, a different site.")).toBeInTheDocument();
    fireEvent.click(within(form).getByRole("button", { name: "Add & sign in" }));
    await act(async () => undefined);
    expect(createMcpConnection).not.toHaveBeenCalled();
    fireEvent.click(within(form).getByRole("button", { name: "Pin accounts.google.com" }));
    await waitFor(() => expect(probeMcpConnection).toHaveBeenCalledTimes(3));
    expect(createMcpConnection).not.toHaveBeenCalled();
  });

  it("hides Custom OAuth client fields in Edit modal for authMode none connections", async () => {
    const headerConn: McpConnectionStatus = {
      id: "acme-header",
      displayName: "Acme Header",
      kind: "remote",
      serverUrl: "https://mcp.acme.example/mcp",
      authMode: "none",
      enabled: true,
      configured: true,
      state: "ready",
      headers: [{ name: "X-API-Key", secret: true }],
      autoReauthorize: false,
      selectForNewThreads: false,
      toolApproval: "prompt",
      createdAt: 1,
      updatedAt: 1,
    };
    const oauthConn: McpConnectionStatus = {
      id: "acme-oauth",
      displayName: "Acme OAuth",
      kind: "remote",
      serverUrl: "https://oauth.acme.example/mcp",
      authMode: "oauth",
      enabled: true,
      configured: true,
      state: "ready",
      autoReauthorize: false,
      selectForNewThreads: false,
      toolApproval: "prompt",
      createdAt: 1,
      updatedAt: 1,
    };
    const desktopApi = {
      listMcpConnections: vi.fn().mockResolvedValue({ connections: [headerConn, oauthConn] }),
      onMcpConnectionsChanged: () => () => undefined,
    } as unknown as DesktopApi;

    render(<PluginsSettings desktopApi={desktopApi} snapshot={createSnapshot()} />);
    const headerRow = (await screen.findByText("Acme Header")).closest<HTMLElement>(".settings-mcp-row")!;
    await openRowDrawers();
    fireEvent.click(within(headerRow).getByRole("button", { name: "Edit" }));
    const headerDialog = await screen.findByRole("dialog", { name: "Edit connection" });
    expect(within(headerDialog).queryByRole("button", { name: /Custom OAuth client/i })).not.toBeInTheDocument();
    fireEvent.click(within(headerDialog).getByRole("button", { name: "Cancel" }));

    const oauthRow = (await screen.findByText("Acme OAuth")).closest<HTMLElement>(".settings-mcp-row")!;
    fireEvent.click(within(oauthRow).getByRole("button", { name: "Edit" }));
    const oauthDialog = await screen.findByRole("dialog", { name: "Edit connection" });
    expect(within(oauthDialog).getByRole("button", { name: /Custom OAuth client/i })).toBeInTheDocument();
  });

  it("shares one MutationObserver across many McpServerIconBadge instances and creates none for monograms", () => {
    const originalObserver = globalThis.MutationObserver;
    let observerCount = 0;
    class CountingMutationObserver {
      observe = vi.fn();
      disconnect = vi.fn();
      takeRecords = vi.fn(() => []);
      constructor(_cb: MutationCallback) {
        observerCount += 1;
      }
    }
    vi.stubGlobal("MutationObserver", CountingMutationObserver);
    try {
      // 15 monogram badges without iconDataUrl create 0 theme observers.
      const monogramView = render(
        <>
          {Array.from({ length: 15 }, (_, idx) => (
            <McpServerIconBadge key={idx} displayName={`Server ${idx}`} />
          ))}
        </>,
      );
      expect(observerCount).toBe(0);
      monogramView.unmount();

      // 20 image icon badges share a single document theme MutationObserver.
      const iconView = render(
        <>
          {Array.from({ length: 20 }, (_, idx) => (
            <McpServerIconBadge
              key={idx}
              displayName={`Icon Server ${idx}`}
              iconDataUrl={`data:image/png;base64,iVBORw0KGgo=${idx}`}
            />
          ))}
        </>,
      );
      expect(observerCount).toBe(1);
      iconView.unmount();
    } finally {
      vi.stubGlobal("MutationObserver", originalObserver);
    }
  });
});

describe("PluginsSettings with no connections set up", () => {
  function candidate(
    overrides: Partial<AgentMcpImportCandidate> & Pick<AgentMcpImportCandidate, "importId" | "sourceLabel">,
  ): AgentMcpImportCandidate {
    return {
      sourceId: overrides.sourceLabel === "Codex" ? "codex" : "claude-code",
      scope: "user",
      configPath: "/Users/operator/.agent/config.json",
      serverName: "linear",
      suggestedName: "Linear",
      kind: "remote",
      serverUrl: "https://mcp.linear.example/mcp",
      secretCount: 0,
      hasPlaceholders: false,
      canDirectImport: true,
      conflict: "none",
      warnings: [],
      ...overrides,
    } as AgentMcpImportCandidate;
  }

  function emptyApi(overrides: Partial<DesktopApi> = {}): DesktopApi {
    return {
      ...createDesktopApi([]),
      listMcpConnections: vi.fn().mockResolvedValue({ connections: [pwrGitRecord(false)] }),
      readPwrGitConnectionStatus: vi.fn().mockResolvedValue({
        connectionId: "pwrgit", displayName: "PwrGit", availability: "not_installed", configured: false,
      }),
      probeMcpConnection: vi.fn(),
      createMcpConnection: vi.fn(),
      ...overrides,
    } as unknown as DesktopApi;
  }

  async function findWelcome(): Promise<HTMLElement> {
    return await screen.findByRole("group", { name: "Give your agents tools" });
  }

  it("offers paste, import and the catalog above the suggestions, under the gateway strip", async () => {
    const scanAgentMcpConfigs = vi.fn().mockResolvedValue({
      candidates: [
        // One server two CLIs both declare counts once, from both.
        candidate({ importId: "claude:linear", sourceLabel: "Claude Code" }),
        candidate({ importId: "codex:linear", sourceLabel: "Codex", configPath: "/Users/operator/.codex/config.toml" }),
        candidate({
          importId: "codex:files",
          sourceLabel: "Codex",
          kind: "stdio",
          serverUrl: undefined,
          command: "npx",
          args: ["-y", "files-mcp"],
        }),
        // Already set up here: nothing to import.
        candidate({
          importId: "claude:sentry",
          sourceLabel: "Claude Code",
          serverUrl: "https://mcp.sentry.example/mcp",
          conflict: "duplicate",
          existingConnectionId: "sentry",
        }),
      ],
      sources: [],
      warnings: [],
    });
    render(<PluginsSettings desktopApi={emptyApi({ scanAgentMcpConfigs })} snapshot={createSnapshot()} />);

    const welcome = await findWelcome();
    const tiles = within(welcome);
    expect(tiles.getByText(/PwrAgent holds each server.s sign-in/)).toBeInTheDocument();
    expect(tiles.getByRole("heading", { name: "Paste a server" })).toBeInTheDocument();
    expect(await tiles.findByRole("heading", { name: "Import from your agents" })).toBeInTheDocument();
    expect(tiles.getByText("Found 2 servers in Claude Code and Codex.", { exact: false })).toBeInTheDocument();
    expect(tiles.getByRole("heading", { name: "Browse the catalog" })).toBeInTheDocument();
    expect(tiles.getAllByRole("heading", { level: 4 }).map((heading) => heading.textContent))
      .toEqual(["Paste a server", "Import from your agents", "Browse the catalog"]);
    expect(scanAgentMcpConfigs).toHaveBeenCalledWith({});

    // The empty inventory's header, its buttons and the old line are gone.
    expect(screen.queryByRole("heading", { name: "Installed" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Browse catalog" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Import from Agent CLIs" })).not.toBeInTheDocument();
    expect(screen.queryByText("No connections set up yet.", { exact: false })).not.toBeInTheDocument();

    // The gateway switch stays above it, so a search for it still lands, and
    // the suggestions stay below it.
    const gatewaySwitch = screen.getByRole("switch", { name: "Managed MCP gateway" });
    expect(gatewaySwitch.compareDocumentPosition(welcome) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const suggested = screen.getByRole("heading", { name: "Suggested" });
    expect(welcome.compareDocumentPosition(suggested) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(await findPwrGitRow()).getByRole("button", { name: "Get PwrGit" })).toBeInTheDocument();

    // Review opens the import, and Open catalog the plugin store.
    fireEvent.click(tiles.getByRole("button", { name: "Review 2 servers" }));
    expect(screen.getByRole("dialog", { name: "Import from Agent CLIs" })).toBeInTheDocument();
    pressEscape();
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    fireEvent.click(tiles.getByRole("button", { name: "Open catalog" }));
    expect(screen.getByRole("dialog", { name: "Plugin store" })).toBeInTheDocument();
    // The store's PwrGit tile reads the app's status as it opens.
    await act(async () => undefined);
  });

  it("puts the Add server composer in the paste tile", async () => {
    render(<PluginsSettings desktopApi={emptyApi()} snapshot={createSnapshot()} />);
    const welcome = await findWelcome();
    const composer = within(welcome).getByRole("textbox", { name: "Add an MCP server: URL, command, or config" });
    expect(screen.getAllByRole("textbox", { name: "Add an MCP server: URL, command, or config" })).toEqual([composer]);
    fireEvent.click(within(composer.parentElement!).getByRole("button", { name: "Add server" }));
    const form = await screen.findByRole("form", { name: "Add MCP server" });
    expect(welcome).toContainElement(form);
  });

  it.each([
    ["finds nothing", [] as AgentMcpImportCandidate[]],
    ["finds only servers already set up", [
      candidate({ importId: "claude:linear", sourceLabel: "Claude Code", conflict: "duplicate", existingConnectionId: "linear" }),
    ]],
  ])("hides the import tile when the agent-CLI scan %s", async (_label, candidates) => {
    const scanAgentMcpConfigs = vi.fn().mockResolvedValue({ candidates, sources: [], warnings: [] });
    render(<PluginsSettings desktopApi={emptyApi({ scanAgentMcpConfigs })} snapshot={createSnapshot()} />);
    const welcome = await findWelcome();
    await waitFor(() => expect(scanAgentMcpConfigs).toHaveBeenCalled());
    await act(async () => undefined);
    expect(within(welcome).queryByRole("heading", { name: "Import from your agents" })).not.toBeInTheDocument();
    expect(within(welcome).queryByRole("button", { name: /^Review/ })).not.toBeInTheDocument();
    expect(within(welcome).getAllByRole("heading", { level: 4 }).map((heading) => heading.textContent))
      .toEqual(["Paste a server", "Browse the catalog"]);
  });

  it("hides the import tile when this build cannot scan agent CLIs", async () => {
    render(<PluginsSettings desktopApi={emptyApi()} snapshot={createSnapshot()} />);
    const welcome = await findWelcome();
    expect(within(welcome).queryByRole("heading", { name: "Import from your agents" })).not.toBeInTheDocument();
  });

  // The composer keeps its place when the first connection arrives: a
  // remount would drop the open form and replay the last add request.
  it("keeps an open Add server form when the first connection appears", async () => {
    let notifyChanged: (() => void) | undefined;
    const listMcpConnections = vi.fn().mockResolvedValue({ connections: [] });
    const api = emptyApi({
      listMcpConnections,
      onMcpConnectionsChanged: vi.fn((listener) => {
        notifyChanged = () => listener({ connectionIds: ["linear"] });
        return () => undefined;
      }),
    });
    render(<PluginsSettings desktopApi={api} snapshot={createSnapshot()} />);
    const welcome = await findWelcome();
    const composer = within(welcome).getByRole("textbox", { name: "Add an MCP server: URL, command, or config" });
    fireEvent.click(within(composer.parentElement!).getByRole("button", { name: "Add server" }));
    const form = await screen.findByRole("form", { name: "Add MCP server" });
    fireEvent.change(within(form).getByLabelText("Name"), { target: { value: "Half typed" } });

    listMcpConnections.mockResolvedValue({
      connections: [{
        id: "linear", displayName: "Linear", serverUrl: "https://mcp.linear.example/mcp", kind: "remote",
        authMode: "oauth", enabled: true, configured: true, state: "ready", createdAt: 0, updatedAt: 0,
      }],
    });
    await act(async () => {
      notifyChanged?.();
    });
    expect(await screen.findByRole("heading", { name: "Installed" })).toBeInTheDocument();
    expect(screen.queryByRole("group", { name: "Give your agents tools" })).not.toBeInTheDocument();
    expect(screen.getByRole("form", { name: "Add MCP server" })).toBe(form);
    expect(within(form).getByLabelText("Name")).toHaveValue("Half typed");
  });

  // A failed read is not an empty list: the welcome would tell someone with
  // connections that none are set up, right under the read's error.
  it("does not welcome when the connections could not be read", async () => {
    const api = emptyApi({
      listMcpConnections: vi.fn().mockRejectedValue(new Error("The profile database is busy. Try again.")),
    });
    render(<PluginsSettings desktopApi={api} snapshot={createSnapshot()} />);
    expect(await screen.findByRole("alert")).toHaveTextContent("The profile database is busy. Try again.");
    expect(screen.getByRole("heading", { name: "Installed" })).toBeInTheDocument();
    expect(screen.queryByRole("group", { name: "Give your agents tools" })).not.toBeInTheDocument();
  });

  it("lists the inventory instead once a connection is set up", async () => {
    const api = emptyApi({
      listMcpConnections: vi.fn().mockResolvedValue({
        connections: [{
          id: "linear", displayName: "Linear", serverUrl: "https://mcp.linear.example/mcp", kind: "remote",
          authMode: "oauth", enabled: true, configured: true, state: "ready", createdAt: 0, updatedAt: 0,
        }],
      }),
    });
    render(<PluginsSettings desktopApi={api} snapshot={createSnapshot()} />);
    expect(await screen.findByRole("heading", { name: "Installed" })).toBeInTheDocument();
    expect(screen.queryByRole("group", { name: "Give your agents tools" })).not.toBeInTheDocument();
  });
});

describe("Atlassian v1 endpoint notice", () => {
  function atlassian(overrides: Partial<McpConnectionStatus> = {}): McpConnectionStatus {
    return {
      id: "rovo",
      displayName: "Atlassian Rovo",
      serverUrl: "https://mcp.atlassian.com/v1/sse",
      kind: "remote",
      authMode: "oauth",
      enabled: true,
      configured: true,
      state: "ready",
      createdAt: 0,
      updatedAt: 0,
      ...overrides,
    };
  }

  async function renderRows(connections: McpConnectionStatus[]): Promise<void> {
    const api = createDesktopApi([]);
    api.listMcpConnections = vi.fn().mockResolvedValue({ connections });
    render(<PluginsSettings desktopApi={api} snapshot={createSnapshot()} />);
    // Wait for each row by its own id: a row that never rendered would
    // otherwise pass every "no notice here" check below.
    await waitFor(() => {
      for (const connection of connections) {
        expect(document.querySelector(`[data-connection-id="${connection.id}"]`), connection.id).not.toBeNull();
      }
    });
  }

  function noticeIn(connectionId: string): Element | null {
    return document
      .querySelector(`[data-connection-id="${connectionId}"]`)
      ?.querySelector("[data-testid='atlassian-v1-endpoint-notice']") ?? null;
  }

  // The rule: the notice belongs to a configured, enabled Atlassian connection
  // on a v1 endpoint, and to nothing else. One row per case, rendered together,
  // so a notice drawn on the wrong row fails as surely as a missing one.
  it("appears only beside a configured, enabled Atlassian connection on a v1 endpoint", async () => {
    await renderRows([
      atlassian({ id: "v1-sse" }),
      atlassian({ id: "v1-mcp", serverUrl: "https://mcp.atlassian.com/v1/mcp" }),
      atlassian({ id: "unversioned-sse", serverUrl: "https://mcp.atlassian.com/sse" }),
      atlassian({
        id: "v1-proxy",
        displayName: "Work tracker",
        kind: "stdio",
        authMode: "none",
        serverUrl: "",
        stdio: { command: "/usr/local/bin/npx", args: ["-y", "mcp-remote", "https://mcp.atlassian.com/v1/sse"], env: [] },
      }),
      atlassian({ id: "v2", serverUrl: "https://mcp.atlassian.com/v2/mcp" }),
      atlassian({ id: "v2-sse", serverUrl: "https://mcp.atlassian.com/v2/sse" }),
      atlassian({ id: "v1-disabled", enabled: false }),
      atlassian({ id: "v1-unconfigured", configured: false, state: "reauthorization_required" }),
      atlassian({ id: "lookalike", displayName: "Jira", serverUrl: "https://mcp.atlassian.com.evil.example/v1/sse" }),
      atlassian({ id: "linear", displayName: "Linear", serverUrl: "https://mcp.linear.app/mcp" }),
    ]);

    const shown = ["v1-sse", "v1-mcp", "unversioned-sse", "v1-proxy"];
    const hidden = ["v2", "v2-sse", "v1-disabled", "v1-unconfigured", "lookalike", "linear"];
    for (const id of shown) {
      const notice = noticeIn(id);
      expect(notice, id).not.toBeNull();
      expect(notice).toHaveTextContent(
        "This connection uses Atlassian’s retiring v1 endpoint. Update it to https://mcp.atlassian.com/v2/mcp and authorize it again.",
      );
    }
    for (const id of hidden) {
      expect(noticeIn(id), id).toBeNull();
    }
    expect(document.querySelectorAll("[data-testid='atlassian-v1-endpoint-notice']")).toHaveLength(shown.length);
  });

  it("shows nothing when there is no Atlassian connection", async () => {
    await renderRows([
      atlassian({ id: "linear", displayName: "Linear", serverUrl: "https://mcp.linear.app/mcp" }),
    ]);
    expect(screen.queryByText(/retiring v1 endpoint/)).not.toBeInTheDocument();
  });

  it("opens the connection's Edit form and copies the v2 address", async () => {
    const api = createDesktopApi([]);
    api.listMcpConnections = vi.fn().mockResolvedValue({ connections: [atlassian()] });
    const copyText = vi.fn(async () => undefined);
    api.copyText = copyText;
    render(<PluginsSettings desktopApi={api} snapshot={createSnapshot()} />);

    const notice = await waitFor(() => {
      const found = noticeIn("rovo");
      expect(found).not.toBeNull();
      return found as HTMLElement;
    });
    fireEvent.click(within(notice).getByRole("button", { name: "Copy v2 address" }));
    await waitFor(() => expect(copyText).toHaveBeenCalledWith("https://mcp.atlassian.com/v2/mcp"));
    expect(await within(notice).findByRole("button", { name: "Copied" })).toBeInTheDocument();

    fireEvent.click(within(notice).getByRole("button", { name: "Edit connection" }));
    expect(await screen.findByRole("dialog")).toBeInTheDocument();
  });
});
