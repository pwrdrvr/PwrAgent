import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  DPKG_LOCK_PATHS,
  describeLinuxPackageInstallFailure,
  findPackageLockHolder,
  parseAptLockWait,
  splitLinuxDevice,
  waitForPackageLocksReleased,
  type PackageLockProbeIo,
} from "../shell/linux-package-locks";

/** glibc's `gnu_dev_makedev`, the oracle `splitLinuxDevice` inverts. */
function makedev(major: number, minor: number): bigint {
  const ma = BigInt(major);
  const mi = BigInt(minor);
  return (mi & 0xffn) | ((ma & 0xfffn) << 8n) | ((mi & ~0xffn) << 12n) | ((ma & ~0xfffn) << 32n);
}

type LockLine = {
  kind: "POSIX" | "FLOCK" | "OFDLCK";
  waiter: boolean;
  pid: number;
  major: number;
  minor: number;
  inode: bigint;
};

function procLocksLine(index: number, line: LockLine): string {
  const device = `${line.major.toString(16).padStart(2, "0")}:${line.minor.toString(16).padStart(2, "0")}:${line.inode}`;
  const pid = line.kind === "OFDLCK" ? -1 : line.pid;
  return `${index}: ${line.waiter ? "-> " : ""}${line.kind}  ADVISORY  WRITE ${pid} ${device} 0 EOF`;
}

const lockLine = fc.record({
  kind: fc.constantFrom("POSIX", "FLOCK", "OFDLCK"),
  waiter: fc.boolean(),
  pid: fc.integer({ min: 1, max: 4_194_304 }),
  major: fc.integer({ min: 0, max: 4095 }),
  minor: fc.integer({ min: 0, max: 1_048_575 }),
  inode: fc.bigInt({ min: 1n, max: 2n ** 40n }),
}) as fc.Arbitrary<LockLine>;

function probeIo(locks: string, files: Record<string, { dev: bigint; ino: bigint }>, comms: Record<number, string> = {}): PackageLockProbeIo {
  return {
    readFile: async (path) => {
      if (path === "/proc/locks") return locks;
      const pid = /^\/proc\/(\d+)\/comm$/.exec(path)?.[1];
      if (pid && comms[Number(pid)] !== undefined) return `${comms[Number(pid)]}\n`;
      throw Object.assign(new Error(`ENOENT ${path}`), { code: "ENOENT" });
    },
    statFile: async (path) => {
      const file = files[path];
      if (!file) throw Object.assign(new Error(`ENOENT ${path}`), { code: "ENOENT" });
      return file;
    },
  };
}

describe("linux package lock probe", () => {
  it("splits every device number glibc can make", () => {
    fc.assert(fc.property(fc.integer({ min: 0, max: 2 ** 20 }), fc.integer({ min: 0, max: 2 ** 20 }), (major, minor) => {
      expect(splitLinuxDevice(makedev(major, minor))).toEqual({ major, minor });
    }));
  });

  it("reports a holder exactly when a granted lock sits on a dpkg lock file", async () => {
    await fc.assert(fc.asyncProperty(
      fc.array(lockLine, { maxLength: 12 }),
      fc.integer({ min: 0, max: DPKG_LOCK_PATHS.length - 1 }),
      fc.record({ major: fc.integer({ min: 0, max: 4095 }), minor: fc.integer({ min: 0, max: 1_048_575 }), inode: fc.bigInt({ min: 1n, max: 2n ** 40n }) }),
      async (lines, pathIndex, lockFile) => {
        const path = DPKG_LOCK_PATHS[pathIndex] ?? DPKG_LOCK_PATHS[0];
        const text = ["garbage line", ...lines.map((line, index) => procLocksLine(index + 1, line))].join("\n");
        const holder = await findPackageLockHolder(probeIo(text, {
          [path]: { dev: makedev(lockFile.major, lockFile.minor), ino: lockFile.inode },
        }));
        // A process waiting on a lock (`->`) holds nothing; a lock on another
        // file or device is not the package manager's.
        const granted = lines.find((line) => !line.waiter
          && line.inode === lockFile.inode && line.major === lockFile.major && line.minor === lockFile.minor);
        if (!granted) {
          expect(holder).toBeUndefined();
          return;
        }
        expect(holder).toEqual(granted.kind === "OFDLCK" ? {} : { pid: granted.pid });
      },
    ));
  });

  it("names the holder from its comm", async () => {
    const lockFrontend = { dev: makedev(253, 1), ino: 1_835_076n };
    const text = [
      "1: -> POSIX  ADVISORY  WRITE 88 fd:01:1835076 0 EOF",
      "2: POSIX  ADVISORY  WRITE 1243062 fd:01:1835076 0 EOF",
    ].join("\n");
    await expect(findPackageLockHolder(probeIo(text, { "/var/lib/dpkg/lock-frontend": lockFrontend }, { 1243062: "unattended-upgr" })))
      .resolves.toEqual({ pid: 1243062, name: "unattended-upgr" });
  });

  it("reports no holder when /proc/locks cannot be read", async () => {
    const io: PackageLockProbeIo = {
      readFile: async () => { throw new Error("EACCES"); },
      statFile: async () => ({ dev: 0n, ino: 1n }),
    };
    await expect(findPackageLockHolder(io)).resolves.toBeUndefined();
  });

  it("polls until the lock is released, reporting each holder it sees", async () => {
    const holders = [{ pid: 1, name: "unattended-upgr" }, { pid: 2, name: "apt-get" }, undefined];
    const seen: unknown[] = [];
    const result = await waitForPackageLocksReleased({
      signal: new AbortController().signal,
      probe: async () => holders.shift(),
      sleep: async () => undefined,
      onWaiting: (holder) => seen.push(holder),
    });
    expect(result).toBe("released");
    expect(seen).toEqual([{ pid: 1, name: "unattended-upgr" }, { pid: 2, name: "apt-get" }]);
  });

  it("stops waiting when canceled", async () => {
    const controller = new AbortController();
    const result = await waitForPackageLocksReleased({
      signal: controller.signal,
      probe: async () => ({ pid: 1 }),
      sleep: async () => { controller.abort(); },
      onWaiting: () => undefined,
    });
    expect(result).toBe("canceled");
  });
});

describe("apt lock wait output", () => {
  it("reads the holder from apt's wait line", () => {
    expect(parseAptLockWait("Waiting for cache lock: Could not get lock /var/lib/dpkg/lock-frontend. It is held by process 1243062 (unattended-upgr)"))
      .toEqual({ pid: 1243062, name: "unattended-upgr" });
    expect(parseAptLockWait("E: Could not get lock /var/lib/dpkg/lock-frontend. It is held by process 99"))
      .toEqual({ pid: 99 });
    expect(parseAptLockWait("Reading package lists...")).toBeUndefined();
  });

  // Rule: a failure reads as "stayed locked" exactly when apt's final error
  // is the lock. apt can wait on the lock, get it, and fail for another
  // reason; that failure must say what it was.
  const waitLine = fc.constantFrom(
    "Waiting for cache lock: Could not get lock /var/lib/dpkg/lock-frontend. It is held by process 5 (unattended-upgr)... 6s",
    "Waiting for cache lock: Could not get lock /var/lib/dpkg/lock. It is held by process 77 (apt-get)",
  );
  const progressLine = fc.constantFrom("Reading package lists...", "Building dependency tree...", "Setting up pwragent (1.6.17) ...");
  const ending = fc.constantFrom(
    { locked: true, lines: [
      "E: Could not get lock /var/lib/dpkg/lock-frontend. It is held by process 5 (unattended-upgr)",
      "N: Be aware that removing the lock file is not a solution and may break your system.",
      "E: Unable to acquire the dpkg frontend lock (/var/lib/dpkg/lock-frontend), is another process using it?",
    ] },
    { locked: true, lines: ["E: Unable to lock the administration directory (/var/lib/dpkg/), is another process using it?"] },
    { locked: false, lines: ["E: Unable to correct problems, you have held broken packages."] },
    { locked: false, lines: ["E: Sub-process /usr/bin/dpkg returned an error code (1)", "N: See the log for details."] },
  );
  it("says the package manager stayed locked only when apt's final error is the lock", () => {
    fc.assert(fc.property(fc.array(fc.oneof(waitLine, progressLine), { maxLength: 6 }), ending,
      (before, { locked, lines }) => {
        const message = describeLinuxPackageInstallFailure({
          elevatedWith: "pkexec", exitCode: 100, lockWaitSeconds: 300, output: [...before, ...lines].join("\n"),
        });
        expect({ message, locked: /stayed locked/.test(message) }).toMatchObject({ locked });
      }), { numRuns: Number(process.env.MBT_RUNS ?? 25) });
  });

  it("reports the error apt hit after waiting out the lock", () => {
    const output = "Waiting for cache lock: Could not get lock /var/lib/dpkg/lock-frontend. It is held by process 5 (unattended-upgr)\n"
      + "E: Unable to correct problems, you have held broken packages.";
    expect(describeLinuxPackageInstallFailure({ elevatedWith: "pkexec", exitCode: 100, lockWaitSeconds: 300, output }))
      .toBe("The package manager exited with code 100: E: Unable to correct problems, you have held broken packages.");
  });

  it.each([
    [{ elevatedWith: "pkexec", exitCode: 126, output: "" }, "The authorization dialog was dismissed."],
    [{ elevatedWith: "pkexec", exitCode: 127, output: "Error executing command as another user: Not authorized" }, "Authorization failed."],
    [{ elevatedWith: "pkexec", exitCode: 127, output: "Error executing command as another user: No authentication agent found." },
      "No authentication agent is running to ask for your password."],
    [{ elevatedWith: "pkexec", exitCode: 100, lockWaitSeconds: 300,
      output: "Waiting for cache lock: Could not get lock /var/lib/dpkg/lock-frontend. It is held by process 5 (unattended-upgr)\nE: Could not get lock" },
    "The system package manager stayed locked for 5 minutes by Ubuntu's automatic updates (unattended-upgrades, process 5). Try again when it finishes."],
    [{ elevatedWith: "pkexec", exitCode: 100, output: "E: Unable to locate package\n" }, "The package manager exited with code 100: E: Unable to locate package"],
  ])("describes %o", (failure, message) => {
    expect(describeLinuxPackageInstallFailure(failure)).toBe(message);
  });
});
