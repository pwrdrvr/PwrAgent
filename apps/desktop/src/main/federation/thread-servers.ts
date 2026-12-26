import { execFile } from "node:child_process";
import { readdir, readFile, readlink } from "node:fs/promises";
import { uptime } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { ServiceThread, ThreadServer } from "@pwragent/shared/contracts/federation-services";
import { AGENT_CLI_ENV, buildPwrAgentChildProcessEnv } from "../child-process-env";
import { getMainLogger } from "../log";
import { isProcessIdAlive } from "../process-tree";
import { windowsJobLauncherPath } from "../windows-job-launcher-path";
import { SERVICE_MIN_PORT } from "./federation-service-links";

const log = getMainLogger("pwragent:thread-servers");
const run = promisify(execFile);

/** Every viewer shares one scan for this long, however many threads they show. */
export const THREAD_SERVER_SCAN_MS = 10_000;
const PROBE_TIMEOUT_MS = 5000;
const PROBE_MAX_BYTES = 32 * 1024 * 1024;
const STOP_WAIT_MS = 5000;
const MAX_ANCESTORS = 32;
/** A test or a helper is gone by now. What still runs is worth listing. */
export const SHORT_LIVED_MS = 60_000;
/** The ports macOS and Windows pick from when a process asks for any free one. */
const DYNAMIC_PORTS: PortRange = [49_152, 65_535];
/** Linux counts a process's start in ticks of this rate, on every architecture we ship. */
const LINUX_TICKS_PER_SECOND = 100;
/** Windows counts 100 ns steps from 1601. */
const WINDOWS_EPOCH_MS = 11_644_473_600_000;

/** First and last port, both included. */
export type PortRange = readonly [first: number, last: number];

/** `started` is set where the list of listeners already tells it: Windows. */
export type Listener = { pid: number; port: number; command: string; started?: string };
/** `marks` holds the threads a process's environment names, as `backend:threadId`. */
export type ProcessRow = { pid: number; ppid: number; pgid: number; started: string; marks: readonly string[] };
export type ServerProbe = {
  /** TCP listeners that loopback reaches. A scan asks for these first. */
  listeners(): Promise<Listener[]>;
  processes(): Promise<Map<number, ProcessRow>>;
  /**
   * Ends the process with this ID only if it began at `started`. Without it, a
   * signal goes to whatever holds the ID just after the scan that proved it.
   */
  end?(pid: number, started: string): Promise<void>;
  /** When `started` was, on this machine's clock. */
  startedAt?(started: string): number | undefined;
  /** The ports this machine hands out, where they differ from `DYNAMIC_PORTS`. */
  dynamicPorts?(): Promise<PortRange>;
};
type KnownProcess = { started: string; marks: readonly string[]; ancestors: readonly number[] };
type ServerProcess = { pid: number; started: string };
/** `workers` hold the same socket, and are listed as this one server. */
type FoundServer = ThreadServer & ServerProcess & { marks: readonly string[]; ancestors: readonly number[]; workers: ServerProcess[] };

const threadMark = ({ backend, threadId }: ServiceThread): string => `${backend}:${threadId}`;

/** Codex sets its own variable on each command, so a command can name two threads when one runs inside the other. */
export function marksIn(environment: string): string[] {
  // `ps` prints arguments before the environment, so the last match is the real one.
  const last = (name: string) => [...environment.matchAll(new RegExp(`(?:^|[\\s\\0])${name}=([^\\s\\0]+)`, "gu"))].at(-1)?.[1];
  const [backend, threadId, codex] = [last("PWRAGENT_BACKEND"), last("PWRAGENT_THREAD_ID"), last("CODEX_THREAD_ID")];
  return [...(backend && threadId ? [`${backend}:${threadId}`] : []), ...(codex ? [`codex:${codex}`] : [])];
}

/**
 * The threads whose command started process `pid`, or none.
 *
 * Agent CLIs and their stdio MCP servers stay in this app's process group,
 * while every command and terminal gets its own. What an MCP server starts may
 * leave the group too, so its nearest ancestor in the group tells them apart:
 * a CLI is this app's child, an MCP server is a CLI's.
 */
export function owningMarks(pid: number, processes: ReadonlyMap<number, ProcessRow>, self: number): readonly string[] {
  const appGroup = processes.get(self)?.pgid;
  const start = processes.get(pid);
  if (!start || pid === self || start.pgid === appGroup) return [];
  let marks = start.marks;
  let row = start;
  for (let hop = 0; hop < MAX_ANCESTORS; hop += 1) {
    const parent = processes.get(row.ppid);
    if (!parent || parent.pid === self) break;
    if (parent.pgid === appGroup) return parent.ppid === self ? marks : [];
    // macOS hides the environment of its own binaries, such as /usr/bin/ruby.
    if (!marks.length) marks = parent.marks;
    row = parent;
  }
  return marks;
}

/** The processes above `pid`, nearest first. Windows tells none. */
function ancestorsOf(pid: number, processes: ReadonlyMap<number, ProcessRow>): number[] {
  const above: number[] = [];
  let row = processes.get(pid);
  while (row && above.length < MAX_ANCESTORS && (row = processes.get(row.ppid))) above.push(row.pid);
  return above;
}

/** `lsof -F pcn`: a process's `p` and `c` lines come before the `n` line of each of its sockets. */
export function parseLsof(output: string): Listener[] {
  const found = new Map<string, Listener>();
  let pid = 0;
  let command = "";
  for (const line of output.split("\n")) {
    const value = line.slice(1);
    if (line.startsWith("p")) pid = Number(value);
    else if (line.startsWith("c")) command = value;
    else if (line.startsWith("n")) {
      const port = Number(/^(?:\*|127\.0\.0\.1|\[::1?\]|0\.0\.0\.0):(\d+)$/u.exec(value)?.[1]);
      if (pid > 0 && port) found.set(`${pid}:${port}`, { pid, port, command });
    }
  }
  return [...found.values()];
}

/** `ps -E -o pid=,ppid=,pgid=,lstart=,command=` with the C locale. */
export function parsePs(output: string): Map<number, ProcessRow> {
  const rows = new Map<number, ProcessRow>();
  for (const line of output.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+\s+\S+\s+\d+\s+[\d:]+\s+\d+)\s?(.*)$/u.exec(line);
    if (!match) continue;
    const [, pid, ppid, pgid, started, command] = match;
    rows.set(Number(pid), {
      pid: Number(pid), ppid: Number(ppid), pgid: Number(pgid), started: started!.replace(/\s+/gu, " "), marks: marksIn(command!),
    });
  }
  return rows;
}

const time = (value: number): number | undefined => Number.isFinite(value) ? value : undefined;
/** `lstart` in the C locale, such as `Wed Dec 23 09:01:02 2026`, in local time. */
export const macStartedAt = (started: string): number | undefined => time(Date.parse(started));
export const linuxStartedAt = (started: string, bootedAt: number): number | undefined =>
  time(bootedAt + Number(started) / LINUX_TICKS_PER_SECOND * 1000);
export const windowsStartedAt = (started: string): number | undefined => time(Number(started) / 10_000 - WINDOWS_EPOCH_MS);

/** `/proc/sys/net/ipv4/ip_local_port_range`, which an administrator may change. */
export function parsePortRange(output: string): PortRange {
  const [first, last] = output.trim().split(/\s+/u).map(Number);
  return first && last && first <= last ? [first, last] : DYNAMIC_PORTS;
}

const macProbe: ServerProbe = {
  startedAt: macStartedAt,
  async listeners() {
    // Node raises the descriptor limit, and lsof closes each possible one first.
    const { stdout } = await run("/bin/sh", ["-c", "ulimit -n 256; exec /usr/sbin/lsof -nP -iTCP -sTCP:LISTEN -Fpcn"],
      { timeout: PROBE_TIMEOUT_MS, maxBuffer: PROBE_MAX_BYTES }).catch((error: { code?: unknown; stdout?: string }) => {
      // lsof exits 1 when it finds nothing, or could not read some process.
      if (error.code === 1) return { stdout: error.stdout ?? "" };
      throw error;
    });
    return parseLsof(stdout);
  },
  async processes() {
    const { stdout } = await run("/bin/ps", ["-Eww", "-x", "-o", "pid=,ppid=,pgid=,lstart=,command="],
      { timeout: PROBE_TIMEOUT_MS, maxBuffer: PROBE_MAX_BYTES, env: { ...process.env, LC_ALL: "C" } });
    return parsePs(stdout);
  },
};

/** Sockets in state LISTEN (0A) on a loopback or wildcard address, by inode. */
export function parseProcNetTcp(output: string): Map<string, number> {
  const ports = new Map<string, number>();
  for (const line of output.split("\n").slice(1)) {
    const [, local, , state, , , , , , inode] = line.trim().split(/\s+/u);
    const [address, port] = local?.split(":") ?? [];
    if (state !== "0A" || !address || !port || !inode) continue;
    if (/^0+$/u.test(address) || address === "0100007F" || address === "00000000000000000000000001000000") {
      ports.set(inode, parseInt(port, 16));
    }
  }
  return ports;
}

/** Linux starts no process: /proc has it all. Only marked processes have their sockets read. */
function linuxProbe(): ServerProbe {
  const text = (file: string) => readFile(file, "utf8").catch(() => "");
  // Node calls its main thread "MainThread", and `comm` holds that name.
  const commandName = async (pid: number) => path.basename(
    (await readlink(`/proc/${pid}/exe`).catch(() => "")).replace(/ \(deleted\)$/u, "")) || (await text(`/proc/${pid}/comm`)).trim();
  async function processes(): Promise<Map<number, ProcessRow>> {
    const pids = (await readdir("/proc")).filter((name) => /^\d+$/u.test(name)).map(Number);
    const rows = await Promise.all(pids.map(async (pid): Promise<ProcessRow | undefined> => {
      const [stat, environ] = await Promise.all([text(`/proc/${pid}/stat`), text(`/proc/${pid}/environ`)]);
      // The name field may hold spaces and parentheses, so read after the last one.
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      if (fields.length < 20) return undefined;
      return { pid, ppid: Number(fields[1]), pgid: Number(fields[2]), started: fields[19]!, marks: marksIn(environ) };
    }));
    return new Map(rows.flatMap((row) => row ? [[row.pid, row] as const] : []));
  }
  return {
    processes,
    startedAt: (started) => linuxStartedAt(started, Date.now() - uptime() * 1000),
    dynamicPorts: async () => parsePortRange(await text("/proc/sys/net/ipv4/ip_local_port_range")),
    async listeners() {
      const [v4, v6, rows] = await Promise.all([text("/proc/net/tcp"), text("/proc/net/tcp6"), processes()]);
      const ports = new Map([...parseProcNetTcp(v4), ...parseProcNetTcp(v6)]);
      const found = await Promise.all([...rows.values()].filter((row) => row.marks.length).map(async ({ pid }) => {
        const descriptors = await readdir(`/proc/${pid}/fd`).catch(() => []);
        const targets = await Promise.all(descriptors.map((fd) => readlink(`/proc/${pid}/fd/${fd}`).catch(() => "")));
        const open = new Set(targets.flatMap((target) => ports.get(/^socket:\[(\d+)\]$/u.exec(target)?.[1] ?? "") ?? []));
        const command = open.size ? await commandName(pid) : "";
        return [...open].map((port) => ({ pid, port, command }));
      }));
      return found.flat();
    },
  };
}

const WINDOWS_VARIABLES = ["PWRAGENT_BACKEND", "PWRAGENT_THREAD_ID", "CODEX_THREAD_ID", AGENT_CLI_ENV, "CLAUDE_CODE_CHILD_SESSION"];

/**
 * The helper's `L` lines (listener: pid, port) and `P` lines (process: pid,
 * start time, command, then the variables above that it has).
 */
export function parseWindowsServers(output: string): { listeners: Listener[]; processes: Map<number, ProcessRow> } {
  const ports: { pid: number; port: number }[] = [];
  const known = new Map<number, { command: string; started: string }>();
  const processes = new Map<number, ProcessRow>();
  for (const line of output.split("\n")) {
    const [kind, id, value, command = "", ...variables] = line.split("\t");
    const pid = Number(id);
    if (kind === "L") ports.push({ pid, port: Number(value) });
    if (kind !== "P" || !value) continue;
    known.set(pid, { command, started: value });
    // Claude Code sets this on its commands, and never on its MCP servers.
    const agents = variables.some((entry) => entry.startsWith(`${AGENT_CLI_ENV}=`))
      && !variables.includes("CLAUDE_CODE_CHILD_SESSION=1");
    // Windows has no process groups. The environment alone names the owner.
    processes.set(pid, { pid, ppid: 0, pgid: pid, started: value, marks: agents ? [] : marksIn(variables.join("\0")) });
  }
  const listeners = new Map(ports.map(({ pid, port }) => [`${pid}:${port}`, { pid, port, command: "", ...known.get(pid) }]));
  return { listeners: [...listeners.values()], processes };
}

/**
 * PwrAgent's own helper, because no Windows command shows another process's
 * environment. Parent processes prove nothing here: Git Bash replaces itself
 * on the way to `npm run dev`, and the chain to its shell is lost.
 *
 * One run answers both questions, so a process that exits between two runs
 * cannot give its ID, and its port, to another thread's process.
 */
export function windowsProbe(helper: (...args: string[]) => Promise<string>): ServerProbe {
  let latest: ReturnType<typeof parseWindowsServers> | undefined;
  return {
    listeners: async () => (latest = parseWindowsServers(await helper("--thread-servers", ...WINDOWS_VARIABLES))).listeners,
    processes: async () => latest?.processes ?? new Map<number, ProcessRow>(),
    startedAt: windowsStartedAt,
    end: async (pid, started) => {
      await helper("--end-process", String(pid), started).catch((cause: unknown) => {
        throw new Error("Windows did not let PwrAgent stop this server. Stop it in its terminal, or ask the agent.", { cause });
      });
    },
  };
}

function helperProbe(): ServerProbe | undefined {
  const helper = windowsJobLauncherPath();
  if (!helper) return undefined;
  return windowsProbe(async (...args) => (await run(helper, args, {
    timeout: PROBE_TIMEOUT_MS, maxBuffer: PROBE_MAX_BYTES, windowsHide: true, env: buildPwrAgentChildProcessEnv(process.env),
  })).stdout);
}

/** Undefined where a process's environment cannot be read. */
function platformProbe(): ServerProbe | undefined {
  if (process.platform === "darwin") return macProbe;
  if (process.platform === "linux") return linuxProbe();
  if (process.platform === "win32") return helperProbe();
  return undefined;
}

/**
 * Servers that a thread's commands and terminals run, without the agent
 * declaring them. Nothing is scanned until a viewer asks.
 */
export class ThreadServers {
  private readonly probe: ServerProbe | undefined;
  private scanned?: { at: number; servers: FoundServer[] };
  /** The scan under way. It gives undefined when it fails. */
  private pending?: Promise<FoundServer[] | undefined>;
  /** The scan that everyone who asks for proof during this one will share. */
  private proof?: Promise<FoundServer[]>;
  /** Owners of the processes listening now, so a repeated scan needs no process table. */
  private known = new Map<number, KnownProcess>();
  private dynamicPorts?: PortRange;

  constructor(private readonly options: {
    probe?: ServerProbe;
    blockedPorts?: () => readonly number[];
    now?: () => number;
    self?: number;
    signal?: (pid: number) => void;
    alive?: (pid: number) => boolean;
    stopWaitMs?: number;
  } = {}) {
    this.probe = options.probe ?? platformProbe();
  }

  async list(thread: ServiceThread): Promise<ThreadServer[]> {
    const { scanned } = this;
    const now = this.now();
    const servers = scanned && scanned.at <= now && now - scanned.at < THREAD_SERVER_SCAN_MS ? scanned.servers
      : await this.scan() ?? this.scanned?.servers ?? [];
    // Judged per answer, not per scan, so a server that stays up loses the mark on time.
    return this.owned(servers, thread).map((server) => ({
      serverId: server.serverId, port: server.port, command: server.command, ...(this.shortLived(server) && { shortLived: true as const }),
    }));
  }

  /** Whether the thread runs a server on `port` now. */
  async listens(thread: ServiceThread, port: number): Promise<boolean> {
    // Links and declarations have other proof, so a failed scan only adds none.
    return this.owned(await this.verify().catch(() => []), thread).some((server) => server.port === port);
  }

  /**
   * Ends one server, and is done only when nothing of it holds the port. A
   * fresh scan proves each process is still the one that was listed.
   */
  async stop(thread: ServiceThread, serverId: string, port: number, recheck?: () => void): Promise<void> {
    const server = this.owned(await this.verify(), thread).find((entry) => entry.serverId === serverId && entry.port === port);
    if (!server) throw new Error(`This thread no longer runs a server on port ${port}.`);
    const alive = this.options.alive ?? isProcessIdAlive;
    const end = async (processes: readonly ServerProcess[]) => {
      recheck?.();
      for (const process of processes) await this.end(process);
      const deadline = performance.now() + (this.options.stopWaitMs ?? STOP_WAIT_MS);
      while (processes.some(({ pid }) => alive(pid)) && performance.now() < deadline) {
        await new Promise<void>((resolve) => { setTimeout(resolve, 50); });
      }
    };
    const known = [server, ...server.workers];
    // A server may stop listening and take longer to exit.
    const listening = async (): Promise<ServerProcess[]> => {
      try {
        return (await this.verify())
          .filter((entry) => entry.port === port && (entry.serverId === serverId || entry.ancestors.includes(server.pid)))
          .flatMap((entry) => [entry, ...entry.workers]);
      } catch (error) {
        if (known.some(({ pid }) => alive(pid))) throw error;
        // They exited, which needs no scan to prove. The row goes with them.
        if (this.scanned) this.scanned.servers = this.scanned.servers.filter(({ pid }) => !known.some((entry) => entry.pid === pid));
        return [];
      }
    };
    await end([server]);
    let left = await listening();
    // Most servers end their workers. One that only exits leaves them holding its port.
    if (left.length && !left.some(({ pid }) => pid === server.pid)) {
      await end(left);
      left = await listening();
    }
    if (left.length) throw new Error(`The server on port ${port} did not stop. Stop it in its terminal, or ask the agent.`);
  }

  private async end({ pid, started }: ServerProcess): Promise<void> {
    try {
      if (this.options.signal) this.options.signal(pid);
      else if (this.probe?.end) await this.probe.end(pid, started);
      else process.kill(pid, "SIGTERM");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
  }

  private owned(servers: readonly FoundServer[], thread: ServiceThread): FoundServer[] {
    const mark = threadMark(thread);
    const blocked = this.options.blockedPorts?.() ?? [];
    return servers.filter((server) => server.marks.includes(mark) && !blocked.includes(server.port));
  }

  /** Tests and helpers take whatever port is free. A server someone will open names its own, or stays up. */
  private shortLived({ port, started }: FoundServer): boolean {
    const [first, last] = this.dynamicPorts ?? DYNAMIC_PORTS;
    const startedAt = this.probe?.startedAt?.(started);
    // A start in the future is a clock that moved, which says nothing about age.
    return port >= first && port <= last && startedAt !== undefined && Math.abs(this.now() - startedAt) < SHORT_LIVED_MS;
  }

  private scan(verify = false): Promise<FoundServer[] | undefined> {
    return this.pending ??= this.read(verify).finally(() => { this.pending = undefined; });
  }

  /** A scan that begins now and proves each process is still the one it knew. */
  private async verify(): Promise<FoundServer[]> {
    const prove = async () => {
      const servers = await this.scan(true);
      if (!servers) throw new Error("This machine could not check its running servers. Try again.");
      return servers;
    };
    if (!this.pending) return await prove();
    return await (this.proof ??= (async () => {
      while (this.pending) await this.pending;
      // Whoever asks from here on needs a scan that begins later.
      this.proof = undefined;
      return await prove();
    })());
  }

  private async read(verify: boolean): Promise<FoundServer[] | undefined> {
    const { probe } = this;
    if (!probe) return [];
    try {
      const listeners = (await probe.listeners()).filter(({ port }) => port >= SERVICE_MIN_PORT);
      this.dynamicPorts ??= await probe.dynamicPorts?.();
      const known = new Map<number, KnownProcess>();
      // Windows soon gives a free process ID to another process.
      const unfamiliar = ({ pid, started }: Listener) =>
        !this.known.has(pid) || (started !== undefined && started !== this.known.get(pid)!.started);
      const processes = verify || listeners.some(unfamiliar) ? await probe.processes() : undefined;
      for (const { pid } of listeners) {
        const before = this.known.get(pid);
        const started = processes ? processes.get(pid)?.started : before?.started;
        // An owner found once stays: its shell may have exited since.
        if (before && before.started === started) known.set(pid, before);
        else if (processes && started !== undefined) {
          known.set(pid, {
            started, marks: owningMarks(pid, processes, this.options.self ?? process.pid), ancestors: ancestorsOf(pid, processes),
          });
        } else known.set(pid, { started: "", marks: [], ancestors: [] });
      }
      this.known = known;
      const found = new Map(listeners.flatMap((listener) => {
        const { started, marks, ancestors } = known.get(listener.pid)!;
        const server: FoundServer = { ...listener, started, serverId: `${listener.pid}:${started}`, marks, ancestors, workers: [] };
        return marks.length ? [[`${listener.pid}:${listener.port}`, server] as const] : [];
      }));
      const servers: FoundServer[] = [];
      for (const server of found.values()) {
        // A server's workers inherit its socket, so they are that one server. The last match is the topmost.
        const top = server.ancestors.flatMap((pid) => found.get(`${pid}:${server.port}`) ?? []).at(-1);
        if (top) top.workers.push(server);
        else servers.push(server);
      }
      servers.sort((left, right) => left.port - right.port);
      this.scanned = { at: this.now(), servers };
      return servers;
    } catch (error) {
      log.warn("could not list thread servers", { error: error instanceof Error ? error.message : String(error) });
      // Discovery is an extra, so keep what the last scan found, and wait as long for the next.
      this.scanned = { at: this.now(), servers: this.scanned?.servers ?? [] };
      return undefined;
    }
  }

  private now(): number { return this.options.now?.() ?? Date.now(); }
}
