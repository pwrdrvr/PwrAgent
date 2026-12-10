import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it } from "vitest";
import {
  debInstallCommand,
  elevatedPackageCommand,
  rpmInstallCommand,
  runElevatedPackageCommand,
  setLinuxPackageSpawnForTests,
  type LinuxPackageInstallPhase,
} from "../shell/linux-package-updater";

const pkexec = { runningAsRoot: false, sudo: "pkexec", appName: "PwrAgent", sanitizePath: (path: string) => path };

type FakeChild = EventEmitter & { stdout: EventEmitter; stderr: EventEmitter };

function useFakeSpawn(): { spawned: Array<{ file: string; args: string[]; shell: boolean }>; child: () => FakeChild } {
  const spawned: Array<{ file: string; args: string[]; shell: boolean }> = [];
  let latest: FakeChild | undefined;
  setLinuxPackageSpawnForTests((file, args, options) => {
    spawned.push({ file, args, shell: options.shell });
    latest = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() });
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
    expect(debInstallCommand("/cache/PwrAgent 1.6.17.deb", true)).toEqual([
      "apt-get", "install", "-y", "--allow-downgrades", "-o", "DPkg::Lock::Timeout=300", "/cache/PwrAgent 1.6.17.deb",
    ]);
    expect(debInstallCommand("/cache/PwrAgent.deb", false)).toEqual(["dpkg", "-i", "/cache/PwrAgent.deb"]);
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
});

describe("runElevatedPackageCommand", () => {
  it("reports authorization, apt's lock wait, then the install, and succeeds on exit 0", async () => {
    const fake = useFakeSpawn();
    const phases: LinuxPackageInstallPhase[] = [];
    const running = runElevatedPackageCommand({
      command: debInstallCommand("/p.deb", true),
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

  it("reads a dismissed password prompt as a cancellation, not a failure code", async () => {
    const fake = useFakeSpawn();
    const running = runElevatedPackageCommand({ command: ["apt-get", "install", "/p.deb"], elevation: pkexec, env: {}, onPhase: () => undefined });
    fake.child().emit("close", 126, null);
    await expect(running).resolves.toEqual({ ok: false, message: "Authorization was canceled." });
  });

  it("reports a spawn error", async () => {
    const fake = useFakeSpawn();
    const running = runElevatedPackageCommand({ command: ["apt-get", "install", "/p.deb"], elevation: pkexec, env: {}, onPhase: () => undefined });
    fake.child().emit("error", new Error("spawn pkexec ENOENT"));
    await expect(running).resolves.toEqual({ ok: false, message: "spawn pkexec ENOENT" });
  });
});
