import childProcess from "node:child_process";
import electronUpdater, { type AppUpdater } from "electron-updater";

const APT_GET = "/usr/bin/apt-get";
const PKEXEC = "/usr/bin/pkexec";

// BaseUpdater.install performs the synchronous authorization and installation
// without arming a relaunch or scheduling a quit. Reset its retry guard when
// authorization fails, as BaseUpdater.quitAndInstall normally would.
export class ManagedDebUpdater extends electronUpdater.DebUpdater {
  authorizeInstall(): boolean {
    const installed = this.install(false, false);
    if (!installed) this.quitAndInstallCalled = false;
    return installed;
  }

  protected override get installerPath(): string | null {
    // The upstream Linux getter shell-escapes paths. APT takes this as one argument.
    return this.downloadedUpdateHelper?.file ?? null;
  }

  protected override doInstall(options: { isForceRunAfter: boolean }): boolean {
    const installerPath = this.installerPath;
    if (installerPath === null) return false;

    // Install the archive and resolve its dependencies in a single transaction
    // and authorization. A generic apt-get repair can succeed without updating it.
    const result = childProcess.spawnSync(PKEXEC, [
      "--disable-internal-agent", APT_GET, "install", "-y", "--allow-downgrades", installerPath,
    ], {
      shell: false,
      encoding: "utf-8",
      stdio: ["ignore", "ignore", "pipe"],
      // Use stable diagnostics and avoid forwarding shell or APT configuration.
      env: { LC_ALL: "C" },
    });
    const diagnostic = result.stderr?.trim();
    if (diagnostic) this._logger[result.status === 0 ? "info" : "error"](diagnostic);

    // apt-get exits with 0 or 100. Polkit uses 126 for a dismissed prompt,
    // and 127 for both authorization and launch errors.
    if (result.error) {
      const message = (result.error as NodeJS.ErrnoException).code === "ENOENT"
        ? `The authorization command ${PKEXEC} was not found.`
        : `Could not start ${PKEXEC}: ${result.error.message}`;
      throw new Error(message, { cause: result.error });
    }
    if (result.status === 126) throw new Error("The authorization dialog was dismissed.");
    if (result.status === 127) {
      const missingInstaller = `${APT_GET}: No such file or directory`;
      if (diagnostic === `Error accessing ${missingInstaller}` || diagnostic === `Error executing ${missingInstaller}`) {
        throw new Error(`The installer command ${APT_GET} was not found.`);
      }
      throw new Error(`Could not authorize or start the update (pkexec exited with code 127)${diagnostic ? `: ${diagnostic}` : "."}`);
    }
    if (result.status !== 0) {
      throw new Error(diagnostic || `APT installation failed (${result.signal ?? `exit code ${result.status}`}).`);
    }
    if (options.isForceRunAfter) this.app.relaunch();
    return true;
  }
}

export class ManagedPacmanUpdater extends electronUpdater.PacmanUpdater {
  authorizeInstall(): boolean {
    const installed = this.install(false, false);
    if (!installed) this.quitAndInstallCalled = false;
    return installed;
  }
}

export class ManagedRpmUpdater extends electronUpdater.RpmUpdater {
  private installingDowngrade = false;

  authorizeInstall(downgrade: boolean): boolean {
    this.installingDowngrade = downgrade;
    try {
      const installed = this.install(false, false);
      if (!installed) this.quitAndInstallCalled = false;
      return installed;
    } finally {
      this.installingDowngrade = false;
    }
  }

  protected runCommandWithSudoIfNeeded(commandWithArgs: string[]): string {
    const command = [...commandWithArgs];
    if (this.installingDowngrade) {
      if (command[0] === "rpm") command.splice(2, 0, "--oldpackage");
      if (command[0] === "dnf" || command[0] === "yum") command[1] = "downgrade";
      // Upstream already passes zypper's -f, which permits downgrades.
    }
    return super.runCommandWithSudoIfNeeded(command);
  }
}

export function createLinuxPackageUpdater(updater: AppUpdater): AppUpdater {
  if (process.platform !== "linux") return updater;
  if (updater instanceof electronUpdater.DebUpdater) return new ManagedDebUpdater();
  if (updater instanceof electronUpdater.RpmUpdater) return new ManagedRpmUpdater();
  if (updater instanceof electronUpdater.PacmanUpdater) return new ManagedPacmanUpdater();
  return updater;
}

export function authorizeLinuxPackageUpdate(updater: AppUpdater, downgrade: boolean): boolean {
  if (updater instanceof ManagedRpmUpdater) return updater.authorizeInstall(downgrade);
  if (updater instanceof ManagedDebUpdater || updater instanceof ManagedPacmanUpdater) {
    return updater.authorizeInstall();
  }
  throw new Error("Unsupported Linux package updater");
}
