import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DesktopSettingsService } from "../settings/desktop-settings-service";

const handlers = new Map<string, (...args: unknown[]) => unknown>();
const tempRoots: string[] = [];

const childProcessMocks = vi.hoisted(() => ({
  execFile: vi.fn(),
  spawn: vi.fn(),
}));

const electronMocks = vi.hoisted(() => ({
  openExternal: vi.fn(async (_url: string): Promise<void> => undefined),
}));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, execFile: childProcessMocks.execFile, spawn: childProcessMocks.spawn };
});
vi.mock("child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, execFile: childProcessMocks.execFile, spawn: childProcessMocks.spawn };
});
vi.mock("electron", () => ({
  app: { getPath: () => os.tmpdir(), isPackaged: false, getVersion: () => "1.6.0-prerelease.1" },
  dialog: { showOpenDialog: vi.fn() },
  ipcMain: {
    handle: vi.fn((channel: string, handler: (...args: unknown[]) => unknown) => {
      handlers.set(channel, handler);
    }),
    removeHandler: vi.fn((channel: string) => {
      handlers.delete(channel);
    }),
  },
  shell: { openExternal: electronMocks.openExternal },
}));

interface MockChild extends EventEmitter {
  stdout: EventEmitter;
  stderr: EventEmitter;
  pid: number;
  killed: boolean;
  kill: ReturnType<typeof vi.fn>;
  profile: string;
}

function makeChild(profile: string, pid: number): MockChild {
  const child = new EventEmitter() as MockChild;
  child.stdout = Object.assign(new EventEmitter(), { setEncoding: vi.fn(), destroy: vi.fn() });
  child.stderr = Object.assign(new EventEmitter(), { setEncoding: vi.fn(), destroy: vi.fn() });
  child.pid = pid;
  child.killed = false;
  child.profile = profile;
  child.kill = vi.fn(() => {
    child.killed = true;
    queueMicrotask(() => child.emit("close", 1));
    return true;
  });
  return child;
}

const flush = async () => {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
  }
};

beforeEach(() => {
  handlers.clear();
  childProcessMocks.spawn.mockReset();
  electronMocks.openExternal.mockReset();
});

afterEach(async () => {
  const { disposeSettingsIpcHandlers } = await import("../shell/ipc/settings");
  disposeSettingsIpcHandlers();
  vi.unstubAllEnvs();
  for (const root of tempRoots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

type ProfileName = "" | "work" | "personal";
type Command =
  | { kind: "start"; profile: ProfileName }
  | { kind: "resolveCommand"; profile: ProfileName }
  | { kind: "cancel"; profile: ProfileName };

const arbProfile = fc.constantFrom<ProfileName>("", "work", "personal");
const arbCommand: fc.Arbitrary<Command> = fc.oneof(
  fc.record({ kind: fc.constant("start" as const), profile: arbProfile }),
  fc.record({ kind: fc.constant("resolveCommand" as const), profile: arbProfile }),
  fc.record({ kind: fc.constant("cancel" as const), profile: arbProfile }),
);

async function replay(commands: readonly Command[]): Promise<void> {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pwragent-codex-mbt-"));
  tempRoots.push(tempRoot);
  const codexHome = path.join(tempRoot, "codex");
  vi.stubEnv("CODEX_HOME", codexHome);

  const pendingResolves: Array<{
    profile: ProfileName;
    gate: PromiseWithResolvers<{ command: string; source: "config" }>;
    cancelledBeforeResolve: boolean;
  }> = [];
  const childrenByProfile = new Map<ProfileName, MockChild[]>();
  const activeLogical = new Set<ProfileName>();
  const spawnedWhileCancelled: ProfileName[] = [];
  let nextPid = 1000;
  let resolveRequestedForProfile: ProfileName = "";

  const service = {
    resolveCodexCommand: vi.fn(() => {
      const gate = Promise.withResolvers<{ command: string; source: "config" }>();
      pendingResolves.push({
        profile: resolveRequestedForProfile,
        gate,
        cancelledBeforeResolve: false,
      });
      return gate.promise;
    }),
  } as unknown as DesktopSettingsService;

  const loginUrl =
    "https://auth.openai.com/oauth/authorize?client_id=codex&redirect_uri=http%3A%2F%2Flocalhost%3A1455%2Fauth%2Fcallback";
  childProcessMocks.spawn.mockImplementation((_cmd: string, _args: string[], opts: { env?: NodeJS.ProcessEnv }) => {
    const home = opts?.env?.CODEX_HOME ?? "";
    const profile: ProfileName = home.endsWith(`${path.sep}work`)
      ? "work"
      : home.endsWith(`${path.sep}personal`)
        ? "personal"
        : "";
    if (!activeLogical.has(profile)) {
      spawnedWhileCancelled.push(profile);
    }
    const child = makeChild(profile, nextPid++);
    const list = childrenByProfile.get(profile) ?? [];
    list.push(child);
    childrenByProfile.set(profile, list);
    queueMicrotask(() => {
      if (!child.killed) {
        child.stdout.emit("data", `If your browser did not open:\n${loginUrl}\n`);
      }
    });
    return child;
  });

  const { registerSettingsIpcHandlers, disposeSettingsIpcHandlers } = await import("../shell/ipc/settings");
  const {
    SETTINGS_START_CODEX_AUTH_PROFILE_LOGIN_CHANNEL,
    SETTINGS_CANCEL_CODEX_AUTH_PROFILE_LOGIN_CHANNEL,
  } = await import("../../shared/ipc");

  disposeSettingsIpcHandlers();
  registerSettingsIpcHandlers(service);

  const inFlightStarts: Promise<unknown>[] = [];

  try {
    for (const [step, cmd] of commands.entries()) {
      if (cmd.kind === "start") {
        resolveRequestedForProfile = cmd.profile;
        activeLogical.add(cmd.profile);
        const startPromise = Promise.resolve(
          handlers.get(SETTINGS_START_CODEX_AUTH_PROFILE_LOGIN_CHANNEL)?.({}, { profile: cmd.profile }),
        ).catch(() => undefined);
        inFlightStarts.push(startPromise);
        await flush();
      } else if (cmd.kind === "resolveCommand") {
        const index = pendingResolves.findIndex((entry) => entry.profile === cmd.profile);
        if (index < 0) continue;
        const [entry] = pendingResolves.splice(index, 1);
        entry!.gate.resolve({ command: "/Applications/Codex.app/Contents/Resources/codex", source: "config" });
        await flush();
      } else if (cmd.kind === "cancel") {
        const wasActive = activeLogical.delete(cmd.profile);
        for (const entry of pendingResolves) {
          if (entry.profile === cmd.profile) entry.cancelledBeforeResolve = true;
        }
        const otherLiveBefore = (["", "work", "personal"] as const)
          .filter((p) => p !== cmd.profile)
          .map((p) => ({
            profile: p,
            liveCount: (childrenByProfile.get(p) ?? []).filter((c) => !c.killed).length,
          }));
        const result = await handlers.get(SETTINGS_CANCEL_CODEX_AUTH_PROFILE_LOGIN_CHANNEL)?.(
          {},
          { profile: cmd.profile },
        ) as { cancelled: boolean; profile: string };
        await flush();

        // Cancelling an active profile must report cancelled: true and kill its live children.
        if (wasActive) {
          expect(result.cancelled, `step ${step}: cancelling active "${cmd.profile}" must report cancelled:true`).toBe(true);
        }
        const remainingForCancelled = (childrenByProfile.get(cmd.profile) ?? []).filter((c) => !c.killed);
        expect(remainingForCancelled, `step ${step}: live children remain after cancel`).toHaveLength(0);

        // Cancelling one profile must never kill another profile's live child.
        for (const other of otherLiveBefore) {
          const liveAfter = (childrenByProfile.get(other.profile) ?? []).filter((c) => !c.killed).length;
          expect(liveAfter, `step ${step}: cancelling "${cmd.profile}" killed "${other.profile}"`).toBe(other.liveCount);
        }
      }

      // Invariant: No login child may ever spawn for a profile whose start was cancelled before resolve.
      expect(spawnedWhileCancelled, `step ${step}: spawned codex login after cancel`).toEqual([]);

      // Invariant: Each profile has at most 1 live (non-killed) child at any time.
      for (const p of ["", "work", "personal"] as const) {
        const live = (childrenByProfile.get(p) ?? []).filter((c) => !c.killed);
        expect(live.length, `step ${step}: multiple live login children for "${p}"`).toBeLessThanOrEqual(1);
      }
    }

    // Drain remaining resolves and verify no cancelled profile spawns.
    while (pendingResolves.length > 0) {
      const entry = pendingResolves.shift()!;
      entry.gate.resolve({ command: "/Applications/Codex.app/Contents/Resources/codex", source: "config" });
      await flush();
    }
    await Promise.all(inFlightStarts);
    expect(spawnedWhileCancelled).toEqual([]);
  } finally {
    disposeSettingsIpcHandlers();
  }
}

describe("Settings IPC Codex login cancellation model and scaling", () => {
  it("never spawns codex login when cancelled while resolving the Codex executable", async () => {
    await replay([
      { kind: "start", profile: "work" },
      { kind: "cancel", profile: "work" },
      { kind: "resolveCommand", profile: "work" },
    ]);
  });

  it("never lets a stale pre-cancel start clobber a newer retry for the same profile", async () => {
    await replay([
      { kind: "start", profile: "work" },
      { kind: "cancel", profile: "work" },
      { kind: "start", profile: "work" },
      { kind: "resolveCommand", profile: "work" }, // stale first start resolves!
      { kind: "resolveCommand", profile: "work" }, // newer retry resolves!
    ]);
  });

  it("preserves per-profile isolation and prevents post-cancel spawns across interleaved operations", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(arbCommand, { minLength: 1, maxLength: 18, size: "max" }), replay),
      { numRuns: Number(process.env.MBT_RUNS ?? 20) },
    );
  });

  it("does not retain finished Codex login managers across N profiles (O(active) memory)", async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pwragent-codex-scale-"));
    tempRoots.push(tempRoot);
    vi.stubEnv("CODEX_HOME", path.join(tempRoot, "codex"));
    const service = {
      resolveCodexCommand: vi.fn(async () => ({
        command: "/Applications/Codex.app/Contents/Resources/codex",
        source: "config" as const,
      })),
    } as unknown as DesktopSettingsService;

    childProcessMocks.spawn.mockImplementation((_cmd: string, args: string[]) => {
      const child = makeChild("", 5000);
      queueMicrotask(() => {
        if (args.join(" ") === "login status") {
          child.stdout.emit("data", "Logged in as user@example.com");
        }
        child.emit("close", 0);
      });
      return child;
    });

    const { registerSettingsIpcHandlers, disposeSettingsIpcHandlers } = await import("../shell/ipc/settings");
    const {
      SETTINGS_START_CODEX_AUTH_PROFILE_LOGIN_CHANNEL,
      SETTINGS_CANCEL_CODEX_AUTH_PROFILE_LOGIN_CHANNEL,
    } = await import("../../shared/ipc");

    disposeSettingsIpcHandlers();
    registerSettingsIpcHandlers(service);

    for (let i = 0; i < 20; i += 1) {
      const profile = `profile-${i}`;
      const res = await handlers.get(SETTINGS_START_CODEX_AUTH_PROFILE_LOGIN_CHANNEL)?.({}, { profile }) as {
        authenticated: boolean;
        started: boolean;
      };
      expect(res.authenticated).toBe(true);
      expect(res.started).toBe(false);
      // Since login finished immediately (not active), cancelling must report cancelled: false
      // and no finished manager should remain retained for this profile.
      const cancelRes = await handlers.get(SETTINGS_CANCEL_CODEX_AUTH_PROFILE_LOGIN_CHANNEL)?.({}, { profile }) as {
        cancelled: boolean;
      };
      expect(cancelRes.cancelled).toBe(false);
    }
    disposeSettingsIpcHandlers();
  });
});
