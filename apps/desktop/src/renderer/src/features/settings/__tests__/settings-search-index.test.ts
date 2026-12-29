import fs from "node:fs";
import { describe, expect, it } from "vitest";
import {
  SETTINGS_SEARCH_INDEX_PATH,
  buildSettingsSearchIndex,
  renderSettingsSearchIndexModule,
} from "../../../../../../scripts/settings-search-index.mjs";
import { buildSettingsSearchItems, searchSettings } from "../settings-search";
import { SETTINGS_SEARCH_INDEX } from "../settings-search-index.generated";

// The index is read from the panes' own JSX. These tests rebuild it, so a
// field added, renamed or moved without regenerating fails here rather than
// going missing from search.
describe("the Settings search index", () => {
  const built = buildSettingsSearchIndex();

  it("routes every setting the panes render", () => {
    // Each problem names the component and says how to fix it: a computed
    // label, a pane no route opens, or an exemption with nothing to excuse.
    expect(built.problems).toEqual([]);
  });

  it("is up to date with the panes' labels", () => {
    const current = fs.readFileSync(SETTINGS_SEARCH_INDEX_PATH, "utf8");
    expect(
      current === renderSettingsSearchIndexModule(built.entries),
      "settings-search-index.generated.ts is stale: run `pnpm --filter @pwragent/desktop settings-search:index`.",
    ).toBe(true);
  });

  it("routes MCP Events to managed connections before a local command editor is open", () => {
    const items = buildSettingsSearchItems({
      index: SETTINGS_SEARCH_INDEX,
      sections: [{ id: "plugins", label: "Plugins & MCPs", category: "Agents" }],
      pages: () => [],
      agentPages: [],
      requirements: {},
    });
    expect(searchSettings(items, "MCP Events").results[0]?.target).toMatchObject({
      section: "plugins",
      reveal: { kind: "section", sectionSlug: "managed-mcp-connections" },
    });
  });

  it.each(["Outpost model proxies", "host keeps the key"])("finds provider sharing by %s", (query) => {
    const items = buildSettingsSearchItems({
      index: SETTINGS_SEARCH_INDEX,
      sections: [{ id: "models", label: "AI Providers", category: "Agents" }],
      pages: () => [{ sub: "model-providers", label: "Model providers" }],
      agentPages: [],
      requirements: {},
    });
    expect(searchSettings(items, query).results.some((item) =>
      item.label === "Share with Outposts" && item.target.sub === "model-providers")).toBe(true);
  });

  it.each([
    // A legacy profile notice must not displace the searchable workflow description.
    { kind: "field", label: "Pull request workflows", section: "git", description: expect.stringMatching(/templates.*merge conflicts.*CI failures/i) },
    // A switch on a connection row, findable only once Linear is connected.
    {
      kind: "field",
      label: "Attach images in text pasted from Linear",
      section: "plugins",
      sectionSlug: "managed-mcp-connections",
      requires: "linear-connection",
    },
    { kind: "field", label: "Clean up Boat sandboxes when PRs close", section: "plugins", requires: "boat-connection" },
    { kind: "section", label: "Codex-managed servers", section: "plugins", requires: "codex" },
    // A messaging platform's own page, from `focus === "telegram"`.
    { kind: "field", label: "Bot Token", section: "messaging", page: "telegram" },
    // The hub, from `!props.focus`.
    { kind: "field", label: "Input debounce", section: "messaging", sectionSlug: "general" },
    // Codex's card is a local held in a const and rendered on its page.
    { kind: "field", label: "Codex path", section: "models", page: "codex" },
    // Every agent's page, from `if (props.focus)`.
    { kind: "field", label: "Max concurrent turns", section: "models", page: "*" },
    // One agent's page, from `entry.registryId === "…"`, read through a
    // local (`hasAntigravitySetup`) or written out.
    { kind: "field", label: "Google account", section: "models", page: "antigravity" },
    { kind: "field", label: "Install Kimi Code", section: "models", page: "kimi" },
    // A page named only by its pane id, `models-decision-local`: the branch
    // that renders it looks the provider up rather than testing `focus`.
    { kind: "field", label: "API key", section: "models", page: "decision-local", sectionSlug: "decision-local-connection" },
    // The fall-through section of SettingsSectionBody.
    { kind: "section", label: "New thread defaults", section: "models" },
    { kind: "field", label: "Theme", section: "general", sectionSlug: "appearance", keywords: ["dark mode", "light mode", "appearance"] },
  ])("holds $label in $section", (expected) => {
    expect(SETTINGS_SEARCH_INDEX).toContainEqual(expect.objectContaining(expected));
  });

  it("files an agent's own setup only on that agent's page", () => {
    const everyAgent = SETTINGS_SEARCH_INDEX.filter((entry) => entry.page === "*").map((entry) => entry.label);
    for (const label of ["Google account", "Terms & privacy", "Install Kimi Code", "Current Kimi Code required"]) {
      expect(everyAgent).not.toContain(label);
    }
  });

  it("routes setup-only Cloudflare terms to the Connect card", () => {
    const connect = SETTINGS_SEARCH_INDEX.filter(entry => entry.section === "federation" && entry.sectionSlug === "connect");
    for (const term of ["Choose your Cloudflare domain", "Gateway hostname"]) {
      expect(connect.some(entry => entry.label === term)).toBe(false);
      expect(connect.find(entry => entry.kind === "section")?.keywords).toContain(term);
    }
  });

  it("leaves out settings that only a dialog or the environment editor shows", () => {
    const labels = SETTINGS_SEARCH_INDEX.map((entry) => entry.label);
    // The connection edit dialog and the GitHub setup form.
    expect(labels).not.toContain("Automatic browser sign-in");
    expect(labels).not.toContain("Workflow skills");
    // The environment editor opens from a row, not a route.
    expect(SETTINGS_SEARCH_INDEX.filter((entry) => entry.section === "environments").map((entry) => entry.label))
      .not.toContain("Script");
  });
});
