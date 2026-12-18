import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import type { BackendModelOption } from "@pwragent/shared/contracts/backend";
import { ClaudeBackend } from "../claude/claude-backend";
import { ClaudeSessionStore } from "../claude/claude-session-store";
import type { discoverClaudeModels } from "../claude/claude-models";

vi.mock("../log", () => ({ getMainLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) }));

/*
 * The gateway sign-in writes Claude Code's settings file and the backend reads
 * its remembered rate limits through real file I/O, which finishes on the
 * libuv thread pool after however many event-loop turns a loaded host needs.
 * `slowIo` makes each rename land on a later timer so a replay sees that.
 */
const io = vi.hoisted(() => ({ renameDelayMs: 0 }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const rename = async (...args: Parameters<typeof actual.rename>) => {
    if (io.renameDelayMs > 0) await new Promise<void>((resolve) => setTimeout(resolve, io.renameDelayMs));
    return await actual.rename(...args);
  };
  // `import fs from "node:fs/promises"` reaches rename through the default export.
  const { default: defaultExport } = actual as typeof actual & { default?: typeof actual };
  return { ...actual, rename, ...(defaultExport ? { default: { ...defaultExport, rename } } : {}) };
});

/*
 * The promise: once sign-in and setting changes settle, the model picker
 * holds the catalog of the sign-in Claude Code is using now, under the
 * context window the operator chose. A discovery Claude Code answered for an
 * earlier sign-in or window must never be the one left showing.
 *
 * Modeled provider behavior: Claude Code answers each model discovery with
 * the catalog of the sign-in in force when that discovery started, and
 * discoveries can finish late and out of order (a gateway's /v1/models can
 * take seconds). Sign-in changes happen through PwrAgent's own entry points:
 * the gateway sign-in, the Claude account sign-in, and the gateway sign-out.
 */

type Account = "account" | "gateway" | "signed-out";
type ContextWindow = "1m" | "standard";
type Command =
  | { kind: "check" }
  | { kind: "gatewaySignIn" }
  | { kind: "accountSignIn" }
  | { kind: "signOut" }
  | { kind: "contextWindow"; value: ContextWindow }
  | { kind: "answer"; pick: number };

const command: fc.Arbitrary<Command> = fc.oneof(
  fc.constant({ kind: "check" as const }),
  fc.constant({ kind: "gatewaySignIn" as const }),
  fc.constant({ kind: "accountSignIn" as const }),
  fc.constant({ kind: "signOut" as const }),
  fc.record({ kind: fc.constant("contextWindow" as const), value: fc.constantFrom<ContextWindow>("1m", "standard") }),
  fc.record({ kind: fc.constant("answer" as const), pick: fc.nat({ max: 3 }) }),
);

const FALLBACK = ["sonnet", "opus", "haiku"];

function catalogFor(account: Account, contextWindow: ContextWindow): BackendModelOption[] {
  return [
    { id: `${account}-model[200k]`, label: `${account} model`, current: contextWindow === "standard" },
    { id: `${account}-model[1m]`, label: `${account} model 1M`, current: contextWindow === "1m" },
  ];
}

/**
 * Claude Code's `auth status` check takes a moment. When `slowInspect` is
 * set, it answers a few event-loop turns late, so commands land mid-check.
 */
type Scenario = { slowInspect: boolean; slowIo: boolean; commands: Command[] };

async function replay(commands: Command[], options: { slowInspect?: boolean; slowIo?: boolean } = {}): Promise<void> {
  io.renameDelayMs = options.slowIo ? 100 : 0;
  const root = await mkdtemp(path.join(os.tmpdir(), "pwragent-claude-catalog-"));
  const world: { account: Account; contextWindow?: ContextWindow } = { account: "account" };
  const pendingDiscoveries: Array<() => void> = [];
  let discoveryRequested = Promise.withResolvers<void>();
  const discoverModels = vi.fn(((params: Parameters<typeof discoverClaudeModels>[0]) => new Promise<BackendModelOption[]>((resolve, reject) => {
    // Discovery never disables 1M in env; defaultContextWindow marks the active default.
    expect(params.env.CLAUDE_CODE_DISABLE_1M_CONTEXT).toBeUndefined();
    // Closing the backend aborts discovery, as it stops Claude Code. Without
    // this, a failed assertion leaves close() draining an unanswered query.
    params.signal?.addEventListener("abort", () => reject(new Error("Claude model discovery aborted.")), { once: true });
    const answer = catalogFor(world.account, params.defaultContextWindow ?? "1m");
    pendingDiscoveries.push(() => resolve(answer));
    discoveryRequested.resolve();
  })) as typeof discoverClaudeModels);
  const backend = new ClaudeBackend({
    store: new ClaudeSessionStore(root),
    query: vi.fn() as never,
    emit: async () => {},
    request: async () => ({}),
    cancelRequest: async () => {},
    resolveEnv: async () => ({ PATH: "/fixture" }),
    readContextWindow: () => world.contextWindow,
    claudeSettingsPath: () => path.join(root, "claude-settings.json"),
    openExternal: async () => {},
    discoverModels,
    inspectInstallation: async () => {
      // Claude Code reports the sign-in as it is when the check runs.
      const account = world.account;
      if (options.slowInspect) {
        for (let hop = 0; hop < 3; hop++) await new Promise<void>((resolve) => setImmediate(resolve));
      }
      return account === "signed-out"
      ? { executable: "/fixture/claude", version: "2.1.330", gatewaySignIn: true, authStatus: "sign-in-required" }
      : {
        executable: "/fixture/claude", version: "2.1.330", gatewaySignIn: true, authStatus: "signed-in",
        authMethod: account === "gateway" ? "gateway" : "claude-account",
        ...(account === "gateway" ? { gatewayUrl: "https://gateway.example.com" } : {}),
      };
    },
    signInWithClaudeCode: async () => { world.account = "account"; },
    signOutOfClaudeCode: async () => { world.account = "signed-out"; },
    spawnGatewaySignIn: (() => {
      const child = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
        exitCode: null, signalCode: null, kill: () => true,
      });
      // Claude Code saves the gateway token, then reports done.
      setImmediate(() => {
        world.account = "gateway";
        child.stdout.write(`${JSON.stringify({ state: "done" })}\n`);
      });
      return child;
    }) as never,
  });
  const running = new Set<Promise<unknown>>();
  const fire = (operation: () => Promise<unknown>) => {
    const promise = operation().catch(() => undefined).finally(() => running.delete(promise));
    running.add(promise);
  };
  // Work the backend starts on its own, such as the refresh after a finished
  // gateway sign-in, belongs to no fired call; the backend tracks it here.
  // A catalog refresh keeps its promise in `modelDiscovery`; wait on it too,
  // in case a refresh is started without an owned operation awaiting it.
  const internals = backend as unknown as {
    discoveryOperations: Set<Promise<unknown>>;
    modelDiscovery?: { promise: Promise<void> };
  };
  const ownedWork = internals.discoveryOperations;
  expect(ownedWork).toBeInstanceOf(Set);
  const settle = async () => {
    // Answer every discovery, oldest first. With none waiting, wait for a
    // fired call or owned operation to finish, or for a new discovery, until
    // nothing is left. Real file I/O ends when it ends, not after N turns.
    // Each answer is progress, not elapsed time, so a cap on answers trips
    // only when discoveries keep asking for more, never on a slow host.
    let answered = 0;
    for (;;) {
      const next = pendingDiscoveries.shift();
      if (next) {
        expect(++answered, "discoveries answered in one settle").toBeLessThanOrEqual(1_000);
        next();
        continue;
      }
      const catalogRefresh = internals.modelDiscovery?.promise;
      const outstanding = [...running, ...ownedWork, ...(catalogRefresh ? [catalogRefresh] : [])];
      if (outstanding.length === 0) break;
      discoveryRequested = Promise.withResolvers<void>();
      await Promise.race([discoveryRequested.promise, ...outstanding.map((promise) => promise.then(() => {}, () => {}))]);
    }
  };

  try {
    fire(() => backend.discover());
    await settle();
    for (const cmd of commands) {
      if (cmd.kind === "check") fire(() => backend.discover());
      else if (cmd.kind === "accountSignIn") fire(() => backend.signIn());
      else if (cmd.kind === "gatewaySignIn") fire(() => backend.claudeGateway({ action: "start", url: "https://gateway.example.com" }));
      else if (cmd.kind === "signOut") fire(() => backend.claudeGateway({ action: "signOut", forget: false }));
      else if (cmd.kind === "contextWindow") {
        world.contextWindow = cmd.value;
        fire(() => backend.contextWindowChanged());
      } else if (pendingDiscoveries.length > 0) {
        // A late answer, possibly out of order.
        pendingDiscoveries.splice(cmd.pick % pendingDiscoveries.length, 1)[0]!();
      }
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    await settle();
    const shownModels = backend.summary().launchpadOptions?.models ?? [];
    const shown = shownModels.map((model) => model.id);
    const current = shownModels.filter((model) => model.current).map((model) => model.id);
    const expectedCatalog = world.account === "signed-out" ? [] : catalogFor(world.account, world.contextWindow ?? "1m");
    expect({
      account: world.account,
      contextWindow: world.contextWindow ?? "1m",
      shown,
      current,
    }).toEqual({
      account: world.account,
      contextWindow: world.contextWindow ?? "1m",
      // Signed out, no account's catalog may linger: the picker falls back.
      shown: world.account === "signed-out" ? FALLBACK : expectedCatalog.map((model) => model.id),
      current: world.account === "signed-out" ? [] : expectedCatalog.filter((model) => model.current).map((model) => model.id),
    });
  } finally {
    io.renameDelayMs = 0;
    await backend.close?.().catch?.(() => {});
    await rm(root, { recursive: true, force: true });
  }
}

describe("Claude model catalog across sign-in changes", () => {
  // Caught the reported bug: a finished gateway sign-in re-read only the
  // installation, so the picker kept the Claude account's catalog (or the
  // static Opus/Sonnet/Haiku list) until a manual refresh. A Settings check
  // still running under the account makes the case harder.
  it("shows the gateway's models even when an account discovery was still running", () => replay([
    { kind: "check" },
    { kind: "gatewaySignIn" },
  ]));

  // CI flake (Linux, loaded runner): settling counted event-loop turns, and
  // the gateway's settings write was still on the thread pool when the count
  // ran out, so the replay failed with a sign-in still running.
  it("waits for a gateway sign-in whose settings write outlasts many event-loop turns", () => replay([
    { kind: "check" },
    { kind: "gatewaySignIn" },
  ], { slowIo: true }));

  // Shrunk counterexample (MBT): the context window changed while a discovery
  // under the old window was running; the change reused that discovery and
  // its answer stayed in the picker. Fixed by scoping discoveries to an epoch.
  // Dropping a stale answer is not observable once settled (discoveries run
  // one at a time, so the newest publishes last); it only avoids a brief
  // flash of the old catalog.
  it("shows the standard-window catalog after a change made mid-discovery", () => replay([
    { kind: "check" },
    { kind: "contextWindow", value: "standard" },
  ]));

  // Shrunk counterexample (MBT, slow installation check): the window changed
  // while a discovery was still checking the installation. That discovery
  // had built its launch environment first, so its catalog read ran under the
  // old window and was published under the new epoch.
  it("reads the catalog under the window chosen during an installation check", () => replay([
    { kind: "signOut" },
    { kind: "contextWindow", value: "standard" },
    { kind: "check" },
  ], { slowInspect: true }));

  it("keeps the picker on the current sign-in and window", async () => {
    await fc.assert(fc.asyncProperty(
      fc.record({ slowInspect: fc.boolean(), slowIo: fc.boolean(), commands: fc.array(command, { minLength: 1, maxLength: 10 }) }),
      ({ slowInspect, slowIo, commands }: Scenario) => replay(commands, { slowInspect, slowIo }),
    ), { numRuns: Number(process.env.MBT_RUNS ?? 5) });
  });
});
