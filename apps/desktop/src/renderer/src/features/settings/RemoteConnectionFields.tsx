import { useEffect, useId, useRef, useState, type RefObject } from "react";
import {
  isMcpHeaderEnvReference,
  isValidMcpHttpHeaderName,
  MCP_FORBIDDEN_HTTP_HEADER_NAMES,
  MCP_HTTP_HEADER_NAME_PATTERN,
  type AgentMcpImportCandidate,
  type McpConnectionRecord,
  type McpHttpHeaderInput,
  type McpOAuthClientInput,
} from "@pwragent/shared/contracts/mcp-connections";
import {
  isPlaceholderSecretValue,
  looksLikeSecretHeaderName,
  type ParsedMcpRemoteDraft,
} from "@pwragent/shared/mcp-paste-parser";
import type { DesktopApi } from "../../lib/desktop-api";
import { FormSecretInput } from "./FormSecretInput";
import { SecretStatusLine } from "./SecretStatusLine";
import { describeFormSecret, secretStoreState } from "./secret-field-state";

export type RemoteHeaderDraft = {
  key: string;
  name: string;
  value: string;
  secret: boolean;
  stored: boolean;
  /** True when the operator explicitly clicked the Secret toggle. */
  secretPinned?: boolean;
};

export type RemoteOAuthClientDraft = {
  clientId: string;
  clientSecret: string;
  storedSecret: boolean;
  removeSecret: boolean;
  issuer: string;
  tokenEndpoint: string;
};

export type RemoteConnectionDraft = {
  headers: RemoteHeaderDraft[];
  oauthClient: RemoteOAuthClientDraft;
};

let headerKey = 0;
function nextHeaderKey(): string {
  headerKey += 1;
  return `hdr-${headerKey}`;
}

export function emptyRemoteOAuthClientDraft(): RemoteOAuthClientDraft {
  return {
    clientId: "",
    clientSecret: "",
    storedSecret: false,
    removeSecret: false,
    issuer: "",
    tokenEndpoint: "",
  };
}

export function emptyRemoteConnectionDraft(): RemoteConnectionDraft {
  return {
    headers: [],
    oauthClient: emptyRemoteOAuthClientDraft(),
  };
}

export function remoteConnectionDraftFromRecord(
  connection: McpConnectionRecord,
): RemoteConnectionDraft {
  return {
    headers: (connection.headers ?? []).map((entry) => ({
      key: nextHeaderKey(),
      name: entry.name,
      value: entry.secret ? "" : (entry.value ?? ""),
      secret: entry.secret,
      stored: entry.secret,
      secretPinned: true,
    })),
    oauthClient: connection.oauthClient
      ? {
          clientId: connection.oauthClient.clientId,
          clientSecret: "",
          storedSecret: connection.oauthClient.hasClientSecret === true,
          removeSecret: false,
          issuer: connection.oauthClient.issuer ?? "",
          tokenEndpoint: connection.oauthClient.tokenEndpoint ?? "",
        }
      : emptyRemoteOAuthClientDraft(),
  };
}

export function remoteConnectionDraftFromParsedRemote(
  draft: ParsedMcpRemoteDraft,
): RemoteConnectionDraft {
  return {
    headers: draft.headers.map((entry) => ({
      key: nextHeaderKey(),
      name: entry.name,
      value: entry.value,
      secret: entry.secret,
      stored: false,
    })),
    oauthClient: draft.oauthClient
      ? {
          clientId: draft.oauthClient.clientId,
          clientSecret: draft.oauthClient.clientSecret ?? "",
          storedSecret: false,
          removeSecret: false,
          issuer: draft.oauthClient.issuer ?? "",
          tokenEndpoint: draft.oauthClient.tokenEndpoint ?? "",
        }
      : emptyRemoteOAuthClientDraft(),
  };
}

export function remoteConnectionDraftFromImportPreview(
  candidate: AgentMcpImportCandidate,
): RemoteConnectionDraft {
  return {
    headers: (candidate.headers ?? []).map((entry) => ({
      key: nextHeaderKey(),
      name: entry.name,
      // Secret values never cross IPC; placeholders show blank so operator pastes real key.
      value: entry.secret ? "" : (entry.value ?? ""),
      secret: entry.secret,
      stored: false,
    })),
    oauthClient: emptyRemoteOAuthClientDraft(),
  };
}

/** Add a header row (or return existing key if already present case-insensitively). */
export function appendOrFindRemoteHeader(
  draft: RemoteConnectionDraft,
  name: string,
  initialValue: string,
  secret: boolean,
): { draft: RemoteConnectionDraft; key: string } {
  const lower = name.toLowerCase();
  const existing = draft.headers.find((entry) => entry.name.trim().toLowerCase() === lower);
  if (existing) {
    return { draft, key: existing.key };
  }
  const key = nextHeaderKey();
  return {
    draft: {
      ...draft,
      headers: [
        ...draft.headers,
        {
          key,
          name,
          value: initialValue,
          secret,
          stored: false,
          secretPinned: secret,
        },
      ],
    },
    key,
  };
}

export function remoteHeadersInput(headers: readonly RemoteHeaderDraft[]): McpHttpHeaderInput[] {
  return headers
    .filter((entry) => entry.name.trim() || entry.value)
    .map((entry) => ({
      name: entry.name.trim(),
      secret: entry.secret,
      // A stored secret left blank keeps what PwrAgent holds.
      ...(entry.secret && entry.stored && entry.value === "" ? {} : { value: entry.value }),
    }));
}

export function remoteOAuthClientInput(
  oauth: RemoteOAuthClientDraft,
  hadExistingClient: boolean,
): McpOAuthClientInput | null | undefined {
  const clientId = oauth.clientId.trim();
  if (!clientId) {
    return hadExistingClient ? null : undefined;
  }
  const issuer = oauth.issuer.trim();
  const tokenEndpoint = oauth.tokenEndpoint.trim();
  let clientSecret: string | undefined;
  if (oauth.removeSecret) {
    clientSecret = "";
  } else if (oauth.clientSecret.trim()) {
    clientSecret = oauth.clientSecret.trim();
  }
  return {
    clientId,
    ...(clientSecret !== undefined ? { clientSecret } : {}),
    ...(issuer ? { issuer } : {}),
    ...(tokenEndpoint ? { tokenEndpoint } : {}),
  };
}

export function hasConfiguredOAuthClient(oauth: RemoteOAuthClientDraft): boolean {
  return Boolean(
    oauth.clientId.trim()
    || oauth.clientSecret.trim()
    || oauth.storedSecret
    || oauth.issuer.trim()
    || oauth.tokenEndpoint.trim(),
  );
}

export type RemoteHeaderValidation =
  | { kind: "name_error"; message: string }
  | { kind: "placeholder"; hasBearerPrefix: boolean }
  | { kind: "env_ref"; varName: string; defaultValue?: string }
  | undefined;

const ENV_REF_EXTRACT = /\$\{(?:env:)?([A-Za-z_][A-Za-z0-9_]*)(?::-(.*?))?\}/;
const ENV_REF_EXTRACT_ALL = /\$\{(?:env:)?([A-Za-z_][A-Za-z0-9_]*)(?::-(.*?))?\}/g;
const ENV_REF_PLACEHOLDER_VAR = /^(?:YOUR|MY|INSERT|REPLACE|EXAMPLE|PLACEHOLDER)(?:_|$)/i;

export function inspectRemoteHeaderRow(
  row: RemoteHeaderDraft,
  allRows: readonly RemoteHeaderDraft[],
): RemoteHeaderValidation {
  const trimmedName = row.name.trim();
  if (trimmedName) {
    const lower = trimmedName.toLowerCase();
    if (MCP_FORBIDDEN_HTTP_HEADER_NAMES.has(lower)) {
      return { kind: "name_error", message: `PwrAgent sets ${trimmedName} itself.` };
    }
    if (!MCP_HTTP_HEADER_NAME_PATTERN.test(trimmedName) || !isValidMcpHttpHeaderName(trimmedName)) {
      return {
        kind: "name_error",
        message: "A header name can\u2019t contain spaces or punctuation like : , ; ( ).",
      };
    }
    const duplicates = allRows.filter((entry) => entry.name.trim().toLowerCase() === lower);
    if (duplicates.length > 1 && duplicates[0]!.key !== row.key) {
      return { kind: "name_error", message: `${trimmedName} is already a header.` };
    }
  }
  if (row.value && row.value.includes("${")) {
    const match = ENV_REF_EXTRACT.exec(row.value);
    if (match) {
      const varName = match[1]!;
      const defaultValue = match[2];
      const remainder = row.value.replace(ENV_REF_EXTRACT_ALL, "x");
      const hasPlaceholderVar = ENV_REF_PLACEHOLDER_VAR.test(varName)
        || (defaultValue !== undefined && isPlaceholderSecretValue(defaultValue))
        || isPlaceholderSecretValue(remainder);
      if (!hasPlaceholderVar) {
        // Secret headers are stored verbatim in the keychain and never
        // template-expanded at request time, so never show an env_ref badge for them.
        if (row.secret) return undefined;
        return {
          kind: "env_ref",
          varName,
          ...(defaultValue !== undefined ? { defaultValue } : {}),
        };
      }
    }
  }
  if (row.value && isPlaceholderSecretValue(row.value)) {
    return {
      kind: "placeholder",
      hasBearerPrefix: /^bearer\s+/i.test(row.value.trim()),
    };
  }
  return undefined;
}

export function hasFlaggedRemoteHeaders(headers: readonly RemoteHeaderDraft[]): boolean {
  return headers.some((row) => {
    const issue = inspectRemoteHeaderRow(row, headers);
    return issue?.kind === "name_error" || issue?.kind === "placeholder";
  });
}

export function hasUnfilledSecretHeaders(headers: readonly RemoteHeaderDraft[]): boolean {
  return headers.some((row) =>
    row.name.trim().length > 0 && row.secret && !row.stored && row.value.length === 0);
}

const LOOPBACK_REDIRECT_EXAMPLE = "http://127.0.0.1/oauth/callback";

/** The HTTP headers disclosure's summary: "None", "1 header", "2 headers · 1 secret". */
export function describeRemoteHeaderCount(headers: readonly RemoteHeaderDraft[]): string {
  const filled = headers.filter((entry) => entry.name.trim() || entry.value.trim());
  if (filled.length === 0) return "None";
  const secrets = filled.filter((entry) => entry.secret).length;
  const count = filled.length === 1 ? "1 header" : `${filled.length} headers`;
  return secrets > 0 ? `${count} \u00b7 ${secrets} secret` : count;
}

export function RemoteConnectionFields(props: {
  /** Completes "when you …" on a secret's status line: the form's button. */
  commit?: string;
  draft: RemoteConnectionDraft;
  desktopApi?: DesktopApi;
  disabled: boolean;
  /** Controlled disclosure state for Custom OAuth client. */
  oauthExpanded: boolean;
  /** True when Check auto-opened Custom OAuth client (accent ring). */
  oauthRevealed?: boolean;
  /** True when Check reported the server requires a custom OAuth client. */
  oauthRequired?: boolean;
  /** Show Remove button on stored OAuth client secret (Edit dialog). */
  allowRemoveClientSecret?: boolean;
  /** Optional ref for focusing Client ID when Check requires one. */
  clientIdInputRef?: RefObject<HTMLInputElement | null>;
  /** Optional key of a header row whose value input should be focused once. */
  focusHeaderKey?: string;
  /** Called after focusing `focusHeaderKey` so parent state can clear it. */
  onFocusHeaderHandled?: () => void;
  /** Hide the Custom OAuth client section when editing an authMode "none" server. */
  showOAuthClient?: boolean;
  /** Fold the headers behind a disclosure and leave out the "Held by" panel (the add card). */
  headersDisclosure?: { expanded: boolean; onToggle: () => void };
  onToggleOAuthExpanded: () => void;
  onChange: (draft: RemoteConnectionDraft) => void;
}) {
  const id = useId();
  const [copiedRedirect, setCopiedRedirect] = useState(false);
  const headerValueRefs = useRef<Map<string, HTMLInputElement>>(new Map());
  const onFocusHeaderHandledRef = useRef(props.onFocusHeaderHandled);
  onFocusHeaderHandledRef.current = props.onFocusHeaderHandled;
  const { draft, disabled } = props;
  const oauthPanelId = `${id}-oauth-panel`;

  useEffect(() => {
    if (!props.focusHeaderKey) return;
    const node = headerValueRefs.current.get(props.focusHeaderKey);
    if (!node) return;
    if (document.activeElement !== node) {
      node.focus();
      if (node.value.endsWith(" ")) {
        node.setSelectionRange(node.value.length, node.value.length);
      }
    }
    onFocusHeaderHandledRef.current?.();
  }, [props.focusHeaderKey]);

  const changeHeaders = (nextHeaders: RemoteHeaderDraft[]) =>
    props.onChange({ ...draft, headers: nextHeaders });

  const updateHeader = (key: string, patch: Partial<RemoteHeaderDraft>) => {
    changeHeaders(draft.headers.map((entry) => entry.key === key ? { ...entry, ...patch } : entry));
  };

  const changeOAuth = (patch: Partial<RemoteOAuthClientDraft>) => {
    props.onChange({
      ...draft,
      oauthClient: { ...draft.oauthClient, ...patch },
    });
  };

  const copyRedirectUrl = async () => {
    try {
      if (props.desktopApi?.copyText) {
        await props.desktopApi.copyText(LOOPBACK_REDIRECT_EXAMPLE);
      } else if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(LOOPBACK_REDIRECT_EXAMPLE);
      }
      setCopiedRedirect(true);
      window.setTimeout(() => setCopiedRedirect(false), 2000);
    } catch {
      // Clipboard unavailable.
    }
  };

  const clientSecretView = describeFormSecret(
    secretStoreState(draft.oauthClient.storedSecret),
    {
      dirty: draft.oauthClient.clientSecret.trim().length > 0,
      removing: draft.oauthClient.removeSecret,
    },
    props.commit,
  );
  const clientSecretDisplayView = !draft.oauthClient.storedSecret
    && !draft.oauthClient.clientSecret.trim()
    && !draft.oauthClient.removeSecret
    ? {
        ...clientSecretView,
        status: "Not set \u00b7 leave empty for a public client (PKCE only)",
      }
    : clientSecretView;

  const headersGroup = (
    <div aria-labelledby={`${id}-headers`} className="settings-mcp-local__control" role="group">
      {draft.headers.map((entry, index) => {
        const inspection = inspectRemoteHeaderRow(entry, draft.headers);
        const isFlagged = inspection?.kind === "name_error" || inspection?.kind === "placeholder";
        const isPlaceholder = inspection?.kind === "placeholder";
        const isNameError = inspection?.kind === "name_error";
        const secretView = entry.secret && !isFlagged && inspection?.kind !== "env_ref"
          ? describeFormSecret(
              secretStoreState(entry.stored),
              { dirty: entry.value !== "" },
              props.commit,
            )
          : undefined;
        const statusId = `${id}-${entry.key}-status`;
        const hasSubline = Boolean(inspection || secretView);

        return (
          <div
            key={entry.key}
            className={`settings-mcp-local__env${isPlaceholder ? " is-flagged" : ""}`}
          >
            <input
              aria-invalid={isNameError ? true : undefined}
              aria-label={`Header ${index + 1} name`}
              autoCapitalize="off"
              autoComplete="off"
              className="settings-input"
              disabled={disabled}
              placeholder="Header-Name"
              spellCheck={false}
              value={entry.name}
              onChange={(event) => {
                const nextName = event.target.value;
                const autoSecret = !entry.secretPinned
                  && !isMcpHeaderEnvReference(entry.value)
                  && looksLikeSecretHeaderName(nextName);
                updateHeader(entry.key, {
                  name: nextName,
                  ...(autoSecret ? { secret: true } : {}),
                });
              }}
            />
            <input
              ref={(node) => {
                if (node) {
                  headerValueRefs.current.set(entry.key, node);
                } else {
                  headerValueRefs.current.delete(entry.key);
                }
              }}
              aria-describedby={hasSubline ? statusId : undefined}
              aria-label={`${entry.name || `Header ${index + 1}`} value`}
              autoComplete="off"
              className="settings-input"
              disabled={disabled}
              placeholder={secretView?.placeholder ?? "value or ${ENV_VAR}"}
              spellCheck={false}
              type={entry.secret && !isPlaceholder ? "password" : "text"}
              value={entry.value}
              onChange={(event) => {
                const nextValue = event.target.value;
                // A pure ${NAME} reference carries no literal secret, so turn Secret off
                // unless the operator explicitly pinned it.
                const turnOffSecret = !entry.secretPinned
                  && entry.secret
                  && isMcpHeaderEnvReference(nextValue);
                updateHeader(entry.key, {
                  value: nextValue,
                  ...(turnOffSecret ? { secret: false, stored: false } : {}),
                });
              }}
            />
            <button
              aria-label={`Keep ${entry.name || `header ${index + 1}`} secret`}
              aria-pressed={entry.secret}
              className={`settings-mcp-local__secret${entry.secret ? " is-on" : ""}`}
              disabled={disabled}
              title={entry.secret
                ? "Saved in the keychain. Never written to config.toml or shown again."
                : "Stored in config.toml as plain text."}
              type="button"
              onClick={() => updateHeader(entry.key, {
                secret: !entry.secret,
                secretPinned: true,
                stored: entry.secret ? false : entry.stored,
              })}
            >
              <span aria-hidden="true" className="settings-mcp-local__secret-box" />
              Secret
            </button>
            <button
              aria-label={`Remove ${entry.name || `header ${index + 1}`}`}
              className="button button--ghost settings-mcp-local__remove"
              disabled={disabled}
              type="button"
              onClick={() => changeHeaders(draft.headers.filter((item) => item.key !== entry.key))}
            >
              ×
            </button>

            {isNameError ? (
              <span
                className="settings-mcp-local__flag settings-mcp-local__flag--err"
                id={statusId}
                role="alert"
              >
                <span>{inspection.message}</span>
              </span>
            ) : isPlaceholder ? (
              <span
                className="settings-mcp-local__flag"
                id={statusId}
                role="status"
              >
                <span>
                  This is the example from the docs. Paste your real token
                  {inspection.hasBearerPrefix ? (
                    <>: <code>Bearer</code> then the key</>
                  ) : null}.
                </span>
              </span>
            ) : secretView ? (
              <SecretStatusLine id={statusId} view={secretView} />
            ) : inspection?.kind === "env_ref" ? (
              <span
                className={`settings-mcp-local__ref${inspection.defaultValue !== undefined ? " is-default" : ""}`}
                id={statusId}
              >
                <span>
                  Reads <code>{inspection.varName}</code> from PwrAgent&rsquo;s environment
                  {inspection.defaultValue !== undefined ? (
                    <> &middot; fallback <code>{inspection.defaultValue}</code></>
                  ) : null}
                </span>
              </span>
            ) : null}
          </div>
        );
      })}
      <button
        className="button button--secondary settings-mcp-local__add"
        disabled={disabled}
        type="button"
        onClick={() => changeHeaders([
          ...draft.headers,
          { key: nextHeaderKey(), name: "", value: "", secret: false, stored: false },
        ])}
      >
        Add header
      </button>
    </div>
  );

  return (
    <>
      {props.headersDisclosure ? (
        <div className={`settings-mcp-oauth${props.headersDisclosure.expanded ? "" : " is-collapsed"}`}>
          <button
            aria-controls={`${id}-headers-panel`}
            aria-expanded={props.headersDisclosure.expanded}
            className="settings-mcp-disclosure"
            disabled={disabled}
            id={`${id}-headers`}
            type="button"
            onClick={props.headersDisclosure.onToggle}
          >
            <span aria-hidden="true" className="settings-mcp-disclosure__chevron" />
            <span>HTTP headers</span>
            <span className="settings-mcp-disclosure__meta">{describeRemoteHeaderCount(draft.headers)}</span>
          </button>
          {props.headersDisclosure.expanded ? (
            <div className="settings-mcp-local" id={`${id}-headers-panel`}>
              {headersGroup}
            </div>
          ) : null}
        </div>
      ) : null}
      {props.headersDisclosure ? null : (
        <div className="settings-mcp-local">
          <div className="settings-mcp-local__field">
            <span className="settings-mcp-local__label" id={`${id}-headers`}>
              HTTP headers
              <small>Sent with every request to this server</small>
            </span>
            {headersGroup}
          </div>
          <p className="settings-mcp-local__where settings-mcp-local__where--gateway">
            <span className="settings-mcp-local__where-key">Held by</span>
            <span>
              <strong>PwrAgent&rsquo;s gateway</strong>. Agents reach this server through PwrAgent and never see
              these headers. Secret values stay in the keychain, not in <code>config.toml</code>; values like{" "}
              <code>{"${NAME}"}</code> read PwrAgent&rsquo;s own environment when it connects.
            </span>
          </p>
        </div>
      )}

      {props.showOAuthClient !== false ? (
        <div
          className={`settings-mcp-oauth${props.oauthExpanded ? "" : " is-collapsed"}${props.oauthRevealed ? " is-revealed" : ""}`}
        >
        <button
          aria-controls={oauthPanelId}
          aria-expanded={props.oauthExpanded}
          className="settings-mcp-disclosure"
          disabled={disabled}
          type="button"
          onClick={props.onToggleOAuthExpanded}
        >
          <span aria-hidden="true" className="settings-mcp-disclosure__chevron" />
          <span>Custom OAuth client</span>
          <span className="settings-mcp-disclosure__meta">
            {props.oauthRequired
              ? "Required by this server"
              : "Optional \u00b7 for servers that don\u2019t register apps themselves"}
          </span>
        </button>

        {props.oauthExpanded ? (
          <div id={oauthPanelId}>
            <p className="settings-mcp-oauth__why">
              Use the client your admin or cloud console issued when the server&rsquo;s sign-in doesn&rsquo;t
              let PwrAgent register itself. Register it as a desktop app with this redirect address:
            </p>
            <p className="settings-mcp-oauth__redirect">
              <code>{LOOPBACK_REDIRECT_EXAMPLE}</code>
              <button
                className="button button--ghost"
                disabled={disabled}
                type="button"
                onClick={() => void copyRedirectUrl()}
              >
                {copiedRedirect ? "Copied" : "Copy"}
              </button>
              <span>Any port. PwrAgent picks a free one for each sign-in.</span>
            </p>
            <div className="settings-mcp-local">
              <div className="settings-mcp-local__field">
                <label className="settings-mcp-local__label" htmlFor={`${id}-client-id`}>
                  Client ID
                </label>
                <span className="settings-mcp-local__control">
                  <input
                    ref={props.clientIdInputRef}
                    autoCapitalize="off"
                    autoComplete="off"
                    className="settings-input"
                    disabled={disabled}
                    id={`${id}-client-id`}
                    placeholder="Client ID from your OAuth app"
                    spellCheck={false}
                    value={draft.oauthClient.clientId}
                    onChange={(event) => changeOAuth({ clientId: event.target.value })}
                  />
                </span>
              </div>
              <div className="settings-mcp-local__field">
                <span className="settings-mcp-local__label">
                  Client secret
                  <small>Optional</small>
                </span>
                <span className="settings-mcp-local__control">
                  <FormSecretInput
                    disabled={disabled}
                    label="OAuth client secret"
                    removing={draft.oauthClient.removeSecret}
                    value={draft.oauthClient.clientSecret}
                    valueName="OAuth client secret"
                    view={clientSecretDisplayView}
                    onChange={(value) => changeOAuth({ clientSecret: value, removeSecret: false })}
                    onRemove={props.allowRemoveClientSecret && draft.oauthClient.storedSecret
                      ? (remove) => changeOAuth({
                          removeSecret: remove,
                          ...(remove ? { clientSecret: "" } : {}),
                        })
                      : undefined}
                  />
                </span>
              </div>
              <div className="settings-mcp-local__field">
                <label className="settings-mcp-local__label" htmlFor={`${id}-issuer`}>
                  Authorization server
                  <small>Optional &middot; issuer URL</small>
                </label>
                <span className="settings-mcp-local__control">
                  <input
                    autoCapitalize="off"
                    autoComplete="off"
                    className="settings-input"
                    disabled={disabled}
                    id={`${id}-issuer`}
                    inputMode="url"
                    placeholder="Found by discovery"
                    spellCheck={false}
                    value={draft.oauthClient.issuer}
                    onChange={(event) => changeOAuth({ issuer: event.target.value })}
                  />
                  {draft.oauthClient.issuer.trim() ? (
                    <span className="settings-mcp-local__hint">
                      Pinned. Your client secret goes only to this issuer&rsquo;s token endpoint.
                    </span>
                  ) : null}
                </span>
              </div>
              <div className="settings-mcp-local__field">
                <label className="settings-mcp-local__label" htmlFor={`${id}-token-endpoint`}>
                  Token endpoint
                  <small>Optional</small>
                </label>
                <span className="settings-mcp-local__control">
                  <input
                    autoCapitalize="off"
                    autoComplete="off"
                    className="settings-input"
                    disabled={disabled}
                    id={`${id}-token-endpoint`}
                    inputMode="url"
                    placeholder="Found by discovery"
                    spellCheck={false}
                    value={draft.oauthClient.tokenEndpoint}
                    onChange={(event) => changeOAuth({ tokenEndpoint: event.target.value })}
                  />
                </span>
              </div>
            </div>
            <p className="settings-mcp-oauth__trust">
              <svg aria-hidden="true" fill="none" height="13" viewBox="0 0 16 16" width="13">
                <path
                  d="M8 1.75 2.75 4v3.8c0 3.32 2.24 6.13 5.25 6.95 3.01-.82 5.25-3.63 5.25-6.95V4L8 1.75Z"
                  stroke="currentColor"
                  strokeLinejoin="round"
                  strokeWidth="1.4"
                />
              </svg>
              <span>
                With a client secret set, PwrAgent sends it only to the server&rsquo;s own site or to the
                authorization server you pin here. Discovery never sends it to another site.
              </span>
            </p>
          </div>
        ) : null}
        </div>
      ) : null}
    </>
  );
}
