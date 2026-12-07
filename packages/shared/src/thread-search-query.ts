import type { LinkedDirectorySummary } from "./contracts/normalized-app-server";

/** Mentions are whitespace-delimited; quoted text stays literal. */
export function parseThreadSearchQuery(input: string): { query: string; projects: string[] } {
  const projects: string[] = [];
  const tokens = input.match(/(?:in:)?@"[^"]+"(?=\s|$)|"[^"]*"(?=\s|$)|\S+/gi) ?? [];
  const text = tokens.filter((token) => {
    const mention = /^(?:in:)?@(?:"([^"]+)"|([^\s"@]+))$/i.exec(token);
    if (!mention) return true;
    projects.push((mention[1] ?? mention[2]).toLowerCase());
    return false;
  });
  return { query: projects.length ? text.join(" ") : input.trim(), projects: [...new Set(projects)] };
}

/** Case-insensitive prefixes of project names, directory labels or full paths. */
export function matchesThreadSearchProjects(
  thread: { projectKey?: string; linkedDirectories?: readonly LinkedDirectorySummary[] },
  projects: readonly string[],
): boolean {
  if (!projects.length) return true;
  const values = [thread.projectKey, ...(thread.linkedDirectories ?? []).flatMap(
    (directory) => [directory.label, directory.path, directory.worktreePath],
  )].filter((value): value is string => Boolean(value));
  return projects.some((project) => values.some((value) => {
    const path = value.replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase();
    const name = path.slice(path.lastIndexOf("/") + 1);
    return name.startsWith(project) || path.startsWith(project.replaceAll("\\", "/"));
  }));
}

/** Decode OR and | outside quoted phrases, with a bounded number of alternatives. */
export function threadSearchAlternatives(query: string): string[] {
  const alternatives: string[] = [];
  let start = 0;
  for (const separator of query.matchAll(/"[^"]*"|\||(?<=\s)or(?=\s)/gi)) {
    if (separator[0].startsWith('"')) continue;
    const alternative = query.slice(start, separator.index).trim();
    if (alternative) alternatives.push(alternative);
    if (alternatives.length === 12) return alternatives;
    start = separator.index + separator[0].length;
  }
  const last = query.slice(start).trim();
  if (last) alternatives.push(last);
  return alternatives;
}

/** Decode text only after project mentions have been extracted. Do not reparse
 * decoded literals as mentions: quoted "@disk" must remain searchable text.
 */
export function threadSearchTextTerms(query: string): { text: string; quoted: boolean }[] {
  return (query.match(/"[^"]*"|[^\s"]+/g) ?? []).map((token) => ({
    text: token.startsWith('"') ? token.slice(1, -1) : token,
    quoted: token.startsWith('"'),
  })).filter((term) => term.text.length > 0);
}
