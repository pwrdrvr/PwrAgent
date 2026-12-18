// Both the owner and the viewer use the WHATWG URL global.
declare const URL: new (input: string) => { protocol: string; hostname: string; origin: string };

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

/** Presentation is captured on the invocation. Its result is untrusted app data. */
export function codexMcpAppResourceUri(item: Record<string, unknown>): string | undefined {
  if (item.type !== "mcpToolCall" || item.status !== "completed" || !item.result || item.error) return undefined;
  const meta = record(record(item.toolDescriptor)?._meta) ?? record(item._meta);
  const uri = record(item.mcpAppUi)?.resourceUri ?? item.mcpAppResourceUri
    ?? record(item.appContext)?.resourceUri ?? record(meta?.ui)?.resourceUri
    ?? meta?.["ui/resourceUri"] ?? meta?.["openai/outputTemplate"];
  return typeof uri === "string" && uri.length <= 2048 && /^ui:\/\/[^\s]+$/u.test(uri) ? uri : undefined;
}

/** Only exact secure origins may be inserted into the frame's CSP. */
export function mcpAppNetworkPolicy(value: unknown) {
  if (value == null) return undefined;
  const csp = record(value);
  if (!csp) throw new Error("Invalid app network policy.");
  function origins(key: string, connect: boolean): string[] {
    const entries = csp?.[key];
    if (entries == null) return [];
    if (!Array.isArray(entries) || entries.length > 32) throw new Error("Unsupported app network policy.");
    return [...new Set(entries.map((entry: unknown) => {
      // Exact DNS origins only. Reject paths, wildcards, IP literals, userinfo and CSP tokens.
      if (typeof entry !== "string" || !/^(https|wss):\/\/[a-z0-9.-]+(?::[0-9]+)?\/?$/i.test(entry)) {
        throw new Error("This app requires a network grant the viewer cannot provide.");
      }
      const url = new URL(entry);
      if ((!connect && url.protocol !== "https:") || !url.hostname.includes(".") || url.hostname.endsWith(".")
        || /(?:^|\.)(?:localhost|local|internal|test|invalid)$|^[0-9.]+$/i.test(url.hostname)) {
        throw new Error("This app requests an unavailable network origin.");
      }
      return url.origin;
    }))];
  }
  if (Array.isArray(csp.frameDomains) && csp.frameDomains.length) {
    throw new Error("This app requires embedded sites that are unavailable in this viewer.");
  }
  const resourceDomains = origins("resourceDomains", false);
  const connectDomains = origins("connectDomains", true);
  return resourceDomains.length || connectDomains.length ? { resourceDomains, connectDomains } : undefined;
}
