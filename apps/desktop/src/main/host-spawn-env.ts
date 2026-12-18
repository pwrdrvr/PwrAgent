/**
 * Process-wide resolver for PwrAgent's hydrated interactive login-shell
 * environment (with Git runtime applied and PwrAgent renderer-private vars
 * stripped). Registered by `initializeDesktopSettingsService()` and cleared on
 * disposal so isolated unit tests continue to fall back to `process.env`.
 */
export type HostSpawnEnvResolver = () => Promise<NodeJS.ProcessEnv>;

let resolver: HostSpawnEnvResolver | undefined;

export function setHostSpawnEnvResolver(
  next: HostSpawnEnvResolver | undefined,
): void {
  resolver = next;
}

export function getHostSpawnEnvResolver(): HostSpawnEnvResolver | undefined {
  return resolver;
}

export async function resolveHostSpawnEnv(): Promise<NodeJS.ProcessEnv> {
  return (await resolver?.()) ?? process.env;
}
