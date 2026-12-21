import "@testing-library/jest-dom/vitest";
import fs from "node:fs";
import path from "node:path";
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { DESKTOP_CHAT_REPLY_COMPOSER_DEFAULT } from "@pwragent/shared/contracts/settings";
import type { DesktopApi } from "../../../lib/desktop-api";
import { SettingsScreen, type SettingsSection } from "../SettingsScreen";
import { SETTINGS_SEARCH_INDEX } from "../settings-search-index.generated";
import { createSettingsSnapshot } from "../../../test/settings-snapshot";
import type { DesktopSettingsState } from "../useDesktopSettings";

// The index is read from source, so it can file a setting on a page that
// never renders it (the decision-model pages once indexed onto the AI
// Providers hub). This renders every page the index names, with the shared
// default snapshot, and checks each entry is on it.
//
// Some settings show only in other states (a signed-in connection, a loaded
// catalog). Those are in the baseline beside this file: a setting that newly
// fails to render fails here, and so does a baseline line that now renders.
// After checking a change is intended, rewrite the baseline with
// UPDATE_SETTINGS_SEARCH_RENDER_BASELINE=1. A setting that needs a state
// first should also say so with `searchRequires`.

const BASELINE_PATH = path.join(__dirname, "settings-search-render-baseline.json");

afterEach(() => {
  cleanup();
});

function settingsState(): DesktopSettingsState {
  const snapshot = createSettingsSnapshot();
  return {
    clearSecret: async () => true,
    composerImplementation: DESKTOP_CHAT_REPLY_COMPOSER_DEFAULT,
    loading: false,
    refresh: async () => undefined,
    replaceSecret: async () => true,
    saving: false,
    snapshot,
    writeConfig: async () => true,
    writeConfigWithSnapshot: async () => snapshot,
  };
}

/** What a page shows that the index can name: field labels, standalone
 *  switches, and card titles. */
function renderedNames(content: Element): Set<string> {
  return new Set([
    ...[...content.querySelectorAll(".settings-field__title > span:first-child")].map((element) => element.textContent ?? ""),
    ...[...content.querySelectorAll("[role='switch'][aria-label]")].map((element) => element.getAttribute("aria-label") ?? ""),
    ...[...content.querySelectorAll(".settings-panel h2")].map((element) => element.textContent ?? ""),
  ]);
}

it("finds every indexed setting on the page the index sends it to, or in the baseline", async () => {
  // Every agent's page (`*`) needs the agent catalog, which this does not load.
  const routes = new Map<string, { section: SettingsSection; page?: string }>();
  for (const entry of SETTINGS_SEARCH_INDEX) {
    if (entry.page === "*") continue;
    routes.set(`${entry.section}${entry.page ? `/${entry.page}` : ""}`, { section: entry.section, page: entry.page });
  }

  // The local app supplies workflow navigation and routing even with no
  // configured rules. Exercise the indexed controls in that empty state.
  const desktopApi: Partial<DesktopApi> = { factoryRouting: async () => ({ rules: [] }) };
  const missing: Record<string, string[]> = {};
  for (const [key, route] of [...routes].sort(([left], [right]) => (left < right ? -1 : 1))) {
    const screen = (api: Partial<DesktopApi>) => (
      <SettingsScreen
        initialSection={route.section}
        initialSubsection={route.page}
        settings={settingsState()}
        desktopApi={api as DesktopApi}
        onOpenWorkflows={() => undefined}
        onClose={() => undefined}
      />
    );
    const { container, unmount, rerender } = render(screen(desktopApi));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const names = renderedNames(container.querySelector(".settings-content")!);
    const collectWith = async (overrides: Partial<DesktopApi>) => {
      rerender(screen({ ...desktopApi, ...overrides }));
      await act(async () => {});
      for (const label of renderedNames(container.querySelector(".settings-content")!)) names.add(label);
    };
    if (route.section === "saved-prompts") {
      // Both the legacy Stock prompts and the local Workflow prompts route
      // share a section anchor. Collect labels from each actual branch.
      await collectWith({ factoryPrompt: async () => ({ prompts: [], unreadable: 0 }) });
    }
    if (route.section === "federation") {
      // The Access switch and sign-in list appear after the gateway status
      // read. Keep the initial setup fields and exercise the published card too.
      await collectWith({
        readFederationHealth: async () => ({
          health: {
            enabled: true, role: "client", status: "disconnected", peers: [],
            gatewayProtocol: { state: "native_unavailable", refusal: "migration_pinned" },
          },
        }),
        configureFederationCloudflare: async () => ({
          phase: "Published",
          gate: "oauth",
          hostname: "connect.example.com",
          connected: false,
          connectorInstalled: true,
          connectorRunning: true,
          clients: [],
        }),
      });
    }
    const absent = SETTINGS_SEARCH_INDEX
      .filter((entry) => `${entry.section}${entry.page ? `/${entry.page}` : ""}` === key && !names.has(entry.label))
      .map((entry) => entry.label);
    if (absent.length > 0) missing[key] = [...new Set(absent)].sort();
    unmount();
  }

  if (process.env.UPDATE_SETTINGS_SEARCH_RENDER_BASELINE === "1") {
    fs.writeFileSync(BASELINE_PATH, `${JSON.stringify(missing, null, 2)}\n`);
  }
  const baseline = JSON.parse(fs.readFileSync(BASELINE_PATH, "utf8")) as Record<string, string[]>;
  const newlyMissing = Object.fromEntries(Object.entries(missing)
    .map(([key, labels]) => [key, labels.filter((label) => !baseline[key]?.includes(label))])
    .filter(([, labels]) => labels.length > 0));
  const nowRendered = Object.fromEntries(Object.entries(baseline)
    .map(([key, labels]) => [key, labels.filter((label) => !missing[key]?.includes(label))])
    .filter(([, labels]) => labels.length > 0));
  expect(newlyMissing, "indexed settings that do not render on their page").toEqual({});
  expect(nowRendered, "baseline lines that now render: rewrite the baseline").toEqual({});
}, 60_000);
