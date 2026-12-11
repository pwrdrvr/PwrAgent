/**
 * Variables Chromium sets in PwrAgent's own process after the main script
 * starts. `GtkUi::Initialize` (ui/gtk/gtk_ui.cc) sets `NO_AT_BRIDGE=1` on
 * every Linux start, X11 or Wayland, overwriting any value, so GTK leaves
 * the AT-SPI bridge to Chromium's own accessibility code. A process that
 * inherits it never loads the bridge, and screen readers cannot read it.
 */
const CHROMIUM_STARTUP_ENV_KEYS = ["NO_AT_BRIDGE"] as const;

/** The operator's value of each Chromium startup variable; absent when unset. */
export type StartupEnvironment = Readonly<
  Partial<Record<(typeof CHROMIUM_STARTUP_ENV_KEYS)[number], string>>
>;

/**
 * Records the Chromium startup variables. Call it while the main script is
 * first evaluated: Electron runs that before it initializes GTK.
 */
export function captureStartupEnvironment(env: NodeJS.ProcessEnv): StartupEnvironment {
  const startup: Partial<Record<(typeof CHROMIUM_STARTUP_ENV_KEYS)[number], string>> = {};
  for (const key of CHROMIUM_STARTUP_ENV_KEYS) {
    const value = env[key];
    if (value !== undefined) startup[key] = value;
  }
  return startup;
}

/** Puts the Chromium startup variables back to the operator's values. */
export function restoreStartupEnvironment(
  env: NodeJS.ProcessEnv,
  startup: StartupEnvironment,
): void {
  for (const key of CHROMIUM_STARTUP_ENV_KEYS) {
    const value = startup[key];
    if (value === undefined) {
      delete env[key];
    } else {
      env[key] = value;
    }
  }
}
