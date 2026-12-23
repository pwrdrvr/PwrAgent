import { spawn, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// A mirror that trickles data never trips apt's inactivity timeout, so apt
// stays on it. The rule: a download attempt ends at its time limit, the next
// one uses a different mirror, and only the offline install runs unlimited.
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const scriptPath = path.join(repoRoot, ".github/scripts/install-apt-packages.sh");
const LIMIT_SECONDS = 2;
const PACKAGES = ["openbox", "x11-utils"];

// Stand-in apt-get. It uses the first listed mirror, and that mirror's name
// says which command it breaks and how, as in `trickle-update`.
const APT_GET = `#!/usr/bin/env bash
mirror="$(head -n 1 "$APT_MIRRORS_FILE")"
phase=install
[[ "$1" == update ]] && phase=update
[[ " $* " == *" --download-only "* ]] && phase=download
if [[ "$phase" == install && " $* " != *" --no-download "* ]]; then phase=download; fi
echo "$phase $mirror" >> "$APT_LOG"
if [[ "$phase" != install ]]; then
  case "$mirror" in
    trickle-$phase) while :; do echo byte; sleep 0.1; done ;;
    error-$phase) exit 100 ;;
  esac
fi
if [[ "$phase" == install ]]; then echo "args $*" >> "$APT_LOG"; fi
exit 0
`;

let workDir;
let binDir;

beforeAll(() => {
  workDir = mkdtempSync(path.join(tmpdir(), "install-apt-packages-"));
  binDir = path.join(workDir, "bin");
  mkdirSync(binDir);
  for (const [name, body] of [["apt-get", APT_GET], ["sudo", "#!/bin/sh\nexec \"$@\"\n"]]) {
    writeFileSync(path.join(binDir, name), body);
    chmodSync(path.join(binDir, name), 0o755);
  }
});

afterAll(() => {
  rmSync(workDir, { force: true, recursive: true });
});

async function install(mirrors) {
  const caseDir = mkdtempSync(path.join(workDir, "case-"));
  const mirrorsFile = path.join(caseDir, "mirrors.txt");
  const log = path.join(caseDir, "apt.log");
  writeFileSync(mirrorsFile, mirrors.map((mirror) => `${mirror}\n`).join(""));
  writeFileSync(log, "");
  const startedAt = performance.now();
  const child = spawn("bash", [scriptPath, ...PACKAGES], {
    env: {
      ...process.env,
      PATH: `${binDir}${path.delimiter}${process.env.PATH}`,
      APT_DOWNLOAD_LIMITS: `${LIMIT_SECONDS} ${LIMIT_SECONDS}`,
      APT_LOG: log,
      APT_MIRRORS_FILE: mirrorsFile,
    },
    stdio: "ignore",
  });
  const code = await new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", resolve);
  });
  return {
    code,
    seconds: (performance.now() - startedAt) / 1000,
    log: readFileSync(log, "utf8").trim().split("\n"),
  };
}

const GOOD = "good";
const BROKEN = ["trickle-update", "trickle-download", "error-update", "error-download"];
const cases = [
  [GOOD, GOOD],
  ...BROKEN.map((first) => [first, GOOD]),
  ...BROKEN.map((first) => [first, "trickle-download"]),
];

const canRun = process.platform === "linux"
  || (process.platform !== "win32" && spawnSync("timeout", ["--kill-after=1", "5", "true"]).status === 0);

describe.skipIf(!canRun)("install-apt-packages.sh", () => {
  it.concurrent.each(cases)("mirrors %s then %s", async (first, second) => {
    const { code, seconds, log } = await install([first, second]);
    const used = first === GOOD ? [first] : [first, second];
    const succeeds = used.at(-1) === GOOD;

    expect(code).toBe(succeeds ? 0 : 1);
    // Each attempt starts with an update, so these are the mirrors tried.
    expect(log.filter((line) => line.startsWith("update ")).map((line) => line.slice(7))).toEqual(used);
    expect(log.filter((line) => line.startsWith("args "))).toEqual(
      succeeds ? [`args install --no-install-recommends --no-download -y ${PACKAGES.join(" ")}`] : [],
    );
    // Generous slack for a loaded runner; a trickling mirror never finishes.
    expect(seconds).toBeLessThan(2 * LIMIT_SECONDS + 10);
  }, 30_000);
});

it("installs the E2E window manager only through the time-limited script", () => {
  const workflowsDir = path.join(repoRoot, ".github/workflows");
  const installs = readdirSync(workflowsDir)
    .filter((name) => /\.ya?ml$/.test(name))
    .flatMap((name) => readFileSync(path.join(workflowsDir, name), "utf8").split("\n"))
    .filter((line) => !line.trimStart().startsWith("#") && /\b(openbox|x11-utils)\b/.test(line))
    .map((line) => line.trim());
  expect(installs.length).toBeGreaterThan(0);
  expect(new Set(installs)).toEqual(
    new Set(["run: bash .github/scripts/install-apt-packages.sh openbox x11-utils"]),
  );
});
