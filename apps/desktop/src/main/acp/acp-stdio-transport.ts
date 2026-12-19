import type { SpawnOptionsWithoutStdio } from "node:child_process";
import { ChildProcess, execFile, spawn } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Readable, Writable } from "node:stream";
import { promisify } from "node:util";
import { redactUrlCredentials } from "@pwragent/shared/network-proxy";
import {
  normalizeAcpLaunchDescriptor,
  type AcpLaunchDescriptor,
} from "./acp-launch-descriptor.js";
import type { AcpJsonRpcTransport } from "./acp-client.js";
import type { OwnedCodexProcess } from "../agent-tools/codex-agent-tool-ipc";
import {
  createCommandInvocation,
  readJsonRpcLines,
  JsonRpcConnection,
  type JsonRpcId,
  type JsonRpcObserver,
  type JsonRpcObserverEvent,
  type JsonRpcTransport,
} from "@pwrdrvr/agent-transport";
import { buildPwrAgentChildProcessEnv } from "../child-process-env.js";
import { prependBundledToolsToPath } from "../bundled-tools.js";
import { customGitEnvironment } from "../git-runtime.js";
import { resolveHostSpawnEnv } from "../host-spawn-env.js";
import type { ResolvedProviderEnvOverlay } from "../settings/provider-env-overlay-resolver.js";
import { getMainLogger } from "../log.js";
import { AcpQuotaRpcError, readAcpRetryDelayMs } from "./acp-quota-holds.js";
import { createAntigravityLaunchDirectory } from "./antigravity-launch-directory.js";
import { stageAntigravitySandboxGitConfig } from "./antigravity-sandbox-git-config.js";
import {
  isOwnedProcessTreeAlive,
  terminateOwnedProcessTree,
  type OwnedChildProcess,
} from "../process-tree.js";
import {
  MANAGED_ANTIGRAVITY_ENV,
  holdAntigravityExecutable,
  resolveAntigravityCommandPath,
  spawnWithAntigravityRuntimeHold,
  supportsAntigravityWorkspacePool,
} from "./antigravity-runtime-retention.js";
import { TOKEN_MISER_BRIDGE_DESCRIPTOR_ENV } from "../token-miser/token-miser-hook-bridge.js";
import {
  stageOpenCodeRuntimeConfig,
  type OpenCodeRuntimeConfig,
} from "./opencode-provider-config.js";
import { OPENCODE_SESSION_SIGNAL_METHOD, prepareOpenCodePrompt } from "./opencode-session-plugin.js";

const DEFAULT_REQUEST_TIMEOUT_MS = 10 * 60_000;
const PROCESS_CLOSE_TIMEOUT_MS = 5_000;
const PROCESS_FORCE_CLOSE_TIMEOUT_MS = 5_000;
const STDERR_PREVIEW_LIMIT = 4_000;
const execFileAsync = promisify(execFile);

const acpTransportLog = getMainLogger("pwragent:acp-transport");

type AntigravityLaunch = {
  mode: "plain" | "worker";
  probe: "not-requested" | "unresolved" | "timeout" | "error" | "mismatch" | "matched" | "replaced";
  probeMs?: number;
};

function isAntigravityWorkerFlag(arg: string): boolean {
  return arg === "--process-per-session" || arg.startsWith("--process-per-session=");
}

type AcpStdioChildProcess = OwnedChildProcess & {
  stdin: Writable | null;
  stdout: Readable | null;
  stderr: Readable | null;
};

export type AcpStdioSpawn = (
  command: string,
  args: string[],
  options: SpawnOptionsWithoutStdio,
) => AcpStdioChildProcess;

export type AntigravityTokenMiserHookConfig = {
  executablePath: string;
  hookEntryPath: string;
  bridgeDescriptorPath: string;
  ensureBridgeStarted?: () => Promise<void>;
};

export type OpenCodeTokenMiserHookConfig = {
  bridgeDescriptorPath: string;
  ensureBridgeStarted?: () => Promise<void>;
};

export type AcpStdioJsonRpcTransportOptions = {
  launchDescriptor: AcpLaunchDescriptor;
  /** Replace the inherited environment for isolated runtime verification. */
  baseEnv?: NodeJS.ProcessEnv;
  /** Resolve the base process environment asynchronously before launch (e.g. hydrated login-shell env). */
  resolveBaseEnv?: () => Promise<NodeJS.ProcessEnv | undefined> | NodeJS.ProcessEnv | undefined;
  /**
   * The operator's Settings environment rows for this agent, with vault keys
   * read. Applied to the launch environment only: never to the launch
   * descriptor, which is stored with the agent record.
   */
  resolveProviderEnvOverlay?: () => Promise<ResolvedProviderEnvOverlay | undefined>;
  /** Resolve secret-free OpenCode provider config + secret env vars at launch time. */
  resolveOpenCodeRuntimeConfig?: () => Promise<OpenCodeRuntimeConfig | undefined> | OpenCodeRuntimeConfig | undefined;
  /**
   * Fail closed if staging OpenCode's runtime config fails, and ignore any
   * inherited `OPENCODE_CONFIG` env var (used on Outposts so policy rules
   * cannot be bypassed).
   */
  enforceOpenCodeRuntimeConfig?: boolean;
  /** Private directory already created and cleaned up by the sign-in flow. */
  isolatedLaunchDirectory?: string;
  antigravityTokenMiserHook?: AntigravityTokenMiserHookConfig;
  opencodeTokenMiserHook?: OpenCodeTokenMiserHookConfig;
  /** Writes PwrAgent's bundled skills and returns the folders OpenCode loads them from. */
  resolveOpenCodeSkillRoots?: () => Promise<readonly string[]>;
  requestTimeoutMs?: number;
  observer?: JsonRpcObserver;
  spawn?: AcpStdioSpawn;
  readAntigravityVersion?: (command: string, cwd: string, env: NodeJS.ProcessEnv) => Promise<string>;
  platform?: NodeJS.Platform;
  /** Test seam for the packaged or development bundled-tools directory. */
  bundledToolsDirectory?: string;
};

/**
 * Root of a Git distribution an app ships (a PwrDrvr Git build, packaged or
 * downloaded, or a Dugite bundle) whose `bin` or `libexec/git-core` this PATH
 * entry is. A PwrDrvr build carries `pwrgit-build.json`; a Dugite bundle is a
 * `git` directory with its system config at `etc/gitconfig`. An installed
 * Git's prefix, such as `/usr/local` for one built from source, is neither,
 * and its `bin` holds the operator's other tools too.
 */
export function relocatableGitRoot(entry: string): string | undefined {
  if (!entry.trim()) return undefined;
  const resolved = path.resolve(entry);
  const root = path.basename(resolved) === "bin"
    ? path.dirname(resolved)
    : path.basename(resolved) === "git-core" && path.basename(path.dirname(resolved)) === "libexec"
      ? path.dirname(path.dirname(resolved))
      : undefined;
  if (!root || !existsSync(path.join(root, "libexec", "git-core"))) return undefined;
  return existsSync(path.join(root, "pwrgit-build.json"))
    || (path.basename(root) === "git" && existsSync(path.join(root, "etc", "gitconfig")))
    ? root
    : undefined;
}

/**
 * The operator's Git for agy's sandbox. `customGitEnvironment` drops this
 * build's Git; an inherited PATH can also carry another build's, such as the
 * installed app's when a dev build starts from its terminal, or a release
 * under another PwrAgent root.
 */
function antigravityGitEnvironment(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env = customGitEnvironment(source, "git");
  env.PATH = (env.PATH ?? "")
    .split(path.delimiter)
    .filter((entry) => !relocatableGitRoot(entry))
    .join(path.delimiter);
  return env;
}

function appendExecutableSearchPaths(
  env: NodeJS.ProcessEnv,
  home: string | undefined,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  if (platform === "win32") {
    return env;
  }

  const pathKey = "PATH";
  const pathEntries = (env[pathKey] ?? "").split(":").filter(Boolean);
  const pathSet = new Set(pathEntries);
  const candidates = [
    "/opt/homebrew/bin",
    "/usr/local/bin",
    ...(home ? [`${home}/.local/bin`, `${home}/bin`] : []),
  ];
  for (const candidate of candidates) {
    if (candidate && !pathSet.has(candidate)) {
      pathEntries.push(candidate);
      pathSet.add(candidate);
    }
  }

  return {
    ...env,
    [pathKey]: pathEntries.join(":"),
  };
}

export function buildAcpChildProcessEnv(
  baseEnv: NodeJS.ProcessEnv,
  descriptorEnv?: Record<string, string>,
  options: {
    bundledToolsDirectory?: string;
    platform?: NodeJS.Platform;
  } = {},
): NodeJS.ProcessEnv {
  const merged = buildPwrAgentChildProcessEnv(baseEnv, descriptorEnv);
  return prependBundledToolsToPath(
    appendExecutableSearchPaths(
      merged,
      merged.HOME ?? baseEnv.HOME,
      options.platform,
    ),
    {
      ...(options.bundledToolsDirectory
        ? { directory: options.bundledToolsDirectory }
        : {}),
      ...(options.platform ? { platform: options.platform } : {}),
    },
  );
}

function quotePosixHookArg(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

async function prepareAntigravityTokenMiserHook(
  launchDir: string,
  env: NodeJS.ProcessEnv,
  hook: AntigravityTokenMiserHookConfig,
): Promise<NodeJS.ProcessEnv | undefined> {
  try {
    await hook.ensureBridgeStarted?.();
    const agentsDir = path.join(launchDir, ".agents");
    await mkdir(agentsDir, { recursive: true, mode: 0o700 });
    const command = [
      "ELECTRON_RUN_AS_NODE=1",
      quotePosixHookArg(hook.executablePath),
      quotePosixHookArg(hook.hookEntryPath),
      "--antigravity-pre-tool-use",
      `"$${TOKEN_MISER_BRIDGE_DESCRIPTOR_ENV}"`,
    ].join(" ");
    const hooksConfig = {
      hooks: {
        PreToolUse: [
          {
            matcher: "run_command",
            hooks: [
              {
                type: "command",
                command,
                timeout: 5,
              },
            ],
          },
        ],
      },
    };
    await writeFile(
      path.join(agentsDir, "hooks.json"),
      `${JSON.stringify(hooksConfig, null, 2)}\n`,
      { encoding: "utf8", mode: 0o600 },
    );
    return {
      ...env,
      [TOKEN_MISER_BRIDGE_DESCRIPTOR_ENV]: hook.bridgeDescriptorPath,
    };
  } catch (error) {
    acpTransportLog.warn("could not stage Antigravity Token Miser hook", {
      error: error instanceof Error ? error.message : String(error),
    });
    return undefined;
  }
}

type AcpStdioConnection = {
  line: AcpLineStdioTransport;
  rpc: JsonRpcConnection;
  ready: Promise<void>;
  quotaRetryReceivers: Map<JsonRpcId, (delay: number) => void>;
  captureOutboundRequestId: <T>(
    method: string,
    onId: (id: JsonRpcId) => void,
    invoke: () => T,
  ) => T;
};

export class AcpStdioJsonRpcTransport implements AcpJsonRpcTransport {
  private current?: AcpStdioConnection;
  private readonly disconnectListeners = new Set<() => void>();
  private readonly notificationListeners = new Set<
    (method: string, params: Record<string, unknown>) => void
  >();
  private requestHandler:
    | ((
        method: string,
        params: Record<string, unknown>,
        id?: JsonRpcId,
      ) => Promise<unknown> | unknown)
    | undefined;
  private closed = false;
  private reconnect = true;

  constructor(private readonly options: AcpStdioJsonRpcTransportOptions) {}

  get disconnected(): boolean {
    return this.current?.line.stopped ?? false;
  }

  readOwnedMcpProcess(): OwnedCodexProcess | undefined {
    const connection = this.current;
    const child = connection?.line.ownedChild;
    if (!connection || !child) return undefined;
    return {
      child,
      isCurrent: () => !this.closed && this.current === connection && connection.line.ownedChild === child,
    };
  }

  get antigravityPlain(): boolean {
    return this.current?.line.antigravityPlain ?? false;
  }

  get antigravityLaunch(): Readonly<AntigravityLaunch> | undefined {
    return this.current?.line.antigravityLaunch;
  }

  get pwragentSkillsLoaded(): boolean {
    return this.current?.line.pwragentSkillsLoaded ?? false;
  }

  disableReconnect(): void {
    this.reconnect = false;
  }

  private startConnection(): AcpStdioConnection {
    const { options } = this;
    const line = new AcpLineStdioTransport(options, () => {
      if (this.current?.line !== line) return;
      for (const listener of this.disconnectListeners) listener();
    });
    const preservePromptHandoffs = options.launchDescriptor.backendId === "acp:antigravity";
    let responseBarrier: Promise<void> | undefined;
    const quotaRetryReceivers = new Map<JsonRpcId, (delay: number) => void>();
    let activeOutboundCapture: { method: string; onId: (id: JsonRpcId) => void } | undefined;
    const captureOutboundRequestId = <T>(
      method: string,
      onId: (id: JsonRpcId) => void,
      invoke: () => T,
    ): T => {
      const previous = activeOutboundCapture;
      activeOutboundCapture = { method, onId };
      try {
        return invoke();
      } finally {
        activeOutboundCapture = previous;
      }
    };
    // A response from an asynchronous agent request belongs to the child
    // that sent it, even if a replacement child has already connected.
    const rpc = new JsonRpcConnection(
      line,
      options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
      {
        onMessage: async (event) => {
          if (event.direction === "inbound" && event.envelope.id != null && event.envelope.error?.code === 429) {
            const receive = quotaRetryReceivers.get(event.envelope.id);
            const delay = receive && readAcpRetryDelayMs(event.envelope.error.data);
            if (delay !== undefined) receive?.(delay);
          }
          if (
            activeOutboundCapture
            && event.direction === "outbound"
            && event.envelope.id != null
            && event.envelope.method === activeOutboundCapture.method
          ) {
            const capture = activeOutboundCapture;
            activeOutboundCapture = undefined;
            capture.onId(event.envelope.id);
          }
          if (!preservePromptHandoffs || event.direction !== "inbound") {
            return await line.observe(event);
          }
          const precedingResponse = responseBarrier;
          const isResponse = event.envelope.id != null
            && (Object.hasOwn(event.envelope, "result") || Object.hasOwn(event.envelope, "error"));
          if (!isResponse) {
            if (precedingResponse) await precedingResponse;
            return await line.observe(event);
          }
          const barrier = Promise.withResolvers<void>();
          responseBarrier = barrier.promise;
          try {
            if (precedingResponse) await precedingResponse;
            await line.observe(event);
          } finally {
            // JsonRpcConnection settles the request after its observer runs.
            // Give the client its promise continuations before a later frame
            // can append to the transcript, even in the same stdout read.
            setImmediate(() => {
              if (responseBarrier === barrier.promise) responseBarrier = undefined;
              barrier.resolve();
            });
          }
        },
      },
      {
        logContext: { backend: options.launchDescriptor.backendId },
        logger: getMainLogger("pwragent:json-rpc"),
      },
    );
    rpc.setNotificationHandler((method, params) => {
      if (line.stopped) return;
      if (method === OPENCODE_SESSION_SIGNAL_METHOD && !line.openCodeSessionPluginLoaded) return;
      const normalizedParams = asRecord(params) ?? {};
      for (const listener of this.notificationListeners) {
        listener(method, normalizedParams);
      }
    });
    rpc.setRequestHandler(async (method, params, id) => {
      line.assertOpen();
      if (!this.requestHandler) {
        throw new Error(`ACP request handler unavailable for ${method}`);
      }
      return await this.requestHandler(method, asRecord(params) ?? {}, id);
    });
    return {
      line,
      rpc,
      ready: Promise.resolve().then(() => rpc.connect()),
      quotaRetryReceivers,
      captureOutboundRequestId,
    };
  }

  private async connectToChild(): Promise<AcpStdioConnection> {
    this.assertOpen();
    while (this.current?.line.stopped) {
      const previous = this.current;
      if (!this.reconnect) previous.line.assertOpen();
      await previous.line.close();
      this.assertOpen();
      if (this.current === previous) this.current = undefined;
    }
    const child = this.current ??= this.startConnection();
    await child.ready;
    child.line.assertOpen();
    return child;
  }

  async connect(): Promise<void> {
    await this.connectToChild();
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.current?.line.close();
  }

  async request(
    method: string,
    params?: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<unknown> {
    const { line, rpc, captureOutboundRequestId, quotaRetryReceivers } = await this.connectToChild();
    line.assertOpen();
    if (this.options.launchDescriptor.backendId === "acp:opencode" && method === "session/prompt" && params) {
      params = prepareOpenCodePrompt(params, line.openCodeSessionPluginLoaded);
    }
    let requestId: JsonRpcId | undefined;
    let retryDelay: number | undefined;
    try {
      const pending = captureOutboundRequestId(
        method,
        (id) => {
          requestId = id;
          quotaRetryReceivers.set(id, (delay) => { retryDelay = delay; });
        },
        () => rpc.request(method, params, timeoutMs),
      );
      return await pending;
    } catch (error) {
      if (
        !line.stopped
        && requestId !== undefined
        && error instanceof Error
        && error.message.startsWith("json-rpc timeout:")
      ) {
        void line.notify("$/cancel_request", { requestId }).catch(() => undefined);
      }
      if (retryDelay !== undefined && error instanceof Error) throw new AcpQuotaRpcError(error, retryDelay);
      throw error;
    } finally {
      if (requestId !== undefined) quotaRetryReceivers.delete(requestId);
    }
  }

  async notify(method: string, params?: Record<string, unknown>): Promise<void> {
    const { line } = await this.connectToChild();
    line.assertOpen();
    await line.notify(method, params);
  }

  onNotification(
    listener: (method: string, params: Record<string, unknown>) => void,
  ): () => void {
    this.notificationListeners.add(listener);
    return () => {
      this.notificationListeners.delete(listener);
    };
  }

  onDisconnect(listener: () => void): () => void {
    this.disconnectListeners.add(listener);
    return () => { this.disconnectListeners.delete(listener); };
  }

  onRequest(
    listener: (
      method: string,
      params: Record<string, unknown>,
      id?: JsonRpcId,
    ) => Promise<unknown> | unknown,
  ): () => void {
    this.requestHandler = listener;
    return () => {
      if (this.requestHandler === listener) {
        this.requestHandler = undefined;
      }
    };
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new Error("ACP stdio transport is closed");
    }
  }
}

class AcpLineStdioTransport implements JsonRpcTransport {
  antigravityPlain = false;
  antigravityLaunch?: AntigravityLaunch;
  private probe: AntigravityLaunch["probe"] = "not-requested";
  private probeMs?: number;
  private childProcess: AcpStdioChildProcess | null = null;
  private launchDirectory?: Promise<string>;
  private sandboxGitConfigDirectory?: Promise<string | undefined>;
  private opencodeConfigDirectory?: Promise<string | undefined>;
  /** Whether this process's staged config adds PwrAgent's bundled skills. */
  pwragentSkillsLoaded = false;
  openCodeSessionPluginLoaded = false;
  /** Masks this process's Settings vault values in what it writes to stderr. */
  private providerEnvOverlay?: ResolvedProviderEnvOverlay;
  private messageHandler: (message: string) => void = () => undefined;
  private closeHandler: (error?: Error) => void = () => undefined;
  private failure?: Error;
  private closePromise?: Promise<void>;
  private stopReading?: () => void;
  private readonly outboundObservers = new Set<() => void>();
  private readonly notificationWrites = new Set<(error?: Error | null) => void>();

  constructor(
    private readonly options: AcpStdioJsonRpcTransportOptions,
    private readonly notifyDisconnect: () => void,
  ) {}

  setMessageHandler(handler: (message: string) => void): void {
    this.messageHandler = handler;
  }

  setCloseHandler(handler: (error?: Error) => void): void {
    this.closeHandler = handler;
  }

  get stopped(): boolean {
    return this.failure !== undefined;
  }

  get ownedChild(): ChildProcess | undefined {
    const child = this.childProcess;
    return child instanceof ChildProcess && !this.stopped && !child.killed
      && child.exitCode === null && child.signalCode === null ? child : undefined;
  }

  assertOpen(): void {
    if (this.failure) throw this.failure;
  }

  async connect(): Promise<void> {
    this.assertOpen();
    try {
      await this.launchChild();
      this.assertOpen();
    } catch (error) {
      this.disconnect(asError(error), true);
      await this.closePromise;
      throw error;
    }
  }

  private async launchChild(): Promise<void> {
    const descriptor = normalizeAcpLaunchDescriptor(this.options.launchDescriptor);
    const resolvedBaseEnv = this.options.baseEnv
      ?? await this.options.resolveBaseEnv?.()
      ?? await resolveHostSpawnEnv();
    this.assertOpen();
    const providerEnvOverlay = await this.options.resolveProviderEnvOverlay?.();
    this.assertOpen();
    this.providerEnvOverlay = providerEnvOverlay;
    const builtEnv = buildAcpChildProcessEnv(resolvedBaseEnv, descriptor.env, {
      bundledToolsDirectory: this.options.bundledToolsDirectory,
      platform: this.options.platform,
    });
    const env = providerEnvOverlay
      ? providerEnvOverlay.applyTo(builtEnv, this.options.platform ?? process.platform)
      : builtEnv;
    if (descriptor.backendId !== "acp:antigravity") {
      let launchEnv = env;
      const effectivePlatform = this.options.platform ?? process.platform;
      const openCodeHook = effectivePlatform !== "win32"
        ? this.options.opencodeTokenMiserHook
        : undefined;
      const enforceOpenCodeConfig = this.options.enforceOpenCodeRuntimeConfig === true;
      if (
        descriptor.backendId === "acp:opencode"
        && (enforceOpenCodeConfig || !launchEnv.OPENCODE_CONFIG?.trim())
      ) {
        const staging = Promise.resolve()
          .then(async () => {
            const [resolved, tokenMiserBridge, skillRoots] = await Promise.all([
              this.options.resolveOpenCodeRuntimeConfig
                ? Promise.resolve(this.options.resolveOpenCodeRuntimeConfig())
                : Promise.resolve(undefined),
              openCodeHook
                ? Promise.resolve(openCodeHook.ensureBridgeStarted?.())
                    .then(() => ({
                      envVar: TOKEN_MISER_BRIDGE_DESCRIPTOR_ENV,
                      descriptorPath: openCodeHook.bridgeDescriptorPath,
                    }))
                    .catch((error: unknown) => {
                      acpTransportLog.warn("could not start OpenCode Token Miser bridge", {
                        error: asError(error).message,
                      });
                      return undefined;
                    })
                : Promise.resolve(undefined),
              this.options.resolveOpenCodeSkillRoots
                ? this.options.resolveOpenCodeSkillRoots().catch((error: unknown) => {
                    acpTransportLog.warn("could not write PwrAgent skills for OpenCode", {
                      error: asError(error).message,
                    });
                    return undefined;
                  })
                : Promise.resolve(undefined),
            ]);
            if (enforceOpenCodeConfig && !resolved) {
              throw new Error("Outpost OpenCode requires a staged runtime policy configuration.");
            }
            return await stageOpenCodeRuntimeConfig(resolved, {
              sessionPlugin: !enforceOpenCodeConfig,
              ...(tokenMiserBridge ? { tokenMiserBridge } : {}),
              ...(skillRoots?.length ? { skillRoots } : {}),
            });
          });
        const handledStaging = enforceOpenCodeConfig
          ? staging
          : staging.catch((error: unknown) => {
              acpTransportLog.warn("could not stage OpenCode provider config", {
                error: asError(error).message,
              });
              return undefined;
            });
        this.opencodeConfigDirectory = handledStaging.then((staged) => staged?.directory, () => undefined);
        const stagedConfig = await handledStaging;
        this.assertOpen();
        this.pwragentSkillsLoaded = Boolean(stagedConfig?.skillsLoaded ?? stagedConfig?.skillsPluginPath);
        this.openCodeSessionPluginLoaded = Boolean(stagedConfig?.sessionPluginPath);
        if (stagedConfig) {
          launchEnv = {
            ...launchEnv,
            ...stagedConfig.env,
          };
        }
        if (enforceOpenCodeConfig) {
          launchEnv = {
            ...launchEnv,
            OPENCODE_DISABLE_AUTOUPDATE: "true",
            OPENCODE_DISABLE_MODELS_FETCH: "true",
          };
        }
      }
      this.spawnChild(descriptor, descriptor.command, launchEnv, descriptor.cwd);
      return;
    }
    // Antigravity reads project rules and skills from both the process cwd
    // and the session workspace. A pooled process must start outside every
    // checkout so session/new and session/load determine the project context.
    let cwd = this.options.isolatedLaunchDirectory;
    if (!cwd) {
      this.launchDirectory = createAntigravityLaunchDirectory("pwragent-agy-acp-");
      cwd = await this.launchDirectory;
    }
    this.assertOpen();
    const effectivePlatform = this.options.platform ?? process.platform;
    // Auto mode runs agy's commands in a sandbox that inherits this
    // environment but cannot read the PwrAgent root. A PwrAgent shell or dev
    // profile hands down the bundled Git, whose generated system config lives
    // there, so every sandboxed git command would fail and ask to leave the
    // sandbox. agy uses the operator's Git; their own system config survives.
    // Windows has no such sandbox, and the bundled Git may be its only Git.
    let antigravityEnv = effectivePlatform === "win32" ? env : antigravityGitEnvironment(env);
    if (effectivePlatform !== "win32" && !this.options.isolatedLaunchDirectory) {
      // Antigravity's Auto-mode sandbox reads ~/.gitconfig only, denying included
      // files (such as ~/.gitconfig-work), XDG git config, and symlink targets.
      // Stage a self-contained copy in OS temp space so Git keeps working inside
      // the sandbox without modifying the operator's ~/.gitconfig.
      const staging = stageAntigravitySandboxGitConfig(antigravityEnv).catch((error: unknown) => {
        acpTransportLog.warn("could not stage Antigravity sandbox Git config", {
          error: asError(error).message,
        });
        return undefined;
      });
      this.sandboxGitConfigDirectory = staging.then((staged) => staged?.directory);
      const stagedGitConfig = await staging;
      this.assertOpen();
      if (stagedGitConfig) {
        antigravityEnv = {
          ...antigravityEnv,
          GIT_CONFIG_GLOBAL: stagedGitConfig.configPath,
        };
      }
    }
    if (
      effectivePlatform !== "win32"
      && !this.options.isolatedLaunchDirectory
      && this.options.antigravityTokenMiserHook
    ) {
      const configuredEnv = await prepareAntigravityTokenMiserHook(
        cwd,
        antigravityEnv,
        this.options.antigravityTokenMiserHook,
      );
      if (configuredEnv) {
        antigravityEnv = configuredEnv;
      }
      this.assertOpen();
    }
    if (descriptor.antigravityWorkspaceScoped && await this.launchVerifiedPlainAntigravity(descriptor, antigravityEnv, cwd)) {
      return;
    }
    if (process.platform !== "win32") {
      await spawnWithAntigravityRuntimeHold(
        descriptor.command,
        { env: antigravityEnv, cwd: descriptor.cwd },
        (command, managed) => this.spawnChild(
          descriptor,
          command,
          managed ? { ...antigravityEnv, ...MANAGED_ANTIGRAVITY_ENV } : antigravityEnv,
          cwd,
        ),
        () => this.assertOpen(),
        descriptor.managedAntigravityFallback,
      );
      return;
    }
    const command = path.basename(descriptor.command) === descriptor.command
      ? descriptor.command
      : path.resolve(descriptor.cwd ?? process.cwd(), descriptor.command);
    this.spawnChild(descriptor, command, antigravityEnv, cwd);
  }

  private async launchVerifiedPlainAntigravity(
    descriptor: AcpLaunchDescriptor, env: NodeJS.ProcessEnv, cwd: string,
  ): Promise<boolean> {
    const { command, managedAntigravityFallback } = descriptor;
    this.probe = "unresolved";
    const lookup = { env, cwd: descriptor.cwd };
    const hold = await holdAntigravityExecutable(command, lookup, managedAntigravityFallback);
    try {
      // The POSIX hold resolves the installed binary or its managed replacement.
      const executable = process.platform === "win32"
        ? await resolveAntigravityCommandPath(hold.command, lookup) : hold.command;
      if (!executable || !path.isAbsolute(executable)) return false;
      let original;
      try {
        original = statSync(executable);
      } catch {
        return false;
      }
      const readVersion = this.options.readAntigravityVersion ?? (async (file, directory, launchEnv) =>
        (await execFileAsync(file, ["--version"], {
          cwd: directory, env: launchEnv, timeout: 2000, maxBuffer: 4096, windowsHide: true,
        })).stdout);
      const start = performance.now();
      try {
        const version = await readVersion(executable, cwd, { ...env, ...MANAGED_ANTIGRAVITY_ENV });
        if (!supportsAntigravityWorkspacePool(version.trim())) {
          this.probe = "mismatch";
          return false;
        }
      } catch (error) {
        // Cancellation ends the whole launch. Only verification failures can fall back to a worker.
        if (error instanceof Error && error.name === "AbortError") throw error;
        // execFile kills a timed-out child. Never include its output or command in diagnostics.
        const failure = error as { killed?: boolean; code?: string } | null;
        this.probe = failure?.killed && !failure.code ? "timeout" : "error";
        return false;
      } finally {
        this.probeMs = Math.round(performance.now() - start);
      }
      await spawnWithAntigravityRuntimeHold(
        executable, lookup, (resolved, managed) => {
          // Check the file again at spawn so a concurrent replacement keeps
          // worker mode, even when the replacement uses the same path.
          const current = resolved === executable ? statSync(resolved, { throwIfNoEntry: false }) : undefined;
          this.antigravityPlain = current !== undefined
            && current.dev === original.dev && current.ino === original.ino
            && current.size === original.size && current.ctimeMs === original.ctimeMs;
          this.probe = this.antigravityPlain ? "matched" : "replaced";
          const launch = this.antigravityPlain ? {
            ...descriptor,
            args: descriptor.args.filter((arg) => !isAntigravityWorkerFlag(arg)),
          } : descriptor;
          return this.spawnChild(launch, resolved, managed || this.antigravityPlain
            ? { ...env, ...MANAGED_ANTIGRAVITY_ENV } : env, cwd);
        }, () => this.assertOpen(), managedAntigravityFallback,
      );
      return true;
    } finally {
      hold.release();
    }
  }

  private spawnChild(
    descriptor: AcpLaunchDescriptor,
    command: string,
    env: NodeJS.ProcessEnv,
    cwd: string | undefined,
  ): AcpStdioChildProcess {
    const invocation = createCommandInvocation({
      command,
      args: descriptor.args,
      env,
      platform: this.options.platform,
    });
    const spawnProcess = this.options.spawn ?? spawn;
    acpTransportLog.info("launch ACP agent", {
      backendId: descriptor.backendId,
      command,
      distributionKind: descriptor.distributionKind,
      registryId: descriptor.registryId,
    });

    const child = spawnProcess(invocation.command, invocation.args, {
      stdio: ["pipe", "pipe", "pipe"],
      env,
      cwd,
      detached: process.platform !== "win32",
      windowsVerbatimArguments: invocation.windowsVerbatimArguments,
    });

    this.childProcess = child;
    if (descriptor.backendId === "acp:antigravity") {
      this.antigravityLaunch = {
        mode: descriptor.args.some(isAntigravityWorkerFlag) ? "worker" : "plain",
        probe: this.probe,
        probeMs: this.probeMs,
      };
    }
    const { stdin, stdout, stderr } = child;
    const failPipe = (error: Error): void => this.disconnect(error, true);
    // Keep error listeners through teardown. Streams can emit independently
    // of the child process and even after its close event.
    stdin?.on("error", failPipe);
    stdout?.on("error", failPipe);
    stderr?.on("error", failPipe);
    child.on("error", (error) => this.disconnect(error, child.pid !== undefined));
    if (!stdin || !stdout || !stderr) {
      this.disconnect(new Error("ACP stdio pipes unavailable"), true);
      return child;
    }
    if (this.stopped) return child;

    stdin.on("close", () => {
      if (child.exitCode === null && child.signalCode === null) {
        failPipe(new Error("ACP stdio stdin closed"));
      }
    });
    this.stopReading = readJsonRpcLines(stdout, (line) => {
      if (!this.stopped) this.messageHandler(line);
    });
    let stderrPreview = "";
    let clippedLine = false;
    stderr.setEncoding("utf8").on("data", (text: string) => {
      if (this.stopped) return;
      const combined = stderrPreview + text;
      const cut = combined.length - STDERR_PREVIEW_LIMIT;
      if (cut > 0) {
        clippedLine = combined[cut - 1] !== "\n" && combined[cut - 1] !== "\r";
        stderrPreview = combined.slice(cut);
      } else {
        stderrPreview = combined;
      }
    });
    child.on("close", () => {
      let preview = stderrPreview;
      stderrPreview = "";
      if (this.stopped) return;
      // A vault value cut at the start of the tail can no longer be matched.
      if (clippedLine && this.providerEnvOverlay?.hasSecrets) {
        const end = preview.search(/[\r\n]/);
        preview = end < 0 ? "" : preview.slice(end + 1);
      }
      // Normalize before masking so removing colors cannot reassemble a secret.
      // Only the final diagnostic needs scanning, regardless of pipe read size.
      const plain = stripAnsiControlSequences(preview);
      const masked = this.providerEnvOverlay?.redact(plain) ?? plain;
      this.disconnect(
        unexpectedAcpExitError({
          code: child.exitCode,
          descriptor,
          signal: child.signalCode,
          stderr: redactUrlCredentials(masked).slice(-STDERR_PREVIEW_LIMIT),
        }),
        false,
      );
    });
    return child;
  }

  async close(): Promise<void> {
    this.disconnect(new Error("json-rpc transport closed"), true);
    try {
      await this.closePromise;
    } catch (error) {
      // Retain a timed-out child until the same process-tree liveness check
      // used by termination confirms it has gone.
      if (this.childProcess && isOwnedProcessTreeAlive(this.childProcess)) throw error;
      this.childProcess = null;
      await this.removeLaunchDirectory();
      this.closePromise = undefined;
    }
  }

  async observe(event: JsonRpcObserverEvent): Promise<void> {
    const observer = this.options.observer;
    if (!observer || this.stopped) return;
    try {
      if (event.direction === "inbound") {
        await observer.onMessage(event);
        return;
      }
      const { promise, resolve } = Promise.withResolvers<void>();
      this.outboundObservers.add(resolve);
      try {
        await Promise.race([observer.onMessage(event), promise]);
      } finally {
        this.outboundObservers.delete(resolve);
      }
    } catch (error) {
      getMainLogger("pwragent:json-rpc").error("json-rpc observer failed", {
        backend: this.options.launchDescriptor.backendId,
        direction: event.direction,
        message: event.envelope.method ?? event.envelope.id ?? "message",
        error: asError(error).message,
      });
    }
  }

  async notify(method: string, params?: Record<string, unknown>): Promise<void> {
    const envelope = { jsonrpc: "2.0", method, params: params ?? {} };
    const raw = JSON.stringify(envelope);
    await this.observe({ direction: "outbound", envelope, raw });
    this.assertOpen();
    // The kit's send method is synchronous. Notifications have no reply,
    // so their caller needs the write callback to know if delivery failed.
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    const complete = (error?: Error | null): void => {
      if (!this.notificationWrites.delete(complete)) return;
      if (error) reject(error);
      else resolve();
    };
    this.notificationWrites.add(complete);
    this.send(raw, complete);
    await promise;
  }

  private disconnect(error: Error, reap: boolean): void {
    if (this.stopped) return;
    this.failure = error;
    this.stopReading?.();
    this.stopReading = undefined;
    for (const release of this.outboundObservers) release();
    for (const complete of this.notificationWrites) complete(error);
    // JsonRpcConnection awaits send before attaching to its reply promise.
    // Release paused sends and let them reach that await before rejecting them.
    const flush = new Promise<void>((resolve) => setImmediate(() => {
      this.closeHandler(error);
      resolve();
      this.notifyDisconnect();
    }));
    const cleanup = Promise.resolve().then(async () => {
      const child = this.childProcess;
      if (reap && child) {
        await terminateOwnedProcessTree(child, {
          gracefulTimeoutMs: PROCESS_CLOSE_TIMEOUT_MS,
          forceTimeoutMs: PROCESS_FORCE_CLOSE_TIMEOUT_MS,
        });
      }
      this.childProcess = null;
      await this.removeLaunchDirectory();
    });
    this.closePromise = Promise.all([flush, cleanup]).then(() => undefined);
    void this.closePromise.catch((error: unknown) => {
      acpTransportLog.warn("failed to stop ACP agent", {
        backendId: this.options.launchDescriptor.backendId,
        error: asError(error).message,
      });
    });
  }

  private async removeLaunchDirectory(): Promise<void> {
    const [cwd, stagedGitConfigDir, stagedOpenCodeConfigDir] = await Promise.all([
      this.launchDirectory?.catch(() => undefined),
      this.sandboxGitConfigDirectory?.catch(() => undefined),
      this.opencodeConfigDirectory?.catch(() => undefined),
    ]);
    for (const directory of [cwd, stagedGitConfigDir, stagedOpenCodeConfigDir]) {
      if (directory) {
        await rm(directory, { recursive: true, force: true }).catch((error: unknown) => {
          acpTransportLog.warn("failed to remove ACP launch directory", { error: asError(error).message });
        });
      }
    }
  }

  send(message: string, onWrite?: (error?: Error | null) => void): void {
    if (this.stopped) return;
    const complete = (error?: Error | null): void => {
      if (error) this.disconnect(error, true);
      onWrite?.(error);
    };
    const stdin = this.childProcess?.stdin;
    if (!stdin?.writable) {
      complete(new Error("ACP stdio stdin is not writable"));
      return;
    }
    try {
      stdin.write(`${message}\n`, complete);
    } catch (error) {
      complete(asError(error));
    }
  }
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

function unexpectedAcpExitError(params: {
  code: number | null;
  descriptor: AcpLaunchDescriptor;
  signal: NodeJS.Signals | null;
  stderr: string;
}): Error {
  const agent =
    params.descriptor.registryId === "kimi"
      ? "Kimi"
      : params.descriptor.registryId;
  const exit = params.signal
    ? `signal ${params.signal}`
    : `code ${params.code ?? "unknown"}`;
  const stderr = params.stderr.trim();
  return new Error(
    `${agent} ACP agent exited unexpectedly (${exit})${
      stderr ? `: ${stderr}` : "."
    }`,
  );
}

function stripAnsiControlSequences(value: string): string {
  let output = "";
  for (let index = 0; index < value.length; index += 1) {
    if (value.charCodeAt(index) !== 27 || value[index + 1] !== "[") {
      output += value[index];
      continue;
    }

    index += 2;
    while (index < value.length) {
      const code = value.charCodeAt(index);
      if (code >= 0x40 && code <= 0x7e) {
        break;
      }
      index += 1;
    }
  }
  return output;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
