import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import type { ProjectForgeLink } from "@pwragent/shared/contracts/project-forge-links";
import { FORGE_PRODUCTS } from "@pwragent/shared/forge-product";

/**
 * A project path split for middle truncation: `head` is everything up to and
 * including the last separator, `tail` the folder name. The card lets only
 * the head shrink, so the browser's ellipsis lands in the middle of the path
 * and the folder name always stays whole.
 */
export type ProjectPathParts = { head: string; tail: string };

export function splitProjectPath(path: string): ProjectPathParts {
  // A trailing separator would leave an empty tail; the root itself keeps it.
  const trimmed = path.length > 1 ? path.replace(/[\\/]+$/, "") : path;
  const display = trimmed || path;
  const cut = Math.max(display.lastIndexOf("/"), display.lastIndexOf("\\"));
  if (cut < 0 || cut === display.length - 1) {
    return { head: "", tail: display };
  }
  return { head: display.slice(0, cut + 1), tail: display.slice(cut + 1) };
}

/**
 * Branch-name clusters the project card keeps whole beside an ahead count.
 * Twelve wide glyphs and a seven-digit count left the name's start 0-12px of
 * the 244px content column; eight leave it visible.
 */
export const AHEAD_ROW_TAIL_CHARS = 8;

/** What the OS calls its file manager, as a "Show in …" action. */
export function revealInFileManagerLabel(platform: string | undefined): string {
  if (platform === "win32") return "Show in File Explorer";
  if (platform === "darwin") return "Show in Finder";
  return "Show in Files";
}

/** How the card names the machine the window runs on. */
export function thisMachineLabel(platform: string | undefined): string {
  if (platform === "darwin") return "This Mac";
  if (platform === "win32") return "This PC";
  return "This machine";
}

/**
 * The peers a project card offers, at most `limit` of them.
 *
 * Only peers that can take a thread now are offered; the full menu behind
 * "Other machines…" still lists the rest with their reasons. Order: the peer
 * whose newest thread this window has loaded is most recent comes first, so
 * the machines in use float up; peers with no loaded thread keep the menu's
 * order after them. `more` says whether the full menu holds anything the card
 * left out.
 */
export function rankProjectCardPeers<
  Target extends { instanceId: string; availability: string },
>(
  targets: readonly Target[],
  threads: readonly Pick<NavigationThreadSummary, "updatedAt" | "federation">[],
  limit = 2,
): { peers: Target[]; more: boolean } {
  const newest = new Map<string, number>();
  for (const thread of threads) {
    const target = thread.federation?.ref.target;
    if (target?.scope !== "remote") continue;
    const updatedAt = thread.updatedAt ?? 0;
    const seen = newest.get(target.instanceId);
    if (seen === undefined || updatedAt > seen) {
      newest.set(target.instanceId, updatedAt);
    }
  }
  const ranked = targets
    .map((target, index) => ({ target, index }))
    .filter(({ target }) => target.availability === "available")
    .sort((left, right) => {
      const leftAt = newest.get(left.target.instanceId);
      const rightAt = newest.get(right.target.instanceId);
      if (leftAt !== undefined && rightAt !== undefined && leftAt !== rightAt) {
        return rightAt - leftAt;
      }
      if (leftAt !== undefined && rightAt === undefined) return -1;
      if (leftAt === undefined && rightAt !== undefined) return 1;
      return left.index - right.index;
    })
    .map(({ target }) => target);
  const peers = ranked.slice(0, Math.max(0, limit));
  return { peers, more: targets.length > peers.length };
}

/**
 * The forge section's heading: "On GitHub" for the product's public host,
 * the host itself for a self-hosted server, and "Repositories" when the
 * links span more than one.
 */
export function projectForgeLinksTitle(
  links: readonly Pick<ProjectForgeLink, "provider" | "host">[],
): string {
  const first = links[0];
  if (!first) return "Repositories";
  if (links.some((link) => link.provider !== first.provider || link.host !== first.host)) {
    return "Repositories";
  }
  const product = FORGE_PRODUCTS[first.provider];
  return first.host === product.saasHost ? `On ${product.label}` : `On ${first.host}`;
}

/** The short state beside a forge link, if it needs one. */
export function projectForgeLinkState(
  link: Pick<ProjectForgeLink, "role" | "canPush">,
): string | undefined {
  if (link.role === "upstream") return "Upstream";
  if (link.role === "fork") return link.canPush ? "Your fork" : "Fork";
  return link.canPush === false ? "Read only" : undefined;
}
