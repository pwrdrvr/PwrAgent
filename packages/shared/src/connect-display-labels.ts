export const FALLBACK_LOCAL_MACHINE_LABEL = "Computer";
export const FALLBACK_REMOTE_MACHINE_LABEL = "Other computer";
export const FALLBACK_UNKNOWN_MACHINE_LABEL = "Unknown computer";
export const FALLBACK_PROJECT_UNAVAILABLE_LABEL = "Project unavailable";
export const FALLBACK_NO_PROJECT_LABEL = "No project";

const CONTROL_OR_SURROGATE = /[\p{Cc}\p{Cf}\uD800-\uDFFF]/u;
const PWR_UUID_TOKEN = /\bpwr_[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}\b/gi;
const LEADING_PWR_TOKEN = /^pwr_[a-z0-9_-]{8,}(?:\s*(?:\/|\(|·).*)?$/i;
const LEADING_UUID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}(?:\s*(?:\/|\(|·).*)?$/i;
const INTERNAL_KEY_PREFIX = /^(?:directory|workspace|proj|project|pairing|remote|local|thread|session|instance|owner|peer|node|host):/i;
const TRANSPORT_TOKEN = /^(?:device|pair)-[A-Za-z0-9_-]{8,}(?:\s*(?:\/|\(|·).*)?$/;
const LONG_HEX_TOKEN = /^[a-f0-9]{32,}$/i;
const WORKSTATION_PATH = /^(?:\/|~\/|\.\.?\/|[a-zA-Z]:[\\/]|\\\\)|\\/;
const LOCAL_MDNS_HOSTNAME = /\.local\.?$/i;

function looksOpaqueId(id: string): boolean {
  const trimmed = id.trim();
  if (!trimmed || /\s/.test(trimmed)) return false;
  return LEADING_PWR_TOKEN.test(trimmed)
    || LEADING_UUID.test(trimmed)
    || INTERNAL_KEY_PREFIX.test(trimmed)
    || TRANSPORT_TOKEN.test(trimmed)
    || LONG_HEX_TOKEN.test(trimmed)
    || WORKSTATION_PATH.test(trimmed)
    || (trimmed.length >= 16 && /^[a-z0-9_-]+$/i.test(trimmed) && /\d/.test(trimmed) && /[_-]/.test(trimmed));
}

function matchesKnownOpaqueId(value: string, knownId: string): boolean {
  const id = knownId.trim();
  if (!looksOpaqueId(id)) return false;
  const lower = value.toLowerCase();
  const idLower = id.toLowerCase();
  if (lower === idLower) return true;
  if (!lower.startsWith(idLower)) return false;
  const next = value.slice(id.length);
  return /^[\s/:(·-]/u.test(next);
}

/**
 * True when a candidate label is actually an opaque internal identifier,
 * federation instance key, transport token, or raw workstation path that must
 * never be presented as a human-friendly machine or project name.
 */
export function isOpaqueIdentityLabel(value: string, knownId?: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return true;
  if (knownId && matchesKnownOpaqueId(trimmed, knownId)) return true;
  PWR_UUID_TOKEN.lastIndex = 0;
  if (PWR_UUID_TOKEN.test(trimmed)) return true;
  return LEADING_PWR_TOKEN.test(trimmed)
    || LEADING_UUID.test(trimmed)
    || INTERNAL_KEY_PREFIX.test(trimmed)
    || TRANSPORT_TOKEN.test(trimmed)
    || LONG_HEX_TOKEN.test(trimmed)
    || WORKSTATION_PATH.test(trimmed);
}

/**
 * Validate a human-friendly machine (or `Machine / profile`) display label.
 * Rejects control characters, oversized strings, raw `pwr_` / UUID / opaque
 * transport IDs, and optionally `.local` hostnames.
 */
export function sanitizeMachineDisplayName(
  value: unknown,
  options?: { instanceId?: string; rejectLocalHostname?: boolean },
): string | undefined {
  if (typeof value !== "string") return undefined;
  if (value.length > 64 || CONTROL_OR_SURROGATE.test(value)) return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (options?.rejectLocalHostname && LOCAL_MDNS_HOSTNAME.test(trimmed)) return undefined;
  if (isOpaqueIdentityLabel(trimmed, options?.instanceId)) return undefined;
  return trimmed;
}

/**
 * Validate a human-friendly project display label. Rejects control characters,
 * raw `directory:` / `proj:` / `pwr_` / UUID keys, and workstation file paths.
 */
export function sanitizeProjectDisplayName(
  value: unknown,
  options?: { projectKey?: string },
): string | undefined {
  if (typeof value !== "string") return undefined;
  if (value.length > 100 || CONTROL_OR_SURROGATE.test(value)) return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (isOpaqueIdentityLabel(trimmed, options?.projectKey)) return undefined;
  return trimmed;
}

/**
 * Scrub raw `pwr_` instance identifiers from app-generated error/status copy
 * (e.g. messages from older peers). Never apply to user-authored transcripts or
 * source code.
 */
export function sanitizeUserVisibleErrorText(
  text: string,
  resolveInstance?: (id: string) => string | undefined,
): string {
  return text.replace(PWR_UUID_TOKEN, (id) => {
    const resolved = sanitizeMachineDisplayName(resolveInstance?.(id), { instanceId: id });
    return resolved ?? FALLBACK_REMOTE_MACHINE_LABEL;
  });
}

function foldLabelKey(name: string): string {
  return name.replace(/\s+/gu, " ").toLocaleLowerCase("en-US");
}

/**
 * Assign unique, human-friendly labels when two or more machines share the
 * same visible name (or collide with reserved selector text such as
 * `"All computers"`), using clean numeric ordinals instead of raw ID or key
 * suffixes.
 */
export function disambiguateMachineLabels<T>(
  entries: readonly { item: T; name: string }[],
  reservedNames: readonly string[] = ["All computers"],
): Map<T, string> {
  const result = new Map<T, string>();
  const groups = new Map<string, { item: T; name: string }[]>();
  const reserved = new Set(reservedNames.map(foldLabelKey));
  for (const entry of entries) {
    result.set(entry.item, entry.name);
    const key = foldLabelKey(entry.name);
    const group = groups.get(key) ?? [];
    group.push(entry);
    groups.set(key, group);
  }
  const allReserved = new Set([...reserved, ...groups.keys()]);
  for (const [key, group] of groups) {
    if (group.length < 2 && !reserved.has(key)) continue;
    let ordinal = 1;
    for (const entry of group) {
      let candidate = `${entry.name} · ${ordinal}`;
      while (allReserved.has(foldLabelKey(candidate))) {
        ordinal++;
        candidate = `${entry.name} · ${ordinal}`;
      }
      allReserved.add(foldLabelKey(candidate));
      result.set(entry.item, candidate);
      ordinal++;
    }
  }
  return result;
}

/**
 * Bounded per-gateway cache of verified remote machine names. Preserves the
 * last verified human name while a peer is temporarily offline or when an
 * older/partial update omits names, updates immediately on rename, never stores
 * opaque IDs, and clears cleanly on revocation/forget.
 */
export class RetainedDisplayNameCache {
  private readonly names = new Map<string, string>();
  private rev = 0;
  constructor(private readonly maxEntries = 64) {}

  get revision(): number {
    return this.rev;
  }

  record(instanceId: string, rawName: unknown): string | undefined {
    const clean = sanitizeMachineDisplayName(rawName, { instanceId });
    if (!clean) return this.names.get(instanceId);
    const existing = this.names.get(instanceId);
    if (existing !== undefined) {
      this.names.delete(instanceId);
      this.names.set(instanceId, clean);
      if (existing !== clean) this.rev++;
      return clean;
    }
    if (this.names.size >= this.maxEntries) {
      const oldest = this.names.keys().next().value;
      if (oldest !== undefined) this.names.delete(oldest);
    }
    this.names.set(instanceId, clean);
    this.rev++;
    return clean;
  }

  get(instanceId: string): string | undefined {
    return this.names.get(instanceId);
  }

  resolve(
    instanceId: string,
    liveRawName: unknown,
    options?: { known?: boolean },
  ): string {
    const clean = sanitizeMachineDisplayName(liveRawName, { instanceId });
    if (clean) return clean;
    const retained = this.names.get(instanceId);
    if (retained) return retained;
    return options?.known === false ? FALLBACK_UNKNOWN_MACHINE_LABEL : FALLBACK_REMOTE_MACHINE_LABEL;
  }

  delete(instanceId: string): void {
    if (this.names.delete(instanceId)) this.rev++;
  }

  clear(): void {
    if (this.names.size > 0) {
      this.names.clear();
      this.rev++;
    }
  }

  get size(): number {
    return this.names.size;
  }
}
