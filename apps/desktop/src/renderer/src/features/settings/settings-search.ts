import type { SettingsSection } from "./settings-nav";

/**
 * Something that has to exist before a setting shows, named on the field
 * with `searchRequires`. Search evaluates it against live state and, when it
 * does not hold, says what to do first instead of opening an empty page.
 */
export type SettingsSearchRequirement =
  | "boat-connection"
  | "codex"
  | "embeddings-agent-access"
  | "embeddings-endpoint"
  | "embeddings-key"
  | "embeddings-local"
  | "embeddings-provider"
  | "linear-connection";

/**
 * One row of `settings-search-index.generated.ts`: a setting or a card, as
 * the generator read it from the pane that renders it.
 */
export type SettingsSearchIndexEntry = {
  kind: "field" | "section";
  label: string;
  section: SettingsSection;
  /** The route sub that opens the page, or `*` for every agent's page. */
  page?: string;
  /** Slug of the enclosing card (or of the card itself), as `SettingsSection` slugs it. */
  sectionSlug?: string;
  sectionTitle?: string;
  /** The card is a `SettingsSectionGroup`, found by title. */
  group?: boolean;
  description?: string;
  keywords?: readonly string[];
  requires?: SettingsSearchRequirement;
};

/** What the pane does once its route is open: bring one thing into view. */
export type SettingsRevealTarget = {
  kind: "field" | "section";
  label: string;
  sectionSlug?: string;
  group?: boolean;
};

export type SettingsSearchTarget = {
  section: SettingsSection;
  sub?: string;
  reveal?: SettingsRevealTarget;
};

/**
 * A request from outside Settings (the jump palette): reveal a setting once
 * the route Settings was opened at renders, or search for a query. Settings
 * acts on each `id` once, so the same result chosen twice reveals twice.
 */
export type SettingsOpenRequest = {
  id: number;
  reveal?: SettingsRevealTarget;
  query?: string;
};

/** One thing a search can find, with everything its result row shows. */
export type SettingsSearchItem = {
  id: string;
  kind: "page" | "section" | "field";
  label: string;
  /** Where it lives, outermost first: AI Providers › Codex › Agent dispatch. */
  path: readonly string[];
  keywords?: readonly string[];
  description?: string;
  /** Why it is not on screen yet; the target then opens where to fix that. */
  unavailableReason?: string;
  target: SettingsSearchTarget;
};

export type SettingsSearchPage = {
  sub?: string;
  label: string;
};

export type SettingsSearchRequirementState = {
  available: boolean;
  /** Said on the result while unavailable: "Connect Linear first". */
  reason: string;
  /** Where the operator fixes it. */
  fix: SettingsSearchTarget;
};

export type SettingsSearchCorpusInput = {
  index: readonly SettingsSearchIndexEntry[];
  /** Every section in nav order, with its category heading. */
  sections: ReadonlyArray<{
    id: SettingsSection;
    label: string;
    category: string;
    keywords?: readonly string[];
  }>;
  /** A section's nav children: Federation's cards, the messaging platforms… */
  pages: (section: SettingsSection) => readonly SettingsSearchPage[];
  /** The pages an index entry on page `*` repeats on: one per agent. */
  agentPages: readonly SettingsSearchPage[];
  requirements: Partial<Record<SettingsSearchRequirement, SettingsSearchRequirementState>>;
  /**
   * What a whole section waits on before any of its settings render
   * (Messaging's safety acknowledgement). It applies to every setting and card
   * the index holds for that section, ahead of the setting's own requirement.
   */
  sectionRequirements?: Partial<Record<SettingsSection, SettingsSearchRequirementState>>;
};

/**
 * The searchable corpus in nav order: each section, its nav children, then
 * its cards and settings from the generated index.
 */
export function buildSettingsSearchItems(input: SettingsSearchCorpusInput): SettingsSearchItem[] {
  const items: SettingsSearchItem[] = [];
  const seen = new Set<string>();
  const push = (item: SettingsSearchItem) => {
    if (seen.has(item.id)) return;
    seen.add(item.id);
    items.push(item);
  };
  const indexBySection = new Map<SettingsSection, SettingsSearchIndexEntry[]>();
  for (const entry of input.index) {
    const entries = indexBySection.get(entry.section);
    if (entries) entries.push(entry);
    else indexBySection.set(entry.section, [entry]);
  }

  for (const section of input.sections) {
    push({
      id: `page:${section.id}`,
      kind: "page",
      label: section.label,
      path: [section.category],
      keywords: section.keywords,
      target: { section: section.id },
    });
    const pages = input.pages(section.id);
    for (const page of pages) {
      if (page.sub === undefined || page.label === section.label) continue;
      push({
        id: `page:${section.id}:${page.sub}`,
        kind: "page",
        label: page.label,
        ...(section.id === "models" && page.sub === "model-providers"
          ? { keywords: ["OpenRouter", "Ollama", "LM Studio", "base URL", "custom endpoint", "OpenAI-compatible", "Outpost model", "third-party"] }
          : {}),
        path: [section.label],
        target: { section: section.id, sub: page.sub },
      });
    }

    for (const entry of indexBySection.get(section.id) ?? []) {
      const entryPages: ReadonlyArray<SettingsSearchPage | undefined> = entry.page === "*"
        ? input.agentPages
        : entry.page
          ? [pages.find((page) => page.sub === entry.page) ?? { sub: entry.page, label: "" }]
          : [undefined];
      for (const page of entryPages) {
        const requirement = [
          input.sectionRequirements?.[section.id],
          entry.requires ? input.requirements[entry.requires] : undefined,
        ].find((candidate) => candidate !== undefined && !candidate.available);
        const unavailable = requirement !== undefined;
        const path = [
          section.label,
          ...(page?.label ? [page.label] : []),
          ...(entry.sectionTitle && entry.sectionTitle !== page?.label ? [entry.sectionTitle] : []),
        ];
        push({
          id: [entry.kind, section.id, page?.sub ?? "", entry.sectionSlug ?? "", entry.label].join(":"),
          kind: entry.kind,
          label: entry.label,
          path,
          keywords: entry.keywords,
          description: entry.description,
          ...(unavailable ? { unavailableReason: requirement.reason } : {}),
          target: unavailable
            ? requirement.fix
            : {
                section: section.id,
                ...(page?.sub ? { sub: page.sub } : {}),
                reveal: {
                  kind: entry.kind,
                  label: entry.label,
                  ...(entry.sectionSlug ? { sectionSlug: entry.sectionSlug } : {}),
                  ...(entry.group ? { group: true } : {}),
                },
              },
        });
      }
    }
  }
  return items;
}

/** Lowercase, accents dropped, every run of punctuation one space. */
export function normalizeSettingsSearchText(text: string): string {
  return text
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

export function settingsSearchTokens(query: string): string[] {
  const normalized = normalizeSettingsSearchText(query);
  return normalized === "" ? [] : normalized.split(" ");
}

/** Everything an item can be found by, normalized: what a match requires. */
export function settingsSearchHaystack(item: SettingsSearchItem): string {
  return normalizeSettingsSearchText(
    [item.label, ...(item.keywords ?? []), ...item.path, item.description ?? ""].join(" "),
  );
}

function wordStartsWith(text: string, token: string): boolean {
  return ` ${text}`.includes(` ${token}`);
}

/**
 * How well an item matches, or `undefined` when it does not.
 *
 * An item matches when every token occurs somewhere it can be found by. The
 * score only orders matches: the label counts most, then keywords, then the
 * path, then the description; a token that starts a word counts more than
 * one inside it, and a label the query equals or begins outranks the rest.
 */
export function scoreSettingsSearchItem(
  item: SettingsSearchItem,
  tokens: readonly string[],
): number | undefined {
  if (tokens.length === 0) return undefined;
  const label = normalizeSettingsSearchText(item.label);
  const keywords = normalizeSettingsSearchText((item.keywords ?? []).join(" "));
  const path = normalizeSettingsSearchText(item.path.join(" "));
  const description = normalizeSettingsSearchText(item.description ?? "");
  let score = 0;
  for (const token of tokens) {
    const fields: Array<[string, number, number]> = [
      [label, 40, 16],
      [keywords, 24, 10],
      [path, 12, 6],
      [description, 4, 2],
    ];
    let best = 0;
    for (const [text, wordStart, inside] of fields) {
      if (wordStartsWith(text, token)) best = Math.max(best, wordStart);
      else if (text.includes(token)) best = Math.max(best, inside);
    }
    if (best === 0) return undefined;
    score += best;
  }
  const query = tokens.join(" ");
  if (label === query) score += 120;
  else if (label.startsWith(query)) score += 60;
  else if (wordStartsWith(label, query)) score += 30;
  // A page answers "where is X" before the settings on it.
  if (item.kind === "page") score += 8;
  else if (item.kind === "section") score += 4;
  return score;
}

/**
 * Whether the query names the item: every token occurs in its label,
 * keywords or path, not only in its description. The ⌘K palette lists only
 * these. A description is long prose, so a common word ("terminal", "error")
 * finds some setting there almost every time, and that match would take the
 * place of the palette's search of message content.
 */
export function settingsSearchNamesItem(
  item: SettingsSearchItem,
  tokens: readonly string[],
): boolean {
  if (tokens.length === 0) return false;
  const named = normalizeSettingsSearchText(
    [item.label, ...(item.keywords ?? []), ...item.path].join(" "),
  );
  return tokens.every((token) => named.includes(token));
}

export type SettingsSearchResults = {
  results: SettingsSearchItem[];
  /** Matches in all, including any past the limit. */
  total: number;
};

/** Longer queries (a paste) are scored on their start only. */
export const SETTINGS_SEARCH_QUERY_LIMIT = 200;

/** Matches, best first; ties keep nav order. */
export function searchSettings(
  items: readonly SettingsSearchItem[],
  query: string,
  limit = 50,
): SettingsSearchResults {
  const tokens = settingsSearchTokens(query.slice(0, SETTINGS_SEARCH_QUERY_LIMIT));
  const scored: Array<{ item: SettingsSearchItem; score: number; order: number }> = [];
  items.forEach((item, order) => {
    const score = scoreSettingsSearchItem(item, tokens);
    if (score !== undefined) scored.push({ item, score, order });
  });
  scored.sort((left, right) => right.score - left.score || left.order - right.order);
  return { results: scored.slice(0, limit).map((entry) => entry.item), total: scored.length };
}

/**
 * The label split where query tokens match, for bolding them. Matched on
 * the raw label case-insensitively, so the label's own text is never
 * rewritten.
 */
export function settingsSearchLabelParts(
  label: string,
  query: string,
): Array<{ text: string; match: boolean }> {
  const tokens = settingsSearchTokens(query).sort((left, right) => right.length - left.length);
  if (tokens.length === 0) return [{ text: label, match: false }];
  const lower = label.toLowerCase();
  // A letter whose lowercase is longer (İ) would shift every index after it.
  if (lower.length !== label.length) return [{ text: label, match: false }];
  const marked = new Array<boolean>(label.length).fill(false);
  for (const token of tokens) {
    for (let from = lower.indexOf(token); from !== -1; from = lower.indexOf(token, from + 1)) {
      for (let index = from; index < from + token.length; index += 1) marked[index] = true;
    }
  }
  const parts: Array<{ text: string; match: boolean }> = [];
  for (let index = 0; index < label.length; index += 1) {
    const last = parts.at(-1);
    if (last && last.match === marked[index]) last.text += label[index];
    else parts.push({ text: label[index]!, match: marked[index]! });
  }
  return parts;
}
