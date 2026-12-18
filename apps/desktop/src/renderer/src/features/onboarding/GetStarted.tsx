import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from "react";
import type { AcpAgentSettingsEntry, BackendSummary } from "@pwragent/shared/contracts/backend";
import type {
  DesktopBootInfo,
  DesktopSettingsConfigPatch,
  DesktopSettingsSnapshot,
  DiscoverRecentProjectsRequest,
  DiscoverRecentProjectsResponse,
  RecentProjectAgent,
} from "@pwragent/shared/contracts/settings";
import { mergeRecentProjectDiscoveries } from "@pwragent/shared/recent-project-discovery";
import type { DesktopApi } from "../../lib/desktop-api";
import { BACKEND_SUMMARIES_REFRESH_EVENT } from "../../lib/useBackendSummaries";
import { useModalDialog } from "../../lib/useModalDialog";
import type { ClaudeSignInControls } from "../notifications/useClaudeSignIn";
import { findCodexLaunchFailure } from "../notifications/CodexLaunchNotice";
import { acpSignInGuidance } from "../settings/acp-agent-copy";
import {
  ManagedRuntimeProgressStrip,
  useManagedRuntimeProgress,
} from "../settings/ManagedRuntimeProgress";
import { useOpenAiCodexInstall } from "../settings/useOpenAiCodexInstall";
import type { DesktopSettingsState } from "../settings/useDesktopSettings";
import type { ManagedRuntimeProgress } from "../../../../shared/managed-runtime-progress";
import type { AntigravitySetupRequest, AntigravitySetupResult } from "../../../../shared/antigravity-setup";
import {
  CheckIcon,
  CloseIcon,
  GrokIcon,
  OpenAIIcon,
  TerminalIcon,
} from "../../icons";
import {
  acpAgentState,
  canStartWithAgents,
  claudeAgentState,
  codexAgentState,
  codexInstallOffer,
  getStartedAgentAction,
  getStartedHeadline,
  getStartedStartHint,
  planBootstrapProvision,
  selectedCodexCandidate,
  type CodexInstallOffer,
  type CodexSignInState,
  type GetStartedAgentState,
} from "./get-started-agents";
import {
  addManualProjectChoice,
  checkedProjectPaths,
  compareAgents,
  isProjectChecked,
  keepListedChoices,
  mergeManualProjects,
  projectKey,
  projectRecencyLabel,
  projectScanNotices,
  rankProjectCandidates,
  selectAllProjects,
  selectNoProjects,
  splitProjectCandidates,
  type ProjectCandidate,
  type ProjectScanNotice,
} from "./get-started-projects";
import { provisionPairedProfiles } from "./provisionPairedProfiles";

/**
 * First run, on one page: every agent on this computer with the one step
 * each still needs, then Start. Thread presentation, extra Codex profiles
 * and messaging are not asked here; they live in Settings, so nothing
 * optional stands between a new install and its first thread.
 *
 * A fresh install runs in the throwaway bootstrap profile. Start creates
 * the real profile (`default`, or the name the launch asked for), carries
 * the bootstrap settings over, opens PwrAgent in it, and quits this
 * instance. The new window lands on the composer by itself. In an existing
 * profile (Help → Replay Onboarding, or Run setup from the no-provider
 * notice) Start just closes the page.
 */
export function GetStarted(props: {
  /** Help → Replay Onboarding or Run setup: never touches profiles. */
  isReplay: boolean;
  bootInfo: DesktopBootInfo | null;
  settings: DesktopSettingsState;
  desktopApi?: DesktopApi;
  claudeSignIn?: ClaudeSignInControls;
  /** Start in an existing profile. */
  onComplete: () => Promise<void> | void;
  /** Closed without starting. `persistCompleted` marks first run done. */
  onDismiss: (persistCompleted: boolean) => void;
}) {
  const requestedName = props.bootInfo?.decisionKind === "missing-named-profile" && !props.isReplay
    ? props.bootInfo.requestedProfileName?.trim() || undefined
    : undefined;
  const inBootstrapMode = props.bootInfo?.mode === "bootstrap";
  const [confirmingProfile, setConfirmingProfile] = useState(Boolean(requestedName));
  // A profile the launch named gets its own Codex login by default, as it
  // always has. A plain first run shares this computer's.
  const [separateLogin, setSeparateLogin] = useState(Boolean(requestedName));
  const [submitting, setSubmitting] = useState(false);
  const [startError, setStartError] = useState<string>();
  const [dismissModalOpen, setDismissModalOpen] = useState(false);

  const handleClose = useCallback((): void => {
    if (submitting) return;
    if (inBootstrapMode && !props.isReplay) {
      setDismissModalOpen(true);
      return;
    }
    props.onDismiss(false);
  }, [inBootstrapMode, props, submitting]);

  const dialogRef = useModalDialog({
    onClose: handleClose,
    initialFocus: "dialog",
  });

  const agents = useGetStartedAgents({
    settings: props.settings,
    desktopApi: props.desktopApi,
    separateLogin,
  });

  // Codex projects are read with the Codex this page finds, so the first
  // look waits for the first agent check, and looks again once a Codex
  // turns up. A replay never imports projects again, so it does not look.
  const [agentsChecked, setAgentsChecked] = useState(false);
  useEffect(() => {
    if (!agents.refreshing) setAgentsChecked(true);
  }, [agents.refreshing]);
  // Claude Code's history is read only once it is signed in, so a sign-in
  // or install on this page looks again. Once is enough: a later recheck
  // that passes through "checking" must not throw away the list.
  const claudeReady = agents.rows.some((row) => row.definition.id === "claude" && row.state.kind === "ready");
  const [claudeWasReady, setClaudeWasReady] = useState(false);
  useEffect(() => {
    if (claudeReady) setClaudeWasReady(true);
  }, [claudeReady]);
  const projects = useGetStartedProjects({
    desktopApi: props.desktopApi,
    enabled: !props.isReplay,
    ready: agentsChecked,
    includeCodex: !separateLogin,
    codexInstalled: Boolean(selectedCodexCandidate(props.settings.snapshot)),
    claudeReady: claudeWasReady,
  });
  const checkedPathsRef = useRef<string[]>([]);
  checkedPathsRef.current = projects.checkedPaths;

  // An in-app Claude Code sign-in ends when its CLI exits, which can come
  // after the window regains focus. Check again then, so the row does not
  // keep saying Needs sign-in.
  const claudeSigningIn = props.claudeSignIn?.signingIn ?? false;
  const wasClaudeSigningIn = useRef(claudeSigningIn);
  const refreshAgents = agents.refresh;
  useEffect(() => {
    if (wasClaudeSigningIn.current && !claudeSigningIn) void refreshAgents();
    wasClaudeSigningIn.current = claudeSigningIn;
  }, [claudeSigningIn, refreshAgents]);

  const provisionAndOpen = useCallback(
    async (useSeparateLogin: boolean, options?: { withoutAgent?: boolean }): Promise<void> => {
      const api = props.desktopApi;
      const profileName = bootstrapProvisionProfileName(props.bootInfo);
      if (!api?.createPwrAgentProfile) {
        props.onDismiss(false);
        return;
      }
      const plan = planBootstrapProvision({
        profileName,
        separateLogin: useSeparateLogin,
        withoutAgent: options?.withoutAgent === true,
      });
      if (plan.codexProfileModel !== undefined) {
        await props.settings.writeConfig({
          general: { codexProfileModel: plan.codexProfileModel },
        } satisfies DesktopSettingsConfigPatch);
      }
      let target: string | undefined = plan.profileName;
      // The new profile registers these the first time it starts; this
      // bootstrap profile's own state is thrown away.
      const seedProjectPaths = checkedPathsRef.current;
      if (plan.pairCodexProfile) {
        // A PwrAgent profile paired with a Codex login of the same name.
        // Its Codex sign-in happens in the new window, under Settings →
        // Profiles, so this page never signs in the wrong account.
        target = (await provisionPairedProfiles(api, [plan.profileName], { seedProjectPaths }))[0];
      } else {
        await api.createPwrAgentProfile({
          profile: plan.profileName,
          seedOnboardingCompleted: true,
          ...(seedProjectPaths.length > 0 ? { seedProjectPaths } : {}),
        });
      }
      if (!target) return;
      if (api.graduateBootstrapConfigToProfile) {
        try {
          await api.graduateBootstrapConfigToProfile({ targetProfile: target });
        } catch (caught) {
          console.warn(`Get started: graduateBootstrapConfigToProfile failed for "${target}"`, caught);
        }
      }
      const handedOff = await openProfileAndQuitBootstrap(api, target, inBootstrapMode);
      // Not handed off: the new window never reported in, or could not
      // open. The profile exists, so a second Start would only fail; close
      // this page and leave the bootstrap window up as the fallback.
      if (!handedOff) {
        if (plan.fallbackCompletion === "dismiss-without-agent") {
          props.onDismiss(true);
        } else {
          await props.onComplete();
        }
      }
    },
    [inBootstrapMode, props],
  );

  const start = useCallback(
    async (options?: { withoutAgent?: boolean }): Promise<void> => {
      if (submitting) return;
      setSubmitting(true);
      setStartError(undefined);
      try {
        if (props.isReplay || !inBootstrapMode) {
          if (!props.isReplay) await registerCheckedProjects(props.desktopApi, checkedPathsRef.current);
          if (options?.withoutAgent && !props.isReplay) {
            props.onDismiss(true);
            return;
          }
          await props.onComplete();
          return;
        }
        await provisionAndOpen(separateLogin, { withoutAgent: options?.withoutAgent === true });
      } catch (caught) {
        console.warn("Get started: Start failed", caught);
        setStartError(caught instanceof Error ? caught.message : String(caught));
      } finally {
        setSubmitting(false);
        setDismissModalOpen(false);
      }
    },
    [inBootstrapMode, props, provisionAndOpen, separateLogin, submitting],
  );

  const exitApp = useCallback((): void => {
    if (props.desktopApi?.quitApp) {
      void props.desktopApi.quitApp();
    } else {
      props.onDismiss(false);
    }
  }, [props]);

  const codexInstalled = Boolean(selectedCodexCandidate(props.settings.snapshot));
  const readyCount = agents.rows.filter((row) => row.state.kind === "ready").length;
  const startReady = canStartWithAgents(agents.rows.map((row) => row.state));
  const headline = getStartedHeadline({ readyCount, refreshing: agents.refreshing });
  const startHint = getStartedStartHint({ readyCount, refreshing: agents.refreshing });
  const eyebrow = props.isReplay ? "Replay" : requestedName ? "Set up profile" : "Welcome";
  const crumb = confirmingProfile ? "Confirm new profile" : "Get started";

  return (
    <div
      ref={dialogRef}
      className="get-started-overlay"
      role="dialog"
      aria-modal="true"
      aria-label="Get started"
      tabIndex={-1}
    >
      <div className="get-started-overlay__scrim" />
      <div className="get-started">
        <header className="get-started__titlebar">
          <span className="get-started__eyebrow">{eyebrow}</span>
          <span className="get-started__sep" aria-hidden="true">/</span>
          <span className="get-started__crumb">{crumb}</span>
          <span className="get-started__spacer" />
          <button
            type="button"
            className="get-started__close"
            aria-label="Close setup"
            onClick={handleClose}
          >
            <CloseIcon />
          </button>
        </header>
        {confirmingProfile && requestedName ? (
          <ConfirmProfile
            name={requestedName}
            submitting={submitting}
            onContinue={() => setConfirmingProfile(false)}
            onQuit={exitApp}
          />
        ) : (
          <>
            <div className="get-started__body">
              <header className="get-started__head">
                <h1 className="get-started__title">{headline}</h1>
                <p className="get-started__sub">
                  PwrAgent runs the coding agents already on this computer.
                  Each provider bills you for its own usage. PwrAgent has no
                  account of its own and collects no usage data.
                </p>
              </header>
              {requestedName ? (
                <CodexLoginChoice
                  profileName={requestedName}
                  separate={separateLogin}
                  onChange={setSeparateLogin}
                />
              ) : null}
              <AgentList
                agents={agents}
                desktopApi={props.desktopApi}
                claudeSignIn={props.claudeSignIn}
              />
              {projects.status === "off" ? null : (
                <ProjectList
                  projects={projects}
                  showCodexThreadsNote={codexInstalled && !separateLogin}
                />
              )}
              {startError ? (
                <p className="get-started__error" role="alert">
                  PwrAgent couldn&rsquo;t finish setting up: {startError}
                </p>
              ) : null}
              <p className="get-started__fine">
                Thread layout, more profiles, and messaging are in Settings
                whenever you want them.
              </p>
              <p className="get-started__fine">{TRADEMARK_NOTE}</p>
            </div>
            <footer className="get-started__footer">
              {props.isReplay || !startReady ? (
                <button
                  type="button"
                  className="get-started__btn get-started__btn--link"
                  disabled={submitting}
                  onClick={() => void start({ withoutAgent: true })}
                >
                  {props.isReplay ? "Close" : "Start without an agent"}
                </button>
              ) : null}
              <span className="get-started__spacer" />
              {startHint ? (
                <span className="get-started__hint" id="get-started-start-hint">
                  {startHint}
                </span>
              ) : null}
              <button
                type="button"
                className="get-started__btn get-started__btn--primary"
                disabled={!startReady || submitting}
                aria-describedby={startHint ? "get-started-start-hint" : undefined}
                onClick={() => void start()}
              >
                {submitting ? "Starting…" : props.isReplay ? "Done" : "Start"}
              </button>
            </footer>
          </>
        )}
        {dismissModalOpen ? (
          <DismissConfirmModal
            profileName={requestedName}
            separateLogin={separateLogin}
            submitting={submitting}
            onCancel={() => setDismissModalOpen(false)}
            onContinueWithoutAgent={() => void start({ withoutAgent: true })}
            onExit={exitApp}
          />
        ) : null}
      </div>
    </div>
  );
}

/**
 * The profile name a bootstrap Start provisions. A profile pinned with
 * `PWRAGENT_PROFILE` or `--profile` is resolved first on every launch, so
 * the profile must carry that exact name or the next boot looks for it
 * again and reopens this page. With no name asked for, it is `default`.
 */
export function bootstrapProvisionProfileName(
  bootInfo: DesktopBootInfo | null | undefined,
): string {
  const requested = bootInfo?.decisionKind === "missing-named-profile"
    ? bootInfo.requestedProfileName?.trim()
    : undefined;
  return requested || "default";
}

/**
 * Transitions the bootstrap instance into the newly created profile.
 *
 * Prefers in-process graduation (`activateGraduatedBootstrapProfile`), which
 * swaps `.bootstrap/` out for `targetProfile` inside the same Electron process
 * and reloads the window directly into the active profile — eliminating the
 * cross-process relaunch tax, the blind post-heartbeat sleep, and the dev-mode
 * quit. If another live instance already owns `targetProfile`, main focuses it
 * and this bootstrap instance quits immediately.
 *
 * Falls back to cross-process launch + renderer-ready heartbeat handoff when
 * `activateGraduatedBootstrapProfile` is unavailable. Leaving the bootstrap
 * open on a timeout keeps a window on screen if the new one never comes up.
 *
 * Resolves `true` once this instance is reloading or quitting, so the caller
 * leaves the page up for the moment before reload/close.
 */
async function openProfileAndQuitBootstrap(
  api: DesktopApi,
  targetProfile: string,
  inBootstrapMode: boolean,
): Promise<boolean> {
  if (inBootstrapMode && api.activateGraduatedBootstrapProfile) {
    try {
      const result = await api.activateGraduatedBootstrapProfile({
        profile: targetProfile,
      });
      if (result.status === "activated") {
        return true;
      }
      if (result.status === "focused-existing") {
        if (!api.quitApp) return false;
        try {
          await api.quitApp();
          return true;
        } catch (caught) {
          console.warn("Get started: quitApp after focusing existing profile failed", caught);
          return false;
        }
      }
      return false;
    } catch (caught) {
      console.warn(
        `Get started: in-process graduation for "${targetProfile}" failed; falling back`,
        caught,
      );
    }
  }

  if (!api.openPwrAgentProfile) return false;
  // Messaging adapters hold exclusive upstream connections; release them
  // before another process opens the same profile.
  if (api.shutdownMessagingRuntime) {
    try {
      await api.shutdownMessagingRuntime();
    } catch (caught) {
      console.warn("Get started: shutdownMessagingRuntime failed before opening the profile", caught);
    }
  }
  // Dev mode cannot open a second Electron instance against electron-vite's
  // single dev server when in-process graduation isn't available.
  if (import.meta.env.DEV && inBootstrapMode) {
    console.info(
      `Get started: profile "${targetProfile}" is ready. Dev mode can't open a second app `
        + `instance, so PwrAgent will exit now. Relaunch with \`pnpm dev\` to open it.`,
    );
    if (!api.quitApp) return false;
    try {
      await api.quitApp();
      return true;
    } catch (caught) {
      console.warn("Get started: quitApp after setup (dev) failed", caught);
      return false;
    }
  }
  try {
    await api.openPwrAgentProfile({ profile: targetProfile });
  } catch (caught) {
    console.warn(`Get started: failed to open "${targetProfile}"`, caught);
    return false;
  }
  if (!inBootstrapMode) return false;
  if (api.waitForProfileAlive) {
    try {
      const result = await api.waitForProfileAlive({
        profile: targetProfile,
        timeoutMs: 10_000,
        waitForRendererReady: true,
      });
      if (!result.alive) {
        console.warn(`Get started: "${targetProfile}" didn't report alive in time; keeping this window open`);
        return false;
      }
    } catch (caught) {
      console.warn("Get started: waitForProfileAlive failed; keeping this window open", caught);
      return false;
    }
  }
  if (!api.quitApp) return false;
  try {
    await api.quitApp();
    return true;
  } catch (caught) {
    console.warn("Get started: quitApp after opening the profile failed", caught);
    return false;
  }
}

/* ----------------------------------------------------------------
   Agents
   ---------------------------------------------------------------- */

type AcpAgentId = keyof DesktopSettingsSnapshot["acpAgents"];
type AgentId = "codex" | "claude" | AcpAgentId;
type DesktopPlatform = "darwin" | "win32" | "linux";
type InstallCommand = { label: string; command: string };

type AgentDefinition = {
  id: AgentId;
  name: string;
  /** A vendor mark only where the vendor's terms allow it; see brand-assets.md. */
  mark: "codex" | "grok" | "cli";
  docsUrl: string;
  installCommands: Record<DesktopPlatform, ReadonlyArray<InstallCommand>>;
  platformNotes?: Partial<Record<DesktopPlatform, string>>;
  /** Shown first whatever its state. Other agents wait behind More agents
   *  until they are installed. */
  primary?: boolean;
};

const NATIVE_AGENTS: readonly AgentDefinition[] = [
  {
    id: "codex",
    name: "Codex",
    mark: "codex",
    primary: true,
    docsUrl: "https://learn.chatgpt.com/docs/codex/cli#getting-started",
    installCommands: {
      darwin: [
        { label: "Recommended", command: "curl -fsSL https://chatgpt.com/codex/install.sh | sh" },
        { label: "Homebrew", command: "brew install --cask codex" },
        { label: "npm", command: "npm install -g @openai/codex" },
      ],
      linux: [
        { label: "Recommended", command: "curl -fsSL https://chatgpt.com/codex/install.sh | sh" },
        { label: "npm", command: "npm install -g @openai/codex" },
      ],
      win32: [
        {
          label: "PowerShell (recommended)",
          command: 'powershell -ExecutionPolicy ByPass -c "irm https://chatgpt.com/codex/install.ps1 | iex"',
        },
        { label: "npm", command: "npm install -g @openai/codex" },
      ],
    },
  },
  {
    id: "claude",
    name: "Claude Code",
    mark: "cli",
    primary: true,
    docsUrl: "https://code.claude.com/docs/en/setup",
    installCommands: {
      darwin: [
        { label: "Recommended", command: "curl -fsSL https://claude.ai/install.sh | bash" },
        { label: "Homebrew", command: "brew install --cask claude-code" },
      ],
      linux: [
        { label: "Recommended", command: "curl -fsSL https://claude.ai/install.sh | bash" },
      ],
      win32: [
        { label: "PowerShell (recommended)", command: "irm https://claude.ai/install.ps1 | iex" },
      ],
    },
  },
];

const ACP_AGENT_DEFINITIONS: Record<AcpAgentId, Omit<AgentDefinition, "id">> = {
  antigravity: {
    name: "Antigravity",
    mark: "cli",
    docsUrl: "https://antigravity.google/docs/cli/tutorial",
    installCommands: {
      darwin: [
        { label: "Recommended", command: "curl -fsSL https://antigravity.google/cli/install.sh | bash" },
      ],
      linux: [
        { label: "Recommended", command: "curl -fsSL https://antigravity.google/cli/install.sh | bash" },
      ],
      win32: [
        { label: "PowerShell", command: "irm https://antigravity.google/cli/install.ps1 | iex" },
      ],
    },
  },
  gemini: {
    name: "Gemini CLI",
    mark: "cli",
    docsUrl: "https://geminicli.com/docs/get-started/installation/",
    installCommands: {
      darwin: [
        { label: "Homebrew", command: "brew install gemini-cli" },
        { label: "npm", command: "npm install -g @google/gemini-cli" },
      ],
      linux: [{ label: "npm", command: "npm install -g @google/gemini-cli" }],
      win32: [{ label: "npm", command: "npm install -g @google/gemini-cli" }],
    },
  },
  kimi: {
    name: "Kimi Code",
    mark: "cli",
    docsUrl: "https://moonshotai.github.io/kimi-code/en/guides/getting-started",
    installCommands: {
      darwin: [
        { label: "Recommended", command: "curl -fsSL https://code.kimi.com/kimi-code/install.sh | bash" },
        { label: "npm (Node.js 22.19+)", command: "npm install -g @moonshot-ai/kimi-code" },
      ],
      linux: [
        { label: "Recommended", command: "curl -fsSL https://code.kimi.com/kimi-code/install.sh | bash" },
        { label: "npm (Node.js 22.19+)", command: "npm install -g @moonshot-ai/kimi-code" },
      ],
      win32: [
        { label: "PowerShell (recommended)", command: "irm https://code.kimi.com/kimi-code/install.ps1 | iex" },
        { label: "npm (Node.js 22.19+)", command: "npm install -g @moonshot-ai/kimi-code" },
      ],
    },
    platformNotes: {
      win32: "Install Git for Windows before first launch; Kimi uses its bundled Git Bash.",
    },
  },
  qwen: {
    name: "Qwen Code",
    mark: "cli",
    docsUrl: "https://qwenlm.github.io/qwen-code-docs/en/users/quickstart/",
    installCommands: {
      darwin: [
        {
          label: "Recommended",
          command:
            "curl -fsSL https://qwen-code-assets.oss-cn-hangzhou.aliyuncs.com/installation/install-qwen-standalone.sh | bash",
        },
        { label: "Homebrew", command: "brew install qwen-code" },
        { label: "npm (Node.js 22+)", command: "npm install -g @qwen-code/qwen-code@latest" },
      ],
      linux: [
        {
          label: "Recommended",
          command:
            "curl -fsSL https://qwen-code-assets.oss-cn-hangzhou.aliyuncs.com/installation/install-qwen-standalone.sh | bash",
        },
        { label: "Homebrew", command: "brew install qwen-code" },
        { label: "npm (Node.js 22+)", command: "npm install -g @qwen-code/qwen-code@latest" },
      ],
      win32: [
        {
          label: "PowerShell (recommended)",
          command:
            "irm https://qwen-code-assets.oss-cn-hangzhou.aliyuncs.com/installation/install-qwen-standalone.ps1 | iex",
        },
        { label: "npm (Node.js 22+)", command: "npm install -g @qwen-code/qwen-code@latest" },
      ],
    },
    platformNotes: {
      darwin: "Qwen OAuth has ended; choose a provider from /auth after launch.",
      linux: "Qwen OAuth has ended; choose a provider from /auth after launch.",
      win32: "Restart the terminal after install. Qwen OAuth has ended; use /auth after launch.",
    },
  },
  grok: {
    name: "Grok Build",
    mark: "grok",
    docsUrl: "https://docs.x.ai/build/overview",
    installCommands: {
      darwin: [{ label: "Recommended", command: "curl -fsSL https://x.ai/cli/install.sh | bash" }],
      linux: [{ label: "Recommended", command: "curl -fsSL https://x.ai/cli/install.sh | bash" }],
      win32: [{ label: "PowerShell", command: "irm https://x.ai/cli/install.ps1 | iex" }],
    },
  },
  opencode: {
    name: "OpenCode",
    mark: "cli",
    docsUrl: "https://opencode.ai/docs",
    installCommands: {
      darwin: [
        { label: "Recommended", command: "curl -fsSL https://opencode.ai/install | bash" },
        { label: "Homebrew", command: "brew install anomalyco/tap/opencode" },
        { label: "npm", command: "npm install -g opencode-ai" },
      ],
      linux: [
        { label: "Recommended", command: "curl -fsSL https://opencode.ai/install | bash" },
        { label: "npm", command: "npm install -g opencode-ai" },
      ],
      win32: [
        { label: "npm", command: "npm install -g opencode-ai" },
      ],
    },
  },
};

const ACP_AGENT_IDS = Object.keys(ACP_AGENT_DEFINITIONS) as AcpAgentId[];
const AGENTS: readonly AgentDefinition[] = [
  ...NATIVE_AGENTS,
  ...ACP_AGENT_IDS.map((id) => ({ id, ...ACP_AGENT_DEFINITIONS[id] })),
];

const ACP_AGENT_TRADEMARKS: Record<AcpAgentId, string> = {
  grok: "Grok and the Grok logo are trademarks of SpaceXAI, formerly xAI.",
  antigravity: "Google Antigravity is a trademark of Google LLC.",
  gemini: "Gemini is a trademark of Google LLC.",
  kimi: "Kimi is a trademark of Moonshot AI.",
  opencode: "OpenCode is a trademark of Anomaly.",
  qwen: "Qwen is a trademark of Alibaba Cloud.",
};

const { grok: grokTrademark, ...otherAcpTrademarks } = ACP_AGENT_TRADEMARKS;
const TRADEMARK_NOTE = [
  "OpenAI, Codex, and the OpenAI logo are trademarks of OpenAI.",
  grokTrademark,
  "Claude is a trademark of Anthropic.",
  ...Object.values(otherAcpTrademarks),
  "PwrAgent is independently developed and is not affiliated with, endorsed by, or sponsored by any of them.",
].join(" ");

const CLAUDE_SIGN_IN_COMMAND = "claude auth login";
const ANTIGRAVITY_SIGN_IN_COMMAND = "agy acp --login";

type AgentRow = {
  definition: AgentDefinition;
  state: GetStartedAgentState;
  acpEntry?: AcpAgentSettingsEntry;
};

export type AgentsModel = {
  rows: AgentRow[];
  refreshing: boolean;
  error?: string;
  refresh: () => Promise<void>;
  turnOn: (id: AcpAgentId) => Promise<void>;
  codexSignIn: CodexSignInState;
  startCodexSignIn: () => Promise<void>;
  cancelCodexSignIn: () => void;
  /** The user opened an install or sign-in step outside this window. */
  noteSetupStep: () => void;
  /** The command that signs in the Claude Code CLI PwrAgent found. */
  claudeLoginCommand: string;
  codexInstall: CodexInstallModel;
  grokInstall?: GrokInstallModel;
  antigravitySetup?: AntigravitySetupModel;
};

/** PwrAgent installing OpenAI’s Codex from this page. */
type CodexInstallModel = {
  offer?: CodexInstallOffer;
  installing: boolean;
  error?: string;
  progress?: ManagedRuntimeProgress;
  install: () => Promise<void>;
};

/** PwrAgent installing SpaceXAI’s official Grok Build from this page. */
type GrokInstallModel = {
  supported: boolean;
  installing: boolean;
  error?: string;
  progress?: ManagedRuntimeProgress;
  install: () => Promise<void>;
};

type AntigravitySignInStep = "opening" | "code" | "verifying";

/** PwrAgent installing and signing in Google Antigravity from this page. */
type AntigravitySetupModel = {
  available: boolean;
  supported: boolean;
  installing: boolean;
  installError?: string;
  progress?: ManagedRuntimeProgress;
  install: () => Promise<void>;
  signInStep?: AntigravitySignInStep;
  signInError?: string;
  signInCancelled: boolean;
  expiresAt: number;
  linkCopied: boolean;
  startSignIn: () => Promise<void>;
  submitCode: (code: string) => Promise<void>;
  reopenBrowser: () => Promise<void>;
  copySignInLink: () => Promise<void>;
  cancelSignIn: () => void;
};

function desktopPlatform(platform?: string): DesktopPlatform {
  if (platform === "win32" || platform === "linux") return platform;
  return "darwin";
}

function acpEnabled(snapshot: DesktopSettingsSnapshot | undefined, id: AcpAgentId): boolean {
  return snapshot?.acpAgents?.[id]?.enabled !== false;
}

/**
 * Discovery and sign-in for every row. Discovery runs once as the page
 * opens, again on Check again, and again when the window regains focus
 * after an install or a browser sign-in. Nothing installs or signs in
 * until its button is clicked.
 */
export function useGetStartedAgents(params: {
  settings: DesktopSettingsState;
  desktopApi?: DesktopApi;
  separateLogin: boolean;
  /**
   * The Codex login Codex's row checks and signs in to. First run signs in
   * to this computer's own (`""`, `~/.codex/`); an existing profile signs in
   * to the one it runs Codex with.
   */
  codexAuthProfile?: string;
  /**
   * When coming back to the window rechecks every agent. Get started does
   * while no agent is ready yet; a page that can stay up indefinitely only
   * after the user opened an install or sign-in step from it.
   */
  recheckOnFocus?: "while-not-ready" | "after-setup-step";
}): AgentsModel {
  const { settings, desktopApi, separateLogin } = params;
  const codexAuthProfile = params.codexAuthProfile ?? "";
  const codexAuthProfileRef = useRef(codexAuthProfile);
  codexAuthProfileRef.current = codexAuthProfile;
  // Read here, not from the app's backend summaries, which first run does
  // not load. Claude Code's row is drawn from it.
  const [backends, setBackends] = useState<readonly BackendSummary[]>();
  const [acpEntries, setAcpEntries] = useState<AcpAgentSettingsEntry[]>();
  const [refreshing, setRefreshing] = useState(true);
  const [error, setError] = useState<string>();
  const [optimisticEnabled, setOptimisticEnabled] = useState<Partial<Record<AcpAgentId, boolean>>>({});
  const [codexSignIn, setCodexSignIn] = useState<CodexSignInState>({ kind: "unknown" });
  const signInInitiatedRef = useRef(false);
  const codexLoginAttemptRef = useRef(0);
  const refreshingRef = useRef(false);
  const apiRef = useRef(desktopApi);
  apiRef.current = desktopApi;
  const settingsRef = useRef(settings);
  settingsRef.current = settings;

  const checkCodexSignIn = useCallback(async (): Promise<void> => {
    const api = apiRef.current;
    if (!api?.checkCodexAuthProfileStatus) {
      // An older bridge cannot say; an installed Codex is then the best
      // evidence available.
      setCodexSignIn({ kind: "signed-in" });
      return;
    }
    // A sign-in still open in the browser, or one the user cancelled, keeps
    // its row until a check finds the login; a recheck says nothing new.
    const keep = (current: CodexSignInState): boolean => current.kind === "waiting"
      || (current.kind === "signed-out" && current.cancelled === true);
    setCodexSignIn((current) => keep(current) ? current : { kind: "checking" });
    try {
      const result = await api.checkCodexAuthProfileStatus({ profile: codexAuthProfileRef.current });
      if (result.authenticated) {
        codexLoginAttemptRef.current += 1;
      }
      setCodexSignIn((current) => result.authenticated
        ? { kind: "signed-in", email: result.email, planType: result.planType }
        : keep(current)
          ? current
          : { kind: "signed-out", detail: result.detail });
      if (result.authenticated && signInInitiatedRef.current) {
        signInInitiatedRef.current = false;
        // Refresh Codex's live model catalog once the user finishes signing in
        // so the newly authenticated account's models are immediately usable.
        await api.listBackends?.({
          includeUnavailable: true,
          refreshModels: "codex",
          discoveryIntent: "setup-user-action",
        }).catch(() => undefined);
        window.dispatchEvent(new Event(BACKEND_SUMMARIES_REFRESH_EVENT));
      }
    } catch (caught) {
      setCodexSignIn({ kind: "error", detail: caught instanceof Error ? caught.message : String(caught) });
    }
  }, []);

  const refreshAgainRef = useRef(false);
  const refreshPromiseRef = useRef<Promise<void> | undefined>(undefined);
  const refresh = useCallback(async (): Promise<void> => {
    if (refreshingRef.current) {
      // A check asked for mid-flight may follow something the running one
      // started too early to see, such as an install or sign-in that just
      // finished. Queue a follow-up pass and wait until the whole cycle settles.
      refreshAgainRef.current = true;
      await refreshPromiseRef.current;
      return;
    }
    refreshingRef.current = true;
    setRefreshing(true);
    const run = (async (): Promise<void> => {
      try {
        do {
          refreshAgainRef.current = false;
          setError(undefined);
          const api = apiRef.current;
          const [codexResult, acpResult, backendsResult] = await Promise.allSettled([
            api?.refreshCodexDiscovery?.({ discoveryIntent: "setup-user-action" }),
            api?.listAcpAgents?.({
              discoveryIntent: "setup-user-action",
              refresh: true,
              probeCapabilities: false,
            }),
            // Claude Code's row comes from this summary, and the summary only
            // knows the CLI once Claude discovery has run. PwrAgent ships the
            // CLI, so a summary read before that would call it not installed.
            api?.listBackends?.({
              includeUnavailable: true,
              refreshModels: "claude",
              discoveryIntent: "setup-user-action",
            }),
          ]);
          const backendsValue = backendsResult.status === "fulfilled" ? backendsResult.value : undefined;
          setBackends((current) => backendsValue?.backends ?? current ?? []);
          const currentSettings = settingsRef.current;
          if (codexResult.status === "fulfilled" && codexResult.value && currentSettings.applySnapshot) {
            currentSettings.applySnapshot(codexResult.value.snapshot);
          } else {
            await currentSettings.refresh();
          }
          const errors: string[] = [];
          if (codexResult.status === "rejected") errors.push(String(codexResult.reason));
          if (acpResult.status === "fulfilled") {
            setAcpEntries(acpResult.value?.entries ?? []);
            if (acpResult.value?.error) errors.push(acpResult.value.error);
          } else {
            setAcpEntries((current) => current ?? []);
            errors.push(String(acpResult.reason));
          }
          if (errors.length > 0) setError(errors.join(" "));
          window.dispatchEvent(new Event(BACKEND_SUMMARIES_REFRESH_EVENT));
          await checkCodexSignIn();
        } while (refreshAgainRef.current);
      } finally {
        refreshingRef.current = false;
        refreshPromiseRef.current = undefined;
        setRefreshing(false);
      }
    })();
    refreshPromiseRef.current = run;
    await run;
  }, [checkCodexSignIn]);

  const initialRefreshStarted = useRef(false);
  useEffect(() => {
    if (initialRefreshStarted.current) return;
    initialRefreshStarted.current = true;
    void refresh();
  }, [refresh]);

  // Coming back to the window is the moment after an install or a browser
  // sign-in. Discovery starts every agent's CLI, so it runs only while no
  // agent is ready yet, or after the user opened one of those steps. An
  // uninstalled agent nobody asked about is not a reason to recheck.
  const recheckOnFocusRef = useRef(false);
  const setupStepOpenedRef = useRef(false);
  const noteSetupStep = useCallback((): void => {
    setupStepOpenedRef.current = true;
  }, []);
  useEffect(() => {
    if (!desktopApi?.onWindowFocus) return undefined;
    return desktopApi.onWindowFocus(() => {
      // The setup-step flag is read here, not folded in at render: opening
      // a row's install step re-renders only that row.
      if (recheckOnFocusRef.current || setupStepOpenedRef.current) void refresh();
    });
  }, [desktopApi, refresh]);

  const startCodexSignIn = useCallback(async (): Promise<void> => {
    const api = apiRef.current;
    if (!api?.startCodexAuthProfileLogin) return;
    const attempt = ++codexLoginAttemptRef.current;
    setupStepOpenedRef.current = true;
    signInInitiatedRef.current = true;
    setCodexSignIn({ kind: "starting" });
    try {
      // First run: this computer's own login, the empty profile `~/.codex/`.
      const result = await api.startCodexAuthProfileLogin({ profile: codexAuthProfileRef.current });
      if (codexLoginAttemptRef.current !== attempt) return;
      if (result.authenticated) {
        await checkCodexSignIn();
        return;
      }
      if (result.started === false) {
        signInInitiatedRef.current = false;
        setCodexSignIn((current) => current.kind === "signed-in"
          ? current
          : { kind: "signed-out", detail: result.detail });
        if (api.checkCodexAuthProfileStatus) {
          const status = await api.checkCodexAuthProfileStatus({
            profile: codexAuthProfileRef.current,
          }).catch(() => undefined);
          if (codexLoginAttemptRef.current !== attempt) return;
          if (status?.authenticated) {
            codexLoginAttemptRef.current += 1;
            setCodexSignIn({ kind: "signed-in", email: status.email, planType: status.planType });
            await api.listBackends?.({
              includeUnavailable: true,
              refreshModels: "codex",
              discoveryIntent: "setup-user-action",
            }).catch(() => undefined);
            window.dispatchEvent(new Event(BACKEND_SUMMARIES_REFRESH_EVENT));
          }
        }
        return;
      }
      setCodexSignIn({ kind: "waiting", url: result.loginUrl });
    } catch (caught) {
      if (codexLoginAttemptRef.current !== attempt) return;
      signInInitiatedRef.current = false;
      setCodexSignIn({ kind: "error", detail: caught instanceof Error ? caught.message : String(caught) });
    }
  }, [checkCodexSignIn]);

  const cancelCodexSignIn = useCallback((): void => {
    codexLoginAttemptRef.current += 1;
    signInInitiatedRef.current = false;
    setCodexSignIn({ kind: "signed-out", detail: "Sign-in didn't finish. Nothing changed.", cancelled: true });
    void apiRef.current?.cancelCodexAuthProfileLogin?.({
      profile: codexAuthProfileRef.current,
    }).catch(() => undefined);
  }, []);

  useEffect(() => () => {
    if (!signInInitiatedRef.current) return;
    codexLoginAttemptRef.current += 1;
    signInInitiatedRef.current = false;
    void apiRef.current?.cancelCodexAuthProfileLogin?.({
      profile: codexAuthProfileRef.current,
    }).catch(() => undefined);
  }, []);

  const turnOn = useCallback(async (id: AcpAgentId): Promise<void> => {
    setError(undefined);
    const saved = await settingsRef.current.writeConfig({
      acpAgents: { [id]: { enabled: true } } as NonNullable<DesktopSettingsConfigPatch["acpAgents"]>,
    });
    if (!saved) return;
    setOptimisticEnabled((current) => ({ ...current, [id]: true }));
    window.dispatchEvent(new Event(BACKEND_SUMMARIES_REFRESH_EVENT));
  }, []);

  const snapshot = settings.snapshot;
  const platform = desktopPlatform(desktopApi?.platform);
  const codexDiscovering = refreshing && !selectedCodexCandidate(snapshot);
  const codexInstall = useCodexInstall({
    snapshot,
    discovering: codexDiscovering,
    desktopApi,
    refresh,
  });
  const grokInstall = useGrokInstall({
    desktopApi,
    refresh,
  });
  const antigravitySetup = useAntigravitySetup({
    desktopApi,
    refresh,
  });
  const rows = useMemo((): AgentRow[] => AGENTS.map((definition) => {
    let state: GetStartedAgentState;
    let acpEntry: AcpAgentSettingsEntry | undefined;
    if (definition.id === "codex") {
      state = codexAgentState({
        snapshot,
        discovering: codexDiscovering,
        signIn: codexSignIn,
        separateLogin,
      });
    } else if (definition.id === "claude") {
      state = claudeAgentState(
        backends?.find((backend) => backend.kind === "claude"),
        backends !== undefined,
      );
    } else {
      const id = definition.id;
      acpEntry = acpEntries?.find((entry) => entry.registryId === id);
      state = acpAgentState({
        entry: acpEntry,
        entriesLoaded: acpEntries !== undefined,
        enabled: optimisticEnabled[id] ?? acpEnabled(snapshot, id),
        platform,
      });
    }
    return { definition, state, ...(acpEntry ? { acpEntry } : {}) };
  }), [acpEntries, backends, codexDiscovering, codexSignIn, optimisticEnabled, platform, separateLogin, snapshot]);

  recheckOnFocusRef.current = codexSignIn.kind === "waiting"
    || (params.recheckOnFocus !== "after-setup-step" && !canStartWithAgents(rows.map((row) => row.state)));

  return {
    rows,
    refreshing,
    error,
    refresh,
    turnOn,
    codexSignIn,
    startCodexSignIn,
    cancelCodexSignIn,
    noteSetupStep,
    // The bundled CLI is not on PATH, so its command names it by path.
    claudeLoginCommand: backends?.find((backend) => backend.kind === "claude")?.claude?.loginCommand
      ?? CLAUDE_SIGN_IN_COMMAND,
    codexInstall,
    grokInstall,
    antigravitySetup,
  };
}

/**
 * Install OpenAI's Codex for a user with no working Codex, as T3 Code does,
 * instead of sending them to a terminal. The request downloads, verifies and
 * places the latest release under the PwrAgent root before it returns; the
 * discovery it runs makes that the Codex this page signs in with, and PwrAgent
 * keeps it current from then on. A user-installed Codex that works still wins.
 */
function useCodexInstall(params: {
  snapshot: DesktopSettingsSnapshot | undefined;
  discovering: boolean;
  desktopApi?: DesktopApi;
  refresh: () => Promise<void>;
}): CodexInstallModel {
  const { snapshot, discovering, desktopApi, refresh } = params;
  const offer = codexInstallOffer({
    snapshot,
    discovering,
    launchFailure: findCodexLaunchFailure(snapshot?.models?.codex?.discovery),
  });
  const install = useOpenAiCodexInstall({
    desktopApi,
    discoveryIntent: "setup-user-action",
    onInstalled: async () => {
      await refresh();
      // The install selected a new Codex binary and invalidated main's cached
      // summary; refresh Codex's live model catalog so the new version's
      // models and capabilities are immediately usable.
      await desktopApi?.listBackends?.({
        includeUnavailable: true,
        refreshModels: "codex",
        discoveryIntent: "setup-user-action",
      }).catch(() => undefined);
      window.dispatchEvent(new Event(BACKEND_SUMMARIES_REFRESH_EVENT));
    },
  });
  return { offer, ...install };
}

/**
 * Install SpaceXAI's official Grok Build for a user with no working Grok CLI.
 */
function useGrokInstall(params: {
  desktopApi?: DesktopApi;
  refresh: () => Promise<void>;
}): GrokInstallModel {
  const { desktopApi, refresh } = params;
  const request = desktopApi?.grokSetup;
  const [supported, setSupported] = useState(false);
  const [installing, setInstalling] = useState(false);
  const [error, setError] = useState<string>();
  const progress = useManagedRuntimeProgress(desktopApi, "grok", { installing });

  useEffect(() => {
    if (!request) {
      setSupported(false);
      return;
    }
    let current = true;
    void request({ action: "read" }).then((result) => {
      if (!current) return;
      setSupported(result.ok && result.runtime?.status !== "unsupported");
    }).catch(() => {
      if (current) setSupported(false);
    });
    return () => { current = false; };
  }, [request]);

  const install = useCallback(async (): Promise<void> => {
    if (!request) return;
    setInstalling(true);
    setError(undefined);
    const result = await request({ action: "install" }).catch(() => ({
      ok: false as const,
      message: "Could not finish setting up Grok Build. Try again or install it manually.",
    }));
    setInstalling(false);
    if (!result.ok) {
      setError(result.message);
      return;
    }
    window.dispatchEvent(new Event(BACKEND_SUMMARIES_REFRESH_EVENT));
    await refresh();
  }, [refresh, request]);

  return { supported, installing, error, progress, install };
}

/**
 * Managed install and Google sign-in for Google Antigravity, using the same
 * `desktopApi.antigravitySetup` contract as Settings → AI Providers → Antigravity.
 */
function useAntigravitySetup(params: {
  desktopApi?: DesktopApi;
  refresh: () => Promise<void>;
}): AntigravitySetupModel {
  const { desktopApi, refresh } = params;
  const request = desktopApi?.antigravitySetup;
  const [supported, setSupported] = useState(false);
  const [installing, setInstalling] = useState(false);
  const installingRef = useRef(false);
  const [installError, setInstallError] = useState<string>();
  const [signInStep, setSignInStep] = useState<AntigravitySignInStep>();
  const [signInError, setSignInError] = useState<string>();
  const [signInCancelled, setSignInCancelled] = useState(false);
  const [expiresAt, setExpiresAt] = useState(0);
  const [linkCopied, setLinkCopied] = useState(false);
  const attemptRef = useRef<string | undefined>(undefined);
  const progress = useManagedRuntimeProgress(desktopApi, "antigravity", { installing });

  const send = useCallback(async (action: AntigravitySetupRequest): Promise<AntigravitySetupResult> => {
    return await request?.(action).catch(() => ({
      ok: false as const,
      message: "Antigravity setup is unavailable. Try again.",
    })) ?? { ok: false as const, message: "Antigravity setup is unavailable in this build." };
  }, [request]);

  useEffect(() => {
    if (!request) {
      setSupported(false);
      return;
    }
    let current = true;
    void request({ action: "read" }).then((result) => {
      if (!current) return;
      setSupported(result.ok && result.runtime?.status !== "unsupported");
    }).catch(() => {
      if (current) setSupported(false);
    });
    return () => {
      current = false;
      const id = attemptRef.current;
      attemptRef.current = undefined;
      if (id) void request({ action: "cancel", attemptId: id }).catch(() => undefined);
    };
  }, [request]);

  const install = useCallback(async (): Promise<void> => {
    if (!request || installingRef.current) return;
    installingRef.current = true;
    setInstalling(true);
    setInstallError(undefined);
    try {
      const result = await send({ action: "install" });
      if (!result.ok) {
        setInstallError(result.message);
        return;
      }
      window.dispatchEvent(new Event(BACKEND_SUMMARIES_REFRESH_EVENT));
      await refresh();
    } finally {
      installingRef.current = false;
      setInstalling(false);
    }
  }, [refresh, request, send]);

  const startSignIn = useCallback(async (): Promise<void> => {
    if (!request) return;
    const previousId = attemptRef.current;
    if (previousId) {
      attemptRef.current = undefined;
      void send({ action: "cancel", attemptId: previousId });
    }
    const id = crypto.randomUUID();
    attemptRef.current = id;
    setSignInError(undefined);
    setSignInCancelled(false);
    setLinkCopied(false);
    setSignInStep("opening");
    const ready = await send({ action: "start", attemptId: id });
    if (attemptRef.current !== id) return;
    if (!ready.ok) {
      attemptRef.current = undefined;
      setSignInStep(undefined);
      setSignInError(ready.message);
      return;
    }
    setExpiresAt(ready.expiresAt ?? 0);
    setSignInStep("code");
    const completed = await send({ action: "wait", attemptId: id });
    if (attemptRef.current !== id) return;
    attemptRef.current = undefined;
    setSignInStep(undefined);
    if (!completed.ok) {
      setSignInError(completed.message);
      return;
    }
    window.dispatchEvent(new Event(BACKEND_SUMMARIES_REFRESH_EVENT));
    await refresh();
  }, [refresh, request, send]);

  const submitCode = useCallback(async (code: string): Promise<void> => {
    const id = attemptRef.current;
    if (!id) return;
    setSignInError(undefined);
    setSignInStep("verifying");
    const result = await send({ action: "submit", attemptId: id, code: code.trim() });
    if (!result.ok && attemptRef.current === id) {
      setSignInStep("code");
      setSignInError(result.message);
    }
  }, [send]);

  const browserAction = useCallback(async (action: "reopen" | "copy-link"): Promise<void> => {
    const id = attemptRef.current;
    if (!id) return;
    const result = await send({ action, attemptId: id });
    if (attemptRef.current !== id) return;
    if (!result.ok) setSignInError(result.message);
    else if (action === "copy-link") setLinkCopied(true);
  }, [send]);

  const reopenBrowser = useCallback(async (): Promise<void> => {
    await browserAction("reopen");
  }, [browserAction]);

  const copySignInLink = useCallback(async (): Promise<void> => {
    await browserAction("copy-link");
  }, [browserAction]);

  const cancelSignIn = useCallback((): void => {
    const id = attemptRef.current;
    attemptRef.current = undefined;
    setSignInStep(undefined);
    setSignInError(undefined);
    setSignInCancelled(true);
    if (id) void send({ action: "cancel", attemptId: id });
  }, [send]);

  return {
    available: Boolean(request),
    supported,
    installing,
    installError,
    progress,
    install,
    signInStep,
    signInError,
    signInCancelled,
    expiresAt,
    linkCopied,
    startSignIn,
    submitCode,
    reopenBrowser,
    copySignInLink,
    cancelSignIn,
  };
}

export function AgentList(props: {
  agents: AgentsModel;
  desktopApi?: DesktopApi;
  claudeSignIn?: ClaudeSignInControls;
}) {
  const { agents } = props;
  const [showMore, setShowMore] = useState(false);
  const shown = agents.rows.filter((row) => row.definition.primary
    || row.state.kind === "ready"
    || row.state.kind === "off"
    || row.state.kind === "needs-sign-in"
    || row.state.kind === "error");
  const hidden = agents.rows.filter((row) => !shown.includes(row));
  const readyCount = agents.rows.filter((row) => row.state.kind === "ready").length;
  return (
    <section className="get-started__section" aria-labelledby="get-started-agents-heading">
      <div className="get-started__section-head">
        <h2 id="get-started-agents-heading" className="get-started__label">
          Agents{readyCount > 0 ? ` · ${readyCount} ready` : ""}
        </h2>
        <button
          type="button"
          className="get-started__btn get-started__btn--link"
          disabled={agents.refreshing}
          onClick={() => void agents.refresh()}
        >
          {agents.refreshing ? "Checking…" : "Check again"}
        </button>
      </div>
      <ul className="get-started__agents">
        {shown.map((row) => (
          <AgentRowView
            key={row.definition.id}
            row={row}
            agents={agents}
            desktopApi={props.desktopApi}
            claudeSignIn={props.claudeSignIn}
          />
        ))}
        {showMore
          ? hidden.map((row) => (
            <AgentRowView
              key={row.definition.id}
              row={row}
              agents={agents}
              desktopApi={props.desktopApi}
              claudeSignIn={props.claudeSignIn}
            />
          ))
          : null}
      </ul>
      {hidden.length > 0 ? (
        <button
          type="button"
          className="get-started__btn get-started__btn--link get-started__more"
          aria-expanded={showMore}
          onClick={() => setShowMore(!showMore)}
        >
          {showMore ? "Fewer agents" : `More agents (${hidden.length})`}
        </button>
      ) : null}
      {agents.error ? (
        <p className="get-started__error" role="status">{agents.error}</p>
      ) : null}
    </section>
  );
}

function AgentRowView(props: {
  row: AgentRow;
  agents: AgentsModel;
  desktopApi?: DesktopApi;
  claudeSignIn?: ClaudeSignInControls;
}) {
  const { definition, state, acpEntry } = props.row;
  const [expanded, setExpanded] = useState(false);
  const [copied, setCopied] = useState<string>();
  const action = getStartedAgentAction(state);
  const platform = desktopPlatform(props.desktopApi?.platform);
  const panelId = `get-started-agent-${definition.id}-panel`;
  const codexSignIn = props.agents.codexSignIn;
  const codexWaiting = definition.id === "codex"
    && (codexSignIn.kind === "waiting" || codexSignIn.kind === "starting");
  const codexInstall = props.agents.codexInstall;
  const codexInstallOffer = definition.id === "codex" ? codexInstall.offer : undefined;
  const codexProgress = definition.id === "codex" ? codexInstall.progress : undefined;
  const codexInstalling = codexInstall.installing
    || (codexProgress !== undefined && codexProgress.phase !== "ready" && codexProgress.phase !== "failed");
  const grokInstall = definition.id === "grok" ? props.agents.grokInstall : undefined;
  const grokInstallOffer = definition.id === "grok" && state.kind === "not-installed" && grokInstall?.supported === true;
  const grokProgress = grokInstall?.progress;
  const grokInstalling = grokInstall?.installing === true
    || (grokProgress !== undefined && grokProgress.phase !== "ready" && grokProgress.phase !== "failed");
  const antigravitySetup = definition.id === "antigravity" ? props.agents.antigravitySetup : undefined;
  const antigravityInstallOffer = definition.id === "antigravity"
    && state.kind === "not-installed"
    && antigravitySetup?.supported === true;
  const antigravityProgress = antigravitySetup?.progress;
  const antigravityInstalling = antigravitySetup?.installing === true
    || (antigravityProgress !== undefined
      && antigravityProgress.phase !== "ready"
      && antigravityProgress.phase !== "failed");
  const antigravitySigningIn = Boolean(antigravitySetup?.signInStep);
  const claudeError = definition.id === "claude" && state.kind === "needs-sign-in"
    ? props.claudeSignIn?.error
    : undefined;
  const claudeCancelled = definition.id === "claude" && state.kind === "needs-sign-in"
    && props.claudeSignIn?.cancelled === true;
  const acpGuidance = acpEntry ? acpSignInGuidance(acpEntry) : undefined;
  const acpLoginCommand = acpGuidance?.kind === "terminal-command"
    ? acpGuidance.command(acpEntry?.activeCommand, platform === "win32")
    : definition.id === "antigravity"
      ? ANTIGRAVITY_SIGN_IN_COMMAND
      : undefined;

  const copy = (value: string): void => {
    setCopied(undefined);
    void props.desktopApi?.copyText?.(value).then(() => setCopied(value), () => undefined);
  };

  let actionNode: ReactNode = null;
  if (codexWaiting) {
    actionNode = (
      <div className="get-started__row-actions">
        <button
          type="button"
          className="get-started__btn get-started__btn--ghost"
          disabled={codexSignIn.kind === "starting"}
          onClick={() => void props.agents.startCodexSignIn()}
        >
          {codexSignIn.kind === "starting" ? "Opening…" : "Open again"}
        </button>
        {codexSignIn.kind === "waiting" && codexSignIn.url && props.desktopApi?.copyText ? (
          <button
            type="button"
            className="get-started__btn get-started__btn--link"
            onClick={() => copy(codexSignIn.url!)}
          >
            {copied === codexSignIn.url ? "Copied" : "Copy link"}
          </button>
        ) : null}
        <button
          type="button"
          className="get-started__btn get-started__btn--link"
          onClick={props.agents.cancelCodexSignIn}
        >
          Cancel
        </button>
      </div>
    );
  } else if (action === "install" && codexInstallOffer) {
    actionNode = (
      <button
        type="button"
        className="get-started__btn get-started__btn--primary"
        disabled={codexInstalling}
        onClick={() => void props.agents.codexInstall.install()}
      >
        {codexInstalling ? "Installing…" : "Install Codex"}
      </button>
    );
  } else if (action === "install" && grokInstallOffer && grokInstall) {
    actionNode = (
      <button
        type="button"
        className="get-started__btn get-started__btn--primary"
        disabled={grokInstalling}
        onClick={() => void grokInstall.install()}
      >
        {grokInstalling ? "Installing…" : "Install Grok Build"}
      </button>
    );
  } else if (action === "install" && antigravityInstallOffer && antigravitySetup) {
    actionNode = (
      <button
        type="button"
        className="get-started__btn get-started__btn--primary"
        disabled={antigravityInstalling}
        onClick={() => void antigravitySetup.install()}
      >
        {antigravityInstalling ? "Installing…" : "Install Antigravity"}
      </button>
    );
  } else if (action === "install") {
    actionNode = (
      <button
        type="button"
        className="get-started__btn get-started__btn--ghost"
        aria-expanded={expanded}
        aria-controls={panelId}
        onClick={() => {
          if (!expanded) props.agents.noteSetupStep();
          setExpanded(!expanded);
        }}
      >
        Install
      </button>
    );
  } else if (action === "turn-on" && definition.id !== "codex" && definition.id !== "claude") {
    const id = definition.id;
    actionNode = (
      <button
        type="button"
        className="get-started__btn get-started__btn--ghost"
        onClick={() => void props.agents.turnOn(id)}
      >
        Turn on
      </button>
    );
  } else if (action === "sign-in" && definition.id === "codex") {
    actionNode = (
      <button
        type="button"
        className="get-started__btn get-started__btn--primary"
        onClick={() => void props.agents.startCodexSignIn()}
      >
        {codexSignIn.kind === "signed-out" && codexSignIn.cancelled
          ? "Try again"
          : "Sign in with ChatGPT"}
      </button>
    );
  } else if (action === "sign-in" && definition.id === "claude") {
    actionNode = props.claudeSignIn?.onSignIn ? (
      <div className="get-started__row-actions">
        <button
          type="button"
          className="get-started__btn get-started__btn--primary"
          disabled={props.claudeSignIn.signingIn}
          onClick={() => {
            props.agents.noteSetupStep();
            props.claudeSignIn?.onSignIn?.();
          }}
        >
          {props.claudeSignIn.signingIn
            ? "Waiting for sign-in…"
            : claudeCancelled || claudeError
              ? "Try again"
              : "Sign in"}
        </button>
        {props.claudeSignIn.signingIn && props.claudeSignIn.onCancel ? (
          <button
            type="button"
            className="get-started__btn get-started__btn--link"
            onClick={props.claudeSignIn.onCancel}
          >
            Cancel
          </button>
        ) : null}
      </div>
    ) : (
      <button
        type="button"
        className="get-started__btn get-started__btn--ghost"
        aria-expanded={expanded}
        aria-controls={panelId}
        onClick={() => {
          if (!expanded) props.agents.noteSetupStep();
          setExpanded(!expanded);
        }}
      >
        Sign in
      </button>
    );
  } else if (action === "sign-in" && definition.id === "antigravity" && antigravitySetup?.available) {
    actionNode = antigravitySigningIn ? (
      <button
        type="button"
        className="get-started__btn get-started__btn--link"
        onClick={antigravitySetup.cancelSignIn}
      >
        Cancel
      </button>
    ) : (
      <button
        type="button"
        className="get-started__btn get-started__btn--primary"
        disabled={antigravityInstalling}
        onClick={() => {
          props.agents.noteSetupStep();
          void antigravitySetup.startSignIn();
        }}
      >
        {antigravitySetup.signInCancelled || antigravitySetup.signInError
          ? "Try again"
          : "Sign in with Google"}
      </button>
    );
  } else if (action === "sign-in") {
    actionNode = (
      <button
        type="button"
        className="get-started__btn get-started__btn--ghost"
        aria-expanded={expanded}
        aria-controls={panelId}
        onClick={() => {
          if (!expanded) props.agents.noteSetupStep();
          setExpanded(!expanded);
        }}
      >
        Sign in
      </button>
    );
  } else if (action === "check-again") {
    actionNode = (
      <button
        type="button"
        className="get-started__btn get-started__btn--ghost"
        disabled={props.agents.refreshing}
        onClick={() => void props.agents.refresh()}
      >
        Check again
      </button>
    );
  }

  const detail = codexWaiting
    ? "Finish signing in on the page that opened. PwrAgent checks again when you come back."
    : claudeCancelled
      ? "Sign-in didn't finish. Nothing changed."
      : definition.id === "antigravity" && antigravitySetup?.signInCancelled && state.kind === "needs-sign-in"
        ? "Sign-in didn't finish. Nothing changed."
        : codexInstallOffer?.reason === "missing" && state.kind === "not-installed"
          ? "PwrAgent can install OpenAI’s Codex for you and keep it up to date."
          : codexInstallOffer?.reason === "broken" && state.kind === "not-installed"
            ? "The Codex on this computer doesn't start. PwrAgent can install OpenAI’s Codex for you."
            : grokInstallOffer
              ? "PwrAgent can install SpaceXAI’s Grok Build for you and keep it up to date."
              : antigravityInstallOffer
                ? "PwrAgent can install Google Antigravity for you and keep it up to date."
                : "detail" in state ? state.detail : undefined;
  const showCodexInstallPanel = definition.id === "codex"
    && (codexInstallOffer !== undefined || codexProgress !== undefined || codexInstall.error !== undefined);
  const showGrokInstallPanel = definition.id === "grok"
    && grokInstall !== undefined
    && (grokInstallOffer || grokProgress !== undefined || grokInstall.error !== undefined);
  const showAntigravityInstallPanel = definition.id === "antigravity"
    && antigravitySetup !== undefined
    && (antigravityInstallOffer || antigravityProgress !== undefined || antigravitySetup.installError !== undefined);
  const showAntigravitySignInPanel = definition.id === "antigravity"
    && antigravitySetup !== undefined
    && state.kind === "needs-sign-in"
    && antigravitySetup.available
    && (antigravitySigningIn || antigravitySetup.signInError !== undefined || antigravitySetup.signInCancelled);
  const showClaudeRecoveryPanel = definition.id === "claude"
    && state.kind === "needs-sign-in"
    && Boolean(props.claudeSignIn?.onSignIn)
    && (claudeError !== undefined || claudeCancelled);

  return (
    <li className={`get-started__agent is-${state.kind}`} data-agent={definition.id}>
      <div className="get-started__agent-main">
        <AgentMark mark={definition.mark} />
        <div className="get-started__agent-text">
          <span className="get-started__agent-name">{definition.name}</span>
          {detail ? <span className="get-started__agent-detail">{detail}</span> : null}
        </div>
        <AgentStatus state={state} />
        {actionNode}
      </div>
      {showCodexInstallPanel ? (
        <CodexInstallPanel
          install={codexInstall}
          installing={codexInstalling}
          manualOpen={expanded}
          manualPanelId={panelId}
          onToggleManual={state.kind === "not-installed" ? () => {
            if (!expanded) props.agents.noteSetupStep();
            setExpanded(!expanded);
          } : undefined}
        />
      ) : null}
      {showGrokInstallPanel && grokInstall ? (
        <GrokInstallPanel
          install={grokInstall}
          installing={grokInstalling}
          manualOpen={expanded}
          manualPanelId={panelId}
          onToggleManual={state.kind === "not-installed" ? () => {
            if (!expanded) props.agents.noteSetupStep();
            setExpanded(!expanded);
          } : undefined}
        />
      ) : null}
      {showAntigravityInstallPanel && antigravitySetup ? (
        <AntigravityInstallPanel
          setup={antigravitySetup}
          installing={antigravityInstalling}
          manualOpen={expanded}
          manualPanelId={panelId}
          onToggleManual={state.kind === "not-installed" ? () => {
            if (!expanded) props.agents.noteSetupStep();
            setExpanded(!expanded);
          } : undefined}
        />
      ) : null}
      {showAntigravitySignInPanel && antigravitySetup ? (
        <AntigravitySignInPanel
          setup={antigravitySetup}
          manualOpen={expanded}
          manualPanelId={panelId}
          onToggleManual={!antigravitySigningIn ? () => {
            if (!expanded) props.agents.noteSetupStep();
            setExpanded(!expanded);
          } : undefined}
        />
      ) : null}
      {showClaudeRecoveryPanel ? (
        <div className="get-started__agent-panel">
          {claudeError ? (
            <p className="get-started__error" role="alert">{claudeError}</p>
          ) : null}
          <button
            type="button"
            className="get-started__btn get-started__btn--link get-started__more"
            aria-expanded={expanded}
            aria-controls={panelId}
            onClick={() => {
              if (!expanded) props.agents.noteSetupStep();
              setExpanded(!expanded);
            }}
          >
            {expanded ? "Hide terminal sign-in" : "Sign in in terminal instead"}
          </button>
        </div>
      ) : null}
      {expanded ? (
        <div id={panelId} className="get-started__agent-panel">
          {definition.id === "claude" ? (
            state.kind === "not-installed" ? (
              <>
                {definition.installCommands[platform].map((install) => (
                  <CommandLine
                    key={install.command}
                    label={install.label}
                    command={install.command}
                    copied={copied === install.command}
                    onCopy={props.desktopApi?.copyText ? () => copy(install.command) : undefined}
                  />
                ))}
                <p className="get-started__agent-note">
                  Then sign in from your terminal:
                </p>
                <CommandLine
                  label="Claude sign-in"
                  command={props.agents.claudeLoginCommand}
                  copied={copied === props.agents.claudeLoginCommand}
                  onCopy={props.desktopApi?.copyText ? () => copy(props.agents.claudeLoginCommand) : undefined}
                />
              </>
            ) : (
              <>
                <p className="get-started__agent-note">
                  Sign in from your terminal, then check again:
                </p>
                <CommandLine
                  label="Claude sign-in"
                  command={props.agents.claudeLoginCommand}
                  copied={copied === props.agents.claudeLoginCommand}
                  onCopy={props.desktopApi?.copyText ? () => copy(props.agents.claudeLoginCommand) : undefined}
                />
              </>
            )
          ) : state.kind === "needs-sign-in" ? (
            acpLoginCommand ? (
              <>
                <p className="get-started__agent-note">
                  {acpGuidance
                    ? acpGuidance.detail(definition.name)
                    : `Sign in to ${definition.name} from your terminal, then check again:`}
                </p>
                <CommandLine
                  label={`${definition.name} sign-in`}
                  command={acpLoginCommand}
                  copied={copied === acpLoginCommand}
                  onCopy={props.desktopApi?.copyText ? () => copy(acpLoginCommand) : undefined}
                />
              </>
            ) : (
              <p className="get-started__agent-note">
                {acpGuidance
                  ? acpGuidance.detail(definition.name)
                  : `Open ${definition.name} in a terminal and run /auth, then check again.`}
              </p>
            )
          ) : (
            definition.installCommands[platform].map((install) => (
              <CommandLine
                key={install.command}
                label={install.label}
                command={install.command}
                copied={copied === install.command}
                onCopy={props.desktopApi?.copyText ? () => copy(install.command) : undefined}
              />
            ))
          )}
          {state.kind === "not-installed" && definition.platformNotes?.[platform] ? (
            <p className="get-started__agent-note">{definition.platformNotes[platform]}</p>
          ) : null}
          <a href={definition.docsUrl} target="_blank" rel="noreferrer" className="get-started__agent-link">
            Official setup guide
          </a>
          <p className="get-started__agent-note">
            Run it in a terminal. PwrAgent checks again when you come back to this window.
          </p>
        </div>
      ) : null}
    </li>
  );
}

function CodexInstallPanel(props: {
  install: CodexInstallModel;
  installing: boolean;
  manualOpen: boolean;
  manualPanelId: string;
  /** Present while no Codex works: the copy-paste commands stay one click away. */
  onToggleManual?: () => void;
}) {
  const { install } = props;
  const offer = install.offer;
  return (
    <div className="get-started__agent-panel">
      {install.progress ? (
        <ManagedRuntimeProgressStrip
          progress={install.progress}
          onRetry={props.installing ? undefined : () => void install.install()}
        />
      ) : null}
      {offer?.reason === "outdated" && !install.progress ? (
        <>
          <p className="get-started__agent-note">
            Codex {offer.version} is too old for the newest models, which need
            Codex {offer.minimumVersion} or later. PwrAgent can install
            OpenAI’s latest Codex and keep it up to date.
          </p>
          <div className="get-started__row-actions">
            <button
              type="button"
              className="get-started__btn get-started__btn--ghost"
              disabled={props.installing}
              onClick={() => void install.install()}
            >
              {props.installing ? "Installing…" : "Install latest Codex"}
            </button>
          </div>
        </>
      ) : null}
      {install.error && install.progress?.phase !== "failed" ? (
        <p className="get-started__error" role="status">{install.error}</p>
      ) : null}
      {props.onToggleManual && offer?.reason !== "outdated" ? (
        <button
          type="button"
          className="get-started__btn get-started__btn--link"
          aria-expanded={props.manualOpen}
          aria-controls={props.manualPanelId}
          onClick={props.onToggleManual}
        >
          {props.manualOpen ? "Hide install commands" : "Install it yourself instead"}
        </button>
      ) : null}
    </div>
  );
}

function GrokInstallPanel(props: {
  install: GrokInstallModel;
  installing: boolean;
  manualOpen: boolean;
  manualPanelId: string;
  onToggleManual?: () => void;
}) {
  const { install } = props;
  return (
    <div className="get-started__agent-panel">
      {install.progress ? (
        <ManagedRuntimeProgressStrip
          progress={install.progress}
          onRetry={props.installing ? undefined : () => void install.install()}
        />
      ) : null}
      {install.error && install.progress?.phase !== "failed" ? (
        <p className="get-started__error" role="status">{install.error}</p>
      ) : null}
      {props.onToggleManual ? (
        <button
          type="button"
          className="get-started__btn get-started__btn--link"
          aria-expanded={props.manualOpen}
          aria-controls={props.manualPanelId}
          onClick={props.onToggleManual}
        >
          {props.manualOpen ? "Hide install commands" : "Install it yourself instead"}
        </button>
      ) : null}
    </div>
  );
}

function AntigravityInstallPanel(props: {
  setup: AntigravitySetupModel;
  installing: boolean;
  manualOpen: boolean;
  manualPanelId: string;
  onToggleManual?: () => void;
}) {
  const { setup } = props;
  return (
    <div className="get-started__agent-panel">
      {setup.progress ? (
        <ManagedRuntimeProgressStrip
          progress={setup.progress}
          onRetry={props.installing ? undefined : () => void setup.install()}
        />
      ) : null}
      {setup.installError && setup.progress?.phase !== "failed" ? (
        <p className="get-started__error" role="status">{setup.installError}</p>
      ) : null}
      {props.onToggleManual ? (
        <button
          type="button"
          className="get-started__btn get-started__btn--link"
          aria-expanded={props.manualOpen}
          aria-controls={props.manualPanelId}
          onClick={props.onToggleManual}
        >
          {props.manualOpen ? "Hide install commands" : "Install it yourself instead"}
        </button>
      ) : null}
    </div>
  );
}

function AntigravityExpiryCountdown(props: { expiresAt: number }) {
  const { expiresAt } = props;
  const remainingNow = () => Math.max(0, Math.ceil((expiresAt - Date.now()) / 1000));
  const [secondsRemaining, setSecondsRemaining] = useState(remainingNow);

  useEffect(() => {
    const first = Math.max(0, Math.ceil((expiresAt - Date.now()) / 1000));
    setSecondsRemaining(first);
    if (first === 0) return undefined;
    const timer = window.setInterval(() => {
      const next = Math.max(0, Math.ceil((expiresAt - Date.now()) / 1000));
      setSecondsRemaining(next);
      if (next === 0) {
        window.clearInterval(timer);
      }
    }, 1_000);
    return () => window.clearInterval(timer);
  }, [expiresAt]);

  return (
    <>
      {Math.floor(secondsRemaining / 60)}:
      {String(secondsRemaining % 60).padStart(2, "0")}
    </>
  );
}

function AntigravitySignInPanel(props: {
  setup: AntigravitySetupModel;
  manualOpen: boolean;
  manualPanelId: string;
  onToggleManual?: () => void;
}) {
  const { setup } = props;
  const handleSubmit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    const field = event.currentTarget.elements.namedItem("authorization-code");
    if (!(field instanceof HTMLInputElement)) return;
    const code = field.value.trim();
    if (!code) return;
    field.value = "";
    void setup.submitCode(code);
  };
  return (
    <div className="get-started__agent-panel">
      {setup.signInStep === "opening" ? (
        <p className="get-started__agent-note" role="status">Opening Google sign-in…</p>
      ) : null}
      {setup.signInStep === "verifying" ? (
        <p className="get-started__agent-note" role="status">
          Verifying Google sign-in and checking available models…
        </p>
      ) : null}
      {setup.signInStep === "code" ? (
        <form className="get-started__antigravity-form" autoComplete="off" onSubmit={handleSubmit}>
          <p className="get-started__agent-note">
            Finish signing in with Google, then paste the code from the browser. This link expires in{" "}
            <AntigravityExpiryCountdown expiresAt={setup.expiresAt} />.
          </p>
          <label className="get-started__antigravity-field">
            <span className="get-started__command-label">Authorization code</span>
            <input
              name="authorization-code"
              type="password"
              className="settings-input"
              autoComplete="off"
              spellCheck={false}
              required
              maxLength={2048}
            />
          </label>
          <div className="get-started__row-actions get-started__antigravity-actions">
            <button type="submit" className="get-started__btn get-started__btn--primary">
              Verify code
            </button>
            <button
              type="button"
              className="get-started__btn get-started__btn--ghost"
              onClick={() => void setup.reopenBrowser()}
            >
              Reopen browser
            </button>
            <button
              type="button"
              className="get-started__btn get-started__btn--link"
              onClick={() => void setup.copySignInLink()}
            >
              {setup.linkCopied ? "Copied" : "Copy sign-in link"}
            </button>
          </div>
        </form>
      ) : null}
      {setup.signInError ? (
        <p className="get-started__error" role="alert">{setup.signInError}</p>
      ) : null}
      {props.onToggleManual ? (
        <button
          type="button"
          className="get-started__btn get-started__btn--link get-started__more"
          aria-expanded={props.manualOpen}
          aria-controls={props.manualPanelId}
          onClick={props.onToggleManual}
        >
          {props.manualOpen ? "Hide terminal sign-in" : "Sign in in terminal instead"}
        </button>
      ) : null}
    </div>
  );
}

function AgentStatus(props: { state: GetStartedAgentState }) {
  switch (props.state.kind) {
    case "ready":
      return (
        <span className="get-started__status get-started__status--ok">
          <CheckIcon size={12} />
          Ready
        </span>
      );
    case "checking":
      return <span className="get-started__status get-started__status--info">Checking…</span>;
    case "needs-sign-in":
      return <span className="get-started__status get-started__status--warn">Needs sign-in</span>;
    case "off":
      return <span className="get-started__status">Installed, off</span>;
    case "error":
      return <span className="get-started__status get-started__status--warn">Can&rsquo;t start</span>;
    case "not-installed":
      return <span className="get-started__status">Not installed</span>;
  }
}

function CommandLine(props: {
  label: string;
  command: string;
  copied: boolean;
  onCopy?: () => void;
}) {
  return (
    <div className="get-started__command">
      <span className="get-started__command-label">{props.label}</span>
      <code className="get-started__command-text">{props.command}</code>
      {props.onCopy ? (
        <button
          type="button"
          className="get-started__btn get-started__btn--link"
          aria-label={`Copy ${props.label} command`}
          onClick={props.onCopy}
        >
          {props.copied ? "Copied" : "Copy"}
        </button>
      ) : null}
    </div>
  );
}

function AgentMark(props: { mark: AgentDefinition["mark"] }) {
  return (
    <span aria-hidden="true" className="get-started__mark">
      {props.mark === "codex" ? <OpenAIIcon /> : props.mark === "grok" ? <GrokIcon /> : <TerminalIcon />}
    </span>
  );
}

/* ----------------------------------------------------------------
   Projects
   ---------------------------------------------------------------- */

type ProjectsModel = {
  /**
   * `off` in a replay, or on a bridge that cannot look or pick a folder.
   * `ready` once either part of the search answered (or discovery is absent);
   * `pending` says another discovery part is still out.
   */
  status: "off" | "loading" | "ready";
  pending: boolean;
  candidates: ProjectCandidate[];
  notices: ProjectScanNotice[];
  agentLabels: ReadonlyMap<RecentProjectAgent, string>;
  /** When the result arrived; recency is measured from it, not from render. */
  readAt: number;
  isChecked: (candidate: ProjectCandidate) => boolean;
  toggle: (candidate: ProjectCandidate) => void;
  selectAll: () => void;
  selectNone: () => void;
  canAddFolder: boolean;
  pickingFolder: boolean;
  addFolder: () => Promise<void>;
  checkedPaths: string[];
};

/** One part's answer, or why it has none. */
type ProjectPartAnswer = {
  response: DiscoverRecentProjectsResponse;
  /** The request itself failed: no read in the part answered. */
  failure?: string;
  readAt: number;
};

/**
 * Asks for one part of the search. Only the newest request for a part may
 * set its answer: a slower, older one that answers last is dropped.
 */
function askForProjectPart(
  discover: NonNullable<DesktopApi["discoverRecentProjects"]>,
  request: DiscoverRecentProjectsRequest,
  requestRef: { current: number },
  setAnswer: (answer: ProjectPartAnswer | undefined) => void,
  /** Runs just before an answer is shown, while the list is still the old one. */
  beforeAnswer: () => void,
): void {
  const id = ++requestRef.current;
  setAnswer(undefined);
  discover(request).then((response) => {
    if (id !== requestRef.current) return;
    beforeAnswer();
    setAnswer({ response, readAt: Date.now() });
  }, (caught: unknown) => {
    if (id !== requestRef.current) return;
    beforeAnswer();
    setAnswer({
      response: { sources: [], observations: [] },
      failure: caught instanceof Error ? caught.message : String(caught),
      readAt: Date.now(),
    });
  });
}

/**
 * Recent project folders from every agent PwrAgent may read, newest first.
 * The most recent start checked. Two parts are asked for at once: Codex with
 * PwrAgent's own threads, and Claude Code's history, so a slow history read
 * never holds back the list. Each part shows when it answers; a row the
 * operator toggled keeps that choice as the other part's rows arrive. The
 * agents part looks again when the Codex login choice changes, since a
 * separate login's projects are not this computer's, or a Codex is found;
 * the history part looks again when Claude Code is first ready, since it
 * could not be read before.
 */
function useGetStartedProjects(params: {
  desktopApi?: DesktopApi;
  /** False in a replay, which never looks. */
  enabled: boolean;
  /** False until the first agent check ends. */
  ready: boolean;
  includeCodex: boolean;
  codexInstalled: boolean;
  /** True from the first time Claude Code was ready on this page. */
  claudeReady: boolean;
}): ProjectsModel {
  const { desktopApi, enabled, ready, includeCodex, codexInstalled, claudeReady } = params;
  const hasDiscover = Boolean(desktopApi?.discoverRecentProjects);
  const canAddFolder = Boolean(desktopApi?.pickDirectoryFromDisk);
  const available = enabled && (hasDiscover || canAddFolder);
  const [agentsAnswer, setAgentsAnswer] = useState<ProjectPartAnswer>();
  const [historyAnswer, setHistoryAnswer] = useState<ProjectPartAnswer>();
  const [manualPaths, setManualPaths] = useState<string[]>([]);
  const [pickingFolder, setPickingFolder] = useState(false);
  const pickingFolderRef = useRef(false);
  const [choices, setChoices] = useState<ReadonlyMap<string, boolean>>(new Map());
  const agentsRequestRef = useRef(0);
  const historyRequestRef = useRef(0);
  const listedRef = useRef<readonly ProjectCandidate[]>([]);
  // An answer re-ranks the list, so the rows already listed keep the state
  // they show before it lands.
  const keepListed = useCallback((): void => {
    setChoices((current) => keepListedChoices(listedRef.current, current));
  }, []);

  useEffect(() => {
    const discover = desktopApi?.discoverRecentProjects;
    if (!enabled || !ready || !discover) return;
    askForProjectPart(discover, { part: "agents", includeCodex }, agentsRequestRef, setAgentsAnswer, keepListed);
  }, [codexInstalled, desktopApi, enabled, includeCodex, keepListed, ready]);

  useEffect(() => {
    const discover = desktopApi?.discoverRecentProjects;
    if (!enabled || !ready || !discover) return;
    askForProjectPart(discover, { part: "claude-history" }, historyRequestRef, setHistoryAnswer, keepListed);
  }, [claudeReady, desktopApi, enabled, keepListed, ready]);

  const result = useMemo(() => {
    // The history answer first, so its detail wins a tie, as in one request.
    const answers = [historyAnswer, agentsAnswer].filter((answer) => answer !== undefined);
    if (answers.length === 0) return undefined;
    const merged = mergeRecentProjectDiscoveries(answers.map((answer) => answer.response));
    const sources = [...merged.sources].sort((left, right) => compareAgents(left.agent, right.agent));
    const agentLabels = new Map<RecentProjectAgent, string>();
    for (const source of sources) agentLabels.set(source.agent, source.label);
    const notices: ProjectScanNotice[] = [];
    if (agentsAnswer?.failure !== undefined) {
      notices.push({ agent: "codex", tone: "failed", text: `Recent projects couldn't be read: ${agentsAnswer.failure}` });
    }
    if (historyAnswer?.failure !== undefined) {
      notices.push({ agent: "claude", tone: "failed", text: `Claude Code couldn't be read: ${historyAnswer.failure}` });
    }
    return {
      candidates: rankProjectCandidates(merged.observations),
      notices: [...notices, ...projectScanNotices(sources)],
      agentLabels,
      readAt: Math.max(...answers.map((answer) => answer.readAt)),
    };
  }, [agentsAnswer, historyAnswer]);

  const candidates = useMemo(
    () => mergeManualProjects(result?.candidates ?? [], manualPaths),
    [manualPaths, result?.candidates],
  );
  listedRef.current = candidates;

  const toggle = useCallback((candidate: ProjectCandidate): void => {
    setChoices((current) => {
      const next = new Map(current);
      next.set(candidate.key, !isProjectChecked(candidate, current));
      return next;
    });
  }, []);
  const selectAll = useCallback((): void => {
    setChoices((current) => selectAllProjects(listedRef.current, current));
  }, []);
  const selectNone = useCallback((): void => {
    setChoices((current) => selectNoProjects(listedRef.current, current));
  }, []);
  const addFolder = useCallback(async (): Promise<void> => {
    const pick = desktopApi?.pickDirectoryFromDisk;
    if (!pick || pickingFolderRef.current) return;
    pickingFolderRef.current = true;
    setPickingFolder(true);
    try {
      const picked = await pick();
      if (picked.canceled || !picked.path) return;
      const key = projectKey(picked.path);
      if (!key) return;
      setChoices((current) => addManualProjectChoice(listedRef.current, current, picked.path!).choices);
      setManualPaths((current) => current.some((existing) => projectKey(existing) === key)
        ? current
        : [key, ...current]);
    } catch (caught) {
      console.warn("Get started: pickDirectoryFromDisk failed", caught);
    } finally {
      pickingFolderRef.current = false;
      setPickingFolder(false);
    }
  }, [desktopApi]);

  const isChecked = useCallback(
    (candidate: ProjectCandidate): boolean => isProjectChecked(candidate, choices),
    [choices],
  );
  const checkedPaths = useMemo(
    () => checkedProjectPaths(candidates, choices),
    [candidates, choices],
  );

  return {
    status: !available ? "off" : !hasDiscover || result || manualPaths.length > 0 ? "ready" : "loading",
    pending: available && hasDiscover && (!agentsAnswer || !historyAnswer),
    candidates,
    notices: result?.notices ?? [],
    agentLabels: result?.agentLabels ?? new Map(),
    readAt: result?.readAt ?? 0,
    isChecked,
    toggle,
    selectAll,
    selectNone,
    canAddFolder,
    pickingFolder,
    addFolder,
    checkedPaths: available ? checkedPaths : [],
  };
}

/** Start in an existing profile registers the checked folders here. */
async function registerCheckedProjects(api: DesktopApi | undefined, paths: readonly string[]): Promise<void> {
  if (!api?.registerDirectoryFromDisk) return;
  const baseRegisteredAt = Date.now();
  for (let index = 0; index < paths.length; index += 1) {
    const folder = paths[index]!;
    try {
      const result = await api.registerDirectoryFromDisk({
        path: folder,
        registeredAt: Math.max(1, baseRegisteredAt - index),
      });
      if (!result.ok) console.warn(`Get started: couldn't add ${folder}: ${result.message}`);
    } catch (caught) {
      console.warn(`Get started: couldn't add ${folder}`, caught);
    }
  }
}

function ProjectList(props: {
  projects: ProjectsModel;
  showCodexThreadsNote: boolean;
}) {
  const { projects } = props;
  const [showAll, setShowAll] = useState(false);
  const { shown, collapsed } = splitProjectCandidates(projects.candidates);
  const checkedCount = projects.checkedPaths.length;
  const totalCount = projects.candidates.length;
  return (
    <section className="get-started__section" aria-labelledby="get-started-projects-heading">
      <div className="get-started__section-head">
        <h2 id="get-started-projects-heading" className="get-started__label">
          Projects{checkedCount > 0 ? ` · ${checkedCount} selected` : ""}
        </h2>
        {totalCount > 0 || projects.canAddFolder ? (
          <div className="get-started__row-actions">
            {totalCount > 0 ? (
              <>
                <button
                  type="button"
                  className="get-started__btn get-started__btn--link"
                  disabled={checkedCount === totalCount}
                  onClick={projects.selectAll}
                >
                  Select all
                </button>
                <button
                  type="button"
                  className="get-started__btn get-started__btn--link"
                  disabled={checkedCount === 0}
                  onClick={projects.selectNone}
                >
                  Select none
                </button>
              </>
            ) : null}
            {projects.canAddFolder ? (
              <button
                type="button"
                className="get-started__btn get-started__btn--ghost"
                disabled={projects.pickingFolder}
                onClick={() => void projects.addFolder()}
              >
                {projects.pickingFolder ? "Choosing…" : "Add folder…"}
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
      {projects.status === "loading" || (projects.pending && projects.candidates.length === 0) ? (
        <p className="get-started__fine" role="status">Looking for recent projects…</p>
      ) : projects.candidates.length === 0 ? (
        <p className="get-started__fine">
          No recent projects found. You can add folders any time.
        </p>
      ) : (
        <ul className="get-started__agents get-started__projects">
          {[...shown, ...(showAll ? collapsed : [])].map((candidate) => (
            <ProjectRow
              key={candidate.key}
              candidate={candidate}
              checked={projects.isChecked(candidate)}
              agentLabels={projects.agentLabels}
              readAt={projects.readAt}
              onToggle={() => projects.toggle(candidate)}
            />
          ))}
        </ul>
      )}
      {collapsed.length > 0 ? (
        <button
          type="button"
          className="get-started__btn get-started__btn--link get-started__more"
          aria-expanded={showAll}
          onClick={() => setShowAll(!showAll)}
        >
          {showAll ? "Show fewer" : `Review all (${projects.candidates.length})`}
        </button>
      ) : null}
      {projects.pending && projects.candidates.length > 0 ? (
        <p className="get-started__fine" role="status">Looking for more recent projects…</p>
      ) : null}
      {projects.notices.map((notice, index) => (
        <p key={`${notice.agent}-${notice.tone}-${index}`} className="get-started__notice" role="status">
          {notice.text}
        </p>
      ))}
      {props.showCodexThreadsNote ? (
        <p className="get-started__fine">
          Codex threads in these folders appear on their own when this profile
          shares this computer&rsquo;s Codex login.
        </p>
      ) : null}
    </section>
  );
}

/** One state (checked or not) and one action (toggle it). */
function ProjectRow(props: {
  candidate: ProjectCandidate;
  checked: boolean;
  agentLabels: ReadonlyMap<RecentProjectAgent, string>;
  readAt: number;
  onToggle: () => void;
}) {
  const { candidate } = props;
  const agents = candidate.agents.length > 0
    ? candidate.agents
      .map((agent) => props.agentLabels.get(agent) ?? agent)
      .join(", ")
    : "Added folder";
  const recency = projectRecencyLabel(candidate.lastActiveAt, props.readAt);
  return (
    <li className="get-started__agent get-started__project" data-project={candidate.path}>
      <label className="get-started__project-main">
        <input
          type="checkbox"
          className="get-started__check-input"
          checked={props.checked}
          onChange={props.onToggle}
        />
        <span aria-hidden="true" className={`get-started__check${props.checked ? " is-checked" : ""}`} />
        <span className="get-started__agent-text">
          <span className="get-started__agent-name">{candidate.label}</span>
          <span className="get-started__project-path">{candidate.path}</span>
        </span>
        <span className="get-started__project-meta">
          {recency ? `${agents} · ${recency}` : agents}
        </span>
      </label>
    </li>
  );
}

/* ----------------------------------------------------------------
   Named profile
   ---------------------------------------------------------------- */

/**
 * Shown when the launch named a profile that does not exist yet
 * (`--profile work` or `PWRAGENT_PROFILE=work`). The name is the user's
 * intent, so it is confirmed before anything is created.
 */
function ConfirmProfile(props: {
  name: string;
  submitting: boolean;
  onContinue: () => void;
  onQuit: () => void;
}) {
  return (
    <>
      <div className="get-started__body get-started__body--center">
        <h1 className="get-started__title">
          Set up <code>{props.name}</code>?
        </h1>
        <p className="get-started__sub">
          PwrAgent doesn&rsquo;t have a profile named <code>{props.name}</code>{" "}
          yet. This launch asked for it with <code>--profile</code> or{" "}
          <code>PWRAGENT_PROFILE</code>. Set it up now, or quit and launch
          with a different name.
        </p>
        <p className="get-started__fine">
          Your existing profiles and your Codex login at <code>~/.codex/</code>{" "}
          stay as they are.
        </p>
      </div>
      <footer className="get-started__footer">
        <button
          type="button"
          className="get-started__btn get-started__btn--ghost"
          disabled={props.submitting}
          onClick={props.onQuit}
        >
          Quit PwrAgent
        </button>
        <span className="get-started__spacer" />
        <button
          type="button"
          className="get-started__btn get-started__btn--primary"
          disabled={props.submitting}
          onClick={props.onContinue}
        >
          Set up <code>{props.name}</code>
        </button>
      </footer>
    </>
  );
}

/** Which Codex login a named profile uses. Only asked for a named profile. */
function CodexLoginChoice(props: {
  profileName: string;
  separate: boolean;
  onChange: (separate: boolean) => void;
}) {
  const options = [
    {
      separate: true,
      title: "A separate Codex login",
      detail: `${props.profileName} signs in to Codex on its own, after setup. Your other Codex work stays apart.`,
    },
    {
      separate: false,
      title: "This computer's Codex login",
      detail: "Shares the login at ~/.codex/. Your Codex threads appear here too.",
    },
  ];
  return (
    <section className="get-started__section" aria-labelledby="get-started-login-heading">
      <h2 id="get-started-login-heading" className="get-started__label">
        Codex login for {props.profileName}
      </h2>
      <div className="get-started__choices" role="radiogroup" aria-labelledby="get-started-login-heading">
        {options.map((option) => (
          <button
            key={String(option.separate)}
            type="button"
            role="radio"
            aria-checked={props.separate === option.separate}
            className={`get-started__choice${props.separate === option.separate ? " is-selected" : ""}`}
            onClick={() => props.onChange(option.separate)}
          >
            <span className="get-started__choice-title">{option.title}</span>
            <span className="get-started__choice-detail">{option.detail}</span>
          </button>
        ))}
      </div>
    </section>
  );
}

/* ----------------------------------------------------------------
   Close in the bootstrap profile
   ---------------------------------------------------------------- */

/**
 * Closing first run in the bootstrap profile cannot simply close: either a
 * profile is made, or PwrAgent quits. Focus starts on the choice that
 * changes nothing.
 */
function DismissConfirmModal(props: {
  /** The profile the launch asked for, if any. */
  profileName?: string;
  /** Which Codex login that profile gets; its confirm step may hide the choice. */
  separateLogin: boolean;
  submitting: boolean;
  onCancel: () => void;
  onContinueWithoutAgent: () => void;
  onExit: () => void;
}) {
  const cancelRef = useRef<HTMLButtonElement>(null);
  const modalRef = useModalDialog({
    onClose: () => {
      if (!props.submitting) props.onCancel();
    },
    initialFocus: cancelRef,
  });
  return (
    <div
      ref={modalRef}
      className="get-started__dismiss"
      role="dialog"
      aria-modal="true"
      aria-labelledby="get-started-dismiss-heading"
    >
      <div className="get-started__dismiss-scrim" />
      <div className="get-started__dismiss-body">
        <h2 id="get-started-dismiss-heading" className="get-started__dismiss-title">
          Skip setup?
        </h2>
        {props.profileName ? (
          <p className="get-started__dismiss-prose">
            PwrAgent will create the <code>{props.profileName}</code> profile
            {props.separateLogin ? (
              <> with its own Codex login, which you sign in to after setup.</>
            ) : (
              <> with this computer&rsquo;s Codex login at <code>~/.codex/</code>.</>
            )}{" "}
            You can set up agents later in Settings.
          </p>
        ) : (
          <p className="get-started__dismiss-prose">
            You can open PwrAgent now and connect a coding agent later in
            Settings. No account is created and nothing is uploaded.
          </p>
        )}
        <div className="get-started__dismiss-actions">
          <button
            type="button"
            className="get-started__btn get-started__btn--link"
            disabled={props.submitting}
            onClick={props.onExit}
          >
            Quit PwrAgent
          </button>
          <span className="get-started__spacer" />
          <button
            ref={cancelRef}
            type="button"
            className="get-started__btn get-started__btn--ghost"
            disabled={props.submitting}
            onClick={props.onCancel}
          >
            Back to setup
          </button>
          <button
            type="button"
            className="get-started__btn get-started__btn--primary"
            disabled={props.submitting}
            onClick={props.onContinueWithoutAgent}
          >
            Continue without an agent
          </button>
        </div>
      </div>
    </div>
  );
}
