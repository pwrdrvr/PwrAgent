import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createNativeHelperFixture, runNativeFixtureCommand } from "../../test-setup/native-helper-fixture";
import { buildOwnerFixture } from "./helpers/built-owner-fixture";

const forgeExports = `export { discoverGhHosts, discoverGlabHosts, ForgeHostRegistry } from "../pr-status/forge-host-registry";`;

function writeForgeCli(directory: string, cli: "gh" | "glab"): string {
  mkdirSync(directory, { recursive: true });
  const command = path.join(directory, cli);
  const auth = cli === "gh"
    ? '{"hosts":null}'
    : "gitlab.example.test\n  Logged in to gitlab.example.test as fixture";
  // glab can report a reachable host while exiting nonzero for another host.
  writeFileSync(command, `#!/bin/sh
case "$1" in
  --version) printf '%s\\n' '${cli} version 2.99.0';;
  auth) printf '%s\\n' '${auth}'; exit ${cli === "gh" ? 0 : 1};;
esac
`, { mode: 0o700 });
  return command;
}

describe.skipIf(process.platform === "win32").each([
  { kind: "headless", useFixtureCommands: false },
  { kind: "desktop", useFixtureCommands: true },
] as const)("$kind built owner forge isolation", ({ kind, useFixtureCommands }) => {
  let fixture: ReturnType<typeof createNativeHelperFixture<string>>;
  let run: Promise<void> | undefined;
  let forgeCommands: Partial<Record<"gh" | "glab", string>>;

  beforeAll(async () => {
    fixture = createNativeHelperFixture((directory) => {
      const bin = path.join(directory, "fixture-bin");
      forgeCommands = useFixtureCommands ? { gh: writeForgeCli(bin, "gh"), glab: writeForgeCli(bin, "glab") } : {};
      return buildOwnerFixture(directory, kind, forgeExports, "in-process", forgeCommands);
    });
    await fixture.ready;
  });

  afterAll(async () => {
    await run?.catch(() => {});
    await fixture?.dispose();
  });

  it("launches only fixture-declared forge CLIs", async ({ signal }) => {
    const directory = fixture.root;
    const home = path.join(directory, "operator-home");
    const searchPath = path.join(directory, "operator-path");
    for (const cli of ["gh", "glab"] as const) {
      writeForgeCli(path.join(home, ".local", "bin"), cli);
      writeForgeCli(searchPath, cli);
    }
    const ghEnv = writeForgeCli(path.join(directory, "operator-env"), "gh");
    const glabEnv = writeForgeCli(path.join(directory, "operator-env"), "glab");
    const ghConfig = writeForgeCli(path.join(directory, "operator-config"), "gh");
    const glabConfig = writeForgeCli(path.join(directory, "operator-config"), "glab");
    const driver = path.join(directory, "forge-probe.cjs");
    const result = path.join(directory, "result.json");
    writeFileSync(driver, `
      Object.assign(process.env, ${JSON.stringify({
        HOME: home, PATH: searchPath, PWRAGENT_HOME: path.join(directory, "state"), PWRAGENT_PROFILE: "fixture",
        PWRAGENT_GH_COMMAND: ghEnv, PWRAGENT_GLAB_COMMAND: glabEnv,
      })});
      const { ChildProcess } = require("node:child_process");
      const { basename, sep } = require("node:path");
      const spawn = ChildProcess.prototype.spawn;
      const launches = [];
      ChildProcess.prototype.spawn = function (options) {
        if (["gh", "glab"].includes(basename(options.file))) {
          launches.push([options.file, ...options.args.slice(1)]);
          // The oracle can record a real absolute fallback even on the pre-fix bundle.
          if (!options.file.startsWith(__dirname + sep)) throw new Error("Operator forge executable blocked by oracle");
        }
        return spawn.call(this, options);
      };
      const { discoverGhHosts, discoverGlabHosts, ForgeHostRegistry } = require("./dist/index.js");
      const registry = new ForgeHostRegistry({
        discover: (kind) => kind === "github"
          ? discoverGhHosts({ configuredCommand: ${JSON.stringify(ghConfig)}, env: {} })
          : discoverGlabHosts({ configuredCommand: ${JSON.stringify(glabConfig)}, env: {} }),
      });
      const readers = ["github", "gitlab", "github", "gitlab"];
      Promise.all(readers.map((kind) => registry.discover(kind, { force: true }))).then((snapshots) => {
        require("node:fs").writeFileSync(${JSON.stringify(result)}, JSON.stringify({ launches, snapshots }));
      }).catch((error) => { console.error(error); process.exitCode = 1; });
    `);
    run = runNativeFixtureCommand(process.execPath, ["--require", await fixture.ready, driver], signal);
    await run;
    const { launches, snapshots } = JSON.parse(readFileSync(result, "utf8"));
    const [github, gitlab] = snapshots;
    expect(snapshots).toEqual([github, gitlab, github, gitlab]);
    if (useFixtureCommands) {
      expect(launches).toHaveLength(4);
      expect(launches).toEqual(expect.arrayContaining([
        [forgeCommands.gh, "--version"],
        [forgeCommands.gh, "auth", "status", "--json", "hosts"],
        [forgeCommands.glab, "--version"],
        [forgeCommands.glab, "auth", "status", "--all"],
      ]));
      expect([github, gitlab]).toEqual([
        { state: "ready", hosts: [] },
        { state: "ready", hosts: [{ kind: "gitlab", host: "gitlab.example.test", accounts: ["fixture"], activeLogin: "fixture" }] },
      ]);
    } else {
      expect(launches).toEqual([]);
      expect([github, gitlab]).toEqual([{ state: "missing", hosts: [] }, { state: "missing", hosts: [] }]);
    }
  });
});
