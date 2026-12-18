import type {
  AppServerThreadArtifactChange,
  AppServerThreadArtifactDetail,
  AppServerThreadArtifactRef,
  AppServerThreadEntry,
} from "./contracts/normalized-app-server";

export type ThreadArtifactState = "published" | "updated" | "read" | "deleted";

export type ThreadArtifactRecord = {
  key: string;
  id?: string;
  /** Canonical HTTPS URL; absent for deleted artifacts. */
  url?: string;
  title: string;
  state: ThreadArtifactState;
  version?: string;
  pageName?: string;
  touchedAt?: number;
  lastTurnId?: string;
  lastTurnTimeMs?: number;
};

export type TurnArtifactVerb = "new" | "updated";

export type TurnArtifactItem = {
  key: string;
  id?: string;
  url: string;
  title: string;
  verb?: TurnArtifactVerb;
  version?: string;
  pageName?: string;
};

type ParsedUrl = {
  protocol: string;
  hostname: string;
  origin: string;
  pathname: string;
  search: string;
  username: string;
  password: string;
};
// Every runtime (Electron main, renderer, Node tests) has the WHATWG URL global.
declare const URL: new (input: string) => ParsedUrl;

const CLAUDE_CODE_ARTIFACT_UUID_RE =
  /^\/code\/artifact\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/?$/i;
const CLAUDE_CANONICAL_ARTIFACT_RE = /^\/artifact\/[^/]+\/?$/i;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ARTIFACT_PATH_SEGMENT_RE = /^(\/(?:code\/)?artifact\/)([^/]+)(.*)$/i;

/** An https link the UI may open. A link carrying credentials is not one. */
export function httpsArtifactUrl(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return undefined;
  }
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "https:" && !parsed.username && !parsed.password
      ? trimmed
      : undefined;
  } catch {
    return undefined;
  }
}

/** Normalizes an explicit artifact id (lowercasing UUIDs for reliable matching). */
export function normalizeArtifactId(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) {
    return undefined;
  }
  return UUID_RE.test(trimmed) ? trimmed.toLowerCase() : trimmed;
}

/**
 * Extracts the artifact UUID from `https://claude.ai/code/artifact/{uuid}`.
 * That URL form addresses the same artifact whose publish result returns
 * `artifact_id: "{uuid}"` and canonical `https://claude.ai/artifact/{id}`.
 */
export function extractCodeArtifactUuid(url: string | undefined): string | undefined {
  const safe = httpsArtifactUrl(url);
  if (!safe) {
    return undefined;
  }
  try {
    const parsed = new URL(safe);
    if (parsed.hostname.toLowerCase() !== "claude.ai") {
      return undefined;
    }
    const match = CLAUDE_CODE_ARTIFACT_UUID_RE.exec(parsed.pathname);
    return match?.[1]?.toLowerCase();
  } catch {
    return undefined;
  }
}

/** Normalized URL key for deduplication (ignores trailing slash and fragment). */
export function normalizeArtifactUrlKey(url: string | undefined): string | undefined {
  const safe = httpsArtifactUrl(url);
  if (!safe) {
    return undefined;
  }
  try {
    const parsed = new URL(safe);
    const pathname = parsed.pathname.replace(/\/+$/u, "");
    return `${parsed.origin.toLowerCase()}${pathname}${parsed.search}`;
  } catch {
    return undefined;
  }
}

/** Whether `url` is claude.ai's canonical `/artifact/{id}` form. */
export function isCanonicalArtifactUrl(url: string | undefined): boolean {
  const safe = httpsArtifactUrl(url);
  if (!safe) {
    return false;
  }
  try {
    const parsed = new URL(safe);
    return (
      parsed.hostname.toLowerCase() === "claude.ai"
      && CLAUDE_CANONICAL_ARTIFACT_RE.test(parsed.pathname)
    );
  } catch {
    return false;
  }
}

/** Prefers the canonical `claude.ai/artifact/{id}` URL over `/code/artifact/{uuid}`. */
function pickPreferredArtifactUrl(
  existing: string | undefined,
  incoming: string | undefined,
): string | undefined {
  const safeIncoming = httpsArtifactUrl(incoming);
  const safeExisting = httpsArtifactUrl(existing);
  if (!safeIncoming) {
    return safeExisting;
  }
  if (!safeExisting) {
    return safeIncoming;
  }
  if (isCanonicalArtifactUrl(safeExisting) && !isCanonicalArtifactUrl(safeIncoming)) {
    return safeExisting;
  }
  return safeIncoming;
}

/** Formats a version token as `vN` without doubling a leading `v`. */
export function formatArtifactVersion(version: string | undefined): string | undefined {
  const trimmed = version?.trim();
  if (!trimmed) {
    return undefined;
  }
  return /^v/i.test(trimmed) ? `v${trimmed.slice(1)}` : `v${trimmed}`;
}

/** Shortened URL for a new artifact's meta line (e.g. `claude.ai/artifact/q7Rk2…`). */
export function formatShortArtifactUrl(url: string): string {
  try {
    const parsed = new URL(url);
    const host = parsed.hostname;
    const pathname = parsed.pathname.replace(/\/+$/u, "");
    const match = ARTIFACT_PATH_SEGMENT_RE.exec(pathname);
    if (match) {
      const prefix = match[1]!;
      const segment = match[2]!;
      const shortened = segment.length > 8 ? `${segment.slice(0, 5)}…` : segment;
      return `${host}${prefix}${shortened}`;
    }
    const combined = `${host}${pathname}`;
    return combined.length > 36 ? `${combined.slice(0, 35)}…` : combined;
  } catch {
    return url;
  }
}

/** Hostname for the artifact meta line (e.g. `claude.ai`). */
export function formatArtifactHost(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return "claude.ai";
  }
}

/**
 * Reads artifact refs from an entry. Prefers entry-level `entry.artifacts` so
 * collapsed history carrying `detailsRef` and empty inline `details` stays
 * readable without hydrating details, and avoids double-counting when both
 * entry-level and detail-level refs are present.
 */
export function artifactRefsFromEntry(
  entry: AppServerThreadEntry,
): readonly AppServerThreadArtifactRef[] {
  if (entry.type !== "activity") {
    return [];
  }
  if (entry.artifacts && entry.artifacts.length > 0) {
    return entry.artifacts;
  }
  const refs: AppServerThreadArtifactRef[] = [];
  for (const detail of entry.details) {
    if (detail.artifact && detail.status !== "failed") {
      refs.push(detail.artifact);
    }
  }
  return refs;
}

/**
 * An event's artifact identity. `url` is the artifact's own link; `pageLink`
 * is the fragment naming the page the event named (a design canvas's
 * `#page-…`). They are kept apart because the link form is chosen across
 * events (canonical over `/code/artifact/…`) while the page belongs to the
 * publish that named it.
 */
function resolveArtifactIdentity(ref: AppServerThreadArtifactDetail): {
  id?: string;
  url?: string;
  urlKey?: string;
  pageLink?: string;
} {
  const linked = httpsArtifactUrl(ref.url);
  const hash = linked?.indexOf("#") ?? -1;
  const url = linked && hash >= 0 ? linked.slice(0, hash) : linked;
  const pageLink = linked && hash >= 0 && hash < linked.length - 1 ? linked.slice(hash) : undefined;
  const id = normalizeArtifactId(ref.id) ?? extractCodeArtifactUuid(url);
  const urlKey = normalizeArtifactUrlKey(url);
  return { id, url, urlKey, pageLink };
}

function fallbackArtifactTitle(url: string | undefined): string {
  return url ? formatShortArtifactUrl(url) : "Artifact";
}

function entryEventTime(
  entry: AppServerThreadEntry,
  ref: AppServerThreadArtifactRef,
): number | undefined {
  if (typeof ref.touchedAt === "number") {
    return ref.touchedAt;
  }
  if (typeof entry.createdAt === "number") {
    return entry.createdAt;
  }
  if (typeof entry.turn?.completedAt === "number") {
    return entry.turn.completedAt;
  }
  return entry.turn?.startedAt;
}

function entryTurnTime(entry: AppServerThreadEntry): number | undefined {
  return entry.turn?.completedAt ?? entry.turn?.startedAt ?? entry.createdAt;
}

type MutableThreadArtifact = {
  id?: string;
  url?: string;
  knownUrls: Set<string>;
  title: string;
  hasExplicitTitle: boolean;
  state: ThreadArtifactState;
  version?: string;
  pageName?: string;
  /** Fragment linking to the page the latest publish named. */
  pageLink?: string;
  touchedAt?: number;
  lastOrder: number;
  lastTurnId?: string;
  lastTurnTimeMs?: number;
};

function mergeThreadRecords(
  records: MutableThreadArtifact[],
  byId: Map<string, MutableThreadArtifact>,
  byUrl: Map<string, MutableThreadArtifact>,
  primary: MutableThreadArtifact,
  secondary: MutableThreadArtifact,
): MutableThreadArtifact {
  if (primary === secondary) {
    return primary;
  }
  // Authoritative lifecycle states (`published`, `updated`, `deleted`) take
  // precedence over passive `read`, and among authoritative states the newer
  // `lastOrder` wins so bridging matches single-URL transition order.
  const rank = (state: ThreadArtifactState): number => {
    switch (state) {
      case "deleted":
      case "updated":
      case "published":
        return 2;
      case "read":
        return 1;
    }
  };
  const primaryWins =
    rank(primary.state) > rank(secondary.state)
    || (rank(primary.state) === rank(secondary.state) && primary.lastOrder >= secondary.lastOrder);
  const target = primaryWins ? primary : secondary;
  const donor = primaryWins ? secondary : primary;

  target.id = target.id ?? donor.id;
  if (target.state !== "deleted") {
    target.url = pickPreferredArtifactUrl(target.url, donor.url);
  }
  for (const knownUrl of donor.knownUrls) {
    target.knownUrls.add(knownUrl);
    byUrl.set(knownUrl, target);
  }
  if (target.id) {
    byId.set(target.id, target);
  }
  if (!target.hasExplicitTitle && donor.hasExplicitTitle) {
    target.title = donor.title;
    target.hasExplicitTitle = true;
  } else if (!target.hasExplicitTitle && target.url) {
    target.title = fallbackArtifactTitle(target.url);
  }
  if (!target.version && donor.version) {
    target.version = donor.version;
  }
  if (!target.pageName && !target.pageLink) {
    target.pageName = donor.pageName;
    target.pageLink = donor.pageLink;
  }
  if (donor.lastOrder > target.lastOrder && target.state === donor.state) {
    target.lastOrder = donor.lastOrder;
    target.touchedAt = donor.touchedAt ?? target.touchedAt;
    target.lastTurnId = donor.lastTurnId ?? target.lastTurnId;
    target.lastTurnTimeMs = donor.lastTurnTimeMs ?? target.lastTurnTimeMs;
  }

  const donorIndex = records.indexOf(donor);
  if (donorIndex >= 0) {
    records.splice(donorIndex, 1);
  }
  return target;
}

function findOrBridgeThreadRecord(
  records: MutableThreadArtifact[],
  byId: Map<string, MutableThreadArtifact>,
  byUrl: Map<string, MutableThreadArtifact>,
  id: string | undefined,
  urlKey: string | undefined,
): MutableThreadArtifact | undefined {
  const fromId = id ? byId.get(id) : undefined;
  const fromUrl = urlKey ? byUrl.get(urlKey) : undefined;
  if (fromId && fromUrl && fromId !== fromUrl) {
    return mergeThreadRecords(records, byId, byUrl, fromId, fromUrl);
  }
  return fromId ?? fromUrl;
}

function registerThreadRecordKeys(
  record: MutableThreadArtifact,
  byId: Map<string, MutableThreadArtifact>,
  byUrl: Map<string, MutableThreadArtifact>,
  id: string | undefined,
  urlKey: string | undefined,
): void {
  if (id) {
    record.id = record.id ?? id;
    byId.set(id, record);
  }
  if (urlKey) {
    record.knownUrls.add(urlKey);
    byUrl.set(urlKey, record);
  }
}

/**
 * Derives the Details › Changes › Artifacts list from transcript entries.
 *
 * Rules (section 06):
 * - Key by result `artifact_id` (including UUIDs from `/code/artifact/{uuid}`),
 *   then by normalized result `url`, never by input `url`.
 * - `created` -> `published`, `updated` -> `updated` with latest version/page.
 * - `unchanged` and `opened` -> no change to the Details entry.
 * - `read` -> `read` only when the thread hasn't published/updated/deleted it;
 *   merges into an existing entry when the URL/id is already known.
 * - `touched` (`upload_asset`, `delete_asset`, `pin`, `unpin`, `watch`,
 *   `unwatch`, `status`, `comments`, `data`) -> updates an existing non-deleted
 *   entry's time/turn; never creates an entry.
 * - `deleted` -> struck through, no link, uncounted.
 * - Sorted newest-touched first, one row per artifact.
 */
export function collectThreadArtifacts(
  entries: readonly AppServerThreadEntry[],
): ThreadArtifactRecord[] {
  const records: MutableThreadArtifact[] = [];
  const byId = new Map<string, MutableThreadArtifact>();
  const byUrl = new Map<string, MutableThreadArtifact>();
  let order = 0;

  for (const entry of entries) {
    const refs = artifactRefsFromEntry(entry);
    if (refs.length === 0) {
      continue;
    }
    const turnId = entry.turn?.id;
    const turnTimeMs = entryTurnTime(entry);

    for (const ref of refs) {
      const change: AppServerThreadArtifactChange = ref.change;
      if (change === "unchanged" || change === "opened") {
        continue;
      }
      const { id, url, urlKey, pageLink } = resolveArtifactIdentity(ref);
      if (!id && !urlKey) {
        continue;
      }
      const eventOrder = ++order;
      const touchedAt = entryEventTime(entry, ref);
      const explicitTitle = ref.title?.trim() || undefined;
      const version = formatArtifactVersion(ref.version);
      const pageName = ref.pageName?.trim() || undefined;
      const existing = findOrBridgeThreadRecord(records, byId, byUrl, id, urlKey);

      if (change === "touched") {
        if (!existing || existing.state === "deleted") {
          continue;
        }
        registerThreadRecordKeys(existing, byId, byUrl, id, urlKey);
        if (url) {
          existing.url = pickPreferredArtifactUrl(existing.url, url);
        }
        if (explicitTitle && !existing.hasExplicitTitle) {
          existing.title = explicitTitle;
          existing.hasExplicitTitle = true;
        } else if (!existing.hasExplicitTitle && existing.url) {
          existing.title = fallbackArtifactTitle(existing.url);
        }
        existing.touchedAt = touchedAt ?? existing.touchedAt;
        existing.lastOrder = eventOrder;
        existing.lastTurnId = turnId ?? existing.lastTurnId;
        existing.lastTurnTimeMs = turnTimeMs ?? existing.lastTurnTimeMs;
        continue;
      }

      if (change === "deleted") {
        if (existing) {
          registerThreadRecordKeys(existing, byId, byUrl, id, urlKey);
          existing.state = "deleted";
          existing.url = undefined;
          if (explicitTitle) {
            existing.title = explicitTitle;
            existing.hasExplicitTitle = true;
          }
          existing.touchedAt = touchedAt ?? existing.touchedAt;
          existing.lastOrder = eventOrder;
          existing.lastTurnId = turnId ?? existing.lastTurnId;
          existing.lastTurnTimeMs = turnTimeMs ?? existing.lastTurnTimeMs;
        } else {
          const created: MutableThreadArtifact = {
            id,
            url: undefined,
            knownUrls: new Set(urlKey ? [urlKey] : []),
            title: explicitTitle ?? fallbackArtifactTitle(url),
            hasExplicitTitle: Boolean(explicitTitle),
            state: "deleted",
            touchedAt,
            lastOrder: eventOrder,
            lastTurnId: turnId,
            lastTurnTimeMs: turnTimeMs,
          };
          records.push(created);
          registerThreadRecordKeys(created, byId, byUrl, id, urlKey);
        }
        continue;
      }

      if (!url) {
        continue;
      }

      if (change === "read") {
        if (existing) {
          registerThreadRecordKeys(existing, byId, byUrl, id, urlKey);
          if (existing.state === "deleted") {
            continue;
          }
          existing.url = pickPreferredArtifactUrl(existing.url, url);
          if (explicitTitle && !existing.hasExplicitTitle) {
            existing.title = explicitTitle;
            existing.hasExplicitTitle = true;
          } else if (!existing.hasExplicitTitle && existing.url) {
            existing.title = fallbackArtifactTitle(existing.url);
          }
          if (existing.state === "read") {
            if (explicitTitle) {
              existing.title = explicitTitle;
              existing.hasExplicitTitle = true;
            }
            existing.touchedAt = touchedAt ?? existing.touchedAt;
            existing.lastOrder = eventOrder;
            existing.lastTurnId = turnId ?? existing.lastTurnId;
            existing.lastTurnTimeMs = turnTimeMs ?? existing.lastTurnTimeMs;
          }
        } else {
          const created: MutableThreadArtifact = {
            id,
            url,
            knownUrls: new Set(urlKey ? [urlKey] : []),
            title: explicitTitle ?? fallbackArtifactTitle(url),
            hasExplicitTitle: Boolean(explicitTitle),
            state: "read",
            touchedAt,
            lastOrder: eventOrder,
            lastTurnId: turnId,
            lastTurnTimeMs: turnTimeMs,
          };
          records.push(created);
          registerThreadRecordKeys(created, byId, byUrl, id, urlKey);
        }
        continue;
      }

      // `created` or `updated`
      const nextState: ThreadArtifactState = change === "created" ? "published" : "updated";
      if (existing) {
        registerThreadRecordKeys(existing, byId, byUrl, id, urlKey);
        existing.state = nextState;
        existing.url = pickPreferredArtifactUrl(existing.url, url);
        if (explicitTitle) {
          existing.title = explicitTitle;
          existing.hasExplicitTitle = true;
        } else if (!existing.hasExplicitTitle && existing.url) {
          existing.title = fallbackArtifactTitle(existing.url);
        }
        existing.version = version ?? (nextState === "published" ? undefined : existing.version);
        existing.pageName = pageName;
        existing.pageLink = pageLink;
        existing.touchedAt = touchedAt ?? existing.touchedAt;
        existing.lastOrder = eventOrder;
        existing.lastTurnId = turnId ?? existing.lastTurnId;
        existing.lastTurnTimeMs = turnTimeMs ?? existing.lastTurnTimeMs;
      } else {
        const created: MutableThreadArtifact = {
          id,
          url,
          knownUrls: new Set(urlKey ? [urlKey] : []),
          title: explicitTitle ?? fallbackArtifactTitle(url),
          hasExplicitTitle: Boolean(explicitTitle),
          state: nextState,
          version,
          pageName,
          pageLink,
          touchedAt,
          lastOrder: eventOrder,
          lastTurnId: turnId,
          lastTurnTimeMs: turnTimeMs,
        };
        records.push(created);
        registerThreadRecordKeys(created, byId, byUrl, id, urlKey);
      }
    }
  }

  return records
    .sort((left, right) => right.lastOrder - left.lastOrder)
    .map((record) => ({
      key: record.id ?? [...record.knownUrls][0] ?? record.title,
      ...(record.id ? { id: record.id } : {}),
      ...(record.url ? { url: `${record.url}${record.pageLink ?? ""}` } : {}),
      title: record.title,
      state: record.state,
      ...(record.version ? { version: record.version } : {}),
      ...(record.pageName ? { pageName: record.pageName } : {}),
      ...(typeof record.touchedAt === "number" ? { touchedAt: record.touchedAt } : {}),
      ...(record.lastTurnId ? { lastTurnId: record.lastTurnId } : {}),
      ...(typeof record.lastTurnTimeMs === "number" ? { lastTurnTimeMs: record.lastTurnTimeMs } : {}),
    }));
}

/** Number of artifacts that count in Details › Changes (published + updated). */
export function countChangesArtifacts(
  artifacts: readonly ThreadArtifactRecord[],
): number {
  let count = 0;
  for (const artifact of artifacts) {
    if (artifact.state === "published" || artifact.state === "updated") {
      count += 1;
    }
  }
  return count;
}

type MutableTurnArtifact = {
  id?: string;
  url: string;
  knownUrls: Set<string>;
  title: string;
  hasExplicitTitle: boolean;
  verb?: TurnArtifactVerb;
  version?: string;
  pageName?: string;
  /** Fragment linking to the page this turn's latest publish named. */
  pageLink?: string;
  firstOrder: number;
  lastPublishOrder: number;
  lastTitleOrder: number;
};

type KnownArtifactMetadata = {
  id?: string;
  url?: string;
  knownUrls: Set<string>;
  title?: string;
  titleOrder: number;
};

/**
 * Derives turn-end artifact card items per turn id, in first-touched order
 * within each turn.
 *
 * Rules (section 03 & 06d):
 * - Includes artifacts the turn published (`created`/`updated`) or `opened`.
 * - `unchanged`, `read`, and `touched` never create a turn card row.
 * - Multiple publishes of one artifact in a turn collapse into one row naming
 *   the last version and keeping the first-touched position.
 * - Deleting an artifact in the same turn removes it from that turn's card.
 * - Two URL forms (`/artifact/{id}` and `/code/artifact/{uuid}`) merge via
 *   `artifact_id` and normalized result URL.
 */
export function collectTurnArtifactsByTurn(
  entries: readonly AppServerThreadEntry[],
  options?: { priorEntries?: readonly AppServerThreadEntry[] },
): Map<string, TurnArtifactItem[]> {
  const result = new Map<string, TurnArtifactItem[]>();
  const knownById = new Map<string, KnownArtifactMetadata>();
  const knownByUrl = new Map<string, KnownArtifactMetadata>();
  let knownOrder = 0;

  const findOrBridgeKnown = (
    id: string | undefined,
    urlKey: string | undefined,
  ): KnownArtifactMetadata | undefined => {
    const fromId = id ? knownById.get(id) : undefined;
    const fromUrl = urlKey ? knownByUrl.get(urlKey) : undefined;
    if (fromId && fromUrl && fromId !== fromUrl) {
      fromId.id = fromId.id ?? fromUrl.id;
      fromId.url = pickPreferredArtifactUrl(fromId.url, fromUrl.url);
      if (
        fromUrl.title
        && (!fromId.title || fromUrl.titleOrder >= fromId.titleOrder)
      ) {
        fromId.title = fromUrl.title;
        fromId.titleOrder = fromUrl.titleOrder;
      }
      for (const known of fromUrl.knownUrls) {
        fromId.knownUrls.add(known);
        knownByUrl.set(known, fromId);
      }
      if (fromUrl.id) {
        knownById.set(fromUrl.id, fromId);
      }
      return fromId;
    }
    return fromId ?? fromUrl;
  };

  const rememberKnown = (
    id: string | undefined,
    url: string | undefined,
    urlKey: string | undefined,
    title: string | undefined,
  ): KnownArtifactMetadata | undefined => {
    const existing = findOrBridgeKnown(id, urlKey);
    const meta: KnownArtifactMetadata = existing ?? {
      knownUrls: new Set(),
      titleOrder: 0,
    };
    if (id) {
      meta.id = meta.id ?? id;
      knownById.set(id, meta);
    }
    if (url) {
      meta.url = pickPreferredArtifactUrl(meta.url, url);
    }
    if (urlKey) {
      meta.knownUrls.add(urlKey);
      knownByUrl.set(urlKey, meta);
    }
    if (title) {
      meta.title = title;
      meta.titleOrder = ++knownOrder;
    }
    return meta;
  };

  type TurnAccumulator = {
    rows: MutableTurnArtifact[];
    byId: Map<string, MutableTurnArtifact>;
    byUrl: Map<string, MutableTurnArtifact>;
    order: number;
  };

  const turns = new Map<string, TurnAccumulator>();
  const getTurn = (turnId: string): TurnAccumulator => {
    let acc = turns.get(turnId);
    if (!acc) {
      acc = { rows: [], byId: new Map(), byUrl: new Map(), order: 0 };
      turns.set(turnId, acc);
    }
    return acc;
  };

  const findOrBridgeTurnRow = (
    acc: TurnAccumulator,
    id: string | undefined,
    urlKey: string | undefined,
  ): MutableTurnArtifact | undefined => {
    const fromId = id ? acc.byId.get(id) : undefined;
    const fromUrl = urlKey ? acc.byUrl.get(urlKey) : undefined;
    if (fromId && fromUrl && fromId !== fromUrl) {
      // Keep the earlier first-touched slot.
      const target = fromId.firstOrder <= fromUrl.firstOrder ? fromId : fromUrl;
      const donor = target === fromId ? fromUrl : fromId;
      target.id = target.id ?? donor.id;
      target.url = pickPreferredArtifactUrl(target.url, donor.url) ?? target.url;
      for (const known of donor.knownUrls) {
        target.knownUrls.add(known);
        acc.byUrl.set(known, target);
      }
      if (target.id) {
        acc.byId.set(target.id, target);
      }
      if (
        donor.hasExplicitTitle
        && (!target.hasExplicitTitle || donor.lastTitleOrder > target.lastTitleOrder)
      ) {
        target.title = donor.title;
        target.hasExplicitTitle = true;
        target.lastTitleOrder = donor.lastTitleOrder;
      }
      if (
        donor.verb
        && (!target.verb || donor.lastPublishOrder > target.lastPublishOrder)
      ) {
        target.verb = donor.verb;
        target.version = donor.version ?? (donor.verb === "new" ? undefined : target.version);
        target.pageName = donor.pageName;
        target.pageLink = donor.pageLink;
        target.lastPublishOrder = donor.lastPublishOrder;
      } else if (target.verb === "updated" && !target.version && donor.version) {
        target.version = donor.version;
      }
      const idx = acc.rows.indexOf(donor);
      if (idx >= 0) {
        acc.rows.splice(idx, 1);
      }
      return target;
    }
    return fromId ?? fromUrl;
  };

  const removeTurnRow = (
    acc: TurnAccumulator,
    row: MutableTurnArtifact,
  ): void => {
    if (row.id && acc.byId.get(row.id) === row) {
      acc.byId.delete(row.id);
    }
    for (const urlKey of row.knownUrls) {
      if (acc.byUrl.get(urlKey) === row) {
        acc.byUrl.delete(urlKey);
      }
    }
    const idx = acc.rows.indexOf(row);
    if (idx >= 0) {
      acc.rows.splice(idx, 1);
    }
  };

  if (options?.priorEntries) {
    for (const entry of options.priorEntries) {
      const refs = artifactRefsFromEntry(entry);
      if (refs.length === 0) {
        continue;
      }
      for (const ref of refs) {
        if (ref.change === "deleted") {
          continue;
        }
        const { id, url, urlKey } = resolveArtifactIdentity(ref);
        const explicitTitle = ref.title?.trim() || undefined;
        const priorKnown = findOrBridgeKnown(id, urlKey);
        const resolvedId = id ?? priorKnown?.id;
        rememberKnown(resolvedId, url, urlKey, explicitTitle);
      }
    }
  }

  for (const entry of entries) {
    const refs = artifactRefsFromEntry(entry);
    if (refs.length === 0) {
      continue;
    }
    const turnId = entry.turn?.id;

    for (const ref of refs) {
      const { id, url, urlKey, pageLink } = resolveArtifactIdentity(ref);
      const explicitTitle = ref.title?.trim() || undefined;
      const priorKnown = findOrBridgeKnown(id, urlKey);
      const resolvedId = id ?? priorKnown?.id;

      if (ref.change !== "deleted") {
        rememberKnown(resolvedId, url, urlKey, explicitTitle);
      }

      if (!turnId) {
        continue;
      }

      if (ref.change === "deleted") {
        const acc = turns.get(turnId);
        if (acc) {
          const existing = findOrBridgeTurnRow(acc, resolvedId, urlKey);
          if (existing) {
            removeTurnRow(acc, existing);
          }
        }
        continue;
      }

      if (ref.change !== "created" && ref.change !== "updated" && ref.change !== "opened") {
        continue;
      }
      if (!url) {
        continue;
      }

      const acc = getTurn(turnId);
      const existing = findOrBridgeTurnRow(acc, resolvedId, urlKey);
      const version = formatArtifactVersion(ref.version);
      const pageName = ref.pageName?.trim() || undefined;
      const resolvedUrl = pickPreferredArtifactUrl(priorKnown?.url, url) ?? url;
      const resolvedTitle = explicitTitle ?? priorKnown?.title;

      const eventOrder = ++acc.order;
      if (existing) {
        if (resolvedId) {
          existing.id = existing.id ?? resolvedId;
          acc.byId.set(resolvedId, existing);
        }
        if (urlKey) {
          existing.knownUrls.add(urlKey);
          acc.byUrl.set(urlKey, existing);
        }
        existing.url = pickPreferredArtifactUrl(existing.url, resolvedUrl) ?? existing.url;
        if (explicitTitle) {
          existing.title = explicitTitle;
          existing.hasExplicitTitle = true;
          existing.lastTitleOrder = eventOrder;
        } else if (!existing.hasExplicitTitle && resolvedTitle) {
          existing.title = resolvedTitle;
          existing.hasExplicitTitle = true;
          existing.lastTitleOrder = eventOrder;
        }
        if (ref.change === "created") {
          existing.verb = "new";
          existing.version = version;
          existing.pageName = pageName;
          existing.pageLink = pageLink;
          existing.lastPublishOrder = eventOrder;
        } else if (ref.change === "updated") {
          existing.verb = "updated";
          existing.version = version ?? existing.version;
          existing.pageName = pageName;
          existing.pageLink = pageLink;
          existing.lastPublishOrder = eventOrder;
        }
        // `opened` on an already-present row keeps its publish verb/version.
      } else {
        const row: MutableTurnArtifact = {
          id: resolvedId,
          url: resolvedUrl,
          knownUrls: new Set(urlKey ? [urlKey] : []),
          title: resolvedTitle ?? fallbackArtifactTitle(resolvedUrl),
          hasExplicitTitle: Boolean(resolvedTitle),
          verb: ref.change === "created" ? "new" : ref.change === "updated" ? "updated" : undefined,
          version: ref.change === "opened" ? undefined : version,
          pageName: ref.change === "opened" ? undefined : pageName,
          pageLink: ref.change === "opened" ? undefined : pageLink,
          firstOrder: eventOrder,
          lastPublishOrder: ref.change === "opened" ? 0 : eventOrder,
          lastTitleOrder: resolvedTitle ? eventOrder : 0,
        };
        acc.rows.push(row);
        if (resolvedId) {
          acc.byId.set(resolvedId, row);
        }
        if (urlKey) {
          acc.byUrl.set(urlKey, row);
        }
      }
    }
  }

  for (const [turnId, acc] of turns) {
    if (acc.rows.length === 0) {
      continue;
    }
    acc.rows.sort((left, right) => left.firstOrder - right.firstOrder);
    result.set(
      turnId,
      acc.rows.map((row) => ({
        key: row.id ?? [...row.knownUrls][0] ?? row.url,
        ...(row.id ? { id: row.id } : {}),
        url: `${row.url}${row.pageLink ?? ""}`,
        title: row.hasExplicitTitle ? row.title : fallbackArtifactTitle(row.url),
        ...(row.verb ? { verb: row.verb } : {}),
        ...(row.version ? { version: row.version } : {}),
        ...(row.pageName ? { pageName: row.pageName } : {}),
      })),
    );
  }

  return result;
}
