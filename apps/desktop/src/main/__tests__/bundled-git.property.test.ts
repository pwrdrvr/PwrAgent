import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import dugite from "dugite";
import fc from "fast-check";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { bundledGitDirectory, bundledGitEnvironment, bundledGitExecutable, installedGitLfs } from "../bundled-git";
import { customGitEnvironment } from "../git-runtime";

// Real Git is the oracle: whatever the operator configured must read the same
// through PwrAgent's environment as through Dugite's own, however many times
// PwrAgent built that environment (its terminal and Codex environments build
// it twice) and whichever Pwr app built it first.

type Entry = readonly [key: string, value: string];
type Scenario = {
  operatorSystem: Entry[] | null;
  global: Entry[];
  local: Entry[];
  // Who set GIT_CONFIG_SYSTEM before this environment was built.
  inheritedFrom: "nothing" | "pwrgit" | "pwrgit-reflink";
  // How many times PwrAgent builds the environment.
  builds: number;
};

const KEYS = ["pwrtest.alpha", "pwrtest.beta", "checkout.reflink"];
const entry = fc.oneof(
  fc.tuple(fc.constantFrom(...KEYS), fc.constantFrom("true", "false", "one", "two")),
  fc.tuple(fc.constant("checkout.workers"), fc.constantFrom("1", "4", "8")),
);
const scenario: fc.Arbitrary<Scenario> = fc.record({
  operatorSystem: fc.option(fc.array(entry, { maxLength: 4 }), { nil: null }),
  global: fc.array(entry, { maxLength: 3 }),
  local: fc.array(entry, { maxLength: 3 }),
  inheritedFrom: fc.constantFrom("nothing", "pwrgit", "pwrgit-reflink"),
  builds: fc.integer({ min: 1, max: 3 }),
});

function configText(entries: readonly Entry[], prefix = ""): string {
  return prefix + entries.map(([key, value]) => {
    const dot = key.lastIndexOf(".");
    return `[${key.slice(0, dot)}]\n\t${key.slice(dot + 1)} = ${value}\n`;
  }).join("");
}

/** Every pwrtest and checkout value, in the order Git reads them. */
function readConfig(env: NodeJS.ProcessEnv, cwd: string): string[] {
  const result = spawnSync(bundledGitExecutable(), ["config", "--get-regexp", "^(pwrtest\\.|checkout\\.(reflink|workers)$)"], {
    cwd,
    encoding: "utf8",
    env,
    timeout: 10_000,
  });
  expect(result.status === 0 || result.status === 1, result.stderr).toBe(true);
  return result.stdout.split("\n").filter(Boolean);
}

// Include paths are compared unescaped, which holds for POSIX paths only.
describe.skipIf(process.platform === "win32")("bundled Git system config, against Git itself", () => {
  let root: string;
  let repo: string;
  let base: NodeJS.ProcessEnv;
  let otherBundleConfig: string;
  let run = 0;

  beforeAll(() => {
    root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "pwragent-config-oracle-")));
    vi.stubEnv("PWRAGENT_HOME", path.join(root, "home"));
    repo = path.join(root, "repo");
    mkdirSync(repo);
    expect(spawnSync(bundledGitExecutable(), ["init", "-q", repo]).status).toBe(0);
    base = { ...process.env };
    for (const key of ["GIT_CONFIG_SYSTEM", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_COUNT", "GIT_CONFIG_PARAMETERS"]) {
      delete base[key];
    }
    // Another Pwr app's bundled Git, as PwrGit's generated config includes it.
    const otherBundle = path.join(root, "OtherApp", "git");
    mkdirSync(path.join(otherBundle, "libexec", "git-core"), { recursive: true });
    mkdirSync(path.join(otherBundle, "etc"));
    otherBundleConfig = path.join(otherBundle, "etc", "gitconfig");
    writeFileSync(otherBundleConfig, "[pwrtest]\n\talpha = other-bundle\n");
  });

  afterAll(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  function setUp(s: Scenario) {
    const dir = path.join(root, `run-${run += 1}`);
    mkdirSync(dir);
    const globalConfig = path.join(dir, "global");
    writeFileSync(globalConfig, configText(s.global));
    writeFileSync(path.join(repo, ".git", "config"), configText(s.local, "[core]\n\trepositoryformatversion = 0\n\tbare = false\n"));
    let operatorConfig: string | undefined;
    if (s.operatorSystem) {
      operatorConfig = path.join(dir, "operator system config");
      writeFileSync(operatorConfig, configText(s.operatorSystem));
    }
    const source: NodeJS.ProcessEnv = { ...base, GIT_CONFIG_GLOBAL: globalConfig };
    if (s.inheritedFrom !== "nothing") {
      // PwrGit's generated config: defaults, then the system config it read,
      // then (with its reflink setting) a section that outranks that config.
      const pwrgit = path.join(dir, "pwrgit-gitconfig");
      writeFileSync(pwrgit, [
        "# Written by PwrGit: defaults for its bundled Git, then the system",
        "[credential]",
        "\thelper = pwrgit",
        "[include]",
        `\tpath = "${operatorConfig ?? otherBundleConfig}"`,
        ...(s.inheritedFrom === "pwrgit-reflink" ? ["[checkout]", "\treflink = false"] : []),
        "",
      ].join("\n"));
      source.GIT_CONFIG_SYSTEM = pwrgit;
    } else if (operatorConfig) {
      source.GIT_CONFIG_SYSTEM = operatorConfig;
    }
    return { source, operatorConfig };
  }

  it("reads the operator's system, global and repository config as Dugite's Git does", () => {
    fc.assert(fc.property(scenario, fc.boolean(), (s, worktreeAdd) => {
      const { source, operatorConfig } = setUp(s);
      let env = source;
      for (let build = 0; build < s.builds; build += 1) {
        env = bundledGitEnvironment(env, { platform: "linux", worktreeAdd: build === 0 || worktreeAdd });
      }
      const stock = dugite.setupEnvironment({}, {
        ...source,
        GIT_CONFIG_SYSTEM: operatorConfig ?? path.join(bundledGitDirectory(), "etc", "gitconfig"),
      }).env;
      const expected = readConfig(stock, repo);
      const actual = readConfig(env, repo);
      // A generated default precedes every operator value and an earlier
      // worktree invocation must not leak its default into a later command.
      const defaults = ["checkout.reflink true"];
      if (s.builds === 1 || worktreeAdd) defaults.push("checkout.workers 4");
      expect(actual).toEqual([...defaults, ...expected]);
    }), { numRuns: 30 });
  });

  it("hands an installed Git the operator's own system config, or none", () => {
    fc.assert(fc.property(scenario, (s) => {
      const { source, operatorConfig } = setUp(s);
      let env = source;
      for (let build = 0; build < s.builds; build += 1) env = bundledGitEnvironment(env, { platform: "linux" });
      expect(customGitEnvironment(env, "/usr/bin/git").GIT_CONFIG_SYSTEM).toBe(operatorConfig);
    }), { numRuns: 50 });
  });
});

// Dugite is the oracle. It sets this only on Linux, and only without
// LOCAL_GIT_DIRECTORY, which PwrAgent always passes.
describe.skipIf(process.platform !== "linux")("bundled Git certificates, against Dugite", () => {
  it("points Git at the bundle's CA file exactly when Dugite would", () => {
    expect(existsSync(path.join(bundledGitDirectory(), "ssl", "cacert.pem"))).toBe(true);
    const inherited = fc.option(fc.constantFrom("", " ", "/operator/ca.pem", "relative.pem"), { nil: undefined });
    fc.assert(fc.property(inherited, fc.integer({ min: 1, max: 3 }), (value, builds) => {
      const source: NodeJS.ProcessEnv = { ...process.env };
      if (value === undefined) delete source.GIT_SSL_CAINFO;
      else source.GIT_SSL_CAINFO = value;
      let env = source;
      for (let build = 0; build < builds; build += 1) env = bundledGitEnvironment(env);
      expect(env.GIT_SSL_CAINFO).toBe(dugite.setupEnvironment({}, source).env.GIT_SSL_CAINFO);
    }));
  });
});

/**
 * The Git LFS advisory and Settings → Git ask one question: can the
 * operator's own shell find git-lfs? Two promises follow.
 *
 * - Wrapping: PwrAgent's own Git environment, built from whatever PATH the
 *   process inherited, gives the same answer as that PATH. A relaunch hands
 *   the app launchd's PATH, and the bundle and borrowed keychain helper it
 *   adds must not make the operator's Homebrew or ~/.local install vanish.
 * - Freshness: after the operator installs or removes git-lfs, the next
 *   check (Settings' Re-check, or the next repository) sees it.
 */

const LAUNCHD = ["/usr/bin", "/bin", "/usr/sbin", "/sbin"];
const EXECUTABLE = process.platform === "win32" ? "git-lfs.exe" : "git-lfs";

/** Directories an operator can have git-lfs in, relative to a fixture root. */
const PLACES = ["home/bin", "home/.local/bin", "shell/bin", "tools/libexec/git-core"] as const;
type Place = typeof PLACES[number];

/** PATH entries an inherited environment can carry. */
type PathEntry = "launchd" | "shell" | "helpers";

let fixtures: string;
let runs = 0;

/** A fresh root per replay: the lookup caches by PATH, and so must not see an earlier replay's. */
async function freshRoot(): Promise<string> {
  const root = path.join(fixtures, String(runs++));
  for (const place of PLACES) await mkdir(path.join(root, place), { recursive: true });
  return root;
}

function inheritedPath(root: string, entries: PathEntry[]): string {
  return entries.flatMap((entry) => {
    if (entry === "launchd") return LAUNCHD;
    if (entry === "shell") return [path.join(root, "shell/bin")];
    return [path.join(root, "tools/libexec/git-core")];
  }).join(path.delimiter);
}

async function install(root: string, place: Place): Promise<void> {
  await writeFile(path.join(root, place, EXECUTABLE), "");
}

async function remove(root: string, place: Place): Promise<void> {
  await rm(path.join(root, place, EXECUTABLE), { force: true });
}

const pathEntries = fc.array(fc.constantFrom<PathEntry>("launchd", "shell", "helpers"), { maxLength: 6 });
const places = fc.uniqueArray(fc.constantFrom(...PLACES), { maxLength: PLACES.length });

async function replayWrapping([inherited, installed]: [PathEntry[], Place[]]): Promise<void> {
  const root = await freshRoot();
  for (const place of installed) await install(root, place);
  const source = { PATH: inheritedPath(root, inherited), HOME: path.join(root, "home") };
  const wrapped = bundledGitEnvironment(source);
  expect({
    inherited,
    installed,
    wrapped: Boolean(installedGitLfs(wrapped)),
  }).toEqual({
    inherited,
    installed,
    wrapped: Boolean(installedGitLfs(source)),
  });
}

type Step =
  | { kind: "install"; place: Place }
  | { kind: "remove"; place: Place }
  | { kind: "check"; wrapped: boolean };

const step: fc.Arbitrary<Step> = fc.oneof(
  fc.record({ kind: fc.constant("install" as const), place: fc.constantFrom(...PLACES) }),
  fc.record({ kind: fc.constant("remove" as const), place: fc.constantFrom(...PLACES) }),
  fc.record({ kind: fc.constant("check" as const), wrapped: fc.boolean() }),
);

/**
 * A shell PATH, so no install directory is restored and the oracle is the
 * set of PATH directories holding git-lfs. Wrapping is covered above. The
 * PATH holds only fixture folders: a runner's own git-lfs, such as Linux's
 * /usr/bin/git-lfs, would otherwise answer every check.
 */
async function replayInstalls(steps: Step[]): Promise<void> {
  const root = await freshRoot();
  const source = {
    PATH: inheritedPath(root, ["shell", "helpers"]),
    HOME: path.join(root, "home"),
  };
  const wrapped = bundledGitEnvironment(source);
  const onPath = new Set<Place>(["shell/bin", "tools/libexec/git-core"]);
  const installed = new Set<Place>();
  for (const [index, next] of steps.entries()) {
    if (next.kind === "install") {
      await install(root, next.place);
      installed.add(next.place);
    } else if (next.kind === "remove") {
      await remove(root, next.place);
      installed.delete(next.place);
    } else {
      const found = installedGitLfs(next.wrapped ? wrapped : source);
      expect({ step: index, found: Boolean(found) })
        .toEqual({ step: index, found: [...installed].some((place) => onPath.has(place)) });
    }
  }
}

describe.skipIf(process.platform === "win32")("installed git-lfs", () => {
  beforeAll(async () => {
    fixtures = await realpath(await mkdtemp(path.join(os.tmpdir(), "pwragent-lfs-property-")));
  });

  afterAll(async () => {
    await rm(fixtures, { force: true, recursive: true });
  });

  // Shrunk from the wrapping property: launchd's PATH alone, git-lfs in
  // ~/bin. PwrAgent's environment put its bundle first and hid the repair.
  it("finds the same git-lfs through a Git environment built from launchd's PATH", () =>
    replayWrapping([["launchd"], ["home/bin"]]));

  // Shrunk from the install model: a miss was cached for the PATH forever,
  // so installing git-lfs never cleared Settings' warning on Re-check.
  it("sees git-lfs installed after a check that found none", () =>
    replayInstalls([
      { kind: "check", wrapped: false },
      { kind: "install", place: "shell/bin" },
      { kind: "check", wrapped: false },
    ]));

  it("agrees through PwrAgent's own Git environment", async () => {
    await fc.assert(fc.asyncProperty(fc.tuple(pathEntries, places), replayWrapping), {
      numRuns: 5,
    });
  });

  it("agrees with the files on PATH as git-lfs comes and goes", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(step, { minLength: 1, maxLength: 12 }), replayInstalls),
      { numRuns: 5 },
    );
  });
});
