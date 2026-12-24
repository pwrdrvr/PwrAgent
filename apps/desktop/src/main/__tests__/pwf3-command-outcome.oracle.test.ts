import { expect, it, onTestFinished, vi } from "vitest";
import { WireErrorCode as E, wireRetryable } from "@pwragent/shared/contracts/pwf3";
import { mainBoundaryTripwire } from "@pwragent/shared/boundary-tripwire";
import { isOutcomeUnknown } from "../federation/pwf3-command-outcome";
import { DomainCommandRpc } from "../federation/pwf3-domain-command-rpc";
import { network } from "./helpers/pwf3-desktop-network";

// Oracle: the owner's own record of whether it did the work. Once it has, no
// viewer may report a failure, whatever the owner's local result looks like.
const runtime = { environmentId: "environment", environmentName: "Repo", executionTarget: "local", cwd: "/w/r",
  setupStatus: "completed", setupCommand: "install", setupOutput: "ok", setupExitCode: 0 } as const;
const created = { backend: "claude", threadId: "new", executionMode: "auto" } as const;
const directory = { id: "/r", label: "r", path: "/r", worktreePath: "/w/r", kind: "worktree" } as const;

type Network = Awaited<ReturnType<typeof network>>;
const launches = {
  "launchpad.materialize": {
    method: "materializeDirectoryLaunchpad", result: { ...created, workMode: "worktree", turnId: "turn", linkedDirectory: directory },
    run: (backend: Network["backend"]) => backend.materializeDirectoryLaunchpad({
      directoryKey: "dir", operationId: "op", input: [{ type: "text", text: "Go" }],
      worktreeBase: "default_branch", requiredWorkMode: "worktree",
    }),
  },
  "thread.create": {
    method: "startThread", result: created,
    run: (backend: Network["backend"]) => backend.startThread({ backend: "claude" }),
  },
  "thread.fork": {
    method: "forkThread", result: { ...created, sourceThreadId: "t", workMode: "worktree", linkedDirectory: directory },
    run: (backend: Network["backend"]) => backend.forkThread({ backend: "codex", sourceThreadId: "t" }),
  },
} as const;
const tags = Object.keys(launches) as (keyof typeof launches)[];

async function launch(tag: keyof typeof launches, extra: object, routed = false) {
  const { method, result, run } = launches[tag];
  const graph = await network(routed);
  graph.owner.caps.push("launchpad_metadata");
  const effect = vi.fn(async () => ({ ...result, ...extra }));
  Object.assign(tag === "launchpad.materialize" ? graph.owner.desktop.backend : graph.owner.desktop.registry, { [method]: effect });
  return { ...graph, effect, start: () => run(graph.backend) };
}

it.each(tags.flatMap(tag => [false, true].map(routed => [tag, routed] as const)))(
  "%s returns the thread when its setup captured a shell environment (gateway %s)", async (tag, routed) => {
    const { start, effect } = await launch(tag, {
      codexEnvironmentRuntime: { ...runtime, shellEnvironment: { PATH: "/private/bin" }, actionOutput: "private" },
    }, routed);
    const response = await start();
    expect(response).toMatchObject({ threadId: "new", codexEnvironmentRuntime: runtime });
    expect(JSON.stringify(response)).not.toContain("private");
    expect(effect).toHaveBeenCalledOnce();
  });

it.each(tags)("%s survives a local field nobody registered, and reports it", async tag => {
  const { start, effect } = await launch(tag, { addedNextYear: { secret: "private" }, codexEnvironmentRuntime: runtime });
  const response = await start();
  expect(response).toMatchObject({ threadId: "new" });
  expect(JSON.stringify(response)).not.toContain("private");
  expect(effect).toHaveBeenCalledOnce();
  expect(mainBoundaryTripwire.snapshot().events).toContainEqual(expect.objectContaining({
    kind: "federated-reply-field-drift", detailCode: tag + ":addedNextYear",
  }));
});

it.each(tags)("%s reports an unknown outcome when the wire cannot carry its result", async tag => {
  const { start, effect } = await launch(tag, { executionMode: "a mode added next year" });
  const error: unknown = await start().then(() => undefined, (cause: unknown) => cause);
  expect(effect).toHaveBeenCalledOnce();
  expect(isOutcomeUnknown(error)).toBe(true);
});

it.each([
  // A 1.6.39 owner answers this after it created the thread.
  ["the owner ran it but its reply was refused", E.ERR_INVALID_REQUEST, "after", "resolved"],
  ["the reply was too large", E.ERR_ITEM_TOO_LARGE, "after", "resolved"],
  ["the owner stopped before a final receipt", E.ERR_INVALID_REQUEST, "dispatching", "unknown"],
  ["the receipt is unreadable too", E.ERR_INVALID_REQUEST, "unreadable", "unknown"],
  ["the owner refused it first", E.ERR_INVALID_REQUEST, "before", "failed"],
  ["the owner denied it", E.ERR_SCOPE_DENIED, "before", "failed"],
] as const)("tells finished work from a refusal when %s", async (_name, code, when, expected) => {
  const { start, effect } = await launch("launchpad.materialize", {});
  const { dispatch, receipt } = DomainCommandRpc.prototype;
  const replaced = vi.spyOn(DomainCommandRpc.prototype, "dispatch").mockImplementation(async function (this: DomainCommandRpc, ...args) {
    if (when !== "before") await dispatch.apply(this, args);
    return { ok: false, error: { code, retryable: false } };
  });
  const lookups = vi.spyOn(DomainCommandRpc.prototype, "receipt").mockImplementation(async function (this: DomainCommandRpc, ...args) {
    if (when === "unreadable") return { ok: false, error: { code: E.ERR_INVALID_REQUEST, retryable: false } };
    const found = await receipt.apply(this, args);
    if (when !== "dispatching" || !found.ok) return found;
    const { outcome: _outcome, result: _result, ...rest } = found.value;
    return { ok: true, value: { ...rest, state: "dispatching" } as typeof found.value };
  });
  onTestFinished(() => {
    replaced.mockRestore();
    lookups.mockRestore();
  });
  const outcome = await start().then(() => "resolved", error => isOutcomeUnknown(error) ? "unknown" : "failed");
  expect(outcome).toBe(expected);
  expect(effect).toHaveBeenCalledTimes(when === "before" ? 0 : 1);
  expect(lookups.mock.calls.length).toBeLessThanOrEqual(1);
});

// Which code hides the outcome must not matter: an older owner, a relay or a
// closing link can answer any of them after the work is done.
const alwaysUnknown = new Set<E>([E.ERR_PEER_DISCONNECTED, E.ERR_PEER_OFFLINE, E.ERR_DEADLINE_EXCEEDED,
  E.ERR_INTERNAL, E.ERR_STORAGE_IO, E.ERR_BACKEND_UNAVAILABLE]);
it.each(Object.entries(E))("%s never hides a thread that was created, or invents one", async (_name, code) => {
  const { dispatch } = DomainCommandRpc.prototype;
  for (const ran of [true, false]) {
    const { start, effect } = await launch("launchpad.materialize", {});
    const replaced = vi.spyOn(DomainCommandRpc.prototype, "dispatch").mockImplementation(async function (this: DomainCommandRpc, ...args) {
      if (ran) await dispatch.apply(this, args);
      return { ok: false, error: { code, retryable: wireRetryable[code] } };
    });
    const lookups = vi.spyOn(DomainCommandRpc.prototype, "receipt");
    const outcome = await start().then(({ threadId }) => threadId, error => isOutcomeUnknown(error) ? "unknown" : "failed");
    const reads = lookups.mock.calls.length;
    replaced.mockRestore();
    lookups.mockRestore();
    expect({ ran, outcome, effects: effect.mock.calls.length, reads })
      .toEqual({ ran, outcome: ran ? "new" : alwaysUnknown.has(code) ? "unknown" : "failed", effects: Number(ran), reads: 1 });
  }
});
