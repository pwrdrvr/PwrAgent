import { promises as fs } from "node:fs";

// Debian-family package managers serialize on fcntl locks. dpkg refuses at
// once when another process holds them, and apt-get waits only when told to.
// Ubuntu's unattended-upgrades holds them for minutes at a time, usually right
// after boot or resume — the same moment an update download finishes.
export const DPKG_LOCK_PATHS = [
  "/var/lib/dpkg/lock-frontend",
  "/var/lib/dpkg/lock",
  "/var/cache/apt/archives/lock",
] as const;

export type PackageLockHolder = {
  /** Absent for open-file-description locks, which carry no owner. */
  pid?: number;
  /** The holder's `comm`, which the kernel truncates to 15 bytes. */
  name?: string;
};

type LockedFile = { major: number; minor: number; inode: bigint };

/**
 * Holders of granted locks in `/proc/locks`. Lines with `->` are processes
 * blocked waiting on a lock — apt waiting its turn, for example — and hold
 * nothing.
 */
export function parseProcLocks(text: string): Array<LockedFile & { pid?: number }> {
  const entries: Array<LockedFile & { pid?: number }> = [];
  for (const line of text.split("\n")) {
    const fields = line.trim().split(/\s+/);
    if (fields.length < 6 || !/^\d+:$/.test(fields[0] ?? "") || fields[1] === "->") continue;
    const pid = Number(fields[4]);
    const device = /^([0-9a-f]+):([0-9a-f]+):(\d+)$/i.exec(fields[5] ?? "");
    if (!device) continue;
    entries.push({
      major: Number.parseInt(device[1] ?? "", 16),
      minor: Number.parseInt(device[2] ?? "", 16),
      inode: BigInt(device[3] ?? "0"),
      ...(Number.isSafeInteger(pid) && pid > 0 ? { pid } : {}),
    });
  }
  return entries;
}

/** glibc's `gnu_dev_major`/`gnu_dev_minor` for a Linux `st_dev`. */
export function splitLinuxDevice(dev: bigint): { major: number; minor: number } {
  return {
    major: Number(((dev & 0xfff00n) >> 8n) | ((dev & 0xfffff00000000000n) >> 32n)),
    minor: Number((dev & 0xffn) | ((dev & 0xffffff00000n) >> 12n)),
  };
}

export type PackageLockProbeIo = {
  readFile: (path: string) => Promise<string>;
  statFile: (path: string) => Promise<{ dev: bigint; ino: bigint }>;
};

const nodeProbeIo: PackageLockProbeIo = {
  readFile: async (path) => await fs.readFile(path, "utf8"),
  statFile: async (path) => await fs.stat(path, { bigint: true }),
};

/**
 * The process holding a Debian package lock, read without privileges:
 * `/proc/locks` and the lock files' inodes are world-readable even though the
 * lock files themselves are not. Undefined means no holder was seen, including
 * when the probe cannot read either source — apt's own lock wait still covers
 * the install that follows.
 */
export async function findPackageLockHolder(
  io: PackageLockProbeIo = nodeProbeIo,
): Promise<PackageLockHolder | undefined> {
  let locks: ReturnType<typeof parseProcLocks>;
  try {
    locks = parseProcLocks(await io.readFile("/proc/locks"));
  } catch {
    return undefined;
  }
  for (const path of DPKG_LOCK_PATHS) {
    let file: { dev: bigint; ino: bigint };
    try {
      file = await io.statFile(path);
    } catch {
      continue;
    }
    const { major, minor } = splitLinuxDevice(file.dev);
    const lock = locks.find((entry) => entry.inode === file.ino && entry.major === major && entry.minor === minor);
    if (!lock) continue;
    if (lock.pid === undefined) return {};
    let name: string | undefined;
    try {
      name = (await io.readFile(`/proc/${lock.pid}/comm`)).trim() || undefined;
    } catch {
      name = undefined;
    }
    return { pid: lock.pid, ...(name ? { name } : {}) };
  }
  return undefined;
}

/**
 * Waits, without privileges, until no process holds a Debian package lock.
 * `onWaiting` hears each poll that still finds a holder. Resolves "canceled"
 * when the signal aborts.
 */
export async function waitForPackageLocksReleased(options: {
  signal: AbortSignal;
  onWaiting: (holder: PackageLockHolder) => void;
  probe?: () => Promise<PackageLockHolder | undefined>;
  pollMs?: number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}): Promise<"released" | "canceled"> {
  const probe = options.probe ?? (async () => await findPackageLockHolder());
  const sleep = options.sleep ?? abortableSleep;
  for (;;) {
    if (options.signal.aborted) return "canceled";
    const holder = await probe();
    if (options.signal.aborted) return "canceled";
    if (!holder) return "released";
    options.onWaiting(holder);
    await sleep(options.pollMs ?? 2_000, options.signal);
  }
}

async function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  await new Promise<void>((resolve) => {
    const timer = setTimeout(done, ms);
    function done(): void {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });
}

/**
 * apt's report that it is waiting for a lock, as printed while
 * `DPkg::Lock::Timeout` runs: "Waiting for cache lock: Could not get lock
 * /var/lib/dpkg/lock-frontend. It is held by process 1243062
 * (unattended-upgr)". Undefined for any other line.
 */
export function parseAptLockWait(line: string): PackageLockHolder | undefined {
  const match = /Could not get lock \/\S*?\.?\s+It is held by process (\d+)(?:\s+\(([^)]*)\))?/.exec(line);
  if (match) {
    const pid = Number(match[1]);
    const name = match[2]?.trim();
    return { ...(Number.isSafeInteger(pid) && pid > 0 ? { pid } : {}), ...(name ? { name } : {}) };
  }
  return /Could not get lock \/var\/(?:lib\/dpkg|cache\/apt)\//.test(line) ? {} : undefined;
}

/** The last lock holder apt reported in `output`, if it ever waited. */
export function lastAptLockWait(output: string): PackageLockHolder | undefined {
  let holder: PackageLockHolder | undefined;
  for (const line of output.split(/[\r\n]+/)) holder = parseAptLockWait(line) ?? holder;
  return holder;
}

const APT_LOCK_FAILURE = /Could not get lock|Unable to acquire the dpkg frontend lock|Unable to lock (?:the administration )?directory/;

/** Whether apt's final error, or its last line when it printed none, is a lock it could not get. */
export function aptFailedOnLock(output: string): boolean {
  const lines = output.split(/[\r\n]+/).map((line) => line.trim()).filter(Boolean);
  const final = lines.findLast((line) => line.startsWith("E:")) ?? lines.at(-1);
  return final !== undefined && APT_LOCK_FAILURE.test(final);
}

/** A holder as the operator should read it: `unattended-upgr` is Ubuntu's automatic updates. */
export function describePackageLockHolder(holder: PackageLockHolder | undefined): string {
  const name = holder?.name;
  const automatic = name !== undefined && /^unattended-upgr/.test(name);
  const label = automatic ? "Ubuntu's automatic updates" : name ?? "another package manager";
  const details = [
    ...(automatic ? ["unattended-upgrades"] : []),
    ...(holder?.pid ? [`process ${holder.pid}`] : []),
  ];
  return details.length > 0 ? `${label} (${details.join(", ")})` : label;
}

/**
 * Why an elevated package install failed, for the operator. pkexec answers
 * 126 when the password dialog is dismissed and 127 when authorization fails
 * or no agent can ask; anything else is the package manager's own exit.
 */
export function describeLinuxPackageInstallFailure(options: {
  elevatedWith?: string;
  exitCode: number | null;
  signal?: string | null;
  output: string;
  lockWaitSeconds?: number;
}): string {
  const lastLine = options.output.split(/[\r\n]+/).map((line) => line.trim()).filter(Boolean).at(-1);
  const detail = lastLine ? `: ${lastLine}` : ".";
  if (options.elevatedWith === "pkexec") {
    // Polkit uses 126 for a dismissed prompt, and 127 for both
    // authorization and launch errors.
    if (options.exitCode === 126) return "The authorization dialog was dismissed.";
    if (options.exitCode === 127) {
      const missing = /Error (?:accessing|executing) (\S+): No such file or directory/.exec(options.output);
      if (missing) return `The installer command ${missing[1]} was not found.`;
      if (/No authentication agent/i.test(options.output)) {
        return "No authentication agent is running to ask for your password.";
      }
      if (/Not authorized/i.test(options.output)) return "Authorization failed.";
      return `Could not authorize or start the update (pkexec exited with code 127)${detail}`;
    }
  }
  // apt may wait on the lock, get it, and then fail for another reason. Only
  // a failure whose final error is the lock means it stayed locked.
  const lockHolder = aptFailedOnLock(options.output) ? lastAptLockWait(options.output) ?? {} : undefined;
  if (lockHolder) {
    const waited = options.lockWaitSeconds ? ` for ${Math.round(options.lockWaitSeconds / 60)} minutes` : "";
    return `The system package manager stayed locked${waited} by ${describePackageLockHolder(lockHolder)}. Try again when it finishes.`;
  }
  if (options.exitCode === null) return `The package install was stopped by ${options.signal ?? "a signal"}.`;
  return `The package manager exited with code ${options.exitCode}${detail}`;
}
