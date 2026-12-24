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
// Only attempts that never finish get the short limit, so a loaded runner
// cannot time out a healthy one.
const attemptLimit = (host) => (/trickle|stuck/.test(host) ? 2 : 20);
const PACKAGES = ["openbox", "x11-utils"];

// Stand-in apt-get. It uses the first listed mirror, or the source's own host
// when the sources do not use the mirror list. The host's name says which
// command it breaks and how, as in `trickle-update`; `once-` recovers and
// `stuck-` also ignores SIGTERM. Like apt, it fails while an earlier process
// is still running, and an update that includes third-party sources stalls.
const APT_GET = `#!/usr/bin/env bash
mirror="$(sed -n 's/^URIs: //p' "$APT_CONFIG_DIR/sources.list.d/ubuntu.sources")"
if [[ "$mirror" == mirror+file:* ]]; then mirror="$(head -n 1 "\${mirror#mirror+file:}")"; fi
phase=install
[[ "$1" == update ]] && phase=update
[[ " $* " == *" --download-only "* ]] && phase=download
if [[ "$phase" == install && " $* " != *" --no-download "* ]]; then phase=download; fi
if [[ "$mirror" == once-* ]] && ! grep -qx "$phase $mirror" "$APT_LOG"; then
  behavior="\${mirror#once-}"
else
  behavior="$mirror"
fi
echo "$phase $mirror" >> "$APT_LOG"
stuck_pid="$(cat "$APT_CONFIG_DIR/stuck.pid" 2>/dev/null)"
if [[ -n "$stuck_pid" ]]; then
  for _ in 1 2 3 4 5 6 7 8 9 10; do kill -0 "$stuck_pid" 2>/dev/null || break; sleep 0.1; done
  if kill -0 "$stuck_pid" 2>/dev/null; then echo "locked" >> "$APT_LOG"; exit 100; fi
fi
if [[ "$phase" == update && " $* " != *" Dir::Etc::sourceparts=- "* ]]; then behavior=trickle-update; fi
if [[ "$phase" != install ]]; then
  case "$behavior" in
    trickle-$phase) while :; do echo byte; sleep 0.1; done ;;
    stuck-$phase)
      trap "" TERM
      echo $$ > "$APT_CONFIG_DIR/stuck.pid"
      for _ in {1..100}; do sleep 0.1; done ;;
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

async function install(mirrors, directSource) {
  const caseDir = mkdtempSync(path.join(workDir, "case-"));
  const mirrorsFile = path.join(caseDir, "apt-mirrors.txt");
  const log = path.join(caseDir, "apt.log");
  writeFileSync(mirrorsFile, mirrors.map((mirror) => `${mirror}\n`).join(""));
  mkdirSync(path.join(caseDir, "sources.list.d"));
  writeFileSync(
    path.join(caseDir, "sources.list.d/ubuntu.sources"),
    `Types: deb\nURIs: ${directSource ?? `mirror+file:${mirrorsFile}`}\nSuites: noble\n`,
  );
  writeFileSync(log, "");
  const hosts = directSource ? [directSource, directSource] : mirrors;
  const child = spawn("bash", [scriptPath, ...PACKAGES], {
    env: {
      ...process.env,
      PATH: `${binDir}${path.delimiter}${process.env.PATH}`,
      APT_DOWNLOAD_LIMITS: hosts.map((host, attempt) => attemptLimit(attempt ? host.replace(/^once-.*/, "") : host)).join(" "),
      APT_KILL_AFTER: "1",
      APT_LOG: log,
      APT_CONFIG_DIR: caseDir,
    },
    stdio: "ignore",
  });
  const code = await new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", resolve);
  });
  return {
    code,
    log: readFileSync(log, "utf8").trim().split("\n"),
    mirrors: readFileSync(mirrorsFile, "utf8").trim().split("\n"),
  };
}

const GOOD = "good";
const BROKEN = ["trickle-update", "trickle-download", "stuck-update", "stuck-download", "error-update", "error-download"];
const cases = [
  [GOOD, GOOD],
  ...BROKEN.map((first) => [first, GOOD]),
  ...BROKEN.map((first) => [first, "trickle-download"]),
];

const canRun = process.platform === "linux"
  || (process.platform !== "win32" && spawnSync("timeout", ["--kill-after=1", "5", "true"]).status === 0);

describe.skipIf(!canRun)("install-apt-packages.sh", () => {
  it.concurrent.each(cases)("mirrors %s then %s", async (first, second) => {
    const { code, log } = await install([first, second]);
    const used = first === GOOD ? [first] : [first, second];
    const succeeds = used.at(-1) === GOOD;

    expect(code).toBe(succeeds ? 0 : 1);
    // Each attempt starts with an update, so these are the mirrors tried.
    expect(log.filter((line) => line.startsWith("update ")).map((line) => line.slice(7))).toEqual(used);
    expect(log.filter((line) => line.startsWith("args "))).toEqual(
      succeeds ? [`args install --no-install-recommends --no-download -y ${PACKAGES.join(" ")}`] : [],
    );
    expect(log).not.toContain("locked");
  }, 30_000);

  // The arm64 image lists mirrors that its sources do not use.
  it.concurrent.each([
    ["once-trickle-download", 0],
    ["once-error-update", 0],
    ["trickle-download", 1],
  ])("retries %s when the sources do not use the mirror list", async (source, expectedCode) => {
    const { code, log, mirrors } = await install([GOOD, GOOD], source);
    expect(code).toBe(expectedCode);
    expect(log.filter((line) => line.startsWith("update "))).toEqual([`update ${source}`, `update ${source}`]);
    expect(mirrors).toEqual([GOOD, GOOD]);
  }, 30_000);
});

it("installs apt packages in workflows only through the time-limited script", () => {
  const githubDir = path.join(repoRoot, ".github");
  const lines = readdirSync(githubDir, { recursive: true })
    .filter((name) => /\.ya?ml$/.test(name))
    .flatMap((name) => readFileSync(path.join(githubDir, name), "utf8").split("\n"))
    .map((line) => line.trim())
    .filter((line) => !line.startsWith("#"));
  expect(lines.filter((line) => /\bapt(-get)?\s+(-\S+\s+)*(update|install)\b/.test(line))).toEqual([]);
  expect(lines.filter((line) => line.includes("install-apt-packages.sh")).sort()).toEqual([
    ...Array(3).fill("run: bash .github/scripts/install-apt-packages.sh openbox x11-utils"),
    ...Array(2).fill("run: bash .github/scripts/install-apt-packages.sh rpm libarchive-tools"),
  ]);
});
