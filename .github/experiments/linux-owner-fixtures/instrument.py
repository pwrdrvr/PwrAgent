from pathlib import Path
import sys

action = sys.argv[1]
base = Path("apps/desktop/src/main/__tests__")
targets = (
    base / "automatic-command-reducer.test.ts",
    base / "backend-registry-token-miser.test.ts",
    base / "helpers/outpost-daemon.ts",
    base / "owner-conformance.test.ts",
    base / "gitlab-stack-publish.test.ts",
    base / "navigation-stack-git-reuse.property.test.ts",
    base.parent / "token-miser/automatic-command-reducer.ts",
)
scratch = Path(".local/lane1-phase-source")
scratch.mkdir(exist_ok=True)
if action == "restore":
    for file in targets:
        file.write_bytes((scratch / file.name).read_bytes())
    sys.exit()

def phase_functions():
    return """
function phaseMark(label: string, startedAt: number) {
  appendPhase(process.env.PWRAGENT_LANE1_PHASES!, JSON.stringify({ label, ms: performance.now() - startedAt }) + "\\n");
}

async function phaseAsync<T>(label: string, work: () => Promise<T>): Promise<T> {
  const startedAt = performance.now();
  try { return await work(); }
  finally { phaseMark(label, startedAt); }
}

function phaseSync<T>(label: string, work: () => T): T {
  const startedAt = performance.now();
  try { return work(); }
  finally { phaseMark(label, startedAt); }
}
"""

for file in targets:
    source = file.read_text()
    (scratch / file.name).write_bytes(file.read_bytes())
    if file.name == "automatic-command-reducer.test.ts":
        source = source.replace('await fn();', 'await phaseAsync("automatic.cleanup", async () => fn());')
        start = source.index('])("reduces noisy')
        end = source.index('\n  it(', start)
        snippet = source[start:end]
        snippet = snippet.replace('await execFileAsync("/bin/sh", ["-c", prepared!.wrappedCommand], { encoding: "utf8" });',
                                  'await phaseAsync(`automatic.shell.${backend}.${exitCode}`, () => execFileAsync("/bin/sh", ["-c", prepared!.wrappedCommand], { encoding: "utf8" }));')
        snippet = snippet.replace('await reducer.confirmToolCompletion({', 'await phaseAsync(`automatic.confirm.${backend}.${exitCode}`, () => reducer.confirmToolCompletion({')
        snippet = snippet.replace('output: stdout,\n    });', 'output: stdout,\n    }));')
        source = source[:start] + snippet + source[end:]
    elif file.name == "backend-registry-token-miser.test.ts":
        source = source.replace('await registry.close();', 'await phaseAsync("ledger.registry.close", () => registry.close());')
        source = source.replace('StateDb.open(path.join(directory, "focused-usage.db"))', 'phaseSync("ledger.focused.wal", () => StateDb.open(path.join(directory, "focused-usage.db")))')
        source = source.replace('StateDb.open(path.join(directory, "capture-usage.db"))', 'phaseSync(`ledger.capture.wal.${target}`, () => StateDb.open(path.join(directory, "capture-usage.db")))')
        source = source.replace('await Promise.all([startup.subAgentStartupReconciliation, startup.usageTurnStartupRepair]);',
                                'await phaseAsync("ledger.focused.wal.ready", () => Promise.all([startup.subAgentStartupReconciliation, startup.usageTurnStartupRepair]));')
        source = source.replace('await Promise.all([internals.subAgentStartupReconciliation, internals.usageTurnStartupRepair]);',
                                'await phaseAsync("ledger.capture.wal.ready", () => Promise.all([internals.subAgentStartupReconciliation, internals.usageTurnStartupRepair]));')
        source = source.replace('await measureSqliteWrites(select);', 'await phaseAsync(`ledger.capture.helper.${target}`, () => measureSqliteWrites(select));')
        source = source.replace('await emit(lifecycle("turn/completed", entry.turnId));', 'await phaseAsync("ledger.owned.terminal", () => emit(lifecycle("turn/completed", entry.turnId)));')
    elif file.name == "outpost-daemon.ts":
        source = source.replace('  const { signal } = options;','  const startedAt = performance.now();\n  const { signal } = options;')
        source = source.replace('    await exited;', '    await phaseAsync("outpost.child.close", () => exited);')
        source = source.replace('    return { ...viewer, workspace, cli, env, enrollViewer, close };',
                                '    phaseMark("outpost.start.ready", startedAt);\n    return { ...viewer, workspace, cli, env, enrollViewer, close };')
    elif file.name == "automatic-command-reducer.ts":
        source = source.replace('slot.processing = this.processCompletedOutput(slot, doneRaw);',
                                'slot.processing = phaseAsync("automatic.output-reduction", () => this.processCompletedOutput(slot, doneRaw));')
    elif file.name == "gitlab-stack-publish.test.ts":
        source = source.replace('  const parentDir = await realpath', '  const startedAt = performance.now();\n  const parentDir = await realpath', 1)
        source = source.replace('  expect(complete).toHaveBeenCalledTimes(2);', '  expect(complete).toHaveBeenCalledTimes(2);\n  phaseMark("gitlab.publication", startedAt);')
        source = source.replace('    await rm(parentDir, { recursive: true, force: true });',
                                '    await phaseAsync("gitlab.cleanup", () => rm(parentDir, { recursive: true, force: true }));')
    elif file.name == "navigation-stack-git-reuse.property.test.ts":
        begin = source.index('  it("keeps a current sidebar observation')
        end = source.index('  it("lets selected inventory', begin)
        snippet = source[begin:end]
        snippet = snippet.replace('    const fixture = await createRealGitSidebarFixture(1);',
                                  '    const gitSetupAt = performance.now();\n    const fixture = await createRealGitSidebarFixture(1);\n    phaseMark("navigation.git-fixture.ready", gitSetupAt);')
        snippet = snippet.replace('      const observation = await observed.promise;',
                                  '      const observation = await observed.promise;\n      phaseMark("navigation.observation.ready", gitSetupAt);')
        snippet = snippet.replace('      const read = checkout.read(observation.inventoryDemand);',
                                  '      const checkoutAt = performance.now();\n      const read = checkout.read(observation.inventoryDemand);')
        snippet = snippet.replace('      await vi.advanceTimersByTimeAsync(30_001);',
                                  '      phaseMark("navigation.clock.advance", checkoutAt);\n      await vi.advanceTimersByTimeAsync(30_001);')
        snippet = snippet.replace('      expect((await outcome)[0])',
                                  '      const checkoutResult = await outcome;\n      phaseMark("navigation.checkout.complete", checkoutAt);\n      expect(checkoutResult[0])')
        source = source[:begin] + snippet + source[end:]
    else:
        source = source.replace('    await delay(400);','    await phaseAsync("owner.quiet.loop", () => delay(400));')
        source = source.replace('drainEvents: () => outpost.drainEvents(EVENT_CLASSES, currentTestSignal())', 'drainEvents: () => phaseAsync("owner.drain.ack", () => outpost.drainEvents(EVENT_CLASSES, currentTestSignal()))')
        source = source.replace("    records.push({ step: step.name,", """
    appendPhase(process.env.PWRAGENT_LANE1_PHASES!, JSON.stringify({
      label: "owner.event.inventory", host: host.name, step: step.name,
      methods: host.events.slice(before).map(event => event.notification.method).sort(),
    }) + "\\n");
    records.push({ step: step.name,""")
    file.write_text('import { appendFileSync as appendPhase } from "node:fs";\n' + source + phase_functions())
