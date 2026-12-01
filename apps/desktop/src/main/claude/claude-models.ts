import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { query, McpServerStatus, ModelInfo, Options, Query, SDKAssistantMessage, SDKUserMessage, SlashCommand } from "@anthropic-ai/claude-agent-sdk";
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
          params.onInitialGatewayModels(claudeModelOptions(catalog, {
            source: "gateway-bootstrap", cliVersion: params.cliVersion, bootstrap: bootstrap.outcome, gatewayPresentation,
          }));
        }
        return await checkMissingGatewayModels(session, catalog, trace, deadline, params.signal);
      },
      timeoutMessage: "Claude model discovery timed out. Check the CLI and try again.",
      deadline,
    });
    if (models.length === 0) throw new Error("Claude returned no available models.");
    picker = claudeModelOptions(models, {
      source: "discovery", cliVersion: params.cliVersion, bootstrap: bootstrap.outcome,
      gatewayPresentation,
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
const GATEWAY_RELEASES = {
  "claude-opus-5-5": true, "claude-haiku-5-5": true, "claude-sonnet-5-5": true,
  "claude-opus-5": true, "claude-opus-4-8": true, "claude-opus-4-7": true,
  "claude-opus-4-6": true, "claude-sonnet-5": true, "claude-sonnet-4-6": true,
  "claude-haiku-4-5": true, "claude-haiku-4-5-20251001": true,
  "claude-sonnet-4-5": true, "claude-sonnet-4-5-20250929": true,
  "claude-opus-4-5": true, "claude-opus-4-5-20251101": true,
} satisfies Record<GatewayRelease, true>;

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
  const missing = Object.keys(GATEWAY_RELEASES).filter((id) => !represented.has(releaseOf(id)));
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
        session.getContextUsage({ detail: "summary" }).catch(() => undefined),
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
const GATEWAY_PRIMARY_FAMILIES = ["opus", "fable", "sonnet", "haiku"];

/**
 * Claude Code lists a model and its `[1m]` variant as two rows ("Sonnet 4.6"
 * and "Sonnet 4.6 (1M context)", values `X` and `X[1m]`). PwrAgent shows the
 * model once, where its standard row was, running the 1M variant: the window
 * Claude Code itself defaults to for every model that has one. Operators who
 * want the standard window choose it in Claude settings, which makes Claude
 * Code drop the `[1m]` rows itself. Only that value pair merges; a row with
 * its own name or id stays as it is.
 */
export function mergeClaudeContextVariants(catalog: ModelInfo[]): ModelInfo[] {
  const byValue = new Map(catalog.map((model) => [model.value.toLowerCase(), model] as const));
  const replacement = new Map<ModelInfo, ModelInfo>();
  const dropped = new Set<ModelInfo>();
  for (const variant of catalog) {
    if (!ONE_MILLION.test(variant.value)) continue;
    const standard = byValue.get(variant.value.replace(ONE_MILLION, "").toLowerCase());
    if (!standard || standard === variant || replacement.has(standard)) continue;
    replacement.set(standard, { ...variant, displayName: standard.displayName });
    dropped.add(variant);
  }
  return catalog.filter((model) => !dropped.has(model)).map((model) => replacement.get(model) ?? model);
}

/** Keep curated lineups intact and group the newest versions in automatic catalogs. */
export function claudeModelOptions(catalog: ModelInfo[], diagnostics?: {
  source: "discovery" | "gateway-bootstrap" | "session";
  cliVersion?: string;
  bootstrap?: ClaudeBootstrapOutcome;
  gatewayPresentation?: ClaudeGatewayPresentation;
}): BackendModelOption[] {
  const preserveSdkOrder = diagnostics?.gatewayPresentation === "sdk-order";
  const defaultModel = catalog.find((model) => model.value === "default");
  const duplicateDefault = !preserveSdkOrder && Boolean(defaultModel?.resolvedModel
    && catalog.some((other) => other !== defaultModel && other.resolvedModel === defaultModel.resolvedModel));
  // Names resolve first, so a merged row takes its standard row's name
  // without the variant's "(1M context)".
  const candidates = preserveSdkOrder
    ? catalog
    : catalog.filter((model) => !duplicateDefault || model !== defaultModel).map(withResolvedVersion);
  const models = preserveSdkOrder ? candidates : mergeClaudeContextVariants(candidates);
  const newest = new Map<string, { model: ModelInfo; version: number[] }>();
  for (const model of models) {
    const parsed = preserveSdkOrder ? undefined : familyVersion(model.displayName);
    if (!parsed) continue;
    const current = newest.get(parsed.family);
    const difference = current
      ? Array.from({ length: Math.max(parsed.version.length, current.version.length) }, (_, index) =>
          (parsed.version[index] ?? 0) - (current.version[index] ?? 0)).find((value) => value !== 0) ?? 0
      : 1;
    if (difference > 0) newest.set(parsed.family, { model, version: parsed.version });
  }
  const gateway = diagnostics?.gatewayPresentation === "grouped";
  const gatewayPrimary: Array<BackendModelOption | undefined> = [];
  const options: BackendModelOption[] = [];
  for (const model of models) {
    const parsed = preserveSdkOrder ? undefined : familyVersion(model.displayName);
    const gatewayFamilyIndex = gateway && parsed ? GATEWAY_PRIMARY_FAMILIES.indexOf(parsed.family) : -1;
    const other = (parsed && newest.get(parsed.family)?.model !== model)
      || (gateway && model.value !== "default" && gatewayFamilyIndex === -1);
    const option: BackendModelOption = {
      id: model.value, label: gatewayFamilyIndex >= 0 ? model.displayName.replace(/^Claude\s+/i, "") : model.displayName,
      current: model.value === "default" || Boolean(defaultModel?.resolvedModel && model.resolvedModel === defaultModel.resolvedModel),
      ...(other ? { other: true } : {}),
      supportsReasoning: model.supportsEffort === true,
      // An untouched picker must preserve the CLI's per-model effort setting.
      ...(model.supportsEffort ? { defaultReasoningEffort: "default" } : {}),
      reasoningEfforts: model.supportsEffort ? ["default", ...model.supportedEffortLevels ?? []] : [],
      supportsImage: true,
    };
    if (!other && gatewayFamilyIndex >= 0) gatewayPrimary[gatewayFamilyIndex] = option;
    else options.push(option);
  }
  const firstModelIndex = options[0]?.id === "default" ? 1 : 0;
  options.splice(firstModelIndex, 0, ...gatewayPrimary.filter((option): option is BackendModelOption => option !== undefined));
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
      mergedContextVariantCount: candidates.length - options.length,
      modelIds: loggedModels.map((model) => model.value.slice(0, 120)),
      modelResolutions: loggedModels.flatMap(({ value, resolvedModel }) => resolvedModel && resolvedModel !== value
        ? [`${value.slice(0, 120)}=${resolvedModel.slice(0, 120)}`]
        : []),
    });
  }
  return options;
}
