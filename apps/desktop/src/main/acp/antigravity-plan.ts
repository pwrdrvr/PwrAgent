import { spawn, type SpawnOptions } from "node:child_process";
import { rm } from "node:fs/promises";
import { devNull } from "node:os";
import { ANTIGRAVITY_ALTERNATE_CREDENTIAL_ENV_VARS } from "@pwragent/shared/antigravity-billing";
import {
  antigravityPlanRefusal,
  antigravityPlanTierFromSession,
  type AntigravityPlanStatus,
} from "../../shared/antigravity-plan.js";
import { resolveHostSpawnEnv } from "../host-spawn-env.js";
import { readAcpClientInfo } from "./acp-client-info.js";
import type { AcpLaunchDescriptor } from "./acp-launch-descriptor.js";
import { AcpStdioJsonRpcTransport, type AcpStdioSpawn } from "./acp-stdio-transport.js";
import type { ResolvedProviderEnvOverlay } from "../settings/provider-env-overlay-resolver.js";
import { createAntigravityLaunchDirectory } from "./antigravity-launch-directory.js";
import { holdAntigravityExecutable, MANAGED_ANTIGRAVITY_ENV } from "./antigravity-runtime-retention.js";

export type AntigravityProbeSpawn = (
  command: string,
  args: string[],
  options: SpawnOptions,
) => ReturnType<AcpStdioSpawn>;

export type AntigravityProbeOptions = {
  spawn?: AntigravityProbeSpawn;
  now?: () => number;
  /** Antigravity's Settings environment rows, such as a proxy it needs to reach Google. */
  resolveProviderEnvOverlay?: () => Promise<ResolvedProviderEnvOverlay | undefined>;
};

/** What opening one ACP session told PwrAgent about the account's plan. */
export type AntigravitySessionProbe =
  | { kind: "session"; plan: AntigravityPlanStatus }
  | { kind: "refused"; plan: AntigravityPlanStatus };

/** Thrown when the probe could not open a session for a non-plan reason. */
export class AntigravitySessionProbeError extends Error {
  constructor() {
    super("Antigravity could not open an ACP session.");
    this.name = "AntigravitySessionProbeError";
  }
}

const ALTERNATE_CREDENTIAL_ENV = new Set<string>(ANTIGRAVITY_ALTERNATE_CREDENTIAL_ENV_VARS);

/**
 * Keep the CLI's home and credential store, without alternate env credentials,
 * so a probe reports the Google sign-in's own plan rather than an API key's.
 */
export function personalAuthEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(env).filter(([key]) => !ALTERNATE_CREDENTIAL_ENV.has(key.toUpperCase())),
  );
}

/**
 * Open one ACP session through the official runtime (`initialize` +
 * `session/new`, no prompt) and read the plan Antigravity reports. A plan
 * refusal (no plan chosen, personal plans blocked, project not allowed)
 * resolves as `refused`; any other failure throws
 * {@link AntigravitySessionProbeError}.
 */
export async function probeAntigravitySession(
  launch: AcpLaunchDescriptor & { cwd: string },
  signal: AbortSignal,
  options: AntigravityProbeOptions = {},
): Promise<AntigravitySessionProbe> {
  const now = options.now ?? Date.now;
  const pipeFailure = Promise.withResolvers<never>();
  const failPipe = () => pipeFailure.reject(new Error("Antigravity session probe pipe failed."));
  const transport = new AcpStdioJsonRpcTransport({
    launchDescriptor: { ...launch, args: [...launch.args, "--log-file", devNull] },
    isolatedLaunchDirectory: launch.cwd,
    ...(options.resolveProviderEnvOverlay ? { resolveProviderEnvOverlay: options.resolveProviderEnvOverlay } : {}),
    // The rows apply before this, so an alternate credential among them is
    // still left out of a personal plan check.
    spawn: (command, args, spawnOptions) => {
      const child = (options.spawn ?? spawn)(command, args, {
        ...spawnOptions,
        env: personalAuthEnv(spawnOptions.env ?? {}),
      });
      // Stream errors are independent of the child process's own error and
      // exit events. Reject the probe even if the process stays alive.
      child.stdin?.on("error", failPipe);
      child.stdin?.on("close", failPipe);
      child.stdout?.on("error", failPipe);
      child.stderr?.on("error", failPipe);
      return child;
    },
  });
  const abort = () => void transport.close().catch(() => undefined);
  signal.addEventListener("abort", abort, { once: true });
  // Rejections that arrive after the race settles must not go unhandled.
  void pipeFailure.promise.catch(() => undefined);
  try {
    signal.throwIfAborted();
    let session: unknown;
    try {
      const initialized = await Promise.race([
        transport.request("initialize", { protocolVersion: 1, clientInfo: readAcpClientInfo() }),
        pipeFailure.promise,
      ]);
      if ((initialized as { protocolVersion?: unknown } | null)?.protocolVersion !== 1) {
        throw new AntigravitySessionProbeError();
      }
      session = await Promise.race([
        transport.request("session/new", { cwd: launch.cwd, mcpServers: [] }),
        pipeFailure.promise,
      ]);
    } catch (error) {
      signal.throwIfAborted();
      const refusal = antigravityPlanRefusal(error instanceof Error ? error.message : undefined);
      if (refusal) return { kind: "refused", plan: { ...refusal, checkedAt: now() } };
      throw new AntigravitySessionProbeError();
    }
    const sessionId = (session as { sessionId?: unknown } | null)?.sessionId;
    if (typeof sessionId !== "string" || !sessionId.trim()) {
      throw new AntigravitySessionProbeError();
    }
    const tier = antigravityPlanTierFromSession(session);
    return {
      kind: "session",
      plan: tier ? { state: "active", ...tier, checkedAt: now() } : { state: "unreported", checkedAt: now() },
    };
  } finally {
    signal.removeEventListener("abort", abort);
    await transport.close().catch(() => {
      throw new Error("Could not stop the Antigravity session probe.");
    });
  }
}

/**
 * Check the plan for the selected Antigravity: hold the exact release the
 * launch resolves to, open one session in a private empty directory, and
 * report what it said. Never throws for a probe failure; that reads as
 * `unavailable` so Settings can offer Check plan again.
 */
export async function checkAntigravityPlan(
  launch: AcpLaunchDescriptor,
  signal: AbortSignal,
  options: AntigravityProbeOptions = {},
): Promise<AntigravityPlanStatus> {
  const now = options.now ?? Date.now;
  const baseEnv = await resolveHostSpawnEnv();
  signal.throwIfAborted();
  const cwd = await createAntigravityLaunchDirectory("pwragent-agy-plan-");
  try {
    signal.throwIfAborted();
    const hold = await holdAntigravityExecutable(
      launch.command, { cwd, env: { ...baseEnv, ...launch.env } }, launch.managedAntigravityFallback,
    );
    try {
      const exact = {
        ...launch,
        args: [...launch.args],
        cwd,
        command: hold.command,
        env: hold.managed ? { ...launch.env, ...MANAGED_ANTIGRAVITY_ENV } : { ...launch.env },
        managedAntigravityFallback: false,
      };
      const probe = await probeAntigravitySession(exact, signal, options);
      return probe.plan;
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof AntigravitySessionProbeError) return { state: "unavailable", checkedAt: now() };
      throw error;
    } finally {
      hold.release();
    }
  } finally {
    await rm(cwd, { recursive: true, force: true }).catch(() => undefined);
  }
}
