import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import time

first = os.environ["FIRST"]
order = [first, "combined" if first == "split" else "split"]
output = Path(os.environ["RUNNER_TEMP"]) / "measurements"
output.mkdir()
patch = Path(__file__).with_name("combined.patch")
lint = Path("scripts/ci/run-lint-parallel.mjs")
cache = Path(".local/ci/depcruise-cache")
snapshot = output.parent / "cruise-baseline"
if cache.exists():
    shutil.copytree(cache, snapshot)
results = {}

def record(key, value):
    print("PAIR", key, json.dumps(value), flush=True)
    results[key] = value
    (output / "results.json").write_text(json.dumps(results, indent=2))

def digest(items):
    return hashlib.sha256(json.dumps(sorted(items)).encode()).hexdigest()

def memory():
    return int(re.search(r'MemAvailable:\s+(\d+)', Path("/proc/meminfo").read_text())[1]) // 1024

def counter():
    folder = Path("apps/desktop/node_modules/.cache/pwragent-typecheck")
    projects = {}
    roots = set()
    for file in sorted(folder.glob("tests*.tsbuildinfo")):
        data = json.loads(file.read_bytes())
        names = data["fileNames"]
        projects[file.stem] = len(names)
        for span in data["root"]:
            for i in ([span] if isinstance(span, int) else range(span[0], span[1]+1)):
                roots.add(names[i-1])
    assert projects
    # The tools slice directly includes three production files for E2E globals.
    globals = ("/src/main/shell/ipc/clipboard.ts", "/src/main/shell/ipc/integrated-terminal.ts",
               "/src/main/shell/testing/replay-runtime.ts")
    roots = [n for n in roots if not n.endswith(globals)]
    return dict(programs=projects, count=len(roots), sha256=digest(roots))

def inventory(directory):
    entries = []
    reports = list(directory.glob("*.json"))
    assert len(reports) == 3, reports
    for path in reports:
        report = json.loads(path.read_bytes())
        assert report["complete"] and report["shutdownComplete"] and not report["unhandledErrors"]
        for suite in report["suites"]:
            for test in suite["tests"]:
                entries.append([os.path.relpath(suite["file"]), test["name"], test["state"], test.get("mode")])
    return dict(count=len(entries), sha256=digest(entries),
                states={s:sum(x[2]==s for x in entries) for s in set(x[2] for x in entries)})

def measure(mode, variant):
    key = mode+"-"+variant
    directory = output.parent / ("inventory-"+variant)
    flags = ["--combined-tests"] if variant=="combined" else []
    cmd = ["pnpm", "typecheck", *flags, "--checkers", "2"]
    env = dict(os.environ, GOMAXPROCS="2")
    if mode=="parallel":
        if cache.exists():
            shutil.rmtree(cache)
        if snapshot.exists():
            shutil.copytree(snapshot, cache)
        directory.mkdir()
        env = dict(os.environ, INVENTORY=str(directory))
        cmd = ["node", str(lint)]
        lint.write_text(lint.read_text().replace("  const started = performance.now();", """
  if (command === "pnpm" && args[0] === "test") {
    args.push("--reporter=default", "--reporter=./scripts/ci/vitest-ci-reporter.mjs");
    envOverrides = { ...envOverrides, PWRAGENT_CI_TEST_REPORT: process.env.INVENTORY + "/" + label + ".json" };
  }
  const started = performance.now();"""))
    subprocess.run(["node", "--input-type=module", "-e", 'import { clearTypecheckCaches } from "./scripts/typecheck-cache.mjs"; clearTypecheckCaches(process.cwd());'],check=True)
    log = output.parent / (key+".log")
    timing = output.parent / (key+".time")
    low = memory()
    with log.open("w") as dest:
        start = time.monotonic()
        child = subprocess.Popen(["/usr/bin/time","-f","%e %M","-o",str(timing),*cmd],env=env,stdout=dest,stderr=subprocess.STDOUT)
        if mode=="parallel":
            while child.poll() is None:
                low = min(low,memory())
                time.sleep(1)
        code = child.wait()
    data = log.read_text(errors="replace")
    if code:
        print([x[:220] for x in data.splitlines() if "FAIL" in x or "error TS" in x or "::error" in x][:12])
        print(data[-1200:])
        raise RuntimeError((key,code))
    seconds, rss = timing.read_text().split()
    metrics = dict(seconds=float(seconds),peakMiB=int(rss)//1024,**counter())
    if mode=="parallel":
        metrics["minAvailableMiB"] = low
        metrics["tracks"] = dict(re.findall(r"\[PASS\] (.*?) \(([0-9.]+)s\)",data))
        metrics["typedFiles"] = re.findall(r"on (\d+) files with 1 rules? ",data)
        assert "Type check" in metrics["tracks"] and "Typed lint" in metrics["tracks"]
    record(key,metrics)
    if mode=="parallel":
        record(variant+"-vitest", inventory(directory))

meta = subprocess.check_output(["node","-e",'const os=require("node:os");console.log(JSON.stringify({model:os.cpus()[0].model,workers:os.availableParallelism(),release:os.release(),node:process.version,ramMiB:os.totalmem()/2**20}))'])
record("runner",dict(json.loads(meta),first=first))
for mode in ("clean","parallel"):
    for variant in order:
        if variant=="combined":
            subprocess.run(["git","apply",str(patch)],check=True)
        original = lint.read_bytes()
        try:
            measure(mode, variant)
        finally:
            lint.write_bytes(original)
            if variant=="combined":
                subprocess.run(["git","apply","-R",str(patch)],check=True)
            subprocess.run(["git","diff","--exit-code","--stat"],check=True)
    a,b = (results[mode+"-"+v] for v in order)
    assert a["sha256"]==b["sha256"]
    assert len(results[mode+"-combined"]["programs"])==1 and len(results[mode+"-split"]["programs"])==5
assert results["combined-vitest"] == results["split-vitest"]
assert results["parallel-split"]["typedFiles"] == results["parallel-combined"]["typedFiles"]
print("PAIR inventory verified")
