import { createRoot } from "react-dom/client";
import { DESKTOP_CHAT_REPLY_COMPOSER_DEFAULT } from "@pwragent/shared/contracts/settings";
import { SettingsScreen } from "../src/renderer/src/features/settings/SettingsScreen";
import type { DesktopSettingsState } from "../src/renderer/src/features/settings/useDesktopSettings";
import "../src/renderer/src/styles/app.css";

// The real Settings screen with no settings snapshot yet: the nav is the
// surface under test, and it draws every section whether or not the panes
// have loaded.

const params = new URLSearchParams(window.location.search);
if (params.get("theme") === "light") document.documentElement.setAttribute("data-theme", "light");
document.documentElement.setAttribute("data-platform", "darwin");

const settings: DesktopSettingsState = {
  clearSecret: async () => true,
  composerImplementation: DESKTOP_CHAT_REPLY_COMPOSER_DEFAULT,
  loading: true,
  refresh: async () => undefined,
  replaceSecret: async () => true,
  saving: false,
  writeConfig: async () => true,
  writeConfigWithSnapshot: async () => undefined,
};

createRoot(document.getElementById("root")!).render(
  <SettingsScreen settings={settings} onClose={() => undefined} />,
);
