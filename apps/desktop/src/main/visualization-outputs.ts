import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, relative, sep } from "node:path";
import type { ReadMarkdownFileRequest } from "@pwragent/shared/contracts/settings";
import { antigravityThreadBrainRoots } from "./transcript-images";

export const MAX_VISUALIZATION_BYTES = 1024 * 1024;

/** Apart from working folders, accept only the current thread's explicit
 * HTML output location. Compare the real file against the real home, not
 * the real output subdirectory: a symlink there must not grant a new root. */
export async function isThreadVisualizationOutput(
  resolved: string,
  thread: NonNullable<ReadMarkdownFileRequest["thread"]>,
  options: { codexHome?: string; homeDir?: string; agentSessionId?: string },
): Promise<boolean> {
  if (!/\.html$/i.test(resolved)) return false;
  if (thread.backend === "codex" && options.codexHome) {
    const home = await realpath(options.codexHome).catch(() => undefined);
    if (!home) return false;
    const parts = relative(home, dirname(resolved)).split(sep);
    return parts.length === 5 && parts[0] === "visualizations"
      && /^\d{4}$/.test(parts[1]!) && /^\d{2}$/.test(parts[2]!) && /^\d{2}$/.test(parts[3]!)
      && parts[4] === thread.threadId;
  }
  if (thread.backend === "acp:antigravity") {
    const homeDir = await realpath(options.homeDir ?? homedir()).catch(() => undefined);
    return Boolean(homeDir && antigravityThreadBrainRoots({
      ...thread, homeDir, agentSessionId: options.agentSessionId,
    }).includes(dirname(resolved)));
  }
  return false;
}
