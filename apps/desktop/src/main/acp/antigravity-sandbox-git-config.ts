import { isInsideDirectory } from "../bundled-git";
import { resolvePwragentRoot } from "../profile";
import type { AddThreadTodoInput } from "../thread-todos/thread-todo-service";

/**
 * Antigravity's Auto-mode terminal sandbox reads only the Git files it knows
 * (`~/.gitconfig`, the global excludes file) and denies the rest of the home
 * folder. When `~/.gitconfig` includes another file, Git stops on the
 * unreadable include before it does anything:
 *
 *   fatal: unable to access '/Users/me/.gitconfig-work': Operation not permitted
 *
 * Git opens an `includeIf "hasconfig:remote.*.url:…"` include for every
 * repository, even one whose remotes do not match, and a `gitdir:` include
 * for every repository under that folder. Every git command in those
 * repositories then fails inside the sandbox, and the model asks to run it
 * outside, which needs the operator's approval.
 *
 * `Operation not permitted` (EPERM) is the sandbox's denial. A file the
 * operator cannot read gives `Permission denied` (EACCES) instead.
 */
const SANDBOXED_GIT_CONFIG_FAILURE =
  /^fatal: unable to access '(.+)': Operation not permitted\r?$/mu;

/**
 * A system config PwrAgent generated, `<root>/git/gitconfig-<hash>`, under any
 * PwrAgent root: a dev profile with its own PWRAGENT_HOME can inherit one
 * from the installed app.
 */
const GENERATED_SYSTEM_CONFIG = /[\\/]git[\\/]gitconfig-[0-9a-f]{16}$/u;

/** Keeps the card's detail within its limit. */
const MAX_REPORTED_PATH_LENGTH = 300;

/**
 * The Git config file Antigravity's sandbox kept Git from reading, if this
 * command output shows that failure. The `fatal:` line is Git's own, so the
 * command's shape (an `env` prefix, a subshell, a shell wrapper) does not
 * matter. A URL is a network failure, not a config read. A file inside the
 * PwrAgent root, or a system config generated under another one, is
 * PwrAgent's own, which no include in the operator's `~/.gitconfig` names.
 */
export function readSandboxedGitConfigFailure(output: string | undefined): string | undefined {
  if (!output) return undefined;
  const path = SANDBOXED_GIT_CONFIG_FAILURE.exec(output)?.[1];
  if (
    !path
    || path.length > MAX_REPORTED_PATH_LENGTH
    || /^[a-z][a-z0-9+.-]*:\/\//iu.test(path)
    || isInsideDirectory(resolvePwragentRoot(), path)
    || GENERATED_SYSTEM_CONFIG.test(path)
  ) {
    return undefined;
  }
  return path;
}

/** One open card per unreadable file; re-adding the key merges into it. */
export function sandboxedGitConfigTodoKey(path: string): string {
  return `antigravity-sandbox-git-config:${path}`;
}

export function buildSandboxedGitConfigTodo(path: string): AddThreadTodoInput {
  return {
    key: sandboxedGitConfigTodoKey(path),
    title: "Git can't run in Antigravity's sandbox",
    detail: [
      `Git stopped inside Antigravity's terminal sandbox: \`fatal: unable to access '${path}': Operation not permitted\`.`,
      "Your global Git config includes that file, and the sandbox cannot read it, so every git command fails there.",
      "Antigravity then asks to run git outside the sandbox. In reviews PwrAgent declines those requests, so the reviewer sees less history.",
    ].join(" "),
    items: [
      "Run `git config --global --show-origin --get-regexp '^include'` to find the include that names this file.",
      "An `includeIf \"hasconfig:remote.*.url:…\"` include is read in every repository. Prefer `includeIf \"gitdir:<folder>/\"`, which Git reads only inside that folder.",
      "Or copy the included settings into `~/.gitconfig`, which the sandbox can read.",
    ],
  };
}
