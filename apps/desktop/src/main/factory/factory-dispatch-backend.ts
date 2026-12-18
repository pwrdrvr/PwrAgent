import { isAppServerBackendKind } from "@pwragent/shared/contracts/navigation";
import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import { parseThreadUrl } from "@pwragent/shared/contracts/thread-link";

/** Existing turns keep their original provider. Pinned managed review requires a Codex host. */
export function factoryDispatchThread(refs: (string | undefined)[], requiredBackend?: AppServerBackendKind) {
  for (const ref of refs) {
    const parsed = ref && parseThreadUrl(ref);
    if (!parsed || parsed.instanceId || parsed.profile) continue;
    const backend = parsed.backend ?? "codex";
    if (!requiredBackend || backend === requiredBackend) return { backend, threadId: parsed.threadId, ref };
  }
  return undefined;
}

export async function resolveFactoryDispatchBackend(options: {
  preferred?: string;
  readDefault(): Promise<string | undefined>;
  listAvailable(): Promise<ReadonlySet<AppServerBackendKind>>;
  isolatedBuilder?: boolean;
}): Promise<AppServerBackendKind> {
  // Durable Factory admission attests a Codex workspace-write sandbox on the receiver.
  if (options.isolatedBuilder) return "codex";
  let available: ReadonlySet<AppServerBackendKind> | undefined;
  async function supported(value?: string) {
    if (!value || !isAppServerBackendKind(value)) return undefined;
    if (value === "codex") return value;
    available ??= await options.listAvailable();
    return available.has(value) ? value : undefined;
  }
  return await supported(options.preferred) ?? await supported(await options.readDefault()) ?? "codex";
}
