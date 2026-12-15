/**
 * Codex's own config profile (`codex -p <name>` / `--profile <name>`): a
 * `<name>.config.toml` file in the Codex home, layered over its
 * `config.toml`. Not PwrAgent's Codex auth profile, which picks the Codex
 * home folder itself.
 */

/** File-name safe and unambiguous as an argument: no path separators or dots. */
const CONFIG_PROFILE_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u;

export const CODEX_CONFIG_PROFILE_SUFFIX = ".config.toml";

export function isValidCodexConfigProfileName(value: unknown): value is string {
  return typeof value === "string" && CONFIG_PROFILE_NAME.test(value);
}

/** The profile a file in the Codex home defines, or undefined for any other file. */
export function codexConfigProfileNameFromFile(fileName: string): string | undefined {
  if (!fileName.endsWith(CODEX_CONFIG_PROFILE_SUFFIX)) return undefined;
  const name = fileName.slice(0, -CODEX_CONFIG_PROFILE_SUFFIX.length);
  return isValidCodexConfigProfileName(name) ? name : undefined;
}

/**
 * Whether a Codex `app-server --help` text lists `--profile`. Codex 0.177
 * accepts `--profile` only on its runtime commands and refuses it on the app
 * server, so PwrAgent passes it only when the selected Codex says it can.
 */
export function codexAppServerHelpListsProfile(helpText: string): boolean {
  return /(?:^|[\s,])--profile(?:[\s=<[]|$)/mu.test(helpText);
}

/** The `app-server` arguments that select a config profile, when supported. */
export function codexConfigProfileArgs(profile: string | undefined, supported: boolean): string[] {
  return supported && isValidCodexConfigProfileName(profile) ? ["--profile", profile] : [];
}
