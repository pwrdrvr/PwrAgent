import { useEffect, useRef, useState, type CSSProperties } from "react";
import { createPortal } from "react-dom";
import { createRoot } from "react-dom/client";
import "../src/renderer/src/styles/fonts.css";
import "../src/renderer/src/styles/app.css";
import "../src/renderer/src/features/settings/api-keys-settings.css";
import { Select } from "../src/renderer/src/components/Select";
import { AppNoticeStack } from "../src/renderer/src/features/notifications/AppNoticeStack";
import {
  SettingsField,
  SettingsSection,
  SettingsSectionStack,
} from "../src/renderer/src/features/settings/SettingsLayout";
import {
  SettingsSearchField,
  SettingsSearchResults,
  useSettingsSearchListState,
} from "../src/renderer/src/features/settings/SettingsSearch";
import { SettingsSwitch } from "../src/renderer/src/features/settings/SettingsSwitch";
import type { SettingsSearchItem } from "../src/renderer/src/features/settings/settings-search";
import {
  checkInteractiveHitTests,
  checkLayoutBoxPreserved,
  checkNoHorizontalOverflow,
  type InvariantViolation,
} from "./ui-invariants";

type ShellPlatform = "darwin" | "win32";
type ShellTheme = "dark" | "light";
type ContextRailMode = "collapsed" | "open" | "pinned";
type OverlayKind =
  | "none"
  | "jump-palette"
  | "api-key-modal"
  | "get-started"
  | "codex-warning"
  | "full-access-modal"
  | "settings-confirm-modal";

type AppShellState = {
  platform: ShellPlatform;
  theme: ShellTheme;
  sidebarHidden: boolean;
  sidebarWidth: number;
  contextRailMode: ContextRailMode;
  settingsOpen: boolean;
  settingsSearchQuery: string;
  toastVisible: boolean;
  overlay: OverlayKind;
  tallApiKeyModal?: boolean;
};

type AppShellCheckReport = {
  violations: InvariantViolation[];
  checkedLanes: number;
  checkedControls: number;
  hitTestedControls: number;
};

type OverlayStackReport = {
  targetHit: boolean;
  targetHitTag: string | null;
  targetTop: number;
  targetBottom: number;
  titlebarHit: boolean | null;
  titlebarBottom: number;
  selectOptionHit: boolean | null;
  selectOptionHitTag: string | null;
};

type AppShellWorkbenchApi = {
  configure: (patch: Partial<AppShellState>) => void;
  checkShell: () => AppShellCheckReport;
  checkSettingsLayer: () => AppShellCheckReport;
  checkOverlayHit: (targetSelector: string, options?: { selectOptionSelector?: string }) => OverlayStackReport;
  injectMutant: (css: string | null) => void;
};

declare global {
  interface Window {
    appShellWorkbench?: AppShellWorkbenchApi;
  }
}

const SEARCH_ITEMS: readonly SettingsSearchItem[] = [
  {
    id: "general-theme",
    kind: "field",
    label: "Theme",
    path: ["App", "General", "Appearance"],
    keywords: ["dark mode", "light mode", "color"],
    target: { section: "general", reveal: { kind: "field", label: "Theme" } },
  },
  {
    id: "general-density",
    kind: "field",
    label: "Sidebar row density",
    path: ["App", "General", "Appearance"],
    keywords: ["compact", "minimal", "mission control"],
    target: { section: "general", reveal: { kind: "field", label: "Sidebar row density" } },
  },
  {
    id: "keyboard-find",
    kind: "field",
    label: "Search settings",
    path: ["App", "Keyboard", "Navigation"],
    keywords: ["shortcut", "hotkey", "find"],
    target: { section: "general", reveal: { kind: "field", label: "Search settings" } },
  },
];

const KEY_PROVIDER_OPTIONS = [
  { value: "openai", label: "OpenAI" },
  { value: "anthropic", label: "Anthropic" },
  { value: "google", label: "Google Gemini" },
] as const;

const DEFAULT_STATE: AppShellState = {
  platform: "darwin",
  theme: "dark",
  sidebarHidden: false,
  sidebarWidth: 280,
  contextRailMode: "collapsed",
  settingsOpen: false,
  settingsSearchQuery: "",
  toastVisible: false,
  overlay: "none",
};

function AppShellInvariantsApp() {
  const [state, setState] = useState<AppShellState>(DEFAULT_STATE);
  const [darkModeEnabled, setDarkModeEnabled] = useState(true);
  const [apiKeyProvider, setApiKeyProvider] = useState<"openai" | "anthropic" | "google">("openai");
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const mutantStyleRef = useRef<HTMLStyleElement | null>(null);

  const filteredSearch = state.settingsSearchQuery.trim()
    ? SEARCH_ITEMS.filter((item) => {
        const needle = state.settingsSearchQuery.trim().toLowerCase();
        return (
          item.label.toLowerCase().includes(needle)
          || item.path.some((segment) => segment.toLowerCase().includes(needle))
          || (item.keywords?.some((word) => word.toLowerCase().includes(needle)) ?? false)
        );
      })
    : [];
  const searchList = useSettingsSearchListState(filteredSearch);

  useEffect(() => {
    document.documentElement.dataset.platform = state.platform;
    document.documentElement.dataset.theme = state.theme;
  }, [state.platform, state.theme]);

  useEffect(() => {
    window.appShellWorkbench = {
      configure: (patch) => {
        setState((previous) => ({ ...previous, ...patch }));
      },
      checkShell: () => {
        const shell = document.querySelector<HTMLElement>(".app-shell");
        if (!shell) {
          return { violations: [], checkedLanes: 0, checkedControls: 0, hitTestedControls: 0 };
        }
        const violations: InvariantViolation[] = [];
        const overflow = checkNoHorizontalOverflow(shell, {
          surface: "app-shell",
        });
        violations.push(...overflow.violations);
        const hits = checkInteractiveHitTests(shell, {
          surface: "app-shell",
          selector: ".thread-header button, .context-rail__tab",
        });
        violations.push(...hits.violations);
        violations.push(
          ...checkLayoutBoxPreserved([
            {
              surface: "app-shell",
              selector: "[data-testid=thread-view-primary]",
              minWidth: 220,
              minHeight: 200,
            },
          ]),
        );
        return {
          violations,
          checkedLanes: overflow.checkedLanes,
          checkedControls: overflow.checkedControls,
          hitTestedControls: hits.checked,
        };
      },
      checkSettingsLayer: () => {
        const layer = document.querySelector<HTMLElement>(".app-shell__settings-layer");
        if (!layer) {
          return { violations: [], checkedLanes: 0, checkedControls: 0, hitTestedControls: 0 };
        }
        const violations: InvariantViolation[] = [];
        const overflow = checkNoHorizontalOverflow(layer, {
          surface: "settings-layer",
        });
        violations.push(...overflow.violations);
        const hits = checkInteractiveHitTests(layer, {
          surface: "settings-layer",
          selector:
            ".settings-titlebar button, .settings-search__input, .settings-search__clear, .settings-content button",
        });
        violations.push(...hits.violations);
        return {
          violations,
          checkedLanes: overflow.checkedLanes,
          checkedControls: overflow.checkedControls,
          hitTestedControls: hits.checked,
        };
      },
      checkOverlayHit: (targetSelector, options) => {
        const target = document.querySelector<HTMLElement>(targetSelector);
        const targetRect = target?.getBoundingClientRect();
        const targetCenterHit = target && targetRect
          ? document.elementFromPoint(
              targetRect.left + targetRect.width / 2,
              targetRect.top + targetRect.height / 2,
            )
          : null;
        const targetHit = Boolean(
          target && targetCenterHit && (targetCenterHit === target || target.contains(targetCenterHit)),
        );
        const titlebarButton = document.querySelector<HTMLElement>(".app-titlebar__control--close");
        const titlebar = document.querySelector<HTMLElement>(".app-titlebar");
        const titlebarRect = titlebar?.getBoundingClientRect();
        let titlebarHit: boolean | null = null;
        if (titlebarButton) {
          const btnRect = titlebarButton.getBoundingClientRect();
          const hit = document.elementFromPoint(
            btnRect.left + btnRect.width / 2,
            btnRect.top + btnRect.height / 2,
          );
          titlebarHit = Boolean(hit && (hit === titlebarButton || titlebarButton.contains(hit)));
        }
        let selectOptionHit: boolean | null = null;
        let selectOptionHitTag: string | null = null;
        if (options?.selectOptionSelector) {
          const option = document.querySelector<HTMLElement>(options.selectOptionSelector);
          const optRect = option?.getBoundingClientRect();
          const hit = option && optRect
            ? document.elementFromPoint(
                optRect.left + optRect.width / 2,
                optRect.top + optRect.height / 2,
              )
            : null;
          selectOptionHit = Boolean(option && hit && (hit === option || option.contains(hit)));
          selectOptionHitTag = hit ? `${hit.tagName.toLowerCase()}.${[...hit.classList].join(".")}` : null;
        }
        return {
          targetHit,
          targetHitTag: targetCenterHit
            ? `${targetCenterHit.tagName.toLowerCase()}.${[...targetCenterHit.classList].join(".")}`
            : null,
          targetTop: targetRect?.top ?? -1,
          targetBottom: targetRect?.bottom ?? -1,
          titlebarHit,
          titlebarBottom: titlebarRect?.bottom ?? 0,
          selectOptionHit,
          selectOptionHitTag,
        };
      },
      injectMutant: (css) => {
        if (!css) {
          mutantStyleRef.current?.remove();
          mutantStyleRef.current = null;
          return;
        }
        if (!mutantStyleRef.current) {
          mutantStyleRef.current = document.createElement("style");
          document.head.append(mutantStyleRef.current);
        }
        mutantStyleRef.current.textContent = css;
      },
    };
    return () => {
      delete window.appShellWorkbench;
      mutantStyleRef.current?.remove();
      mutantStyleRef.current = null;
    };
  }, []);

  const railPinned = state.contextRailMode === "pinned";
  const railOpen = state.contextRailMode === "open" || railPinned;

  return (
    <>
      {state.platform === "win32" ? (
        <div className="app-titlebar" data-testid="app-titlebar">
          <div className="app-titlebar__left">
            <p className="app-titlebar__brand">
              Pwr<span className="app-titlebar__brand-accent">Agent</span>
            </p>
          </div>
          <div className="app-titlebar__spacer" />
          <div className="app-titlebar__controls">
            <button
              aria-label="Close window"
              className="app-titlebar__control app-titlebar__control--close"
              type="button"
            >
              ×
            </button>
          </div>
        </div>
      ) : null}

      <div
        className="app-shell"
        data-sidebar-hidden={state.sidebarHidden ? "true" : undefined}
        style={{ "--sidebar-width": `${state.sidebarWidth}px` } as CSSProperties}
      >
        <aside aria-label="Threads" className="sidebar" inert={state.settingsOpen || undefined}>
          <div className="sidebar__masthead">
            <span className="sidebar__brand">PwrAgent</span>
            <button
              aria-label="Open Settings"
              className="button button--ghost"
              type="button"
              onClick={() => setState((prev) => ({ ...prev, settingsOpen: true }))}
            >
              Settings
            </button>
          </div>
        </aside>

        <main className="app-main" inert={state.settingsOpen || undefined}>
          <section aria-label="Active thread" className="thread-view">
            <header className="thread-header">
              <div className="thread-header__top">
                {state.sidebarHidden ? (
                  <div className="thread-header__masthead">
                    <span className="sidebar__brand">PwrAgent</span>
                    <div className="masthead-actions">
                      <button
                        aria-label="Show sidebar"
                        className="button button--ghost"
                        type="button"
                        onClick={() => setState((prev) => ({ ...prev, sidebarHidden: false }))}
                      >
                        Show sidebar
                      </button>
                    </div>
                  </div>
                ) : null}
                <div className="thread-header__main">
                  <div className="thread-header__eyebrow-row">
                    <h1 className="thread-header__compact-title">App shell responsive layout fixture</h1>
                  </div>
                </div>
                <div className="thread-header__chrome">
                  <button
                    aria-label={state.sidebarHidden ? "Show sidebar panel" : "Hide sidebar panel"}
                    className="button button--ghost"
                    type="button"
                    onClick={() => setState((prev) => ({ ...prev, sidebarHidden: !prev.sidebarHidden }))}
                  >
                    Sidebar
                  </button>
                  <button
                    aria-label={railPinned ? "Unpin context rail" : "Pin context rail"}
                    className="button button--ghost"
                    type="button"
                    onClick={() =>
                      setState((prev) => ({
                        ...prev,
                        contextRailMode: prev.contextRailMode === "pinned" ? "collapsed" : "pinned",
                      }))}
                  >
                    Rail
                  </button>
                </div>
              </div>
            </header>

            <div
              className={`thread-view__layout${railPinned ? " has-pinned-context-rail" : ""}`}
            >
              <div className="thread-view__primary" data-testid="thread-view-primary">
                <div className="transcript-list" style={{ flex: 1, overflowY: "auto", overflowX: "hidden" }}>
                  <p style={{ padding: 16, margin: 0 }}>
                    Primary transcript and composer lane inside responsive App shell.
                  </p>
                </div>
              </div>

              <aside
                aria-label="Thread context"
                className={`context-rail${railOpen ? " is-open" : ""}${railPinned ? " is-pinned" : ""}`}
              >
                <div className="context-rail__spine">
                  <div aria-label="Context panels" className="context-rail__tablist" role="tablist">
                    <button
                      aria-label="Details"
                      aria-selected={railOpen}
                      className="context-rail__tab"
                      role="tab"
                      type="button"
                    >
                      i
                    </button>
                    <button
                      aria-label="To-dos"
                      aria-selected={false}
                      className="context-rail__tab"
                      role="tab"
                      type="button"
                    >
                      T
                    </button>
                  </div>
                </div>
                {railOpen ? (
                  <div className="context-panel" data-testid="context-rail-panel" role="tabpanel">
                    <div className="context-panel__inner">
                      <div className="context-panel__scroll">
                        <section className="context-panel__section">
                          <h2>Details</h2>
                          <p>
                            Context rail panel content inside responsive shell.
                          </p>
                        </section>
                      </div>
                    </div>
                  </div>
                ) : null}
              </aside>
            </div>
          </section>
        </main>

        {state.settingsOpen ? (
          <div className="app-shell__settings-layer" data-testid="settings-layer" tabIndex={-1}>
            <div className="settings-screen">
              <nav aria-label="Settings sections" className="settings-nav">
                <div className="settings-nav__masthead">
                  <span className="settings-nav__brand">PwrAgent</span>
                </div>
                <button
                  className="settings-nav__exit"
                  type="button"
                  onClick={() => setState((prev) => ({ ...prev, settingsOpen: false }))}
                >
                  Exit Settings
                </button>
                <SettingsSearchField
                  ref={searchInputRef}
                  activeOptionId={searchList.activeOptionId}
                  expanded={state.settingsSearchQuery.trim().length > 0 && filteredSearch.length > 0}
                  listboxId={searchList.listboxId}
                  query={state.settingsSearchQuery}
                  onKeyDown={(event) => {
                    if (event.key === "ArrowDown") {
                      event.preventDefault();
                      searchList.move(1);
                    } else if (event.key === "ArrowUp") {
                      event.preventDefault();
                      searchList.move(-1);
                    } else if (event.key === "Escape" && state.settingsSearchQuery) {
                      event.preventDefault();
                      setState((prev) => ({ ...prev, settingsSearchQuery: "" }));
                    }
                  }}
                  onQueryChange={(query) => {
                    searchList.reset();
                    setState((prev) => ({ ...prev, settingsSearchQuery: query }));
                  }}
                />
                {state.settingsSearchQuery.trim() ? (
                  <SettingsSearchResults
                    activeIndex={searchList.activeIndex}
                    listboxId={searchList.listboxId}
                    openedId={undefined}
                    query={state.settingsSearchQuery}
                    results={filteredSearch}
                    total={filteredSearch.length}
                    onActiveIndexChange={searchList.setActiveIndex}
                    onOpen={() => undefined}
                  />
                ) : (
                  <div className="settings-nav__sections">
                    <button aria-current="page" className="settings-nav__button is-active" type="button">
                      General
                    </button>
                    <button className="settings-nav__button" type="button">
                      Keyboard
                    </button>
                    <button className="settings-nav__button" type="button">
                      AI Providers
                    </button>
                  </div>
                )}
              </nav>

              <div className="settings-main">
                <header className="settings-titlebar">
                  <div className="settings-titlebar__breadcrumb">
                    <span className="settings-titlebar__eyebrow">Settings</span>
                    <span aria-hidden="true" className="settings-titlebar__separator">/</span>
                    <span>General</span>
                  </div>
                  <div className="settings-titlebar__spacer" />
                  <button
                    className="button button--secondary"
                    type="button"
                    onClick={() => setState((prev) => ({ ...prev, overlay: "api-key-modal" }))}
                  >
                    Add API key
                  </button>
                </header>

                <div className="settings-content">
                  <SettingsSectionStack aria-label="General settings" paneId="general">
                    <SettingsSection eyebrow="App" sectionId="appearance" title="Appearance">
                      <SettingsField
                        layout="trailing"
                        control={(
                          <SettingsSwitch
                            checked={darkModeEnabled}
                            label="Dark mode"
                            onChange={setDarkModeEnabled}
                          />
                        )}
                        label="Dark mode"
                        sub="Match the dark workbench theme across every window."
                      />
                      <SettingsField
                        layout="trailing"
                        control={(
                          <Select
                            aria-label="Default provider"
                            options={KEY_PROVIDER_OPTIONS}
                            value={apiKeyProvider}
                            onChange={setApiKeyProvider}
                          />
                        )}
                        label="Default provider"
                        sub="Used when opening a new thread."
                      />
                    </SettingsSection>
                  </SettingsSectionStack>
                </div>
              </div>
            </div>
          </div>
        ) : null}

        {state.overlay === "codex-warning" ? (
          <div
            className="codex-config-warning-banner"
            data-testid="codex-warning-banner"
            role="alert"
          >
            <div className="codex-config-warning-banner__content">
              <p className="codex-config-warning-banner__eyebrow">Codex config warning</p>
              <p className="codex-config-warning-banner__message">
                A profile configuration override needs review.
              </p>
            </div>
            <div className="codex-config-warning-banner__actions">
              <button
                className="button button--primary"
                data-testid="codex-warning-dismiss"
                type="button"
                onClick={() => setState((prev) => ({ ...prev, overlay: "none" }))}
              >
                Dismiss warning
              </button>
            </div>
          </div>
        ) : null}

        {state.overlay === "get-started" ? (
          <div
            aria-label="Get started"
            aria-modal="true"
            className="get-started-overlay"
            data-testid="get-started-overlay"
            role="dialog"
            tabIndex={-1}
          >
            <div className="get-started-overlay__scrim" />
            <div
              className="settings-confirm-dialog"
              style={{ position: "relative", zIndex: 1 }}
            >
              <h2>Get started with PwrAgent</h2>
              <p>Connect your first coding agent.</p>
              <button
                className="button button--primary"
                data-testid="get-started-continue"
                type="button"
                onClick={() => setState((prev) => ({ ...prev, overlay: "none" }))}
              >
                Continue
              </button>
            </div>
          </div>
        ) : null}

        {state.toastVisible ? (
          <AppNoticeStack
            durableNotices={[
              {
                id: "notice-1",
                title: "Profile updated",
                message: "Saved configuration changes.",
                tone: "neutral",
              },
            ]}
            onDismissDurable={() => setState((prev) => ({ ...prev, toastVisible: false }))}
          />
        ) : null}
      </div>

      {state.overlay === "jump-palette"
        ? createPortal(
            <div
              aria-label="Jump to thread"
              aria-modal="true"
              className="jump-palette"
              data-testid="jump-palette-overlay"
              role="dialog"
            >
              <div className="jump-palette__panel">
                <div style={{ padding: 14, display: "flex", gap: 8, alignItems: "center" }}>
                  <input
                    aria-label="Jump to thread"
                    className="settings-input"
                    data-testid="jump-palette-input"
                    placeholder="Jump to thread…"
                    type="text"
                  />
                  <button
                    className="button button--secondary"
                    data-testid="jump-palette-close"
                    type="button"
                    onClick={() => setState((prev) => ({ ...prev, overlay: "none" }))}
                  >
                    Close
                  </button>
                </div>
              </div>
            </div>,
            document.body,
          )
        : null}

      {state.overlay === "api-key-modal"
        ? createPortal(
            <div
              className="subagent-modal api-key-modal-overlay"
              data-testid="api-key-modal-overlay"
              role="presentation"
            >
              <div
                aria-labelledby="fixture-api-key-title"
                aria-modal="true"
                className="subagent-modal__content api-key-modal"
                data-testid="api-key-modal-dialog"
                role="dialog"
                tabIndex={-1}
              >
                <div className="subagent-modal__head">
                  <div className="subagent-modal__identity">
                    <h2 className="subagent-modal__title" id="fixture-api-key-title">Add API key</h2>
                  </div>
                </div>
                <div className="subagent-modal__body" style={{ padding: 16 }}>
                  <div className="api-key-form">
                    <div className="api-key-form__field">
                      <label htmlFor="fixture-api-key-provider">Provider</label>
                      <Select
                        id="fixture-api-key-provider"
                        options={KEY_PROVIDER_OPTIONS}
                        value={apiKeyProvider}
                        onChange={setApiKeyProvider}
                      />
                    </div>
                    {state.tallApiKeyModal ? (
                      <div style={{ minHeight: 720 }}>
                        Tall API key form fields that should scroll within the bounded modal box.
                      </div>
                    ) : null}
                  </div>
                </div>
              </div>
            </div>,
            document.body,
          )
        : null}

      {state.overlay === "full-access-modal"
        ? createPortal(
            <div className="full-access-warning-modal" data-testid="full-access-modal">
              <div
                aria-labelledby="fixture-full-access-title"
                aria-modal="true"
                className="full-access-warning-dialog"
                role="dialog"
              >
                <h2 id="fixture-full-access-title">Enable Full Access?</h2>
                <button
                  className="button button--primary"
                  data-testid="full-access-confirm"
                  type="button"
                  onClick={() => setState((prev) => ({ ...prev, overlay: "none" }))}
                >
                  Confirm Full Access
                </button>
              </div>
            </div>,
            document.body,
          )
        : null}

      {state.overlay === "settings-confirm-modal"
        ? createPortal(
            <div
              className="settings-confirm-modal"
              data-testid="settings-confirm-modal"
              role="presentation"
            >
              <div
                aria-labelledby="fixture-confirm-title"
                aria-modal="true"
                className="settings-confirm-dialog"
                role="dialog"
              >
                <h2 id="fixture-confirm-title">Confirm change</h2>
                <button
                  className="button button--primary"
                  data-testid="settings-confirm-ok"
                  type="button"
                  onClick={() => setState((prev) => ({ ...prev, overlay: "none" }))}
                >
                  Confirm
                </button>
              </div>
            </div>,
            document.body,
          )
        : null}
    </>
  );
}

createRoot(document.getElementById("root")!).render(<AppShellInvariantsApp />);
