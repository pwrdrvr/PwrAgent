import {
  captureStartupEnvironment,
  restoreStartupEnvironment,
  type StartupEnvironment,
} from "../chromium-startup-environment";

/**
 * PwrAgent's environment as the operator started it. This module is
 * evaluated with the main script, which Electron runs before it initializes
 * GTK and Chromium sets `NO_AT_BRIDGE` in this process.
 */
export const startupEnvironment: StartupEnvironment = captureStartupEnvironment(process.env);

/**
 * Gives PwrAgent's own environment the operator's values back once Chromium
 * has started GTK, so every process PwrAgent starts after this inherits
 * them. Call it first when the app is ready: Electron fires ready after
 * `InitializeToolkit`, where Chromium sets `NO_AT_BRIDGE`.
 *
 * Chromium needs the variable only while `gtk_init` runs. at-spi2-atk reads
 * it again only in `atk_bridge_adaptor_init`, and Chromium unsets it before
 * that call when it turns accessibility on, so this process's own
 * accessibility does not change.
 */
export function restoreStartupEnvironmentAfterToolkit(): void {
  if (process.platform !== "linux") return;
  restoreStartupEnvironment(process.env, startupEnvironment);
}

/**
 * Gives PwrAgent's own environment the operator's values back before it
 * starts a successor. Chromium unsets `NO_AT_BRIDGE` again when it turns
 * accessibility on, and the new PwrAgent would record whatever it inherits
 * as the operator's own.
 */
export function restoreStartupEnvironmentForRelaunch(): void {
  restoreStartupEnvironment(process.env, startupEnvironment);
}
