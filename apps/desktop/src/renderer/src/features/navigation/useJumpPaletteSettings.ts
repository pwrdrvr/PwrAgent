import { useEffect, useMemo, useState } from "react";
import type { McpConnectionStatus } from "@pwragent/shared/contracts/mcp-connections";
import type { DesktopSettingsSnapshot } from "@pwragent/shared/contracts/settings";
import type { DesktopApi } from "../../lib/desktop-api";
import {
  SETTINGS_SEARCH_QUERY_LIMIT,
  searchSettings,
  settingsSearchNamesItem,
  settingsSearchTokens,
  type SettingsSearchItem,
  type SettingsSearchTarget,
} from "../settings/settings-search";
import { useAcpAgentCatalog } from "../settings/useAcpAgentCatalog";

/** The Settings rows the palette shows before "all matches" takes over. */
export const JUMP_MAX_SETTINGS_RESULTS = 5;

/** What the palette needs to list Settings results and open one. */
export type JumpPaletteSettingsSource = {
  snapshot: DesktopSettingsSnapshot | undefined;
  /** Opens Settings at the result's route and reveals its setting. */
  onOpen: (target: SettingsSearchTarget) => void;
  /** Opens Settings searching for the query: every match, not the first few. */
  onSearch: (query: string) => void;
};

type SettingsSearchCorpusModule = typeof import("../settings/settings-search-corpus");

// The corpus holds the generated index (about 100 kB of source), which only
// Settings needs at startup. The palette loads it on first open, and every
// later open reads it from here at once.
let corpusModule: SettingsSearchCorpusModule | undefined;
let corpusModulePromise: Promise<SettingsSearchCorpusModule> | undefined;

function loadCorpusModule(): Promise<SettingsSearchCorpusModule> {
  corpusModulePromise ??= import("../settings/settings-search-corpus").then((loaded) => {
    corpusModule = loaded;
    return loaded;
  }, (error: unknown) => {
    // A failed chunk load may succeed on the next open.
    corpusModulePromise = undefined;
    throw error;
  });
  return corpusModulePromise;
}

/**
 * The palette's Settings results for `query`, from Settings search's corpus,
 * order and requirements. `results` holds only the first matches the query
 * names (see `settingsSearchNamesItem`); `total` counts every match Settings
 * search finds, descriptions included, for the "Show all" row that opens it.
 * Nothing for an empty query; the palette lists recent threads then.
 */
export function useJumpPaletteSettings(params: {
  /** Undefined on a surface without Settings results (the Star Map). */
  source: JumpPaletteSettingsSource | undefined;
  /** The query to search, or empty for none (an `@project` mention, say). */
  query: string;
  desktopApi: DesktopApi | undefined;
}): { results: SettingsSearchItem[]; total: number } {
  const enabled = params.source !== undefined;
  const [module, setModule] = useState(() => corpusModule);
  useEffect(() => {
    if (!enabled || module) return;
    let cancelled = false;
    loadCorpusModule().then(
      (loaded) => {
        if (!cancelled) setModule(loaded);
      },
      // No Settings results is the palette without this feature, not an error
      // worth a line in it.
      () => undefined,
    );
    return () => {
      cancelled = true;
    };
  }, [enabled, module]);

  // Agent names make the pages of each agent's settings. A cached read only,
  // as the Settings nav does.
  const acpCatalog = useAcpAgentCatalog(enabled ? params.desktopApi : undefined);

  // Connections decide whether some switches exist yet ("Connect Linear
  // first"). Read once per palette open, when the first query is typed.
  const searching = enabled && params.query.trim() !== "";
  const [connections, setConnections] = useState<McpConnectionStatus[]>();
  const listMcpConnections = params.desktopApi?.listMcpConnections;
  const connectionsRead = connections !== undefined;
  useEffect(() => {
    if (!searching || connectionsRead || !listMcpConnections) return;
    let cancelled = false;
    listMcpConnections().then(
      (response) => {
        if (!cancelled) setConnections(response.connections);
      },
      // Unknown connections leave those results without a reason, not hidden.
      () => undefined,
    );
    return () => {
      cancelled = true;
    };
  }, [connectionsRead, listMcpConnections, searching]);

  const snapshot = params.source?.snapshot;
  const corpus = useMemo(
    () => module && enabled
      ? module.buildSettingsSearchCorpus({ snapshot, acpEntries: acpCatalog.entries, connections })
      : [],
    [acpCatalog.entries, connections, enabled, module, snapshot],
  );
  return useMemo(() => {
    if (!searching) return { results: [], total: 0 };
    // Settings search's own order and count, of which the palette shows only
    // the results the query names (see `settingsSearchNamesItem`). The count
    // stays Settings search's, since "Show all" opens it.
    const all = searchSettings(corpus, params.query, Number.POSITIVE_INFINITY);
    const tokens = settingsSearchTokens(params.query.slice(0, SETTINGS_SEARCH_QUERY_LIMIT));
    const named = all.results.filter((item) => settingsSearchNamesItem(item, tokens));
    return { results: named.slice(0, JUMP_MAX_SETTINGS_RESULTS), total: all.total };
  }, [corpus, params.query, searching]);
}
