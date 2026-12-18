import type { AcpAgentSettingsEntry } from "@pwragent/shared/contracts/backend";
import type { McpConnectionStatus } from "@pwragent/shared/contracts/mcp-connections";
import type { DesktopSettingsSnapshot } from "@pwragent/shared/contracts/settings";
import { isMessagingAcknowledged } from "./guided-setup/messaging-acknowledgment";
import { pluginsConnectionRoute } from "./plugins-route";
import { EMBEDDINGS_FOCUS } from "./provider-kinds";
import {
  SETTINGS_NAV_CATEGORIES,
  SETTINGS_SECTION_LABELS,
  SETTINGS_SECTION_SEARCH_KEYWORDS,
  settingsNavPages,
} from "./settings-nav";
import {
  buildSettingsSearchItems,
  type SettingsSearchItem,
  type SettingsSearchRequirement,
  type SettingsSearchRequirementState,
} from "./settings-search";
import { SETTINGS_SEARCH_INDEX } from "./settings-search-index.generated";
import { displayOrderedAcpEntries } from "./useAcpAgentCatalog";

/**
 * What Settings search finds, from live state: Settings' own search and the
 * jump palette's Settings results build the same list here. It holds the
 * generated index, so the palette imports this module lazily and keeps the
 * index out of the window's first chunk.
 */
export function buildSettingsSearchCorpus(context: {
  snapshot: DesktopSettingsSnapshot | undefined;
  acpEntries: AcpAgentSettingsEntry[];
  /** Undefined until read: connection requirements then show no reason. */
  connections: readonly McpConnectionStatus[] | undefined;
}): SettingsSearchItem[] {
  const { snapshot } = context;
  return buildSettingsSearchItems({
    index: SETTINGS_SEARCH_INDEX,
    sections: SETTINGS_NAV_CATEGORIES.flatMap((category) =>
      category.sections.map((id) => ({
        id,
        label: SETTINGS_SECTION_LABELS.get(id) ?? id,
        category: category.label,
        keywords: SETTINGS_SECTION_SEARCH_KEYWORDS[id],
      }))),
    pages: (section) =>
      settingsNavPages(section, { snapshot, acpEntries: context.acpEntries })
        .map((page) => ({ sub: page.sub, label: page.label })),
    agentPages: displayOrderedAcpEntries(context.acpEntries).map((entry) => ({
      sub: entry.registryId,
      label: entry.name,
    })),
    requirements: settingsSearchRequirements(snapshot, context.connections),
    sectionRequirements: isMessagingAcknowledged(snapshot)
      ? {}
      : {
          messaging: {
            available: false,
            reason: "Review the messaging safety notice first",
            fix: { section: "messaging" },
          },
        },
  });
}

/**
 * Whether each `searchRequires` holds, and where to fix it when it does
 * not. A connection requirement stays unknown until the connections load:
 * a result then shows no reason rather than a wrong one.
 */
export function settingsSearchRequirements(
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
    // The Embeddings page shows its model, agent and setup cards for the
    // saved provider; each says which provider has to be chosen first. The
    // managed local model sets its own model and server, so it hides them.
    const embeddingsProvider = snapshot.models.embeddings?.provider ?? "off";
    const embeddingsManaged = embeddingsProvider === "local" && snapshot.models.embeddings?.managedLocal === true;
    const embeddingsPage = { section: "models" as const, sub: EMBEDDINGS_FOCUS };
    const useManualServer = "Use a manual server first";
    requirements["embeddings-provider"] = {
      available: embeddingsProvider !== "off" && !embeddingsManaged,
      reason: embeddingsManaged ? useManualServer : "Choose an embeddings provider first",
      fix: embeddingsPage,
    };
    requirements["embeddings-agent-access"] = {
      available: embeddingsProvider === "openai" || embeddingsProvider === "local",
      reason: "Choose OpenAI or Local embeddings first",
      fix: embeddingsPage,
    };
    requirements["embeddings-endpoint"] = {
      available: embeddingsProvider === "custom" || (embeddingsProvider === "local" && !embeddingsManaged),
      reason: embeddingsManaged ? useManualServer : "Choose Custom hosted or Local embeddings first",
      fix: embeddingsPage,
    };
    requirements["embeddings-key"] = {
      available: embeddingsProvider === "openai" || embeddingsProvider === "openrouter" || embeddingsProvider === "custom",
      reason: "Choose a hosted embeddings provider first",
      fix: embeddingsPage,
    };
    requirements["embeddings-local"] = {
      available: embeddingsProvider === "local" && !embeddingsManaged,
      reason: embeddingsManaged ? useManualServer : "Choose Local embeddings first",
      fix: embeddingsPage,
    };
    requirements["embeddings-managed"] = {
      available: snapshot.models.embeddingsManagedAvailable === true,
      reason: "Needs a Mac with Apple silicon",
      fix: embeddingsPage,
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
    // Boat's switches wait for the row to hold credentials.
    const boat = connections.find((candidate) => candidate.kind === "boat" && candidate.configured)
      ?? connections.find((candidate) => candidate.kind === "boat");
    requirements["boat-connection"] = {
      available: boat?.configured === true,
      reason: boat ? "Sign in to Boat first" : "Connect Boat first",
      fix: boat
        ? { section: "plugins", sub: pluginsConnectionRoute(boat.id) }
        : { section: "plugins" },
    };
  }
  return requirements;
}
