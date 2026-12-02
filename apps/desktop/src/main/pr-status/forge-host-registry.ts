import {
  canonicalForgeHost,
  isForgeHostEnabled,
  isGithubCloudTenancyHost,
  normalizeForgeHostList,
  type DiscoveredForgeHost,
  type ForgeHostDiscoverySnapshot,
  type ForgeHostSelectionConfig,
} from "@pwragent/shared/forge-hosts";
import { FORGE_KINDS, FORGE_PRODUCTS, forgeKindForRemoteHost, type ForgeKind } from "@pwragent/shared/forge-product";
import { isGithubEnterpriseLogin, MIN_GH_ENTERPRISE_DISCOVERY_MINOR } from "@pwragent/shared/github-enterprise-hosts";
import { buildPwrAgentChildProcessEnv } from "../child-process-env";
import { OwnedCommandCleanupError, runOwnedTextCommand } from "../owned-text-command";
import { runSharedCommandDiscovery } from "../settings/command-discovery";
import { CommandDiscoveryLifetime } from "../settings/command-discovery-lifetime";
import { discoverGhCommands } from "../settings/gh-discovery";
import { discoverGlabCommands } from "../settings/glab-discovery";
import { getDesktopSettingsService } from "../settings/desktop-settings-singleton";
import { windowsJobLauncherPath } from "../windows-job-launcher-path";
import { wrapCommandInWindowsJob } from "../windows-job-wrapper";

const DISCOVERY_CACHE_TTL_MS = 5 * 60_000;
const ENTERPRISE_TOKEN_NAMES = ["GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"] as const;
const SAAS_TOKEN_NAMES = ["GH_TOKEN", "GITHUB_TOKEN"] as const;

type RunCli = (command: string, args: string[], env: NodeJS.ProcessEnv, signal?: AbortSignal) => Promise<{ stdout: string; stderr: string }>;

const defaultRunCli: RunCli = async (command, args, env, signal) => {
  const result = await runSharedCommandDiscovery(async (sharedSignal) => {
    const probeSignal = signal ? AbortSignal.any([signal, sharedSignal]) : sharedSignal;
    probeSignal.throwIfAborted();
    const job = process.platform === "win32" ? wrapCommandInWindowsJob({
      command, args, env, keepDrainEvidenceOnStop: true, compiledLauncher: windowsJobLauncherPath(),
    }) : undefined;
    try {
      const output = await runOwnedTextCommand({
        jobName: "forge auth", launch: job ?? { command, args, env }, windowsJob: job,
        signal: probeSignal, timeout: 15_000, maxBuffer: 1024 * 1024,
      });
      probeSignal.throwIfAborted();
      return output;
    } catch (error) {
      if (!(error instanceof OwnedCommandCleanupError)) probeSignal.throwIfAborted();
      throw error;
    } finally {
      job?.cleanup();
    }
  });
  if (!result) throw new DOMException("Command discovery is closed.", "AbortError");
  return result;
};

/** Strip gh host and token env vars so subprocess calls never leak another host's token. */
export function cleanGhAuthEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const clean = buildPwrAgentChildProcessEnv(env);
  for (const key of Object.keys(clean)) {
    if ([
      "GH_HOST",
      "GH_TOKEN",
      "GITHUB_TOKEN",
      "GH_ENTERPRISE_TOKEN",
      "GITHUB_ENTERPRISE_TOKEN",
      "GH_DEBUG",
      "GH_PROMPT_DISABLED",
    ].includes(key.toUpperCase())) {
      delete clean[key];
    }
  }
  return {
    ...clean,
    GH_ENTERPRISE_TOKEN: "",
    GITHUB_ENTERPRISE_TOKEN: "",
    GH_DEBUG: "",
    GH_PROMPT_DISABLED: "1",
    GH_NO_UPDATE_NOTIFIER: "1",
  };
}

/**
 * Parse `gh auth status --json hosts` for ALL GitHub hosts (github.com,
 * *.ghe.com tenancies, and self-hosted GitHub Enterprise Server).
 */
export function parseGhAllHostsStatus(stdout: string): DiscoveredForgeHost[] {
  const payload = JSON.parse(stdout) as { hosts?: Record<string, unknown> | null };
  if (!payload || !Object.hasOwn(payload, "hosts") || (payload.hosts !== null
    && (!payload.hosts || typeof payload.hosts !== "object" || Array.isArray(payload.hosts)))) {
    throw new Error("GitHub CLI returned an invalid auth status.");
  }
  const hosts: DiscoveredForgeHost[] = [];
  for (const [rawHost, entries] of Object.entries(payload.hosts ?? {})) {
    const host = canonicalForgeHost(rawHost);
    if (!host || !Array.isArray(entries)) continue;
    const accounts = new Set<string>();
    let activeLogin: string | undefined;
    let activeScopes: string[] | undefined;
    let firstScopes: string[] | undefined;
    for (const entry of entries as Array<{ login?: unknown; active?: unknown; state?: unknown; scopes?: unknown } | null>) {
      if (entry?.state !== "success" || !isGithubEnterpriseLogin(entry.login)) continue;
      accounts.add(entry.login);
      const scopes = typeof entry.scopes === "string"
        ? entry.scopes.split(",").map((s) => s.trim()).filter(Boolean)
        : undefined;
      if (!firstScopes && scopes?.length) firstScopes = scopes;
      if (entry.active === true) {
        activeLogin = entry.login;
        if (scopes?.length) activeScopes = scopes;
      }
    }
    if (accounts.size === 0) continue;
    const scopes = activeScopes ?? firstScopes;
    hosts.push({
      kind: "github",
      host,
      accounts: [...accounts],
      ...(activeLogin ? { activeLogin } : {}),
      ...(scopes?.length ? { scopes } : {}),
    });
  }
  return hosts;
}

const GLAB_HOST_LINE = /^([a-z0-9][a-z0-9.-]*\.[a-z0-9-]+(?::\d{1,5})?)\s*$/i;
const GLAB_ACCOUNT_LINE = /Logged in to\s+\S+\s+as\s+(\S+)/i;

/**
 * Parse `glab auth status --all` text output (written by glab to stderr).
 * Only hosts followed by a "Logged in" line are included.
 */
export function parseGlabAllHostsStatus(text: string): DiscoveredForgeHost[] {
  const byHost = new Map<string, DiscoveredForgeHost>();
  let currentHost: string | undefined;
  for (const rawLine of text.split("\n")) {
    const line = rawLine.replace(/\u001b\[[0-9;]*m/g, "").replace(/\r$/, "");
    const hostMatch = GLAB_HOST_LINE.exec(line);
    if (hostMatch?.[1]) {
      currentHost = canonicalForgeHost(hostMatch[1]);
      continue;
    }
    if (!currentHost) continue;
    const accountMatch = GLAB_ACCOUNT_LINE.exec(line);
    if (accountMatch?.[1]) {
      const login = accountMatch[1].replace(/[.,;)]+$/, "");
      if (login && !byHost.has(currentHost)) {
        byHost.set(currentHost, {
          kind: "gitlab",
          host: currentHost,
          accounts: [login],
          activeLogin: login,
        });
      }
      currentHost = undefined;
    }
  }
  return [...byHost.values()];
}

async function runGhStatusStdout(
  runCli: RunCli,
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<string | undefined> {
  signal?.throwIfAborted();
  try {
    return (await runCli(command, args, env, signal)).stdout;
  } catch (error) {
    if (error instanceof OwnedCommandCleanupError) throw error;
    signal?.throwIfAborted();
    // gh auth status --json hosts exits 1 whenever ANY single host fails auth
    // or network reachability (e.g. a VPN-only GHE host), while still writing
    // the full JSON host map to stdout.
    const err = error as { stdout?: unknown; killed?: boolean };
    if (!err.killed && typeof err.stdout === "string" && err.stdout.trim()) {
      return err.stdout;
    }
    return undefined;
  }
}

export async function discoverGhHosts(options: {
  configuredCommand?: string;
  env?: NodeJS.ProcessEnv;
  runCli?: RunCli;
  signal?: AbortSignal;
  discover?: () => Promise<Awaited<ReturnType<typeof discoverGhCommands>>>;
} = {}): Promise<ForgeHostDiscoverySnapshot> {
  const env = options.env ?? process.env;
  const runCli = options.runCli ?? defaultRunCli;
  const discovery = options.discover
    ? await options.discover()
    : await discoverGhCommands({ configuredCommand: options.configuredCommand, signal: options.signal });
  options.signal?.throwIfAborted();
  const command = discovery.selectedCommand;
  if (!command) return { state: "missing", hosts: [] };
  const version = discovery.candidates.find((candidate) => candidate.selected)?.version;
  const match = version?.match(/^(\d+)\.(\d+)/);
  if (match && (Number(match[1]) < 2 || (Number(match[1]) === 2 && Number(match[2]) < MIN_GH_ENTERPRISE_DISCOVERY_MINOR))) {
    return { state: "upgrade", hosts: [] };
  }

  const clean = cleanGhAuthEnv(env);
  const stdout = await runGhStatusStdout(runCli, command, ["auth", "status", "--json", "hosts"], clean, options.signal);
  if (stdout === undefined) {
    return { state: "unavailable", hosts: [] };
  }
  let hosts: DiscoveredForgeHost[];
  try {
    hosts = parseGhAllHostsStatus(stdout);
  } catch {
    return { state: "unavailable", hosts: [] };
  }

  // Account for environment-provided tokens for github.com, *.ghe.com, or GH_HOST.
  const saasHost = FORGE_PRODUCTS.github.saasHost;
  const envHost = canonicalForgeHost(env.GH_HOST);
  const targetHost = envHost ?? saasHost;
  const tokenNames = targetHost === saasHost || isGithubCloudTenancyHost(targetHost)
    ? SAAS_TOKEN_NAMES
    : ENTERPRISE_TOKEN_NAMES;
  const tokenName = tokenNames.find((key) => env[key]?.trim());
  if (tokenName) {
    const stored = hosts.find((entry) => entry.host === targetHost);
    const scopedOut = await runGhStatusStdout(
      runCli,
      command,
      ["auth", "status", "--json", "hosts", "--hostname", targetHost],
      {
        ...clean,
        ...(targetHost !== saasHost ? { GH_HOST: targetHost } : {}),
        [tokenName]: env[tokenName]!.trim(),
      },
      options.signal,
    );
    let scoped: DiscoveredForgeHost[] = [];
    if (scopedOut) {
      try {
        scoped = parseGhAllHostsStatus(scopedOut);
      } catch {
        scoped = [];
      }
    }
    const override = scoped.find((entry) => entry.host === targetHost);
    if (override || stored) {
      const merged: DiscoveredForgeHost = {
        kind: "github",
        host: targetHost,
        accounts: stored?.accounts ?? override?.accounts ?? [],
        ...(override?.activeLogin ? { activeLogin: override.activeLogin } : stored?.activeLogin ? { activeLogin: stored.activeLogin } : {}),
        ...(override?.scopes?.length ? { scopes: override.scopes } : stored?.scopes?.length ? { scopes: stored.scopes } : {}),
        environmentToken: tokenName,
      };
      if (stored) hosts[hosts.indexOf(stored)] = merged;
      else hosts.push(merged);
    }
  }
  return { state: "ready", hosts };
}

export async function discoverGlabHosts(options: {
  configuredCommand?: string;
  env?: NodeJS.ProcessEnv;
  runCli?: RunCli;
  signal?: AbortSignal;
} = {}): Promise<ForgeHostDiscoverySnapshot> {
  const env = options.env ?? process.env;
  const runCli = options.runCli ?? defaultRunCli;
  const discovery = await discoverGlabCommands({ configuredCommand: options.configuredCommand, signal: options.signal });
  options.signal?.throwIfAborted();
  const command = discovery.selectedCommand;
  if (!command) return { state: "missing", hosts: [] };

  const clean = buildPwrAgentChildProcessEnv(env);
  try {
    const { stdout, stderr } = await runCli(command, ["auth", "status", "--all"], clean, options.signal);
    return { state: "ready", hosts: parseGlabAllHostsStatus(`${stderr}\n${stdout}`) };
  } catch (error) {
    if (error instanceof OwnedCommandCleanupError) throw error;
    options.signal?.throwIfAborted();
    // glab exits non-zero whenever ANY configured instance fails auth/network,
    // while still printing every host it successfully reached to stderr.
    const err = error as { stdout?: unknown; stderr?: unknown; killed?: boolean };
    if (err.killed) return { state: "unavailable", hosts: [] };
    const combined = `${typeof err.stderr === "string" ? err.stderr : ""}\n${typeof err.stdout === "string" ? err.stdout : ""}`;
    const hosts = parseGlabAllHostsStatus(combined);
    if (hosts.length > 0 || /Logged in to|not logged in|No token/i.test(combined)) {
      return { state: "ready", hosts };
    }
    return { state: "unavailable", hosts: [] };
  }
}

export type ForgeHostRegistryDeps = {
  readSelection?: (kind: ForgeKind) => ForgeHostSelectionConfig;
  readExtraKnownHosts?: (kind: ForgeKind) => string[];
  discover?: (kind: ForgeKind, signal: AbortSignal) => Promise<ForgeHostDiscoverySnapshot>;
  now?: () => number;
  onHostsChanged?: () => void;
};

/**
 * Live in-memory registry of discovered + configured GitHub and GitLab hosts.
 * Synchronous reads serve remote classification, PR URL parsing, and transcript
 * admission on hot paths without spawning subprocesses.
 */
export class ForgeHostRegistry {
  private readonly cache = new Map<ForgeKind, { at: number; snapshot: ForgeHostDiscoverySnapshot }>();
  private readonly inFlight = new Map<ForgeKind, { force: boolean; promise: Promise<ForgeHostDiscoverySnapshot> }>();
  private readonly discoveryLifetime = new CommandDiscoveryLifetime(error => error instanceof OwnedCommandCleanupError);
  private readonly now: () => number;
  private readonly readSelection: (kind: ForgeKind) => ForgeHostSelectionConfig;
  private readonly readExtraKnownHosts: (kind: ForgeKind) => string[];
  private readonly runDiscovery: NonNullable<ForgeHostRegistryDeps["discover"]>;
  private readonly onHostsChanged?: () => void;

  constructor(deps: ForgeHostRegistryDeps = {}) {
    this.now = deps.now ?? (() => Date.now());
    this.readSelection = deps.readSelection ?? ((kind) => {
      try {
        return getDesktopSettingsService().resolveForgeHostSelection(kind);
      } catch {
        return { mode: "all", allowedHosts: [] };
      }
    });
    this.readExtraKnownHosts = deps.readExtraKnownHosts ?? ((kind) => {
      try {
        const settings = getDesktopSettingsService();
        if (kind === "github") return settings.resolveGithubEnterpriseHosts();
        const glabHost = settings.resolveGlabHostPreference();
        return glabHost ? [glabHost] : [];
      } catch {
        return [];
      }
    });
    this.runDiscovery = deps.discover ?? (async (kind, signal) => {
      const settings = getDesktopSettingsService();
      return kind === "github"
        ? discoverGhHosts({ configuredCommand: settings.resolveGhCommandPreference(), signal })
        : discoverGlabHosts({ configuredCommand: settings.resolveGlabCommandPreference(), signal });
    });
    this.onHostsChanged = deps.onHostsChanged;
  }

  getDiscoveredHosts(kind?: ForgeKind): DiscoveredForgeHost[] {
    if (kind) return this.cache.get(kind)?.snapshot.hosts ?? [];
    return FORGE_KINDS.flatMap((k) => this.cache.get(k)?.snapshot.hosts ?? []);
  }

  /** Seed discovered hosts directly (useful in tests and startup hydration). */
  setDiscoveredHosts(kind: ForgeKind, hosts: DiscoveredForgeHost[], state: ForgeHostDiscoverySnapshot["state"] = "ready"): void {
    this.publishDiscovery(kind, { state, hosts });
  }

  async discover(kind: ForgeKind, options: { force?: boolean } = {}): Promise<ForgeHostDiscoverySnapshot> {
    const { signal } = this.discoveryLifetime;
    const unavailable: ForgeHostDiscoverySnapshot = { state: "unavailable", hosts: [] };
    if (signal.aborted) return unavailable;
    const cached = this.cache.get(kind);
    if (!options.force && cached && this.now() - cached.at < DISCOVERY_CACHE_TTL_MS) {
      return cached.snapshot;
    }
    const pending = this.inFlight.get(kind);
    // An explicit recheck supersedes an ordinary scan. Concurrent rechecks
    // share its result, and shutdown still joins the superseded scan.
    if (pending && (!options.force || pending.force)) return pending.promise;
    const promise = this.discoveryLifetime.run(() => this.runDiscovery(kind, signal).then((snapshot) => {
      if (signal.aborted) return unavailable;
      if (this.inFlight.get(kind)?.promise !== promise) return this.cache.get(kind)?.snapshot ?? snapshot;
      this.publishDiscovery(kind, snapshot);
      return snapshot;
    }, (error: unknown) => {
      if (!signal.aborted || error instanceof OwnedCommandCleanupError) throw error;
      return unavailable;
    }).finally(() => {
      if (this.inFlight.get(kind)?.promise === promise) this.inFlight.delete(kind);
    }), unavailable);
    this.inFlight.set(kind, { force: options.force === true, promise });
    return promise;
  }

  close(): Promise<void> {
    return this.discoveryLifetime.close();
  }

  async discoverAll(options: { force?: boolean } = {}): Promise<Record<ForgeKind, ForgeHostDiscoverySnapshot>> {
    const [github, gitlab] = await Promise.all([
      this.discover("github", options),
      this.discover("gitlab", options),
    ]);
    return { github, gitlab };
  }

  /**
   * Classify a host to its forge product using SaaS hosts, discovered CLI hosts,
   * saved host preferences, `*.ghe.com`, and legacy `gitlab.*` compatibility.
   */
  resolveHostKind(host: string): ForgeKind | undefined {
    const canonical = canonicalForgeHost(host);
    if (!canonical) return undefined;
    if (canonical === FORGE_PRODUCTS.github.saasHost || isGithubCloudTenancyHost(canonical)) {
      return "github";
    }
    if (canonical === FORGE_PRODUCTS.gitlab.saasHost) {
      return "gitlab";
    }
    for (const kind of FORGE_KINDS) {
      if (this.getDiscoveredHosts(kind).some((entry) => canonicalForgeHost(entry.host) === canonical)) {
        return kind;
      }
    }
    for (const kind of FORGE_KINDS) {
      const selection = this.readSelection(kind);
      if (normalizeForgeHostList(selection.allowedHosts).includes(canonical)) return kind;
      if (normalizeForgeHostList(this.readExtraKnownHosts(kind)).includes(canonical)) return kind;
    }
    return forgeKindForRemoteHost(canonical);
  }

  isHostEnabled(kind: ForgeKind, host: string): boolean {
    const canonical = canonicalForgeHost(host);
    if (!canonical) return false;
    const selection = this.readSelection(kind);
    if (selection.mode === "all") {
      return true;
    }
    return isForgeHostEnabled({
      kind,
      host: canonical,
      config: selection,
      discovered: this.getDiscoveredHosts(kind),
      extraKnownHosts: this.readExtraKnownHosts(kind),
    });
  }

  /** Whether an HTTPS URL's host is allowed for automatic transcript PR fetching. */
  isTranscriptHostAllowed(kind: ForgeKind, host: string): boolean {
    const canonical = canonicalForgeHost(host);
    if (!canonical) return false;
    const isSaas = canonical === FORGE_PRODUCTS[kind].saasHost;
    const isKnownSecondary = this.getDiscoveredHosts(kind).some((entry) => canonicalForgeHost(entry.host) === canonical)
      || normalizeForgeHostList(this.readSelection(kind).allowedHosts).includes(canonical)
      || normalizeForgeHostList(this.readExtraKnownHosts(kind)).includes(canonical);
    if (!isSaas && !isKnownSecondary) return false;
    return this.isHostEnabled(kind, canonical);
  }

  clear(): void {
    this.cache.clear();
    this.inFlight.clear();
  }

  private publishDiscovery(kind: ForgeKind, snapshot: ForgeHostDiscoverySnapshot): void {
    const previous = this.onHostsChanged && this.hostSignature(kind);
    this.cache.set(kind, { at: this.now(), snapshot });
    if (this.onHostsChanged && this.hostSignature(kind) !== previous) this.onHostsChanged();
  }

  private hostSignature(kind: ForgeKind): string {
    return this.getDiscoveredHosts(kind).map((entry) => entry.host).sort().join(",");
  }
}

let defaultRegistry: ForgeHostRegistry | undefined;

export function getForgeHostRegistry(): ForgeHostRegistry {
  defaultRegistry ??= new ForgeHostRegistry();
  return defaultRegistry;
}

export function closeForgeHostDiscovery(): Promise<void> {
  return getForgeHostRegistry().close();
}

export function resetForgeHostDiscovery(): void {
  // The old registry is already closed to new work and its drain belongs to
  // the shutdown barrier. Graduation can install a fresh one after the budget.
  defaultRegistry = undefined;
}

export function setForgeHostRegistryForTesting(registry: ForgeHostRegistry | undefined): void {
  defaultRegistry = registry;
}
