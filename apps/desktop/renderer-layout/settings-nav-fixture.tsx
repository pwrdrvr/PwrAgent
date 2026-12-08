import { createRoot } from "react-dom/client";
import { DESKTOP_CHAT_REPLY_COMPOSER_DEFAULT } from "@pwragent/shared/contracts/settings";
import type { McpConnectionStatus } from "@pwragent/shared/contracts/mcp-connections";
import { SettingsScreen, type SettingsSection } from "../src/renderer/src/features/settings/SettingsScreen";
import type { DesktopSettingsState } from "../src/renderer/src/features/settings/useDesktopSettings";
import type { DesktopApi } from "../src/renderer/src/lib/desktop-api";
import { createSettingsSnapshot } from "../src/renderer/src/test/settings-snapshot";
import "../src/renderer/src/styles/app.css";

// The real Settings screen. By default it has no settings snapshot yet: the
// nav is the surface under test, and it draws every section whether or not
// the panes have loaded. `?pane=<section>` loads a contrived snapshot so the
// panes render too, for a search result to reveal a setting in.

const params = new URLSearchParams(window.location.search);
if (params.get("theme") === "light") document.documentElement.setAttribute("data-theme", "light");
document.documentElement.setAttribute("data-platform", "darwin");
// The same platform through the bridge, so chord hints read as on a Mac.
(window as Window & { pwragent?: DesktopApi }).pwragent = { platform: "darwin" };

const pane = params.get("pane") as SettingsSection | null;
const snapshot = pane ? createSettingsSnapshot() : undefined;

const settings: DesktopSettingsState = {
  clearSecret: async () => true,
  composerImplementation: DESKTOP_CHAT_REPLY_COMPOSER_DEFAULT,
  loading: !snapshot,
  refresh: async () => undefined,
  replaceSecret: async () => true,
  saving: false,
  ...(snapshot ? { snapshot } : {}),
  writeConfig: async () => true,
  writeConfigWithSnapshot: async () => snapshot,
};

// One contrived Linear connection, so its paste switch exists to be found.
const connections: McpConnectionStatus[] = params.get("linear") === "1"
  ? [{
      id: "linear", displayName: "Linear", serverUrl: "https://mcp.linear.example/mcp",
      authMode: "oauth", kind: "remote", enabled: true, createdAt: 1, updatedAt: 1,
      configured: true, state: "ready", linearPasteImages: true,
    }]
  : [];
const desktopApi: DesktopApi = {
  platform: "darwin",
  listMcpConnections: async () => ({ connections, linearPasteImages: true }),
  listCodexMcpServers: async () => ({ codexHome: "/fixture/.codex", detail: "toolsAndAuthOnly", servers: [] }),
  setLinearPasteImages: async () => undefined,
};

// Settings fills a window-height flex parent in the app, which is what bounds
// the nav's lane; without one the lane grows to its content and never scrolls.
const root = document.getElementById("root")!;
root.style.cssText = "display: flex; height: 100vh;";
document.body.style.margin = "0";

createRoot(root).render(
  <SettingsScreen
    desktopApi={pane ? desktopApi : undefined}
    initialSection={pane ?? undefined}
    settings={settings}
    onClose={() => undefined}
  />,
);
