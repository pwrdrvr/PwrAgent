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
import { NetworkSettings } from "./NetworkSettings";
import { UpdatesSettings } from "./UpdatesSettings";
import { FactorySettings } from "./FactorySettings";
import { GitSettings } from "./GitSettings";
import { MessagingSettings } from "./MessagingSettings";
import { ModelsSettings } from "./ModelsSettings";
import { apiKeysNavSummary } from "./ApiKeysSettings";
import { useLocalDecisionServerListing } from "./DecisionModelSettings";
import { modelServiceEntries, THIRD_PARTY_MODELS } from "./provider-kinds";
import { ProfilesSettings } from "./ProfilesSettings";
import { PricingSettings } from "./PricingSettings";
import { ApplicationsSettings } from "./ApplicationsSettings";
import type { McpConnectionStatus } from "@pwragent/shared/contracts/mcp-connections";
import { pluginsRouteConnectionId } from "./plugins-route";
import { isEditableTarget } from "../../lib/keyboard-accel";
import {
  SettingsSearchField,
  SettingsSearchResults,
  useSettingsSearchListState,
} from "./SettingsSearch";
import {
  searchSettings,
  type SettingsOpenRequest,
  type SettingsSearchItem,
} from "./settings-search";
import { buildSettingsSearchCorpus } from "./settings-search-corpus";
import {
  API_KEYS_FOCUS,
  GIT_NAV_CHILDREN,
  MESSAGING_SETTINGS_PLATFORMS,
  PLUGINS_MCP_GATEWAY_SECTION_ID,
  SETTINGS_NAV_CATEGORIES,
  SETTINGS_NAV_GROUPS,
  SETTINGS_SECTION_LABELS,
  settingsNavPages,
  type MessagingSettingsFocus,
  type SettingsNavPage,
  type SettingsSection,
} from "./settings-nav";
import { SettingsRevealProvider, useSettingsRevealRequests } from "./settings-reveal";
import { PluginsSettings } from "./PluginsSettings";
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
  useAcpAgentCatalog,
} from "./useAcpAgentCatalog";
import {
  Fragment,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";
import { BrandLockup } from "../chrome/BrandLockup";
import { CloseIcon } from "../../icons/CloseIcon";
import { useDismissableLayer } from "../../lib/useDismissableLayer";
import { useViewportTooltip } from "../../lib/useViewportTooltip";
import {
  createSettingsResumeMemory,
  settingsOpeningState,
  type SettingsResumeMemory,
} from "./settings-resume";

import { AgentPresetsSettings } from "./AgentPresetsSettings";

export type { SettingsSection };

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

type SettingsNavChild = SettingsNavPage & {
  /** Status dot tone; omitted when the snapshot can't say. */
  dot?: "ok" | "off" | "warn" | "bad";
  /** Tiny trailing chip, e.g. "off" on a disabled provider. */
  chip?: string;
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
 * One Git nav child's status: the state an operator wants to read without
 * opening the pane.
 *
 * The dot is `aria-hidden`, so every state that is not "fine" also carries
 * a word in `chip` — colour alone would leave the nav mute to a screen
 * reader, and "off" versus "not signed in" is exactly the distinction this
 * row exists to make.
 */
function gitNavChildStatus(
  child: (typeof GIT_NAV_CHILDREN)[number],
  snapshot: DesktopSettingsSnapshot | undefined,
  statuses: ForgeNavStatuses,
): Pick<SettingsNavChild, "dot" | "chip"> {
  if (child === "git") {
    const discovery = snapshot?.applications.git.discovery;
    if (!discovery) return {};
    // Same state the Git card's own pill reports; see describeGitCommandState.
    const state = describeGitCommandState(discovery);
    if (state === "available") return { dot: "ok" };
    return state === "xcode-license"
      ? { dot: "bad", chip: "license" }
      : { dot: "bad", chip: "unavailable" };
  }

  const application = snapshot?.applications[FORGE_PRODUCTS[child].cli];
  if (!snapshot || !application) return {};
  if (!application.enabled.value) return { dot: "off", chip: "off" };

  const status = statuses[child];
  // No probe has landed yet. An absent dot reads as "we do not know",
  // which is honest; a green one would be a guess.
  if (!status) return {};
  if (!status.installed) return { dot: "bad", chip: "missing" };
  if (!status.loggedIn) return { dot: "bad", chip: "sign in" };
  if (!status.hasRepoScope) return { dot: "warn", chip: "limited" };
  return { dot: "ok" };
}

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
  /** Shown full width directly under the title bar, e.g. Factory's way back. */
  banner?: ReactNode;
  /** Section to open at. Without one, Settings resumes from `resume`, or
   *  opens General. */
  initialSection?: SettingsSection;
  /** Optional sub-screen within the initial section (a provider's
   *  registry id under "models", a platform kind under "messaging").
   *  Ignored without `initialSection`. */
  initialSubsection?: string;
  /** From the jump palette: reveal a setting on the initial route, or
   *  search. A new `id` acts again, even for the same target. */
  openRequest?: SettingsOpenRequest;
  /** Profiles → New Profile…: open the Profiles pane's create form. */
  profileCreateRequested?: boolean;
  /** Bumped by the Find chord while Settings is open: focus the search. */
  searchFocusRequest?: number;
  onProfileCreateRequestHandled?: () => void;
  /** Optional one-shot guided setup launch request (e.g. from a `pwragent://pair` deep link). */
  pendingGuidedSetup?: { id: number; request: GuidedSetupRequest };
  onPendingGuidedSetupConsumed?: () => void;
  onClose?: () => void;
  onOpenWorkflows?: () => void;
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
  /** Where Settings was when it last closed in this window. Read on open
   *  and kept current while the screen is up. */
  resume?: SettingsResumeMemory;
  /** `"sheet"`: drawn inside the window's Settings sheet, which carries the
   *  brand and messaging status behind it, so the nav drops its masthead
   *  and Exit row, and the title bar drops the messaging status for a close
   *  button. */
  presentation?: "layer" | "sheet";
  /** Fired from the title-bar messaging controller.
   *  The App-level handler closes the Settings overlay and opens the
   *  Messaging Activity overlay (its own top-level mainView). */
  onOpenMessagingActivity?: (platform?: MessagingChannelKind) => void;
}) {
  // A named section opens there; a plain open resumes the page, nav groups
  // and scroll the operator left in this window (`settings-resume.ts`).
  const [opening] = useState(() =>
    settingsOpeningState(
      props.resume ?? createSettingsResumeMemory(),
      props.initialSection
        ? { section: props.initialSection, sub: props.initialSubsection }
        : undefined,
      settingsPageKey,
    ),
  );
  const [route, setRoute] = useState<{
    section: SettingsSection;
    sub?: string;
  }>(opening.route);
  const section = route.section;
  const sheet = props.presentation === "sheet";
  // Which nav groups are expanded. The group holding the opening route is
  // always open — an active section hidden behind a closed caret would read
  // as a dead nav.
  const [openGroups, setOpenGroups] = useState<
    Partial<Record<SettingsSection, boolean>>
  >(opening.openGroups);
  const resume = props.resume;
  useEffect(() => {
    if (resume) resume.route = route;
  }, [resume, route]);
  useEffect(() => {
    if (resume) resume.openGroups = openGroups;
  }, [resume, openGroups]);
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
  const cancelLeave = unsaved.cancelLeave;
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
        // The newest route wins. A prompt still open for an earlier route
        // that would have left this page must not carry the operator there
        // once they answer it (the ⌘K palette opens over the prompt).
        cancelLeave();
        showRoute(target, sub);
        onOpened?.();
        return;
      }
      confirmLeave(() => {
        showRoute(target, sub);
        onOpened?.();
      });
    },
    [cancelLeave, confirmLeave, showRoute],
  );
  const registerLeaveGuard = props.registerLeaveGuard;
  useEffect(() => {
    if (!registerLeaveGuard) return;
    registerLeaveGuard(confirmLeave);
    return () => registerLeaveGuard(undefined);
  }, [confirmLeave, registerLeaveGuard]);
  // A result reveals its field once the page holding it renders; see
  // `SettingsRevealController` for the card fallback and expiry.
  const reveals = useSettingsRevealRequests();
  const issueReveal = reveals.issue;
  // When the parent re-mounts with a different initialSection (e.g.
  // a future deep-link), follow it. A request carrying a reveal follows it
  // even to the route already showing, and reveals once the route opens:
  // after the unsaved-changes prompt, if the pane showing has edits.
  const openRequest = props.openRequest;
  const handledOpenRequestRef = useRef<number | undefined>(undefined);
  useEffect(() => {
    const fresh = openRequest && openRequest.id !== handledOpenRequestRef.current
      ? openRequest
      : undefined;
    if (fresh) handledOpenRequestRef.current = fresh.id;
    if (props.initialSection) {
      const reveal = fresh?.reveal;
      openRoute(
        props.initialSection,
        props.initialSubsection,
        reveal ? () => issueReveal(reveal) : undefined,
      );
    }
  }, [issueReveal, openRequest, openRoute, props.initialSection, props.initialSubsection]);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const cancelScrollRestoreRef = useRef<(() => void) | undefined>(undefined);
  const scrolledRouteRef = useRef(route);
  // Reset the pane scroll when the route opens a different page. Runs in a
  // layout effect so the stack's own visited-section focus restore (a plain
  // effect) can still win afterwards by scrolling its header into view.
  // A nav child that jumps to a section of the page already showing keeps the
  // scroll: resetting first made every jump fly to the top and back down.
  useLayoutEffect(() => {
    const previous = scrolledRouteRef.current;
    scrolledRouteRef.current = route;
    if (previous !== route) cancelScrollRestoreRef.current?.();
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
    // A pane already at the top fires no scroll event, so the scroll
    // remembered for the page left behind would outlive it here.
    if (previous !== route && resume) resume.scroll = undefined;
  }, [resume, route]);
  // An open that resumes no scroll starts at the top, and is left there
  // unless something scrolls it: drop the place remembered from before so
  // the next plain open does not bring it back.
  useLayoutEffect(() => {
    if (resume && opening.scrollTop === undefined) resume.scroll = undefined;
  }, [opening, resume]);
  // A resumed page comes back at the scroll it was left at. Panes fill in
  // as their data arrives, so the pane may be too short to reach it on the
  // first frame: keep applying it as the content grows, until it lands, the
  // operator scrolls or presses anything, or the route moves on.
  useLayoutEffect(() => {
    const target = opening.scrollTop;
    const content = contentRef.current;
    if (target === undefined || !content) return;
    let resizes: ResizeObserver | undefined;
    let children: MutationObserver | undefined;
    const stopEvents = ["wheel", "pointerdown", "keydown", "touchstart"] as const;
    const cancel = () => {
      resizes?.disconnect();
      children?.disconnect();
      for (const type of stopEvents) content.removeEventListener(type, cancel);
      cancelScrollRestoreRef.current = undefined;
    };
    const apply = () => {
      content.scrollTop = target;
      if (content.scrollTop >= target - 1) cancel();
    };
    cancelScrollRestoreRef.current = cancel;
    for (const type of stopEvents) {
      content.addEventListener(type, cancel, { passive: true });
    }
    if (typeof ResizeObserver !== "undefined") {
      const observer = new ResizeObserver(apply);
      resizes = observer;
      const observeChildren = () => {
        for (const child of content.children) observer.observe(child);
      };
      observeChildren();
      if (typeof MutationObserver !== "undefined") {
        children = new MutationObserver(observeChildren);
        children.observe(content, { childList: true });
      }
    }
    apply();
    return cancel;
  }, [opening]);
  const rememberScroll = useCallback(() => {
    const content = contentRef.current;
    // Mid-restore the pane is short of the place being resumed; closing now
    // keeps that place rather than the partway point.
    if (!resume || !content || cancelScrollRestoreRef.current) return;
    resume.scroll = {
      pageKey: settingsPageKey(routeRef.current),
      top: content.scrollTop,
    };
  }, [resume]);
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
    SETTINGS_SECTION_LABELS.get(section) ?? "Settings";
  // Cached catalog read only — the nav never triggers agent probes.
  // The AI Providers screens own refreshing; this re-reads on their
  // BACKEND_SUMMARIES_REFRESH_EVENT announcements.
  const acpCatalog = useAcpAgentCatalog(props.desktopApi);
  // One guided flow at a time, opened from a pane's entry point.
  const [guidedSetup, setGuidedSetup] = useState<GuidedSetupRequest>();
  const lastConsumedGuidedIdRef = useRef<number | undefined>(undefined);
  useEffect(() => {
    const pending = props.pendingGuidedSetup;
    if (!pending || lastConsumedGuidedIdRef.current === pending.id) {
      return;
    }
    lastConsumedGuidedIdRef.current = pending.id;
    setGuidedSetup(pending.request);
    props.onPendingGuidedSetupConsumed?.();
  }, [props.pendingGuidedSetup, props.onPendingGuidedSetupConsumed]);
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
  // The pages come from `settingsNavPages`, which search lists too; the nav
  // adds what it knows about each one's state.
  const navChildren = (target: SettingsSection): SettingsNavChild[] => {
    const pages = settingsNavPages(target, { snapshot, acpEntries: acpCatalog.entries });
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
      const services = new Map(
        snapshot
          ? modelServiceEntries(snapshot, localDecisionListing).map((entry) => [entry.focus, entry.nav])
          : [],
      );
      const agents = new Map(acpCatalog.entries.map((entry) => [entry.registryId, entry]));
      const apiKeysNav = snapshot ? apiKeysNavSummary(snapshot) : undefined;
      return pages.map((page): SettingsNavChild => {
        if (page.key === "model-providers") {
          return { ...page, chip: String(snapshot?.models.codex.providers?.length ?? 0) };
        }
        if (page.key === "codex") {
          return { ...page, dot: codex?.dot, ...(codex?.navChip ? { chip: codex.navChip } : {}) };
        }
        if (page.key === "claude") {
          return { ...page, dot: claude.dot, ...(claude.navChip ? { chip: claude.navChip } : {}) };
        }
        if (page.key === API_KEYS_FOCUS) {
          return apiKeysNav
            ? { ...page, dot: apiKeysNav.dot, ...(apiKeysNav.chip ? { chip: apiKeysNav.chip } : {}) }
            : page;
        }
        const agent = agents.get(page.key);
        if (agent) {
          const openCodeBackend = agent.registryId === "opencode"
            ? props.cachedBackends?.find((backend) => backend.kind === "acp:opencode")
            : undefined;
          const status = acpSetupStatus(agent, {
            enabled: acpAgentEnabledInSnapshot(snapshot, agent.registryId),
            registryId: agent.registryId,
            ...(openCodeBackend
              ? {
                  openCodeProviders: openCodeBackend.openCodeModelProviders,
                  openCodeModelCount: openCodeBackend.launchpadOptions?.models?.length,
                }
              : {}),
          });
          return { ...page, dot: status.dot, ...(status.navChip ? { chip: status.navChip } : {}) };
        }
        const nav = services.get(page.key);
        return {
          ...page,
          ...(nav?.dot ? { dot: nav.dot } : {}),
          ...(nav?.chip ? { chip: nav.chip } : {}),
        };
      });
    }
    if (target === "git") {
      return pages.map((page) => ({
        ...page,
        ...gitNavChildStatus(page.key as (typeof GIT_NAV_CHILDREN)[number], snapshot, forgeStatuses),
      }));
    }
    if (target === "messaging") {
      return pages.map((page) => {
        const platform = messagingPlatformFromSub(page.sub);
        return platform && snapshot
          ? { ...page, dot: snapshot.messaging[platform].enabled.value ? "ok" : "off" }
          : page;
      });
    }
    return pages;
  };
  // Crumb label from the same catalog the nav renders. An unknown sub
  // gets no crumb rather than leaking the raw route id into the
  // breadcrumb.
  // A Plugins route to one connection's row belongs to the gateway child.
  const navSub = section === "plugins" && pluginsRouteConnectionId(route.sub)
    ? PLUGINS_MCP_GATEWAY_SECTION_ID
    : section === "models" && route.sub?.startsWith(`${THIRD_PARTY_MODELS.focus}/`)
      ? THIRD_PARTY_MODELS.focus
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
  // Built once per change to what it reads, not on every render a typed
  // query brings (a keystroke, a probe landing).
  const acpEntries = acpCatalog.entries;
  const searchItems = useMemo(
    () => searching
      ? buildSettingsSearchCorpus({ snapshot, acpEntries, connections: searchConnections })
      : [],
    [acpEntries, searchConnections, searching, snapshot],
  );
  const { results: searchResults, total: searchTotal } = searchSettings(searchItems, searchQuery);
  const searchList = useSettingsSearchListState(searchResults);
  const [openedSearchId, setOpenedSearchId] = useState<string>();
  const changeSearchQuery = (query: string) => {
    setSearchQuery(query);
    setOpenedSearchId(undefined);
    searchList.reset();
  };

  const openSearchResult = useCallback((item: SettingsSearchItem) => {
    setOpenedSearchId(item.id);
    const { section: target, sub, reveal } = item.target;
    openRoute(target, sub, reveal ? () => issueReveal(reveal) : undefined);
  }, [issueReveal, openRoute]);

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
    }
  };
  // Escape with a query clears it, while focus is in the nav (the field or a
  // result). A layer, so the key is the search's and not the Settings
  // sheet's, which would otherwise close around it.
  const navRef = useRef<HTMLElement | null>(null);
  useDismissableLayer({
    open: searchQuery !== "",
    surfaceRef: navRef,
    onDismiss: () => changeSearchQuery(""),
  });

  // ⌘F (the app's Find chord, routed here by App) and `/` focus the search.
  const focusSearch = useCallback(() => {
    const input = searchInputRef.current;
    // A dialog over Settings owns the keyboard, whichever key asked.
    if (!input || dialogOverSettings(input)) return;
    input.focus();
    input.select();
  }, []);
  // The palette's "all settings matches" row opens Settings searching for
  // its query, with the field focused so the arrows go on from there.
  const setSearchActiveIndex = searchList.setActiveIndex;
  const handledSearchRequestRef = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (
      openRequest?.query === undefined
      || openRequest.id === handledSearchRequestRef.current
    ) {
      return;
    }
    handledSearchRequestRef.current = openRequest.id;
    setSearchQuery(openRequest.query);
    setOpenedSearchId(undefined);
    setSearchActiveIndex(0);
    focusSearch();
  }, [focusSearch, openRequest, setSearchActiveIndex]);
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
        || insideOpenPopup(event)
        || !searchInputRef.current
        || dialogOverSettings(searchInputRef.current)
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
      <nav ref={navRef} className="settings-nav" aria-label="Settings sections">
        {sheet ? null : (
          <header className="settings-nav__masthead">
            <BrandLockup variant="settings-nav" />
          </header>
        )}

        {/* Exit Settings — first interactive row of the nav. Plain
            text-style link (no border) per the design. The sheet closes
            from its title bar instead. */}
        {props.onClose && !sheet ? (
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
                const item = { id, label: SETTINGS_SECTION_LABELS.get(id) ?? id };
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

      {/* Right pane — its own header (breadcrumb, plus MessagingStatusBar
          outside the sheet) above the content. The header sits ONLY
          above the content area, not full-width across the window —
          same vertical-split pattern the main screen uses (Sidebar |
          ThreadView with ThreadHeader). */}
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
          {/* The sheet opens over the app, whose title bar already carries
              the messaging status; a second copy here only duplicates it. */}
          {sheet ? null : (
            <MessagingStatusBar
              desktopApi={props.desktopApi}
              onOpenActivity={onOpenActivity}
              onOpenSettings={() => openRoute("messaging")}
            />
          )}
          {sheet && props.onClose ? (
            <SettingsCloseButton onClick={() => confirmLeave(() => props.onClose?.())} />
          ) : null}
        </header>
        {props.banner}

        <div className="settings-content" ref={contentRef} onScroll={rememberScroll}>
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
                <SettingsRevealProvider claim={reveals.claim} request={reveals.request}>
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
                    onOpenWorkflows={props.onOpenWorkflows}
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
  onOpenWorkflows?: () => void;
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
    return <SavedPromptsSettings desktopApi={props.desktopApi} backends={props.cachedBackends} />;
  }

  if (props.section === "network") {
    return (
      <NetworkSettings
        saving={props.settings.saving}
        snapshot={props.snapshot}
        onClearSecret={props.settings.clearSecret}
        onReplaceSecret={props.settings.replaceSecret}
        onWriteConfig={props.settings.writeConfig}
      />
    );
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
        onOperatorRequestNoticesChange={async (operatorRequestNotices: boolean) => {
          await props.settings.writeConfig({
            general: { operatorRequestNotices },
          });
        }}
        onAutoFixReviewsChange={async (autoFixReviews: boolean) => {
          await props.settings.writeConfig({
            general: { autoFixReviews },
          });
        }}
        onFollowUpBehaviorChange={async (followUpBehavior) => {
          await props.settings.writeConfig({
            general: { followUpBehavior },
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
        onTerminalDockChange={async (terminalDock) => {
          await props.settings.writeConfig({
            general: { appearance: { terminalDock } },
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
        onObservabilityChange={async (observability) => {
          let failure: string | undefined;
          const saved = await props.settings.writeConfig({ observability }, (message) => {
            failure = message;
          });
          if (!saved && failure) throw new Error(failure);
          return saved;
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
        onCodexAgentToolsNativeIpcChange={async (enabled: boolean) => {
          await props.settings.writeConfig({
            experimental: { codexAgentToolsNativeIpc: enabled },
          });
        }}
        onResearchEnabledChange={async (enabled: boolean) => {
          await props.settings.writeConfig({ experimental: { researchEnabled: enabled } });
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
        onEditSharing={(id) => props.onOpenRoute("models", "model-providers/sharing/" + id)}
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
        onOpenWorkflows={props.onOpenWorkflows}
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
      onShowNotice={props.onShowNotice}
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
      onSaveCodexAuthOverlay={async (authOverlay) => {
        return await props.settings.writeConfig({
          models: { codex: { authOverlay } },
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
      onSaveProviderEnvOverlay={async (backendId, overlay) => {
        return await props.settings.writeConfig({ models: { providerEnvOverlays: { [backendId]: overlay } } });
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
      onSaveCodexModelProviders={async (providers, outpostModelProxies) => {
        return await props.settings.writeConfig({
          models: { codex: { providers } },
          ...(outpostModelProxies ? { federation: { outpostModelProxies } } : {}),
        });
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
      onSaveEmbeddings={async (embeddings, onError) => {
        return await props.settings.writeConfig({ models: { embeddings } }, onError);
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

/** A dialog opened over Settings owns the keyboard. The Settings sheet is
 *  itself a modal dialog, so only one that does not hold the field counts. */
/**
 * A key pressed in a popover open over Settings belongs to that popover. The
 * Messaging Routes surface picker portals a non-modal dialog to <body>; "/"
 * on its manual-entry action moved focus to the search field and left the
 * panel open over the sheet.
 */
function insideOpenPopup(event: KeyboardEvent): boolean {
  return event.target instanceof Element
    && event.target.closest(
      '[role="dialog"]:not([aria-modal="true"]),[role="menu"],[role="listbox"]',
    ) !== null;
}

function dialogOverSettings(field: HTMLElement): boolean {
  return Array.from(document.querySelectorAll("[aria-modal='true']"))
    .some((dialog) => !dialog.contains(field));
}

/** Leaves the Settings sheet. Escape and a press on the dimmed app do too. */
function SettingsCloseButton(props: { onClick: () => void }) {
  const tooltip = useViewportTooltip({ className: "viewport-tooltip" });
  const label = "Exit Settings (Esc)";
  return (
    <>
      <button
        aria-label="Exit Settings"
        className="settings-titlebar__close"
        type="button"
        onBlur={tooltip.hide}
        onClick={() => {
          tooltip.hide();
          props.onClick();
        }}
        onFocus={(event) => tooltip.show(event.currentTarget, label)}
        onMouseEnter={(event) => tooltip.show(event.currentTarget, label)}
        onMouseLeave={tooltip.hide}
      >
        <CloseIcon aria-hidden="true" size={16} />
      </button>
      {tooltip.tooltipNode}
    </>
  );
}
