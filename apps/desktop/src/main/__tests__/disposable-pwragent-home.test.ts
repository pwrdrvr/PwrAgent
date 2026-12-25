// Pins the disposable-root redirects in `vitest.workspace.mts`.
//
// Without it, `resolvePwragentRoot` falls back to `~/.pwragent` and every test
// that touches a root-relative path reads and writes the operator's live
// application state — their `config.toml`, their `state.db`, their installed
// agent runtimes. Only about a dozen main tests override the root themselves,
// so the protection is a property of the config, not of the tests, and a
// one-line config edit could remove it silently. These assertions are what
// makes that edit fail.
//
// Two halves, and both are needed: the declared config value proves the
// redirect is still written down for each desktop project, and the runtime
// value proves it actually reached a forked worker.
//
// `XDG_CONFIG_HOME` / `XDG_STATE_HOME` are pinned the same way and for the
// same reason. Nothing in the app reads them today — the pre-profile
// migration that searched them for `pwragnt/` state is gone — so they are a
// guard against a future reader resolving into `~/.config` and
// `~/.local/state`. A guard nothing asserts on is one config edit from being
// dropped, which is the case this file exists for.
//
// `PATH` is sandboxed on every project, not just the desktop ones: the running
// Node first, then the repository's own pnpm bin directories, and no other
// entry inside the operator's home, where version-manager shims and personal
// bin directories live.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import workspaceConfig from "../../../../../vitest.workspace.mts";
import { isPathWithin } from "../../shared/path-within";
import { PWRAGENT_HOME_ENV, resolvePwragentRoot } from "../profile";
import { assertDisposablePwragentRoot, installTestOwnerHost } from "../shell/testing/owner-host-fixture";

const GUARDED_PROJECTS = [
  "desktop-main",
  "desktop-renderer",
  "desktop-renderer-node",
];
const PATH_SANDBOXED_PROJECTS = ["federation", "messaging", "owner-core", "shared", ...GUARDED_PROJECTS];
const POSIX_SYSTEM_PATH = ["/usr/bin", "/bin", "/usr/sbin", "/sbin"];
const REPOSITORY_ROOT = fileURLToPath(new URL("../../../../../", import.meta.url));
const GUARDED_ENV_VARS = [
  PWRAGENT_HOME_ENV,
  "XDG_CONFIG_HOME",
  "XDG_STATE_HOME",
  "CODEX_HOME",
];

type ConfiguredProject = {
  test?: { env?: Record<string, string>; name?: string };
};

describe("disposable PWRAGENT_HOME", () => {
  it("points this worker's PwrAgent root at a disposable directory", () => {
    const configured = process.env[PWRAGENT_HOME_ENV];

    expect(configured).toBeTruthy();
    expect(isDisposable(configured ?? "")).toBe(true);
  });

  it("keeps resolvePwragentRoot away from the operator's home", () => {
    const resolved = resolvePwragentRoot();

    expect(isDisposable(resolved)).toBe(true);
    expect(resolved).not.toBe(path.join(os.homedir(), ".pwragent"));
  });

  // A test that needs its own root still gets it: the seeded value is a
  // default, and both `vi.stubEnv` and an explicit `env` argument win over it.
  it("stays overridable by a test that brings its own root", () => {
    const ownRoot = path.join(os.tmpdir(), "pwragent-own-root");

    expect(resolvePwragentRoot({ env: { [PWRAGENT_HOME_ENV]: ownRoot } })).toBe(
      ownRoot,
    );
  });

  it.each(GUARDED_PROJECTS)(
    "declares disposable roots for the %s project",
    (name) => {
      const project = findProject(name);

      for (const variable of GUARDED_ENV_VARS) {
        expect(project?.test?.env?.[variable]).toBeTruthy();
        expect(isDisposable(project?.test?.env?.[variable] ?? "")).toBe(true);
      }
    },
  );

  it.each(["XDG_CONFIG_HOME", "XDG_STATE_HOME", "CODEX_HOME"])(
    "points this worker's %s at a disposable directory",
    (variable) => {
      expect(isDisposable(process.env[variable] ?? "")).toBe(true);
    },
  );

  it("exposes a default root vitest.config.mts pointing at the workspace config", async () => {
    const defaultConfigPath = path.join(REPOSITORY_ROOT, "vitest.config.mts");
    expect(fs.existsSync(defaultConfigPath)).toBe(true);
    const loaded = await import("../../../../../vitest.config.mts");
    expect(loaded.default).toBe(workspaceConfig);
  });
});

describe("installTestOwnerHost operator-home guard", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("refuses any PWRAGENT_HOME that resolves to or inside ~/.pwragent, and allows disposable temp roots", async () => {
    const operatorRoot = path.join(os.homedir(), ".pwragent");
    const segment = fc.stringMatching(/^[a-zA-Z0-9_-]{1,12}$/);
    await fc.assert(
      fc.asyncProperty(
        fc.oneof(
          fc.constant({ value: "", shouldRefuse: true }),
          fc.constant({ value: "   ", shouldRefuse: true }),
          fc.constant({ value: operatorRoot, shouldRefuse: true }),
          fc.array(segment, { minLength: 1, maxLength: 3 }).map((parts) => ({
            value: path.join(operatorRoot, ...parts),
            shouldRefuse: true,
          })),
          fc.array(segment, { minLength: 1, maxLength: 3 }).map((parts) => ({
            value: path.join(os.tmpdir(), "pwragent-guard-prop", ...parts),
            shouldRefuse: false,
          })),
        ),
        async ({ value, shouldRefuse }) => {
          vi.stubEnv(PWRAGENT_HOME_ENV, value);
          if (shouldRefuse) {
            await expect(installTestOwnerHost()).rejects.toThrow(/PWRAGENT_HOME|operator/i);
          } else {
            await expect(installTestOwnerHost()).resolves.toBeUndefined();
          }
        },
      ),
      { numRuns: 30 },
    );
  });

  it("allows a disposable HOME inside os.tmpdir() when PWRAGENT_HOME is unset (E2E driver pattern)", async () => {
    const scratchHome = fs.mkdtempSync(path.join(os.tmpdir(), "pwragent-e2e-home-"));
    try {
      vi.stubEnv("HOME", scratchHome);
      vi.stubEnv("USERPROFILE", scratchHome);
      vi.stubEnv(PWRAGENT_HOME_ENV, "");
      await expect(installTestOwnerHost()).resolves.toBeUndefined();
    } finally {
      fs.rmSync(scratchHome, { recursive: true, force: true });
    }
  });

  it("refuses a symlink (including dangling symlinks) whose target resolves to or inside ~/.pwragent", () => {
    if (process.platform === "win32") return;
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "pwragent-guard-symlink-"));
    const cleanHome = path.join(scratch, "clean-home");
    const separateTmp = path.join(scratch, "disposable-tmp");
    fs.mkdirSync(cleanHome);
    fs.mkdirSync(separateTmp);
    const operatorRoot = path.join(cleanHome, ".pwragent");
    const danglingToRoot = path.join(separateTmp, "escape-dangling-root");
    const danglingToSubdir = path.join(separateTmp, "escape-dangling-subdir");
    const loopA = path.join(separateTmp, "loop-a");
    const loopB = path.join(separateTmp, "loop-b");
    const guardOpts = { operatorHomeDir: cleanHome, tmpDir: separateTmp };
    try {
      // Case 1: ~/.pwragent does not exist yet (clean CI host) -> dangling symlink to root.
      fs.symlinkSync(operatorRoot, danglingToRoot);
      vi.stubEnv(PWRAGENT_HOME_ENV, danglingToRoot);
      expect(() => assertDisposablePwragentRoot(guardOpts)).toThrow(/PWRAGENT_HOME|operator/i);
      vi.stubEnv(PWRAGENT_HOME_ENV, path.join(danglingToRoot, "profiles", "default"));
      expect(() => assertDisposablePwragentRoot(guardOpts)).toThrow(/PWRAGENT_HOME|operator/i);

      // Case 2: ~/.pwragent exists, but symlink targets a not-yet-created subdir inside it.
      fs.mkdirSync(operatorRoot);
      fs.symlinkSync(path.join(operatorRoot, "profiles", "not-created-yet"), danglingToSubdir);
      vi.stubEnv(PWRAGENT_HOME_ENV, danglingToSubdir);
      expect(() => assertDisposablePwragentRoot(guardOpts)).toThrow(/PWRAGENT_HOME|operator/i);
      vi.stubEnv(PWRAGENT_HOME_ENV, path.join(danglingToSubdir, "state"));
      expect(() => assertDisposablePwragentRoot(guardOpts)).toThrow(/PWRAGENT_HOME|operator/i);

      // Case 3: symlink cycle inside tmpDir terminates cleanly without hanging.
      fs.symlinkSync(loopB, loopA);
      fs.symlinkSync(loopA, loopB);
      vi.stubEnv(PWRAGENT_HOME_ENV, loopA);
      expect(() => assertDisposablePwragentRoot(guardOpts)).not.toThrow();
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  });
});

describe("sandboxed PATH", () => {
  it("resolves this worker's executables from the running Node and outside the operator's home", () => {
    expectSandboxedPath(process.env.PATH ?? "");
  });

  it.each(PATH_SANDBOXED_PROJECTS)(
    "declares a sandboxed PATH for the %s project",
    (name) => {
      const env = findProject(name)?.test?.env ?? {};
      const key = Object.keys(env).find((variable) => variable.toUpperCase() === "PATH");

      expect(key).toBeDefined();
      expectSandboxedPath(env[key ?? ""] ?? "");
    },
  );
});

function expectSandboxedPath(searchPath: string): void {
  const nodeDirectory = path.dirname(process.execPath);
  const [first, ...rest] = searchPath.split(path.delimiter);
  const outsideRepository = rest.filter((entry) => !isAtOrWithin(REPOSITORY_ROOT, entry));

  expect(first).toBe(nodeDirectory);
  expect(outsideRepository.filter((entry) => isAtOrWithin(os.homedir(), entry))).toEqual([]);
  if (process.platform !== "win32") {
    expect(outsideRepository).toEqual(POSIX_SYSTEM_PATH.filter((entry) => entry !== nodeDirectory));
  }
}

/** The config's own containment rule: the root counts, and Windows ignores case. */
function isAtOrWithin(root: string, entry: string): boolean {
  const fold = (value: string) => (process.platform === "win32" ? value.toLowerCase() : value);
  const resolvedRoot = fold(path.resolve(root));
  const resolvedEntry = fold(path.resolve(entry));
  return resolvedEntry === resolvedRoot || isPathWithin(resolvedRoot, resolvedEntry);
}

function findProject(name: string): ConfiguredProject | undefined {
  const projects = (workspaceConfig.test?.projects ?? []) as unknown[];
  return projects.find(
    (project): project is ConfiguredProject =>
      typeof project === "object"
      && project !== null
      && (project as ConfiguredProject).test?.name === name,
  );
}

/**
 * Disposable means "under the OS temp dir". No realpath dance is needed here,
 * unlike in the spawn guard: both the declared and the runtime value are built
 * from `os.tmpdir()` in this same process, so they share its spelling.
 */
function isDisposable(target: string): boolean {
  return target.length > 0 && isPathWithin(os.tmpdir(), path.resolve(target));
}
