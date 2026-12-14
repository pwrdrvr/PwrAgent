import path from "node:path";
import { fileURLToPath } from "node:url";
import { configureBundledGit } from "../bundled-git";
import { initializeMainLogger, getMainLogger } from "../log";
import { getProcessRuntimeIdentity, resolveActiveProfileDir, resolveActiveProfileName, resolveProfileBootDecision } from "../profile";
import { disposeAppState, isAppStateInitialized } from "../storage/desktop-state-lifecycle";
import { issueProviderDiscoveryPermit } from "../settings/provider-discovery-permit";
import { readNodeRuntimeMetadata, type NodeRuntimeMetadata } from "../runtime-resources";
import { createHeadlessOwnerHostServices, initializeOutpostPolicyDefaults, readOutpostRuntimePolicy } from "./owner-host-services";
import { startOwnerServices, disposeOwnerServices, disposeOwnerServicesSync, prepareOwnerShutdown } from "../owner-services";

const log = getMainLogger("pwragent:headless");

export { canonicalDurableTurnRequest } from "@pwragent/shared/durable-turn-request";
export { prepareOutpostProfile, handleOutpostCommand } from "./outpost";
export { acquireHeadlessOwnerLock, type HeadlessOwnerLock } from "./owner-lock";

/** The runtime instance this process's profile leases are recorded under. */
export function processRuntimeInstanceId(): string {
  return getProcessRuntimeIdentity().instanceId;
}

export async function shutdownHeadlessHost(source: string) {
  prepareOwnerShutdown();
  try { await disposeOwnerServices(source); }
  finally { if (isAppStateInitialized()) { disposeOwnerServicesSync(); disposeAppState(); } }
}

export async function startHeadlessHost(runtime = readNodeRuntimeMetadata(), options: {
  manageSignals?: boolean; exitedRuntimeInstanceIds?: readonly string[]; factoryBuilderWorkspaceRoot?: string;
  remoteProjectWorkspaceRoot?: string; onQuit?: () => void; onRelaunch?: () => void;
} = {}) {
  if (!runtime) throw new Error("The headless runtime manifest is missing. Run build:headless before starting the Node host.");
  const decision = resolveProfileBootDecision();
  if (decision.kind !== "open") throw new Error("The Node host requires an existing PwrAgent profile. Select it with PWRAGENT_PROFILE or --profile.");
  const profileDirectory = resolveActiveProfileDir();
  const runtimePolicy = { ...readOutpostRuntimePolicy(profileDirectory), exitedRuntimeInstanceIds: options.exitedRuntimeInstanceIds ?? [],
    factoryBuilderWorkspaceRoot: options.factoryBuilderWorkspaceRoot, remoteProjectWorkspaceRoot: options.remoteProjectWorkspaceRoot };
  initializeOutpostPolicyDefaults(profileDirectory);
  initializeMainLogger({ profileName: resolveActiveProfileName(), logDirectory: path.join(profileDirectory, "logs"), appName: "PwrAgent Outpost" });
  configureBundledGit(runtime.isPackaged ? runtime.resourcesPath : undefined);
  const shutdown = shutdownHeadlessHost;
  const signal = (name: string) => { void shutdown(name).catch((error) => { log.error("headless shutdown failed", error); process.exitCode = 1; }); };
  if (options.manageSignals !== false) {
    process.on("SIGINT", signal);
    process.on("SIGTERM", signal);
  }
  process.once("exit", () => { if (isAppStateInitialized()) { try { disposeOwnerServicesSync(); } finally { disposeAppState(); } } });
  const host = createHeadlessOwnerHostServices({
    runtime, profileDirectory, onQuit: options.onQuit ?? (() => signal("owner-request")),
    ...(options.onRelaunch ? { onRelaunch: options.onRelaunch } : {}), runtimePolicy,
  });
  try {
    const services = await startOwnerServices(host, { bootMode: "active-profile", startedAt: Date.now() });
    for (const error of await services.settings.readFederationKeyAccessErrors()) {
      log.error("Stored federation private key is unavailable in the headless host", error);
    }
    services.prewarm(issueProviderDiscoveryPermit("startup"));
    log.info("headless owner services started", { version: runtime.version, profile: resolveActiveProfileName() });
    return services;
  } catch (error) {
    await shutdown("headless-startup-failed");
    throw error;
  }
}

function requireRuntime(): NodeRuntimeMetadata {
  const runtime = readNodeRuntimeMetadata();
  if (!runtime) throw new Error("Missing headless runtime manifest; rebuild or reinstall PwrAgent.");
  return runtime;
}

const moduleFile = fileURLToPath(import.meta.url);
const invokedFile = process.argv[1] && path.resolve(process.argv[1]);
if (invokedFile === moduleFile) {
  if (process.argv.includes("--version")) {
    process.stdout.write(`${requireRuntime().version}\n`);
  } else {
    void startHeadlessHost(requireRuntime()).catch((error) => {
      log.error("headless owner startup failed", { error: error instanceof Error ? error.message : String(error) });
      process.exitCode = 1;
    });
  }
}
