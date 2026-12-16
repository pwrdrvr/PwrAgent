import { execFile } from "node:child_process";
import { codexAppServerHelpListsProfile } from "@pwragent/shared/codex-config-profile";
import { createCommandInvocation } from "@pwrdrvr/agent-transport";

/** Reads `<codex> app-server --help`. Injected in tests, which never spawn Codex. */
export type CodexHelpRunner = (command: string, env: NodeJS.ProcessEnv) => Promise<string>;

const HELP_TIMEOUT_MS = 5_000;

export const runCodexAppServerHelp: CodexHelpRunner = async (command, env) => {
  const invocation = createCommandInvocation({ command, args: ["app-server", "--help"], env });
  return await new Promise<string>((resolve, reject) => {
    execFile(invocation.command, invocation.args, {
      env,
      timeout: HELP_TIMEOUT_MS,
      maxBuffer: 1024 * 1024,
      windowsHide: true,
      windowsVerbatimArguments: invocation.windowsVerbatimArguments,
    }, (error, stdout) => error ? reject(error) : resolve(stdout));
  });
};

/**
 * Whether a Codex's app server takes `--profile`, decided only by what that
 * Codex's own help lists (never its version number). Codex 0.177 refuses the
 * flag on `app-server`, so passing it unconditionally would fail every
 * launch. One successful check per command and version; a failed check
 * counts as no for that launch and is retried on the next.
 */
export class CodexAppServerProfileSupport {
  private readonly checks = new Map<string, Promise<boolean>>();
  private readonly answers = new Map<string, boolean>();
  /** The last answer per command, whatever version it was for. */
  private readonly latest = new Map<string, { supported: boolean; version?: string }>();

  constructor(private readonly run: CodexHelpRunner = runCodexAppServerHelp) {}

  /** The cached answer, without checking. */
  peek(command: string, version: string | undefined): boolean | undefined {
    return this.answers.get(cacheKey(command, version));
  }

  /** The last answer for a command, for Settings, which may not know its version. */
  peekLatest(command: string): { supported: boolean; version?: string } | undefined {
    return this.latest.get(command);
  }

  async check(command: string, version: string | undefined, env: NodeJS.ProcessEnv): Promise<boolean> {
    const key = cacheKey(command, version);
    let pending = this.checks.get(key);
    if (!pending) {
      pending = this.run(command, env).then(
        (help) => {
          const supported = codexAppServerHelpListsProfile(help);
          this.answers.set(key, supported);
          this.latest.set(command, { supported, ...(version ? { version } : {}) });
          return supported;
        },
        () => {
          // A failed read (a timeout under load) is not an answer: the next
          // launch asks again instead of keeping the flag off until restart.
          this.checks.delete(key);
          return false;
        },
      );
      this.checks.set(key, pending);
    }
    return await pending;
  }
}

function cacheKey(command: string, version: string | undefined): string {
  return `${command}\u0000${version ?? ""}`;
}
