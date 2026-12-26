import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import {
  linuxStartedAt, macStartedAt, marksIn, owningMarks, parseLsof, parsePortRange, parseProcNetTcp, parsePs, parseWindowsServers,
  SHORT_LIVED_MS, ThreadServers, windowsProbe, windowsStartedAt,
  type Listener, type ProcessRow, type ServerProbe,
} from "../federation/thread-servers";
import { drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

const APP = 100;
const thread = { backend: "codex" as const, threadId: "thread-a" };
const other = { backend: "claude" as const, threadId: "thread-b" };

function row(pid: number, ppid: number, pgid: number, marks: string[] = [], started = `start-${pid}`): ProcessRow {
  return { pid, ppid, pgid, started, marks };
}
const table = (...rows: ProcessRow[]) => new Map(rows.map((entry) => [entry.pid, entry]));

describe("reading processes", () => {
  it("takes the thread from the environment, not from arguments that look like it", () => {
    expect(marksIn("node s.js PWRAGENT_BACKEND=claude PWRAGENT_THREAD_ID=quoted PATH=/bin PWRAGENT_BACKEND=codex PWRAGENT_THREAD_ID=real"))
      .toEqual(["codex:real"]);
    expect(marksIn("A=1\0CODEX_THREAD_ID=t1\0B=2")).toEqual(["codex:t1"]);
    expect(marksIn("PWRAGENT_BACKEND=acp:gemini\0PWRAGENT_THREAD_ID=s1\0CODEX_THREAD_ID=t1")).toEqual(["acp:gemini:s1", "codex:t1"]);
    expect(marksIn("NOT_PWRAGENT_BACKEND=codex PWRAGENT_THREAD_ID=half")).toEqual([]);
  });

  it("reads lsof listeners that loopback reaches, once per process and port", () => {
    expect(parseLsof(["p10", "cnode", "f20", "n*:3000", "f21", "n127.0.0.1:3000", "n[::1]:3001", "n192.168.1.5:3002",
      "p11", "cruby", "f5", "n127.0.0.1:3000", ""].join("\n"))).toEqual([
      { pid: 10, port: 3000, command: "node" }, { pid: 10, port: 3001, command: "node" }, { pid: 11, port: 3000, command: "ruby" },
    ]);
  });

  it("reads ps rows whatever the padding of the start date", () => {
    const rows = parsePs("  10     1    10 Wed Dec  3 09:01:02 2026     node s.js CODEX_THREAD_ID=t1\n   11 10 10 Wed Dec 23 09:01:02 2026 sh\nnoise\n");
    expect([...rows.values()]).toEqual([
      row(10, 1, 10, ["codex:t1"], "Wed Dec 3 09:01:02 2026"), row(11, 10, 10, [], "Wed Dec 23 09:01:02 2026"),
    ]);
  });

  it("reads Linux sockets that listen on loopback or every address", () => {
    const line = (address: string, state: string, inode: string) => `  0: ${address} 00000000:0000 ${state} 0:0 0:0 0 1000 0 ${inode} 1`;
    expect(parseProcNetTcp(["header", line("0100007F:0BB8", "0A", "1"), line("00000000:0BB9", "0A", "2"),
      line("00000000000000000000000001000000:0BBA", "0A", "3"), line("0501A8C0:0BBB", "0A", "4"), line("0100007F:0BBC", "01", "5")].join("\n")))
      .toEqual(new Map([["1", 3000], ["2", 3001], ["3", 3002]]));
  });
});

describe("reading the Windows helper", () => {
  const variables = (names: string[]) => names.map((name) => `\t${name}`).join("");
  const claude = ["PWRAGENT_BACKEND=claude", "PWRAGENT_THREAD_ID=t1"];

  it("joins listeners to their processes, once per port, and keeps one it could not open", () => {
    expect(parseWindowsServers(`L\t10\t3000\nL\t10\t3000\nL\t4\t445\nP\t10\t134115\tnode${variables(["CODEX_THREAD_ID=t1"])}\n`)).toEqual({
      listeners: [{ pid: 10, port: 3000, command: "node", started: "134115" }, { pid: 4, port: 445, command: "" }],
      processes: new Map([[10, row(10, 0, 10, ["codex:t1"], "134115")]]),
    });
  });

  it.each([
    ["a terminal in a Claude thread", claude, ["claude:t1"]],
    ["a command Claude ran", [...claude, "PWRAGENT_AGENT_CLI=claude", "CLAUDE_CODE_CHILD_SESSION=1"], ["claude:t1"]],
    ["Claude itself, or its MCP server", [...claude, "PWRAGENT_AGENT_CLI=claude"], []],
    ["a process that names no thread", [], []],
  ])("names the thread of %s", (_name, names, marks) => {
    const { processes } = parseWindowsServers(`P\t10\t1\tnode${variables(names)}\n`);
    expect(owningMarks(10, processes, APP)).toEqual(marks);
  });
});

describe("which thread owns a server", () => {
  /**
   * Builds the tree the app really makes, and records the owner of each
   * process as it is started rather than reading it back from the tree.
   */
  type Step = { kind: "cli" | "mcp" | "command" | "terminal" | "child" | "exit"; from: number; hidden: boolean; leaves: boolean };
  const step: fc.Arbitrary<Step> = fc.record({
    kind: fc.constantFrom("cli" as const, "mcp" as const, "command" as const, "terminal" as const, "child" as const, "child" as const, "exit" as const),
    from: fc.nat(30), hidden: fc.boolean(), leaves: fc.boolean(),
  });

  it("names the thread of a command or terminal, and never an agent or its MCP servers", () => {
    fc.assert(fc.property(fc.array(step, { minLength: 1, maxLength: 24, size: "max" }), (steps) => {
      type Kind = "app" | "cli" | "mcp" | "tool" | "work";
      const world = new Map<number, ProcessRow & { kind: Kind; owner: string[] }>();
      world.set(APP, { ...row(APP, 1, APP), kind: "app", owner: [] });
      let next = APP;
      const pick = (kinds: Kind[], from: number) => {
        const found = [...world.values()].filter((entry) => kinds.includes(entry.kind));
        return found.length ? found[from % found.length] : undefined;
      };
      for (const { kind, from, hidden, leaves } of steps) {
        const pid = ++next;
        const mark = [`codex:t${from % 3}`];
        if (kind === "cli") world.set(pid, { ...row(pid, APP, APP), kind: "cli", owner: [] });
        if (kind === "terminal") world.set(pid, { ...row(pid, APP, pid, mark), kind: "work", owner: mark });
        if (kind === "command") {
          const cli = pick(["cli"], from);
          if (cli) world.set(pid, { ...row(pid, cli.pid, pid, mark), kind: "work", owner: mark });
        }
        if (kind === "mcp") {
          const cli = pick(["cli"], from);
          // Claude's own environment names the thread, so its MCP servers carry the mark.
          if (cli) world.set(pid, { ...row(pid, cli.pid, APP, mark), kind: "mcp", owner: [] });
        }
        if (kind === "child") {
          const parent = pick(["mcp", "tool", "work"], from);
          if (!parent) continue;
          const tool = parent.kind !== "work";
          const inherited = tool ? (parent.marks.length ? parent.marks : mark) : parent.owner;
          world.set(pid, {
            ...row(pid, parent.pid, leaves ? pid : parent.pgid, hidden ? [] : [...inherited]),
            kind: tool ? "tool" : "work", owner: parent.owner,
          });
        }
        if (kind === "exit") {
          // A command's shell may exit first. Its child then answers for itself.
          const gone = pick(["work"], from);
          if (!gone || !gone.marks.length) continue;
          const children = [...world.values()].filter((entry) => entry.ppid === gone.pid);
          if (children.some((entry) => !entry.marks.length)) continue;
          for (const entry of children) world.set(entry.pid, { ...entry, ppid: 1 });
          world.delete(gone.pid);
        }
      }
      for (const entry of world.values()) {
        expect({ pid: entry.pid, kind: entry.kind, marks: owningMarks(entry.pid, world, APP) })
          .toEqual({ pid: entry.pid, kind: entry.kind, marks: entry.owner });
      }
    }), { numRuns: Number(process.env.MBT_RUNS ?? 60) });
  });

  it("ends on a parent loop in a torn process table", () => {
    expect(owningMarks(5, table(row(APP, 1, APP), row(5, 6, 5), row(6, 5, 5)), APP)).toEqual([]);
  });
});

function fake(input: { listeners: Listener[]; rows: ProcessRow[]; clock?: { now: number }; blocked?: number[]; onSignal?: (pid: number) => void }) {
  const state = { ...input, clock: input.clock ?? { now: 0 } };
  const probe = {
    listeners: vi.fn(async () => state.listeners),
    processes: vi.fn(async () => table(row(APP, 1, APP), ...state.rows)),
  } satisfies ServerProbe;
  const signal = vi.fn((pid: number) => {
    if (state.onSignal) state.onSignal(pid);
    else state.listeners = state.listeners.filter((entry) => entry.pid !== pid);
  });
  const servers = new ThreadServers({
    probe, self: APP, now: () => state.clock.now, signal, alive: (pid) => state.listeners.some((entry) => entry.pid === pid),
    stopWaitMs: 60, blockedPorts: () => state.blocked ?? [],
  });
  return { state, probe, signal, servers };
}
const running = () => fake({
  listeners: [{ pid: 200, port: 3000, command: "node" }, { pid: 300, port: 4000, command: "ruby" }],
  rows: [row(200, APP, 200, ["codex:thread-a"]), row(300, APP, 300, ["claude:thread-b"])],
});

describe("short-lived servers", () => {
  it("reads each system's start time, and none from text that holds no time", () => {
    const at = new Date(2026, 11, 3, 9, 1, 2).getTime();
    expect(macStartedAt("Thu Dec 3 09:01:02 2026")).toBe(at);
    expect(linuxStartedAt("12345", at)).toBe(at + 123_450);
    expect(windowsStartedAt(String((BigInt(at) + 11_644_473_600_000n) * 10_000n))).toBe(at);
    for (const read of [windowsStartedAt, (text: string) => linuxStartedAt(text, at)]) expect(read("start-1")).toBeUndefined();
    expect(macStartedAt("")).toBeUndefined();
  });

  it("reads the Linux port range, and keeps the usual one when there is none", () => {
    expect(parsePortRange("32768\t60999\n")).toEqual([32_768, 60_999]);
    expect(parsePortRange("")).toEqual([49_152, 65_535]);
  });

  // The rule: marked exactly while the process is under a minute old and the
  // port is one the system hands out. It may not depend on when anyone looked.
  it("marks a server by its age and port alone, whoever looks and whenever", async () => {
    const serverArb = fc.record({
      port: fc.oneof(fc.integer({ min: 1024, max: 65_535 }), fc.constantFrom(49_151, 49_152, 32_767, 32_768, 60_999, 61_000, 65_535)),
      startedAt: fc.integer({ min: 0, max: 300_000 }),
    });
    await fc.assert(fc.asyncProperty(
      fc.uniqueArray(serverArb, { selector: ({ port }) => port, minLength: 1, maxLength: 6 }),
      fc.array(fc.integer({ min: 0, max: 70_000 }), { minLength: 1, maxLength: 12 }),
      fc.constantFrom<readonly [number, number] | undefined>(undefined, [32_768, 60_999]),
      async (machine, waits, range) => {
        const clock = { now: 0 };
        const up = () => machine.map((server, index) => ({ ...server, pid: 200 + index })).filter(({ startedAt }) => startedAt <= clock.now);
        const servers = new ThreadServers({
          self: APP, now: () => clock.now,
          probe: {
            listeners: async () => up().map(({ pid, port }) => ({ pid, port, command: "node" })),
            processes: async () => table(row(APP, 1, APP),
              ...up().map(({ pid, startedAt }) => row(pid, APP, pid, ["codex:thread-a"], String(startedAt)))),
            startedAt: Number,
            ...(range && { dynamicPorts: async () => range }),
          },
        });
        const [first, last] = range ?? [49_152, 65_535];
        const started = new Map(machine.map(({ port, startedAt }) => [port, startedAt]));
        for (const wait of waits) {
          clock.now += wait;
          for (const { port, shortLived } of await servers.list(thread)) {
            expect(shortLived ?? false).toBe(port >= first && port <= last && clock.now - started.get(port)! < SHORT_LIVED_MS);
          }
        }
      },
    ), { numRuns: 60 });
  });

  it("lists a server plainly where its age is unknown", async () => {
    const { servers, state } = running();
    state.listeners = [{ pid: 200, port: 50_000, command: "node" }];
    await expect(servers.list(thread)).resolves.toEqual([{ serverId: "200:start-200", port: 50_000, command: "node" }]);
  });
});

describe("ThreadServers", () => {
  it("shows a thread its own servers only, without PwrAgent's ports or system ports", async () => {
    const { servers, state } = running();
    state.listeners.push({ pid: 200, port: 80, command: "node" }, { pid: 200, port: 47830, command: "node" });
    state.blocked = [47830];
    await expect(servers.list(thread)).resolves.toEqual([{ serverId: "200:start-200", port: 3000, command: "node" }]);
    await expect(servers.list(other)).resolves.toEqual([{ serverId: "300:start-300", port: 4000, command: "ruby" }]);
    await expect(servers.listens(thread, 4000)).resolves.toBe(false);
    await expect(servers.listens(thread, 47830)).resolves.toBe(false);
  });

  it("lists a server and the workers that share its socket once, as the process that started them", async () => {
    await fc.assert(fc.asyncProperty(
      // Each process has a parent before it, or a shell of its own, and may take the socket it was given.
      fc.array(fc.record({ parent: fc.nat(), root: fc.boolean(), listens: fc.boolean(), port: fc.constantFrom(3000, 3001) }),
        { minLength: 1, maxLength: 8 }),
      fc.nat(),
      async (shape, late) => {
        const rows = shape.map(({ parent, root }, index) =>
          row(200 + index, index === 0 || root ? APP : 200 + parent % index, 200 + index, ["codex:thread-a"]));
        const listening = shape.flatMap(({ listens, port }, index) => listens ? [{ pid: 200 + index, port, command: "python3" }] : []);
        const { servers, state } = running();
        // Workers often start after the scan that first saw their server.
        for (const count of [late % (listening.length + 1), listening.length]) {
          state.rows = rows;
          state.listeners = listening.slice(0, count);
          state.clock.now += 10_000;
          const listed = (await servers.list(thread)).map(({ serverId, port }) => `${serverId.split(":")[0]}:${port}`).sort();
          const above = (pid: number): number[] => pid === APP ? [] : [pid, ...above(rows[pid - 200]!.ppid)];
          const tops = state.listeners.filter(({ pid, port }) =>
            !above(rows[pid - 200]!.ppid).some((parent) => state.listeners.some((entry) => entry.pid === parent && entry.port === port)));
          expect(listed).toEqual(tops.map(({ pid, port }) => `${pid}:${port}`).sort());
        }
      },
    ), { numRuns: dstRunCount(40) });
  });

  it("lists a worker once the server above it has exited", async () => {
    const { servers, state } = running();
    state.rows = [row(200, APP, 200, ["codex:thread-a"]), row(201, 200, 200, ["codex:thread-a"])];
    state.listeners = [{ pid: 200, port: 3000, command: "node" }, { pid: 201, port: 3000, command: "node" }];
    await expect(servers.list(thread)).resolves.toMatchObject([{ serverId: "200:start-200" }]);
    state.listeners = state.listeners.slice(1);
    state.clock.now += 10_000;
    await expect(servers.list(thread)).resolves.toMatchObject([{ serverId: "201:start-201" }]);
  });

  // The rule: Stop succeeds exactly when nothing of the server holds its port, and signals nothing else.
  it("says a server stopped only once its workers have let go of the port too", async () => {
    await fc.assert(fc.asyncProperty(
      fc.array(fc.record({
        parent: fc.nat(), root: fc.boolean(), listens: fc.boolean(), port: fc.constantFrom(3000, 3001),
        // What the process does when asked to end: exit alone, end its children too, or nothing.
        onSignal: fc.constantFrom("exits" as const, "ends-children" as const, "ignores" as const),
      }), { minLength: 1, maxLength: 7 }),
      fc.nat(),
      async (shape, pick) => {
        const up = new Set(shape.map((_entry, index) => 200 + index));
        const parentOf = new Map(shape.map(({ parent, root }, index) => [200 + index, index === 0 || root ? APP : 200 + parent % index]));
        const under = (pid: number, top: number): boolean => pid === top || (parentOf.has(pid) && under(parentOf.get(pid)!, top));
        const signalled: number[] = [];
        const end = (pid: number): void => {
          const { onSignal } = shape[pid - 200]!;
          if (onSignal === "ignores") return;
          up.delete(pid);
          if (onSignal === "ends-children") for (const [child, parent] of parentOf) if (parent === pid && up.has(child)) end(child);
        };
        const listening = () => shape.flatMap(({ listens, port }, index) => listens && up.has(200 + index) ? [{ pid: 200 + index, port, command: "python3" }] : []);
        const servers = new ThreadServers({
          self: APP, now: () => 0, stopWaitMs: 0, alive: (pid) => up.has(pid), signal: (pid) => { signalled.push(pid); end(pid); },
          probe: {
            listeners: async () => listening(),
            // The system gives a process whose parent exited to another one.
            processes: async () => table(row(APP, 1, APP), ...[...up].map((pid) =>
              row(pid, up.has(parentOf.get(pid)!) || parentOf.get(pid) === APP ? parentOf.get(pid)! : 1, pid, ["codex:thread-a"]))),
          },
        });
        const listed = await servers.list(thread);
        if (!listed.length) return;
        const { serverId, port } = listed[pick % listed.length]!;
        const top = Number(serverId.split(":")[0]);
        const ofServer = new Set(listening().filter((entry) => entry.port === port && under(entry.pid, top)).map(({ pid }) => pid));
        const stopped = await servers.stop(thread, serverId, port).then(() => true, () => false);
        const holding = listening().filter((entry) => entry.port === port && ofServer.has(entry.pid));
        expect({ stopped, strangers: signalled.filter((pid) => !ofServer.has(pid)) }).toEqual({ stopped: holding.length === 0, strangers: [] });
      },
    ), { numRuns: dstRunCount(40) });
  });

  it("starts at most six lsof and one ps in a minute, however many windows poll", async () => {
    const { servers, probe, state } = running();
    for (state.clock.now = 0; state.clock.now < 60_000; state.clock.now += 3000) {
      await Promise.all([servers.list(thread), servers.list(other), servers.list(thread)]);
    }
    expect(probe.listeners.mock.calls.length).toBeLessThanOrEqual(6);
    expect(probe.processes).toHaveBeenCalledTimes(1);
  });

  it("keeps a server's owner after its shell exits, and drops a reused pid when asked to forward it", async () => {
    const { servers, state } = running();
    // An environment macOS hides: the owner came from the shell above it.
    state.rows = [row(199, APP, 199, ["codex:thread-a"]), row(200, 199, 199)];
    await expect(servers.listens(thread, 3000)).resolves.toBe(true);
    state.rows = [row(200, 1, 199)];
    await expect(servers.listens(thread, 3000)).resolves.toBe(true);
    state.rows = [row(200, 1, 200, [], "later")];
    await expect(servers.listens(thread, 3000)).resolves.toBe(false);
  });

  it("does not let a scan already under way vouch for a port", async () => {
    const { servers, probe, state } = running();
    const gate = Promise.withResolvers<Listener[]>();
    probe.listeners.mockImplementationOnce(() => gate.promise);
    const listing = servers.list(thread);
    const asked = servers.listens(thread, 3000);
    const before = state.listeners;
    state.listeners = [];
    gate.resolve(before);
    await expect(listing).resolves.toHaveLength(1);
    await expect(asked).resolves.toBe(false);
  });

  it("stops the one process it listed, and nothing for another thread, port or a reused pid", async () => {
    const { servers, signal, state } = running();
    const [server] = await servers.list(thread);
    await expect(servers.stop(other, server!.serverId, 3000)).rejects.toThrow("no longer runs a server on port 3000");
    await expect(servers.stop(thread, server!.serverId, 4000)).rejects.toThrow("no longer runs");
    const rows = state.rows;
    state.rows = [row(200, APP, 200, ["codex:thread-a"], "later")];
    await expect(servers.stop(thread, server!.serverId, 3000)).rejects.toThrow("no longer runs");
    expect(signal).not.toHaveBeenCalled();
    state.rows = rows;
    const [again] = await fakeRefresh(servers, state);
    await servers.stop(thread, again!.serverId, 3000);
    expect(signal.mock.calls).toEqual([[200]]);
    await expect(servers.list(thread)).resolves.toEqual([]);
  });

  it("refreshes owner discovery after a backward clock jump", async () => {
    const { servers, state } = running();
    expect(await servers.list(thread)).toHaveLength(1);
    state.listeners = [];
    state.clock.now -= 60_000;
    expect(await servers.list(thread)).toEqual([]);
  });

  it("bounds the wait for a stubborn process even when wall time rolls back", async () => {
    const { servers, state, signal } = running();
    vi.useFakeTimers();
    try {
      state.onSignal = () => undefined;
      let result = "pending";
      const stop = servers.stop(thread, "200:start-200", 3000).catch((error: Error) => { result = error.message; });
      await vi.advanceTimersByTimeAsync(1);
      expect(signal).toHaveBeenCalledOnce();
      vi.setSystemTime(Date.now() - 60_000);
      await vi.advanceTimersByTimeAsync(100);
      expect(result).toContain("did not stop");
      await stop;
    } finally {
      vi.useRealTimers();
    }
  });

  it("says so when a server ignores the signal", async () => {
    const { servers, state } = running();
    state.onSignal = () => undefined;
    await expect(servers.stop(thread, "200:start-200", 3000)).rejects.toThrow("did not stop");
  });

  it("does not report a stop it could not check", async () => {
    const { servers, probe, state } = running();
    state.onSignal = () => { probe.listeners.mockRejectedValueOnce(new Error("lsof timed out")); };
    await expect(servers.stop(thread, "200:start-200", 3000)).rejects.toThrow("could not check");
    // An exited process needs no scan to prove it stopped, and its row goes too.
    state.onSignal = () => { state.listeners = []; probe.listeners.mockRejectedValueOnce(new Error("lsof timed out")); };
    await servers.stop(thread, "200:start-200", 3000);
    await expect(servers.list(thread)).resolves.toEqual([]);
  });

  it("keeps showing the servers it knew when a later scan fails", async () => {
    const { servers, probe, state } = running();
    const before = await servers.list(thread);
    probe.listeners.mockRejectedValueOnce(new Error("lsof timed out"));
    state.clock.now += 10_000;
    await expect(servers.list(thread)).resolves.toEqual(before);
  });

  it.each([4, 8, 16])("checks %i links tapped together with two scans, not one each", async (count) => {
    const { servers, probe } = running();
    const listing = servers.list(thread);
    const answers = await Promise.all(Array.from({ length: count }, () => servers.listens(thread, 3000)));
    expect(answers).toEqual(answers.map(() => true));
    await listing;
    expect([probe.listeners.mock.calls.length, probe.processes.mock.calls.length]).toEqual([2, 2]);
  });

  it("scans again for links tapped together after an earlier pair", async () => {
    const { servers, state } = running();
    const pair = () => Promise.all([servers.listens(thread, 3000), servers.listens(thread, 3000)]);
    await expect(pair()).resolves.toEqual([true, true]);
    state.listeners = [];
    await expect(pair()).resolves.toEqual([false, false]);
  });

  it("vouches only for a port that was up at some moment after it was asked", async () => {
    await fc.assert(fc.asyncProperty(fc.scheduler(), fc.array(fc.constantFrom("listens" as const, "list" as const, "toggle" as const),
      { minLength: 2, maxLength: 16, size: "max" }), async (scheduler, steps) => {
      const { servers, probe, state } = running();
      const all = state.listeners;
      // Each value the port had, with the first moment it had it.
      const history: { at: number; up: boolean }[] = [{ at: 0, up: true }];
      let tick = 0, waiting = 0;
      probe.listeners.mockImplementation(async () => {
        const seen = await scheduler.schedule(Promise.resolve().then(() => state.listeners), "lsof");
        return seen;
      });
      probe.processes.mockImplementation(async () => {
        await scheduler.schedule(Promise.resolve(), "ps");
        return table(row(APP, 1, APP), ...state.rows);
      });
      for (const step of steps) {
        tick += 1;
        if (step === "toggle") {
          const up = !history.at(-1)!.up;
          history.push({ at: tick, up });
          state.listeners = up ? all : [];
        } else if (step === "list") void servers.list(thread);
        else {
          const asked = tick;
          waiting += 1;
          void servers.listens(thread, 3000).then((answer) => {
            waiting -= 1;
            const during = history.filter(({ at }, index) => at <= tick && (history[index + 1]?.at ?? Infinity) > asked);
            expect(during.map(({ up }) => up)).toContain(answer);
          });
        }
        if (scheduler.count()) await scheduler.waitOne();
      }
      await drainSchedulerUntil(scheduler, () => waiting === 0);
    }), { numRuns: dstRunCount(5) });
  });

  it("lists nothing when a scan fails, and recovers on the next", async () => {
    const { servers, probe, state } = running();
    probe.listeners.mockRejectedValueOnce(new Error("lsof is missing"));
    await expect(servers.list(thread)).resolves.toEqual([]);
    state.clock.now += 10_000;
    await expect(servers.list(thread)).resolves.toHaveLength(1);
  });
});
async function fakeRefresh(servers: ThreadServers, state: { clock: { now: number } }) {
  await servers.listens(thread, 3000);
  state.clock.now += 1;
  return await servers.list(thread);
}

describe("ThreadServers on Windows", () => {
  const owners = [thread, other];
  // No machine gives these out, so a mistake here cannot signal a real process.
  const FIRST_PID = 2_000_000_000;
  type Change = { pid: number; owner: number };
  type Step = { kind: "change" | "list" | "stop"; change: Change; during: boolean; who: number };
  const step: fc.Arbitrary<Step> = fc.record({
    kind: fc.constantFrom("change" as const, "list" as const, "list" as const, "stop" as const),
    // A few process IDs, because Windows gives a free one out again at once.
    change: fc.record({ pid: fc.integer({ min: FIRST_PID, max: FIRST_PID + 2 }), owner: fc.nat(2) }),
    during: fc.boolean(), who: fc.nat(1),
  });

  /** Processes start and exit between helper runs, and also while one is under way. */
  async function replay(steps: Step[]): Promise<void> {
    type Running = { pid: number; started: string; owner: number };
    let machine: Running[] = [];
    const moments = [machine];
    let born = 0, helpers = 0;
    let during: Change | undefined;
    // Ends the process with this ID, or gives the ID to a new one on the same port.
    const apply = ({ pid, owner }: Change) => {
      const rest = machine.filter((entry) => entry.pid !== pid);
      machine = owner === 2 && rest.length < machine.length ? rest : [...rest, { pid, started: String(++born), owner }];
      moments.push(machine);
    };
    const output = () => machine.map(({ pid, started, owner }) => `L\t${pid}\t${3000 + pid - FIRST_PID}\nP\t${pid}\t${started}\tnode${
      owners[owner] ? `\tPWRAGENT_BACKEND=${owners[owner].backend}\tPWRAGENT_THREAD_ID=${owners[owner].threadId}` : ""}\n`).join("");
    const clock = { now: 0 };
    const signalled: Running[] = [];
    const servers = new ThreadServers({
      probe: windowsProbe(async (mode, pid, started) => {
        if (mode === "--end-process") {
          const target = machine.find((entry) => entry.pid === Number(pid) && entry.started === started);
          if (target) {
            signalled.push(target);
            machine = machine.filter((entry) => entry !== target);
            moments.push(machine);
          }
          return "";
        }
        helpers += 1;
        const seen = output();
        if (during) apply(during);
        during = undefined;
        return seen;
      }),
      now: () => clock.now, self: APP, stopWaitMs: 0, alive: (pid) => machine.some((entry) => entry.pid === pid),
    });
    const rowsOf = (moment: Running[], owner: number) => moment.filter((entry) => entry.owner === owner)
      .map(({ pid, started }) => ({ serverId: `${pid}:${started}`, port: 3000 + pid - FIRST_PID, command: "node" })).sort((a, b) => a.port - b.port);
    const listed = new Map<number, { serverId: string; port: number }>();

    for (const { kind, change, during: races, who } of steps) {
      if (kind === "change") { apply(change); continue; }
      if (races) during = change;
      const from = moments.length - 1;
      if (kind === "list") {
        clock.now += 10_000;
        helpers = 0;
        const rows = await servers.list(owners[who]!);
        expect(moments.slice(from).map((moment) => rowsOf(moment, who))).toContainEqual(rows);
        expect(helpers).toBe(1);
        if (rows[0]) listed.set(who, rows[0]);
        else listed.delete(who);
      } else {
        const target = listed.get(who);
        if (!target) continue;
        signalled.length = 0;
        // A race can end the server first, or give its port to a new one.
        await servers.stop(owners[who]!, target.serverId, target.port).catch(() => undefined);
        expect(signalled.every((entry) => `${entry.pid}:${entry.started}` === target.serverId && entry.owner === who)).toBe(true);
      }
      during = undefined;
    }
  }

  const at = (kind: Step["kind"], owner = 0, who = 0, during = false): Step => ({ kind, change: { pid: FIRST_PID, owner }, during, who });

  // Both listed the first process, whose Stop Server was then refused, until another process listened.
  it("lists a restarted server that got the same process ID", () => replay([at("change"), at("list"), at("change"), at("list")]));
  it("moves a reused process ID to its new thread", () =>
    replay([at("change"), at("list"), at("change", 1), at("list"), at("list", 0, 1)]));

  // A signal would have gone to the process that got the ID after the scan.
  it("ends no process that got the ID after the scan", () => replay([at("change"), at("list"), at("stop", 1, 0, true)]));

  it("lists what one moment of the machine really had, with one helper start", async () => {
    await fc.assert(fc.asyncProperty(fc.array(step, { minLength: 2, maxLength: 16, size: "max" }), replay), { numRuns: dstRunCount(5) });
  });
});
