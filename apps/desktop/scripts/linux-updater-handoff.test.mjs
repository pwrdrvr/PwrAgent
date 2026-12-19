import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, test } from "vitest";

const updaters = await import("../src/main/shell/linux-package-updater.ts");

afterEach(() => {
  updaters.setLinuxPackageSpawnForTests(undefined);
});

/** Answers each elevated package command with `respond()`'s exit and stderr. */
function useFakeSpawn(respond) {
  const spawned = [];
  updaters.setLinuxPackageSpawnForTests((file, args) => {
    spawned.push([file, ...args]);
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() });
    const { code, stderr } = respond();
    setImmediate(() => {
      child.stdout.end();
      child.stderr.end(stderr ? `${stderr}\n` : "");
      child.emit("close", code, null);
    });
    return child;
  });
  return spawned;
}

function managedUpdater(format, sequence) {
  const updater = new updaters[`Managed${format}Updater`](null, {
    version: "1.0.0", name: "PwrAgent", isPackaged: true,
    relaunch: () => sequence.push("relaunch"),
    quit: () => sequence.push("quit"),
  });
  updater.logger = { info() {}, warn() {}, error() {} };
  updater.downloadedUpdateHelper = {
    file: `/fixture/PwrAgent.${format.toLowerCase()}`,
    downloadedFileInfo: {},
  };
  updater.isRunningAsRoot = () => false;
  updater.determineSudoCommand = () => "pkexec";
  updater.detectPackageManager = () => "rpm";
  return updater;
}

test.each(["Deb", "Rpm", "Pacman"])("managed %s installation permits authorization retry without scheduling relaunch or quit", async (format) => {
  const sequence = [];
  let authorize = false;
  useFakeSpawn(() => {
    if (authorize) sequence.push("install");
    return authorize ? { code: 0, stderr: "" } : { code: 127, stderr: "Error executing command as another user: Not authorized" };
  });
  const updater = managedUpdater(format, sequence);
  const install = () => updater.installPackage({ downgrade: false, onPhase: () => undefined });

  assert.deepEqual(await install(), { ok: false, message: "Authorization failed." });
  await new Promise(setImmediate);
  assert.deepEqual(sequence, []);

  authorize = true;
  assert.deepEqual(await install(), { ok: true });
  await new Promise(setImmediate);
  assert.deepEqual(sequence, ["install"]);
});

test.each(["rpm", "dnf", "yum", "zypper"].flatMap((manager) => [
  { manager, downgrade: true },
  { manager, downgrade: false },
]))("managed RPM uses the $manager command with downgrade=$downgrade", async ({ manager, downgrade }) => {
  const spawned = useFakeSpawn(() => ({ code: 0, stderr: "" }));
  const updater = managedUpdater("Rpm", []);
  updater.relaunch = () => assert.fail("authorization must not relaunch");
  // Root runs the package manager itself, so the spawn is the command.
  updater.isRunningAsRoot = () => true;
  updater.detectPackageManager = () => manager;
  assert.deepEqual(await updater.installPackage({ downgrade, onPhase: () => undefined }), { ok: true });
  const [command] = spawned;
  assert.equal(command[0], manager);
  if (manager === "rpm") assert.equal(command.includes("--oldpackage"), downgrade);
  if (manager === "dnf" || manager === "yum") assert.equal(command[1], downgrade ? "downgrade" : "install");
  if (manager === "zypper") assert.ok(command.includes("-f"));
  assert.equal(command.at(-1), "/fixture/PwrAgent.rpm");
});
