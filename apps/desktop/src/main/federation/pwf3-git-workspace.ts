import { devNull } from "node:os";
import { isAbsolute } from "node:path";
import { CommandError } from "@pwragent/owner-core/pwf3-command-receipts";
import { revision } from "@pwragent/federation/pwf3/cbor";
import { WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import { workspacePatchLimit, type ThreadKey, type ViewerWorkspace } from "@pwragent/shared/contracts/pwf3-registry";
import { readStatusWithoutNestedWorktrees } from "@pwragent/shared/nested-worktree-pathspec";
import type { DesktopBackendRegistry } from "../app-server/backend-registry";
import { runGitCommand } from "../app-server/git-executable";
import type { OwnerQueries } from "../app-server/pwf3-domain-dispatch";
import { parsePullRequestReferenceUrl, buildPullRequestReferenceUrl } from "../pr-status/forge-reference";
import { local, truncateUtf8 } from "./pwf3-desktop-domain-adapter";
import type { createDesktopEventPublisher } from "./pwf3-desktop-event-publisher";

type Query = Parameters<OwnerQueries["gitWorkingState"]>[1];
type Publisher = Pick<ReturnType<typeof createDesktopEventPublisher>, "capture">;
type Registry = Pick<DesktopBackendRegistry, "readViewerWorkspace">;
type Checkout = NonNullable<Awaited<ReturnType<Registry["readViewerWorkspace"]>>>;
type Output = { text: string; partial: boolean };
type Pending = { abort: AbortController; result: Promise<Output>; readers: number };

function bounded(value: string, limit: number) {
  return truncateUtf8(value.replace(/[\ud800-\udfff]/gu, "\ufffd"), limit);
}

async function git(path: string, args: string[], limit: number, signal: AbortSignal): Promise<Output> {
  // Resolve only from the owner's checkout. Inherited Git locations (e.g.
  // from a hook), config, or a lazy fetch cannot redirect an inspection.
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key))),
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: devNull,
    GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "", GIT_TERMINAL_PROMPT: "0",
  };
  try {
    const { stdout } = await runGitCommand(path, ["--no-optional-locks", "-c", "core.fsmonitor=false", ...args], {
      env, purpose: "working-state", signal, timeout: 5000, maxBuffer: limit,
    });
    return { text: stdout, partial: false };
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof Error && "code" in error && error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER"
      && "stdout" in error && typeof error.stdout === "string" && error.message.startsWith("stdout")) {
      return { text: bounded(error.stdout, limit), partial: true };
    }
    // Never relay stderr, command lines or absolute owner paths.
    throw new CommandError(E.ERR_RESOURCE_NOT_FOUND);
  }
}

async function status(path: string, signal: AbortSignal) {
  let partial = false;
  const text = await readStatusWithoutNestedWorktrees({
    cwd: path,
    statusArgs: ["status", "--porcelain=v2", "-z", "--branch", "--no-renames", "--ignore-submodules=all", "--untracked-files=normal"],
    async git(args) {
      // A thread may work in a subdirectory. Even nested worktree exclusions
      // must not switch the positive pathspec to the entire repository.
      if (args[0] === "status") {
        const split = args.indexOf("--");
        if (split === -1) args = [...args, "--", "."];
        else args = [...args.slice(0, split + 1), ".", ...args.slice(split + 2)];
      }
      const output = await git(path, args, 128 * 1024, signal);
      partial ||= output.partial;
      return output.text;
    },
  });
  signal.throwIfAborted();
  return { text, partial };
}

function projection(checkout: Checkout, thread: ThreadKey, result: Output): ViewerWorkspace {
  const { text, partial } = result;
  const view: ViewerWorkspace = {
    revision: revision(Buffer.from(JSON.stringify([thread.backend, thread.threadId, checkout.path, text]))).subarray(0, 16),
    staged: 0, unstaged: 0, conflicts: 0, untracked: 0, partial, pulls: [], morePulls: checkout.morePulls,
  };
  // With -z even header lines end at NUL. A clipped last record cannot
  // contribute a path, branch, count or commit to the selected view.
  const entries = text.split("\0");
  entries.pop();
  for (const entry of entries) {
    const kind = entry[0];
    if (entry.startsWith("# branch.oid ")) {
      const head = entry.slice(13);
      if (/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(head)) view.head = head;
      else if (head !== "(initial)") view.partial = true;
    } else if (entry.startsWith("# branch.head ")) {
      const branch = entry.slice(14);
      if (branch && branch !== "(detached)") view.branch = truncateUtf8(branch, 512);
    } else if (entry.startsWith("# branch.upstream ")) {
      const upstream = entry.slice(18);
      if (upstream) view.upstream = truncateUtf8(upstream, 512);
    } else if (entry.startsWith("# branch.ab ")) {
      const pair = /^# branch\.ab \+(\d+) -(\d+)$/.exec(entry);
      if (pair) {
        view.ahead = Number(pair[1]);
        view.behind = Number(pair[2]);
      }
    } else if (kind === "?") view.untracked++;
    else if (kind === "u") view.conflicts++;
    else if (kind === "1" && entry.length >= 4) {
      if (entry[2] !== ".") view.staged++;
      if (entry[3] !== ".") view.unstaged++;
    } else if (kind !== "#") view.partial = true;
  }
  for (const pr of checkout.prs) {
    const ref = pr.url && parsePullRequestReferenceUrl(pr.url);
    if (!ref || (ref.kind !== "github" && ref.kind !== "gitlab")) continue;
    const url = buildPullRequestReferenceUrl(ref);
    if (Buffer.byteLength(url) > 1024 || ref.number > 0xffffffff || view.pulls.length >= 8) {
      view.morePulls = true;
      break;
    }
    view.pulls.push({ url, number: ref.number, title: bounded(pr.title ?? "", 512) });
  }
  return view;
}

/** Share an in-flight process, never a saved result or an authorization.
 * Every consumer observes its own thread, access checks and snapshot cursor. */
export function viewerWorkspaces(options: {
  owner: string;
  registry: Registry;
  publisher: Publisher;
  lifetime(viewer: string): AbortSignal | undefined;
}) {
  const active = new Map<string, Pending>();
  const patches = new Map<string, { changed: AbortController; readers: number }>();
  let running = 0;
  const read = async (key: string, signal: AbortSignal, start: (stop: AbortSignal) => Promise<Output>) => {
    signal.throwIfAborted();
    let operation = active.get(key);
    if (!operation) {
      if (running >= 16) throw new CommandError(E.ERR_OVERLOADED_BUSY);
      const abort = new AbortController();
      const pending = { abort, result: start(abort.signal), readers: 0 };
      active.set(key, pending);
      running++;
      const release = () => {
        running--;
        if (active.get(key) === pending) active.delete(key);
      };
      void pending.result.then(release, release);
      operation = pending;
    }
    const joined = operation;
    joined.readers++;
    const stop = Promise.withResolvers<never>();
    const cancel = () => stop.reject(signal.reason);
    signal.addEventListener("abort", cancel, { once: true });
    try {
      const result = await Promise.race([joined.result, stop.promise]);
      signal.throwIfAborted();
      return result;
    } finally {
      signal.removeEventListener("abort", cancel);
      if (!--joined.readers) {
        if (active.get(key) === joined) active.delete(key);
        joined.abort.abort();
      }
    }
  };
  async function resolve(thread: ThreadKey, caller: Query) {
    caller.signal.throwIfAborted();
    const selected = await options.registry.readViewerWorkspace(local(thread));
    if (!selected || !isAbsolute(selected.path)) throw new CommandError(E.ERR_RESOURCE_NOT_FOUND);
    caller.signal.throwIfAborted();
    return selected;
  }
  const scan = (path: string, signal: AbortSignal) => read(path, signal, stop => status(path, stop));
  return {
    invalidate(path: string) {
      // In-flight status readers have the pre-change cursor. Let them
      // subscribe and replay the invalidation, but never admit a new reader
      // to their scan. A patch has no replay log, so it must fail closed.
      active.delete(path);
      const group = patches.get(path);
      if (group) {
        patches.delete(path);
        group.changed.abort(new CommandError(E.ERR_CONFLICT));
      }
    },
    async working(thread: ThreadKey, caller: Query) {
      const viewer = caller.authenticatedOrigin;
      const lifetime = options.lifetime(viewer);
      if (!lifetime || lifetime.aborted) throw new CommandError(E.ERR_PEER_DISCONNECTED);
      const selected = await resolve(thread, caller);
      const { path } = selected;
      const scope = { owner: options.owner, thread, selected: true as const };
      const { typedState, snapshot } = await options.publisher.capture(viewer, { topic: "git", scope, path },
        lifetime, caller.signal, async () => {
          const observation = await scan(path, AbortSignal.any([lifetime, caller.signal]));
          const current = await resolve(thread, caller);
          if (current.path !== path) throw new CommandError(E.ERR_CURSOR_EXPIRED);
          return projection(current, thread, observation);
        });
      return { workspace: typedState, snapshot };
    },
    async patch(thread: ThreadKey, expected: Uint8Array, caller: Query) {
      const { path } = await resolve(thread, caller);
      const lifetime = options.lifetime(caller.authenticatedOrigin);
      if (!lifetime || lifetime.aborted) throw new CommandError(E.ERR_PEER_DISCONNECTED);
      const group = patches.get(path) ?? { readers: 0, changed: new AbortController() };
      patches.set(path, group);
      group.readers++;
      const signal = AbortSignal.any([caller.signal, lifetime, group.changed.signal]);
      try {
        const current = projection({ path, prs: [], morePulls: false }, thread, await scan(path, signal));
        if (!current.head || !Buffer.from(current.revision).equals(expected)) throw new CommandError(E.ERR_CONFLICT);
        const head = current.head;
        const output = await read(JSON.stringify(["diff", path, head]), signal, stop =>
          git(path, ["diff", "--no-ext-diff", "--no-textconv", "--no-color", "--no-renames", "--ignore-submodules=all",
            "--relative", head, "--", "."], workspacePatchLimit, stop));
        if ((await resolve(thread, caller)).path !== path) throw new CommandError(E.ERR_CONFLICT);
        signal.throwIfAborted();
        const patch = bounded(output.text, workspacePatchLimit);
        return { revision: expected, patch, truncated: output.partial || patch.length !== output.text.length };
      } finally {
        if (!--group.readers && patches.get(path) === group) patches.delete(path);
      }
    },
  };
}
