import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmod, mkdtemp, realpath, rmdir } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import { promisify } from "node:util";
import { WINDOWS_CODEX_MCP_SERVER_PID, type WindowsCodexMcpRuntime } from "../codex-app-server/windows-codex-mcp-runtime";
import { nativeStdioRelayPath } from "../native-relay-path";

// Keep Codex's recursive config merge away from user-defined servers.
// The name stays stable across replacement App Servers of this owner.
export const CODEX_AGENT_TOOL_SERVER_NAME = `pwragent_apps_${randomUUID().replaceAll("-", "")}`;
export const CODEX_AGENT_TOOL_GRANT = "PWRAGENT_CODEX_MCP_GRANT";
const RELAY_MODE = "--codex-stdio";
const PREFACE_BYTES = 53;
const MAX_PENDING_ADMISSIONS = 16;
const MAX_CONNECTIONS = 1024;
const PROBE_TIMEOUT = 3000;
const runProbe = promisify(execFile);
const processIdentity = /^[1-9]\d*:[1-9]\d*$/u;
const registrationPreface = /^PWA-MCP1 ([a-zA-Z0-9_-]{43})\n$/u;

export type CodexAgentToolStdioConfig = {
  command: string;
  args: [string, string];
  env: Record<string, string>;
};
export type CodexIpcConnection = (stream: Duplex, token: string, isAuthorized: () => boolean) => Promise<void>;
export type CodexIpcListener = Pick<CodexAgentToolIpc, "configuration" | "revoke" | "close">
  & Partial<Pick<CodexAgentToolIpc, "bindRuntime">>;

export type OwnedCodexProcess = {
  child: ChildProcess;
  isCurrent: () => boolean;
  windows?: WindowsCodexMcpRuntime;
};
type RegisteredRuntime = { process: OwnedCodexProcess; identity?: string; sockets: Set<Socket> };
type WindowsRegistration = { endpoint: string; supervisorPid: number };
type Registration = { runtime?: RegisteredRuntime; binding?: { child: ChildProcess } };

// The thread config crosses the Codex client adapter before reaching the
// selected App Server generation. Find the issuing owner by its run endpoint.
const listeners = new Map<string, CodexAgentToolIpc>();
const rootProbes = new WeakMap<ChildProcess, Promise<string>>();

export async function bindCodexAgentToolRuntime(
  params: unknown,
  readOwnedProcess: () => OwnedCodexProcess | undefined,
): Promise<unknown> {
  const request = params as { config?: { mcp_servers?: Record<string, Partial<CodexAgentToolStdioConfig>> } } | undefined;
  const server = request?.config?.mcp_servers?.[CODEX_AGENT_TOOL_SERVER_NAME];
  const [mode, endpoint] = Array.isArray(server?.args) ? server.args : [];
  const token = server?.env?.[CODEX_AGENT_TOOL_GRANT];
  if (mode !== RELAY_MODE || typeof token !== "string" || typeof endpoint !== "string") return params;
  const listener = listeners.get(endpoint);
  const owned = readOwnedProcess();
  if (!listener || !owned) throw new Error("PwrAgent MCP requires a local owned Codex App Server.");
  const windows = await listener.bindRuntime(token, owned);
  if (!windows) return params;
  return {
    ...request,
    config: {
      ...request?.config,
      mcp_servers: {
        ...request?.config?.mcp_servers,
        [CODEX_AGENT_TOOL_SERVER_NAME]: {
          ...server,
          args: [RELAY_MODE, windows.endpoint],
          env: { ...server?.env, [WINDOWS_CODEX_MCP_SERVER_PID]: String(windows.supervisorPid) },
        },
      },
    },
  };
}

export function matchesCodexRelayAncestry(root: string, ancestry: readonly string[]): boolean {
  // The connector must be a descendant, with at most three intervening wrappers.
  return ancestry.length <= 5 && ancestry.slice(1).includes(root);
}

export class CodexAgentToolIpc {
  private readonly sockets = new Set<Socket>();
  private readonly grants = new Map<string, Registration>();
  private readonly windowsRuntimes = new Map<WindowsCodexMcpRuntime, () => void>();
  private readonly server = createServer({ pauseOnConnect: true }, (socket) => this.accept(socket));
  private pending = 0;
  private directory?: string;
  private endpoint?: string;
  private starting?: Promise<string>;
  private closed = false;

  constructor(
    private readonly onConnection: CodexIpcConnection,
    private readonly executable: () => string = nativeStdioRelayPath,
    private readonly allowWindows = false,
  ) {}

  async configuration(token: string): Promise<CodexAgentToolStdioConfig> {
    if (this.closed) throw new Error("PwrAgent MCP is shutting down.");
    if (process.platform === "win32" && this.allowWindows) {
      // Only the request adapter can turn this owner-local alias into the
      // endpoint of the selected and verified runtime generation.
      if (!this.endpoint) {
        this.endpoint = `pwa-windows-owner:${randomUUID()}`;
        listeners.set(this.endpoint, this);
      }
      if (!this.grants.has(token)) this.grants.set(token, {});
      return { command: this.executable(), args: [RELAY_MODE, this.endpoint], env: { [CODEX_AGENT_TOOL_GRANT]: token } };
    }
    if (process.platform !== "darwin" && process.platform !== "linux") {
      throw new Error("PwrAgent tools via MCP require verified local Codex process ancestry, currently available on macOS and Linux.");
    }
    this.starting ??= this.start().catch(async (error) => {
      await this.removeDirectory();
      this.starting = undefined;
      throw error;
    });
    const endpoint = await this.starting;
    if (this.closed) throw new Error("PwrAgent MCP is shutting down.");
    if (!this.grants.has(token)) this.grants.set(token, {});
    return { command: this.executable(), args: [RELAY_MODE, endpoint], env: { [CODEX_AGENT_TOOL_GRANT]: token } };
  }

  async bindRuntime(token: string, owned: OwnedCodexProcess): Promise<WindowsRegistration | undefined> {
    const registration = this.grants.get(token);
    if (!registration || !owned.isCurrent() || !owned.child.pid) {
      throw new Error("PwrAgent MCP registration or its owned Codex runtime has ended.");
    }
    const binding = registration.binding?.child === owned.child ? registration.binding : { child: owned.child };
    registration.binding = binding;
    const windows = owned.windows;
    if (process.platform === "win32" && (!this.allowWindows || !windows)) {
      throw new Error("PwrAgent MCP requires a verified Windows Codex launcher. Restart with a supported native runtime.");
    }
    const identity = windows ? undefined : await this.pinUnixRuntime(owned);
    if (windows) await windows.ready;
    if (this.grants.get(token) !== registration || !owned.isCurrent()) {
      throw new Error("The Codex runtime changed before PwrAgent MCP could bind its registration.");
    }
    if (registration.binding !== binding) {
      throw new Error("A newer request is binding this PwrAgent MCP registration.");
    }
    const previous = registration.runtime;
    if (previous?.process.child !== owned.child) {
      for (const socket of previous?.sockets ?? []) socket.destroy();
      registration.runtime = { process: owned, identity, sockets: new Set() };
    }
    if (!windows) return undefined;
    if (!this.windowsRuntimes.has(windows)) {
      const detach = windows.acceptStreams((socket) => this.accept(socket, windows));
      this.windowsRuntimes.set(windows, detach);
      owned.child.once("close", () => this.windowsRuntimes.delete(windows));
    }
    return { endpoint: windows.endpoint, supervisorPid: owned.child.pid };
  }

  private async pinUnixRuntime(owned: OwnedCodexProcess): Promise<string> {
    let probe = rootProbes.get(owned.child);
    if (!probe) {
      probe = runProbe(this.executable(), ["--codex-root", String(owned.child.pid!)], {
        timeout: PROBE_TIMEOUT, maxBuffer: 1024,
      }).then(({ stdout }) => {
        const identity = stdout.trim();
        if (!processIdentity.test(identity)) throw new Error("Invalid Codex root identity.");
        return identity;
      }).catch(() => {
        rootProbes.delete(owned.child);
        throw new Error("PwrAgent MCP could not verify the local Codex App Server process.");
      });
      rootProbes.set(owned.child, probe);
    }
    return await probe;
  }

  revoke(token: string): void {
    for (const socket of this.grants.get(token)?.runtime?.sockets ?? []) socket.destroy();
    this.grants.delete(token);
  }

  async close(): Promise<void> {
    this.closed = true;
    this.grants.clear();
    for (const detach of this.windowsRuntimes.values()) detach();
    this.windowsRuntimes.clear();
    await this.starting?.catch(() => undefined);
    if (this.endpoint) listeners.delete(this.endpoint);
    for (const socket of this.sockets) socket.destroy();
    if (this.server.listening) await new Promise<void>((resolve) => this.server.close(() => resolve()));
    await this.removeDirectory();
  }

  private async start(): Promise<string> {
    // Resolve /tmp on macOS for the existing relay's symlink-free parent
    // walk. A short base also leaves room under Darwin's sun_path limit.
    this.directory = await mkdtemp(join(await realpath("/tmp"), "pwa-codex-"));
    const endpoint = join(this.directory, "mcp.sock");
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => reject(error);
      this.server.once("error", onError);
      this.server.listen(endpoint, () => {
        this.server.off("error", onError);
        resolve();
      });
    });
    try {
      await chmod(endpoint, 0o600);
    } catch (error) {
      await new Promise<void>((resolve) => this.server.close(() => resolve()));
      throw error;
    }
    this.endpoint = endpoint;
    listeners.set(endpoint, this);
    return endpoint;
  }

  private async removeDirectory(): Promise<void> {
    if (this.directory) await rmdir(this.directory).catch(() => undefined);
    this.directory = undefined;
  }

  private accept(socket: Socket, windows?: WindowsCodexMcpRuntime): void {
    socket.on("error", () => socket.destroy());
    if (this.closed || this.pending >= MAX_PENDING_ADMISSIONS || this.sockets.size >= MAX_CONNECTIONS) {
      socket.destroy();
      return;
    }
    this.sockets.add(socket);
    socket.once("close", () => this.sockets.delete(socket));
    this.pending++;
    void this.admit(socket, windows).then((admission) => {
      if (!admission || !admission.isAuthorized()) {
        socket.destroy();
        return;
      }
      return this.onConnection(socket, admission.token, admission.isAuthorized);
    }).catch(() => socket.destroy()).finally(() => this.pending--);
  }

  private async admit(socket: Socket, windows?: WindowsCodexMcpRuntime) {
    const token = await readRegistrationPreface(socket);
    if (!token) return undefined;
    const root = this.grants.get(token)?.runtime;
    if (!root?.process.isCurrent() || root.process.windows !== windows) return undefined;
    // Windows supplies the stream only after the supervisor proves the
    // connected relay. Its object identity scopes the grant to that launch.
    if (!windows) {
      if (!root.identity) return undefined;
      const ancestry = await inspectPeer(this.executable(), socket);
      if (!matchesCodexRelayAncestry(root.identity, ancestry)) return undefined;
    }
    const isAuthorized = () => !socket.destroyed && this.grants.get(token)?.runtime === root && root.process.isCurrent();
    if (!isAuthorized()) return undefined;
    root.sockets.add(socket);
    socket.once("close", () => root.sockets.delete(socket));
    return { token, isAuthorized };
  }
}

export function readRegistrationPreface(socket: Duplex): Promise<string | undefined> {
  return new Promise((resolve) => {
    const finish = (token?: string) => {
      clearTimeout(timeout);
      socket.off("readable", read);
      socket.off("close", finishClosed);
      socket.off("end", finishClosed);
      resolve(token);
    };
    const read = () => {
      const bytes: Buffer | null = socket.read(PREFACE_BYTES);
      if (bytes) finish(registrationPreface.exec(bytes.toString("latin1"))?.[1]);
    };
    const finishClosed = () => finish();
    const timeout = setTimeout(finishClosed, PROBE_TIMEOUT);
    socket.on("readable", read);
    socket.once("close", finishClosed);
    socket.once("end", finishClosed);
    read();
  });
}

function inspectPeer(executable: string, socket: Socket): Promise<string[]> {
  return new Promise((resolve, reject) => {
    // Use Node's documented stdio stream inheritance to duplicate the
    // accepted socket as fd 3. The helper never reads or writes socket bytes.
    const child = spawn(executable, ["--codex-peer"], {
      stdio: ["ignore", "pipe", "ignore", socket],
      timeout: PROBE_TIMEOUT,
    });
    let output = "";
    child.stdout!.setEncoding("ascii").on("data", (chunk: string) => {
      output += chunk;
      if (output.length > 1024) child.kill();
    });
    child.once("error", reject);
    child.once("close", (code) => {
      const ancestry = output.trim().split("\n");
      if (code === 0 && ancestry.every((entry) => processIdentity.test(entry))) resolve(ancestry);
      else reject(new Error("Cannot verify PwrAgent MCP peer ancestry."));
    });
  });
}
