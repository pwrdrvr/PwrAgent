import "@testing-library/jest-dom/vitest";
import axe from "axe-core";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { useRef, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppUpdateCheckResult, AppUpdateStatus } from "../../../../shared/app-metadata";
import { CodexConfigWarningBanner } from "../../features/codex-config/CodexConfigWarningBanner";
import { AppNoticeStack } from "../../features/notifications/AppNoticeStack";
import { placeToastStack } from "../../features/notifications/toast-stack-placement";
import {
  SettingsSearchField,
  SettingsSearchResults,
  useSettingsSearchListState,
} from "../../features/settings/SettingsSearch";
import type { SettingsSearchItem } from "../../features/settings/settings-search";
import { AppUpdateBanner } from "../../features/update/AppUpdateBanner";
import { createUpdatesStore } from "../../features/update/updates-store";
import type { DesktopApi } from "../../lib/desktop-api";
import {
  checkLabelContentNameMatch,
  checkNoNestedInteractive,
} from "../ui-interaction-invariants";

afterEach(cleanup);

const APP_CSS_PATH = resolve(import.meta.dirname, "../../styles/app.css");
const API_KEYS_CSS_PATH = resolve(import.meta.dirname, "../../features/settings/api-keys-settings.css");

function readZIndex(css: string, selector: string): number {
  const withoutComments = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(`(?:^|\\n)${escaped}\\s*\\{[^}]*?z-index:\\s*(\\d+)`, "m");
  const match = withoutComments.match(pattern);
  if (!match) {
    throw new Error(`Could not find z-index for selector "${selector}"`);
  }
  return Number(match[1]);
}

const SEARCH_ITEMS: readonly SettingsSearchItem[] = [
  {
    id: "general-theme",
    kind: "field",
    label: "Theme",
    path: ["App", "General", "Appearance"],
    keywords: ["dark mode"],
    target: { section: "general", reveal: { kind: "field", label: "Theme" } },
  },
  {
    id: "keyboard-find",
    kind: "field",
    label: "Search settings",
    path: ["App", "Keyboard", "Navigation"],
    keywords: ["shortcut"],
    target: { section: "general", reveal: { kind: "field", label: "Search settings" } },
  },
];

function SettingsSearchHarness() {
  const [query, setQuery] = useState("");
  const inputRef = useRef<HTMLInputElement | null>(null);
  const results = query.trim()
    ? SEARCH_ITEMS.filter((item) =>
        item.label.toLowerCase().includes(query.trim().toLowerCase())
        || (item.keywords?.some((word) => word.toLowerCase().includes(query.trim().toLowerCase())) ?? false))
    : [];
  const list = useSettingsSearchListState(results);
  return (
    <div>
      <SettingsSearchField
        ref={inputRef}
        activeOptionId={list.activeOptionId}
        expanded={query.trim().length > 0 && results.length > 0}
        listboxId={list.listboxId}
        query={query}
        onKeyDown={(event) => {
          if (event.key === "ArrowDown") {
            event.preventDefault();
            list.move(1);
          } else if (event.key === "Escape" && query) {
            event.preventDefault();
            setQuery("");
          }
        }}
        onQueryChange={(next) => {
          list.reset();
          setQuery(next);
        }}
      />
      {query.trim() ? (
        <SettingsSearchResults
          activeIndex={list.activeIndex}
          listboxId={list.listboxId}
          openedId={undefined}
          query={query}
          results={results}
          total={results.length}
          onActiveIndexChange={list.setActiveIndex}
          onOpen={() => undefined}
        />
      ) : null}
    </div>
  );
}

describe("App shell overlay stacking CSS contract", () => {
  it("preserves full-window overlay z-index ordering across Settings, modals, titlebar, notices, and Select popovers", () => {
    const appCss = readFileSync(APP_CSS_PATH, "utf8");
    const apiKeysCss = readFileSync(API_KEYS_CSS_PATH, "utf8");

    const contextRailPinned = readZIndex(appCss, ".context-rail.is-pinned");
    const contextRailOpen = readZIndex(appCss, ".context-rail.is-open");
    const settingsLayer = readZIndex(appCss, ".app-shell__settings-layer");
    const apiKeyModal = readZIndex(apiKeysCss, ".api-key-modal-overlay");
    const getStarted = readZIndex(appCss, ".get-started-overlay");
    const fullAccessModal = readZIndex(appCss, ".full-access-warning-modal");
    const settingsConfirmModal = readZIndex(appCss, ".settings-confirm-modal");
    const appTitlebar = readZIndex(appCss, ".app-titlebar");
    const toastStack = readZIndex(appCss, ".app-toast-stack");
    const codexWarning = readZIndex(appCss, ".codex-config-warning-banner");
    const jumpPalette = readZIndex(appCss, ".jump-palette");
    const selectListbox = readZIndex(appCss, ".select-listbox");

    // Context rail stays below full-window Settings/Automations overlay.
    expect(contextRailPinned).toBeLessThan(contextRailOpen);
    expect(contextRailOpen).toBeLessThan(settingsLayer);

    // Modals triggered over Settings/Automations must clear Settings layer
    // while staying below the Windows/Linux titlebar, tooltips/notices, and Select popovers.
    for (const modalZ of [apiKeyModal, getStarted, fullAccessModal, settingsConfirmModal]) {
      expect(modalZ).toBeGreaterThan(settingsLayer);
      expect(modalZ).toBeLessThan(appTitlebar);
      expect(modalZ).toBeLessThan(selectListbox);
    }

    // App-level notices and global jump palette clear Settings layer and modals,
    // and Select listboxes remain on top of modals and Settings.
    expect(toastStack).toBeGreaterThan(settingsLayer);
    expect(codexWarning).toBeGreaterThan(settingsLayer);
    expect(jumpPalette).toBeGreaterThan(settingsLayer);
    expect(selectListbox).toBeGreaterThan(apiKeyModal);
  });
});

describe("App shell overlay interaction & accessibility invariants", () => {
  it("SettingsSearch holds WCAG 2.5.3, non-nested interactive, Escape clear, and clear-button focus restoration", () => {
    const { container } = render(<SettingsSearchHarness />);
    const input = screen.getByRole("combobox", { name: "Search settings" });
    expect(checkLabelContentNameMatch(container)).toEqual([]);
    expect(checkNoNestedInteractive(container)).toEqual([]);

    fireEvent.change(input, { target: { value: "e" } });
    expect(screen.getByRole("listbox", { name: "Settings search results" })).toBeInTheDocument();
    expect(checkLabelContentNameMatch(container)).toEqual([]);
    expect(checkNoNestedInteractive(container)).toEqual([]);

    const clear = screen.getByRole("button", { name: "Clear search" });
    fireEvent.click(clear);
    expect(input).toHaveValue("");
    expect(document.activeElement).toBe(input);

    fireEvent.change(input, { target: { value: "theme" } });
    fireEvent.keyDown(input, { key: "Escape" });
    expect(input).toHaveValue("");
  });

  it("AppNoticeStack holds WCAG 2.5.3 and non-nested interactive across durable and transient notices", () => {
    const onDismissDurable = vi.fn();
    const { container } = render(
      <AppNoticeStack
        durableNotices={[
          {
            id: "d1",
            title: "Peer reconnected",
            message: "Remote workspace is reachable again.",
            tone: "neutral",
          },
          {
            id: "d2",
            title: "Update ready",
            message: "Restart to apply the downloaded build.",
            tone: "neutral",
          },
        ]}
        transientNotices={[
          {
            notice: {
              id: "t1",
              title: "Thread archived",
              message: "Moved to Archived Threads.",
              tone: "neutral",
            },
            onDismiss: vi.fn(),
          },
        ]}
        onDismissDurable={onDismissDurable}
      />,
    );

    expect(checkLabelContentNameMatch(container)).toEqual([]);
    expect(checkNoNestedInteractive(container)).toEqual([]);
  });

  it("AppNoticeToast, CodexConfigWarningBanner, and AppUpdateBanner (progress + offered) pass axe aria-allowed-role", async () => {
    const assertAllowedRoles = async (root: HTMLElement, label: string) => {
      const results = await axe.run(root, {
        runOnly: ["aria-prohibited-attr", "aria-allowed-role"],
      });
      expect(results.violations, `${label} axe violations`).toEqual([]);
      expect(results.incomplete, `${label} axe incomplete`).toEqual([]);
      expect(
        results.passes.some((entry) => entry.id === "aria-allowed-role"),
        `${label} must exercise aria-allowed-role`,
      ).toBe(true);
    };

    const noticeView = render(
      <AppNoticeStack
        durableNotices={[
          {
            id: "role-check-toast",
            title: "Profile updated",
            message: "Saved configuration changes.",
            tone: "neutral",
          },
        ]}
        onDismissDurable={vi.fn()}
      />,
    );
    expect(within(noticeView.container).getByRole("status")).toHaveTextContent("Profile updated");
    await assertAllowedRoles(noticeView.container, "AppNoticeToast");
    noticeView.unmount();

    const warningEvent: AgentEvent = {
      backend: "codex",
      notification: {
        method: "configWarning",
        params: {
          summary: "Unsupported config setting",
          details: null,
          trustedProjectPath: "/repo",
          configPath: "/repo/.codex/config.toml",
        },
      },
    };
    const warningView = render(
      <CodexConfigWarningBanner
        desktopApi={{ getLatestCodexConfigWarning: vi.fn(async () => ({ event: warningEvent })) }}
        preferencesLoaded
      />,
    );
    expect(await within(warningView.container).findByRole("alert")).toHaveTextContent("Unsupported config setting");
    await assertAllowedRoles(warningView.container, "CodexConfigWarningBanner");
    warningView.unmount();

    const renderUpdateBranch = async (status: AppUpdateStatus) => {
      let emitStatus: ((next: AppUpdateStatus) => void) | undefined;
      let emitResult: ((next: AppUpdateCheckResult) => void) | undefined;
      const snapshot = Promise.withResolvers<AppUpdateStatus>();
      const desktopApi = {
        readAppUpdateStatus: vi.fn(() => snapshot.promise),
        onAppUpdateStatus: vi.fn((cb: (next: AppUpdateStatus) => void) => {
          emitStatus = cb;
          return vi.fn();
        }),
        onAppUpdateCheckResult: vi.fn((cb: (next: AppUpdateCheckResult) => void) => {
          emitResult = cb;
          return vi.fn();
        }),
        cancelAppUpdateDownload: vi.fn(async () => ({ canceled: true })),
        installAppUpdate: vi.fn(async () => ({ status: "restarting" as const })),
      } satisfies DesktopApi;
      const view = render(
        <AppUpdateBanner
          desktopApi={desktopApi}
          showNotice={vi.fn()}
          dismissNotice={vi.fn()}
          updates={createUpdatesStore()}
        />,
      );
      // Flush the snapshot and its follow-up effects before inspecting the banner.
      await act(async () => {
        snapshot.resolve(status);
      });
      return {
        view,
        desktopApi,
        emitStatus: (next: AppUpdateStatus) => emitStatus?.(next),
        emitResult: (next: AppUpdateCheckResult) => emitResult?.(next),
      };
    };

    const progress = await renderUpdateBranch({ status: "idle" });
    expect(progress.desktopApi.onAppUpdateCheckResult).toHaveBeenCalledTimes(1);
    act(() => {
      progress.emitResult({ status: "checking" });
      progress.emitStatus({ status: "downloading", version: "1.2.3", percent: 42 });
    });
    expect(within(progress.view.container).getByRole("status")).toBeInTheDocument();
    expect(progress.view.container.querySelector(".app-update-banner--progress")).not.toBeNull();
    await assertAllowedRoles(progress.view.container, "AppUpdateBanner (progress)");
    progress.view.unmount();

    const offered = await renderUpdateBranch({ status: "downloaded", version: "1.2.3" });
    // The offer is the card's once the operator checks from the menu.
    act(() => offered.emitResult({ status: "checking" }));
    expect(within(offered.view.container).getByRole("status")).toHaveTextContent("Restart to update to v1.2.3.");
    await assertAllowedRoles(offered.view.container, "AppUpdateBanner (offered)");
    offered.view.unmount();
  });

  it("placeToastStack moves off a completely obscured keyboard-focused control and clears the chrome band (WCAG 2.4.11)", () => {
    // Control tucked into bottom-left under the default bottom toast stack.
    expect(
      placeToastStack({
        current: "bottom",
        focused: { left: 24, top: 690, right: 160, bottom: 722 },
        stack: { left: 16, right: 396, height: 88 },
        viewportHeight: 760,
        edge: 16,
        lift: 0,
        chromeBand: 40,
      }),
    ).toBe("top");

    // Control tucked under the top placement moves the stack back to bottom.
    expect(
      placeToastStack({
        current: "top",
        focused: { left: 24, top: 64, right: 160, bottom: 96 },
        stack: { left: 16, right: 396, height: 88 },
        viewportHeight: 760,
        edge: 16,
        lift: 0,
        chromeBand: 40,
      }),
    ).toBe("bottom");

    // Partially visible control does not cause jarring stack jumps.
    expect(
      placeToastStack({
        current: "bottom",
        focused: { left: 24, top: 640, right: 440, bottom: 722 },
        stack: { left: 16, right: 396, height: 88 },
        viewportHeight: 760,
        edge: 16,
        lift: 0,
        chromeBand: 40,
      }),
    ).toBe("bottom");
  });
});
