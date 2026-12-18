import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  AcpAgentSettingsEntry,
  BackendSummary,
} from "@pwragent/shared/contracts/backend";
import type { DesktopSettingsSnapshot } from "@pwragent/shared/contracts/settings";
import type { DesktopApi } from "../../../../lib/desktop-api";
import { codexSetupStatus } from "../../harness-setup-status";
import type { DesktopSettingsState } from "../../useDesktopSettings";
import { AgentSetupFlow } from "../AgentSetupFlow";

afterEach(cleanup);

// Every ACP agent offered by guided setup, written out by hand.
const ACP_AGENTS = {
  gemini: { cliPath: { value: "", source: "default" }, enabled: true },
  grok: { cliPath: { value: "", source: "default" }, enabled: true },
  kimi: { cliPath: { value: "", source: "default" }, enabled: true },
  opencode: { cliPath: { value: "", source: "default" }, enabled: true },
  qwen: { cliPath: { value: "", source: "default" }, enabled: true },
} satisfies Omit<DesktopSettingsSnapshot["acpAgents"], "antigravity">;

/** The oracle: what each agent's tab must say, independent of the module. */
const EXPECTED: Record<keyof typeof ACP_AGENTS, { name: string; vendor: string }> = {
  gemini: { name: "Gemini CLI", vendor: "Google" },
  grok: { name: "Grok Build", vendor: "SpaceXAI" },
  kimi: { name: "Kimi Code", vendor: "Moonshot AI" },
  opencode: { name: "OpenCode", vendor: "Anomaly" },
  qwen: { name: "Qwen Code", vendor: "Alibaba Cloud" },
};

function snapshot(): DesktopSettingsSnapshot {
  return {
    models: {
      codex: {
        path: { value: "", source: "default" },
        discovery: { candidates: [] },
        profiles: { profiles: [] },
      },
    },
    acpAgents: {
      ...ACP_AGENTS,
      antigravity: { cliPath: { value: "", source: "default" }, enabled: true },
    },
  } as unknown as DesktopSettingsSnapshot;
}

function settings(): DesktopSettingsState {
  return {
    snapshot: snapshot(),
    saving: false,
    writeConfig: vi.fn(async () => true),
    refresh: vi.fn(async () => undefined),
  } as unknown as DesktopSettingsState;
}

function signedInCodexSettings(): DesktopSettingsState {
  const state = settings();
  state.snapshot!.models.codex.discovery = {
    selectedCommand: "/opt/homebrew/bin/codex",
    candidates: [{
      command: "/opt/homebrew/bin/codex",
      source: "path",
      executable: true,
      selected: true,
      version: "0.159.0",
    }],
  } as DesktopSettingsSnapshot["models"]["codex"]["discovery"];
  state.snapshot!.models.codex.profiles = {
    profileRoot: "/Users/me/.codex/profiles",
    effectiveCodexHome: "/Users/me/.codex",
    profiles: [{
      name: "",
      displayName: "System default",
      codexHome: "/Users/me/.codex",
      source: "default",
      exists: true,
      selected: true,
      hasAuthFile: true,
      hasConfigFile: true,
      accountEmail: "dev@example.com",
    }],
  } as DesktopSettingsSnapshot["models"]["codex"]["profiles"];
  return state;
}

function codexBackend(overrides: Partial<BackendSummary> = {}): BackendSummary {
  return {
    kind: "codex",
    label: "Codex",
    available: true,
    methods: [],
    capabilities: {},
    executionModes: [],
    ...overrides,
  } as BackendSummary;
}

function entry(
  registryId: string,
  overrides: Partial<AcpAgentSettingsEntry> = {},
): AcpAgentSettingsEntry {
  return {
    backendId: `acp:${registryId}`,
    registryId,
    name: registryId,
    authors: [],
    distributionKind: "local",
    distributionSource: "local",
    installable: false,
    installed: false,
    installStatus: "not-installed",
    authStatus: "unknown",
    verificationStatus: "unverified",
    ...overrides,
  } as AcpAgentSettingsEntry;
}

function fakeApi() {
  return {
    platform: "darwin",
    listAcpAgents: vi.fn(async (): Promise<{ entries: AcpAgentSettingsEntry[] }> => ({
      entries: [],
    })),
    refreshCodexDiscovery: vi.fn(async () => undefined),
    listBackends: vi.fn(async (): Promise<{ backends: BackendSummary[] }> => ({
      backends: [],
    })),
    checkCodexAuthProfileStatus: vi.fn(async () => ({ authenticated: false })),
    startCodexAuthProfileLogin: vi.fn(async () => ({ authenticated: false })),
    copyText: vi.fn(async () => undefined),
  };
}

async function renderFlow(
  api: ReturnType<typeof fakeApi>,
  entries: AcpAgentSettingsEntry[] = [],
) {
  // The cached read answers with the catalogue Settings already passed in,
  // as main does in the app.
  api.listAcpAgents.mockImplementation(async () => ({ entries }));
  await act(async () => {
    render(
      <AgentSetupFlow
        settings={settings()}
        desktopApi={api as unknown as DesktopApi}
        initialAcpEntries={entries}
        onClose={() => undefined}
      />,
    );
  });
  return screen.getByRole("dialog", { name: "Set up an agent" });
}

/** Names and vendors are matched as literal text. */
function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

describe("guided agent setup", () => {
  it.each([true, false])(
    "agrees on Codex's saved sign-in across steps when the auth file is found (home exists: %s)",
    async (exists) => {
      const api = fakeApi();
      const state = signedInCodexSettings();
      state.snapshot!.models.codex.profiles.profiles[0]!.exists = exists;
      await act(async () => {
        render(
          <AgentSetupFlow
            settings={state}
            desktopApi={api as unknown as DesktopApi}
            initialAcpEntries={[]}
            initialBackends={[codexBackend()]}
            onClose={() => undefined}
          />,
        );
      });
      const dialog = within(screen.getByRole("dialog", { name: "Set up an agent" }));
      const next = () => fireEvent.click(dialog.getByRole("button", { name: /Continue/ }));
      next();
      const loggedIn = dialog.queryByText(/Logged in/) !== null;
      const canLogIn = dialog.queryByRole("button", { name: "Log in" }) !== null;
      const canCheck = dialog.queryByRole("button", { name: "Check status" }) !== null;
      next();

      const codexRow = within(dialog.getByText("Codex CLI", { selector: "dt" }).closest("div")!);
      // Both steps require a reported home before accepting the saved auth file.
      expect(codexRow.getByText(exists ? "Ready" : "Sign-in required")).toBeVisible();
      expect(loggedIn).toBe(codexRow.queryByText("Ready") !== null);
      expect(canLogIn).toBe(!exists);
      expect(canCheck).toBe(!exists);
    },
  );

  it.each([true, false])(
    "matches codexSetupStatus in review when found and signed-in Codex is unavailable (%s)",
    async (unavailable) => {
      const api = fakeApi();
      const state = signedInCodexSettings();
      const backend = codexBackend(
        unavailable
          ? { available: false, unavailableReason: "Codex app-server exited." }
          : { available: true },
      );
      const expected = codexSetupStatus({
        codex: state.snapshot!.models.codex,
        backend,
      });
      await act(async () => {
        render(
          <AgentSetupFlow
            settings={state}
            desktopApi={api as unknown as DesktopApi}
            initialAcpEntries={[]}
            initialBackends={[backend]}
            onClose={() => undefined}
          />,
        );
      });
      const dialog = screen.getByRole("dialog", { name: "Set up an agent" });
      const next = () => fireEvent.click(within(dialog).getByRole("button", { name: /Continue/ }));
      next();
      next();
      expect(
        within(dialog).getByText(expected.ready ? "1 agent ready" : "No agents ready yet"),
      ).toBeVisible();
      const codexRow = within(dialog).getByText("Codex CLI", { selector: "dt" }).closest("div");
      expect(codexRow).not.toBeNull();
      expect(within(codexRow!).getByText(expected.reviewLabel)).toBeVisible();
      if (unavailable) {
        expect(within(codexRow!).queryByText("Ready")).toBeNull();
      }
      // Uses the cached backends passed in; starts no new backend read.
      expect(api.listBackends).not.toHaveBeenCalled();
    },
  );

  it("reads updated Codex backend health from the refresh listBackends call", async () => {
    const api = fakeApi();
    const state = signedInCodexSettings();
    const unavailableCodex = codexBackend({
      available: false,
      unavailableReason: "Codex app-server exited.",
    });
    api.listBackends.mockResolvedValue({ backends: [unavailableCodex] });
    await act(async () => {
      render(
        <AgentSetupFlow
          settings={state}
          desktopApi={api as unknown as DesktopApi}
          initialAcpEntries={[]}
          initialBackends={[codexBackend({ available: true })]}
          onClose={() => undefined}
        />,
      );
    });
    const dialog = screen.getByRole("dialog", { name: "Set up an agent" });
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: "Refresh after install" }));
    });
    expect(api.listBackends).toHaveBeenCalledTimes(1);
    const next = () => fireEvent.click(within(dialog).getByRole("button", { name: /Continue/ }));
    next();
    next();
    expect(within(dialog).getByText("No agents ready yet")).toBeVisible();
    const codexRow = within(dialog).getByText("Codex CLI", { selector: "dt" }).closest("div");
    expect(codexRow).not.toBeNull();
    expect(within(codexRow!).getByText("Check failed")).toBeVisible();
    expect(within(codexRow!).queryByText("Ready")).toBeNull();
  });

  it("waits for refreshCodexDiscovery to settle before reading Codex backend health", async () => {
    const api = fakeApi();
    const state = signedInCodexSettings();
    let codexDiscoveryInFlight = false;
    let settleCodexDiscovery!: () => void;
    api.refreshCodexDiscovery.mockImplementation(() => {
      codexDiscoveryInFlight = true;
      return new Promise((resolve) => {
        settleCodexDiscovery = () => {
          codexDiscoveryInFlight = false;
          resolve(undefined);
        };
      });
    });
    api.listBackends.mockImplementation(async () => ({
      backends: [codexBackend({
        available: false,
        unavailableReason: "Codex app-server exited.",
        ...(codexDiscoveryInFlight ? { discoveryPending: true } : {}),
      })],
    }));
    await act(async () => {
      render(
        <AgentSetupFlow
          settings={state}
          desktopApi={api as unknown as DesktopApi}
          initialAcpEntries={[]}
          initialBackends={[codexBackend({ available: true })]}
          onClose={() => undefined}
        />,
      );
    });
    const dialog = screen.getByRole("dialog", { name: "Set up an agent" });
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: "Refresh after install" }));
    });
    expect(api.refreshCodexDiscovery).toHaveBeenCalledTimes(1);
    expect(api.listBackends).not.toHaveBeenCalled();

    await act(async () => {
      settleCodexDiscovery();
    });
    expect(api.listBackends).toHaveBeenCalledTimes(1);
    const next = () => fireEvent.click(within(dialog).getByRole("button", { name: /Continue/ }));
    next();
    next();
    expect(within(dialog).getByText("No agents ready yet")).toBeVisible();
    const codexRow = within(dialog).getByText("Codex CLI", { selector: "dt" }).closest("div");
    expect(codexRow).not.toBeNull();
    expect(within(codexRow!).getByText("Check failed")).toBeVisible();
    expect(within(codexRow!).queryByText("Ready")).toBeNull();
  });

  it("updates review when cached backends settle after mount", async () => {
    const api = fakeApi();
    const state = signedInCodexSettings();
    const pendingBackends = [codexBackend({
      available: false,
      discoveryPending: true,
      unavailableReason: "Codex app-server exited.",
    })];
    const settledBackends = [codexBackend({
      available: false,
      unavailableReason: "Codex app-server exited.",
    })];
    let rerenderFlow!: ReturnType<typeof render>["rerender"];
    await act(async () => {
      ({ rerender: rerenderFlow } = render(
        <AgentSetupFlow
          settings={state}
          desktopApi={api as unknown as DesktopApi}
          initialAcpEntries={[]}
          initialBackends={pendingBackends}
          onClose={() => undefined}
        />,
      ));
    });
    await act(async () => {
      rerenderFlow(
        <AgentSetupFlow
          settings={state}
          desktopApi={api as unknown as DesktopApi}
          initialAcpEntries={[]}
          initialBackends={settledBackends}
          onClose={() => undefined}
        />,
      );
    });
    const dialog = screen.getByRole("dialog", { name: "Set up an agent" });
    const next = () => fireEvent.click(within(dialog).getByRole("button", { name: /Continue/ }));
    next();
    next();
    expect(within(dialog).getByText("No agents ready yet")).toBeVisible();
    const codexRow = within(dialog).getByText("Codex CLI", { selector: "dt" }).closest("div");
    expect(codexRow).not.toBeNull();
    expect(within(codexRow!).getByText("Check failed")).toBeVisible();
    expect(within(codexRow!).queryByText("Ready")).toBeNull();
    expect(api.listBackends).not.toHaveBeenCalled();
  });

  it.each([true, false])("only counts installed Gemini as ready when its account is usable (%s)", async (blocked) => {
    const dialog = await renderFlow(fakeApi(), [
      entry("gemini", {
        installed: true,
        installStatus: "installed",
        lastDiscoveredAt: 1_000,
        ...(blocked ? { unavailableReason: "Google ended Gemini CLI access for consumer Google accounts." } : {}),
      }),
    ]);
    fireEvent.click(within(dialog).getByRole("tab", { name: /^Gemini CLI/ }));
    const next = () => fireEvent.click(within(dialog).getByRole("button", { name: /Continue/ }));
    next();
    next();
    expect(within(dialog).getByText(blocked ? "No agents ready yet" : "1 agent ready")).toBeVisible();
    if (blocked) expect(within(dialog).getByText("Action required")).toBeVisible();
  });

  it("re-reads settings after a Codex sign-in, so the review sees it", async () => {
    // The review reads the settings snapshot. Without a re-read, Codex
    // signed in on the step before still read as signed out there.
    const api = fakeApi();
    api.startCodexAuthProfileLogin.mockImplementation(async () => ({ authenticated: true }));
    api.checkCodexAuthProfileStatus.mockImplementation(async () => ({ authenticated: true }));
    const state = settings();
    state.snapshot!.models.codex.discovery = {
      selectedCommand: "/opt/homebrew/bin/codex",
      candidates: [{
        command: "/opt/homebrew/bin/codex", source: "path", executable: true, selected: true, version: "0.159.0",
      }],
    } as DesktopSettingsSnapshot["models"]["codex"]["discovery"];
    await act(async () => {
      render(
        <AgentSetupFlow
          settings={state}
          desktopApi={api as unknown as DesktopApi}
          initialAcpEntries={[]}
          onClose={() => undefined}
        />,
      );
    });
    const dialog = screen.getByRole("dialog", { name: "Set up an agent" });
    fireEvent.click(within(dialog).getByRole("tab", { name: /^Codex/ }));
    fireEvent.click(within(dialog).getByRole("button", { name: /Continue/ }));
    expect(state.refresh).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: "Log in" }));
    });
    expect(state.refresh).toHaveBeenCalledTimes(1);
    expect(api.listBackends).toHaveBeenCalledWith({
      includeUnavailable: true,
      refreshModels: "codex",
      discoveryIntent: "setup-user-action",
    });
  });

  it("offers one-click Codex install when missing and refreshes Codex models after install", async () => {
    const api = fakeApi();
    const state = settings();
    await act(async () => {
      render(
        <AgentSetupFlow
          settings={state}
          desktopApi={api as unknown as DesktopApi}
          initialAcpEntries={[]}
          initialBackends={[]}
          onClose={() => undefined}
        />,
      );
    });
    const dialog = screen.getByRole("dialog", { name: "Set up an agent" });
    const installButton = within(dialog).getByRole("button", { name: "Install Codex" });
    expect(api.refreshCodexDiscovery).not.toHaveBeenCalled();
    expect(api.listBackends).not.toHaveBeenCalled();

    await act(async () => {
      fireEvent.click(installButton);
    });
    expect(api.refreshCodexDiscovery).toHaveBeenCalledWith({
      discoveryIntent: "setup-user-action",
      installOpenAiCodex: true,
    });
    expect(state.refresh).toHaveBeenCalledTimes(1);
    expect(api.listBackends).toHaveBeenCalledWith({
      includeUnavailable: true,
      refreshModels: "codex",
      discoveryIntent: "setup-user-action",
    });
  });

  it("offers one-click Install latest Codex when an outdated Codex is found", async () => {
    const api = fakeApi();
    const state = signedInCodexSettings();
    state.snapshot!.models.codex.versionAdvisory = {
      version: "0.150.0",
      minimumVersion: "0.159.0",
      command: "/opt/homebrew/bin/codex",
      installer: "homebrew",
    };
    await act(async () => {
      render(
        <AgentSetupFlow
          settings={state}
          desktopApi={api as unknown as DesktopApi}
          initialAcpEntries={[]}
          initialBackends={[codexBackend({ available: true })]}
          onClose={() => undefined}
        />,
      );
    });
    const dialog = screen.getByRole("dialog", { name: "Set up an agent" });
    expect(within(dialog).getByText(/Codex 0\.150\.0 is too old for the newest models/)).toBeVisible();
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: "Install latest Codex" }));
    });
    expect(api.refreshCodexDiscovery).toHaveBeenCalledWith({
      discoveryIntent: "setup-user-action",
      installOpenAiCodex: true,
    });
  });

  it("shows a completed heading rather than the install prompt while ready progress lingers", async () => {
    const api = {
      ...fakeApi(),
      readManagedRuntimeProgress: vi.fn(async () => [{
        runtime: "openai-codex" as const,
        phase: "ready" as const,
        tag: "rust-v0.165.0",
        updatedAt: Date.now(),
      }]),
    };
    const state = signedInCodexSettings();
    await act(async () => {
      render(
        <AgentSetupFlow
          settings={state}
          desktopApi={api as unknown as DesktopApi}
          initialAcpEntries={[]}
          initialBackends={[codexBackend({ available: true })]}
          onClose={() => undefined}
        />,
      );
    });
    const dialog = screen.getByRole("dialog", { name: "Set up an agent" });
    expect(within(dialog).getByText("Codex CLI installed:")).toBeVisible();
    expect(within(dialog).queryByText("Install Codex CLI with one click:")).toBeNull();
  });

  // Found on disk is not the same as able to start a thread: an agent that
  // has never answered a check is reported as such, not as Ready.
  it("does not count an installed agent that has never answered as ready", async () => {
    const dialog = await renderFlow(fakeApi(), [
      entry("gemini", { installed: true, installStatus: "installed" }),
    ]);
    fireEvent.click(within(dialog).getByRole("tab", { name: /^Gemini CLI/ }));
    const next = () => fireEvent.click(within(dialog).getByRole("button", { name: /Continue/ }));
    next();
    next();
    expect(within(dialog).getByText("No agents ready yet")).toBeVisible();
    expect(within(dialog).getAllByText("Not checked").length).toBeGreaterThan(0);
  });

  it("has a tab for every ACP agent, with that agent's own install copy and notice", async () => {
    const dialog = await renderFlow(fakeApi());
    const tabs = within(dialog).getByRole("tablist", { name: "Agents" });
    for (const [id, expected] of Object.entries(EXPECTED)) {
      fireEvent.click(
        within(tabs).getByRole("tab", { name: new RegExp(`^${escapeRegExp(expected.name)}`) }),
      );
      const panel = within(dialog).getByRole("tabpanel");
      expect(panel).toHaveAttribute("aria-labelledby", `guided-agent-tab-${id}`);
      expect(within(panel).getByText(`Install or update ${expected.name} on macOS:`))
        .toBeInTheDocument();
      // Not Codex's copy standing in for this agent's.
      expect(within(panel).queryByText(/@openai\/codex/)).toBeNull();
      expect(
        within(dialog).getByText(
          new RegExp(
            `not affiliated with, endorsed by, or sponsored by ${escapeRegExp(expected.vendor)}\\.$`,
          ),
        ),
      ).toBeInTheDocument();
    }
  });

  it("shows what discovery already recorded for an agent", async () => {
    const dialog = await renderFlow(fakeApi(), [
      entry("qwen", {
        installed: true,
        installStatus: "installed",
        version: "0.9.1",
        activeCommand: "/opt/example/bin/qwen",
      }),
    ]);
    const qwenTab = within(dialog).getByRole("tab", { name: /^Qwen Code/ });
    expect(within(qwenTab).getByLabelText("Installed")).toBeInTheDocument();
    expect(
      within(within(dialog).getByRole("tab", { name: /^Kimi Code/ })).getByLabelText("Not found"),
    ).toBeInTheDocument();
    fireEvent.click(qwenTab);
    const panel = within(dialog).getByRole("tabpanel");
    expect(within(panel).getByText("✓ Found v0.9.1")).toBeInTheDocument();
    expect(within(panel).getByText("/opt/example/bin/qwen")).toBeInTheDocument();
  });

  it("probes no CLI until Refresh is clicked, whichever tabs are opened", async () => {
    const api = fakeApi();
    const dialog = await renderFlow(api);
    for (const tab of within(dialog).getAllByRole("tab")) {
      await act(async () => {
        fireEvent.click(tab);
      });
    }
    // Only the cached catalogue was read: no discovery intent, no refresh.
    expect(api.listAcpAgents.mock.calls).toEqual([[{ refresh: false }]]);
    expect(api.refreshCodexDiscovery).not.toHaveBeenCalled();
    expect(api.listBackends).not.toHaveBeenCalled();
    expect(api.checkCodexAuthProfileStatus).not.toHaveBeenCalled();
    expect(api.startCodexAuthProfileLogin).not.toHaveBeenCalled();

    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: "Refresh after install" }));
    });
    expect(api.listAcpAgents).toHaveBeenLastCalledWith(
      expect.objectContaining({ discoveryIntent: "setup-user-action", refresh: true }),
    );
    expect(api.refreshCodexDiscovery).toHaveBeenCalledWith({
      discoveryIntent: "setup-user-action",
    });
  });

  it("does not clobber fresher local Codex health when parent re-renders with unchanged stale initialBackends", async () => {
    const api = fakeApi();
    const state = signedInCodexSettings();
    const unavailable = codexBackend({
      available: false,
      unavailableReason: "codex app-server exited",
    });
    api.listBackends.mockResolvedValue({ backends: [unavailable] });

    const { rerender } = render(
      <AgentSetupFlow
        settings={state}
        desktopApi={api as unknown as DesktopApi}
        initialBackends={[codexBackend({ available: true })]}
        onClose={() => undefined}
      />,
    );
    const dialog = screen.getByRole("dialog", { name: "Set up an agent" });
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: "Refresh after install" }));
    });
    // Parent re-renders with a new array reference carrying the same stale
    // pre-refresh summary before its own backend-summaries hook settles.
    rerender(
      <AgentSetupFlow
        settings={state}
        desktopApi={api as unknown as DesktopApi}
        initialBackends={[codexBackend({ available: true })]}
        onClose={() => undefined}
      />,
    );
    fireEvent.click(within(dialog).getByRole("button", { name: /Continue/ }));
    fireEvent.click(within(dialog).getByRole("button", { name: /Continue/ }));

    const expected = codexSetupStatus({
      codex: state.snapshot!.models.codex,
      backend: unavailable,
    });
    const codexLabel = within(dialog).getByText("Codex CLI", { selector: "dt" });
    expect(codexLabel.nextElementSibling).toHaveTextContent(expected.reviewLabel);
    expect(codexLabel.nextElementSibling).not.toHaveTextContent("Ready");
  });

  it("ignores a late older listBackends response that settles after a newer one", async () => {
    const api = fakeApi();
    const state = signedInCodexSettings();
    const firstRead = Promise.withResolvers<{ backends: BackendSummary[]; fetchedAt: number }>();
    const secondRead = Promise.withResolvers<{ backends: BackendSummary[]; fetchedAt: number }>();
    let listCall = 0;
    api.listBackends.mockImplementation(() => {
      listCall += 1;
      return listCall === 1 ? firstRead.promise : secondRead.promise;
    });
    const unavailable = codexBackend({
      available: false,
      unavailableReason: "codex app-server exited",
    });

    const claudeSignedOut = {
      kind: "claude",
      label: "Claude Code",
      available: true,
      methods: [],
      capabilities: {},
      executionModes: [],
      claude: {
        executable: "/usr/local/bin/claude",
        source: "system",
        authStatus: "signed-out",
      },
    } as unknown as BackendSummary;

    render(
      <AgentSetupFlow
        settings={state}
        desktopApi={api as unknown as DesktopApi}
        initialBackends={[codexBackend({ available: true }), claudeSignedOut]}
        onClose={() => undefined}
      />,
    );
    const dialog = screen.getByRole("dialog", { name: "Set up an agent" });
    // Trigger Refresh #1 (its listBackends stays in flight), then switch to
    // Claude sign-in and trigger a newer Check status readBackends (#2).
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: "Refresh after install" }));
    });
    fireEvent.click(within(dialog).getByRole("tab", { name: /^Claude Code/ }));
    fireEvent.click(within(dialog).getByRole("button", { name: /Continue/ }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Check status" }));
    expect(api.listBackends).toHaveBeenCalledTimes(2);

    // Newer read (#2) settles first with unavailable Codex; older read (#1)
    // settles late with stale available Codex.
    await act(async () => {
      secondRead.resolve({ backends: [unavailable, claudeSignedOut], fetchedAt: 200 });
    });
    await act(async () => {
      firstRead.resolve({ backends: [codexBackend({ available: true }), claudeSignedOut], fetchedAt: 100 });
    });

    fireEvent.click(within(dialog).getByRole("button", { name: /Continue/ }));
    const codexLabel = within(dialog).getByText("Codex CLI", { selector: "dt" });
    expect(codexLabel.nextElementSibling).not.toHaveTextContent("Ready");
  });
});
