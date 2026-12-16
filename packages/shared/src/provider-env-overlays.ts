/**
 * Per-provider environment overlays and custom model IDs for Claude Code and
 * ACP agents (`[[models.claude.env]]`, `[[acp_agents.<id>.env]]`, and their
 * `custom_models` siblings).
 *
 * Security invariants:
 * - A row's value is either a non-secret literal or an opaque vault reference
 *   (`ak_…`). Credential-named variables and secret-looking literals are
 *   rejected, so `config.toml` and every settings snapshot carry no secret.
 * - Resolved secret values exist only in the launch environment of the agent
 *   process. Text that may echo them back passes through
 *   `redactProviderEnvSecrets`, which never returns a resolved value.
 * - PwrAgent's own variables (loader hooks, PATH, `PWRAGENT_*`, the Claude
 *   Code flags PwrAgent depends on) cannot be overlaid.
 */

import {
  API_KEY_ID_PATTERN,
  evaluateApiKeyEligibility,
  type ApiKeyEligibility,
  type ApiKeyRecord,
} from "./api-keys";
import type { BackendModelOption } from "./contracts/backend";
import { isAcpBackendId } from "./contracts/navigation";

export type ProviderEnvValue =
  | { kind: "literal"; value: string }
  | { kind: "secretRef"; apiKeyId: string };

export type ProviderEnvEntry = {
  name: string;
  value: ProviderEnvValue;
};

export type ProviderCustomModel = {
  id: string;
  label?: string;
  contextWindow?: number;
};

export type ProviderEnvOverlay = {
  env: ProviderEnvEntry[];
  customModels: ProviderCustomModel[];
};

/** Keyed by backend id: `claude` or `acp:<registry id>`. */
export type ProviderEnvOverlays = Record<string, ProviderEnvOverlay>;

export const PROVIDER_ENV_MAX_ENTRIES = 32;
export const PROVIDER_CUSTOM_MODEL_MAX_COUNT = 64;
export const PROVIDER_ENV_NAME_MAX_LENGTH = 128;
export const PROVIDER_ENV_VALUE_MAX_LENGTH = 4096;
export const PROVIDER_CUSTOM_MODEL_LABEL_MAX_LENGTH = 80;
export const PROVIDER_CUSTOM_MODEL_MIN_CONTEXT_WINDOW = 1_000;
export const PROVIDER_CUSTOM_MODEL_MAX_CONTEXT_WINDOW = 10_000_000;

const ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** Same shape routing rules accept, so a rule can name any custom model. */
export const PROVIDER_CUSTOM_MODEL_ID_PATTERN = /^[a-zA-Z0-9@][a-zA-Z0-9@._:/[\]-]{0,159}$/;
const TOML_AGENT_KEY_PATTERN = /^[A-Za-z0-9_-]+$/;

/** Loader, shell and process-identity variables PwrAgent owns for every agent. */
const RESERVED_EXACT = new Set([
  "PATH",
  "HOME",
  "USERPROFILE",
  "SHELL",
  "NODE_OPTIONS",
  "NODE_PATH",
  "BASH_ENV",
  "ENV",
  "ZDOTDIR",
  "PROMPT_COMMAND",
  "IFS",
  "SHELLOPTS",
  "BASHOPTS",
]);
const RESERVED_PREFIXES = ["LD_", "DYLD_", "ELECTRON_", "PWRAGENT_"] as const;
/**
 * Claude Code variables PwrAgent depends on or sets for the operator's
 * protection. `CLAUDE_CONFIG_DIR` moves Claude's session store away from the
 * one PwrAgent reads threads from.
 */
const RESERVED_CLAUDE = new Set([
  "CLAUDE_CONFIG_DIR",
  "CLAUDE_ENV_FILE",
  "CLAUDE_CODE_REPORT_FINDINGS",
  "CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS",
  "CLAUDE_CODE_SUBPROCESS_ENV_SCRUB",
  "CLAUDECODE",
  "CLAUDE_CODE_CHILD_SESSION",
]);
/** OpenCode's staged provider config is PwrAgent's. */
const RESERVED_OPENCODE = new Set(["OPENCODE_CONFIG"]);

// Whole underscore-separated words only: MAX_THINKING_TOKENS is a limit, not a token.
const CREDENTIAL_NAME = /(?:^|_)(?:API_?KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIALS?|PRIVATE_?KEY|ACCESS_?KEY|COOKIE|AUTH_?HEADER)(?:$|_)/i;
/**
 * Credential names Claude Code's subprocess scrub leaves in place, so `gh`
 * keeps working (documented, and captured with Claude Code 2.1.332).
 */
const CLAUDE_SCRUB_KEPT_NAMES = new Set(["GITHUB_TOKEN", "GH_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"]);
/** Claude Code's own credential variables, which its scrub removes whatever they are named. */
const CLAUDE_SCRUBBED_NAMES = new Set(["ANTHROPIC_CUSTOM_HEADERS"]);
/** Names that point at a credential instead of holding one. */
const CREDENTIAL_LOCATOR_NAME = /(_FILE|_PATH|_DIR|_URL|_PROFILE)$|^GOOGLE_APPLICATION_CREDENTIALS$/i;
const SECRET_LITERAL = new RegExp([
  String.raw`\bsk-[A-Za-z0-9_-]{6,}`,
  String.raw`\bAIza[0-9A-Za-z_-]{10,}`,
  String.raw`\beyJ[A-Za-z0-9_-]{6,}\.`,
  String.raw`\bgh[pousr]_[A-Za-z0-9]{6,}`,
  String.raw`\bgithub_pat_`,
  String.raw`\bxox[baprs]-`,
  String.raw`\b(?:AKIA|ASIA)[0-9A-Z]{16}\b`,
  String.raw`\bbearer\s+\S`,
  String.raw`\bbasic\s+[A-Za-z0-9+/=]{8,}`,
  String.raw`(?:^|[\s,;])(?:authorization|x-api-key|api-key)\s*:`,
  String.raw`-----BEGIN`,
  // A URL that carries a password, such as an authenticated proxy.
  String.raw`://[^/\s:@]+:[^/\s@]+@`,
].join("|"), "i");

/** Literal variables whose URL origin a pinned vault key must match. */
export const PROVIDER_ENV_BASE_URL_NAMES = [
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_BEDROCK_BASE_URL",
  "ANTHROPIC_VERTEX_BASE_URL",
  "ANTHROPIC_FOUNDRY_BASE_URL",
  "OPENAI_BASE_URL",
  "GOOGLE_GEMINI_BASE_URL",
] as const;

/** Claude variables that send requests somewhere other than api.anthropic.com. */
export const CLAUDE_ALTERNATE_ENDPOINT_ENV_NAMES = [
  "ANTHROPIC_BASE_URL",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
] as const;

export type ProviderEnvProblemCode =
  | "name-missing"
  | "name-invalid"
  | "name-reserved"
  | "name-duplicate"
  | "value-too-long"
  | "value-multiline"
  | "credential-literal"
  | "secret-literal"
  | "secret-ref-invalid"
  | "secret-name-exposed"
  | "too-many";

export type ProviderEnvProblem = {
  index: number;
  code: ProviderEnvProblemCode;
  message: string;
};

export type ProviderCustomModelProblemCode =
  | "id-missing"
  | "id-invalid"
  | "id-duplicate"
  | "label-too-long"
  | "context-window-invalid"
  | "too-many";

export type ProviderCustomModelProblem = {
  index: number;
  code: ProviderCustomModelProblemCode;
  message: string;
};

export function isProviderEnvOverlayBackend(backend: string): boolean {
  return backend === "claude" || (isAcpBackendId(backend) && TOML_AGENT_KEY_PATTERN.test(backend.slice(4)));
}

/** The TOML table holding a backend's overlay, or undefined when it has none. */
export function providerEnvOverlayTablePath(backend: string): readonly [string, string] | undefined {
  if (backend === "claude") return ["models", "claude"];
  if (isAcpBackendId(backend) && TOML_AGENT_KEY_PATTERN.test(backend.slice(4))) {
    return ["acp_agents", backend.slice(4)];
  }
  return undefined;
}

export function isReservedProviderEnvName(backend: string, name: string): boolean {
  const upper = name.toUpperCase();
  if (RESERVED_EXACT.has(upper) || RESERVED_PREFIXES.some((prefix) => upper.startsWith(prefix))) return true;
  if (backend === "claude" && RESERVED_CLAUDE.has(upper)) return true;
  if (backend === "acp:opencode" && RESERVED_OPENCODE.has(upper)) return true;
  return false;
}

/** Whether a variable's name says it holds a credential. */
export function isCredentialEnvName(name: string): boolean {
  return CREDENTIAL_NAME.test(name) && !CREDENTIAL_LOCATOR_NAME.test(name);
}

/**
 * Why a vault value may not use this name, or undefined when it may. Claude
 * Code hands its environment to the commands, hooks and stdio MCP servers it
 * starts, scrubbing only names that look like credentials (and never GitHub
 * tokens). A vault value under any other name would reach every one of them.
 */
export function providerEnvSecretNameProblem(backend: string, name: string): string | undefined {
  if (backend !== "claude") return undefined;
  const upper = name.toUpperCase();
  if (CLAUDE_SCRUBBED_NAMES.has(upper)) return undefined;
  if (isCredentialEnvName(name) && !CLAUDE_SCRUB_KEPT_NAMES.has(upper)) return undefined;
  return `Claude Code passes ${upper} to the commands, hooks and MCP servers it runs, so it can't hold a vault key. `
    + "Use a variable whose name marks a credential, such as one ending in _TOKEN or _API_KEY.";
}

/** Whether a literal looks like a key, token, password or private key. */
export function looksLikeSecretValue(value: string): boolean {
  return SECRET_LITERAL.test(value);
}

function entryProblem(backend: string, entry: ProviderEnvEntry): Omit<ProviderEnvProblem, "index"> | undefined {
  const name = entry.name;
  if (!name) return { code: "name-missing", message: "Name the variable." };
  if (name.length > PROVIDER_ENV_NAME_MAX_LENGTH || !ENV_NAME_PATTERN.test(name)) {
    return { code: "name-invalid", message: "Use letters, digits and _, starting with a letter or _." };
  }
  if (isReservedProviderEnvName(backend, name)) {
    return { code: "name-reserved", message: `PwrAgent sets ${name.toUpperCase()} itself, so it can't be changed here.` };
  }
  if (entry.value.kind === "secretRef") {
    return API_KEY_ID_PATTERN.test(entry.value.apiKeyId)
      ? undefined
      : { code: "secret-ref-invalid", message: "Choose a vault key." };
  }
  const value = entry.value.value;
  if (value.length > PROVIDER_ENV_VALUE_MAX_LENGTH) {
    return { code: "value-too-long", message: `Values are at most ${PROVIDER_ENV_VALUE_MAX_LENGTH} characters.` };
  }
  if (/[\0\r\n]/.test(value)) return { code: "value-multiline", message: "Values are one line." };
  // An empty value is allowed: it clears a variable, such as ANTHROPIC_API_KEY for OpenRouter.
  if (value && isCredentialEnvName(name)) {
    return {
      code: "credential-literal",
      message: `${name} holds a credential. Choose a vault key so the value is not written to config.toml.`,
    };
  }
  if (looksLikeSecretValue(value)) {
    return {
      code: "secret-literal",
      message: "This looks like a key or password. Store it in the API key vault and choose it here.",
    };
  }
  return undefined;
}

/**
 * Every problem in an overlay's environment rows, one per row at most.
 * Duplicate names compare without case, since Windows environments do.
 */
export function validateProviderEnvEntries(
  backend: string,
  entries: readonly ProviderEnvEntry[],
): ProviderEnvProblem[] {
  const problems: ProviderEnvProblem[] = [];
  const seen = new Set<string>();
  entries.forEach((entry, index) => {
    if (index >= PROVIDER_ENV_MAX_ENTRIES) {
      problems.push({ index, code: "too-many", message: `Up to ${PROVIDER_ENV_MAX_ENTRIES} variables.` });
      return;
    }
    const problem = entryProblem(backend, entry);
    if (problem) {
      problems.push({ index, ...problem });
      return;
    }
    // Checked on save, not when config.toml is read: dropping one row there
    // would apply the rest. The resolver refuses the whole overlay instead.
    const exposed = entry.value.kind === "secretRef" ? providerEnvSecretNameProblem(backend, entry.name) : undefined;
    if (exposed) {
      problems.push({ index, code: "secret-name-exposed", message: exposed });
      return;
    }
    const key = entry.name.toUpperCase();
    if (seen.has(key)) {
      problems.push({ index, code: "name-duplicate", message: `Another row already sets ${entry.name}.` });
      return;
    }
    seen.add(key);
  });
  return problems;
}

/** A custom model's own problem, apart from duplicates. */
function customModelProblem(model: ProviderCustomModel): Omit<ProviderCustomModelProblem, "index"> | undefined {
  if (!model.id) return { code: "id-missing", message: "Enter the model ID the provider expects." };
  if (!PROVIDER_CUSTOM_MODEL_ID_PATTERN.test(model.id)) {
    return { code: "id-invalid", message: "Model IDs use letters, digits and . _ : / @ [ ] -, up to 160 characters." };
  }
  if (model.label !== undefined && (model.label.length > PROVIDER_CUSTOM_MODEL_LABEL_MAX_LENGTH || /[\0\r\n]/.test(model.label))) {
    return {
      code: "label-too-long",
      message: `Labels are one line of at most ${PROVIDER_CUSTOM_MODEL_LABEL_MAX_LENGTH} characters.`,
    };
  }
  if (model.contextWindow !== undefined && !isValidContextWindow(model.contextWindow)) {
    return {
      code: "context-window-invalid",
      message: "Context window is a whole number of tokens from 1,000 to 10,000,000, or blank.",
    };
  }
  return undefined;
}

export function validateProviderCustomModels(
  models: readonly ProviderCustomModel[],
): ProviderCustomModelProblem[] {
  const problems: ProviderCustomModelProblem[] = [];
  const seen = new Set<string>();
  models.forEach((model, index) => {
    if (index >= PROVIDER_CUSTOM_MODEL_MAX_COUNT) {
      problems.push({ index, code: "too-many", message: `Up to ${PROVIDER_CUSTOM_MODEL_MAX_COUNT} custom models.` });
      return;
    }
    // An invalid id is reported before a duplicate, as the editor shows it.
    const own = customModelProblem(model);
    if (own && (own.code === "id-missing" || own.code === "id-invalid")) {
      problems.push({ index, ...own });
      return;
    }
    const key = model.id.toLowerCase();
    if (seen.has(key)) {
      problems.push({ index, code: "id-duplicate", message: `${model.id} is already in the list.` });
      return;
    }
    seen.add(key);
    if (own) problems.push({ index, ...own });
  });
  return problems;
}

function isValidContextWindow(value: number): boolean {
  return Number.isSafeInteger(value)
    && value >= PROVIDER_CUSTOM_MODEL_MIN_CONTEXT_WINDOW
    && value <= PROVIDER_CUSTOM_MODEL_MAX_CONTEXT_WINDOW;
}

/** Trim names, ids and labels the way the editor shows them, before validation. */
export function tidyProviderEnvOverlay(overlay: ProviderEnvOverlay): ProviderEnvOverlay {
  return {
    env: overlay.env.map((entry) => ({
      name: entry.name.trim(),
      value: entry.value.kind === "secretRef"
        ? { kind: "secretRef", apiKeyId: entry.value.apiKeyId.trim() }
        : { kind: "literal", value: entry.value.value },
    })),
    customModels: overlay.customModels.map((model) => {
      const label = model.label?.trim();
      return {
        id: model.id.trim(),
        ...(label ? { label } : {}),
        ...(model.contextWindow !== undefined ? { contextWindow: model.contextWindow } : {}),
      };
    }),
  };
}

/** Throw the first problem, worded for the operator, when an overlay cannot be saved. */
export function assertValidProviderEnvOverlay(backend: string, overlay: ProviderEnvOverlay): void {
  if (!isProviderEnvOverlayBackend(backend)) throw new Error("This agent has no environment settings.");
  const envProblem = validateProviderEnvEntries(backend, overlay.env)[0];
  if (envProblem) throw new Error(`Variable ${envProblem.index + 1}: ${envProblem.message}`);
  const modelProblem = validateProviderCustomModels(overlay.customModels)[0];
  if (modelProblem) throw new Error(`Custom model ${modelProblem.index + 1}: ${modelProblem.message}`);
}

function parseEnvRow(raw: unknown): ProviderEnvEntry | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const row = raw as Record<string, unknown>;
  if (typeof row.name !== "string") return undefined;
  const hasValue = Object.hasOwn(row, "value");
  const hasKey = Object.hasOwn(row, "api_key_id");
  if (hasValue === hasKey) return undefined;
  if (hasKey) {
    return typeof row.api_key_id === "string"
      ? { name: row.name.trim(), value: { kind: "secretRef", apiKeyId: row.api_key_id.trim() } }
      : undefined;
  }
  return typeof row.value === "string"
    ? { name: row.name.trim(), value: { kind: "literal", value: row.value } }
    : undefined;
}

function parseModelRow(raw: unknown): ProviderCustomModel | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const row = raw as Record<string, unknown>;
  if (typeof row.id !== "string") return undefined;
  if (row.label !== undefined && typeof row.label !== "string") return undefined;
  if (row.context_window !== undefined && typeof row.context_window !== "number") return undefined;
  const label = typeof row.label === "string" ? row.label.trim() : undefined;
  return {
    id: row.id.trim(),
    ...(label ? { label } : {}),
    ...(typeof row.context_window === "number" ? { contextWindow: row.context_window } : {}),
  };
}

/**
 * Read `env` and `custom_models` table arrays from an agent's TOML table.
 * A key with another shape is ignored; a row that fails validation (including
 * a hand-written secret) is skipped on its own, so the rest still loads.
 */
export function parseProviderEnvOverlayTable(
  backend: string,
  table: Record<string, unknown> | undefined,
): ProviderEnvOverlay | undefined {
  if (!table) return undefined;
  // Each row is checked once against the rows kept so far, so reading is
  // linear in the rows (re-validating the kept prefix made it quadratic).
  const env: ProviderEnvEntry[] = [];
  const envNames = new Set<string>();
  if (Array.isArray(table.env)) {
    for (const raw of table.env) {
      const entry = parseEnvRow(raw);
      if (!entry || env.length >= PROVIDER_ENV_MAX_ENTRIES || entryProblem(backend, entry)) continue;
      const name = entry.name.toUpperCase();
      if (envNames.has(name)) continue;
      envNames.add(name);
      env.push(entry);
    }
  }
  const customModels: ProviderCustomModel[] = [];
  const modelIds = new Set<string>();
  if (Array.isArray(table.custom_models)) {
    for (const raw of table.custom_models) {
      const model = parseModelRow(raw);
      if (!model || customModels.length >= PROVIDER_CUSTOM_MODEL_MAX_COUNT || customModelProblem(model)) continue;
      const id = model.id.toLowerCase();
      if (modelIds.has(id)) continue;
      modelIds.add(id);
      customModels.push(model);
    }
  }
  return env.length || customModels.length ? { env, customModels } : undefined;
}

/** Rows for `setTableArray`. Secret references are written as their vault id only. */
export function providerEnvOverlayTomlRows(overlay: ProviderEnvOverlay): {
  env: Record<string, string>[];
  customModels: Record<string, string | number>[];
} {
  return {
    env: overlay.env.map((entry): Record<string, string> => entry.value.kind === "secretRef"
      ? { name: entry.name, api_key_id: entry.value.apiKeyId }
      : { name: entry.name, value: entry.value.value }),
    customModels: overlay.customModels.map((model) => ({
      id: model.id,
      ...(model.label ? { label: model.label } : {}),
      ...(model.contextWindow !== undefined ? { context_window: model.contextWindow } : {}),
    })),
  };
}

/** The literal base URL a pinned vault key's origin must match. */
export function providerEnvBaseUrl(entries: readonly ProviderEnvEntry[]): string | undefined {
  for (const name of PROVIDER_ENV_BASE_URL_NAMES) {
    const entry = entries.find((candidate) => candidate.name.toUpperCase() === name);
    if (entry?.value.kind === "literal" && entry.value.value.trim()) return entry.value.value.trim();
  }
  return undefined;
}

/**
 * Whether a vault key may fill a row of this overlay. A key pinned to an
 * endpoint needs the overlay to name a base URL on the same origin; without
 * one, the harness would send the key wherever its default points.
 */
export function evaluateProviderEnvKeyEligibility(
  record: Pick<ApiKeyRecord, "provider" | "allowedFeatures" | "baseUrl">,
  entries: readonly ProviderEnvEntry[],
): ApiKeyEligibility {
  return providerEnvKeyEligibilityAt(record, providerEnvBaseUrl(entries));
}

/**
 * `evaluateProviderEnvKeyEligibility` for rows whose base URL is already
 * known, so checking every vault row reads the rows once, not once per row.
 */
export function providerEnvKeyEligibilityAt(
  record: Pick<ApiKeyRecord, "provider" | "allowedFeatures" | "baseUrl">,
  baseUrl: string | undefined,
): ApiKeyEligibility {
  const result = evaluateApiKeyEligibility(record, "agent_environment", baseUrl);
  if (record.baseUrl && !baseUrl) {
    return { ...result, originMismatch: true, eligible: false };
  }
  return result;
}

/** Whether a Claude overlay sends requests somewhere other than api.anthropic.com. */
export function claudeOverlayUsesAlternateEndpoint(entries: readonly ProviderEnvEntry[]): boolean {
  return entries.some((entry) => (CLAUDE_ALTERNATE_ENDPOINT_ENV_NAMES as readonly string[]).includes(entry.name.toUpperCase())
    && (entry.value.kind === "secretRef" || entry.value.value.trim() !== ""));
}

/**
 * Overlay resolved variables onto a base environment. On Windows, names are
 * case-insensitive, so any base key that differs only in case is replaced.
 */
export function mergeProviderEnv<T extends Record<string, string | undefined>>(
  base: T,
  overlay: Readonly<Record<string, string>>,
  platform: string,
): T {
  const merged: Record<string, string | undefined> = { ...base };
  const caseInsensitive = platform === "win32";
  for (const [name, value] of Object.entries(overlay)) {
    if (caseInsensitive) {
      const upper = name.toUpperCase();
      for (const key of Object.keys(merged)) {
        if (key !== name && key.toUpperCase() === upper) delete merged[key];
      }
    }
    merged[name] = value;
  }
  return merged as T;
}

/**
 * Add custom model IDs to a backend's catalog. Discovered rows keep their
 * order and data; a custom ID the backend already lists adds nothing.
 */
export function mergeProviderCustomModels(
  models: readonly BackendModelOption[] | undefined,
  customModels: readonly ProviderCustomModel[] | undefined,
): BackendModelOption[] | undefined {
  if (!customModels?.length) return models ? [...models] : undefined;
  const discovered = models ?? [];
  const known = new Set(discovered.map((model) => model.id.toLowerCase()));
  const added: BackendModelOption[] = [];
  for (const model of customModels) {
    const key = model.id.toLowerCase();
    if (known.has(key)) continue;
    known.add(key);
    added.push({
      id: model.id,
      label: model.label ?? model.id,
      ...(model.contextWindow !== undefined ? { contextWindow: model.contextWindow } : {}),
    });
  }
  return [...discovered, ...added];
}

export const PROVIDER_ENV_REDACTION_MARKER = "[redacted]";
const FULLY_REDACTED = "[redacted output]";

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Mask every resolved secret value in text an agent produced (stderr, error
 * messages) before it is logged or shown. Longer secrets win at each position.
 * If a mask itself would spell a secret, the whole text is withheld, so the
 * result never contains any non-empty secret.
 */
export function redactProviderEnvSecrets(text: string, secrets: Iterable<string>): string {
  const active = [...new Set([...secrets].filter((secret) => secret.length > 0))]
    .sort((left, right) => right.length - left.length);
  if (!active.length || !text) return text;
  const pattern = new RegExp(active.map(escapeRegExp).join("|"), "g");
  const masked = text.replace(pattern, PROVIDER_ENV_REDACTION_MARKER);
  if (!active.some((secret) => masked.includes(secret))) return masked;
  return active.some((secret) => FULLY_REDACTED.includes(secret)) ? "" : FULLY_REDACTED;
}
