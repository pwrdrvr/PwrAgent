import { FORGE_KINDS, FORGE_PRODUCTS } from "@pwragent/shared/forge-product";
import type { AcpAgentSettingsEntry } from "@pwragent/shared/contracts/backend";
import type { DesktopSettingsSnapshot } from "@pwragent/shared/contracts/settings";
import { formatMessagingPlatformName } from "../../lib/messaging-platform-branding";
import { modelServiceEntries, providerKindLabel, THIRD_PARTY_MODELS } from "./provider-kinds";
import { displayOrderedAcpEntries } from "./useAcpAgentCatalog";

/**
 * Settings' sections and pages: what the nav lists and what search can open.
 * The Settings screen and the jump palette's Settings results both read it,
 * so it imports no pane: the palette loads it without loading Settings.
 */

export type SettingsSection =
  | "general"
  | "keyboard"
  | "saved-prompts"
  | "updates"
  | "network"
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

export const SETTINGS_SECTIONS: ReadonlyArray<{ id: SettingsSection; label: string }> = [
  { id: "general", label: "General" },
  { id: "keyboard", label: "Keyboard" },
  { id: "saved-prompts", label: "Saved Prompts" },
  { id: "updates", label: "Updates" },
  { id: "applications", label: "Applications" },
  { id: "network", label: "Network & Proxy" },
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

export const SETTINGS_SECTION_LABELS: ReadonlyMap<SettingsSection, string> = new Map(
  SETTINGS_SECTIONS.map((section) => [section.id, section.label] as const),
);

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
export const SETTINGS_NAV_CATEGORIES = [
  {
    id: "app",
    label: "App",
    sections: ["general", "keyboard", "saved-prompts", "updates", "applications", "network", "profiles"],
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
export const SETTINGS_SECTION_SEARCH_KEYWORDS: Partial<Record<SettingsSection, readonly string[]>> = {
  "access-control": ["permissions", "roles"],
  applications: ["editor", "terminal", "open in"],
  federation: ["peers", "instances", "remote", "pairing"],
  keyboard: ["shortcuts", "hotkeys", "keybindings"],
  messaging: ["chat", "bots"],
  models: ["models", "providers", "agents"],
  plugins: ["mcp", "connections", "servers", "tools"],
  pricing: ["cost", "spend", "credits"],
  troubleshooting: ["logs", "diagnostics", "debug", "telemetry", "opentelemetry", "otlp"],
};

/** Sections whose nav row expands into a sub-list (thread-list caret). */
export const SETTINGS_NAV_GROUPS: ReadonlySet<SettingsSection> = new Set<SettingsSection>([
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
export const FEDERATION_NAV_SECTIONS: ReadonlyArray<{ sub: string; label: string }> = [
  { sub: "pairing", label: "Pairing" },
  { sub: "connect", label: "PwrAgent Connect" },
  { sub: "tailscale", label: "Tailscale" },
  { sub: "configuration", label: "Configuration" },
  { sub: "capabilities", label: "Capabilities" },
  { sub: "resource-checkouts", label: "Resource checkouts" },
  { sub: "phone-placement", label: "Phone placement" },
  { sub: "encryption", label: "Encryption" },
  { sub: "connection", label: "Connection" },
  { sub: "instances", label: "Instances" },
  { sub: "outpost-proxies", label: "Outpost Proxies" },
  { sub: "activity", label: "Activity" },
];

/** Git pane sub-routes. These are `SettingsSection` `sectionId` slugs, so
 *  the nav child and the card it scrolls to share one identifier. */
export const GIT_NAV_CHILDREN = ["git", ...FORGE_KINDS] as const;

/**
 * The Plugins pane's two sections, by the ids the Settings nav deep-links
 * to. Shared so the nav child and the section it scrolls to cannot drift
 * apart.
 */
export const PLUGINS_MCP_GATEWAY_SECTION_ID = "managed-mcp-connections";
export const PLUGINS_CODEX_MCP_SECTION_ID = "mcp-servers";

/** AI Providers → API Keys. */
export const API_KEYS_FOCUS = "api-keys";

/** The six platforms that have a focused Settings screen. */
export type MessagingSettingsFocus =
  | "telegram"
  | "discord"
  | "mattermost"
  | "slack"
  | "feishu"
  | "line";

/** Settings-order list of the focused-screen platforms. The nav and
 *  the hub index both derive from this, and labels come from
 *  `formatMessagingPlatformName`, so the surfaces can never drift. */
export const MESSAGING_SETTINGS_PLATFORMS: readonly MessagingSettingsFocus[] = [
  "telegram",
  "discord",
  "mattermost",
  "slack",
  "feishu",
  "line",
];

/** One nav child, without the status the Settings nav draws beside it. */
export type SettingsNavPage = {
  key: string;
  label: string;
  /** Sub-route id; undefined = the child re-targets the parent section. */
  sub?: string;
  /** Also the child for the group's bare route, because its section is the
   *  top of the pane (Plugins → MCP Gateway). */
  bareRoute?: boolean;
  /** Heading of the run of children this one belongs to (AI Providers →
   *  Harnesses / On this computer / Direct API). */
  group?: string;
};

/**
 * A section's nav children: the pages and cards its nav row expands into.
 * The Settings nav adds each one's status; search lists them as pages.
 */
export function settingsNavPages(
  section: SettingsSection,
  context: {
    snapshot: DesktopSettingsSnapshot | undefined;
    acpEntries: AcpAgentSettingsEntry[];
  },
): SettingsNavPage[] {
  const { snapshot } = context;
  if (section === "plugins") {
    // One child per section of the pane, because the two hold very
    // different things: connections PwrAgent manages and every thread can
    // be offered, and servers Codex manages for Codex threads alone. Each
    // names its section so a click scrolls there, and the gateway child also
    // answers for a bare Plugins route, which opens at the top of the pane.
    // The Codex child appears only when there is a Codex to report servers
    // from; without one the section can say nothing but that it is empty.
    const codexConfigured = Boolean(snapshot?.models.codex.discovery.selectedCommand);
    return [
      {
        key: "mcp-gateway",
        label: "MCP Gateway",
        sub: PLUGINS_MCP_GATEWAY_SECTION_ID,
        bareRoute: true,
      },
      ...(codexConfigured
        ? [{ key: "codex-mcps", label: "Codex MCPs", sub: PLUGINS_CODEX_MCP_SECTION_ID }]
        : []),
    ];
  }
  if (section === "models") {
    const harnesses = providerKindLabel("harness");
    // The providers that run no threads get rows too, under their own
    // kind headings, so the nav says they exist. Before, they were
    // reachable only from the end of the AI Providers page.
    const services = snapshot
      ? modelServiceEntries(snapshot).map((entry): SettingsNavPage => ({
          key: entry.focus,
          label: entry.name,
          sub: entry.focus,
          group: providerKindLabel(entry.kind),
        }))
      : [];
    return [
      {
        key: THIRD_PARTY_MODELS.focus,
        label: THIRD_PARTY_MODELS.name,
        sub: THIRD_PARTY_MODELS.focus,
        group: THIRD_PARTY_MODELS.label,
      },
      { key: "codex", label: "Codex", sub: "codex", group: harnesses },
      { key: "claude", label: "Claude", sub: "claude", group: harnesses },
      ...displayOrderedAcpEntries(context.acpEntries).map((entry): SettingsNavPage => ({
        key: entry.registryId,
        label: entry.name,
        sub: entry.registryId,
        group: harnesses,
      })),
      ...services,
      {
        key: API_KEYS_FOCUS,
        label: "API Keys",
        sub: API_KEYS_FOCUS,
        group: providerKindLabel("credentials"),
      },
    ];
  }
  if (section === "git") {
    return GIT_NAV_CHILDREN.map((child) => ({
      key: child,
      label: child === "git" ? "Git" : FORGE_PRODUCTS[child].label,
      sub: child,
    }));
  }
  if (section === "federation") {
    return FEDERATION_NAV_SECTIONS.map((child) => ({
      key: child.sub,
      label: child.label,
      sub: child.sub,
    }));
  }
  if (section === "messaging") {
    return [
      // Routes is cross-platform and sits above the platform index on the
      // hub, so it leads the list in the same order the pane reads. Its
      // `sub` names no platform, which is what keeps the hub rendered
      // while `focusSectionId` scrolls to the section.
      { key: "routes", label: "Routes", sub: "routes" },
      ...MESSAGING_SETTINGS_PLATFORMS.map((platform): SettingsNavPage => ({
        key: platform,
        label: formatMessagingPlatformName(platform),
        sub: platform,
      })),
    ];
  }
  return [];
}
