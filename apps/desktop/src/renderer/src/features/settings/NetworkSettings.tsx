import { useState } from "react";
import {
  DEFAULT_NETWORK_PROXY_MODE,
  NETWORK_PROXY_KINDS,
  PROTECTED_NO_PROXY_HOSTS,
  applyNetworkProxyEnvironment,
  maskProxyUrlPassword,
  parseNoProxyEntries,
  validateProxyUrl,
  type NetworkProxyKind,
  type NetworkProxyMode,
} from "@pwragent/shared/network-proxy";
import {
  NETWORK_PROXY_PASSWORD_SECRETS,
  type DesktopNetworkSettingsSnapshot,
  type DesktopSettingsConfigPatch,
  type DesktopSettingsSecretName,
  type DesktopSettingsSnapshot,
} from "@pwragent/shared/contracts/settings";
import { FormSecretInput } from "./FormSecretInput";
import {
  SegmentedField,
  SettingsField,
  SettingsPanelHead,
  SettingsSection,
  SettingsSectionStack,
} from "./SettingsLayout";
import { describeFormSecret } from "./secret-field-state";
import { useSettingsDraft } from "./useSettingsDraft";
import { useUnsavedSettingsChanges } from "./UnsavedSettingsChanges";

type UrlKey = "httpProxy" | "httpsProxy" | "allProxy";
type PasswordKey = "httpPassword" | "httpsPassword" | "allPassword";
type RemoveKey = "httpRemove" | "httpsRemove" | "allRemove";

const FIELDS: ReadonlyArray<{
  kind: NetworkProxyKind;
  urlKey: UrlKey;
  passwordKey: PasswordKey;
  removeKey: RemoveKey;
  label: string;
  envName: string;
  sub: string;
  placeholder: string;
}> = [
  {
    kind: "http",
    urlKey: "httpProxy",
    passwordKey: "httpPassword",
    removeKey: "httpRemove",
    label: "HTTP proxy",
    envName: "HTTP_PROXY",
    sub: "Used for plain http:// requests.",
    placeholder: "http://proxy.example.com:3128",
  },
  {
    kind: "https",
    urlKey: "httpsProxy",
    passwordKey: "httpsPassword",
    removeKey: "httpsRemove",
    label: "HTTPS proxy",
    envName: "HTTPS_PROXY",
    sub: "Used for https:// requests: model APIs, package registries and Git over HTTPS.",
    placeholder: "http://proxy.example.com:3128",
  },
  {
    kind: "all",
    urlKey: "allProxy",
    passwordKey: "allPassword",
    removeKey: "allRemove",
    label: "SOCKS / all traffic",
    envName: "ALL_PROXY",
    sub: "For any protocol without its own proxy. socks5h resolves host names through the proxy.",
    placeholder: "socks5h://proxy.example.com:1080",
  },
];

type ProxyDraft = {
  mode: NetworkProxyMode;
  httpProxy: string;
  httpsProxy: string;
  allProxy: string;
  /** Saved entries, comma-joined: the draft holds scalars only. */
  noProxy: string;
  httpPassword: string;
  httpsPassword: string;
  allPassword: string;
  httpRemove: boolean;
  httpsRemove: boolean;
  allRemove: boolean;
};

const MODE_OPTIONS: Array<{ label: string; meta: string; value: NetworkProxyMode }> = [
  { label: "System", meta: "From your shell", value: "system" },
  { label: "Manual", meta: "These URLs", value: "manual" },
  { label: "Direct", meta: "No proxy", value: "none" },
];

const EMPTY_PROXY: DesktopNetworkSettingsSnapshot["proxy"] = {
  mode: { value: DEFAULT_NETWORK_PROXY_MODE, source: "default" },
  httpProxy: { value: "", source: "default" },
  httpsProxy: { value: "", source: "default" },
  allProxy: { value: "", source: "default" },
  noProxy: { value: [], source: "default" },
  passwords: {
    http: { configured: false, source: "unset", writable: true },
    https: { configured: false, source: "unset", writable: true },
    all: { configured: false, source: "unset", writable: true },
  },
  inherited: [],
};

function splitEntries(joined: string): string[] {
  return joined ? joined.split(",") : [];
}

type SplitUrl = { url?: string; username?: string; password?: string; error?: string };

/** The URL as it will be saved, and the password typed into it, if any. */
function splitUrl(raw: string, kind: NetworkProxyKind): SplitUrl {
  const result = validateProxyUrl(raw, kind);
  if (!result.ok) return { error: result.error };
  if (result.empty) return { url: "" };
  return { url: result.url, username: result.username, password: result.password };
}

/**
 * Settings → Network & Proxy: the outbound proxy every agent, local MCP
 * server and terminal starts with. Explicit save: the URLs, bypass list and
 * passwords are edited together and written together.
 */
export function NetworkSettings(props: {
  snapshot: DesktopSettingsSnapshot;
  saving: boolean;
  onWriteConfig: (patch: DesktopSettingsConfigPatch, onError?: (message: string) => void) => Promise<boolean>;
  onReplaceSecret: (secret: DesktopSettingsSecretName, value: string) => Promise<boolean>;
  onClearSecret: (secret: DesktopSettingsSecretName) => Promise<boolean>;
}) {
  const proxy = props.snapshot.network?.proxy ?? EMPTY_PROXY;
  const draft = useSettingsDraft<ProxyDraft>({
    mode: proxy.mode.value,
    httpProxy: proxy.httpProxy.value,
    httpsProxy: proxy.httpsProxy.value,
    allProxy: proxy.allProxy.value,
    noProxy: proxy.noProxy.value.join(","),
    httpPassword: "",
    httpsPassword: "",
    allPassword: "",
    httpRemove: false,
    httpsRemove: false,
    allRemove: false,
  });
  const values = draft.values;
  const [addValue, setAddValue] = useState("");
  const [addProblem, setAddProblem] = useState<string>();
  const [notices, setNotices] = useState<Partial<Record<UrlKey, string>>>({});
  const [attempted, setAttempted] = useState(false);
  const [saveError, setSaveError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const disabled = props.saving || busy;
  const entries = splitEntries(values.noProxy);

  const urlProblems = values.mode === "manual"
    ? Object.fromEntries(FIELDS.map((field) => [field.urlKey, splitUrl(values[field.urlKey], field.kind).error]))
    : {};
  const hasProblem = Object.values(urlProblems).some(Boolean);

  /** Move a password typed into a URL into its own field. */
  const liftPassword = (field: (typeof FIELDS)[number]) => {
    const split = splitUrl(values[field.urlKey], field.kind);
    if (split.password === undefined || split.url === undefined) return;
    draft.set(field.urlKey, split.url);
    draft.set(field.passwordKey, split.password);
    setNotices((current) => ({
      ...current,
      [field.urlKey]: "Password moved to its own field. Only the user name stays in the URL.",
    }));
  };

  const addEntries = () => {
    const typed = parseNoProxyEntries(addValue);
    if (typed.invalid.length > 0) {
      setAddProblem(`Not a host name, domain, IP address or CIDR range: ${typed.invalid.join(", ")}`);
      return;
    }
    const repeated = typed.entries.filter((entry) => entries.includes(entry)).concat(typed.duplicates);
    // Append only: re-parsing the existing chips would drop a hand-edited one.
    const added = typed.entries.filter((entry) => !entries.includes(entry));
    draft.set("noProxy", [...entries, ...added].join(","));
    setAddValue("");
    setAddProblem(repeated.length > 0 ? `Already listed: ${repeated.join(", ")}` : undefined);
  };

  const save = async (): Promise<boolean> => {
    setAttempted(true);
    setSaveError(undefined);
    if (hasProblem) return false;
    const proxyPatch: NonNullable<NonNullable<DesktopSettingsConfigPatch["network"]>["proxy"]> = {};
    if (values.mode !== proxy.mode.value) proxyPatch.mode = values.mode;
    const secretWrites: Array<() => Promise<boolean>> = [];
    for (const field of FIELDS) {
      const split = splitUrl(values[field.urlKey], field.kind);
      // Only Manual shows the URLs, so only Manual reports their problems. An
      // edit left invalid behind another mode is not saved, and neither is
      // anything that depends on it: writing it as "" would delete the URL.
      if (split.error !== undefined) continue;
      const url = split.url ?? "";
      if (url !== proxy[field.urlKey].value) proxyPatch[field.urlKey] = url;
      const secret = NETWORK_PROXY_PASSWORD_SECRETS[field.kind];
      const typedPassword = values[field.passwordKey] || split.password || "";
      const stored = proxy.passwords[field.kind].configured;
      if (typedPassword && !split.username) {
        setSaveError(`${field.label}: add a user name to the URL to save its password.`);
        return false;
      }
      if (typedPassword) {
        secretWrites.push(() => props.onReplaceSecret(secret, typedPassword));
      } else if (stored && (values[field.removeKey] || !split.username)) {
        // No user name left to go with it: a password alone means nothing.
        secretWrites.push(() => props.onClearSecret(secret));
      }
    }
    // Only a list the operator changed is written. Re-parsing the saved list
    // would rewrite hand-edited entries on an unrelated save.
    if (values.noProxy !== proxy.noProxy.value.join(",")) proxyPatch.noProxy = entries;
    setBusy(true);
    try {
      if (Object.keys(proxyPatch).length > 0) {
        const ok = await props.onWriteConfig({ network: { proxy: proxyPatch } }, setSaveError);
        if (!ok) return false;
      }
      for (const write of secretWrites) {
        if (!await write()) {
          setSaveError("The proxy settings were saved, but a password could not be. Enter it again and save.");
          return false;
        }
      }
      draft.discard();
      setNotices({});
      setAttempted(false);
      return true;
    } finally {
      setBusy(false);
    }
  };

  useUnsavedSettingsChanges(draft.dirty
    ? { label: "Network & Proxy", save, discard: () => draft.discard() }
    : undefined);

  const chipLabel = values.mode === "manual" ? "Manual" : values.mode === "none" ? "Direct" : "System";

  return (
    <SettingsSectionStack paneId="network" aria-label="Network and proxy settings">
      <SettingsPanelHead
        eyebrow="App"
        title="Network & Proxy"
        help="How agents and local tools reach the network from this profile."
      />
      <SettingsSection
        eyebrow="Outbound"
        title="Proxy"
        sectionId="proxy"
        chip={chipLabel}
        chipKind={values.mode === "manual" ? "ok" : "default"}
        description="Applies to Codex, Claude, ACP agents, local MCP servers and terminals that start after you save."
      >
        <div className="settings-fields network-proxy__fields">
          <SegmentedField
            label="Proxy"
            sub="System keeps your login shell's proxy variables. Direct removes them."
            searchKeywords={["proxy", "HTTP_PROXY", "HTTPS_PROXY", "corporate network", "SOCKS"]}
            disabled={disabled}
            options={MODE_OPTIONS}
            source={proxy.mode.source}
            value={values.mode}
            onChange={async (mode) => { draft.set("mode", mode); }}
          />
          {values.mode === "system" ? (
            <SettingsField
              layout="stacked"
              label="Found in your shell"
              sub={proxy.inherited.length > 0
                ? "Agents receive these unchanged. Credentials are hidden."
                : "None. Agents connect directly unless a tool has its own proxy setting."}
              control={proxy.inherited.length > 0 ? (
                <dl className="network-proxy__inherited">
                  {proxy.inherited.map((variable) => (
                    <div key={variable.name} className="network-proxy__inherited-row">
                      <dt>{variable.name}</dt>
                      <dd>{variable.value}</dd>
                    </div>
                  ))}
                </dl>
              ) : null}
            />
          ) : null}
          {values.mode === "manual" ? FIELDS.map((field) => {
            const split = splitUrl(values[field.urlKey], field.kind);
            const problem = attempted || values[field.urlKey] !== proxy[field.urlKey].value
              ? urlProblems[field.urlKey]
              : undefined;
            const showPassword = Boolean(split.username) || proxy.passwords[field.kind].configured;
            const passwordDirty = values[field.passwordKey] !== "";
            const feedbackId = `network-proxy-${field.kind}-feedback`;
            return (
              <SettingsField
                key={field.kind}
                layout="stacked"
                label={field.label}
                sub={field.sub}
                source={proxy[field.urlKey].source}
                facts={<code>{field.envName}</code>}
                error={problem}
                control={
                  <div className="network-proxy__url">
                    <div className="network-proxy__url-row">
                      <input
                        aria-describedby={feedbackId}
                        aria-invalid={problem ? true : undefined}
                        aria-label={`${field.label} URL`}
                        autoCapitalize="off"
                        autoComplete="off"
                        className="settings-input network-proxy__url-input"
                        disabled={disabled}
                        placeholder={field.placeholder}
                        spellCheck={false}
                        type="text"
                        value={values[field.urlKey]}
                        onBlur={() => liftPassword(field)}
                        onChange={(event) => {
                          draft.set(field.urlKey, event.currentTarget.value);
                          setNotices((current) => ({ ...current, [field.urlKey]: undefined }));
                        }}
                      />
                      {field.kind === "https" ? (
                        <button
                          className="button button--ghost"
                          disabled={disabled || !values.httpProxy.trim()}
                          type="button"
                          onClick={() => draft.set("httpsProxy", values.httpProxy)}
                        >
                          Same as HTTP
                        </button>
                      ) : null}
                    </div>
                    <p className="network-proxy__feedback" id={feedbackId} role="status">
                      {notices[field.urlKey]
                        ?? (split.url
                          ? describeUrl(field.kind, values[field.urlKey])
                          : undefined)}
                    </p>
                    {showPassword ? (
                      <FormSecretInput
                        label={`${field.label} password`}
                        valueName={`${field.label.toLowerCase()} password`}
                        disabled={disabled || !split.username}
                        removing={values[field.removeKey]}
                        value={values[field.passwordKey]}
                        view={describeFormSecret(proxy.passwords[field.kind], {
                          dirty: passwordDirty,
                          removing: values[field.removeKey],
                        })}
                        onChange={(value) => draft.set(field.passwordKey, value)}
                        onRemove={(remove) => draft.set(field.removeKey, remove)}
                      />
                    ) : null}
                  </div>
                }
              />
            );
          }) : null}
        </div>
      </SettingsSection>
      {values.mode === "none" ? null : (
        <SettingsSection
          eyebrow="Outbound"
          title="Bypass list"
          sectionId="bypass"
          description="Hosts agents reach without the proxy (NO_PROXY)."
        >
          <div className="settings-fields">
            <SettingsField
              layout="stacked"
              label="Always bypassed"
              sub="PwrAgent's own services run on this machine, so these never go through a proxy."
              searchKeywords={["NO_PROXY", "no_proxy", "localhost", "loopback"]}
              control={
                <div className="network-proxy__bypass">
                  <ul aria-label="Always bypassed" className="network-proxy__chips">
                    {PROTECTED_NO_PROXY_HOSTS.map((host) => (
                      <li key={host} className="network-proxy__chip network-proxy__chip--protected">
                        <LockGlyph />
                        {host}
                      </li>
                    ))}
                  </ul>
                  <div className="network-proxy__covers">
                    Covers:
                    <ul>
                      <li>the MCP gateway and IPC endpoint on <code>127.0.0.1</code></li>
                      <li>Federation peers and Outposts on this machine</li>
                      <li>local model servers, such as <code>localhost:11434</code></li>
                    </ul>
                  </div>
                </div>
              }
            />
            {values.mode === "manual" ? (
              <SettingsField
                layout="stacked"
                label="Your entries"
                sub="A leading dot or *. matches subdomains. * bypasses everything."
                source={proxy.noProxy.source}
                error={addProblem}
                control={
                  <div className="network-proxy__bypass">
                    {entries.length > 0 ? (
                      <ul aria-label="Your bypass entries" className="network-proxy__chips">
                        {entries.map((entry) => (
                          <li key={entry} className="network-proxy__chip">
                            {entry}
                            <button
                              aria-label={`Remove ${entry}`}
                              className="network-proxy__chip-remove"
                              disabled={disabled}
                              type="button"
                              onClick={() => draft.set(
                                "noProxy",
                                entries.filter((candidate) => candidate !== entry).join(","),
                              )}
                            >
                              ×
                            </button>
                          </li>
                        ))}
                      </ul>
                    ) : null}
                    <div className="network-proxy__add">
                      <input
                        aria-invalid={addProblem ? true : undefined}
                        aria-label="Add hosts to bypass"
                        autoCapitalize="off"
                        autoComplete="off"
                        className="settings-input network-proxy__url-input"
                        disabled={disabled}
                        placeholder=".corp.example, *.internal, 10.0.0.0/8, host:8443"
                        spellCheck={false}
                        type="text"
                        value={addValue}
                        onChange={(event) => {
                          setAddValue(event.currentTarget.value);
                          setAddProblem(undefined);
                        }}
                        onKeyDown={(event) => {
                          if (event.key !== "Enter") return;
                          event.preventDefault();
                          addEntries();
                        }}
                      />
                      <button
                        className="button button--secondary"
                        disabled={disabled || !addValue.trim()}
                        type="button"
                        onClick={addEntries}
                      >
                        Add
                      </button>
                    </div>
                    <p className="network-proxy__feedback">Separate several entries with commas or spaces.</p>
                  </div>
                }
              />
            ) : null}
          </div>
        </SettingsSection>
      )}
      <SettingsSection
        eyebrow="Preview"
        title="What agents receive"
        sectionId="preview"
        description="Each variable is set in upper and lower case (upper case only on Windows). Passwords are hidden."
      >
        <div className="settings-fields">
          <SettingsField
            layout="stacked"
            label="Environment"
            control={<pre className="network-proxy__preview">{previewLines(values, proxy).join("\n")}</pre>}
          />
        </div>
      </SettingsSection>
      <div className="network-proxy__actions">
        {saveError ? <p className="settings-error" role="alert">{saveError}</p> : null}
        {attempted && hasProblem ? (
          <p className="settings-error" role="alert">Fix the proxy URLs above before saving.</p>
        ) : null}
        <button
          className="button button--ghost"
          disabled={disabled || !draft.dirty}
          type="button"
          onClick={() => {
            draft.discard();
            setNotices({});
            setAttempted(false);
            setSaveError(undefined);
          }}
        >
          Discard
        </button>
        <button
          className="button button--primary"
          disabled={disabled || !draft.dirty}
          type="button"
          onClick={() => { void save(); }}
        >
          Save
        </button>
      </div>
    </SettingsSectionStack>
  );
}

function describeUrl(kind: NetworkProxyKind, raw: string): string | undefined {
  const result = validateProxyUrl(raw, kind);
  if (!result.ok || result.empty) return undefined;
  const port = `port ${result.port}${result.portDefaulted ? " (default)" : ""}`;
  return [result.scheme, result.host, port, result.username ? `user ${result.username}` : undefined]
    .filter(Boolean)
    .join(" · ");
}

/** The variables a child would get, computed with the shared builder. */
function previewLines(values: ProxyDraft, proxy: DesktopNetworkSettingsSnapshot["proxy"]): string[] {
  const inherited = Object.fromEntries(proxy.inherited.map((variable) => [variable.name, variable.value]));
  const passwords = Object.fromEntries(NETWORK_PROXY_KINDS.map((spec) => {
    const field = FIELDS.find((candidate) => candidate.kind === spec.kind)!;
    const has = !values[field.removeKey]
      && (values[field.passwordKey] !== "" || proxy.passwords[spec.kind].configured);
    return [spec.kind, has ? "***" : undefined];
  }));
  const env = applyNetworkProxyEnvironment({ ...inherited }, {
    mode: values.mode,
    httpProxy: values.httpProxy,
    httpsProxy: values.httpsProxy,
    allProxy: values.allProxy,
    noProxy: splitEntries(values.noProxy),
  }, { passwords, platform: "linux" });
  const lines: string[] = [];
  for (const name of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY"]) {
    const value = env[name] ?? env[name.toLowerCase()];
    if (value) lines.push(`${name}=${maskProxyUrlPassword(value)}`);
  }
  if (values.mode === "none") {
    return ["# Direct: every proxy variable from your shell is removed."];
  }
  if (lines.length === 0) {
    return [values.mode === "manual"
      ? "# No proxy URLs: proxy variables from your shell are removed."
      : "# No proxy variables in your shell. Agents connect directly."];
  }
  return lines;
}

function LockGlyph() {
  return (
    <svg aria-hidden="true" className="network-proxy__chip-lock" viewBox="0 0 10 10">
      <rect fill="currentColor" height="5" rx="1" width="7" x="1.5" y="4.5" />
      <path d="M3 4.5V3a2 2 0 0 1 4 0v1.5" fill="none" stroke="currentColor" strokeWidth="1.2" />
    </svg>
  );
}
