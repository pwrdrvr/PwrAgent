import { GITHUB_ENTERPRISE_HOSTS_CONFLICT } from "@pwragent/shared/github-enterprise-hosts";
import { FORGE_KINDS, FORGE_PRODUCTS, type ForgeKind } from "@pwragent/shared/forge-product";
import { FORGE_SETTINGS } from "./forge-settings";
import type { GhStatus, NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import type { SkillProfileDirectory } from "./CodexSkillProfilesSettings";
import type { AcpAgentSettingsEntry, BackendSummary } from "@pwragent/shared/contracts/backend";
import type { AppServerBackendKind, ArchiveThreadResponse } from "@pwragent/shared/contracts/normalized-app-server";
import type {
  DesktopHotCpuProfileStartDelayMs,
  DesktopSettingsConfigPatch,
  DesktopSettingsSnapshot,
  DesktopMessagingImageProfile,
  DesktopUpdateChannel,
  DesktopUpdateTrain,
} from "@pwragent/shared/contracts/settings";
import type { MessagingChannelKind } from "@pwragent/shared/contracts/messaging";
import type { AppearanceController } from "../../lib/useAppearance";
import type { DesktopApi } from "../../lib/desktop-api";
import type { ClaudeSignInControls } from "../notifications/useClaudeSignIn";
import { describeGitCommandState } from "./CommandToolsSettings";
import { claudeProviderStatus } from "./claude-provider-status";
import { acpSetupStatus, codexSetupStatus } from "./harness-setup-status";
import { useManagedRuntimeProgress } from "./ManagedRuntimeProgress";
import type { PwrAgentProfilesState } from "../../lib/usePwrAgentProfiles";
import type { DesktopSettingsState } from "./useDesktopSettings";
import { GuidedSetupDialog } from "./guided-setup/GuidedSetupDialog";
import {
  GuidedSetupLaunchProvider,
  type GuidedSetupRequest,
} from "./guided-setup/GuidedSetupLauncher";
import { isMessagingAcknowledged } from "./guided-setup/messaging-acknowledgment";
import { MessagingSafetyGate } from "./guided-setup/MessagingSafetyGate";
import { AboutSettings } from "./AboutSettings";
import { KeyboardSettings } from "./KeyboardSettings";
import { SavedPromptsSettings } from "../saved-prompts/SavedPromptsSettings";
import { AccessControlSettings } from "./AccessControlSettings";
import { ExperimentalSettings } from "./ExperimentalSettings";
import { FederationSettings } from "./FederationSettings";
import { GeneralSettings } from "./GeneralSettings";
import { UpdatesSettings } from "./UpdatesSettings";
import { FactorySettings } from "./FactorySettings";
import { GitSettings } from "./GitSettings";
import {
  MESSAGING_SETTINGS_PLATFORMS,
  MessagingSettings,
  type MessagingSettingsFocus,
} from "./MessagingSettings";
import { formatMessagingPlatformName } from "../../lib/messaging-platform-branding";
import { ModelsSettings } from "./ModelsSettings";
import { API_KEYS_FOCUS, apiKeysNavSummary } from "./ApiKeysSettings";
import { useLocalDecisionServerListing } from "./DecisionModelSettings";
import { modelServiceEntries, providerKindLabel } from "./provider-kinds";
import { ProfilesSettings } from "./ProfilesSettings";
import { PricingSettings } from "./PricingSettings";
import { ApplicationsSettings } from "./ApplicationsSettings";
import type { McpConnectionStatus } from "@pwragent/shared/contracts/mcp-connections";
import { pluginsConnectionRoute, pluginsRouteConnectionId } from "./plugins-route";
import { isEditableTarget } from "../../lib/keyboard-accel";
import {
  SettingsSearchField,
  SettingsSearchResults,
  useSettingsSearchListState,
} from "./SettingsSearch";
import {
  buildSettingsSearchItems,
  searchSettings,
  type SettingsSearchItem,
  type SettingsSearchRequirement,
  type SettingsSearchRequirementState,
} from "./settings-search";
import { SETTINGS_SEARCH_INDEX } from "./settings-search-index.generated";
import {
  SettingsRevealProvider,
  type SettingsRevealClaim,
  type SettingsRevealRequest,
} from "./settings-reveal";
import {
  PLUGINS_CODEX_MCP_SECTION_ID,
  PLUGINS_MCP_GATEWAY_SECTION_ID,
  PluginsSettings,
} from "./PluginsSettings";
import { ArchivedThreadsSettings } from "./ArchivedThreadsSettings";
import { ThreadManagementSettings } from "./ThreadManagementSettings";
import { TroubleshootingSettings } from "./TroubleshootingSettings";
import {
  useUnsavedSettingsGuard,
  type ConfirmSettingsLeave,
} from "./UnsavedSettingsChanges";
import { MessagingStatusBar } from "../messaging-status/MessagingStatusBar";
import type { AppNoticeToastNotice } from "../notifications/AppNoticeToast";
import { WorktreesSettings } from "./WorktreesSettings";
import { EnvironmentsSettings } from "./EnvironmentsSettings";
import { environmentsPageKey, environmentsRouteLabel } from "./environments-route";
import {
  buildDiscordPatchDelta,
  buildFeishuPatchDelta,
  buildLinePatchDelta,
  buildMattermostPatchDelta,
  buildSlackPatchDelta,
  buildTelegramPatchDelta,
} from "./settings-patch-delta";
import {
  acpAgentEnabledInSnapshot,
  displayOrderedAcpEntries,
  useAcpAgentCatalog,
} from "./useAcpAgentCatalog";
import {
  Fragment,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { BrandLockup } from "../chrome/BrandLockup";

import { AgentPresetsSettings } from "./AgentPresetsSettings";

export type SettingsSection =
  | "general"
  | "keyboard"
  | "saved-prompts"
  | "updates"
  | "git"
  | "experimental"
  | "messaging"
  | "federation"
  | "access-control"
  | "models"
  | "profiles"
  | "pricing"
  | "applications"
  | "plugins"
  | "agent-presets"
  | "worktrees"
  | "environments"
  | "factory"
  | "thread-management"
  | "archived"
  | "troubleshooting"
  | "about";

const SECTIONS: Array<{ id: SettingsSection; label: string }> = [
  { id: "general", label: "General" },
  { id: "keyboard", label: "Keyboard" },
  { id: "saved-prompts", label: "Saved Prompts" },
  { id: "updates", label: "Updates" },
  { id: "applications", label: "Applications" },
  { id: "plugins", label: "Plugins & MCPs" },
  { id: "agent-presets", label: "Agent Presets" },
  { id: "profiles", label: "Profiles" },
  { id: "models", label: "AI Providers" },
  { id: "pricing", label: "Usage & Pricing" },
  { id: "messaging", label: "Messaging" },
  { id: "access-control", label: "Access Control" },
  { id: "git", label: "Git" },
  { id: "federation", label: "Federation" },
  { id: "worktrees", label: "Worktrees" },
  { id: "environments", label: "Environments" },
  { id: "factory", label: "Factory" },
  { id: "thread-management", label: "Thread Management" },
  { id: "archived", label: "Archived Threads" },
  { id: "experimental", label: "Experimental" },
  { id: "troubleshooting", label: "Troubleshooting" },
  { id: "about", label: "About" },
];

/**
 * The nav's labeled categories, in nav order. Each section appears in
 * exactly one. A heading is plain text, not a route: it is never a Tab stop
 * and names its rows for a screen reader through `role="group"`. Chosen by
 * what each page holds, so the reasoning is here for the next section:
 * - App: how PwrAgent itself looks and behaves. Profiles isolate the whole
 *   app's config and state, so they sit here rather than under Agents.
 * - Agents: which coding agents run, with which tools, at what cost.
 * - Projects: where agents work on code.
 * - Threads: the thread lifecycle. Threads can exist without a directory,
 *   so this is not a Projects setting.
 * - Remote Access: who reaches this instance from elsewhere. Access Control
 *   binds messaging actors only, so it follows Messaging.
 * - Support: previews, diagnostics, and the build.
 */
const SETTINGS_NAV_CATEGORIES = [
  {
    id: "app",
    label: "App",
    sections: ["general", "keyboard", "saved-prompts", "updates", "applications", "profiles"],
  },
  { id: "agents", label: "Agents", sections: ["models", "plugins", "agent-presets", "pricing"] },
  {
    id: "projects",
    label: "Projects",
    sections: ["git", "worktrees", "environments", "factory"],
  },
  {
    id: "threads",
    label: "Threads",
    sections: ["thread-management", "archived"],
  },
  {
    id: "remote-access",
    label: "Remote Access",
    sections: ["messaging", "access-control", "federation"],
  },
  {
    id: "support",
    label: "Support",
    sections: ["experimental", "troubleshooting", "about"],
  },
] as const satisfies ReadonlyArray<{
  id: string;
  label: string;
  sections: readonly SettingsSection[];
}>;

/** Fails typecheck when a section is in no category, so a new section
 *  cannot ship without a nav row. */
type UncategorizedSettingsSection = Exclude<
  SettingsSection,
  (typeof SETTINGS_NAV_CATEGORIES)[number]["sections"][number]
>;
const _everySectionCategorized: [UncategorizedSettingsSection] extends [never]
  ? true
  : UncategorizedSettingsSection = true;

/**
 * Words a section is found by besides its name and the settings on it: what
 * an operator might call the page before knowing what PwrAgent calls it.
 */
const SETTINGS_SECTION_SEARCH_KEYWORDS: Partial<Record<SettingsSection, readonly string[]>> = {
  "access-control": ["permissions", "roles"],
  applications: ["editor", "terminal", "open in"],
  federation: ["peers", "instances", "remote", "pairing"],
  keyboard: ["shortcuts", "hotkeys", "keybindings"],
  messaging: ["chat", "bots"],
  models: ["models", "providers", "agents"],
  plugins: ["mcp", "connections", "servers", "tools"],
  pricing: ["cost", "spend", "credits"],
  troubleshooting: ["logs", "diagnostics", "debug"],
};

/** How long a search result waits for its field to mount before its card
 *  is revealed meanwhile. The field can still take over until expiry. */
const SEARCH_REVEAL_FALLBACK_MS = 1_200;
/** How long a reveal request stays live: long enough for a pane that loads
 *  its rows, short enough that a later visit is not hijacked. */
const SEARCH_REVEAL_EXPIRY_MS = 5_000;

/** Sections whose nav row expands into a sub-list (thread-list caret). */
const SETTINGS_NAV_GROUPS = new Set<SettingsSection>([
  "plugins",
  "models",
  "messaging",
  "federation",
  "git",
]);

/**
 * Federation pane sections, in the order the pane renders them. Each `sub` is
 * the `SettingsSection` `sectionId` it scrolls to. Gateway Enrollment is left
 * out: it renders only while this instance dials a gateway, and a nav row
 * that sometimes goes nowhere reads as broken.
 */
const FEDERATION_NAV_SECTIONS: ReadonlyArray<{ sub: string; label: string }> = [
  { sub: "pairing", label: "Pairing" },
  { sub: "configuration", label: "Configuration" },
  { sub: "tailscale", label: "Tailscale" },
  { sub: "capabilities", label: "Capabilities" },
  { sub: "encryption", label: "Encryption" },
  { sub: "connection", label: "Connection" },
  { sub: "instances", label: "Instances" },
  { sub: "activity", label: "Activity" },
  { sub: "cloudflare", label: "Cloudflare Access" },
];

/** Git pane sub-routes. These are `SettingsSection` `sectionId` slugs, so
 *  the nav child and the card it scrolls to share one identifier. */
const GIT_NAV_CHILDREN = ["git", ...FORGE_KINDS] as const;

function messagingPlatformFromSub(
  sub: string | undefined,
): MessagingSettingsFocus | undefined {
  return MESSAGING_SETTINGS_PLATFORMS.find((platform) => platform === sub);
}

/**
 * The page a route renders. A nav child's `sub` either opens its own page (a
 * Models agent, a Messaging platform) or names a section of the pane already
 * showing (Federation, Git, Messaging → Routes).
 */
function settingsPageKey(route: {
  section: SettingsSection;
  sub?: string;
}): string {
  if (route.section === "models") {
    return `models:${route.sub ?? ""}`;
  }
  if (route.section === "messaging") {
    return `messaging:${messagingPlatformFromSub(route.sub) ?? ""}`;
  }
  if (route.section === "environments") {
    return environmentsPageKey(route.sub);
  }
  return route.section;
}

type SettingsNavChild = {
  key: string;
  label: string;
  /** Sub-route id; undefined = the child re-targets the parent section. */
  sub?: string;
  /** Also the child for the group's bare route, because its section is the
   *  top of the pane (Plugins → MCP Gateway). */
  bareRoute?: boolean;
  /** Status dot tone; omitted when the snapshot can't say. */
  dot?: "ok" | "off" | "warn" | "bad";
  /** Tiny trailing chip, e.g. "off" on a disabled provider. */
  chip?: string;
  /** Heading of the run of children this one belongs to (AI Providers →
   *  Harnesses / On this computer / Direct API). Consecutive children with
   *  the same heading render as one labelled group. */
  group?: string;
};

type SettingsNavChildGroup = {
  label?: string;
  children: SettingsNavChild[];
};

/** Splits a sublist into runs of children that share a `group` heading. */
function groupSettingsNavChildren(
  children: readonly SettingsNavChild[],
): SettingsNavChildGroup[] {
  const groups: SettingsNavChildGroup[] = [];
  for (const child of children) {
    const last = groups.at(-1);
    if (last && last.label === child.group) {
      last.children.push(child);
    } else {
      groups.push({ label: child.group, children: [child] });
    }
  }
  return groups;
}

type ForgeNavStatuses = Partial<Record<ForgeKind, GhStatus>>;

/**
 * One Git nav child: label, the section slug it scrolls to, and the state
 * an operator wants to read without opening the pane.
 *
 * The dot is `aria-hidden`, so every state that is not "fine" also carries
 * a word in `chip` — colour alone would leave the nav mute to a screen
 * reader, and "off" versus "not signed in" is exactly the distinction this
 * row exists to make.
 */
function describeGitNavChild(
  child: (typeof GIT_NAV_CHILDREN)[number],
  snapshot: DesktopSettingsSnapshot | undefined,
  statuses: ForgeNavStatuses,
): SettingsNavChild {
  if (child === "git") {
    const discovery = snapshot?.applications.git.discovery;
    const base = { key: "git", label: "Git", sub: "git" };
    if (!discovery) return base;
    // Same state the Git card's own pill reports; see describeGitCommandState.
    const state = describeGitCommandState(discovery);
    if (state === "available") return { ...base, dot: "ok" };
    return state === "xcode-license"
      ? { ...base, dot: "bad", chip: "license" }
      : { ...base, dot: "bad", chip: "unavailable" };
  }

  const product = FORGE_PRODUCTS[child];
  const base = {
    key: child,
    label: product.label,
    sub: child,
  };
  const application = snapshot?.applications[product.cli];
  if (!snapshot || !application) return base;
  if (!application.enabled.value) return { ...base, dot: "off", chip: "off" };

  const status = statuses[child];
  // No probe has landed yet. An absent dot reads as "we do not know",
  // which is honest; a green one would be a guess.
  if (!status) return base;
  if (!status.installed) return { ...base, dot: "bad", chip: "missing" };
  if (!status.loggedIn) return { ...base, dot: "bad", chip: "sign in" };
  if (!status.hasRepoScope) return { ...base, dot: "warn", chip: "limited" };
  return { ...base, dot: "ok" };
}

const SECTION_LABELS = new Map(
  SECTIONS.map((section) => [section.id, section.label] as const),
);


export function SettingsScreen(props: {
  skillProfileDirectories?: readonly SkillProfileDirectory[];
  skillProfileThreads?: readonly NavigationThreadSummary[];
  /** Live theme + density controller from the App root. Threaded down to
   *  Settings → General → Appearance. Optional so the fatal-settings
   *  early-return fallbacks (which render SettingsScreen alone) can omit
   *  it without compile errors — the Appearance UI is hidden there
   *  anyway because the snapshot is unavailable. */
  appearanceController?: AppearanceController;
  cachedBackends?: BackendSummary[];
  claudeSignIn?: ClaudeSignInControls;
  desktopApi?: DesktopApi;
  profiles?: PwrAgentProfilesState;
  settings: DesktopSettingsState;
  /** Initial section to render. Defaults to Applications. */
  initialSection?: SettingsSection;
  /** Optional sub-screen within the initial section (a provider's
   *  registry id under "models", a platform kind under "messaging").
   *  Ignored without `initialSection`. */
  initialSubsection?: string;
  /** Profiles → New Profile…: open the Profiles pane's create form. */
  profileCreateRequested?: boolean;
  /** Bumped by the Find chord while Settings is open: focus the search. */
  searchFocusRequest?: number;
  onProfileCreateRequestHandled?: () => void;
  onClose?: () => void;
  onOpenThread?: (target: {
    backend: AppServerBackendKind;
    threadId: string;
  }) => void;
  onShowNotice?: (notice: AppNoticeToastNotice) => void;
  onThreadArchived?: (response: ArchiveThreadResponse, title: string, onRestored: () => void) => void;
  /** Receives the screen's leave check while it is mounted, so a route that
   *  closes the overlay from outside (a menu command, a notification) asks
   *  about unsaved edits first, the same as Exit Settings does. */
  registerLeaveGuard?: (confirmLeave: ConfirmSettingsLeave | undefined) => void;
  /** Fired from the title-bar messaging controller.
   *  The App-level handler closes the Settings overlay and opens the
   *  Messaging Activity overlay (its own top-level mainView). */
  onOpenMessagingActivity?: (platform?: MessagingChannelKind) => void;
}) {
  const [route, setRoute] = useState<{
    section: SettingsSection;
    sub?: string;
  }>(() => ({
    section: props.initialSection ?? "general",
    sub: props.initialSection ? props.initialSubsection : undefined,
  }));
  const section = route.section;
  // Which nav groups are expanded. Groups open collapsed except the
  // one holding the initial route — an active section hidden behind a
  // closed caret would read as a dead nav.
  const [openGroups, setOpenGroups] = useState<
    Partial<Record<SettingsSection, boolean>>
  >(() => {
    const initial = props.initialSection ?? "general";
    return SETTINGS_NAV_GROUPS.has(initial) ? { [initial]: true } : {};
  });
  const expandGroup = useCallback((target: SettingsSection) => {
    if (!SETTINGS_NAV_GROUPS.has(target)) {
      return;
    }
    setOpenGroups((current) =>
      current[target] === true ? current : { ...current, [target]: true },
    );
  }, []);
  const toggleGroup = useCallback((target: SettingsSection) => {
    setOpenGroups((current) => ({
      ...current,
      [target]: current[target] !== true,
    }));
  }, []);
  // Navigating always expands the destination group; only the caret
  // collapses one. Clicking a parent label therefore both routes to
  // the hub screen and reveals its children.
  const showRoute = useCallback(
    (target: SettingsSection, sub?: string) => {
      setRoute((current) =>
        current.section === target && current.sub === sub
          ? current
          : { section: target, sub },
      );
      expandGroup(target);
    },
    [expandGroup],
  );
  // A route to another page unmounts the pane showing now, and with it any
  // edits the operator has not saved, so it asks first. A jump to a section
  // of the same page keeps the pane and goes straight through.
  const unsaved = useUnsavedSettingsGuard();
  const confirmLeave = unsaved.confirmLeave;
  const routeRef = useRef(route);
  useLayoutEffect(() => {
    routeRef.current = route;
  }, [route]);
  const openRoute = useCallback(
    (target: SettingsSection, sub?: string, onOpened?: () => void) => {
      if (
        settingsPageKey({ section: target, sub })
        === settingsPageKey(routeRef.current)
      ) {
        showRoute(target, sub);
        onOpened?.();
        return;
      }
      confirmLeave(() => {
        showRoute(target, sub);
        onOpened?.();
      });
    },
    [confirmLeave, showRoute],
  );
  const registerLeaveGuard = props.registerLeaveGuard;
  useEffect(() => {
    if (!registerLeaveGuard) return;
    registerLeaveGuard(confirmLeave);
    return () => registerLeaveGuard(undefined);
  }, [confirmLeave, registerLeaveGuard]);
  // When the parent re-mounts with a different initialSection (e.g.
  // a future deep-link), follow it.
  useEffect(() => {
    if (props.initialSection) {
      openRoute(props.initialSection, props.initialSubsection);
    }
  }, [openRoute, props.initialSection, props.initialSubsection]);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const scrolledRouteRef = useRef(route);
  // Reset the pane scroll when the route opens a different page. Runs in a
  // layout effect so the stack's own visited-section focus restore (a plain
  // effect) can still win afterwards by scrolling its header into view.
  // A nav child that jumps to a section of the page already showing keeps the
  // scroll: resetting first made every jump fly to the top and back down.
  useLayoutEffect(() => {
    const previous = scrolledRouteRef.current;
    scrolledRouteRef.current = route;
    if (
      previous !== route
      && route.sub !== undefined
      && settingsPageKey(previous) === settingsPageKey(route)
    ) {
      return;
    }
    if (contentRef.current) {
      contentRef.current.scrollTop = 0;
    }
  }, [route]);
  const scrollClampFrameRef = useRef<number | undefined>(undefined);
  useEffect(() => {
    const clampDocumentScroll = () => {
      if (window.scrollX === 0 && window.scrollY === 0) {
        return;
      }
      const scrollX = window.scrollX;
      const scrollY = window.scrollY;
      window.scrollTo(0, 0);
      void props.desktopApi?.logRendererDiagnostic?.({
        level: "warn",
        message: "Settings document scroll clamped.",
        details: {
          section,
          scrollX,
          scrollY,
        },
      })?.catch(() => undefined);
    };
    const scheduleClamp = () => {
      if (scrollClampFrameRef.current !== undefined) {
        return;
      }
      scrollClampFrameRef.current = window.requestAnimationFrame(() => {
        scrollClampFrameRef.current = undefined;
        clampDocumentScroll();
      });
    };
    clampDocumentScroll();
    window.addEventListener("scroll", scheduleClamp, { passive: true });
    return () => {
      window.removeEventListener("scroll", scheduleClamp);
      if (scrollClampFrameRef.current !== undefined) {
        window.cancelAnimationFrame(scrollClampFrameRef.current);
        scrollClampFrameRef.current = undefined;
      }
    };
  }, [props.desktopApi, section]);
  const snapshot = props.settings.snapshot;
  const activeSectionLabel =
    SECTIONS.find((entry) => entry.id === section)?.label ?? "Settings";
  // Cached catalog read only — the nav never triggers agent probes.
  // The AI Providers screens own refreshing; this re-reads on their
  // BACKEND_SUMMARIES_REFRESH_EVENT announcements.
  const acpCatalog = useAcpAgentCatalog(props.desktopApi);
  // One guided flow at a time, opened from a pane's entry point.
  const [guidedSetup, setGuidedSetup] = useState<GuidedSetupRequest>();
  // Forge connection state for the nav dots. Seeded from main's cached
  // probe so the dots are right before the Git pane is ever opened, then
  // kept fresh by the sections themselves (`onStatusChange`), which is
  // what makes a Re-check move the nav dot without a second probe.
  const [forgeStatuses, setForgeStatuses] = useState<ForgeNavStatuses>({});
  const reportForgeStatus = useCallback(
    (provider: ForgeKind, status: GhStatus | undefined) => {
      setForgeStatuses((current) => ({ ...current, [provider]: status }));
    },
    [],
  );
  const desktopApi = props.desktopApi;
  // Whether a local decision server answers, for its nav dot.
  const localDecisionListing = useLocalDecisionServerListing(desktopApi, snapshot);
  // Reads main's cached download state; starts nothing.
  const managedCodexProgress = useManagedRuntimeProgress(desktopApi, "codex");
  const enabledForges = FORGE_KINDS.filter((kind) =>
    snapshot?.applications[FORGE_PRODUCTS[kind].cli]?.enabled.value === true,
  ).join(",");
  const seededForgesRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    // Keyed on API availability too: desktopApi is optional and can arrive
    // after the first render, and without it in the key the seed would be
    // marked done having probed nothing.
    const seedKey = `${Boolean(desktopApi)}:${enabledForges}`;
    if (seededForgesRef.current === seedKey) return;
    seededForgesRef.current = seedKey;
    let cancelled = false;
    const seed = async (
      provider: ForgeKind,
      read: (() => Promise<GhStatus>) | undefined,
    ): Promise<void> => {
      if (!read) return;
      try {
        const status = await read();
        if (!cancelled) reportForgeStatus(provider, status);
      } catch {
        // The pane's own section surfaces probe failures with a message.
        // A nav dot has nowhere to put one, so it stays absent.
      }
    };
    for (const kind of FORGE_KINDS) {
      if (!enabledForges.split(",").includes(kind)) continue;
      const read = desktopApi?.[FORGE_SETTINGS[kind].statusMethod];
      if (read) void seed(kind, () => read({ recheck: false }));
    }
    return () => {
      cancelled = true;
    };
  }, [desktopApi, enabledForges, reportForgeStatus]);
  const navChildren = (target: SettingsSection): SettingsNavChild[] => {
    if (target === "plugins") {
      // One child per section of the pane, because the two hold very
      // different things: connections PwrAgent manages and every thread can
      // be offered, and servers Codex manages for Codex threads alone. Each
      // names its section so a click scrolls there, and the gateway child also
      // answers for a bare Plugins route, which opens at the top of the pane.
      // The Codex child appears only when there is a Codex to report servers
      // from; without one the section can say nothing but that it is empty.
      const codexConfigured = Boolean(
        snapshot?.models.codex.discovery.selectedCommand,
      );
      return [
        {
          key: "mcp-gateway",
          label: "MCP Gateway",
          sub: PLUGINS_MCP_GATEWAY_SECTION_ID,
          bareRoute: true,
        },
        ...(codexConfigured
          ? [{
              key: "codex-mcps",
              label: "Codex MCPs",
              sub: PLUGINS_CODEX_MCP_SECTION_ID,
            }]
          : []),
      ];
    }
    if (target === "models") {
      const codex = snapshot
        ? codexSetupStatus({
            codex: snapshot.models.codex,
            backend: props.cachedBackends?.find((backend) => backend.kind === "codex"),
            managedProgress: managedCodexProgress,
          })
        : undefined;
      const claude = claudeProviderStatus(
        props.cachedBackends?.find((backend) => backend.kind === "claude")?.claude,
      );
      const harnesses = providerKindLabel("harness");
      // The providers that run no threads get rows too, under their own
      // kind headings, so the nav says they exist. Before, they were
      // reachable only from the end of the AI Providers page.
      const services = snapshot
        ? modelServiceEntries(snapshot, localDecisionListing).map((entry): SettingsNavChild => ({
            key: entry.focus,
            label: entry.name,
            sub: entry.focus,
            group: providerKindLabel(entry.kind),
            ...(entry.nav.dot ? { dot: entry.nav.dot } : {}),
            ...(entry.nav.chip ? { chip: entry.nav.chip } : {}),
          }))
        : [];
      const apiKeysNav = snapshot ? apiKeysNavSummary(snapshot) : undefined;
      return [
        {
          key: "codex",
          label: "Codex",
          sub: "codex",
          group: harnesses,
          dot: codex?.dot,
          ...(codex?.navChip ? { chip: codex.navChip } : {}),
        },
        {
          key: "claude",
          label: "Claude",
          sub: "claude",
          group: harnesses,
          dot: claude.dot,
          ...(claude.navChip ? { chip: claude.navChip } : {}),
        },
        ...displayOrderedAcpEntries(acpCatalog.entries).map((entry) => {
          const enabled = acpAgentEnabledInSnapshot(snapshot, entry.registryId);
          const status = acpSetupStatus(entry, { enabled });
          return {
            key: entry.registryId,
            label: entry.name,
            sub: entry.registryId,
            group: harnesses,
            dot: status.dot,
            ...(status.navChip ? { chip: status.navChip } : {}),
          };
        }),
        ...services,
        {
          key: API_KEYS_FOCUS,
          label: "API Keys",
          sub: API_KEYS_FOCUS,
          group: providerKindLabel("credentials"),
          ...(apiKeysNav ? { dot: apiKeysNav.dot, ...(apiKeysNav.chip ? { chip: apiKeysNav.chip } : {}) } : {}),
        },
      ];
    }
    if (target === "git") {
      return GIT_NAV_CHILDREN.map((child) =>
        describeGitNavChild(child, snapshot, forgeStatuses),
      );
    }
    if (target === "federation") {
      return FEDERATION_NAV_SECTIONS.map((child) => ({
        key: child.sub,
        label: child.label,
        sub: child.sub,
      }));
    }
    if (target === "messaging") {
      return [
        // Routes is cross-platform and sits above the platform index on the
        // hub, so it leads the list in the same order the pane reads. Its
        // `sub` names no platform, which is what keeps the hub rendered
        // while `focusSectionId` scrolls to the section.
        { key: "routes", label: "Routes", sub: "routes" },
        ...MESSAGING_SETTINGS_PLATFORMS.map((platform): SettingsNavChild => ({
          key: platform,
          label: formatMessagingPlatformName(platform),
          sub: platform,
          dot: snapshot
            ? snapshot.messaging[platform].enabled.value
              ? "ok"
              : "off"
            : undefined,
        })),
      ];
    }
    return [];
  };
  // Crumb label from the same catalog the nav renders. An unknown sub
  // gets no crumb rather than leaking the raw route id into the
  // breadcrumb.
  // A Plugins route to one connection's row belongs to the gateway child.
  const navSub = section === "plugins" && pluginsRouteConnectionId(route.sub)
    ? PLUGINS_MCP_GATEWAY_SECTION_ID
    : route.sub;
  // Environments routes name a project and file rather than a nav child.
  const activeSubLabel = !route.sub
    ? undefined
    : section === "environments"
      ? environmentsRouteLabel(route.sub)
      : navChildren(section).find((child) => child.sub === navSub)?.label;
  // Platform-chip clicks in the title-bar strip route to the top-level
  // Messaging Activity overlay (NOT a settings section). The App-level
  // handler swaps mainView for us; no internal state change here.
  const onOpenMessagingActivity = props.onOpenMessagingActivity;
  const onOpenActivity = useCallback(
    (platform?: MessagingChannelKind) => {
      onOpenMessagingActivity?.(platform);
    },
    [onOpenMessagingActivity],
  );

  // ── Search ──────────────────────────────────────────────────────────
  const [searchQuery, setSearchQuery] = useState("");
  const searching = searchQuery.trim() !== "";
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  // Connections decide which per-connection switches exist. Read once each
  // time a search starts; the Plugins pane owns keeping them fresh.
  const [searchConnections, setSearchConnections] = useState<McpConnectionStatus[]>();
  useEffect(() => {
    const list = desktopApi?.listMcpConnections;
    if (!searching || !list) return;
    let cancelled = false;
    list().then(
      (response) => {
        if (!cancelled) setSearchConnections(response.connections);
      },
      // Unknown connections leave those results without a reason, not hidden.
      () => undefined,
    );
    return () => {
      cancelled = true;
    };
  }, [desktopApi, searching]);
  const searchRequirements = settingsSearchRequirements(snapshot, searchConnections);
  const searchItems = searching
    ? buildSettingsSearchItems({
        index: SETTINGS_SEARCH_INDEX,
        sections: SETTINGS_NAV_CATEGORIES.flatMap((category) =>
          category.sections.map((id) => ({
            id,
            label: SECTION_LABELS.get(id) ?? id,
            category: category.label,
            keywords: SETTINGS_SECTION_SEARCH_KEYWORDS[id],
          }))),
        pages: (target) => navChildren(target).map((child) => ({ sub: child.sub, label: child.label })),
        agentPages: displayOrderedAcpEntries(acpCatalog.entries).map((entry) => ({
          sub: entry.registryId,
          label: entry.name,
        })),
        requirements: searchRequirements,
        sectionRequirements: isMessagingAcknowledged(snapshot)
          ? {}
          : {
              messaging: {
                available: false,
                reason: "Review the messaging safety notice first",
                fix: { section: "messaging" },
              },
            },
      })
    : [];
  const { results: searchResults, total: searchTotal } = searchSettings(searchItems, searchQuery);
  const searchList = useSettingsSearchListState(searchResults);
  const [openedSearchId, setOpenedSearchId] = useState<string>();
  const changeSearchQuery = (query: string) => {
    setSearchQuery(query);
    setOpenedSearchId(undefined);
    searchList.reset();
  };

  // A result reveals its field once the page holding it renders. The first
  // field (or card) that matches claims the request; if none does in time,
  // the card the field belongs in is revealed instead.
  const [revealRequest, setRevealRequest] = useState<SettingsRevealRequest>();
  const revealIdRef = useRef(0);
  const claimedRevealsRef = useRef(new Set<SettingsRevealClaim>());
  const claimReveal = useCallback((key: SettingsRevealClaim) => {
    if (claimedRevealsRef.current.has(key)) return false;
    claimedRevealsRef.current.add(key);
    return true;
  }, []);
  useEffect(() => {
    if (!revealRequest) return;
    const request = revealRequest;
    const fallback = request.kind === "field" && request.sectionSlug !== undefined && !request.sectionFallback
      ? window.setTimeout(() => {
          if (claimedRevealsRef.current.has(`${request.id}:field`)) return;
          setRevealRequest((current) => (
            current?.id === request.id ? { ...current, sectionFallback: true } : current
          ));
        }, SEARCH_REVEAL_FALLBACK_MS)
      : undefined;
    return () => {
      if (fallback !== undefined) window.clearTimeout(fallback);
    };
  }, [revealRequest]);
  // Keyed on the id, so turning on the card fallback does not restart it.
  const revealRequestId = revealRequest?.id;
  useEffect(() => {
    if (revealRequestId === undefined) return;
    const expiry = window.setTimeout(() => {
      setRevealRequest((current) => (current?.id === revealRequestId ? undefined : current));
    }, SEARCH_REVEAL_EXPIRY_MS);
    return () => window.clearTimeout(expiry);
  }, [revealRequestId]);

  const openSearchResult = useCallback((item: SettingsSearchItem) => {
    setOpenedSearchId(item.id);
    const { section: target, sub, reveal } = item.target;
    openRoute(target, sub, reveal
      ? () => {
          revealIdRef.current += 1;
          setRevealRequest({ ...reveal, id: revealIdRef.current });
        }
      : undefined);
  }, [openRoute]);

  const onSearchKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    // Keys that compose text in an input method are the IME's: Enter there
    // commits a character, not a result.
    if (event.nativeEvent.isComposing || event.key === "Process") return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      if (!searching) return;
      event.preventDefault();
      searchList.move(event.key === "ArrowDown" ? 1 : -1);
    } else if (event.key === "Enter") {
      const item = searchResults[searchList.activeIndex];
      if (!item) return;
      event.preventDefault();
      openSearchResult(item);
    } else if (event.key === "Escape" && searchQuery !== "") {
      // Claimed, so nothing behind Settings also acts on this Escape.
      event.preventDefault();
      event.stopPropagation();
      changeSearchQuery("");
    }
  };

  // ⌘F (the app's Find chord, routed here by App) and `/` focus the search.
  const focusSearch = useCallback(() => {
    const input = searchInputRef.current;
    // A dialog over Settings owns the keyboard, whichever key asked.
    if (!input || document.querySelector("[aria-modal='true']")) return;
    input.focus();
    input.select();
  }, []);
  const searchFocusRequest = props.searchFocusRequest;
  const lastSearchFocusRequestRef = useRef(searchFocusRequest);
  useEffect(() => {
    if (searchFocusRequest === lastSearchFocusRequestRef.current) return;
    lastSearchFocusRequestRef.current = searchFocusRequest;
    focusSearch();
  }, [focusSearch, searchFocusRequest]);
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.key !== "/"
        || event.defaultPrevented
        || event.metaKey
        || event.ctrlKey
        || event.altKey
        || isEditableTarget(event)
        || document.querySelector("[aria-modal='true']")
      ) {
        return;
      }
      event.preventDefault();
      focusSearch();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [focusSearch]);

  return (
    <section className="settings-screen" aria-label="Settings">
      {/* Left nav — extends full overlay height, mirrors the main
          screen's `.sidebar` pattern. Brand sits in `__masthead`
          at the very top with the 80px stoplight gutter (macOS
          hiddenInset draws stoplights over it). Below: Exit
          Settings, then the section list, headed by category. */}
      <nav className="settings-nav" aria-label="Settings sections">
        <header className="settings-nav__masthead">
          <BrandLockup variant="settings-nav" />
        </header>

        {/* Exit Settings — first interactive row of the nav. Plain
            text-style link (no border) per the design. */}
        {props.onClose ? (
          <button
            className="settings-nav__exit"
            type="button"
            onClick={() => confirmLeave(() => props.onClose?.())}
          >
            <span aria-hidden="true">←</span> Exit Settings
          </button>
        ) : null}

        <SettingsSearchField
          ref={searchInputRef}
          activeOptionId={searching ? searchList.activeOptionId : undefined}
          // Expanded only while there is a list to point at: with no match
          // the lane shows a sentence, not an empty listbox.
          expanded={searching && searchResults.length > 0}
          listboxId={searchList.listboxId}
          query={searchQuery}
          onKeyDown={onSearchKeyDown}
          onQueryChange={changeSearchQuery}
        />

        {searching ? (
          <SettingsSearchResults
            activeIndex={searchList.activeIndex}
            listboxId={searchList.listboxId}
            openedId={openedSearchId}
            query={searchQuery}
            results={searchResults}
            total={searchTotal}
            onActiveIndexChange={searchList.setActiveIndex}
            onOpen={openSearchResult}
          />
        ) : null}

        {/* Section list is its own scroll container so the masthead and
            Exit stay pinned. The nav itself is `overflow: hidden`; with
            the rows as direct children the list clipped instead of
            scrolling, and at the 640px minimum window height its tail
            was unreachable by pointer. See `.settings-nav__sections`. */}
        <div className="settings-nav__sections" hidden={searching}>
          {SETTINGS_NAV_CATEGORIES.map((category) => (
            <div
              key={category.id}
              aria-labelledby={`settings-nav-category-${category.id}`}
              className="settings-nav__category"
              role="group"
            >
              <p
                className="settings-nav__group-label"
                id={`settings-nav-category-${category.id}`}
              >
                {category.label}
              </p>
              {category.sections.map((id) => {
                const item = { id, label: SECTION_LABELS.get(id) ?? id };
                const isGroup = SETTINGS_NAV_GROUPS.has(item.id);
                const open = openGroups[item.id] === true;
                const sublistId = `settings-nav-sublist-${item.id}`;
                // Plugins keeps its long-standing contract: a child carries the
                // active state, not the parent row -- the gateway child for the
                // bare route, the Codex child for its section. The parent takes
                // the marker back only when no child matches, which is a Codex
                // route after Codex stopped being configured.
                const groupHoldsRoute = section === item.id;
                const children = isGroup ? navChildren(item.id) : [];
                const childHoldsRoute = (child: SettingsNavChild): boolean =>
                  groupHoldsRoute
                  && (navSub === child.sub
                    || (navSub === undefined && child.bareRoute === true));
                // A section without children (Environments) owns every sub-route.
                const parentActive =
                  groupHoldsRoute
                  && (item.id === "plugins"
                    ? !children.some(childHoldsRoute)
                    : !isGroup || route.sub === undefined);
                // A collapsed group hides its aria-current child inside an
                // aria-hidden, inert sublist, so the parent row takes over
                // the marker — the nav must always show where the operator
                // is (this also covers collapsed Plugins).
                const parentMarksRoute =
                  parentActive || (isGroup && !open && groupHoldsRoute);
                // One lane item per section: the row and its sublist share a
                // wrapper, so a collapsed (zero-height) sublist is not a lane
                // item of its own and adds no row gap under its parent.
                return (
                  <div key={item.id} className="settings-nav__item">
                    <div
                      className={`settings-nav__row${parentMarksRoute ? " is-active" : ""}`}
                    >
                      {isGroup ? (
                        <button
                          aria-controls={sublistId}
                          aria-expanded={open}
                          aria-label={`${open ? "Collapse" : "Expand"} ${item.label}`}
                          className="settings-nav__caret"
                          type="button"
                          onClick={() => toggleGroup(item.id)}
                        >
                          <span
                            aria-hidden="true"
                            className={`settings-nav__caret-mark${open ? " is-open" : ""}`}
                          />
                        </button>
                      ) : (
                        <span
                          aria-hidden="true"
                          className="settings-nav__caret-spacer"
                        />
                      )}
                      <button
                        aria-current={parentMarksRoute ? "page" : undefined}
                        className={`settings-nav__button${parentMarksRoute ? " is-active" : ""}`}
                        type="button"
                        onClick={() => openRoute(item.id)}
                      >
                        {item.label}
                      </button>
                    </div>
                    {isGroup ? (
                      <div
                        aria-hidden={!open}
                        className={`settings-nav__sublist${open ? " is-open" : ""}`}
                        id={sublistId}
                        inert={open ? undefined : true}
                      >
                        <div className="settings-nav__sublist-clip">
                          {groupSettingsNavChildren(children).map((group, groupIndex) => {
                            const rows = group.children.map((child) => {
                              const childActive = childHoldsRoute(child);
                              return (
                                <button
                                  key={child.key}
                                  aria-current={childActive ? "page" : undefined}
                                  className={`settings-nav__subbutton${
                                    childActive ? " is-active" : ""
                                  }`}
                                  type="button"
                                  onClick={() => openRoute(item.id, child.sub)}
                                >
                                  {child.dot ? (
                                    <span
                                      aria-hidden="true"
                                      className={`settings-nav__subdot settings-nav__subdot--${child.dot}`}
                                    />
                                  ) : null}
                                  <span className="settings-nav__sublabel">
                                    {child.label}
                                  </span>
                                  {child.chip ? (
                                    <span className="settings-nav__subchip">
                                      {child.chip}
                                    </span>
                                  ) : null}
                                </button>
                              );
                            });
                            const headingId = `${sublistId}-group-${groupIndex}`;
                            if (group.label === undefined) {
                              return <Fragment key={headingId}>{rows}</Fragment>;
                            }
                            // Plain text, like the category headings: not a
                            // Tab stop, and it names its rows as a group.
                            return (
                              <div
                                key={headingId}
                                aria-labelledby={headingId}
                                className="settings-nav__subgroup"
                                role="group"
                              >
                                <p
                                  className="settings-nav__subgroup-label"
                                  id={headingId}
                                >
                                  {group.label}
                                </p>
                                {rows}
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>
          ))}
        </div>
      </nav>

      {/* Right pane — its own header (breadcrumb + MessagingStatusBar)
          above the content. The header sits ONLY above the content
          area, not full-width across the window — same vertical-split
          pattern the main screen uses (Sidebar | ThreadView with
          ThreadHeader). */}
      <div className="settings-main">
        <header className="settings-titlebar">
          <div className="settings-titlebar__breadcrumb">
            <span className="settings-titlebar__eyebrow">Settings</span>
            <span aria-hidden="true" className="settings-titlebar__separator">
              ›
            </span>
            {route.sub && activeSubLabel ? (
              <>
                <button
                  className="settings-titlebar__crumb"
                  type="button"
                  onClick={() => openRoute(section)}
                >
                  {activeSectionLabel}
                </button>
                <span
                  aria-hidden="true"
                  className="settings-titlebar__separator"
                >
                  ›
                </span>
                <span
                  className="settings-titlebar__current"
                  title={activeSubLabel}
                >
                  {activeSubLabel}
                </span>
              </>
            ) : (
              <span
                className="settings-titlebar__current"
                title={activeSectionLabel}
              >
                {activeSectionLabel}
              </span>
            )}
          </div>
          <div className="settings-titlebar__spacer" />
          <MessagingStatusBar
            desktopApi={props.desktopApi}
            onOpenActivity={onOpenActivity}
            onOpenSettings={() => openRoute("messaging")}
          />
        </header>

        <div className="settings-content" ref={contentRef}>
          {props.settings.loading && !snapshot ? (
            <p className="settings-empty">Loading settings...</p>
          ) : props.settings.error && !snapshot ? (
            <div className="settings-panel">
              <p className="settings-row__error">{props.settings.error}</p>
              <button
                className="button button--secondary"
                type="button"
                onClick={() => {
                  void props.settings.refresh();
                }}
              >
                Retry
              </button>
            </div>
          ) : snapshot?.configError ? (
            <div className="settings-panel settings-panel--error" role="alert">
              <div className="settings-panel__header">
                <div>
                  <p className="eyebrow">Config Error</p>
                  <h2>Settings config did not load</h2>
                </div>
              </div>
              <div className="settings-error-block">
                <p>{snapshot.configError}</p>
                <code>{snapshot.configPath}</code>
                <button
                  className="button button--secondary"
                  type="button"
                  onClick={() => {
                    void props.settings.refresh();
                  }}
                >
                  Retry
                </button>
              </div>
            </div>
          ) : snapshot ? (
            unsaved.provide(
              <GuidedSetupLaunchProvider launch={setGuidedSetup}>
                <SettingsRevealProvider claim={claimReveal} request={revealRequest}>
                  <SettingsSectionBody
                    acpAgents={acpCatalog.entries}
                    skillProfileDirectories={props.skillProfileDirectories}
                    skillProfileThreads={props.skillProfileThreads}
                    appearanceController={props.appearanceController}
                    cachedBackends={props.cachedBackends}
                    claudeSignIn={props.claudeSignIn}
                    desktopApi={props.desktopApi}
                    onForgeStatusChange={reportForgeStatus}
                    onOpenRoute={openRoute}
                    onOpenThread={props.onOpenThread}
                    onShowNotice={props.onShowNotice}
                    onThreadArchived={props.onThreadArchived}
                    onProfileCreateRequestHandled={props.onProfileCreateRequestHandled}
                    profileCreateRequested={props.profileCreateRequested}
                    profiles={props.profiles}
                    section={section}
                    settings={props.settings}
                    snapshot={snapshot}
                    sub={route.sub}
                  />
                </SettingsRevealProvider>
              </GuidedSetupLaunchProvider>,
            )
          ) : (
            <p className="settings-empty">Settings are unavailable.</p>
          )}
          {props.settings.error && snapshot ? (
            <p className="settings-row__error">{props.settings.error}</p>
          ) : null}
        </div>
      </div>
      {unsaved.dialog}
      {guidedSetup ? (
        <GuidedSetupDialog
          request={guidedSetup}
          settings={props.settings}
          desktopApi={props.desktopApi}
          profiles={props.profiles}
          claudeSignIn={props.claudeSignIn}
          acpAgents={acpCatalog.entries}
          cachedBackends={props.cachedBackends}
          onClose={() => setGuidedSetup(undefined)}
          onFocusFederationSection={(sub) => openRoute("federation", sub)}
        />
      ) : null}
    </section>
  );
}

/**
 * Whether each `searchRequires` holds, and where to fix it when it does
 * not. A connection requirement stays unknown until the connections load:
 * a result then shows no reason rather than a wrong one.
 */
function settingsSearchRequirements(
  snapshot: DesktopSettingsSnapshot | undefined,
  connections: readonly McpConnectionStatus[] | undefined,
): Partial<Record<SettingsSearchRequirement, SettingsSearchRequirementState>> {
  const requirements: Partial<Record<SettingsSearchRequirement, SettingsSearchRequirementState>> = {};
  if (snapshot) {
    requirements.codex = {
      available: Boolean(snapshot.models.codex.discovery.selectedCommand),
      reason: "Set up Codex first",
      fix: { section: "models", sub: "codex" },
    };
  }
  if (connections) {
    // A Linear row offers its paste switch signed in or not.
    const linear = connections.find((connection) => connection.linearPasteImages !== undefined);
    requirements["linear-connection"] = {
      available: linear !== undefined,
      reason: "Connect Linear first",
      fix: { section: "plugins" },
    };
    // Sandboxer's and Boat's switches wait for the row to hold credentials.
    for (const [requirement, kind, name] of [
      ["sandboxer-connection", "sandboxer", "Sandboxer"],
      ["boat-connection", "boat", "Boat"],
    ] as const) {
      const connection = connections.find((candidate) => candidate.kind === kind && candidate.configured)
        ?? connections.find((candidate) => candidate.kind === kind);
      requirements[requirement] = {
        available: connection?.configured === true,
        reason: connection ? `Sign in to ${name} first` : `Connect ${name} first`,
        fix: connection
          ? { section: "plugins", sub: pluginsConnectionRoute(connection.id) }
          : { section: "plugins" },
      };
    }
  }
  return requirements;
}

function SettingsSectionBody(props: {
  skillProfileDirectories?: readonly SkillProfileDirectory[];
  skillProfileThreads?: readonly NavigationThreadSummary[];
  /** The ACP agent catalog the nav already read. */
  acpAgents?: AcpAgentSettingsEntry[];
  appearanceController?: AppearanceController;
  cachedBackends?: BackendSummary[];
  claudeSignIn?: ClaudeSignInControls;
  desktopApi?: DesktopApi;
  /** Lifted so the settings nav's Git children can show the same
   *  connection state the pane shows, without probing a second time. */
  onForgeStatusChange: (
    provider: ForgeKind,
    status: GhStatus | undefined,
  ) => void;
  onOpenRoute: (section: SettingsSection, sub?: string) => void;
  onOpenThread?: (target: {
    backend: AppServerBackendKind;
    threadId: string;
  }) => void;
  onShowNotice?: (notice: AppNoticeToastNotice) => void;
  onThreadArchived?: (response: ArchiveThreadResponse, title: string, onRestored: () => void) => void;
  onProfileCreateRequestHandled?: () => void;
  profileCreateRequested?: boolean;
  profiles?: PwrAgentProfilesState;
  section: SettingsSection;
  settings: DesktopSettingsState;
  snapshot: DesktopSettingsSnapshot;
  sub?: string;
}) {
  if (props.section === "about") {
    return <AboutSettings desktopApi={props.desktopApi} />;
  }

  if (props.section === "keyboard") {
    return <KeyboardSettings desktopApi={props.desktopApi} />;
  }

  if (props.section === "saved-prompts") {
    return <SavedPromptsSettings desktopApi={props.desktopApi} />;
  }

  if (props.section === "updates") {
    return (
      <UpdatesSettings
        desktopApi={props.desktopApi}
        saving={props.settings.saving}
        snapshot={props.snapshot}
        onUpdateSelectionChange={async (updates: {
          channel: DesktopUpdateChannel;
          train: DesktopUpdateTrain;
        }) => {
          await props.settings.writeConfig({ updates });
        }}
      />
    );
  }

  if (props.section === "general") {
    return (
      <GeneralSettings
        appearanceController={props.appearanceController}
        desktopApi={props.desktopApi}
        saving={props.settings.saving}
        snapshot={props.snapshot}
        onConfirmQuitWithInProgressThreadsChange={async (
          confirmQuitWithInProgressThreads: boolean,
        ) => {
          await props.settings.writeConfig({
            general: { confirmQuitWithInProgressThreads },
          });
        }}
        onAttentionPromoteOnTurnEndChange={async (
          attentionPromoteOnTurnEnd: boolean,
        ) => {
          await props.settings.writeConfig({
            general: { attentionPromoteOnTurnEnd },
          });
        }}
        onAutoFixReviewsChange={async (autoFixReviews: boolean) => {
          await props.settings.writeConfig({
            general: { autoFixReviews },
          });
        }}
        onPinnedThreadsOnTopChange={async (pinnedThreadsOnTop: boolean) => {
          await props.settings.writeConfig({
            general: { pinnedThreadsOnTop },
          });
        }}
        onInteractiveSvgChange={async (patch) => {
          await props.settings.writeConfig({ general: patch });
        }}
        onMarkdownMathRenderingChange={async (enabled: boolean) => {
          await props.settings.writeConfig({
            general: { markdown: { mathRendering: enabled } },
          });
        }}
        onIncrementalMarkdownRenderingChange={async (enabled: boolean) => {
          await props.settings.writeConfig({
            general: { markdown: { incrementalRendering: enabled } },
          });
        }}
        onHtmlPreviewRunScriptsChange={async (htmlPreviewRunScripts) => {
          await props.settings.writeConfig({
            general: { htmlPreviewRunScripts },
          });
        }}
        onPdfAnalysisEnabledChange={async (pdfAnalysisEnabled) => {
          await props.settings.writeConfig({
            general: { pdfAnalysisEnabled },
          });
        }}
        onTurnRecoveryChange={async (turnRecovery) => {
          await props.settings.writeConfig({
            general: { turnRecovery },
          });
        }}
        onPastedImageMaxPatchesChange={async (pastedImageMaxPatches) => {
          await props.settings.writeConfig({
            imageUploads: {
              pastedImageMaxPatches,
            },
          });
        }}
        onNotificationsEnabledChange={async (notificationsEnabled) => {
          await props.settings.writeConfig({
            general: { notificationsEnabled },
          });
        }}
        onAgentNotificationsChange={async (agentNotifications) => {
          await props.settings.writeConfig({
            general: { agentNotifications },
          });
        }}
        onThemedDockIconChange={async (themedDockIcon) => {
          await props.settings.writeConfig({
            general: { appearance: { themedDockIcon } },
          });
        }}
        onTerminalMinimumContrastChange={async (terminalMinimumContrast) => {
          await props.settings.writeConfig({
            general: { appearance: { terminalMinimumContrast } },
          });
        }}
        onContextMoonChange={async (contextMoon) => {
          await props.settings.writeConfig({
            general: { appearance: { contextMoon } },
          });
        }}
        onClearMessagingAcknowledgment={async () => {
          await props.settings.writeConfig({
            general: { messagingAcknowledgment: null },
          });
        }}
      />
    );
  }

  if (props.section === "troubleshooting") {
    return (
      <TroubleshootingSettings
        desktopApi={props.desktopApi}
        onShowNotice={props.onShowNotice}
        saving={props.settings.saving}
        snapshot={props.snapshot}
        onDeveloperModeChange={async (developerMode: boolean) => {
          await props.settings.writeConfig({
            general: { developerMode },
          });
        }}
        onHotCpuProfilingEnabledChange={async (
          hotCpuProfilingEnabled: boolean,
        ) => {
          await props.settings.writeConfig({
            general: {
              hotCpuProfilingEnabled,
              // Smart heap snapshots also arm the monitor. An explicit Stop
              // cancels that pending capture in the same settings update.
              ...(!hotCpuProfilingEnabled && props.snapshot.general.hotCpuProfilingCaptureHeapSnapshot.value
                ? { hotCpuProfilingCaptureHeapSnapshot: false }
                : {}),
            },
          });
        }}
        onHotCpuProfilingStartDelayMsChange={async (
          hotCpuProfilingStartDelayMs: DesktopHotCpuProfileStartDelayMs,
        ) => {
          await props.settings.writeConfig({
            general: { hotCpuProfilingStartDelayMs },
          });
        }}
        onHotCpuProfilingCaptureRulesChange={(hotCpuProfilingCaptureRules) =>
          props.settings.writeConfig({ general: { hotCpuProfilingCaptureRules } })
        }
        onHotCpuProfilingCaptureChromiumTraceChange={async (hotCpuProfilingCaptureChromiumTrace) => {
          await props.settings.writeConfig({
            general: { hotCpuProfilingCaptureChromiumTrace },
          });
        }}
        onHotCpuProfilingCaptureHeapSnapshotChange={async (
          hotCpuProfilingCaptureHeapSnapshot: boolean,
        ) => {
          await props.settings.writeConfig({
            general: {
              hotCpuProfilingCaptureHeapSnapshot,
            },
          });
        }}
        onHotCpuProfilingHeapSnapshotLimitChange={async (
          hotCpuProfilingHeapSnapshotLimit: number,
        ) => {
          await props.settings.writeConfig({
            general: { hotCpuProfilingHeapSnapshotLimit },
          });
        }}
      />
    );
  }

  if (props.section === "agent-presets") {
    return <AgentPresetsSettings desktopApi={props.desktopApi} />;
  }

  if (props.section === "pricing") {
    return (
      <PricingSettings
        saving={props.settings.saving}
        snapshot={props.snapshot}
        onThreadPricingSummaryChange={async (enabled: boolean) => {
          await props.settings.writeConfig({
            experimental: { threadPricingSummary: enabled },
          });
        }}
        onThreadPricingDisplayUsdChange={async (enabled: boolean) => {
          await props.settings.writeConfig({
            experimental: { threadPricingDisplayUsd: enabled },
          });
        }}
        onThreadPricingDisplayCodexCreditsChange={async (enabled: boolean) => {
          await props.settings.writeConfig({
            experimental: { threadPricingDisplayCodexCredits: enabled },
          });
        }}
        onToolOutputAlertsChange={async (toolOutputAlerts) => {
          await props.settings.writeConfig({
            general: { toolOutputAlerts },
          });
        }}
        onSpendAlertsChange={async (spendAlerts) => {
          await props.settings.writeConfig({
            general: { spendAlerts },
          });
        }}
      />
    );
  }

  if (props.section === "experimental") {
    return (
      <ExperimentalSettings
        desktopApi={props.desktopApi}
        saving={props.settings.saving}
        snapshot={props.snapshot}
        onApplySnapshot={props.settings.applySnapshot}
        backends={props.cachedBackends}
        onSaveHelperModels={async (helperModels) => {
          return await props.settings.writeConfig({
            models: { helperModels },
          });
        }}
        onTokenMiserEnabledChange={async (enabled: boolean) => {
          await props.settings.writeConfig({
            experimental: { tokenMiserEnabled: enabled },
          });
        }}
        onTokenMiserFocusedSummariesEnabledChange={async (enabled: boolean) => {
          await props.settings.writeConfig({
            experimental: { tokenMiserFocusedSummariesEnabled: enabled },
          });
        }}
        onTokenMiserDiagnosticsEnabledChange={async (enabled: boolean) => {
          await props.settings.writeConfig({
            experimental: { tokenMiserDiagnosticsEnabled: enabled },
          });
        }}
        onTokenMiserPollingReviewsEnabledChange={async (enabled: boolean) => {
          await props.settings.writeConfig({
            experimental: { tokenMiserPollingReviewsEnabled: enabled },
          });
        }}
        onTokenMiserDefaultEnabledChange={async (enabled: boolean) => {
          await props.settings.writeConfig({
            experimental: { tokenMiserDefaultEnabled: enabled },
          });
        }}
        onCodexDefaultModeRequestUserInputChange={async (enabled: boolean) => {
          await props.settings.writeConfig({
            experimental: { codexDefaultModeRequestUserInput: enabled },
          });
        }}
        onCodexAgentToolsMcpChange={async (enabled: boolean) => {
          await props.settings.writeConfig({
            experimental: { codexAgentToolsMcp: enabled },
          });
        }}
        onResearchEnabledChange={async (enabled: boolean) => {
          await props.settings.writeConfig({ experimental: { researchEnabled: enabled } });
        }}
        onResourceCheckoutsEnabledChange={async (enabled: boolean) => {
          await props.settings.writeConfig({ experimental: { resourceCheckoutsEnabled: enabled } });
        }}
        onWriteConfig={props.settings.writeConfig}
        onClearSecret={props.settings.clearSecret}
        onReplaceSecret={props.settings.replaceSecret}
      />
    );
  }

  if (props.section === "messaging") {
    // Every messaging screen can enable adapters, store tokens, or pair a
    // conversation, so none renders before the safety acknowledgement is
    // on record.
    if (!isMessagingAcknowledged(props.snapshot)) {
      return (
        <MessagingSafetyGate
          snapshot={props.snapshot}
          saving={props.settings.saving}
          focus={messagingPlatformFromSub(props.sub)}
          writeConfig={props.settings.writeConfig}
        />
      );
    }
    return (
      <MessagingSettings
        desktopApi={props.desktopApi}
        focus={messagingPlatformFromSub(props.sub)}
        focusSectionId={props.sub}
        onFocusChange={(focus) => props.onOpenRoute("messaging", focus)}
        onOpenRoutes={() => props.onOpenRoute("messaging", "routes")}
        onOpenThread={props.onOpenThread}
        saving={props.settings.saving}
        snapshot={props.snapshot}
        onPairingSettingsChanged={props.settings.refresh}
        onClearSecret={props.settings.clearSecret}
        onReplaceSecret={props.settings.replaceSecret}
        onToolUpdateModeChange={async (toolUpdateMode) => {
          await props.settings.writeConfig({
            messaging: {
              toolUpdateMode,
            },
          });
        }}
        onManagerToolUpdateModeChange={async (managerToolUpdateMode) => {
          await props.settings.writeConfig({
            messaging: {
              managerToolUpdateMode,
            },
          });
        }}
        onShowStreamingOptionChange={async (showStreamingOption) => {
          await props.settings.writeConfig({
            messaging: {
              showStreamingOption,
            },
          });
        }}
        onInputDebounceMsChange={async (inputDebounceMs) => {
          await props.settings.writeConfig({
            messaging: {
              inputDebounceMs,
            },
          });
        }}
        onImageProfileChange={async (
          imageProfile: DesktopMessagingImageProfile,
        ) => {
          await props.settings.writeConfig({
            messaging: {
              attachments: { imageProfile },
            },
          });
        }}
        onPdfProfileChange={async (
          pdfProfile: DesktopMessagingImageProfile,
        ) => {
          await props.settings.writeConfig({
            messaging: {
              attachments: { pdfProfile },
            },
          });
        }}
        onMessagingEnabledChange={async (enabled) => {
          if (props.snapshot.runtime.messaging.overrideActive) {
            await props.desktopApi?.setMessagingEnabled?.({ enabled });
            await props.settings.refresh();
            return;
          }
          await props.settings.writeConfig({
            messaging: {
              enabled,
            },
          });
        }}
        onFullAccessThreadResumeChange={async (allowFullAccessThreadResume) => {
          await props.settings.writeConfig({
            messaging: {
              allowFullAccessThreadResume,
            },
          });
        }}
        onFullAccessEscalationChange={async (allowFullAccessEscalation) => {
          await props.settings.writeConfig({
            messaging: {
              allowFullAccessEscalation,
            },
          });
        }}
        onFullAccessWarningPolicyChange={async (fullAccessWarning) => {
          await props.settings.writeConfig({
            messaging: {
              fullAccessWarning,
            },
          });
        }}
        onSaveDiscord={async (discord) => {
          const delta = buildDiscordPatchDelta(
            props.snapshot.messaging.discord,
            discord,
          );
          if (delta === undefined) return;
          await props.settings.writeConfig({
            messaging: { discord: delta },
          });
        }}
        onSaveTelegram={async (telegram) => {
          const delta = buildTelegramPatchDelta(
            props.snapshot.messaging.telegram,
            telegram,
          );
          if (delta === undefined) return;
          await props.settings.writeConfig({
            messaging: { telegram: delta },
          });
        }}
        onSaveMattermost={async (mattermost) => {
          const delta = buildMattermostPatchDelta(
            props.snapshot.messaging.mattermost,
            mattermost,
          );
          if (delta === undefined) return;
          await props.settings.writeConfig({
            messaging: { mattermost: delta },
          });
        }}
        onSaveSlack={async (slack) => {
          const delta = buildSlackPatchDelta(
            props.snapshot.messaging.slack,
            slack,
          );
          if (delta === undefined) return true;
          return await props.settings.writeConfig({
            messaging: { slack: delta },
          });
        }}
        onSaveFeishu={async (feishu) => {
          const delta = buildFeishuPatchDelta(
            props.snapshot.messaging.feishu,
            feishu,
          );
          if (delta === undefined) return;
          await props.settings.writeConfig({
            messaging: { feishu: delta },
          });
        }}
        onSaveLine={async (line) => {
          const delta = buildLinePatchDelta(
            props.snapshot.messaging.line,
            line,
          );
          if (delta === undefined) return;
          await props.settings.writeConfig({
            messaging: { line: delta },
          });
        }}
      />
    );
  }

  if (props.section === "federation") {
    return (
      <FederationSettings
        desktopApi={props.desktopApi}
        focusSectionId={props.sub}
        onOpenInvites={() => props.onOpenRoute("federation", "pairing")}
        saving={props.settings.saving}
        snapshot={props.snapshot}
        onClearSecret={props.settings.clearSecret}
        onReplaceSecret={props.settings.replaceSecret}
        onSettingsChanged={props.settings.refresh}
        onWriteConfig={props.settings.writeConfig}
      />
    );
  }

  if (props.section === "access-control") {
    return props.desktopApi ? (
      <AccessControlSettings desktopApi={props.desktopApi} />
    ) : null;
  }

  if (props.section === "archived") {
    return (
      <ArchivedThreadsSettings
        snapshot={props.snapshot}
        onWriteConfig={props.settings.writeConfig}
        desktopApi={props.desktopApi}
        onOpenThread={props.onOpenThread}
        onThreadArchived={props.onThreadArchived}
      />
    );
  }

  if (props.section === "thread-management") {
    return <ThreadManagementSettings desktopApi={props.desktopApi} />;
  }

  if (props.section === "factory") {
    return (
      <FactorySettings
        saving={props.settings.saving}
        snapshot={props.snapshot}
        onRequireExactHeadReviewChange={async (enabled) => {
          await props.settings.writeConfig({ factory: { requireExactHeadReview: enabled } });
        }}
      />
    );
  }

  if (props.section === "applications") {
    return (
      <ApplicationsSettings
        desktopApi={props.desktopApi}
        saving={props.settings.saving}
        snapshot={props.snapshot}
        onPreferredApplicationChange={async (kind, preferredId) => {
          await props.settings.writeConfig({
            applications:
              kind === "editor"
                ? { editor: { preferredId } }
                : { terminal: { preferredId } },
          });
        }}
        onRefresh={props.settings.refresh}
        onGhStatusChange={(status) => props.onForgeStatusChange("github", status)}
        onGlabStatusChange={(status) => props.onForgeStatusChange("gitlab", status)}
        onSaveGhEnabled={async (enabled) => {
          await props.settings.writeConfig({ applications: { gh: { enabled } } });
        }}
        onSaveGlabEnabled={async (enabled) => {
          await props.settings.writeConfig({ applications: { glab: { enabled } } });
        }}
        onSaveGhHostSelection={async ({ hostSelection, allowedHosts }) => {
          await props.settings.writeConfig({ applications: { gh: { hostSelection, allowedHosts } } });
        }}
        onSaveGlabHostSelection={async ({ hostSelection, allowedHosts }) => {
          await props.settings.writeConfig({ applications: { glab: { hostSelection, allowedHosts } } });
        }}
        onSaveGlabHost={async (host) => {
          await props.settings.writeConfig({ applications: { glab: { host } } });
        }}
        onSaveGlabPath={async (path) => {
          await props.settings.writeConfig({ applications: { glab: { path } } });
        }}
        onSaveGhPath={async (path) => {
          await props.settings.writeConfig({
            applications: {
              gh: { path },
            },
          });
        }}
        onSaveGitPath={async (path) => {
          await props.settings.writeConfig({
            applications: {
              git: { path },
            },
          });
        }}
      />
    );
  }

  if (props.section === "plugins") {
    return (
      <PluginsSettings
        desktopApi={props.desktopApi}
        // A route to one connection's row scrolls to that row, not the section.
        focusSectionId={pluginsRouteConnectionId(props.sub) ? undefined : props.sub}
        revealConnectionId={pluginsRouteConnectionId(props.sub)}
        saving={props.settings.saving}
        snapshot={props.snapshot}
        onMcpGatewayEnabledChange={async (mcpGatewayEnabled: boolean) => {
          await props.settings.writeConfig({
            general: { mcpGatewayEnabled },
          });
        }}
      />
    );
  }

  if (props.section === "git") {
    return (
      <GitSettings
        acpAgents={props.acpAgents}
        backends={props.cachedBackends}
        desktopApi={props.desktopApi}
        focusSectionId={props.sub}
        saving={props.settings.saving}
        snapshot={props.snapshot}
        onBackgroundPrPollingChange={async (enabled: boolean) => {
          await props.settings.writeConfig({
            git: { backgroundPrPolling: enabled },
          });
        }}
        onPrAutoDispatchAllowedChange={async (enabled: boolean) => {
          await props.settings.writeConfig({
            git: { prAutoDispatchAllowed: enabled },
          });
        }}
        onDefaultPrAutoDispatchEnabledChange={async (enabled: boolean) => {
          await props.settings.writeConfig({
            git: { defaultPrAutoDispatchEnabled: enabled },
          });
        }}
        onWatchMergeBuildsChange={async (enabled: boolean) => {
          await props.settings.writeConfig({
            git: { watchMergeBuilds: enabled },
          });
        }}
        onGithubEnterpriseHostsChange={async (patch) => {
          let conflict = false;
          const saved = await props.settings.writeConfig({ git: { githubEnterpriseHosts: patch } }, (message) => {
            conflict = message.includes(GITHUB_ENTERPRISE_HOSTS_CONFLICT);
          });
          return saved ? "saved" : conflict ? "conflict" : "failed";
        }}
        onGithubEnterpriseAccountChange={(pin) =>
          props.settings.writeConfig({ git: { githubEnterpriseAccounts: [pin] } })}
        onPrAutoDispatchBudgetCapacityChange={async (capacity: number) => {
          await props.settings.writeConfig({
            git: { prAutoDispatchBudgetCapacity: capacity },
          });
        }}
        onPrAutoDispatchBudgetRefillPerMinuteChange={async (
          refillPerMinute: number,
        ) => {
          await props.settings.writeConfig({
            git: { prAutoDispatchBudgetRefillPerMinute: refillPerMinute },
          });
        }}
        onPausePrAutoDispatchWhenBudgetEmptyChange={async (
          enabled: boolean,
        ) => {
          await props.settings.writeConfig({
            git: { pausePrAutoDispatchWhenBudgetEmpty: enabled },
          });
        }}
        onDefaultMergeMethodChange={async (method) => {
          await props.settings.writeConfig({
            git: { defaultMergeMethod: method },
          });
        }}
        onAgentToolsEnabledChange={async (enabled) => {
          await props.settings.writeConfig({
            git: { agentTools: { enabled } },
          });
        }}
        onAgentToolAccessChange={async (group, access) => {
          await props.settings.writeConfig({
            git: { agentTools: { access: { [group]: access } } },
          });
        }}
        onAgentToolRulesChange={(rules) =>
          props.settings.writeConfig({
            git: { agentTools: { rules } },
          })}
        onRefresh={props.settings.refresh}
        onGhStatusChange={(status) => props.onForgeStatusChange("github", status)}
        onGlabStatusChange={(status) => props.onForgeStatusChange("gitlab", status)}
        onSaveGhEnabled={async (enabled) => {
          await props.settings.writeConfig({ applications: { gh: { enabled } } });
        }}
        onSaveGlabEnabled={async (enabled) => {
          await props.settings.writeConfig({ applications: { glab: { enabled } } });
        }}
        onSaveGhHostSelection={async ({ hostSelection, allowedHosts }) => {
          await props.settings.writeConfig({ applications: { gh: { hostSelection, allowedHosts } } });
        }}
        onSaveGlabHostSelection={async ({ hostSelection, allowedHosts }) => {
          await props.settings.writeConfig({ applications: { glab: { hostSelection, allowedHosts } } });
        }}
        onSaveGlabHost={async (host) => {
          await props.settings.writeConfig({ applications: { glab: { host } } });
        }}
        onSaveGlabPath={async (path) => {
          await props.settings.writeConfig({ applications: { glab: { path } } });
        }}
        onSaveGhPath={async (path) => {
          await props.settings.writeConfig({
            applications: {
              gh: { path },
            },
          });
        }}
        onSaveGitPath={async (path) => {
          await props.settings.writeConfig({
            applications: {
              git: { path },
            },
          });
        }}
      />
    );
  }

  if (props.section === "profiles") {
    return (
      <ProfilesSettings
        createRequested={props.profileCreateRequested}
        desktopApi={props.desktopApi}
        onCreateRequestHandled={props.onProfileCreateRequestHandled}
        profiles={props.profiles}
        snapshot={props.snapshot}
        onSettingsChanged={props.settings.refresh}
      />
    );
  }

  if (props.section === "environments") {
    return (
      <EnvironmentsSettings
        desktopApi={props.desktopApi}
        passSetupVariablesToAgents={props.snapshot.general.passSetupVariablesToAgents}
        saving={props.settings.saving}
        sub={props.sub}
        onOpenRoute={(sub) => props.onOpenRoute("environments", sub)}
        onPassSetupVariablesToAgentsChange={async (passSetupVariablesToAgents) => {
          await props.settings.writeConfig({
            general: { passSetupVariablesToAgents },
          });
        }}
      />
    );
  }

  if (props.section === "worktrees") {
    return (
      <WorktreesSettings
        saving={props.settings.saving}
        snapshot={props.snapshot}
        onStorageChange={async (storage) => {
          await props.settings.writeConfig({
            worktrees: { storage },
          });
        }}
        onWriteConfig={props.settings.writeConfig}
        desktopApi={props.desktopApi}
      />
    );
  }

  return (
    <ModelsSettings
      cachedBackends={props.cachedBackends}
      claudeSignIn={props.claudeSignIn}
      desktopApi={props.desktopApi}
      focus={props.sub}
      skillProfileDirectories={props.skillProfileDirectories}
      skillProfileThreads={props.skillProfileThreads}
      onFocusChange={(focus) => props.onOpenRoute("models", focus)}
      saving={props.settings.saving}
      snapshot={props.snapshot}
      onApplySnapshot={props.settings.applySnapshot}
      onClearSecret={props.settings.clearSecret}
      onReplaceSecret={props.settings.replaceSecret}
      onRefresh={props.settings.refresh}
      onSaveCodexPath={async (path) => {
        await props.settings.writeConfig({
          models: {
            codex: { path },
          },
        });
      }}
      onSaveCodexProfile={async (profile) => {
        await props.settings.writeConfig({
          models: {
            codex: { profile },
          },
        });
      }}
      onSaveProviderDefaults={async (providerDefaults) => {
        await props.settings.writeConfig({
          models: { providerDefaults },
        });
      }}
      onSaveProviderThreadMigrations={async (providerThreadMigrations) => {
        return await props.settings.writeConfig({
          models: { providerThreadMigrations },
        });
      }}
      onSaveHelperModels={async (helperModels) => {
        return await props.settings.writeConfig({
          models: { helperModels },
        });
      }}
      onSaveTaskMonitorModels={async (taskMonitorModels) => {
        return await props.settings.writeConfig({
          models: { taskMonitorModels },
        });
      }}
      onSaveAutoCompaction={async (autoCompaction) => {
        return await props.settings.writeConfig({ models: { autoCompaction } });
      }}
      onSaveProviderAutomationDefault={async (providerAutomationDefault) => {
        return await props.settings.writeConfig({
          models: { providerAutomationDefault },
        });
      }}
      onSaveProviderAutomationPolicies={async (providerAutomationPolicies) => {
        return await props.settings.writeConfig({
          models: { providerAutomationPolicies },
        });
      }}
      onSaveUsageAccountGroups={async (usageAccountGroups) => {
        return await props.settings.writeConfig({ models: { usageAccountGroups } });
      }}
      onSaveCodexModelProviders={async (providers) => {
        return await props.settings.writeConfig({ models: { codex: { providers } } });
      }}
      onSaveCodexSkillProfiles={async (skillProfiles) => {
        return await props.settings.writeConfig({ models: { codex: { skillProfiles } } });
      }}
      onSaveDecisionModels={async (decisionModels) => {
        return await props.settings.writeConfig({
          models: { decisionModels },
        });
      }}
      onSaveOpenAIDecisions={async (openaiDecisions) => {
        return await props.settings.writeConfig({
          models: { openaiDecisions },
        });
      }}
      onAudioTranscriptionEnabledChange={async (audioTranscriptionEnabled) => {
        return await props.settings.writeConfig({
          models: { audioTranscriptionEnabled },
        });
      }}
      onAudioTranscriptionProviderChange={async (audioTranscriptionProvider) => {
        return await props.settings.writeConfig({
          models: { audioTranscriptionProvider },
        });
      }}
      onAudioTranscriptionApiKeyIdChange={async (audioTranscriptionApiKeyId) => {
        return await props.settings.writeConfig({
          models: { audioTranscriptionApiKeyId },
        });
      }}
      onClaudeContextWindowChange={async (claudeContextWindow) => {
        return await props.settings.writeConfig({
          models: { claudeContextWindow },
        });
      }}
      onSaveCodexFastAllowed={async (allowFast) => {
        return await props.settings.writeConfig({
          models: {
            codex: { allowFast },
          },
        });
      }}
      onManagedCodexBuildsChange={async (managedBuilds) => {
        return await props.settings.writeConfig({
          models: {
            codex: { managedBuilds },
          },
        });
      }}
      onManagedCodexBuildChannelChange={async (managedBuildChannel) => {
        return await props.settings.writeConfigWithSnapshot({
          models: {
            codex: { managedBuildChannel },
          },
        });
      }}
      onOpenTokenMiser={() => props.onOpenRoute("experimental")}
      onAcpCliPathChange={async (registryId, cliPath) => {
        return await props.settings.writeConfig({
          acpAgents: { [registryId]: { cliPath } } as NonNullable<
            DesktopSettingsConfigPatch["acpAgents"]
          >,
        });
      }}
      onAcpEnabledChange={async (registryId, enabled) => {
        await props.settings.writeConfig({
          acpAgents: { [registryId]: { enabled } } as NonNullable<
            DesktopSettingsConfigPatch["acpAgents"]
          >,
        });
      }}
    />
  );
}
