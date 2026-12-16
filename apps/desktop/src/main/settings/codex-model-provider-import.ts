/**
 * Find model providers that Codex config files already define, so Settings
 * → Codex → Model providers can offer to import them.
 *
 * Only `config.toml` is read, in the active Codex home and in each Codex auth
 * profile home Settings lists. The main process picks those paths itself; the
 * renderer cannot name a file. Key material stays in the file: an `env_key`
 * is reported by name only, a bearer token is never copied, and a header or
 * query value that looks like a credential comes across by name only.
 * Notes and skip reasons name a header or parameter, never its value.
 */

import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { readBonsaiCatalog } from "../codex-app-server/bonsai-runtime";
import {
  CODEX_MODEL_PROVIDER_MODEL_LIMIT,
  isLoopbackCodexBaseUrl,
  isValidCodexProviderModelId,
  validateCodexBaseUrl,
  type CodexModelProviderImportCandidate,
  type CodexModelProviderImportScan,
  type CodexModelProviderImportSkip,
  type CodexModelProviderImportSource,
} from "@pwragent/shared/codex-model-providers";
import {
  CODEX_PROVIDER_HEADER_LIMIT,
  CODEX_PROVIDER_QUERY_PARAM_LIMIT,
  codexProviderHeaderAuthScheme,
  isValidCodexProviderHeaderEnvName,
  isValidCodexProviderHeaderName,
  isValidCodexProviderQueryParamName,
  looksLikeCredential,
  type CodexProviderHeader,
  type CodexProviderQueryParam,
} from "@pwragent/shared/codex-provider-gateway";
import { type DesktopCodexAuthProfileDiscoverySnapshot } from "@pwragent/shared/contracts/settings";
import {
  CodexConfigTomlError,
  isCodexTomlTable,
  parseCodexConfigToml,
  type CodexTomlTable,
} from "./codex-config-toml";

/** A Codex home whose `config.toml` may define providers. */
export type CodexConfigHome = {
  codexHome: string;
  /** The auth profile's display name, or `Codex home`. */
  label: string;
};

const MAX_CONFIG_BYTES = 1024 * 1024;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/u;

/** The active Codex home first, then every profile home, each once. */
export function codexConfigHomesFromProfiles(
  snapshot: DesktopCodexAuthProfileDiscoverySnapshot,
): CodexConfigHome[] {
  const homes: CodexConfigHome[] = [];
  // One directory can be spelled two ways, such as with a trailing slash.
  const seen = new Set<string>();
  const add = (codexHome: string, label: string) => {
    const key = codexHome ? path.resolve(codexHome) : "";
    if (key && !seen.has(key)) {
      seen.add(key);
      homes.push({ codexHome, label });
    }
  };
  const activeKey = snapshot.effectiveCodexHome ? path.resolve(snapshot.effectiveCodexHome) : "";
  const active = snapshot.profiles.find((profile) =>
    profile.codexHome && path.resolve(profile.codexHome) === activeKey);
  add(snapshot.effectiveCodexHome, active?.displayName || "Codex home");
  for (const profile of snapshot.profiles) {
    if (profile.exists) add(profile.codexHome, profile.displayName || profile.name);
  }
  return homes;
}

export async function scanCodexModelProviderImports(
  homes: readonly CodexConfigHome[],
): Promise<CodexModelProviderImportScan> {
  // One endpoint found in several files is one candidate.
  const candidates = new Map<string, CodexModelProviderImportCandidate>();
  const incompatibleEndpoints = new Set<string>();
  const conflictingEndpoints = new Set<string>();
  const skipped = new Map<string, CodexModelProviderImportSkip>();
  const addSkip = (skip: CodexModelProviderImportSkip) => {
    const key = `${skip.baseUrl ?? ""}\n${skip.sourceId ?? ""}\n${skip.reason}`;
    const existing = skipped.get(key);
    if (existing) {
      existing.sources.push(...skip.sources);
    } else {
      skipped.set(key, skip);
    }
  };
  const reads = await Promise.all(homes.map(async (home) => {
    const source = { label: home.label, configPath: path.join(home.codexHome, "config.toml") };
    return { source, read: await readConfig(source.configPath) };
  }));
  // Merge in home order, so the active home names a shared endpoint.
  for (const { source, read } of reads) {
    if (read.kind === "missing") continue;
    if (read.kind === "error") {
      addSkip({ reason: read.reason, sources: [source] });
      continue;
    }
    for (const entry of codexModelProviderImportsFromConfig(read.config, source)) {
      if ("reason" in entry) {
        if (entry.baseUrl) incompatibleEndpoints.add(entry.baseUrl);
        addSkip(entry);
        continue;
      }
      if (entry.compatibility === "bonsai") {
        try {
          await readBonsaiCatalog({ ...entry, id: entry.sourceId });
        } catch (error) {
          incompatibleEndpoints.add(entry.baseUrl);
          addSkip({
            sourceId: entry.sourceId,
            name: entry.name,
            baseUrl: entry.baseUrl,
            reason: `Its Bonsai catalog cannot be imported. ${error instanceof Error ? error.message : "The catalog is invalid."}`,
            sources: entry.sources,
          });
          continue;
        }
      }
      const existing = candidates.get(entry.baseUrl);
      if (!existing) {
        candidates.set(entry.baseUrl, entry);
        continue;
      }
      existing.sources.push(...entry.sources);
      if (conflictingEndpoints.has(entry.baseUrl)) continue;
      if ((existing.compatibility === "bonsai" || entry.compatibility === "bonsai")
        && (existing.compatibility !== entry.compatibility
          || existing.models.length !== 1 || entry.models.length !== 1
          || existing.models[0] !== entry.models[0]
          || existing.catalogPath !== entry.catalogPath)) {
        incompatibleEndpoints.add(entry.baseUrl);
        conflictingEndpoints.add(entry.baseUrl);
        addSkip({
          sourceId: existing.sourceId,
          name: existing.name,
          baseUrl: entry.baseUrl,
          reason: "The same endpoint has conflicting Bonsai models, compatibility settings, or model catalogs across Codex homes.",
          sources: existing.sources,
        });
        continue;
      }
      existing.models = [...new Set([...existing.models, ...entry.models])]
        .slice(0, CODEX_MODEL_PROVIDER_MODEL_LIMIT);
      existing.needsApiKey ||= entry.needsApiKey;
      existing.apiKeyEnv ??= entry.apiKeyEnv;
      existing.notes = [...new Set([...existing.notes, ...entry.notes])];
      existing.compatibility ??= entry.compatibility;
      existing.catalogPath ??= entry.catalogPath;
      // The first home, the active one, decides a shared endpoint's gateway settings.
      if (!existing.headers && entry.headers) existing.headers = entry.headers;
      if (!existing.queryParams && entry.queryParams) existing.queryParams = entry.queryParams;
    }
  }
  return {
    candidates: [...candidates.values()].filter((candidate) => !incompatibleEndpoints.has(candidate.baseUrl)),
    skipped: [...skipped.values()],
  };
}

async function readConfig(configPath: string): Promise<
  | { kind: "missing" }
  | { kind: "error"; reason: string }
  | { kind: "config"; config: CodexTomlTable }
> {
  let text: string;
  try {
    const info = await stat(configPath);
    if (!info.isFile()) return { kind: "missing" };
    if (info.size > MAX_CONFIG_BYTES) {
      return { kind: "error", reason: "Its config.toml is larger than 1 MiB, so it was not read." };
    }
    text = await readFile(configPath, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return { kind: "missing" };
    return { kind: "error", reason: `Its config.toml could not be read (${code ?? "unknown error"}).` };
  }
  try {
    return { kind: "config", config: parseCodexConfigToml(text) };
  } catch (error) {
    const detail = error instanceof CodexConfigTomlError ? error.message : "it is not valid TOML";
    return { kind: "error", reason: `Its config.toml could not be parsed: ${detail}.` };
  }
}

/** The import candidates and skips one parsed Codex config defines. */
export function codexModelProviderImportsFromConfig(
  config: CodexTomlTable,
  source: CodexModelProviderImportSource,
): Array<CodexModelProviderImportCandidate | CodexModelProviderImportSkip> {
  const providers = config.model_providers;
  if (providers === undefined) return [];
  if (!isCodexTomlTable(providers)) {
    return [{ reason: "Its model_providers setting is not a table.", sources: [source] }];
  }
  const modelsByProvider = profileModelsByProvider(config);
  return Object.entries(providers).map(([sourceId, entry]) => {
    const skip = (reason: string, name?: string): CodexModelProviderImportSkip => ({
      sourceId,
      ...(name ? { name } : {}),
      reason,
      sources: [source],
    });
    if (!isCodexTomlTable(entry)) return skip("Its entry is not a table.");
    const name = (typeof entry.name === "string" ? entry.name.trim().slice(0, 60) : "") || sourceId;
    const wireApi = entry.wire_api;
    // Codex 0.164 dropped `chat`. An absent wire_api means responses.
    if (wireApi !== undefined && wireApi !== "responses") {
      return skip(
        `It uses wire_api = ${JSON.stringify(String(wireApi))}. Codex 0.164 and later speak only the Responses API.`,
        name,
      );
    }
    if (typeof entry.base_url !== "string" || !entry.base_url.trim()) {
      return skip("It has no base_url.", name);
    }
    if (hasUrlCredentials(entry.base_url)) {
      return skip("Its base_url holds credentials, which are not copied.", name);
    }
    let baseUrl: string;
    try {
      baseUrl = validateCodexBaseUrl(entry.base_url);
    } catch (error) {
      return skip(`Its base_url cannot be used. ${error instanceof Error ? error.message : ""}`.trim(), name);
    }
    if (entry.aws !== undefined) {
      return skip("It signs requests with AWS credentials, which a PwrAgent provider cannot do.", name);
    }
    if (entry.gateway_oauth !== undefined) {
      return skip("It signs in with gateway OAuth, which a PwrAgent provider cannot do.", name);
    }
    const models = modelsByProvider.get(sourceId) ?? [];
    const compatibility = providerCompatibilitySettings(config, sourceId);
    const localBonsai = isLoopbackCodexBaseUrl(baseUrl)
      && (/bonsai/iu.test(`${sourceId} ${name}`) || models.some((model) => /bonsai/iu.test(model)));
    const contexts = providerContexts(config, sourceId);
    const catalogPaths = [...new Set(contexts.flatMap((context) => typeof context.model_catalog_json === "string"
      ? [path.resolve(path.dirname(source.configPath), context.model_catalog_json)] : []))];
    const supportedBonsai = localBonsai && models.length === 1 && catalogPaths.length <= 1 && contexts.every((context) =>
      (context.model_context_window === undefined || context.model_context_window === 65536)
      && (context.model_auto_compact_token_limit === undefined || context.model_auto_compact_token_limit === 49152)
      && ["model_reasoning_effort", "model_reasoning_summary"].every((key) => context[key] === undefined || context[key] === "none")
      && (context.web_search === undefined || context.web_search === "disabled")
      && (!isCodexTomlTable(context.features) || ["multi_agent", "goals", "apps", "plugins", "image_generation"]
        .every((key) => (context.features as CodexTomlTable)[key] !== true)));
    if (!supportedBonsai && (localBonsai || compatibility.length > 0)) {
      const requirements = (compatibility.length ? ` It sets ${compatibility.join(", ")}.` : "")
        + (catalogPaths.length > 1 ? " Its profiles select different model catalogs for the same provider." : "");
      return {
        ...skip(
          localBonsai
            ? "This Bonsai configuration cannot use the isolated local compatibility runtime."
              + " It needs exactly one model, a 65536-token context, a 49152-token compaction limit, no reasoning or web search, and disabled unsupported features."
              + requirements
              + " Keep using its working PwrAgent profile."
            : "This provider's Codex configuration has compatibility settings that import cannot preserve."
              + requirements
              + " Import copies only the endpoint and model IDs, not model catalogs, context limits, feature settings, or custom launchers."
              + " Keep using its working PwrAgent profile.",
          name,
        ),
        baseUrl,
      };
    }
    const hasEnvKey = typeof entry.env_key === "string" && entry.env_key.trim() !== "";
    // Only a plain variable name is shown; anything else is still a key.
    const envKey = hasEnvKey && ENV_NAME.test(String(entry.env_key).trim())
      ? String(entry.env_key).trim()
      : undefined;
    const hasBearerToken = entry.experimental_bearer_token !== undefined;
    const usesOpenAiAuth = entry.requires_openai_auth === true;
    const usesAuthCommand = entry.auth !== undefined;
    const notes: string[] = [];
    if (supportedBonsai) notes.push("Runs in an isolated Codex runtime with a Responses compatibility bridge, its own model catalog, a 65536-token context, a 49152-token compaction limit, and unsupported features disabled. Custom launchers are not copied.");
    if (hasBearerToken) notes.push("The file's bearer token is not copied.");
    if (usesAuthCommand) notes.push("Its auth command is not run.");
    if (usesOpenAiAuth) notes.push("It signed in with the OpenAI account. Here it needs an API key.");
    const gateway = gatewaySettingsFromConfig(entry);
    notes.push(...gateway.notes);
    return {
      sourceId,
      name,
      baseUrl,
      models,
      local: isLoopbackCodexBaseUrl(baseUrl),
      needsApiKey: hasEnvKey || hasBearerToken || usesOpenAiAuth || usesAuthCommand,
      ...(envKey ? { apiKeyEnv: envKey } : {}),
      notes,
      sources: [source],
      ...(supportedBonsai ? { compatibility: "bonsai" as const } : {}),
      ...(supportedBonsai && catalogPaths.length ? { catalogPath: catalogPaths[0] } : {}),
      ...(gateway.headers.length ? { headers: gateway.headers } : {}),
      ...(gateway.queryParams.length ? { queryParams: gateway.queryParams } : {}),
    };
  });
}

const SINGLE_LINE = /^[^\0\r\n]*$/u;

/**
 * A provider table's gateway headers and query parameters, as PwrAgent keeps
 * them. Values that look like credentials are not copied; notes name what
 * happened to each, without its value.
 */
export function gatewaySettingsFromConfig(entry: CodexTomlTable): {
  headers: CodexProviderHeader[];
  queryParams: CodexProviderQueryParam[];
  notes: string[];
} {
  const headers: CodexProviderHeader[] = [];
  const queryParams: CodexProviderQueryParam[] = [];
  const notes: string[] = [];
  const seenHeaders = new Set<string>();
  const addHeader = (header: CodexProviderHeader): boolean => {
    const key = header.name.toLowerCase();
    if (seenHeaders.has(key) || headers.length >= CODEX_PROVIDER_HEADER_LIMIT) return false;
    seenHeaders.add(key);
    headers.push(header);
    return true;
  };
  const unusableHeaders: string[] = [];
  // Codex reads env_http_headers at request time, so they carry no secret.
  if (entry.env_http_headers !== undefined) {
    if (!isCodexTomlTable(entry.env_http_headers)) {
      notes.push("Its env_http_headers setting is not a table, so those headers were not imported.");
    } else {
      for (const [rawName, env] of Object.entries(entry.env_http_headers)) {
        const name = rawName.trim();
        if (!isValidCodexProviderHeaderName(name) || typeof env !== "string" || !isValidCodexProviderHeaderEnvName(env.trim())) {
          unusableHeaders.push(name);
          continue;
        }
        if (!addHeader({ name, source: "env", env: env.trim() })) unusableHeaders.push(name);
      }
    }
  }
  if (entry.http_headers !== undefined) {
    if (!isCodexTomlTable(entry.http_headers)) {
      notes.push("Its http_headers setting is not a table, so those headers were not imported.");
    } else {
      for (const [rawName, value] of Object.entries(entry.http_headers)) {
        const name = rawName.trim();
        if (!isValidCodexProviderHeaderName(name) || typeof value !== "string" || !value.trim()
          || !SINGLE_LINE.test(value) || value.length > 4096) {
          unusableHeaders.push(name);
          continue;
        }
        if (looksLikeCredential(name, value)) {
          // The scheme is kept, so the chosen key completes the same header.
          const prefix = codexProviderHeaderAuthScheme(value);
          if (addHeader({ name, source: "apiKey", ...(prefix ? { prefix } : {}) })) {
            notes.push(prefix
              ? `The ${name} header looks like a credential, so its value was not copied. Choose an API key for it; the ${prefix.trim()} scheme is kept.`
              : `The ${name} header looks like a credential, so its value was not copied. Choose an API key for it.`);
          } else {
            unusableHeaders.push(name);
          }
          continue;
        }
        if (!addHeader({ name, source: "value", value: value.trim() })) unusableHeaders.push(name);
      }
    }
  }
  // A name is shown only when it is a usable header name; anything else
  // could be pasted key material.
  const shownUnusable = unusableHeaders.filter((name) => isValidCodexProviderHeaderName(name));
  if (unusableHeaders.length) {
    notes.push(shownUnusable.length === unusableHeaders.length
      ? `These headers were not imported: ${shownUnusable.join(", ")}.`
      : `${unusableHeaders.length === 1 ? "A header was" : `${unusableHeaders.length} headers were`} not imported.`);
  }
  if (entry.query_params !== undefined) {
    if (!isCodexTomlTable(entry.query_params)) {
      notes.push("Its query_params setting is not a table, so those parameters were not imported.");
    } else {
      const leftOut: string[] = [];
      let unusable = 0;
      for (const [rawName, value] of Object.entries(entry.query_params)) {
        const name = rawName.trim();
        if (!isValidCodexProviderQueryParamName(name) || typeof value !== "string"
          || !SINGLE_LINE.test(value) || value.length > 2048
          || queryParams.length >= CODEX_PROVIDER_QUERY_PARAM_LIMIT
          || queryParams.some((param) => param.name === name)) {
          unusable += 1;
          continue;
        }
        if (looksLikeCredential(name, value)) {
          leftOut.push(name);
          continue;
        }
        queryParams.push({ name, value: value.trim() });
      }
      if (leftOut.length) {
        notes.push(`${leftOut.length === 1 ? "The query parameter" : "The query parameters"} ${leftOut.join(", ")} ${leftOut.length === 1 ? "looks" : "look"} like a credential and ${leftOut.length === 1 ? "was" : "were"} left out. PwrAgent cannot send a secret query parameter.`);
      }
      if (unusable) {
        notes.push(`${unusable === 1 ? "A query parameter was" : `${unusable} query parameters were`} not imported.`);
      }
    }
  }
  return { headers, queryParams, notes };
}

/** Inspect only settings associated with this provider, including profile inheritance. */
function providerContexts(config: CodexTomlTable, provider: string): CodexTomlTable[] {
  const contexts: CodexTomlTable[] = [];
  if (config.model_provider === provider) contexts.push(config);
  if (isCodexTomlTable(config.profiles)) {
    for (const profile of Object.values(config.profiles)) {
      if (!isCodexTomlTable(profile) || (profile.model_provider ?? config.model_provider) !== provider) continue;
      contexts.push({
        ...config,
        ...profile,
        features: {
          ...(isCodexTomlTable(config.features) ? config.features : {}),
          ...(isCodexTomlTable(profile.features) ? profile.features : {}),
        },
      });
    }
  }
  return contexts;
}

function providerCompatibilitySettings(config: CodexTomlTable, provider: string): string[] {
  const settings = new Set<string>();
  for (const context of providerContexts(config, provider)) {
    for (const key of ["model_catalog_json", "model_context_window", "model_auto_compact_token_limit"]) {
      if (context[key] !== undefined) settings.add(key);
    }
    for (const key of ["model_reasoning_effort", "model_reasoning_summary"]) {
      if (context[key] === "none") settings.add(key);
    }
    if (context.web_search === "disabled") settings.add("web_search");
    if (isCodexTomlTable(context.features)) {
      for (const key of ["multi_agent", "goals", "apps", "plugins", "image_generation"]) {
        if (context.features[key] === false) settings.add(`features.${key}`);
      }
    }
  }
  return [...settings];
}

function hasUrlCredentials(value: string): boolean {
  try {
    const url = new URL(value.trim());
    return Boolean(url.username || url.password);
  } catch {
    return false;
  }
}

/**
 * The models a config runs on each provider: the top-level `model`, and
 * each `[profiles.<name>]` model. A profile without `model_provider` uses
 * the top-level one, as Codex does.
 */
function profileModelsByProvider(config: CodexTomlTable): Map<string, string[]> {
  const models = new Map<string, string[]>();
  const topProvider = typeof config.model_provider === "string" ? config.model_provider : undefined;
  const add = (provider: unknown, model: unknown) => {
    if (typeof provider !== "string" || typeof model !== "string") return;
    const id = model.trim();
    if (!isValidCodexProviderModelId(id)) return;
    const list = models.get(provider) ?? [];
    if (!list.includes(id) && list.length < CODEX_MODEL_PROVIDER_MODEL_LIMIT) list.push(id);
    models.set(provider, list);
  };
  add(topProvider, config.model);
  if (isCodexTomlTable(config.profiles)) {
    for (const profile of Object.values(config.profiles)) {
      if (isCodexTomlTable(profile)) add(profile.model_provider ?? topProvider, profile.model);
    }
  }
  return models;
}
