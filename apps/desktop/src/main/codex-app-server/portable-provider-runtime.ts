import {
  LOCAL_CODEX_PROVIDER_STREAM_IDLE_TIMEOUT_MS,
  usesPortableCodexToolDiscovery,
  type CodexModelProviderSettings,
} from "@pwragent/shared/codex-model-providers";
import { withCodexProviderQueryParams } from "@pwragent/shared/codex-provider-gateway";
import { Readable } from "node:stream";
import { postUpstream, providerRequestHeaders } from "./local-responses-bridge.mjs";
import { prepareBonsaiRuntime } from "./bonsai-runtime";
import { prepareProviderModelRuntime } from "./provider-model-runtime";
import { startPortableCodeModeTransport, type PortableDiagnostic } from "./portable-code-mode-transport.mjs";

/** Called by the owning instance with its scoped provider credential. */
export async function preparePortableProviderRuntime(
  provider: CodexModelProviderSettings,
  apiKey?: string,
  options: {
    fetch?: typeof fetch;
    onDiagnostic?: (event: PortableDiagnostic) => void;
    maxRequests?: number;
  } = {},
): Promise<{ overrides: string[]; baseUrl: string; close: () => Promise<void> }> {
  const portableProvider: CodexModelProviderSettings = { ...provider, toolDiscovery: "portable" };
  const base = portableProvider.compatibility === "bonsai"
    ? await prepareBonsaiRuntime(portableProvider, apiKey)
    : await prepareProviderModelRuntime(portableProvider);
  let transport: Awaited<ReturnType<typeof startPortableCodeModeTransport>> | undefined;
  const close = async () => {
    try {
      if (transport) {
        const current = transport;
        transport = undefined;
        current.closeAllConnections();
        await new Promise<void>((resolve, reject) => current.close(error => error ? reject(error) : resolve()));
      }
    } finally { await base.close(); }
  };
  try {
    let requests = 0;
    const upstream = "baseUrl" in base && typeof base.baseUrl === "string" ? base.baseUrl : provider.baseUrl;
    transport = await startPortableCodeModeTransport({
      send: async (body, signal, incomingHeaders) => {
        if (options.maxRequests !== undefined && ++requests > options.maxRequests) throw new Error("Portable discovery request budget exhausted.");
        // Codex sends gateway headers through the bridge, which forwards them;
        // its query parameters reach only the bridge's URL, so add them here.
        const url = withCodexProviderQueryParams(
          `${upstream.replace(/\/+$/, "")}/responses`,
          (provider.queryParams ?? []).map(({ name, value }) => [name, value] as const),
        );
        const headers = providerRequestHeaders(incomingHeaders);
        if (apiKey) headers.authorization = `Bearer ${apiKey}`;
        const payload = JSON.stringify(body);
        if (options.fetch) return options.fetch(url, { method: "POST", redirect: "error", headers, body: payload, signal });
        // Node's socket inactivity timer also allows prefills beyond fetch's 300 s header timeout.
        const response = await postUpstream(url, headers, payload, signal, LOCAL_CODEX_PROVIDER_STREAM_IDLE_TIMEOUT_MS);
        const status = response.statusCode ?? 502;
        return new Response([204, 205, 304].includes(status) ? null : Readable.toWeb(response) as ReadableStream<Uint8Array>, {
          status,
          headers: { "Content-Type": response.headers["content-type"] ?? "application/json" },
        });
      },
      idleTimeoutMs: LOCAL_CODEX_PROVIDER_STREAM_IDLE_TIMEOUT_MS,
      onDiagnostic: options.onDiagnostic,
      clientApiKey: apiKey,
      requireNestedDiscovery: true,
    });
    const address = transport.address();
    if (!address || typeof address === "string") throw new Error("Portable discovery has no local transport address.");
    const baseUrl = `http://127.0.0.1:${address.port}/v1`;
    return {
      baseUrl,
      overrides: [...base.overrides,
        `model_providers.${provider.id}.base_url=${JSON.stringify(baseUrl)}`,
        `model_providers.${provider.id}.supports_websockets=false`,
        "features.code_mode=true", "features.code_mode_only=true", "features.code_mode_tool_search=true",
        'web_search="disabled"',
      ],
      close,
    };
  } catch (error) { await close(); throw error; }
}

export type PreparedProviderRuntime = {
  overrides: string[];
  close: () => Promise<void>;
  portableDiscovery: boolean;
};

/**
 * Coordinates one custom Codex provider client's runtime preparation and cleanup.
 * Keeps `isPortableDiscovery()` aligned with the active prepared runtime across
 * discovery changes, prepare failures, concurrent releases, and API-key rotations.
 */
export function createProviderRuntimeResourceController(options: {
  provider: CodexModelProviderSettings;
  resolveProvider: (provider: CodexModelProviderSettings) => Promise<CodexModelProviderSettings>;
  preparePortable?: (
    provider: CodexModelProviderSettings,
    apiKey?: string,
  ) => Promise<{ overrides: string[]; close: () => Promise<void> }>;
  prepareBonsai?: (
    provider: CodexModelProviderSettings,
    apiKey?: string,
  ) => Promise<{ overrides: string[]; close: () => Promise<void> }>;
  prepareDirect?: (
    provider: CodexModelProviderSettings,
  ) => Promise<{ overrides: string[]; close: () => Promise<void> }>;
}): {
  isPortableDiscovery: () => boolean;
  acquire: (apiKey?: string) => Promise<PreparedProviderRuntime>;
  release: () => Promise<void>;
} {
  const preparePortable = options.preparePortable ?? preparePortableProviderRuntime;
  const prepareBonsai = options.prepareBonsai ?? prepareBonsaiRuntime;
  const prepareDirect = options.prepareDirect ?? prepareProviderModelRuntime;
  const defaultPortable = usesPortableCodexToolDiscovery(options.provider);
  let portableDiscovery = defaultPortable;
  let resources: Promise<PreparedProviderRuntime> | undefined;
  let preparedApiKey: string | undefined;
  let hasPreparedApiKey = false;
  let cleanup = Promise.resolve();
  let generation = 0;

  const release = (): Promise<void> => {
    generation += 1;
    const previous = resources;
    resources = undefined;
    preparedApiKey = undefined;
    hasPreparedApiKey = false;
    portableDiscovery = defaultPortable;
    const next = cleanup.catch(() => undefined).then(async () => {
      const runtime = await previous?.catch(() => undefined);
      await runtime?.close();
    });
    cleanup = next.catch(() => undefined);
    return next;
  };

  const acquire = async (apiKey?: string): Promise<PreparedProviderRuntime> => {
    let activeGeneration: number;
    for (;;) {
      if (resources && hasPreparedApiKey && preparedApiKey !== apiKey) {
        await release();
      }
      const pendingCleanup = cleanup;
      await pendingCleanup;
      if (cleanup !== pendingCleanup) continue;
      if (resources && hasPreparedApiKey && preparedApiKey !== apiKey) continue;
      activeGeneration = generation;
      break;
    }
    if (!resources) {
      hasPreparedApiKey = true;
      preparedApiKey = apiKey;
      resources = Promise.resolve()
        .then(() => options.resolveProvider(options.provider))
        .then(async (configured) => {
          if (generation !== activeGeneration) {
            throw new Error("Provider runtime was released during preparation.");
          }
          const usePortable = usesPortableCodexToolDiscovery(configured);
          const prepared = usePortable
            ? await preparePortable(configured, apiKey)
            : configured.compatibility === "bonsai"
              ? await prepareBonsai(configured, apiKey)
              : await prepareDirect(configured);
          return { ...prepared, portableDiscovery: usePortable };
        });
    }
    const active = resources;
    try {
      const prepared = await active;
      if (generation !== activeGeneration) {
        throw new Error("Provider runtime was released during preparation.");
      }
      portableDiscovery = prepared.portableDiscovery;
      return prepared;
    } catch (error) {
      if (resources === active) await release();
      throw error;
    }
  };

  return {
    isPortableDiscovery: () => portableDiscovery,
    acquire,
    release,
  };
}
