import { ipcMain } from "electron";
import { openExternal } from "../open-external";
import { GROK_SETUP_CHANNEL } from "../../../shared/ipc";
import type { GrokSetupRequest, GrokSetupResult } from "../../../shared/grok-setup";
import {
  planGrokCliUpdateOnDisk,
  runGrokCliUserUpdate,
  type ExternalGrokTarget,
  type GrokCliUpdateInvocationPlan,
  type GrokCliUserUpdateResult,
} from "../../acp/grok-cli-user-update";
import {
  checkLatestGrokRelease,
  installManagedGrokRuntime,
  readManagedGrokStatus,
} from "../../acp/grok-managed-runtime";
import { createManagedRuntimeProgressReporter } from "../../managed-runtime-progress";
import { isFederationWindowWebContents } from "../window";

/** Opening Settings, or a window starting, reuses a check this recent. */
export const GROK_RELEASE_CHECK_MAX_AGE_MS = 15 * 60_000;

const GROK_INSTALL_GUIDE_URL = "https://docs.x.ai/build/overview";

const accepted: GrokSetupResult = { ok: true };
const failed = (message: string): GrokSetupResult => ({ ok: false, message });

export function registerGrokSetupIpc(options: {
  refresh: (probeCapabilities: boolean, installedCommand?: string) => Promise<void>;
  /**
   * Skip the release check. Unpackaged E2E runs set this so a capture never
   * depends on what SpaceXAI happens to publish.
   */
  updateChecksDisabled?: boolean;
  /**
   * The operator's own xAI Grok CLI, which `grok update` updates in place.
   * Absent, PwrAgent offers only the managed build.
   */
  externalUpdate?: {
    readTarget: () => ExternalGrokTarget | undefined;
    resolveEnv: () => Promise<NodeJS.ProcessEnv>;
    /** Store the confirmed version and update status on the Grok record. */
    record: (target: ExternalGrokTarget, result: Extract<GrokCliUserUpdateResult, { ok: true }>) => void;
    /** Tell every window the stored status changed, so none keeps the offer. */
    notifyUpdated?: () => void;
    plan?: (command: string, env: NodeJS.ProcessEnv) => Promise<GrokCliUpdateInvocationPlan>;
    run?: (params: Parameters<typeof runGrokCliUserUpdate>[0]) => Promise<GrokCliUserUpdateResult>;
  };
}): () => void {
  const lifecycle = new AbortController();
  let installing = false;
  let updatingExternal = false;

  async function install(): Promise<GrokSetupResult> {
    if (installing || updatingExternal) return failed("A Grok Build installation is already running.");
    installing = true;
    const progress = createManagedRuntimeProgressReporter("grok");
    try {
      const runtime = await installManagedGrokRuntime({
        progress,
        signal: lifecycle.signal,
      });
      // Probe the new binary before broadcasting `progress.ready` so every
      // window's `listAcpAgents({ refresh: false })` sees the updated
      // `activeCommand` and capabilities immediately; a discovery error never
      // rolls back the active verified runtime.
      await options.refresh(true, runtime.command).catch(() => undefined);
      progress.ready(runtime.version);
      return { ok: true, runtime: { status: "installed", runtime } };
    } catch {
      const error = "Could not finish setting up Grok Build. Try again or install it manually.";
      if (lifecycle.signal.aborted) progress.idle();
      else progress.failed(error);
      return failed(error);
    } finally {
      installing = false;
    }
  }

  /**
   * Only a run needs the operator's terminal environment (Windows takes its
   * `ComSpec` from it); a read plans against this process's, so a notice
   * refresh never resolves a login shell.
   */
  async function planExternal(forRun: boolean): Promise<
    { target: ExternalGrokTarget; env: NodeJS.ProcessEnv; plan: GrokCliUpdateInvocationPlan } | undefined
  > {
    const external = options.externalUpdate;
    const target = external?.readTarget();
    if (!external || !target) return undefined;
    const env = forRun ? await external.resolveEnv() : process.env;
    const plan = await (external.plan ?? planGrokCliUpdateOnDisk)(target.command, env);
    return { target, env, plan };
  }

  async function readExternalUpdate(): Promise<GrokSetupResult> {
    const planned = await planExternal(false);
    if (!planned) return accepted;
    const { canRunUpdate, installedVersion, manager, upgradeCommand } = planned.plan;
    return {
      ok: true,
      externalUpdate: {
        canRunUpdate,
        ...(installedVersion ? { installedVersion } : {}),
        ...(manager ? { manager } : {}),
        ...(upgradeCommand ? { upgradeCommand } : {}),
      },
    };
  }

  async function updateExternal(): Promise<GrokSetupResult> {
    const external = options.externalUpdate;
    if (!external) return failed("PwrAgent cannot update this Grok install.");
    if (installing || updatingExternal) return failed("A Grok update is already running.");
    updatingExternal = true;
    try {
      const planned = await planExternal(true);
      if (!planned) return failed("No xAI Grok CLI is active to update.");
      const result = await (external.run ?? runGrokCliUserUpdate)(planned);
      if (!result.ok) return failed(result.message);
      // Probe the new binary so new sessions launch it, then store the
      // confirmed status last: discovery carries the old one forward.
      await options.refresh(true).catch(() => undefined);
      external.record(planned.target, result);
      external.notifyUpdated?.();
      return {
        ok: true,
        runtime: { status: "installed", runtime: { command: planned.target.command, version: result.version } },
      };
    } finally {
      updatingExternal = false;
    }
  }

  async function checkUpdate(force: boolean): Promise<GrokSetupResult> {
    const runtime = await readManagedGrokStatus();
    if (runtime.status === "unsupported" || options.updateChecksDisabled) {
      return { ok: true, runtime };
    }
    try {
      const release = await checkLatestGrokRelease({
        maxAgeMs: force ? 0 : GROK_RELEASE_CHECK_MAX_AGE_MS,
        signal: lifecycle.signal,
      });
      return { ok: true, runtime, release };
    } catch {
      return failed("Could not check for Grok Build updates. Try again later.");
    }
  }

  async function handle(request: GrokSetupRequest): Promise<GrokSetupResult> {
    if (request?.action === "read") {
      return { ok: true, runtime: await readManagedGrokStatus() };
    }
    if (request?.action === "check-update") {
      return await checkUpdate(request.force === true);
    }
    if (request?.action === "install") {
      return await install();
    }
    if (request?.action === "read-external-update") {
      return await readExternalUpdate();
    }
    if (request?.action === "update-external") {
      return await updateExternal();
    }
    if (request?.action === "install-guide") {
      await openExternal(GROK_INSTALL_GUIDE_URL);
      return accepted;
    }
    return failed("Invalid Grok Build setup request.");
  }

  ipcMain.removeHandler(GROK_SETUP_CHANNEL);
  ipcMain.handle(GROK_SETUP_CHANNEL, async (event, request: GrokSetupRequest) => {
    if (!event.senderFrame || event.senderFrame.parent) {
      return failed("Grok Build setup requires the main window.");
    }
    // Every Grok setup action reads or mutates this machine's Grok install;
    // a Federation viewer window fronts a remote peer and must never touch it.
    if (isFederationWindowWebContents(event.sender)) {
      return failed("A remote window cannot update this machine's Grok.");
    }
    try {
      return await handle(request);
    } catch (error) {
      return failed(
        error instanceof Error
          ? error.message
          : "Could not finish Grok Build setup. Try again or install it manually.",
      );
    }
  });
  return () => {
    lifecycle.abort();
    ipcMain.removeHandler(GROK_SETUP_CHANNEL);
  };
}
