import { ipcMain } from "electron";
import { openExternal } from "../open-external";
import { OPENCODE_SETUP_CHANNEL } from "../../../shared/ipc";
import type { OpenCodeSetupRequest, OpenCodeSetupResult } from "../../../shared/opencode-setup";
import {
  checkLatestOpenCodeRelease,
  installManagedOpenCodeRuntime,
  readManagedOpenCodeStatus,
} from "../../acp/opencode-managed-runtime";
import { createManagedRuntimeProgressReporter } from "../../managed-runtime-progress";
import { isFederationWindowWebContents } from "../window";

/** Opening Settings, or a window starting, reuses a check this recent. */
export const OPENCODE_RELEASE_CHECK_MAX_AGE_MS = 15 * 60_000;

const OPENCODE_INSTALL_GUIDE_URL = "https://opencode.ai/docs";

const accepted: OpenCodeSetupResult = { ok: true };
const failed = (message: string): OpenCodeSetupResult => ({ ok: false, message });

export function registerOpenCodeSetupIpc(options: {
  refresh: (probeCapabilities: boolean, installedCommand?: string) => Promise<void>;
  /**
   * Skip the release check. Unpackaged E2E runs set this so a capture never
   * depends on what npm happens to publish.
   */
  updateChecksDisabled?: boolean;
}): () => void {
  const lifecycle = new AbortController();
  let installing = false;

  async function install(): Promise<OpenCodeSetupResult> {
    if (installing) return failed("An OpenCode installation is already running.");
    installing = true;
    const progress = createManagedRuntimeProgressReporter("opencode");
    try {
      const runtime = await installManagedOpenCodeRuntime({
        progress,
        signal: lifecycle.signal,
      });
      await options.refresh(true, runtime.command).catch(() => undefined);
      progress.ready(runtime.version);
      return { ok: true, runtime: { status: "installed", runtime } };
    } catch {
      const error = "Could not finish setting up OpenCode. Try again or install it manually.";
      if (lifecycle.signal.aborted) progress.idle();
      else progress.failed(error);
      return failed(error);
    } finally {
      installing = false;
    }
  }

  async function checkUpdate(force: boolean): Promise<OpenCodeSetupResult> {
    const runtime = await readManagedOpenCodeStatus();
    if (runtime.status === "unsupported" || options.updateChecksDisabled) {
      return { ok: true, runtime };
    }
    try {
      const release = await checkLatestOpenCodeRelease({
        maxAgeMs: force ? 0 : OPENCODE_RELEASE_CHECK_MAX_AGE_MS,
        signal: lifecycle.signal,
      });
      return { ok: true, runtime, release };
    } catch {
      return failed("Could not check for OpenCode updates. Try again later.");
    }
  }

  async function handle(request: OpenCodeSetupRequest): Promise<OpenCodeSetupResult> {
    if (request?.action === "read") {
      return { ok: true, runtime: await readManagedOpenCodeStatus() };
    }
    if (request?.action === "check-update") {
      return await checkUpdate(request.force === true);
    }
    if (request?.action === "install") {
      return await install();
    }
    if (request?.action === "install-guide") {
      await openExternal(OPENCODE_INSTALL_GUIDE_URL);
      return accepted;
    }
    return failed("Invalid OpenCode setup request.");
  }

  ipcMain.removeHandler(OPENCODE_SETUP_CHANNEL);
  ipcMain.handle(OPENCODE_SETUP_CHANNEL, async (event, request: OpenCodeSetupRequest) => {
    if (!event.senderFrame || event.senderFrame.parent) {
      return failed("OpenCode setup requires the main window.");
    }
    // Every OpenCode setup action reads or mutates this machine's OpenCode
    // install; a Federation viewer window fronts a remote peer and must never
    // touch it.
    if (isFederationWindowWebContents(event.sender)) {
      return failed("A remote window cannot update this machine's OpenCode.");
    }
    try {
      return await handle(request);
    } catch (error) {
      return failed(
        error instanceof Error
          ? error.message
          : "Could not finish OpenCode setup. Try again or install it manually.",
      );
    }
  });
  return () => {
    lifecycle.abort();
    ipcMain.removeHandler(OPENCODE_SETUP_CHANNEL);
  };
}
