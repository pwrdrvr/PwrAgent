const OPENCODE_BUILTIN_PROVIDER_ID = "opencode";

/**
 * The custom OpenCode provider id encoded in an OpenCode ACP model id
 * (`<providerId>/<modelId>`), or `undefined` for OpenCode's own built-in
 * `opencode/*` models and unqualified ids.
 */
export function openCodeProviderIdOfModel(model: string | undefined): string | undefined {
  if (!model) return undefined;
  const trimmed = model.trim();
  const slash = trimmed.indexOf("/");
  if (slash <= 0 || slash === trimmed.length - 1) return undefined;
  const providerId = trimmed.slice(0, slash).trim();
  if (!providerId || providerId.toLowerCase() === OPENCODE_BUILTIN_PROVIDER_ID) return undefined;
  return providerId;
}

/**
 * Display label for a third-party provider running through OpenCode ACP,
 * formatted as `OC <name>` without double-prefixing if the operator already
 * named it `OC …`.
 */
export function formatOpenCodeProviderLabel(providerNameOrId: string): string {
  const trimmed = providerNameOrId.trim();
  if (!trimmed) return "OpenCode";
  return /^OC\s+/iu.test(trimmed) ? trimmed : `OC ${trimmed}`;
}
