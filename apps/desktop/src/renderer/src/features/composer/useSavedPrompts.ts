import { useEffect, useState } from "react";
import type { SavedPrompt } from "@pwragent/shared/saved-prompts";
import type { DesktopApi } from "../../lib/desktop-api";

const NO_PROMPTS: SavedPrompt[] = [];

/**
 * The saved prompts a composer offers, read again every time `enabled`
 * turns on (the `/` picker opening). Re-reading on open is what makes a
 * prompt saved in another window, or a hand edit, show up without a file
 * watcher. A late answer for an older project or opening is dropped.
 */
export function useSavedPrompts(params: {
  desktopApi?: Pick<DesktopApi, "listSavedPrompts">;
  enabled: boolean;
  projectPath?: string;
  includeRepository: boolean;
}): SavedPrompt[] {
  const list = params.desktopApi?.listSavedPrompts;
  const [loaded, setLoaded] = useState<{ key: string; prompts: SavedPrompt[] }>();
  const key = `${params.includeRepository ? "repo" : "own"}:${params.projectPath ?? ""}`;

  useEffect(() => {
    if (!params.enabled || !list) return;
    let current = true;
    void list({
      ...(params.projectPath ? { projectPath: params.projectPath } : {}),
      includeRepository: params.includeRepository,
    }).then((result) => {
      if (current) setLoaded({ key, prompts: result.prompts });
    }, () => {
      // An unreadable folder offers no prompts; the picker still opens.
      if (current) setLoaded({ key, prompts: NO_PROMPTS });
    });
    return () => {
      current = false;
    };
  }, [key, list, params.enabled, params.includeRepository, params.projectPath]);

  return loaded?.key === key ? loaded.prompts : NO_PROMPTS;
}
