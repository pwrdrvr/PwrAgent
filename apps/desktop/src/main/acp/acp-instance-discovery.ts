// Multi-install ACP discovery adapter (Wave 2 / agent-acp).
//
// Wraps the kit's `discoverLocalAcpAgentInstances` (which finds EVERY installed
// executable of each agent — all PATH matches + well-known fallback bin dirs +
// a passing override — generalizing the per-agent path/probe hacks the in-tree
// `acp-local-discovery.ts` used to special-case, including the kimi
// `~/.kimi-code/bin` + exit-code fixes). Produces a per-registryId view of the
// instances plus the one currently in effect, honoring the user's preference
// via the shared instance resolver.

import {
  DEFAULT_ACP_PROBE_TIMEOUT_MS,
  discoverLocalAcpAgentInstances,
  type AcpPathExecutableLister,
  type DiscoveredAcpAgentGroup,
  type LocalAcpDiscoveryOptions,
} from "@pwrdrvr/agent-acp/discovery";
import type { AcpAgentStrategy } from "@pwrdrvr/agent-acp/strategies";
import {
  createCommandInvocation,
  prependCommandDirToPath,
} from "@pwrdrvr/agent-transport";
import { execFile as execFileCallback } from "node:child_process";
import { homedir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type {
  AcpAgentInstance,
  AcpAgentPreference,
  AcpRejectedAgentInstance,
} from "@pwragent/shared/contracts/backend";
import type { AcpBackendId } from "@pwragent/shared/contracts/normalized-app-server";
import { resolveActiveAcpInstance } from "./acp-instance-resolver.js";
import {
  acpAgentCapabilitiesForRegistryId,
  compareGrokCliVersionToMinimum,
  extractRawGrokCliVersionToken,
  isSupportedGrokCliVersion,
  MINIMUM_GROK_CLI_VERSION,
} from "./acp-agent-capabilities.js";
import { ACP_LOCAL_AGENT_STRATEGIES, ANTIGRAVITY_ACP_STRATEGY } from "./acp-local-strategies.js";
import {
  isManagedAntigravityCommand,
  MANAGED_ANTIGRAVITY_ENV,
  readManagedAntigravityStatus,
  resolveAntigravityCommandPath,
  type ManagedAntigravityRuntime,
} from "./antigravity-managed-runtime.js";
import { rememberAntigravitySelection } from "./antigravity-runtime-retention.js";
import {
  isManagedGrokCommand,
  MANAGED_GROK_ENV,
  readManagedGrokStatus,
  type ManagedGrokRuntime,
} from "./grok-managed-runtime.js";
import {
  isManagedOpenCodeCommand,
  MANAGED_OPENCODE_ENV,
  readManagedOpenCodeStatus,
  type ManagedOpenCodeRuntime,
} from "./opencode-managed-runtime.js";
import { normalizeAcpLaunchDescriptor } from "./acp-launch-descriptor.js";
import { buildPwrAgentChildProcessEnv } from "../child-process-env.js";
import type {
  AcpInstalledAgentRecord,
  AcpRegistryAgent,
} from "./acp-registry-types.js";

const execFile = promisify(execFileCallback);
const ACP_IDENTITY_PROBE_TIMEOUT_MS = 2_000;

// Qwen Code 0.21 still supports `--acp`, but no longer advertises that hidden
// flag in `qwen --help`. The upstream strategy's `--acp` text match therefore
// rejects the current CLI and can make discovery fall through to an older
// installation. Match the stable product identity instead; the version probe
// and successful help invocation still guard against unrelated `qwen`
// executables.
const ACP_DISCOVERY_STRATEGIES = ACP_LOCAL_AGENT_STRATEGIES.map((strategy) =>
  strategy.id === "qwen"
    ? {
        ...strategy,
        discoveryProbe: {
          ...strategy.discoveryProbe,
          helpMatches: /Qwen Code/i,
        },
      }
    : strategy,
);

function strategyById(id: string): AcpAgentStrategy | undefined {
  return ACP_DISCOVERY_STRATEGIES.find((strategy) => strategy.id === id);
}

export type AcpInstanceDiscovery = {
  /** Every installed instance, in candidate order (override → managed → PATH → fallback). */
  instances: AcpAgentInstance[];
  /** Detected command collisions that are intentionally excluded. */
  incompatibleInstances?: AcpAgentInstance[];
  /** Detected executables that did not pass ACP verification and cannot launch.
   *  A timed-out verification may succeed on a later refresh. */
  rejectedInstances?: AcpRejectedAgentInstance[];
  /** The instance command currently in effect (override → picked → first). */
  activeCommand?: string;
};

export type DiscoverAcpAgentInstancesOptions = {
  /** Per-agent (registryId) path preferences (override + picked). */
  preferences?: Record<string, AcpAgentPreference>;
  /**
   * Exact absolute executable paths pinned by host policy (e.g. Outpost
   * `--opencode-bin`). A pinned strategy probes ONLY this path, with no PATH
   * scan, fallback paths, config override, or managed runtime substitution.
   */
  pinnedCommands?: Readonly<Record<string, string>>;
  /** Registry ids to discover. Undefined means all built-in strategies. */
  enabledRegistryIds?: readonly string[];
  /** Env used for PATH enumeration + (default probe) spawns. */
  env?: NodeJS.ProcessEnv;
  /** Abandon in-flight discovery probes. */
  signal?: AbortSignal;
  /** Injectable clock (tests). */
  now?: () => number;
  /** Injectable discovery fn (tests). Defaults to the kit's. */
  discover?: (
    options?: LocalAcpDiscoveryOptions,
  ) => Promise<DiscoveredAcpAgentGroup[]>;
  /** Injectable command probe forwarded to the kit's discovery (tests). */
  probe?: NonNullable<LocalAcpDiscoveryOptions["probe"]>;
  /** Injectable raw version-output probe used to distinguish products that
   *  share one command name (legacy Python kimi-cli vs Kimi Code) and to
   *  validate raw Grok `--version` tokens before lossy extraction. */
  readVersionOutput?: (
    command: string,
    env: NodeJS.ProcessEnv,
  ) => Promise<string | undefined>;
  /** Include the locally installed managed Grok runtime without checking for updates. */
  useManagedGrok?: boolean;
  /** Injectable local Grok status reader (tests). */
  readManagedGrok?: typeof readManagedGrokStatus;
  /** Include the locally installed managed OpenCode runtime without checking for updates. */
  useManagedOpenCode?: boolean;
  /** Injectable local OpenCode status reader (tests). */
  readManagedOpenCode?: typeof readManagedOpenCodeStatus;
  /** Include the locally installed Antigravity runtime without checking for updates. */
  useManagedAntigravity?: boolean;
  /** Config file whose relative Antigravity override discovery is resolving. */
  antigravitySelectionConfigPath?: string;
  /** Injectable local status reader (tests). */
  readManagedAntigravity?: typeof readManagedAntigravityStatus;
  /**
   * Injectable `PATH` executable lister (tests), forwarded to the kit. The
   * kit's default lister enumerates `env.PATH` *plus* well-known `$HOME` bin
   * dirs (`~/.local/bin`, `~/.bun/bin`, every installed nvm node bin, …), so
   * an `env.PATH` override alone does not confine discovery to a fixture.
   */
  listExecutables?: AcpPathExecutableLister;
  /** Use absolute paths in this fixture bin directory for command probes. */
  pathProbeRootDir?: string;
  /**
   * Root for each strategy's absolute fallback candidates (tests). Every
   * `$HOME`-relative fallback (`~/.kimi-code/bin/kimi`, `~/.grok/bin/grok`, …)
   * is rebased under this directory and the system prefixes
   * (`/opt/homebrew/bin`, `/usr/local/bin`) are dropped, so discovery cannot
   * version-probe an agent CLI the operator happens to have installed.
   * Production leaves this undefined and keeps the real fallbacks.
   */
  fallbackRootDir?: string;
};

/**
 * Discover every installed instance of each ACP agent, keyed by registryId
 * defined by the local agent catalog. Groups with no passing instance are
 * omitted (the agent isn't installed). The user's `overridePath` is passed to
 * the kit as a per-strategy override so a manual path is probed first and
 * tagged `source: "override"`.
 */
export async function discoverAcpAgentInstances(
  options?: DiscoverAcpAgentInstancesOptions,
): Promise<Map<string, AcpInstanceDiscovery>> {
  const preferences = options?.preferences ?? {};
  const { groups, capturedVersionOutputs, managedGrok } = await discoverAcpGroups(options);

  const byRegistryId = new Map<string, AcpInstanceDiscovery>();
  for (const group of groups) {
    const classified = await classifyGroupInstances(
      group,
      options,
      capturedVersionOutputs,
      managedGrok?.command,
    );
    const rejectedInstances = [
      ...mapRejectedInstances(group),
      ...classified.rejectedInstances,
    ];
    if (
      classified.instances.length === 0
      && classified.incompatibleInstances.length === 0
      && rejectedInstances.length === 0
    ) {
      continue;
    }
    const active = resolveActiveAcpInstance(
      classified.instances,
      preferences[group.strategyId],
    );
    byRegistryId.set(group.strategyId, {
      instances: classified.instances,
      ...(classified.incompatibleInstances.length > 0
        ? { incompatibleInstances: classified.incompatibleInstances }
        : {}),
      ...(rejectedInstances.length > 0 ? { rejectedInstances } : {}),
      ...(active !== undefined ? { activeCommand: active.command } : {}),
    });
  }
  return byRegistryId;
}

/**
 * Drop-in replacement for the in-tree `discoverLocalAcpAgents`: produces the
 * same `AcpInstalledAgentRecord[]` the settings/store/registry/capability-probe
 * pipeline already consumes, but sourced from the kit's multi-install discovery
 * and carrying the new `instances`/`activeCommand`. `launchDescriptor.command`
 * is the resolved active instance (override → picked → first), so the existing
 * chat-launch path spawns the binary the user sees as "Using".
 */
export async function discoverLocalAcpAgentRecords(
  options?: DiscoverAcpAgentInstancesOptions,
): Promise<AcpInstalledAgentRecord[]> {
  const preferences = options?.preferences ?? {};
  const {
    groups,
    capturedVersionOutputs,
    managedGrok,
    managedAntigravity,
    managedOpenCode,
    now,
  } = await discoverAcpGroups(options);

  const records: AcpInstalledAgentRecord[] = [];
  for (const group of groups) {
    const classified = await classifyGroupInstances(
      group,
      options,
      capturedVersionOutputs,
      managedGrok?.command,
    );
    const rejectedInstances = [
      ...mapRejectedInstances(group),
      ...classified.rejectedInstances,
    ];
    if (
      classified.instances.length === 0
      && classified.incompatibleInstances.length === 0
      && rejectedInstances.length === 0
    ) {
      continue;
    }
    const active = resolveActiveAcpInstance(
      classified.instances,
      preferences[group.strategyId],
    );
    if (active === undefined) {
      if (
        group.strategyId === "kimi"
        && classified.incompatibleInstances.length > 0
      ) {
        records.push(
          legacyKimiUnavailableRecord({
            group,
            incompatibleInstances: classified.incompatibleInstances,
            rejectedInstances,
            now,
          }),
        );
      } else if (
        group.strategyId === "grok"
        && classified.incompatibleInstances.length > 0
      ) {
        records.push(
          unsupportedGrokUnavailableRecord({
            group,
            incompatibleInstances: classified.incompatibleInstances,
            rejectedInstances,
            now,
          }),
        );
      } else if (rejectedInstances.length > 0) {
        records.push(
          rejectedAcpAgentRecord({
            group,
            rejectedInstances,
            now,
          }),
        );
      }
      continue;
    }
    const backendId = group.backendId as AcpBackendId;
    const strategy = strategyById(group.strategyId);
    const antigravity = group.strategyId === "antigravity"
      ? await resolveAntigravityDiscoverySelection(active, managedAntigravity, options)
      : undefined;
    const command = antigravity?.command ?? active.command;
    const launchDescriptor = normalizeAcpLaunchDescriptor({
      backendId,
      registryId: group.strategyId,
      distributionKind: "local",
      command,
      ...(antigravity?.managed
        ? { managedAntigravityFallback: !antigravity.explicit }
        : {}),
      args: group.args,
      env: {
        ...group.env,
        ...(group.strategyId === "grok"
          && (
            active.command === managedGrok?.command
            || isManagedGrokCommand(active.command)
          )
          ? MANAGED_GROK_ENV
          : {}),
        ...(group.strategyId === "opencode"
          && (
            active.command === managedOpenCode?.command
            || isManagedOpenCodeCommand(active.command)
          )
          ? MANAGED_OPENCODE_ENV
          : {}),
        ...(antigravity?.managed ? MANAGED_ANTIGRAVITY_ENV : {}),
      },
    });
    const registryAgent: AcpRegistryAgent = {
      id: group.strategyId,
      backendId,
      name: group.name,
      ...(active.version !== undefined ? { version: active.version } : {}),
      authors: strategy?.authors ?? [],
      ...(strategy?.license !== undefined ? { license: strategy.license } : {}),
      ...(strategy?.repositoryUrl !== undefined
        ? { repositoryUrl: strategy.repositoryUrl }
        : {}),
      distributions: [],
      distributionKinds: ["local"],
      auth: { required: false, methods: ["agent-managed"] },
      raw: { source: "local-cli" },
    };
    records.push({
      backendId,
      registryId: group.strategyId,
      name: group.name,
      ...(active.version !== undefined ? { version: active.version } : {}),
      distributionKind: "local",
      distributionSource: `${command} ${group.args.join(" ")}`.trim(),
      installStatus: "installed",
      authStatus: "not-required",
      verificationStatus: "not-applicable",
      allowlistRuleId: `local-${group.strategyId}-cli`,
      installedAt: now,
      updatedAt: now,
      capabilities: acpAgentCapabilitiesForRegistryId(group.strategyId),
      launchDescriptor,
      registryAgent,
      instances: command === active.command ? classified.instances
        : classified.instances.map((instance) => instance === active ? { ...instance, command } : instance),
      ...(classified.incompatibleInstances.length > 0
        ? { incompatibleInstances: classified.incompatibleInstances }
        : {}),
      ...(rejectedInstances.length > 0 ? { rejectedInstances } : {}),
      activeCommand: command,
    });
  }
  return records;
}

async function resolveAntigravityDiscoverySelection(
  active: AcpAgentInstance,
  managedRuntime: ManagedAntigravityRuntime | undefined,
  options: DiscoverAcpAgentInstancesOptions | undefined,
) {
  const environment = { env: options?.env };
  const resolved = await resolveAntigravityCommandPath(active.command, environment);
  const managed = active.command === managedRuntime?.command
    || await isManagedAntigravityCommand(resolved ?? active.command, environment);
  const override = options?.preferences?.antigravity?.overridePath?.trim();
  const selected = options?.preferences?.antigravity?.selectedPath?.trim();
  const matches = async (preference: string | undefined) => Boolean(preference
    && (preference === active.command
      || (resolved && await resolveAntigravityCommandPath(preference, environment) === resolved)));
  const selectedByOverride = await matches(override);
  const explicit = active.source === "override" || selectedByOverride || await matches(selected);
  if (options?.antigravitySelectionConfigPath && override && resolved && selectedByOverride) {
    await rememberAntigravitySelection(options.antigravitySelectionConfigPath, override, resolved);
  }
  // Bare commands were probed with the login-shell PATH. Keep that exact
  // executable for spawns, whose PATH can differ from discovery.
  const command = path.basename(active.command) === active.command && resolved ? resolved : active.command;
  return { command, managed, explicit };
}

async function discoverAcpGroups(options: DiscoverAcpAgentInstancesOptions | undefined) {
  const strategies = strategiesForEnabledRegistryIds(
    options?.enabledRegistryIds,
    options?.fallbackRootDir,
    options?.pinnedCommands,
  );
  const discover = options?.discover ?? discoverLocalAcpAgentInstances;
  const capturedVersionOutputs = new Map<string, string>();
  const grokVersionArgs = strategyById("grok")?.discoveryProbe.versionArgs ?? ["--version"];
  const baseProbe =
    options?.probe
    ?? (options?.discover === undefined
      ? makeDefaultDiscoveryProbe(options?.env ?? process.env)
      : undefined);
  const wrappedProbe: LocalAcpDiscoveryOptions["probe"] = baseProbe
    ? async (command, args, probeOptions) => {
        const result = await baseProbe(command, args, probeOptions);
        if (
          args.length === grokVersionArgs.length
          && args.every((arg, index) => arg === grokVersionArgs[index])
        ) {
          const text = [result.stdout, result.stderr]
            .flatMap((value) => (value === undefined ? [] : [value]))
            .map((value) => (Buffer.isBuffer(value) ? value.toString("utf8") : value))
            .join("\n")
            .trim();
          capturedVersionOutputs.set(command, text);
        }
        return result;
      }
    : undefined;
  const [discoveredGroups, managedGrok, managedAntigravity, managedOpenCode] = await Promise.all([
    discover(kitDiscoveryOptions(options, strategies, wrappedProbe)),
    resolveManagedGrok(options, strategies),
    resolveManagedAntigravity(options, strategies),
    resolveManagedOpenCode(options, strategies),
  ]);
  const now = options?.now?.() ?? Date.now();
  const groups = discoveredGroups.map((group) => ({
    ...group,
    instances: [...group.instances],
  }));
  if (managedGrok) addManagedGrok(groups, managedGrok, now, options);
  if (managedAntigravity) await addManagedAntigravity(groups, managedAntigravity, now, options);
  if (managedOpenCode) addManagedOpenCode(groups, managedOpenCode, now, options);
  return { groups, capturedVersionOutputs, managedGrok, managedAntigravity, managedOpenCode, now };
}

async function resolveManagedOpenCode(
  options: DiscoverAcpAgentInstancesOptions | undefined,
  strategies: readonly AcpAgentStrategy[],
): Promise<ManagedOpenCodeRuntime | undefined> {
  if (
    !options?.useManagedOpenCode
    || options.pinnedCommands?.opencode
    || !strategies.some((strategy) => strategy.id === "opencode")
  ) {
    return undefined;
  }
  const readStatus = options.readManagedOpenCode ?? readManagedOpenCodeStatus;
  const status = await readStatus().catch(() => undefined);
  return status?.status === "installed" ? status.runtime : undefined;
}

function addManagedOpenCode(
  groups: DiscoveredAcpAgentGroup[],
  runtime: ManagedOpenCodeRuntime,
  now: number,
  options: DiscoverAcpAgentInstancesOptions | undefined,
): void {
  const instance: AcpAgentInstance = { ...runtime, source: "fallback" };
  const group = groups.find(({ strategyId }) => strategyId === "opencode");
  if (group) {
    const resolvedRuntime = path.resolve(runtime.command);
    const matchesRuntime = ({ command }: { command: string }) =>
      command === runtime.command || path.resolve(command) === resolvedRuntime;
    if ((group.rejectedInstances ?? []).some(matchesRuntime)) return;

    const aliases = group.instances.filter(matchesRuntime);
    const pickedPath = options?.preferences?.opencode?.selectedPath?.trim();
    const managed = aliases.find(({ source }) => source === "override")
      ?? aliases.find(({ command }) => command === pickedPath)
      ?? aliases[0]
      ?? instance;
    const others = group.instances.filter((candidate) => !matchesRuntime(candidate));
    const firstNonOverride = others.findIndex(({ source }) => source !== "override");
    others.splice(firstNonOverride === -1 ? others.length : firstNonOverride, 0, managed);
    group.instances = others;
    return;
  }
  const strategy = strategyById("opencode");
  if (!strategy) return;
  groups.push({
    strategyId: strategy.id,
    backendId: strategy.backendId,
    name: strategy.displayName,
    args: [...strategy.spawn.args],
    env: { ...strategy.spawn.env },
    instances: [instance],
    discoveredAt: now,
  });
}

async function resolveManagedGrok(
  options: DiscoverAcpAgentInstancesOptions | undefined,
  strategies: readonly AcpAgentStrategy[],
): Promise<ManagedGrokRuntime | undefined> {
  if (!options?.useManagedGrok || !strategies.some((strategy) => strategy.id === "grok")) {
    return undefined;
  }
  const readStatus = options.readManagedGrok ?? readManagedGrokStatus;
  const status = await readStatus().catch(() => undefined);
  return status?.status === "installed" ? status.runtime : undefined;
}

function addManagedGrok(
  groups: DiscoveredAcpAgentGroup[],
  runtime: ManagedGrokRuntime,
  now: number,
  options: DiscoverAcpAgentInstancesOptions | undefined,
): void {
  const instance: AcpAgentInstance = { ...runtime, source: "fallback" };
  const group = groups.find(({ strategyId }) => strategyId === "grok");
  if (group) {
    const resolvedRuntime = path.resolve(runtime.command);
    const matchesRuntime = ({ command }: { command: string }) =>
      command === runtime.command || path.resolve(command) === resolvedRuntime;
    if ((group.rejectedInstances ?? []).some(matchesRuntime)) return;

    const aliases = group.instances.filter(matchesRuntime);
    const pickedPath = options?.preferences?.grok?.selectedPath?.trim();
    const managed = aliases.find(({ source }) => source === "override")
      ?? aliases.find(({ command }) => command === pickedPath)
      ?? aliases[0]
      ?? instance;
    const others = group.instances.filter((candidate) => !matchesRuntime(candidate));
    const firstNonOverride = others.findIndex(({ source }) => source !== "override");
    others.splice(firstNonOverride === -1 ? others.length : firstNonOverride, 0, managed);
    group.instances = others;
    return;
  }
  const strategy = strategyById("grok");
  if (!strategy) return;
  groups.push({
    strategyId: strategy.id,
    backendId: strategy.backendId,
    name: strategy.displayName,
    args: [...strategy.spawn.args],
    env: { ...strategy.spawn.env },
    instances: [instance],
    discoveredAt: now,
  });
}

async function resolveManagedAntigravity(
  options: DiscoverAcpAgentInstancesOptions | undefined,
  strategies: readonly AcpAgentStrategy[],
): Promise<ManagedAntigravityRuntime | undefined> {
  if (!options?.useManagedAntigravity || !strategies.some((strategy) => strategy.id === "antigravity")) {
    return undefined;
  }
  // A missing or unreadable managed install must leave manual and PATH
  // candidates available. The explicit status call can surface I/O errors.
  const readStatus = options.readManagedAntigravity ?? readManagedAntigravityStatus;
  const status = await readStatus().catch(() => undefined);
  return status?.status === "installed" ? status.runtime : undefined;
}

async function addManagedAntigravity(
  groups: DiscoveredAcpAgentGroup[],
  runtime: ManagedAntigravityRuntime,
  now: number,
  options: DiscoverAcpAgentInstancesOptions | undefined,
): Promise<void> {
  const instance: AcpAgentInstance = { ...runtime, source: "fallback" };
  const group = groups.find(({ strategyId }) => strategyId === "antigravity");
  if (group) {
    const environment = { env: options?.env };
    const target = await resolveAntigravityCommandPath(runtime.command, environment);
    const matchesRuntime = async ({ command }: { command: string }) =>
      command === runtime.command
      || (target !== undefined && await resolveAntigravityCommandPath(command, environment) === target);
    // The kit reports the probe verdict under the path it tested. Reconcile
    // aliases by actual executable identity before adding a managed entry.
    const rejectedMatches = await Promise.all((group.rejectedInstances ?? []).map(matchesRuntime));
    if (rejectedMatches.some(Boolean)) return;

    const matches = await Promise.all(group.instances.map(matchesRuntime));
    const aliases = group.instances.filter((_candidate, index) => matches[index]);
    const pickedPath = options?.preferences?.antigravity?.selectedPath?.trim();
    const managed = aliases.find(({ source }) => source === "override")
      ?? aliases.find(({ command }) => command === pickedPath)
      ?? aliases[0]
      ?? instance;
    const others = group.instances.filter((_candidate, index) => !matches[index]);
    const firstNonOverride = others.findIndex(({ source }) => source !== "override");
    others.splice(firstNonOverride === -1 ? others.length : firstNonOverride, 0, managed);
    group.instances = others;
    return;
  }
  const strategy = ANTIGRAVITY_ACP_STRATEGY;
  groups.push({
    strategyId: strategy.id,
    backendId: strategy.backendId,
    name: strategy.displayName,
    args: [...strategy.spawn.args],
    env: { ...strategy.spawn.env },
    instances: [instance],
    discoveredAt: now,
  });
}

function mapRejectedInstances(
  group: DiscoveredAcpAgentGroup,
): AcpRejectedAgentInstance[] {
  return (group.rejectedInstances ?? []).map((instance) => ({
    command: instance.command,
    ...(instance.version !== undefined ? { version: instance.version } : {}),
    source: instance.source,
    reason: instance.reason,
  }));
}

async function classifyGroupInstances(
  group: DiscoveredAcpAgentGroup,
  options: DiscoverAcpAgentInstancesOptions | undefined,
  capturedVersionOutputs?: ReadonlyMap<string, string>,
  managedGrokCommand?: string,
): Promise<{
  instances: AcpAgentInstance[];
  incompatibleInstances: AcpAgentInstance[];
  rejectedInstances: AcpRejectedAgentInstance[];
}> {
  const mapped = group.instances.map((instance) => ({
    command: instance.command,
    ...(instance.version !== undefined ? { version: instance.version } : {}),
    source: instance.source,
  }));
  if (group.strategyId === "grok") {
    const env = buildPwrAgentChildProcessEnv(options?.env ?? process.env);
    const readVersionOutput =
      options?.readVersionOutput
      ?? (options?.discover === undefined && options?.probe === undefined
        ? (command: string, probeEnv: NodeJS.ProcessEnv) =>
            defaultReadVersionOutput(
              command,
              probeEnv,
              DEFAULT_ACP_PROBE_TIMEOUT_MS,
              options?.signal,
            )
        : undefined);
    const resolvedManagedGrok = managedGrokCommand ? path.resolve(managedGrokCommand) : undefined;
    type GrokClassification =
      | { kind: "supported"; instance: AcpAgentInstance }
      | { kind: "incompatible"; instance: AcpAgentInstance }
      | { kind: "rejected"; instance: AcpRejectedAgentInstance }
      | { kind: "aborted" };
    const classifications: GrokClassification[] = await Promise.all(
      mapped.map(async (instance): Promise<GrokClassification> => {
        if (options?.signal?.aborted) {
          return { kind: "aborted" };
        }
        const isManagedGrok =
          resolvedManagedGrok !== undefined
          && (instance.command === managedGrokCommand
            || path.resolve(instance.command) === resolvedManagedGrok);
        const hasCapturedOutput = capturedVersionOutputs?.has(instance.command) === true;
        const requiresRawVerification =
          hasCapturedOutput
          || (readVersionOutput !== undefined
            && (!isManagedGrok || options?.readVersionOutput !== undefined));
        if (!requiresRawVerification) {
          return {
            kind: isSupportedGrokCliVersion(instance.version) ? "supported" : "incompatible",
            instance,
          };
        }
        if (
          !hasCapturedOutput
          && options?.readVersionOutput === undefined
          && !isSupportedGrokCliVersion(instance.version)
        ) {
          return { kind: "incompatible", instance };
        }
        let rawOutput = hasCapturedOutput
          ? capturedVersionOutputs?.get(instance.command)
          : undefined;
        if (!hasCapturedOutput && readVersionOutput !== undefined) {
          try {
            rawOutput = await readVersionOutput(instance.command, env);
          } catch (error) {
            if (options?.signal?.aborted || isProbeAbortError(error)) {
              return { kind: "aborted" };
            }
            return {
              kind: "rejected",
              instance: {
                command: instance.command,
                source: instance.source,
                reason: isProbeTimeoutError(error)
                  ? "probe-timed-out"
                  : "version-probe-failed",
              },
            };
          }
        }
        if (options?.signal?.aborted) {
          return { kind: "aborted" };
        }
        const rawToken = extractRawGrokCliVersionToken(rawOutput);
        if (!rawToken) {
          // Do not fall back to the kit's lossy substring extraction when
          // raw version output returns no token.
          const { version: _unverifiedVersion, ...withoutVersion } = instance;
          return {
            kind: "incompatible",
            instance: withoutVersion,
          };
        }
        const supported = isSupportedGrokCliVersion(rawToken);
        return {
          kind: supported ? "supported" : "incompatible",
          instance: {
            ...instance,
            version: supported ? rawToken.replace(/^v/i, "") : rawToken,
          },
        };
      }),
    );
    return {
      instances: classifications
        .filter((entry): entry is Extract<GrokClassification, { kind: "supported" }> => entry.kind === "supported")
        .map((entry) => entry.instance),
      incompatibleInstances: classifications
        .filter((entry): entry is Extract<GrokClassification, { kind: "incompatible" }> => entry.kind === "incompatible")
        .map((entry) => entry.instance),
      rejectedInstances: classifications
        .filter((entry): entry is Extract<GrokClassification, { kind: "rejected" }> => entry.kind === "rejected")
        .map((entry) => entry.instance),
    };
  }
  if (group.strategyId !== "kimi") {
    return { instances: mapped, incompatibleInstances: [], rejectedInstances: [] };
  }

  const env = buildPwrAgentChildProcessEnv(options?.env ?? process.env);
  const readVersionOutput =
    options?.readVersionOutput
    ?? ((command: string, probeEnv: NodeJS.ProcessEnv) =>
      defaultReadVersionOutput(command, probeEnv, ACP_IDENTITY_PROBE_TIMEOUT_MS, options?.signal));
  const classifications = await Promise.all(
    mapped.map(async (instance) => {
      let output: string | undefined;
      if (!options?.signal?.aborted) {
        try {
          output = await readVersionOutput(instance.command, env);
        } catch {
          // The discovery kit already proved the command runnable. If this
          // identity-only second probe races an install change, retain the parsed
          // version fallback below instead of dropping a possibly valid agent.
        }
      }
      return {
        instance,
        legacy: isLegacyPythonKimiCli({ output, version: instance.version }),
      };
    }),
  );
  return {
    instances: classifications
      .filter((entry) => !entry.legacy)
      .map((entry) => entry.instance),
    incompatibleInstances: classifications
      .filter((entry) => entry.legacy)
      .map((entry) => entry.instance),
    rejectedInstances: [],
  };
}

export function isLegacyPythonKimiCli(params: {
  output?: string;
  version?: string;
}): boolean {
  const output = params.output?.trim() ?? "";
  if (/^kimi-code(?:\.exe)?\s+v?\d/i.test(output)) {
    return false;
  }
  if (
    /python version\s*:/i.test(output)
    || /^kimi(?:-cli)?(?:\s+version\s*:|,\s*version)\s*v?\d/i.test(output)
  ) {
    return true;
  }

  // The deprecated Python kimi-cli line is 1.x. Kimi Code skipped 1.x and
  // went from 0.x straight to 2.x, and 2.x prints a bare version with no
  // product prefix, so 1.x is the only range the version alone can call
  // legacy. This fallback covers wrappers that suppress the product prefix
  // while preserving the parsed discovery version.
  const major = Number.parseInt(params.version?.split(".")[0] ?? "", 10);
  return major === 1;
}

function isProbeAbortError(error: unknown): boolean {
  if (!error || typeof error !== "object") {
    return false;
  }
  const candidate = error as {
    name?: unknown;
    code?: unknown;
  };
  return candidate.name === "AbortError" || candidate.code === "ABORT_ERR";
}

function isProbeTimeoutError(error: unknown): boolean {
  if (!error || typeof error !== "object") {
    return false;
  }
  const candidate = error as {
    name?: unknown;
    code?: unknown;
    killed?: unknown;
    message?: unknown;
  };
  return (
    candidate.killed === true
    || candidate.name === "TimeoutError"
    || candidate.code === "ETIMEDOUT"
    || (typeof candidate.message === "string" && /timed?\s*out/i.test(candidate.message))
  );
}

function makeDefaultDiscoveryProbe(
  env: NodeJS.ProcessEnv,
): NonNullable<LocalAcpDiscoveryOptions["probe"]> {
  const probeBaseEnv: NodeJS.ProcessEnv = {
    ...buildPwrAgentChildProcessEnv(env),
    NO_COLOR: "1",
  };
  return async (command, args, probeOptions = {}) => {
    if (probeOptions.signal?.aborted) {
      const abortError = new Error(`acp probe aborted: ${command}`);
      abortError.name = "AbortError";
      throw abortError;
    }
    const rawTimeoutMs = probeOptions.timeoutMs;
    const timeoutMs =
      rawTimeoutMs !== undefined && Number.isFinite(rawTimeoutMs)
        ? Math.max(1, Math.floor(rawTimeoutMs))
        : DEFAULT_ACP_PROBE_TIMEOUT_MS;
    const launchEnv = prependCommandDirToPath(command, probeBaseEnv);
    const invocation = createCommandInvocation({
      command,
      args,
      env: launchEnv,
    });
    const controller = new AbortController();
    let timedOut = false;
    const onAbort = () => controller.abort();
    probeOptions.signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    const expired = new Promise<"expired">((resolve) => {
      controller.signal.addEventListener("abort", () => resolve("expired"), {
        once: true,
      });
    });
    try {
      const execution = execFile(invocation.command, invocation.args, {
        env: launchEnv,
        timeout: timeoutMs,
        signal: controller.signal,
        maxBuffer: 1024 * 1024,
        windowsHide: true,
        windowsVerbatimArguments: invocation.windowsVerbatimArguments,
      }).then(
        (result) => ({ ok: true as const, result }),
        (error) => ({ ok: false as const, error }),
      );
      const settled = await Promise.race([execution, expired]);
      if (settled === "expired") {
        if (timedOut) {
          const timeoutError = new Error(
            `acp probe did not answer within ${timeoutMs}ms: ${command}`,
          );
          timeoutError.name = "TimeoutError";
          throw timeoutError;
        }
        const abortError = new Error(`acp probe aborted: ${command}`);
        abortError.name = "AbortError";
        throw abortError;
      }
      if (!settled.ok) {
        if (timedOut) {
          const timeoutError = new Error(
            `acp probe did not answer within ${timeoutMs}ms: ${command}`,
          );
          timeoutError.name = "TimeoutError";
          throw timeoutError;
        }
        if (probeOptions.signal?.aborted) {
          const abortError = new Error(`acp probe aborted: ${command}`);
          abortError.name = "AbortError";
          throw abortError;
        }
        throw settled.error;
      }
      return settled.result;
    } finally {
      clearTimeout(timer);
      probeOptions.signal?.removeEventListener("abort", onAbort);
    }
  };
}

async function defaultReadVersionOutput(
  command: string,
  env: NodeJS.ProcessEnv,
  timeoutMs = ACP_IDENTITY_PROBE_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const probe = makeDefaultDiscoveryProbe(env);
  const result = await probe(command, ["--version"], { timeoutMs, signal });
  const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`.trim();
  return output || undefined;
}

function legacyKimiUnavailableRecord(params: {
  group: DiscoveredAcpAgentGroup;
  incompatibleInstances: AcpAgentInstance[];
  rejectedInstances: AcpRejectedAgentInstance[];
  now: number;
}): AcpInstalledAgentRecord {
  const active = params.incompatibleInstances[0];
  const strategy = strategyById(params.group.strategyId);
  const versionLabel = active?.version ? ` v${active.version}` : "";
  const commandLabel = active?.command ? ` at ${active.command}` : "";
  const registryAgent: AcpRegistryAgent = {
    id: params.group.strategyId,
    backendId: params.group.backendId as AcpBackendId,
    name: params.group.name,
    ...(active?.version !== undefined ? { version: active.version } : {}),
    authors: strategy?.authors ?? [],
    ...(strategy?.license !== undefined ? { license: strategy.license } : {}),
    ...(strategy?.repositoryUrl !== undefined
      ? { repositoryUrl: strategy.repositoryUrl }
      : {}),
    distributions: [],
    distributionKinds: ["local"],
    auth: { required: false, methods: ["agent-managed"] },
    raw: { source: "legacy-local-cli" },
  };
  return {
    backendId: params.group.backendId as AcpBackendId,
    registryId: params.group.strategyId,
    name: params.group.name,
    ...(active?.version !== undefined ? { version: active.version } : {}),
    distributionKind: "local",
    distributionSource: `${active?.command ?? "kimi"} (legacy kimi-cli ignored)`,
    installStatus: "unavailable",
    authStatus: "not-required",
    verificationStatus: "not-applicable",
    allowlistRuleId: "local-kimi-cli",
    installedAt: params.now,
    updatedAt: params.now,
    lastError: `Legacy Python kimi-cli${versionLabel} was found${commandLabel} and was ignored. PwrAgent requires the current Kimi Code CLI. Install Kimi Code, then refresh discovery.`,
    capabilities: acpAgentCapabilitiesForRegistryId(params.group.strategyId),
    registryAgent,
    instances: [],
    incompatibleInstances: params.incompatibleInstances,
    ...(params.rejectedInstances.length > 0
      ? { rejectedInstances: params.rejectedInstances }
      : {}),
  };
}

function unsupportedGrokUnavailableRecord(params: {
  group: DiscoveredAcpAgentGroup;
  incompatibleInstances: AcpAgentInstance[];
  rejectedInstances: AcpRejectedAgentInstance[];
  now: number;
}): AcpInstalledAgentRecord {
  const active = params.incompatibleInstances[0];
  const strategy = strategyById(params.group.strategyId);
  const normalizedVersion = active?.version?.trim().replace(/^v/i, "");
  const versionLabel = normalizedVersion ? ` v${normalizedVersion}` : "";
  const commandLabel = active?.command ? ` at ${active.command}` : "";
  const belowFloor = compareGrokCliVersionToMinimum(active?.version) === -1;
  const registryAgent: AcpRegistryAgent = {
    id: params.group.strategyId,
    backendId: params.group.backendId as AcpBackendId,
    name: params.group.name,
    ...(active?.version !== undefined ? { version: active.version } : {}),
    authors: strategy?.authors ?? [],
    ...(strategy?.license !== undefined ? { license: strategy.license } : {}),
    ...(strategy?.repositoryUrl !== undefined
      ? { repositoryUrl: strategy.repositoryUrl }
      : {}),
    distributions: [],
    distributionKinds: ["local"],
    auth: { required: false, methods: ["agent-managed"] },
    raw: { source: "unsupported-local-cli" },
  };
  return {
    backendId: params.group.backendId as AcpBackendId,
    registryId: params.group.strategyId,
    name: params.group.name,
    ...(active?.version !== undefined ? { version: active.version } : {}),
    distributionKind: "local",
    distributionSource: `${active?.command ?? "grok"} (unsupported Grok CLI version)`,
    installStatus: "unavailable",
    authStatus: "not-required",
    verificationStatus: "not-applicable",
    allowlistRuleId: "local-grok-cli",
    installedAt: params.now,
    updatedAt: params.now,
    lastError: belowFloor && versionLabel
      ? `Grok CLI${versionLabel} was found${commandLabel}, which is older than the minimum supported version ${MINIMUM_GROK_CLI_VERSION}. PwrAgent requires Grok CLI ${MINIMUM_GROK_CLI_VERSION} or later. Update Grok CLI, then refresh discovery.`
      : `Grok CLI${normalizedVersion ? ` (${normalizedVersion})` : ""} was found${commandLabel}, but its version could not be verified. PwrAgent requires Grok CLI ${MINIMUM_GROK_CLI_VERSION} or later. Update Grok CLI, then refresh discovery.`,
    capabilities: acpAgentCapabilitiesForRegistryId(params.group.strategyId),
    registryAgent,
    instances: [],
    incompatibleInstances: params.incompatibleInstances,
    ...(params.rejectedInstances.length > 0
      ? { rejectedInstances: params.rejectedInstances }
      : {}),
  };
}

function rejectedAcpAgentRecord(params: {
  group: DiscoveredAcpAgentGroup;
  rejectedInstances: AcpRejectedAgentInstance[];
  now: number;
}): AcpInstalledAgentRecord {
  const rejected = params.rejectedInstances[0];
  const strategy = strategyById(params.group.strategyId);
  const registryAgent: AcpRegistryAgent = {
    id: params.group.strategyId,
    backendId: params.group.backendId as AcpBackendId,
    name: params.group.name,
    ...(rejected?.version !== undefined ? { version: rejected.version } : {}),
    authors: strategy?.authors ?? [],
    ...(strategy?.license !== undefined ? { license: strategy.license } : {}),
    ...(strategy?.repositoryUrl !== undefined
      ? { repositoryUrl: strategy.repositoryUrl }
      : {}),
    distributions: [],
    distributionKinds: ["local"],
    auth: { required: false, methods: ["agent-managed"] },
    raw: { source: "rejected-local-cli" },
  };
  return {
    backendId: params.group.backendId as AcpBackendId,
    registryId: params.group.strategyId,
    name: params.group.name,
    ...(rejected?.version !== undefined ? { version: rejected.version } : {}),
    distributionKind: "local",
    distributionSource: `${rejected?.command ?? params.group.strategyId} (ACP verification failed)`,
    installStatus: "unavailable",
    authStatus: "not-required",
    verificationStatus: "not-applicable",
    allowlistRuleId: `local-${params.group.strategyId}-cli`,
    installedAt: params.now,
    updatedAt: params.now,
    lastError: rejectedAcpCandidateMessage(rejected),
    capabilities: acpAgentCapabilitiesForRegistryId(params.group.strategyId),
    registryAgent,
    instances: [],
    rejectedInstances: params.rejectedInstances,
  };
}

function rejectedAcpCandidateMessage(
  rejected: AcpRejectedAgentInstance | undefined,
): string {
  const command = rejected?.command ?? "The detected executable";
  switch (rejected?.reason) {
    case "probe-timed-out":
      return `${command} was found, but its ACP verification timed out. Select Check again in Setup to try again.`;
    case "version-probe-failed":
      return `${command} was found, but its version check failed.`;
    case "acp-help-mismatch":
      return `${command} was found, but its help output did not identify an ACP-capable CLI.`;
    default:
      return `${command} was found, but PwrAgent could not verify ACP support.`;
  }
}

/**
 * Builds the kit's options for both entry points, so an option added here
 * reaches the record view and the per-registryId view together instead of
 * silently diverging between them.
 */
function kitDiscoveryOptions(
  options: DiscoverAcpAgentInstancesOptions | undefined,
  strategies: readonly AcpAgentStrategy[],
  probe?: LocalAcpDiscoveryOptions["probe"],
): LocalAcpDiscoveryOptions {
  const pathProbeRootDir = options?.pathProbeRootDir;
  const overrides: Record<string, string> = {};
  for (const [registryId, pref] of Object.entries(options?.preferences ?? {})) {
    const override = pref.overridePath?.trim();
    if (override) {
      overrides[registryId] = override;
    }
  }
  for (const [registryId, pinned] of Object.entries(options?.pinnedCommands ?? {})) {
    const trimmed = pinned.trim();
    if (trimmed) {
      overrides[registryId] = trimmed;
    }
  }
  const allStrategiesPinned =
    strategies.length > 0
    && strategies.every((strategy) => Boolean(options?.pinnedCommands?.[strategy.id]?.trim()));
  return {
    strategies: pathProbeRootDir === undefined
      ? strategies
      : strategies.map((strategy) =>
          options?.pinnedCommands?.[strategy.id]?.trim()
            ? strategy
            : {
                ...strategy,
                discoveryProbe: {
                  ...strategy.discoveryProbe,
                  // An absolute command bypasses the kit's PATH lister and prevents
                  // Windows from resolving a bare command from the working directory.
                  command: path.resolve(pathProbeRootDir, strategy.discoveryProbe.command),
                },
              },
        ),
    ...(Object.keys(overrides).length > 0 ? { overrides } : {}),
    ...(probe ? { probe } : {}),
    ...(options?.env ? { env: options.env } : {}),
    ...(options?.signal ? { signal: options.signal } : {}),
    ...(options?.now ? { now: options.now } : {}),
    ...(options?.listExecutables
      ? { listExecutables: options.listExecutables }
      : allStrategiesPinned
        ? { listExecutables: () => [] }
        : {}),
    includeRejectedCandidates: true,
  };
}

function strategiesForEnabledRegistryIds(
  enabledRegistryIds: readonly string[] | undefined,
  fallbackRootDir: string | undefined,
  pinnedCommands?: Readonly<Record<string, string>>,
): readonly AcpAgentStrategy[] {
  let strategies = ACP_DISCOVERY_STRATEGIES;
  if (enabledRegistryIds !== undefined) {
    const enabled = new Set(enabledRegistryIds);
    strategies = strategies.filter((strategy) => enabled.has(strategy.id));
  }
  return strategies.map((strategy) => {
    const pinned = pinnedCommands?.[strategy.id]?.trim();
    if (pinned) {
      return {
        ...strategy,
        discoveryProbe: {
          ...strategy.discoveryProbe,
          command: pinned,
          fallbackCommands: [],
        },
        spawn: {
          ...strategy.spawn,
          command: pinned,
        },
      };
    }
    return fallbackRootDir === undefined
      ? strategy
      : withRebasedFallbackCommands(strategy, fallbackRootDir);
  });
}

/**
 * Rebases a strategy's `$HOME`-relative fallback candidates under `rootDir`
 * and drops the absolute system prefixes. See `fallbackRootDir`: this is how a
 * test confines candidate enumeration to its fixture instead of probing the
 * operator's real installations.
 */
function withRebasedFallbackCommands(
  strategy: AcpAgentStrategy,
  rootDir: string,
): AcpAgentStrategy {
  const home = homedir();
  return {
    ...strategy,
    discoveryProbe: {
      ...strategy.discoveryProbe,
      fallbackCommands: (strategy.discoveryProbe.fallbackCommands ?? []).flatMap(
        (command) => {
          const relative = path.relative(home, command);
          return relative.length === 0
            || relative.startsWith("..")
            || path.isAbsolute(relative)
            ? []
            : [path.join(rootDir, relative)];
        },
      ),
    },
  };
}
