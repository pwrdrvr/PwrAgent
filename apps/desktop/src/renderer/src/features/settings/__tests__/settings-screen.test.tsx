import { migrateHotCpuCaptureRules } from "@pwragent/shared/hot-cpu-rules";
import type {
  NavigationQueryPage,
  NavigationQueryRequest,
  NavigationDirectoryRow,
  NavigationModelInventoryRow,
} from "@pwragent/shared/contracts/navigation";
import "@testing-library/jest-dom/vitest";
import {
  act,
  cleanup,
  createEvent,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "../../../test/phase-probes";
import { useState } from "react";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  AcpAgentSettingsEntry,
  BackendSummary,
  ProviderCatalogRefreshState,
} from "@pwragent/shared/contracts/backend";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type {
  AppServerListThreadsResponse,
  AppServerThreadSummary,
  WorktreeSnapshotSummary,
} from "@pwragent/shared/contracts/normalized-app-server";
import type {
  DesktopSettingsSnapshot,
  InspectDiscordThreadPermissionsResponse,
} from "@pwragent/shared/contracts/settings";
import type {
  ListMessagingRoutesResponse,
  MessagingPairingEntry,
} from "@pwragent/shared/contracts/messaging";
import type {
  McpConnectionStatus,
  MutateMcpConnectionResponse,
  SetMcpConnectionEnabledRequest,
} from "@pwragent/shared/contracts/mcp-connections";
import type { DecisionModelListing } from "@pwragent/shared/decision-models";
import { buildProviderPickerEntries } from "@pwragent/shared/provider-picker";
import {
  DEFAULT_MERGE_CONFLICT_WORKFLOW,
  DESKTOP_APPEARANCE_FONTS_DEFAULT,
  GIT_LFS_UNAVAILABLE_REASON,
} from "@pwragent/shared/contracts/settings";
import type { DesktopApi } from "../../../lib/desktop-api";
import type { ManagedRuntimeProgress } from "../../../../../shared/managed-runtime-progress";
import { ProviderSetupStep } from "../guided-setup/MessagingSetupSteps";
import { chooseSelectOption, selectOptionLabels } from "../../../test/select";
import {
  chooseEffort,
  chooseModelSettingsOption,
  modelSettingsOptionNames,
  modelSettingsPill,
  openModelSettings,
} from "../../../test/model-settings";
import {
  CURRENT_CODEX_MODEL_LABELS,
  PROVIDER_MODEL,
  SUPERSEDED_CODEX_MODEL_LABELS,
  codexCatalogArbitrary,
  codexCatalogModels,
  expectModelSettingsToList,
  expectedModelDropdown,
} from "../../../test/model-catalog";
import { pressEscape, tabEscapes } from "../../../test/tab-walk";
import type { AppearanceController } from "../../../lib/useAppearance";
import { SettingsScreen } from "../SettingsScreen";
import { CodexSkillProfilesSettings } from "../CodexSkillProfilesSettings";
import { AppNoticeToast, type AppNoticeToastNotice } from "../../notifications/AppNoticeToast";
import { CodexLaunchNotice } from "../../notifications/CodexLaunchNotice";
import type { ConfirmSettingsLeave } from "../UnsavedSettingsChanges";
import type { DesktopSettingsState } from "../useDesktopSettings";
import { createSettingsSnapshot } from "../../../test/settings-snapshot";

const originalScrollTo = window.scrollTo;

it.each([false, true])("keeps the skill profile draft and untouched exclusions across deletion (skills edited: %s)", async (editSkills) => {
  const profile = { id: "release", name: "Release", hiddenSkills: ["publish"] };
  const desktopApi: DesktopApi = {
    listSkills: async () => ({
      backend: "codex", fetchedAt: 1,
      data: [{ skills: [
        { name: "publish", description: "Publish a release" },
        { name: "deploy", description: "Deploy an app" },
      ] }],
    }),
  };
  const onSave = vi.fn(async () => true);
  const { rerender } = render(<CodexSkillProfilesSettings desktopApi={desktopApi} profiles={[profile]} onSave={onSave} />);
  fireEvent.click(screen.getByRole("button", { name: /^Edit$/ }));
  const name = screen.getByRole("textbox", { name: "Name" });
  const publish = await screen.findByRole("checkbox", { name: /publish a release/i });
  const deploy = screen.getByRole("checkbox", { name: /deploy an app/i });
  fireEvent.change(name, { target: { value: "My release" } });
  if (editSkills) fireEvent.click(deploy);
  rerender(<CodexSkillProfilesSettings desktopApi={desktopApi} profiles={[]} onSave={onSave} />);
  expect(screen.getByRole("textbox", { name: "Name" })).toBe(name);
  expect(name).toHaveValue("My release");
  expect(publish).toBeChecked();
  expect(deploy).toHaveProperty("checked", editSkills);
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Save as new profile" }));
  });
  expect(onSave).toHaveBeenCalledWith([
    { id: expect.not.stringMatching(/^release$/), name: "My release", hiddenSkills: editSkills ? ["publish", "deploy"] : ["publish"] },
  ]);
});

afterEach(() => {
  cleanup();
  Object.defineProperty(window, "scrollX", {
    configurable: true,
    value: 0,
  });
  Object.defineProperty(window, "scrollY", {
    configurable: true,
    value: 0,
  });
  Object.defineProperty(window, "scrollTo", {
    configurable: true,
    value: originalScrollTo,
  });
  Object.defineProperty(window, "pwragent", {
    configurable: true,
    value: undefined,
  });
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: undefined,
  });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const createSnapshot = createSettingsSnapshot;

function createSettingsState(
  snapshot = createSnapshot(),
): DesktopSettingsState {
  return {
    clearSecret: vi.fn(async () => true),
    composerImplementation: snapshot.experimental.chatReplyComposer.value,
    loading: false,
    refresh: vi.fn(async () => undefined),
    replaceSecret: vi.fn(async () => true),
    saving: false,
    snapshot,
    writeConfig: vi.fn(async () => true),
    writeConfigWithSnapshot: vi.fn(async () => snapshot),
  };
}


/** Open the Add server card from its front door at the top of the Installed list. */
async function openCustomServerForm(): Promise<HTMLElement> {
  const composer = await screen.findByRole("textbox", { name: "Add an MCP server: URL, command, or config" });
  fireEvent.click(within(composer.parentElement!).getByRole("button", { name: "Add server" }));
  return screen.findByRole("form", { name: "Add MCP server" });
}

describe("SettingsScreen agent forge tools", () => {
  it("writes the family switch and each group's access level", async () => {
    const settings = createSettingsState();
    render(<SettingsScreen initialSection="git" settings={settings} onClose={() => undefined} />);
    const section = screen.getByRole("heading", { name: "Agent forge tools" }).closest("section")!;
    expect(within(section).getByRole("combobox", { name: "Approve and merge access" })).toHaveTextContent("Ask");
    expect(within(section).getByRole("combobox", { name: "CI reruns access" })).toHaveTextContent("Auto");
    chooseSelectOption(within(section).getByRole("combobox", { name: "CI reruns access" }), "Off");
    await waitFor(() => expect(settings.writeConfig).toHaveBeenCalledWith({ git: { agentTools: { access: { ci: "off" } } } }));
    expect(selectOptionLabels(within(section).getByRole("combobox", { name: "Read access" }))).toEqual(["Allow", "Off"]);
    chooseSelectOption(within(section).getByRole("combobox", { name: "Pull requests access" }), "Ask");
    await waitFor(() => expect(settings.writeConfig).toHaveBeenCalledWith({ git: { agentTools: { access: { pull_requests: "ask" } } } }));
    fireEvent.click(within(section).getByRole("switch", { name: /Offer forge tools to threads/ }));
    await waitFor(() => expect(settings.writeConfig).toHaveBeenCalledWith({ git: { agentTools: { enabled: false } } }));
  });

  it("opens a project's rules from a deep link and writes the whole list", async () => {
    const snapshot = createSnapshot();
    const claudeRule = {
      repository: "github.com/pwrdrvr/pwragent",
      agent: { backend: "claude" as const },
      access: { pull_requests: "allow" as const },
    };
    snapshot.git.agentTools.rules = [claudeRule];
    const settings = createSettingsState(snapshot);
    render(
      <SettingsScreen
        initialSection="git"
        initialSubsection="agent-forge-tools:github.com/pwrdrvr/pwragent"
        settings={settings}
        onClose={() => undefined}
      />,
    );
    const table = screen.getByRole("table", { name: "Rules for pwrdrvr/pwragent" });
    expect(within(table).getByRole("combobox", { name: "Comments for Claude" })).toHaveTextContent("Inherit (Auto)");
    chooseSelectOption(within(table).getByRole("combobox", { name: "Comments for Claude" }), "Allow");
    await waitFor(() => expect(settings.writeConfig).toHaveBeenCalledWith({
      git: {
        agentTools: {
          rules: [{ ...claudeRule, access: { pull_requests: "allow", comments: "allow" } }],
        },
      },
    }));
  });
});

describe("SettingsScreen segmented pending", () => {
  it("shows pending on a converted segmented group and clears it", async () => {
    let settleWrite!: () => void;
    const write = new Promise<boolean>((resolve) => {
      settleWrite = () => resolve(true);
    });
    const settings = createSettingsState();
    settings.writeConfig = vi.fn(() => write);

    render(<SettingsScreen settings={settings} onClose={() => undefined} />);

    fireEvent.click(screen.getByRole("button", { name: "Worktrees" }));

    const group = screen.getByRole("radiogroup", {
      name: "Where should worktrees live?",
    });
    // The fixture already selects "User home", and re-picking the selected
    // segment is deliberately a no-op, so drive the one that actually changes.
    const inRepo = within(group).getByRole("radio", { name: "In repository" });
    fireEvent.click(inRepo);

    // The group was hand-rolled markup before the pending rollout reached it,
    // so this asserts the conversion actually wired the affordance rather
    // than only preserving the roles.
    await waitFor(() => {
      expect(document.querySelector(".settings-pending")).not.toBeNull();
    });
    expect(inRepo).toHaveAttribute("aria-busy", "true");
    expect(
      within(group).getByRole("radio", { name: "User home" }),
    ).not.toHaveAttribute("aria-busy");

    await act(async () => {
      settleWrite();
      await write;
    });

    expect(document.querySelector(".settings-pending")).toBeNull();
    expect(inRepo).not.toHaveAttribute("aria-busy");
  });

  it("ignores a re-click on the segment already selected", () => {
    const settings = createSettingsState();
    render(<SettingsScreen settings={settings} onClose={() => undefined} />);

    fireEvent.click(screen.getByRole("button", { name: "Worktrees" }));
    const group = screen.getByRole("radiogroup", {
      name: "Where should worktrees live?",
    });

    fireEvent.click(within(group).getByRole("radio", { name: "User home" }));

    expect(settings.writeConfig).not.toHaveBeenCalled();
    expect(document.querySelector(".settings-pending")).toBeNull();
  });

  it("leaves the appearance axes free of a pending affordance", () => {
    const settings = createSettingsState();
    render(<SettingsScreen settings={settings} onClose={() => undefined} />);

    fireEvent.click(screen.getByRole("button", { name: "General" }));

    // Theme applies optimistically — the window re-themes on the click — so
    // this group shares the segmented markup but deliberately takes no
    // tracker. A spinner here would report a wait that already ended.
    const theme = screen.queryByRole("radiogroup", { name: "Theme" });
    if (theme) {
      fireEvent.click(within(theme).getAllByRole("radio")[0]!);
      expect(document.querySelector(".settings-pending")).toBeNull();
    }
  });
});

describe("SettingsScreen color themes", () => {
  it("picks the dark and light themes independently", () => {
    const controller: AppearanceController = {
      appearance: {
        theme: "system",
        darkTheme: "tangerine-dark",
        lightTheme: "tangerine-light",
        density: "mission-control",
        sidebarTextSize: "md",
        transcriptTextSize: "md",
        calmMotion: false,
        fonts: { ...DESKTOP_APPEARANCE_FONTS_DEFAULT },
        resolvedTheme: "dark",
      },
      setTheme: vi.fn(),
      setDarkTheme: vi.fn(),
      setLightTheme: vi.fn(),
      setDensity: vi.fn(),
      setSidebarTextSize: vi.fn(),
      setTranscriptTextSize: vi.fn(),
      setCalmMotion: vi.fn(),
      setFonts: vi.fn(),
      setAppearance: vi.fn(),
    };
    render(
      <SettingsScreen
        appearanceController={controller}
        settings={createSettingsState()}
        onClose={() => undefined}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "General" }));

    // Each picker offers only its own scheme's themes.
    const dark = screen.getByRole("combobox", { name: "Dark theme" });
    const light = screen.getByRole("combobox", { name: "Light theme" });
    // PwrAgent's own pairs first, then the community palettes.
    expect(selectOptionLabels(dark)).toEqual([
      "Tangerine",
      "Gray",
      "Blue",
      "Phosphor",
      "Catppuccin Mocha",
      "Solarized Dark",
    ]);
    expect(selectOptionLabels(light)).toEqual([
      "Tangerine",
      "Gray",
      "Blue",
      "Catppuccin Latte",
      "Solarized Light",
    ]);

    chooseSelectOption(dark, "Solarized Dark");
    expect(controller.setDarkTheme).toHaveBeenCalledWith("solarized-dark");
    expect(controller.setLightTheme).not.toHaveBeenCalled();

    chooseSelectOption(light, /Blue/);
    expect(controller.setLightTheme).toHaveBeenCalledWith("blue-light");
  });

  it("marks the row on screen, credits community palettes, and offers the pair", () => {
    const controller: AppearanceController = {
      appearance: {
        theme: "dark",
        darkTheme: "catppuccin-mocha",
        lightTheme: "tangerine-light",
        density: "mission-control",
        sidebarTextSize: "md",
        transcriptTextSize: "md",
        calmMotion: false,
        fonts: { ...DESKTOP_APPEARANCE_FONTS_DEFAULT },
        resolvedTheme: "dark",
      },
      setTheme: vi.fn(),
      setDarkTheme: vi.fn(),
      setLightTheme: vi.fn(),
      setDensity: vi.fn(),
      setSidebarTextSize: vi.fn(),
      setTranscriptTextSize: vi.fn(),
      setCalmMotion: vi.fn(),
      setFonts: vi.fn(),
      setAppearance: vi.fn(),
    };
    render(
      <SettingsScreen
        appearanceController={controller}
        settings={createSettingsState()}
        onClose={() => undefined}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "General" }));

    const darkRow = screen.getByRole("combobox", { name: "Dark theme" })
      .closest(".settings-field") as HTMLElement;
    const lightRow = screen.getByRole("combobox", { name: "Light theme" })
      .closest(".settings-field") as HTMLElement;
    expect(within(darkRow).getByText("Showing")).toBeInTheDocument();
    expect(within(lightRow).queryByText("Showing")).toBeNull();
    expect(within(lightRow).getByText(/Not used while Theme is Dark\./)).toBeInTheDocument();
    expect(within(darkRow).getByRole("link", { name: "Catppuccin" }))
      .toHaveAttribute("href", "https://catppuccin.com/licensing/");
    expect(within(lightRow).queryByRole("link")).toBeNull();

    // Picking a theme offers its pair for the other scheme, and only a
    // click applies it.
    chooseSelectOption(screen.getByRole("combobox", { name: "Dark theme" }), "Solarized Dark");
    expect(controller.setLightTheme).not.toHaveBeenCalled();
    fireEvent.click(within(darkRow).getByRole("button", { name: "Use Solarized Light" }));
    expect(controller.setLightTheme).toHaveBeenCalledWith("solarized-light");
    expect(within(darkRow).queryByRole("button", { name: "Use Solarized Light" })).toBeNull();

    // Catppuccin Latte is already the dark theme's pair, so nothing is offered.
    chooseSelectOption(screen.getByRole("combobox", { name: "Light theme" }), "Catppuccin Latte");
    expect(within(lightRow).queryByRole("button", { name: /^Use / })).toBeNull();
    chooseSelectOption(screen.getByRole("combobox", { name: "Light theme" }), /Blue/);
    fireEvent.click(within(lightRow).getByRole("button", { name: "Not now" }));
    expect(controller.setDarkTheme).toHaveBeenCalledTimes(1);
    expect(within(lightRow).queryByRole("button", { name: /^Use / })).toBeNull();

    // Phosphor is dark only: it has no light pair to offer.
    chooseSelectOption(screen.getByRole("combobox", { name: "Dark theme" }), /Phosphor/);
    expect(controller.setDarkTheme).toHaveBeenLastCalledWith("phosphor-dark");
    expect(within(darkRow).queryByRole("button", { name: /^Use / })).toBeNull();
  });
});

function createArchivedSnapshot(
  threadId: string,
  archivedAt: number,
): WorktreeSnapshotSummary {
  return {
    id: `snapshot-${threadId}-${archivedAt}`,
    backend: "codex",
    threadId,
    worktreePath: `/worktrees/${threadId}`,
    repositoryPath: "/repo/PwrAgnt",
    snapshotRef: `refs/archive/${threadId}`,
    snapshotCommit: "abc123",
    createdAt: archivedAt,
    archivedAt,
    state: "archived",
    ignoredFilesExcluded: true,
  };
}

/** A focused platform page with one approved surface, "team-alerts", and one
 *  Agent it can route to. Resolves to the surface's Assign button once that
 *  can be clicked. */
async function renderPlatformPageWithApprovedSurface(
  platform: "slack" | "feishu",
): Promise<HTMLElement> {
  const baseSnapshot = createSnapshot();
  const { feishu, slack } = baseSnapshot.messaging;
  const snapshot = createSnapshot({
    messaging: {
      ...baseSnapshot.messaging,
      slack: platform === "slack"
        ? {
            ...slack,
            authorizedChannels: {
              value: [{ id: "C012ABCDEF0", displayName: "team-alerts" }],
              source: "config",
            },
          }
        : slack,
      feishu: platform === "feishu"
        ? {
            ...feishu,
            authorizedChats: {
              value: [{ id: "oc_fixture0001", displayName: "team-alerts" }],
              source: "config",
            },
          }
        : feishu,
    },
  });
  const routes: ListMessagingRoutesResponse = {
    eligibleAgents: [
      {
        backend: "codex",
        threadId: "agent-1",
        label: "Jeeves",
        backendLabel: "OpenAI",
        backendAvailable: true,
        available: true,
      },
    ],
    defaultAgents: [],
    bindings: [],
    observedSurfaces: [],
  };

  render(
    <SettingsScreen
      desktopApi={{
        listMessagingRoutes: vi.fn(async () => routes),
        onMessagingBindingsChanged: () => () => undefined,
      }}
      initialSection="messaging"
      initialSubsection={platform}
      settings={createSettingsState(snapshot)}
      onClose={() => undefined}
    />,
  );

  const assign = await screen.findByRole("button", {
    name: "Assign default Agent for team-alerts",
  });
  await waitFor(() => expect(assign).toBeEnabled());
  return assign;
}

/** A contrived local command connection, as main reports it. */
function localCommandConnection(
  overrides: Partial<McpConnectionStatus> = {},
): McpConnectionStatus {
  return {
    id: "project-files",
    displayName: "Project files",
    serverUrl: "stdio:project-files",
    authMode: "none",
    kind: "stdio",
    enabled: true,
    toolApproval: "auto",
    createdAt: 1,
    updatedAt: 1,
    configured: true,
    state: "ready",
    stdio: {
      command: "/opt/fixture/bin/npx",
      args: ["-y", "@modelcontextprotocol/server-filesystem", "/home/example/My Projects"],
      env: [
        { name: "FIXTURE_ROOT", secret: false, value: "/home/example" },
        { name: "FIXTURE_TOKEN", secret: true },
      ],
    },
    ...overrides,
  };
}

function messagingRoutesHeader(): Element | null {
  return document.querySelector(
    '[aria-controls="settings-section-messaging-routes-body"]',
  );
}

/**
 * Expands Experimental → Soon to be removed. Its collapse state outlives a
 * test, so only a collapsed group is toggled.
 */
function openSoonToBeRemoved() {
  const header = screen.getByRole("button", { name: /Soon to be removed/ });
  if (header.getAttribute("aria-expanded") === "false") fireEvent.click(header);
}

describe("SettingsScreen", () => {
  it("shows and copies a runnable Linux update fallback after a failed check", async () => {
    const manualUpdate = {
      description: "Close PwrAgent and run this command in a terminal.",
      command: "curl -fL -o PwrAgent.deb https://example.test/PwrAgent.deb && sudo apt install ./PwrAgent.deb",
    };
    const desktopApi = {
      checkForAppUpdates: vi.fn(async () => ({ status: "error" as const, message: "offline", manualUpdate })),
      copyText: vi.fn(async () => undefined),
    };
    render(
      <SettingsScreen
        initialSection="updates"
        desktopApi={desktopApi}
        settings={createSettingsState()}
        onClose={() => undefined}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Check for Update" }));
    const copy = await screen.findByRole("button", { name: "Copy update command" });
    expect(screen.getByText(manualUpdate.description)).toBeInTheDocument();
    expect(screen.getByText(manualUpdate.command)).toBeInTheDocument();
    fireEvent.click(copy);
    expect(desktopApi.copyText).toHaveBeenCalledWith(manualUpdate.command);
  });

  it("shows the selected-release fallback when downloading fails after an available check", async () => {
    let receiveStatus: ((status: import("../../../../../shared/app-metadata").AppUpdateStatus) => void) | undefined;
    const manualUpdate = {
      description: "Install v1.1.0-beta.2 from a terminal.",
      command: "curl -fL https://example.test/v1.1.0-beta.2.deb -o PwrAgent.deb && sudo apt install ./PwrAgent.deb",
    };
    const desktopApi = {
      checkForAppUpdates: vi.fn(async () => ({ status: "available" as const, version: "1.1.0-beta.2" })),
      onAppUpdateStatus: vi.fn((listener: NonNullable<typeof receiveStatus>) => { receiveStatus = listener; return () => undefined; }),
      copyText: vi.fn(async () => undefined),
    };
    render(<SettingsScreen initialSection="updates" desktopApi={desktopApi} settings={createSettingsState()} onClose={() => undefined} />);
    fireEvent.click(screen.getByRole("button", { name: "Check for Update" }));
    await screen.findByText(/Update available: v1.1.0-beta.2/);
    act(() => receiveStatus?.({ status: "error", message: "download interrupted", manualUpdate }));
    expect(screen.getByText(/Update failed: download interrupted/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Copy update command" }));
    expect(desktopApi.copyText).toHaveBeenCalledWith(manualUpdate.command);
  });

  it("keeps terminal fallback instructions when the error event precedes the check result", async () => {
    let receiveStatus: ((status: import("../../../../../shared/app-metadata").AppUpdateStatus) => void) | undefined;
    let resolveCheck: ((result: { status: "available"; version: string }) => void) | undefined;
    const desktopApi = {
      checkForAppUpdates: vi.fn(() => new Promise<{ status: "available"; version: string }>((resolve) => { resolveCheck = resolve; })),
      onAppUpdateStatus: (listener: NonNullable<typeof receiveStatus>) => { receiveStatus = listener; return () => undefined; },
    };
    render(<SettingsScreen initialSection="updates" desktopApi={desktopApi} settings={createSettingsState()} onClose={() => undefined} />);
    fireEvent.click(screen.getByRole("button", { name: "Check for Update" }));
    await act(async () => {
      receiveStatus?.({ status: "error", message: "download interrupted", manualUpdate: { description: "Install the selected beta.", command: "sudo apt install ./beta.deb" } });
      resolveCheck?.({ status: "available", version: "1.1.0-beta.2" });
    });
    expect(screen.getByText("sudo apt install ./beta.deb")).toBeInTheDocument();
    expect(screen.getByText(/Update failed: download interrupted/)).toBeInTheDocument();
  });

  it("uses the current window catalog for model selector previews as backends arrive and leave", async () => {
    const target = { backend: "codex" as const, model: "fixture-mini" };
    const factoryRouting = vi.fn<NonNullable<DesktopApi["factoryRouting"]>>(async request => ({
      rules: [],
      decision: request.action === "preview" ? {
        original: target, effective: target, matchedRuleIds: [], matchedRules: [],
        changed: false, auditReason: "unchanged", diagnostics: [],
      } : undefined,
    }));
    const settings = createSettingsState();
    const view = (cachedBackends: BackendSummary[]) => (
      <SettingsScreen initialSection="saved-prompts" settings={settings} cachedBackends={cachedBackends}
        desktopApi={{ factoryRouting }} onClose={() => undefined} />
    );
    const { rerender } = render(view([]));
    const preview = await screen.findByRole("button", { name: "Dry run" });
    expect(preview).toBeDisabled();
    const catalog = {
      kind: target.backend, label: "Codex", available: true,
      launchpadOptions: { models: [{ id: target.model, label: "Fixture Mini" }] },
    } as BackendSummary;
    rerender(view([catalog]));
    const picker = screen.getByRole("combobox", { name: "Caller's model" });
    expect(picker).toHaveTextContent("Codex · Fixture Mini");
    chooseSelectOption(screen.getByRole("combobox", { name: "Selection" }), "One model");
    expect(preview).toBeEnabled();
    await act(async () => { fireEvent.click(preview); });
    expect(factoryRouting).toHaveBeenLastCalledWith(expect.objectContaining({
      action: "preview",
      selection: { worker: { kind: "unassigned" }, model: { kind: "concrete", target } },
    }));
    rerender(view([{ ...catalog, available: false }]));
    expect(preview).toBeDisabled();
    expect(picker).not.toHaveTextContent("Fixture Mini");
  });

  it.each([
    {
      models: codexCatalogModels(),
      rows: ["Provider default", ...CURRENT_CODEX_MODEL_LABELS],
      other: SUPERSEDED_CODEX_MODEL_LABELS,
      count: 8,
    },
    {
      // The property's smallest counterexample: one model per provider.
      models: [{ id: "gpt-6.1-sol", label: "GPT-6.1-Sol" }, PROVIDER_MODEL],
      rows: ["Provider default", "GPT-6.1-Sol"],
      other: [],
      count: 1,
    },
  ])("keeps OpenAI defaults scoped like the launchpad provider picker ($count models)", async ({ models, rows, other, count }) => {
    const cachedBackends = [{
      kind: "codex",
      label: "OpenAI",
      available: true,
      methods: [],
      capabilities: { createThread: true },
      executionModes: [],
      launchpadOptions: { models },
    }] as unknown as BackendSummary[];
    const listAcpAgents = vi.fn<NonNullable<DesktopApi["listAcpAgents"]>>(
      async () => ({ fetchedAt: 1, entries: [] }),
    );
    render(
      <SettingsScreen
        cachedBackends={cachedBackends}
        desktopApi={{
          listAcpAgents,
          listBackends: async () => await new Promise<never>(() => undefined),
        }}
        initialSection="models"
        settings={createSettingsState()}
        onClose={() => undefined}
      />,
    );

    expectModelSettingsToList(openModelSettings("OpenAI default model"), { rows, groups: [], other });
    const field = modelSettingsPill("OpenAI default model").closest(".settings-field") as HTMLElement;
    expect(within(field).getByText(`${count} discovered model${count === 1 ? "" : "s"}`)).toBeInTheDocument();
    // Let the mount's agent read land inside act.
    await waitFor(() => expect(listAcpAgents).toHaveBeenCalled());
    await act(async () => undefined);
  });

  it("offers exactly the launchpad's OpenAI models as defaults for any Codex catalog", async () => {
    await fc.assert(fc.asyncProperty(codexCatalogArbitrary, async (models) => {
      const cachedBackends = [{
        kind: "codex",
        label: "OpenAI",
        available: true,
        methods: [],
        capabilities: { createThread: true },
        executionModes: [],
        launchpadOptions: { models },
      }] as unknown as BackendSummary[];
      const listAcpAgents = vi.fn<NonNullable<DesktopApi["listAcpAgents"]>>(
        async () => ({ fetchedAt: 1, entries: [] }),
      );
      try {
        render(
          <SettingsScreen
            cachedBackends={cachedBackends}
            desktopApi={{
              listAcpAgents,
              listBackends: async () => await new Promise<never>(() => undefined),
            }}
            initialSection="models"
            settings={createSettingsState()}
            onClose={() => undefined}
          />,
        );
        expectModelSettingsToList(openModelSettings("OpenAI default model"), expectedModelDropdown({
          kind: "codex",
          models: buildProviderPickerEntries(cachedBackends)
            .find((entry) => entry.value === "codex")!.models,
          leading: ["Provider default"],
          otherInline: true,
        }));
        await waitFor(() => expect(listAcpAgents).toHaveBeenCalled());
        await act(async () => undefined);
      } finally {
        cleanup();
      }
    }), { numRuns: 10 });
  });

  it("saves a chosen default model with that model's default reasoning", async () => {
    const cachedBackends = [{
      kind: "codex",
      label: "OpenAI",
      available: true,
      methods: [],
      capabilities: { createThread: true },
      executionModes: [],
      launchpadOptions: {
        models: [{
          id: "gpt-6-astra",
          label: "GPT-6-Astra",
          supportsReasoning: true,
          reasoningEfforts: ["low", "medium", "high"],
          defaultReasoningEffort: "medium",
        }],
      },
    }] as unknown as BackendSummary[];
    const listAcpAgents = vi.fn<NonNullable<DesktopApi["listAcpAgents"]>>(
      async () => ({ fetchedAt: 1, entries: [] }),
    );
    const settings = createSettingsState();
    render(
      <SettingsScreen
        cachedBackends={cachedBackends}
        desktopApi={{
          listAcpAgents,
          listBackends: async () => await new Promise<never>(() => undefined),
        }}
        initialSection="models"
        settings={settings}
        onClose={() => undefined}
      />,
    );

    chooseModelSettingsOption("Model", "GPT-6-Astra", "OpenAI default model");
    await waitFor(() => {
      expect(settings.writeConfig).toHaveBeenLastCalledWith({
        models: {
          providerDefaults: {
            codex: {
              model: "gpt-6-astra",
              reasoningEffortsByModel: { "gpt-6-astra": "medium" },
            },
          },
        },
      });
    });
    await waitFor(() => expect(listAcpAgents).toHaveBeenCalled());
    await act(async () => undefined);
  });

  it("saves an endpoint's model, reasoning, and access under its own provider identity", async () => {
    const snapshot = createSnapshot();
    snapshot.models.providerDefaults = {
      codex: { model: "gpt-test", reasoningEffortsByModel: { "gpt-test": "high" }, executionMode: "full-access" },
      "codex-provider:mathos": { model: "@mathos/one", reasoningEffortsByModel: { "@mathos/one": "low" } },
    };
    const settings = createSettingsState(snapshot);
    const cachedBackends = [{
      kind: "codex", label: "OpenAI", available: true, methods: [], capabilities: { createThread: true },
      executionModes: (["auto", "default", "full-access"] as const).map((mode) => ({ mode, label: mode, available: true })),
      launchpadOptions: { models: [
        { id: "gpt-test", label: "GPT test" },
        { id: "@mathos/one", label: "Math one", providerId: "mathos", providerLabel: "MathOS", reasoningEfforts: ["low", "high"] },
        { id: "@mathos/two", label: "Math two", providerId: "mathos", providerLabel: "MathOS", defaultReasoningEffort: "high" },
      ] },
    }] as unknown as BackendSummary[];
    const listAcpAgents = vi.fn(async () => ({ fetchedAt: 1, entries: [] }));
    render(<SettingsScreen
      cachedBackends={cachedBackends}
      desktopApi={{ listAcpAgents, listBackends: async () => await new Promise<never>(() => undefined) }}
      initialSection="models" settings={settings} onClose={() => undefined}
    />);
    expect(modelSettingsOptionNames("Model", "MathOS default model")).toEqual([
      "Provider default", "Math one", "Math two",
    ]);
    chooseModelSettingsOption("Model", "Math two", "MathOS default model");
    await waitFor(() => expect(settings.writeConfig).toHaveBeenLastCalledWith({ models: { providerDefaults: {
      ...snapshot.models.providerDefaults,
      "codex-provider:mathos": {
        model: "@mathos/two", reasoningEffortsByModel: { "@mathos/one": "low", "@mathos/two": "high" },
      },
    } } }));
    chooseEffort("high", "MathOS default model");
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    await waitFor(() => expect(settings.writeConfig).toHaveBeenLastCalledWith({ models: { providerDefaults: {
      ...snapshot.models.providerDefaults,
      "codex-provider:mathos": { model: "@mathos/one", reasoningEffortsByModel: { "@mathos/one": "high" } },
    } } }));
    chooseSelectOption(screen.getByLabelText("MathOS access for new threads"), "Default Access");
    await waitFor(() => expect(settings.writeConfig).toHaveBeenLastCalledWith({ models: { providerDefaults: {
      ...snapshot.models.providerDefaults,
      "codex-provider:mathos": {
        model: "@mathos/one", reasoningEffortsByModel: { "@mathos/one": "low" }, executionMode: "default",
      },
    } } }));
    await waitFor(() => expect(listAcpAgents).toHaveBeenCalled());
    await act(async () => undefined);
  });

  it("renders cached provider models and keeps mount-only catalog reads passive", async () => {
    const cachedBackends: BackendSummary[] = [
      {
        kind: "codex",
        label: "OpenAI",
        available: true,
        methods: [],
        capabilities: {
          listThreads: true,
          createThread: true,
          resumeThread: true,
          renameThread: true,
          readThread: true,
          startTurn: true,
          interruptTurn: true,
          steerTurn: true,
          transcriptPagination: true,
          toolUse: true,
          approvalRequests: true,
          multiDirectoryThreads: true,
        },
        executionModes: [],
        launchpadOptions: {
          models: [
            {
              id: "gpt-5.6-sol",
              label: "GPT-5.6-Sol",
              supportsReasoning: true,
              reasoningEfforts: ["high", "xhigh"],
            },
          ],
        },
      },
    ];
    const listBackends = vi.fn<NonNullable<DesktopApi["listBackends"]>>(
      async () => await new Promise<never>(() => undefined),
    );
    const listAcpAgents = vi.fn<NonNullable<DesktopApi["listAcpAgents"]>>(async () => ({
      fetchedAt: 1000,
      entries: [
        {
          backendId: "acp:grok",
          registryId: "grok",
          name: "Grok",
          authors: ["xAI"],
          distributionKind: "local",
          distributionSource: "/usr/bin/grok",
          installable: false,
          installed: true,
          installStatus: "installed",
          authStatus: "not-required",
          verificationStatus: "not-applicable",
          activeCommand: "/usr/bin/grok",
          instances: [
            { command: "/usr/bin/grok", version: "1.0.0", source: "path" },
            {
              command: "/opt/homebrew/bin/grok",
              version: "0.9.0",
              source: "path",
            },
          ],
        } satisfies AcpAgentSettingsEntry,
      ],
    }));

    render(
      <SettingsScreen
        cachedBackends={cachedBackends}
        desktopApi={{ listAcpAgents, listBackends }}
        initialSection="models"
        settings={createSettingsState()}
        onClose={() => undefined}
      />,
    );

    expect(screen.getByText("1 discovered model")).toBeInTheDocument();
    expect(modelSettingsOptionNames("Model", "OpenAI default model")).toContain("GPT-5.6-Sol");
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    expect(screen.queryByText(/^No provider has reported a model catalog yet\./))
      .not.toBeInTheDocument();
    await waitFor(() => {
      expect(listBackends).toHaveBeenCalledWith({
        includeUnavailable: true,
      });
    });
    await waitFor(() => {
      expect(listAcpAgents).toHaveBeenCalled();
    });
    expect(
      listAcpAgents.mock.calls.every(([request]) => request?.refresh === false),
    ).toBe(true);
    expect(
      listBackends.mock.calls.every(
        ([request]) => request?.refreshModels === undefined,
      ),
    ).toBe(true);
    fireEvent.click(
      await screen.findByRole("button", { name: "Open Grok settings" }),
    );
    expect(await screen.findByLabelText("Grok manual path")).toBeDisabled();
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    expect(
      within(screen.getByLabelText("Grok installs")).getByRole("button", {
        name: "Use",
      }),
    ).toBeDisabled();
  });

  it("locks catalog refresh while settings are saving", async () => {
    const listBackends = vi.fn(async () => ({
      fetchedAt: 1000,
      backends: [],
    }));
    const settings = createSettingsState();
    settings.saving = true;

    render(
      <SettingsScreen
        desktopApi={{ listBackends }}
        initialSection="models"
        settings={settings}
        onClose={() => undefined}
      />,
    );

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Refresh all providers" }))
        .toBeDisabled();
    });
  });

  it("opens AI providers with the Providers list, Refresh and Set up an agent at its top", async () => {
    const listBackends = vi.fn(async () => ({ fetchedAt: 1000, backends: [] }));
    render(
      <SettingsScreen
        desktopApi={{ listBackends, ...createCatalogRefreshApi().api }}
        initialSection="models"
        settings={createSettingsState()}
        onClose={() => undefined}
      />,
    );

    const providers = await screen.findByRole("region", { name: "Providers" });
    const head = screen.getByRole("heading", { level: 1, name: "AI providers" })
      .closest(".settings-head");
    expect(head).not.toBeNull();
    // Only the section controls every Settings pane shares.
    expect(
      within(head as HTMLElement).queryAllByRole("button").map((button) => button.textContent),
    ).toEqual(["Collapse all", "Expand all"]);

    // The first card under the heading, above every defaults section.
    const cards = Array.from(
      head!.parentElement!.querySelectorAll(":scope > .settings-panel"),
    );
    expect(cards[0]).toBe(providers);

    // Refresh, then the primary Set up an agent, before the first provider row.
    const index = within(providers).getByLabelText("Provider index");
    const actions = within(providers).getAllByRole("button")
      .filter((button) => !index.contains(button))
      .filter((button) => !button.closest(".settings-panel__header"));
    expect(actions.map((button) => button.textContent)).toEqual([
      "Refresh all providers",
      "Set up an agent",
    ]);
    expect(actions[1]).toHaveClass("button--primary");
    for (const action of actions) {
      expect(
        action.compareDocumentPosition(index) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
    }
    expect(within(index).queryByRole("button", { name: /Set up an agent/ }))
      .not.toBeInTheDocument();

    fireEvent.click(actions[1]!);
    expect(await screen.findByRole("dialog", { name: "Set up an agent" }))
      .toBeInTheDocument();
  });

  it("runs the Models hub refresh in main and shows each provider's progress", async () => {
    const listBackends = vi.fn<NonNullable<DesktopApi["listBackends"]>>(
      async () => ({ fetchedAt: 1000, backends: [] }),
    );
    const listAcpAgents = vi.fn<NonNullable<DesktopApi["listAcpAgents"]>>(
      async () => ({ fetchedAt: 1000, entries: [] }),
    );
    const catalog = createCatalogRefreshApi();
    const running = catalogRefreshState({
      revision: 1,
      status: "running",
      phase: "Finding installed CLIs",
      providers: [
        {
          id: "codex",
          label: "Codex",
          status: "succeeded",
          modelCount: 5,
          startedAt: 1_000,
          finishedAt: 2_000,
        },
        {
          id: "grok",
          label: "Grok",
          status: "running",
          detail: "Opening a session",
          startedAt: 1_000,
        },
        { id: "kimi", label: "Kimi Code CLI", status: "pending" },
      ],
    });
    catalog.startProviderCatalogRefresh.mockResolvedValue(running);

    render(
      <SettingsScreen
        desktopApi={{ listAcpAgents, listBackends, ...catalog.api }}
        initialSection="models"
        settings={createSettingsState()}
        onClose={() => undefined}
      />,
    );

    const refresh = await screen.findByRole("button", {
      name: "Refresh all providers",
    });
    await waitFor(() => expect(listBackends).toHaveBeenCalled());
    fireEvent.click(refresh);

    const progress = await screen.findByRole("list", {
      name: "Provider refresh",
    });
    expect(catalog.startProviderCatalogRefresh).toHaveBeenCalledTimes(1);
    // Discovery belongs to main's run; the renderer only reads caches.
    expect(
      listBackends.mock.calls.every(
        ([request]) => request?.refreshModels === undefined,
      ),
    ).toBe(true);
    expect(
      listAcpAgents.mock.calls.every(([request]) => request?.refresh !== true),
    ).toBe(true);
    expect(within(progress).getByText("Finding installed CLIs")).toBeInTheDocument();
    expect(within(progress).getByText("5 models")).toBeInTheDocument();
    expect(within(progress).getByText("Opening a session")).toBeInTheDocument();
    expect(within(progress).getByText("Waiting")).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent(
      "Refreshing… 1 of 3 done",
    );
    expect(
      screen.queryByRole("button", { name: "Refresh all providers" }),
    ).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Cancel refresh" }));
    await waitFor(() => {
      expect(catalog.cancelProviderCatalogRefresh).toHaveBeenCalledWith({
        runId: 1,
      });
    });

    listBackends.mockClear();
    act(() => {
      catalog.emit(
        catalogRefreshState({
          ...running,
          revision: 2,
          status: "cancelled",
          finishedAt: 3_000,
          providers: running.providers.map((provider) =>
            provider.status === "succeeded"
              ? provider
              : { ...provider, status: "cancelled", finishedAt: 3_000 },
          ),
        }),
      );
    });

    expect(
      await screen.findByRole("button", { name: "Refresh all providers" }),
    ).toBeEnabled();
    // The cancelled rows stay up, so the provider that hung is named.
    expect(
      within(screen.getByRole("list", { name: "Provider refresh" }))
        .getAllByText("Cancelled"),
    ).toHaveLength(2);
    await waitFor(() => {
      expect(listBackends).toHaveBeenCalledWith({ includeUnavailable: true });
    });
  });

  it("shows a refresh already running when Settings opens mid-run", async () => {
    const catalog = createCatalogRefreshApi();
    const running = catalogRefreshState({
      revision: 4,
      status: "running",
      providers: [
        {
          id: "codex",
          label: "Codex",
          status: "running",
          detail: "Reading models and account",
          startedAt: 1_000,
        },
      ],
    });
    catalog.readProviderCatalogRefresh.mockResolvedValue({ state: running });

    render(
      <SettingsScreen
        desktopApi={{
          listBackends: async () => ({ fetchedAt: 1000, backends: [] }),
          ...catalog.api,
        }}
        initialSection="models"
        settings={createSettingsState()}
        onClose={() => undefined}
      />,
    );

    expect(
      await screen.findByText("Reading models and account"),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Cancel refresh" })).toBeInTheDocument();

    // A snapshot older than the one on screen must not replace it.
    act(() => {
      catalog.emit(
        catalogRefreshState({
          ...running,
          revision: 3,
          providers: [
            { id: "codex", label: "Codex", status: "pending" },
          ],
        }),
      );
    });
    expect(screen.getByText("Reading models and account")).toBeInTheDocument();
  });

  it("summarizes a refresh that reached every provider", async () => {
    const catalog = createCatalogRefreshApi();
    catalog.readProviderCatalogRefresh.mockResolvedValue({
      state: catalogRefreshState({
        revision: 9,
        status: "completed",
        finishedAt: 13_000,
        providers: [
          {
            id: "codex",
            label: "Codex",
            status: "succeeded",
            modelCount: 5,
            startedAt: 1_000,
            finishedAt: 2_000,
          },
          {
            id: "qwen",
            label: "Qwen Code",
            status: "skipped",
            detail: "Not installed",
            finishedAt: 4_000,
          },
        ],
      }),
    });

    render(
      <SettingsScreen
        desktopApi={{
          listBackends: async () => ({ fetchedAt: 1000, backends: [] }),
          ...catalog.api,
        }}
        initialSection="models"
        settings={createSettingsState()}
        onClose={() => undefined}
      />,
    );

    expect(
      await screen.findByText(
        "Last refresh updated 1 provider in 0:12. Skipped Qwen Code (not installed).",
      ),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("list", { name: "Provider refresh" }),
    ).not.toBeInTheDocument();
  });

  it("rediscovers a repaired executable before refreshing Codex models and settings", async () => {
    const repairedSnapshot = createSnapshot();
    const brokenSnapshot = createSnapshot();
    const command = repairedSnapshot.models.codex.discovery!.selectedCommand!;
    brokenSnapshot.models.codex.discovery = {
      candidates: [{
        command,
        executable: false,
        selected: false,
        source: "path",
        failureReason: `Command failed: ${command} --version`,
      }],
    };
    let cachedSnapshot = brokenSnapshot;
    let finishDiscovery!: () => void;
    const refreshCodexDiscovery = vi.fn<NonNullable<DesktopApi["refreshCodexDiscovery"]>>(
      () => new Promise((resolve) => {
        finishDiscovery = () => {
          cachedSnapshot = repairedSnapshot;
          resolve({ snapshot: repairedSnapshot });
        };
      }),
    );
    const refreshSettings = vi.fn();
    const noop = () => undefined;
    const settings = createSettingsState(brokenSnapshot);
    const listBackends = vi.fn<NonNullable<DesktopApi["listBackends"]>>(
      async () => ({ fetchedAt: 1000, backends: [] }),
    );
    const listAcpAgents = vi.fn<NonNullable<DesktopApi["listAcpAgents"]>>(
      async () => ({ fetchedAt: 1000, entries: [] }),
    );

    const desktopApi = { listAcpAgents, listBackends, refreshCodexDiscovery };
    function RecoveryHarness() {
      const [snapshot, setSnapshot] = useState(brokenSnapshot);
      const [notice, setNotice] = useState<AppNoticeToastNotice>();
      refreshSettings.mockImplementation(async () => setSnapshot(cachedSnapshot));
      return (
        <>
          <SettingsScreen
            desktopApi={desktopApi}
            initialSection="models"
            settings={{ ...settings, snapshot, refresh: refreshSettings }}
            onClose={noop}
          />
          <CodexLaunchNotice
            discovery={snapshot.models.codex.discovery}
            onNoticeChanged={setNotice}
            onOpenCodexSettings={noop}
          />
          <AppNoticeToast notice={notice} onDismiss={noop} />
        </>
      );
    }
    render(<RecoveryHarness />);

    const nav = screen.getByRole("navigation", { name: "Settings sections" });
    fireEvent.click(within(nav).getByRole("button", { name: "Codex" }));
    // Setup's one recheck of the runtime and its models.
    const setup = await screen.findByRole("list", { name: "Codex setup steps" });
    const refresh = within(setup.closest("section") ?? setup).getByRole("button", {
      name: "Check again",
    });
    await waitFor(() => expect(listBackends).toHaveBeenCalled());
    expect(refreshCodexDiscovery).not.toHaveBeenCalled();
    listBackends.mockClear();
    listAcpAgents.mockClear();
    fireEvent.click(refresh);

    expect(refreshCodexDiscovery).toHaveBeenCalledExactlyOnceWith({
      discoveryIntent: "settings-user-action",
    });
    expect(listBackends).not.toHaveBeenCalled();
    expect(refreshSettings).not.toHaveBeenCalled();
    expect(screen.getByRole("status")).toHaveTextContent("Codex installation failed to start");
    await act(async () => finishDiscovery());

    await waitFor(() => {
      expect(listBackends).toHaveBeenCalledExactlyOnceWith({
        discoveryIntent: "settings-user-action",
        includeUnavailable: true,
        refreshModels: "codex",
      });
    });
    await waitFor(() => expect(refreshSettings).toHaveBeenCalledOnce());
    expect(screen.queryByText("Codex installation failed to start")).not.toBeInTheDocument();
    expect(listAcpAgents).not.toHaveBeenCalled();
  });

  it("reports executable rediscovery failure without refreshing the stale Codex catalog", async () => {
    const settings = createSettingsState();
    const refreshCodexDiscovery = vi.fn(async () => {
      throw new Error("Codex executable rediscovery failed.");
    });
    const listBackends = vi.fn(async () => ({ fetchedAt: 1000, backends: [] }));
    render(
      <SettingsScreen
        desktopApi={{ listBackends, refreshCodexDiscovery }}
        initialSection="models"
        initialSubsection="codex"
        settings={settings}
        onClose={() => undefined}
      />,
    );
    const setup = await screen.findByRole("list", { name: "Codex setup steps" });
    const refresh = within(setup.closest("section") ?? setup).getByRole("button", {
      name: "Check again",
    });
    await waitFor(() => expect(refresh).toBeEnabled());
    listBackends.mockClear();
    fireEvent.click(refresh);

    expect(await screen.findByRole("alert")).toHaveTextContent("Codex executable rediscovery failed.");
    expect(listBackends).not.toHaveBeenCalled();
    expect(settings.refresh).not.toHaveBeenCalled();
    expect(refresh).toBeEnabled();
  });

  it("names the active PwrAgent Codex path environment override", () => {
    const base = createSnapshot();
    const snapshot = createSnapshot({
      models: {
        ...base.models,
        codex: {
          ...base.models.codex,
          path: {
            value: "C:\\nvm4w\\nodejs\\codex.ps1",
            source: "env",
          },
        },
      },
    });

    render(
      <SettingsScreen
        initialSection="models"
        initialSubsection="codex"
        settings={createSettingsState(snapshot)}
        onClose={() => undefined}
      />,
    );

    expect(screen.getByRole("textbox", { name: "Codex path" })).toBeDisabled();
    expect(
      screen.getByText(
        "PWRAGENT_CODEX_COMMAND controls this path for the current process.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/PWRDRVR_CODEX_COMMAND/)).not.toBeInTheDocument();
  });

  it("opens an environment from Settings → Environments and names it in the breadcrumb", async () => {
    const settings = createSettingsState();
    const desktopApi = {
      listCodexEnvironmentProjects: vi.fn(async () => ({
        projects: [{ path: "/fixture/code/demo", label: "demo" }],
      })),
      listCodexEnvironmentFiles: vi.fn(async () => ({
        directoryPath: "/fixture/code/demo",
        files: [{ fileName: "environment.toml", name: "Node dev", setupPlatforms: [], actionCount: 0 }],
      })),
      readCodexEnvironmentDocument: vi.fn(async () => ({
        status: "ok" as const,
        revision: "rev-1",
        sourcePath: "/fixture/code/demo/.codex/environments/environment.toml",
        document: {
          name: "Node dev",
          setup: { mode: "shared" as const, script: "pnpm install", platformScripts: {} },
          cleanup: { mode: "shared" as const, script: "", platformScripts: {} },
          actions: [],
        },
      })),
    } as unknown as DesktopApi;

    render(
      <SettingsScreen
        desktopApi={desktopApi}
        settings={settings}
        onClose={() => undefined}
      />,
    );
    fireEvent.click(
      within(screen.getByRole("navigation", { name: "Settings sections" }))
        .getByRole("button", { name: "Environments" }),
    );

    await act(async () => {
      fireEvent.click(screen.getByRole("switch", { name: /Pass setup variables to agents/ }));
    });
    expect(settings.writeConfig).toHaveBeenCalledWith({
      general: { passSetupVariablesToAgents: false },
    });

    fireEvent.click(await screen.findByRole("button", { name: "Open Node dev settings" }));
    await screen.findByRole("heading", { name: "Node dev", level: 1 });
    const titlebar = document.querySelector(".settings-titlebar")! as HTMLElement;
    expect(within(titlebar).getByRole("button", { name: "Environments" })).toBeInTheDocument();
    expect(titlebar.querySelector(".settings-titlebar__current")).toHaveTextContent("Node dev");
    // The editor is a page of Environments, so the nav still marks it.
    expect(
      within(screen.getByRole("navigation", { name: "Settings sections" }))
        .getByRole("button", { name: "Environments" }),
    ).toHaveAttribute("aria-current", "page");

    fireEvent.click(within(titlebar).getByRole("button", { name: "Environments" }));
    expect(await screen.findByRole("button", { name: "Open Node dev settings" })).toBeInTheDocument();
  });

  it("leaves terminal contrast off by default and writes only the opt-in", async () => {
    const controller: AppearanceController = {
      appearance: {
        theme: "system",
        darkTheme: "tangerine-dark",
        lightTheme: "tangerine-light",
        density: "mission-control",
        sidebarTextSize: "md",
        transcriptTextSize: "md",
        calmMotion: false,
        fonts: { ...DESKTOP_APPEARANCE_FONTS_DEFAULT },
        resolvedTheme: "dark",
      },
      setTheme: vi.fn(),
      setDarkTheme: vi.fn(),
      setLightTheme: vi.fn(),
      setDensity: vi.fn(),
      setSidebarTextSize: vi.fn(),
      setTranscriptTextSize: vi.fn(),
      setCalmMotion: vi.fn(),
      setFonts: vi.fn(),
      setAppearance: vi.fn(),
    };
    const settings = createSettingsState();
    render(
      <SettingsScreen
        appearanceController={controller}
        initialSection="general"
        settings={settings}
        onClose={() => undefined}
      />,
    );

    const toggle = screen.getByRole("switch", {
      name: "Raise low-contrast terminal text",
    });
    expect(toggle).not.toBeChecked();
    fireEvent.click(toggle);
    await waitFor(() => {
      expect(settings.writeConfig).toHaveBeenCalledWith({
        general: { appearance: { terminalMinimumContrast: true } },
      });
    });
  });

  it("waxes the context moon by default and writes the lunar cycle when chosen", async () => {
    const controller: AppearanceController = {
      appearance: {
        theme: "system",
        darkTheme: "tangerine-dark",
        lightTheme: "tangerine-light",
        density: "mission-control",
        sidebarTextSize: "md",
        transcriptTextSize: "md",
        calmMotion: false,
        fonts: { ...DESKTOP_APPEARANCE_FONTS_DEFAULT },
        resolvedTheme: "dark",
      },
      setTheme: vi.fn(),
      setDarkTheme: vi.fn(),
      setLightTheme: vi.fn(),
      setDensity: vi.fn(),
      setSidebarTextSize: vi.fn(),
      setTranscriptTextSize: vi.fn(),
      setCalmMotion: vi.fn(),
      setFonts: vi.fn(),
      setAppearance: vi.fn(),
    };
    const settings = createSettingsState();
    render(
      <SettingsScreen
        appearanceController={controller}
        initialSection="general"
        settings={settings}
        onClose={() => undefined}
      />,
    );

    const group = screen.getByRole("radiogroup", { name: "Context moon" });
    expect(within(group).getByRole("radio", { name: /^Wax to full/ }))
      .toHaveAttribute("aria-checked", "true");
    fireEvent.click(within(group).getByRole("radio", { name: /^Lunar cycle/ }));
    await waitFor(() => {
      expect(settings.writeConfig).toHaveBeenCalledWith({
        general: { appearance: { contextMoon: "lunar-cycle" } },
      });
    });
  });

  it("leaves calm motion off by default and switches it through the appearance controller", async () => {
    const controller: AppearanceController = {
      appearance: {
        theme: "system",
        darkTheme: "tangerine-dark",
        lightTheme: "tangerine-light",
        density: "mission-control",
        sidebarTextSize: "md",
        transcriptTextSize: "md",
        calmMotion: false,
        fonts: { ...DESKTOP_APPEARANCE_FONTS_DEFAULT },
        resolvedTheme: "dark",
      },
      setTheme: vi.fn(),
      setDarkTheme: vi.fn(),
      setLightTheme: vi.fn(),
      setDensity: vi.fn(),
      setSidebarTextSize: vi.fn(),
      setTranscriptTextSize: vi.fn(),
      setCalmMotion: vi.fn(),
      setFonts: vi.fn(),
      setAppearance: vi.fn(),
    };
    render(
      <SettingsScreen
        appearanceController={controller}
        initialSection="general"
        settings={createSettingsState()}
        onClose={() => undefined}
      />,
    );

    const toggle = screen.getByRole("switch", { name: "Calm motion" });
    expect(toggle).not.toBeChecked();
    await act(async () => {
      fireEvent.click(toggle);
    });
    // The controller owns the write and the live `<html data-motion>`
    // flip, like every other appearance axis.
    expect(controller.setCalmMotion).toHaveBeenCalledWith(true);
  });

  it("saves the HTML preview scripts setting", async () => {
    const settings = createSettingsState();
    render(
      <SettingsScreen
        initialSection="general"
        settings={settings}
        onClose={() => undefined}
      />,
    );

    const toggle = screen.getByRole("switch", { name: "Run scripts in HTML previews" });
    expect(toggle).not.toBeChecked();
    fireEvent.click(toggle);
    await waitFor(() => {
      expect(settings.writeConfig).toHaveBeenCalledWith({
        general: { htmlPreviewRunScripts: true },
      });
    });
  });

  it("turns opening SVGs interactive off with trust in their scripts", async () => {
    const base = createSnapshot();
    const settings = createSettingsState(createSnapshot({
      general: {
        ...base.general,
        interactiveSvgSkipNotice: { value: true, source: "config" },
        interactiveSvgAutoOpen: { value: false, source: "default" },
      },
    }));
    render(
      <SettingsScreen
        initialSection="general"
        settings={settings}
        onClose={() => undefined}
      />,
    );

    fireEvent.click(screen.getByRole("switch", { name: "Open SVGs interactive" }));
    await waitFor(() => {
      expect(settings.writeConfig).toHaveBeenCalledWith({
        general: { interactiveSvgAutoOpen: true },
      });
    });
    fireEvent.click(screen.getByRole("switch", { name: "Run SVG scripts without asking" }));
    await waitFor(() => {
      expect(settings.writeConfig).toHaveBeenCalledWith({
        general: { interactiveSvgSkipNotice: false, interactiveSvgAutoOpen: false },
      });
    });
  });

  it("commits an edited Codex path before an unrelated button action", async () => {
    const settings = createSettingsState();

    render(
      <SettingsScreen
        initialSection="models"
        initialSubsection="codex"
        settings={settings}
        onClose={() => undefined}
      />,
    );

    const codexPathInput = screen.getByRole("textbox", { name: "Codex path" });
    const generalButton = screen.getByRole("button", { name: "General" });
    fireEvent.change(codexPathInput, {
      target: { value: "C:\\nvm4w\\nodejs\\codex.ps1" },
    });
    fireEvent.blur(codexPathInput, { relatedTarget: generalButton });
    fireEvent.click(generalButton);

    await waitFor(() => {
      expect(settings.writeConfig).toHaveBeenCalledWith({
        models: {
          codex: {
            path: "C:\\nvm4w\\nodejs\\codex.ps1",
          },
        },
      });
    });
  });

  it("clamps accidental document scroll while mounted", async () => {
    Object.defineProperty(window, "scrollX", {
      configurable: true,
      value: 0,
    });
    Object.defineProperty(window, "scrollY", {
      configurable: true,
      value: 1481,
    });
    const scrollTo = vi.fn();
    Object.defineProperty(window, "scrollTo", {
      configurable: true,
      value: scrollTo,
    });
    const desktopApi = {
      logRendererDiagnostic: vi.fn(async () => undefined),
    };

    render(
      <SettingsScreen
        desktopApi={desktopApi}
        settings={createSettingsState()}
        onClose={() => undefined}
      />,
    );

    await waitFor(() => expect(scrollTo).toHaveBeenCalledWith(0, 0));
    expect(desktopApi.logRendererDiagnostic).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "warn",
        message: "Settings document scroll clamped.",
        details: expect.objectContaining({
          scrollX: 0,
          scrollY: 1481,
        }),
      }),
    );
  });

  it("keeps every section row inside the scrolling lane and the chrome outside it", () => {
    // Regression guard for the clipped nav. `.settings-nav` is
    // `overflow: hidden`, so a section row rendered as a direct child of
    // the nav does not scroll — it is painted below the clip and no
    // pointer can reach it. At the 640px MAIN_WINDOW_MIN_HEIGHT that was
    // the whole tail of the list (Experimental, Troubleshooting, About).
    //
    // jsdom has no layout, so this cannot assert the geometry; what it
    // can pin is the structural invariant the geometry rests on — every
    // row inside the lane, and the masthead + Exit deliberately outside
    // it so they stay put while the list scrolls under them.
    const { container } = render(
      <SettingsScreen
        settings={createSettingsState()}
        onClose={() => undefined}
      />,
    );

    const nav = container.querySelector(".settings-nav");
    const lane = container.querySelector(".settings-nav__sections");
    expect(nav).not.toBeNull();
    expect(lane).not.toBeNull();

    // Every scrolling part, not just the rows: the category groups, their
    // headings and the collapsible sublists come out of the same map, and a
    // refactor that hoisted the sublists out — to stop the scroller clipping
    // them, say — would leave a rows-only assertion green while group
    // children stopped scrolling with their parent row.
    for (const selector of [
      ".settings-nav__row",
      ".settings-nav__sublist",
      ".settings-nav__category",
      ".settings-nav__group-label",
    ]) {
      const members = [...container.querySelectorAll(selector)];
      expect(members.length).toBeGreaterThan(0);
      for (const member of members) {
        expect(lane?.contains(member)).toBe(true);
      }
    }

    // The pinned chrome is a sibling of the lane, not a passenger in it.
    for (const selector of [".settings-nav__masthead", ".settings-nav__exit"]) {
      const chrome = container.querySelector(selector);
      expect(chrome).not.toBeNull();
      expect(chrome?.parentElement).toBe(nav);
    }
  });

  it("lists every section once, under a category heading that is not a control", () => {
    render(
      <SettingsScreen
        settings={createSettingsState()}
        onClose={() => undefined}
      />,
    );
    const nav = screen.getByRole("navigation", { name: "Settings sections" });

    // Each category is a group named by its heading, in nav order, holding
    // its section rows in order, none listed twice. A section left out of
    // every category fails typecheck in SettingsScreen.tsx instead.
    const categories = within(nav).getAllByRole("group").map((group) => [
      document.getElementById(group.getAttribute("aria-labelledby") ?? "")
        ?.textContent,
      [...group.querySelectorAll(".settings-nav__button")].map(
        (button) => button.textContent,
      ),
    ]);
    expect(categories).toEqual([
      ["App", ["General", "Keyboard", "Saved Prompts", "Updates", "Applications", "Network & Proxy", "Profiles"]],
      ["Agents", ["AI Providers", "Plugins & MCPs", "Agent Presets", "Usage & Pricing"]],
      ["Projects", ["Git", "Worktrees", "Environments", "Factory"]],
      ["Threads", ["Thread Management", "Archived Threads"]],
      ["Remote Access", ["Messaging", "Access Control", "Federation"]],
      ["Support", ["Experimental", "Troubleshooting", "About"]],
    ]);
    expect(within(nav).getByRole("group", { name: "Agents" })).toContainElement(
      within(nav).getByRole("button", { name: "AI Providers" }),
    );

    // A heading is plain text: no route, no Tab stop, nothing to activate.
    const headings = [...nav.querySelectorAll(".settings-nav__group-label")];
    expect(headings).toHaveLength(6);
    for (const heading of headings) {
      expect(heading.tagName).toBe("P");
      expect(heading).not.toHaveAttribute("tabindex");
      expect(heading.closest("button, a")).toBeNull();
    }
  });

  it("opens a deep-linked section inside its category with the page marker", () => {
    render(
      <SettingsScreen
        initialSection="environments"
        settings={createSettingsState()}
        onClose={() => undefined}
      />,
    );
    const projects = within(
      screen.getByRole("navigation", { name: "Settings sections" }),
    ).getByRole("group", { name: "Projects" });
    expect(
      within(projects).getByRole("button", { name: "Environments" }),
    ).toHaveAttribute("aria-current", "page");
  });

  it("switches sections and saves settings", async () => {
    // A label targets one control directly. Repeating whole-page role/name
    // discovery for every switch dominated this navigation-and-save case.
    const getLabeledSwitch = (name: string) => {
      const control = screen.getByLabelText(name, { selector: '[role="switch"]' });
      expect(control).toBeVisible();
      return control;
    };
    const settings = createSettingsState();
    const desktopApi = {
      checkForAppUpdates: vi.fn(async () => ({
        status: "available" as const,
        version: "1.0.0-beta.8",
      })),
      readAppUpdateReleaseVersions: vi.fn(async () => ({
        fetchedAt: 1,
        stable: {
          latest: { version: "v1.0.0" },
          prerelease: { version: "v1.0.0-beta.7" },
        },
        beta: {
          latest: { version: "v1.1.0-beta.2" },
          prerelease: { version: "v1.1.0-alpha.7" },
        },
      })),
    };
    render(
      <SettingsScreen
        desktopApi={desktopApi}
        settings={settings}
        onClose={() => undefined}
      />,
    );

    const sections = screen.getByRole("navigation", { name: "Settings sections" });
    expect(within(sections).getByRole("button", { name: "General" })).toHaveAttribute(
      "aria-current",
      "page",
    );

    // General is on screen — asserted before the two negatives below, which
    // would otherwise also pass against a pane that had not rendered yet.
    expect(
      getLabeledSwitch("Confirm quit when threads or terminals are active"),
    ).toHaveAttribute("aria-checked", "true");
    // Updates is its own nav row now — General holds no release controls.
    expect(screen.queryByRole("heading", { name: "Updates" })).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Check for Update" }),
    ).toBeNull();
    fireEvent.click(
      getLabeledSwitch("Confirm quit when threads or terminals are active"),
    );
    await waitFor(() => {
      expect(settings.writeConfig).toHaveBeenCalledWith({
        general: {
          confirmQuitWithInProgressThreads: false,
        },
      });
    });
    expect(
      getLabeledSwitch("Move a thread to the top when its turn finishes"),
    ).toHaveAttribute("aria-checked", "true");
    fireEvent.click(
      getLabeledSwitch("Move a thread to the top when its turn finishes"),
    );
    await waitFor(() => {
      expect(settings.writeConfig).toHaveBeenCalledWith({
        general: {
          attentionPromoteOnTurnEnd: false,
        },
      });
    });
    expect(
      getLabeledSwitch("Start reviews with Auto-fix on"),
    ).toHaveAttribute("aria-checked", "true");
    fireEvent.click(getLabeledSwitch("Start reviews with Auto-fix on"));
    await waitFor(() => {
      expect(settings.writeConfig).toHaveBeenCalledWith({
        general: {
          autoFixReviews: false,
        },
      });
    });
    const followUps = screen.getByRole("radiogroup", { name: "Follow-up behavior" });
    expect(within(followUps).getByRole("radio", { name: /^Steer/ }))
      .toHaveAttribute("aria-checked", "true");
    fireEvent.click(within(followUps).getByRole("radio", { name: /^Queue/ }));
    await waitFor(() => {
      expect(settings.writeConfig).toHaveBeenCalledWith({
        general: {
          followUpBehavior: "queue",
        },
      });
    });
    expect(
      getLabeledSwitch("Show pinned threads in a group at the top"),
    ).toHaveAttribute("aria-checked", "true");
    fireEvent.click(
      getLabeledSwitch("Show pinned threads in a group at the top"),
    );
    await waitFor(() => {
      expect(settings.writeConfig).toHaveBeenCalledWith({
        general: {
          pinnedThreadsOnTop: false,
        },
      });
    });
    expect(
      getLabeledSwitch("Run SVG scripts without asking"),
    ).toHaveAttribute("aria-checked", "false");
    // Opening interactive runs scripts, so it waits on trust, and says so.
    expect(
      screen.getByText(
        "Needs \u201cRun SVG scripts without asking\u201d: opening an SVG runs its scripts.",
      ),
    ).toBeInTheDocument();
    fireEvent.click(
      getLabeledSwitch("Run SVG scripts without asking"),
    );
    await waitFor(() => {
      expect(settings.writeConfig).toHaveBeenCalledWith({
        general: {
          interactiveSvgSkipNotice: true,
        },
      });
    });
    expect(
      getLabeledSwitch("Use PwrAgent PDF analysis"),
    ).toHaveAttribute("aria-checked", "true");
    fireEvent.click(
      getLabeledSwitch("Use PwrAgent PDF analysis"),
    );
    await waitFor(() => {
      expect(settings.writeConfig).toHaveBeenCalledWith({
        general: {
          pdfAnalysisEnabled: false,
        },
      });
    });
    expect(
      screen.queryByRole("switch", { name: "Developer Mode" }),
    ).not.toBeInTheDocument();
    fireEvent.click(
      within(sections).getByRole("button", { name: "Troubleshooting" }),
    );
    expect(
      screen.getByRole("heading", { name: "Chrome DevTools" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("heading", { name: "CPU and heap monitoring" }),
    ).toBeInTheDocument();
    expect(getLabeledSwitch("Developer Mode")).toHaveAttribute(
      "aria-checked",
      "false",
    );
    expect(
      screen.getByRole("button", { name: "Start Capture (Immediate)" }),
    ).toBeInTheDocument();

    fireEvent.click(getLabeledSwitch("Developer Mode"));
    await waitFor(() => {
      expect(settings.writeConfig).toHaveBeenCalledWith({
        general: {
          developerMode: true,
        },
      });
    });

    fireEvent.click(screen.getByRole("button", { name: "Start Capture (Immediate)" }));
    await waitFor(() => {
      expect(settings.writeConfig).toHaveBeenCalledWith({
        general: {
          hotCpuProfilingEnabled: true,
        },
      });
    });

    // "5 seconds" appears in both the profiling-start-delay and the
    // heap-snapshot-delay groups, so scope to the group under test.
    expect(
      within(
        screen.getByRole("radiogroup", { name: "Profiling start delay" }),
      ).getByRole("radio", { name: /5 seconds/ }),
    ).not.toBeDisabled();
    expect(screen.getByRole("checkbox", { name: "Slow burn" })).not.toBeDisabled();
    const chromiumTrace = getLabeledSwitch("Chromium trace");
    expect(chromiumTrace).toHaveAttribute("aria-checked", "false");
    fireEvent.click(chromiumTrace);
    await waitFor(() => {
      expect(settings.writeConfig).toHaveBeenCalledWith({
        general: { hotCpuProfilingCaptureChromiumTrace: true },
      });
    });
    expect(
      getLabeledSwitch("Smart heap snapshots"),
    ).toHaveAttribute("aria-checked", "false");
    expect(screen.getByRole("radio", { name: /2 snapshots/ })).toHaveAttribute(
      "aria-checked",
      "true",
    );
    expect(screen.getByRole("radio", { name: /3 snapshots/ })).toBeDisabled();
    fireEvent.click(getLabeledSwitch("Smart heap snapshots"));
    await waitFor(() => {
      expect(settings.writeConfig).toHaveBeenCalledWith({
        general: {
          hotCpuProfilingCaptureHeapSnapshot: true,
        },
      });
    });

    fireEvent.click(within(sections).getByRole("button", { name: "General" }));
    expect(
      getLabeledSwitch("Desktop notifications"),
    ).toHaveAttribute("aria-checked", "false");
    fireEvent.click(getLabeledSwitch("Desktop notifications"));
    await waitFor(() => {
      expect(settings.writeConfig).toHaveBeenCalledWith({
        general: {
          notificationsEnabled: true,
        },
      });
    });

    // Release controls are a nav row of their own, so the walk leaves General
    // to reach them and comes back for the rest of the page.
    fireEvent.click(within(sections).getByRole("button", { name: "Updates" }));
    expect(await screen.findByText("v1.0.0-beta.7")).toBeInTheDocument();
    expect(
      screen.getByRole("radio", { name: "Stable Latest — v1.0.0" }),
    ).toHaveAttribute("aria-checked", "true");
    // One tile, both axes — the two-control shape needed two clicks and two
    // writes to reach a slot, and each write had to re-send the axis the
    // operator had not touched.
    fireEvent.click(
      screen.getByRole("radio", { name: "Beta Latest — v1.1.0-beta.2" }),
    );
    await waitFor(() => {
      expect(settings.writeConfig).toHaveBeenCalledWith({
        updates: {
          train: "beta",
          channel: "latest",
        },
      });
    });
    fireEvent.click(
      screen.getByRole("radio", { name: "Stable Prerelease — v1.0.0-beta.7" }),
    );
    await waitFor(() => {
      expect(settings.writeConfig).toHaveBeenCalledWith({
        updates: {
          channel: "prerelease",
          train: "stable",
        },
      });
    });
    fireEvent.click(screen.getByRole("button", { name: "Check for Update" }));
    await waitFor(() => {
      expect(desktopApi.checkForAppUpdates).toHaveBeenCalledTimes(1);
    });
    expect(
      await screen.findByText(/Update available: v1.0.0-beta.8/),
    ).toBeInTheDocument();

    fireEvent.click(within(sections).getByRole("button", { name: "General" }));
    expect(screen.getByText("Pasted images", { selector: ".settings-group-label" })).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: "4096 patches" })).toHaveAttribute(
      "aria-checked",
      "true",
    );
    expect(screen.queryByRole("radio", { name: "1024 patches" })).not.toBeInTheDocument();
    expect(screen.queryByRole("radio", { name: "1536 patches" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("radio", { name: "Actual size" }));
    await waitFor(() => {
      expect(settings.writeConfig).toHaveBeenCalledWith({
        imageUploads: {
          pastedImageMaxPatches: 0,
        },
      });
    });

    fireEvent.click(within(sections).getByRole("button", { name: "Applications" }));
    expect(screen.getByRole("heading", { name: "Editor" })).toBeInTheDocument();
    expect(screen.getByText("VS Code")).toBeInTheDocument();
    expect(screen.getByText("/Applications/Visual Studio Code.app")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Terminal" })).toBeInTheDocument();
    expect(screen.getAllByText("Terminal").length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText("/System/Applications/Utilities/Terminal.app")).toBeInTheDocument();
    expect(screen.getByText("Ghostty")).toBeInTheDocument();
    expect(screen.getByText("/Applications/Ghostty.app")).toBeInTheDocument();
    // Applications is the inventory of every external program PwrAgent
    // runs, so the two command line tools render here as well as on Git —
    // the same components over the same config keys, not a copy.
    expect(
      screen.getByRole("heading", { name: "GitHub CLI (gh)" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Git" })).toBeInTheDocument();

    // The whole row is the control, so its accessible name names the
    // choice rather than repeating a bare "Use".
    fireEvent.click(
      screen.getByRole("button", {
        name: "Use Ghostty at /Applications/Ghostty.app",
      }),
    );
    await waitFor(() => {
      expect(settings.writeConfig).toHaveBeenCalledWith({
        applications: {
          terminal: {
            preferredId: "ghostty",
          },
        },
      });
    });

    fireEvent.click(within(sections).getByRole("button", { name: "Git" }));
    expect(
      screen.getByRole("heading", { name: "Repository & pull requests" }),
    ).toBeInTheDocument();

    // The Git setting defaults on when the config does not opt out.
    const backgroundPrPollingSwitch = getLabeledSwitch("Enable background pull request status");
    expect(backgroundPrPollingSwitch).toHaveAttribute("aria-checked", "true");
    fireEvent.click(backgroundPrPollingSwitch);
    await waitFor(() => {
      expect(settings.writeConfig).toHaveBeenCalledWith({
        git: { backgroundPrPolling: false },
      });
    });

    fireEvent.click(
      within(sections).getByRole("button", { name: "Usage & Pricing" }),
    );
    expect(
      screen.getByRole("heading", { name: "Usage & pricing" }),
    ).toBeInTheDocument();
    const monitorSuggestions = getLabeledSwitch("Monitor job suggestions");
    expect(monitorSuggestions).toHaveAttribute("aria-checked", "true");
    fireEvent.click(monitorSuggestions);
    await waitFor(() => {
      expect(settings.writeConfig).toHaveBeenCalledWith({
        general: { toolOutputAlerts: { monitorJobSuggestionsEnabled: false } },
      });
    });
    expect(
      screen.getByRole("heading", { name: "Alerts" }),
    ).toBeInTheDocument();
    expect(
      getLabeledSwitch("Repeated large tool outputs"),
    ).toHaveAttribute("aria-checked", "true");
    expect(
      screen.getByText(/This trigger does not use the calls-per-turn setting/),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/Cap-hit alerts remain immediate/),
    ).toBeInTheDocument();
    fireEvent.change(
      screen.getByRole("spinbutton", {
        name: "Active turn spend threshold",
      }),
      { target: { value: "7.50" } },
    );
    fireEvent.blur(
      screen.getByRole("spinbutton", {
        name: "Active turn spend threshold",
      }),
    );
    await waitFor(() => {
      expect(settings.writeConfig).toHaveBeenCalledWith({
        general: {
          spendAlerts: {
            activeTurnSpendThresholdUsd: 7.5,
          },
        },
      });
    });
    const threadSpend = getLabeledSwitch("Total thread spend");
    expect(threadSpend).toHaveAttribute("aria-checked", "false");
    expect(screen.getByRole("spinbutton", { name: "Total thread spend threshold" })).toBeDisabled();
    fireEvent.click(threadSpend);
    await waitFor(() => {
      expect(settings.writeConfig).toHaveBeenCalledWith({
        general: {
          spendAlerts: {
            threadSpendEnabled: true,
          },
        },
      });
    });
    fireEvent.change(screen.getByRole("spinbutton", { name: "Calls per turn" }), {
      target: { value: "7" },
    });
    fireEvent.blur(screen.getByRole("spinbutton", { name: "Calls per turn" }));
    await waitFor(() => {
      expect(settings.writeConfig).toHaveBeenCalledWith({
        general: {
          toolOutputAlerts: {
            repeatedLargeOutputMinimumCalls: 7,
          },
        },
      });
    });
    fireEvent.change(
      screen.getByRole("spinbutton", { name: "Output size threshold" }),
      { target: { value: "65" } },
    );
    fireEvent.blur(
      screen.getByRole("spinbutton", { name: "Output size threshold" }),
    );
    await waitFor(() => {
      expect(settings.writeConfig).toHaveBeenCalledWith({
        general: {
          toolOutputAlerts: {
            repeatedLargeOutputMinimumPercent: 65,
          },
        },
      });
    });
    fireEvent.click(
      getLabeledSwitch("Repeated large tool outputs"),
    );
    await waitFor(() => {
      expect(settings.writeConfig).toHaveBeenCalledWith({
        general: {
          toolOutputAlerts: {
            repeatedLargeOutputsEnabled: false,
          },
        },
      });
    });
    fireEvent.click(
      getLabeledSwitch("Show thread pricing"),
    );
    await waitFor(() => {
      expect(settings.writeConfig).toHaveBeenCalledWith({
        experimental: { threadPricingSummary: false },
      });
    });
    expect(
      screen.getByRole("button", { name: "List Price" }),
    ).not.toBeDisabled();
    expect(
      screen.getByRole("button", { name: "Codex Credits" }),
    ).not.toBeDisabled();

    fireEvent.click(within(sections).getByRole("button", { name: "Experimental" }));
    openSoonToBeRemoved();
    const tokenMiserSwitch = getLabeledSwitch("Reduce tool output in managed Codex — Token Miser (Legacy)");
    expect(tokenMiserSwitch).toHaveAttribute("aria-checked", "false");
    fireEvent.click(tokenMiserSwitch);
    await waitFor(() => {
      expect(settings.writeConfig).toHaveBeenCalledWith({
        experimental: { tokenMiserEnabled: true },
      });
    });
    expect(screen.queryByRole("radiogroup", { name: "Chat Reply Composer" })).not.toBeInTheDocument();
    expect(
      screen.queryByRole("switch", {
        name: "Enable background pull request status",
      }),
    ).not.toBeInTheDocument();
    expect(screen.queryByText("Diff Condensation")).not.toBeInTheDocument();

    expect(
      screen.queryByRole("heading", { name: "Tool Call Tracking" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("heading", { name: "Thread pricing" }),
    ).not.toBeInTheDocument();

    fireEvent.click(
      getLabeledSwitch("Enable Codex skill questions"),
    );
    await waitFor(() => {
      expect(settings.writeConfig).toHaveBeenCalledWith({
        experimental: { codexDefaultModeRequestUserInput: true },
      });
    });

    expect(screen.queryByRole("switch", { name: "Enable managed code review" })).not.toBeInTheDocument();

    fireEvent.click(within(sections).getByRole("button", { name: "Messaging" }));
    expect(screen.getByRole("heading", { name: "General" })).toBeInTheDocument();
    const imageProfile = screen.getByRole("radiogroup", {
      name: "Inbound image profile",
    });
    expect(within(imageProfile).getByRole("radio", { name: "Medium" })).toHaveAttribute(
      "aria-checked",
      "true",
    );
    fireEvent.click(within(imageProfile).getByRole("radio", { name: "High" }));
    await waitFor(() => {
      expect(settings.writeConfig).toHaveBeenCalledWith({
        messaging: {
          attachments: {
            imageProfile: "high",
          },
        },
      });
    });
    const pdfProfile = screen.getByRole("radiogroup", {
      name: "Inbound PDF render profile",
    });
    expect(within(pdfProfile).getByRole("radio", { name: "High" })).toHaveAttribute(
      "aria-checked",
      "true",
    );
    fireEvent.click(within(pdfProfile).getByRole("radio", { name: "Maximum" }));
    await waitFor(() => {
      expect(settings.writeConfig).toHaveBeenCalledWith({
        messaging: {
          attachments: {
            pdfProfile: "actual",
          },
        },
      });
    });
    const developmentWorkingUpdates = screen.getByRole("radiogroup", {
      name: "Development thread Working Updates",
    });
    expect(
      within(developmentWorkingUpdates).getByRole("radio", { name: "Show Some" }),
    ).toHaveAttribute(
      "aria-checked",
      "true",
    );
    fireEvent.click(
      within(developmentWorkingUpdates).getByRole("radio", { name: "Show All" }),
    );
    await waitFor(() => {
      expect(settings.writeConfig).toHaveBeenCalledWith({
        messaging: {
          toolUpdateMode: "show_all",
        },
      });
    });
    const managerWorkingUpdates = screen.getByRole("radiogroup", {
      name: "Manager agent Working Updates",
    });
    expect(
      within(managerWorkingUpdates).getByRole("radio", { name: "Show None" }),
    ).toHaveAttribute("aria-checked", "true");
    fireEvent.click(
      within(managerWorkingUpdates).getByRole("radio", { name: "Show More" }),
    );
    await waitFor(() => {
      expect(settings.writeConfig).toHaveBeenCalledWith({
        messaging: {
          managerToolUpdateMode: "show_more",
        },
      });
    });
    expect(
      screen.queryByRole("radiogroup", {
        name: "Agent route Working Updates",
      }),
    ).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Input debounce"), {
      target: { value: "750" },
    });
    fireEvent.blur(screen.getByLabelText("Input debounce"));
    await waitFor(() => {
      expect(settings.writeConfig).toHaveBeenCalledWith({
        messaging: {
          inputDebounceMs: 750,
        },
      });
    });
    // Platforms live behind the hub's index now — each opens a focused
    // screen with the platform's full section.
    fireEvent.click(
      screen.getByRole("button", { name: "Open Telegram settings" }),
    );
    expect(
      screen.getByRole("heading", { level: 2, name: "Telegram" }),
    ).toBeInTheDocument();
    expect(screen.getByText("Authorized Groups / Supergroups")).toBeInTheDocument();
    expect(
      screen.getByRole("radio", { name: "Group/supergroup chat" }),
    ).toBeInTheDocument();
    expect(screen.getAllByText("unset").length).toBeGreaterThanOrEqual(1);
    fireEvent.click(
      getLabeledSwitch("Streaming Responses (Advanced)"),
    );
    await waitFor(() => {
      expect(settings.writeConfig).toHaveBeenCalledWith({
        messaging: {
          telegram: {
            streamingResponses: true,
          },
        },
      });
    });
    // Turning on a provider's streaming arms the thread-card nudge, and
    // the panel renders on the focused screen where it was earned — it
    // used to render only inside the hub's General section, which the
    // focused screens never show.
    expect(
      screen.getByRole("button", { name: "Show it on thread cards" }),
    ).toBeInTheDocument();
    // The focused screen's General strip leads back to the hub.
    fireEvent.click(screen.getByRole("button", { name: "Edit general" }));
    fireEvent.click(screen.getByRole("button", { name: "Open Slack settings" }));
    expect(
      screen.getByText(
        "Shows Working Updates in one Slack task card per turn when Slack stream APIs are available; otherwise uses text updates.",
      ),
    ).toBeInTheDocument();
    fireEvent.click(
      getLabeledSwitch("Live Working Updates card"),
    );
    await waitFor(() => {
      expect(settings.writeConfig).toHaveBeenCalledWith({
        messaging: {
          slack: {
            liveWorkingCards: true,
          },
        },
      });
    });
    // Slack's streaming toggle carries its own label (no "(Advanced)"
    // suffix) and writes a Slack-scoped delta.
    fireEvent.click(
      getLabeledSwitch("Streaming responses"),
    );
    await waitFor(() => {
      expect(settings.writeConfig).toHaveBeenCalledWith({
        messaging: {
          slack: {
            streamingResponses: true,
          },
        },
      });
    });
    // Discord, Mattermost, and Feishu each carry the advanced streaming
    // toggle on their focused screens and write per-platform deltas.
    for (const [platform, label] of [
      ["discord", "Discord"],
      ["mattermost", "Mattermost"],
      ["feishu", "Feishu / Lark"],
    ] as const) {
      fireEvent.click(screen.getByRole("button", { name: "Edit general" }));
      fireEvent.click(
        screen.getByRole("button", { name: `Open ${label} settings` }),
      );
      fireEvent.click(
        getLabeledSwitch("Streaming Responses (Advanced)"),
      );
      await waitFor(() => {
        expect(settings.writeConfig).toHaveBeenCalledWith({
          messaging: {
            [platform]: {
              streamingResponses: true,
            },
          },
        });
      });
    }
    // LINE has no message-edit API, so its screen deliberately has no
    // streaming toggle.
    fireEvent.click(screen.getByRole("button", { name: "Edit general" }));
    fireEvent.click(screen.getByRole("button", { name: "Open LINE settings" }));
    expect(
      screen.queryByRole("switch", { name: "Streaming Responses (Advanced)" }),
    ).not.toBeInTheDocument();

    fireEvent.click(within(sections).getByRole("button", { name: "AI Providers" }));
    fireEvent.click(screen.getByRole("button", { name: "Open Codex settings" }));
    expect(
      screen.getByRole("heading", { level: 2, name: "Codex" }),
    ).toBeInTheDocument();
    // The selected command appears in two places now: the pathrow
    // list (Codex discovery candidates) AND the SettingsTestBlock's
    // default name (it shows the path the Test button would invoke).
    // Both are correct.
    expect(screen.getAllByText("/usr/local/bin/codex").length).toBeGreaterThanOrEqual(2);
    const codexPathInput = screen.getByRole("textbox", { name: "Codex path" });
    expect(codexPathInput).toBeEnabled();
    fireEvent.change(codexPathInput, {
      target: { value: "C:\\nvm4w\\nodejs\\codex.ps1" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save path" }));
    await waitFor(() => {
      expect(settings.writeConfig).toHaveBeenCalledWith({
        models: {
          codex: {
            path: "C:\\nvm4w\\nodejs\\codex.ps1",
          },
        },
      });
    });
    expect(screen.getByText("0.130.0")).toBeInTheDocument();
    // Source pills on the Codex fields show the effective config
    // source (the redundant `Using /path/to/binary` label was
    // dropped — the path is already visible in the pathrow list
    // via the "Using" chip below). With the seed data
    // codex.path.source === "default" → label "auto".
    expect(screen.getAllByText("auto").length).toBeGreaterThanOrEqual(2);

    // Codex pathrow only renders a "Use" button on candidates that
    // are NOT currently selected (the selected one shows a "Using"
    // chip instead).
    const useButtons = screen.getAllByRole("button", { name: "Use" });
    expect(useButtons).toHaveLength(2);
    fireEvent.click(useButtons[0]!);
    await waitFor(() => {
      expect(settings.writeConfig).toHaveBeenCalledWith({
        models: {
          codex: {
            path: "/Applications/Codex.app/Contents/Resources/codex",
          },
        },
      });
    });
    expect(screen.getAllByText("System default").length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText("/home/example/.codex/profiles/work")).toBeInTheDocument();
    expect(screen.getByText("work@example.com")).toBeInTheDocument();
    fireEvent.click(useButtons[1]!);
    await waitFor(() => {
      expect(settings.writeConfig).toHaveBeenCalledWith({
        models: {
          codex: {
            profile: "work",
          },
        },
      });
    });

    fireEvent.click(within(sections).getByRole("button", { name: "Worktrees" }));
    expect(screen.getByRole("heading", { name: "Storage location" })).toBeInTheDocument();
    expect(
      screen.getByRole("radio", { name: "User home" }),
    ).toHaveAttribute("aria-checked", "true");
    expect(
      screen.getByRole("radio", { name: "In repository" }),
    ).toHaveAttribute("aria-checked", "false");
    expect(screen.getByText("/home/example/.pwragent/worktrees")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("radio", { name: "In repository" }));
    await waitFor(() => {
      expect(settings.writeConfig).toHaveBeenCalledWith({
        worktrees: { storage: "in-repo" },
      });
    });

    fireEvent.click(
      within(sections).getByRole("button", { name: "Archived Threads" }),
    );
    expect(screen.getByRole("heading", { name: "Archived threads" })).toBeInTheDocument();

    fireEvent.click(within(sections).getByRole("button", { name: "General" }));
    expect(within(sections).getByRole("button", { name: "Experimental" })).not.toHaveAttribute(
      "aria-current",
      "page",
    );
  }, 15_000);

  it("resets bound Working Updates separately for Development threads and manager agents", async () => {
    const settings = createSettingsState();
    const listMessagingRoutes = vi.fn(async () => ({
      defaultAgents: [],
      bindings: [
        {
          bindingId: "development-binding",
          platform: "slack" as const,
          conversation: { id: "C1", kind: "channel" as const },
          target: {
            backend: "codex" as const,
            threadId: "thread-1",
            label: "Development work",
            kind: "thread" as const,
          },
          createdAt: 1,
          updatedAt: 1,
        },
        {
          bindingId: "manager-binding",
          platform: "slack" as const,
          conversation: { id: "C2", kind: "channel" as const },
          target: {
            backend: "codex" as const,
            threadId: "agent-1",
            label: "Queue manager",
            kind: "agent_thread" as const,
          },
          createdAt: 1,
          updatedAt: 1,
        },
      ],
      eligibleAgents: [],
      observedSurfaces: [],
    }));
    const resetMessagingToolUpdateBindings = vi.fn(async () => ({
      bindingCount: 1,
    }));

    render(
      <SettingsScreen
        desktopApi={{
          listMessagingRoutes,
          resetMessagingToolUpdateBindings,
        }}
        initialSection="messaging"
        settings={settings}
        onClose={() => undefined}
      />,
    );

    fireEvent.click(
      screen.getByRole("button", {
        name: "Reset bound Development thread bindings",
      }),
    );
    expect(
      await screen.findByText("Reset 1 bound Development thread binding?"),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Reset bindings" }));
    await waitFor(() => {
      expect(resetMessagingToolUpdateBindings).toHaveBeenCalledWith({
        targetKind: "thread",
      });
    });

    fireEvent.click(
      screen.getByRole("button", {
        name: "Reset bound manager agent bindings",
      }),
    );
    expect(
      await screen.findByText("Reset 1 bound manager agent binding?"),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Reset bindings" }));
    await waitFor(() => {
      expect(resetMessagingToolUpdateBindings).toHaveBeenLastCalledWith({
        targetKind: "agent_thread",
      });
    });
  });

  it("saves the hot CPU heap snapshot limit when heap capture is armed", async () => {
    const baseSnapshot = createSnapshot();
    const settings = createSettingsState(
      createSnapshot({
        general: {
          ...baseSnapshot.general,
          hotCpuProfilingEnabled: { value: true, source: "config" },
          hotCpuProfilingCaptureHeapSnapshot: {
            value: true,
            source: "config",
          },
          hotCpuProfilingHeapSnapshotLimit: {
            value: 2,
            source: "config",
          },
        },
      }),
    );

    render(
      <SettingsScreen
        initialSection="troubleshooting"
        settings={settings}
        onClose={() => undefined}
      />,
    );

    expect(screen.getByRole("radio", { name: /3 snapshots/ })).not.toBeDisabled();
    fireEvent.click(screen.getByRole("radio", { name: /3 snapshots/ }));
    await waitFor(() => {
      expect(settings.writeConfig).toHaveBeenCalledWith({
        general: {
          hotCpuProfilingHeapSnapshotLimit: 3,
        },
      });
    });
    fireEvent.click(screen.getByRole("button", { name: "Stop Capture" }));
    await waitFor(() => {
      expect(settings.writeConfig).toHaveBeenCalledWith({
        general: { hotCpuProfilingEnabled: false, hotCpuProfilingCaptureHeapSnapshot: false },
      });
    });
  });

  it("copies Troubleshooting diagnostics with the profile, PIDs, and log path", async () => {
    const copyRichText = vi.fn(async () => undefined);

    render(
      <SettingsScreen
        desktopApi={{
          copyRichText,
          readAppMetadata: vi.fn(async () => ({
            applicationName: "PwrAgent",
            applicationVersion: "1.2.3",
            buildIdentity: { kind: "packaged" as const },
            copyright: "Copyright © 2026 PwrDrvr LLC.",
            homepage: "https://pwragent.ai",
            documentationUrl: "https://pwragent.ai/docs/",
            electronVersion: "41.2.1",
            chromeVersion: "142.0.0.0",
            nodeVersion: "24.0.0",
            mainProcessId: 4100,
            rendererProcessId: 4101,
            activeProfileName: "work",
            logFilePath:
              "/Users/operator/Library/Logs/PwrAgent/profile-work.main.log",
            codexProfilePath: "/Users/operator/.codex/profiles/work",
          })),
        }}
        initialSection="troubleshooting"
        settings={createSettingsState()}
        onClose={() => undefined}
      />,
    );

    const copyButton = await screen.findByRole("button", {
      name: "Copy local diagnostics info",
    });
    const timestamp = vi.spyOn(Date.prototype, "toISOString");
    timestamp.mockReturnValue("2026-09-14T04:30:45.123Z");
    fireEvent.click(copyButton);

    await waitFor(() => {
      expect(copyRichText).toHaveBeenLastCalledWith({
        text: [
          "Collected at (UTC): 2026-09-14T04:30:45.123Z",
          "PwrAgent version: 1.2.3",
          "PwrAgent build: Packaged",
          "PwrAgent profile: work",
          "Main process PID: 4100",
          "Renderer process PID: 4101",
          "PwrAgent log path: /Users/operator/Library/Logs/PwrAgent/profile-work.main.log",
        ].join("\n"),
        html: expect.stringContaining("<pre><code>Collected at (UTC):"),
      });
    });

    timestamp.mockReturnValue("2026-09-14T04:35:00.000Z");
    fireEvent.click(copyButton);

    await waitFor(() => {
      expect(copyRichText).toHaveBeenLastCalledWith({
        text: expect.stringContaining("Collected at (UTC): 2026-09-14T04:35:00.000Z"),
        html: expect.stringContaining("<pre><code>Collected at (UTC): 2026-09-14T04:35:00.000Z"),
      });
    });
  });

  it("starts and stops a Codex protocol capture with copyable handoff details", async () => {
    const settings = createSettingsState();
    const captureFilePath = "/diagnostics/protocol-captures/snippet.jsonl";
    const getCodexProtocolCaptureStatus = vi.fn(async () => ({
      active: false as const,
      available: true,
    }));
    const startCodexProtocolCapture = vi.fn(async () => ({
      active: true as const,
      available: true as const,
      captureFilePath,
      startedAt: "2026-08-10T12:00:00.000Z",
    }));
    const stopCodexProtocolCapture = vi.fn(async () => ({
      captureFilePath,
      sizeBytes: 1536,
      startedAt: "2026-08-10T12:00:00.000Z",
      stoppedAt: "2026-08-10T12:00:05.000Z",
    }));
    const copyText = vi.fn(async () => undefined);
    const onShowNotice = vi.fn();

    render(
      <SettingsScreen
        desktopApi={{
          copyText,
          getCodexProtocolCaptureStatus,
          startCodexProtocolCapture,
          stopCodexProtocolCapture,
        }}
        initialSection="troubleshooting"
        onShowNotice={onShowNotice}
        settings={settings}
        onClose={() => undefined}
      />,
    );

    const startButton = await screen.findByRole("button", {
      name: "Start Protocol Capture",
    });
    expect(startButton).toBeEnabled();
    fireEvent.click(startButton);
    await waitFor(() => {
      expect(startCodexProtocolCapture).toHaveBeenCalledTimes(1);
    });

    fireEvent.click(
      await screen.findByRole("button", { name: "Stop Protocol Capture" }),
    );
    await waitFor(() => {
      expect(stopCodexProtocolCapture).toHaveBeenCalledTimes(1);
      expect(onShowNotice).toHaveBeenCalledTimes(1);
    });

    const notice = onShowNotice.mock.calls[0]?.[0];
    expect(notice).toMatchObject({
      detail: captureFilePath,
      message: expect.stringContaining("Saved 1.5 KB"),
      title: "Codex protocol capture saved",
      tone: "success",
    });
    expect(screen.getByText(captureFilePath)).toBeInTheDocument();
    notice.actions[0].onClick();
    await waitFor(() => {
      expect(copyText).toHaveBeenCalledWith(
        expect.stringContaining(`Capture path: ${captureFilePath}`),
      );
    });
  });

  it("shows a copyable warning when protocol capture finalization is partial", async () => {
    const captureFilePath = "/diagnostics/protocol-captures/partial.jsonl";
    const onShowNotice = vi.fn();
    render(
      <SettingsScreen
        desktopApi={{
          getCodexProtocolCaptureStatus: vi.fn(async () => ({
            active: true as const,
            available: true as const,
            captureFilePath,
            startedAt: "2026-08-10T12:00:00.000Z",
          })),
          startCodexProtocolCapture: vi.fn(),
          stopCodexProtocolCapture: vi.fn(async () => ({
            captureFilePath,
            finalizationError: "Capture size could not be read.",
            startedAt: "2026-08-10T12:00:00.000Z",
            stoppedAt: "2026-08-10T12:00:05.000Z",
          })),
        }}
        initialSection="troubleshooting"
        onShowNotice={onShowNotice}
        settings={createSettingsState()}
      />,
    );

    fireEvent.click(
      await screen.findByRole("button", { name: "Stop Protocol Capture" }),
    );
    await waitFor(() => {
      expect(onShowNotice).toHaveBeenCalledTimes(1);
    });
    expect(onShowNotice.mock.calls[0]?.[0]).toMatchObject({
      detail: captureFilePath,
      message: expect.stringContaining("Size unavailable"),
      title: "Codex protocol capture stopped with warning",
      tone: "warning",
    });
    expect(
      screen.getByText(/Finalization reported a warning/),
    ).toBeInTheDocument();
  });

  it("saves thread pricing display chips", async () => {
    const baseSnapshot = createSnapshot();
    const settings = createSettingsState(
      createSnapshot({
        experimental: {
          ...baseSnapshot.experimental,
          threadPricingSummary: { value: true, source: "config" },
          threadPricingDisplayUsd: { value: true, source: "default" },
          threadPricingDisplayCodexCredits: { value: false, source: "default" },
        },
      }),
    );

    render(<SettingsScreen settings={settings} onClose={() => undefined} />);

    fireEvent.click(screen.getByRole("button", { name: "Usage & Pricing" }));

    expect(
      screen.getByText(
        "List Price uses each provider's published rates. Codex Credits use Codex's token-based credit rate card.",
      ),
    ).toBeInTheDocument();
    const listPriceChip = screen.getByRole("button", { name: "List Price" });
    const creditsChip = screen.getByRole("button", { name: "Codex Credits" });
    expect(listPriceChip).toHaveAttribute("aria-pressed", "true");
    expect(creditsChip).toHaveAttribute("aria-pressed", "false");

    fireEvent.click(listPriceChip);
    await waitFor(() => {
      expect(settings.writeConfig).toHaveBeenCalledWith({
        experimental: { threadPricingDisplayUsd: false },
      });
    });

    fireEvent.click(creditsChip);
    await waitFor(() => {
      expect(settings.writeConfig).toHaveBeenCalledWith({
        experimental: { threadPricingDisplayCodexCredits: true },
      });
    });
  });

  it("disables pricing units when thread pricing is off", () => {
    const baseSnapshot = createSnapshot();
    const settings = createSettingsState(
      createSnapshot({
        experimental: {
          ...baseSnapshot.experimental,
          threadPricingSummary: { value: false, source: "config" },
          threadPricingDisplayUsd: { value: true, source: "default" },
          threadPricingDisplayCodexCredits: { value: false, source: "default" },
        },
      }),
    );

    render(<SettingsScreen settings={settings} onClose={() => undefined} />);

    fireEvent.click(screen.getByRole("button", { name: "Usage & Pricing" }));

    expect(screen.getByRole("button", { name: "List Price" })).toBeDisabled();
    expect(
      screen.getByRole("button", { name: "Codex Credits" }),
    ).toBeDisabled();
  });

  it("saves hot CPU start delay and independently enables Slow burn", async () => {
    const baseSnapshot = createSnapshot();
    const settings = createSettingsState(
      createSnapshot({
        general: {
          ...baseSnapshot.general,
          hotCpuProfilingEnabled: { value: true, source: "config" },
        },
      }),
    );

    render(
      <SettingsScreen
        initialSection="troubleshooting"
        settings={settings}
        onClose={() => undefined}
      />,
    );

    fireEvent.click(
      within(
        screen.getByRole("radiogroup", { name: "Profiling start delay" }),
      ).getByRole("radio", { name: /5 seconds/ }),
    );
    await waitFor(() => {
      expect(settings.writeConfig).toHaveBeenCalledWith({
        general: {
          hotCpuProfilingStartDelayMs: 5000,
        },
      });
    });

    const rules = screen.getByRole("group", { name: "Capture rules" });
    fireEvent.click(within(rules).getByRole("checkbox", { name: "High CPU" }));
    expect(within(rules).getByRole("status")).toHaveTextContent("At least one rule stays on");
    fireEvent.click(within(rules).getByRole("checkbox", { name: "Slow burn" }));
    await waitFor(() => {
      expect(settings.writeConfig).toHaveBeenCalledWith({
        general: {
          hotCpuProfilingCaptureRules: {
            ...migrateHotCpuCaptureRules(),
            slowburn: { enabled: true, thresholdPercent: 15, durationMs: 4_000 },
          },
        },
      });
    });
  });

  it("saves a threshold and a following checkbox edit without losing either", async () => {
    let finishThreshold!: (value: boolean) => void;
    const thresholdSaved = new Promise<boolean>((resolve) => { finishThreshold = resolve; });
    const settings = createSettingsState();
    const writeConfig = vi.fn<typeof settings.writeConfig>()
      .mockReturnValueOnce(thresholdSaved).mockResolvedValue(true);
    render(<SettingsScreen
      initialSection="troubleshooting"
      settings={{ ...settings, writeConfig }}
      onClose={() => undefined}
    />);

    const rules = within(screen.getByRole("group", { name: "Capture rules" }));
    const threshold = rules.getByRole("spinbutton", { name: "Sustained CPU threshold" });
    fireEvent.change(threshold, { target: { value: "85" } });
    fireEvent.blur(threshold);
    fireEvent.click(rules.getByRole("checkbox", { name: "Slow burn" }));
    finishThreshold(true);
    await waitFor(() => expect(writeConfig).toHaveBeenCalledTimes(2));
    expect(writeConfig).toHaveBeenLastCalledWith({
      general: { hotCpuProfilingCaptureRules: {
        ...migrateHotCpuCaptureRules(),
        sustained: { thresholdPercent: 85, durationMs: 4_000 },
        slowburn: { enabled: true, thresholdPercent: 15, durationMs: 4_000 },
      } },
    });
  });

  it("shows the effective legacy window until the operator selects a duration", async () => {
    const snapshot = createSnapshot();
    const defaults = migrateHotCpuCaptureRules();
    snapshot.general.hotCpuProfilingCaptureRules = {
      value: { ...defaults, sustained: { ...defaults.sustained, legacyIntervalTiming: true } },
      source: "env",
      effective: {
        intervalMs: 250,
        overrides: { interval: "PWRAGENT_HOT_CPU_PROFILING_INTERVAL_MS" },
        rules: [{ id: "sustained", thresholdPercent: 50, durationMs: 500, sampleCount: 2 }],
      },
    };
    const settings = createSettingsState(snapshot);
    render(<SettingsScreen
      initialSection="troubleshooting"
      settings={settings}
      onClose={() => undefined}
    />);
    const duration = screen.getByRole("combobox", { name: "Sustained duration" });
    expect(duration).toHaveTextContent("0.5 s · 2 samples");
    chooseSelectOption(duration, "4 s · 16 samples");
    await waitFor(() => expect(settings.writeConfig).toHaveBeenCalledWith({
      general: { hotCpuProfilingCaptureRules: defaults },
    }));
  });

  it("defaults the missing Codex skill questions flag to off and persists changes", async () => {
    const snapshot = createSnapshot();
    const experimental = snapshot.experimental as Partial<
      typeof snapshot.experimental
    >;
    delete experimental.codexDefaultModeRequestUserInput;
    const settings = createSettingsState(snapshot);

    render(
      <SettingsScreen
        initialSection="experimental"
        settings={settings}
      />,
    );

    const questionsSwitch = screen.getByRole("switch", {
      name: "Enable Codex skill questions",
    });

    expect(questionsSwitch).toHaveAttribute("aria-checked", "false");

    fireEvent.click(questionsSwitch);
    await waitFor(() => {
      expect(settings.writeConfig).toHaveBeenCalledWith({
        experimental: { codexDefaultModeRequestUserInput: true },
      });
    });
  });

  it("shows Markdown rendering under General, on by default, and writes [general.markdown]", async () => {
    const snapshot = createSnapshot();
    delete snapshot.general.markdown;
    const settings = createSettingsState(snapshot);

    const { unmount } = render(
      <SettingsScreen initialSection="general" settings={settings} />,
    );

    const section = screen.getByRole("region", { name: "Rendering" });
    const incrementalSwitch = within(section).getByRole("switch", {
      name: "Incremental rendering",
    });
    const mathSwitch = within(section).getByRole("switch", {
      name: "Math rendering",
    });
    expect(incrementalSwitch).toHaveAttribute("aria-checked", "true");
    expect(mathSwitch).toHaveAttribute("aria-checked", "true");
    // JSX attribute strings keep backslashes literally; the delimiters are
    // single-backslash LaTeX.
    expect(section).toHaveTextContent("Typeset \\(…\\) and \\[…\\] expressions");

    fireEvent.click(incrementalSwitch);
    await waitFor(() => {
      expect(settings.writeConfig).toHaveBeenCalledWith({
        general: { markdown: { incrementalRendering: false } },
      });
    });
    fireEvent.click(mathSwitch);
    await waitFor(() => {
      expect(settings.writeConfig).toHaveBeenCalledWith({
        general: { markdown: { mathRendering: false } },
      });
    });

    unmount();
    render(<SettingsScreen initialSection="experimental" settings={settings} />);
    expect(screen.queryByText(/Markdown rendering/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/Markdown math/i)).not.toBeInTheDocument();
  });

  it("offers research as a default-off experiment and writes only its feature flag", async () => {
    const settings = createSettingsState();
    render(<SettingsScreen initialSection="experimental" settings={settings} />);
    const toggle = screen.getByRole("switch", { name: "Enable research runs" });
    expect(toggle).not.toBeChecked();
    fireEvent.click(toggle);
    await waitFor(() => expect(settings.writeConfig).toHaveBeenCalledWith({ experimental: { researchEnabled: true } }));
  });

  it("offers default-on resource checkout tools under Federation and saves an explicit opt-out", async () => {
    const settings = createSettingsState();
    const { unmount } = render(<SettingsScreen initialSection="federation" initialSubsection="resource-checkouts" settings={settings} />);
    const toggle = screen.getByRole("switch", { name: "Enable resource checkout tools" });
    expect(toggle).toBeChecked();
    fireEvent.click(toggle);
    await waitFor(() => expect(settings.writeConfig).toHaveBeenCalledWith({ federation: { resourceCheckoutsEnabled: false } }));

    unmount();
    render(<SettingsScreen initialSection="experimental" settings={settings} />);
    expect(screen.queryByRole("switch", { name: "Enable resource checkout tools" })).not.toBeInTheDocument();
  });

  it("offers Research for all local backends without a discovery toggle", async () => {
    const settings = createSettingsState();
    render(<SettingsScreen initialSection="experimental" settings={settings} />);
    expect(screen.queryByRole("switch", { name: "Load PwrAgent tools on demand" })).not.toBeInTheDocument();
    expect(screen.getByText("Works in Codex, Claude and ACP threads.")).toBeInTheDocument();
    const toggle = screen.getByRole("switch", { name: "Enable research runs" });
    expect(toggle).toBeEnabled();
    fireEvent.click(toggle);
    await waitFor(() => expect(settings.writeConfig).toHaveBeenCalledWith({ experimental: { researchEnabled: true } }));
  });

  it("refreshes Archived Threads after leaving and reopening the tab", async () => {
    const listThreads = vi.fn(async () => ({ backend: "all" as const, fetchedAt: Date.now(), threads: [] as AppServerThreadSummary[] }));
    render(<SettingsScreen desktopApi={{ listThreads }} settings={createSettingsState()} initialSection="archived" onClose={() => undefined} />);
    await waitFor(() => expect(listThreads).toHaveBeenCalledExactlyOnceWith({ archived: true }));
    fireEvent.click(screen.getByRole("button", { name: "General" }));
    const thread: AppServerThreadSummary = {
      id: "swept-thread", title: "Automatically archived thread", titleSource: "explicit", source: "codex", linkedDirectories: [],
    };
    listThreads.mockResolvedValue({ backend: "all", fetchedAt: Date.now(), threads: [thread] });
    fireEvent.click(screen.getByRole("button", { name: "Archived Threads" }));
    expect(await screen.findByText(thread.title)).toBeInTheDocument();
    expect(listThreads).toHaveBeenCalledTimes(2);
  });

  it("shows recovery snapshots and the permanent deletion deadline in Archived Threads", async () => {
    const startedAt = new Date("2026-10-01T12:00:00Z").getTime();
    const thread: AppServerThreadSummary = {
      id: "expiry-details", title: "Archive with snapshot", titleSource: "explicit", source: "codex", linkedDirectories: [],
      archiveRetentionStartedAt: startedAt,
      worktreeSnapshots: [createArchivedSnapshot("expiry-details", startedAt)],
    };
    const settings = createSettingsState();
    settings.snapshot!.worktrees.archive = { mode: "count", inactivityDays: 7, keepPerProject: 20, retentionDays: 30 };
    const listThreads = vi.fn(async () => ({ backend: "all" as const, fetchedAt: Date.now(), threads: [thread] }));
    render(<SettingsScreen desktopApi={{ listThreads }} settings={settings} initialSection="archived" onClose={() => undefined} />);
    expect(await screen.findByText("Archive with snapshot")).toBeInTheDocument();
    expect(screen.getByText(/1 recovery snapshot/)).toBeInTheDocument();
    expect(screen.getByText(/Permanent deletion (after|pending since)/)).toHaveTextContent(new Date(startedAt + 30 * 86_400_000).toLocaleString());
  });

  it("lists archived threads and restores one", async () => {
    const archivedThread: AppServerThreadSummary = {
      id: "thread-archived",
      title: "Archived code review",
      titleSource: "explicit",
      summary: "Needs to come back to the active thread list.",
      createdAt: 1_000,
      updatedAt: 2_000,
      linkedDirectories: [
        {
          id: "directory-1",
          label: "PwrAgnt",
          path: "/repo/PwrAgnt",
          kind: "local",
        },
      ],
      gitBranch: "feature/archive-settings",
      source: "codex",
    };
    const listThreads = vi.fn(async () => ({
      backend: "all" as const,
      fetchedAt: 3_000,
      threads: [archivedThread],
    }));
    const restoreThread = vi.fn(async () => ({
      backend: "codex" as const,
      threadId: "thread-archived",
      restoredAt: 4_000,
    }));
    const archiveThread = vi.fn(async () => ({
      backend: "codex" as const,
      threadId: "thread-archived",
      archivedAt: 5_000,
      cleanup: [],
    }));
    const copyText = vi.fn(async () => undefined);
    const onOpenThread = vi.fn();

    render(
      <SettingsScreen
        desktopApi={{ archiveThread, copyText, listThreads, restoreThread }}
        settings={createSettingsState()}
        initialSection="archived"
        onClose={() => undefined}
        onOpenThread={onOpenThread}
      />,
    );

    expect(await screen.findByText("Archived code review")).toBeInTheDocument();
    expect(
      screen.getByText("Needs to come back to the active thread list."),
    ).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "PwrAgnt" })).toBeInTheDocument();
    expect(screen.getByText("/repo/PwrAgnt")).toBeInTheDocument();
    expect(listThreads).toHaveBeenCalledWith({ archived: true });

    fireEvent.click(screen.getByRole("button", { name: "Restore" }));

    await waitFor(() => {
      expect(restoreThread).toHaveBeenCalledWith({
        backend: "codex",
        threadId: "thread-archived",
      });
    });
    // The row stays in its project group, in its restored state.
    const pwrAgentGroup = screen
      .getByRole("heading", { name: "PwrAgnt" })
      .closest("section")!;
    expect(await within(pwrAgentGroup).findByText("Restored")).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Restore" }),
    ).not.toBeInTheDocument();
    expect(within(pwrAgentGroup).getByText("Archived code review")).toBeInTheDocument();
    expect(within(pwrAgentGroup).getByText("thread-archived")).toBeInTheDocument();
    expect(within(pwrAgentGroup).getByText("0 · 1 restored")).toBeInTheDocument();

    const copyButton = screen.getByRole("button", {
      name: "Copy thread ID for Archived code review",
    });
    fireEvent.click(copyButton);
    await waitFor(() => {
      expect(copyButton).toHaveTextContent("Copied");
    });
    expect(copyText).toHaveBeenCalledWith("thread-archived");

    fireEvent.click(
      screen.getByRole("button", { name: "Open Archived code review" }),
    );
    expect(onOpenThread).toHaveBeenCalledWith({
      backend: "codex",
      threadId: "thread-archived",
    });

    fireEvent.click(
      screen.getByRole("button", { name: "Archive Archived code review again" }),
    );
    await waitFor(() => {
      expect(archiveThread).toHaveBeenCalledWith({
        backend: "codex",
        threadId: "thread-archived",
      });
    });
    expect(
      await screen.findByRole("button", { name: "Restore" }),
    ).toBeInTheDocument();
    expect(within(pwrAgentGroup).queryByText("Restored")).not.toBeInTheDocument();
  });

  it("tells the operator when Archive again keeps the worktree", async () => {
    const listThreads = vi.fn(async () => ({
      backend: "all" as const,
      fetchedAt: 3_000,
      threads: [
        {
          id: "thread-worktree",
          title: "Worktree thread",
          titleSource: "explicit" as const,
          createdAt: 1_000,
          updatedAt: 2_000,
          linkedDirectories: [
            {
              id: "directory-1",
              label: "PwrAgnt",
              path: "/repo/PwrAgnt",
              kind: "local" as const,
            },
          ],
          source: "codex" as const,
        },
      ],
    }));
    const restoreThread = vi.fn(async () => ({
      backend: "codex" as const,
      threadId: "thread-worktree",
      restoredAt: 4_000,
    }));
    const archiveThread = vi.fn(async () => ({
      backend: "codex" as const,
      threadId: "thread-worktree",
      archivedAt: 5_000,
      cleanup: [
        {
          worktreePath: "/worktrees/abc/PwrAgnt",
          removedWorktree: false,
          deletedBranch: false,
          skippedReason: "Worktree has uncommitted changes",
        },
      ],
    }));

    render(
      <SettingsScreen
        desktopApi={{ archiveThread, listThreads, restoreThread }}
        settings={createSettingsState()}
        initialSection="archived"
        onClose={() => undefined}
      />,
    );

    fireEvent.click(await screen.findByRole("button", { name: "Restore" }));
    fireEvent.click(
      await screen.findByRole("button", { name: "Archive Worktree thread again" }),
    );

    expect(
      await screen.findByText(
        "Archived. The worktree was not removed (/worktrees/abc/PwrAgnt: Worktree has uncommitted changes).",
      ),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Restore" })).toBeInTheDocument();
  });

  it("keeps a failed restore on its row", async () => {
    const listThreads = vi.fn(async () => ({
      backend: "all" as const,
      fetchedAt: 3_000,
      threads: [
        {
          id: "thread-stuck",
          title: "Stuck restore",
          titleSource: "explicit" as const,
          createdAt: 1_000,
          updatedAt: 2_000,
          linkedDirectories: [
            {
              id: "directory-1",
              label: "PwrAgnt",
              path: "/repo/PwrAgnt",
              kind: "local" as const,
            },
          ],
          source: "codex" as const,
        },
      ],
    }));
    const restoreThread = vi.fn(async () => {
      throw new Error("the Codex App Server did not respond");
    });

    render(
      <SettingsScreen
        desktopApi={{ listThreads, restoreThread }}
        settings={createSettingsState()}
        initialSection="archived"
        onClose={() => undefined}
      />,
    );

    fireEvent.click(await screen.findByRole("button", { name: "Restore" }));

    const row = (await screen.findByText(
      "Restore failed: the Codex App Server did not respond",
    )).closest("article")!;
    expect(within(row).getByRole("button", { name: "Retry" })).toBeInTheDocument();
    expect(within(row).getByText("Stuck restore")).toBeInTheDocument();
  });

  it("groups archived threads by project before restoration", async () => {
    const listThreads = vi.fn(async () => ({
      backend: "all" as const,
      fetchedAt: 3_000,
      threads: [
        {
          id: "thread-pwragent-2",
          title: "Second PwrAgent thread",
          titleSource: "explicit" as const,
          createdAt: 1_000,
          updatedAt: 4_000,
          worktreeSnapshots: [
            createArchivedSnapshot("thread-pwragent-2", 2_000),
          ],
          linkedDirectories: [
            {
              id: "directory-1",
              label: "PwrAgnt",
              path: "/repo/PwrAgnt",
              kind: "local" as const,
            },
          ],
          source: "codex" as const,
        },
        {
          id: "thread-other",
          title: "Other project thread",
          titleSource: "explicit" as const,
          createdAt: 1_000,
          updatedAt: 3_000,
          worktreeSnapshots: [createArchivedSnapshot("thread-other", 3_000)],
          linkedDirectories: [
            {
              id: "directory-2",
              label: "OtherProject",
              path: "/repo/OtherProject",
              kind: "local" as const,
            },
          ],
          source: "codex" as const,
        },
        {
          id: "thread-pwragent-1",
          title: "First PwrAgent thread",
          titleSource: "explicit" as const,
          createdAt: 1_000,
          updatedAt: 2_000,
          worktreeSnapshots: [
            createArchivedSnapshot("thread-pwragent-1", 5_000),
          ],
          linkedDirectories: [
            {
              id: "directory-1",
              label: "PwrAgnt",
              path: "/repo/PwrAgnt",
              kind: "local" as const,
            },
          ],
          source: "codex" as const,
        },
      ],
    }));

    render(
      <SettingsScreen
        desktopApi={{ listThreads }}
        settings={createSettingsState()}
        initialSection="archived"
        onClose={() => undefined}
      />,
    );

    const pwrAgentGroup = (await screen.findByRole("heading", {
      name: "PwrAgnt",
    })).closest("section")!;
    expect(within(pwrAgentGroup).getByText("2")).toBeInTheDocument();
    const firstPwrAgentThread = within(pwrAgentGroup).getByText(
      "First PwrAgent thread",
    );
    const secondPwrAgentThread = within(pwrAgentGroup).getByText(
      "Second PwrAgent thread",
    );
    expect(
      firstPwrAgentThread.compareDocumentPosition(secondPwrAgentThread) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    const otherGroup = screen.getByRole("heading", {
      name: "OtherProject",
    }).closest("section")!;
    expect(within(otherGroup).getByText("1")).toBeInTheDocument();
    expect(
      within(otherGroup).getByText("Other project thread"),
    ).toBeInTheDocument();
  });

  it("groups corrupted managed-worktree paths by project folder name", async () => {
    const listThreads = vi.fn(async () => ({
      backend: "all" as const,
      fetchedAt: 3_000,
      threads: [
        {
          id: "thread-pwrsnap-1",
          title: "Testing env setup",
          titleSource: "explicit" as const,
          archivedAt: 5_000,
          createdAt: 1_000,
          updatedAt: 2_000,
          linkedDirectories: [
            {
              id: "/Users/fixture-user/.codex/worktrees/mp7efuda/PwrSnap",
              label: "PwrSnap",
              path: "/Users/fixture-user/.codex/worktrees/mp7efuda/PwrSnap",
              worktreePath:
                "/Users/fixture-user/.codex/worktrees/mp7efuda/PwrSnap",
              kind: "worktree" as const,
            },
          ],
          source: "codex" as const,
        },
        {
          id: "thread-pwrsnap-2",
          title: "Popover window too tall",
          titleSource: "explicit" as const,
          archivedAt: 4_000,
          createdAt: 1_000,
          updatedAt: 2_000,
          linkedDirectories: [
            {
              id: "/Users/fixture-user/.codex/worktrees/mp32wplq/PwrSnap",
              label: "PwrSnap",
              path: "/Users/fixture-user/.codex/worktrees/mp32wplq/PwrSnap",
              worktreePath:
                "/Users/fixture-user/.codex/worktrees/mp32wplq/PwrSnap",
              kind: "worktree" as const,
            },
          ],
          source: "codex" as const,
        },
      ],
    }));

    render(
      <SettingsScreen
        desktopApi={{ listThreads }}
        settings={createSettingsState()}
        initialSection="archived"
        onClose={() => undefined}
      />,
    );

    const pwrSnapGroup = (await screen.findByRole("heading", {
      name: "PwrSnap",
    })).closest("section")!;
    expect(within(pwrSnapGroup).getByText("2")).toBeInTheDocument();
    expect(
      within(pwrSnapGroup).getByText("Testing env setup"),
    ).toBeInTheDocument();
    expect(
      within(pwrSnapGroup).getByText("Popover window too tall"),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("heading", { name: /mp7efuda/ }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("heading", { name: /mp32wplq/ }),
    ).not.toBeInTheDocument();
  });

  it.each(["/Users/fixture-user/.pwragent", "/state"])("groups active-profile scratch projects under %s as Workspaces", async (profileHome) => {
    const activeWorkspaceRoot = `${profileHome}/profiles/dev/projects`;
    const listThreads = vi.fn(async () => ({
      backend: "all" as const,
      fetchedAt: 3_000,
      workspaceRoots: [activeWorkspaceRoot],
      threads: [
        {
          id: "thread-dev-workspace-1",
          title: "lions roar",
          titleSource: "explicit" as const,
          createdAt: 1_000,
          updatedAt: 5_000,
          linkedDirectories: [
            {
              id: `${activeWorkspaceRoot}/2026-05-10-844f31`,
              label: "2026-05-10-844f31",
              path: `${activeWorkspaceRoot}/2026-05-10-844f31`,
              kind: "local" as const,
            },
          ],
          source: "codex" as const,
        },
        {
          id: "thread-dev-workspace-2",
          title: "what's up",
          titleSource: "explicit" as const,
          createdAt: 1_000,
          updatedAt: 4_000,
          projectKey: `${activeWorkspaceRoot}/2026-05-10-883761`,
          linkedDirectories: [],
          source: "codex" as const,
        },
        {
          id: "thread-inactive-workspace",
          title: "Archived on another profile",
          titleSource: "explicit" as const,
          projectKey: `${profileHome}/profiles/other/projects/2026-05-10-991047`,
          linkedDirectories: [],
          source: "codex" as const,
        },
        {
          id: "thread-legacy-workspace",
          title: "Key Lime Pie yum",
          titleSource: "explicit" as const,
          createdAt: 1_000,
          updatedAt: 3_000,
          linkedDirectories: [
            {
              id: "/Users/fixture-user/.pwragnt/projects",
              label: "projects",
              path: "/Users/fixture-user/.pwragnt/projects",
              kind: "local" as const,
            },
          ],
          source: "codex" as const,
        },
      ],
    }));

    render(
      <SettingsScreen
        desktopApi={{ listThreads }}
        settings={createSettingsState()}
        initialSection="archived"
        onClose={() => undefined}
      />,
    );

    const workspacesGroup = (await screen.findByRole("heading", {
      name: "Scratch",
    })).closest("section")!;
    expect(within(workspacesGroup).getByText("2")).toBeInTheDocument();
    expect(within(workspacesGroup).getByText("lions roar")).toBeInTheDocument();
    expect(within(workspacesGroup).getByText("what's up")).toBeInTheDocument();
    expect(within(workspacesGroup).getByText(activeWorkspaceRoot)).toBeInTheDocument();
    expect(
      screen.queryByRole("heading", { name: "2026-05-10-844f31" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("heading", { name: "2026-05-10-883761" }),
    ).not.toBeInTheDocument();
    expect(screen.queryByText("Key Lime Pie yum")).not.toBeInTheDocument();
    expect(screen.queryByText("Archived on another profile")).not.toBeInTheDocument();
    expect(
      screen.queryByRole("heading", { name: "projects" }),
    ).not.toBeInTheDocument();
  });

  it("limits each archived project to the 20 most recent archive timestamps", async () => {
    const listThreads = vi.fn(async () => ({
      backend: "all" as const,
      fetchedAt: 3_000,
      threads: Array.from({ length: 25 }, (_, index): AppServerThreadSummary => {
        const threadNumber = index + 1;
        const threadId = `thread-${threadNumber}`;
        return {
          id: threadId,
          title: `Archived thread ${String(threadNumber).padStart(2, "0")}`,
          titleSource: "explicit",
          createdAt: 1_000,
          updatedAt: 1_000 + threadNumber,
          worktreeSnapshots: [createArchivedSnapshot(threadId, threadNumber)],
          linkedDirectories: [
            {
              id: "directory-1",
              label: "PwrAgnt",
              path: "/repo/PwrAgnt",
              kind: "local",
            },
          ],
          source: "codex",
        };
      }),
    }));

    render(
      <SettingsScreen
        desktopApi={{ listThreads }}
        settings={createSettingsState()}
        initialSection="archived"
        onClose={() => undefined}
      />,
    );

    const pwrAgentGroup = (await screen.findByRole("heading", {
      name: "PwrAgnt",
    })).closest("section")!;
    expect(
      within(pwrAgentGroup).getByText("Archived thread 25"),
    ).toBeInTheDocument();
    expect(
      within(pwrAgentGroup).getByText("Archived thread 06"),
    ).toBeInTheDocument();
    expect(
      within(pwrAgentGroup).queryByText("Archived thread 05"),
    ).not.toBeInTheDocument();
    expect(within(pwrAgentGroup).getByText("5 older")).toBeInTheDocument();
    const toolbarStatus = document.querySelector(
      ".settings-archive-toolbar__status",
    )!;
    expect(toolbarStatus).toHaveTextContent(/^25 threads·Updated /);

    fireEvent.change(screen.getByLabelText("Filter archived threads"), {
      target: { value: "05" },
    });

    // A highlighted match splits the title into text and <mark> nodes, so
    // rows are found by their heading's accessible name.
    const matchedTitle = within(pwrAgentGroup).getByRole("heading", {
      name: "Archived thread 05",
    });
    expect(
      matchedTitle.querySelector("mark.settings-archive-hit"),
    ).toHaveTextContent("05");
    expect(
      within(pwrAgentGroup).queryByRole("heading", { name: "Archived thread 25" }),
    ).not.toBeInTheDocument();
    expect(toolbarStatus).toHaveTextContent(/^1 of 25·Updated /);

    fireEvent.change(screen.getByLabelText("Filter archived threads"), {
      target: { value: "Archived" },
    });

    expect(
      within(pwrAgentGroup).getAllByRole("heading", { level: 3 }),
    ).toHaveLength(25);
    expect(toolbarStatus).toHaveTextContent(/^25 of 25·Updated /);

    fireEvent.change(screen.getByLabelText("Filter archived threads"), {
      target: { value: "not found" },
    });

    expect(
      screen.getByText("No archived threads match “not found”."),
    ).toBeInTheDocument();
    expect(toolbarStatus).toHaveTextContent(/^0 of 25·Updated /);

    fireEvent.click(screen.getByRole("button", { name: "Clear filter" }));
    fireEvent.click(screen.getByRole("button", { name: "Show all 25" }));
    // The no-match filter unmounted the group, so look it up again.
    const expandedGroup = screen
      .getByRole("heading", { name: "PwrAgnt" })
      .closest("section")!;
    expect(
      within(expandedGroup).getByText("Archived thread 05"),
    ).toBeInTheDocument();
    expect(within(expandedGroup).queryByText("5 older")).not.toBeInTheDocument();
  });

  it("does not re-add a restored thread when a stale archive refresh resolves", async () => {
    const archivedThread: AppServerThreadSummary = {
      id: "thread-archived",
      title: "Archived code review",
      titleSource: "explicit",
      createdAt: 1_000,
      updatedAt: 2_000,
      linkedDirectories: [],
      source: "codex",
    };
    let resolveStaleRefresh:
      | ((response: AppServerListThreadsResponse) => void)
      | undefined;
    const listThreads = vi
      .fn()
      .mockResolvedValueOnce({
        backend: "all" as const,
        fetchedAt: 3_000,
        threads: [archivedThread],
      })
      .mockImplementationOnce(
        () =>
          new Promise<AppServerListThreadsResponse>((resolve) => {
            resolveStaleRefresh = resolve;
          }),
      );
    const restoreThread = vi.fn(async () => ({
      backend: "codex" as const,
      threadId: "thread-archived",
      restoredAt: 4_000,
    }));

    render(
      <SettingsScreen
        desktopApi={{ listThreads, restoreThread }}
        settings={createSettingsState()}
        initialSection="archived"
        onClose={() => undefined}
      />,
    );

    expect(await screen.findByText("Archived code review")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await waitFor(() => {
      expect(listThreads).toHaveBeenCalledTimes(2);
    });

    fireEvent.click(screen.getByRole("button", { name: "Restore" }));
    await waitFor(() => {
      expect(
        screen.queryByRole("button", { name: "Restore" }),
      ).not.toBeInTheDocument();
    });

    await act(async () => {
      resolveStaleRefresh?.({
        backend: "all",
        fetchedAt: 5_000,
        threads: [archivedThread],
      });
    });

    // The stale response still lists it as archived; the restored row wins.
    expect(
      screen.queryByRole("button", { name: "Restore" }),
    ).not.toBeInTheDocument();
    expect(screen.getAllByText("Archived code review")).toHaveLength(1);
    expect(screen.getByText("Restored")).toBeInTheDocument();
  });

  it("shows ACP agents inside the consolidated AI Providers section", async () => {
    const desktopApi = {
      listAcpAgents: vi.fn(async () => ({
        fetchedAt: 1000,
        entries: [],
      })),
    } as unknown as Parameters<typeof SettingsScreen>[0]["desktopApi"];

    render(
      <SettingsScreen
        desktopApi={desktopApi}
        initialSection="models"
        settings={createSettingsState()}
      />,
    );

    // Providers live under the "AI Providers" pane (no separate "ACP
    // Agents" nav item). The hub's index always lists Codex, and once
    // the catalog read settles with no agents it reports the settled
    // empty state — not the transient "Discovering…" copy.
    expect(
      screen.getByRole("button", { name: "AI Providers" }),
    ).toHaveAttribute("aria-current", "page");
    expect(
      screen.queryByRole("button", { name: "ACP Agents" }),
    ).not.toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Open Codex settings" }),
    ).toBeInTheDocument();
    expect(
      await screen.findByText("No AI providers are available right now."),
    ).toBeInTheDocument();
    expect(
      screen.queryByText("Discovering AI providers…"),
    ).not.toBeInTheDocument();
  });

  it("sets each provider's access for new threads, defaulting Codex and Claude to Full Access", async () => {
    const snapshot = createSnapshot();
    snapshot.models.providerDefaults = {
      codex: {
        model: "gpt-5.6-sol",
        reasoningEffortsByModel: { "gpt-5.6-sol": "high" },
      },
    };
    const settings = createSettingsState(snapshot);
    const capabilities = {
      listThreads: true,
      createThread: true,
      resumeThread: true,
      renameThread: true,
      readThread: true,
      startTurn: true,
      interruptTurn: true,
      steerTurn: true,
      transcriptPagination: true,
      toolUse: true,
      approvalRequests: true,
      multiDirectoryThreads: true,
    };
    const accessModes = [
      { mode: "default" as const, label: "Default", available: true, isDefault: true },
      { mode: "auto" as const, label: "Auto", available: true },
      { mode: "full-access" as const, label: "Full Access", available: true },
    ];
    const desktopApi = {
      listAcpAgents: vi.fn(async () => ({ fetchedAt: 1000, entries: [] })),
      listBackends: vi.fn(async () => ({
        fetchedAt: 1000,
        backends: [
          {
            kind: "codex" as const,
            label: "Codex",
            available: true,
            methods: [],
            capabilities,
            executionModes: accessModes,
            launchpadOptions: {
              models: [{
                id: "gpt-5.6-sol",
                label: "GPT-5.6-Sol",
                reasoningEfforts: ["low", "high"],
                supportsReasoning: true,
              }],
            },
          },
          {
            kind: "claude" as const,
            label: "Claude",
            available: true,
            methods: [],
            capabilities,
            executionModes: accessModes,
            launchpadOptions: { models: [{ id: "opus", label: "Opus" }] },
          },
          {
            kind: "acp:grok" as const,
            label: "Grok",
            available: true,
            methods: [],
            capabilities,
            executionModes: [],
            launchpadOptions: { models: [{ id: "grok-4", label: "Grok 4" }] },
          },
        ],
      })),
    } as unknown as Parameters<typeof SettingsScreen>[0]["desktopApi"];

    const { rerender } = render(
      <SettingsScreen
        desktopApi={desktopApi}
        initialSection="models"
        settings={settings}
      />,
    );

    const codexAccess = await screen.findByRole("combobox", {
      name: "Codex access for new threads",
    });
    const claudeAccess = screen.getByRole("combobox", {
      name: "Claude access for new threads",
    });
    expect(codexAccess).toHaveAttribute("data-value", "full-access");
    expect(claudeAccess).toHaveAttribute("data-value", "full-access");
    expect(selectOptionLabels(codexAccess)).toEqual([
      "Default Access",
      "Auto",
      "Full Access",
    ]);
    // Providers whose summary omits Full Access get no access default.
    expect(
      screen.queryByRole("combobox", { name: "Grok access for new threads" }),
    ).not.toBeInTheDocument();

    chooseSelectOption(codexAccess, "Default Access");
    await waitFor(() => {
      expect(settings.writeConfig).toHaveBeenLastCalledWith({
        models: {
          providerDefaults: {
            codex: {
              model: "gpt-5.6-sol",
              reasoningEffortsByModel: { "gpt-5.6-sol": "high" },
              executionMode: "default",
            },
          },
        },
      });
    });

    // Lowering Claude to Auto saves explicit Auto; raising back to Full Access asks first.
    chooseSelectOption(claudeAccess, "Auto");
    await waitFor(() => {
      expect(settings.writeConfig).toHaveBeenLastCalledWith({
        models: {
          providerDefaults: {
            codex: {
              model: "gpt-5.6-sol",
              reasoningEffortsByModel: { "gpt-5.6-sol": "high" },
            },
            claude: {
              reasoningEffortsByModel: {},
              executionMode: "auto",
            },
          },
        },
      });
    });

    // Full Access reaches every launchpad for the provider, so it asks first.
    const nextAuto = createSnapshot();
    nextAuto.models.providerDefaults = {
      codex: {
        model: "gpt-5.6-sol",
        reasoningEffortsByModel: { "gpt-5.6-sol": "high" },
      },
      claude: {
        reasoningEffortsByModel: {},
        executionMode: "auto",
      },
    };
    rerender(
      <SettingsScreen
        desktopApi={desktopApi}
        initialSection="models"
        settings={{ ...settings, snapshot: nextAuto }}
      />,
    );
    const writesBefore = vi.mocked(settings.writeConfig).mock.calls.length;
    chooseSelectOption(
      screen.getByRole("combobox", { name: "Claude access for new threads" }),
      "Full Access",
    );
    expect(
      await screen.findByText("Start new Claude threads with Full Access?"),
    ).toBeInTheDocument();
    expect(settings.writeConfig).toHaveBeenCalledTimes(writesBefore);
    fireEvent.click(screen.getByRole("button", { name: "Use Full Access" }));
    await waitFor(() => {
      expect(settings.writeConfig).toHaveBeenLastCalledWith({
        models: {
          providerDefaults: {
            codex: {
              model: "gpt-5.6-sol",
              reasoningEffortsByModel: { "gpt-5.6-sol": "high" },
            },
            claude: {
              reasoningEffortsByModel: {},
              executionMode: "full-access",
            },
          },
        },
      });
    });

    // Clearing the model keeps the provider's access choice.
    const next = createSnapshot();
    next.models.providerDefaults = {
      codex: {
        model: "gpt-5.6-sol",
        reasoningEffortsByModel: { "gpt-5.6-sol": "high" },
        executionMode: "full-access",
      },
    };
    rerender(
      <SettingsScreen
        desktopApi={desktopApi}
        initialSection="models"
        settings={{ ...settings, snapshot: next }}
      />,
    );
    expect(
      screen.getByRole("combobox", { name: "Codex access for new threads" }),
    ).toHaveAttribute("data-value", "full-access");
    fireEvent.click(screen.getByRole("button", { name: "Reset" }));
    await waitFor(() => {
      expect(settings.writeConfig).toHaveBeenLastCalledWith({
        models: {
          providerDefaults: {
            codex: {
              reasoningEffortsByModel: {},
              executionMode: "full-access",
            },
          },
        },
      });
    });
  });

  it("shows Default Access when saved Auto is unavailable on an older Codex and holds Full Access while saving", async () => {
    const snapshot = createSnapshot();
    snapshot.models.providerDefaults = {
      codex: { reasoningEffortsByModel: {}, executionMode: "auto" },
    };
    const settings = createSettingsState(snapshot);
    const capabilities = {
      listThreads: true,
      createThread: true,
      resumeThread: true,
      renameThread: true,
      readThread: true,
      startTurn: true,
      interruptTurn: true,
      steerTurn: true,
      transcriptPagination: true,
      toolUse: true,
      approvalRequests: true,
      multiDirectoryThreads: true,
    };
    const desktopApi = {
      listAcpAgents: vi.fn(async () => ({ fetchedAt: 1000, entries: [] })),
      listBackends: vi.fn(async () => ({
        fetchedAt: 1000,
        backends: [{
          kind: "codex" as const,
          label: "Codex",
          available: true,
          methods: [],
          capabilities,
          executionModes: [
            { mode: "default" as const, label: "Default", available: true, isDefault: true },
            {
              mode: "auto" as const,
              label: "Auto",
              available: false,
              unavailableReason: "Auto access requires Codex 0.153.0 or later.",
            },
            { mode: "full-access" as const, label: "Full Access", available: true },
          ],
          launchpadOptions: { models: [{ id: "gpt-5.6-sol", label: "GPT-5.6-Sol" }] },
        }],
      })),
    } as unknown as Parameters<typeof SettingsScreen>[0]["desktopApi"];

    const { rerender } = render(
      <SettingsScreen
        desktopApi={desktopApi}
        initialSection="models"
        settings={settings}
      />,
    );

    // New threads will start on Default Access, so the row says so.
    const codexAccess = await screen.findByRole("combobox", {
      name: "Codex access for new threads",
    });
    expect(codexAccess).toHaveAttribute("data-value", "default");
    expect(
      screen.getByText(
        "Auto access requires Codex 0.153.0 or later. New threads start on Default Access.",
      ),
    ).toBeInTheDocument();

    chooseSelectOption(codexAccess, "Full Access");
    expect(await screen.findByRole("button", { name: "Use Full Access" })).toBeEnabled();
    rerender(
      <SettingsScreen
        desktopApi={desktopApi}
        initialSection="models"
        settings={{ ...settings, saving: true }}
      />,
    );
    // A save in flight must not be answered by a second write.
    expect(screen.getByRole("button", { name: "Updating…" })).toBeDisabled();
  });

  it("keeps Codex access picker visible and clamps selected mode when Full Access is omitted by policy", async () => {
    const snapshot = createSnapshot();
    snapshot.models.providerDefaults = {
      codex: {
        model: "gpt-5.6-sol",
        reasoningEffortsByModel: {},
      },
    };
    const settings = createSettingsState(snapshot);
    const capabilities = {
      listThreads: true,
      createThread: true,
      resumeThread: true,
      renameThread: true,
      readThread: true,
      startTurn: true,
      interruptTurn: true,
      steerTurn: true,
      transcriptPagination: true,
      toolUse: true,
      approvalRequests: true,
      multiDirectoryThreads: true,
    };
    const desktopApi = {
      listAcpAgents: vi.fn(async () => ({ fetchedAt: 1000, entries: [] })),
      listBackends: vi.fn(async () => ({
        fetchedAt: 1000,
        backends: [{
          kind: "codex" as const,
          label: "Codex",
          available: true,
          methods: [],
          capabilities,
          executionModes: [
            { mode: "default" as const, label: "Default", available: true },
            { mode: "auto" as const, label: "Auto", available: true },
          ],
          launchpadOptions: { models: [{ id: "gpt-5.6-sol", label: "GPT-5.6-Sol" }] },
        }],
      })),
    } as unknown as Parameters<typeof SettingsScreen>[0]["desktopApi"];

    render(
      <SettingsScreen
        desktopApi={desktopApi}
        initialSection="models"
        settings={settings}
      />,
    );

    const codexAccess = await screen.findByRole("combobox", {
      name: "Codex access for new threads",
    });
    expect(codexAccess).toHaveAttribute("data-value", "auto");
  });

  it("saves defaults without a separate launchpad action and confirms thread and Fast actions", async () => {
    const snapshot = createSnapshot();
    snapshot.models.providerDefaults = {
      codex: {
        model: "gpt-5.6-sol",
        reasoningEffortsByModel: {
          "gpt-5.6-sol": "high",
        },
      },
    };
    const settings = createSettingsState(snapshot);
    const updateDirectoryLaunchpad = vi.fn(async (request) => ({
      launchpad: {
        directoryKey: request.directoryKey,
        directoryKind: "directory" as const,
        directoryLabel: "Repo",
        backend: "codex" as const,
        executionMode: "default" as const,
        workMode: "local" as const,
        prompt: "",
        model: request.patch.model,
        reasoningEffort: request.patch.reasoningEffort,
        createdAt: 1,
        updatedAt: 2,
      },
      defaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
        workMode: "local" as const,
        model: request.patch.model,
        reasoningEffort: request.patch.reasoningEffort,
      },
    }));
    const turnOffCodexFastEverywhere = vi.fn(async () => ({
      launchpadCount: 1,
      threadCount: 2,
    }));
    const desktopApi = {
      listAcpAgents: vi.fn(async () => ({
        fetchedAt: 1000,
        entries: [],
      })),
      listBackends: vi.fn(async () => ({
        fetchedAt: 1000,
        backends: [
          {
            kind: "codex" as const,
            label: "Codex",
            available: true,
            methods: [],
            capabilities: {
              listThreads: true,
              createThread: true,
              resumeThread: true,
              renameThread: true,
              readThread: true,
              startTurn: true,
              interruptTurn: true,
              steerTurn: true,
              transcriptPagination: true,
              toolUse: true,
              approvalRequests: true,
              multiDirectoryThreads: true,
            },
            executionModes: [],
            launchpadOptions: {
              models: [
                {
                  id: "gpt-5.6-sol",
                  label: "GPT-5.6-Sol",
                  defaultReasoningEffort: "low",
                  reasoningEfforts: ["low", "high", "xhigh"],
                  supportsReasoning: true,
                },
                {
                  id: "gpt-5.6-terra",
                  label: "GPT-5.6-Terra",
                  supportsReasoning: true,
                },
                {
                  id: "gpt-5.5",
                  label: "GPT-5.5",
                  supportsReasoning: true,
                },
              ],
            },
          },
        ],
      })),
      releaseNavigationQuery: vi.fn(async () => {}),
      getNavigationQueryPage: vi.fn(async (request: NavigationQueryRequest) => settingsQueryPage(request, {
        fetchedAt: 1000,
        browseMode: "inbox" as const,
        directories: [
          {
            key: "directory:/repo-a",
            kind: "directory" as const,
            label: "Repo A",
            threadKeys: [],
            needsAttentionCount: 0,
            launchpad: {
              directoryKey: "directory:/repo-a",
              directoryKind: "directory" as const,
              directoryLabel: "Repo A",
              backend: "codex" as const,
              executionMode: "default" as const,
              workMode: "local" as const,
              prompt: "keep me",
              createdAt: 1,
              updatedAt: 1,
            },
          },
          {
            key: "directory:/repo-b",
            kind: "directory" as const,
            label: "Repo B",
            threadKeys: [],
            needsAttentionCount: 0,
            launchpad: {
              directoryKey: "directory:/repo-b",
              directoryKind: "directory" as const,
              directoryLabel: "Repo B",
              backend: "acp:kimi" as const,
              executionMode: "default" as const,
              workMode: "local" as const,
              prompt: "leave me alone",
              createdAt: 1,
              updatedAt: 1,
            },
          },
        ],
        launchpadDefaults: {
          backend: "codex" as const,
          executionMode: "default" as const,
          workMode: "local" as const,
        },
        threads: [
          {
            id: "codex-1",
            title: "Codex one",
            createdAt: 1,
            updatedAt: 1,
            linkedDirectories: [],
            source: "codex" as const,
            model: "gpt-5.5",
            fastMode: true,
            inbox: { inInbox: true },
          },
          {
            id: "codex-2",
            title: "Codex two",
            createdAt: 1,
            updatedAt: 1,
            linkedDirectories: [],
            source: "codex" as const,
            model: "gpt-5.6-terra",
            fastMode: true,
            inbox: { inInbox: true },
          },
          {
            id: "codex-3",
            title: "Codex three",
            createdAt: 1,
            updatedAt: 1,
            linkedDirectories: [],
            source: "codex" as const,
            model: "gpt-5.6-sol",
            fastMode: false,
            inbox: { inInbox: true },
          },
          {
            id: "kimi-1",
            title: "Kimi",
            createdAt: 1,
            updatedAt: 1,
            linkedDirectories: [],
            source: "acp:kimi" as const,
            inbox: { inInbox: true },
          },
        ],
      })),
      turnOffCodexFastEverywhere,
      updateDirectoryLaunchpad,
    } as unknown as Parameters<typeof SettingsScreen>[0]["desktopApi"];

    const { rerender } = render(
      <SettingsScreen
        desktopApi={desktopApi}
        initialSection="models"
        settings={settings}
      />,
    );

    await screen.findByRole("button", { name: /^Codex default model/ });
    chooseEffort("xhigh", "Codex default model");
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    await waitFor(() => {
      expect(settings.writeConfig).toHaveBeenCalledWith({
        models: {
          providerDefaults: {
            codex: {
              model: "gpt-5.6-sol",
              reasoningEffortsByModel: {
                "gpt-5.6-sol": "xhigh",
              },
            },
          },
        },
      });
    });

    expect(
      screen.queryByRole("button", { name: "Apply to launchpads" }),
    ).not.toBeInTheDocument();
    expect(updateDirectoryLaunchpad).not.toHaveBeenCalled();
    expect(screen.getByText(
      "Changing a model, reasoning, or access updates all launchpads for that provider in this profile. Existing threads keep their settings.",
    )).toBeInTheDocument();
    // Model and effort are one pill, as in the composer.
    expect(modelSettingsPill("Codex default model").closest(".model-settings"))
      .toHaveClass("model-settings--setting");
    expect(screen.queryByRole("combobox", { name: /^Codex default/ })).not.toBeInTheDocument();

    fireEvent.click(
      screen.getByRole("button", { name: "Schedule existing threads…" }),
    );
    const migrationDialog = await screen.findByRole("dialog", {
      name: "Choose Codex threads to update",
    });
    // Presence precedes useFocusTrap's passive effect. Wait for its focus
    // handoff before exercising the dialog's keyboard ownership.
    await waitFor(() => expect(document.activeElement).toBe(migrationDialog));
    expect(tabEscapes(migrationDialog)).toEqual({ forward: [], backward: [] });
    expect(
      within(migrationDialog).getByText("2 selected of 3 threads"),
    ).toBeInTheDocument();
    const terraGroup = within(migrationDialog).getByRole("option", {
      name: /GPT-5.6-Terra.*1 thread/,
    });
    // Toggling an option re-renders the pane, which hands the dialog a fresh
    // onCancel. Its focus effect depended on that, so every toggle sent focus
    // from the option back to the dialog.
    terraGroup.focus();
    fireEvent.click(terraGroup);
    expect(document.activeElement).toBe(terraGroup);
    fireEvent.click(terraGroup);
    expect(terraGroup).toHaveAttribute("aria-selected", "true");
    const oldModelGroup = within(migrationDialog).getByRole("option", {
      name: /GPT-5.5.*1 thread/,
    });
    const destinationGroup = within(migrationDialog).getByRole("option", {
      name: /GPT-5.6-Sol.*destination model.*1 thread/,
    });
    expect(terraGroup).toHaveAttribute("aria-selected", "true");
    expect(destinationGroup).toHaveAttribute("aria-selected", "false");
    fireEvent.click(
      within(migrationDialog).getByRole("button", { name: "Clear" }),
    );
    expect(
      within(migrationDialog).getByText("0 selected of 3 threads"),
    ).toBeInTheDocument();
    fireEvent.click(oldModelGroup);
    fireEvent.click(destinationGroup, { shiftKey: true });
    expect(
      within(migrationDialog).getByText("2 selected of 3 threads"),
    ).toBeInTheDocument();
    fireEvent.click(
      within(migrationDialog).getByRole("button", { name: "Clear" }),
    );
    fireEvent.click(oldModelGroup);
    expect(
      within(migrationDialog).getByText("1 selected of 3 threads"),
    ).toBeInTheDocument();
    expect(terraGroup).toHaveAttribute("aria-selected", "false");
    expect(oldModelGroup).toHaveAttribute("aria-selected", "true");
    fireEvent.click(
      within(migrationDialog).getByRole("button", {
        name: "Schedule 1 thread",
      }),
    );
    await waitFor(() => {
      expect(settings.writeConfig).toHaveBeenCalledWith({
        models: {
          providerThreadMigrations: {
            codex: {
              revision: expect.any(String),
              model: "gpt-5.6-sol",
              reasoningEffort: "high",
              sourceModels: ["gpt-5.5"],
              createdAt: expect.any(Number),
            },
          },
        },
      });
    });
    expect(
      within(migrationDialog).getByText(/This exact migration is already scheduled/),
    ).toHaveTextContent(
      "1 thread is still pending; 0 already acknowledged this revision.",
    );
    expect(
      within(migrationDialog).getByRole("button", {
        name: "Done",
      }),
    ).toBeEnabled();
    expect(
      within(migrationDialog).queryByRole("button", { name: "Cancel" }),
    ).not.toBeInTheDocument();
    fireEvent.click(
      within(migrationDialog).getByRole("button", { name: "Done" }),
    );
    expect(migrationDialog).not.toBeInTheDocument();

    snapshot.models.providerThreadMigrations = {
      codex: {
        revision: "saved-migration",
        model: "gpt-5.6-sol",
        reasoningEffort: "high",
        sourceModels: ["gpt-5.5"],
        createdAt: Date.now(),
      },
    };
    rerender(
      <SettingsScreen
        desktopApi={desktopApi}
        initialSection="models"
        settings={settings}
      />,
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Schedule existing threads…" }),
    );
    const scheduledDialog = await screen.findByRole("dialog", {
      name: "Choose Codex threads to update",
    });
    expect(
      within(scheduledDialog).getByText(/This exact migration is already scheduled/),
    ).toHaveTextContent(
      "1 thread is still pending; 0 already acknowledged this revision.",
    );
    expect(
      within(scheduledDialog).getByRole("button", {
        name: "Done",
      }),
    ).toBeEnabled();
    expect(
      within(scheduledDialog).queryByRole("button", { name: "Cancel" }),
    ).not.toBeInTheDocument();
    fireEvent.click(
      within(scheduledDialog).getByRole("button", { name: "Done" }),
    );
    expect(scheduledDialog).not.toBeInTheDocument();

    fireEvent.click(
      screen.getByRole("button", { name: "Use Standard speed everywhere" }),
    );
    const fastConfirmation =
      await screen.findByText("Use Standard speed everywhere?");
    expect(fastConfirmation.closest(".settings-field")).toHaveTextContent(
      "Codex",
    );
    expect(fastConfirmation.closest(".settings-field")).toHaveTextContent(
      "Fast and Ultrafast",
    );
    expect(
      screen.queryByRole("button", { name: "Use Standard speed everywhere" }),
    ).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Use Standard speed" }));
    await waitFor(() => {
      expect(turnOffCodexFastEverywhere).toHaveBeenCalledTimes(1);
    });
    expect(
      screen.getByText(
        "Fast is off for 2 Codex threads and 1 saved launchpad. Future Codex launchpads will also start non-Fast.",
      ),
    ).toBeInTheDocument();

    fireEvent.click(
      screen.getByRole("switch", { name: "Allow Codex Fast and Ultrafast" }),
    );
    expect(
      await screen.findByText("Prohibit Fast and Ultrafast for this profile?"),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Use Standard speed" }));
    await waitFor(() => {
      expect(settings.writeConfig).toHaveBeenCalledWith({
        models: {
          codex: {
            allowFast: false,
          },
        },
      });
    });
    expect(turnOffCodexFastEverywhere).toHaveBeenCalledTimes(2);
  });

  it("offers login for a rejected system-default profile even with an auth file", async () => {
    const snapshot = createSnapshot();
    const profile = snapshot.models.codex.profiles.profiles[0]!;
    profile.authenticationRequired = true;
    profile.hasAuthFile = true;
    const startCodexAuthProfileLogin = vi.fn(async () => ({
      profile: "",
      codexHome: profile.codexHome,
      started: true,
    }));
    render(
      <SettingsScreen
        desktopApi={{
          startCodexAuthProfileLogin,
          checkCodexAuthProfileStatus: vi.fn(async () => ({
            profile: "",
            codexHome: profile.codexHome,
            authenticated: false,
            status: "unauthenticated",
          })),
        } as unknown as DesktopApi}
        initialSection="models"
        initialSubsection="codex"
        settings={createSettingsState(snapshot)}
        onClose={() => undefined}
      />,
    );
    expect(screen.getByText("Logged out")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Login" }));
    await waitFor(() => expect(startCodexAuthProfileLogin).toHaveBeenCalledWith({ profile: "" }));
  });

  it("can restart login for an existing Codex auth profile", async () => {
    const snapshot = createSnapshot();
    snapshot.models.codex.profiles.profiles[1]!.hasAuthFile = false;
    const settings = createSettingsState(snapshot);
    const startCodexAuthProfileLogin = vi.fn(async () => ({
      profile: "work",
      codexHome: "/home/example/.codex/profiles/work",
      started: true,
      loginUrl: "https://auth.openai.com/oauth/authorize?client_id=codex",
    }));
    const checkCodexAuthProfileStatus = vi.fn(async () => ({
      profile: "work",
      codexHome: "/home/example/.codex/profiles/work",
      authenticated: true,
      status: "authenticated" as const,
      detail: "Logged in",
    }));
    let focusCallback: (() => void) | undefined;
    const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);
    const desktopApi = {
      startCodexAuthProfileLogin,
      checkCodexAuthProfileStatus,
      onWindowFocus: vi.fn((callback: () => void) => {
        focusCallback = callback;
        return () => {
          focusCallback = undefined;
        };
      }),
    } as unknown as Parameters<typeof SettingsScreen>[0]["desktopApi"];

    render(
      <SettingsScreen
        desktopApi={desktopApi}
        initialSection="models"
        initialSubsection="codex"
        settings={settings}
        onClose={() => undefined}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Login" }));
    const dialog = await screen.findByRole("dialog", {
      name: "Log in to Codex profile",
    });
    await waitFor(() => {
      expect(startCodexAuthProfileLogin).toHaveBeenCalledWith({
        profile: "work",
      });
    });
    expect(dialog).toHaveTextContent("work");
    expect(dialog).not.toHaveTextContent("https://auth.openai.com");

    fireEvent.click(
      within(dialog).getByRole("button", {
        name: "open the login link again",
      }),
    );
    expect(openSpy).toHaveBeenCalledWith(
      "https://auth.openai.com/oauth/authorize?client_id=codex",
      "_blank",
      "noopener,noreferrer",
    );

    await act(async () => {
      focusCallback?.();
    });
    await waitFor(() => {
      expect(checkCodexAuthProfileStatus).toHaveBeenCalledWith({
        profile: "work",
      });
    });
    await waitFor(() => {
      expect(dialog).toHaveTextContent("work is logged in.");
    });

    fireEvent.click(within(dialog).getByRole("button", { name: "Done" }));
    await waitFor(() => {
      expect(settings.refresh).toHaveBeenCalled();
    });
  });

  it("shows authenticated when Codex login exits after auth already exists", async () => {
    const snapshot = createSnapshot();
    snapshot.models.codex.profiles.profiles[1]!.hasAuthFile = false;
    const settings = createSettingsState(snapshot);
    const startCodexAuthProfileLogin = vi.fn(async () => ({
      profile: "work",
      codexHome: "/home/example/.codex/profiles/work",
      started: false,
      authenticated: true,
    }));
    const desktopApi = {
      startCodexAuthProfileLogin,
      checkCodexAuthProfileStatus: vi.fn(),
    } as unknown as Parameters<typeof SettingsScreen>[0]["desktopApi"];

    render(
      <SettingsScreen
        desktopApi={desktopApi}
        initialSection="models"
        initialSubsection="codex"
        settings={settings}
        onClose={() => undefined}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Login" }));
    const dialog = await screen.findByRole("dialog", {
      name: "Log in to Codex profile",
    });
    await waitFor(() => {
      expect(dialog).toHaveTextContent("work is logged in.");
    });
    expect(dialog).not.toHaveTextContent("Codex login exited before emitting a login link");
  });

  it("retains independently loaded Token Miser usage across settings refreshes", async () => {
    const snapshot = createSnapshot();
    const readTokenMiserUsage = vi.fn().mockResolvedValue({
      interceptionCount: 1, originalCharacters: 100, baselineParentTokens: 25,
      replacementTokens: 5, retrievedTokens: 0, estimatedParentTokensSaved: 20,
    });
    const desktopApi = { readTokenMiserUsage };
    const { rerender } = render(<SettingsScreen
      desktopApi={desktopApi} initialSection="experimental"
      settings={createSettingsState(snapshot)} onClose={() => undefined}
    />);
    await waitFor(() => expect(screen.getByText("Saved 20 tokens")).toBeInTheDocument());
    const refreshed = { ...snapshot, fetchedAt: snapshot.fetchedAt + 1 };
    rerender(<SettingsScreen
      desktopApi={desktopApi} initialSection="experimental"
      settings={createSettingsState(refreshed)} onClose={() => undefined}
    />);
    expect(screen.getByText("Saved 20 tokens")).toBeInTheDocument();
    expect(readTokenMiserUsage).toHaveBeenCalledTimes(1);
  });

  it("offers the default-off file outline tool and writes its own setting", async () => {
    const settings = createSettingsState(createSnapshot());
    render(<SettingsScreen
      desktopApi={{} as Parameters<typeof SettingsScreen>[0]["desktopApi"]}
      initialSection="experimental" settings={settings} onClose={() => undefined}
    />);
    const toggle = screen.getByRole("switch", { name: "Enable file outlines" });
    expect(toggle).toHaveAttribute("aria-checked", "false");
    fireEvent.click(toggle);
    await waitFor(() => expect(settings.writeConfig).toHaveBeenCalledWith({
      experimental: { fileOutlineEnabled: true },
    }));
  });

  it("offers the default-off Codex MCP tool transport and writes its own setting", async () => {
    const settings = createSettingsState(createSnapshot());
    render(<SettingsScreen
      desktopApi={{} as Parameters<typeof SettingsScreen>[0]["desktopApi"]}
      initialSection="experimental" settings={settings} onClose={() => undefined}
    />);
    const toggle = screen.getByRole("switch", { name: "Use MCP for PwrAgent tools" });
    expect(toggle).toHaveAttribute("aria-checked", "false");
    fireEvent.click(toggle);
    await waitFor(() => expect(settings.writeConfig).toHaveBeenCalledWith({
      experimental: { codexAgentToolsMcp: true },
    }));
  });

  it("offers default-off native IPC below the MCP switch and saves it while MCP is off", async () => {
    const snapshot = createSnapshot();
    snapshot.experimental.codexAgentToolsMcp = { value: false, source: "config" };
    snapshot.experimental.codexAgentToolsNativeIpc = { value: false, source: "default", supported: true, active: false };
    const settings = createSettingsState(snapshot);
    render(<SettingsScreen
      desktopApi={{} as Parameters<typeof SettingsScreen>[0]["desktopApi"]}
      initialSection="experimental" settings={settings} onClose={() => undefined}
    />);
    const mcp = screen.getByRole("switch", { name: "Use MCP for PwrAgent tools" });
    const toggle = screen.getByRole("switch", { name: "Use native IPC for PwrAgent tools" });
    expect(mcp.compareDocumentPosition(toggle) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(mcp.closest("section")).toBe(toggle.closest("section"));
    expect(toggle).toHaveAttribute("aria-checked", "false");
    expect(screen.getByText(/only when both switches are on/)).toBeInTheDocument();
    expect(screen.queryByTestId("codex-agent-tools-native-ipc-restart")).toBeNull();
    fireEvent.click(toggle);
    await waitFor(() => expect(settings.writeConfig).toHaveBeenCalledWith({
      experimental: { codexAgentToolsNativeIpc: true },
    }));
  });

  it.each([
    { value: true, active: false, chip: "On after owner restart" },
    { value: false, active: true, chip: "Off after owner restart" },
  ])("reports native IPC $value as pending until the owner restarts", ({ value, active, chip }) => {
    const snapshot = createSnapshot();
    snapshot.experimental.codexAgentToolsNativeIpc = { value, source: "config", supported: true, active };
    render(<SettingsScreen desktopApi={{} as Parameters<typeof SettingsScreen>[0]["desktopApi"]}
      initialSection="experimental" settings={createSettingsState(snapshot)} onClose={() => undefined} />);
    expect(screen.getByTestId("codex-agent-tools-native-ipc-restart")).toHaveTextContent(chip);
  });

  it("locks native IPC on an unsupported owner but keeps a saved opt-in reversible", async () => {
    const snapshot = createSnapshot();
    snapshot.experimental.codexAgentToolsNativeIpc = { value: false, source: "default", supported: false };
    const settings = createSettingsState(snapshot);
    const view = render(<SettingsScreen desktopApi={{} as Parameters<typeof SettingsScreen>[0]["desktopApi"]}
      initialSection="experimental" settings={settings} onClose={() => undefined} />);
    const locked = screen.getByRole("switch", { name: "Use native IPC for PwrAgent tools" });
    expect(screen.getByText("Native IPC needs an owner on macOS or Linux.")).toBeInTheDocument();
    fireEvent.click(locked);
    expect(settings.writeConfig).not.toHaveBeenCalled();
    view.unmount();

    snapshot.experimental.codexAgentToolsNativeIpc = { value: true, source: "config", supported: false };
    const rollback = createSettingsState(snapshot);
    render(<SettingsScreen desktopApi={{} as Parameters<typeof SettingsScreen>[0]["desktopApi"]}
      initialSection="experimental" settings={rollback} onClose={() => undefined} />);
    expect(screen.queryByText("Native IPC needs an owner on macOS or Linux.")).toBeNull();
    expect(screen.getByTestId("codex-agent-tools-native-ipc-unsupported")).toHaveTextContent("Not supported on this owner");
    fireEvent.click(screen.getByRole("switch", { name: "Use native IPC for PwrAgent tools" }));
    await waitFor(() => expect(rollback.writeConfig).toHaveBeenCalledWith({
      experimental: { codexAgentToolsNativeIpc: false },
    }));
  });

  it("offers default-off focused summaries inside Token Miser and saves the independent toggle", async () => {
    const snapshot = createSnapshot();
    snapshot.experimental.tokenMiserEnabled = { value: true, source: "config" };
    const settings = createSettingsState(snapshot);
    const view = render(<SettingsScreen desktopApi={{} as Parameters<typeof SettingsScreen>[0]["desktopApi"]}
      initialSection="experimental" settings={settings} onClose={() => undefined} />);
    const toggle = screen.getByRole("switch", { name: "Focused summaries — Token Miser (Legacy)" });
    expect(toggle).toHaveAttribute("aria-checked", "false");
    expect(toggle).not.toBeDisabled();
    fireEvent.click(toggle);
    await waitFor(() => expect(settings.writeConfig).toHaveBeenCalledWith({ experimental: { tokenMiserFocusedSummariesEnabled: true } }));
    const enabledSnapshot = { ...snapshot, experimental: { ...snapshot.experimental,
      tokenMiserFocusedSummariesEnabled: { value: true, source: "config" as const },
    } };
    const enabledSettings = createSettingsState(enabledSnapshot);
    view.rerender(<SettingsScreen desktopApi={{} as Parameters<typeof SettingsScreen>[0]["desktopApi"]}
      initialSection="experimental" settings={enabledSettings} onClose={() => undefined} />);
    expect(toggle).toHaveAttribute("aria-checked", "true");
    fireEvent.click(toggle);
    await waitFor(() => expect(enabledSettings.writeConfig).toHaveBeenCalledWith({ experimental: { tokenMiserFocusedSummariesEnabled: false } }));
    view.rerender(<SettingsScreen desktopApi={{} as Parameters<typeof SettingsScreen>[0]["desktopApi"]}
      initialSection="experimental" settings={createSettingsState({ ...snapshot, experimental: {
        ...snapshot.experimental, tokenMiserEnabled: { value: false, source: "config" },
      } })} onClose={() => undefined} />);
    expect(toggle).toBeDisabled();
  });

  it("offers default-off polling reviews inside Token Miser", async () => {
    const snapshot = createSnapshot();
    snapshot.experimental.tokenMiserEnabled = { value: true, source: "config" };
    const settings = createSettingsState(snapshot);
    const view = render(<SettingsScreen
      desktopApi={{} as Parameters<typeof SettingsScreen>[0]["desktopApi"]}
      initialSection="experimental"
      settings={settings}
      onClose={() => undefined}
    />);
    const toggle = screen.getByRole("switch", {
      name: "Review hidden polling loops — Token Miser (Legacy)",
    });
    expect(toggle).toHaveAttribute("aria-checked", "false");
    fireEvent.click(toggle);
    await waitFor(() => expect(settings.writeConfig).toHaveBeenCalledWith({
      experimental: { tokenMiserPollingReviewsEnabled: true },
    }));
    view.rerender(<SettingsScreen
      desktopApi={{} as Parameters<typeof SettingsScreen>[0]["desktopApi"]}
      initialSection="experimental"
      settings={createSettingsState({
        ...snapshot,
        experimental: {
          ...snapshot.experimental,
          tokenMiserEnabled: { value: false, source: "config" },
        },
      })}
      onClose={() => undefined}
    />);
    expect(toggle).toBeDisabled();
  });

  it("offers default-off diagnostic capture inside Token Miser", async () => {
    const snapshot = createSnapshot();
    snapshot.experimental.tokenMiserEnabled = { value: true, source: "config" };
    const settings = createSettingsState(snapshot);
    const view = render(<SettingsScreen
      desktopApi={{} as Parameters<typeof SettingsScreen>[0]["desktopApi"]}
      initialSection="experimental"
      settings={settings}
      onClose={() => undefined}
    />);
    const toggle = screen.getByRole("switch", {
      name: "Capture diagnostic samples — Token Miser (Legacy)",
    });
    expect(toggle).toHaveAttribute("aria-checked", "false");
    fireEvent.click(toggle);
    await waitFor(() => expect(settings.writeConfig).toHaveBeenCalledWith({
      experimental: { tokenMiserDiagnosticsEnabled: true },
    }));
    view.rerender(<SettingsScreen
      desktopApi={{} as Parameters<typeof SettingsScreen>[0]["desktopApi"]}
      initialSection="experimental"
      settings={createSettingsState({
        ...snapshot,
        experimental: {
          ...snapshot.experimental,
          tokenMiserEnabled: { value: false, source: "config" },
        },
      })}
      onClose={() => undefined}
    />);
    expect(toggle).toBeDisabled();
  });

  it("shows where diagnostic samples are saved and opens the folder", async () => {
    const directory = "/tmp/pwragent/state/token-miser/diagnostics";
    const snapshot = createSnapshot();
    snapshot.experimental.tokenMiserEnabled = { value: true, source: "config" };
    snapshot.runtime.tokenMiserDiagnosticsDirectory = directory;
    const openPath = vi.fn()
      .mockResolvedValueOnce({ opened: false, error: `Path does not exist: ${directory}`, missing: true })
      .mockResolvedValueOnce({ opened: true });
    render(<SettingsScreen
      desktopApi={{ openPath } as unknown as Parameters<typeof SettingsScreen>[0]["desktopApi"]}
      initialSection="experimental"
      settings={createSettingsState(snapshot)}
      onClose={() => undefined}
    />);

    // Capture is off, but saved files outlive the switch, so the folder shows.
    expect(screen.getByRole("switch", {
      name: "Capture diagnostic samples — Token Miser (Legacy)",
    })).toHaveAttribute("aria-checked", "false");
    expect(screen.getByText(directory)).toBeInTheDocument();

    const open = screen.getByRole("button", { name: "Open folder" });
    // The folder line's own status; other Experimental rows have theirs.
    const folderLine = open.closest(".settings-folder-line") as HTMLElement;
    fireEvent.click(open);
    await waitFor(() => expect(within(folderLine).getByRole("status")).toHaveTextContent("No samples saved yet."));
    expect(openPath).toHaveBeenCalledWith({ path: directory });

    fireEvent.click(open);
    await waitFor(() => expect(openPath).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(within(folderLine).getByRole("status")).toBeEmptyDOMElement());
  });

  it("disables foreground capture when the owner cannot run it", () => {
    const snapshot = createSnapshot();
    snapshot.runtime.tokenMiser = { boundedCommandsSupported: false };
    snapshot.experimental.tokenMiserBoundedCommands = { value: true, source: "config" };
    render(<SettingsScreen desktopApi={{} as Parameters<typeof SettingsScreen>[0]["desktopApi"]}
      initialSection="experimental" settings={createSettingsState(snapshot)} onClose={() => undefined} />);
    const toggle = screen.getByRole("switch", { name: "Capture command output — Token Miser (v2)" });
    expect(toggle).toBeDisabled();
    expect(toggle).not.toBeChecked();
    expect(screen.getByText("Needs macOS or Linux. This machine cannot capture command output.")).toBeVisible();
    expect(within(screen.getByRole("region", { name: "Token Miser (v2)" }))
      .getByRole("button", { name: /Token Miser \(v2\).*Unavailable/ })).toBeInTheDocument();
  });

  it("saves the gate and summarizer separately with stock Codex while managed Token Miser is off", async () => {
    const snapshot = createSnapshot();
    snapshot.runtime.tokenMiser = { boundedCommandsSupported: true };
    snapshot.experimental.tokenMiserBoundedCommands = { value: true, source: "config" };
    const settings = createSettingsState(snapshot);
    render(<SettingsScreen desktopApi={{} as Parameters<typeof SettingsScreen>[0]["desktopApi"]}
      initialSection="experimental" settings={settings} onClose={() => undefined} />);
    const section = screen.getByRole("region", { name: "Token Miser (v2)" });
    const switches = within(section).getAllByRole("switch");
    expect(switches).toHaveLength(2);
    expect(switches[0]).toHaveAccessibleName("Capture command output — Token Miser (v2)");
    expect(switches[1]).toHaveAccessibleName("Use on threads by default — Token Miser");
    expect(switches[0]).toBeChecked();
    // Legacy lives in its own card under Soon to be removed.
    expect(within(section).queryByText("Reduce tool output in managed Codex")).not.toBeInTheDocument();
    const gate = within(section).getByRole("combobox", { name: "Check each result with a decision model" });
    const summarizer = within(section).getByRole("combobox", { name: "Summarize with a helper model" });
    expect(gate).toHaveTextContent("Don’t check");
    expect(summarizer).toHaveTextContent("Off");
    expect(within(section).getByText(/No check runs/)).toBeInTheDocument();
    expect(within(section).getByText(/every capture of 8 KB or more/)).toBeInTheDocument();
    expect(within(section).queryByText(/Earlier you chose/)).not.toBeInTheDocument();

    fireEvent.click(gate);
    fireEvent.click(screen.getByRole("option", { name: /^OpenAI Decisions/ }));
    await waitFor(() => expect(settings.writeConfig).toHaveBeenCalledWith({ experimental: { tokenMiserGate: "openai" } }));
    fireEvent.click(summarizer);
    expect(screen.getAllByRole("option")).toHaveLength(3);
    fireEvent.click(screen.getByRole("option", { name: /^Helper model, with overrides/ }));
    await waitFor(() => expect(settings.writeConfig).toHaveBeenCalledWith({ experimental: { tokenMiserSummarizer: "configured" } }));
    // Each control writes only its own key.
    expect(settings.writeConfig).toHaveBeenCalledTimes(2);
  });

  it("summarizes only what the gate flags once a decision model is chosen", () => {
    const snapshot = createSnapshot();
    snapshot.runtime.tokenMiser = { boundedCommandsSupported: true };
    snapshot.experimental.tokenMiserBoundedCommands = { value: true, source: "config" };
    snapshot.experimental.tokenMiserGate = { value: "local", source: "config" };
    snapshot.experimental.tokenMiserSummarizer = { value: "off", source: "config" };
    render(<SettingsScreen desktopApi={{} as Parameters<typeof SettingsScreen>[0]["desktopApi"]}
      initialSection="experimental" settings={createSettingsState(snapshot)} onClose={() => undefined} />);
    const section = within(screen.getByRole("region", { name: "Token Miser (v2)" }));
    expect(section.getByRole("combobox", { name: "Check each result with a decision model" }))
      .toHaveTextContent("Local decision model");
    expect(section.getByText(/summarizes only the captures the decision model scores/)).toBeInTheDocument();
    expect(section.queryByText(/every capture of 8 KB or more/)).not.toBeInTheDocument();
  });

  it("summarizes every thread type with the Helper model and shows no thread-type rows", async () => {
    const snapshot = createSnapshot();
    snapshot.runtime.tokenMiser = { boundedCommandsSupported: true };
    snapshot.experimental.tokenMiserBoundedCommands = { value: true, source: "config" };
    snapshot.models.helperModels = {
      helpers: { token_miser_capture_claude: { backend: "claude", model: "claude-haiku-5-5" } },
    };
    const backends = [
      { kind: "codex", label: "Codex", available: true, launchpadOptions: {
        models: [{ id: "gpt-6-luna", label: "GPT-6-Luna" }],
      } },
    ] as unknown as BackendSummary[];
    const settings = createSettingsState(snapshot);
    render(<SettingsScreen desktopApi={{} as Parameters<typeof SettingsScreen>[0]["desktopApi"]}
      cachedBackends={backends} initialSection="experimental" settings={settings} onClose={() => undefined} />);
    const section = within(screen.getByRole("region", { name: "Token Miser (v2)" }));
    const summarizer = section.getByRole("combobox", { name: "Summarize with a helper model" });
    fireEvent.click(summarizer);
    const helperOption = screen.getByRole("option", { name: "Helper model" });
    expect(helperOption).toHaveTextContent("GPT-6-Luna on Codex, from AI Providers → Helpers, for every thread type.");
    fireEvent.click(helperOption);
    await waitFor(() => expect(settings.writeConfig).toHaveBeenCalledWith({ experimental: { tokenMiserSummarizer: "helper" } }));

    snapshot.experimental.tokenMiserSummarizer = { value: "helper", source: "config" };
    cleanup();
    render(<SettingsScreen desktopApi={{} as Parameters<typeof SettingsScreen>[0]["desktopApi"]}
      cachedBackends={backends} initialSection="experimental" settings={createSettingsState(snapshot)} onClose={() => undefined} />);
    const after = within(screen.getByRole("region", { name: "Token Miser (v2)" }));
    // The saved Claude override is ignored, and kept for "with overrides".
    expect(after.getByText(/for Codex, Claude, Antigravity and OpenCode threads/)).toHaveTextContent(
      "Runs GPT-6-Luna on Codex for Codex, Claude, Antigravity and OpenCode threads, your Helper model from AI Providers → Helpers, low effort.",
    );
    expect(after.queryByRole("button", { name: /Summarizer for Claude threads/ })).not.toBeInTheDocument();
    expect(after.queryByRole("button", { name: /Summarizer for OpenCode threads/ })).not.toBeInTheDocument();
  });

  it("shows what each thread type's summarizer runs and saves one row without touching the others", async () => {
    const snapshot = createSnapshot();
    snapshot.runtime.tokenMiser = { boundedCommandsSupported: true };
    snapshot.experimental.tokenMiserBoundedCommands = { value: true, source: "config" };
    snapshot.experimental.tokenMiserSummarizer = { value: "configured", source: "config" };
    const helperModels = {
      defaultModel: "gpt-5.5",
      helpers: {
        thread_titles: { model: "gpt-5.5", reasoningEffort: "high" },
        token_miser_capture_claude: { backend: "claude" },
        token_miser_capture_antigravity: { backend: "acp:grok", model: "grok-fast" },
        helper_from_a_newer_build: { model: "kept" },
      },
    };
    snapshot.models.helperModels = helperModels;
    const backends = [
      { kind: "codex", label: "Codex", available: true, launchpadOptions: {
        reasoningEfforts: ["low", "medium", "high"],
        models: [{ id: "gpt-5.5", label: "GPT-5.5" }],
      } },
      { kind: "claude", label: "Claude", available: true, launchpadOptions: {
        models: [{ id: "claude-haiku-5-5", label: "Haiku 5.5" }],
      } },
      { kind: "acp:grok", label: "Grok", available: true, launchpadOptions: {
        models: [{ id: "grok-fast", label: "Grok Fast" }],
      } },
    ] as unknown as BackendSummary[];
    const settings = createSettingsState(snapshot);
    render(<SettingsScreen desktopApi={{} as Parameters<typeof SettingsScreen>[0]["desktopApi"]}
      cachedBackends={backends} initialSection="experimental" settings={settings} onClose={() => undefined} />);
    const section = within(screen.getByRole("region", { name: "Token Miser (v2)" }));
    expect(section.getByRole("combobox", { name: "Summarize with a helper model" }))
      .toHaveTextContent("Helper model, with overrides");
    // Codex and OpenCode name no model, so both run the Helper model; Claude
    // names a backend but no model, so it runs nothing yet.
    const helperDefaultLines = section.getAllByText(/your Helper model from AI Providers → Helpers/);
    expect(helperDefaultLines).toHaveLength(2);
    for (const line of helperDefaultLines) {
      expect(line).toHaveTextContent("Runs GPT-5.5 on Codex");
    }
    expect(section.getByText("OpenCode threads")).toBeInTheDocument();
    expect(section.getByText(/Choose a model on Claude/)).toHaveTextContent(
      "Choose a model on Claude, or choose Codex to use the Helper model. Until then Claude threads get the digest only.",
    );
    expect(section.getByText(/on Grok, low effort/)).toHaveTextContent("Runs Grok Fast on Grok, low effort.");

    chooseModelSettingsOption("Model", /Haiku 5\.5/, "Summarizer for Claude threads");
    await waitFor(() => expect(settings.writeConfig).toHaveBeenCalledWith({
      models: {
        helperModels: {
          ...helperModels,
          helpers: { ...helperModels.helpers, token_miser_capture_claude: { backend: "claude", model: "claude-haiku-5-5" } },
        },
      },
    }));

    chooseModelSettingsOption("Provider", /^Grok$/, "Summarizer for OpenCode threads");
    await waitFor(() => expect(settings.writeConfig).toHaveBeenCalledWith({
      models: {
        helperModels: {
          ...helperModels,
          helpers: { ...helperModels.helpers, token_miser_capture_opencode: { backend: "acp:grok" } },
        },
      },
    }));
  });

  it.each([
    ["configured", "a Helper model for each thread type"],
    ["codex", "the Codex Token Miser helper"],
    ["decision", "your default decision model"],
    ["openai", "OpenAI Decisions"],
    ["jev", "TypeSafe Jev"],
    ["local", "the local decision model"],
  ] as const)("reports an earlier %s excerpt choice without selecting a gate or summarizer", (saved, label) => {
    const snapshot = createSnapshot();
    snapshot.runtime.tokenMiser = { boundedCommandsSupported: true };
    snapshot.experimental.tokenMiserBoundedCommands = { value: true, source: "config" };
    snapshot.experimental.tokenMiserBoundedHelper = { value: saved, source: "config" };
    // Every provider ready, so nothing but the new keys could select one.
    snapshot.models.decisionModels = { model: "jev", local: { enabled: true } };
    snapshot.models.decisionSecrets = {
      localApiKey: { configured: true, source: "keychain", writable: true },
      jevApiKey: { configured: true, source: "keychain", writable: true },
    };
    snapshot.models.openaiDecisions = { apiKey: { configured: true, source: "keychain", writable: true } };
    const view = render(<SettingsScreen desktopApi={{} as Parameters<typeof SettingsScreen>[0]["desktopApi"]}
      initialSection="experimental" settings={createSettingsState(snapshot)} onClose={() => undefined} />);
    const section = () => within(screen.getByRole("region", { name: "Token Miser (v2)" }));
    expect(section().getByRole("combobox", { name: "Check each result with a decision model" }))
      .toHaveTextContent("Don’t check");
    expect(section().getByRole("combobox", { name: "Summarize with a helper model" })).toHaveTextContent("Off");
    expect(section().getByText(/That no longer runs/)).toHaveTextContent(
      `Earlier you chose ${label} to pick an excerpt. That no longer runs.`,
    );
    expect(section().queryByText(/API key stored/)).not.toBeInTheDocument();

    // An explicit choice of either new setting retires the note.
    snapshot.experimental.tokenMiserSummarizer = { value: "off", source: "config" };
    view.rerender(<SettingsScreen desktopApi={{} as Parameters<typeof SettingsScreen>[0]["desktopApi"]}
      initialSection="experimental" settings={createSettingsState({ ...snapshot })} onClose={() => undefined} />);
    expect(section().queryByText(/That no longer runs/)).not.toBeInTheDocument();
  });

  it("says nothing is summarized while the chosen decision model is not ready", () => {
    const snapshot = createSnapshot();
    snapshot.runtime.tokenMiser = { boundedCommandsSupported: true };
    snapshot.experimental.tokenMiserBoundedCommands = { value: true, source: "config" };
    snapshot.experimental.tokenMiserGate = { value: "openai", source: "config" };
    snapshot.experimental.tokenMiserSummarizer = { value: "configured", source: "config" };
    snapshot.models.openaiDecisions = { apiKey: { configured: false, source: "unset", writable: true } };
    const view = render(<SettingsScreen desktopApi={{} as Parameters<typeof SettingsScreen>[0]["desktopApi"]}
      initialSection="experimental" settings={createSettingsState(snapshot)} onClose={() => undefined} />);
    const section = () => within(screen.getByRole("region", { name: "Token Miser (v2)" }));
    expect(section().getByText("Nothing is summarized until the decision model above is ready.")).toBeInTheDocument();

    snapshot.models.openaiDecisions = { apiKey: { configured: true, source: "keychain", writable: true } };
    view.rerender(<SettingsScreen desktopApi={{} as Parameters<typeof SettingsScreen>[0]["desktopApi"]}
      initialSection="experimental" settings={createSettingsState({ ...snapshot })} onClose={() => undefined} />);
    expect(section().queryByText(/Nothing is summarized until/)).not.toBeInTheDocument();
  });

  it("names the decision provider, its model, readiness and cost without falling back to another", () => {
    const snapshot = createSnapshot();
    snapshot.runtime.tokenMiser = { boundedCommandsSupported: true };
    snapshot.experimental.tokenMiserBoundedCommands = { value: true, source: "config" };
    snapshot.experimental.tokenMiserGate = { value: "openai", source: "config" };
    // A ready Jev must not stand in for an OpenAI choice that has no key.
    snapshot.models.decisionModels = { model: "jev" };
    snapshot.models.decisionSecrets = {
      localApiKey: { configured: false, source: "unset", writable: true },
      jevApiKey: { configured: true, source: "keychain", writable: true },
    };
    snapshot.models.openaiDecisions = { apiKey: { configured: false, source: "unset", writable: true } };
    const view = render(<SettingsScreen desktopApi={{} as Parameters<typeof SettingsScreen>[0]["desktopApi"]}
      initialSection="experimental" settings={createSettingsState(snapshot)} onClose={() => undefined} />);
    const section = () => within(screen.getByRole("region", { name: "Token Miser (v2)" }));
    expect(section().getByText(/needs an API key in AI Providers → OpenAI Decisions/)).toHaveTextContent(
      "gpt-6-luna needs an API key in AI Providers → OpenAI Decisions. Until then the agent gets the digest only.",
    );
    expect(section().getByText(/Paid per call to your OpenAI API project/)).toHaveTextContent("$0.10 per");
    expect(section().queryByText(/TypeSafe Jev\. API key stored/)).not.toBeInTheDocument();

    snapshot.experimental.tokenMiserGate = { value: "local", source: "config" };
    snapshot.models.decisionModels = { model: "jev", local: { enabled: false } };
    view.rerender(<SettingsScreen desktopApi={{} as Parameters<typeof SettingsScreen>[0]["desktopApi"]}
      initialSection="experimental" settings={createSettingsState({ ...snapshot })} onClose={() => undefined} />);
    expect(section().getByText(/The local decision model is off/)).toBeInTheDocument();
  });

  it("keeps command capture available while managed Codex is unavailable", () => {
    const snapshot = createSnapshot();
    snapshot.experimental.tokenMiserEnabled = { value: true, source: "config" };
    snapshot.experimental.tokenMiserBoundedCommands = { value: true, source: "config" };
    snapshot.runtime.tokenMiser = {
      boundedCommandsSupported: true,
      activation: { observedAt: 1_800_000_000_000, state: "unavailable" },
    };
    render(<SettingsScreen desktopApi={{} as Parameters<typeof SettingsScreen>[0]["desktopApi"]}
      initialSection="experimental" settings={createSettingsState(snapshot)} onClose={() => undefined} />);
    const v2 = within(screen.getByRole("region", { name: "Token Miser (v2)" }));
    expect(v2.getByRole("button", { name: /Token Miser \(v2\).*On/ })).toBeInTheDocument();
    expect(v2.getByRole("switch", { name: "Capture command output — Token Miser (v2)" })).toBeChecked();
    openSoonToBeRemoved();
    const legacy = within(screen.getByRole("region", { name: "Token Miser (Legacy)" }));
    expect(legacy.getByRole("button", { name: /Token Miser \(Legacy\).*Not running/ })).toBeInTheDocument();
    expect(legacy.getByText("Codex could not load the gate")).toBeInTheDocument();
  });

  it("lets an available Token Miser experiment default threads on or off", async () => {
    const snapshot = createSnapshot();
    snapshot.experimental.tokenMiserEnabled = { value: true, source: "config" };
    snapshot.experimental.tokenMiserDefaultEnabled = {
      value: false,
      source: "config",
    };
    snapshot.runtime.tokenMiser = {
      activation: { observedAt: 1_800_000_000_000, state: "active" },
    };
    const settings = createSettingsState(snapshot);

    render(
      <SettingsScreen
        desktopApi={{} as unknown as Parameters<typeof SettingsScreen>[0]["desktopApi"]}
        initialSection="experimental"
        settings={settings}
        onClose={() => undefined}
      />,
    );

    expect(screen.getByText("Opt-in")).toBeInTheDocument();
    const defaultSwitch = screen.getByRole("switch", {
      name: "Use on threads by default — Token Miser",
    });
    expect(defaultSwitch).toHaveAttribute("aria-checked", "false");
    expect(defaultSwitch).not.toBeDisabled();
    fireEvent.click(defaultSwitch);
    await waitFor(() => {
      expect(settings.writeConfig).toHaveBeenCalledWith({
        experimental: { tokenMiserDefaultEnabled: true },
      });
    });
  });

  it("shows when the managed Codex switch is waiting for idle", async () => {
    const snapshot = createSnapshot();
    snapshot.experimental.tokenMiserEnabled = { value: true, source: "config" };
    snapshot.runtime.tokenMiser = {
      activation: { observedAt: 1_800_000_000_000, state: "active" },
      managedCodex: {
        state: "pending-switch",
        version: "0.201.0-pwragent.1",
      },
    };
    const settings = createSettingsState(snapshot);

    render(
      <SettingsScreen
        desktopApi={{} as unknown as Parameters<typeof SettingsScreen>[0]["desktopApi"]}
        initialSection="experimental"
        settings={settings}
        onClose={() => undefined}
      />,
    );

    expect(screen.getAllByRole("status").map((status) => status.textContent)).toContain("Waiting for idle");
    expect(screen.queryByText("Default on")).not.toBeInTheDocument();
  });

  it("checks managed Codex releases from its update button and shows the last check", async () => {
    const snapshot = createSnapshot();
    snapshot.models.codex.managedBuilds = { value: true, source: "config" };
    snapshot.runtime.tokenMiser = {
      managedCodex: {
        state: "ready",
        version: "0.155.0-pwragent.1",
        checkedAt: Date.now() - 2 * 60 * 60_000,
      },
    };
    const settings = createSettingsState(snapshot);
    let finishCheck!: () => void;
    const refreshCodexDiscovery = vi.fn(() => new Promise<{ snapshot: DesktopSettingsSnapshot }>((resolve) => {
      finishCheck = () => resolve({ snapshot });
    }));
    const listBackends = vi.fn(async () => ({
      fetchedAt: Date.now(),
      backends: [],
    }));
    const desktopApi = { listBackends, refreshCodexDiscovery } as unknown as DesktopApi;

    const view = render(
      <SettingsScreen
        desktopApi={desktopApi}
        initialSection="models"
        initialSubsection="codex"
        settings={settings}
        onClose={() => undefined}
      />,
    );

    expect(screen.getByText(/checked 2h ago/)).toBeInTheDocument();
    await waitFor(() => expect(
      screen.getByRole("button", { name: "Check for updates" }),
    ).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Check for updates" }));

    expect(refreshCodexDiscovery).toHaveBeenCalledWith({
      discoveryIntent: "settings-user-action",
    });
    expect(screen.getByRole("button", { name: "Checking…" })).toBeDisabled();
    expect(listBackends).not.toHaveBeenCalledWith(expect.objectContaining({
      refreshModels: "codex",
    }));

    finishCheck();
    await waitFor(() => expect(settings.refresh).toHaveBeenCalled());
    expect(listBackends).not.toHaveBeenCalledWith(expect.objectContaining({
      refreshModels: "codex",
    }));
    view.rerender(
      <SettingsScreen
        desktopApi={desktopApi}
        initialSection="models"
        initialSubsection="codex"
        settings={{
          ...settings,
          snapshot: {
            ...snapshot,
            runtime: {
              ...snapshot.runtime,
              tokenMiser: {
                managedCodex: {
                  state: "ready",
                  version: "0.155.0-pwragent.1",
                  checkedAt: Date.now(),
                },
              },
            },
          },
        }}
        onClose={() => undefined}
      />,
    );
    expect(screen.getByText(/checked just now/)).toBeInTheDocument();
  });

  async function expectManagedCodexTrackRefresh(previous: number, published: number) {
    const snapshot = createSnapshot();
    snapshot.models.codex.managedBuilds = { value: true, source: "config" };
    snapshot.runtime.tokenMiser = {
      managedCodex: {
        state: "ready",
        version: `0.${previous}.0-pwragent.1`,
        checkedAt: Date.now() - 21 * 24 * 60 * 60_000,
        latestTag: `pwragent-v0.${previous}.0-pwragent.1`,
        prereleaseTag: `pwragent-v0.${previous}.1-pwragent.1`,
      },
    };
    const settings = createSettingsState(snapshot);
    const readManagedCodexTrackTags = vi.fn(async () => ({
      observedAt: Date.now(),
      latestTag: `pwragent-v0.${published}.0-pwragent.1`,
      prereleaseTag: `pwragent-v0.${published}.1-pwragent.1`,
    }));
    const refreshCodexDiscovery = vi.fn();
    const listBackends = vi.fn(async () => ({ fetchedAt: Date.now(), backends: [] }));
    const desktopApi = { listBackends, readManagedCodexTrackTags, refreshCodexDiscovery };
    const view = render(
      <SettingsScreen
        desktopApi={desktopApi as unknown as DesktopApi}
        initialSection="models"
        initialSubsection="codex"
        settings={settings}
        onClose={() => undefined}
      />,
    );

    try {
      await act(async () => {});
      const track = screen.getByRole("radiogroup", { name: "Build track" });
      // Opening Codex Settings should show the releases reported by the
      // publisher even when the last installed build is weeks old.
      const latest = within(track).getByRole("radio", { name: /^Latest/ });
      const prerelease = within(track).getByRole("radio", { name: /^Prerelease/ });
      expect(latest).toHaveAttribute("aria-checked", "true");
      expect(within(latest).getByText(`0.${published}.0-pwragent.1`)).toBeInTheDocument();
      expect(within(prerelease).getByText(`0.${published}.1-pwragent.1`)).toBeInTheDocument();
      expect(readManagedCodexTrackTags).toHaveBeenCalledOnce();
      expect(refreshCodexDiscovery).not.toHaveBeenCalled();
      expect(settings.writeConfig).not.toHaveBeenCalled();
      expect(settings.writeConfigWithSnapshot).not.toHaveBeenCalled();
      expect(listBackends).not.toHaveBeenCalledWith(expect.objectContaining({
        refreshModels: "codex",
      }));
    } finally {
      view.unmount();
    }
  }

  it("updates weeks-old Codex track labels on open before switching tracks", async () => {
    await expectManagedCodexTrackRefresh(162, 171);
  });

  it("shows the published Codex tracks on open for any older installed version", async () => {
    await fc.assert(fc.asyncProperty(
      fc.integer({ min: 150, max: 300 }),
      fc.integer({ min: 1, max: 40 }),
      async (previous, releasesSinceInstall) => {
        await expectManagedCodexTrackRefresh(previous, previous + releasesSinceInstall);
      },
    ), { numRuns: 25 });
  });

  it.each([
    {
      lookupAge: 3000,
      name: "an older REST result",
      expectedLatest: "0.160.0-pwragent.1",
      expectedPrerelease: "0.171.0-pwragent.1",
    },
    {
      lookupAge: 1000,
      name: "a fresh list with no promoted release",
      expectedLatest: "Unavailable",
      expectedPrerelease: "0.170.0-pwragent.1",
    },
    {
      lookupAge: undefined,
      name: "an unavailable release list",
      expectedLatest: "0.160.0-pwragent.1",
      expectedPrerelease: "0.171.0-pwragent.1",
    },
  ])("shows authoritative Codex tracks with $name", async ({ lookupAge, expectedLatest, expectedPrerelease }) => {
    const now = Date.now();
    const snapshot = createSnapshot();
    snapshot.models.codex.managedBuilds = { value: true, source: "config" };
    snapshot.runtime.tokenMiser = {
      managedCodex: {
        state: "ready",
        version: "0.171.0-pwragent.1",
        checkedAt: now - 2000,
        latestTag: "pwragent-v0.160.0-pwragent.1",
        prereleaseTag: "pwragent-v0.171.0-pwragent.1",
      },
    };
    const readManagedCodexTrackTags = vi.fn(async () => lookupAge === undefined ? undefined : ({
      observedAt: now - lookupAge,
      prereleaseTag: "pwragent-v0.170.0-pwragent.1",
    }));
    render(
      <SettingsScreen
        desktopApi={{ readManagedCodexTrackTags }}
        initialSection="models"
        initialSubsection="codex"
        settings={createSettingsState(snapshot)}
        onClose={() => undefined}
      />,
    );
    await act(async () => {});
    const track = within(screen.getByRole("radiogroup", { name: "Build track" }));
    expect(track.getByRole("radio", { name: /^Latest/ })).toHaveTextContent(expectedLatest);
    expect(track.getByRole("radio", { name: /^Prerelease/ })).toHaveTextContent(expectedPrerelease);
  });

  it("rediscovers models if a track switch installs a build newer than its advertised version", async () => {
    const snapshot = createSnapshot();
    snapshot.models.codex.managedBuilds = { value: true, source: "config" };
    snapshot.models.codex.managedBuildChannel = { value: "prerelease", source: "config" };
    snapshot.runtime.tokenMiser = {
      managedCodex: {
        state: "ready",
        version: "0.160.0-pwragent.1",
        latestTag: "pwragent-v0.160.0-pwragent.1",
        prereleaseTag: "pwragent-v0.160.0-pwragent.1",
      },
    };
    const savedSnapshot = {
      ...snapshot,
      runtime: {
        ...snapshot.runtime,
        tokenMiser: {
          managedCodex: { state: "ready" as const, version: "0.171.0-pwragent.1" },
        },
      },
    };
    const settings = createSettingsState(snapshot);
    vi.mocked(settings.writeConfigWithSnapshot).mockResolvedValue(savedSnapshot);
    const listBackends = vi.fn(async () => ({ fetchedAt: Date.now(), backends: [] }));
    render(
      <SettingsScreen
        desktopApi={{ listBackends }}
        initialSection="models"
        initialSubsection="codex"
        settings={settings}
        onClose={() => undefined}
      />,
    );
    await act(async () => {});
    const track = within(screen.getByRole("radiogroup", { name: "Build track" }));
    expect(track.getByRole("radio", { name: /^Latest/ })).toHaveTextContent("0.160.0-pwragent.1");
    await act(async () => { fireEvent.click(track.getByRole("radio", { name: /^Latest/ })); });
    expect(listBackends).toHaveBeenCalledWith(expect.objectContaining({ refreshModels: "codex" }));
  });

  it("names both managed Codex tracks and switches to the one picked", async () => {
    const snapshot = createSnapshot();
    snapshot.models.codex.managedBuilds = { value: true, source: "config" };
    snapshot.runtime.tokenMiser = {
      managedCodex: {
        state: "ready",
        version: "0.160.0-pwragent.1",
        latestTag: "pwragent-v0.160.0-pwragent.1",
        prereleaseTag: "pwragent-v0.162.0-pwragent.1",
      },
    };
    const settings = createSettingsState(snapshot);
    vi.mocked(settings.writeConfigWithSnapshot).mockResolvedValue({
      ...snapshot,
      runtime: {
        ...snapshot.runtime,
        tokenMiser: {
          managedCodex: { state: "ready", version: "0.162.0-pwragent.1" },
        },
      },
    });
    const listBackends = vi.fn(async () => ({ fetchedAt: Date.now(), backends: [] }));

    render(
      <SettingsScreen
        desktopApi={{ listBackends } as unknown as DesktopApi}
        initialSection="models"
        initialSubsection="codex"
        settings={settings}
        onClose={() => undefined}
      />,
    );

    const track = screen.getByRole("radiogroup", { name: "Build track" });
    // Each track names the version it resolves to, so the operator can see
    // what switching would get them before they switch. No config value means
    // Latest: a build published for testing is opt-in.
    expect(within(track).getByText("0.160.0-pwragent.1")).toBeInTheDocument();
    expect(within(track).getByText("0.162.0-pwragent.1")).toBeInTheDocument();
    expect(within(track).getByRole("radio", { name: /Latest/ }))
      .toHaveAttribute("aria-checked", "true");
    await waitFor(() => expect(
      within(track).getByRole("radio", { name: /Prerelease/ }),
    ).toBeEnabled());
    listBackends.mockClear();

    fireEvent.click(within(track).getByRole("radio", { name: /Prerelease/ }));

    await waitFor(() => expect(settings.writeConfigWithSnapshot).toHaveBeenCalledWith({
      models: { codex: { managedBuildChannel: "prerelease" } },
    }));
    // The track's build is a different Codex, so its models are rediscovered.
    await waitFor(() => expect(listBackends).toHaveBeenCalledWith({
      includeUnavailable: true,
      discoveryIntent: "settings-user-action",
      refreshModels: "codex",
    }));
  });

  it("keeps the Codex models when both tracks name the running build", async () => {
    const snapshot = createSnapshot();
    snapshot.models.codex.managedBuilds = { value: true, source: "config" };
    snapshot.runtime.tokenMiser = {
      managedCodex: {
        state: "ready",
        version: "0.160.0-pwragent.1",
        latestTag: "pwragent-v0.160.0-pwragent.1",
        prereleaseTag: "pwragent-v0.160.0-pwragent.1",
      },
    };
    const settings = createSettingsState(snapshot);
    const listBackends = vi.fn(async () => ({ fetchedAt: Date.now(), backends: [] }));

    render(
      <SettingsScreen
        desktopApi={{ listBackends } as unknown as DesktopApi}
        initialSection="models"
        initialSubsection="codex"
        settings={settings}
        onClose={() => undefined}
      />,
    );

    const track = screen.getByRole("radiogroup", { name: "Build track" });
    await waitFor(() => expect(
      within(track).getByRole("radio", { name: /Prerelease/ }),
    ).toBeEnabled());
    listBackends.mockClear();
    await act(async () => {
      fireEvent.click(within(track).getByRole("radio", { name: /Prerelease/ }));
    });
    expect(settings.writeConfigWithSnapshot).toHaveBeenCalledOnce();
    // The switch installed nothing, so there is nothing to rediscover.
    expect(listBackends).not.toHaveBeenCalledWith(expect.objectContaining({
      refreshModels: "codex",
    }));
  });

  it("offers no managed Codex track while the PwrAgent build is off", () => {
    const snapshot = createSnapshot();
    snapshot.models.codex.managedBuilds = { value: false, source: "config" };
    const readManagedCodexTrackTags = vi.fn();

    render(
      <SettingsScreen
        desktopApi={{ readManagedCodexTrackTags }}
        initialSection="models"
        initialSubsection="codex"
        settings={createSettingsState(snapshot)}
        onClose={() => undefined}
      />,
    );

    expect(screen.getByText("PwrAgent build")).toBeInTheDocument();
    expect(screen.queryByRole("radiogroup", { name: "Build track" }))
      .not.toBeInTheDocument();
    expect(readManagedCodexTrackTags).not.toHaveBeenCalled();
  });

  it("shows a failed OpenAI Codex update and retries it as an install", async () => {
    // The daily check reports on `openai-codex`; Settings followed only
    // `codex`, so a checksum failure or an offline backoff never showed.
    const snapshot = createSnapshot();
    const settings = createSettingsState(snapshot);
    const handlers = new Set<(event: ManagedRuntimeProgress) => void>();
    const refreshCodexDiscovery = vi.fn(async () => ({ snapshot }));
    const listBackends = vi.fn(async () => ({ fetchedAt: Date.now(), backends: [] }));
    render(
      <SettingsScreen
        desktopApi={{
          listBackends,
          refreshCodexDiscovery,
          readManagedRuntimeProgress: async () => [{
            runtime: "openai-codex",
            phase: "failed",
            failedPhase: "verifying",
            error: "SHA-256 mismatch for codex-package-aarch64-apple-darwin",
            fallbackTag: "0.159.0",
            updatedAt: Date.now(),
          }],
          onManagedRuntimeProgress: (handler: (event: ManagedRuntimeProgress) => void) => {
            handlers.add(handler);
            return () => { handlers.delete(handler); };
          },
        } as unknown as DesktopApi}
        initialSection="models"
        initialSubsection="codex"
        settings={settings}
        onClose={() => undefined}
      />,
    );

    const strip = await screen.findByTestId("managed-progress-openai-codex");
    expect(strip).toHaveTextContent("Could not check for updates");
    expect(strip).toHaveTextContent("SHA-256 mismatch");
    expect(screen.getByText("OpenAI Codex")).toBeInTheDocument();
    expect(refreshCodexDiscovery).not.toHaveBeenCalled();

    fireEvent.click(within(strip).getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(refreshCodexDiscovery).toHaveBeenCalledExactlyOnceWith({
      discoveryIntent: "settings-user-action",
      installOpenAiCodex: true,
    }));
    await waitFor(() => expect(settings.refresh).toHaveBeenCalled());

    // The retry's own progress replaces the failure, and PwrAgent's build
    // reports elsewhere.
    act(() => {
      for (const handler of handlers) {
        handler({ runtime: "codex", phase: "failed", error: "pwrdrvr/codex failed", updatedAt: Date.now() });
        handler({
          runtime: "openai-codex", phase: "downloading", tag: "0.160.0",
          receivedBytes: 40, totalBytes: 100, updatedAt: Date.now(),
        });
      }
    });
    const live = screen.getByTestId("managed-progress-openai-codex");
    expect(within(live).getByRole("progressbar")).toHaveAttribute("aria-valuenow", "40");
    expect(live).not.toHaveTextContent("pwrdrvr/codex failed");
  });

  it("names an OpenAI Codex failure once when its retry fails again", async () => {
    const snapshot = createSnapshot();
    const refreshCodexDiscovery = vi.fn(async () => {
      throw new Error("Error invoking remote method 'settings:refreshCodexDiscovery': Error: PwrAgent couldn't install Codex.");
    });
    render(
      <SettingsScreen
        desktopApi={{
          listBackends: vi.fn(async () => ({ fetchedAt: Date.now(), backends: [] })),
          refreshCodexDiscovery,
          readManagedRuntimeProgress: async () => [{
            runtime: "openai-codex", phase: "failed", failedPhase: "checking",
            error: "registry.npmjs.org is unreachable", updatedAt: Date.now(),
          }],
          onManagedRuntimeProgress: () => () => undefined,
        } as unknown as DesktopApi}
        initialSection="models"
        initialSubsection="codex"
        settings={createSettingsState(snapshot)}
        onClose={() => undefined}
      />,
    );
    const strip = await screen.findByTestId("managed-progress-openai-codex");
    fireEvent.click(within(strip).getByRole("button", { name: "Try again" }));
    // The retained strip still names the last failure; the request's own
    // reason is not shown twice.
    await waitFor(() => expect(refreshCodexDiscovery).toHaveBeenCalledOnce());
    expect(screen.queryByText("PwrAgent couldn't install Codex.")).not.toBeInTheDocument();
    expect(screen.getByTestId("managed-progress-openai-codex")).toHaveTextContent("registry.npmjs.org is unreachable");
  });

  it("shows no OpenAI Codex row while nothing is installing", async () => {
    const readManagedRuntimeProgress = vi.fn(async () => []);
    render(
      <SettingsScreen
        desktopApi={{
          readManagedRuntimeProgress,
          onManagedRuntimeProgress: () => () => undefined,
        } as unknown as DesktopApi}
        initialSection="models"
        initialSubsection="codex"
        settings={createSettingsState()}
        onClose={() => undefined}
      />,
    );
    await waitFor(() => expect(readManagedRuntimeProgress).toHaveBeenCalled());
    await act(async () => {});
    expect(screen.queryByText("OpenAI Codex")).not.toBeInTheDocument();
    expect(screen.queryByTestId("managed-progress-openai-codex")).not.toBeInTheDocument();
  });

  it("rediscovers Codex models after installing a newer managed build", async () => {
    const snapshot = createSnapshot();
    snapshot.models.codex.managedBuilds = { value: true, source: "config" };
    snapshot.runtime.tokenMiser = {
      managedCodex: { state: "ready", version: "0.155.0-pwragent.1" },
    };
    const updatedSnapshot = {
      ...snapshot,
      runtime: {
        ...snapshot.runtime,
        tokenMiser: {
          managedCodex: { state: "ready" as const, version: "0.159.0-pwragent.1" },
        },
      },
    };
    const refreshCodexDiscovery = vi.fn(async () => ({ snapshot: updatedSnapshot }));
    const listBackends = vi.fn(async () => ({ fetchedAt: Date.now(), backends: [] }));

    render(
      <SettingsScreen
        desktopApi={{ listBackends, refreshCodexDiscovery } as unknown as DesktopApi}
        initialSection="models"
        initialSubsection="codex"
        settings={createSettingsState(snapshot)}
        onClose={() => undefined}
      />,
    );

    await waitFor(() => expect(
      screen.getByRole("button", { name: "Check for updates" }),
    ).toBeEnabled());
    listBackends.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "Check for updates" }));

    await waitFor(() => expect(listBackends).toHaveBeenCalledWith({
      includeUnavailable: true,
      discoveryIntent: "settings-user-action",
      refreshModels: "codex",
    }));
  });

  it("shows a managed Codex check error beside the update button", async () => {
    const snapshot = createSnapshot();
    snapshot.models.codex.managedBuilds = { value: true, source: "config" };
    snapshot.runtime.tokenMiser = {
      managedCodex: { state: "ready", version: "0.155.0-pwragent.1" },
    };
    const refreshCodexDiscovery = vi.fn(async () => {
      throw new Error("Release check could not connect to GitHub.");
    });
    const listBackends = vi.fn(async () => ({
      fetchedAt: Date.now(),
      backends: [],
    }));

    render(
      <SettingsScreen
        desktopApi={{ listBackends, refreshCodexDiscovery } as unknown as DesktopApi}
        initialSection="models"
        initialSubsection="codex"
        settings={createSettingsState(snapshot)}
        onClose={() => undefined}
      />,
    );

    await waitFor(() => expect(
      screen.getByRole("button", { name: "Check for updates" }),
    ).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Check for updates" }));
    expect(await screen.findByText("Release check could not connect to GitHub."))
      .toHaveAttribute("role", "alert");
  });

  it("keeps stale activation failures hidden while a managed switch is pending", async () => {
    const snapshot = createSnapshot();
    snapshot.experimental.tokenMiserEnabled = { value: true, source: "config" };
    snapshot.runtime.tokenMiser = {
      activation: {
        observedAt: 1_800_000_000_000,
        reason: "The previous Codex runtime lacked native activation.",
        state: "unavailable",
      },
      managedCodex: {
        state: "pending-switch",
        version: "0.201.0-pwragent.1",
      },
    };

    render(
      <SettingsScreen
        desktopApi={{} as unknown as Parameters<typeof SettingsScreen>[0]["desktopApi"]}
        initialSection="experimental"
        settings={createSettingsState(snapshot)}
        onClose={() => undefined}
      />,
    );

    expect(screen.getAllByRole("status").map((status) => status.textContent)).toContain("Waiting for idle");
    expect(screen.queryByText("Codex could not load the gate")).not.toBeInTheDocument();
  });

  it("shows Token Miser as installing while one-click enablement is running", async () => {
    const snapshot = createSnapshot();
    let finishWrite: (() => void) | undefined;
    const settings = createSettingsState(snapshot);
    settings.writeConfig = vi.fn(() => new Promise<boolean>((resolve) => {
      finishWrite = () => resolve(true);
    }));

    render(
      <SettingsScreen
        desktopApi={{} as unknown as Parameters<typeof SettingsScreen>[0]["desktopApi"]}
        initialSection="experimental"
        settings={settings}
        onClose={() => undefined}
      />,
    );

    openSoonToBeRemoved();
    const availabilitySwitch = screen.getByRole("switch", {
      name: "Reduce tool output in managed Codex — Token Miser (Legacy)",
    });
    fireEvent.click(availabilitySwitch);

    // Announced through a status region, not only the card's chip.
    expect(within(screen.getByRole("region", { name: "Token Miser (Legacy)" })).getAllByRole("status")
      .map((status) => status.textContent)).toContain("Installing");
    expect(availabilitySwitch).toHaveAttribute("aria-checked", "true");
    expect(availabilitySwitch).toBeDisabled();
    finishWrite?.();
    await waitFor(() => {
      expect(settings.writeConfig).toHaveBeenCalledWith({
        experimental: { tokenMiserEnabled: true },
      });
    });
  });

  // Token Miser fails open, so an inert gate is invisible: turns keep running
  // and nothing is gated. Settings has to state the contradiction outright.
  it("warns when Token Miser is enabled but Codex never loaded the gate", async () => {
    const snapshot = createSnapshot();
    snapshot.experimental.tokenMiserEnabled = { value: true, source: "config" };
    snapshot.runtime.tokenMiser = {
      activation: {
        observedAt: 1_800_000_000_000,
        reason: "marketplace 'pwragent-local' is already added from a different source",
        state: "unavailable",
      },
    };
    const settings = createSettingsState(snapshot);

    render(
      <SettingsScreen
        desktopApi={{} as unknown as Parameters<typeof SettingsScreen>[0]["desktopApi"]}
        initialSection="experimental"
        settings={settings}
        onClose={() => undefined}
      />,
    );

    expect(screen.getByText("Codex could not load the gate")).toBeInTheDocument();
    expect(screen.getByText("Enabled, not running")).toBeInTheDocument();
    expect(
      screen.getByText(/already added from a different source/),
    ).toBeInTheDocument();
  });

  it("leaves the Token Miser section unflagged when the gate loaded", async () => {
    const snapshot = createSnapshot();
    snapshot.experimental.tokenMiserEnabled = { value: true, source: "config" };
    snapshot.runtime.tokenMiser = {
      activation: { observedAt: 1_800_000_000_000, state: "active" },
    };
    const settings = createSettingsState(snapshot);

    render(
      <SettingsScreen
        desktopApi={{} as unknown as Parameters<typeof SettingsScreen>[0]["desktopApi"]}
        initialSection="experimental"
        settings={settings}
        onClose={() => undefined}
      />,
    );

    expect(screen.queryByText("Codex could not load the gate")).not.toBeInTheDocument();
  });

  it("shows resolved gh discovery details and saves an alternate candidate", async () => {
    const snapshot = createSnapshot();
    snapshot.applications.gh = {
      enabled: { value: true, source: "default" },
      path: { value: "", source: "default" },
      discovery: {
        selectedCommand: "/opt/homebrew/bin/gh",
        selectedSource: "homebrew",
        candidates: [
          {
            command: "/opt/homebrew/bin/gh",
            executable: true,
            selected: true,
            source: "homebrew",
            version: "2.88.1",
          },
          {
            command: "/usr/local/bin/gh",
            executable: true,
            selected: false,
            source: "homebrew",
            version: "2.80.0",
          },
        ],
      },
    };
    const settings = createSettingsState(snapshot);
    const getGhStatus = vi.fn(async () => ({
      installed: true,
      command: "/opt/homebrew/bin/gh",
      version: "2.88.1",
      loggedIn: true,
      account: "fixtureuser",
      scopes: ["repo"],
      hasRepoScope: true,
      discovery: snapshot.applications.gh.discovery,
    }));

    render(
      <SettingsScreen
        desktopApi={{ getGhStatus }}
        initialSection="git"
        settings={settings}
        onClose={() => undefined}
      />,
    );

    const ghPanel = screen.getByRole("heading", { name: "GitHub CLI (gh)" })
      .closest("section")!;
    expect(await within(ghPanel).findByText("Path:")).toBeInTheDocument();
    expect(within(ghPanel).getAllByText("/opt/homebrew/bin/gh").length).toBeGreaterThanOrEqual(1);
    expect(within(ghPanel).getAllByText("2.88.1").length).toBeGreaterThanOrEqual(1);
    expect(within(ghPanel).getByText("Signed in as")).toBeInTheDocument();
    expect(within(ghPanel).getByText(/cannot attach images or videos to pull requests/)).toBeInTheDocument();

    fireEvent.click(
      within(ghPanel).getByRole("button", {
        name: "Use Homebrew gh at /usr/local/bin/gh",
      }),
    );
    await waitFor(() => {
      expect(settings.writeConfig).toHaveBeenCalledWith({
        applications: {
          gh: {
            path: "/usr/local/bin/gh",
          },
        },
      });
    });
    expect(getGhStatus).toHaveBeenCalledWith({ recheck: true });
  });

  it.each(["empty", "unavailable", "installed"] as const)(
    "shows missing gh installation guidance with checks off and %s discovery",
    async (discoveryState) => {
      const snapshot = createSnapshot();
      snapshot.applications.gh.discovery = {
        candidates: discoveryState === "empty" ? [] : [{
          command: "/usr/bin/gh",
          source: "path",
          executable: discoveryState === "installed",
          selected: discoveryState === "installed",
          version: discoveryState === "installed" ? "2.99.0" : undefined,
        }],
      };
      const getGhStatus = vi.fn();
      render(
        <SettingsScreen
          desktopApi={{ platform: "linux", getGhStatus }}
          initialSection="git"
          settings={createSettingsState(snapshot)}
          onClose={() => undefined}
        />,
      );
      const ghPanel = screen.getByRole("heading", { name: "GitHub CLI (gh)" }).closest("section")!;
      expect(getGhStatus).not.toHaveBeenCalled();
      if (discoveryState === "installed") {
        expect(within(ghPanel).queryByText("Install GitHub CLI")).not.toBeInTheDocument();
      } else {
        expect(within(ghPanel).getByText("Install GitHub CLI")).toBeInTheDocument();
        expect(within(ghPanel).getByText("Ubuntu / Debian commands")).toBeInTheDocument();
        expect(within(ghPanel).getByText(/enable GitHub checks if they are off/)).toBeInTheDocument();
      }
    },
  );

  it("clears the attachment warning after rechecking an upgraded selected gh", async () => {
    const snapshot = createSnapshot();
    const discovery = (version: string) => ({
      selectedCommand: "/usr/bin/gh",
      selectedSource: "path" as const,
      candidates: [
        { command: "/usr/bin/gh", source: "path" as const, executable: true, selected: true, version },
        { command: "/usr/local/bin/gh", source: "user" as const, executable: true, selected: false, version: "2.46.0" },
      ],
    });
    snapshot.applications.gh = {
      enabled: { value: true, source: "default" },
      path: { value: "", source: "default" },
      discovery: discovery("2.98.0"),
    };
    let version = "2.98.0";
    const getGhStatus = vi.fn(async () => ({
      installed: true,
      loggedIn: true,
      scopes: ["repo"],
      hasRepoScope: true,
      version,
      discovery: discovery(version),
    }));
    render(
      <SettingsScreen
        desktopApi={{ platform: "linux", getGhStatus }}
        initialSection="git"
        settings={createSettingsState(snapshot)}
        onClose={() => undefined}
      />,
    );
    const ghPanel = screen.getByRole("heading", { name: "GitHub CLI (gh)" }).closest("section")!;
    expect(await within(ghPanel).findByText(/cannot attach images or videos to pull requests/)).toBeInTheDocument();
    expect(within(ghPanel).getByText("Ubuntu / Debian commands")).toBeInTheDocument();
    version = "2.99.0";
    fireEvent.click(within(ghPanel).getByRole("button", { name: "Re-check" }));
    await waitFor(() => {
      expect(within(ghPanel).queryByText(/cannot attach images or videos to pull requests/)).not.toBeInTheDocument();
      expect(within(ghPanel).queryByText("Upgrade GitHub CLI")).not.toBeInTheDocument();
    });
    // An older unselected binary keeps its row warning without making the
    // selected, up-to-date command look unable to upload attachments.
    expect(within(ghPanel).getAllByText("No PR attachments")).toHaveLength(1);
  });

  it("shows resolved glab discovery details and saves an alternate candidate", async () => {
    const snapshot = createSnapshot();
    snapshot.applications.glab = {
      enabled: { value: true, source: "default" },
      path: { value: "", source: "default" },
      host: { value: "", source: "default" },
      discovery: {
        selectedCommand: "/opt/homebrew/bin/glab",
        selectedSource: "homebrew",
        candidates: [
          {
            command: "/opt/homebrew/bin/glab",
            executable: true,
            selected: true,
            source: "homebrew",
            version: "2.88.1",
          },
          {
            command: "/usr/local/bin/glab",
            executable: true,
            selected: false,
            source: "homebrew",
            version: "2.80.0",
          },
        ],
      },
    };
    const settings = createSettingsState(snapshot);
    const getGlabStatus = vi.fn(async () => ({
      host: "gitlab.com",
      permissionState: "insufficient" as const,
      reason: "Merge request status requires read_api or api scope.",
      installed: true,
      command: "/opt/homebrew/bin/glab",
      version: "2.88.1",
      loggedIn: true,
      account: "fixtureuser",
      scopes: ["read_user"],
      hasRepoScope: false,
      discovery: snapshot.applications.glab!.discovery,
    }));

    render(
      <SettingsScreen
        desktopApi={{ getGlabStatus }}
        initialSection="git"
        settings={settings}
        onClose={() => undefined}
      />,
    );

    const ghPanel = screen.getByRole("heading", { name: "GitLab CLI (glab)" })
      .closest("section")!;
    expect(await within(ghPanel).findByText("Path:")).toBeInTheDocument();
    expect(within(ghPanel).getAllByText("/opt/homebrew/bin/glab").length).toBeGreaterThanOrEqual(1);
    expect(within(ghPanel).getAllByText("2.88.1").length).toBeGreaterThanOrEqual(1);
    expect(within(ghPanel).getByText("Signed in as")).toBeInTheDocument();

    fireEvent.click(
      within(ghPanel).getByRole("button", {
        name: "Use Homebrew glab at /usr/local/bin/glab",
      }),
    );
    await waitFor(() => {
      expect(settings.writeConfig).toHaveBeenCalledWith({
        applications: {
          glab: {
            path: "/usr/local/bin/glab",
          },
        },
      });
    });
    expect(getGlabStatus).toHaveBeenCalledWith({ recheck: true, host: "gitlab.com" });
    expect(within(ghPanel).getByText("Insufficient permissions")).toBeInTheDocument();
  });

  it("stops probing a disabled forge and retracts its findings", async () => {
    // A "Disabled" pill above "Run glab auth login" would tell the operator
    // to repair a connection they just switched off.
    const snapshot = createSnapshot();
    snapshot.applications.glab = {
      enabled: { value: false, source: "config" },
      host: { value: "", source: "default" },
      path: { value: "", source: "default" },
      discovery: {
        selectedCommand: "/opt/homebrew/bin/glab",
        selectedSource: "homebrew",
        candidates: [
          {
            command: "/opt/homebrew/bin/glab",
            executable: true,
            selected: true,
            source: "homebrew",
            version: "2.88.1",
          },
        ],
      },
    };
    const settings = createSettingsState(snapshot);
    const getGlabStatus = vi.fn();

    render(
      <SettingsScreen
        desktopApi={{ getGlabStatus }}
        initialSection="git"
        settings={settings}
        onClose={() => undefined}
      />,
    );

    const glabPanel = screen.getByRole("heading", { name: "GitLab CLI (glab)" })
      .closest("section")!;
    expect(await within(glabPanel).findByText("Disabled")).toBeInTheDocument();
    expect(getGlabStatus).not.toHaveBeenCalled();
    expect(
      within(glabPanel).queryByRole("button", { name: "Re-check" }),
    ).not.toBeInTheDocument();
  });

  it("writes the forge enable toggle to config", async () => {
    const snapshot = createSnapshot();
    snapshot.applications.glab = {
      enabled: { value: true, source: "default" },
      host: { value: "", source: "default" },
      path: { value: "", source: "default" },
      discovery: { candidates: [] },
    };
    const settings = createSettingsState(snapshot);

    render(
      <SettingsScreen
        desktopApi={{}}
        initialSection="git"
        settings={settings}
        onClose={() => undefined}
      />,
    );

    const glabPanel = screen.getByRole("heading", { name: "GitLab CLI (glab)" })
      .closest("section")!;
    fireEvent.click(
      within(glabPanel).getByRole("switch", {
        name: /Read merge request status from GitLab/,
      }),
    );
    await waitFor(() => {
      expect(settings.writeConfig).toHaveBeenCalledWith({
        applications: { glab: { enabled: false } },
      });
    });
  });

  it("shows Git, GitHub and GitLab as Git nav children with their state", async () => {
    const snapshot = createSnapshot();
    snapshot.applications.gh.enabled = { value: false, source: "config" };
    snapshot.applications.glab = {
      enabled: { value: true, source: "default" },
      host: { value: "", source: "default" },
      path: { value: "", source: "default" },
      discovery: { candidates: [] },
    };
    const settings = createSettingsState(snapshot);
    const getGlabStatus = vi.fn(async () => ({
      host: "gitlab.com",
      installed: true,
      loggedIn: false,
      scopes: [],
      hasRepoScope: false,
      discovery: { candidates: [] },
    }));

    render(
      <SettingsScreen
        desktopApi={{ getGlabStatus }}
        initialSection="git"
        settings={settings}
        onClose={() => undefined}
      />,
    );

    const nav = screen.getByRole("navigation", { name: "Settings sections" });
    const sublist = nav.querySelector("#settings-nav-sublist-git") as HTMLElement;
    expect(sublist).not.toBeNull();
    expect(
      within(sublist).getByRole("button", { name: /^Git$/ }),
    ).toBeInTheDocument();
    // Disabled by config reads "off"; enabled-but-unauthenticated reads
    // "sign in". The dot is aria-hidden, so these words are the whole
    // accessible signal and the distinction the children exist to make.
    expect(
      await within(sublist).findByRole("button", { name: /GitHub\s*off/i }),
    ).toBeInTheDocument();
    expect(
      await within(sublist).findByRole("button", { name: /GitLab\s*sign in/i }),
    ).toBeInTheDocument();
  });

  it("persists the GitLab host and probes the configured one, not gitlab.com", async () => {
    // The host started as component state, so a self-managed operator got
    // sent back to gitlab.com on every remount and the pane then reported a
    // red "Not signed in" for a server they have no account on.
    const snapshot = createSnapshot();
    snapshot.applications.glab = {
      enabled: { value: true, source: "default" },
      path: { value: "", source: "default" },
      host: { value: "gitlab.example.com", source: "config" },
      discovery: {
        selectedCommand: "/opt/homebrew/bin/glab",
        selectedSource: "homebrew",
        candidates: [
          {
            command: "/opt/homebrew/bin/glab",
            executable: true,
            selected: true,
            source: "homebrew",
            version: "2.88.1",
          },
        ],
      },
    };
    const settings = createSettingsState(snapshot);
    const getGlabStatus = vi.fn(async () => ({
      host: "gitlab.example.com",
      permissionState: "sufficient" as const,
      installed: true,
      command: "/opt/homebrew/bin/glab",
      version: "2.88.1",
      loggedIn: true,
      account: "fixtureuser",
      scopes: ["api"],
      hasRepoScope: true,
      discovery: snapshot.applications.glab!.discovery,
    }));

    render(
      <SettingsScreen
        desktopApi={{ getGlabStatus }}
        initialSection="git"
        settings={settings}
        onClose={() => undefined}
      />,
    );

    const glabPanel = screen.getByRole("heading", { name: "GitLab CLI (glab)" })
      .closest("section")!;
    const hostInput = within(glabPanel).getByLabelText("GitLab host");
    expect(hostInput).toHaveValue("gitlab.example.com");
    await waitFor(() => {
      expect(getGlabStatus).toHaveBeenCalledWith({
        recheck: false,
        host: "gitlab.example.com",
      });
    });

    fireEvent.blur(hostInput, { target: { value: "  GitLab.Internal.Example  " } });
    await waitFor(() => {
      expect(settings.writeConfig).toHaveBeenCalledWith({
        applications: { glab: { host: "gitlab.internal.example" } },
      });
    });
  });

  it("lists a pinned Codex whose version probe failed, and the one in use", async () => {
    // Upstream's most common rejection is executable:true with the reason in
    // versionFailureReason and no failureReason. Keying the list on
    // failureReason hid exactly that row from the operator who pinned it,
    // and a validated config row had no "Using" entry at all.
    const snapshot = createSnapshot();
    snapshot.models.codex.discovery = {
      selectedCommand: "C:\\nvm4w\\nodejs\\codex.cmd",
      selectedSource: "config",
      candidates: [
        {
          command: "C:\\nvm4w\\nodejs\\codex.cmd",
          executable: true,
          selected: true,
          source: "config",
          version: "0.146.0",
        },
        {
          command: "C:\\pinned\\codex.cmd",
          executable: true,
          selected: false,
          source: "env",
          versionFailureReason: "version_not_reported",
        },
      ],
    };

    render(
      <SettingsScreen
        initialSection="models"
        initialSubsection="codex"
        settings={createSettingsState(snapshot)}
        onClose={() => undefined}
      />,
    );

    const rows = Array.from(
      document.querySelectorAll(".settings-pathrow"),
    ).map((row) => row.textContent ?? "");
    expect(rows.some((row) => row.includes("C:\\pinned\\codex.cmd"))).toBe(true);
    expect(rows.some((row) => row.includes("C:\\nvm4w\\nodejs\\codex.cmd"))).toBe(
      true,
    );
  });

  it("displays normalized Windows Codex paths natively without changing saved identifiers", async () => {
    const snapshot = createSnapshot();
    const codex = snapshot.models.codex;
    const command = "C:/tools/codex.cmd";
    codex.discovery.selectedCommand = command;
    codex.discovery.candidates = [{ ...codex.discovery.candidates[0]!, command, selected: false }];
    codex.profiles.profiles[0]!.codexHome = "C:/Users/operator/.codex";
    codex.profiles.profiles[1]!.codexHome = "C:/Users/operator/.codex/profiles/work";
    const settings = createSettingsState(snapshot);
    render(
      <SettingsScreen
        initialSection="models"
        initialSubsection="codex"
        settings={settings}
        onClose={() => undefined}
      />,
    );

    expect(screen.getByText("C:\\Users\\operator\\.codex"))
      .toHaveAttribute("title", "C:\\Users\\operator\\.codex");
    expect(screen.getByText("C:\\Users\\operator\\.codex\\profiles\\work"))
      .toHaveAttribute("title", "C:\\Users\\operator\\.codex\\profiles\\work");
    expect(screen.getAllByText("C:\\tools\\codex.cmd")).toHaveLength(2);
    const candidate = screen.getByTitle("C:\\tools\\codex.cmd").closest(".settings-pathrow")!;
    fireEvent.click(within(candidate as HTMLElement).getByRole("button", { name: "Use" }));
    await waitFor(() => {
      expect(settings.writeConfig).toHaveBeenCalledWith({ models: { codex: { path: command } } });
    });
    expect(codex.profiles.profiles[0]!.codexHome).toBe("C:/Users/operator/.codex");
  });

  it("shows the installed version on a Codex rejected as too old", async () => {
    // Upstream builds a codex_too_old candidate as executable:false WITH a
    // version — the rejection is derived from parsing one. Gating the version
    // chip on usability therefore hid the number on every platform, and
    // commandDiscoveryFailureDetail returns undefined for a classified reason
    // so the detail line could not recover it either.
    const snapshot = createSnapshot();
    snapshot.models.codex.discovery = {
      selectedCommand: "",
      selectedSource: "path",
      candidates: [
        {
          command: "/usr/local/bin/codex",
          executable: false,
          failureReason: "codex_too_old",
          selected: false,
          source: "path",
          version: "0.100.0",
        },
      ],
    };

    render(
      <SettingsScreen
        initialSection="models"
        initialSubsection="codex"
        settings={createSettingsState(snapshot)}
        onClose={() => undefined}
      />,
    );

    const chips = Array.from(
      document.querySelectorAll(".settings-pathrow__chip"),
    ).map((chip) => chip.textContent ?? "");
    expect(chips).toContain("0.100.0");
    expect(chips).toContain("Codex too old");

    // Still unusable: no Use button on a rejected candidate.
    const row = Array.from(document.querySelectorAll(".settings-pathrow")).find(
      (candidate) => candidate.textContent?.includes("/usr/local/bin/codex"),
    )!;
    expect(within(row as HTMLElement).queryByRole("button")).toBeNull();
  });

  it("keeps a raw Codex spawn error out of the status chips", async () => {
    // Regression: a failed Windows probe returns a whole command line as its
    // reason. The row used to render it as BOTH the version chip and the
    // status chip; chips are `flex: 0 0 auto`, so the path beside them
    // collapsed to "C:" and the row overflowed.
    const rawFailure =
      "Command failed: C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0"
      + "\\powershell.exe -NoLogo -NoProfile -NonInteractive -ExecutionPolicy"
      + " Bypass -File C:\\nvm4w\\nodejs\\codex.ps1 --version";
    const snapshot = createSnapshot();
    snapshot.models.codex.discovery = {
      selectedCommand: "C:\\nvm4w\\nodejs\\codex.cmd",
      selectedSource: "path",
      candidates: [
        {
          command: "C:\\nvm4w\\nodejs\\codex.cmd",
          executable: true,
          selected: true,
          source: "path",
          version: "0.146.0",
        },
        {
          command: "C:\\nvm4w\\nodejs\\codex.ps1",
          executable: false,
          selected: false,
          source: "path",
          failureReason: rawFailure,
        },
        {
          command:
            "C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.810.7004.0_x64"
            + "\\app\\resources\\codex.exe",
          executable: false,
          selected: false,
          source: "application",
          failureReason: "spawn EPERM",
        },
      ],
    };

    render(
      <SettingsScreen
        initialSection="models"
        initialSubsection="codex"
        settings={createSettingsState(snapshot)}
        onClose={() => undefined}
      />,
    );

    const chips = Array.from(
      document.querySelectorAll(".settings-pathrow__chip"),
    ).map((chip) => chip.textContent ?? "");
    expect(chips).toContain("Launch failed");
    expect(chips).toContain("Blocked");
    expect(chips.some((chip) => chip.includes("powershell.exe"))).toBe(false);
    // "spawn EPERM" previously rendered twice on the same row.
    expect(chips.filter((chip) => chip === "Blocked")).toHaveLength(1);

    // The full reason stays reachable on the row's mono detail line.
    expect(screen.getByText(rawFailure)).toBeInTheDocument();

    // An unusable candidate must not offer to become the selection.
    const rows = Array.from(document.querySelectorAll(".settings-pathrow"));
    const failingRow = rows.find((row) =>
      row.textContent?.includes("codex.ps1"),
    )!;
    expect(within(failingRow as HTMLElement).queryByRole("button")).toBeNull();
  });

  it.each([false, true])("warns when the machine has no Git LFS of its own (installedLfs %s)", async (installedLfs) => {
    const snapshot = createSnapshot();
    snapshot.applications.git = {
      path: { value: "", source: "default" },
      discovery: {
        selectedCommand: "/app/resources/git/bin/git",
        selectedSource: "bundled",
        installedLfs,
        candidates: [
          {
            command: "/app/resources/git/bin/git",
            executable: true,
            selected: true,
            source: "bundled",
            version: "2.53.0",
            lfsVersion: "3.7.1",
          },
        ],
      },
    };

    render(
      <SettingsScreen
        desktopApi={{}}
        initialSection="git"
        settings={createSettingsState(snapshot)}
        onClose={() => undefined}
      />,
    );

    const panel = screen.getByRole("heading", { name: "Git" }).closest("section")!;
    const warning = within(panel).queryByText(/PwrAgent found no git-lfs on your own PATH/);
    if (installedLfs) {
      expect(warning).toBeNull();
      return;
    }
    // An advisory about the operator's own terminal, not a failure of ours.
    expect(warning).toHaveClass("settings-warning");
    expect(warning).not.toHaveClass("settings-error");
    expect(within(warning!).getByText("git push")).toBeInTheDocument();
    expect(within(panel).getByText("Available")).toBeInTheDocument();
  });

  it("shows bundled Git and LFS versions in the status and the row", async () => {
    const snapshot = createSnapshot();
    snapshot.applications.git = {
      path: { value: "", source: "default" },
      discovery: {
        selectedCommand: "/app/resources/git/bin/git",
        selectedSource: "bundled",
        candidates: [
          {
            command: "/app/resources/git/bin/git",
            executable: true,
            selected: true,
            source: "bundled",
            version: "2.53.0",
            lfsVersion: "3.7.1",
          },
        ],
      },
    };
    const settings = createSettingsState(snapshot);
    const refreshGitDiscovery = vi.fn(async () => ({ snapshot }));

    render(
      <SettingsScreen
        desktopApi={{ refreshGitDiscovery }}
        initialSection="git"
        settings={settings}
        onClose={() => undefined}
      />,
    );

    const panel = screen.getByRole("heading", { name: "Git" }).closest("section")!;
    expect(within(panel).getByText("Available")).toBeInTheDocument();
    expect(within(panel).getByText("bundled")).toBeInTheDocument();
    // The LFS line is a fact beside Path and Version, not a bare span in the
    // body font.
    const lfsLine = within(panel).getByText("Git LFS:");
    expect(lfsLine.parentElement).toHaveClass("settings-field__facts");
    expect(within(lfsLine).getByText("3.7.1")).toBeInTheDocument();
    expect(within(panel).getByText("2.53.0 · LFS 3.7.1")).toBeInTheDocument();
    expect(within(panel).getByText("In use")).toBeInTheDocument();
    // The bundled row is the default, so there is no second control that
    // also means "use the bundle".
    expect(within(panel).queryByText("Discovery mode")).not.toBeInTheDocument();
    expect(within(panel).getByRole("button", { name: "Choose…" })).toBeInTheDocument();

    fireEvent.click(within(panel).getByRole("button", { name: "Re-check" }));
    await waitFor(() => expect(refreshGitDiscovery).toHaveBeenCalled());
    expect(settings.writeConfig).not.toHaveBeenCalled();
  });

  it("labels a bundle without Git LFS instead of reporting a launch failure", () => {
    const snapshot = createSnapshot();
    snapshot.applications.git.discovery = {
      selectedCommand: "/app/git/bin/git",
      selectedSource: "bundled",
      candidates: [
        {
          command: "/app/git/bin/git",
          executable: false,
          selected: true,
          source: "bundled",
          version: "2.53.0",
          failureReason: GIT_LFS_UNAVAILABLE_REASON,
        },
      ],
    };

    render(
      <SettingsScreen
        initialSection="git"
        settings={createSettingsState(snapshot)}
        onClose={() => undefined}
      />,
    );

    const panel = screen.getByRole("heading", { name: "Git" }).closest("section")!;
    expect(within(panel).getByText("Not available")).toBeInTheDocument();
    expect(within(panel).getByText(GIT_LFS_UNAVAILABLE_REASON)).toHaveClass(
      "settings-gh-status__reason",
    );
    const chip = within(panel).getByText("LFS missing");
    expect(chip).toHaveAttribute("title", "Install Git LFS for this git to select it.");
    expect(within(panel).queryByText("Launch failed")).not.toBeInTheDocument();
    const nav = screen.getByRole("navigation", { name: "Settings sections" });
    expect(within(nav).getByText("unavailable")).toBeInTheDocument();
    expect(within(panel).getByRole("button", { name: "Choose…" })).toBeInTheDocument();
  });

  it("keeps an installed git without Git LFS visible beside a working bundle", () => {
    const snapshot = createSnapshot();
    snapshot.applications.git.discovery = {
      selectedCommand: "/app/git/bin/git",
      selectedSource: "bundled",
      candidates: [
        {
          command: "/app/git/bin/git",
          executable: true,
          selected: true,
          source: "bundled",
          version: "2.53.0",
          lfsVersion: "3.7.1",
        },
        {
          command: "/opt/homebrew/bin/git",
          executable: false,
          selected: false,
          source: "homebrew",
          version: "2.50.1",
          failureReason: GIT_LFS_UNAVAILABLE_REASON,
        },
        {
          command: "/usr/local/bin/git",
          executable: false,
          selected: false,
          source: "homebrew",
          failureReason: "not_found",
        },
      ],
    };

    render(
      <SettingsScreen
        initialSection="git"
        settings={createSettingsState(snapshot)}
        onClose={() => undefined}
      />,
    );

    const panel = screen.getByRole("heading", { name: "Git" }).closest("section")!;
    // Without this row, the operator's own git would simply be absent.
    const row = within(panel).getByText("/opt/homebrew/bin/git").closest(".settings-pathrow")!;
    expect(within(row as HTMLElement).getByText("LFS missing")).toBeInTheDocument();
    expect(within(row as HTMLElement).getByText("2.50.1")).toBeInTheDocument();
    expect(within(row as HTMLElement).queryByRole("button")).toBeNull();
    // A location that does not exist is still hidden.
    expect(within(panel).queryByText("/usr/local/bin/git")).not.toBeInTheDocument();
    expect(within(panel).getByText(/An installed git needs Git LFS/)).toBeInTheDocument();
  });

  it("prints a broken selection's reason as words, not a status token", () => {
    const snapshot = createSnapshot();
    snapshot.applications.git = {
      path: { value: "/Users/example/old/git", source: "config" },
      discovery: {
        selectedCommand: "/Users/example/old/git",
        selectedSource: "config",
        candidates: [
          {
            command: "/Users/example/old/git",
            executable: false,
            selected: true,
            source: "config",
            failureReason: "not_found",
          },
          {
            command: "/app/git/bin/git",
            executable: true,
            selected: false,
            source: "bundled",
            version: "2.53.0",
            lfsVersion: "3.7.1",
          },
        ],
      },
    };

    render(
      <SettingsScreen
        initialSection="git"
        settings={createSettingsState(snapshot)}
        onClose={() => undefined}
      />,
    );

    const panel = screen.getByRole("heading", { name: "Git" }).closest("section")!;
    expect(within(panel).queryByText("not_found")).not.toBeInTheDocument();
    const statusLine = Array.from(
      panel.querySelectorAll(".settings-gh-status__reason"),
    ).map((element) => element.textContent);
    expect(statusLine).toEqual(["Missing"]);
  });

  it("shows Xcode license remediation when the selected git is blocked", async () => {
    const snapshot = createSnapshot();
    snapshot.applications.git = {
      path: { value: "/usr/bin/git", source: "config" },
      discovery: {
        selectedCommand: "/usr/bin/git",
        selectedSource: "xcode",
        candidates: [
          {
            command: "/app/git/bin/git",
            executable: true,
            selected: false,
            source: "bundled",
            version: "2.53.0",
            lfsVersion: "3.7.1",
          },
          {
            command: "/usr/bin/git",
            executable: false,
            selected: true,
            source: "xcode",
            failureReason:
              "You have not agreed to the Xcode license agreements. Please run 'sudo xcodebuild -license'",
          },
        ],
      },
    };
    const settings = createSettingsState(snapshot);
    const copyTextMock = vi.fn(async () => undefined);

    render(
      <SettingsScreen
        desktopApi={{ copyText: copyTextMock }}
        initialSection="git"
        settings={settings}
        onClose={() => undefined}
      />,
    );

    const gitPanel = screen.getByRole("heading", { name: "Git" }).closest("section")!;
    expect(within(gitPanel).getByText("Xcode license required")).toBeInTheDocument();
    expect(within(gitPanel).getByText(/Apple's Git at/)).toBeInTheDocument();
    expect(
      within(gitPanel).getByText("sudo xcodebuild -license"),
    ).toBeInTheDocument();
    // The card and the nav read the same state.
    const nav = screen.getByRole("navigation", { name: "Settings sections" });
    expect(within(nav).getByText("license")).toBeInTheDocument();

    fireEvent.click(within(gitPanel).getByRole("button", { name: "Copy command" }));
    await waitFor(() => {
      expect(copyTextMock).toHaveBeenCalledWith("sudo xcodebuild -license");
    });
  });

  it("does not raise an unselected Apple git's Xcode license over a working bundle", () => {
    const snapshot = createSnapshot();
    snapshot.applications.git = {
      path: { value: "", source: "default" },
      discovery: {
        selectedCommand: "/app/git/bin/git",
        selectedSource: "bundled",
        candidates: [
          {
            command: "/app/git/bin/git",
            executable: true,
            selected: true,
            source: "bundled",
            version: "2.53.0",
            lfsVersion: "3.7.1",
          },
          {
            command: "/usr/bin/git",
            executable: false,
            selected: false,
            source: "xcode",
            failureReason:
              "You have not agreed to the Xcode license agreements. Please run 'sudo xcodebuild -license'",
          },
        ],
      },
    };

    render(
      <SettingsScreen
        initialSection="git"
        settings={createSettingsState(snapshot)}
        onClose={() => undefined}
      />,
    );

    const gitPanel = screen.getByRole("heading", { name: "Git" }).closest("section")!;
    // PwrAgent runs the bundle, so the license is not its problem: an amber
    // pill here once sat over a green nav dot.
    expect(within(gitPanel).getByText("Available")).toHaveClass("settings-pill--ok");
    expect(within(gitPanel).queryByText(/Apple's Git at/)).not.toBeInTheDocument();
    expect(
      within(gitPanel).queryByRole("button", { name: "Copy command" }),
    ).not.toBeInTheDocument();
    // The row still says why it cannot be chosen, and how to fix it.
    expect(within(gitPanel).getByText("Xcode license")).toHaveAttribute(
      "title",
      "Run sudo xcodebuild -license in Terminal to accept the Xcode license.",
    );
    const nav = screen.getByRole("navigation", { name: "Settings sections" });
    expect(within(nav).queryByText("license")).not.toBeInTheDocument();
  });

  it("selects a git candidate and shows what signed each one", async () => {
    const snapshot = createSnapshot();
    snapshot.applications.git = {
      path: { value: "", source: "default" },
      discovery: {
        selectedCommand: "/opt/homebrew/bin/git",
        selectedSource: "homebrew",
        candidates: [
          {
            command: "/opt/homebrew/bin/git",
            executable: true,
            selected: true,
            source: "homebrew",
            version: "2.54.0",
          },
          {
            command: "/usr/bin/git",
            executable: true,
            selected: false,
            source: "xcode",
            version: "2.50.1",
          },
        ],
      },
    };
    const settings = createSettingsState(snapshot);
    const inspectCodeSignatures = vi.fn(async () => ({
      signatures: [
        { path: "/opt/homebrew/bin/git", trust: "adhoc" as const },
        {
          path: "/usr/bin/git",
          trust: "platform" as const,
          signer: "macOS Software Signing",
        },
      ],
    }));
    const refreshGitDiscovery = vi.fn(async () => ({ snapshot }));

    render(
      <SettingsScreen
        desktopApi={{ inspectCodeSignatures, refreshGitDiscovery }}
        initialSection="git"
        settings={settings}
        onClose={() => undefined}
      />,
    );

    const gitPanel = screen
      .getByRole("heading", { name: "Git" })
      .closest("section")!;

    // The provenance is the title, because every row here is `git` and the
    // choice being made is Homebrew's or Apple's.
    expect(within(gitPanel).getByText("Homebrew")).toBeInTheDocument();
    expect(within(gitPanel).getByText("Apple")).toBeInTheDocument();
    expect(within(gitPanel).getByText("2.50.1")).toBeInTheDocument();

    // Signatures arrive after the rows paint.
    expect(await within(gitPanel).findByText("Ad-hoc")).toBeInTheDocument();
    expect(within(gitPanel).getByText("System")).toBeInTheDocument();

    // The whole row is the control: before this, git rows had no action at
    // all and clicking one did nothing.
    fireEvent.click(
      within(gitPanel).getByRole("button", {
        name: "Use Apple git at /usr/bin/git",
      }),
    );
    await waitFor(() => {
      expect(settings.writeConfig).toHaveBeenCalledWith({
        applications: {
          git: {
            path: "/usr/bin/git",
          },
        },
      });
    });
    // Selecting has to re-probe: a plain projection re-read would serve the
    // memoized startup snapshot back and the pane would look unchanged.
    expect(refreshGitDiscovery).toHaveBeenCalled();
  });

  it("does not offer a git selection while PWRAGENT_GIT_PATH is set", () => {
    const snapshot = createSnapshot();
    snapshot.applications.git = {
      path: { value: "/opt/env/git", source: "env" },
      discovery: {
        selectedCommand: "/opt/env/git",
        selectedSource: "env",
        candidates: [
          {
            command: "/opt/env/git",
            executable: true,
            selected: true,
            source: "env",
            version: "2.54.0",
          },
          {
            command: "/usr/bin/git",
            executable: true,
            selected: false,
            source: "xcode",
            version: "2.50.1",
          },
        ],
      },
    };
    const settings = createSettingsState(snapshot);

    render(
      <SettingsScreen
        initialSection="git"
        settings={settings}
        onClose={() => undefined}
      />,
    );

    const gitPanel = screen
      .getByRole("heading", { name: "Git" })
      .closest("section")!;
    expect(
      within(gitPanel).getByRole("button", {
        name: "Use Apple git at /usr/bin/git",
      }),
    ).toBeDisabled();
    expect(within(gitPanel).getByText(/PWRAGENT_GIT_PATH is set/)).toBeInTheDocument();
  });

  it("clears the custom path when the bundled Git row is selected", async () => {
    const snapshot = createSnapshot();
    snapshot.applications.git = {
      path: { value: "/custom/git", source: "config" },
      discovery: {
        selectedCommand: "/custom/git",
        selectedSource: "config",
        candidates: [
          {
            command: "/custom/git",
            executable: true,
            selected: true,
            source: "config",
            version: "2.54.0",
            lfsVersion: "3.7.1",
          },
          {
            command: "/bundle/git",
            executable: true,
            selected: false,
            source: "bundled",
            version: "2.53.0",
            lfsVersion: "3.7.1",
          },
        ],
      },
    };
    const settings = createSettingsState(snapshot);

    render(
      <SettingsScreen
        initialSection="git"
        settings={settings}
        onClose={() => undefined}
      />,
    );

    const gitPanel = screen.getByRole("heading", { name: "Git" }).closest("section")!;
    // The bundled row is the only reset; a separate "Use bundled" field
    // would be a second control for the same write.
    expect(within(gitPanel).queryByText("Discovery mode")).not.toBeInTheDocument();
    fireEvent.click(
      within(gitPanel).getByRole("button", { name: "Use Bundled git at /bundle/git" }),
    );
    await waitFor(() => {
      expect(settings.writeConfig).toHaveBeenCalledWith({
        applications: { git: { path: "" } },
      });
    });
  });

  it("offers auto discovery, not a bundle, to reset a gh path override", async () => {
    const snapshot = createSnapshot();
    snapshot.applications.gh.path = {
      value: "/opt/homebrew/bin/gh",
      source: "config",
    };
    const settings = createSettingsState(snapshot);

    render(
      <SettingsScreen
        initialSection="git"
        settings={settings}
        onClose={() => undefined}
      />,
    );

    const ghPanel = screen.getByRole("heading", { name: "GitHub CLI (gh)" })
      .closest("section")!;
    expect(within(ghPanel).getByText("Auto discovery")).toBeInTheDocument();
    expect(within(ghPanel).queryByText(/Bundled/)).not.toBeInTheDocument();
    fireEvent.click(within(ghPanel).getByRole("button", { name: "Auto" }));
    await waitFor(() => {
      expect(settings.writeConfig).toHaveBeenCalledWith({
        applications: { gh: { path: "" } },
      });
    });
  });

  it("renders the Mattermost section and saves edits via writeConfig", async () => {
    const settings = createSettingsState();
    render(<SettingsScreen settings={settings} onClose={() => undefined} />);

    const sections = screen.getByRole("navigation", { name: "Settings sections" });
    fireEvent.click(within(sections).getByRole("button", { name: "Messaging" }));
    fireEvent.click(
      screen.getByRole("button", { name: "Open Mattermost settings" }),
    );

    expect(
      screen.getByRole("heading", { level: 2, name: "Mattermost" }),
    ).toBeInTheDocument();
    expect(screen.getByText("Server URL")).toBeInTheDocument();
    expect(screen.getAllByText("Callback Base URL").length).toBeGreaterThan(0);
    expect(screen.getAllByText("Register slash commands").length).toBeGreaterThan(0);
    // The slash command prefix field should be disabled while
    // registerSlashCommands is off.
    const prefixInput = screen.getAllByLabelText("Slash command prefix")[0]!;
    expect(prefixInput).toBeDisabled();

    fireEvent.change(screen.getByLabelText("Server URL"), {
      target: { value: "https://chat.example.com" },
    });
    fireEvent.blur(screen.getByLabelText("Server URL"));
    await waitFor(() => {
      expect(settings.writeConfig).toHaveBeenCalledWith({
        messaging: {
          mattermost: {
            serverUrl: "https://chat.example.com",
          },
        },
      });
    });

    fireEvent.click(
      screen.getAllByRole("switch", { name: "Register slash commands" })[0]!,
    );
    await waitFor(() => {
      expect(settings.writeConfig).toHaveBeenCalledWith({
        messaging: {
          mattermost: {
            registerSlashCommands: true,
          },
        },
      });
    });
  });

  it("shows direct default Agents on approved messaging surfaces", async () => {
    const baseSnapshot = createSnapshot();
    const routes: ListMessagingRoutesResponse = {
      eligibleAgents: [
        {
          backend: "codex",
          threadId: "agent-1",
          label: "Jeeves",
          backendLabel: "OpenAI",
          backendAvailable: true,
          available: true,
        },
      ],
      defaultAgents: [
        {
          assignmentId: "assignment-1",
          scope: {
            kind: "parent",
            platform: "telegram",
            conversationId: "-100123",
          },
          target: {
            backend: "codex",
            threadId: "agent-1",
            label: "Jeeves",
            backendLabel: "OpenAI",
            backendAvailable: true,
            available: true,
          },
          createdAt: 1,
          updatedAt: 2,
        },
      ],
      bindings: [],
      observedSurfaces: [],
    };
    const snapshot = createSnapshot({
      messaging: {
        ...baseSnapshot.messaging,
        telegram: {
          ...baseSnapshot.messaging.telegram,
          authorizedUserIds: {
            value: [{ id: "12345", displayName: "Harold" }],
            source: "config",
          },
          authorizedSupergroups: {
            value: [{ id: "-100123", displayName: "PwrAgent Dev" }],
            source: "config",
          },
        },
      },
    });

    render(
      <SettingsScreen
        desktopApi={{
          listMessagingRoutes: vi.fn(async () => routes),
          onMessagingBindingsChanged: () => () => undefined,
        }}
        initialSection="messaging"
        initialSubsection="telegram"
        settings={createSettingsState(snapshot)}
        onClose={() => undefined}
      />,
    );

    expect(await screen.findByText("Topic default Agent")).toBeInTheDocument();
    // Routes (with their own default-agent list) live on the messaging
    // hub now, so the focused Telegram screen shows one "Jeeves": the
    // approved surface's picker.
    expect(screen.getAllByText("Jeeves")).toHaveLength(1);
    expect(
      screen.getAllByText("OpenAI").every(
        (element) => element.classList.contains("chip--backend"),
      ),
    ).toBe(true);
    expect(
      screen.getByRole("button", {
        name: "Change default Agent for PwrAgent Dev",
      }),
    ).toBeInTheDocument();
    expect(screen.queryByText("Direct message default Agent"))
      .not.toBeInTheDocument();
  });

  it("opens the default Agent editor from an approved surface on a focused platform page", async () => {
    fireEvent.click(await renderPlatformPageWithApprovedSurface("slack"));

    // The editor lives in the hub's Routes section, prefilled with the
    // surface whose row was clicked.
    expect(await screen.findByText("Add default Agent")).toBeInTheDocument();
    expect(screen.getByLabelText("Default scope")).toHaveValue("conversation");
    expect(screen.getByLabelText("Messaging platform")).toHaveValue("slack");
    expect(
      screen.getByRole("button", { name: /^Surface: / }),
    ).toHaveAccessibleName("Surface: team-alerts");
    expect(
      within(
        screen.getByRole("navigation", { name: "Settings sections" }),
      ).getByRole("button", { name: "Routes" }),
    ).toHaveAttribute("aria-current", "page");
  });

  it("opens the default Agent editor once per approved-surface request", async () => {
    fireEvent.click(await renderPlatformPageWithApprovedSurface("slack"));
    expect(await screen.findByText("Add default Agent")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByText("Add default Agent")).not.toBeInTheDocument();

    // The Routes section unmounts on a platform page and mounts again on
    // the way back, which must not replay the request it already opened.
    const nav = screen.getByRole("navigation", { name: "Settings sections" });
    fireEvent.click(within(nav).getByRole("button", { name: "Slack" }));
    fireEvent.click(within(nav).getByRole("button", { name: "Routes" }));
    expect(messagingRoutesHeader()).not.toBeNull();
    expect(screen.queryByText("Add default Agent")).not.toBeInTheDocument();
  });

  it("expands a collapsed Routes section for each approved-surface request", async () => {
    // Feishu, because its page is the one whose sub names none of its
    // sections ("feishu" against "Feishu / Lark"), so visiting it cannot
    // replace the first request's "routes" as the last one honored.
    fireEvent.click(await renderPlatformPageWithApprovedSurface("feishu"));
    expect(await screen.findByText("Add default Agent")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    fireEvent.click(messagingRoutesHeader() as HTMLElement);
    expect(messagingRoutesHeader()).toHaveAttribute("aria-expanded", "false");

    // A collapsed section keeps its body mounted but inert, so an editor
    // opened in it would be there and unreachable.
    fireEvent.click(
      within(
        screen.getByRole("navigation", { name: "Settings sections" }),
      ).getByRole("button", { name: "Feishu / Lark" }),
    );
    fireEvent.click(
      screen.getByRole("button", {
        name: "Assign default Agent for team-alerts",
      }),
    );
    expect(messagingRoutesHeader()).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("Add default Agent")).toBeInTheDocument();
    expect(document.activeElement).toBe(messagingRoutesHeader());
  });

  it("validates messaging authorized IDs inline and refuses invalid saves", async () => {
    const settings = createSettingsState();
    render(
      <SettingsScreen
        settings={settings}
        initialSection="messaging"
        onClose={() => undefined}
      />,
    );

    expect(screen.getByText(/Authorization defaults closed/)).toBeInTheDocument();
    fireEvent.click(
      screen.getByRole("button", { name: "Open Telegram settings" }),
    );
    expect(screen.getByText(/Rejected Telegram DMs show the peer ID/)).toBeInTheDocument();

    fireEvent.click(screen.getAllByRole("button", { name: "Add" })[0]!);
    const telegramUserIds = screen.getByLabelText("Authorized User IDs ID 1");
    fireEvent.change(telegramUserIds, { target: { value: "@fixtureuser" } });
    fireEvent.blur(telegramUserIds);

    expect(
      await screen.findByText(/That looks like a Telegram username/),
    ).toBeInTheDocument();
    expect(telegramUserIds).toHaveAttribute("aria-invalid", "true");
    expect(settings.writeConfig).not.toHaveBeenCalledWith({
      messaging: {
        telegram: {
          authorizedUserIds: [{ id: "@fixtureuser", displayName: "" }],
        },
      },
    });

    fireEvent.change(telegramUserIds, { target: { value: "8460800771" } });
    fireEvent.change(
      screen.getByLabelText("Authorized User IDs display name 1"),
      { target: { value: "Harold (@fixtureuser)" } },
    );
    fireEvent.blur(telegramUserIds);

    await waitFor(() => {
      expect(settings.writeConfig).toHaveBeenCalledWith({
        messaging: {
          telegram: {
            authorizedUserIds: [
              { id: "8460800771", displayName: "Harold (@fixtureuser)" },
            ],
          },
        },
      });
    });
  });

  it("labels LINE webhook settings as public URL and local listener", () => {
    render(
      <SettingsScreen
        settings={createSettingsState()}
        initialSection="messaging"
        initialSubsection="line"
        onClose={() => undefined}
      />,
    );

    expect(screen.getByLabelText("Webhook URL")).toHaveAttribute(
      "placeholder",
      "https://line-webhook.example.com/",
    );
    expect(screen.getByPlaceholderText("http://127.0.0.1:47822")).toHaveAccessibleName(
      "Local Webhook Listener",
    );
    expect(screen.getByPlaceholderText("http://127.0.0.1:47822")).toHaveAttribute(
      "placeholder",
      "http://127.0.0.1:47822",
    );
    expect(screen.getByText(/forwards LINE webhooks/)).toBeInTheDocument();
    expect(screen.queryByText("https://line-callback.example.com/")).not.toBeInTheDocument();
  });

  it("treats Feishu tenant and webhook URLs as optional overrides", () => {
    render(
      <SettingsScreen
        settings={createSettingsState()}
        initialSection="messaging"
        initialSubsection="feishu"
        onClose={() => undefined}
      />,
    );

    expect(screen.getAllByText(/Required before going online/)).toHaveLength(2);
    expect(screen.getByText(/go online in Lark Developer/)).toBeInTheDocument();
    expect(screen.getByText(/Before selecting Webhook, set a Verification Token or Encryption Key/)).toBeInTheDocument();
    expect(screen.getByText(/Feishu is China only/)).toBeInTheDocument();
    expect(screen.getByLabelText("Tenant URL")).toHaveValue("");
    expect(screen.getByText(/Leave blank to use/)).toBeInTheDocument();
    // Events mode hides the Feishu local webhook listener (LINE's
    // listener now lives on LINE's own screen).
    expect(
      screen.queryByLabelText("Local Webhook Listener"),
    ).not.toBeInTheDocument();
  });

  it("shows the Feishu local webhook listener only for webhook mode", () => {
    const snapshot = createSnapshot();
    snapshot.messaging.feishu.inboundMode = { value: "webhook", source: "config" };

    render(
      <SettingsScreen
        settings={createSettingsState(snapshot)}
        initialSection="messaging"
        initialSubsection="feishu"
        onClose={() => undefined}
      />,
    );

    const feishuLocalWebhook = screen.getByLabelText("Local Webhook Listener");
    expect(feishuLocalWebhook).toHaveValue("");
    expect(screen.getByText(/Default:/)).toHaveTextContent("http://127.0.0.1:47823");
    expect(screen.getByText(/Only used when Webhook is selected/)).toBeInTheDocument();
  });

  it("looks up blank messaging display names from the settings screen", async () => {
    const settings = createSettingsState();
    const resolveMessagingContact = vi.fn(async () => ({
      status: "ok" as const,
      id: "8460800771",
      displayName: "Harold (@fixtureuser)",
      handle: "@fixtureuser",
    }));
    const desktopApi = {
      resolveMessagingContact,
    } as unknown as Parameters<typeof SettingsScreen>[0]["desktopApi"];

    render(
      <SettingsScreen
        desktopApi={desktopApi}
        settings={settings}
        initialSection="messaging"
        initialSubsection="telegram"
        onClose={() => undefined}
      />,
    );

    fireEvent.click(screen.getAllByRole("button", { name: "Add" })[0]!);
    const telegramUserIds = screen.getByLabelText("Authorized User IDs ID 1");
    fireEvent.change(telegramUserIds, { target: { value: "8460800771" } });
    fireEvent.blur(telegramUserIds);

    await waitFor(() => {
      expect(resolveMessagingContact).toHaveBeenCalledWith({
        platform: "telegram",
        kind: "user",
        id: "8460800771",
      });
    });
    await waitFor(() => {
      expect(settings.writeConfig).toHaveBeenCalledWith({
        messaging: {
          telegram: {
            authorizedUserIds: [
              { id: "8460800771", displayName: "Harold (@fixtureuser)" },
            ],
          },
        },
      });
    });
    expect(
      screen.getByLabelText("Authorized User IDs display name 1"),
    ).toHaveValue("Harold (@fixtureuser)");
  });

  it("copies generated pairing messages through the clipboard fallback", async () => {
    const snapshot = createSnapshot();
    const settings = createSettingsState({
      ...snapshot,
      messaging: {
        ...snapshot.messaging,
        telegram: {
          ...snapshot.messaging.telegram,
          enabled: { value: true, source: "config" as const },
        },
      },
    });
    const pairingMessage = "pair 123456789ABCDEFGHJKLMNPQRSTUVWXY";
    const bridgeCopy = vi.fn(async () => {
      throw new Error("bridge clipboard unavailable");
    });
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText,
      },
    });
    const desktopApi = {
      copyText: bridgeCopy,
      generateMessagingPairingToken: vi.fn(async () => ({
        entry: {
          id: "pairing-1",
          platform: "telegram" as const,
          instanceId: "default",
          scope: "user_dm" as const,
          status: "pending" as const,
          generatedAt: 1,
          expiresAt: 2,
        },
        expiresAt: 2,
        message: pairingMessage,
        token: "123456789ABCDEFGHJKLMNPQRSTUVWXY",
      })),
      listMessagingPairingRequests: vi.fn(async () => ({ entries: [] })),
      onMessagingPairingChanged: vi.fn(() => () => undefined),
    } as unknown as Parameters<typeof SettingsScreen>[0]["desktopApi"];

    render(
      <SettingsScreen
        desktopApi={desktopApi}
        settings={settings}
        initialSection="messaging"
        initialSubsection="telegram"
        onClose={() => undefined}
      />,
    );

    fireEvent.click(screen.getAllByRole("button", { name: "Generate" })[0]!);
    expect(await screen.findByText(pairingMessage)).toBeInTheDocument();

    // Generating auto-copies the code (bridge fails, browser clipboard wins)
    // and the button flips to "Copied".
    await waitFor(() => {
      expect(bridgeCopy).toHaveBeenCalledWith(pairingMessage);
    });
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith(pairingMessage);
    });
    expect(
      await screen.findByRole("button", { name: "Copied" }),
    ).toBeInTheDocument();
  });

  function pairingFixture(id: string, ttlMs = 60_000) {
    const expiresAt = Date.now() + ttlMs;
    const token = "123456789ABCDEFGHJKLMNPQRSTUVWXY";
    const entry: MessagingPairingEntry = {
      id, platform: "telegram", instanceId: "account:123456", scope: "user_dm",
      status: "pending", generatedAt: Date.now(), expiresAt,
    };
    return { entry, expiresAt, token, message: `pair ${id}`, dmLink: {
      url: `https://t.me/example_fixture_bot?start=pair_${token}`,
      qrImage: "data:image/svg+xml,%3Csvg/%3E",
    } };
  }

  it("regenerates a Telegram pairing in guided setup after approval rejects the old bot", async () => {
    const first = pairingFixture("old-bot-pairing");
    const replacement = pairingFixture("new-bot-pairing");
    const listeners = new Set<(event: { at: number; entry: MessagingPairingEntry }) => void>();
    const generate = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(replacement);
    const desktopApi: DesktopApi = {
      generateMessagingPairingToken: generate,
      approveMessagingPairing: vi.fn().mockRejectedValue(new Error("This pairing request belongs to a different bot.")),
      onMessagingPairingChanged: (listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    };
    render(<ProviderSetupStep provider="telegram" settings={createSettingsState(createSnapshot())} desktopApi={desktopApi} />);
    fireEvent.click(screen.getByRole("button", { name: "Generate pairing code" }));
    expect(await screen.findByText(first.message)).toBeInTheDocument();
    act(() => {
      for (const listener of listeners) listener({ at: Date.now(), entry: {
        ...first.entry, status: "observed", observedActor: { id: "5551234", displayName: "Fixture Contact" },
      } });
    });
    fireEvent.click(await screen.findByRole("button", { name: "Approve" }));
    expect(await screen.findByText("This pairing request belongs to a different bot.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Generate new code" }));
    expect(await screen.findByText(replacement.message)).toBeInTheDocument();
    expect(generate).toHaveBeenLastCalledWith({ platform: "telegram", scope: "user_dm" });
  });

  it("keeps a replacement Telegram pairing if the previous expiry callback already queued", async () => {
    const snapshot = createSnapshot();
    snapshot.messaging.telegram.enabled = { value: true, source: "config" };
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.UTC(2026, 10, 23));
    const timers = vi.spyOn(globalThis, "setTimeout");
    try {
      const firstTtlMs = 61_234;
      const first = pairingFixture("first-code", firstTtlMs);
      const replacement = pairingFixture("replacement-code", 120_000);
      const desktopApi: DesktopApi = {
        generateMessagingPairingToken: vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(replacement),
        listMessagingPairingRequests: vi.fn(async () => ({ entries: [] })),
      };
      render(<SettingsScreen desktopApi={desktopApi} settings={createSettingsState(snapshot)}
        initialSection="messaging" initialSubsection="telegram" onClose={() => undefined} />);
      const generate = screen.getAllByRole("button", { name: "Generate" })[0]!;
      // Flush the passive effect that installs the expiry timer as well as
      // the render that displays the generated pairing message.
      await act(async () => { fireEvent.click(generate); });
      expect(screen.getByText(first.message)).toBeInTheDocument();
      const expiry = timers.mock.calls.findLast(([, delay]) => delay === firstTtlMs)?.[0];
      expect(expiry).toBeDefined();
      await act(async () => { fireEvent.click(generate); });
      expect(screen.getByText(replacement.message)).toBeInTheDocument();
      // Model the old timer already dequeued before React cancels it.
      clock.mockReturnValue(first.expiresAt);
      act(() => expiry!());
      expect(screen.getByText(replacement.message)).toBeInTheDocument();
    } finally {
      timers.mockRestore();
      clock.mockRestore();
    }
  });

  it("shows and revokes only the current bot's grants when an earlier lookup finishes late", async () => {
    const original = { accountId: "123456", users: [{ id: "42", displayName: "Original bot contact" }], supergroups: [] };
    const replacement = { accountId: "654321", users: [{ id: "42", displayName: "Replacement bot contact" }], supergroups: [] };
    let finishOriginal!: (grants: typeof original) => void;
    const originalLookup = new Promise<typeof original>((resolve) => { finishOriginal = resolve; });
    const readTelegramPairingGrants = vi.fn().mockReturnValueOnce(originalLookup).mockResolvedValue(replacement);
    const revokeTelegramPairingGrant = vi.fn(async () => undefined);
    const desktopApi: DesktopApi = { readTelegramPairingGrants, revokeTelegramPairingGrant };
    const pane = (snapshot: DesktopSettingsSnapshot) => (
      <SettingsScreen desktopApi={desktopApi} settings={createSettingsState(snapshot)}
        initialSection="messaging" initialSubsection="telegram" onClose={() => undefined} />
    );
    const { rerender } = render(pane(createSnapshot()));
    expect(readTelegramPairingGrants).toHaveBeenCalledTimes(1);
    rerender(pane(createSnapshot()));

    const revoke = await screen.findByRole("button", { name: "Revoke pairing for Replacement bot contact" });
    await act(async () => { finishOriginal(original); });
    expect(screen.queryByRole("button", { name: "Revoke pairing for Original bot contact" })).not.toBeInTheDocument();
    fireEvent.click(revoke);
    await waitFor(() => expect(revokeTelegramPairingGrant).toHaveBeenCalledWith({
      accountId: replacement.accountId, kind: "users", contactId: replacement.users[0]!.id,
    }));
    await waitFor(() => expect(revoke).not.toBeInTheDocument());
  });

  it("offers Telegram desktop and phone pairing and clears both when the token is observed", async () => {
    const snapshot = createSnapshot();
    const settings = createSettingsState({
      ...snapshot,
      messaging: {
        ...snapshot.messaging,
        telegram: {
          ...snapshot.messaging.telegram,
          enabled: { value: true, source: "config" as const },
        },
      },
    });
    const pairingMessage = "pair 123456789ABCDEFGHJKLMNPQRSTUVWXY";
    const url = "https://t.me/example_fixture_bot?start=pair_123456789ABCDEFGHJKLMNPQRSTUVWXY";
    const expiresAt = Date.now() + 60_000;
    const entry: MessagingPairingEntry = {
      id: "pairing-1",
      platform: "telegram",
      instanceId: "default",
      scope: "user_dm",
      status: "pending",
      generatedAt: 1,
      expiresAt,
    };
    const pairingChangedCallbacks: Array<
      (event: { at: number; entry: MessagingPairingEntry }) => void
    > = [];
    const desktopApi = {
      generateMessagingPairingToken: vi.fn(async () => ({
        entry,
        expiresAt,
        message: pairingMessage,
        token: "123456789ABCDEFGHJKLMNPQRSTUVWXY",
        dmLink: { url, qrImage: "data:image/svg+xml,%3Csvg/%3E" },
      })),
      listMessagingPairingRequests: vi.fn(async () => ({ entries: [] })),
      onMessagingPairingChanged: vi.fn((callback) => {
        pairingChangedCallbacks.push(callback);
        return () => undefined;
      }),
    } as unknown as Parameters<typeof SettingsScreen>[0]["desktopApi"];

    render(
      <SettingsScreen
        desktopApi={desktopApi}
        settings={settings}
        initialSection="messaging"
        initialSubsection="telegram"
        onClose={() => undefined}
      />,
    );

    const initialPairingChangedCallbacks = [...pairingChangedCallbacks];
    fireEvent.click(screen.getAllByRole("button", { name: "Generate" })[0]!);
    expect(await screen.findByText(pairingMessage)).toBeInTheDocument();
    const desktopLink = screen.getByRole("link", { name: "Open in Telegram" });
    expect(desktopLink).toHaveAttribute("href", url);
    expect(desktopLink).toHaveAttribute("target", "_blank");
    const qr = screen.getByRole("img", { name: "QR code for Telegram pairing" });
    expect(pairingChangedCallbacks).toHaveLength(initialPairingChangedCallbacks.length);

    act(() => {
      for (const callback of initialPairingChangedCallbacks) {
        callback({
          at: 3,
          entry: {
            ...entry,
            status: "observed",
            observedAt: 3,
            observedActor: { id: "8460800771", displayName: "Harold Hunt" },
            observedChat: { id: "8460800771", kind: "dm", title: "Harold Hunt" },
          },
        });
      }
    });
    expect(desktopLink).not.toBeInTheDocument();
    expect(qr).not.toBeInTheDocument();

    // Bumped from the default 1000ms because CI runners under load take
    // ~1600ms+ for the pairingChanged → React state update → DOM removal
    // chain. Locally this completes in <100ms; the 5000ms ceiling
    // matches @testing-library's `waitForElementToBeRemoved` default,
    // but keeps `waitFor` so the assertion still succeeds when the
    // element is removed synchronously inside the act() above (which
    // `waitForElementToBeRemoved` would treat as an error).
    await waitFor(
      () => {
        expect(screen.queryByText(pairingMessage)).not.toBeInTheDocument();
      },
      { timeout: 5000 },
    );
  });

  it("refreshes authorized contacts after metadata-only pairing approval", async () => {
    const snapshot = createSnapshot();
    const initialSnapshot: DesktopSettingsSnapshot = {
      ...snapshot,
      messaging: {
        ...snapshot.messaging,
        telegram: {
          ...snapshot.messaging.telegram,
          enabled: { value: true, source: "config" },
          authorizedUserIds: {
            value: [{ id: "8460800771", displayName: "" }],
            source: "config" as const,
          },
        },
      },
    };
    const approvedSnapshot: DesktopSettingsSnapshot = {
      ...initialSnapshot,
      messaging: {
        ...initialSnapshot.messaging,
        telegram: {
          ...initialSnapshot.messaging.telegram,
          authorizedUserIds: {
            value: [{ id: "8460800771", displayName: "Harold Hunt" }],
            source: "config" as const,
          },
        },
      },
    };
    let approved = false;
    const observedEntry = {
      id: "pairing-1",
      platform: "telegram" as const,
      instanceId: "default",
      scope: "user_dm" as const,
      status: "observed" as const,
      generatedAt: 1,
      expiresAt: 2,
      observedAt: 1,
      observedActor: {
        id: "8460800771",
        displayName: "Harold Hunt",
        phoneNumber: "+15551234567",
        username: "fixtureuser",
      },
      observedChat: {
        id: "8460800771",
        kind: "dm" as const,
        title: "Harold Hunt",
      },
    };
    const refreshSpy = vi.fn();
    const approveMessagingPairing = vi.fn(async () => {
      approved = true;
      return {
        added: false,
        entry: {
          ...observedEntry,
          status: "consumed" as const,
        },
      };
    });
    const desktopApi = {
      approveMessagingPairing,
      listMessagingPairingRequests: vi.fn(async (request) => ({
        entries: !approved && request?.platform === "telegram" ? [observedEntry] : [],
      })),
      onMessagingPairingChanged: vi.fn(() => () => undefined),
    } as unknown as Parameters<typeof SettingsScreen>[0]["desktopApi"];

    function Harness() {
      const [settingsSnapshot, setSettingsSnapshot] = useState(initialSnapshot);
      const settings = createSettingsState(settingsSnapshot);
      settings.refresh = vi.fn(async () => {
        refreshSpy();
        setSettingsSnapshot(approvedSnapshot);
      });
      return (
        <SettingsScreen
          desktopApi={desktopApi}
          settings={settings}
          initialSection="messaging"
          initialSubsection="telegram"
          onClose={() => undefined}
        />
      );
    }

    render(<Harness />);

    const request = await screen.findByText("Harold Hunt wants access");
    const requestCard = request.closest(".settings-pairing__request");
    expect(requestCard).not.toBeNull();
    expect(requestCard).toHaveTextContent("User ID 8460800771");
    expect(requestCard).toHaveTextContent("@fixtureuser");
    expect(requestCard).toHaveTextContent("Phone +15551234567");
    expect(requestCard).toHaveTextContent("DM peer ID 8460800771");

    fireEvent.click(within(requestCard as HTMLElement).getByRole("button", {
      name: "Approve",
    }));

    await waitFor(() => {
      expect(approveMessagingPairing).toHaveBeenCalledWith({ entryId: "pairing-1" });
    });
    await waitFor(() => {
      expect(refreshSpy).toHaveBeenCalled();
    });
    await waitFor(() => {
      expect(screen.getByDisplayValue("8460800771")).toBeInTheDocument();
    });
    expect(screen.getByDisplayValue("Harold Hunt")).toBeInTheDocument();
  });

  it("offers separate Slack pairing approvals for the observed user and channel", async () => {
    const snapshot = createSnapshot();
    const settings = createSettingsState({
      ...snapshot,
      messaging: {
        ...snapshot.messaging,
        slack: {
          ...snapshot.messaging.slack,
          enabled: { value: true, source: "config" },
        },
      },
    });
    const observedEntry = {
      id: "pairing-slack-1",
      platform: "slack" as const,
      instanceId: "default",
      scope: "observed" as const,
      status: "observed" as const,
      generatedAt: 1,
      expiresAt: 2,
      observedAt: 1,
      observedActor: {
        id: "U012ABCDEF0",
        displayName: "Harold",
      },
      observedChat: {
        id: "C012ABCDEF0",
        kind: "channel" as const,
        title: "team-alerts",
        bucketId: "T025C2NKT",
      },
    };
    const approveMessagingPairing = vi.fn(async () => ({
      added: true,
      entry: {
        ...observedEntry,
        status: "consumed" as const,
      },
    }));
    const desktopApi = {
      approveMessagingPairing,
      listMessagingPairingRequests: vi.fn(async (request) => ({
        entries: request?.platform === "slack" ? [observedEntry] : [],
      })),
      onMessagingPairingChanged: vi.fn(() => () => undefined),
    } as unknown as Parameters<typeof SettingsScreen>[0]["desktopApi"];

    render(
      <SettingsScreen
        desktopApi={desktopApi}
        settings={settings}
        initialSection="messaging"
        initialSubsection="slack"
        onClose={() => undefined}
      />,
    );

    const request = await screen.findByText("Harold sent a pairing request");
    const requestCard = request.closest(".settings-pairing__request");
    expect(requestCard).not.toBeNull();
    expect(requestCard).toHaveTextContent("User ID U012ABCDEF0");
    expect(requestCard).toHaveTextContent("Channel ID C012ABCDEF0");
    expect(requestCard).toHaveTextContent("team-alerts");

    fireEvent.click(within(requestCard as HTMLElement).getByRole("button", {
      name: "Approve channel",
    }));

    await waitFor(() => {
      expect(approveMessagingPairing).toHaveBeenCalledWith({
        entryId: "pairing-slack-1",
        target: "conversation",
        consume: false,
      });
    });

    fireEvent.click(within(requestCard as HTMLElement).getByRole("button", {
      name: "Approve user",
    }));

    await waitFor(() => {
      expect(approveMessagingPairing).toHaveBeenCalledWith({
        entryId: "pairing-slack-1",
        target: "actor",
        consume: false,
      });
    });

    // A workspace was observed, so a team approval is offered too.
    fireEvent.click(within(requestCard as HTMLElement).getByRole("button", {
      name: "Approve workspace",
    }));

    await waitFor(() => {
      expect(approveMessagingPairing).toHaveBeenCalledWith({
        entryId: "pairing-slack-1",
        target: "team",
        consume: false,
      });
    });
  });

  it("labels Telegram topic pairing request IDs distinctly", async () => {
    const snapshot = createSnapshot();
    const settings = createSettingsState({
      ...snapshot,
      messaging: {
        ...snapshot.messaging,
        telegram: {
          ...snapshot.messaging.telegram,
          enabled: { value: true, source: "config" },
        },
      },
    });
    const observedEntry = {
      id: "pairing-topic-1",
      platform: "telegram" as const,
      instanceId: "default",
      scope: "bucket" as const,
      status: "observed" as const,
      generatedAt: 1,
      expiresAt: 2,
      observedAt: 1,
      observedActor: {
        id: "8460800771",
        displayName: "Harold Hunt",
      },
      observedChat: {
        id: "5642",
        kind: "topic" as const,
        title: "Release",
        parentId: "-1003841603622",
        parentTitle: "PwrDrvr",
        bucketId: "-1003841603622",
      },
    };
    const desktopApi = {
      listMessagingPairingRequests: vi.fn(async (request) => ({
        entries: request?.platform === "telegram" ? [observedEntry] : [],
      })),
      onMessagingPairingChanged: vi.fn(() => () => undefined),
    } as unknown as Parameters<typeof SettingsScreen>[0]["desktopApi"];

    render(
      <SettingsScreen
        desktopApi={desktopApi}
        settings={settings}
        initialSection="messaging"
        initialSubsection="telegram"
        onClose={() => undefined}
      />,
    );

    const request = await screen.findByText("Release wants group access");
    const requestCard = request.closest(".settings-pairing__request");
    expect(requestCard).not.toBeNull();
    expect(requestCard).toHaveTextContent("Topic ID 5642");
    expect(requestCard).toHaveTextContent("Supergroup ID -1003841603622");
    expect(requestCard).not.toHaveTextContent("Chat ID 5642");
    expect(requestCard).not.toHaveTextContent("Bucket ID -1003841603622");
  });

  it("looks up Slack authorized user display names", async () => {
    const snapshot = createSnapshot();
    const settings = createSettingsState({
      ...snapshot,
      messaging: {
        ...snapshot.messaging,
        slack: {
          ...snapshot.messaging.slack,
          authorizedUserIds: {
            value: [{ id: "U079K80HTGS", displayName: "" }],
            source: "config",
          },
        },
      },
    });
    const resolveMessagingContact = vi.fn(async () => ({
      status: "ok" as const,
      id: "U079K80HTGS",
      displayName: "Harold Hunt",
      handle: "@hhunt",
    }));
    const desktopApi = {
      resolveMessagingContact,
    } as unknown as Parameters<typeof SettingsScreen>[0]["desktopApi"];

    render(
      <SettingsScreen
        desktopApi={desktopApi}
        settings={settings}
        initialSection="messaging"
        initialSubsection="slack"
        onClose={() => undefined}
      />,
    );

    const warningPolicy = screen.getByRole("combobox", {
      name: "Authorized User IDs Full Access warning 1",
    });
    expect(warningPolicy.closest(".settings-authorized-list__policy")).toHaveTextContent(
      "Full Access warning",
    );
    expect(warningPolicy).toHaveAttribute(
      "title",
      "Controls whether this user sees the Full Access warning before escalation.",
    );
    expect(
      within(warningPolicy).getByRole("option", { name: "Warn, can dismiss" }),
    ).toBeInTheDocument();
    expect(
      within(warningPolicy).getByRole("option", { name: "Never warn" }),
    ).toBeInTheDocument();

    fireEvent.click(
      screen.getByRole("button", {
        name: "Lookup Authorized User IDs row 1",
      }),
    );

    await waitFor(() => {
      expect(resolveMessagingContact).toHaveBeenCalledWith({
        platform: "slack",
        kind: "user",
        id: "U079K80HTGS",
      });
    });
    await waitFor(() => {
      expect(settings.writeConfig).toHaveBeenCalledWith({
        messaging: {
          slack: {
            authorizedUserIds: [{
              id: "U079K80HTGS",
              displayName: "Harold Hunt",
              username: "hhunt",
            }],
          },
        },
      });
    });
    const username = screen.getByLabelText("Authorized User IDs username 1");
    expect(username).toHaveValue("@hhunt");
    expect(username).toHaveAttribute("readonly");
  });

  it("clears and re-resolves a Slack username when its user ID changes", async () => {
    const snapshot = createSnapshot();
    const settings = createSettingsState({
      ...snapshot,
      messaging: {
        ...snapshot.messaging,
        slack: {
          ...snapshot.messaging.slack,
          authorizedUserIds: {
            value: [{
              id: "U079K80HTGS",
              displayName: "Harold Hunt",
              username: "hhunt",
            }],
            source: "config",
          },
        },
      },
    });
    const resolveMessagingContact = vi.fn(async () => ({
      status: "ok" as const,
      id: "U012ABCDEF1",
      displayName: "New User",
      handle: "@newuser",
    }));
    const desktopApi = {
      resolveMessagingContact,
    } as unknown as Parameters<typeof SettingsScreen>[0]["desktopApi"];

    render(
      <SettingsScreen
        desktopApi={desktopApi}
        settings={settings}
        initialSection="messaging"
        initialSubsection="slack"
        onClose={() => undefined}
      />,
    );

    const idInput = screen.getByLabelText("Authorized User IDs ID 1");
    const usernameInput = screen.getByLabelText("Authorized User IDs username 1");
    expect(usernameInput).toHaveValue("@hhunt");

    fireEvent.change(idInput, { target: { value: "U012ABCDEF1" } });
    expect(usernameInput).toHaveValue("");
    fireEvent.blur(idInput);

    await waitFor(() => {
      expect(resolveMessagingContact).toHaveBeenCalledWith({
        platform: "slack",
        kind: "user",
        id: "U012ABCDEF1",
      });
    });
    await waitFor(() => {
      expect(settings.writeConfig).toHaveBeenLastCalledWith({
        messaging: {
          slack: {
            authorizedUserIds: [{
              id: "U012ABCDEF1",
              displayName: "New User",
              username: "newuser",
            }],
          },
        },
      });
    });
    expect(usernameInput).toHaveValue("@newuser");
  });

  it("places Slack channel pairing and defaults with channel authorization", async () => {
    const snapshot = createSnapshot();
    const settings = createSettingsState({
      ...snapshot,
      messaging: {
        ...snapshot.messaging,
        slack: {
          ...snapshot.messaging.slack,
          enabled: { value: true, source: "config" },
        },
      },
    });

    render(
      <SettingsScreen
        settings={settings}
        initialSection="messaging"
        initialSubsection="slack"
        onClose={() => undefined}
      />,
    );

    const pane = screen.getByRole("region", {
      name: "Slack messaging settings",
    });
    const openSection = (title: string) => {
      const header = within(pane).getByRole("heading", { level: 2, name: title })
        .closest<HTMLElement>('[role="button"]')!;
      if (header.getAttribute("aria-expanded") !== "true") {
        fireEvent.click(header);
      }
      const section = header.closest("section");
      expect(section).not.toBeNull();
      return within(section as HTMLElement);
    };

    // Pairing is Connect's last step; Start talking keeps the default Agent.
    const connectControls = openSection("Connect");
    expect(
      connectControls.queryByRole("radio", { name: "User via channel" }),
    ).not.toBeInTheDocument();
    expect(
      connectControls.queryByRole("radio", { name: "Workspace" }),
    ).not.toBeInTheDocument();
    expect(
      connectControls.getByText("Approve the request that appears here."),
    ).toBeInTheDocument();
    expect(
      openSection("Start talking").queryByRole("button", { name: "Generate" }),
    ).not.toBeInTheDocument();

    const slackControls = openSection("Access & responses");
    expect(slackControls.getByText("Authorized Workspaces")).toBeInTheDocument();
    expect(slackControls.getByText("Workspace access default")).toBeInTheDocument();
    expect(slackControls.getByText("Channel access default")).toBeInTheDocument();
    expect(slackControls.getByText("Channel response default")).toBeInTheDocument();
    expect(slackControls.getByText("Authorized Channels")).toBeInTheDocument();
    expect(
      slackControls.getByText(
        /Require listed channels is the safest default/i,
      ),
    ).toBeInTheDocument();

    fireEvent.click(slackControls.getByRole("radio", { name: "Any channel" }));

    await waitFor(() => {
      expect(settings.writeConfig).toHaveBeenCalledWith({
        messaging: {
          slack: {
            channelAuthorizationMode: "allow_all",
          },
        },
      });
    });

    fireEvent.click(slackControls.getByRole("radio", { name: "Every message" }));

    await waitFor(() => {
      expect(settings.writeConfig).toHaveBeenCalledWith({
        messaging: {
          slack: {
            responseMode: "every_message",
          },
        },
      });
    });
  });

  it("allows replacing the Slack signing secret while Socket Mode is selected", async () => {
    const settings = createSettingsState();

    render(
      <SettingsScreen
        settings={settings}
        initialSection="messaging"
        initialSubsection="slack"
        onClose={() => undefined}
      />,
    );

    const signingSecretInput = screen.getByLabelText("Signing Secret");
    const signingSecretControls = signingSecretInput.closest(".settings-secret");
    expect(signingSecretInput).toBeEnabled();
    expect(signingSecretControls).not.toBeNull();

    fireEvent.change(signingSecretInput, {
      target: { value: "slack-signing-secret" },
    });
    fireEvent.click(
      within(signingSecretControls as HTMLElement).getByRole("button", {
        name: "Save",
      }),
    );

    await waitFor(() => {
      expect(settings.replaceSecret).toHaveBeenCalledWith(
        "slackSigningSecret",
        "slack-signing-secret",
      );
    });
  });

  it("walks Slack setup as ordered steps with the next one marked", () => {
    const snapshot = createSnapshot();
    snapshot.messaging.slack.botToken = {
      configured: true,
      source: "keychain",
      writable: true,
    };
    snapshot.messaging.slack.appName = {
      value: "PwrAgent - fixture-user",
      source: "config",
    };
    const settings = createSettingsState(snapshot);

    render(
      <SettingsScreen
        settings={settings}
        initialSection="messaging"
        initialSubsection="slack"
        onClose={() => undefined}
      />,
    );

    const pane = screen.getByRole("region", {
      name: "Slack messaging settings",
    });
    expect(
      within(pane)
        .getAllByRole("heading", { level: 2 })
        .map((heading) => heading.textContent),
    ).toEqual(["Connect", "Access & responses", "Start talking", "Advanced"]);

    const connect = within(pane)
      .getByRole("heading", { level: 2, name: "Connect" })
      .closest("section") as HTMLElement;
    const stages = Array.from(
      connect.querySelectorAll<HTMLElement>(".automation-stage"),
    );
    expect(
      stages.map((stage) => [
        stage.querySelector(".automation-stage__title")?.textContent,
        stage.querySelector(".automation-stage__progress")?.textContent,
      ]),
    ).toEqual([
      ["Your agent", "Named"],
      ["Slack app", "Created"],
      ["Bot User OAuth Token", "Saved"],
      ["App-Level Token", "Next"],
      ["Signing Secret", "Waiting"],
      ["Connection", "Waiting"],
      ["Your Slack account", "Waiting"],
    ]);
    expect(stages[3]).toHaveAttribute("aria-current", "step");
    // The app-level token needs exactly one scope, picked in Slack's dialog.
    expect(within(stages[3]).getByText("connections:write")).toBeInTheDocument();
    expect(
      within(stages[2]).getByText("Bot User OAuth Token", { selector: "strong" }),
    ).toBeInTheDocument();
    // Creating the app leaves the operator on the page that takes the icon.
    expect(
      within(stages[1]).getByRole("img", { name: "PwrAgent app icon" }),
    ).toBeInTheDocument();
  });

  it("runs the Slack connection test by itself once the last secret is saved", async () => {
    const configured = {
      configured: true,
      source: "keychain",
      writable: true,
    } as const;
    const snapshot = createSnapshot();
    snapshot.messaging.slack.appName = {
      value: "PwrAgent - fixture-user",
      source: "config",
    };
    snapshot.messaging.slack.botToken = configured;
    snapshot.messaging.slack.appToken = configured;
    const settings = createSettingsState(snapshot);
    const testSettingsCredentials = vi.fn<
      NonNullable<DesktopApi["testSettingsCredentials"]>
    >(async () => ({
      kind: "slack",
      status: "ok",
      testedAt: Date.now(),
      durationMs: 5,
      account: "fixture-bot",
    }));
    const desktopApi = { testSettingsCredentials } as unknown as DesktopApi;
    const renderWith = (next: typeof snapshot) => (
      <SettingsScreen
        settings={{ ...settings, snapshot: next }}
        desktopApi={desktopApi}
        initialSection="messaging"
        initialSubsection="slack"
        onClose={() => undefined}
      />
    );
    const view = render(renderWith(snapshot));

    const signing = screen.getByLabelText("Signing Secret");
    fireEvent.change(signing, { target: { value: "fixture-signing-secret" } });
    fireEvent.keyDown(signing, { key: "Enter" });
    expect(settings.replaceSecret).toHaveBeenCalledWith(
      "slackSigningSecret",
      "fixture-signing-secret",
    );
    // Saved, but the snapshot does not show the secret yet: two of three.
    await within(signing.closest(".settings-secret") as HTMLElement).findByText(
      "New value saved in keychain",
    );
    expect(testSettingsCredentials).not.toHaveBeenCalled();

    const entered = {
      ...snapshot,
      messaging: {
        ...snapshot.messaging,
        slack: { ...snapshot.messaging.slack, signingSecret: configured },
      },
    };
    view.rerender(renderWith(entered));
    await waitFor(() => {
      expect(testSettingsCredentials).toHaveBeenCalledExactlyOnceWith({
        kind: "slack",
      });
    });
    const connect = screen
      .getByRole("heading", { level: 2, name: "Connect" })
      .closest("section") as HTMLElement;
    const progress = () =>
      Array.from(
        connect.querySelectorAll<HTMLElement>(".automation-stage__progress"),
      ).map((node) => node.textContent);
    await waitFor(() => {
      expect(progress().slice(-2)).toEqual(["Connected", "Next"]);
    });

    // A later render of the same inputs is not a new entry.
    view.rerender(renderWith({ ...entered }));
    expect(testSettingsCredentials).toHaveBeenCalledOnce();

    // Replacing a token is: what was tested is no longer what is stored.
    const botToken = screen.getByLabelText("Bot Token");
    fireEvent.change(botToken, { target: { value: "xoxb-0000-fake" } });
    fireEvent.keyDown(botToken, { key: "Enter" });
    await waitFor(() => {
      expect(testSettingsCredentials).toHaveBeenCalledTimes(2);
    });
  });

  it("tests Slack once when the snapshot shows the save before it resolves", async () => {
    // useDesktopSettings sets the snapshot, then resolves the save: two
    // renders, and each once looked like a new entry.
    const configured = {
      configured: true,
      source: "keychain",
      writable: true,
    } as const;
    const initial = createSnapshot();
    initial.messaging.slack.botToken = configured;
    initial.messaging.slack.appToken = configured;
    const testSettingsCredentials = vi.fn<
      NonNullable<DesktopApi["testSettingsCredentials"]>
    >(async () => ({
      kind: "slack",
      status: "ok",
      testedAt: Date.now(),
      durationMs: 5,
    }));
    const desktopApi = { testSettingsCredentials } as unknown as DesktopApi;
    function StatefulSettings() {
      const [snapshot, setSnapshot] = useState(initial);
      const settings = createSettingsState(snapshot);
      settings.replaceSecret = async () => {
        setSnapshot((current) => ({
          ...current,
          messaging: {
            ...current.messaging,
            slack: { ...current.messaging.slack, signingSecret: configured },
          },
        }));
        await Promise.resolve();
        return true;
      };
      return (
        <SettingsScreen
          settings={settings}
          desktopApi={desktopApi}
          initialSection="messaging"
          initialSubsection="slack"
          onClose={() => undefined}
        />
      );
    }
    render(<StatefulSettings />);

    const signing = screen.getByLabelText("Signing Secret");
    fireEvent.change(signing, { target: { value: "fixture-signing-secret" } });
    fireEvent.keyDown(signing, { key: "Enter" });
    await within(signing.closest(".settings-secret") as HTMLElement).findByText(
      "New value saved in keychain",
    );
    await waitFor(() => {
      expect(testSettingsCredentials).toHaveBeenCalled();
    });
    // A second run would follow the first once it settles.
    await screen.findByText("Connected", {
      selector: ".settings-testblock__status",
    });
    expect(testSettingsCredentials).toHaveBeenCalledOnce();
  });

  it("says the agent name was not saved when the write fails", async () => {
    const settings = createSettingsState();
    settings.writeConfig = vi.fn(async () => false);
    render(
      <SettingsScreen
        settings={settings}
        initialSection="messaging"
        initialSubsection="slack"
        onClose={() => undefined}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Use this name" }));

    expect(await screen.findByText("Could not save the agent name.")).toHaveAttribute(
      "role",
      "alert",
    );
    expect(screen.queryByText("Saved")).not.toBeInTheDocument();
  });

  it("stops counting the connection test once a token it tested is cleared", async () => {
    const configured = {
      configured: true,
      source: "keychain",
      writable: true,
    } as const;
    const snapshot = createSnapshot();
    snapshot.messaging.slack.appName = {
      value: "PwrAgent - fixture-user",
      source: "config",
    };
    snapshot.messaging.slack.botToken = configured;
    snapshot.messaging.slack.appToken = configured;
    snapshot.messaging.slack.signingSecret = configured;
    const desktopApi = {
      readLastSettingsCredentialTest: vi.fn(async () => ({
        kind: "slack",
        status: "ok",
        testedAt: Date.now(),
        durationMs: 5,
      })),
    } as unknown as DesktopApi;
    const renderWith = (next: typeof snapshot) => (
      <SettingsScreen
        settings={createSettingsState(next)}
        desktopApi={desktopApi}
        initialSection="messaging"
        initialSubsection="slack"
        onClose={() => undefined}
      />
    );
    const view = render(renderWith(snapshot));
    const connectionProgress = () => {
      const stage = screen
        .getByText("Connection", { selector: ".automation-stage__title" })
        .closest(".automation-stage") as HTMLElement;
      return stage.querySelector(".automation-stage__progress")?.textContent;
    };
    await waitFor(() => expect(connectionProgress()).toBe("Connected"));

    view.rerender(
      renderWith({
        ...snapshot,
        messaging: {
          ...snapshot.messaging,
          slack: {
            ...snapshot.messaging.slack,
            botToken: { configured: false, source: "unset", writable: true },
          },
        },
      }),
    );
    expect(connectionProgress()).not.toBe("Connected");
  });

  it("does not test Slack just because Settings opened", async () => {
    const configured = {
      configured: true,
      source: "keychain",
      writable: true,
    } as const;
    const snapshot = createSnapshot();
    snapshot.messaging.slack.botToken = configured;
    snapshot.messaging.slack.appToken = configured;
    snapshot.messaging.slack.signingSecret = configured;
    const testSettingsCredentials = vi.fn();
    const readLastSettingsCredentialTest = vi.fn(async () => undefined);

    render(
      <SettingsScreen
        settings={createSettingsState(snapshot)}
        desktopApi={
          {
            testSettingsCredentials,
            readLastSettingsCredentialTest,
          } as unknown as DesktopApi
        }
        initialSection="messaging"
        initialSubsection="slack"
        onClose={() => undefined}
      />,
    );

    await waitFor(() => {
      expect(readLastSettingsCredentialTest).toHaveBeenCalledWith({ kind: "slack" });
    });
    expect(testSettingsCredentials).not.toHaveBeenCalled();
  });

  it("opens the Slack app's direct messages from the pairing step", async () => {
    const snapshot = createSnapshot();
    const settings = createSettingsState(snapshot);
    const openSlackAppMessages = vi.fn(async () => ({
      url: "https://slack.com/app_redirect?app=A0FAKEAPP01",
      workspaceKnown: false,
      desktopApp: false,
    }));
    const renderWith = (next: typeof snapshot) => (
      <SettingsScreen
        settings={{ ...settings, snapshot: next }}
        desktopApi={{ openSlackAppMessages } as unknown as DesktopApi}
        initialSection="messaging"
        initialSubsection="slack"
        onClose={() => undefined}
      />
    );
    const view = render(renderWith(snapshot));

    // The app's ID comes from the app-level token.
    expect(screen.getByRole("button", { name: "Open in Slack" })).toBeDisabled();

    view.rerender(
      renderWith({
        ...snapshot,
        messaging: {
          ...snapshot.messaging,
          slack: {
            ...snapshot.messaging.slack,
            appToken: { configured: true, source: "keychain", writable: true },
          },
        },
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Open in Slack" }));
    await waitFor(() => {
      expect(openSlackAppMessages).toHaveBeenCalledOnce();
    });
  });

  it("saves a secret when focus leaves the field, and on Enter", async () => {
    const settings = createSettingsState();
    render(
      <SettingsScreen
        settings={settings}
        initialSection="messaging"
        initialSubsection="slack"
        onClose={() => undefined}
      />,
    );

    const botToken = screen.getByLabelText("Bot Token");
    fireEvent.change(botToken, { target: { value: "xoxb-0000-fake" } });
    fireEvent.blur(botToken, { relatedTarget: document.body });

    await waitFor(() => {
      expect(settings.replaceSecret).toHaveBeenCalledWith(
        "slackBotToken",
        "xoxb-0000-fake",
      );
    });
    await waitFor(() => expect(botToken).toHaveValue(""));
    const botControls = botToken.closest(".settings-secret") as HTMLElement;
    expect(within(botControls).getByRole("status")).toHaveTextContent(
      "New value saved in keychain",
    );

    const appToken = screen.getByLabelText("App Token");
    fireEvent.change(appToken, { target: { value: "xapp-1-fake" } });
    fireEvent.keyDown(appToken, { key: "Enter" });

    await waitFor(() => {
      expect(settings.replaceSecret).toHaveBeenCalledWith(
        "slackAppToken",
        "xapp-1-fake",
      );
    });
  });

  it("does not save a secret draft when focus moves to its own Discard", () => {
    const settings = createSettingsState();
    render(
      <SettingsScreen
        settings={settings}
        initialSection="messaging"
        initialSubsection="slack"
        onClose={() => undefined}
      />,
    );

    const botToken = screen.getByLabelText("Bot Token");
    fireEvent.change(botToken, { target: { value: "xoxb-0000-fake" } });
    const discard = within(
      botToken.closest(".settings-secret") as HTMLElement,
    ).getByRole("button", { name: "Discard" });
    fireEvent.blur(botToken, { relatedTarget: discard });
    fireEvent.click(discard);

    expect(botToken).toHaveValue("");
    expect(settings.replaceSecret).not.toHaveBeenCalled();
  });

  it("keeps an app token pasted into the Slack bot token box instead of saving it", async () => {
    const settings = createSettingsState();
    render(
      <SettingsScreen
        settings={settings}
        initialSection="messaging"
        initialSubsection="slack"
        onClose={() => undefined}
      />,
    );

    const botToken = screen.getByLabelText("Bot Token");
    fireEvent.change(botToken, { target: { value: "xapp-1-fake" } });
    fireEvent.blur(botToken, { relatedTarget: document.body });

    expect(
      await screen.findByText(
        "That is an App-Level Token (xapp-). The Bot User OAuth Token starts with xoxb-.",
      ),
    ).toBeInTheDocument();
    expect(botToken).toHaveValue("xapp-1-fake");
    expect(botToken).toHaveAttribute("aria-invalid", "true");
    expect(settings.replaceSecret).not.toHaveBeenCalled();
  });

  it("does not offer the unimplemented Slack Events API inbound mode", () => {
    const settings = createSettingsState();

    render(
      <SettingsScreen
        settings={settings}
        initialSection="messaging"
        initialSubsection="slack"
        onClose={() => undefined}
      />,
    );

    // Socket Mode is the only inbound path, so there is nothing to choose.
    expect(screen.queryByRole("radio", { name: "Socket Mode" })).not.toBeInTheDocument();
    expect(screen.queryByRole("radio", { name: "Events API" })).not.toBeInTheDocument();
  });

  it("offers Connect Slack as the primary create-from-manifest path", async () => {
    const snapshot = createSnapshot();
    snapshot.messaging.slack.appName = {
      value: "PwrAgent - fixture-user",
      source: "config",
    };
    const settings = createSettingsState(snapshot);
    const openSlackCreateApp = vi.fn(async () => ({
      url: "https://api.slack.com/apps?new_app=1&manifest_json=%7B%7D",
      oversized: false,
      manifestJson: "{}",
      opened: true,
    }));

    render(
      <SettingsScreen
        settings={settings}
        desktopApi={{ openSlackCreateApp }}
        initialSection="messaging"
        initialSubsection="slack"
        onClose={() => undefined}
      />,
    );

    expect(screen.getByRole("button", { name: "Create Slack app" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Copy manifest" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Open Slack Apps" })).toBeEnabled();
    expect(screen.getAllByText(/customer-owned Slack app/i).length).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole("button", { name: "Create Slack app" }));
    await waitFor(() => {
      expect(openSlackCreateApp).toHaveBeenCalledWith({
        open: true,
        appName: "PwrAgent - fixture-user",
      });
    });
  });

  /**
   * Slack creates the app, and its @ name, from the manifest, and a pasted
   * manifest renames an existing app. Nothing that carries one is offered
   * until the operator has chosen the name; the suggestion alone is not a
   * choice.
   */
  it("makes the operator choose the agent name before building a manifest", async () => {
    const settings = createSettingsState();
    const openSlackCreateApp = vi.fn();

    render(
      <SettingsScreen
        settings={settings}
        desktopApi={{ openSlackCreateApp }}
        initialSection="messaging"
        initialSubsection="slack"
        onClose={() => undefined}
      />,
    );

    const name = screen.getByRole("textbox", { name: "Agent name" });
    expect(name).toHaveValue("PwrAgent - fixture-user");
    // The name is step 1, ahead of the Create it unlocks.
    const nameStage = name.closest(".automation-stage") as HTMLElement;
    expect(nameStage).toHaveAttribute("aria-current", "step");
    expect(
      within(nameStage).getByText("Your agent", { selector: "h3" }),
    ).toBeInTheDocument();
    expect(
      within(nameStage.nextElementSibling as HTMLElement).getByRole("button", {
        name: "Create Slack app",
      }),
    ).toBeDisabled();
    expect(screen.getByRole("button", { name: "Create Slack app" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Copy link for an admin" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Copy manifest" })).toBeDisabled();
    // Opening Slack's app list carries no manifest.
    expect(screen.getByRole("button", { name: "Open Slack Apps" })).toBeEnabled();

    // Passing through the box is not choosing its suggestion.
    fireEvent.focus(name);
    fireEvent.blur(name);
    expect(settings.writeConfig).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Use this name" }));
    await waitFor(() => {
      expect(settings.writeConfig).toHaveBeenCalledWith({
        messaging: { slack: { appName: "PwrAgent - fixture-user" } },
      });
    });
    expect(openSlackCreateApp).not.toHaveBeenCalled();
  });

  it("saves an edited agent name on blur, and refuses one Slack would", async () => {
    const settings = createSettingsState();

    render(
      <SettingsScreen
        settings={settings}
        initialSection="messaging"
        initialSubsection="slack"
        onClose={() => undefined}
      />,
    );

    const name = screen.getByRole("textbox", { name: "Agent name" });
    fireEvent.change(name, {
      target: { value: "PwrAgent - a name far too long for Slack" },
    });
    fireEvent.blur(name);
    expect(
      await screen.findByText("Slack app names are at most 35 characters."),
    ).toHaveAttribute("role", "alert");
    expect(name).toHaveAttribute("aria-invalid", "true");
    expect(settings.writeConfig).not.toHaveBeenCalled();

    fireEvent.change(name, { target: { value: "  Fixture Agent " } });
    fireEvent.blur(name);
    await waitFor(() => {
      expect(settings.writeConfig).toHaveBeenCalledWith({
        messaging: { slack: { appName: "Fixture Agent" } },
      });
    });
  });

  it("checks and requests the suggested Discord thread-reply permissions", async () => {
    const snapshot = createSnapshot();
    snapshot.messaging.discord.botToken = {
      configured: true,
      source: "keychain",
      writable: true,
    };
    snapshot.messaging.discord.authorizedGuilds.value = [
      { id: "1480556454498009353", displayName: "general" },
    ];
    const listDiscordThreadPermissionChannels = vi.fn(async () => ({
      channels: [
        {
          categoryName: "Chat",
          id: "1480556454498009352",
          kind: "text" as const,
          name: "general",
        },
      ],
      guildId: "1480556454498009353",
      guildName: "huntharo-claw",
      status: "ok" as const,
    }));
    const inspectDiscordThreadPermissions = vi.fn(async () => ({
      botId: "1480556454498009351",
      channelId: "1480556454498009352",
      checkedAt: 1,
      durationMs: 1,
      guildId: "1480556454498009353",
      permissions: [
        {
          granted: true,
          id: "create_public_threads" as const,
          label: "Create Public Threads",
        },
        {
          granted: false,
          id: "send_messages_in_threads" as const,
          label: "Send Messages in Threads",
        },
      ],
      status: "ok" as const,
    }));
    const openDiscordThreadPermissionRequest = vi.fn(async () => ({
      opened: true,
      url: "https://discord.com/oauth2/authorize",
    }));
    const settings = createSettingsState(snapshot);

    render(
      <SettingsScreen
        settings={settings}
        desktopApi={{
          inspectDiscordThreadPermissions,
          listDiscordThreadPermissionChannels,
          openDiscordThreadPermissionRequest,
        }}
        initialSection="messaging"
        initialSubsection="discord"
        onClose={() => undefined}
      />,
    );

    const channelSelect = await screen.findByRole("combobox", {
      name: "Discord channel for permission check",
    });
    await waitFor(() => {
      expect(channelSelect).toHaveValue("1480556454498009352");
    });
    const serverSelect = screen.getByRole("combobox", {
      name: "Discord server for permission check",
    });
    expect(serverSelect).not.toHaveAccessibleName(/reply/i);
    expect(channelSelect).not.toHaveAccessibleName(/reply/i);
    expect(screen.getByRole("option", { name: "huntharo-claw" })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: "Chat / #general" })).toBeInTheDocument();
    expect(listDiscordThreadPermissionChannels).toHaveBeenCalledWith({
      guildId: "1480556454498009353",
    });
    fireEvent.click(screen.getByRole("button", { name: "Check permissions" }));
    await waitFor(() => {
      expect(inspectDiscordThreadPermissions).toHaveBeenCalledWith({
        channelId: "1480556454498009352",
        guildId: "1480556454498009353",
      });
    });
    const permissionResult = screen.getByRole("alert", {
      name: "Discord permission check result",
    });
    expect(permissionResult).toHaveTextContent(
      "1 of 2 suggested permissions is missing.",
    );
    const permissionRows = within(permissionResult).getAllByRole("listitem");
    expect(permissionRows).toHaveLength(2);
    expect(permissionRows[0]).toHaveTextContent("Send Messages in ThreadsMissing");
    expect(permissionRows[1]).toHaveTextContent("Create Public ThreadsGranted");

    inspectDiscordThreadPermissions.mockResolvedValueOnce({
      botId: "1480556454498009351",
      channelId: "1480556454498009352",
      checkedAt: 2,
      durationMs: 1,
      guildId: "1480556454498009353",
      permissions: [
        {
          granted: true,
          id: "create_public_threads",
          label: "Create Public Threads",
        },
        {
          granted: true,
          id: "send_messages_in_threads",
          label: "Send Messages in Threads",
        },
      ],
      status: "ok",
    });
    fireEvent.click(screen.getByRole("button", { name: "Check permissions" }));
    expect(
      await screen.findByRole("status", { name: "Discord permission check result" }),
    ).toHaveTextContent("All 2 suggested permissions are granted.");

    fireEvent.click(
      screen.getByRole("button", { name: "Request suggested permissions" }),
    );
    await waitFor(() => {
      expect(openDiscordThreadPermissionRequest).toHaveBeenCalledWith({
        guildId: "1480556454498009353",
      });
    });
  });

  it("reconciles the Discord permission server after authorized guilds change", async () => {
    const applicationId = "1480556454498009351";
    const firstGuildId = "1480556454498009353";
    const replacementGuildId = "1480556454498009354";
    const initialSnapshot = createSnapshot();
    initialSnapshot.messaging.discord.applicationId.value = applicationId;
    const openDiscordThreadPermissionRequest = vi.fn(async () => ({
      opened: true,
      url: "https://discord.com/oauth2/authorize",
    }));
    const view = render(
      <SettingsScreen
        settings={createSettingsState(initialSnapshot)}
        desktopApi={{ openDiscordThreadPermissionRequest }}
        initialSection="messaging"
        initialSubsection="discord"
        onClose={() => undefined}
      />,
    );

    expect(
      screen.getByRole("combobox", {
        name: "Discord server for permission check",
      }),
    ).toHaveValue("");

    const firstSnapshot = createSnapshot();
    firstSnapshot.messaging.discord.applicationId.value = applicationId;
    firstSnapshot.messaging.discord.authorizedGuilds.value = [
      { id: firstGuildId, displayName: "First guild" },
    ];
    view.rerender(
      <SettingsScreen
        settings={createSettingsState(firstSnapshot)}
        desktopApi={{ openDiscordThreadPermissionRequest }}
        initialSection="messaging"
        initialSubsection="discord"
        onClose={() => undefined}
      />,
    );
    expect(
      screen.getByRole("combobox", {
        name: "Discord server for permission check",
      }),
    ).toHaveValue(firstGuildId);

    const replacementSnapshot = createSnapshot();
    replacementSnapshot.messaging.discord.applicationId.value = applicationId;
    replacementSnapshot.messaging.discord.authorizedGuilds.value = [
      { id: replacementGuildId, displayName: "Replacement guild" },
    ];
    view.rerender(
      <SettingsScreen
        settings={createSettingsState(replacementSnapshot)}
        desktopApi={{ openDiscordThreadPermissionRequest }}
        initialSection="messaging"
        initialSubsection="discord"
        onClose={() => undefined}
      />,
    );
    expect(
      screen.getByRole("combobox", {
        name: "Discord server for permission check",
      }),
    ).toHaveValue(replacementGuildId);

    await act(async () => {
      fireEvent.click(
        screen.getByRole("button", { name: "Request suggested permissions" }),
      );
    });
    expect(openDiscordThreadPermissionRequest).toHaveBeenCalledWith({
      guildId: replacementGuildId,
    });
  });

  it("discards a Discord permission result after the channel selection changes", async () => {
    const firstChannelId = "1480556454498009352";
    const secondChannelId = "1480556454498009355";
    const guildId = "1480556454498009353";
    let resolveInspection!: (
      value: InspectDiscordThreadPermissionsResponse,
    ) => void;
    const inspectDiscordThreadPermissions = vi.fn(
      async (): Promise<InspectDiscordThreadPermissionsResponse> =>
        await new Promise<InspectDiscordThreadPermissionsResponse>((resolve) => {
          resolveInspection = resolve;
        }),
    );
    const listDiscordThreadPermissionChannels = vi.fn(async () => ({
      channels: [
        {
          id: firstChannelId,
          kind: "text" as const,
          name: "general",
        },
        {
          id: secondChannelId,
          kind: "text" as const,
          name: "coding",
        },
      ],
      guildId,
      guildName: "PwrAgent test guild",
      status: "ok" as const,
    }));
    const snapshot = createSnapshot();
    snapshot.messaging.discord.authorizedGuilds.value = [
      { id: guildId, displayName: "PwrAgent test guild" },
    ];
    render(
      <SettingsScreen
        settings={createSettingsState(snapshot)}
        desktopApi={{
          inspectDiscordThreadPermissions,
          listDiscordThreadPermissionChannels,
        }}
        initialSection="messaging"
        initialSubsection="discord"
        onClose={() => undefined}
      />,
    );
    const channelSelect = await screen.findByRole("combobox", {
      name: "Discord channel for permission check",
    });

    await waitFor(() => expect(channelSelect).toHaveValue(firstChannelId));
    fireEvent.click(screen.getByRole("button", { name: "Check permissions" }));
    fireEvent.change(channelSelect, { target: { value: secondChannelId } });
    await act(async () => {
      resolveInspection({
        channelId: firstChannelId,
        checkedAt: 1,
        durationMs: 1,
        guildId,
        permissions: [
          {
            granted: false,
            id: "create_public_threads",
            label: "Create Public Threads",
          },
        ],
        status: "ok",
      });
    });
    fireEvent.change(channelSelect, { target: { value: firstChannelId } });

    expect(
      screen.queryByRole("alert", { name: "Discord permission check result" }),
    ).not.toBeInTheDocument();
  });

  it("shows Discord response defaults and inherited override scopes", async () => {
    const snapshot = createSnapshot();
    snapshot.messaging.discord.botToken = {
      configured: true,
      source: "keychain",
      writable: true,
    };
    snapshot.messaging.discord.authorizedGuilds.value = [
      { id: "1480556454498009353", displayName: "PwrAgent test guild" },
    ];
    const settings = createSettingsState(snapshot);

    render(
      <SettingsScreen
        settings={settings}
        initialSection="messaging"
        onClose={() => undefined}
      />,
    );

    const discordHeader = screen.getByRole("button", { name: "Discord" });
    if (discordHeader.getAttribute("aria-expanded") !== "true") {
      fireEvent.click(discordHeader);
    }
    const discordSection = discordHeader.closest("section");
    expect(discordSection).not.toBeNull();
    const discordControls = within(discordSection as HTMLElement);

    expect(discordControls.getByText("When PwrAgent responds")).toBeInTheDocument();
    expect(discordControls.getByText("automatic")).toBeInTheDocument();
    expect(
      discordControls.getByRole("textbox", {
        name: "Application ID Override (Advanced)",
      }),
    ).toHaveAttribute("placeholder", "Auto-discovered from bot token");
    // Exact channel and native-thread behavior now lives beside Routes with a
    // named surface picker, so the Discord screen offers no raw-ID editor.
    expect(
      discordControls.queryByText("Channel / Thread Response Overrides"),
    ).toBeNull();
    expect(
      discordControls.getByRole("combobox", {
        name: "Authorized Servers responds to 1",
      }),
    ).toBeInTheDocument();

    fireEvent.click(
      discordControls.getByRole("radio", { name: "@ mention only" }),
    );
    await waitFor(() => {
      expect(settings.writeConfig).toHaveBeenCalledWith({
        messaging: {
          discord: {
            responseMode: "mention_only",
          },
        },
      });
    });
  });

  it("names Discord servers and scopes the response control to the server", async () => {
    const snapshot = createSnapshot();
    snapshot.messaging.discord.botToken = {
      configured: true,
      source: "keychain",
      writable: true,
    };
    snapshot.messaging.discord.authorizedGuilds.value = [
      { id: "1480556454498009353", displayName: "Test server" },
    ];
    const settings = createSettingsState(snapshot);

    render(
      <SettingsScreen
        settings={settings}
        initialSection="messaging"
        onClose={() => undefined}
      />,
    );

    const discordHeader = screen.getByRole("button", { name: "Discord" });
    if (discordHeader.getAttribute("aria-expanded") !== "true") {
      fireEvent.click(discordHeader);
    }
    const discordControls = within(discordHeader.closest("section") as HTMLElement);

    expect(discordControls.getByText("Authorized Servers")).toBeInTheDocument();
    expect(discordControls.queryByText("Authorized Guilds")).toBeNull();
    // Authorization is whole-server, and the copy has to say so rather than
    // implying a row only covers the channel an operator happened to see.
    expect(
      discordControls.getByText(/covers every channel and native thread/i),
    ).toBeInTheDocument();

    // The tooltip is shared with Slack and Telegram rows, so it has to name
    // the row's own scope instead of always claiming "this channel".
    const responseControl = discordControls.getByRole("combobox", {
      name: "Authorized Servers responds to 1",
    });
    expect(responseControl).toHaveAttribute(
      "title",
      expect.stringContaining("in this server"),
    );
    expect(responseControl.getAttribute("title")).not.toContain("this channel");
    expect(responseControl).toHaveAttribute(
      "title",
      expect.stringContaining("does not choose an Agent or authorize access"),
    );
  });

  it("refreshes server names without disturbing other row settings", async () => {
    const snapshot = createSnapshot();
    snapshot.messaging.discord.botToken = {
      configured: true,
      source: "keychain",
      writable: true,
    };
    snapshot.messaging.discord.authorizedGuilds.value = [
      {
        id: "1480556454498009353",
        displayName: "stale-name",
        responseMode: "every_message",
      },
      { id: "1480556454498009354", displayName: "kept-name" },
    ];
    const settings = createSettingsState(snapshot);
    const resolveMessagingContact = vi.fn(async (request: { id: string }) =>
      request.id === "1480556454498009353"
        ? {
            status: "ok" as const,
            id: request.id,
            displayName: "resolved-name",
          }
        : { status: "not_found" as const, id: request.id });

    const { rerender } = render(
      <SettingsScreen
        desktopApi={{ resolveMessagingContact } as never}
        settings={settings}
        initialSection="messaging"
        onClose={() => undefined}
      />,
    );

    const discordHeader = screen.getByRole("button", { name: "Discord" });
    if (discordHeader.getAttribute("aria-expanded") !== "true") {
      fireEvent.click(discordHeader);
    }
    const discordControls = within(discordHeader.closest("section") as HTMLElement);

    fireEvent.click(
      discordControls.getByRole("button", { name: "Refresh server names" }),
    );

    await waitFor(() => {
      expect(settings.writeConfig).toHaveBeenCalled();
    });

    // Only the resolved row is renamed. The failed lookup keeps its stored
    // name, and every row keeps its ID, order, and response setting.
    expect(settings.writeConfig).toHaveBeenCalledWith({
      messaging: {
        discord: {
          authorizedGuilds: [
            {
              id: "1480556454498009353",
              displayName: "resolved-name",
              responseMode: "every_message",
            },
            { id: "1480556454498009354", displayName: "kept-name" },
          ],
        },
      },
    });
    expect(resolveMessagingContact).toHaveBeenCalledTimes(2);
    // One save for the whole pass, not one per resolved row.
    expect(settings.writeConfig).toHaveBeenCalledTimes(1);
    const summary =
      "Checked 2 IDs. Updated 1 name. 1 lookup failed and was left unchanged."
      + " No matching platform identity was found.";
    expect(await discordControls.findByText(summary)).toBeInTheDocument();

    // The real writeConfig resolves by replacing the snapshot, which hands the
    // list a brand-new `value` array. The summary has to survive that: it
    // reports the save that caused it, and it names the row that failed.
    const saved = createSnapshot();
    saved.messaging.discord.botToken = snapshot.messaging.discord.botToken;
    saved.messaging.discord.authorizedGuilds.value = [
      {
        id: "1480556454498009353",
        displayName: "resolved-name",
        responseMode: "every_message",
      },
      { id: "1480556454498009354", displayName: "kept-name" },
    ];
    rerender(
      <SettingsScreen
        desktopApi={{ resolveMessagingContact } as never}
        settings={{ ...settings, snapshot: saved }}
        initialSection="messaging"
        onClose={() => undefined}
      />,
    );

    expect(discordControls.getByText(summary)).toBeInTheDocument();
  });

  it("disables Discord mention modes until a bot identity can be resolved", () => {
    const settings = createSettingsState();

    render(
      <SettingsScreen
        settings={settings}
        initialSection="messaging"
        onClose={() => undefined}
      />,
    );

    const discordHeader = screen.getByRole("button", { name: "Discord" });
    if (discordHeader.getAttribute("aria-expanded") !== "true") {
      fireEvent.click(discordHeader);
    }
    const discordControls = within(discordHeader.closest("section") as HTMLElement);

    expect(
      discordControls.getByRole("radio", { name: "@ mention only" }),
    ).toBeDisabled();
    expect(
      discordControls.queryByText("Channel / Thread Response Overrides"),
    ).not.toBeInTheDocument();
  });

  it("shows a leftover Events API notice and persists Socket Mode", async () => {
    const snapshot = createSnapshot();
    snapshot.messaging.slack.inboundMode = { value: "events", source: "config" };
    const settings = createSettingsState(snapshot);

    render(
      <SettingsScreen
        settings={settings}
        initialSection="messaging"
        initialSubsection="slack"
        onClose={() => undefined}
      />,
    );

    expect(
      screen.getByText("Events API is not implemented. PwrAgent will use Socket Mode."),
    ).toBeInTheDocument();
    expect(screen.queryByRole("radio", { name: "Events API" })).not.toBeInTheDocument();
    await waitFor(() => {
      expect(settings.writeConfig).toHaveBeenCalledWith({
        messaging: {
          slack: {
            inboundMode: "socket",
          },
        },
      });
    });
  });

  it("sanitizes manually entered messaging display names before saving", async () => {
    const settings = createSettingsState();

    render(
      <SettingsScreen
        settings={settings}
        initialSection="messaging"
        initialSubsection="telegram"
        onClose={() => undefined}
      />,
    );

    fireEvent.click(screen.getAllByRole("button", { name: "Add" })[0]!);
    fireEvent.change(screen.getByLabelText("Authorized User IDs ID 1"), {
      target: { value: "8460800771" },
    });
    fireEvent.change(
      screen.getByLabelText("Authorized User IDs display name 1"),
      {
        target: {
          value: "<script>alert(1)</script>Harold\u202e",
        },
      },
    );
    fireEvent.blur(screen.getByLabelText("Authorized User IDs display name 1"));

    await waitFor(() => {
      expect(settings.writeConfig).toHaveBeenCalledWith({
        messaging: {
          telegram: {
            authorizedUserIds: [
              { id: "8460800771", displayName: "Harold" },
            ],
          },
        },
      });
    });
  });

  it("ignores stale lookup results after an authorized ID is removed", async () => {
    const snapshot = createSnapshot();
    const settings = createSettingsState({
      ...snapshot,
      messaging: {
        ...snapshot.messaging,
        telegram: {
          ...snapshot.messaging.telegram,
          authorizedUserIds: {
            value: [{ id: "8460800771", displayName: "" }],
            source: "config",
          },
        },
      },
    });
    let resolveLookup:
      | ((value: {
          status: "ok";
          id: string;
          displayName: string;
        }) => void)
      | undefined;
    const resolveMessagingContact = vi.fn(
      () =>
        new Promise<{
          status: "ok";
          id: string;
          displayName: string;
        }>((resolve) => {
          resolveLookup = resolve;
        }),
    );
    const desktopApi = {
      resolveMessagingContact,
    } as unknown as Parameters<typeof SettingsScreen>[0]["desktopApi"];

    render(
      <SettingsScreen
        desktopApi={desktopApi}
        settings={settings}
        initialSection="messaging"
        initialSubsection="telegram"
        onClose={() => undefined}
      />,
    );

    fireEvent.click(
      screen.getByRole("button", {
        name: "Lookup Authorized User IDs row 1",
      }),
    );

    await waitFor(() => {
      expect(resolveMessagingContact).toHaveBeenCalledWith({
        platform: "telegram",
        kind: "user",
        id: "8460800771",
      });
    });
    const removeButton = await screen.findByRole("button", {
      name: "Remove Authorized User IDs row 1",
    });
    expect(removeButton).toBeEnabled();
    fireEvent.click(removeButton);
    await waitFor(() => {
      expect(settings.writeConfig).toHaveBeenCalledWith({
        messaging: {
          telegram: {
            authorizedUserIds: [],
          },
        },
      });
    });

    const writeConfig = settings.writeConfig as ReturnType<typeof vi.fn>;
    const callsBeforeLookupResolution = writeConfig.mock.calls.length;
    await act(async () => {
      resolveLookup?.({
        status: "ok",
        id: "8460800771",
        displayName: "Harold (@fixtureuser)",
      });
    });

    expect(writeConfig).toHaveBeenCalledTimes(callsBeforeLookupResolution);
    expect(writeConfig).not.toHaveBeenCalledWith({
      messaging: {
        telegram: {
          authorizedUserIds: [
            { id: "8460800771", displayName: "Harold (@fixtureuser)" },
          ],
        },
      },
    });
  });

  it("surfaces invalid persisted messaging IDs with a Remove action", async () => {
    const snapshot = createSnapshot();
    const settings = createSettingsState({
      ...snapshot,
      messaging: {
        ...snapshot.messaging,
        telegram: {
          ...snapshot.messaging.telegram,
          authorizedUserIds: {
            value: [
              { id: "@fixtureuser", displayName: "Wrong person" },
              { id: "8460800771", displayName: "Harold" },
            ],
            source: "config",
          },
        },
      },
    });

    render(
      <SettingsScreen
        settings={settings}
        initialSection="messaging"
        initialSubsection="telegram"
        onClose={() => undefined}
      />,
    );

    expect(screen.getByText("@fixtureuser")).toBeInTheDocument();
    expect(screen.getByText(/That looks like a Telegram username/)).toBeInTheDocument();
    fireEvent.click(
      screen.getByRole("button", {
        name: "Remove Authorized User IDs row 1",
      }),
    );

    await waitFor(() => {
      expect(settings.writeConfig).toHaveBeenCalledWith({
        messaging: {
          telegram: {
            authorizedUserIds: [{ id: "8460800771", displayName: "Harold" }],
          },
        },
      });
    });
  });

  it("returns to the previous app surface", () => {
    const onClose = vi.fn();
    render(<SettingsScreen settings={createSettingsState()} onClose={onClose} />);

    fireEvent.click(screen.getByRole("button", { name: /Exit Settings/i }));

    expect(onClose).toHaveBeenCalledOnce();
  });

  it("manages PwrAgent profiles from Settings", async () => {
    let defaultProfile = "default";
    let profileNames = ["dev", "default", "scratch"];
    const listPwrAgentProfiles = vi.fn(async () => ({
      activeProfile: "dev",
      defaultProfile,
      profiles: profileNames.map((name) => ({
        name,
        displayName: name,
        lastUsed: name === "scratch" ? undefined : "2026-05-13T12:00:00.000Z",
        active: name === "dev",
        default: name === defaultProfile,
        profileDir: `/home/example/.pwragent/profiles/${name}`,
        canDelete: name !== "dev" && name !== "default",
        codexProfile: {
          name: name === "scratch" ? "work" : "",
          displayName: name === "scratch" ? "work" : "System default",
          codexHome:
            name === "scratch"
              ? "/home/example/.codex/profiles/work"
              : "/home/example/.codex",
          source: name === "scratch" ? "directory" : "default",
          exists: true,
          selected: true,
          hasAuthFile: true,
          hasConfigFile: name !== "scratch",
        },
      })),
    }));
    const setDefaultPwrAgentProfile = vi.fn(async ({ profile }: { profile: string }) => {
      defaultProfile = profile;
      return { profile };
    });
    const deletePwrAgentProfile = vi.fn(async ({ profile }: { profile: string }) => {
      profileNames = profileNames.filter((name) => name !== profile);
      if (defaultProfile === profile) defaultProfile = "default";
      return { deleted: true, profile };
    });
    const openPwrAgentProfile = vi.fn(async ({ profile }: { profile: string }) => ({
      opened: true,
      profile,
    }));
    const createPwrAgentProfile = vi.fn(async ({ profile }: { profile: string }) => {
      profileNames = [...profileNames, profile];
      return {
        profile,
        profileDir: `/home/example/.pwragent/profiles/${profile}`,
        created: true,
      };
    });
    const setPwrAgentProfileCodexProfile = vi.fn(
      async (request: { profile: string; codexProfile: string }) => request,
    );
    const desktopApi = {
      createPwrAgentProfile,
      deletePwrAgentProfile,
      listPwrAgentProfiles,
      openPwrAgentProfile,
      platform: "darwin",
      setDefaultPwrAgentProfile,
      setPwrAgentProfileCodexProfile,
    } as unknown as Parameters<typeof SettingsScreen>[0]["desktopApi"];

    const { container } = render(
      <SettingsScreen
        desktopApi={desktopApi}
        initialSection="profiles"
        settings={createSettingsState()}
      onClose={() => undefined}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Add profile" }));
    const createDialog = await screen.findByRole("dialog", {
      name: "Add PwrAgent profile",
    });
    expect(
      within(createDialog).getByRole("button", { name: "Add profile" }),
    ).not.toHaveClass("button--danger");
    fireEvent.change(
      within(createDialog).getByRole("textbox", {
        name: "PwrAgent profile name",
      }),
      { target: { value: "My Work" } },
    );
    expect(within(createDialog).getByText("my-work")).toBeInTheDocument();
    fireEvent.click(within(createDialog).getByRole("button", { name: "Add profile" }));
    await waitFor(() => {
      expect(createPwrAgentProfile).toHaveBeenCalledWith({ profile: "my-work" });
    });

    expect(await screen.findByText("scratch")).toBeInTheDocument();
    expect(
      screen.getByTitle("/home/example/.pwragent/profiles/dev"),
    ).toBeInTheDocument();

    const scratchRow = screen
      .getByText("scratch")
      .closest(".settings-profile-card") as HTMLElement;
    expect(
      within(scratchRow).getByRole("combobox", {
        name: "Codex auth profile for scratch",
      }),
    ).toHaveValue("work");
    fireEvent.change(
      within(scratchRow).getByRole("combobox", {
        name: "Codex auth profile for scratch",
      }),
      { target: { value: "" } },
    );
    await waitFor(() => {
      expect(setPwrAgentProfileCodexProfile).toHaveBeenCalledWith({
        profile: "scratch",
        codexProfile: "",
      });
    });

    fireEvent.click(within(scratchRow).getByRole("button", { name: "Use on startup" }));
    await waitFor(() => {
      expect(setDefaultPwrAgentProfile).toHaveBeenCalledWith({
        profile: "scratch",
      });
    });

    fireEvent.click(within(scratchRow).getByRole("button", { name: "Open" }));
    await waitFor(() => {
      expect(openPwrAgentProfile).toHaveBeenCalledWith({ profile: "scratch" });
    });

    fireEvent.click(within(scratchRow).getByRole("button", { name: "Delete" }));
    const dialog = await screen.findByRole("dialog", { name: "Delete profile?" });
    expect(
      within(dialog).getByRole("button", { name: "Move profile to Trash" }),
    ).toHaveClass("button--danger");
    expect(dialog).toHaveTextContent("Move scratch to Trash.");
    expect(dialog).toHaveTextContent("Close any other PwrAgent windows using this profile first.");
    expect(dialog).toHaveTextContent("Codex auth homes are not deleted.");
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Move profile to Trash" }),
    );

    await waitFor(() => {
      expect(deletePwrAgentProfile).toHaveBeenCalledWith({ profile: "scratch" });
    });
    await waitFor(() => {
      expect(container.querySelector(".settings-confirm-dialog")).toBeNull();
    });
  });

  it("uses shared PwrAgent profile state from the app shell", async () => {
    const setDefaultProfile = vi.fn(async () => undefined);
    render(
      <SettingsScreen
        initialSection="profiles"
        profiles={{
          activeProfile: "dev",
          createProfile: vi.fn(async () => undefined),
          defaultProfile: "default",
          deleteProfile: vi.fn(async () => undefined),
          loading: false,
          openProfile: vi.fn(async () => undefined),
          profiles: [
            {
              name: "dev",
              displayName: "dev",
              active: true,
              default: false,
              profileDir: "/home/example/.pwragent/profiles/dev",
              showInMenu: true,
              canDelete: false,
              codexProfile: {
                name: "",
                displayName: "System default",
                codexHome: "/home/example/.codex",
                source: "default",
                exists: true,
                selected: true,
                hasAuthFile: true,
                hasConfigFile: true,
              },
            },
            {
              name: "work",
              displayName: "work",
              active: false,
              default: false,
              profileDir: "/home/example/.pwragent/profiles/work",
              showInMenu: true,
              canDelete: true,
              codexProfile: {
                name: "",
                displayName: "System default",
                codexHome: "/home/example/.codex",
                source: "default",
                exists: true,
                selected: true,
                hasAuthFile: true,
                hasConfigFile: true,
              },
            },
          ],
          refresh: vi.fn(async () => undefined),
          reorderProfiles: vi.fn(async () => undefined),
          setCodexProfile: vi.fn(async () => undefined),
          setDefaultProfile,
          setShowInMenu: vi.fn(async () => undefined),
        }}
        settings={createSettingsState()}
      />,
    );

    // The path renders as a head + pinned tail pair for middle
    // truncation, so its text is split across two spans; the container
    // carries the untruncated value on `title`.
    const workRow = screen
      .getByTitle("/home/example/.pwragent/profiles/work")
      .closest(".settings-profile-card") as HTMLElement;
    fireEvent.click(within(workRow).getByRole("button", { name: "Use on startup" }));

    await waitFor(() => {
      expect(setDefaultProfile).toHaveBeenCalledWith("work");
    });
  });

  describe("Profiles menu order and visibility", () => {
    const profile = (
      name: string,
      options: { active?: boolean; showInMenu?: boolean; lastUsed?: string } = {},
    ) => ({
      name,
      displayName: name,
      active: options.active ?? false,
      default: false,
      lastUsed:
        "lastUsed" in options ? options.lastUsed : new Date().toISOString(),
      profileDir: `/home/example/.pwragent/profiles/${name}`,
      showInMenu: options.showInMenu ?? true,
      canDelete: !options.active,
      codexProfile: {
        name: "",
        displayName: "System default",
        codexHome: "/home/example/.codex",
        source: "default" as const,
        exists: true,
        selected: true,
        hasAuthFile: true,
        hasConfigFile: true,
      },
    });

    function renderProfiles(options: {
      profiles: ReturnType<typeof profile>[];
      reorderProfiles?: (order: string[]) => Promise<void>;
      setShowInMenu?: (name: string, showInMenu: boolean) => Promise<void>;
      profileCreateRequested?: boolean;
      onProfileCreateRequestHandled?: () => void;
    }) {
      return render(
        <SettingsScreen
          initialSection="profiles"
          profileCreateRequested={options.profileCreateRequested}
          profiles={{
            activeProfile: "dev",
            createProfile: vi.fn(async () => undefined),
            defaultProfile: "dev",
            deleteProfile: vi.fn(async () => undefined),
            loading: false,
            openProfile: vi.fn(async () => undefined),
            profiles: options.profiles,
            refresh: vi.fn(async () => undefined),
            reorderProfiles:
              options.reorderProfiles ?? vi.fn(async () => undefined),
            setCodexProfile: vi.fn(async () => undefined),
            setDefaultProfile: vi.fn(async () => undefined),
            setShowInMenu: options.setShowInMenu ?? vi.fn(async () => undefined),
          }}
          settings={createSettingsState()}
          onProfileCreateRequestHandled={options.onProfileCreateRequestHandled}
        />,
      );
    }

    const card = (name: string) =>
      document.querySelector(
        `.settings-profile-card[data-profile-name="${name}"]`,
      ) as HTMLElement;

    it("shows each shown profile's menu shortcut, and none for a hidden one", () => {
      renderProfiles({
        profiles: [
          profile("dev", { active: true }),
          profile("scratch", { showInMenu: false }),
          profile("work"),
        ],
      });

      // No desktop bridge in jsdom, so the shortcut renders in its
      // Windows/Linux form.
      expect(
        within(card("dev")).getByRole("img", {
          name: "Profiles menu shortcut Ctrl+1",
        }),
      ).toBeInTheDocument();
      expect(
        within(card("scratch")).queryByRole("img", { name: /shortcut/ }),
      ).toBeNull();
      expect(
        within(card("work")).getByRole("img", {
          name: "Profiles menu shortcut Ctrl+2",
        }),
      ).toBeInTheDocument();
      expect(
        screen.getByRole("switch", { name: "Show scratch in the Profiles menu" }),
      ).toHaveAttribute("aria-checked", "false");
    });

    it("omits menu shortcuts on stale profiles not opened within 14 days", () => {
      const staleIso = new Date(
        Date.now() - 21 * 24 * 60 * 60 * 1000,
      ).toISOString();
      renderProfiles({
        profiles: [
          profile("dev", { active: true, lastUsed: staleIso }),
          profile("old", { lastUsed: staleIso }),
          profile("work"),
        ],
      });

      expect(
        within(card("dev")).getByRole("img", {
          name: "Profiles menu shortcut Ctrl+1",
        }),
      ).toBeInTheDocument();
      expect(
        within(card("old")).queryByRole("img", { name: /shortcut/ }),
      ).toBeNull();
      expect(
        within(card("work")).getByRole("img", {
          name: "Profiles menu shortcut Ctrl+2",
        }),
      ).toBeInTheDocument();
    });

    it("switches a profile out of the Profiles menu", async () => {
      const setShowInMenu = vi.fn(async () => undefined);
      renderProfiles({
        profiles: [profile("dev", { active: true }), profile("work")],
        setShowInMenu,
      });

      fireEvent.click(
        screen.getByRole("switch", { name: "Show work in the Profiles menu" }),
      );

      await waitFor(() => {
        expect(setShowInMenu).toHaveBeenCalledWith("work", false);
      });
    });

    it("moves a profile with the arrow keys on its grip and announces it", async () => {
      const reorderProfiles = vi.fn(async (_order: string[]) => undefined);
      renderProfiles({
        profiles: [
          profile("dev", { active: true }),
          profile("work"),
          profile("alpha"),
        ],
        reorderProfiles,
      });
      const grip = screen.getByRole("button", {
        name: "Move dev. Use the up and down arrow keys.",
      });
      grip.focus();

      // Already first: nothing to send.
      fireEvent.keyDown(grip, { key: "ArrowUp" });
      expect(reorderProfiles).not.toHaveBeenCalled();

      fireEvent.keyDown(grip, { key: "ArrowDown" });

      await waitFor(() => {
        expect(reorderProfiles).toHaveBeenCalledWith(["work", "dev", "alpha"]);
      });
      expect(screen.getByRole("status")).toHaveTextContent(
        "dev moved to position 2 of 3.",
      );
    });

    it("drops a dragged profile above the card it lands on", async () => {
      const reorderProfiles = vi.fn(async (_order: string[]) => undefined);
      renderProfiles({
        profiles: [
          profile("dev", { active: true }),
          profile("work"),
          profile("alpha"),
        ],
        reorderProfiles,
      });
      const dataTransfer = {
        dropEffect: "none",
        effectAllowed: "all",
        setData: vi.fn(),
        setDragImage: vi.fn(),
      };
      const target = card("work");
      target.getBoundingClientRect = () =>
        ({ top: 100, height: 40, bottom: 140, left: 0, right: 0, width: 0 }) as DOMRect;

      fireEvent.dragStart(
        screen.getByRole("button", {
          name: "Move alpha. Use the up and down arrow keys.",
        }),
        { dataTransfer },
      );
      // jsdom has no DragEvent, so an init dict's clientY never reaches the
      // handler; set it on the event itself.
      const pointerEvent = (event: Event) => {
        Object.defineProperty(event, "clientY", { value: 105 });
        return event;
      };
      fireEvent(target, pointerEvent(createEvent.dragOver(target, { dataTransfer })));
      expect(target).toHaveClass("is-drop-before");
      fireEvent(target, pointerEvent(createEvent.drop(target, { dataTransfer })));

      await waitFor(() => {
        expect(reorderProfiles).toHaveBeenCalledWith(["dev", "alpha", "work"]);
      });
      expect(target).not.toHaveClass("is-drop-before");
    });

    it("offers no grip when there is only one profile to order", () => {
      renderProfiles({ profiles: [profile("dev", { active: true })] });

      expect(screen.queryByRole("button", { name: /^Move dev/ })).toBeNull();
    });

    it("opens the create form when Profiles → New Profile… asks, once", async () => {
      const onProfileCreateRequestHandled = vi.fn();
      renderProfiles({
        profiles: [profile("dev", { active: true })],
        profileCreateRequested: true,
        onProfileCreateRequestHandled,
      });

      expect(
        await screen.findByRole("dialog", { name: "Add PwrAgent profile" }),
      ).toBeInTheDocument();
      expect(onProfileCreateRequestHandled).toHaveBeenCalledOnce();
    });
  });

  it("keeps the profile dialogs keyboard-contained and returns focus to what opened them", async () => {
    const profile = (name: string, active: boolean) => ({
      name,
      displayName: name,
      active,
      default: false,
      profileDir: `/home/example/.pwragent/profiles/${name}`,
      showInMenu: true,
      canDelete: !active,
      codexProfile: {
        name: "",
        displayName: "System default",
        codexHome: "/home/example/.codex",
        source: "default" as const,
        exists: true,
        selected: true,
        hasAuthFile: true,
        hasConfigFile: true,
      },
    });
    render(
      <SettingsScreen
        initialSection="profiles"
        profiles={{
          activeProfile: "dev",
          createProfile: vi.fn(async () => undefined),
          defaultProfile: "default",
          deleteProfile: vi.fn(async () => undefined),
          loading: false,
          openProfile: vi.fn(async () => undefined),
          profiles: [profile("dev", true), profile("work", false)],
          refresh: vi.fn(async () => undefined),
          reorderProfiles: vi.fn(async () => undefined),
          setCodexProfile: vi.fn(async () => undefined),
          setDefaultProfile: vi.fn(async () => undefined),
          setShowInMenu: vi.fn(async () => undefined),
        }}
        settings={createSettingsState()}
      />,
    );
    const openFrom = (button: HTMLElement) => {
      button.focus();
      act(() => button.click());
    };

    const addProfile = screen.getByRole("button", { name: "Add profile" });
    openFrom(addProfile);
    const createDialog = screen.getByRole("dialog", { name: "Add PwrAgent profile" });
    expect(document.activeElement).toBe(
      within(createDialog).getByRole("textbox", { name: "PwrAgent profile name" }),
    );
    expect(tabEscapes(createDialog)).toEqual({ forward: [], backward: [] });
    pressEscape();
    expect(createDialog).not.toBeInTheDocument();
    expect(document.activeElement).toBe(addProfile);

    const workRow = screen
      .getByTitle("/home/example/.pwragent/profiles/work")
      .closest(".settings-profile-card") as HTMLElement;
    const deleteButton = within(workRow).getByRole("button", { name: "Delete" });
    openFrom(deleteButton);
    const deleteDialog = screen.getByRole("dialog", { name: "Delete profile?" });
    expect(document.activeElement).toBe(
      within(deleteDialog).getByRole("button", { name: "Cancel" }),
    );
    expect(tabEscapes(deleteDialog)).toEqual({ forward: [], backward: [] });
    pressEscape();
    expect(deleteDialog).not.toBeInTheDocument();
    expect(document.activeElement).toBe(deleteButton);
  });

  it("renders About license attribution and opens bundled notices", async () => {
    const openChangelogWindow = vi.fn(async () => undefined);
    const openThirdPartyNoticesWindow = vi.fn(async () => undefined);
    const readLicenseDocument = vi.fn(async (kind: string) => ({
      kind,
      title: kind === "license" ? "MIT License" : "Third-Party Notices",
      content:
        kind === "license"
          ? "MIT License\n\nPermission is hereby granted."
          : "PwrAgent Third-Party Notices\n\nreact@19.2.5",
    }));
    const desktopApi = {
      readAppMetadata: vi.fn(async () => ({
        applicationName: "PwrAgent",
        applicationVersion: "1.0.0-alpha.8",
        copyright: "Copyright © 2026 PwrDrvr LLC.",
        homepage: "https://pwragent.ai",
        documentationUrl: "https://pwragent.ai/docs/",
        electronVersion: "41.2.1",
        chromeVersion: "142.0.0.0",
        nodeVersion: "24.0.0",
      })),
      openChangelogWindow,
      openThirdPartyNoticesWindow,
      readLicenseDocument,
    } as unknown as Parameters<typeof SettingsScreen>[0]["desktopApi"];

    render(
      <SettingsScreen
        desktopApi={desktopApi}
        initialSection="about"
        settings={createSettingsState()}
        onClose={() => undefined}
      />,
    );

    expect(await screen.findByText("PwrAgent is licensed under MIT.")).toBeInTheDocument();
    expect(screen.getByText("https://pwragent.ai")).toBeInTheDocument();
    expect(screen.getByText("https://pwragent.ai/docs/")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Open changelog" }));
    expect(openChangelogWindow).toHaveBeenCalledOnce();

    fireEvent.click(screen.getByRole("button", { name: "Third-party notices" }));
    expect(openThirdPartyNoticesWindow).toHaveBeenCalledOnce();

    fireEvent.click(screen.getByRole("button", { name: "View MIT license" }));

    await waitFor(() => {
      expect(readLicenseDocument).toHaveBeenCalledWith("license");
    });
    expect(await screen.findByLabelText("MIT License")).toHaveTextContent(
      "Permission is hereby granted.",
    );
  });

  it("links About's version and changelog rows to the published release page", async () => {
    // Settings → About names the running version twice — in the Build table
    // and beside the bundled changelog — and neither could reach what is in
    // it. The changelog ships INSIDE this build, so it is the one thing that
    // structurally cannot describe a newer one.
    const openWindow = vi.fn();
    vi.stubGlobal("open", openWindow);
    const desktopApi = {
      readAppMetadata: vi.fn(async () => ({
        applicationName: "PwrAgent",
        applicationVersion: "1.0.6",
        copyright: "Copyright © 2026 PwrDrvr LLC.",
        homepage: "https://pwragent.ai",
        documentationUrl: "https://pwragent.ai/docs/",
        electronVersion: "41.2.1",
        chromeVersion: "142.0.0.0",
        nodeVersion: "24.0.0",
      })),
      openChangelogWindow: vi.fn(async () => undefined),
    } as unknown as Parameters<typeof SettingsScreen>[0]["desktopApi"];

    render(
      <SettingsScreen
        desktopApi={desktopApi}
        initialSection="about"
        settings={createSettingsState()}
        onClose={() => undefined}
      />,
    );

    // The Build table's row, named for the version it sits beside. Awaited
    // first: About renders "Loading…" until its metadata read settles, and
    // every assertion below needs the settled page.
    fireEvent.click(
      await screen.findByRole("button", {
        name: "Release notes for this build, v1.0.6",
      }),
    );

    // There is one place to check for an update, and it is Settings →
    // Updates. About carried a second button that answered the same
    // question in its own wording, which PwrGit and PwrSnap both do
    // without.
    expect(
      screen.queryByRole("button", { name: /check for update/i }),
    ).toBeNull();
    // And the Changelog section's, named to mirror "Open changelog" — the
    // two buttons there do neighboring jobs and differ only in which copy
    // of the notes they open.
    fireEvent.click(
      screen.getByRole("button", { name: "Open release notes" }),
    );

    expect(openWindow).toHaveBeenCalledTimes(2);
    for (const call of openWindow.mock.calls) {
      expect(call).toEqual([
        "https://github.com/pwrdrvr/PwrAgent/releases/tag/v1.0.6",
        "_blank",
        "noopener,noreferrer",
      ]);
    }
    vi.unstubAllGlobals();
  });

  it("links the Updates status line to the version that line names", async () => {
    const openWindow = vi.fn();
    vi.stubGlobal("open", openWindow);
    const desktopApi = {
      checkForAppUpdates: vi.fn(async () => ({
        status: "available" as const,
        version: "1.1.0-beta.1",
      })),
      readAppUpdateReleaseVersions: vi.fn(async () => ({
        fetchedAt: 1,
        stable: {
          latest: { version: "v1.0.6" },
          prerelease: { version: "v1.0.6" },
        },
        beta: {
          latest: { version: "v1.1.0-beta.1" },
          prerelease: { version: "v1.1.0-alpha.5" },
        },
      })),
    } as unknown as Parameters<typeof SettingsScreen>[0]["desktopApi"];

    render(
      <SettingsScreen
        initialSection="updates"
        desktopApi={desktopApi}
        settings={createSettingsState()}
        onClose={() => undefined}
      />,
    );

    // Before the check there is no status sentence, so nothing to link.
    expect(
      screen.queryByRole("button", { name: /^Release notes for v1\.1\.0-beta/ }),
    ).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Check for Update" }));
    expect(
      await screen.findByText(/Update available: v1\.1\.0-beta\.1/),
    ).toBeInTheDocument();

    fireEvent.click(
      screen.getByRole("button", { name: "Release notes for v1.1.0-beta.1" }),
    );
    expect(openWindow).toHaveBeenCalledWith(
      "https://github.com/pwrdrvr/PwrAgent/releases/tag/v1.1.0-beta.1",
      "_blank",
      "noopener,noreferrer",
    );
    vi.unstubAllGlobals();
  });

  it("names the downloaded row's link apart from the status line's", async () => {
    // Both can be on screen naming the same version, and two controls with
    // one accessible name are not a usable list.
    const openWindow = vi.fn();
    vi.stubGlobal("open", openWindow);
    const desktopApi = {
      readAppUpdateStatus: vi.fn(async () => ({
        status: "downloaded" as const,
        version: "1.1.0-beta.1",
      })),
      checkForAppUpdates: vi.fn(async () => ({
        status: "downloaded" as const,
        version: "1.1.0-beta.1",
      })),
    } as unknown as Parameters<typeof SettingsScreen>[0]["desktopApi"];

    render(
      <SettingsScreen
        initialSection="updates"
        desktopApi={desktopApi}
        settings={createSettingsState()}
        onClose={() => undefined}
      />,
    );

    fireEvent.click(
      await screen.findByRole("button", {
        name: "Release notes for the downloaded v1.1.0-beta.1",
      }),
    );
    expect(openWindow).toHaveBeenCalledWith(
      "https://github.com/pwrdrvr/PwrAgent/releases/tag/v1.1.0-beta.1",
      "_blank",
      "noopener,noreferrer",
    );

    fireEvent.click(screen.getByRole("button", { name: "Check for Update" }));
    // Now the status line names it too, and the two names stay distinct —
    // an exact-name query resolving proves there is no collision.
    expect(
      await screen.findByRole("button", {
        name: "Release notes for v1.1.0-beta.1",
      }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", {
        name: "Release notes for the downloaded v1.1.0-beta.1",
      }),
    ).toBeInTheDocument();
    vi.unstubAllGlobals();
  });

  it("renders the chrome with brand in the nav masthead and breadcrumb + MessagingStatusBar in the right-pane title bar", async () => {
    // Lock the new chrome contract: brand sits in the LEFT nav's
    // `__masthead` (mirrors `.sidebar__masthead` on the main app
    // screen). Right-pane title bar (`.settings-titlebar`) carries
    // breadcrumb + MessagingStatusBar but NO brand. The previous
    // "duplicate brand + giant tangerine 'Settings' h1" mini-shell
    // is gone. Stub the platform-status hook so MessagingStatusBar
    // has at least one platform to render.
    const desktopApi = {
      getMessagingPlatformStatuses: vi.fn(async () => [
        {
          platform: "slack" as const,
          health: "enabled" as const,
          changedAt: 0,
        },
      ]),
    } as unknown as Parameters<typeof SettingsScreen>[0]["desktopApi"];

    const { container } = render(
      <SettingsScreen
        desktopApi={desktopApi}
        settings={createSettingsState()}
        onClose={() => undefined}
      />,
    );

    // Old `.settings-header` is gone; new `.settings-titlebar` is in.
    expect(container.querySelector(".settings-titlebar")).not.toBeNull();
    expect(container.querySelector(".settings-header")).toBeNull();

    // Brand lives in the nav masthead (left column), NOT inside the
    // title bar. Brand text + accent split.
    const brandAccent = container.querySelector(
      ".settings-nav__brand-accent",
    );
    expect(brandAccent).not.toBeNull();
    expect(brandAccent?.closest(".settings-nav__masthead")).not.toBeNull();
    expect(brandAccent?.closest(".settings-titlebar")).toBeNull();

    // The 34px tangerine "Settings" h1 from the old chrome is gone.
    // Each pane now renders its own per-pane head (eyebrow + 22px h1
    // + helper paragraph) per the v2 design — but that h1 lives in
    // `.settings-content`, NEVER in the title-bar strip.
    const headings = screen.queryAllByRole("heading", { level: 1 });
    for (const heading of headings) {
      expect(heading.closest(".settings-titlebar")).toBeNull();
    }

    // MessagingStatusBar is mounted in the title-bar strip's actions
    // slot; wait for the async platform-status hook to resolve.
    await waitFor(() => {
      const bar = container.querySelector(".messaging-status-bar");
      expect(bar).not.toBeNull();
      // Specifically inside the title-bar strip, not the nav.
      expect(bar?.closest(".settings-titlebar")).not.toBeNull();
      expect(bar?.querySelector("img")).not.toBeNull();
      expect(bar?.querySelector(".messaging-status-chip__fallback")).toBeNull();
    });
  });

  it("shows the active section's label in the breadcrumb's current slot", () => {
    render(
      <SettingsScreen
        settings={createSettingsState()}
        initialSection="messaging"
        onClose={() => undefined}
      />,
    );

    const current = document.querySelector(".settings-titlebar__current");
    expect(current).not.toBeNull();
    expect(current?.textContent).toBe("Messaging");
  });

  it("fires onOpenMessagingActivity from the title-bar messaging popover", async () => {
    // Activity is its own top-level mainView, NOT a settings section,
    // so a chip click in the Settings title-bar strip delegates to
    // App.tsx via this callback. The App-level handler closes the
    // Settings overlay and opens the Messaging Activity overlay.
    const desktopApi = {
      getMessagingPlatformStatuses: vi.fn(async () => [
        {
          platform: "telegram" as const,
          health: "enabled" as const,
          changedAt: 0,
        },
      ]),
    } as unknown as Parameters<typeof SettingsScreen>[0]["desktopApi"];
    const onOpenMessagingActivity = vi.fn();

    render(
      <SettingsScreen
        desktopApi={desktopApi}
        settings={createSettingsState()}
        onClose={() => undefined}
        onOpenMessagingActivity={onOpenMessagingActivity}
      />,
    );

    const chip = await screen.findByRole("button", { name: /Telegram/i });
    fireEvent.click(chip);
    fireEvent.click(
      await screen.findByRole("button", { name: "Open Messaging Activity" }),
    );

    await waitFor(() => {
      expect(onOpenMessagingActivity).toHaveBeenCalledWith(undefined);
    });
    // The breadcrumb stays on whatever section was active — chip
    // clicks no longer mutate the section selection.
    const current = document.querySelector(".settings-titlebar__current");
    expect(current?.textContent).not.toBe("Messaging activity");
  });

  it("opens the Messaging section from the title-bar popover gear", async () => {
    const desktopApi = {
      getMessagingPlatformStatuses: vi.fn(async () => [
        {
          platform: "telegram" as const,
          health: "enabled" as const,
          changedAt: 0,
        },
      ]),
    } as unknown as Parameters<typeof SettingsScreen>[0]["desktopApi"];

    render(
      <SettingsScreen
        desktopApi={desktopApi}
        settings={createSettingsState()}
        onClose={() => undefined}
      />,
    );

    fireEvent.click(await screen.findByRole("button", { name: /Telegram/i }));
    fireEvent.click(
      await screen.findByRole("button", { name: "Open Messaging Settings" }),
    );

    await waitFor(() => {
      expect(document.querySelector(".settings-titlebar__current")).toHaveTextContent(
        "Messaging",
      );
    });
    expect(
      screen.getByRole("button", { name: "Messaging" }),
    ).toHaveAttribute("aria-current", "page");
  });

  it("keeps Exit, the category headings, and section order in the settings nav", () => {
    // Regression lock for the design contract: Exit Settings lives
    // INSIDE `.settings-nav` (left column), not inside the title-bar
    // strip. Two prior attempts in this branch put it in the strip
    // and were reset.
    render(
      <SettingsScreen
        settings={createSettingsState()}
        onClose={() => undefined}
      />,
    );

    const exit = screen.getByRole("button", { name: /Exit Settings/i });
    expect(exit.closest(".settings-nav")).not.toBeNull();
    expect(exit.closest(".settings-titlebar")).toBeNull();
    expect(exit).toHaveClass("settings-nav__exit");

    const labels = Array.from(
      document.querySelectorAll(".settings-nav__group-label"),
    ).map((label) => label.textContent);
    expect(labels).toEqual([
      "App",
      "Agents",
      "Projects",
      "Threads",
      "Remote Access",
      "Support",
    ]);

    const nav = screen.getByRole("navigation", { name: "Settings sections" });
    // Caret toggles sit beside the group labels and sub-items live in
    // collapsed sublists; the order contract is about section labels.
    const buttons = Array.from(
      nav.querySelectorAll(".settings-nav__exit, .settings-nav__button"),
    ).map((button) => button.textContent);
    expect(buttons).toEqual([
      "← Exit Settings",
      "General",
      "Keyboard",
      "Saved Prompts",
      "Updates",
      "Applications",
      "Network & Proxy",
      "Profiles",
      "AI Providers",
      "Plugins & MCPs",
      "Agent Presets",
      "Usage & Pricing",
      "Git",
      "Worktrees",
      "Environments",
      "Factory",
      "Thread Management",
      "Archived Threads",
      "Messaging",
      "Access Control",
      "Federation",
      "Experimental",
      "Troubleshooting",
      "About",
    ]);
    // The five group sections expand; every other row keeps the caret
    // gutter so labels stay aligned. Git joined them when its Git /
    // GitHub / GitLab children landed, and Federation when its pane grew
    // long enough to need section jumps.
    const caretLabels = Array.from(
      nav.querySelectorAll(".settings-nav__caret"),
    ).map((button) => button.getAttribute("aria-label"));
    expect(caretLabels).toEqual([
      "Expand AI Providers",
      "Expand Plugins & MCPs",
      "Expand Git",
      "Expand Messaging",
      "Expand Federation",
    ]);
    // Collapsed sublists keep their children out of the accessibility
    // tree — MCP Gateway only appears once Plugins expands.
    expect(
      within(nav).queryByRole("button", { name: "MCP Gateway" }),
    ).not.toBeInTheDocument();
    fireEvent.click(
      within(nav).getByRole("button", { name: "Expand Plugins & MCPs" }),
    );
    expect(
      within(nav).getByRole("button", { name: "MCP Gateway" }),
    ).toBeInTheDocument();
    // Category headings replaced the one unlabeled divider.
    expect(within(nav).queryByRole("separator")).not.toBeInTheDocument();
  });

  /**
   * The release controls used to be the largest card on Settings -> General,
   * a page otherwise made of one-line toggles. PwrGit and PwrSnap each give
   * Updates its own nav row; this locks PwrAgent to the same shape, in both
   * directions — the row exists AND General no longer carries the card.
   */
  it("gives Updates its own nav row instead of a card inside General", async () => {
    const desktopApi = {
      readAppUpdateReleaseVersions: vi.fn(async () => ({
        fetchedAt: 1,
        stable: {
          latest: { version: "v1.0.0" },
          prerelease: { version: "v1.0.0-beta.7" },
        },
        beta: {
          latest: { version: "v1.1.0-beta.2" },
          prerelease: { version: "v1.1.0-alpha.7" },
        },
      })),
    } as unknown as Parameters<typeof SettingsScreen>[0]["desktopApi"];
    render(
      <SettingsScreen
        desktopApi={desktopApi}
        settings={createSettingsState()}
        onClose={() => undefined}
      />,
    );

    // General opens first and holds none of it.
    expect(
      screen.getByRole("heading", { name: "General settings" }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Release channel" })).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Check for Update" }),
    ).toBeNull();

    const nav = screen.getByRole("navigation", { name: "Settings sections" });
    fireEvent.click(within(nav).getByRole("button", { name: "Updates" }));

    expect(within(nav).getByRole("button", { name: "Updates" })).toHaveAttribute(
      "aria-current",
      "page",
    );
    expect(
      screen.getByRole("region", { name: "Update settings" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("heading", { name: "Release channel" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Check for Update" }),
    ).toBeInTheDocument();
    expect(
      await screen.findByRole("radio", { name: "Stable Latest — v1.0.0" }),
    ).toHaveAttribute("aria-checked", "true");
  });

  /**
   * Plugins used to have one child, "MCPs", for a pane holding two very
   * different lists: connections PwrAgent manages for every thread, and
   * servers Codex manages for Codex threads alone. Each now has its own child,
   * and each child jumps to its own section.
   */
  it("splits Plugins into a child per MCP section and jumps to each", () => {
    render(
      <SettingsScreen
        settings={createSettingsState()}
        onClose={() => undefined}
      />,
    );
    const nav = screen.getByRole("navigation", { name: "Settings sections" });
    fireEvent.click(
      within(nav).getByRole("button", { name: "Expand Plugins & MCPs" }),
    );
    const sublist = document.getElementById("settings-nav-sublist-plugins")!;
    expect(
      Array.from(sublist.querySelectorAll(".settings-nav__sublabel")).map(
        (label) => label.textContent,
      ),
    ).toEqual(["MCP Gateway", "Codex MCPs"]);

    const sectionHeader = (sectionId: string) =>
      document.querySelector(
        `[aria-controls="settings-section-plugins-${sectionId}-body"]`,
      );
    fireEvent.click(within(nav).getByRole("button", { name: "Codex MCPs" }));
    expect(document.activeElement).toBe(sectionHeader("mcp-servers"));
    expect(
      within(nav).getByRole("button", { name: "Codex MCPs" }),
    ).toHaveAttribute("aria-current", "page");

    fireEvent.click(within(nav).getByRole("button", { name: "MCP Gateway" }));
    expect(document.activeElement).toBe(
      sectionHeader("managed-mcp-connections"),
    );
    expect(
      within(nav).getByRole("button", { name: "MCP Gateway" }),
    ).toHaveAttribute("aria-current", "page");
    expect(
      within(nav).getByRole("button", { name: "Codex MCPs" }),
    ).not.toHaveAttribute("aria-current");
  });

  it("keeps a bare Plugins route on a child, not the parent row", () => {
    render(
      <SettingsScreen
        settings={createSettingsState()}
        onClose={() => undefined}
      />,
    );
    const nav = screen.getByRole("navigation", { name: "Settings sections" });
    fireEvent.click(
      within(nav).getByRole("button", { name: "Expand Plugins & MCPs" }),
    );
    fireEvent.click(within(nav).getByRole("button", { name: "Plugins & MCPs" }));

    // The pane opens at the gateway section, so that child holds the marker
    // -- the contract Plugins has always had, with two children now.
    expect(
      within(nav).getByRole("button", { name: "MCP Gateway" }),
    ).toHaveAttribute("aria-current", "page");
    expect(
      within(nav).getByRole("button", { name: "Plugins & MCPs" }),
    ).not.toHaveAttribute("aria-current");
  });

  it("offers the Codex MCPs child only when there is a Codex to report", () => {
    const snapshot = createSnapshot();
    const settings = createSettingsState({
      ...snapshot,
      models: {
        ...snapshot.models,
        codex: {
          ...snapshot.models.codex,
          discovery: {
            ...snapshot.models.codex.discovery,
            selectedCommand: undefined,
          },
        },
      },
    });
    render(<SettingsScreen settings={settings} onClose={() => undefined} />);
    const nav = screen.getByRole("navigation", { name: "Settings sections" });
    fireEvent.click(
      within(nav).getByRole("button", { name: "Expand Plugins & MCPs" }),
    );

    expect(
      within(nav).getByRole("button", { name: "MCP Gateway" }),
    ).toBeInTheDocument();
    expect(
      within(nav).queryByRole("button", { name: "Codex MCPs" }),
    ).not.toBeInTheDocument();
  });

  it("routes the Messaging nav's Routes child to the hub's Routes section", () => {
    render(
      <SettingsScreen
        settings={createSettingsState()}
        onClose={() => undefined}
      />,
    );

    const nav = screen.getByRole("navigation", { name: "Settings sections" });
    fireEvent.click(
      within(nav).getByRole("button", { name: "Expand Messaging" }),
    );
    // Routes leads the children, in the order the hub itself reads.
    expect(
      Array.from(nav.querySelectorAll(".settings-nav__sublabel")).map(
        (label) => label.textContent,
      ),
    ).toContain("Routes");

    fireEvent.click(within(nav).getByRole("button", { name: "Routes" }));
    // Its sub names no platform, so the hub stays rendered rather than
    // swapping to a focused platform screen.
    expect(
      screen.getByRole("region", { name: "Messaging settings" }),
    ).toBeInTheDocument();
    expect(
      within(nav).getByRole("button", { name: "Routes" }),
    ).toHaveAttribute("aria-current", "page");
  });

  it("jumps from a Federation nav child to its section", () => {
    render(
      <SettingsScreen
        settings={createSettingsState()}
        onClose={() => undefined}
      />,
    );
    const nav = screen.getByRole("navigation", { name: "Settings sections" });
    fireEvent.click(
      within(nav).getByRole("button", { name: "Expand Federation" }),
    );
    const sublist = nav.querySelector("#settings-nav-sublist-federation");
    expect(
      Array.from(sublist?.querySelectorAll(".settings-nav__sublabel") ?? []).map(
        (label) => label.textContent,
      ),
    ).toEqual([
      "Pairing",
      "PwrAgent Connect",
      "Tailscale",
      "Configuration",
      "Capabilities",
      "Resource checkouts",
      "Phone placement",
      "Encryption",
      "Connection",
      "Instances",
      "Outpost Proxies",
      "Activity",
    ]);

    fireEvent.click(within(nav).getByRole("button", { name: "PwrAgent Connect" }));
    expect(document.activeElement).toBe(
      document.querySelector('[aria-controls="settings-section-federation-connect-body"]'),
    );
    expect(
      within(nav).getByRole("button", { name: "PwrAgent Connect" }),
    ).toHaveAttribute("aria-current", "page");
    fireEvent.click(within(nav).getByRole("button", { name: "Phone placement" }));
    expect(document.activeElement).toBe(
      document.querySelector('[aria-controls="settings-section-federation-phone-placement-body"]'),
    );
    expect(
      within(nav).getByRole("button", { name: "Phone placement" }),
    ).toHaveAttribute("aria-current", "page");
    for (const sub of ["pairing", "configuration", "encryption", "connection", "instances", "activity", "tailscale"]) {
      expect(
        document.querySelector(`[aria-controls="settings-section-federation-${sub}-body"]`),
      ).not.toBeNull();
    }
  });

  it("keeps the pane scroll when a nav child jumps within the same page", () => {
    // Resetting to the top before the section scroll made every jump fly up
    // to the top of the pane and back down, even to the next section.
    render(
      <SettingsScreen
        settings={createSettingsState()}
        onClose={() => undefined}
      />,
    );
    const nav = screen.getByRole("navigation", { name: "Settings sections" });
    fireEvent.click(
      within(nav).getByRole("button", { name: "Expand Federation" }),
    );
    fireEvent.click(within(nav).getByRole("button", { name: "Tailscale" }));
    const content = document.querySelector(".settings-content") as HTMLElement;
    const writes: number[] = [];
    let top = 900;
    Object.defineProperty(content, "scrollTop", {
      configurable: true,
      get: () => top,
      set: (value: number) => {
        writes.push(value);
        top = value;
      },
    });

    fireEvent.click(
      within(nav).getByRole("button", { name: "PwrAgent Connect" }),
    );
    expect(writes).toEqual([]);

    // The pane's own label and a different page both start at the top.
    fireEvent.click(within(nav).getByRole("button", { name: "Federation" }));
    expect(writes).toEqual([0]);
    fireEvent.click(
      within(nav).getByRole("button", { name: "Expand AI Providers" }),
    );
    fireEvent.click(within(nav).getByRole("button", { name: "Codex" }));
    expect(writes).toEqual([0, 0]);
  });

  it.each([
    ["disabled", "Enter a pairing code", "Connect to another computer"],
    ["client", "Enter a pairing code", "Connect to another computer"],
    ["gateway", "Show a pairing code", "Pair a computer"],
  ] as const)("opens the guided pairing dialog from Tailscale in %s mode without changing settings", async (mode, actionName, dialogTitle) => {
    const snapshot = createSnapshot();
    snapshot.federation.mode = { value: mode, source: "config" };
    snapshot.federation.listenHost = { value: "0.0.0.0", source: "config" };
    const settings = createSettingsState(snapshot);
    const importFederationInvite = vi.fn();
    const generateFederationInvite = vi.fn();
    render(
      <SettingsScreen
        initialSection="federation"
        initialSubsection="tailscale"
        settings={settings}
        desktopApi={{
          importFederationInvite,
          generateFederationInvite,
          readFederationPairing: async () => ({ session: null }),
          listFederationPairCandidates: async () => ({
            candidates: [],
            offlineCount: 0,
            unavailable: { deviceState: "not-installed" },
          }),
          readFederationTailscaleStatus: async () => ({
            status: {
              installed: true,
              connected: true,
              deviceState: "running",
              platform: "darwin",
              tailnetIPv4: "100.64.0.9",
              serveConfigured: false,
              funnelConfigured: false,
              serve: { state: "off", funnel: false },
            },
          }),
        }}
      />,
    );
    const tailscaleSection = document.querySelector<HTMLElement>(
      ".tailscale-setup-panel",
    )!;
    const action = await within(tailscaleSection).findByRole("button", {
      name: actionName,
    });
    fireEvent.click(action);
    expect(
      await screen.findByRole("dialog", { name: dialogTitle }),
    ).toBeInTheDocument();
    expect(settings.writeConfig).not.toHaveBeenCalled();
    expect(importFederationInvite).not.toHaveBeenCalled();
    expect(generateFederationInvite).not.toHaveBeenCalled();
  });

  it("jumps to a Federation section again after visiting the pane's label", () => {
    render(
      <SettingsScreen
        settings={createSettingsState()}
        onClose={() => undefined}
      />,
    );
    const nav = screen.getByRole("navigation", { name: "Settings sections" });
    fireEvent.click(
      within(nav).getByRole("button", { name: "Expand Federation" }),
    );
    const connectHeader = () =>
      document.querySelector(
        '[aria-controls="settings-section-federation-connect-body"]',
      );

    fireEvent.click(
      within(nav).getByRole("button", { name: "PwrAgent Connect" }),
    );
    expect(document.activeElement).toBe(connectHeader());
    fireEvent.click(within(nav).getByRole("button", { name: "Federation" }));
    (document.activeElement as HTMLElement | null)?.blur();
    fireEvent.click(
      within(nav).getByRole("button", { name: "PwrAgent Connect" }),
    );
    expect(document.activeElement).toBe(connectHeader());
  });

  it("lands on the Routes section again after visiting a platform", () => {
    // Two focus mechanisms overlap here: the nav's `focusSectionId` request
    // and the stack's remembered-visit restore. A pane swap ends the last
    // request, so the return trip is a new one, and the restore would land
    // on Routes as well — pin it, because a refactor of either one alone
    // could silently drop it.
    render(
      <SettingsScreen
        settings={createSettingsState()}
        onClose={() => undefined}
      />,
    );
    const nav = screen.getByRole("navigation", { name: "Settings sections" });
    fireEvent.click(
      within(nav).getByRole("button", { name: "Expand Messaging" }),
    );
    const routesHeader = () =>
      document.querySelector(
        '[aria-controls="settings-section-messaging-routes-body"]',
      );

    fireEvent.click(within(nav).getByRole("button", { name: "Routes" }));
    expect(document.activeElement).toBe(routesHeader());

    fireEvent.click(within(nav).getByRole("button", { name: "Slack" }));
    fireEvent.click(within(nav).getByRole("button", { name: "Routes" }));
    expect(document.activeElement).toBe(routesHeader());
  });

  it("expands a nav group from the caret without navigating", () => {
    render(
      <SettingsScreen
        settings={createSettingsState()}
        onClose={() => undefined}
      />,
    );

    const nav = screen.getByRole("navigation", { name: "Settings sections" });
    const caret = within(nav).getByRole("button", {
      name: "Expand AI Providers",
    });
    fireEvent.click(caret);

    // Expanded, but still on General — the caret only discloses.
    expect(within(nav).getByRole("button", { name: "Codex" }))
      .toBeInTheDocument();
    expect(
      document.querySelector(".settings-titlebar__current")?.textContent,
    ).toBe("General");
    expect(within(nav).getByRole("button", { name: "General" }))
      .toHaveAttribute("aria-current", "page");

    fireEvent.click(
      within(nav).getByRole("button", { name: "Collapse AI Providers" }),
    );
    expect(
      within(nav).queryByRole("button", { name: "Codex" }),
    ).not.toBeInTheDocument();
  });

  it("navigates and expands together when a group label is clicked", () => {
    render(
      <SettingsScreen
        settings={createSettingsState()}
        onClose={() => undefined}
      />,
    );

    const nav = screen.getByRole("navigation", { name: "Settings sections" });
    fireEvent.click(within(nav).getByRole("button", { name: "Messaging" }));

    expect(within(nav).getByRole("button", { name: "Messaging" }))
      .toHaveAttribute("aria-current", "page");
    expect(within(nav).getByRole("button", { name: "Telegram" }))
      .toBeInTheDocument();
    expect(
      document.querySelector(".settings-titlebar__current")?.textContent,
    ).toBe("Messaging");
  });

  it("opens a focused provider screen and returns through the breadcrumb", () => {
    render(
      <SettingsScreen
        initialSection="models"
        settings={createSettingsState()}
        onClose={() => undefined}
      />,
    );

    const nav = screen.getByRole("navigation", { name: "Settings sections" });
    fireEvent.click(within(nav).getByRole("button", { name: "Codex" }));

    expect(within(nav).getByRole("button", { name: "Codex" }))
      .toHaveAttribute("aria-current", "page");
    expect(
      screen.getByRole("region", { name: "Codex provider settings" }),
    ).toBeInTheDocument();
    // The defaults cross-link keeps the hub's answer one click away.
    expect(
      screen.getByRole("note", { name: "New thread defaults summary" }),
    ).toBeInTheDocument();

    // Breadcrumb: Settings › AI Providers › Codex, with a clickable
    // parent crumb back to the hub.
    expect(
      document.querySelector(".settings-titlebar__current")?.textContent,
    ).toBe("Codex");
    const crumb = document.querySelector(".settings-titlebar__crumb");
    expect(crumb).toHaveTextContent("AI Providers");
    fireEvent.click(crumb as HTMLElement);
    expect(
      document.querySelector(".settings-titlebar__current")?.textContent,
    ).toBe("AI Providers");
    expect(
      screen.getByRole("region", { name: "Model settings" }),
    ).toBeInTheDocument();
  });

  it("returns to the models hub from a focused screen's Edit defaults action", () => {
    render(
      <SettingsScreen
        initialSection="models"
        initialSubsection="codex"
        settings={createSettingsState()}
        onClose={() => undefined}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Edit defaults" }));
    expect(
      screen.getByRole("region", { name: "Model settings" }),
    ).toBeInTheDocument();
    expect(
      document.querySelector(".settings-titlebar__current")?.textContent,
    ).toBe("AI Providers");
  });

  it("names the access default on a provider screen's defaults strip", async () => {
    const snapshot = createSnapshot();
    snapshot.models.providerDefaults = {
      claude: { reasoningEffortsByModel: {}, executionMode: "full-access" },
    };
    const desktopApi = {
      listAcpAgents: vi.fn(async () => ({ fetchedAt: 1000, entries: [] })),
      listBackends: vi.fn(async () => ({
        fetchedAt: 1000,
        backends: [{
          kind: "claude" as const,
          label: "Claude",
          available: true,
          methods: [],
          capabilities: {},
          executionModes: [],
          launchpadOptions: { models: [{ id: "opus", label: "Opus" }] },
        }],
      })),
    } as unknown as Parameters<typeof SettingsScreen>[0]["desktopApi"];

    const { rerender } = render(
      <SettingsScreen
        desktopApi={desktopApi}
        initialSection="models"
        initialSubsection="claude"
        settings={createSettingsState(snapshot)}
        onClose={() => undefined}
      />,
    );

    expect(await screen.findByText("Full Access")).toBeInTheDocument();
    expect(screen.queryByText(/Access access/)).not.toBeInTheDocument();

    const autoSnapshot = createSnapshot();
    autoSnapshot.models.providerDefaults = {
      claude: { reasoningEffortsByModel: {}, executionMode: "auto" },
    };
    rerender(
      <SettingsScreen
        desktopApi={desktopApi}
        initialSection="models"
        initialSubsection="claude"
        settings={createSettingsState(autoSnapshot)}
        onClose={() => undefined}
      />,
    );
    expect(await screen.findByText("Auto access")).toBeInTheDocument();
  });

  it("sorts Gemini CLI last and marks disabled providers off in the nav", async () => {
    const baseSnapshot = createSnapshot();
    const snapshot = createSnapshot({
      acpAgents: {
        ...baseSnapshot.acpAgents,
        gemini: { cliPath: { value: "", source: "default" }, enabled: false },
      },
    } as Partial<DesktopSettingsSnapshot>);
    const listAcpAgents = vi.fn(async () => ({
      fetchedAt: 1000,
      entries: [
        {
          backendId: "acp:gemini",
          registryId: "gemini",
          name: "Gemini CLI",
          authors: [],
          distributionKind: "local",
          distributionSource: "gemini --acp",
          installable: false,
          installed: true,
          installStatus: "installed",
          authStatus: "not-required",
          verificationStatus: "not-applicable",
        } satisfies AcpAgentSettingsEntry,
        {
          backendId: "acp:grok",
          registryId: "grok",
          name: "Grok",
          authors: [],
          distributionKind: "local",
          distributionSource: "/usr/bin/grok",
          installable: false,
          installed: true,
          installStatus: "installed",
          authStatus: "not-required",
          verificationStatus: "not-applicable",
        } satisfies AcpAgentSettingsEntry,
      ],
    }));

    render(
      <SettingsScreen
        desktopApi={{ listAcpAgents }}
        initialSection="models"
        settings={createSettingsState(snapshot)}
        onClose={() => undefined}
      />,
    );

    const nav = screen.getByRole("navigation", { name: "Settings sections" });
    await within(nav).findByRole("button", { name: /Gemini CLI/ });
    const subLabels = Array.from(
      nav.querySelectorAll("#settings-nav-sublist-models .settings-nav__sublabel"),
    ).map((label) => label.textContent);
    // Providers only: the Helper model row lives on the AI Providers page.
    expect(subLabels).toEqual([
      "Model providers",
      "Codex",
      "Claude",
      "Grok",
      "Gemini CLI",
      "Local decision model",
      "TypeSafe Jev",
      "OpenAI Decisions",
      "Audio transcription",
      "Embeddings",
      "API Keys",
    ]);
    const geminiButton = within(nav).getByRole("button", {
      name: /Gemini CLI/,
    });
    expect(
      geminiButton.querySelector(".settings-nav__subchip")?.textContent,
    ).toBe("off");
    expect(
      geminiButton.querySelector(".settings-nav__subdot--off"),
    ).not.toBeNull();
  });

  it("asks the local decision server before showing its nav row green", async () => {
    let answer: DecisionModelListing = { ok: false, detail: "Nothing answered.", unreachable: true };
    const listDecisionModels = vi.fn(async () => answer);
    const view = (settings: ReturnType<typeof createSettingsState>) => (
      <SettingsScreen
        initialSection="models"
        desktopApi={{ listDecisionModels }}
        settings={settings}
        onClose={() => undefined}
      />
    );
    const result = render(view(createSettingsState()));
    const nav = screen.getByRole("navigation", { name: "Settings sections" });
    const localRow = () => within(nav).getByRole("button", { name: /Local decision model/ });
    await waitFor(() => {
      expect(localRow().querySelector(".settings-nav__subchip")?.textContent).toBe("offline");
    });
    expect(localRow().querySelector(".settings-nav__subdot--ok")).toBeNull();
    expect(listDecisionModels).toHaveBeenCalledWith({ provider: "local" });

    // A server started at a new address answers, and the row turns green.
    answer = { ok: true, models: [{ id: "clef-flash" }] };
    const moved = createSnapshot();
    moved.models.decisionModels = { local: { endpoint: "http://127.0.0.1:9000" } };
    result.rerender(view(createSettingsState(moved)));
    await waitFor(() => {
      expect(localRow().querySelector(".settings-nav__subdot--ok")).not.toBeNull();
    });
    expect(localRow().querySelector(".settings-nav__subchip")).toBeNull();
  });

  it.each(["add", "key/ak_mathos01", "sharing/studio"])("keeps provider navigation for action %s", (action) => {
    render(
      <SettingsScreen
        initialSection="models"
        initialSubsection={`model-providers/${action}`}
        settings={createSettingsState()}
        onClose={() => undefined}
      />,
    );
    const nav = screen.getByRole("navigation", { name: "Settings sections" });
    expect(within(nav).getByRole("button", { name: /Model providers/ })).toHaveAttribute("aria-current", "page");
    expect(document.querySelector(".settings-titlebar__current")).toHaveTextContent("Model providers");
  });

  it("lists every AI provider in the nav under the same kind headings as the AI Providers page", () => {
    render(
      <SettingsScreen
        initialSection="models"
        settings={createSettingsState()}
        onClose={() => undefined}
      />,
    );

    const nav = screen.getByRole("navigation", { name: "Settings sections" });
    const sublist = nav.querySelector("#settings-nav-sublist-models");
    const navGroups = Array.from(
      sublist?.querySelectorAll<HTMLElement>(".settings-nav__subgroup") ?? [],
    ).map((group) => {
      // Each kind heading names its rows for a screen reader.
      const heading = group.querySelector(".settings-nav__subgroup-label");
      expect(group).toHaveAttribute("role", "group");
      expect(group.getAttribute("aria-labelledby")).toBe(heading?.id);
      return {
        kind: heading?.textContent,
        rows: Array.from(
          group.querySelectorAll(".settings-nav__sublabel"),
        ).map((label) => label.textContent),
      };
    });
    // No row sits outside a kind group.
    expect(
      sublist?.querySelectorAll(".settings-nav__subbutton").length,
    ).toBe(navGroups.flatMap((group) => group.rows).length);

    // Oracle: the AI Providers page's own index, read in document order.
    const index = screen.getByLabelText("Provider index");
    const pageGroups = Array.from(index.children).map((group) => {
      const heading = group.querySelector(".settings-index__kind");
      expect(group).toHaveAttribute("role", "group");
      expect(group.getAttribute("aria-labelledby")).toBe(heading?.id);
      return {
        kind: heading?.querySelector(".settings-index__kind-label")
          ?.textContent,
        rows: Array.from(
          group.querySelectorAll(".settings-index__name"),
        ).map((name) => name.textContent),
      };
    });
    // No page row sits outside a kind group either.
    expect(index.querySelectorAll(".settings-index__row").length)
      .toBe(pageGroups.flatMap((group) => group.rows).length);
    expect(navGroups).toEqual(pageGroups);
    expect(navGroups.map((group) => group.kind)).toEqual([
      "Third-party models",
      "Harnesses",
      "On this computer",
      "Direct API",
      "Credentials",
    ]);

    // A provider that needs a key says so without colour.
    const jev = within(nav).getByRole("button", { name: /TypeSafe Jev/ });
    expect(jev.querySelector(".settings-nav__subchip")?.textContent)
      .toBe("no key");
    expect(jev.querySelector(".settings-nav__subdot--off")).not.toBeNull();
    const local = within(nav).getByRole("button", {
      name: /Local decision model/,
    });
    // Valid settings alone do not make it green: no server has answered,
    // and this build cannot ask, so the row claims nothing.
    expect(local.querySelector(".settings-nav__subdot--ok")).toBeNull();
    expect(local.querySelector(".settings-nav__subchip")).toBeNull();

    // A kind row opens that provider's screen, as its Configure row does.
    fireEvent.click(jev);
    expect(within(nav).getByRole("button", { name: /TypeSafe Jev/ }))
      .toHaveAttribute("aria-current", "page");
    expect(
      document.querySelector(".settings-titlebar__current")?.textContent,
    ).toBe("TypeSafe Jev");
    fireEvent.click(
      within(nav).getByRole("button", { name: /OpenAI Decisions/ }),
    );
    expect(
      document.querySelector(".settings-titlebar__current")?.textContent,
    ).toBe("OpenAI Decisions");
    const transcription = within(nav).getByRole("button", { name: /Audio transcription/ });
    expect(transcription).toHaveTextContent("no key");
    fireEvent.click(transcription);
    expect(transcription).toHaveAttribute("aria-current", "page");
    expect(screen.getByRole("region", { name: "Audio transcription settings" })).toBeInTheDocument();
  });

  it("marks a keyed direct API provider ready and a refused local endpoint invalid in the nav", () => {
    const baseSnapshot = createSnapshot();
    const configuredKey = {
      configured: true,
      source: "keychain" as const,
      writable: true,
    };
    const snapshot = createSnapshot({
      models: {
        ...baseSnapshot.models,
        // Hand-edited: the decision client accepts loopback only.
        decisionModels: { local: { endpoint: "http://10.0.0.5:8787" } },
        decisionSecrets: {
          localApiKey: { configured: false, source: "unset", writable: false },
          jevApiKey: configuredKey,
        },
        openaiDecisions: {
          ...baseSnapshot.models.openaiDecisions,
          apiKey: configuredKey,
        },
      },
    } as Partial<DesktopSettingsSnapshot>);
    render(
      <SettingsScreen
        initialSection="models"
        settings={createSettingsState(snapshot)}
        onClose={() => undefined}
      />,
    );

    const nav = screen.getByRole("navigation", { name: "Settings sections" });
    for (const name of [/TypeSafe Jev/, /OpenAI Decisions/]) {
      const row = within(nav).getByRole("button", { name });
      expect(row.querySelector(".settings-nav__subdot--ok")).not.toBeNull();
      expect(row.querySelector(".settings-nav__subchip")).toBeNull();
    }
    const local = within(nav).getByRole("button", {
      name: /Local decision model/,
    });
    expect(local.querySelector(".settings-nav__subdot--bad")).not.toBeNull();
    expect(local.querySelector(".settings-nav__subchip")?.textContent)
      .toBe("invalid");
  });

  it("shows a failed PwrAgent Codex download in the nav, as Setup does", async () => {
    // The nav read Codex without the download's progress, so it stayed a
    // grey Not found while the Codex screen said Install failed.
    const snapshot = createSnapshot();
    snapshot.models.codex.discovery = { candidates: [] };
    const readManagedRuntimeProgress = vi.fn(async () => [
      { runtime: "codex", phase: "failed", error: "download failed" },
    ]);
    render(
      <SettingsScreen initialSection="general" settings={createSettingsState(snapshot)}
        desktopApi={{ readManagedRuntimeProgress } as unknown as DesktopApi} />,
    );
    const nav = screen.getByRole("navigation", { name: "Settings sections" });
    fireEvent.click(within(nav).getByRole("button", { name: /Expand AI Providers/ }));
    const codexButton = await within(nav).findByRole("button", { name: /^Codex.*install failed/ });
    expect(codexButton.querySelector(".settings-nav__subdot--warn")).not.toBeNull();
  });

  it("updates Claude's nav status from cached installation and authentication without probing", () => {
    const listBackends = vi.fn();
    const settings = createSettingsState();
    const view = (claude: BackendSummary["claude"] | null) => (
      <SettingsScreen initialSection="general" settings={settings}
        desktopApi={{ listBackends }}
        cachedBackends={claude ? [{ kind: "claude", claude } as BackendSummary] : undefined} />
    );
    // Before providers load, the row still has a dot instead of looking broken.
    const { rerender } = render(view(null));
    const nav = screen.getByRole("navigation", { name: "Settings sections" });
    fireEvent.click(within(nav).getByRole("button", { name: /Expand AI Providers/ }));
    const claudeButton = () => within(nav).getByRole("button", { name: /^Claude/ });
    expect(claudeButton().querySelector(".settings-nav__subdot--off")).not.toBeNull();
    expect(claudeButton().querySelector(".settings-nav__subchip")).toBeNull();
    rerender(view({ authStatus: "unknown" }));
    expect(claudeButton().querySelector(".settings-nav__subdot--off")).not.toBeNull();
    expect(claudeButton()).toHaveTextContent("not installed");
    rerender(view({ executable: "/fixture/claude", authStatus: "unknown" }));
    expect(claudeButton().querySelector(".settings-nav__subdot--warn")).not.toBeNull();
    expect(claudeButton()).toHaveTextContent("check failed");
    rerender(view({ executable: "/fixture/claude", authStatus: "sign-in-required" }));
    expect(claudeButton().querySelector(".settings-nav__subdot--warn")).not.toBeNull();
    expect(claudeButton()).toHaveTextContent("sign in");
    rerender(view({ executable: "/fixture/claude", authStatus: "signed-in", authMethod: "api-key" }));
    expect(claudeButton().querySelector(".settings-nav__subdot--ok")).not.toBeNull();
    expect(claudeButton().querySelector(".settings-nav__subchip")).toBeNull();
    expect(listBackends).not.toHaveBeenCalled();
  });

  it("relogs and removes MCP servers from the Plugins settings pane", async () => {
    const codexHome = "/home/example/.codex";
    const listCodexMcpServers = vi.fn(async () => ({
      codexHome,
      detail: "toolsAndAuthOnly" as const,
      servers: [{
        name: "datadog",
        authStatus: "oAuth" as const,
        startupStatus: "failed" as const,
        startupError: "invalid_grant",
        tools: [],
      }, {
        name: "atlassian",
        authStatus: "oAuth" as const,
        tools: ["search"],
      }],
    }));
    const reloadCodexMcpServers = vi.fn(async () => ({
      codexHome,
      queued: true as const,
    }));
    const startCodexMcpServerLogin = vi.fn(async (request: {
      codexHome: string;
      name: string;
    }) => ({
      codexHome,
      name: request.name,
      authorizationUrl: "https://example.test/datadog-login",
    }));
    const removeCodexMcpServer = vi.fn(async () => ({
      codexHome,
      name: "datadog",
      removed: true as const,
    }));
    let agentEventListener: ((event: AgentEvent) => void) | undefined;
    const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);

    render(
      <SettingsScreen
        desktopApi={{
          listCodexMcpServers,
          onAgentEvent: (listener) => {
            agentEventListener = listener;
            return () => undefined;
          },
          reloadCodexMcpServers,
          removeCodexMcpServer,
          startCodexMcpServerLogin,
        }}
        initialSection="plugins"
        settings={createSettingsState()}
        onClose={() => undefined}
      />,
    );

    expect(await screen.findByText("invalid_grant")).toBeInTheDocument();
    const datadogRow = screen.getByText("datadog")
      .closest<HTMLElement>(".settings-mcp-row");
    const atlassianRow = screen.getByText("atlassian")
      .closest<HTMLElement>(".settings-mcp-row");
    expect(datadogRow).not.toBeNull();
    expect(atlassianRow).not.toBeNull();

    // Both servers hold OAuth credentials, so neither row carries a bare
    // "Sign in" button — that is promoted only for `notLoggedIn`. Signing in
    // again, and removing, live in the row's overflow menu so the destructive
    // verb is not the pane's most available control.
    fireEvent.click(
      within(datadogRow!).getByRole("button", { name: "More actions for datadog" }),
    );
    fireEvent.click(
      screen.getByRole("menuitem", { name: "Sign in to datadog again" }),
    );
    // The wait is datadog's alone: atlassian stays usable throughout.
    expect(
      await within(datadogRow!).findByRole("button", {
        name: "Cancel sign-in to datadog",
      }),
    ).toBeInTheDocument();
    expect(
      within(atlassianRow!).getByRole("button", {
        name: "More actions for atlassian",
      }),
    ).toBeEnabled();
    await waitFor(() => {
      expect(startCodexMcpServerLogin).toHaveBeenCalledWith({
        codexHome,
        name: "datadog",
      });
      expect(openSpy).toHaveBeenCalledWith(
        "https://example.test/datadog-login",
        "_blank",
        "noopener,noreferrer",
      );
    });

    await act(async () => {
      agentEventListener?.({
        backend: "codex",
        notification: {
          method: "mcpServer/oauthLogin/completed",
          params: { name: "datadog", success: true },
        },
      });
    });
    expect(within(datadogRow!).getByRole("status")).toHaveTextContent(
      "Starting…",
    );
    expect(
      within(atlassianRow!).getByRole("button", {
        name: "More actions for atlassian",
      }),
    ).toBeEnabled();
    await act(async () => {
      agentEventListener?.({
        backend: "codex",
        notification: {
          method: "mcpServer/startupStatus/updated",
          params: { name: "datadog", status: "ready" },
        },
      });
    });
    // The row is the confirmation; the card says nothing.
    expect(
      await within(datadogRow!).findByRole("button", {
        name: "More actions for datadog",
      }),
    ).toBeEnabled();
    expect(within(datadogRow!).queryByRole("status")).not.toBeInTheDocument();
    expect(reloadCodexMcpServers).toHaveBeenCalledWith({ codexHome });

    fireEvent.click(
      within(datadogRow!).getByRole("button", { name: "More actions for datadog" }),
    );
    fireEvent.click(screen.getByRole("menuitem", { name: "Remove datadog" }));
    fireEvent.click(screen.getByRole("button", { name: "Remove server" }));
    await waitFor(() => {
      expect(removeCodexMcpServer).toHaveBeenCalledWith({
        codexHome,
        name: "datadog",
      });
      expect(screen.getByText(
        "datadog was removed from this Codex profile.",
      )).toBeInTheDocument();
    });

    fireEvent.click(
      within(atlassianRow!).getByRole("button", {
        name: "More actions for atlassian",
      }),
    );
    fireEvent.click(
      screen.getByRole("menuitem", { name: "Sign in to atlassian again" }),
    );
    fireEvent.click(
      await within(atlassianRow!).findByRole("button", {
        name: "Cancel sign-in to atlassian",
      }),
    );
    expect(
      await within(atlassianRow!).findByRole("button", {
        name: "More actions for atlassian",
      }),
    ).toBeEnabled();
    expect(
      within(datadogRow!).getByRole("button", { name: "More actions for datadog" }),
    ).toBeEnabled();
  });

  it("saves an IPC native-approval ticket without probing with it or automatically consuming a session", async () => {
    const connection: McpConnectionStatus = {
      id: "native-app", displayName: "Native app", serverUrl: "unix:///tmp/private/server.sock#/mcp",
      authMode: "none", kind: "remote", enabled: true, createdAt: 1, updatedAt: 1, configured: true, state: "ready",
    };
    let connections: McpConnectionStatus[] = [];
    const createMcpConnection = vi.fn(async () => { connections = [connection]; return { connection }; });
    const probeMcpConnection = vi.fn(async () => ({ ok: true as const, serverUrl: connection.serverUrl, authMode: "none" as const, needsIpcBearer: true }));
    const listMcpConnectionTools = vi.fn(async () => ({ connectionId: connection.id, tools: [], fetchedAt: 1 }));
    const authorizeMcpConnection = vi.fn();
    render(<SettingsScreen
      desktopApi={{ createMcpConnection, probeMcpConnection, listMcpConnectionTools, authorizeMcpConnection,
        listMcpConnections: vi.fn(async () => ({ connections })),
        listCodexMcpServers: vi.fn(async () => ({ codexHome: "/fixture", detail: "toolsAndAuthOnly" as const, servers: [] })),
      }} initialSection="plugins" settings={createSettingsState()} onClose={() => undefined} />);
    const form = await openCustomServerForm();
    const server = within(form).getByLabelText("Server");
    fireEvent.change(server, { target: { value: connection.serverUrl } });
    fireEvent.blur(server);
    fireEvent.change(within(form).getByLabelText("Name"), { target: { value: "Native app" } });
    fireEvent.change(within(form).getByLabelText("Session bearer token (optional)"), { target: { value: "approved-session-ticket" } });
    expect(await within(form).findByText(/Wants a session token/)).toBeInTheDocument();
    fireEvent.click(within(form).getByRole("button", { name: "Add server" }));
    await waitFor(() => expect(createMcpConnection).toHaveBeenCalledWith({ displayName: "Native app", serverUrl: connection.serverUrl, ipcBearerToken: "approved-session-ticket" }));
    expect(probeMcpConnection).toHaveBeenCalledWith({ serverUrl: connection.serverUrl });
    expect(authorizeMcpConnection).not.toHaveBeenCalled();
    await screen.findByText("Native app", { exact: true });
    expect(listMcpConnectionTools).not.toHaveBeenCalled();
  });

  it("creates and authorizes a PwrAgent-managed MCP connection", async () => {
    const managedConnection = {
      id: "datadog",
      displayName: "Datadog",
      serverUrl: "https://mcp.example.com/mcp",
      authMode: "oauth" as const,
      kind: "remote" as const,
      enabled: true,
      createdAt: 1,
      updatedAt: 1,
      configured: false,
      state: "disconnected" as const,
    };
    let connections: McpConnectionStatus[] = [];
    const listMcpConnections = vi.fn(async () => ({ connections }));
    const createMcpConnection = vi.fn(async () => {
      connections = [managedConnection];
      return { connection: managedConnection };
    });
    const authorizeMcpConnection = vi.fn(async () => {
      const connection = {
        ...managedConnection,
        configured: true,
        state: "ready" as const,
      };
      connections = [connection];
      return { connection };
    });

    const probeMcpConnection = vi.fn(async () => ({
      ok: true as const,
      serverUrl: "https://mcp.example.com/mcp",
      serverName: "Datadog",
      authMode: "oauth" as const,
    }));

    render(
      <SettingsScreen
        desktopApi={{
          authorizeMcpConnection,
          createMcpConnection,
          listMcpConnections,
          probeMcpConnection,
          listCodexMcpServers: vi.fn(async () => ({
            codexHome: "/home/example/.codex",
            detail: "toolsAndAuthOnly" as const,
            servers: [],
          })),
        }}
        initialSection="plugins"
        settings={createSettingsState()}
        onClose={() => undefined}
      />,
    );

    const form = await openCustomServerForm();
    fireEvent.change(within(form).getByLabelText("Server"), {
      target: { value: "https://mcp.example.com/mcp" },
    });
    // No Check step: the forward action is there at once, and pressed before
    // the probe answers it waits for it. Nothing is written until the probe
    // says the address is a server PwrAgent can add.
    fireEvent.click(within(form).getByRole("button", { name: "Add & sign in" }));
    await waitFor(() => {
      expect(probeMcpConnection).toHaveBeenCalledWith({
        serverUrl: "https://mcp.example.com/mcp",
      });
    });

    await waitFor(() => {
      expect(createMcpConnection).toHaveBeenCalledWith({
        displayName: "Datadog",
        serverUrl: "https://mcp.example.com/mcp",
      });
      expect(authorizeMcpConnection).toHaveBeenCalledWith({
        connectionId: "datadog",
      });
    });
    const row = screen.getByText("Datadog")
      .closest<HTMLElement>(".settings-mcp-row");
    expect(row).not.toBeNull();
    // The row is the confirmation: its credential chip reads as the Codex
    // list's does for the same state, and its wait has ended.
    expect(await within(row!).findByText("Signed in")).toBeInTheDocument();
    await waitFor(() => {
      expect(within(row!).queryByRole("status")).not.toBeInTheDocument();
    });
    // One probe for one address, and the card folded back to its front door.
    expect(probeMcpConnection).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("form", { name: "Add MCP server" })).not.toBeInTheDocument();
  });

  it("refuses to save a command as a URL, and turns it into a local command", async () => {
    const probeMcpConnection = vi.fn(async () => ({
      ok: false as const,
      problem: "looks_like_stdio" as const,
      message:
        "That is a command, not a URL. Add it as a local command instead; a person sets those up in Settings → Plugins & MCPs.",
    }));
    const createMcpConnection = vi.fn(async () => ({
      connection: localCommandConnection(),
    }));
    const testMcpStdioConnection = vi.fn(async () => ({
      ok: true as const,
      command: "/opt/fixture/bin/npx",
      serverName: "Project files",
      toolCount: 3,
      elapsedMs: 840,
    }));

    render(
      <SettingsScreen
        desktopApi={{
          createMcpConnection,
          probeMcpConnection,
          testMcpStdioConnection,
          listMcpConnections: vi.fn(async () => ({ connections: [] })),
          listCodexMcpServers: vi.fn(async () => ({
            codexHome: "/home/example/.codex",
            detail: "toolsAndAuthOnly" as const,
            servers: [],
          })),
        }}
        initialSection="plugins"
        settings={createSettingsState()}
        onClose={() => undefined}
      />,
    );

    const form = await openCustomServerForm();
    const server = within(form).getByLabelText("Server");
    fireEvent.change(server, {
      target: { value: "npx -y @modelcontextprotocol/server-filesystem '/home/example/My Projects'" },
    });
    fireEvent.blur(server);

    // Read as a command where it was typed: no probe, no record written.
    expect(await within(form).findByText("Read from your paste.")).toBeInTheDocument();
    expect(probeMcpConnection).not.toHaveBeenCalled();
    expect(createMcpConnection).not.toHaveBeenCalled();
    // Split once, for the operator to check: quotes kept one argument whole.
    expect(screen.getByRole("radio", { name: /Local command/ })).toHaveAttribute("aria-checked", "true");
    expect(screen.getByLabelText(/^Command line/)).toHaveValue(
      "npx -y @modelcontextprotocol/server-filesystem '/home/example/My Projects'",
    );
    // The split is on screen, one chip per word, before anything runs.
    expect(screen.getByText("/home/example/My Projects", { selector: "code" })).toBeInTheDocument();
    expect(screen.getByText("Runs on this computer as you.")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Test" }));
    expect(
      await screen.findByText(/Started Project files in 0.8 s and read 3 tools/),
    ).toBeInTheDocument();
    expect(testMcpStdioConnection).toHaveBeenCalledWith({
      stdio: {
        command: "npx",
        args: ["-y", "@modelcontextprotocol/server-filesystem", "/home/example/My Projects"],
        env: [],
      },
    });
    expect(screen.getByText("/opt/fixture/bin/npx")).toBeInTheDocument();
    // The server's own name replaced the one guessed from the command.
    expect(within(form).getByLabelText("Name")).toHaveValue("Project files");

    fireEvent.click(within(form).getByRole("button", { name: "Add server" }));
    await waitFor(() => {
      expect(createMcpConnection).toHaveBeenCalledWith({
        displayName: "Project files",
        stdio: {
          command: "npx",
          args: ["-y", "@modelcontextprotocol/server-filesystem", "/home/example/My Projects"],
          env: [],
        },
      });
    });
  });

  it("shows a local command's own output when it exits, and still lets it be added", async () => {
    const createMcpConnection = vi.fn(async () => ({
      connection: localCommandConnection(),
    }));
    const testMcpStdioConnection = vi.fn(async () => ({
      ok: false as const,
      problem: "exited" as const,
      message: "The server exited before it answered (exit code 1). Its output is below.",
      output: "error: FIXTURE_TOKEN •••• was rejected",
      command: "/opt/fixture/bin/fixture-server",
    }));

    render(
      <SettingsScreen
        desktopApi={{
          createMcpConnection,
          testMcpStdioConnection,
          listMcpConnections: vi.fn(async () => ({ connections: [] })),
          listCodexMcpServers: vi.fn(async () => ({
            codexHome: "/home/example/.codex",
            detail: "toolsAndAuthOnly" as const,
            servers: [],
          })),
        }}
        initialSection="plugins"
        settings={createSettingsState()}
        onClose={() => undefined}
      />,
    );

    await openCustomServerForm();
    fireEvent.click(await screen.findByRole("radio", { name: /Local command/ }));
    fireEvent.change(screen.getByPlaceholderText("Project files"), {
      target: { value: "Fixture server" },
    });
    fireEvent.change(screen.getByLabelText(/^Command line/), {
      target: { value: "fixture-server" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Add variable" }));
    fireEvent.change(screen.getByLabelText("Variable 1 name"), {
      target: { value: "FIXTURE_TOKEN" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Keep FIXTURE_TOKEN secret" }));
    const value = screen.getByLabelText("FIXTURE_TOKEN value");
    // A secret is typed into a password field and never echoed.
    expect(value).toHaveAttribute("type", "password");
    fireEvent.change(value, { target: { value: "fixture-secret" } });

    fireEvent.click(screen.getByRole("button", { name: "Test" }));
    expect(await screen.findByLabelText("Server output")).toHaveTextContent(
      "error: FIXTURE_TOKEN •••• was rejected",
    );
    expect(screen.queryByRole("button", { name: "Add" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Add anyway" }));
    await waitFor(() => {
      expect(createMcpConnection).toHaveBeenCalledWith({
        displayName: "Fixture server",
        stdio: {
          command: "fixture-server",
          args: [],
          env: [{ name: "FIXTURE_TOKEN", secret: true, value: "fixture-secret" }],
        },
      });
    });
  });

  it("moves NAME=value words from a pasted line into variables, and refuses an open quote", async () => {
    const testMcpStdioConnection = vi.fn();

    render(
      <SettingsScreen
        desktopApi={{
          testMcpStdioConnection,
          listMcpConnections: vi.fn(async () => ({ connections: [] })),
          listCodexMcpServers: vi.fn(async () => ({
            codexHome: "/home/example/.codex",
            detail: "toolsAndAuthOnly" as const,
            servers: [],
          })),
        }}
        initialSection="plugins"
        settings={createSettingsState()}
        onClose={() => undefined}
      />,
    );

    await openCustomServerForm();
    fireEvent.click(await screen.findByRole("radio", { name: /Local command/ }));
    const commandLine = screen.getByLabelText(/^Command line/);
    fireEvent.change(commandLine, {
      target: { value: "FIXTURE_API_TOKEN=fixture-secret LOG_LEVEL=debug npx -y fixture-server" },
    });
    fireEvent.blur(commandLine);

    expect(commandLine).toHaveValue("npx -y fixture-server");
    // A credential-looking name starts hidden; the operator can still flip it.
    expect(screen.getByLabelText("FIXTURE_API_TOKEN value")).toHaveAttribute("type", "password");
    expect(screen.getByLabelText("FIXTURE_API_TOKEN value")).toHaveValue("fixture-secret");
    expect(screen.getByLabelText("LOG_LEVEL value")).toHaveAttribute("type", "text");

    // Pasting a line that sets a variable the operator marked secret keeps it secret.
    fireEvent.click(screen.getByLabelText("Keep LOG_LEVEL secret"));
    fireEvent.change(commandLine, { target: { value: "LOG_LEVEL=trace npx -y fixture-server" } });
    fireEvent.blur(commandLine);
    expect(screen.getByLabelText("LOG_LEVEL value")).toHaveAttribute("type", "password");
    expect(screen.getByLabelText("LOG_LEVEL value")).toHaveValue("trace");

    fireEvent.change(commandLine, { target: { value: "npx -y 'fixture-server" } });
    expect(screen.getByText("A quote is not closed.")).toBeInTheDocument();
    expect(commandLine).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByRole("button", { name: "Test" })).toBeDisabled();
    expect(testMcpStdioConnection).not.toHaveBeenCalled();
  });

  it("lists a local command by its command line and edits it without echoing a stored secret", async () => {
    const connection = localCommandConnection({ localProcesses: 2 });
    const mutated = { connectionId: connection.id, connection };
    const updateMcpConnection = vi.fn(async () => mutated);

    render(
      <SettingsScreen
        desktopApi={{
          updateMcpConnection,
          setMcpConnectionEnabled: vi.fn(async () => mutated),
          setMcpConnectionSelectForNewThreads: vi.fn(async () => mutated),
          listMcpConnections: vi.fn(async () => ({ connections: [connection] })),
          listMcpConnectionTools: vi.fn(async () => ({
            connectionId: connection.id,
            tools: ["read_file", "list_directory"],
            fetchedAt: 1,
          })),
          listCodexMcpServers: vi.fn(async () => ({
            codexHome: "/home/example/.codex",
            detail: "toolsAndAuthOnly" as const,
            servers: [],
          })),
        }}
        initialSection="plugins"
        settings={createSettingsState()}
        onClose={() => undefined}
      />,
    );

    const row = (await screen.findByText("Project files"))
      .closest<HTMLElement>(".settings-mcp-row")!;
    expect(within(row).getByText("Running · 2 sessions")).toBeInTheDocument();
    expect(
      within(row).getByText(
        "/opt/fixture/bin/npx -y @modelcontextprotocol/server-filesystem '/home/example/My Projects'",
      ),
    ).toBeInTheDocument();
    // Nothing to sign in to, and nothing to disconnect from.
    // Edit waits in the drawer of a working row; open it so the absences
    // below cover the drawer too.
    fireEvent.click(row.querySelector<HTMLButtonElement>(".settings-mcp-row__toggle")!);
    expect(within(row).queryByRole("button", { name: /Authorize/ })).not.toBeInTheDocument();
    expect(within(row).queryByRole("button", { name: "Disconnect" })).not.toBeInTheDocument();
    expect(within(row).getByRole("switch", { name: "Enable Project files" })).toBeInTheDocument();

    fireEvent.click(within(row).getByRole("button", { name: "Edit" }));
    const dialog = screen.getByRole("dialog", { name: "Edit connection" });
    expect(within(dialog).queryByLabelText("MCP server URL")).not.toBeInTheDocument();
    const secret = within(dialog).getByLabelText("FIXTURE_TOKEN value");
    expect(secret).toHaveValue("");
    expect(secret).toHaveAttribute("placeholder", "Paste a new value to replace it");
    expect(secret).toHaveAccessibleDescription("Saved in keychain");
    expect(within(dialog).getByText(/stops the 2 sessions/)).toBeInTheDocument();
    // Shown as one line, the way it was pasted, with the resolved program.
    const commandLine = within(dialog).getByLabelText(/^Command line/);
    expect(commandLine).toHaveValue(
      "/opt/fixture/bin/npx -y @modelcontextprotocol/server-filesystem '/home/example/My Projects'",
    );
    fireEvent.change(commandLine, {
      target: { value: "/opt/fixture/bin/npx -y @modelcontextprotocol/server-filesystem /home/example/Other" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));

    await waitFor(() => {
      expect(updateMcpConnection).toHaveBeenCalledWith({
        connectionId: "project-files",
        displayName: "Project files",
        stdio: {
          command: "/opt/fixture/bin/npx",
          args: ["-y", "@modelcontextprotocol/server-filesystem", "/home/example/Other"],
          env: [
            { name: "FIXTURE_ROOT", secret: false, value: "/home/example" },
            // Left blank, so the stored value stays; no value travels.
            { name: "FIXTURE_TOKEN", secret: true },
          ],
        },
      });
    });
  });

  it("disables MCP mutations when the selected Codex profile changed after startup", async () => {
    // Match the OS home that preload supplies for this fixture's Codex paths.
    vi.stubGlobal("__pwragentHomeDir", "/home/example");
    const base = createSnapshot();
    const workCodexHome = "/home/example/.codex/profiles/work";
    const snapshot = createSnapshot({
      models: {
        ...base.models,
        codex: {
          ...base.models.codex,
          profile: { value: "work", source: "config" },
          profiles: {
            ...base.models.codex.profiles,
            effectiveCodexHome: workCodexHome,
            profiles: base.models.codex.profiles.profiles.map((profile) => ({
              ...profile,
              selected: profile.name === "work",
            })),
          },
        },
      },
    });

    render(
      <SettingsScreen
        desktopApi={{
          listCodexMcpServers: vi.fn(async () => ({
            codexHome: "/home/example/.codex",
            detail: "toolsAndAuthOnly" as const,
            servers: [{
              name: "atlassian",
              authStatus: "oAuth" as const,
              tools: ["search"],
            }],
          })),
          reloadCodexMcpServers: vi.fn(),
          removeCodexMcpServer: vi.fn(),
          startCodexMcpServerLogin: vi.fn(),
        }}
        initialSection="plugins"
        settings={createSettingsState(snapshot)}
        onClose={() => undefined}
      />,
    );

    expect(await screen.findByText(
      "Codex profile selection changed to work. Restart PwrAgent before managing MCP servers for that profile.",
    )).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Reload config" })).toBeDisabled();
    // Every mutation is behind the row overflow now, so disabling that button
    // is what closes off Sign in and Remove together.
    expect(
      screen.getByRole("button", { name: "More actions for atlassian" }),
    ).toBeDisabled();
    expect(screen.getByText("~/.codex")).toBeInTheDocument();
  });

  it("shows when messaging is disabled by a runtime override", () => {
    render(
      <SettingsScreen
        settings={createSettingsState(
          createSnapshot({
            runtime: {
              messaging: {
                disabled: true,
                overrideActive: true,
                disabledReason: "--disable-messaging was provided at startup",
              },
            },
          }),
        )}
        onClose={() => undefined}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Messaging" }));

    expect(screen.getByRole("status")).toHaveTextContent(
      "Messaging disabled for this app instance",
    );
    expect(screen.getByRole("status")).toHaveTextContent(
      "The override applies to this session only",
    );
  });

  it("persists the master messaging switch when no runtime override is active", async () => {
    const settings = createSettingsState();
    render(<SettingsScreen settings={settings} onClose={() => undefined} />);

    fireEvent.click(screen.getByRole("button", { name: "Messaging" }));
    fireEvent.click(screen.getByRole("switch", { name: "Messaging" }));

    await waitFor(() => {
      expect(settings.writeConfig).toHaveBeenCalledWith({
        messaging: { enabled: false },
      });
    });
  });

  it("persists messaging Full Access policy controls", async () => {
    const settings = createSettingsState();
    render(<SettingsScreen settings={settings} onClose={() => undefined} />);

    fireEvent.click(screen.getByRole("button", { name: "Messaging" }));
    fireEvent.click(
      screen.getByRole("switch", { name: "Resume Full Access threads" }),
    );
    await waitFor(() => {
      expect(settings.writeConfig).toHaveBeenCalledWith({
        messaging: { allowFullAccessThreadResume: false },
      });
    });

    fireEvent.click(screen.getByRole("switch", { name: "Escalate to Full Access" }));
    await waitFor(() => {
      expect(settings.writeConfig).toHaveBeenCalledWith({
        messaging: { allowFullAccessEscalation: false },
      });
    });

    fireEvent.click(screen.getByRole("radio", { name: "Always warn" }));
    await waitFor(() => {
      expect(settings.writeConfig).toHaveBeenCalledWith({
        messaging: { fullAccessWarning: "always" },
      });
    });
  });

  it("uses a session-only master messaging switch when the runtime override is active", async () => {
    const setMessagingEnabled = vi.fn(async () => ({
      enabled: true,
      overridden: true,
      overrideReason: "--disable-messaging was provided at startup",
    }));
    const settings = createSettingsState(
      createSnapshot({
        runtime: {
          messaging: {
            disabled: true,
            overrideActive: true,
            disabledReason: "--disable-messaging was provided at startup",
          },
        },
      }),
    );
    render(
      <SettingsScreen
        desktopApi={{ setMessagingEnabled }}
        settings={settings}
        onClose={() => undefined}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Messaging" }));
    fireEvent.click(screen.getByRole("switch", { name: "Messaging" }));

    await waitFor(() => {
      expect(setMessagingEnabled).toHaveBeenCalledWith({ enabled: true });
      expect(settings.refresh).toHaveBeenCalled();
    });
    expect(settings.writeConfig).not.toHaveBeenCalledWith({
      messaging: { enabled: true },
    });
  });

  it("keeps a secret draft when replacement fails", async () => {
    const settings = createSettingsState();
    settings.replaceSecret = vi.fn(async () => false);
    render(<SettingsScreen settings={settings} onClose={() => undefined} />);

    fireEvent.click(screen.getByRole("button", { name: "Messaging" }));
    fireEvent.click(
      screen.getByRole("button", { name: "Open Telegram settings" }),
    );
    const tokenInput = screen.getAllByLabelText("Bot Token")[0];
    fireEvent.change(tokenInput, {
      target: { value: "123456789:secret-token" },
    });
    fireEvent.click(screen.getAllByRole("button", { name: "Save" })[0]);

    await waitFor(() => {
      expect(settings.replaceSecret).toHaveBeenCalledWith(
        "telegramBotToken",
        "123456789:secret-token",
      );
    });
    expect(tokenInput).toHaveValue("123456789:secret-token");
  });

  it("lets users discard an unsaved secret draft", () => {
    const settings = createSettingsState();
    render(<SettingsScreen settings={settings} onClose={() => undefined} />);

    fireEvent.click(screen.getByRole("button", { name: "Messaging" }));
    fireEvent.click(
      screen.getByRole("button", { name: "Open Telegram settings" }),
    );
    const tokenInput = screen.getAllByLabelText("Bot Token")[0];
    fireEvent.change(tokenInput, {
      target: { value: "123456789:secret-token" },
    });

    fireEvent.click(screen.getAllByRole("button", { name: "Discard" })[0]);

    expect(tokenInput).toHaveValue("");
    expect(settings.replaceSecret).not.toHaveBeenCalled();
  });

  it("offers a switch back when the downloaded release is older than the running build", async () => {
    const settings = createSettingsState(
      createSnapshot({
        updates: {
          channel: { value: "latest", source: "config" },
          train: { value: "stable", source: "config" },
          selectionSource: "user",
        },
      }),
    );
    const desktopApi = {
      checkForAppUpdates: vi.fn(async () => ({
        status: "available" as const,
        version: "1.0.2",
        direction: "downgrade" as const,
      })),
      readAppUpdateReleaseVersions: vi.fn(async () => ({
        fetchedAt: 1,
        stable: {
          latest: { version: "v1.0.2" },
          prerelease: { version: "v1.0.2" },
        },
        beta: {
          latest: { version: "v1.1.0-alpha.2" },
          prerelease: { version: "v1.1.0-alpha.2" },
        },
      })),
      readAppUpdateStatus: vi.fn(async () => ({
        status: "downloaded" as const,
        version: "1.0.2",
        direction: "downgrade" as const,
      })),
      installAppUpdate: vi.fn(async () => ({ status: "restarting" as const })),
    };

    render(
      <SettingsScreen
        initialSection="updates"
        desktopApi={desktopApi}
        settings={settings}
        onClose={() => undefined}
      />,
    );

    expect(
      await screen.findByRole("button", {
        name: "Restart to Switch (1.0.2)",
      }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Restart to Update (1.0.2)" }),
    ).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Check for Update" }));
    await waitFor(() => {
      expect(desktopApi.checkForAppUpdates).toHaveBeenCalledTimes(1);
    });
    expect(await screen.findByText(/Switch to v1.0.2/)).toBeInTheDocument();
  });

  it("shows a restart action when the selected channel version is already downloaded", async () => {
    const settings = createSettingsState(
      createSnapshot({
        updates: {
          channel: { value: "prerelease", source: "config" },
          train: { value: "stable", source: "default" },
          selectionSource: "user",
        },
      }),
    );
    const desktopApi = {
      checkForAppUpdates: vi.fn(async () => ({
        status: "available" as const,
        version: "1.0.0-beta.8",
      })),
      readAppUpdateReleaseVersions: vi.fn(async () => ({
        fetchedAt: 1,
        stable: {
          latest: { version: "v1.0.0" },
          prerelease: { version: "v1.0.0-beta.7" },
        },
        beta: {
          latest: { version: "v1.1.0-beta.2" },
          prerelease: { version: "v1.1.0-alpha.7" },
        },
      })),
      readAppUpdateStatus: vi.fn(async () => ({
        status: "downloaded" as const,
        version: "1.0.0-beta.7",
      })),
      installAppUpdate: vi.fn(async () => ({ status: "restarting" as const })),
    };

    render(
      <SettingsScreen
        initialSection="updates"
        desktopApi={desktopApi}
        settings={settings}
        onClose={() => undefined}
      />,
    );

    expect(await screen.findByText("v1.0.0-beta.7")).toBeInTheDocument();
    expect(
      await screen.findByRole("button", {
        name: "Restart to Update (1.0.0-beta.7)",
      }),
    ).toBeInTheDocument();
    expect(
      screen.getByText("Downloaded version: 1.0.0-beta.7"),
    ).toBeInTheDocument();

    fireEvent.click(
      screen.getByRole("button", {
        name: "Restart to Update (1.0.0-beta.7)",
      }),
    );
    await waitFor(() => {
      expect(desktopApi.installAppUpdate).toHaveBeenCalledTimes(1);
    });
    fireEvent.click(screen.getByRole("button", { name: "Check for Update" }));
    await waitFor(() => {
      expect(desktopApi.checkForAppUpdates).toHaveBeenCalledTimes(1);
    });
    expect(
      await screen.findByText(/Update available: v1.0.0-beta.8/),
    ).toBeInTheDocument();
    expect(desktopApi.readAppUpdateStatus).toHaveBeenCalledTimes(1);
  });

  describe("GitHub Enterprise hosts", () => {
    function setup(hosts: string[], options?: { error?: string; login?: string; discoveryMissing?: boolean; inactiveOnly?: boolean }) {
      const settings = createSettingsState();
      const snapshot = settings.snapshot!;
      settings.snapshot = {
        ...snapshot,
        git: {
          ...snapshot.git,
          githubEnterpriseHosts: { value: hosts, source: "config", revision: "saved", error: options?.error },
          githubEnterpriseAccounts: options?.login === undefined ? [] : [{ host: "ghe.example.com", login: options.login }],
        },
      };
      const discoverGithubEnterpriseAccounts = vi.fn(async () => options?.discoveryMissing
        ? { state: "missing" as const, servers: [] }
        : {
            state: "ready" as const,
            servers: [options?.inactiveOnly
              ? { host: "ghe.example.com", accounts: ["build-bot"] }
              : { host: "ghe.example.com", accounts: ["alice", "build-bot"], activeLogin: "alice" }],
          });
      const screenElement = () => (
        <SettingsScreen
          initialSection="git"
          desktopApi={{ discoverGithubEnterpriseAccounts }}
          settings={settings}
          onClose={() => undefined}
        />
      );
      const { rerender } = render(screenElement());
      return { settings, discoverGithubEnterpriseAccounts, refreshView: () => rerender(screenElement()) };
    }

    it("lists discovered hosts as opt-in and writes the exact switch without losing focus", async () => {
      const { settings, discoverGithubEnterpriseAccounts } = setup(["ghe.internal.example", "*.example.com"]);
      const list = screen.getByRole("list", { name: "GitHub Enterprise hosts" });
      const control = await within(list).findByRole("switch", { name: "Allow Continue After on ghe.example.com" });
      expect(control).not.toBeChecked();
      expect(within(list).getByText(/uses a wildcard/)).toBeInTheDocument();
      expect(within(list).getByText("gh auth login --hostname ghe.internal.example")).toBeInTheDocument();
      act(() => control.focus());
      fireEvent.click(control);
      await waitFor(() => expect(settings.writeConfig).toHaveBeenCalledWith({
        git: { githubEnterpriseHosts: { hosts: ["ghe.internal.example", "*.example.com", "ghe.example.com"], expectedRevision: "saved" } },
      }, expect.any(Function)));
      expect(control).toHaveFocus();
      fireEvent.click(within(screen.getByRole("region", { name: "GitHub Enterprise hosts" })).getByRole("button", { name: /^Re-check$/ }));
      await waitFor(() => expect(discoverGithubEnterpriseAccounts).toHaveBeenCalledTimes(2));
    });

    it("keeps saved hosts and the selected account visible when gh is missing", async () => {
      setup(["ghe.example.com"], { login: "build-bot", discoveryMissing: true });
      const section = screen.getByRole("region", { name: "GitHub Enterprise hosts" });
      expect(await within(section).findByText(/GitHub CLI is unavailable/)).toBeInTheDocument();
      expect(within(section).getByText("Unknown")).toBeInTheDocument();
      expect(within(section).getByText(/Pinned account: build-bot/)).toBeInTheDocument();
      expect(within(section).getByRole("switch")).toBeChecked();
      expect(within(section).getByRole("button", { name: "Remove ghe.example.com" })).toBeInTheDocument();
    });

    it("keeps a newly discovered host off when 16 hosts are allowed", async () => {
      const { settings } = setup(Array.from({ length: 16 }, (_, i) => `ghe${i}.example.com`));
      const control = await screen.findByRole("switch", { name: "Allow Continue After on ghe.example.com" });
      expect(control).not.toBeChecked();
      expect(control).toHaveAttribute("aria-disabled", "true");
      expect(control).toHaveAccessibleDescription("Turn another host off first");
      fireEvent.click(control);
      expect(settings.writeConfig).not.toHaveBeenCalled();
    });

    it("shows what a removed pin used and lets the operator use the active account", async () => {
      const { settings } = setup(["ghe.example.com"], { login: "former-user" });
      expect(await screen.findByText(/former-user is not signed in/)).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Use active account (alice)" }));
      await waitFor(() => expect(settings.writeConfig).toHaveBeenCalledWith({
        git: { githubEnterpriseAccounts: [{ host: "ghe.example.com", login: "" }] },
      }));
    });

    it("lets the operator pin a second account without changing the allowed list", async () => {
      const { settings } = setup(["ghe.example.com"]);
      const account = await screen.findByRole("combobox", { name: "GitHub account for ghe.example.com" });
      expect(account).toHaveTextContent("Active gh account (alice)");
      chooseSelectOption(account, "build-bot");
      await waitFor(() => expect(settings.writeConfig).toHaveBeenCalledWith({
        git: { githubEnterpriseAccounts: [{ host: "ghe.example.com", login: "build-bot" }] },
      }));
    });

    it.each([undefined, "build-bot"])("offers the only stored account and the active choice with pin %s", async (login) => {
      const { settings } = setup(["ghe.example.com"], { inactiveOnly: true, login });
      const picker = await screen.findByRole("combobox", { name: "GitHub account for ghe.example.com" });
      chooseSelectOption(picker, login ? "Active gh account" : "build-bot");
      await waitFor(() => expect(settings.writeConfig).toHaveBeenCalledWith({
        git: { githubEnterpriseAccounts: [{ host: "ghe.example.com", login: login ? "" : "build-bot" }] },
      }));
    });

    it("uses an exact-host environment credential hint for a port-qualified host", async () => {
      setup(["ghe.internal.example:8443"]);
      expect(await screen.findByText("GH_HOST=ghe.internal.example:8443")).toBeInTheDocument();
      expect(screen.getByText("GH_ENTERPRISE_TOKEN")).toBeInTheDocument();
      expect(screen.queryByText("gh auth login --hostname ghe.internal.example:8443")).not.toBeInTheDocument();
    });

    it("restores focus when switching off a saved-only host removes its row", async () => {
      const { settings, refreshView } = setup(["ghe.internal.example", "ghe.next.example"]);
      vi.mocked(settings.writeConfig).mockImplementation(async (patch) => {
        const snapshot = settings.snapshot!;
        settings.snapshot = { ...snapshot, git: {
          ...snapshot.git,
          githubEnterpriseHosts: { ...snapshot.git.githubEnterpriseHosts!, value: patch.git!.githubEnterpriseHosts!.hosts },
        } };
        refreshView();
        return true;
      });
      const control = await screen.findByRole("switch", { name: "Allow Continue After on ghe.internal.example" });
      act(() => control.focus());
      fireEvent.click(control);
      await waitFor(() => expect(screen.getByRole("switch", { name: "Allow Continue After on ghe.next.example" })).toHaveFocus());
    });

    it("counts the effective sign-in when a pin is missing", async () => {
      setup(["ghe.example.com"], { login: "former-user" });
      expect(await screen.findByText(/former-user is not signed in/)).toBeInTheDocument();
      expect(screen.getByText("0 servers signed in, 1 not signed in.")).toBeInTheDocument();
    });

    it("keeps authorization locked until malformed config is explicitly cleared", async () => {
      const { settings } = setup([], { error: "Expected an array of strings." });
      const control = await screen.findByRole("switch", { name: "Allow Continue After on ghe.example.com" });
      expect(control).toHaveAttribute("aria-disabled", "true");
      expect(screen.getByRole("alert")).toHaveTextContent(/so none are allowed/);
      fireEvent.click(screen.getByRole("button", { name: "Clear saved hosts" }));
      await waitFor(() => expect(settings.writeConfig).toHaveBeenCalledWith({
        git: { githubEnterpriseHosts: { hosts: [], expectedRevision: "saved" } },
      }, expect.any(Function)));
    });

    it("reloads on a refused revision and announces that the host must be switched on again", async () => {
      const { settings } = setup([]);
      vi.mocked(settings.writeConfig).mockImplementation(async (_patch, onError) => {
        onError?.("GitHub Enterprise hosts changed while you were editing. Reload the current list before saving.");
        return false;
      });
      const control = await screen.findByRole("switch", { name: "Allow Continue After on ghe.example.com" });
      fireEvent.click(control);
      expect(await screen.findByRole("alert")).toHaveTextContent(/Turn ghe.example.com on again/);
      expect(settings.refresh).toHaveBeenCalledOnce();
      expect(control).not.toBeChecked();
    });
  });

  it("keeps the workflow entry available while Auto-fix is off and explains legacy limits separately", () => {
    const onOpenWorkflows = vi.fn();
    const settings = createSettingsState(createSnapshot({
      git: {
        ...createSnapshot().git,
        prAutoDispatchAllowed: { value: false, source: "config" },
        mergeConflictWorkflow: { ...DEFAULT_MERGE_CONFLICT_WORKFLOW, enabled: true },
      },
    }));
    render(<SettingsScreen initialSection="git" settings={settings} onClose={() => undefined}
      onOpenWorkflows={onOpenWorkflows} />);
    expect(screen.getByText(/No workflow or repair turn starts/)).toBeInTheDocument();
    expect(screen.getByText(/Choose templates for merge conflicts/)).toBeInTheDocument();
    expect(screen.getByText(/legacy Git setting no longer starts rebases/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Open workflows" }));
    expect(onOpenWorkflows).toHaveBeenCalledOnce();
    expect(settings.writeConfig).not.toHaveBeenCalled();
  });

  it("configures GitHub Auto-fix PR and gates it on background PR status", async () => {
    const settings = createSettingsState();
    render(
      <SettingsScreen
        initialSection="git"
        settings={settings}
        onClose={() => undefined}
      />,
    );

    const allowAutoFix = screen.getByRole("switch", {
      name: "Allow Auto-fix PR",
    });
    const defaultAutoFix = screen.getByRole("switch", {
      name: "Enable Auto-fix PR for new threads and launchpads",
    });
    expect(allowAutoFix).toHaveAttribute("aria-checked", "true");
    expect(defaultAutoFix).toHaveAttribute("aria-checked", "true");
    const budgetCapacity = screen.getByLabelText("Automatic repair capacity");
    const budgetRefill = screen.getByLabelText("Automatic repair refill rate");
    const pauseWhenEmpty = screen.getByRole("switch", {
      name: "Pause Auto-fix PR when the budget is empty",
    });
    expect(budgetCapacity).toHaveValue(30);
    expect(budgetRefill).toHaveValue(1);
    expect(pauseWhenEmpty).toHaveAttribute("aria-checked", "true");

    fireEvent.click(allowAutoFix);
    await waitFor(() => {
      expect(settings.writeConfig).toHaveBeenCalledWith({
        git: { prAutoDispatchAllowed: false },
      });
    });
    fireEvent.click(defaultAutoFix);
    await waitFor(() => {
      expect(settings.writeConfig).toHaveBeenCalledWith({
        git: { defaultPrAutoDispatchEnabled: false },
      });
    });
    fireEvent.change(budgetCapacity, { target: { value: "42" } });
    fireEvent.blur(budgetCapacity);
    await waitFor(() => {
      expect(settings.writeConfig).toHaveBeenCalledWith({
        git: { prAutoDispatchBudgetCapacity: 42 },
      });
    });
    fireEvent.change(budgetRefill, { target: { value: "3" } });
    fireEvent.blur(budgetRefill);
    await waitFor(() => {
      expect(settings.writeConfig).toHaveBeenCalledWith({
        git: { prAutoDispatchBudgetRefillPerMinute: 3 },
      });
    });
    fireEvent.click(pauseWhenEmpty);
    await waitFor(() => {
      expect(settings.writeConfig).toHaveBeenCalledWith({
        git: { pausePrAutoDispatchWhenBudgetEmpty: false },
      });
    });

    const baseSnapshot = createSnapshot();
    const backgroundOffSettings = createSettingsState(
      createSnapshot({
        git: {
          ...baseSnapshot.git,
          backgroundPrPolling: { value: false, source: "config" },
        },
      }),
    );
    cleanup();
    render(
      <SettingsScreen
        initialSection="git"
        settings={backgroundOffSettings}
        onClose={() => undefined}
      />,
    );

    expect(
      screen.getByRole("switch", { name: "Allow Auto-fix PR" }),
    ).toBeDisabled();
    expect(
      screen.getByRole("switch", {
        name: "Enable Auto-fix PR for new threads and launchpads",
      }),
    ).toBeDisabled();
    expect(
      screen.getByRole("button", { name: "Apply to launchpads" }),
    ).toBeDisabled();
    expect(
      screen.getByRole("button", { name: "Enable existing PR threads…" }),
    ).toBeDisabled();
  });

  it("applies Auto-fix PR defaults to launchpads and eligible existing threads", async () => {
    const settings = createSettingsState();
    const getNavigationQueryPage = vi.fn(async (request: NavigationQueryRequest) => settingsQueryPage(request, {
      backend: "all" as const,
      fetchedAt: 1_000,
      unchanged: false,
      directories: [
        {
          key: "directory:/repo-a",
          kind: "directory" as const,
          label: "Repo A",
          threadKeys: [],
          needsAttentionCount: 0,
          launchpad: {
            directoryKey: "directory:/repo-a",
            directoryKind: "directory" as const,
            directoryLabel: "Repo A",
            backend: "codex" as const,
            executionMode: "default" as const,
            workMode: "local" as const,
            prompt: "",
            createdAt: 1,
            updatedAt: 1,
          },
        },
        {
          key: "directory:/repo-b",
          kind: "directory" as const,
          label: "Repo B",
          threadKeys: [],
          needsAttentionCount: 0,
          launchpad: {
            directoryKey: "directory:/repo-b",
            directoryKind: "directory" as const,
            directoryLabel: "Repo B",
            backend: "codex" as const,
            executionMode: "default" as const,
            workMode: "local" as const,
            prompt: "",
            createdAt: 1,
            updatedAt: 1,
          },
        },
      ],
      inboxThreadKeys: [],
      launchpadDefaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
      threads: [],
    }));
    const updateDirectoryLaunchpad = vi.fn(async (request) => ({
      launchpad: {
        directoryKey: request.directoryKey,
        directoryKind: "directory" as const,
        directoryLabel: request.directoryKey,
        backend: "codex" as const,
        executionMode: "default" as const,
        workMode: "local" as const,
        prompt: "",
        prAutoDispatchEnabled: request.patch.prAutoDispatchEnabled,
        createdAt: 1,
        updatedAt: 2,
      },
      defaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
    }));
    const setEligibleThreadsPrAutoDispatch = vi.fn(async (request) => ({
      enabled: request.enabled,
      eligibleThreadCount: 3,
      updatedThreadCount: request.dryRun ? 2 : 2,
    }));
    const desktopApi = {
      getNavigationQueryPage,
      releaseNavigationQuery: vi.fn(async () => {}),
      updateDirectoryLaunchpad,
      setEligibleThreadsPrAutoDispatch,
    } as unknown as Parameters<typeof SettingsScreen>[0]["desktopApi"];

    render(
      <SettingsScreen
        desktopApi={desktopApi}
        initialSection="git"
        settings={settings}
        onClose={() => undefined}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Apply to launchpads" }));
    expect(await screen.findByText("Apply to 2 launchpads?")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    await waitFor(() => {
      expect(updateDirectoryLaunchpad).toHaveBeenCalledTimes(2);
    });
    expect(updateDirectoryLaunchpad).toHaveBeenNthCalledWith(1, {
      directoryKey: "directory:/repo-a",
      patch: { prAutoDispatchEnabled: true },
      stickySettingsChanged: true,
    });
    expect(updateDirectoryLaunchpad).toHaveBeenNthCalledWith(2, {
      directoryKey: "directory:/repo-b",
      patch: { prAutoDispatchEnabled: true },
      stickySettingsChanged: true,
    });

    fireEvent.click(
      screen.getByRole("button", { name: "Enable existing PR threads…" }),
    );
    await waitFor(() => {
      expect(setEligibleThreadsPrAutoDispatch).toHaveBeenCalledWith({
        enabled: true,
        dryRun: true,
      });
    });
    expect(
      await screen.findByText("Enable Auto-fix PR for 2 existing threads?"),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Enable" }));
    await waitFor(() => {
      expect(setEligibleThreadsPrAutoDispatch).toHaveBeenLastCalledWith({
        enabled: true,
      });
    });
    expect(
      screen.getByText(
        "Enabled Auto-fix PR for 2 existing threads with a primary attached pull request.",
      ),
    ).toBeInTheDocument();
  });

  it("pins both axes from one tile click, and reports each slot's own version", async () => {
    const settings = createSettingsState(
      createSnapshot({
        updates: {
          channel: { value: "prerelease", source: "default" },
          train: { value: "beta", source: "default" },
          selectionSource: "inferred",
        },
      }),
    );
    const desktopApi = {
      readAppUpdateReleaseVersions: vi.fn(async () => ({
        fetchedAt: 1,
        stable: {
          latest: { version: "v1.0.1" },
          prerelease: { version: "v1.0.1" },
        },
        beta: {
          latest: { version: "v1.1.0-beta.2" },
          prerelease: { version: "v1.1.0-alpha.7" },
        },
      })),
    };

    render(
      <SettingsScreen
        initialSection="updates"
        desktopApi={desktopApi}
        settings={settings}
        onClose={() => undefined}
      />,
    );

    // Every slot states its own version. The two-control shape could not:
    // with the track control on Prerelease, the Stable button labelled
    // itself from `stable.latest` and the track buttons from the selected
    // train, so no reading of the pane showed all four at once.
    expect(
      await screen.findByRole("radio", { name: "Beta Prerelease — v1.1.0-alpha.7" }),
    ).toHaveAttribute("aria-checked", "true");
    expect(
      screen.getByRole("radio", { name: "Beta Latest — v1.1.0-beta.2" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("radio", { name: "Stable Latest — v1.0.1" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("radio", { name: "Stable Prerelease — v1.0.1" }),
    ).toBeInTheDocument();

    // While the selection is inferred the pane says so; a click pins it and
    // main derives `selection_source` from the patch naming both axes.
    expect(
      screen.getByText("Following the build you installed. Pick a slot to pin it."),
    ).toBeInTheDocument();

    fireEvent.click(
      screen.getByRole("radio", { name: "Beta Latest — v1.1.0-beta.2" }),
    );
    await waitFor(() => {
      expect(settings.writeConfig).toHaveBeenCalledWith({
        updates: {
          channel: "latest",
          train: "beta",
        },
      });
    });
  });

  it("blocks settings edits when the config file cannot be parsed", () => {
    render(
      <SettingsScreen
        settings={createSettingsState(
          createSnapshot({
            configError: "line 3: expected a key",
            configPath: "/tmp/pwragent/config.toml",
          }),
        )}
        onClose={() => undefined}
      />,
    );

    expect(screen.getByRole("alert")).toHaveTextContent("Settings config did not load");
    expect(screen.getByRole("alert")).toHaveTextContent("line 3: expected a key");
    expect(screen.getByRole("alert")).toHaveTextContent("/tmp/pwragent/config.toml");
    expect(screen.queryByRole("radio", { name: "TipTap with chips" })).not.toBeInTheDocument();
  });

  it("makes the MCP gateway and each connection switchable", async () => {
    const setMcpConnectionEnabled = vi.fn(async (
      request: SetMcpConnectionEnabledRequest,
    ): Promise<MutateMcpConnectionResponse> => ({
      connectionId: request.connectionId,
      connection: {
        id: "datadog",
        displayName: "Datadog",
        serverUrl: "https://mcp.datadoghq.com/mcp",
        authMode: "oauth" as const,
        kind: "remote" as const,
        enabled: request.enabled,
        createdAt: 0,
        updatedAt: 0,
        configured: true,
        state: "ready" as const,
      },
    }));
    const settings = createSettingsState();
    render(
      <SettingsScreen
        cachedBackends={[]}
        desktopApi={{
          listMcpConnections: async () => ({
            connections: [
              {
                id: "datadog",
                displayName: "Datadog",
                serverUrl: "https://mcp.datadoghq.com/mcp",
                authMode: "oauth",
                kind: "remote",
                enabled: true,
                createdAt: 0,
                updatedAt: 0,
                configured: true,
                state: "ready",
              },
            ],
          }),
          setMcpConnectionEnabled,
        }}
        initialSection="plugins"
        settings={settings}
        onClose={() => undefined}
      />,
    );

    fireEvent.click(
      await screen.findByRole("switch", { name: "Enable Datadog" }),
    );
    await waitFor(() => {
      expect(setMcpConnectionEnabled).toHaveBeenCalledWith({
        connectionId: "datadog",
        enabled: false,
      });
    });

    // The profile-wide switch is the one control that can withhold every
    // connection at once, so it writes the setting rather than the registry.
    fireEvent.click(
      screen.getByRole("switch", { name: "Managed MCP gateway" }),
    );
    await waitFor(() => {
      expect(settings.writeConfig).toHaveBeenCalledWith({
        general: { mcpGatewayEnabled: false },
      });
    });
  });

});


describe("SettingsScreen unsaved changes", () => {
  // Federation is the pane with explicit-save forms: leaving it used to throw
  // away whatever had been typed without saying so.
  const openFederation = async (): Promise<HTMLElement> => {
    const nav = screen.getByRole("navigation", { name: "Settings sections" });
    fireEvent.click(within(nav).getByRole("button", { name: "Federation" }));
    fireEvent.change(await screen.findByLabelText("Instance name"), {
      target: { value: "Studio Mac" },
    });
    return nav;
  };

  it("asks before a route leaves unsaved Federation edits behind", async () => {
    const settings = createSettingsState();
    render(<SettingsScreen settings={settings} onClose={() => undefined} />);
    const nav = await openFederation();

    // A jump to another section of the same pane keeps the form mounted.
    fireEvent.click(within(nav).getByRole("button", { name: "Tailscale" }));
    expect(screen.queryByRole("alertdialog")).toBeNull();

    fireEvent.click(within(nav).getByRole("button", { name: "General" }));
    const dialog = await screen.findByRole("alertdialog", {
      name: "Save changes to Federation?",
    });
    expect(screen.getByLabelText("Instance name")).toHaveValue("Studio Mac");

    fireEvent.click(within(dialog).getByRole("button", { name: "Keep editing" }));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(screen.getByLabelText("Instance name")).toHaveValue("Studio Mac");

    fireEvent.click(within(nav).getByRole("button", { name: "General" }));
    fireEvent.click(
      await screen.findByRole("button", { name: "Discard changes" }),
    );
    await waitFor(() =>
      expect(screen.queryByLabelText("Instance name")).toBeNull(),
    );
    fireEvent.click(within(nav).getByRole("button", { name: "Federation" }));
    expect(await screen.findByLabelText("Instance name")).toHaveValue("");
    expect(settings.writeConfig).not.toHaveBeenCalled();
  });

  it("drops the question about leaving when a newer request stays on the page", async () => {
    // The ⌘K palette opens over the prompt. A first result on another page
    // asked about the Federation edits; a second, on Federation itself,
    // leaves nothing behind. Answering the prompt afterwards must not carry
    // the operator to the first result's page.
    const settings = createSettingsState();
    const view = (props: Partial<Parameters<typeof SettingsScreen>[0]>) => (
      <SettingsScreen settings={settings} onClose={() => undefined} {...props} />
    );
    const { rerender } = render(view({}));
    await openFederation();

    rerender(view({
      initialSection: "general",
      openRequest: {
        id: 1,
        reveal: {
          kind: "field",
          label: "Confirm quit when threads or terminals are active",
          sectionSlug: "quit-confirmation",
        },
      },
    }));
    await screen.findByRole("alertdialog", { name: "Save changes to Federation?" });

    rerender(view({
      initialSection: "federation",
      openRequest: {
        id: 2,
        reveal: { kind: "field", label: "Instance name", sectionSlug: "configuration" },
      },
    }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    const field = screen.getByLabelText("Instance name");
    expect(field).toHaveValue("Studio Mac");
    await waitFor(() => expect(field).toHaveFocus());
  });

  it("saves on the way out, and stays put when the save fails", async () => {
    const writeConfig = vi.fn(async () => false);
    const settings = { ...createSettingsState(), writeConfig };
    const onClose = vi.fn();
    render(<SettingsScreen settings={settings} onClose={onClose} />);
    await openFederation();

    fireEvent.click(screen.getByRole("button", { name: /Exit Settings/ }));
    const dialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Save changes" }));

    await screen.findByText(/The changes were not saved/);
    expect(writeConfig).toHaveBeenCalledWith(
      expect.objectContaining({
        federation: expect.objectContaining({ instanceLabel: "Studio Mac" }),
      }),
    );
    expect(onClose).not.toHaveBeenCalled();

    writeConfig.mockResolvedValue(true);
    fireEvent.click(within(dialog).getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });

  it("hands the same check to the shell for routes outside Settings", async () => {
    // What App asks before a menu command, a notification, or history closes
    // the overlay from outside the pane.
    let confirmLeave: ConfirmSettingsLeave | undefined;
    render(
      <SettingsScreen
        registerLeaveGuard={(guard) => {
          confirmLeave = guard;
        }}
        settings={createSettingsState()}
        onClose={() => undefined}
      />,
    );
    await openFederation();

    const leave = vi.fn();
    act(() => confirmLeave?.(leave));
    await screen.findByRole("alertdialog");
    expect(leave).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Discard changes" }));
    await waitFor(() => expect(leave).toHaveBeenCalled());
  });
});

function settingsQueryPage<T extends {
  directories: Array<{ key: string; label: string; kind: NavigationDirectoryRow["kind"]; launchpad?: { backend: NavigationModelInventoryRow["backend"] } }>;
  threads?: Array<{ source: NavigationModelInventoryRow["backend"]; model?: string; fastMode?: boolean; modelMigrationRevision?: string }>;
}>(request: NavigationQueryRequest, fixture: T): NavigationQueryPage {
  const groups = new Map<string, NavigationModelInventoryRow>();
  for (const thread of fixture.threads ?? []) {
    if (request.backend && request.backend !== "all" && request.backend !== thread.source) continue;
    const key = JSON.stringify([thread.source, thread.model, thread.modelMigrationRevision]);
    const group = groups.get(key) ?? { backend: thread.source, model: thread.model, modelMigrationRevision: thread.modelMigrationRevision, threadCount: 0, fastThreadCount: 0 };
    group.threadCount += 1;
    if (thread.fastMode) group.fastThreadCount += 1;
    groups.set(key, group);
  }
  const counts = { total: [...groups.values()].reduce((count, group) => count + group.threadCount, 0), active: 0, unread: 0, review: 0 };
  return {
    protocol: 2, queryKey: JSON.stringify([request.query, request.backend]), generation: "fixture", ownerEpoch: "owner",
    countsRevision: "revision", coverage: { state: "complete" }, counts, entries: [], complete: true,
    ...(request.query.kind === "model-inventory" ? { modelGroups: [...groups.values()] } : {
      directories: fixture.directories.map((directory) => ({ key: directory.key, label: directory.label, kind: directory.kind,
        counts: { total: 0, active: 0, unread: 0, review: 0 }, pinnedRootCount: 0, unpinnedRootCount: 0,
        launchpadPresent: Boolean(directory.launchpad), launchpadBackend: directory.launchpad?.backend,
      })),
    }),
  };
}

function catalogRefreshState(
  state: Omit<ProviderCatalogRefreshState, "runId" | "startedAt">
    & Partial<Pick<ProviderCatalogRefreshState, "runId" | "startedAt">>,
): ProviderCatalogRefreshState {
  return { runId: 1, startedAt: 1_000, ...state };
}

function createCatalogRefreshApi() {
  let listener: ((state: ProviderCatalogRefreshState) => void) | undefined;
  const startProviderCatalogRefresh = vi.fn<
    NonNullable<DesktopApi["startProviderCatalogRefresh"]>
  >();
  const cancelProviderCatalogRefresh = vi.fn<
    NonNullable<DesktopApi["cancelProviderCatalogRefresh"]>
  >(async () => ({}));
  const readProviderCatalogRefresh = vi.fn<
    NonNullable<DesktopApi["readProviderCatalogRefresh"]>
  >(async () => ({}));
  const onProviderCatalogRefresh: NonNullable<
    DesktopApi["onProviderCatalogRefresh"]
  > = (callback) => {
    listener = callback;
    return () => {
      listener = undefined;
    };
  };
  return {
    api: {
      cancelProviderCatalogRefresh,
      onProviderCatalogRefresh,
      readProviderCatalogRefresh,
      startProviderCatalogRefresh,
    } satisfies Partial<DesktopApi>,
    cancelProviderCatalogRefresh,
    emit: (state: ProviderCatalogRefreshState) => listener?.(state),
    readProviderCatalogRefresh,
    startProviderCatalogRefresh,
  };
}

describe("Settings → Messaging safety gate", () => {
  type Patch = Parameters<DesktopSettingsState["writeConfig"]>[0];
  const MESSAGING_SUBS = [
    "telegram",
    undefined,
    "routes",
    "discord",
    "mattermost",
    "slack",
    "feishu",
    "line",
  ] as const;

  function unacknowledgedSnapshot(): DesktopSettingsSnapshot {
    const base = createSnapshot();
    return createSnapshot({
      general: {
        ...base.general,
        messagingAcknowledgment: { value: null, source: "default" },
      },
    });
  }

  /** Settings whose writes land in the snapshot, the way main answers them,
   *  so an acknowledgement written by the gate lifts it. */
  function StatefulSettings(props: {
    initial: DesktopSettingsSnapshot;
    writes: Patch[];
    replaceSecret: DesktopSettingsState["replaceSecret"];
    sub?: string;
    desktopApi?: DesktopApi;
  }) {
    const [snapshot, setSnapshot] = useState(props.initial);
    const settings: DesktopSettingsState = {
      ...createSettingsState(snapshot),
      replaceSecret: props.replaceSecret,
      writeConfig: async (patch) => {
        props.writes.push(patch);
        setSnapshot((current) => {
          const ack = patch.general?.messagingAcknowledgment;
          return ack === undefined
            ? current
            : {
                ...current,
                general: {
                  ...current.general,
                  messagingAcknowledgment: { value: ack, source: "config" },
                },
              };
        });
        return true;
      },
    };
    return (
      <SettingsScreen
        desktopApi={props.desktopApi}
        initialSection="messaging"
        initialSubsection={props.sub}
        settings={settings}
        onClose={() => undefined}
      />
    );
  }

  function secretInputs(): Element[] {
    return [...document.querySelectorAll('input[type="password"]')];
  }

  it("lets no provider be configured from any Messaging screen until an acknowledgement is on record", async () => {
    for (const sub of MESSAGING_SUBS) {
      const writes: Patch[] = [];
      const replaceSecret = vi.fn(async () => true);
      const generateMessagingPairingToken = vi.fn();
      const setMessagingEnabled = vi.fn();
      render(
        <StatefulSettings
          initial={unacknowledgedSnapshot()}
          writes={writes}
          replaceSecret={replaceSecret}
          sub={sub}
          desktopApi={{ generateMessagingPairingToken, setMessagingEnabled }}
        />,
      );
      await act(async () => undefined);
      // The harm first: a token field or an adapter switch on screen.
      expect(secretInputs()).toHaveLength(0);
      expect(screen.queryByRole("switch", { name: /Enabled/ })).toBeNull();
      const pane = await screen.findByRole("region", { name: "Messaging settings" });
      expect(within(pane).getByText(/I understand\./)).toBeInTheDocument();
      // Every control on the screen, clicked without ticking the box.
      for (const button of within(pane).getAllByRole("button")) {
        fireEvent.click(button);
      }
      await act(async () => undefined);
      expect(secretInputs()).toHaveLength(0);
      expect(screen.queryByRole("switch", { name: /Enabled/ })).toBeNull();
      expect(screen.queryByRole("dialog", { name: "Set up messaging" })).toBeNull();
      expect(writes).toEqual([]);
      expect(replaceSecret).not.toHaveBeenCalled();
      expect(generateMessagingPairingToken).not.toHaveBeenCalled();
      expect(setMessagingEnabled).not.toHaveBeenCalled();
      // The locked click points at the box instead of doing nothing.
      expect(
        pane.querySelector(".guided-setup__safety-ack-flash"),
      ).not.toBeNull();
      cleanup();
    }
  });

  it("records the acknowledgement in first-run setup's shape, then shows the forms", async () => {
    const writes: Patch[] = [];
    const base = unacknowledgedSnapshot();
    const initial = createSnapshot({
      ...base,
      messaging: {
        ...base.messaging,
        discord: {
          ...base.messaging.discord,
          enabled: { value: true, source: "config" },
        },
      },
    });
    render(
      <StatefulSettings
        initial={initial}
        writes={writes}
        replaceSecret={vi.fn(async () => true)}
        sub="telegram"
      />,
    );
    fireEvent.click(await screen.findByRole("checkbox", { name: /I understand\./ }));
    fireEvent.click(screen.getByRole("button", { name: "Continue to messaging settings" }));
    await screen.findByRole("region", { name: "Telegram messaging settings" });
    expect(writes).toHaveLength(1);
    const ack = writes[0]?.general?.messagingAcknowledgment;
    expect(Object.keys(writes[0] ?? {})).toEqual(["general"]);
    expect(ack?.providers).toEqual(["discord", "telegram"]);
    expect(new Date(ack?.acknowledgedAt ?? "").toISOString()).toBe(ack?.acknowledgedAt);
    expect(secretInputs().length).toBeGreaterThan(0);
  });

  it("opens the guided Telegram setup from the gate after recording the acknowledgement", async () => {
    const writes: Patch[] = [];
    render(
      <StatefulSettings
        initial={unacknowledgedSnapshot()}
        writes={writes}
        replaceSecret={vi.fn(async () => true)}
      />,
    );
    const guided = await screen.findByRole("button", {
      name: "Set up Telegram step by step →",
    });
    fireEvent.click(guided);
    expect(screen.queryByRole("dialog", { name: "Set up messaging" })).toBeNull();
    fireEvent.click(screen.getByRole("checkbox", { name: /I understand\./ }));
    fireEvent.click(guided);
    const dialog = await screen.findByRole("dialog", { name: "Set up messaging" });
    expect(
      await within(dialog).findByRole("heading", { name: "Connect Telegram" }),
    ).toBeInTheDocument();
    expect(within(dialog).getByLabelText("Bot token")).toBeInTheDocument();
    expect(writes[0]?.general?.messagingAcknowledgment?.providers).toEqual(["telegram"]);
    // Opening the step switches nothing on: with no token stored, skipping
    // it or closing the flow must not leave the adapter enabled.
    expect(writes.filter((patch) => patch.messaging?.telegram?.enabled)).toEqual([]);
  });

  it("puts the safety screen back over a guided provider step when the record is cleared", async () => {
    const replaceSecret = vi.fn(async () => true);
    const acknowledged = createSnapshot();
    const settings = createSettingsState(acknowledged);
    const view = render(
      <SettingsScreen
        initialSection="messaging"
        settings={{ ...settings, replaceSecret }}
        onClose={() => undefined}
      />,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Set up Telegram" }));
    const dialog = await screen.findByRole("dialog", { name: "Set up messaging" });
    expect(within(dialog).getByLabelText("Bot token")).toBeInTheDocument();

    // Another window clears the acknowledgement in Settings → General.
    view.rerender(
      <SettingsScreen
        initialSection="messaging"
        settings={{ ...settings, snapshot: unacknowledgedSnapshot(), replaceSecret }}
        onClose={() => undefined}
      />,
    );
    const reopened = screen.getByRole("dialog", { name: "Set up messaging" });
    expect(within(reopened).queryByLabelText("Bot token")).toBeNull();
    expect(within(reopened).getByText(/I understand\./)).toBeInTheDocument();
    expect(replaceSecret).not.toHaveBeenCalled();
    // It comes back unticked: Continue can't rewrite the record until the
    // operator ticks the box again.
    expect(
      within(reopened).getByRole("checkbox", { name: /I understand\./ }),
    ).not.toBeChecked();
    vi.mocked(settings.writeConfig).mockClear();
    fireEvent.click(
      within(reopened).getByRole("button", { name: "Continue with messaging →" }),
    );
    expect(settings.writeConfig).not.toHaveBeenCalled();
  });
});

describe("SettingsScreen search", () => {
  const QUIT = "Confirm quit when threads or terminals are active";

  function searchField() {
    return screen.getByRole("combobox", { name: "Search settings" });
  }

  function typeSearch(query: string) {
    fireEvent.change(searchField(), { target: { value: query } });
  }

  function options() {
    return within(screen.getByRole("listbox", { name: "Settings search results" })).getAllByRole("option");
  }

  it("lists matching settings with where each lives, in place of the section list", () => {
    render(<SettingsScreen initialSection="about" settings={createSettingsState()} onClose={() => undefined} />);
    const sections = document.querySelector(".settings-nav__sections")!;
    expect(sections).not.toHaveAttribute("hidden");
    expect(searchField()).toHaveAttribute("aria-expanded", "false");

    // "quit warning" is a keyword; neither word is in the label together.
    typeSearch("quit warning");
    expect(sections).toHaveAttribute("hidden");
    expect(searchField()).toHaveAttribute("aria-expanded", "true");
    const first = options()[0]!;
    expect(first).toHaveTextContent(QUIT);
    expect(first).toHaveTextContent("General › App");
    expect(first).toHaveAttribute("aria-selected", "true");
    expect(searchField()).toHaveAttribute("aria-activedescendant", first.id);
    expect(screen.getByRole("status")).toHaveTextContent(/^\d+ results?$/);
  });

  it("finds the Providers list's actions by their names and former catalog labels", () => {
    render(<SettingsScreen initialSection="about" settings={createSettingsState()} onClose={() => undefined} />);
    for (const query of ["discovered models", "model catalog", "refresh all providers", "set up an agent"]) {
      typeSearch(query);
      expect(options()[0]).toHaveTextContent("Providers");
      expect(options()[0]).toHaveTextContent("AI Providers");
    }
    fireEvent.click(options()[0]!);
    const providers = screen.getByRole("region", { name: "Providers" });
    expect(within(providers).getByRole("button", { name: "Refresh all providers" }))
      .toBeInTheDocument();
    expect(within(providers).getByRole("button", { name: /Set up an agent/ }))
      .toBeInTheDocument();
  });

  it("says so when nothing matches", () => {
    render(<SettingsScreen initialSection="about" settings={createSettingsState()} onClose={() => undefined} />);
    typeSearch("zzqx");
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
    expect(screen.getByText("No settings match “zzqx”.")).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("No settings match zzqx");
  });

  it("moves the active result with the arrows, wrapping at either end, and keeps focus in the field", () => {
    render(<SettingsScreen initialSection="about" settings={createSettingsState()} onClose={() => undefined} />);
    typeSearch("codex");
    searchField().focus();
    const all = options();
    const [first, second] = all;
    const last = all.at(-1)!;
    fireEvent.keyDown(searchField(), { key: "ArrowDown" });
    expect(searchField()).toHaveAttribute("aria-activedescendant", second!.id);
    expect(second).toHaveAttribute("aria-selected", "true");
    fireEvent.keyDown(searchField(), { key: "ArrowUp" });
    expect(searchField()).toHaveAttribute("aria-activedescendant", first!.id);
    fireEvent.keyDown(searchField(), { key: "ArrowUp" });
    expect(searchField()).toHaveAttribute("aria-activedescendant", last.id);
    fireEvent.keyDown(searchField(), { key: "ArrowDown" });
    expect(searchField()).toHaveAttribute("aria-activedescendant", first!.id);
    expect(searchField()).toHaveFocus();
  });

  it("leaves keys that compose text in an input method to the IME", () => {
    render(<SettingsScreen initialSection="about" settings={createSettingsState()} onClose={() => undefined} />);
    typeSearch("codex");
    searchField().focus();
    const [first] = options();
    // Enter commits a composed character; it must not open a result.
    const enter = createEvent.keyDown(searchField(), { key: "Enter", isComposing: true });
    fireEvent(searchField(), enter);
    expect(enter.defaultPrevented).toBe(false);
    fireEvent.keyDown(searchField(), { key: "Process", keyCode: 229 });
    fireEvent.keyDown(searchField(), { key: "ArrowDown", isComposing: true });
    expect(searchField()).toHaveAttribute("aria-activedescendant", first!.id);
    expect(screen.getByRole("navigation", { name: "Settings sections" })).toBeInTheDocument();
    expect(options()[0]).not.toHaveClass("is-opened");
  });

  it("opens a result's page, opens its collapsed card, and puts focus on the setting", async () => {
    render(<SettingsScreen initialSection="about" settings={createSettingsState()} onClose={() => undefined} />);
    // Collapse the card first: a revealed field must not stay behind its header.
    fireEvent.click(screen.getByRole("button", { name: "General" }));
    const header = await screen.findByRole("button", { name: "App" });
    fireEvent.click(header);
    expect(header).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(screen.getByRole("button", { name: "About" }));

    typeSearch("confirm quit");
    searchField().focus();
    fireEvent.keyDown(searchField(), { key: "Enter" });

    const control = await screen.findByRole("switch", { name: QUIT });
    await waitFor(() => expect(control).toHaveFocus());
    expect(screen.getByRole("button", { name: "App" })).toHaveAttribute("aria-expanded", "true");
    expect(control.closest(".settings-field")).toHaveAttribute("data-search-revealed");
    // The results stay, so another one is a keystroke away.
    expect(options()[0]).toHaveClass("is-opened");
  });

  it("clears the query on Escape and brings the section list back", () => {
    render(<SettingsScreen initialSection="about" settings={createSettingsState()} onClose={() => undefined} />);
    typeSearch("theme");
    searchField().focus();
    const escape = createEvent.keyDown(searchField(), { key: "Escape" });
    fireEvent(searchField(), escape);
    expect(escape.defaultPrevented).toBe(true);
    expect(searchField()).toHaveValue("");
    expect(searchField()).toHaveFocus();
    expect(document.querySelector(".settings-nav__sections")).not.toHaveAttribute("hidden");
    // Empty, Escape is left for whatever is behind the field.
    const second = createEvent.keyDown(searchField(), { key: "Escape" });
    fireEvent(searchField(), second);
    expect(second.defaultPrevented).toBe(false);
  });

  it("focuses the field on / outside a text field and on the app's Find chord", () => {
    const { rerender } = render(
      <SettingsScreen initialSection="general" settings={createSettingsState()} onClose={() => undefined} />,
    );
    const exit = screen.getByRole("button", { name: /Exit Settings/ });
    exit.focus();
    fireEvent.keyDown(exit, { key: "/" });
    expect(searchField()).toHaveFocus();

    // Typed into a text field, `/` is text.
    const input = document.createElement("input");
    document.body.append(input);
    input.focus();
    const slash = createEvent.keyDown(input, { key: "/" });
    fireEvent(input, slash);
    expect(slash.defaultPrevented).toBe(false);
    expect(input).toHaveFocus();
    input.remove();

    // Pressed in a popover open over Settings, such as the surface picker's
    // panel, `/` stays with it: moving focus out left the panel open over
    // the sheet with focus behind it.
    const popover = document.createElement("div");
    popover.setAttribute("role", "dialog");
    const action = document.createElement("button");
    popover.append(action);
    document.body.append(popover);
    action.focus();
    const inPopover = createEvent.keyDown(action, { key: "/" });
    fireEvent(action, inPopover);
    expect(inPopover.defaultPrevented).toBe(false);
    expect(action).toHaveFocus();
    popover.remove();

    exit.focus();
    rerender(
      <SettingsScreen initialSection="general" searchFocusRequest={1} settings={createSettingsState()} onClose={() => undefined} />,
    );
    expect(searchField()).toHaveFocus();
  });

  it("says to connect Linear before its paste switch exists, and reveals the switch once it does", async () => {
    const linear: McpConnectionStatus = {
      id: "linear", displayName: "Linear", serverUrl: "https://mcp.linear.app/mcp",
      authMode: "oauth", kind: "remote", enabled: true, createdAt: 1, updatedAt: 1, configured: true,
      state: "ready", linearPasteImages: true,
    };
    let connections: McpConnectionStatus[] = [];
    const desktopApi: DesktopApi = {
      listMcpConnections: vi.fn(async () => ({ connections, linearPasteImages: true })),
      listCodexMcpServers: vi.fn(async () => ({ codexHome: "/fixture", detail: "toolsAndAuthOnly" as const, servers: [] })),
      setLinearPasteImages: vi.fn(async () => undefined),
    };
    const { unmount } = render(
      <SettingsScreen desktopApi={desktopApi} initialSection="about" settings={createSettingsState()} onClose={() => undefined} />,
    );
    typeSearch("linear images");
    await waitFor(() => expect(options()[0]).toHaveTextContent("Connect Linear first"));
    unmount();

    connections = [linear];
    render(
      <SettingsScreen desktopApi={desktopApi} initialSection="about" settings={createSettingsState()} onClose={() => undefined} />,
    );
    typeSearch("linear images");
    await waitFor(() => expect(options()[0]).not.toHaveTextContent("Connect Linear first"));
    expect(options()[0]).toHaveTextContent("Attach images in text pasted from Linear");
    searchField().focus();
    fireEvent.keyDown(searchField(), { key: "Enter" });
    const control = await screen.findByRole("switch", { name: "Attach images in text pasted from Linear" });
    await waitFor(() => expect(control).toHaveFocus());
    expect(control.parentElement).toHaveAttribute("data-search-revealed");
  });
});

describe("SettingsScreen search: states and handoffs", () => {
  function searchField() {
    return screen.getByRole("combobox", { name: "Search settings" });
  }

  it("says to review the messaging safety notice before a messaging setting can open", () => {
    const snapshot = createSnapshot();
    snapshot.general.messagingAcknowledgment = { value: null, source: "default" } as typeof snapshot.general.messagingAcknowledgment;
    render(<SettingsScreen initialSection="about" settings={createSettingsState(snapshot)} onClose={() => undefined} />);
    fireEvent.change(searchField(), { target: { value: "input debounce" } });
    const first = within(screen.getByRole("listbox")).getAllByRole("option")[0]!;
    expect(first).toHaveTextContent("Input debounce");
    expect(first).toHaveTextContent("Review the messaging safety notice first");
  });

  it("leaves focus in a dialog over Settings when the Find chord arrives", () => {
    const { rerender } = render(
      <SettingsScreen initialSection="about" settings={createSettingsState()} onClose={() => undefined} />,
    );
    const dialog = document.createElement("div");
    dialog.setAttribute("aria-modal", "true");
    const inside = document.createElement("button");
    dialog.append(inside);
    document.body.append(dialog);
    inside.focus();
    rerender(
      <SettingsScreen initialSection="about" searchFocusRequest={1} settings={createSettingsState()} onClose={() => undefined} />,
    );
    expect(inside).toHaveFocus();
    dialog.remove();
  });

  it("still scrolls to a card from its nav row after search revealed that card", async () => {
    const scrolled: Element[] = [];
    // The card itself, which is what both the nav and a reveal scroll to.
    const isActivityCard = (element: Element) =>
      element.matches("section.settings-panel")
      && element.querySelector("h2")?.textContent === "Recent Federation Activity";
    const scrollIntoView = vi.fn(function (this: Element) {
      scrolled.push(this);
    });
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: scrollIntoView });
    try {
      render(<SettingsScreen initialSection="federation" settings={createSettingsState()} onClose={() => undefined} />);
      // The card's own result: its nav row is "Activity", which this query
      // does not match, so the search reveals the card itself.
      fireEvent.change(searchField(), { target: { value: "recent federation activity" } });
      const card = within(screen.getByRole("listbox")).getAllByRole("option")[0]!;
      expect(card).toHaveTextContent(/^Recent Federation Activity/);
      fireEvent.click(card);
      await waitFor(() => expect(scrolled.some(isActivityCard)).toBe(true));
      // Let the reveal's own follow-up alignment frame run before counting.
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
      scrolled.length = 0;
      fireEvent.change(searchField(), { target: { value: "" } });
      const nav = screen.getByRole("navigation", { name: "Settings sections" });
      fireEvent.click(within(nav).getByRole("button", { name: "Activity" }));
      await waitFor(() => expect(scrolled.some(isActivityCard)).toBe(true));
    } finally {
      delete (HTMLElement.prototype as { scrollIntoView?: unknown }).scrollIntoView;
    }
  });
});

describe("SettingsScreen search: keyboard model", () => {
  type Step =
    | { kind: "type"; text: string }
    | { kind: "key"; key: "ArrowDown" | "ArrowUp" | "Enter" | "Escape" }
    | { kind: "clear" };
  const stepArbitrary: fc.Arbitrary<Step> = fc.oneof(
    fc.record({ kind: fc.constant("type" as const), text: fc.constantFrom("codex", "linear", "quit", "zzqx", "  ", "!!", "git token", "Théme") }),
    fc.record({ kind: fc.constant("key" as const), key: fc.constantFrom("ArrowDown", "ArrowUp", "Enter", "Escape") }),
    fc.constant({ kind: "clear" as const }),
  );

  // After every step the combobox describes what is on screen: expanded
  // exactly when a listbox renders, its active descendant the one selected
  // option, and the section list hidden exactly while a query is showing.
  function checkCombobox(label: string) {
    const field = screen.getByRole("combobox", { name: "Search settings" });
    const query = (field as HTMLInputElement).value;
    const listbox = screen.queryByRole("listbox", { name: "Settings search results" });
    const selected = listbox ? within(listbox).getAllByRole("option").filter((option) => option.getAttribute("aria-selected") === "true") : [];
    const active = field.getAttribute("aria-activedescendant");
    expect({
      label,
      expanded: field.getAttribute("aria-expanded") === "true",
      controls: field.getAttribute("aria-controls") ?? undefined,
      activeIsSelected: active ? selected.length === 1 && selected[0]!.id === active : selected.length === 0,
      sectionsHidden: document.querySelector(".settings-nav__sections")!.hasAttribute("hidden"),
    }).toEqual({
      label,
      expanded: listbox !== null,
      controls: listbox?.id,
      activeIsSelected: true,
      sectionsHidden: query.trim() !== "",
    });
  }

  async function replaySteps(steps: readonly Step[]) {
    const view = render(<SettingsScreen initialSection="about" settings={createSettingsState()} onClose={() => undefined} />);
    try {
      const field = screen.getByRole("combobox", { name: "Search settings" });
      field.focus();
      for (const [index, step] of steps.entries()) {
        if (step.kind === "type") {
          fireEvent.change(field, { target: { value: step.text } });
        } else if (step.kind === "clear") {
          const clear = screen.queryByRole("button", { name: "Clear search" });
          if (clear) fireEvent.click(clear);
        } else {
          const active = field.getAttribute("aria-activedescendant");
          fireEvent.keyDown(field, { key: step.key });
          if (step.key === "Enter" && active) {
            // Enter opens the active result, and only that one.
            expect([...document.querySelectorAll(".settings-search-results__option.is-opened")].map((option) => option.id))
              .toEqual([active]);
          }
        }
        checkCombobox(`${index}: ${JSON.stringify(step)}`);
      }
    } finally {
      view.unmount();
    }
  }

  // Shrunk from a mutant that kept `aria-expanded` on while a punctuation-only
  // query matched nothing: the field then pointed at a listbox that was not
  // rendered (axe aria-valid-attr-value).
  it("does not claim a listbox for a query that matches nothing", async () => {
    await replaySteps([{ kind: "type", text: "!!" }, { kind: "type", text: "codex" }]);
  });

  it("keeps the combobox truthful through any sequence of typing and keys", async () => {
    await fc.assert(fc.asyncProperty(fc.array(stepArbitrary, { minLength: 1, maxLength: 12 }), replaySteps), { numRuns: 5 });
  });
});
