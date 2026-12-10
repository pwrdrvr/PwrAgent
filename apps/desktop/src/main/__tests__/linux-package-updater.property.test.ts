import childProcess from "node:child_process";
import { DownloadedUpdateHelper } from "electron-updater/out/DownloadedUpdateHelper";
import { afterEach, expect, it, vi } from "vitest";
import { ManagedDebUpdater } from "../shell/linux-package-updater";

const installerPath = "/home/agent/.cache/PwrAgent's updates/PwrAgent.deb";
const aptGet = "/usr/bin/apt-get";
const mockApp = {
  name: "PwrAgent",
  version: "1.6.16",
  isPackaged: true,
  appUpdateConfigPath: "/opt/PwrAgent/resources/app-update.yml",
  userDataPath: "/home/agent/.config/PwrAgent",
  baseCachePath: "/home/agent/.cache",
  whenReady: async () => {},
  relaunch: vi.fn(),
  quit: vi.fn(),
  onQuit: vi.fn(),
};

class DownloadedDebUpdater extends ManagedDebUpdater {
  async stagePackage(): Promise<void> {
    this.downloadedUpdateHelper = new DownloadedUpdateHelper(mockApp.baseCachePath);
    const file = { url: "PwrAgent.deb", sha512: "fixture" };
    await this.downloadedUpdateHelper.setDownloadedFile(installerPath, null,
      { version: "1.6.17", releaseDate: "2026-12-10T00:00:00Z", files: [file], path: file.url, sha512: file.sha512 },
      { url: new URL(file.url, "https://example.test/"), info: file }, file.url, false);
  }
}

afterEach(() => {
  vi.restoreAllMocks();
});

// Polkit supplies its own environment. An exit of zero counts as success only
// if the authorized command actually installs the staged Debian archive.
// Any failed authorization ends that attempt and leaves the archive retryable.
it.each([
  { name: "dismissed authorization", code: 126, stderr: "Error executing command as another user: Request dismissed", message: /authorization.*dismissed/i },
  { name: "missing pkexec", code: null, stderr: "", error: Object.assign(new Error("spawnSync ENOENT"), { code: "ENOENT" }), message: /pkexec.*not found/i },
  { name: "missing installer before authorization", code: 127, stderr: "Error accessing /usr/bin/apt-get: No such file or directory", message: /apt-get.*not found/i },
  { name: "missing installer at execution", code: 127, stderr: "Error executing /usr/bin/apt-get: No such file or directory", message: /apt-get.*not found/i },
  { name: "missing desktop agent", code: 127, stderr: "Error executing command as another user: No authentication agent found.", message: /no authentication agent/i },
  { name: "blocked privilege elevation", code: 127, stderr: "pkexec must be setuid root", message: /pkexec must be setuid root/i },
  { name: "unknown authorization or launch failure", code: 127, stderr: "", message: /could not authorize or start/i },
  { name: "APT transaction error", code: 100, stderr: "E: Could not get lock /var/lib/dpkg/lock-frontend", message: /could not get lock/i },
])("stops and remains retryable after $name", async ({ code, stderr, error, message }) => {
  // The built-in module is shared with electron-updater's CommonJS code.
  const command = vi.spyOn(childProcess, "spawnSync");
  let result = { status: code, stderr, error };
  command.mockImplementation((executable, args) => {
    const output = { status: 0, stdout: "", stderr: "", pid: 1, output: [], signal: null };
    if (executable === "command") {
      const found = args?.[1] === "dpkg" || args?.[1] === "pkexec";
      return { ...output, status: found ? 0 : 1 };
    }
    // Upstream's untargeted dependency repair can succeed without installing anything.
    if (args?.some((arg) => arg.includes("install -f"))) {
      return output;
    }
    return { ...output, ...result };
  });
  if (process.getuid) vi.spyOn(process, "getuid").mockReturnValue(1000);
  const updater = new DownloadedDebUpdater(null, mockApp);
  updater.logger = null;
  const errors = vi.fn();
  updater.on("error", (failure: Error) => errors(failure.message));
  await updater.stagePackage();

  expect(updater.authorizeInstall()).toBe(false);
  expect(errors).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(message));

  result = { status: 0, stderr: "", error: undefined };
  expect(updater.authorizeInstall()).toBe(true);
  const expectedRequest = ["/usr/bin/pkexec", ["--disable-internal-agent", aptGet,
    "install", "-y", "--allow-downgrades", installerPath], expect.objectContaining({ shell: false })];
  expect(command.mock.calls).toEqual([expectedRequest, expectedRequest]);
  expect(mockApp.relaunch).not.toHaveBeenCalled();
});
