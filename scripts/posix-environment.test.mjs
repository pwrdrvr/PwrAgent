import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const environment = readFileSync(path.join(root, ".codex/environments/environment.toml"), "utf8");
const helperSource = readFileSync(path.join(root, "scripts/posix-environment.sh"), "utf8");

const directories = [];
afterEach(() => {
  for (const directory of directories.splice(0)) {
    chmodRecursiveWritable(directory);
    rmSync(directory, { recursive: true, force: true });
  }
});

function chmodRecursiveWritable(directory) {
  try {
    chmodSync(directory, 0o755);
  } catch {
    // Ignore cleanup permission resets for missing paths.
  }
  const readOnlyNodeBin = path.join(directory, "mise-node", "bin");
  try {
    chmodSync(readOnlyNodeBin, 0o755);
  } catch {
    // Ignore if absent.
  }
}

function writeExecutable(filePath, content) {
  writeFileSync(filePath, content, { mode: 0o755 });
  chmodSync(filePath, 0o755);
}

function extractPosixSetup() {
  const match = environment.match(/\[setup\]\s*script = '''([\s\S]*?)'''/);
  if (!match) throw new Error("Missing [setup] script in environment.toml");
  return match[1].trim();
}

function extractPlatformActions(platform) {
  const pattern = new RegExp(
    `\\[\\[actions\\]\\]\\s*name = "([^"]+)"\\s*icon = "([^"]+)"\\s*platform = "${platform}"\\s*command = '''([\\s\\S]*?)'''`,
    "g",
  );
  return [...environment.matchAll(pattern)].map(([, name, icon, command]) => ({
    name,
    icon,
    command: command.trim(),
  }));
}

it("uses the shared POSIX helper for setup and every darwin/linux action", () => {
  const setup = extractPosixSetup();
  expect(setup).toBe("PWRAGENT_INSTALL_NODE=1\n. ./scripts/posix-environment.sh\npnpm install");

  const darwinActions = extractPlatformActions("darwin");
  const linuxActions = extractPlatformActions("linux");
  expect(darwinActions).toHaveLength(7);
  expect(linuxActions).toEqual(darwinActions);

  for (const action of [...darwinActions, ...linuxActions]) {
    const lines = action.command.split("\n");
    expect(lines[0]).toBe(". ./scripts/posix-environment.sh");
    expect(action.command).not.toMatch(/\bnvm\b|corepack enable|unset PREFIX/);
  }
});

describe.skipIf(process.platform === "win32")("POSIX environment bootstrap", () => {
  const availableShells = ["/bin/sh", "/bin/dash", "/bin/bash", "/bin/zsh"].filter((shell) => existsSync(shell));
  const defaultShell = availableShells[0] ?? "/bin/sh";

  function createFixture({
    mode = "mise",
    miseLocation = "path",
    existingMisePnpm = false,
    existingNvmPnpm = false,
    miseInstallFail = false,
    miseWhichFail = false,
    miseWhichOutput,
    nodeShadowFunction = false,
    corepackExitCode = 0,
    corepackRaceCreatesPnpm = false,
    readOnlyNodeBin = false,
    externalPnpmOnPath = false,
    omitSystemPnpm = false,
    nvmSourceFails = false,
    nvmActionFail = false,
    nvmDirStyle = "env",
    omitNvmScript = false,
    preloadedNvmFunction = false,
    systemBeforeShims = false,
    initialIdiomaticEnv,
    shell = defaultShell,
    strictNounset = false,
  } = {}) {
    // Include spaces in the workspace path to verify quoting across all shells.
    const directory = mkdtempSync(path.join(os.tmpdir(), "pwragent posix env "));
    directories.push(directory);

    const scriptsDir = path.join(directory, "scripts");
    const traceFile = path.join(directory, "trace.txt");
    const stateFile = path.join(directory, "state.txt");
    const toolBin = path.join(directory, "tool-bin");
    const systemBin = path.join(directory, "system-bin");
    const miseShims = path.join(directory, "mise-shims");
    const miseNodeBin = path.join(directory, "mise-node", "bin");
    const nvmHome = path.join(directory, "fake-home");
    const nvmDir = nvmDirStyle === "default-home"
      ? path.join(nvmHome, ".nvm")
      : path.join(directory, "custom-nvm");
    const nvmNodeBin = path.join(nvmDir, "versions", "node", "v24.24.0", "bin");

    for (const dir of [scriptsDir, toolBin, systemBin, miseShims, miseNodeBin, nvmHome, nvmDir, nvmNodeBin]) {
      mkdirSync(dir, { recursive: true });
    }

    writeFileSync(path.join(scriptsDir, "posix-environment.sh"), helperSource);
    writeFileSync(path.join(directory, ".nvmrc"), "v24.24.0\n");

    // Seed sentinel shims in mise-shims to verify corepack never clobbers them.
    writeFileSync(path.join(miseShims, "pnpm"), "UNTOUCHED_MISE_SHIM_PNPM\n");
    writeFileSync(path.join(miseShims, "yarn"), "UNTOUCHED_MISE_SHIM_YARN\n");

    // Competing system binaries that must NOT win over the selected Node bin.
    writeExecutable(path.join(systemBin, "node"), `#!/bin/sh
echo "system-node $*" >> "$BOOTSTRAP_TRACE"
exit 99
`);
    if (externalPnpmOnPath) {
      writeExecutable(path.join(systemBin, "pnpm"), `#!/bin/sh
echo "external-pnpm $*" >> "$BOOTSTRAP_TRACE"
exit 0
`);
    } else if (!omitSystemPnpm) {
      writeExecutable(path.join(systemBin, "pnpm"), `#!/bin/sh
echo "system-pnpm $*" >> "$BOOTSTRAP_TRACE"
exit 98
`);
    }

    const createManagedNodeDir = (nodeBinDir, label, existingPnpm) => {
      writeExecutable(path.join(nodeBinDir, "node"), `#!/bin/sh
echo "${label}-node $*" >> "$BOOTSTRAP_TRACE"
exit 0
`);
      writeExecutable(path.join(nodeBinDir, "npx"), `#!/bin/sh
echo "${label}-npx PREFIX=\${PREFIX-<unset>} $*" >> "$BOOTSTRAP_TRACE"
exit 0
`);
      const pnpmScript = `#!/bin/sh
echo "${label}-pnpm PREFIX=\${PREFIX-<unset>} PROFILE=\${PWRAGENT_PROFILE-<unset>} INSTALL_FLAG=\${PWRAGENT_INSTALL_NODE-<unset>} $*" >> "$BOOTSTRAP_TRACE"
exit 0
`;
      if (existingPnpm) {
        writeExecutable(path.join(nodeBinDir, "pnpm"), pnpmScript);
      }
      writeExecutable(path.join(nodeBinDir, "corepack"), `#!/bin/sh
echo "${label}-corepack PREFIX=\${PREFIX-<unset>} $*" >> "$BOOTSTRAP_TRACE"
install_dir=""
prev=""
for arg in "$@"; do
  if [ "$prev" = "--install-directory" ]; then
    install_dir="$arg"
    break
  fi
  prev="$arg"
done
if [ -n "$install_dir" ] && [ "${corepackRaceCreatesPnpm ? "1" : corepackExitCode === 0 ? "1" : "0"}" = "1" ]; then
  cat > "$install_dir/pnpm" <<'EOF'
${pnpmScript}EOF
  chmod +x "$install_dir/pnpm"
fi
exit ${corepackExitCode}
`);
    };

    createManagedNodeDir(miseNodeBin, "mise", existingMisePnpm);
    createManagedNodeDir(nvmNodeBin, "nvm", existingNvmPnpm);

    if (readOnlyNodeBin) {
      chmodSync(miseNodeBin, 0o555);
    }

    const miseInstallDir = miseLocation === "home-local-bin"
      ? path.join(nvmHome, ".local", "bin")
      : toolBin;
    mkdirSync(miseInstallDir, { recursive: true });

    if (mode === "mise") {
      const whichOut = miseWhichOutput !== undefined ? miseWhichOutput : `${miseNodeBin}/node`;
      writeExecutable(path.join(miseInstallDir, "mise"), `#!/bin/sh
echo "mise PREFIX=\${PREFIX-<unset>} IDIOMATIC=\${MISE_IDIOMATIC_VERSION_FILE_ENABLE_TOOLS-<unset>} $*" >> "$BOOTSTRAP_TRACE"
case "$1" in
  install)
    ${miseInstallFail ? "echo 'mise install failed' >&2; exit 19" : "exit 0"}
    ;;
  which)
    ${miseWhichFail ? "echo 'mise ERROR node is not installed' >&2; exit 1" : `printf '%s\\n' '${whichOut.replaceAll("'", "'\\''")}'`}
    ;;
  env)
    printf "export PATH='%s'\\n" "${(systemBeforeShims
      ? `${systemBin}:${miseNodeBin}:${miseShims}:${toolBin}:/usr/bin:/bin`
      : `${miseNodeBin}:${miseShims}:${toolBin}:${systemBin}:/usr/bin:/bin`).replaceAll("'", "'\\''")}"
    ;;
  *)
    exit 2
    ;;
esac
`);
    }

    if (!omitNvmScript) {
      writeFileSync(path.join(nvmDir, "nvm.sh"), `echo "nvm.sh sourced arg1=\${1-<none>} PREFIX=\${PREFIX-<unset>}" >> "$BOOTSTRAP_TRACE"
nvm() {
  echo "nvm-from-script PREFIX=\${PREFIX-<unset>} $*" >> "$BOOTSTRAP_TRACE"
  ${nvmActionFail ? "echo 'nvm command failed' >&2; return 17" : `PATH="${nvmNodeBin}:$PATH"; export PATH; NVM_BIN="${nvmNodeBin}"; export NVM_BIN; return 0`}
}
${nvmSourceFails ? "return 3" : "return 0"}
`);
    }

    const basePathEntries = systemBeforeShims
      ? [systemBin, miseShims, toolBin, "/usr/bin", "/bin"]
      : [toolBin, miseShims, systemBin, "/usr/bin", "/bin"];

    const env = {
      HOME: nvmHome,
      PATH: basePathEntries.join(":"),
      PREFIX: "/opt/embedded-git-prefix",
      BOOTSTRAP_TRACE: traceFile,
      BOOTSTRAP_STATE: stateFile,
    };
    if (nvmDirStyle === "env") {
      env.NVM_DIR = nvmDir;
    }
    if (initialIdiomaticEnv !== undefined) {
      env.MISE_IDIOMATIC_VERSION_FILE_ENABLE_TOOLS = initialIdiomaticEnv;
    }

    const runScript = (scriptBody) => {
      const preloadedNvm = preloadedNvmFunction
        ? `nvm() {
  echo "nvm-preloaded PREFIX=\${PREFIX-<unset>} $*" >> "$BOOTSTRAP_TRACE"
  ${nvmActionFail ? "echo 'preloaded nvm failed' >&2; return 17" : `PATH="${nvmNodeBin}:$PATH"; export PATH; return 0`}
}
`
        : "";
      const runner = [
        strictNounset ? "set -eu" : "set -e",
        nodeShadowFunction ? 'node() { echo "shadow-node" >> "$BOOTSTRAP_TRACE"; }' : "",
        preloadedNvm,
        scriptBody,
        'echo "AFTER_PREFIX=${PREFIX-<unset>}" >> "$BOOTSTRAP_STATE"',
        'echo "AFTER_INSTALL_FLAG=${PWRAGENT_INSTALL_NODE-<unset>}" >> "$BOOTSTRAP_STATE"',
        'echo "AFTER_HELPER_FN=$(command -v _pwragent_posix_env_main 2>/dev/null || echo UNSET)" >> "$BOOTSTRAP_STATE"',
        'echo "AFTER_NODE=$(command -v node 2>/dev/null || echo UNSET)" >> "$BOOTSTRAP_STATE"',
        'echo "AFTER_PNPM=$(command -v pnpm 2>/dev/null || echo UNSET)" >> "$BOOTSTRAP_STATE"',
        'echo "AFTER_PATH_LEN=${#PATH}" >> "$BOOTSTRAP_STATE"',
      ].join("\n");

      const result = spawnSync(shell, ["-c", runner], {
        cwd: directory,
        env,
        encoding: "utf8",
        timeout: 10_000,
      });
      if (result.error) throw result.error;
      return {
        ...result,
        directory,
        trace: existsSync(traceFile) ? readFileSync(traceFile, "utf8") : "",
        state: existsSync(stateFile) ? readFileSync(stateFile, "utf8") : "",
        miseShimsPnpm: readFileSync(path.join(miseShims, "pnpm"), "utf8"),
        miseShimsYarn: readFileSync(path.join(miseShims, "yarn"), "utf8"),
        miseNodeBin,
        nvmNodeBin,
      };
    };

    return { runScript };
  }

  it("prefers mise in [setup], honors .nvmrc idiomatic env, enables pnpm in Node bin without clobbering mise shims, and cleans up helpers", () => {
    const { runScript } = createFixture({
      mode: "mise",
      systemBeforeShims: true,
    });
    const result = runScript(extractPosixSetup());
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(result.trace.trim().split("\n")).toEqual([
      "mise PREFIX=<unset> IDIOMATIC=node install node",
      "mise PREFIX=<unset> IDIOMATIC=node which node",
      "mise PREFIX=<unset> IDIOMATIC=node env -s bash",
      `mise-corepack PREFIX=<unset> enable --install-directory ${result.miseNodeBin} pnpm`,
      "mise-pnpm PREFIX=<unset> PROFILE=<unset> INSTALL_FLAG=<unset> install",
    ]);
    expect(result.miseShimsPnpm).toBe("UNTOUCHED_MISE_SHIM_PNPM\n");
    expect(result.miseShimsYarn).toBe("UNTOUCHED_MISE_SHIM_YARN\n");
    expect(result.state).toContain("AFTER_PREFIX=<unset>");
    expect(result.state).toContain("AFTER_INSTALL_FLAG=<unset>");
    expect(result.state).toContain("AFTER_HELPER_FN=UNSET");
    expect(result.state).toContain(`AFTER_NODE=${path.join(result.miseNodeBin, "node")}`);
    expect(result.state).toContain(`AFTER_PNPM=${path.join(result.miseNodeBin, "pnpm")}`);
  });

  it("preserves existing MISE_IDIOMATIC_VERSION_FILE_ENABLE_TOOLS entries while ensuring node is enabled", () => {
    const withPython = createFixture({ mode: "mise", initialIdiomaticEnv: "python" })
      .runScript(extractPosixSetup());
    expect(withPython.status).toBe(0);
    expect(withPython.trace).toContain("IDIOMATIC=python,node install node");

    const withNodeAlready = createFixture({ mode: "mise", initialIdiomaticEnv: "python,node,ruby" })
      .runScript(extractPosixSetup());
    expect(withNodeAlready.status).toBe(0);
    expect(withNodeAlready.trace).toContain("IDIOMATIC=python,node,ruby install node");
  });

  it("activates mise quickly in [[actions]] without reinstalling or re-running corepack when pnpm already exists", () => {
    const actions = extractPlatformActions("darwin");
    const work = actions.find((action) => action.name === "Work");
    const devtools = actions.find((action) => action.name === "React DevTools - Standalone");

    const workResult = createFixture({ mode: "mise", existingMisePnpm: true }).runScript(work.command);
    expect(workResult.stderr).toBe("");
    expect(workResult.status).toBe(0);
    expect(workResult.trace.trim().split("\n")).toEqual([
      "mise PREFIX=<unset> IDIOMATIC=node which node",
      "mise PREFIX=<unset> IDIOMATIC=node env -s bash",
      "mise-pnpm PREFIX=<unset> PROFILE=work INSTALL_FLAG=<unset> dev",
    ]);

    const devtoolsResult = createFixture({ mode: "mise", existingMisePnpm: true }).runScript(devtools.command);
    expect(devtoolsResult.stderr).toBe("");
    expect(devtoolsResult.status).toBe(0);
    expect(devtoolsResult.trace.trim().split("\n")).toEqual([
      "mise PREFIX=<unset> IDIOMATIC=node which node",
      "mise PREFIX=<unset> IDIOMATIC=node env -s bash",
      "mise-npx PREFIX=<unset> react-devtools --port 8097",
    ]);
  });

  it("stops before running commands when mise install or mise which node fails", () => {
    const installFail = createFixture({ mode: "mise", miseInstallFail: true }).runScript(extractPosixSetup());
    expect(installFail.status).toBe(19);
    expect(installFail.trace).not.toContain("pnpm");

    const work = extractPlatformActions("linux").find((action) => action.name === "Work");
    const whichFail = createFixture({ mode: "mise", miseWhichFail: true }).runScript(work.command);
    expect(whichFail.status).toBe(1);
    expect(whichFail.trace).not.toContain("pnpm");
  });

  it("tolerates a concurrent corepack enable race and propagates real corepack failures", () => {
    const race = createFixture({
      mode: "mise",
      corepackExitCode: 23,
      corepackRaceCreatesPnpm: true,
    }).runScript(extractPosixSetup());
    expect(race.status).toBe(0);
    expect(race.trace).toContain("mise-pnpm PREFIX=<unset> PROFILE=<unset> INSTALL_FLAG=<unset> install");

    const hardFail = createFixture({
      mode: "mise",
      corepackExitCode: 23,
      corepackRaceCreatesPnpm: false,
    }).runScript(extractPosixSetup());
    expect(hardFail.status).toBe(23);
    expect(hardFail.trace).not.toContain("mise-pnpm");
  });

  it("uses an existing external pnpm when the Node bin directory is read-only", () => {
    const result = createFixture({
      mode: "mise",
      readOnlyNodeBin: true,
      externalPnpmOnPath: true,
    }).runScript(extractPosixSetup());
    expect(result.status).toBe(0);
    expect(result.trace).not.toContain("corepack");
    expect(result.trace).toContain("external-pnpm install");
  });

  it("falls back to nvm by sourcing $NVM_DIR/nvm.sh with --no-use when mise is absent", () => {
    const setupResult = createFixture({ mode: "nvm", nvmDirStyle: "env" }).runScript(extractPosixSetup());
    expect(setupResult.stderr).toBe("");
    expect(setupResult.status).toBe(0);
    expect(setupResult.trace.trim().split("\n")).toEqual([
      "nvm.sh sourced arg1=--no-use PREFIX=<unset>",
      "nvm-from-script PREFIX=<unset> install",
      `nvm-corepack PREFIX=<unset> enable --install-directory ${setupResult.nvmNodeBin} pnpm`,
      "nvm-pnpm PREFIX=<unset> PROFILE=<unset> INSTALL_FLAG=<unset> install",
    ]);

    const work = extractPlatformActions("darwin").find((action) => action.name === "Work");
    const actionResult = createFixture({
      mode: "nvm",
      nvmDirStyle: "default-home",
      existingNvmPnpm: true,
    }).runScript(work.command);
    expect(actionResult.stderr).toBe("");
    expect(actionResult.status).toBe(0);
    expect(actionResult.trace.trim().split("\n")).toEqual([
      "nvm.sh sourced arg1=--no-use PREFIX=<unset>",
      "nvm-from-script PREFIX=<unset> use --silent",
      "nvm-pnpm PREFIX=<unset> PROFILE=work INSTALL_FLAG=<unset> dev",
    ]);
  });

  it("reuses a preloaded or lazy nvm shell function without re-sourcing nvm.sh", () => {
    const work = extractPlatformActions("linux").find((action) => action.name === "Work");
    const result = createFixture({
      mode: "nvm",
      preloadedNvmFunction: true,
      existingNvmPnpm: true,
    }).runScript(work.command);
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(result.trace.trim().split("\n")).toEqual([
      "nvm-preloaded PREFIX=<unset> use --silent",
      "nvm-pnpm PREFIX=<unset> PROFILE=work INSTALL_FLAG=<unset> dev",
    ]);
  });

  it.each(availableShells)("handles nvm.sh returning non-zero during sourcing under set -e and propagates nvm command failures in %s", (shell) => {
    const setupOk = createFixture({ mode: "nvm", nvmSourceFails: true, shell }).runScript(extractPosixSetup());
    expect(setupOk.status, setupOk.stderr).toBe(0);
    expect(setupOk.trace).toContain("nvm-pnpm PREFIX=<unset> PROFILE=<unset> INSTALL_FLAG=<unset> install");

    const setupFail = createFixture({ mode: "nvm", nvmActionFail: true, shell }).runScript(extractPosixSetup());
    expect(setupFail.status).toBe(17);
    expect(setupFail.trace).not.toContain("nvm-pnpm");
  });

  it("fails clearly when neither mise nor nvm is available", () => {
    const result = createFixture({ mode: "nvm", omitNvmScript: true }).runScript(extractPosixSetup());
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Neither mise nor nvm is available");
    expect(result.trace).not.toContain("pnpm");
  });

  it.each(availableShells)("works under %s with set -eu for both mise and nvm paths", (shell) => {
    const work = extractPlatformActions("darwin").find((action) => action.name === "Work");

    const miseSetup = createFixture({ mode: "mise", shell, strictNounset: true }).runScript(extractPosixSetup());
    expect(miseSetup.status, miseSetup.stderr).toBe(0);
    expect(miseSetup.trace).toContain("mise-pnpm PREFIX=<unset> PROFILE=<unset> INSTALL_FLAG=<unset> install");

    const nvmAction = createFixture({
      mode: "nvm",
      shell,
      strictNounset: true,
      existingNvmPnpm: true,
    }).runScript(work.command);
    expect(nvmAction.status, nvmAction.stderr).toBe(0);
    expect(nvmAction.trace).toContain("nvm-pnpm PREFIX=<unset> PROFILE=work INSTALL_FLAG=<unset> dev");
  });

  it("probes $HOME/.local/bin/mise when mise is not on PATH (Factory Verify / non-profile shells)", () => {
    const setupResult = createFixture({
      mode: "mise",
      miseLocation: "home-local-bin",
    }).runScript(extractPosixSetup());
    expect(setupResult.stderr).toBe("");
    expect(setupResult.status).toBe(0);
    expect(setupResult.trace.trim().split("\n")).toEqual([
      "mise PREFIX=<unset> IDIOMATIC=node install node",
      "mise PREFIX=<unset> IDIOMATIC=node which node",
      "mise PREFIX=<unset> IDIOMATIC=node env -s bash",
      `mise-corepack PREFIX=<unset> enable --install-directory ${setupResult.miseNodeBin} pnpm`,
      "mise-pnpm PREFIX=<unset> PROFILE=<unset> INSTALL_FLAG=<unset> install",
    ]);

    const work = extractPlatformActions("linux").find((action) => action.name === "Work");
    const actionResult = createFixture({
      mode: "mise",
      miseLocation: "home-local-bin",
      existingMisePnpm: true,
    }).runScript(work.command);
    expect(actionResult.stderr).toBe("");
    expect(actionResult.status).toBe(0);
    expect(actionResult.trace.trim().split("\n")).toEqual([
      "mise PREFIX=<unset> IDIOMATIC=node which node",
      "mise PREFIX=<unset> IDIOMATIC=node env -s bash",
      "mise-pnpm PREFIX=<unset> PROFILE=work INSTALL_FLAG=<unset> dev",
    ]);
  });

  // Pinned MBT counterexample: a lingering lazy-nvm `node()` shell function caused
  // `command -v node` -> "node" -> `dirname` "." -> writing `./pnpm` into repo root.
  it("never writes pnpm into the working directory when a node() shell function shadows PATH", () => {
    const miseResult = createFixture({ mode: "mise", nodeShadowFunction: true }).runScript(extractPosixSetup());
    expect(miseResult.status, miseResult.stderr).toBe(0);
    expect(existsSync(path.join(miseResult.directory, "pnpm"))).toBe(false);
    expect(existsSync(path.join(miseResult.directory, "pnpx"))).toBe(false);
    expect(miseResult.trace).toContain(`mise-corepack PREFIX=<unset> enable --install-directory ${miseResult.miseNodeBin} pnpm`);
    expect(miseResult.trace).toContain("mise-pnpm PREFIX=<unset> PROFILE=<unset> INSTALL_FLAG=<unset> install");

    const nvmResult = createFixture({ mode: "nvm", nodeShadowFunction: true }).runScript(extractPosixSetup());
    expect(nvmResult.status, nvmResult.stderr).toBe(0);
    expect(existsSync(path.join(nvmResult.directory, "pnpm"))).toBe(false);
    expect(nvmResult.trace).toContain(`nvm-corepack PREFIX=<unset> enable --install-directory ${nvmResult.nvmNodeBin} pnpm`);
    expect(nvmResult.trace).toContain("nvm-pnpm PREFIX=<unset> PROFILE=<unset> INSTALL_FLAG=<unset> install");

    // Preloaded nvm function does NOT export NVM_BIN, so _pwragent_ensure_pnpm
    // takes the `command -v node` fallback path and hits its `/*)` guard when
    // `node()` shadows PATH. Without the guard, `dirname "node"` -> "." would
    // invoke `corepack enable --install-directory . pnpm` and write `./pnpm`.
    const preloadedNvmResult = createFixture({
      mode: "nvm",
      preloadedNvmFunction: true,
      nodeShadowFunction: true,
      omitSystemPnpm: true,
    }).runScript(". ./scripts/posix-environment.sh");
    expect(preloadedNvmResult.status, preloadedNvmResult.stderr).toBe(0);
    expect(existsSync(path.join(preloadedNvmResult.directory, "pnpm"))).toBe(false);
    expect(existsSync(path.join(preloadedNvmResult.directory, "pnpx"))).toBe(false);
    expect(preloadedNvmResult.trace).toContain("nvm-preloaded PREFIX=<unset> use --silent");
    expect(preloadedNvmResult.trace).not.toContain("nvm-corepack");
  });

  // Pinned MBT counterexample: empty or relative `mise which node` output must fail
  // instead of resolving `.` and prepending the current working directory to PATH.
  it.each(["", "node"])("rejects non-absolute `mise which node` output (%j)", (miseWhichOutput) => {
    const result = createFixture({ mode: "mise", miseWhichOutput }).runScript(extractPosixSetup());
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("mise did not resolve an absolute node path");
    expect(result.trace).not.toContain("pnpm");
  });

  // Scaling check: repeated sourcing keeps PATH length O(1) and runs corepack at most once.
  it("keeps PATH length constant and runs corepack only once across repeated sourcing", () => {
    const once = createFixture({ mode: "mise" }).runScript(". ./scripts/posix-environment.sh");
    const repeated = createFixture({ mode: "mise" }).runScript(
      Array.from({ length: 10 }, () => ". ./scripts/posix-environment.sh").join("\n"),
    );
    expect(once.status).toBe(0);
    expect(repeated.status).toBe(0);
    const pathLen = (state) => state.match(/AFTER_PATH_LEN=(\d+)/)?.[1];
    expect(pathLen(repeated.state)).toBe(pathLen(once.state));
    expect(repeated.trace.split("\n").filter((line) => line.includes("mise-corepack"))).toHaveLength(1);
  });
});
