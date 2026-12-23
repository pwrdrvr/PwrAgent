import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const source = fileURLToPath(new URL("../src", import.meta.url));

// The real `serve` over an owner that records its calls. Like the real one, a
// start in flight rejects once the host shuts down.
const OWNER = `
const { events, reach, failStart } = globalThis.daemonLifecycle;
let cancelStart;
export const processRuntimeInstanceId = () => "instance";
export const acquireHeadlessOwnerLock = () => ({ previousInstanceIds: [], record() {}, release() { events.push("lock released"); } });
export const prepareOutpostProfile = async () => {};
export const handleOutpostCommand = async () => ({});
export async function startHeadlessHost() {
  if (failStart) throw new Error("database is corrupt");
  const cancelled = new Promise((_, reject) => { cancelStart = () => reject(new Error("Owner startup was cancelled by shutdown.")); });
  cancelled.catch(() => {});
  reach("starting");
  await Promise.race([cancelled, new Promise(resolve => setImmediate(resolve))]);
  return {};
}
export async function shutdownHeadlessHost() { cancelStart?.(); await null; events.push("host stopped"); }
`;

async function run(t, { stopAt, failStart = false }) {
  const base = realpathSync(mkdtempSync("/tmp/pwragent-life-"));
  const cwd = process.cwd();
  const env = { ...process.env };
  const listeners = process.listenerCount("SIGTERM");
  const log = t.mock.method(console, "log", (line) => { if (JSON.parse(line).ready) reach("ready"); });
  const events = [];
  const reach = (point) => { if (point === stopAt) process.emit("SIGTERM"); };
  globalThis.daemonLifecycle = { events, reach, failStart };
  try {
    const [workspace, home, dist] = ["workspace", "codex", "dist"].map(name => path.join(base, name));
    for (const directory of [workspace, home, dist]) mkdirSync(directory);
    cpSync(source, path.join(base, "src"), { recursive: true });
    writeFileSync(path.join(base, "package.json"), `{"type":"module"}`);
    writeFileSync(path.join(dist, "index.js"), OWNER);
    writeFileSync(path.join(dist, "outpost-codex-sandbox.js"), `
export const OUTPOST_PERMISSION_PROFILE_IDS = { "workspace-write": "test" };
export const resolveOutpostProtectedRoots = () => [];
export const resolveOutpostCodexHome = home => home;
export const buildOutpostCodexPermissionOverrides = () => { globalThis.daemonLifecycle.reach("preflight"); return ["a=1"]; };
`);
    const { serve } = await import(pathToFileURL(path.join(base, "src/daemon.js")).href);
    const directory = path.join(base, "state");
    let outcome;
    try { outcome = await serve({ directory, workspace, home, command: "/usr/bin/true", profile: "t" }); }
    catch (error) { outcome = error.message; }
    assert.equal(process.listenerCount("SIGTERM"), listeners);
    assert.equal(existsSync(path.join(directory, "rpc.sock")), false);
    return { outcome, events };
  } finally {
    log.mock.restore();
    delete globalThis.daemonLifecycle;
    process.chdir(cwd);
    for (const name of Object.keys(process.env)) if (!(name in env)) delete process.env[name];
    Object.assign(process.env, env);
    rmSync(base, { recursive: true, force: true });
  }
}

// Rule: an operator's stop is a clean exit whenever it arrives, and the owner
// lock is released once, after the host has stopped.
test("a stop at any point of startup exits cleanly and releases the lock last", async (t) => {
  assert.deepEqual(await run(t, { stopAt: "preflight" }), { outcome: 0, events: ["lock released"] });
  for (const stopAt of ["starting", "ready"]) {
    assert.deepEqual(await run(t, { stopAt }), { outcome: 0, events: ["host stopped", "lock released"] }, stopAt);
  }
});

test("a start that fails on its own still fails the command", async (t) => {
  assert.deepEqual(await run(t, { failStart: true }), { outcome: "database is corrupt", events: ["host stopped", "lock released"] });
});
