import { interleaveDiagnostics } from "./fixtures/diagnostic-pipes";
import { PassThrough } from "node:stream";
import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it } from "vitest";
import {
  ManagedDebUpdater,
  debInstallCommand,
  elevatedPackageCommand,
  rpmInstallCommand,
  runElevatedPackageCommand,
  setLinuxPackageSpawnForTests,
  type LinuxPackageInstallPhase,
} from "../shell/linux-package-updater";

const pkexec = { runningAsRoot: false, sudo: "pkexec", appName: "PwrAgent" };

type FakeChild = EventEmitter & { stdout: PassThrough; stderr: PassThrough };

function useFakeSpawn(): { spawned: Array<{ file: string; args: string[]; shell: boolean }>; child: () => FakeChild } {
  const spawned: Array<{ file: string; args: string[]; shell: boolean }> = [];
  let latest: FakeChild | undefined;
  setLinuxPackageSpawnForTests((file, args, options) => {
    spawned.push({ file, args, shell: options.shell });
    latest = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() });
    return latest as never;
  });
  return {
    spawned,
    child: () => {
      if (!latest) throw new Error("nothing spawned");
      return latest;
    },
  };
}

afterEach(() => {
  setLinuxPackageSpawnForTests(undefined);
});

describe("Linux package install commands", () => {
  it("installs a .deb with one apt-get that waits for the dpkg lock", () => {
    expect(debInstallCommand("/cache/PwrAgent 1.6.17.deb")).toEqual([
      "/usr/bin/apt-get", "install", "-y", "--allow-downgrades", "-o", "DPkg::Lock::Timeout=300", "/cache/PwrAgent 1.6.17.deb",
    ]);
  });

  it.each([
    ["rpm", false, ["rpm", "-Uvh", "--replacepkgs", "--replacefiles", "--nodeps", "/p.rpm"]],
    ["rpm", true, ["rpm", "-Uvh", "--oldpackage", "--replacepkgs", "--replacefiles", "--nodeps", "/p.rpm"]],
    ["dnf", true, ["dnf", "downgrade", "--nogpgcheck", "-y", "/p.rpm"]],
    ["zypper", true, ["zypper", "--non-interactive", "--no-refresh", "install", "--allow-unsigned-rpm", "-f", "/p.rpm"]],
  ] as const)("builds the %s command (downgrade %s)", (manager, downgrade, command) => {
    expect(rpmInstallCommand(manager, "/p.rpm", downgrade)).toEqual(command);
  });

  it("passes pkexec the package path as its own argument, with no shell", () => {
    expect(elevatedPackageCommand(["apt-get", "install", "/a b/it's.deb"], pkexec)).toEqual({
      file: "pkexec",
      args: ["--disable-internal-agent", "apt-get", "install", "/a b/it's.deb"],
      shell: false,
      elevatedWith: "pkexec",
    });
    expect(elevatedPackageCommand(["apt-get", "install", "/p.deb"], { ...pkexec, runningAsRoot: true }))
      .toEqual({ file: "apt-get", args: ["install", "/p.deb"], shell: false });
  });

  it.skipIf(process.platform === "win32")("quotes a legacy sudo command line so the path is never split or expanded", async () => {
    const { execFileSync } = await import("node:child_process");
    const path = "/cache/a b/$HOME/`x`/it's \\\"q\".deb";
    const spec = elevatedPackageCommand(["printf", "%s\\n", path], { ...pkexec, sudo: "sudo" });
    // Run the command line the way spawn's shell would, with `sudo` replaced
    // by a pass-through, and check bash receives the path intact.
    const output = execFileSync("/bin/sh", ["-c", `sudo() { "$@"; }; ${spec.file}`], { encoding: "utf8" });
    expect(output).toBe(`${path}\n`);
  });
});

describe("runElevatedPackageCommand", () => {
  it("reports authorization, apt's lock wait, then the install, and succeeds on exit 0", async () => {
    const fake = useFakeSpawn();
    const phases: LinuxPackageInstallPhase[] = [];
    const running = runElevatedPackageCommand({
      command: debInstallCommand("/p.deb"),
      elevation: pkexec,
      env: { PATH: "/usr/bin" },
      onPhase: (phase) => phases.push(phase),
    });
    const child = fake.child();
    child.stderr.emit("data", "Waiting for cache lock: Could not get lock /var/lib/dpkg/lock-frontend. It is held by process 1243062 (unattended-upgr)\r");
    child.stderr.emit("data", "Waiting for cache lock: Could not get lock /var/lib/dpkg/lock-frontend. It is held by process 1243062 (unattended-upgr)\n");
    child.stdout.emit("data", "Reading package lists...\nSetting up pwragent (1.6.17) ...\n");
    child.emit("close", 0, null);
    await expect(running).resolves.toEqual({ ok: true });
    expect(fake.spawned).toHaveLength(1);
    expect(phases).toEqual([
      { phase: "authorizing" },
      { phase: "waiting-for-package-manager", holder: { pid: 1243062, name: "unattended-upgr" } },
      { phase: "waiting-for-package-manager", holder: { pid: 1243062, name: "unattended-upgr" } },
      { phase: "installing" },
    ]);
  });

  it("decodes interleaved UTF-8 independently before reporting an installer error", async () => {
    const fake = useFakeSpawn();
    const running = runElevatedPackageCommand({
      command: debInstallCommand("/p.deb"), elevation: pkexec, env: {}, onPhase: () => {},
    });
    const child = fake.child();
    const detail = interleaveDiagnostics(child.stdout, child.stderr);
    child.emit("close", 100, null);
    await expect(running).resolves.toEqual({ ok: false, message: `The package manager exited with code 100: ${detail}` });
  });

  it("stays authorizing when pkexec refuses on stderr", async () => {
    const fake = useFakeSpawn();
    const phases: LinuxPackageInstallPhase[] = [];
    const running = runElevatedPackageCommand({ command: ["apt-get", "install", "/p.deb"], elevation: pkexec, env: {}, onPhase: (phase) => phases.push(phase) });
    fake.child().stderr.emit("data", "Error executing command as another user: Not authorized\n");
    fake.child().emit("close", 127, null);
    await expect(running).resolves.toEqual({ ok: false, message: "Authorization failed." });
    expect(phases).toEqual([{ phase: "authorizing" }]);
  });

  it("reports an installed package as installed when the restart is asked for again", async () => {
    const fake = useFakeSpawn();
    const updater = new ManagedDebUpdater(null, {
      version: "1.0.0", name: "PwrAgent", isPackaged: true,
      appUpdateConfigPath: "/fixture/app-update.yml", userDataPath: "/fixture/user", baseCachePath: "/fixture/cache",
      whenReady: async () => undefined, onQuit: () => undefined, relaunch: () => undefined, quit: () => undefined,
    });
    updater.logger = { info: () => undefined, warn: () => undefined, error: () => undefined };
    Object.assign(updater, {
      downloadedUpdateHelper: { file: "/fixture/PwrAgent.deb", downloadedFileInfo: {} },
    });
    const first = updater.installPackage({ downgrade: false, onPhase: () => undefined });
    await expect(updater.installPackage({ downgrade: false, onPhase: () => undefined }))
      .resolves.toEqual({ ok: false, message: "The update is already being installed." });
    fake.child().emit("close", 0, null);
    await expect(first).resolves.toEqual({ ok: true });
    await expect(updater.installPackage({ downgrade: false, onPhase: () => undefined })).resolves.toEqual({ ok: true });
    expect(fake.spawned).toHaveLength(1);
  });

  it("reads a dismissed password prompt as a cancellation, not a failure code", async () => {
    const fake = useFakeSpawn();
    const running = runElevatedPackageCommand({ command: ["apt-get", "install", "/p.deb"], elevation: pkexec, env: {}, onPhase: () => undefined });
    fake.child().emit("close", 126, null);
    await expect(running).resolves.toEqual({ ok: false, message: "The authorization dialog was dismissed." });
  });

  it("reports a spawn error", async () => {
    const fake = useFakeSpawn();
    const running = runElevatedPackageCommand({ command: ["apt-get", "install", "/p.deb"], elevation: pkexec, env: {}, onPhase: () => undefined });
    fake.child().emit("error", new Error("spawn pkexec EACCES"));
    await expect(running).resolves.toEqual({ ok: false, message: "Could not start pkexec: spawn pkexec EACCES" });
  });
});
