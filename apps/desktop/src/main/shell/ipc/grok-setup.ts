import { ipcMain, shell } from "electron";
import { GROK_SETUP_CHANNEL } from "../../../shared/ipc";
import type { GrokSetupRequest, GrokSetupResult } from "../../../shared/grok-setup";
import {
  checkLatestGrokRelease,
  installManagedGrokRuntime,
  readManagedGrokStatus,
} from "../../acp/grok-managed-runtime";
import { createManagedRuntimeProgressReporter } from "../../managed-runtime-progress";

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
}): () => void {
  const lifecycle = new AbortController();
  let installing = false;

  async function install(): Promise<GrokSetupResult> {
    if (installing) return failed("A Grok Build installation is already running.");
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
    if (request?.action === "install-guide") {
      await shell.openExternal(GROK_INSTALL_GUIDE_URL);
      return accepted;
    }
    return failed("Invalid Grok Build setup request.");
  }

  ipcMain.removeHandler(GROK_SETUP_CHANNEL);
  ipcMain.handle(GROK_SETUP_CHANNEL, async (event, request: GrokSetupRequest) => {
    if (!event.senderFrame || event.senderFrame.parent) {
      return failed("Grok Build setup requires the main window.");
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
