import { isDeepStrictEqual } from "node:util";
import { isValidCodexModelProviderId, validateCodexModelProviders, type CodexModelProviderSettings } from "@pwragent/shared/codex-model-providers";
import { isValidOutpostModelProxyId, OUTPOST_MODEL_PROXY_LIMIT, validateOutpostModelProxyListenPort, validateOutpostModelProxyPlaceholder } from "@pwragent/shared/outpost-model-proxy";

export function mergeOutpostProviders(
  gateway: string,
  declarations: unknown,
  current: CodexModelProviderSettings[],
): { providers: CodexModelProviderSettings[]; result: "synced" | { conflicts: string[] } } {
  if (!Array.isArray(declarations) || declarations.length > OUTPOST_MODEL_PROXY_LIMIT) {
    throw new Error("Invalid provider list.");
  }
  const retained = current.filter((provider) => provider.managedByGateway !== gateway);
  const retainedById = new Map(retained.map((provider) => [provider.id, provider]));
  const adoptedIds = new Set<string>();
  const added: CodexModelProviderSettings[] = [];
  const conflicts: string[] = [];
  for (const row of declarations) {
    if (!row || typeof row.id !== "string" || !isValidOutpostModelProxyId(row.id)
      || typeof row.name !== "string" || !row.name.trim() || row.name.length > 60
      || [...row.name].some((ch) => ch.charCodeAt(0) < 32) || typeof row.port !== "number") {
      throw new Error("Invalid proxy declaration.");
    }
    const port = validateOutpostModelProxyListenPort(row.port);
    const token = validateOutpostModelProxyPlaceholder(row.placeholder);
    const baseUrl = `http://pwragent-outpost-egress:${port}/${encodeURIComponent(token)}/v1`;
    if (!isValidCodexModelProviderId(row.id)) {
      conflicts.push(row.id);
      continue;
    }
    const existing = retainedById.get(row.id);
    if (existing) {
      // Adopt only the exact keyless manual snippet this grant would produce.
      if (existing.baseUrl !== baseUrl || Object.keys(existing).some((key) => !["id", "baseUrl", "name"].includes(key))) {
        conflicts.push(row.id);
        continue;
      }
      adoptedIds.add(existing.id);
    }
    added.push({
      id: row.id, name: row.name, baseUrl, managedByGateway: gateway,
      ...(row.models !== undefined ? { models: row.models } : {}),
      ...(typeof row.discoverModels === "boolean" ? { discoverModels: row.discoverModels } : {}),
      ...(row.contextWindowCap !== undefined ? { contextWindowCap: row.contextWindowCap } : {}),
      ...(row.harnesses !== undefined ? { harnesses: row.harnesses } : {}),
      ...(typeof row.local === "boolean" ? { local: row.local } : {}),
    });
  }
  const next = [
    ...retained.filter((provider) => !adoptedIds.has(provider.id)),
    ...added,
  ];
  const providers = validateCodexModelProviders(next);
  return {
    providers: isDeepStrictEqual(providers, current) ? current : providers,
    result: conflicts.length ? { conflicts } : "synced",
  };
}
