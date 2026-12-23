import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { checkCodexSandbox } from "../src/sandbox-preflight.js";

function fixture(t, source) {
  const workspace = mkdtempSync("/tmp/pwragent-sandbox-");
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const command = path.join(workspace, "codex");
  writeFileSync(command, `#!/usr/bin/env node\n${source}\n`, { mode: 0o755 });
  const state = path.join(workspace, "state");
  mkdirSync(state);
  const protectedFile = path.join(state, "owner.lock");
  writeFileSync(protectedFile, "{}\n", { mode: 0o600 });
  return { command, workspace, home: workspace, protectedFile, profile: "outpost-test",
    permissionOverrides: [`permissions.outpost-test.filesystem={":root"="read",${JSON.stringify(state)}="deny"}`] };
}

// Runs the probe argv for real. With `enforceDeny`, it reproduces the
// sandbox's deny by pointing a denied path at one that cannot be read.
const wrapper = (enforceDeny) => `
const { spawnSync } = require("node:child_process");
const denied = process.argv.flatMap(arg => [...arg.matchAll(/("[^"]+")="deny"/g)].map(match => JSON.parse(match[1])));
const args = process.argv.slice(process.argv.indexOf("--") + 1)
  .map(arg => ${enforceDeny} && denied.some(root => arg.startsWith(root + "/")) ? "/nonexistent/denied" : arg);
const result = spawnSync(args[0], args.slice(1), { encoding: "utf8" });
process.stderr.write(result.error?.message || result.stderr || "");
process.exitCode = result.status ?? 1;
`;

// The host OS is the oracle: a successful sandbox wrapper must be able to
// execute the actual probe argv on every supported platform.
test("a sandbox that denies the Outpost state executes the native probe successfully", async (t) => {
  const result = await checkCodexSandbox(fixture(t, wrapper(true)));
  assert.equal(result.status, "ready", result.error);
});

test("a sandbox that lets commands read the Outpost state fails startup", async (t) => {
  const result = await checkCodexSandbox(fixture(t, wrapper(false)));
  assert.equal(result.status, "failed");
  assert.match(result.error, /can read the Outpost's state directory/);
});

test("the preflight refuses to run without the Outpost permission profile", async (t) => {
  const options = fixture(t, wrapper(true));
  for (const missing of ["permissionOverrides", "profile", "protectedFile"]) {
    const result = await checkCodexSandbox({ ...options, [missing]: undefined });
    assert.equal(result.status, "failed");
    assert.match(result.error, /requires the Outpost permission profile/);
  }
});

test("a sandbox check that cannot start degrades without rejecting startup", async (t) => {
  const options = fixture(t, "");
  const result = await checkCodexSandbox({ ...options, command: path.join(options.workspace, "missing") });
  assert.equal(result.status, "failed");
  assert.match(result.error, /ENOENT/);
});

test("sandbox diagnostics remain bounded while the child output is drained", async (t) => {
  const options = fixture(t, `process.stderr.write("bwrap: " + "x".repeat(100000)); process.exitCode = 1;`);
  const result = await checkCodexSandbox(options);
  assert.equal(result.status, "failed");
  assert.match(result.error, /bwrap:/);
  assert.ok(result.error.length < 4200);
});

test("a hung sandbox check reaches its deadline and degrades", { timeout: 5000 }, async (t) => {
  const options = fixture(t, "setInterval(() => {}, 1000);");
  const result = await checkCodexSandbox({ ...options, timeout: 100 });
  assert.equal(result.status, "failed");
  assert.match(result.error, /timed out after 100 ms/);
});

test("daemon shutdown cancels a pending sandbox check", { timeout: 5000 }, async (t) => {
  const options = fixture(t, "setInterval(() => {}, 1000);");
  const controller = new AbortController();
  const pending = checkCodexSandbox({ ...options, signal: controller.signal });
  controller.abort();
  const result = await pending;
  assert.equal(result.status, "failed");
  assert.match(result.error, /cancelled/);
});

// Rule: the probe's own exit decides the verdict. Cleaning up its process
// group afterward cannot change it, whatever the kill reports. The oracle is
// the verdict of the same exit when the group is already gone (ESRCH).
const PROBE_EXITS = [
  { code: 0, expected: "ready" },
  { code: 86, expected: /can read the Outpost's state directory/ },
  { code: 7, expected: /failed \(exit 7\): refused/ },
];

test("no process-group cleanup error changes the probe's verdict", async (t) => {
  for (const { code, expected } of PROBE_EXITS) {
    const options = fixture(t, `process.stderr.write("refused"); process.exitCode = ${code};`);
    const verdicts = [];
    for (const errorCode of ["ESRCH", "EPERM"]) {
      const kill = t.mock.method(process, "kill", () => {
        throw Object.assign(new Error(`kill ${errorCode}`), { code: errorCode });
      });
      const { status, error } = await checkCodexSandbox(options);
      assert.equal(kill.mock.callCount(), 1);
      kill.mock.restore();
      verdicts.push({ status, error });
    }
    if (expected === "ready") assert.equal(verdicts[0].status, "ready", verdicts[0].error);
    else assert.match(verdicts[0].error, expected);
    assert.deepEqual(verdicts[1], verdicts[0], `exit ${code}`);
  }
});

// Leaves an unreaped zombie as the group's only member: its parent moves to
// another group and never waits for it. macOS answers a kill of that group
// with EPERM, Linux with success. The parent exits once the fixture is gone.
const leaveZombie = `
use strict;
pipe(my $ready, my $signal);
if (!fork()) {
  my $zombie = fork();
  exit 0 if !$zombie;
  setpgrp(0, 0);
  select(undef, undef, undef, 0.01) until \`ps -o stat= -p $zombie\` =~ /Z/;
  syswrite($signal, "x");
  close $signal;
  for (1 .. 200) { last if !-e $ARGV[0]; select(undef, undef, undef, 0.05); }
  exit 0;
}
close $signal;
exit(sysread($ready, my $byte, 1) ? 0 : 1);
`;

test("a zombie left in the probe's process group does not change its verdict", { skip: process.platform === "win32" }, async (t) => {
  const { kill } = process;
  const outcomes = [];
  t.mock.method(process, "kill", (...args) => {
    try {
      const result = kill.apply(process, args);
      outcomes.push("signaled");
      return result;
    } catch (error) {
      outcomes.push(error.code);
      throw error;
    }
  });
  for (const { code, expected } of PROBE_EXITS) {
    const options = fixture(t, `
      const { spawnSync } = require("node:child_process");
      const left = spawnSync("perl", ["-e", ${JSON.stringify(leaveZombie)}, process.argv[1]], { stdio: "ignore" });
      process.stderr.write("refused");
      process.exitCode = left.status === 0 ? ${code} : 99;`);
    const result = await checkCodexSandbox(options);
    if (expected === "ready") assert.equal(result.status, "ready", result.error);
    else assert.match(result.error, expected);
  }
  assert.deepEqual(outcomes, PROBE_EXITS.map(() => process.platform === "darwin" ? "EPERM" : "signaled"));
});
