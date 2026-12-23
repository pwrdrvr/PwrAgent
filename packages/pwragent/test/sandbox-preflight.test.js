import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";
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
  my $tries = 0;
  until (\`ps -o stat= -p $zombie\` =~ /Z/) { exit 1 if ++$tries > 200; select(undef, undef, undef, 0.01); }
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

// Every order in which the probe, its pipe, the deadline and a cancellation
// can report. `close` always follows `exit`, and may never come.
function eventOrders(exit) {
  const orders = [];
  const extend = (order, rest) => {
    orders.push(order);
    for (const event of rest) {
      if (event === "close" && !order.includes(exit)) continue;
      extend([...order, event], rest.filter(other => other !== event));
    }
  };
  extend([], [exit, "close", "deadline", "abort"]);
  return orders;
}

// Rule: the first of exit, deadline and cancellation decides the verdict, and
// the check reports it as soon as it can: at once, except that a failed exit
// waits for its diagnostics until the pipe closes or the check is stopped. The
// group is signaled exactly once, because its ID can be reused after the exit.
test("the first terminal event decides the verdict in every order", async (t) => {
  const flush = () => new Promise(resolve => setImmediate(resolve));
  for (const [code, exitVerdict] of [[0, "ready"], [86, "readable"], [7, "exit 7"]]) {
    for (const order of eventOrders(`exit ${code}`)) {
      const kill = t.mock.method(process, "kill", () => true);
      t.mock.timers.enable({ apis: ["setTimeout"] });
      const child = Object.assign(new EventEmitter(), { pid: 4242, stderr: new PassThrough() });
      const controller = new AbortController();
      let result;
      void checkCodexSandbox({ command: "codex", home: "/", workspace: "/", profile: "p", protectedFile: "/lock",
        permissionOverrides: ["a=1"], timeout: 100, signal: controller.signal, spawnProcess: () => child,
      }).then(value => { result = value; });
      let decided;
      let reported = false;
      for (const event of order) {
        if (event === "deadline") t.mock.timers.tick(100);
        else if (event === "abort") controller.abort();
        else if (event === "close") child.emit("close", code, null);
        else child.emit("exit", code, null);
        await flush();
        await flush();
        if (!decided) {
          decided = event === "deadline" ? "timed out after 100 ms" : event === "abort" ? "cancelled" : exitVerdict;
          reported = decided !== "exit 7";
        } else reported = true;
        const label = `${order.join(", ")} at ${event}`;
        const verdict = result && (result.status === "ready" ? "ready"
          : /can read/.test(result.error) ? "readable" : /failed \((.*?)\)/.exec(result.error)[1]);
        assert.equal(verdict, reported ? decided : undefined, label);
        assert.equal(kill.mock.callCount(), 1, label);
      }
      controller.abort();
      kill.mock.restore();
      t.mock.timers.reset();
    }
  }
});

// Runs Perl as the probe: `child` runs in a forked descendant that inherits
// the probe's stderr, `probe` in the probe itself. The descendant exits once
// the fixture is gone.
function perlFixture(t, { child, probe }) {
  const options = fixture(t, "");
  writeFileSync(options.command, `#!/usr/bin/env perl
use strict; use POSIX ();
pipe(my $ready, my $signal);
if (!fork()) {
  ${child}
  syswrite($signal, "x"); close $signal;
  for (1 .. 400) { last if !-e "${options.command}"; select(undef, undef, undef, 0.025); }
  exit 0;
}
close $signal; sysread($ready, my $byte, 1);
${probe}
`, { mode: 0o755 });
  return options;
}

test("a descendant holding the probe's stderr does not delay or fail a successful probe", { timeout: 5000 }, async (t) => {
  for (const child of ["", "POSIX::setsid();"]) {
    const result = await checkCodexSandbox({ ...perlFixture(t, { child, probe: "exit 0;" }), timeout: 4000 });
    assert.equal(result.status, "ready", `${child} ${result.error}`);
  }
});

test("a descendant outside the group cannot hold the check past its deadline or cancellation", { timeout: 5000 }, async (t) => {
  const probe = "sleep 1 while 1;";
  const hung = perlFixture(t, { child: "POSIX::setsid();", probe });
  assert.match((await checkCodexSandbox({ ...hung, timeout: 100 })).error, /timed out after 100 ms/);
  assert.match((await checkCodexSandbox({ ...hung, signal: AbortSignal.timeout(100) })).error, /cancelled/);
});

test("an exit that the event loop was too busy to report beats the deadline", async (t) => {
  const options = fixture(t, "");
  const gate = path.join(options.workspace, "gate");
  // The probe cannot exit, and so cannot be reaped, before the block below.
  writeFileSync(options.command, `#!/bin/sh\nuntil [ -e "${gate}" ]; do sleep 0.01; done\n`);
  let child;
  const pending = checkCodexSandbox({ ...options, timeout: 250, spawnProcess: (...args) => child = spawn(...args) });
  // After a block in this phase, timers run before the exit is polled. Block
  // until the probe is a zombie and its deadline has passed.
  await new Promise(resolve => setImmediate(resolve));
  writeFileSync(gate, "");
  const start = Date.now();
  let state;
  do {
    state = spawnSync("ps", ["-o", "stat=", "-p", child.pid], { encoding: "utf8" }).stdout.trim();
    assert.ok(state, "the probe was reaped during the block");
    assert.ok(Date.now() - start < 3000, `the probe did not exit: ${state}`);
  } while (!state.startsWith("Z") || Date.now() - start <= 250);
  assert.equal((await pending).status, "ready");
});

test("every launch error resolves to a failed check", async (t) => {
  const options = fixture(t, "");
  const tooLong = await checkCodexSandbox({ ...options, permissionOverrides: ["x".repeat(4 * 1024 * 1024)] });
  assert.equal(tooLong.status, "failed");
  assert.match(tooLong.error, /E2BIG/);
  // Out of file descriptors, Node emits the error and leaves `stderr` unset.
  const child = new EventEmitter();
  const pending = checkCodexSandbox({ ...options, spawnProcess: () => child });
  child.emit("error", new Error("spawn codex EMFILE"));
  assert.match((await pending).error, /EMFILE/);
});
