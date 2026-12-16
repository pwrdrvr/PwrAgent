/**
 * The Settings → Network & Proxy form's rules, kept pure so the form and the
 * model test that drives the real settings service use one implementation:
 * what a draft saves, which passwords it writes or clears, and the
 * environment its preview promises agents will receive.
 */
import {
  NETWORK_PROXY_KINDS,
  applyNetworkProxyEnvironment,
  parseNoProxyEntries,
  validateProxyUrl,
  type NetworkProxyKind,
  type NetworkProxyMode,
  type NetworkProxyPasswords,
  type ProxyEnvironment,
} from "./network-proxy";
import type { DesktopNetworkSettingsSnapshot } from "./contracts/settings";

export type NetworkProxyUrlKey = "httpProxy" | "httpsProxy" | "allProxy";
export type NetworkProxyPasswordKey = "httpPassword" | "httpsPassword" | "allPassword";
export type NetworkProxyRemoveKey = "httpRemove" | "httpsRemove" | "allRemove";

export const NETWORK_PROXY_FORM_FIELDS: ReadonlyArray<{
  kind: NetworkProxyKind;
  urlKey: NetworkProxyUrlKey;
  passwordKey: NetworkProxyPasswordKey;
  removeKey: NetworkProxyRemoveKey;
  label: string;
  envName: "HTTP_PROXY" | "HTTPS_PROXY" | "ALL_PROXY";
}> = [
  { kind: "http", urlKey: "httpProxy", passwordKey: "httpPassword", removeKey: "httpRemove", label: "HTTP proxy", envName: "HTTP_PROXY" },
  { kind: "https", urlKey: "httpsProxy", passwordKey: "httpsPassword", removeKey: "httpsRemove", label: "HTTPS proxy", envName: "HTTPS_PROXY" },
  { kind: "all", urlKey: "allProxy", passwordKey: "allPassword", removeKey: "allRemove", label: "SOCKS / all traffic", envName: "ALL_PROXY" },
];

/** The form's editable state. Scalars only, as `useSettingsDraft` holds. */
export type NetworkProxyDraft = {
  mode: NetworkProxyMode;
  httpProxy: string;
  httpsProxy: string;
  allProxy: string;
  /** Bypass entries, comma-joined. */
  noProxy: string;
  httpPassword: string;
  httpsPassword: string;
  allPassword: string;
  httpRemove: boolean;
  httpsRemove: boolean;
  allRemove: boolean;
};

/** What Settings last read: `[network.proxy]` plus password presence. */
export type NetworkProxySaved = {
  mode: NetworkProxyMode;
  httpProxy: string;
  httpsProxy: string;
  allProxy: string;
  noProxy: readonly string[];
  /** A password is in secret storage. */
  passwords: Readonly<Record<NetworkProxyKind, boolean>>;
  /**
   * The saved URL carries a password typed into config.toml by hand. It
   * belongs to that URL: an edited URL is saved without it.
   */
  passwordInConfig: Readonly<Record<NetworkProxyKind, boolean>>;
  /** The login shell's proxy variables, credentials hidden. */
  inherited: ReadonlyArray<{ name: string; value: string }>;
};

export function savedFromSnapshot(proxy: DesktopNetworkSettingsSnapshot["proxy"]): NetworkProxySaved {
  return {
    mode: proxy.mode.value,
    httpProxy: proxy.httpProxy.value,
    httpsProxy: proxy.httpsProxy.value,
    allProxy: proxy.allProxy.value,
    noProxy: proxy.noProxy.value,
    passwords: {
      http: proxy.passwords.http.configured,
      https: proxy.passwords.https.configured,
      all: proxy.passwords.all.configured,
    },
    passwordInConfig: {
      http: Boolean(proxy.passwordInConfig?.http),
      https: Boolean(proxy.passwordInConfig?.https),
      all: Boolean(proxy.passwordInConfig?.all),
    },
    inherited: proxy.inherited,
  };
}

export function draftFromSaved(saved: NetworkProxySaved): NetworkProxyDraft {
  return {
    mode: saved.mode,
    httpProxy: saved.httpProxy,
    httpsProxy: saved.httpsProxy,
    allProxy: saved.allProxy,
    noProxy: saved.noProxy.join(","),
    httpPassword: "",
    httpsPassword: "",
    allPassword: "",
    httpRemove: false,
    httpsRemove: false,
    allRemove: false,
  };
}

export function draftBypassEntries(draft: Pick<NetworkProxyDraft, "noProxy">): string[] {
  return draft.noProxy ? draft.noProxy.split(",") : [];
}

export type SplitProxyUrl = { url?: string; username?: string; password?: string; error?: string };

/** The URL as it will be saved, and the password typed into it, if any. */
export function splitProxyUrl(raw: string, kind: NetworkProxyKind): SplitProxyUrl {
  const result = validateProxyUrl(raw, kind);
  if (!result.ok) return { error: result.error };
  if (result.empty) return { url: "" };
  return { url: result.url, username: result.username, password: result.password };
}

/** Problems the form shows: only Manual shows the URLs. */
export function draftUrlProblems(draft: NetworkProxyDraft): Partial<Record<NetworkProxyUrlKey, string>> {
  if (draft.mode !== "manual") return {};
  const problems: Partial<Record<NetworkProxyUrlKey, string>> = {};
  for (const field of NETWORK_PROXY_FORM_FIELDS) {
    const error = splitProxyUrl(draft[field.urlKey], field.kind).error;
    if (error) problems[field.urlKey] = error;
  }
  return problems;
}

/** Move a password typed into a URL into its own field (the URL's blur). */
export function liftUrlPassword(
  draft: NetworkProxyDraft,
  urlKey: NetworkProxyUrlKey,
): { draft: NetworkProxyDraft; lifted: boolean } {
  const field = NETWORK_PROXY_FORM_FIELDS.find((candidate) => candidate.urlKey === urlKey)!;
  const split = splitProxyUrl(draft[urlKey], field.kind);
  if (split.password === undefined || split.url === undefined) return { draft, lifted: false };
  return { draft: { ...draft, [urlKey]: split.url, [field.passwordKey]: split.password }, lifted: true };
}

/**
 * Add typed bypass entries. Typed text is checked strictly; chips already in
 * the list (possibly hand-edited in config.toml) are kept as they are.
 */
export function addBypassEntries(
  draft: NetworkProxyDraft,
  typedText: string,
): { draft: NetworkProxyDraft; problem?: string } {
  const typed = parseNoProxyEntries(typedText);
  if (typed.invalid.length > 0) {
    return { draft, problem: `Not a host name, domain, IP address or CIDR range: ${typed.invalid.join(", ")}` };
  }
  const entries = draftBypassEntries(draft);
  const present = new Set(entries.map((entry) => entry.toLowerCase()));
  const repeated = [...typed.entries.filter((entry) => present.has(entry)), ...typed.duplicates];
  const added = typed.entries.filter((entry) => !present.has(entry));
  return {
    draft: { ...draft, noProxy: [...entries, ...added].join(",") },
    ...(repeated.length > 0 ? { problem: `Already listed: ${repeated.join(", ")}` } : {}),
  };
}

export type NetworkProxyPatch = {
  mode?: NetworkProxyMode;
  httpProxy?: string;
  httpsProxy?: string;
  allProxy?: string;
  noProxy?: string[];
};

export type NetworkProxySecretWrite =
  | { kind: NetworkProxyKind; op: "replace"; value: string }
  | { kind: NetworkProxyKind; op: "clear" };

export type NetworkProxySavePlan =
  | { ok: true; patch: NetworkProxyPatch; secrets: NetworkProxySecretWrite[] }
  | { ok: false; error: string };

/**
 * What Save writes. Only what the operator changed reaches config.toml, and
 * a URL edit left invalid behind another mode is not saved at all: writing
 * it as "" would delete the saved URL.
 */
export function planNetworkProxySave(draft: NetworkProxyDraft, saved: NetworkProxySaved): NetworkProxySavePlan {
  if (Object.keys(draftUrlProblems(draft)).length > 0) {
    return { ok: false, error: "Fix the proxy URLs above before saving." };
  }
  const patch: NetworkProxyPatch = {};
  const secrets: NetworkProxySecretWrite[] = [];
  if (draft.mode !== saved.mode) patch.mode = draft.mode;
  for (const field of NETWORK_PROXY_FORM_FIELDS) {
    const split = splitProxyUrl(draft[field.urlKey], field.kind);
    if (split.error !== undefined) continue;
    const url = split.url ?? "";
    if (url !== saved[field.urlKey]) patch[field.urlKey] = url;
    const typedPassword = draft[field.passwordKey] || split.password || "";
    if (typedPassword && !split.username) {
      return { ok: false, error: `${field.label}: add a user name to the URL to save its password.` };
    }
    let passwordChanges = false;
    if (typedPassword) {
      secrets.push({ kind: field.kind, op: "replace", value: typedPassword });
      passwordChanges = true;
    } else if (
      (saved.passwords[field.kind] || saved.passwordInConfig[field.kind])
      && (draft[field.removeKey] || (url !== saved[field.urlKey] && !split.username))
    ) {
      // Remove, or an edit that left the URL with no user name: a password
      // alone means nothing. An unrelated save leaves the password alone.
      secrets.push({ kind: field.kind, op: "clear" });
      passwordChanges = true;
    }
    // A password typed into config.toml lives in the URL: rewriting the URL,
    // which the writer stores without one, is what replaces or removes it.
    if (passwordChanges && saved.passwordInConfig[field.kind]) patch[field.urlKey] = url;
  }
  // Only a list the operator changed is written: re-reading the saved list
  // would rewrite hand-edited entries on an unrelated save.
  if (draft.noProxy !== saved.noProxy.join(",")) patch.noProxy = draftBypassEntries(draft);
  return { ok: true, patch, secrets };
}

/** Whether a saved password still applies once this draft is saved. */
export function savedPasswordKept(
  draft: NetworkProxyDraft,
  saved: NetworkProxySaved,
  field: (typeof NETWORK_PROXY_FORM_FIELDS)[number],
): boolean {
  if (draft[field.removeKey]) return false;
  if (saved.passwords[field.kind]) return true;
  return saved.passwordInConfig[field.kind]
    && splitProxyUrl(draft[field.urlKey], field.kind).url === saved[field.urlKey];
}

/**
 * The proxy variables agents receive once this draft is saved, built with
 * the same function the launcher uses. Passwords read `***`.
 */
export function previewNetworkProxyEnvironment(
  draft: NetworkProxyDraft,
  saved: NetworkProxySaved,
): ProxyEnvironment {
  const inherited = Object.fromEntries(saved.inherited.map((variable) => [variable.name, variable.value]));
  const passwords: NetworkProxyPasswords = {};
  for (const spec of NETWORK_PROXY_KINDS) {
    const field = NETWORK_PROXY_FORM_FIELDS.find((candidate) => candidate.kind === spec.kind)!;
    if (savedPasswordKept(draft, saved, field) || draft[field.passwordKey] !== "") {
      passwords[spec.kind] = "***";
    }
  }
  return applyNetworkProxyEnvironment({ ...inherited }, {
    mode: draft.mode,
    httpProxy: draft.httpProxy,
    httpsProxy: draft.httpsProxy,
    allProxy: draft.allProxy,
    noProxy: draftBypassEntries(draft),
  }, { passwords, platform: "linux" });
}
