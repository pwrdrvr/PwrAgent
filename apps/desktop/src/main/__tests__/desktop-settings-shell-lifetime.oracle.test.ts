import { execFile, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import { createServer, type Socket } from "node:net";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { DesktopSettingsService } from "../settings/desktop-settings-service";
import { DesktopConfigStore } from "../settings/config-store/desktop-config-store";
import { MemoryDesktopSecretStore } from "../settings/desktop-secret-store";

vi.mock("node:child_process", async (original) => {
  const actual = await original<typeof import("node:child_process")>();
  return { ...actual, execFile: vi.fn(actual.execFile) };
});

const drain = () => new Promise<void>((resolve) => setImmediate(resolve));

// A real executable posing as the login shell lets the parent control native
// retirement over stdin, without loading the operator's interactive dotfiles.
it.skipIf(process.platform === "win32").each(["active-shell", "inherited-stdio", "failed-shell", "timeout"])("native retirement oracle: %s", async (mode) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "settings-shell-native-"));
  const shell = path.join(root, "shell");
  const lease = path.join(root, "holder.sock");
  const listener = createServer();
  let holderSocket: Socket | undefined;
  listener.once("connection", socket => { holderSocket = socket; });
  // The test worker owns this connection. Its closure releases the inherited
  // pipes even if the worker exits before its cleanup callbacks can run.
  const holder = `
    const socket = require("node:net").createConnection(${JSON.stringify(lease)});
    socket.once("connect", () => {
      process.send("ready", error => { if (error) socket.destroy(); });
    });
    socket.once("error", () => socket.destroy());
    socket.resume();
  `;
  fs.writeFileSync(shell, `#!${process.execPath}
    const { spawn } = require("node:child_process");
    process.stdout.write("ready\\n");
    process.stdin.once("data", () => {
      if (${JSON.stringify(mode)} === "failed-shell") process.exit(1);
      process.stdout.write("__PWRAGENT_LOGIN_SHELL_ENV_START__\\nHYDRATED=native\\n__PWRAGENT_LOGIN_SHELL_ENV_END__\\n");
      if (${JSON.stringify(mode)} === "inherited-stdio") {
        const child = spawn(${JSON.stringify(process.execPath)}, ["-e", ${JSON.stringify(holder)}], { stdio: ["ignore", 1, 2, "ipc"] });
        child.once("message", () => process.exit(0));
      } else process.exit(0);
    });
  `, { mode: 0o755 });
  const configPath = path.join(root, "config.toml");
  const configStore = new DesktopConfigStore({ configPath });
  const service = new DesktopSettingsService({
    configPath, configStore, secretStore: new MemoryDesktopSecretStore(),
    codexHome: path.join(root, "codex"), env: { HOME: root, SHELL: shell, PATH: "" },
  });
  const children: ChildProcess[] = [];
  const retirements: Promise<unknown>[] = [];
  const original = vi.mocked(execFile).getMockImplementation()!;
  vi.mocked(execFile).mockImplementation((...args: Parameters<typeof execFile>) => {
    const child = original(...args);
    children.push(child);
    retirements.push(once(child, "close"));
    return child;
  });
  const requests: Promise<NodeJS.ProcessEnv>[] = [];
  try {
    if (mode === "inherited-stdio") {
      listener.listen(lease);
      await once(listener, "listening");
    }
    requests.push(
      service.resolveCodexSpawnEnvAsync(),
      service.resolveTerminalSpawnEnvAsync(),
      service.resolveHostSpawnEnvAsync(),
    );
    expect(children).toHaveLength(1);
    await Promise.all(children.map(child => once(child.stdout!, "data")));
    let closed = false;
    const closing = service.closeCommandDiscovery().then(() => { closed = true; });
    const secondClose = service.closeCommandDiscovery();
    await drain();
    for (const child of children) {
      expect(child.exitCode).toBeNull();
      expect(child.stdout!.destroyed).toBe(false);
      expect(child.killed).toBe(false);
    }
    if (mode !== "inherited-stdio") expect(closed).toBe(false);
    if (mode === "inherited-stdio") {
      const exits = children.map(child => once(child, "exit"));
      for (const child of children) child.stdin!.end("release\n");
      await Promise.all(exits);
      await drain();
      expect(children.every(child => child.exitCode === 0)).toBe(true);
      expect(children.every(child => !child.stdout!.destroyed)).toBe(true);
      expect(closed).toBe(false);
      expect(holderSocket).toBeDefined();
      holderSocket?.end();
    } else if (mode !== "timeout") {
      for (const child of children) child.stdin!.end("release\n");
    }
    await Promise.all([closing, secondClose]);
    for (const child of children) {
      expect(child.killed).toBe(mode === "timeout");
      expect(child.signalCode).toBe(mode === "timeout" ? "SIGTERM" : null);
    }
    expect(children.every(child => child.stdout!.destroyed && child.stderr!.destroyed)).toBe(true);
    expect((await Promise.all(requests)).every(env => env.HYDRATED === (mode === "failed-shell" || mode === "timeout" ? undefined : "native"))).toBe(true);
    await Promise.all([
      service.resolveCodexSpawnEnvAsync(),
      service.resolveTerminalSpawnEnvAsync(),
      service.resolveHostSpawnEnvAsync(),
    ]);
    expect(children).toHaveLength(1);
  } finally {
    const listenerClosed = listener.listening ? once(listener, "close") : undefined;
    if (listenerClosed) listener.close();
    holderSocket?.destroy();
    for (const child of children) {
      if (!child.stdin?.destroyed && !child.stdin?.writableEnded) child.stdin?.end("release\n");
    }
    await Promise.all(requests);
    await Promise.all(retirements);
    await service.closeCommandDiscovery();
    await listenerClosed;
    configStore.dispose();
    vi.mocked(execFile).mockImplementation(original);
    vi.mocked(execFile).mockClear();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
