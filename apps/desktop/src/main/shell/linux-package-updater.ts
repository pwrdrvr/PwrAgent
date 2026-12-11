import { spawn as nodeSpawn, type ChildProcess } from "node:child_process";
import electronUpdater, { type AppUpdater } from "electron-updater";
import {
  describeLinuxPackageInstallFailure,
  parseAptLockWait,
  type PackageLockHolder,
} from "./linux-package-locks";

// electron-updater installs Linux packages with spawnSync from a synchronous
// `install()`, which freezes the main process for the password prompt and
// the install. Its Debian path also runs `dpkg -i`, which never waits for the
// dpkg lock, then retries as a second elevated `apt-get install -f` that
// prompts again and does not wait either. These subclasses run one elevated
// command asynchronously instead, and report its progress.

/** How long apt-get waits on the dpkg lock once authorized. The install first
 *  waits, cancelably, for the lock to come free before it asks for a
 *  password, so this only covers another package manager starting in between. */
export const APT_LOCK_TIMEOUT_SECONDS = 300;

// Absolute, so the program polkit authorizes never depends on PATH.
export const PKEXEC = "/usr/bin/pkexec";
export const APT_GET = "/usr/bin/apt-get";

export type LinuxPackageInstallPhase =
  | { phase: "authorizing" }
  | { phase: "installing" }
  | { phase: "waiting-for-package-manager"; holder: PackageLockHolder };

export type LinuxPackageInstallResult = { ok: true } | { ok: false; message: string };

export type LinuxPackageInstallOptions = {
  downgrade: boolean;
  onPhase: (phase: LinuxPackageInstallPhase) => void;
};

export type SpawnPackageCommand = (
  file: string,
  args: string[],
  options: { env: NodeJS.ProcessEnv; shell: boolean; stdio: ["ignore", "pipe", "pipe"] },
) => ChildProcess;

let spawnPackageCommand: SpawnPackageCommand = nodeSpawn;

/** Test seam: the process spawner for elevated package commands. */
export function setLinuxPackageSpawnForTests(spawn: SpawnPackageCommand | undefined): void {
  spawnPackageCommand = spawn ?? nodeSpawn;
}

export function debInstallCommand(installerPath: string): string[] {
  // One apt-get installs the archive and resolves its dependencies in a
  // single transaction and authorization, accepts the channel's downgrades,
  // and waits for the dpkg lock rather than failing on it. A generic
  // `apt-get install -f` repair can succeed without updating anything.
  return [
    APT_GET,
    "install",
    "-y",
    "--allow-downgrades",
    "-o",
    `DPkg::Lock::Timeout=${APT_LOCK_TIMEOUT_SECONDS}`,
    installerPath,
  ];
}

export function rpmInstallCommand(packageManager: string, installerPath: string, downgrade: boolean): string[] {
  let command: string[] | undefined;
  electronUpdater.RpmUpdater.installWithCommandRunner(
    packageManager as "zypper" | "dnf" | "yum" | "rpm",
    installerPath,
    (commandWithArgs) => { command ??= [...commandWithArgs]; },
    { info: () => undefined, warn: () => undefined, error: () => undefined },
  );
  if (!command) throw new Error(`Package manager ${packageManager} not supported`);
  if (downgrade) {
    if (command[0] === "rpm") command.splice(2, 0, "--oldpackage");
    if (command[0] === "dnf" || command[0] === "yum") command[1] = "downgrade";
    // zypper's -f already permits downgrades.
  }
  return command;
}

export function pacmanInstallCommand(installerPath: string): string[] {
  return ["pacman", "-U", "--noconfirm", installerPath];
}

type Elevation = {
  runningAsRoot: boolean;
  sudo: string;
  appName: string;
};

/** The spawn for `command` under the platform's privilege prompt. */
export function elevatedPackageCommand(command: string[], elevation: Elevation): {
  file: string;
  args: string[];
  shell: boolean;
  elevatedWith?: string;
} {
  const [file = "", ...args] = command;
  if (elevation.runningAsRoot) return { file, args, shell: false };
  if (/pkexec/i.test(elevation.sudo)) {
    return { file: elevation.sudo, args: ["--disable-internal-agent", ...command], shell: false, elevatedWith: "pkexec" };
  }
  // The legacy graphical sudos take one shell command line, in the shape
  // electron-updater gives them. Quote every argument, so a path is never
  // split or expanded by either shell.
  const shellCommand = `/bin/bash -c ${shellQuote(command.map(shellQuote).join(" "))}`;
  const comment = doubleQuote(`${elevation.appName} would like to update`);
  const sudo = shellQuote(elevation.sudo);
  if (/kdesudo/i.test(elevation.sudo)) {
    return { file: [sudo, "--comment", comment, "-c", doubleQuote(shellCommand)].join(" "), args: [], shell: true, elevatedWith: elevation.sudo };
  }
  if (/gksudo/i.test(elevation.sudo)) {
    return { file: [sudo, "--message", comment, doubleQuote(shellCommand)].join(" "), args: [], shell: true, elevatedWith: elevation.sudo };
  }
  if (elevation.sudo === "sudo") {
    return { file: [sudo, shellCommand].join(" "), args: [], shell: true, elevatedWith: elevation.sudo };
  }
  return { file: [sudo, doubleQuote(shellCommand)].join(" "), args: [], shell: true, elevatedWith: elevation.sudo };
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function doubleQuote(value: string): string {
  return `"${value.replace(/["\\$`]/g, "\\$&")}"`;
}

const OUTPUT_TAIL_BYTES = 16 * 1024;
/** apt's lock-wait line names the holder within its first few hundred
 *  characters; longer lines are scanned only this far. */
export const MAX_SCANNED_LINE_LENGTH = 4 * 1024;

/**
 * Splits a stream's chunks into complete lines. An unfinished line keeps only
 * its first {@link MAX_SCANNED_LINE_LENGTH} characters, so each chunk costs
 * its own length rather than the length of the line it extends.
 */
export class OutputLineSplitter {
  private partial = "";

  push(text: string): string[] {
    const pieces = text.split(/[\r\n]/);
    const rest = pieces.pop() ?? "";
    if (pieces.length === 0) {
      this.extend(rest);
      return [];
    }
    const lines = pieces.map((line) => line.slice(0, MAX_SCANNED_LINE_LENGTH));
    this.extend(lines[0] ?? "");
    lines[0] = this.partial;
    this.partial = "";
    this.extend(rest);
    return lines;
  }

  /** The retained part of the unfinished line. */
  get pendingLength(): number {
    return this.partial.length;
  }

  private extend(text: string): void {
    const room = MAX_SCANNED_LINE_LENGTH - this.partial.length;
    if (room > 0 && text) this.partial += text.slice(0, room);
  }
}

function describeSpawnFailure(spawnSpec: { file: string; elevatedWith?: string }, error: unknown): string {
  if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
    return `The ${spawnSpec.elevatedWith ? "authorization " : ""}command ${spawnSpec.file} was not found.`;
  }
  return `Could not start ${spawnSpec.file}: ${error instanceof Error ? error.message : String(error)}`;
}

/**
 * Runs one elevated package command without blocking the main process,
 * reporting the password prompt, apt's lock waits and the install itself.
 */
export async function runElevatedPackageCommand(options: {
  command: string[];
  elevation: Elevation;
  env: NodeJS.ProcessEnv;
  onPhase: (phase: LinuxPackageInstallPhase) => void;
  log?: (message: string) => void;
}): Promise<LinuxPackageInstallResult> {
  const spawnSpec = elevatedPackageCommand(options.command, options.elevation);
  const env = options.env;
  options.log?.(`Executing: ${[spawnSpec.file, ...spawnSpec.args].join(" ")}`);
  let phase: LinuxPackageInstallPhase["phase"] = spawnSpec.elevatedWith ? "authorizing" : "installing";
  options.onPhase(phase === "authorizing" ? { phase } : { phase: "installing" });
  let output = "";
  const splitters = { stdout: new OutputLineSplitter(), stderr: new OutputLineSplitter() };
  const onChunk = (stream: "stdout" | "stderr", chunk: Buffer | string): void => {
    const text = chunk.toString();
    output = (output + text).slice(-OUTPUT_TAIL_BYTES);
    for (const line of splitters[stream].push(text)) {
      if (!line.trim()) continue;
      const holder = parseAptLockWait(line);
      if (holder) {
        phase = "waiting-for-package-manager";
        options.onPhase({ phase, holder });
      } else if (stream === "stdout" && phase !== "installing") {
        // The package manager's own output means authorization succeeded and
        // it has the lock. pkexec reports a refusal on stderr.
        phase = "installing";
        options.onPhase({ phase });
      }
    }
  };
  return await new Promise<LinuxPackageInstallResult>((resolve) => {
    let child: ChildProcess;
    try {
      child = spawnPackageCommand(spawnSpec.file, spawnSpec.args, {
        env,
        shell: spawnSpec.shell,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      resolve({ ok: false, message: describeSpawnFailure(spawnSpec, error) });
      return;
    }
    let settled = false;
    const settle = (result: LinuxPackageInstallResult): void => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    child.stdout?.on("data", (chunk: Buffer | string) => onChunk("stdout", chunk));
    child.stderr?.on("data", (chunk: Buffer | string) => onChunk("stderr", chunk));
    child.once("error", (error) => {
      settle({ ok: false, message: describeSpawnFailure(spawnSpec, error) });
    });
    child.once("close", (code, signal) => {
      if (code === 0) {
        settle({ ok: true });
        return;
      }
      options.log?.(`Package install failed (code ${code}, signal ${signal}): ${output.slice(-2_000)}`);
      settle({
        ok: false,
        message: describeLinuxPackageInstallFailure({
          elevatedWith: spawnSpec.elevatedWith,
          exitCode: code,
          signal,
          output,
          lockWaitSeconds: APT_LOCK_TIMEOUT_SECONDS,
        }),
      });
    });
  });
}

const MISSING_INSTALLER: LinuxPackageInstallResult = { ok: false, message: "No downloaded update package is ready to install." };
const INSTALL_IN_PROGRESS: LinuxPackageInstallResult = { ok: false, message: "The update is already being installed." };

/** The package each updater installed. A restart refused after a successful
 *  install may be asked for again; the package is already on disk. */
const installedPackages = new WeakMap<object, string>();

export class ManagedDebUpdater extends electronUpdater.DebUpdater {
  async installPackage(options: LinuxPackageInstallOptions): Promise<LinuxPackageInstallResult> {
    const installerPath = this.downloadedUpdateHelper?.downloadedFileInfo ? this.downloadedUpdateHelper.file : null;
    if (!installerPath) return MISSING_INSTALLER;
    if (installedPackages.get(this) === installerPath) return { ok: true };
    if (this.quitAndInstallCalled) return INSTALL_IN_PROGRESS;
    this.quitAndInstallCalled = true;
    const result = await runElevatedPackageCommand({
      command: debInstallCommand(installerPath),
      elevation: { runningAsRoot: false, sudo: PKEXEC, appName: this.app.name },
      // Polkit supplies its own environment, so forward no shell or APT
      // configuration. The C locale keeps apt's messages, its lock wait
      // included, in the form `parseAptLockWait` reads.
      env: { LC_ALL: "C" },
      onPhase: options.onPhase,
      log: (message) => this._logger.info(message),
    });
    if (result.ok) installedPackages.set(this, installerPath);
    else this.quitAndInstallCalled = false;
    return result;
  }
}

export class ManagedPacmanUpdater extends electronUpdater.PacmanUpdater {
  async installPackage(options: LinuxPackageInstallOptions): Promise<LinuxPackageInstallResult> {
    const installerPath = this.downloadedUpdateHelper?.downloadedFileInfo ? this.downloadedUpdateHelper.file : null;
    if (!installerPath) return MISSING_INSTALLER;
    if (installedPackages.get(this) === installerPath) return { ok: true };
    if (this.quitAndInstallCalled) return INSTALL_IN_PROGRESS;
    this.quitAndInstallCalled = true;
    const result = await runElevatedPackageCommand({
      command: pacmanInstallCommand(installerPath),
      elevation: this.elevation(),
      env: this.env(),
      onPhase: options.onPhase,
      log: (message) => this._logger.info(message),
    });
    if (result.ok) installedPackages.set(this, installerPath);
    else this.quitAndInstallCalled = false;
    return result;
  }

  private elevation(): Elevation {
    return {
      runningAsRoot: this.isRunningAsRoot(),
      sudo: this.determineSudoCommand(),
      appName: this.app.name,
    };
  }

  private env(): NodeJS.ProcessEnv {
    return { ...process.env, PATH: this.sanitizeEnvPath(process.env.PATH ?? "") };
  }
}

export class ManagedRpmUpdater extends electronUpdater.RpmUpdater {
  async installPackage(options: LinuxPackageInstallOptions): Promise<LinuxPackageInstallResult> {
    const installerPath = this.downloadedUpdateHelper?.downloadedFileInfo ? this.downloadedUpdateHelper.file : null;
    if (!installerPath) return MISSING_INSTALLER;
    if (installedPackages.get(this) === installerPath) return { ok: true };
    if (this.quitAndInstallCalled) return INSTALL_IN_PROGRESS;
    this.quitAndInstallCalled = true;
    let result: LinuxPackageInstallResult;
    try {
      result = await runElevatedPackageCommand({
        command: rpmInstallCommand(
          this.detectPackageManager(["zypper", "dnf", "yum", "rpm"]),
          installerPath,
          options.downgrade,
        ),
        elevation: this.elevation(),
        env: this.env(),
        onPhase: options.onPhase,
        log: (message) => this._logger.info(message),
      });
    } catch (error) {
      result = { ok: false, message: error instanceof Error ? error.message : String(error) };
    }
    if (result.ok) installedPackages.set(this, installerPath);
    else this.quitAndInstallCalled = false;
    return result;
  }

  private elevation(): Elevation {
    return {
      runningAsRoot: this.isRunningAsRoot(),
      sudo: this.determineSudoCommand(),
      appName: this.app.name,
    };
  }

  private env(): NodeJS.ProcessEnv {
    return { ...process.env, PATH: this.sanitizeEnvPath(process.env.PATH ?? "") };
  }
}

export function createLinuxPackageUpdater(updater: AppUpdater): AppUpdater {
  if (process.platform !== "linux") return updater;
  if (updater instanceof electronUpdater.DebUpdater) return new ManagedDebUpdater();
  if (updater instanceof electronUpdater.RpmUpdater) return new ManagedRpmUpdater();
  if (updater instanceof electronUpdater.PacmanUpdater) return new ManagedPacmanUpdater();
  return updater;
}

/** Whether the downloaded package is already installed, awaiting a restart. */
export function isLinuxPackageUpdateInstalled(updater: AppUpdater): boolean {
  const helper = (updater as unknown as { downloadedUpdateHelper?: { downloadedFileInfo?: unknown; file?: string | null } | null })
    .downloadedUpdateHelper;
  const installerPath = helper?.downloadedFileInfo ? helper.file : null;
  return Boolean(installerPath) && installedPackages.get(updater) === installerPath;
}

/** Installs the downloaded native package. Never blocks the main process. */
export async function installLinuxPackageUpdate(
  updater: AppUpdater,
  options: LinuxPackageInstallOptions,
): Promise<LinuxPackageInstallResult> {
  if (
    updater instanceof ManagedDebUpdater
    || updater instanceof ManagedRpmUpdater
    || updater instanceof ManagedPacmanUpdater
  ) {
    return await updater.installPackage(options);
  }
  throw new Error("Unsupported Linux package updater");
}
