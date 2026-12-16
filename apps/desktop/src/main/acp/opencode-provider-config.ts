// Generates a secret-free OpenCode configuration file (`opencode.json`) and
// companion environment variables from PwrAgent's configured third-party
// OpenAI-compatible providers and API key vault entries.
//
// Security & protocol invariants:
// - Every configured third-party provider uses `@ai-sdk/openai-compatible`
//   (`POST {baseURL}/chat/completions`) with per-model
//   `interleaved: { field: "reasoning_content" }` so reasoning models preserve
//   `reasoning_content` across tool-call turns.
// - Raw API keys are NEVER written into `opencode.json`, workspace files,
//   `launchDescriptor.env` (which persists to SQLite `acp_agents`), process
//   argv, or transcripts. The staged config references keys exclusively via
//   OpenCode's `{env:PWRAGENT_OPENCODE_PROVIDER_<ID>_API_KEY}` placeholder,
//   and the actual secret values are injected only into the child process's
//   ephemeral launch environment.
// - Gateway header values (PWR-290) follow the same rule: each one rides in
//   its own `PWRAGENT_OPENCODE_PROVIDER_<ID>_HEADER_<n>` variable, named in
//   `options.headers` as `{env:...}`. Query parameters are not secret and
//   go in `options.queryParams` as written.
// - The staged `opencode.json` lives in an OS temp directory (`0o700`) owned
//   by the ACP transport and removed when the transport closes.

import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  apiKeySecretName,
  evaluateApiKeyEligibility,
  type ApiKeyRecord,
} from "@pwragent/shared/api-keys";
import {
  filterProvidersForHarness,
  isLocalCodexModelProvider,
  isLocalOpenCodeVaultProvider,
  isValidCodexModelProviderId,
  LOCAL_CODEX_PROVIDER_CONTEXT_WINDOW,
  providerRunsOnHarness,
  validateCodexBaseUrl,
  type CodexModelProviderSettings,
  type CodexProviderCatalogModel,
  type OpenCodeVaultProviderEndpoint,
} from "@pwragent/shared/codex-model-providers";
import type {
  CodexModelProviderCatalogState,
  OpenCodeModelProviderCatalogState,
  OpenCodeSkippedVaultKey,
} from "@pwragent/shared/contracts/backend";
import {
  isCodexProviderAuthorizationHeader,
  type CodexProviderGatewayRequest,
} from "@pwragent/shared/codex-provider-gateway";
import type { ThreadExecutionMode } from "@pwragent/shared/contracts/normalized-app-server";
import { formatOpenCodeProviderLabel } from "@pwragent/shared/opencode-providers";
import type { OwnerRuntimePolicy } from "../owner-runtime-policy";
import { buildOpenCodeSessionPluginSource, OPENCODE_SESSION_PLUGIN_FILENAME } from "./opencode-session-plugin.js";

export const OPENCODE_CONFIG_SCHEMA_URL = "https://opencode.ai/config.json";
export const OPENCODE_OPENAI_COMPATIBLE_NPM = "@ai-sdk/openai-compatible";
export const OPENCODE_MATHOS_DEFAULT_BASE_URL = "https://os.openmathmodel.org/v1";
export const OPENCODE_OPENROUTER_DEFAULT_BASE_URL = "https://openrouter.ai/api/v1";
export const OPENCODE_TOKEN_MISER_PLUGIN_FILENAME = "pwragent-token-miser-plugin.mjs";
export const OPENCODE_SKILLS_PLUGIN_FILENAME = "pwragent-skills-plugin.mjs";

/**
 * An OpenCode plugin that adds skill folders through the `config` hook.
 *
 * A `skills.paths` key in the staged `OPENCODE_CONFIG` would replace the
 * operator's own `skills.paths` from their global config, because OpenCode
 * merges arrays by replacement (measured with OpenCode 1.19.6 and
 * `opencode debug skill`). The hook runs on the merged configuration and
 * appends, so the operator's and the project's skill folders stay.
 */
export function buildOpenCodeSkillsPluginSource(skillRoots: readonly string[]): string {
  return `const SKILL_ROOTS = ${JSON.stringify(skillRoots)};

export const PwrAgentSkills = async () => ({
  config: async (config) => {
    const paths = config.skills?.paths ?? [];
    config.skills = {
      ...config.skills,
      paths: [...paths, ...SKILL_ROOTS.filter((root) => !paths.includes(root))],
    };
  },
});
`;
}

export function buildOpenCodeTokenMiserPluginSource(bridgeDescriptorEnvVar: string): string {
  return `import fs from "node:fs";
import http from "node:http";

const BRIDGE_ENV = ${JSON.stringify(bridgeDescriptorEnvVar)};

function postBridge(endpoint, payload, timeoutMs) {
  return new Promise((resolve) => {
    try {
      const descriptorPath = process.env[BRIDGE_ENV];
      if (!descriptorPath) return resolve(undefined);
      const descriptor = JSON.parse(fs.readFileSync(descriptorPath, "utf8"));
      const url = new URL(descriptor.url);
      if (
        descriptor.version !== 1
        || url.protocol !== "http:"
        || url.hostname !== "127.0.0.1"
        || !url.port
        || typeof descriptor.token !== "string"
        || !descriptor.token
      ) {
        return resolve(undefined);
      }
      const body = Buffer.from(JSON.stringify(payload), "utf8");
      const req = http.request(
        {
          hostname: "127.0.0.1",
          port: url.port,
          path: endpoint,
          method: "POST",
          headers: {
            Authorization: "Bearer " + descriptor.token,
            "Content-Type": "application/json",
            "Content-Length": body.length,
          },
        },
        (res) => {
          const chunks = [];
          let bytes = 0;
          res.on("error", () => resolve(undefined));
          res.on("data", (chunk) => {
            bytes += chunk.length;
            if (bytes > 2 * 1024 * 1024) {
              res.destroy();
              resolve(undefined);
              return;
            }
            chunks.push(chunk);
          });
          res.on("end", () => {
            if (res.statusCode !== 200) return resolve(undefined);
            try {
              resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
            } catch {
              resolve(undefined);
            }
          });
        },
      );
      req.on("error", () => resolve(undefined));
      req.setTimeout(timeoutMs, () => {
        req.destroy();
        resolve(undefined);
      });
      req.end(body);
    } catch {
      resolve(undefined);
    }
  });
}

export default {
  id: "pwragent-token-miser",
  server: async () => ({
    "tool.execute.before": async (input, output) => {
      if (input?.tool !== "bash" || typeof output?.args?.command !== "string") return;
      const response = await postBridge(
        "/v1/opencode/pre-tool-use",
        {
          sessionID: input.sessionID,
          callID: input.callID,
          tool: input.tool,
          command: output.args.command,
        },
        3000,
      );
      const wrapped = response?.hookOutput?.command;
      if (typeof wrapped === "string" && wrapped.length > 0) {
        output.args.command = wrapped;
      }
    },
    "tool.execute.after": async (input, output) => {
      if (input?.tool !== "bash") return;
      await postBridge(
        "/v1/opencode/post-tool-use",
        {
          sessionID: input.sessionID,
          callID: input.callID,
          tool: input.tool,
          output: typeof output?.output === "string" ? output.output : "",
        },
        5000,
      );
    },
  }),
};
`;
}

export type OpenCodeModelConfig = {
  name: string;
  tool_call: true;
  reasoning: true;
  interleaved: {
    field: "reasoning_content";
  };
  modalities?: {
    input: Array<"text" | "image" | "audio">;
    output: ["text"];
  };
  limit?: {
    context: number;
    output: number;
  };
};

export type OpenCodeProviderEntryConfig = {
  name: string;
  npm: typeof OPENCODE_OPENAI_COMPATIBLE_NPM;
  whitelist?: string[];
  options: {
    baseURL: string;
    apiKey?: string;
    /** Gateway headers, each value an `{env:...}` placeholder. */
    headers?: Record<string, string>;
    /** Gateway query parameters, which are not secret. */
    queryParams?: Record<string, string>;
  };
  models: Record<string, OpenCodeModelConfig>;
};

export type OpenCodePermissionAction = "allow" | "ask" | "deny";
export type OpenCodePermissionValue =
  | OpenCodePermissionAction
  | Record<string, OpenCodePermissionAction>;
export type OpenCodePermissionConfig = Record<string, OpenCodePermissionValue>;

export type OpenCodeCompactionConfig = {
  auto?: boolean;
  prune?: boolean;
  reserved?: number;
};

export type OpenCodeOutpostPolicyInput = {
  runtimePolicy: Pick<
    OwnerRuntimePolicy,
    "approvals" | "agentNetworkByMode" | "codexProtectedRoots" | "codexReadOnlyRoots"
  >;
  executionMode: ThreadExecutionMode;
};

/**
 * OpenCode's built-in agents, configured by name. Its hidden `title` agent
 * names each new session on the session's own model unless told otherwise.
 */
export type OpenCodeAgentsConfig = {
  title?: { disable: true };
};

export type OpenCodeConfigDocument = {
  $schema: typeof OPENCODE_CONFIG_SCHEMA_URL;
  autoupdate?: boolean;
  enabled_providers?: string[];
  compaction?: OpenCodeCompactionConfig;
  permission?: OpenCodePermissionConfig;
  skills?: { paths: string[] };
  plugin?: string[];
  agent?: OpenCodeAgentsConfig;
  provider: Record<string, OpenCodeProviderEntryConfig>;
};

export type OpenCodeRuntimeConfig = {
  /** Secret-free JSON document referencing keys only via `{env:...}`. */
  config: OpenCodeConfigDocument;
  /** Secret environment variables injected only into the OpenCode process. */
  env: Record<string, string>;
  /** Number of providers emitted into `config.provider`. */
  providerCount: number;
  /** True when Outpost policy restrictions are embedded in this config. */
  outpostEnforced?: boolean;
};

export type StagedOpenCodeRuntimeConfig = {
  directory: string;
  configPath: string;
  sessionPluginPath?: string;
  pluginPath?: string;
  /** The plugin that adds PwrAgent's bundled skill folders, when staged. */
  skillsPluginPath?: string;
  /** True when PwrAgent's bundled skill folders were staged via plugin or native `skills.paths`. */
  skillsLoaded: boolean;
  env: Record<string, string>;
};

export type OpenCodeVaultProviderInput = {
  record: ApiKeyRecord;
  secret: string;
  /** Models discovered via `GET {baseUrl}/models` for this standalone vault entry. */
  discoveredModels?: readonly CodexProviderCatalogModel[];
  /**
   * The id `classifyOpenCodeVaultRecords` gave this entry. Settings reads its
   * catalog row and the picker reads its `<id>/<model>` models by this id, so
   * the runtime config keeps it rather than allocating its own.
   */
  providerId?: string;
};

export type BuildOpenCodeProviderConfigInput = {
  providers: readonly CodexModelProviderSettings[];
  providerKeys: Readonly<Record<string, string | undefined>>;
  vaultEntries?: readonly OpenCodeVaultProviderInput[];
  /** Optional `file://` plugin URLs appended to OpenCode's `plugin` array (e.g. Token Miser). */
  plugins?: readonly string[];
  /**
   * Context size a local provider's server reported, by provider id (a vault
   * entry's classified id included). It stands in for a configured window
   * when the operator set none.
   */
  localContextWindows?: Readonly<Record<string, number>>;
  /**
   * Each provider's gateway headers and query parameters, by provider id,
   * with header values resolved as PwrAgent's own requests send them.
   */
  gateways?: Readonly<Record<string, CodexProviderGatewayRequest | undefined>>;
  /** Outpost host policy and execution mode enforced inside staged `opencode.json`. */
  outpostPolicy?: OpenCodeOutpostPolicyInput;
};

/**
 * Build OpenCode `permission` rules enforcing Outpost protected roots,
 * execution mode, approvals, and agent network boundaries.
 *
 * Unlike Codex, OpenCode has no bundled bubblewrap OS sandbox around `bash`,
 * so `bash` is never silently allowed in `default` or `auto` mode (`ask` when
 * approvals are on, `deny` when unattended). Protected roots (`$PWRAGENT_HOME/profiles`
 * and `$CODEX_HOME`) are always denied for `read` and `edit` in locked-down
 * modes, and `external_directory` is denied outside `full-access`.
 */
export function buildOutpostOpenCodePermissions(
  runtimePolicy: OpenCodeOutpostPolicyInput["runtimePolicy"],
  executionMode: ThreadExecutionMode,
): OpenCodePermissionConfig {
  const denyProtectedRoots: Record<string, OpenCodePermissionAction> = {};
  const uniqueRoots = new Set([
    ...runtimePolicy.codexProtectedRoots,
    ...runtimePolicy.codexReadOnlyRoots,
  ]);
  for (const rawRoot of uniqueRoots) {
    const root = rawRoot.trim();
    if (!root) continue;
    setOwnProperty(denyProtectedRoots, root, "deny");
    if (!/[*?[\]]/u.test(root)) {
      const normalized = root.replace(/\/+$/u, "");
      if (normalized) {
        setOwnProperty(denyProtectedRoots, `${normalized}/**`, "deny");
      }
    }
  }
  const readRules: Record<string, OpenCodePermissionAction> = {
    "*": "allow",
    ...denyProtectedRoots,
  };
  const approvals = runtimePolicy.approvals;
  const fullAccess = executionMode === "full-access";
  const networkAllowed = fullAccess
    ? true
    : executionMode === "auto"
      ? runtimePolicy.agentNetworkByMode?.auto === true
      : runtimePolicy.agentNetworkByMode?.default === true;
  const networkAction: OpenCodePermissionAction = !networkAllowed
    ? "deny"
    : fullAccess
      ? "allow"
      : approvals === "never"
        ? "allow"
        : "ask";
  const editRule: OpenCodePermissionValue = executionMode === "default"
    ? "deny"
    : fullAccess
      ? "allow"
      : { "*": "allow", ...denyProtectedRoots };
  const bashAction: OpenCodePermissionAction = fullAccess
    ? "allow"
    : approvals === "never"
      ? "deny"
      : "ask";
  const externalDirectoryAction: OpenCodePermissionAction = fullAccess ? "allow" : "deny";

  return {
    "*": "deny",
    read: readRules,
    glob: "allow",
    grep: "allow",
    list: "allow",
    edit: editRule,
    bash: bashAction,
    external_directory: externalDirectoryAction,
    webfetch: networkAction,
    websearch: networkAction,
    codesearch: networkAction,
    "pwragent_*": "allow",
  };
}

/**
 * Environment variable name carrying one third-party provider's API key into
 * OpenCode. Referenced inside the staged `opencode.json` as `{env:<name>}`.
 */
export function opencodeProviderApiKeyEnv(providerId: string): string {
  return `PWRAGENT_OPENCODE_PROVIDER_${providerId.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_API_KEY`;
}

function setOwnProperty<T>(target: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function readOwnNumber(
  source: Readonly<Record<string, number>> | undefined,
  key: string,
): number | undefined {
  if (!source || !Object.hasOwn(source, key)) return undefined;
  const value = source[key];
  return typeof value === "number" ? value : undefined;
}

function readOwnString(
  record: Readonly<Record<string, string | undefined>>,
  key: string,
): string | undefined {
  if (!Object.hasOwn(record, key)) return undefined;
  const value = record[key];
  return typeof value === "string" ? value : undefined;
}

function allocateUniqueEnvVar(
  providerId: string,
  usedEnvVars: Set<string>,
  nextSuffixByBase: Map<string, number>,
): string {
  const baseEnvVar = opencodeProviderApiKeyEnv(providerId);
  if (!usedEnvVars.has(baseEnvVar)) {
    usedEnvVars.add(baseEnvVar);
    return baseEnvVar;
  }
  const stem = baseEnvVar.slice(0, -"_API_KEY".length);
  let suffix = nextSuffixByBase.get(stem) ?? 2;
  while (true) {
    const candidate = `${stem}_${suffix}_API_KEY`;
    suffix += 1;
    if (!usedEnvVars.has(candidate)) {
      nextSuffixByBase.set(stem, suffix);
      usedEnvVars.add(candidate);
      return candidate;
    }
  }
}

/**
 * The text an `{env:NAME}` placeholder's variable must hold. OpenCode
 * substitutes it into the raw config text before parsing the JSON, then
 * expands any `{file:...}` the result contains, so the value goes in as the
 * body of a JSON string with every `{` escaped: it parses back to itself and
 * can never open another placeholder.
 */
function openCodeEnvText(value: string): string {
  return JSON.stringify(value).slice(1, -1).replace(/\{/gu, "\\u007b");
}

/** A variable for one gateway header or query value, unique across this config. */
function allocateGatewayEnvVar(
  providerId: string,
  kind: "HEADER" | "QUERY",
  index: number,
  usedEnvVars: Set<string>,
): string {
  const base = `PWRAGENT_OPENCODE_PROVIDER_${providerId.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_${kind}_${index}`;
  let candidate = base;
  for (let suffix = 2; usedEnvVars.has(candidate); suffix += 1) candidate = `${base}_${suffix}`;
  usedEnvVars.add(candidate);
  return candidate;
}

/**
 * A provider's gateway settings in OpenCode's form: header values move to
 * `env` and the options name them, so no value reaches the staged file.
 */
function openCodeGatewayOptions(
  providerId: string,
  gateway: CodexProviderGatewayRequest | undefined,
  env: Record<string, string>,
  usedEnvVars: Set<string>,
  hasOwnKey: boolean,
): Pick<OpenCodeProviderEntryConfig["options"], "headers" | "queryParams"> {
  if (!gateway) return {};
  const headers: Record<string, string> = {};
  Object.entries(gateway.headers).forEach(([name, value], index) => {
    // The provider's own key is already its Authorization header.
    if (!value || (hasOwnKey && isCodexProviderAuthorizationHeader({ name }))) return;
    const envVar = allocateGatewayEnvVar(providerId, "HEADER", index, usedEnvVars);
    setOwnProperty(env, envVar, openCodeEnvText(value));
    setOwnProperty(headers, name, `{env:${envVar}}`);
  });
  const queryParams: Record<string, string> = {};
  gateway.query.forEach(([name, value], index) => {
    // A literal `{env:...}` or `{file:...}` here would be expanded by
    // OpenCode, so such a value travels by variable too.
    if (!value.includes("{")) {
      setOwnProperty(queryParams, name, value);
      return;
    }
    const envVar = allocateGatewayEnvVar(providerId, "QUERY", index, usedEnvVars);
    setOwnProperty(env, envVar, openCodeEnvText(value));
    setOwnProperty(queryParams, name, `{env:${envVar}}`);
  });
  return {
    ...(Object.keys(headers).length > 0 ? { headers } : {}),
    ...(Object.keys(queryParams).length > 0 ? { queryParams } : {}),
  };
}

function normalizeProviderStem(base: string): string {
  return base
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/gu, "-")
    .replace(/^[^a-z]+/u, "")
    .replace(/-+$/u, "")
    .slice(0, 32)
    .replace(/-+$/u, "") || "provider";
}

/**
 * Allocate a valid, unique provider id in O(1) amortized time even when many
 * vault entries share the same `base` name.
 */
function allocateProviderId(
  base: string,
  takenIds: Set<string>,
  nextSuffixByStem: Map<string, number>,
): string {
  const stem = normalizeProviderStem(base);
  const free = (id: string) => isValidCodexModelProviderId(id) && !takenIds.has(id);
  if (!nextSuffixByStem.has(stem) && free(stem)) {
    nextSuffixByStem.set(stem, 2);
    takenIds.add(stem);
    return stem;
  }
  let suffix = nextSuffixByStem.get(stem) ?? 2;
  while (true) {
    const tail = `-${suffix}`;
    const id = `${stem.slice(0, 32 - tail.length).replace(/-+$/u, "")}${tail}`;
    suffix += 1;
    if (free(id)) {
      nextSuffixByStem.set(stem, suffix);
      takenIds.add(id);
      return id;
    }
  }
}

function normalizeBaseUrl(raw: string | undefined): string | undefined {
  if (!raw?.trim()) return undefined;
  try {
    return validateCodexBaseUrl(raw);
  } catch {
    return undefined;
  }
}

function endpointKey(baseUrl: string): string {
  try {
    const parsed = new URL(baseUrl);
    const pathname = parsed.pathname.replace(/\/+$/, "");
    return `${parsed.origin.toLowerCase()}${pathname}`;
  } catch {
    return baseUrl.toLowerCase().replace(/\/+$/, "");
  }
}

function computeModelLimit(
  meta: CodexProviderCatalogModel | undefined,
  contextWindowCap: number | undefined,
): { context: number; output: number } | undefined {
  const candidates = [meta?.contextWindow, contextWindowCap].filter(
    (value): value is number => typeof value === "number" && Number.isInteger(value) && value >= 1024,
  );
  if (candidates.length === 0) return undefined;
  const context = Math.min(...candidates);
  const output = Math.min(32_768, Math.max(4_096, Math.floor(context / 4)));
  return { context, output: Math.min(output, context) };
}

function buildModelEntry(
  modelId: string,
  meta: CodexProviderCatalogModel | undefined,
  contextWindowCap: number | undefined,
): OpenCodeModelConfig {
  const limit = computeModelLimit(meta, contextWindowCap);
  const hasModalities = meta?.supportsImage !== undefined || meta?.supportsAudio !== undefined;
  const inputModalities: Array<"text" | "image" | "audio"> = ["text"];
  if (meta?.supportsImage) inputModalities.push("image");
  if (meta?.supportsAudio) inputModalities.push("audio");

  return {
    name: meta?.label ?? modelId,
    tool_call: true,
    reasoning: true,
    interleaved: {
      field: "reasoning_content",
    },
    ...(hasModalities
      ? {
          modalities: {
            input: inputModalities,
            output: ["text"] as ["text"],
          },
        }
      : {}),
    ...(limit ? { limit } : {}),
  };
}

/**
 * The window OpenCode budgets a provider's models against: the operator's
 * cap, else for a local server the size it reported, else the local default.
 * Without one OpenCode never compacts early and runs into the server's limit.
 * Configured providers and standalone vault entries share this rule.
 */
function providerContextWindowCap(params: {
  configuredCap: number | undefined;
  local: boolean;
  reportedContextWindow: number | undefined;
}): number | undefined {
  if (params.configuredCap !== undefined) return params.configuredCap;
  if (!params.local) return undefined;
  return params.reportedContextWindow ?? LOCAL_CODEX_PROVIDER_CONTEXT_WINDOW;
}

function buildProviderModels(
  provider: CodexModelProviderSettings,
  reportedContextWindow?: number,
): Record<string, OpenCodeModelConfig> {
  const contextWindowCap = providerContextWindowCap({
    configuredCap: provider.contextWindowCap,
    local: isLocalCodexModelProvider(provider),
    reportedContextWindow,
  });
  const metaById = new Map<string, CodexProviderCatalogModel>();
  for (const meta of provider.modelMetadata ?? []) {
    if (meta.id && !metaById.has(meta.id)) {
      metaById.set(meta.id, meta);
    }
  }
  const orderedIds: string[] = [];
  const seen = new Set<string>();
  for (const id of provider.models ?? []) {
    const trimmed = id.trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      orderedIds.push(trimmed);
    }
  }
  for (const meta of provider.modelMetadata ?? []) {
    if (meta.id && !seen.has(meta.id)) {
      seen.add(meta.id);
      orderedIds.push(meta.id);
    }
  }
  const models: Record<string, OpenCodeModelConfig> = {};
  for (const modelId of orderedIds) {
    setOwnProperty(models, modelId, buildModelEntry(modelId, metaById.get(modelId), contextWindowCap));
  }
  return models;
}

function standaloneVaultBaseUrl(record: ApiKeyRecord): { baseUrl: string; defaultName: string; idSeed: string } | undefined {
  if (record.provider === "mathos") {
    return {
      baseUrl: OPENCODE_MATHOS_DEFAULT_BASE_URL,
      defaultName: "MathOS",
      idSeed: "mathos",
    };
  }
  if (record.provider === "openrouter") {
    return {
      baseUrl: OPENCODE_OPENROUTER_DEFAULT_BASE_URL,
      defaultName: "OpenRouter",
      idSeed: "openrouter",
    };
  }
  if (record.provider === "custom") {
    const baseUrl = normalizeBaseUrl(record.baseUrl);
    if (!baseUrl) return undefined;
    let hostSeed = "custom";
    try {
      const host = new URL(baseUrl).hostname.toLowerCase().replace(/^api\./, "");
      hostSeed = host.split(".")[0] || "custom";
    } catch {
      hostSeed = "custom";
    }
    return {
      baseUrl,
      defaultName: record.name.trim() || hostSeed,
      idSeed: record.name.trim() || hostSeed,
    };
  }
  return undefined;
}

function buildDiscoveredModels(
  discoveredModels: readonly CodexProviderCatalogModel[] | undefined,
  contextWindowCap: number | undefined,
): Record<string, OpenCodeModelConfig> {
  const models: Record<string, OpenCodeModelConfig> = {};
  const seen = new Set<string>();
  for (const meta of discoveredModels ?? []) {
    const id = meta.id?.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    setOwnProperty(models, id, buildModelEntry(id, meta, contextWindowCap));
  }
  return models;
}

export function resolveOpenCodeStandaloneVaultTarget(
  record: ApiKeyRecord,
): { baseUrl: string; defaultName: string; idSeed: string } | undefined {
  return standaloneVaultBaseUrl(record);
}

export function isOpenCodeStandaloneVaultRecord(record: ApiKeyRecord): boolean {
  const target = standaloneVaultBaseUrl(record);
  if (!target) return false;
  return evaluateApiKeyEligibility(record, "codex_model_provider", target.baseUrl).eligible;
}

/**
 * Pure builder converting PwrAgent's configured third-party OpenAI-compatible
 * providers and eligible standalone API key vault entries into a secret-free
 * OpenCode configuration document plus companion secret env vars.
 *
 * Returns `undefined` when no third-party providers, eligible standalone
 * vault endpoints, or plugins are configured.
 */
export function buildOpenCodeProviderConfig(
  input: BuildOpenCodeProviderConfigInput,
): OpenCodeRuntimeConfig | undefined {
  const providerMap: Record<string, OpenCodeProviderEntryConfig> = {};
  const env: Record<string, string> = {};
  const takenIds = new Set<string>();
  const usedEnvVars = new Set<string>();
  const nextEnvSuffixByBase = new Map<string, number>();
  const nextIdSuffixByStem = new Map<string, number>();
  const coveredEndpoints = new Set<string>();
  const boundKeyIds = new Set<string>();

  // Reserve every configured provider's id and bound vault key up front, even
  // when that provider is restricted to Codex only, so standalone vault keys
  // never collide with its id or leak a Codex-only bound key into OpenCode.
  for (const provider of input.providers) {
    const trimmedId = provider.id.trim();
    if (trimmedId) takenIds.add(trimmedId);
    if (provider.apiKeyId) boundKeyIds.add(provider.apiKeyId);
  }

  const emittedProviderIds = new Set<string>();
  let servesLocalProvider = false;
  for (const provider of input.providers) {
    if (!providerRunsOnHarness(provider, "opencode")) continue;
    const baseUrl = normalizeBaseUrl(provider.baseUrl);
    if (!baseUrl) continue;
    const id = provider.id.trim();
    if (!id || emittedProviderIds.has(id)) continue;

    emittedProviderIds.add(id);
    coveredEndpoints.add(endpointKey(baseUrl));
    const models = buildProviderModels(provider, readOwnNumber(input.localContextWindows, id));
    const modelIds = Object.keys(models);
    if (input.outpostPolicy && modelIds.length === 0) {
      // On an Outpost, never emit an empty-models provider without a whitelist:
      // OpenCode merges its built-in models.dev snapshot for matching provider
      // IDs (such as `refuseless`), surfacing phantom unserved models until
      // `/models` discovery completes.
      continue;
    }
    if (isLocalCodexModelProvider(provider)) servesLocalProvider = true;

    const secret = readOwnString(input.providerKeys, id)?.trim();
    let apiKeyPlaceholder: string | undefined;
    if (secret) {
      const envVar = allocateUniqueEnvVar(id, usedEnvVars, nextEnvSuffixByBase);
      setOwnProperty(env, envVar, openCodeEnvText(secret));
      apiKeyPlaceholder = `{env:${envVar}}`;
    }

    setOwnProperty(providerMap, id, {
      name: provider.name.trim() || id,
      npm: OPENCODE_OPENAI_COMPATIBLE_NPM,
      ...(input.outpostPolicy ? { whitelist: modelIds } : {}),
      options: {
        baseURL: baseUrl,
        ...(apiKeyPlaceholder ? { apiKey: apiKeyPlaceholder } : {}),
        ...openCodeGatewayOptions(
          id,
          input.gateways && Object.hasOwn(input.gateways, id) ? input.gateways[id] : undefined,
          env,
          usedEnvVars,
          Boolean(apiKeyPlaceholder),
        ),
      },
      models,
    });
  }

  for (const entry of input.vaultEntries ?? []) {
    if (boundKeyIds.has(entry.record.id)) continue;
    const secret = entry.secret.trim();
    if (!secret) continue;
    const target = standaloneVaultBaseUrl(entry.record);
    if (!target) continue;
    if (!evaluateApiKeyEligibility(entry.record, "codex_model_provider", target.baseUrl).eligible) {
      continue;
    }
    const key = endpointKey(target.baseUrl);
    if (coveredEndpoints.has(key)) continue;

    const classifiedId = entry.providerId?.trim();
    let id: string;
    if (classifiedId && isValidCodexModelProviderId(classifiedId) && !takenIds.has(classifiedId)) {
      takenIds.add(classifiedId);
      id = classifiedId;
    } else {
      id = allocateProviderId(target.idSeed, takenIds, nextIdSuffixByStem);
    }
    coveredEndpoints.add(key);
    // A loopback vault entry is as local as a configured loopback provider.
    const local = isLocalOpenCodeVaultProvider(target);
    if (local) servesLocalProvider = true;

    const envVar = allocateUniqueEnvVar(id, usedEnvVars, nextEnvSuffixByBase);
    setOwnProperty(env, envVar, openCodeEnvText(secret));

    setOwnProperty(providerMap, id, {
      name: entry.record.name.trim() || target.defaultName,
      npm: OPENCODE_OPENAI_COMPATIBLE_NPM,
      options: {
        baseURL: target.baseUrl,
        apiKey: `{env:${envVar}}`,
      },
      models: buildDiscoveredModels(entry.discoveredModels, providerContextWindowCap({
        configuredCap: undefined,
        local,
        reportedContextWindow: readOwnNumber(input.localContextWindows, id),
      })),
    });
  }

  const plugins = (input.plugins ?? []).map((entry) => entry.trim()).filter(Boolean);
  const providerCount = Object.keys(providerMap).length;
  const outpostPolicy = input.outpostPolicy;
  if (providerCount === 0 && plugins.length === 0 && !outpostPolicy) {
    return undefined;
  }

  if (outpostPolicy) {
    setOwnProperty(env, "OPENCODE_DISABLE_AUTOUPDATE", "true");
    setOwnProperty(env, "OPENCODE_DISABLE_MODELS_FETCH", "true");
  }

  return {
    config: {
      $schema: OPENCODE_CONFIG_SCHEMA_URL,
      ...(outpostPolicy
        ? {
            autoupdate: false,
            enabled_providers: Object.keys(providerMap),
            compaction: { auto: true, prune: true },
            permission: buildOutpostOpenCodePermissions(
              outpostPolicy.runtimePolicy,
              outpostPolicy.executionMode,
            ),
          }
        : {}),
      ...(plugins.length > 0 ? { plugin: plugins } : {}),
      // OpenCode titles a session on that session's model. On a local server
      // or Outpost proxy that request queues behind the turn or makes
      // unrequested traffic. PwrAgent names threads itself, so the title agent
      // is off.
      ...(servesLocalProvider || outpostPolicy ? { agent: { title: { disable: true } } } : {}),
      provider: providerMap,
    },
    env,
    providerCount,
    ...(outpostPolicy ? { outpostEnforced: true } : {}),
  };
}

/**
 * Write the secret-free OpenCode config JSON (and optional Token Miser
 * plugin) to a private temp directory (`0o700`) with file mode `0o600`.
 * The caller owns cleanup of `directory`.
 */
export async function stageOpenCodeRuntimeConfig(
  runtimeConfig: OpenCodeRuntimeConfig | undefined,
  options?: {
    tempRoot?: string;
    sessionPlugin?: boolean;
    tokenMiserBridge?: {
      envVar: string;
      descriptorPath: string;
    };
    /** Folders of PwrAgent's bundled skills, added by a staged plugin. */
    skillRoots?: readonly string[];
  },
): Promise<StagedOpenCodeRuntimeConfig | undefined> {
  const skillRoots = options?.skillRoots ?? [];
  if (!runtimeConfig && !options?.tokenMiserBridge && !options?.sessionPlugin && skillRoots.length === 0) {
    return undefined;
  }
  const baseTemp = options?.tempRoot ?? os.tmpdir();
  const directory = await mkdtemp(path.join(baseTemp, "pwragent-opencode-cfg-"));
  const configPath = path.join(directory, "opencode.json");
  let sessionPluginPath: string | undefined;
  let pluginPath: string | undefined;
  let skillsPluginPath: string | undefined;
  try {
    if (process.platform !== "win32") {
      await chmod(directory, 0o700).catch(() => undefined);
    }
    const outpostEnforced = runtimeConfig?.outpostEnforced === true;
    // OpenCode triggers an online plugin-runtime bootstrap (`@opencode-ai/plugin`)
    // whenever `plugin` is populated, which stalls offline/airgapped Outpost
    // containers. On an Outpost, omit `plugin` entries and pass bundled skill
    // roots via native `skills.paths` instead.
    const existingPlugins = outpostEnforced ? [] : (runtimeConfig?.config.plugin ?? []);
    const plugins = [...existingPlugins];
    if (!outpostEnforced && options?.sessionPlugin) {
      sessionPluginPath = path.join(directory, OPENCODE_SESSION_PLUGIN_FILENAME);
      await writeFile(sessionPluginPath, buildOpenCodeSessionPluginSource(), { encoding: "utf8", mode: 0o600 });
      plugins.push(pathToFileURL(sessionPluginPath).href);
    }
    if (!outpostEnforced && options?.tokenMiserBridge) {
      pluginPath = path.join(directory, OPENCODE_TOKEN_MISER_PLUGIN_FILENAME);
      await writeFile(
        pluginPath,
        buildOpenCodeTokenMiserPluginSource(options.tokenMiserBridge.envVar),
        { encoding: "utf8", mode: 0o600 },
      );
      plugins.push(pathToFileURL(pluginPath).href);
    }
    if (!outpostEnforced && skillRoots.length > 0) {
      skillsPluginPath = path.join(directory, OPENCODE_SKILLS_PLUGIN_FILENAME);
      await writeFile(skillsPluginPath, buildOpenCodeSkillsPluginSource(skillRoots), { encoding: "utf8", mode: 0o600 });
      plugins.push(pathToFileURL(skillsPluginPath).href);
    }
    const nativeSkillPaths = outpostEnforced && skillRoots.length > 0
      ? [...skillRoots]
      : runtimeConfig?.config.skills?.paths;
    const configDocument: OpenCodeConfigDocument = {
      $schema: runtimeConfig?.config.$schema ?? OPENCODE_CONFIG_SCHEMA_URL,
      ...(runtimeConfig?.config.autoupdate !== undefined
        ? { autoupdate: runtimeConfig.config.autoupdate }
        : {}),
      ...(runtimeConfig?.config.enabled_providers !== undefined
        ? { enabled_providers: [...runtimeConfig.config.enabled_providers] }
        : {}),
      ...(runtimeConfig?.config.compaction
        ? { compaction: runtimeConfig.config.compaction }
        : {}),
      ...(runtimeConfig?.config.permission
        ? { permission: runtimeConfig.config.permission }
        : {}),
      ...(nativeSkillPaths && nativeSkillPaths.length > 0
        ? { skills: { paths: nativeSkillPaths } }
        : {}),
      ...(plugins.length > 0 ? { plugin: plugins } : {}),
      ...(runtimeConfig?.config.agent ? { agent: runtimeConfig.config.agent } : {}),
      provider: runtimeConfig?.config.provider ?? {},
    };
    await writeFile(
      configPath,
      `${JSON.stringify(configDocument, null, 2)}\n`,
      { encoding: "utf8", mode: 0o600 },
    );
  } catch (error) {
    await rm(directory, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
  const outpostEnforced = runtimeConfig?.outpostEnforced === true;
  const skillsLoaded = Boolean(skillsPluginPath || (outpostEnforced && skillRoots.length > 0));
  return {
    directory,
    configPath,
    ...(sessionPluginPath ? { sessionPluginPath } : {}),
    ...(pluginPath ? { pluginPath } : {}),
    ...(skillsPluginPath ? { skillsPluginPath } : {}),
    skillsLoaded,
    env: {
      ...(runtimeConfig?.env ?? {}),
      OPENCODE_CONFIG: configPath,
      ...(pluginPath && options?.tokenMiserBridge
        ? { [options.tokenMiserBridge.envVar]: options.tokenMiserBridge.descriptorPath }
        : {}),
    },
  };
}

export type OpenCodeSettingsProviderSource = {
  resolveCodexModelProviders(): CodexModelProviderSettings[];
  resolveCodexModelProviderKeys(): Promise<Record<string, string>>;
  resolveEligibleOpenCodeVaultEntries?(
    coveredBaseUrls?: readonly string[],
    options?: { onlyProviderIds?: readonly string[] },
  ): Promise<OpenCodeVaultProviderInput[]>;
  /** Gateway headers and query parameters by provider id, values resolved. */
  resolveCodexProviderGateways?(
    providers: readonly CodexModelProviderSettings[],
  ): Promise<Record<string, CodexProviderGatewayRequest>>;
};

/**
 * Read PwrAgent's configured third-party OpenAI-compatible providers and
 * eligible API key vault entries from settings and build an OpenCode runtime
 * configuration (or `undefined` when none are configured).
 */
export async function resolveOpenCodeRuntimeConfigFromSettings(
  source: OpenCodeSettingsProviderSource,
  options?: {
    /** Reads the context size a local server serves; undefined when it cannot say. */
    probeLocalContextWindow?: (baseUrl: string) => Promise<number | undefined>;
  },
): Promise<OpenCodeRuntimeConfig | undefined> {
  const providers = source.resolveCodexModelProviders();
  const openCodeProviders = filterProvidersForHarness(providers, "opencode");
  const coveredBaseUrls = openCodeProviders.map((provider) => provider.baseUrl);
  const vaultEntriesRead = source.resolveEligibleOpenCodeVaultEntries?.(coveredBaseUrls).catch(() => [])
    ?? Promise.resolve([]);
  const [providerKeys, vaultEntries, providerWindows, vaultWindows, gateways] = await Promise.all([
    source.resolveCodexModelProviderKeys().catch(() => ({})),
    vaultEntriesRead,
    probeLocalContextWindows(openCodeProviders, options?.probeLocalContextWindow),
    vaultEntriesRead.then((entries) => probeLocalVaultContextWindows(entries, options?.probeLocalContextWindow)),
    source.resolveCodexProviderGateways?.(openCodeProviders).catch(() => ({})) ?? Promise.resolve({}),
  ]);
  return buildOpenCodeProviderConfig({
    providers,
    providerKeys,
    vaultEntries,
    // Vault ids never repeat a configured provider's id.
    localContextWindows: { ...providerWindows, ...vaultWindows },
    gateways,
  });
}

/**
 * The context size each unsized local provider's server reports, by provider
 * id, for `buildOpenCodeProviderConfig`'s `localContextWindows`. Every
 * resolver that builds OpenCode's config goes through this, so Settings and
 * the threads OpenCode runs size a local model the same way.
 */
export async function probeLocalContextWindows(
  providers: readonly CodexModelProviderSettings[],
  probe: ((baseUrl: string) => Promise<number | undefined>) | undefined,
): Promise<Record<string, number>> {
  const windows: Record<string, number> = {};
  if (!probe) return windows;
  const unsized = providers.filter((provider) =>
    provider.contextWindowCap === undefined && isLocalCodexModelProvider(provider));
  await Promise.all(unsized.map(async (provider) => {
    const contextWindow = await probe(provider.baseUrl).catch(() => undefined);
    if (contextWindow !== undefined) setOwnProperty(windows, provider.id.trim(), contextWindow);
  }));
  return windows;
}

/**
 * The context size each loopback vault entry's server reports, by the id
 * classification gave the entry. A vault entry has no configured window, so
 * every loopback one is asked.
 */
export async function probeLocalVaultContextWindows(
  entries: readonly OpenCodeVaultProviderInput[],
  probe: ((baseUrl: string) => Promise<number | undefined>) | undefined,
): Promise<Record<string, number>> {
  const windows: Record<string, number> = {};
  if (!probe) return windows;
  await Promise.all(entries.map(async (entry) => {
    const id = entry.providerId?.trim();
    const target = standaloneVaultBaseUrl(entry.record);
    if (!id || !target || !isLocalOpenCodeVaultProvider(target)) return;
    const contextWindow = await probe(target.baseUrl).catch(() => undefined);
    if (contextWindow !== undefined) setOwnProperty(windows, id, contextWindow);
  }));
  return windows;
}

export type OpenCodeClassifiedVaultEntry = {
  record: ApiKeyRecord;
  target: { baseUrl: string; defaultName: string; idSeed: string };
  providerId: string;
  name: string;
  label: string;
};

export type OpenCodeVaultClassification = {
  kept: OpenCodeClassifiedVaultEntry[];
  skipped: OpenCodeSkippedVaultKey[];
};

/**
 * Pure classification of API key vault records opted into `codex_model_provider`
 * (excluding keys already bound to a configured model provider).
 *
 * Partitions every eligible-feature, unbound record into `kept` (each getting a
 * deterministic OpenCode provider id and `OC <name>` label) or `skipped` (each
 * carrying exactly one reason: `covered`, `no-base-url`, or `incompatible`).
 */
export function classifyOpenCodeVaultRecords(params: {
  records: readonly ApiKeyRecord[];
  coveredProviders?: readonly Pick<CodexModelProviderSettings, "id" | "name" | "baseUrl" | "apiKeyId" | "harnesses">[];
  coveredBaseUrls?: readonly string[];
}): OpenCodeVaultClassification {
  const takenIds = new Set<string>();
  const nextIdSuffixByStem = new Map<string, number>();
  const coveredEndpoints = new Map<string, string>();
  const boundKeyIds = new Set<string>();

  for (const provider of params.coveredProviders ?? []) {
    const trimmedId = provider.id.trim();
    if (trimmedId) takenIds.add(trimmedId);
    if (provider.apiKeyId) boundKeyIds.add(provider.apiKeyId);
    if (!providerRunsOnHarness(provider, "opencode")) continue;
    const normalized = normalizeBaseUrl(provider.baseUrl);
    if (normalized) {
      const key = endpointKey(normalized);
      if (!coveredEndpoints.has(key)) {
        coveredEndpoints.set(key, formatOpenCodeProviderLabel(provider.name.trim() || trimmedId || normalized));
      }
    }
  }
  for (const rawUrl of params.coveredBaseUrls ?? []) {
    const normalized = normalizeBaseUrl(rawUrl);
    if (normalized) {
      const key = endpointKey(normalized);
      if (!coveredEndpoints.has(key)) {
        coveredEndpoints.set(key, normalized);
      }
    }
  }

  const kept: OpenCodeClassifiedVaultEntry[] = [];
  const skipped: OpenCodeSkippedVaultKey[] = [];

  for (const record of params.records) {
    if (!record.allowedFeatures.includes("codex_model_provider")) continue;
    if (boundKeyIds.has(record.id)) continue;

    const apiKeyName = record.name.trim() || record.id;
    if (record.provider === "custom" && !normalizeBaseUrl(record.baseUrl)) {
      skipped.push({ apiKeyName, reason: "no-base-url" });
      continue;
    }

    const target = standaloneVaultBaseUrl(record);
    if (!target) {
      skipped.push({ apiKeyName, reason: "incompatible" });
      continue;
    }
    if (!evaluateApiKeyEligibility(record, "codex_model_provider", target.baseUrl).eligible) {
      // The feature is on and the provider is compatible, so the key is
      // pinned to another origin than the endpoint OpenCode would call.
      skipped.push({ apiKeyName, reason: "origin-mismatch" });
      continue;
    }

    const key = endpointKey(target.baseUrl);
    const coveredBy = coveredEndpoints.get(key);
    if (coveredBy !== undefined) {
      skipped.push({ apiKeyName, reason: "covered", coveredBy });
      continue;
    }

    const providerId = allocateProviderId(target.idSeed, takenIds, nextIdSuffixByStem);
    const name = record.name.trim() || target.defaultName;
    const label = formatOpenCodeProviderLabel(name);
    coveredEndpoints.set(key, label);
    kept.push({ record, target, providerId, name, label });
  }

  return { kept, skipped };
}

/**
 * The standalone vault providers OpenCode runs, by classified id and target
 * URL, without reading secrets. Helper routing reads these to tell whether an
 * OpenCode model runs on a local server.
 */
export function classifyOpenCodeVaultProviderEndpoints(params: {
  records: readonly ApiKeyRecord[];
  coveredProviders: readonly Pick<CodexModelProviderSettings, "id" | "name" | "baseUrl" | "apiKeyId" | "harnesses">[];
}): OpenCodeVaultProviderEndpoint[] {
  return classifyOpenCodeVaultRecords(params).kept.map((entry) => ({
    id: entry.providerId,
    baseUrl: entry.target.baseUrl,
  }));
}

function sanitizeOpenCodeCatalogBaseUrl(
  baseUrl: string,
  managedByGateway?: string,
): string | undefined {
  if (managedByGateway?.trim()) return undefined;
  try {
    const parsed = new URL(baseUrl);
    if (/\/ph_[A-Za-z0-9_-]+(?:\/|$)/u.test(parsed.pathname)) {
      parsed.pathname = parsed.pathname.replace(/\/ph_[A-Za-z0-9_-]+(?=\/|$)/gu, "/redacted");
      return parsed.toString().replace(/\/+$/u, "");
    }
  } catch {
    // Fall through to validated string.
  }
  return baseUrl;
}

/**
 * Build OpenCode's in-memory catalog summary (`openCodeModelProviders` and
 * `openCodeSkippedKeys`) for `BackendSummary` without reading any secrets or
 * performing any network or SQLite writes.
 */
export function buildOpenCodeCatalogSummary(params: {
  providers: readonly CodexModelProviderSettings[];
  codexCatalogStates: readonly CodexModelProviderCatalogState[];
  vaultRecords: readonly ApiKeyRecord[];
  readStandaloneState: (
    baseUrl: string,
  ) => Pick<CodexModelProviderCatalogState, "status" | "discoveredCount" | "truncated" | "error" | "readAt">;
}): {
  openCodeModelProviders: OpenCodeModelProviderCatalogState[];
  openCodeSkippedKeys: OpenCodeSkippedVaultKey[];
  excludedProviderIds: string[];
} {
  const stateById = new Map(params.codexCatalogStates.map((state) => [state.id, state]));
  const openCodeModelProviders: OpenCodeModelProviderCatalogState[] = [];
  const excludedProviderIds: string[] = [];

  for (const provider of params.providers) {
    const id = provider.id.trim();
    if (!providerRunsOnHarness(provider, "opencode")) {
      if (id) excludedProviderIds.push(id);
      continue;
    }
    const baseUrl = normalizeBaseUrl(provider.baseUrl);
    if (!baseUrl) continue;
    if (!id) continue;
    const codexState = stateById.get(id);
    const name = provider.name.trim() || id;
    const sanitizedBaseUrl = sanitizeOpenCodeCatalogBaseUrl(baseUrl, provider.managedByGateway);
    openCodeModelProviders.push({
      id,
      name,
      status: codexState?.status ?? (provider.discoverModels === false ? "off" : "pending"),
      listedCount: codexState?.listedCount ?? (provider.models?.length ?? 0),
      ...(codexState?.discoveredCount === undefined ? {} : { discoveredCount: codexState.discoveredCount }),
      ...(codexState?.truncated ? { truncated: true } : {}),
      ...(codexState?.error === undefined ? {} : { error: codexState.error }),
      ...(codexState?.readAt === undefined ? {} : { readAt: codexState.readAt }),
      ...(codexState?.harnessSupport ? { harnessSupport: codexState.harnessSupport } : {}),
      ...(codexState?.harnessSupportNote ? { harnessSupportNote: codexState.harnessSupportNote } : {}),
      source: "provider",
      ...(provider.apiKeyId ? { apiKeyId: provider.apiKeyId } : {}),
      ...(sanitizedBaseUrl ? { baseUrl: sanitizedBaseUrl } : {}),
      label: formatOpenCodeProviderLabel(name),
    });
  }

  const classification = classifyOpenCodeVaultRecords({
    records: params.vaultRecords,
    coveredProviders: params.providers,
  });

  for (const entry of classification.kept) {
    const standalone = params.readStandaloneState(entry.target.baseUrl);
    openCodeModelProviders.push({
      id: entry.providerId,
      name: entry.name,
      status: standalone.status,
      listedCount: 0,
      ...(standalone.discoveredCount === undefined ? {} : { discoveredCount: standalone.discoveredCount }),
      ...(standalone.truncated ? { truncated: true } : {}),
      ...(standalone.error === undefined ? {} : { error: standalone.error }),
      ...(standalone.readAt === undefined ? {} : { readAt: standalone.readAt }),
      source: "vault",
      apiKeyId: entry.record.id,
      apiKeyName: entry.record.name,
      baseUrl: entry.target.baseUrl,
      label: entry.label,
    });
  }

  return {
    openCodeModelProviders,
    openCodeSkippedKeys: classification.skipped,
    excludedProviderIds,
  };
}

/**
 * Resolve standalone eligible API key vault entries AND skipped keys from a
 * raw record list + secret reader, keeping vault secret lookups bounded to
 * unique uncovered OpenAI-compatible vault endpoints.
 */
export async function readOpenCodeVaultEntriesWithSkips(params: {
  records: readonly ApiKeyRecord[];
  getSecret: (secretName: ReturnType<typeof apiKeySecretName>) => Promise<string | undefined>;
  coveredProviders?: readonly Pick<CodexModelProviderSettings, "id" | "name" | "baseUrl" | "apiKeyId" | "harnesses">[];
  coveredBaseUrls?: readonly string[];
  onlyProviderIds?: readonly string[];
}): Promise<{
  entries: OpenCodeVaultProviderInput[];
  skipped: OpenCodeSkippedVaultKey[];
}> {
  const { kept, skipped } = classifyOpenCodeVaultRecords({
    records: params.records,
    coveredProviders: params.coveredProviders,
    coveredBaseUrls: params.coveredBaseUrls,
  });
  const allowedIds = params.onlyProviderIds ? new Set(params.onlyProviderIds) : undefined;
  const entries: OpenCodeVaultProviderInput[] = [];
  for (const item of kept) {
    if (allowedIds && !allowedIds.has(item.providerId)) continue;
    const secret = await params.getSecret(apiKeySecretName(item.record.id)).catch(() => undefined);
    if (secret?.trim()) {
      entries.push({ record: item.record, secret: secret.trim(), providerId: item.providerId });
    }
  }
  return { entries, skipped };
}

/**
 * Resolve standalone eligible API key vault entries from a raw record list +
 * secret reader, keeping vault secret lookups bounded to unique uncovered
 * OpenAI-compatible vault endpoints (`mathos`, `openrouter`, `custom` with baseUrl).
 */
export async function readEligibleOpenCodeVaultEntries(params: {
  records: readonly ApiKeyRecord[];
  getSecret: (secretName: ReturnType<typeof apiKeySecretName>) => Promise<string | undefined>;
  coveredProviders?: readonly Pick<CodexModelProviderSettings, "id" | "name" | "baseUrl" | "apiKeyId" | "harnesses">[];
  coveredBaseUrls?: readonly string[];
  onlyProviderIds?: readonly string[];
}): Promise<OpenCodeVaultProviderInput[]> {
  const { entries } = await readOpenCodeVaultEntriesWithSkips(params);
  return entries;
}
