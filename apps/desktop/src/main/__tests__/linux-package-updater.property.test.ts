import { PassThrough } from "node:stream";
import { EventEmitter } from "node:events";
import fc from "fast-check";
import { DownloadedUpdateHelper } from "electron-updater/out/DownloadedUpdateHelper";
import { afterEach, expect, it, vi } from "vitest";
import {
  MAX_SCANNED_LINE_LENGTH,
  ManagedDebUpdater,
  OutputLineSplitter,
  setLinuxPackageSpawnForTests,
} from "../shell/linux-package-updater";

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
  setLinuxPackageSpawnForTests(undefined);
  vi.restoreAllMocks();
});

type Outcome = { code: number | null; stderr: string; error?: NodeJS.ErrnoException };

// Polkit supplies its own environment. An exit of zero counts as success only
// if the authorized command actually installs the staged Debian archive.
// Any failed authorization ends that attempt and leaves the archive retryable.
it.each([
  { name: "dismissed authorization", code: 126, stderr: "Error executing command as another user: Request dismissed", message: /authorization.*dismissed/i },
  { name: "missing pkexec", code: null, stderr: "", error: Object.assign(new Error("spawn /usr/bin/pkexec ENOENT"), { code: "ENOENT" }), message: /pkexec.*not found/i },
  { name: "missing installer before authorization", code: 127, stderr: "Error accessing /usr/bin/apt-get: No such file or directory", message: /apt-get.*not found/i },
  { name: "missing installer at execution", code: 127, stderr: "Error executing /usr/bin/apt-get: No such file or directory", message: /apt-get.*not found/i },
  { name: "missing desktop agent", code: 127, stderr: "Error executing command as another user: No authentication agent found.", message: /no authentication agent/i },
  { name: "blocked privilege elevation", code: 127, stderr: "pkexec must be setuid root", message: /pkexec must be setuid root/i },
  { name: "unknown authorization or launch failure", code: 127, stderr: "", message: /could not authorize or start/i },
  // apt-get waited out DPkg::Lock::Timeout before failing, so the message says
  // the package manager stayed locked rather than echoing apt's last line.
  { name: "APT lock timeout", code: 100, stderr: "E: Could not get lock /var/lib/dpkg/lock-frontend", message: /package manager stayed locked/i },
  { name: "APT transaction error", code: 100, stderr: "E: Unable to correct problems, you have held broken packages.", message: /held broken packages/i },
])("stops and remains retryable after $name", async ({ code, stderr, error, message }) => {
  let outcome: Outcome = { code, stderr, error };
  const spawn = vi.fn((_file: string, _args: string[], _options: object) => {
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() });
    const { code: exitCode, stderr: diagnostic, error: launchError } = outcome;
    setImmediate(() => {
      if (launchError) {
        child.emit("error", launchError);
        return;
      }
      if (diagnostic) child.stderr.emit("data", `${diagnostic}\n`);
      child.emit("close", exitCode, null);
    });
    return child as never;
  });
  setLinuxPackageSpawnForTests(spawn);
  const updater = new DownloadedDebUpdater(null, mockApp);
  updater.logger = null;
  await updater.stagePackage();
  const install = () => updater.installPackage({ downgrade: false, onPhase: () => undefined });

  const failed = await install();
  expect(failed.ok).toBe(false);
  expect(failed.ok ? "" : failed.message).toMatch(message);

  outcome = { code: 0, stderr: "" };
  await expect(install()).resolves.toEqual({ ok: true });
  const expectedRequest = ["/usr/bin/pkexec", ["--disable-internal-agent", aptGet,
    "install", "-y", "--allow-downgrades", "-o", "DPkg::Lock::Timeout=300", installerPath],
  expect.objectContaining({ shell: false, env: { LC_ALL: "C" } })];
  expect(spawn.mock.calls).toEqual([expectedRequest, expectedRequest]);
  expect(mockApp.relaunch).not.toHaveBeenCalled();
});

// Output arrives in chunks cut wherever the pipe happens to cut it, including
// inside a line or between "\r" and "\n". Splitting must not depend on where
// the cuts fall, and an unfinished line must not make each chunk rescan it.
const outputText = fc.array(
  fc.tuple(fc.constantFrom("a", "\r", "\n", "\r\n", "Could not get lock "), fc.integer({ min: 1, max: 6_000 }))
    .map(([piece, times]) => piece.repeat(piece.length > 1 ? Math.min(times, 3) : times)),
  { maxLength: 8 },
).map((pieces) => pieces.join(""));
const chunked = outputText.chain((text) => fc.uniqueArray(fc.integer({ min: 1, max: Math.max(1, text.length - 1) }), { maxLength: 12 })
  .map((cuts) => {
    const points = [0, ...cuts.filter((cut) => cut < text.length).sort((a, b) => a - b), text.length];
    return { text, chunks: points.slice(1).map((end, index) => text.slice(points[index], end)) };
  }));

it("splits output into the same lines however it is chunked", () => {
  fc.assert(fc.property(chunked, ({ text, chunks }) => {
    const splitter = new OutputLineSplitter();
    const lines: string[] = [];
    for (const chunk of chunks) {
      lines.push(...splitter.push(chunk));
      expect(splitter.pendingLength).toBeLessThanOrEqual(MAX_SCANNED_LINE_LENGTH);
    }
    expect(lines).toEqual(text.split(/[\r\n]/).slice(0, -1).map((line) => line.slice(0, MAX_SCANNED_LINE_LENGTH)));
  }), { numRuns: Number(process.env.MBT_RUNS ?? 25) });
});
