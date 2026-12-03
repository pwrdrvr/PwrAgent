import {
  evaluateDeliveryLoopTick,
  type FactoryDeliveryLoopStore,
} from "@pwragent/owner-core/factory-delivery-loop";
import {
  defaultFactoryDeliveryLoopConfig,
  type FactoryDeliveryLoopCaps,
  type FactoryDeliveryLoopCommand,
  type FactoryDeliveryLoopConfig,
  type FactoryDeliveryLoopIssueInput,
  type FactoryDeliveryLoopMode,
  type FactoryDeliveryLoopPerTickCaps,
  type FactoryDeliveryLoopPlannedAction,
  type FactoryDeliveryLoopSnapshot,
  type FactoryDeliveryLoopState,
  type FactoryDeliveryLoopTickResult,
} from "@pwragent/shared/factory-delivery-loop";
import { createFactoryDeliveryLoopStorage } from "../storage/factory-admission-storage";

const GITHUB_LOGIN_RE = /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,37}[a-zA-Z0-9])?$/;

export interface FactoryDeliveryLoopLivePorts {
  disarmAutoMerge?: (input: {
    projectKey: string;
    prNumber: number;
    headOid: string;
    reason: string;
  }) => Promise<void>;
  armAutoMerge?: (input: {
    projectKey: string;
    prNumber: number;
    headOid: string;
  }) => Promise<void>;
  dispatchTask?: (input: {
    projectKey: string;
    action: FactoryDeliveryLoopPlannedAction;
    issue: FactoryDeliveryLoopIssueInput;
  }) => Promise<void>;
  transitionIssueState?: (input: {
    projectKey: string;
    issueId: string;
    issueKey: string;
    nextState: FactoryDeliveryLoopState;
    reason: string;
  }) => Promise<void>;
  postEscalationComment?: (input: {
    projectKey: string;
    issueId: string;
    issueKey: string;
    reason: string;
  }) => Promise<void>;
}

export interface FactoryDeliveryLoopRuntimeOptions {
  store?: FactoryDeliveryLoopStore;
  leaseHeld(): boolean;
  readLinearTeamKey?: (projectKey: string) => Promise<string | undefined>;
  ports?: FactoryDeliveryLoopLivePorts;
  now?: () => number;
}

export interface FactoryDeliveryLoopRuntime {
  command(rawRequest: unknown): Promise<FactoryDeliveryLoopSnapshot>;
  evaluateTick(input: {
    projectKey: string;
    issues?: readonly FactoryDeliveryLoopIssueInput[];
    dryRunOverride?: boolean;
  }): Promise<{ snapshot: FactoryDeliveryLoopSnapshot; tick: FactoryDeliveryLoopTickResult }>;
}

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Invalid Factory delivery loop request.");
  }
  return value as Record<string, unknown>;
}

function requireText(value: unknown, field: string, maxLen = 512): string {
  if (typeof value !== "string" || value.trim().length === 0 || value.length > maxLen) {
    throw new Error(`Invalid Factory delivery loop ${field}.`);
  }
  return value.trim();
}

function optionalText(value: unknown, maxLen = 256): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= maxLen ? trimmed : undefined;
}

function parseCapInt(value: unknown, field: string, min = 1, max = 200): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new Error(`Cap '${field}' must be an integer between ${min} and ${max}.`);
  }
  return value;
}

function parseMode(value: unknown): FactoryDeliveryLoopMode {
  if (value === "dry_run" || value === "live") return value;
  throw new Error("Delivery loop mode must be 'dry_run' or 'live'.");
}

function parseCapsPatch(raw: unknown): Partial<Omit<FactoryDeliveryLoopCaps, "perTick">> & {
  perTick?: Partial<FactoryDeliveryLoopPerTickCaps>;
} {
  const input = asRecord(raw);
  const patch: Partial<Omit<FactoryDeliveryLoopCaps, "perTick">> & {
    perTick?: Partial<FactoryDeliveryLoopPerTickCaps>;
  } = {};

  for (const key of [
    "implement",
    "ciFix",
    "reviewFix",
    "mergeQueueFix",
    "noCiTicks",
    "totalAttempts",
    "reviewerBootRetries",
    "infraFailures",
  ] as const) {
    if (input[key] !== undefined) {
      patch[key] = parseCapInt(input[key], key);
    }
  }

  if (input.perTick !== undefined) {
    const rawPerTick = asRecord(input.perTick);
    const perTickPatch: Partial<FactoryDeliveryLoopPerTickCaps> = {};
    for (const key of ["implement", "fix", "reviewer", "preflight", "notifications"] as const) {
      if (rawPerTick[key] !== undefined) {
        perTickPatch[key] = parseCapInt(rawPerTick[key], `perTick.${key}`, 1, 50);
      }
    }
    patch.perTick = perTickPatch;
  }

  return patch;
}

function parseCommand(rawRequest: unknown): FactoryDeliveryLoopCommand {
  const input = asRecord(rawRequest);
  const action = requireText(input.action, "action", 64);
  const projectKey = requireText(input.projectKey, "projectKey", 512);

  switch (action) {
    case "snapshot":
      return {
        action: "snapshot",
        projectKey,
        linearTeamKey: optionalText(input.linearTeamKey, 64),
      };
    case "enroll":
      return {
        action: "enroll",
        projectKey,
        linearTeamKey: optionalText(input.linearTeamKey, 64),
        linearProjectId: optionalText(input.linearProjectId, 128),
      };
    case "set_enrolled":
      if (typeof input.enrolled !== "boolean") {
        throw new Error("set_enrolled requires a boolean 'enrolled' field.");
      }
      return { action: "set_enrolled", projectKey, enrolled: input.enrolled };
    case "set_mode":
      return { action: "set_mode", projectKey, mode: parseMode(input.mode) };
    case "set_preflight":
      if (typeof input.enabled !== "boolean") {
        throw new Error("set_preflight requires a boolean 'enabled' field.");
      }
      return { action: "set_preflight", projectKey, enabled: input.enabled };
    case "update_caps":
      return { action: "update_caps", projectKey, caps: parseCapsPatch(input.caps) };
    case "add_owner_login":
    case "remove_owner_login": {
      const login = requireText(input.login, "login", 64).replace(/^@/, "");
      if (!GITHUB_LOGIN_RE.test(login)) {
        throw new Error("GitHub login must contain 1-39 letters, digits, or hyphens.");
      }
      return { action, projectKey, login };
    }
    case "evaluate_tick":
      return {
        action: "evaluate_tick",
        projectKey,
        ...(Array.isArray(input.issues) ? { issues: input.issues as FactoryDeliveryLoopIssueInput[] } : {}),
        ...(typeof input.dryRunOverride === "boolean" ? { dryRunOverride: input.dryRunOverride } : {}),
      };
    default:
      throw new Error(`Unsupported Factory delivery loop action '${action}'.`);
  }
}

function applyPlannedActionToIssue(
  issue: FactoryDeliveryLoopIssueInput,
  planned: FactoryDeliveryLoopPlannedAction,
  now: number,
): FactoryDeliveryLoopIssueInput {
  let preflightStatus = issue.preflightStatus;
  if (planned.action === "dispatch_preflight") {
    preflightStatus = "running";
  }

  const nextPr = issue.pr
    ? {
      ...issue.pr,
      autoMergeArmed: planned.disarmAutoMerge
        ? false
        : planned.action === "arm_auto_merge"
          ? true
          : issue.pr.autoMergeArmed,
    }
    : undefined;

  const autoMergeDisarmed = planned.autoMergeDisarmed
    ?? (planned.action === "arm_auto_merge" ? undefined : issue.autoMergeDisarmed);

  const previousStateBeforeEscalation = planned.action === "escalate"
    ? issue.state
    : planned.nextState !== "requires_human"
      ? undefined
      : issue.previousStateBeforeEscalation;

  const changed = planned.nextState !== issue.state
    || preflightStatus !== issue.preflightStatus
    || planned.disarmAutoMerge
    || planned.action === "arm_auto_merge"
    || JSON.stringify(planned.nextAttempts) !== JSON.stringify(issue.attempts)
    || JSON.stringify(autoMergeDisarmed) !== JSON.stringify(issue.autoMergeDisarmed)
    || previousStateBeforeEscalation !== issue.previousStateBeforeEscalation;

  if (!changed) return issue;

  return {
    ...issue,
    state: planned.nextState,
    preflightStatus,
    ...(nextPr ? { pr: nextPr } : {}),
    autoMergeDisarmed,
    attempts: planned.nextAttempts,
    previousStateBeforeEscalation,
    updatedAt: now,
  };
}

export function createFactoryDeliveryLoopRuntime(
  options: FactoryDeliveryLoopRuntimeOptions,
): FactoryDeliveryLoopRuntime {
  const store = options.store ?? createFactoryDeliveryLoopStorage();
  const now = options.now ?? Date.now;
  const lastTickByProject = new Map<string, FactoryDeliveryLoopTickResult>();

  async function resolveConfig(projectKey: string, linearTeamKeyHint?: string): Promise<{
    config: FactoryDeliveryLoopConfig;
    linearConnected: boolean;
  }> {
    const stored = store.readConfig(projectKey);
    const policyTeamKey = linearTeamKeyHint ?? await options.readLinearTeamKey?.(projectKey);
    const effectiveTeamKey = stored?.linearTeamKey ?? policyTeamKey;
    const config = stored
      ? {
        ...stored,
        ...(effectiveTeamKey ? { linearTeamKey: effectiveTeamKey } : {}),
      }
      : defaultFactoryDeliveryLoopConfig(projectKey, {
        linearTeamKey: effectiveTeamKey,
        now: 0,
      });
    return {
      config,
      linearConnected: Boolean(effectiveTeamKey || stored?.enrolled),
    };
  }

  function requireLease(): void {
    if (!options.leaseHeld()) {
      throw new Error("Factory delivery loop mutations require the active owner profile lease.");
    }
  }

  function buildSnapshot(
    projectKey: string,
    config: FactoryDeliveryLoopConfig,
    linearConnected: boolean,
    issues: FactoryDeliveryLoopIssueInput[],
    tick?: FactoryDeliveryLoopTickResult,
  ): FactoryDeliveryLoopSnapshot {
    return {
      projectKey,
      linearConnected,
      config,
      issues,
      ...(tick ? { lastTick: tick } : {}),
    };
  }

  async function evaluateTickInternal(input: {
    projectKey: string;
    issues?: readonly FactoryDeliveryLoopIssueInput[];
    dryRunOverride?: boolean;
  }): Promise<{ snapshot: FactoryDeliveryLoopSnapshot; tick: FactoryDeliveryLoopTickResult }> {
    const { config, linearConnected } = await resolveConfig(input.projectKey);
    const currentIssues = input.issues ? [...input.issues] : store.listIssues(input.projectKey);
    const evaluatedAt = now();
    const tick = evaluateDeliveryLoopTick({
      config,
      issues: currentIssues,
      now: evaluatedAt,
      dryRunOverride: input.dryRunOverride,
    });
    lastTickByProject.set(input.projectKey, tick);

    // Dry run: zero side effects and zero SQLite commits.
    if (tick.dryRun) {
      return {
        snapshot: buildSnapshot(input.projectKey, config, linearConnected, currentIssues, tick),
        tick,
      };
    }

    // Live mode: require owner lease before persisting or executing side effects.
    requireLease();

    const actionByIssueId = new Map<string, FactoryDeliveryLoopPlannedAction>();
    for (const action of tick.actions) {
      actionByIssueId.set(action.issueId, action);
    }

    const updatedIssues = currentIssues.map((issue) => {
      const planned = actionByIssueId.get(issue.id);
      return planned ? applyPlannedActionToIssue(issue, planned, evaluatedAt) : issue;
    });

    // Batches all changed issues into at most 1 transaction; 0 commits when idle.
    store.saveIssuesBatch(input.projectKey, updatedIssues);

    const ports = options.ports;
    if (ports) {
      for (const issue of currentIssues) {
        const planned = actionByIssueId.get(issue.id);
        if (!planned) continue;
        // Exact-head safety: always disarm auto-merge BEFORE dispatching any fix.
        if (planned.disarmAutoMerge && issue.pr && ports.disarmAutoMerge) {
          await ports.disarmAutoMerge({
            projectKey: input.projectKey,
            prNumber: issue.pr.number,
            headOid: issue.pr.headOid,
            reason: planned.autoMergeDisarmed?.reason ?? planned.reason,
          });
        }
        if (planned.nextState !== planned.state && ports.transitionIssueState) {
          await ports.transitionIssueState({
            projectKey: input.projectKey,
            issueId: issue.id,
            issueKey: issue.key,
            nextState: planned.nextState,
            reason: planned.reason,
          });
        }
        if (planned.action === "arm_auto_merge" && issue.pr && ports.armAutoMerge) {
          await ports.armAutoMerge({
            projectKey: input.projectKey,
            prNumber: issue.pr.number,
            headOid: issue.pr.headOid,
          });
        } else if (planned.action === "escalate" && ports.postEscalationComment) {
          await ports.postEscalationComment({
            projectKey: input.projectKey,
            issueId: issue.id,
            issueKey: issue.key,
            reason: planned.reason,
          });
        } else if (planned.action.startsWith("dispatch_") && ports.dispatchTask) {
          await ports.dispatchTask({
            projectKey: input.projectKey,
            action: planned,
            issue,
          });
        }
      }
    }

    return {
      snapshot: buildSnapshot(input.projectKey, config, linearConnected, updatedIssues, tick),
      tick,
    };
  }

  async function command(rawRequest: unknown): Promise<FactoryDeliveryLoopSnapshot> {
    const cmd = parseCommand(rawRequest);

    if (cmd.action === "snapshot") {
      const { config, linearConnected } = await resolveConfig(cmd.projectKey, cmd.linearTeamKey);
      const issues = store.listIssues(cmd.projectKey);
      const cachedTick = lastTickByProject.get(cmd.projectKey) ?? (
        config.enrolled && issues.length > 0
          ? evaluateDeliveryLoopTick({ config, issues, now: now(), dryRunOverride: true })
          : undefined
      );
      return buildSnapshot(cmd.projectKey, config, linearConnected, issues, cachedTick);
    }

    if (cmd.action === "evaluate_tick") {
      const result = await evaluateTickInternal({
        projectKey: cmd.projectKey,
        issues: cmd.issues,
        dryRunOverride: cmd.dryRunOverride,
      });
      return result.snapshot;
    }

    requireLease();
    const { config: current, linearConnected } = await resolveConfig(
      cmd.projectKey,
      cmd.action === "enroll" ? cmd.linearTeamKey : undefined,
    );
    const updatedAt = now();
    let nextConfig: FactoryDeliveryLoopConfig = current;

    switch (cmd.action) {
      case "enroll":
        nextConfig = {
          ...current,
          enrolled: true,
          // Opt-in ALWAYS enters dry run first, never straight to live.
          mode: "dry_run",
          ...(cmd.linearTeamKey ? { linearTeamKey: cmd.linearTeamKey } : {}),
          ...(cmd.linearProjectId ? { linearProjectId: cmd.linearProjectId } : {}),
          updatedAt,
        };
        break;
      case "set_enrolled":
        nextConfig = {
          ...current,
          enrolled: cmd.enrolled,
          mode: cmd.enrolled && !current.enrolled ? "dry_run" : current.mode,
          updatedAt,
        };
        break;
      case "set_mode":
        if (!current.enrolled && cmd.mode === "live") {
          throw new Error("Enroll the project in dry run before switching to live mode.");
        }
        nextConfig = { ...current, mode: cmd.mode, updatedAt };
        break;
      case "set_preflight":
        nextConfig = { ...current, preflightEnabled: cmd.enabled, updatedAt };
        break;
      case "update_caps":
        nextConfig = {
          ...current,
          caps: {
            ...current.caps,
            ...cmd.caps,
            perTick: {
              ...current.caps.perTick,
              ...(cmd.caps.perTick ?? {}),
            },
          },
          updatedAt,
        };
        break;
      case "add_owner_login": {
        const lower = cmd.login.toLowerCase();
        const exists = current.ownerLogins.some((entry) => entry.toLowerCase() === lower);
        if (!exists) {
          nextConfig = {
            ...current,
            ownerLogins: [...current.ownerLogins, cmd.login],
            updatedAt,
          };
        }
        break;
      }
      case "remove_owner_login": {
        const lower = cmd.login.toLowerCase();
        const filtered = current.ownerLogins.filter((entry) => entry.toLowerCase() !== lower);
        if (filtered.length !== current.ownerLogins.length) {
          nextConfig = {
            ...current,
            ownerLogins: filtered,
            updatedAt,
          };
        }
        break;
      }
    }

    store.saveConfig(nextConfig);
    const issues = store.listIssues(cmd.projectKey);
    const tick = nextConfig.enrolled && issues.length > 0
      ? evaluateDeliveryLoopTick({ config: nextConfig, issues, now: updatedAt, dryRunOverride: true })
      : undefined;
    if (tick) lastTickByProject.set(cmd.projectKey, tick);
    else lastTickByProject.delete(cmd.projectKey);

    return buildSnapshot(
      cmd.projectKey,
      nextConfig,
      linearConnected || nextConfig.enrolled,
      issues,
      tick,
    );
  }

  return {
    command,
    evaluateTick: evaluateTickInternal,
  };
}
