import { ChildProcess, execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { DesktopSettingsService } from "../settings/desktop-settings-service";
import { DesktopConfigStore } from "../settings/config-store/desktop-config-store";
import { MemoryDesktopSecretStore } from "../settings/desktop-secret-store";

vi.mock("node:child_process", async (original) => ({
  ...await original<typeof import("node:child_process")>(),
  execFile: vi.fn(),
}));

const marked = "__PWRAGENT_LOGIN_SHELL_ENV_START__\nPATH=/shell/bin\nHYDRATED=yes\nELECTRON_RENDERER_URL=http://fixture.invalid\n__PWRAGENT_LOGIN_SHELL_ENV_END__\n";
const drain = () => new Promise<void>((resolve) => setImmediate(resolve));
type Probe = { child: ChildProcess; callback(error: Error | null, stdout: string, stderr: string): void };
const roots: string[] = [];
afterEach(() => {
  vi.resetAllMocks();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "settings-shell-model-"));
  roots.push(root);
  const configPath = path.join(root, "config.toml");
  const configStore = new DesktopConfigStore({ configPath });
  const probes: Probe[] = [];
  vi.mocked(execFile).mockImplementation((...args: unknown[]) => {
    const child = new ChildProcess();
    probes.push({ child, callback: args[3] as Probe["callback"] });
    return child;
  });
  let now = 0;
  const service = new DesktopSettingsService({
    env: { HOME: root, SHELL: "/fixture/shell", PATH: "/parent/bin", ELECTRON_RENDERER_URL: "http://parent.invalid" },
    configPath, configStore, codexHome: path.join(root, "codex"),
    secretStore: new MemoryDesktopSecretStore(), now: () => now,
  });
  return { service, configStore, probes, expire: () => { now += 86_400_000; } };
}

// Model: concurrent codex, terminal, and host spawn-env requests share one
// admitted login-shell hydration; close removes admission and joins the
// admitted child through close, independently of callback or exit.
it.skipIf(process.platform === "win32").each([
  ["codex", false], ["terminal", false], ["codex", true], ["terminal", true],
] as const)("joins shared concurrent hydration through stdio close (%s first, failure=%s)", async (first, failure) => {
  const { service, configStore, probes, expire } = fixture();
  const requests: Promise<NodeJS.ProcessEnv>[] = [];
  const read = (kind: string) => kind === "codex"
    ? service.resolveCodexSpawnEnvAsync()
    : kind === "terminal"
      ? service.resolveTerminalSpawnEnvAsync()
      : service.resolveHostSpawnEnvAsync();
  try {
    expect(probes).toHaveLength(0);
    requests.push(
      read(first),
      read(first === "codex" ? "terminal" : "codex"),
      read("host"),
      read("codex"),
      read("terminal"),
    );
    expect(probes).toHaveLength(1);
    for (const call of vi.mocked(execFile).mock.calls) {
      expect(call[2]).toMatchObject({ timeout: 2_500, maxBuffer: 1024 * 1024 });
      expect(call[2]).not.toHaveProperty("signal");
      expect((call[2] as { env: NodeJS.ProcessEnv }).env.ELECTRON_RENDERER_URL).toBeUndefined();
    }
    let closed = false;
    const closing = service.closeCommandDiscovery().then(() => { closed = true; });
    expect(service.closeCommandDiscovery()).toBe(service.closeCommandDiscovery());
    await drain();
    expect(closed).toBe(false);
    requests.push(read("codex"), read("terminal"), read("host"));
    const probe = probes[0]!;
    probe.callback(failure ? new Error("controlled shell failure") : null, failure ? "" : marked, "");
    probe.child.emit("exit", failure ? 1 : 0, null);
    await drain();
    expect(closed).toBe(false);
    expect(probes).toHaveLength(1);
    probe.child.emit("close", failure ? 1 : 0, null);
    await closing;
    const values = await Promise.all(requests);
    for (const value of values) {
      expect(value).toBe(values[0]);
      expect(value.HYDRATED).toBe(failure ? undefined : "yes");
      expect(value.ELECTRON_RENDERER_URL).toBeUndefined();
    }
    expire();
    await Promise.all([read("codex"), read("terminal"), read("host")]);
    expect(probes).toHaveLength(1);
  } finally {
    // Retire all admitted fixtures even when the pre-fix assertion fails.
    for (const probe of probes) {
      probe.callback(null, marked, "");
      probe.child.emit("close", 0, null);
    }
    await service.closeCommandDiscovery();
    await Promise.all(requests);
    configStore.dispose();
  }
});

it.skipIf(process.platform === "win32")("stops admission before first use, including synchronous hydration", async () => {
  const { service, configStore, probes } = fixture();
  const requests: Promise<NodeJS.ProcessEnv>[] = [];
  try {
    await service.closeCommandDiscovery();
    service.resolveCodexSpawnEnv();
    requests.push(service.resolveCodexSpawnEnvAsync(), service.resolveTerminalSpawnEnvAsync());
    expect(probes).toHaveLength(0);
    await Promise.all(requests);
  } finally {
    for (const probe of probes) { probe.callback(null, marked, ""); probe.child.emit("close", 0, null); }
    await service.closeCommandDiscovery();
    await Promise.all(requests);
    configStore.dispose();
  }
});

it.skipIf(process.platform === "win32").each(["error", "missing-markers"])("stops fallback at the completion boundary (%s)", async (failure) => {
  const { service, configStore, probes } = fixture();
  const pending = service.resolveCodexSpawnEnvAsync();
  try {
    const probe = probes[0]!;
    probe.callback(failure === "error" ? new Error("controlled failure") : null, "no markers", "");
    probe.child.emit("close", 1, null);
    // Close in the same native dispatch before the await continuation can
    // authorize a fallback, including when callback and close already fired.
    const closing = service.closeCommandDiscovery();
    await drain();
    expect(probes).toHaveLength(1);
    await closing;
    await pending;
  } finally {
    for (const probe of probes) { probe.callback(null, marked, ""); probe.child.emit("close", 0, null); }
    await service.closeCommandDiscovery();
    await pending;
    configStore.dispose();
  }
});

it.skipIf(process.platform === "win32")("preserves first use, fallback, shared cache, and TTL refresh across Codex and terminal callers", async () => {
  const { service, configStore, probes, expire } = fixture();
  try {
    const first = service.resolveCodexSpawnEnvAsync();
    probes[0]!.callback(new Error("first shell unavailable"), "", "");
    probes[0]!.child.emit("close", 1, null);
    await drain();
    expect(probes).toHaveLength(2);
    probes[1]!.callback(null, marked, "");
    probes[1]!.child.emit("close", 0, null);
    expect((await first).HYDRATED).toBe("yes");
    await service.resolveCodexSpawnEnvAsync();
    await service.resolveTerminalSpawnEnvAsync();
    await service.resolveHostSpawnEnvAsync();
    expect(probes).toHaveLength(2);
    expire();
    const refresh = service.resolveTerminalSpawnEnvAsync();
    expect(probes).toHaveLength(3);
    probes[2]!.callback(null, marked, "");
    probes[2]!.child.emit("close", 0, null);
    await refresh;
    await service.resolveCodexSpawnEnvAsync();
    expect(probes).toHaveLength(3);
  } finally {
    for (const probe of probes) { probe.callback(null, marked, ""); probe.child.emit("close", 0, null); }
    await service.closeCommandDiscovery();
    configStore.dispose();
  }
});
