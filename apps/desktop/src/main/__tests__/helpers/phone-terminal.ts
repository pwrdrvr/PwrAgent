import { vi } from "vitest";
import {
  FederationPtyService, FEDERATION_PTY_EXIT_METHOD, type FederationPtyProcess,
} from "../../federation/federation-pty-service";
import type { Computer } from "./connect-topology";

function shell() {
  const data = new Set<(text: string) => void>();
  const exits = new Set<(event: { exitCode: number }) => void>();
  const pty = {
    write: vi.fn<(text: string) => void>(), resize: vi.fn(), kill: vi.fn(() => exits.forEach(fn => fn({ exitCode: 0 }))), pause: vi.fn(), resume: vi.fn(),
    onData(fn) { data.add(fn); return { dispose: () => data.delete(fn) }; },
    onExit(fn) { exits.add(fn); return { dispose: () => exits.delete(fn) }; },
  } satisfies FederationPtyProcess;
  return { pty, output: (text: string) => data.forEach(fn => fn(text)),
    exit: (exitCode: number) => exits.forEach(fn => fn({ exitCode })), listeners: () => data.size + exits.size };
}

export function ownerPty(machine: Computer) {
  const processes: ReturnType<typeof shell>[] = [];
  machine.permissions.remoteShells = true;
  const notifications = vi.fn();
  const history = { async load() { return []; }, save: vi.fn(async () => {}), remove: vi.fn(async () => {}) };
  const service = new FederationPtyService({
    historyStore: history,
    allowOpen: () => machine.permissions.remoteShells,
    resolveThreadCwd: async () => "/work/" + machine.id,
    async spawnPty({ cwd }) {
      const process = shell();
      processes.push(process);
      return { pty: process.pty, cwd: cwd!, shell: { file: "sh", args: [] } };
    },
    sendNotification(viewer, method, params) {
      if (method === FEDERATION_PTY_EXIT_METHOD) {
        const { sessionId, exitCode } = params as { sessionId: string; exitCode: number | null };
        machine.app.terminalExited(viewer, sessionId, "owner", exitCode);
      } else notifications(method);
      return true;
    },
  });
  machine.state.terminals = service;
  const ack = vi.spyOn(service, "ack");
  return { processes, service, notifications, ack, history };
}
