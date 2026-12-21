import { createOutpostRuntimePolicy, type OwnerRuntimePolicy } from "../owner-runtime-policy";
import os from "node:os";
import path from "node:path";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir, rename } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import type { OwnerHostServices } from "../owner-host";
import type { AppBuildMetadata } from "../../shared/app-metadata";
import { readAppBuildIdentity } from "../app-build-identity";
import { resolveApplicationVersion } from "../app-version";
import type { NodeRuntimeMetadata } from "../runtime-resources";
import { forkOwnerWorker } from "../node-worker-process";
import { createFileKeyEncryption } from "./file-key-encryption";
import { createHeadlessImage } from "./image";
import { parseTomlTables } from "../settings/toml-editor";

const POLICY_ENV_OVERRIDES = {
  "outpost.federation_role": ["PWRAGENT_OUTPOST_FEDERATION_ROLE"],
  "outpost.execution_modes": ["PWRAGENT_OUTPOST_EXECUTION_MODES"],
  "outpost.approvals": ["PWRAGENT_OUTPOST_APPROVALS"],
  "outpost.codex_openai_provider": ["PWRAGENT_OUTPOST_OPENAI_PROVIDER"],
  "outpost.opencode": ["PWRAGENT_OUTPOST_OPENCODE"],
  "outpost.agent_network.default": ["PWRAGENT_OUTPOST_AGENT_NETWORK_DEFAULT", "PWRAGENT_OUTPOST_AGENT_NETWORK"],
  "outpost.agent_network.auto": ["PWRAGENT_OUTPOST_AGENT_NETWORK_AUTO", "PWRAGENT_OUTPOST_AGENT_NETWORK"],
} as const;

function unattendedApprovalDefaultPath(profileDirectory: string): string {
  return path.join(profileDirectory, "state", "headless", "default-approvals-never");
}

function readConfigSource(file: string): string {
  try {
    return readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return "";
  }
}

/** Snapshot the operator's policy before owner services and agent requests start. */
export function readOutpostRuntimePolicy(profileDirectory: string, env = process.env): OwnerRuntimePolicy {
  const file = path.join(profileDirectory, "config.toml");
  const source = readConfigSource(file);
  const requiredValuePaths = Object.entries(POLICY_ENV_OVERRIDES).flatMap(([field, keys]) =>
    keys.some(key => env[key] !== undefined) ? [] : [field]);
  const tables = parseTomlTables(source, file, { requiredValuePaths, canonicalTablePaths: ["outpost", "outpost.agent_network"] });
  const unattended = existsSync(unattendedApprovalDefaultPath(profileDirectory))
    || !existsSync(path.join(profileDirectory, "state", "state.db"));
  return createOutpostRuntimePolicy(env, tables, unattended ? "never" : "ask");
}

/** New Outposts default to unattended. Existing profiles retain their approval behavior. */
export function initializeOutpostPolicyDefaults(profileDirectory: string): void {
  if (existsSync(path.join(profileDirectory, "state", "state.db"))) return;
  const marker = unattendedApprovalDefaultPath(profileDirectory);
  mkdirSync(path.dirname(marker), { mode: 0o700, recursive: true });
  try {
    writeFileSync(marker, "", { mode: 0o600, flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
}

export function createHeadlessOwnerHostServices(options: {
  runtime: NodeRuntimeMetadata;
  profileDirectory: string;
  onQuit(): void;
  /** Marks the coming quit as a restart for the process supervisor. Without
   *  one, relaunch is unavailable, as it is for any non-desktop host. */
  onRelaunch?(): void;
  runtimePolicy?: OwnerRuntimePolicy;
}): OwnerHostServices {
  const unavailable = (): never => { throw new Error("This operation requires the desktop host."); };
  const runtimePolicy = options.runtimePolicy ?? readOutpostRuntimePolicy(options.profileDirectory);
  let startupBuildMetadata: Promise<AppBuildMetadata> | undefined;
  return {
    runtimePolicy,
    application: {
      getVersion: () => options.runtime.version,
      isPackaged: options.runtime.isPackaged,
      getBuildMetadata: () => {
        if (!startupBuildMetadata) {
          const applicationVersion = resolveApplicationVersion(options.runtime.version);
          startupBuildMetadata = options.runtime.isPackaged
            ? Promise.resolve({ applicationVersion, buildIdentity: { kind: "packaged" } })
            : readAppBuildIdentity(false, options.runtime.appRoot)
                .then((buildIdentity) => ({ applicationVersion, buildIdentity }));
        }
        return startupBuildMetadata;
      },
      getPath: () => path.join(os.homedir(), "Downloads"),
      relaunch: options.onRelaunch ? () => options.onRelaunch!() : unavailable, quit: () => options.onQuit(),
    },
    secrets: createFileKeyEncryption(path.join(options.profileDirectory, "state")),
    images: { createFromBuffer: createHeadlessImage },
    links: {
      openExternal: async () => unavailable(),
      openPath: async () => "Opening files in an application requires the desktop host.",
      showItemInFolder: () => {},
      trashItem: async (file) => {
        const trash = path.join(options.profileDirectory, "trash");
        await mkdir(trash, { recursive: true, mode: 0o700 });
        await rename(file, path.join(trash, `${randomUUID()}-${path.basename(file)}`));
      },
    },
    renderer: { subscribers: () => [], agentEvent: () => {}, environmentSetupProgress: () => {}, inboundPreview: () => {}, managedRuntimeProgress: () => {} },
    threads: { showThread: () => {}, openMaintenance: () => false, openThread: async () => unavailable() },
    appearance: { broadcast: () => {}, syncDock: () => {} },
    notifications: { notifyAttention: () => {}, notifyTerminal: () => {}, notifyApproval: () => {}, clearAttentionKey: () => {} },
    ui: { isWindowVisible: () => false, pickFiles: async () => ({ canceled: true, filePaths: [] }), explainLocalNetwork: async () => {} },
    starMap: { sendCommand: async () => undefined, readView: () => undefined, readFocus: () => undefined },
    factory: { sendCommand: async () => undefined, readFocus: () => undefined },
    updates: { check: async () => unavailable(), read: unavailable, install: async () => unavailable(), requestQuit: async () => unavailable() },
    workers: { forkClaudeSessionReader: async (file, env) => forkOwnerWorker(file, env) },
    storageMaintenance: {
      interactive: false,
      forkWorker: (file) => forkOwnerWorker(file),
      createView: () => ({
        loaded: Promise.resolve(), isClosed: () => false, isLoading: () => false, describeLoad: () => ({ host: "headless" }),
        publish: () => {}, hold: () => {}, show: () => {}, close: () => {}, onCommand: () => {}, onClosed: () => {}, onQuit: (handler) => {
          process.on("SIGINT", handler);
          process.on("SIGTERM", handler);
          return () => { process.off("SIGINT", handler); process.off("SIGTERM", handler); };
        },
      }),
    },
    replayClients: () => undefined,
  };
}
