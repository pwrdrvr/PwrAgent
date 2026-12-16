import { evaluateApiKeyEligibility } from "@pwragent/shared/api-keys";
import {
  CODEX_PROVIDER_HEADER_LIMIT,
  CODEX_PROVIDER_HEADER_PREFIX_MAX_LENGTH,
  CODEX_PROVIDER_HEADER_VALUE_MAX_LENGTH,
  CODEX_PROVIDER_QUERY_PARAM_LIMIT,
  CODEX_PROVIDER_QUERY_VALUE_MAX_LENGTH,
  isValidCodexProviderHeaderEnvName,
  isValidCodexProviderHeaderName,
  isValidCodexProviderQueryParamName,
  type CodexProviderHeader,
  type CodexProviderHeaderSource,
  type CodexProviderQueryParam,
} from "@pwragent/shared/codex-provider-gateway";
import type { DesktopSettingsSnapshot } from "@pwragent/shared/contracts/settings";
import { Select } from "../../components/Select";
import { SegmentedControl, SettingsField } from "./SettingsLayout";

/** One header row as typed. Every source keeps its own text, so switching back restores it. */
export type GatewayHeaderDraft = {
  key: string;
  name: string;
  source: CodexProviderHeaderSource;
  value: string;
  env: string;
  apiKeyId?: string;
  prefix: string;
};

export type GatewayQueryParamDraft = { key: string; name: string; value: string };

let nextRowKey = 0;
function rowKey(): string {
  nextRowKey += 1;
  return `gateway-row-${nextRowKey}`;
}

export function headerDraftsFromSettings(headers: readonly CodexProviderHeader[] = []): GatewayHeaderDraft[] {
  return headers.map((header) => ({
    key: rowKey(),
    name: header.name,
    source: header.source,
    value: header.source === "value" ? header.value : "",
    env: header.source === "env" ? header.env : "",
    apiKeyId: header.source === "apiKey" ? header.apiKeyId : undefined,
    prefix: header.source === "apiKey" ? header.prefix ?? "" : "",
  }));
}

export function queryParamDraftsFromSettings(params: readonly CodexProviderQueryParam[] = []): GatewayQueryParamDraft[] {
  return params.map((param) => ({ key: rowKey(), ...param }));
}

/**
 * Settings from the rows. A row left wholly blank is dropped; anything else
 * must be complete. Messages name the header, never a value.
 */
export function headersFromDrafts(rows: readonly GatewayHeaderDraft[]): CodexProviderHeader[] {
  const headers: CodexProviderHeader[] = [];
  const seen = new Set<string>();
  rows.forEach((row, index) => {
    const name = row.name.trim();
    const blank = !name && !row.value.trim() && !row.env.trim() && !row.apiKeyId && !row.prefix;
    if (blank) return;
    if (!isValidCodexProviderHeaderName(name)) {
      throw new Error(`Header ${index + 1} needs an HTTP header name, such as X-Org-Id. Codex sets Host, Content-Type and connection headers itself.`);
    }
    if (seen.has(name.toLowerCase())) throw new Error(`The ${name} header is listed twice.`);
    seen.add(name.toLowerCase());
    if (row.source === "value") {
      const value = row.value.trim();
      if (!value || /[\0\r\n]/u.test(value)) throw new Error(`Enter a one-line value for ${name}, or remove it.`);
      if (value.length > CODEX_PROVIDER_HEADER_VALUE_MAX_LENGTH) {
        throw new Error(`The ${name} value is longer than ${CODEX_PROVIDER_HEADER_VALUE_MAX_LENGTH} characters.`);
      }
      headers.push({ name, source: "value", value });
    } else if (row.source === "env") {
      const env = row.env.trim();
      if (!isValidCodexProviderHeaderEnvName(env)) {
        throw new Error(`Enter the environment variable ${name} comes from, such as ACME_TOKEN.`);
      }
      headers.push({ name, source: "env", env });
    } else {
      if (/[\0\r\n]/u.test(row.prefix)) throw new Error(`The ${name} prefix must be one line.`);
      if (row.prefix.length > CODEX_PROVIDER_HEADER_PREFIX_MAX_LENGTH) {
        throw new Error(`The ${name} prefix is longer than ${CODEX_PROVIDER_HEADER_PREFIX_MAX_LENGTH} characters.`);
      }
      headers.push({
        name,
        source: "apiKey",
        ...(row.apiKeyId ? { apiKeyId: row.apiKeyId } : {}),
        ...(row.prefix ? { prefix: row.prefix } : {}),
      });
    }
  });
  return headers;
}

export function queryParamsFromDrafts(rows: readonly GatewayQueryParamDraft[]): CodexProviderQueryParam[] {
  const params: CodexProviderQueryParam[] = [];
  rows.forEach((row, index) => {
    const name = row.name.trim();
    if (!name && !row.value.trim()) return;
    if (!isValidCodexProviderQueryParamName(name)) {
      throw new Error(`Query parameter ${index + 1} needs a name made of letters, digits, ., _, ~ or -.`);
    }
    if (params.some((param) => param.name === name)) throw new Error(`The ${name} query parameter is listed twice.`);
    if (/[\0\r\n]/u.test(row.value)) throw new Error(`The ${name} value must be one line.`);
    const value = row.value.trim();
    if (value.length > CODEX_PROVIDER_QUERY_VALUE_MAX_LENGTH) {
      throw new Error(`The ${name} value is longer than ${CODEX_PROVIDER_QUERY_VALUE_MAX_LENGTH} characters.`);
    }
    params.push({ name, value });
  });
  return params;
}

const SOURCE_OPTIONS: Array<{ value: CodexProviderHeaderSource; label: string }> = [
  { value: "value", label: "Value" },
  { value: "env", label: "Environment" },
  { value: "apiKey", label: "API key" },
];

export function ProviderGatewayFields(props: {
  headers: readonly GatewayHeaderDraft[];
  queryParams: readonly GatewayQueryParamDraft[];
  baseUrl: string;
  snapshot: DesktopSettingsSnapshot;
  disabled?: boolean;
  onChange: (patch: { headers?: GatewayHeaderDraft[]; queryParams?: GatewayQueryParamDraft[] }) => void;
}) {
  const keyOptions = (props.snapshot.apiKeys?.keys ?? [])
    .filter((entry) => entry.secretStored
      && evaluateApiKeyEligibility(entry, "codex_model_provider", props.baseUrl.trim() || undefined).eligible)
    .map((entry) => ({ value: entry.id, label: entry.name }));
  const setHeader = (key: string, patch: Partial<GatewayHeaderDraft>) =>
    props.onChange({ headers: props.headers.map((row) => row.key === key ? { ...row, ...patch } : row) });
  const setParam = (key: string, patch: Partial<GatewayQueryParamDraft>) =>
    props.onChange({ queryParams: props.queryParams.map((row) => row.key === key ? { ...row, ...patch } : row) });
  const keyedHeaders = props.headers.filter((row) => row.source === "apiKey" && row.name.trim());
  return (
    <>
      <SettingsField
        layout="stacked"
        label="Headers"
        sub="Sent with every request to this provider. Values never appear on a command line, in a config file PwrAgent writes, or in logs."
        control={(
          <div aria-label="Gateway headers" className="codex-provider-gateway" role="group">
            {props.headers.map((row) => (
              <GatewayHeaderRow
                key={row.key}
                disabled={props.disabled}
                keyOptions={keyOptions}
                row={row}
                onChange={(patch) => setHeader(row.key, patch)}
                onRemove={() => props.onChange({ headers: props.headers.filter((other) => other.key !== row.key) })}
              />
            ))}
            <div className="settings-inline-actions">
              <button
                className="button button--secondary"
                disabled={props.disabled || props.headers.length >= CODEX_PROVIDER_HEADER_LIMIT}
                type="button"
                onClick={() => props.onChange({
                  headers: [...props.headers, { key: rowKey(), name: "", source: "value", value: "", env: "", prefix: "" }],
                })}
              >
                Add header
              </button>
            </div>
          </div>
        )}
        help={keyedHeaders.length ? (
          <>
            {keyedHeaders.map((row) => (
              <span key={row.key} className="codex-provider-gateway__note">
                <b>{row.name.trim()}</b>{" "}
                {row.apiKeyId
                  ? <>is sent as <code>{row.prefix}••••••••</code>.</>
                  : "needs an API key. Until one is chosen, it is not sent."}
              </span>
            ))}
          </>
        ) : undefined}
      />
      <SettingsField
        layout="stacked"
        label="Query parameters"
        sub={<>Added to every request URL. Saved in <code>config.toml</code> and passed to Codex and OpenCode in plain text, so don't put secrets here.</>}
        control={(
          <div aria-label="Query parameters" className="codex-provider-gateway" role="group">
            {props.queryParams.map((row) => {
              const label = row.name.trim() || "Parameter";
              return (
                <div key={row.key} className="codex-provider-gateway__param">
                  <input
                    aria-label="Parameter name"
                    className="settings-input codex-provider-gateway__mono"
                    disabled={props.disabled}
                    placeholder="api-version"
                    spellCheck={false}
                    value={row.name}
                    onChange={(event) => setParam(row.key, { name: event.currentTarget.value })}
                  />
                  <input
                    aria-label={`${label} value`}
                    className="settings-input codex-provider-gateway__mono"
                    disabled={props.disabled}
                    spellCheck={false}
                    value={row.value}
                    onChange={(event) => setParam(row.key, { value: event.currentTarget.value })}
                  />
                  <button
                    aria-label={`Remove ${label}`}
                    className="button button--ghost"
                    disabled={props.disabled}
                    type="button"
                    onClick={() => props.onChange({ queryParams: props.queryParams.filter((other) => other.key !== row.key) })}
                  >
                    Remove
                  </button>
                </div>
              );
            })}
            <div className="settings-inline-actions">
              <button
                className="button button--secondary"
                disabled={props.disabled || props.queryParams.length >= CODEX_PROVIDER_QUERY_PARAM_LIMIT}
                type="button"
                onClick={() => props.onChange({ queryParams: [...props.queryParams, { key: rowKey(), name: "", value: "" }] })}
              >
                Add parameter
              </button>
            </div>
          </div>
        )}
      />
    </>
  );
}

function GatewayHeaderRow(props: {
  row: GatewayHeaderDraft;
  keyOptions: Array<{ value: string; label: string }>;
  disabled?: boolean;
  onChange: (patch: Partial<GatewayHeaderDraft>) => void;
  onRemove: () => void;
}) {
  const { row } = props;
  const label = row.name.trim() || "Header";
  const keyOptions = row.apiKeyId && !props.keyOptions.some((option) => option.value === row.apiKeyId)
    ? [...props.keyOptions, { value: row.apiKeyId, label: "Key not available for this endpoint" }]
    : props.keyOptions;
  return (
    <div className="codex-provider-gateway__header" data-source={row.source}>
      <input
        aria-label="Header name"
        className="settings-input codex-provider-gateway__mono"
        disabled={props.disabled}
        placeholder="X-Org-Id"
        spellCheck={false}
        value={row.name}
        onChange={(event) => props.onChange({ name: event.currentTarget.value })}
      />
      <SegmentedControl
        disabled={props.disabled}
        label={`${label} value from`}
        options={SOURCE_OPTIONS}
        rovingFocus
        value={row.source}
        onChange={(source) => props.onChange({ source })}
      />
      <div className="codex-provider-gateway__value">
        {row.source === "value" ? (
          <input
            aria-label={`${label} value`}
            autoComplete="off"
            className="settings-input"
            disabled={props.disabled}
            placeholder="Saved in config.toml"
            spellCheck={false}
            value={row.value}
            onChange={(event) => props.onChange({ value: event.currentTarget.value })}
          />
        ) : row.source === "env" ? (
          <input
            aria-label={`${label} environment variable`}
            className="settings-input codex-provider-gateway__mono"
            disabled={props.disabled}
            placeholder="VARIABLE_NAME"
            spellCheck={false}
            value={row.env}
            onChange={(event) => props.onChange({ env: event.currentTarget.value })}
          />
        ) : (
          <>
            <input
              aria-label={`${label} prefix`}
              className="settings-input codex-provider-gateway__mono codex-provider-gateway__prefix"
              disabled={props.disabled}
              placeholder="Prefix"
              spellCheck={false}
              value={row.prefix}
              onChange={(event) => props.onChange({ prefix: event.currentTarget.value })}
            />
            <Select
              aria-label={`${label} API key`}
              className="settings-input"
              disabled={props.disabled || !keyOptions.length}
              options={keyOptions}
              placeholder={keyOptions.length ? "Choose a key" : "Add a key in API Keys"}
              value={row.apiKeyId ?? ""}
              onChange={(apiKeyId) => props.onChange({ apiKeyId: apiKeyId || undefined })}
            />
          </>
        )}
      </div>
      <button
        aria-label={`Remove ${label}`}
        className="button button--ghost"
        disabled={props.disabled}
        type="button"
        onClick={props.onRemove}
      >
        Remove
      </button>
    </div>
  );
}
