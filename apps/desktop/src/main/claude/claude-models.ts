import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { query, McpServerStatus, ModelInfo, Options, Query, SDKAssistantMessage, SDKUserMessage, SlashCommand } from "@anthropic-ai/claude-agent-sdk";
import type { ClaudeContextWindowPreference } from "./claude-executable";
import type { ClaudeSkillEvidence } from "./claude-skills";
import { hasClaudeUserModelPicker } from "./claude-gateway";
import { loadClaudeAgentSdk } from "./claude-sdk";
import type { BackendModelOption } from "@pwragent/shared/contracts/backend";
import { getMainLogger } from "../log";
import { redactSecretStringValue } from "../util/redact-mcp-tool-args";

const claudeModelLog = getMainLogger("pwragent:claude-models");

/** Keep discovery and turns on the same unmodified Claude Code harness. */
export function claudeHarnessOptions(
  executable: string,
  env: NodeJS.ProcessEnv,
  owner?: { closing(): boolean; spawned(child: ChildProcess): void },
): Options {
  return {
    pathToClaudeCodeExecutable: executable,
    env,
    systemPrompt: { type: "preset", preset: "claude_code" },
    settingSources: ["user", "project", "local"],
    spawnClaudeCodeProcess: (options) => {
      if (owner?.closing()) throw new Error("Claude metadata query is closed.");
      const scriptRuntime = options.command === "node" || options.command === "bun";
      const child = spawn(scriptRuntime ? process.execPath : options.command, options.args, {
        cwd: options.cwd,
        env: scriptRuntime ? { ...options.env, ELECTRON_RUN_AS_NODE: "1" } : options.env,
        signal: options.signal, stdio: ["pipe", "pipe", "pipe"], windowsHide: true, shell: false,
      });
      owner?.spawned(child);
      return child;
    },
  };
}

/**
 * What Claude Code's start-up model fetch (its "bootstrap") did, read from
 * its debug log. For a gateway sign-in that fetch is the gateway's
 * `GET /v1/models`; for a claude.ai sign-in it is Anthropic's bootstrap.
 * `changed` means Claude Code stored a new model list, which only a fresh
 * initialize reports. `none` means it wrote no bootstrap line at all.
 */
export type ClaudeBootstrapOutcome = "changed" | "unchanged" | "failed" | "skipped" | "pending" | "none";

const BOOTSTRAP_LINE = /\[(?:Bootstrap|gatewayDiscovery)\]/;
const GATEWAY_CUSTOM_OPTION_COUNT = /\[Bootstrap\] Gateway \/v1\/models → (\d+) custom options\s*$/m;

/**
 * Classify Claude Code's debug log. The strings are Claude Code 2.1.330's;
 * a later version that words them differently reads as `pending` or `none`,
 * and discovery then keeps the list it already has.
 */
export function claudeBootstrapOutcome(log: string): ClaudeBootstrapOutcome {
  const lines = log.split(/\r?\n/).filter((line) => line.includes("[Bootstrap]"));
  // A base-URL gateway's discovery writes its own cache beside the bootstrap's.
  if (/\[Bootstrap\] Cache updated|\[gatewayDiscovery\] cached /.test(log)) return "changed";
  if (lines.length === 0) return "none";
  if (lines.some((line) => /Cache unchanged/.test(line))) return "unchanged";
  if (lines.some((line) => /fetch failed|Fetch failed|failed validation/.test(line))) return "failed";
  if (lines.some((line) => /\[Bootstrap\] (?:Skipped|No auth available|Discarding)/.test(line))) return "skipped";
  return "pending";
}

/** Claude Code's bootstrap and gateway-discovery lines, without their timestamps. */
export function claudeBootstrapLogLines(log: string): string[] {
  return log.split(/\r?\n/)
    .filter((line) => BOOTSTRAP_LINE.test(line))
    .map((line) => line.replace(/^\S+\s+\[[A-Z]+\]\s+/, "").slice(0, 300))
    .slice(0, 40);
}

async function readText(file: string): Promise<string> {
  try {
    return await readFile(file, "utf8");
  } catch {
    return "";
  }
}

/**
 * Wait for Claude Code's start-up model fetch to settle. It runs a moment
 * after initialize and gives up on the gateway after 5 seconds; a CLI that
 * logs no bootstrap line soon is not waited on.
 */
async function waitForClaudeBootstrap(
  debugFile: string,
  options: { limitMs: number; quietMs: number; pollMs: number },
  signal?: AbortSignal,
): Promise<{ outcome: ClaudeBootstrapOutcome; log: string }> {
  const start = Date.now();
  for (;;) {
    const log = await readText(debugFile);
    const outcome = claudeBootstrapOutcome(log);
    const waited = Date.now() - start;
    if (outcome !== "pending" && outcome !== "none") return { outcome, log };
    // A cancelled discovery has closed its session; there is nothing to re-read.
    if (signal?.aborted) return { outcome, log };
    if (outcome === "none" && waited >= options.quietMs) return { outcome, log };
    if (waited >= options.limitMs) return { outcome, log };
    await new Promise((resolve) => setTimeout(resolve, options.pollMs));
  }
}

/** What PwrAgent knows about the sign-in a discovery runs under. */
export type ClaudeDiscoveryContext = {
  authMethod?: string;
  gatewayUrl?: string;
};

type ClaudeGatewayPresentation = "grouped" | "sdk-order";

type GatewayModelCheck = { id: string; result: string; detail?: string; name?: string; resolved?: string; returnedIds?: string[] };
type GatewayModelTrace = {
  reason: string;
  sdkProvider?: string;
  initial?: ModelInfo[];
  refreshed?: ModelInfo[];
  refreshError?: string;
  checks: GatewayModelCheck[];
};

/** Read initialization metadata without submitting a prompt or persisting a session. */
export async function discoverClaudeModels(params: {
  executable: string;
  env: NodeJS.ProcessEnv;
  cliVersion?: string;
  signal?: AbortSignal;
  query?: typeof query;
  context?: ClaudeDiscoveryContext;
  /** Publish the automatic SDK lineup while the gateway checks missing releases. */
  onInitialGatewayModels?: (models: BackendModelOption[]) => void;
  /** Receive the raw SDK catalog so turns can keep exact SDK wire IDs. */
  onRawCatalog?: (models: ModelInfo[]) => void;
  /** Default context window preference for marking the default catalog row. */
  defaultContextWindow?: ClaudeContextWindowPreference;
  /** How long to wait for Claude Code's start-up model fetch. */
  bootstrapWait?: { limitMs: number; quietMs: number; pollMs: number };
}): Promise<BackendModelOption[]> {
  const { env, context } = params;
  const gatewayDiscovery = env.CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY;
  // Claude Code reads the variable as a flag: only 1, true, yes and on turn it on.
  const gatewayDiscoveryOn = ["1", "true", "yes", "on"].includes(gatewayDiscovery?.trim().toLowerCase() ?? "");
  const gateway = context?.authMethod === "gateway";
  const deadline = Date.now() + (gateway && gatewayDiscoveryOn ? 60_000 : 25_000);
  claudeModelLog.info("Claude model discovery started", {
    cliVersion: params.cliVersion,
    authMethod: context?.authMethod ?? "unknown",
    ...(context?.gatewayUrl ? {
      configuredGatewayUrl: context.gatewayUrl,
      // Claude Code, not PwrAgent, sends this request with its gateway token.
      expectedModelsRequest: gatewayDiscoveryOn
        ? "GET /v1/models?limit=1000"
        : gatewayDiscovery === undefined
          ? "off (CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY is not set)"
          : `off (CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY=${gatewayDiscovery})`,
    } : {}),
    gatewayModelDiscovery: gatewayDiscovery ?? "unset",
    disable1mContext: env.CLAUDE_CODE_DISABLE_1M_CONTEXT ?? "unset",
  });
  // A private folder (0700) for Claude Code's debug log, removed below. It
  // is made before the query starts, so a cancel cannot fall between them.
  const debugDirectory = mkdtempSync(path.join(os.tmpdir(), "pwragent-claude-models-"));
  const debugFile = path.join(debugDirectory, "claude-debug.log");
  let bootstrap: { outcome: ClaudeBootstrapOutcome; log: string } = { outcome: "none", log: "" };
  let gatewayPresentation: ClaudeGatewayPresentation | undefined = gateway ? "sdk-order" : undefined;
  const trace: GatewayModelTrace = { reason: "initialization incomplete", checks: [] };
  let picker: BackendModelOption[] = [];
  let models: ModelInfo[] = [];
  try {
    models = await readClaudeMetadata({
      ...params,
      // This catalog feeds every project. Project/local availableModels settings
      // belong to actual turns and must not restrict the global model picker.
      settingSources: ["user"],
      debugFile,
      read: async (session) => {
        const initial = await session.supportedModels();
        trace.initial = initial;
        if (gateway && typeof session.accountInfo === "function") {
          // Reads the cached SDK handshake. Keep only the active API provider.
          trace.sdkProvider = (await session.accountInfo().catch(() => undefined))?.apiProvider;
        }
        // A session that cannot initialize again has no newer list to give.
        if (typeof session.reinitialize !== "function") {
          trace.reason = "SDK reinitialize unavailable";
          return initial;
        }
        // supportedModels() answers from the list Claude Code stored last
        // time. Its start-up fetch (the gateway's /v1/models) lands a moment
        // later; when it stores a new list, ask again.
        bootstrap = await waitForClaudeBootstrap(debugFile, params.bootstrapWait ?? {
          limitMs: 6_500, quietMs: 2_500, pollMs: 150,
        }, params.signal);
        if (params.signal?.aborted) return initial;
        if (bootstrap.outcome === "changed" || (gateway && gatewayDiscoveryOn && bootstrap.outcome === "unchanged")) {
          try {
            trace.refreshed = (await session.reinitialize()).models;
          } catch (error) {
            if (bootstrap.outcome !== "unchanged") throw error;
            trace.refreshError = gatewayDiagnosticError(error);
          }
        }
        const catalog = trace.refreshed?.length ? trace.refreshed : initial;
        if (!gateway) return catalog;
        trace.reason = await gatewayLineupReason(session, catalog, env, gatewayDiscoveryOn, bootstrap.log);
        if (trace.reason !== "automatic" || params.signal?.aborted) return catalog;
        gatewayPresentation = "grouped";
        if (params.onInitialGatewayModels) {
          params.onRawCatalog?.(catalog);
          params.onInitialGatewayModels(claudeModelOptions(catalog, {
            source: "gateway-bootstrap", cliVersion: params.cliVersion, bootstrap: bootstrap.outcome, gatewayPresentation,
            defaultContextWindow: params.defaultContextWindow,
          }));
        }
        return await checkMissingGatewayModels(session, catalog, trace, deadline, params.signal);
      },
      timeoutMessage: "Claude model discovery timed out. Check the CLI and try again.",
      deadline,
    });
    if (models.length === 0) throw new Error("Claude returned no available models.");
    params.onRawCatalog?.(models);
    picker = claudeModelOptions(models, {
      source: "discovery", cliVersion: params.cliVersion, bootstrap: bootstrap.outcome,
      gatewayPresentation,
      defaultContextWindow: params.defaultContextWindow,
    });
    return picker;
  } catch (error) {
    if (params.signal?.aborted) {
      claudeModelLog.info("Claude model discovery cancelled", { bootstrap: bootstrap.outcome });
      throw error;
    }
    claudeModelLog.warn("Claude model discovery failed", {
      error: error instanceof Error ? error.message : String(error),
      bootstrap: bootstrap.outcome,
    });
    throw error;
  } finally {
    const log = bootstrap.log || await readText(debugFile);
    const lines = claudeBootstrapLogLines(log);
    const customOptionCount = GATEWAY_CUSTOM_OPTION_COUNT.exec(log)?.[1];
    if (gateway && !params.signal?.aborted && !hasPrimaryOpus55OrNewer(picker, models)) {
      logMissingGatewayOpus(trace, picker, context?.gatewayUrl, log, bootstrap.outcome);
    }
    claudeModelLog.info("Claude Code start-up model fetch", {
      outcome: bootstrap.outcome,
      // Claude Code counts these options after filtering the gateway response.
      ...(context?.authMethod === "gateway" || customOptionCount !== undefined
        ? { rawGatewayModelCount: "unavailable" }
        : {}),
      ...(customOptionCount !== undefined ? { gatewayCustomOptionCount: Number(customOptionCount) } : {}),
      lines: lines.length > 0 ? lines : ["Claude Code logged no bootstrap lines."],
    });
    await rm(debugDirectory, { recursive: true, force: true }).catch(() => {});
  }
}

function hasPrimaryOpus55OrNewer(picker: BackendModelOption[], catalog: ModelInfo[]): boolean {
  const resolved = new Map(catalog.map((model) => [model.value, model.resolvedModel]));
  return picker.some((option) => {
    if (option.other) return false;
    const id = MODEL_ID.exec(option.id) ?? MODEL_ID.exec(resolved.get(option.id) ?? "");
    const release = id ? { family: id[1].toLowerCase(), version: [Number(id[2]), Number(id[3] ?? 0)] }
      : familyVersion(option.label ?? "");
    return release?.family === "opus" && (release.version[0] > 5 || (release.version[0] === 5 && release.version[1] >= 5));
  });
}

function logMissingGatewayOpus(trace: GatewayModelTrace, picker: BackendModelOption[], gatewayUrl: string | undefined,
  log: string, bootstrap: ClaudeBootstrapOutcome): void {
  // setModel can also refuse a model locally. Only the bootstrap reports its
  // actual HTTP fetch. The model switch's HTTP path is from the CLI protocol.
  claudeModelLog.info("Claude gateway primary Opus diagnostic", {
    sdkProvider: trace.sdkProvider ?? "unknown", presentationReason: trace.reason, bootstrap, refreshError: trace.refreshError,
    configuredGatewayUrl: gatewayUrl,
    observedModelsRoute: /\[Bootstrap\] Gateway \/v1\/models/.test(log) ? "/v1/models" : "no fetch reported by CLI",
    ...(trace.checks.length ? { expectedValidationRequest: "POST /v1/messages" } : {}),
    primary: picker.filter((row) => !row.other).map((row) => row.label),
    pickerCount: picker.length, otherCount: picker.filter((row) => row.other).length,
  });
  const stages = [
    ["supportedModels", trace.initial?.map((row) => ({ id: row.value, name: row.displayName, resolved: row.resolvedModel }))],
    ["reinitialize", trace.refreshed?.map((row) => ({ id: row.value, name: row.displayName, resolved: row.resolvedModel }))],
    ["picker", picker.map((row) => ({ id: row.id, name: row.label, placement: row.other ? "other" : "primary" }))],
  ] as const;
  for (const [stage, rows] of stages) {
    if (!rows) continue;
    for (let offset = 0; offset < rows.length; offset += 16) {
      claudeModelLog.info("Claude gateway diagnostic rows", { stage, offset, total: rows.length, rows: rows.slice(offset, offset + 16) });
    }
  }
  if (trace.checks.length) claudeModelLog.info("Claude gateway model switch results", { checks: trace.checks });
}

async function gatewayLineupReason(
  session: Query, catalog: ModelInfo[], env: NodeJS.ProcessEnv, discoveryOn: boolean, bootstrapLog: string,
): Promise<string> {
  if (!discoveryOn) return "gateway discovery disabled";
  if (!GATEWAY_CUSTOM_OPTION_COUNT.test(bootstrapLog)) return "no successful gateway model list reported";
  if (typeof session.applyFlagSettings !== "function") return "SDK picker override unavailable";
  if (await hasClaudeUserModelPicker(env)) return "user-configured picker";
  const row = catalog.find(({ value }) => value !== "default");
  if (!row) return "only the default row was reported";
  const label = row.displayName === "PwrAgent gateway lineup check"
    ? "PwrAgent gateway picker check"
    : "PwrAgent gateway lineup check";
  try {
    // Managed lineups outrank transient flags. Relabel one existing row to
    // check that precedence. This row is never published.
    await session.applyFlagSettings({
      modelPicker: { replaceBuiltInOptions: true, options: [{ model: row.value, label }] },
    });
    const { models } = await session.reinitialize();
    return models.some((model) => model.value === row.value && model.displayName === label)
      ? "automatic" : "SDK kept its configured lineup";
  } catch (error) {
    return `SDK picker override failed: ${gatewayDiagnosticError(error)}`;
  }
}

function gatewayDiagnosticError(error: unknown): string {
  return redactSecretStringValue(error instanceof Error ? error.message : String(error)).slice(0, 200);
}

// The interactive bootstrap drops recognized non-Fable IDs. The Messages
// SDK names the public releases in its Model union. A new release or dated ID in
// these families makes this table fail typecheck until discovery covers it.
type GatewayFamily = "opus" | "sonnet" | "haiku";
type GatewayRelease = Extract<SDKAssistantMessage["message"]["model"], `claude-${GatewayFamily}-${string}`>;
const SDK_GATEWAY_RELEASES = {
  "claude-opus-5-5": true, "claude-haiku-5-5": true, "claude-sonnet-5-5": true,
  "claude-opus-5": true, "claude-opus-4-8": true, "claude-opus-4-7": true,
  "claude-opus-4-6": true, "claude-sonnet-5": true, "claude-sonnet-4-6": true,
  "claude-haiku-4-5": true, "claude-haiku-4-5-20251001": true,
  "claude-sonnet-4-5": true, "claude-sonnet-4-5-20250929": true,
  "claude-opus-4-5": true, "claude-opus-4-5-20251101": true,
} satisfies Record<GatewayRelease, true>;
// Releases the bundled CLI serves before the Messages SDK names them. An entry
// stops compiling once the SDK's Model union has it; then move it above.
type NewerGatewayRelease = Exclude<"claude-opus-5-6" | "claude-sonnet-5-6", GatewayRelease>;
const NEWER_GATEWAY_RELEASES: readonly NewerGatewayRelease[] = ["claude-opus-5-6", "claude-sonnet-5-6"];
// Releases newer than the SDK go first, so the validation deadline cuts off
// older ones before them.
const GATEWAY_RELEASES = [...NEWER_GATEWAY_RELEASES, ...Object.keys(SDK_GATEWAY_RELEASES)];

/** Let the signed-in CLI validate each missing wire ID before using its selected row. */
async function checkMissingGatewayModels(
  session: Query, catalog: ModelInfo[], trace: GatewayModelTrace, deadline: number, signal?: AbortSignal,
): Promise<ModelInfo[]> {
  if (typeof session.setModel !== "function") {
    trace.reason = "SDK setModel unavailable";
    return catalog;
  }
  const releaseOf = (id: string) => id.replace(ONE_MILLION, "").replace(/-\d{8}$/, "");
  const represented = new Set(catalog.filter((model) => model.value !== "default")
    .flatMap((model) => [model.value, model.resolvedModel ?? model.value])
    .map(releaseOf));
  const missing = GATEWAY_RELEASES.filter((id) => !represented.has(releaseOf(id)));
  // Leave time to return confirmed rows before the metadata session is closed.
  const validationDeadline = Math.min(Date.now() + 45_000, deadline - 1_000);
  const verified: ModelInfo[] = [];
  let stopped = false;
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const check = async () => {
    for (const id of missing) {
      if (Date.now() >= validationDeadline) { timedOut = true; return; }
      if (represented.has(releaseOf(id))) continue;
      if (stopped || signal?.aborted) return;
      const check: GatewayModelCheck = { id, result: "awaiting setModel" };
      trace.checks.push(check);
      try {
        // Adding the candidate to modelPicker here would let the CLI accept
        // it locally. A plain model switch validates it through the gateway.
        await session.setModel(id);
        if (stopped || signal?.aborted) return;
        check.result = "awaiting reinitialize";
        const { models } = await session.reinitialize();
        if (stopped || signal?.aborted) return;
        const selected = models.find((row) => row.value === id);
        if (selected) {
          verified.push(selected);
          represented.add(releaseOf(id));
          check.result = "confirmed";
          check.name = selected.displayName;
          check.resolved = selected.resolvedModel;
        } else {
          check.result = "selected ID missing from reinitialize";
          check.returnedIds = models.map((row) => row.value);
        }
      } catch (error) {
        if (stopped || signal?.aborted) return;
        check.result = check.result === "awaiting setModel" ? "setModel rejected" : "reinitialize failed";
        check.detail = gatewayDiagnosticError(error);
      }
    }
  };
  try {
    await Promise.race([check(), new Promise<void>((resolve) => {
      timer = setTimeout(() => { timedOut = true; resolve(); }, Math.max(0, validationDeadline - Date.now()));
    })]);
  } finally {
    stopped = true;
    clearTimeout(timer);
  }
  claudeModelLog.info("Claude gateway model validation finished", {
    sdkModelCount: catalog.length, missingCandidateCount: missing.length, attemptedCount: trace.checks.length,
    confirmedModelIds: verified.map((row) => row.value), timedOut,
  });
  return [...catalog, ...verified];
}

/**
 * A folder's slash commands and Claude's skill listing, read through one
 * session that receives no prompt. The listing names each skill's file, which
 * is how the commands that are skills are told apart.
 */
export async function readClaudeCatalog(params: {
  executable: string;
  env: NodeJS.ProcessEnv;
  cwd: string;
  query?: typeof query;
}): Promise<{ commands: SlashCommand[]; skills: ClaudeSkillEvidence[] }> {
  return await readClaudeMetadata({
    ...params,
    // Without the Skill tool, Claude's context listing names no skills.
    tools: ["Skill"],
    read: async (session) => {
      const [commands, context] = await Promise.all([
        session.supportedCommands(),
        // Summary detail answers locally, without token-count requests.
        session.getContextUsage({ detail: "summary" }).catch((error: unknown) => {
          claudeModelLog.warn("Claude did not list its skills; using the skill folders alone", {
            cwd: params.cwd, error: error instanceof Error ? error.message : String(error),
          });
          return undefined;
        }),
      ]);
      return { commands, skills: context?.skills?.skillFrontmatter ?? [] };
    },
    timeoutMessage: "Claude command discovery timed out.",
  });
}

/**
 * The MCP servers Claude Code loads from its own settings, `.mcp.json` and
 * plugins for a folder, read through a session that receives no prompt.
 * Servers still connecting are polled until they settle or the wait ends.
 */
export async function readClaudeMcpServerStatus(params: {
  executable: string;
  env: NodeJS.ProcessEnv;
  cwd: string;
  query?: typeof query;
  settleMs?: number;
}): Promise<McpServerStatus[]> {
  const settleMs = params.settleMs ?? 10_000;
  return await readClaudeMetadata({
    ...params,
    loadMcpServers: true,
    read: async (session) => {
      const deadline = Date.now() + settleMs;
      let servers = await session.mcpServerStatus();
      while (servers.some((server) => server.status === "pending") && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 250));
        servers = await session.mcpServerStatus();
      }
      return servers;
    },
    timeoutMessage: "Claude MCP discovery timed out.",
    timeoutMs: settleMs + 10_000,
  });
}

/**
 * Open a Claude session that never receives a prompt, read what its
 * initialize handshake reports, and close it. No turn runs and nothing is
 * persisted.
 */
export async function readClaudeMetadata<T>(params: {
  executable: string;
  env: NodeJS.ProcessEnv;
  cwd?: string;
  settingSources?: Options["settingSources"];
  /** Connect the MCP servers Claude Code's own config names. */
  loadMcpServers?: boolean;
  /** Tools to load; none by default. The session gets no prompt, so none runs. */
  tools?: string[];
  query?: typeof query;
  read: (session: Query) => Promise<T>;
  timeoutMessage: string;
  deadline?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Claude Code writes its debug log here. */
  debugFile?: string;
}): Promise<T> {
  params.signal?.throwIfAborted();
  const startQuery = params.query ?? (await loadClaudeAgentSdk()).query;
  params.signal?.throwIfAborted();
  const controller = new AbortController();
  let release!: () => void;
  const finished = new Promise<void>((resolve) => { release = resolve; });
  async function* prompt(): AsyncGenerator<SDKUserMessage> {
    await finished;
    yield* [];
  }
  let session: Query | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const children: Promise<void>[] = [];
  let closing = false;
  let onAbort: (() => void) | undefined;
  try {
    const cancelled = new Promise<never>((_resolve, reject) => {
      onAbort = () => {
        // The SDK gives the CLI stdin EOF and its graceful shutdown window
        // before aborting the signal forwarded to spawn().
        controller.abort();
        reject(params.signal!.reason);
      };
      params.signal?.addEventListener("abort", onAbort, { once: true });
    });
    session = startQuery({
      prompt: prompt(),
      options: {
        ...claudeHarnessOptions(params.executable, params.env, {
          closing: () => closing,
          spawned: (child) => {
            children.push(new Promise((resolve) => child.once("close", () => resolve())));
          },
        }),
        ...(params.cwd ? { cwd: params.cwd } : {}),
        ...(params.settingSources ? { settingSources: params.settingSources } : {}),
        ...(params.debugFile ? { debugFile: params.debugFile } : {}),
        abortController: controller,
        persistSession: false,
        // Metadata reads need no tools, and MCP connections only when the
        // read is about them.
        tools: params.tools ?? [],
        ...(params.loadMcpServers ? {} : { strictMcpConfig: true, mcpServers: {} }),
      },
    });
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new Error(params.timeoutMessage));
      }, params.deadline === undefined ? params.timeoutMs ?? 15_000 : Math.max(0, params.deadline - Date.now()));
    });
    return await Promise.race([params.read(session), timeout, cancelled]);
  } finally {
    closing = true;
    if (onAbort) params.signal?.removeEventListener("abort", onAbort);
    clearTimeout(timer);
    release();
    try {
      session?.close();
    } finally {
      // Query.close() only requests transport shutdown. Its process and
      // stdio must be closed before metadata discovery releases its owner.
      await Promise.all(children);
    }
  }
}

function familyVersion(label: string): { family: string; version: number[] } | undefined {
  const match = /^(?:Claude\s+)?(.+?)\s+(\d+(?:\.\d+)*)(?:\s|$)/i.exec(label);
  return match ? { family: match[1].toLowerCase(), version: match[2].split(".").map(Number) } : undefined;
}

const MODEL_ID = /^claude-([a-z]+)-(\d{1,3})(?:-(\d{1,3}))?(?:-\d{8})?(\[\d+[mk]\])?$/i;

function contextSuffix(model: ModelInfo): string {
  const context = /\[(\d+[mk])\]$/i.exec(model.value) ?? /\[(\d+[mk])\]$/i.exec(model.resolvedModel ?? "");
  return context ? ` (${context[1].toUpperCase()} context)` : "";
}

function withResolvedVersion(model: ModelInfo): ModelInfo {
  // A gateway's /v1/models may give no display name, so Claude Code shows
  // the raw id ("claude-opus-4-7"). Name it the way Claude names its models.
  const raw = MODEL_ID.exec(model.displayName.trim());
  if (raw) {
    const family = raw[1][0].toUpperCase() + raw[1].slice(1).toLowerCase();
    const version = raw[3] ? `${raw[2]}.${raw[3]}` : raw[2];
    return { ...model, displayName: `${family} ${version}${contextSuffix(model)}` };
  }
  // Some initialize handshakes return only generic display names even though
  // they resolve each alias to a versioned model. Keep the selectable alias and
  // any explicit/custom label; enrich only a bare family name we can identify.
  const match = MODEL_ID.exec(model.resolvedModel ?? model.value);
  if (!match || model.displayName.replace(/^Claude\s+/i, "").toLowerCase() !== match[1].toLowerCase()) return model;
  const version = match[3] ? `${match[2]}.${match[3]}` : match[2];
  return { ...model, displayName: `${model.displayName} ${version}${contextSuffix(model)}` };
}

const ONE_MILLION = /\[1m\]$/i;
/**
 * PwrAgent's id for an explicit standard (200k) window: `X[200k]`. Claude Code
 * has no such suffix, so it never reaches the wire. A bare `X` is not a 200k
 * choice: it runs the Default context window, as every saved id did before
 * the picker offered both windows.
 */
const STANDARD_SUFFIX = "[200k]";
const STANDARD = /\[200k\]$/i;
const CONTEXT_LABEL_SUFFIX = /\s*\(1M context\)\s*$/i;
const ALREADY_ONE_MILLION_LABEL = /(?:\(1m\s+context\)|\b1m)\s*$/i;
const STANDARD_CONTEXT_WINDOW = 200_000;
const ONE_MILLION_CONTEXT_WINDOW = 1_000_000;
const GATEWAY_PRIMARY_FAMILIES = ["opus", "fable", "sonnet", "haiku"];

function modelFamilyRelease(modelId: string, resolvedModel?: string, displayName?: string): { family: string; version: number[] } | undefined {
  const idMatch = MODEL_ID.exec(resolvedModel ?? modelId) ?? MODEL_ID.exec(modelId);
  if (idMatch) {
    return {
      family: idMatch[1].toLowerCase(),
      version: [Number(idMatch[2]), ...(idMatch[3] ? [Number(idMatch[3])] : [])],
    };
  }
  return displayName ? familyVersion(displayName) : undefined;
}

function versionAtLeast(version: number[], major: number, minor = 0): boolean {
  const vMajor = version[0] ?? 0;
  const vMinor = version[1] ?? 0;
  return vMajor > major || (vMajor === major && vMinor >= minor);
}

/**
 * Models that run a 1M context window natively in Claude Code when
 * `CLAUDE_CODE_DISABLE_1M_CONTEXT` is unset, and drop to 200k when it is set.
 */
export function isNativeClaude1mModel(modelId: string, resolvedModel?: string, displayName?: string): boolean {
  const release = modelFamilyRelease(modelId.replace(ONE_MILLION, ""), resolvedModel?.replace(ONE_MILLION, ""), displayName);
  if (!release) return false;
  if (release.family === "opus") return versionAtLeast(release.version, 4, 7);
  if (release.family === "fable") return versionAtLeast(release.version, 5, 0);
  if (release.family === "sonnet") return versionAtLeast(release.version, 5, 0);
  return false;
}

/**
 * Models that support a 1M context window in Claude Code, either natively
 * (Opus 4.7+, Fable 5+, Sonnet 5+) or via the `[1m]` suffix (Opus 4.6, Sonnet 4.6),
 * or when Claude Code's own model description advertises 1M context.
 */
export function supportsClaude1mContext(model: Pick<ModelInfo, "value" | "resolvedModel" | "displayName" | "description">): boolean {
  if (
    model.value === "default"
    || ONE_MILLION.test(model.value)
    || ONE_MILLION.test(model.resolvedModel ?? "")
    || ALREADY_ONE_MILLION_LABEL.test(model.displayName.trim())
  ) {
    return false;
  }
  if (/\b1m\b/i.test(model.description ?? "")) return true;
  if (isNativeClaude1mModel(model.value, model.resolvedModel, model.displayName)) return true;
  const release = modelFamilyRelease(model.value, model.resolvedModel, model.displayName);
  if (!release) return false;
  return (release.family === "opus" || release.family === "sonnet") && versionAtLeast(release.version, 4, 6);
}

/**
 * Translate a PwrAgent Claude model choice into the wire model ID and
 * `CLAUDE_CODE_DISABLE_1M_CONTEXT` preference Claude Code needs for a turn.
 *
 * - `undefined`, `"default"` and a bare `X` inherit the operator's Default
 *   context window, so threads saved before the picker offered both windows
 *   keep running the window they always ran.
 * - `X[1m]` always runs with 1M enabled; native-1M models send their base wire
 *   ID (`X`) unless the SDK catalog literally advertised `X[1m]`.
 * - `X[200k]` sends `X` and runs at 200k (`standard`).
 */
export function resolveClaudeWireModel(
  modelId: string | undefined,
  options: {
    sdkCatalogIds?: ReadonlySet<string>;
    /** Lowercase SDK `value` → `resolvedModel`, so aliases like `opus` check their target release. */
    sdkCatalogResolutions?: ReadonlyMap<string, string | undefined>;
    defaultContextWindow?: ClaudeContextWindowPreference;
  } = {},
): { wireModel: string | undefined; contextWindow: ClaudeContextWindowPreference } {
  const defaultWindow = options.defaultContextWindow ?? "1m";
  if (!modelId || modelId === "default") {
    return { wireModel: modelId, contextWindow: defaultWindow };
  }
  const hasSdkId = (candidate: string): boolean => {
    if (options.sdkCatalogResolutions?.has(candidate.toLowerCase())) return true;
    if (!options.sdkCatalogIds) return false;
    if (options.sdkCatalogIds.has(candidate)) return true;
    const lower = candidate.toLowerCase();
    for (const entry of options.sdkCatalogIds) {
      if (entry.toLowerCase() === lower) return true;
    }
    return false;
  };
  if (ONE_MILLION.test(modelId)) {
    const baseId = modelId.replace(ONE_MILLION, "");
    const normalized1m = `${baseId}[1m]`;
    const sdkHas1m = hasSdkId(normalized1m);
    const resolvedBase = options.sdkCatalogResolutions?.get(baseId.toLowerCase());
    // Strip `[1m]` only for native-1M releases (Opus 4.7+, Fable 5+, Sonnet 5+).
    // Opt-in 1M models (Opus 4.6, Sonnet 4.6) require `[1m]` on the wire even
    // when gateway validation only recorded their base ID.
    const useBase = !sdkHas1m && isNativeClaude1mModel(baseId, resolvedBase);
    return { wireModel: useBase ? baseId : normalized1m, contextWindow: "1m" };
  }
  if (STANDARD.test(modelId)) {
    return { wireModel: modelId.replace(STANDARD, ""), contextWindow: "standard" };
  }
  return { wireModel: modelId, contextWindow: defaultWindow };
}

/**
 * Re-apply the operator's Default context window to an already-discovered
 * catalog without re-running Claude Code discovery or billed gateway probes.
 */
export function applyClaudeDefaultContextWindow(
  models: readonly BackendModelOption[],
  defaultContextWindow: ClaudeContextWindowPreference,
): BackendModelOption[] {
  const byLowerId = new Map(models.map((option) => [option.id.toLowerCase(), option] as const));
  let changed = false;
  const next = models.map((option) => {
    const is1m = ONE_MILLION.test(option.id);
    if (!is1m && !STANDARD.test(option.id)) return option;
    const counterpartId = is1m
      ? `${option.id.replace(ONE_MILLION, "")}${STANDARD_SUFFIX}`.toLowerCase()
      : `${option.id.replace(STANDARD, "")}[1m]`.toLowerCase();
    const counterpart = byLowerId.get(counterpartId);
    if (!counterpart) return option;
    const isDefaultVariant = is1m ? defaultContextWindow === "1m" : defaultContextWindow === "standard";
    const pairIsDefault = Boolean(option.current || counterpart.current);
    const current = pairIsDefault ? isDefaultVariant : option.current;
    if (option.current === current && Boolean(option.defaultContextVariant) === isDefaultVariant) return option;
    changed = true;
    const updated: BackendModelOption = { ...option, ...(current !== undefined ? { current } : {}) };
    if (isDefaultVariant) updated.defaultContextVariant = true;
    else delete updated.defaultContextVariant;
    return updated;
  });
  return changed ? next : [...models];
}

type ExpandedClaudeModel = {
  model: ModelInfo;
  contextWindow?: number;
  has1mSibling?: boolean;
  is1mVariant?: boolean;
};

/**
 * Expose paired standard (200k) and 1M rows for every 1M-capable Claude model.
 * SDK-provided `X` / `X[1m]` pairs stay adjacent with consistent `Name` and
 * `Name 1M` labels; native-1M models without an SDK `[1m]` row gain a paired
 * `X[1m]` row so operators and agents can choose 200k or 1M per thread.
 * `claudeModelOptions` lists a standard row with a 1M sibling as `X[200k]`.
 */
export function expandClaudeContextVariants(catalog: ModelInfo[]): ExpandedClaudeModel[] {
  const standardByBase = new Map<string, ModelInfo>();
  const variantByBase = new Map<string, ModelInfo>();
  const seenValues = new Set<string>();
  const deduped: ModelInfo[] = [];
  for (const model of catalog) {
    const key = model.value.toLowerCase();
    if (seenValues.has(key)) continue;
    seenValues.add(key);
    deduped.push(model);
    if (ONE_MILLION.test(model.value)) {
      const base = model.value.replace(ONE_MILLION, "").toLowerCase();
      if (!variantByBase.has(base)) variantByBase.set(base, model);
    } else if (!standardByBase.has(key)) {
      standardByBase.set(key, model);
    }
  }
  const expanded: ExpandedClaudeModel[] = [];
  for (const model of deduped) {
    if (ONE_MILLION.test(model.value)) {
      const base = model.value.replace(ONE_MILLION, "").toLowerCase();
      if (standardByBase.has(base)) continue;
      expanded.push({ model, contextWindow: ONE_MILLION_CONTEXT_WINDOW, is1mVariant: true });
      continue;
    }
    const base = model.value.toLowerCase();
    const explicitVariant = variantByBase.get(base);
    if (explicitVariant) {
      const baseLabel = model.displayName.replace(CONTEXT_LABEL_SUFFIX, "").replace(/\s+1m$/i, "");
      expanded.push({ model, contextWindow: STANDARD_CONTEXT_WINDOW, has1mSibling: true });
      expanded.push({
        model: { ...explicitVariant, displayName: `${baseLabel} 1M` },
        contextWindow: ONE_MILLION_CONTEXT_WINDOW,
        is1mVariant: true,
      });
      continue;
    }
    if (supportsClaude1mContext(model)) {
      const baseLabel = model.displayName.replace(CONTEXT_LABEL_SUFFIX, "");
      expanded.push({ model, contextWindow: STANDARD_CONTEXT_WINDOW, has1mSibling: true });
      expanded.push({
        model: { ...model, value: `${model.value}[1m]`, displayName: `${baseLabel} 1M` },
        contextWindow: ONE_MILLION_CONTEXT_WINDOW,
        is1mVariant: true,
      });
      continue;
    }
    const isAlready1m = ONE_MILLION.test(model.resolvedModel ?? "") || ALREADY_ONE_MILLION_LABEL.test(model.displayName.trim());
    expanded.push({
      model,
      ...(isAlready1m ? { contextWindow: ONE_MILLION_CONTEXT_WINDOW, is1mVariant: true } : {}),
    });
  }
  return expanded;
}

function sameVersion(left: number[], right: number[]): boolean {
  const length = Math.max(left.length, right.length);
  for (let index = 0; index < length; index++) {
    if ((left[index] ?? 0) !== (right[index] ?? 0)) return false;
  }
  return true;
}

/** Keep curated lineups intact and group the newest versions in automatic catalogs. */
export function claudeModelOptions(catalog: ModelInfo[], diagnostics?: {
  source: "discovery" | "gateway-bootstrap" | "session";
  cliVersion?: string;
  bootstrap?: ClaudeBootstrapOutcome;
  gatewayPresentation?: ClaudeGatewayPresentation;
  defaultContextWindow?: ClaudeContextWindowPreference;
}): BackendModelOption[] {
  const preserveSdkOrder = diagnostics?.gatewayPresentation === "sdk-order";
  const defaultWindow = diagnostics?.defaultContextWindow ?? "1m";
  const defaultModel = catalog.find((model) => model.value === "default");
  const defaultResolvedBase = defaultModel?.resolvedModel?.replace(ONE_MILLION, "").toLowerCase();
  const duplicateDefault = !preserveSdkOrder && Boolean(defaultResolvedBase
    && catalog.some((other) => other !== defaultModel
      && other.resolvedModel?.replace(ONE_MILLION, "").toLowerCase() === defaultResolvedBase));
  const candidates = preserveSdkOrder
    ? catalog
    : catalog.filter((model) => !duplicateDefault || model !== defaultModel).map(withResolvedVersion);
  const sdk1mBases = new Set(candidates.filter((model) => ONE_MILLION.test(model.value))
    .map((model) => model.value.replace(ONE_MILLION, "").toLowerCase()));
  const models: ExpandedClaudeModel[] = preserveSdkOrder
    ? candidates.map((model) => ({
      model,
      ...(ONE_MILLION.test(model.value)
        ? { contextWindow: ONE_MILLION_CONTEXT_WINDOW, is1mVariant: true }
        : sdk1mBases.has(model.value.toLowerCase())
          ? { contextWindow: STANDARD_CONTEXT_WINDOW, has1mSibling: true }
          : {}),
    }))
    : expandClaudeContextVariants(candidates);
  const pairedBases = new Set(models.filter((entry) => entry.has1mSibling).map((entry) => entry.model.value.toLowerCase()));
  const newest = new Map<string, number[]>();
  for (const { model } of models) {
    const parsed = preserveSdkOrder ? undefined : familyVersion(model.displayName);
    if (!parsed) continue;
    const current = newest.get(parsed.family);
    const difference = current
      ? Array.from({ length: Math.max(parsed.version.length, current.length) }, (_, index) =>
          (parsed.version[index] ?? 0) - (current[index] ?? 0)).find((value) => value !== 0) ?? 0
      : 1;
    if (difference > 0) newest.set(parsed.family, parsed.version);
  }
  const gateway = diagnostics?.gatewayPresentation === "grouped";
  const gatewayPrimary: BackendModelOption[][] = GATEWAY_PRIMARY_FAMILIES.map(() => []);
  const options: BackendModelOption[] = [];
  for (const { model, contextWindow, has1mSibling, is1mVariant } of models) {
    const parsed = preserveSdkOrder ? undefined : familyVersion(model.displayName);
    const gatewayFamilyIndex = gateway && parsed ? GATEWAY_PRIMARY_FAMILIES.indexOf(parsed.family) : -1;
    const newestVersion = parsed ? newest.get(parsed.family) : undefined;
    const other = (parsed && newestVersion !== undefined && !sameVersion(parsed.version, newestVersion))
      || (gateway && model.value !== "default" && gatewayFamilyIndex === -1);
    const modelResolvedBase = model.resolvedModel?.replace(ONE_MILLION, "").toLowerCase();
    const matchesDefault = model.value === "default"
      || Boolean(defaultResolvedBase && (
        has1mSibling || is1mVariant
          ? modelResolvedBase === defaultResolvedBase
          : model.resolvedModel === defaultModel?.resolvedModel
      ));
    const current = matchesDefault && (
      has1mSibling ? defaultWindow === "standard"
        : is1mVariant ? defaultWindow === "1m"
          : true
    );
    // Of a 200k/1M pair, the row the Default context window runs is the one a
    // saved bare id selects.
    const defaultContextVariant = has1mSibling ? defaultWindow === "standard"
      : is1mVariant && pairedBases.has(model.value.replace(ONE_MILLION, "").toLowerCase())
        ? defaultWindow === "1m"
        : false;
    const option: BackendModelOption = {
      id: has1mSibling ? `${model.value}${STANDARD_SUFFIX}` : model.value,
      label: gatewayFamilyIndex >= 0 ? model.displayName.replace(/^Claude\s+/i, "") : model.displayName,
      current,
      ...(defaultContextVariant ? { defaultContextVariant: true } : {}),
      ...(contextWindow !== undefined ? { contextWindow } : {}),
      ...(other ? { other: true } : {}),
      supportsReasoning: model.supportsEffort === true,
      // An untouched picker must preserve the CLI's per-model effort setting.
      ...(model.supportsEffort ? { defaultReasoningEffort: "default" } : {}),
      reasoningEfforts: model.supportsEffort ? ["default", ...model.supportedEffortLevels ?? []] : [],
      supportsImage: true,
    };
    if (!other && gatewayFamilyIndex >= 0) gatewayPrimary[gatewayFamilyIndex].push(option);
    else options.push(option);
  }
  const firstModelIndex = options[0]?.id === "default" ? 1 : 0;
  options.splice(firstModelIndex, 0, ...gatewayPrimary.flat());
  if (diagnostics) {
    // Use the SDK's identifiers and omit display names supplied by the gateway.
    const loggedModels = catalog.slice(0, 60);
    claudeModelLog.info("Claude model catalog received", {
      source: diagnostics.source,
      cliVersion: diagnostics.cliVersion,
      ...(diagnostics.bootstrap ? { bootstrap: diagnostics.bootstrap } : {}),
      modelCount: catalog.length,
      gatewayPresentation: diagnostics.gatewayPresentation,
      pickerModelCount: options.length,
      otherModelCount: options.filter((option) => option.other).length,
      duplicateDefaultCount: catalog.length - candidates.length,
      addedContextVariantCount: Math.max(0, options.length - candidates.length),
      modelIds: loggedModels.map((model) => model.value.slice(0, 120)),
      modelResolutions: loggedModels.flatMap(({ value, resolvedModel }) => resolvedModel && resolvedModel !== value
        ? [`${value.slice(0, 120)}=${resolvedModel.slice(0, 120)}`]
        : []),
    });
  }
  return options;
}
