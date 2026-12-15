import { normalizeDirectoryReferencePath } from "./directory-references";
import { getHomeDir, tildifyPath } from "./tildify-path";

export type DirectoryLabelHintEntry = {
  key: string;
  label: string;
  path?: string;
};

/**
 * A path as segments, its root first: `~/pwrdrvr/PwrSuiteLab` is
 * `["~", "pwrdrvr", "PwrSuiteLab"]` and `/srv/app` is `["/", "srv", "app"]`.
 * The root stays a segment so that no path's segments end another's.
 */
function pathSegments(path: string, homeDir: string | undefined): string[] {
  const display = tildifyPath(normalizeDirectoryReferencePath(path), homeDir);
  const parts = display.split(/[\\/]+/).filter((part) => part.length > 0);
  return /^[\\/]/.test(display) ? ["/", ...parts] : parts;
}

function joinSegments(segments: readonly string[]): string {
  return segments.join("/").replace(/^\/\//, "/");
}

/** The last `count` segments, or all of them when there are fewer. */
function lastSegments(segments: readonly string[], count: number): string {
  return joinSegments(segments.slice(Math.max(0, segments.length - count)));
}

/**
 * The parent folders that tell same-named directories apart, by entry key.
 *
 * Only entries whose label another entry shares (ignoring case) at a
 * different path get a hint. The trailing folders every one of them shares
 * are dropped (usually the folder name itself), and each hint is the
 * shortest run of the folders left that no other entry ends with at that
 * length: `~/pwrdrvr/PwrSuiteLab` and `~/github/PwrSuiteLab` read `pwrdrvr`
 * and `github`. Two hints in one group are never equal.
 */
export function directoryLabelHints(
  entries: readonly DirectoryLabelHintEntry[],
  homeDir: string | undefined = getHomeDir(),
): Map<string, string> {
  const groups = new Map<string, Array<{ key: string; segments: string[]; id: string }>>();
  for (const entry of entries) {
    if (!entry.path) continue;
    const label = entry.label.trim().toLowerCase();
    const segments = pathSegments(entry.path, homeDir);
    const group = groups.get(label) ?? [];
    group.push({ key: entry.key, segments, id: joinSegments(segments) });
    groups.set(label, group);
  }

  const hints = new Map<string, string>();
  for (const group of groups.values()) {
    const distinct = new Map<string, string[]>();
    for (const member of group) distinct.set(member.id, member.segments);
    if (distinct.size < 2) continue;

    const paths = [...distinct.values()];
    let shared = 0;
    while (
      paths.every((segments) => segments.length > shared + 1)
      && paths.every((segments) =>
        segments[segments.length - 1 - shared]
          === paths[0]![paths[0]!.length - 1 - shared])
    ) {
      shared += 1;
    }
    const remainders = new Map(
      [...distinct].map(([id, segments]) => [id, segments.slice(0, segments.length - shared)]),
    );
    const suffixCountsByDepth = new Map<number, Map<string, number>>();
    const suffixCounts = (count: number): Map<string, number> => {
      const existing = suffixCountsByDepth.get(count);
      if (existing) return existing;
      const counts = new Map<string, number>();
      for (const segments of remainders.values()) {
        const suffix = lastSegments(segments, count);
        counts.set(suffix, (counts.get(suffix) ?? 0) + 1);
      }
      suffixCountsByDepth.set(count, counts);
      return counts;
    };
    const hintById = new Map<string, string>();
    for (const [id, remainder] of remainders) {
      let count = 1;
      while (
        count < remainder.length
        && (suffixCounts(count).get(lastSegments(remainder, count)) ?? 0) > 1
      ) {
        count += 1;
      }
      hintById.set(id, lastSegments(remainder, count));
    }
    for (const member of group) {
      const hint = hintById.get(member.id);
      if (hint) hints.set(member.key, hint);
    }
  }
  return hints;
}
