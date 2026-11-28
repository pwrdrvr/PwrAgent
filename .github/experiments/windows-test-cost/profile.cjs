// Preloaded only during the instrumented replay. No command arguments are recorded.
const { AsyncLocalStorage } = require("node:async_hooks");
const childProcess = require("node:child_process");
const { mkdirSync, writeFileSync } = require("node:fs");
const { syncBuiltinESMExports } = require("node:module");
const path = require("node:path");
const { performance } = require("node:perf_hooks");

const storage = new AsyncLocalStorage();
const spans = [];
const launches = {};
const gitCommands = {};
const gitVerbs = new Set([
  "add", "branch", "checkout", "clone", "commit", "commit-tree", "config", "diff", "fetch", "for-each-ref",
  "init", "log", "ls-files", "merge-base", "read-tree", "remote", "reset", "rev-list", "rev-parse",
  "show", "stash", "status", "switch", "symbolic-ref", "update-ref", "worktree", "write-tree",
]);
const gitValueOptions = new Set(["-C", "-c", "--config-env", "--git-dir", "--work-tree", "--namespace"]);

function gitVerb(args) {
  for (let index = 0; index < args.length; index++) {
    const token = args[index];
    if (gitValueOptions.has(token)) {
      index++;
    } else if (!token.startsWith("-")) {
      return gitVerbs.has(token) ? token : "other";
    }
  }
  return "other";
}
const startedAt = performance.now();
const directory = process.env.PWRAGENT_COST_DIR;

function count(file, args = []) {
  const name = path.basename(String(file)).toLowerCase().replace(/\.exe$/, "");
  const kind = ["git", "bash", "node", "pwsh", "powershell", "cmd", "pwragent-job-launcher"].includes(name)
    ? name : "other";
  const phase = storage.getStore() ?? "unattributed";
  launches[phase] ??= {};
  launches[phase][kind] = (launches[phase][kind] ?? 0) + 1;
  if (kind === "git") {
    gitCommands[phase] ??= {};
    const verb = gitVerb(args);
    gitCommands[phase][verb] = (gitCommands[phase][verb] ?? 0) + 1;
  }
}

function measure(phase, label, invoke) {
  const start = performance.now();
  const finish = () => spans.push({ phase, label, start, end: performance.now() });
  return storage.run(phase, () => {
    try {
      const result = invoke();
      if (result && typeof result.then === "function") {
        result.then(finish, finish);
      } else {
        finish();
      }
      return result;
    } catch (error) {
      finish();
      throw error;
    }
  });
}

function flush() {
  if (!directory) return;
  mkdirSync(directory, { recursive: true });
  writeFileSync(path.join(directory, "node-" + process.pid + ".json"), JSON.stringify({
    launches,
    gitCommands,
    spans,
    processWallMs: performance.now() - startedAt,
  }));
}

function wrap(phase, label, original) {
  return function (...args) {
    return measure(phase, label, () => Reflect.apply(original, this, args));
  };
}

if (directory) {
  const originalSpawn = childProcess.ChildProcess.prototype.spawn;
  childProcess.ChildProcess.prototype.spawn = function (options) {
    const result = Reflect.apply(originalSpawn, this, [options]);
    if (this.pid) count(options.file, options.args?.slice(1));
    return result;
  };
  let insideSync = false;
  for (const name of ["spawnSync", "execSync", "execFileSync"]) {
    const original = childProcess[name];
    childProcess[name] = function (file, ...args) {
      if (insideSync) return Reflect.apply(original, this, [file, ...args]);
      insideSync = true;
      const argv = Array.isArray(args[0]) ? args[0] : [];
      try {
        const result = Reflect.apply(original, this, [file, ...args]);
        if (name !== "spawnSync" || result.pid) count(name === "execSync" ? "cmd" : file, argv);
        return result;
      } catch (error) {
        if (error.pid) count(name === "execSync" ? "cmd" : file, argv);
        throw error;
      } finally {
        insideSync = false;
      }
    };
  }
  syncBuiltinESMExports();
  process.once("exit", flush);
}

module.exports = { measure, wrap, flush };
