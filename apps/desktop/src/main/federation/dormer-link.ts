import { spawn } from "node:child_process";
import { stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";

const probeMs = 5000;
const lineLimit = 64 * 1024;
const needed = ["streams", "exporter"];

/** Dormer's own connection engine, shared from an installed Dormer. */
export type DormerLink =
  | { state: "ready"; command: [string, string]; version: string }
  /** Installed, but too old to share it. */
  | { state: "outdated"; path: string };

/** Fixed install locations only. A `dormer` elsewhere on PATH could be anything. */
export function dormerPaths(
  platform: NodeJS.Platform = process.platform, home = homedir(), localAppData = process.env.LOCALAPPDATA,
): string[] {
  if (platform === "darwin") {
    const binary = "Applications/Dormer.app/Contents/MacOS/dormer";
    return [path.posix.join("/", binary), path.posix.join(home, binary)];
  }
  if (platform === "win32") {
    // Velopack's per-user layout. `current` is always the active version.
    return [path.win32.join(localAppData || path.win32.join(home, "AppData", "Local"), "Dormer", "current", "dormer.exe")];
  }
  return platform === "linux" ? ["/usr/bin/dormer"] : [];
}

/** The version in the greeting of `dormer pwr-link`, or undefined without a usable one. */
export function linkVersion(line: string): string | undefined {
  try {
    const hello = JSON.parse(line) as { type?: unknown; v?: unknown; version?: unknown; features?: unknown } | null;
    if (hello?.type !== "hello" || hello.v !== 1 || !Array.isArray(hello.features)) return undefined;
    const { features } = hello;
    if (!needed.every(name => features.includes(name))) return undefined;
    return typeof hello.version === "string" && /^[\w.+-]{1,40}$/.test(hello.version) ? hello.version : undefined;
  } catch {
    return undefined;
  }
}

/** What the link process gets too: Windows cannot open sockets without `SystemRoot`. */
export function probeEnvironment(platform: NodeJS.Platform = process.platform): NodeJS.ProcessEnv {
  return { TMPDIR: tmpdir(), ...(platform === "win32" && { SystemRoot: process.env.SystemRoot }) };
}

/** Starts one session and ends it at once. An older Dormer prints a usage error instead. */
function greet(file: string): Promise<string | undefined> {
  return new Promise(resolve => {
    let text = "";
    const child = spawn(file, ["pwr-link"], {
      stdio: ["pipe", "pipe", "ignore"], windowsHide: true, cwd: tmpdir(), env: probeEnvironment(),
    });
    const finish = (line?: string) => {
      clearTimeout(timer);
      child.kill();
      resolve(line === undefined ? undefined : linkVersion(line));
    };
    const timer = setTimeout(finish, probeMs);
    child.on("error", () => finish());
    child.on("close", () => finish(text.split("\n")[0]));
    child.stdin.on("error", () => {});
    child.stdin.end();
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      text += chunk;
      if (text.length > lineLimit) finish();
      else if (text.includes("\n")) finish(text.split("\n")[0]);
    });
  });
}

/** Finds Dormer again on each call, and starts it again only after it changed or when asked to. */
export class DormerLinkFinder {
  private known?: { key: string; link: Promise<DormerLink>; outdated?: boolean };

  constructor(private readonly paths = dormerPaths(), private readonly probe = greet) {}

  /** `again`: ask an unusable Dormer once more. A slow first start looks like an old version. */
  async find(again = false): Promise<DormerLink | undefined> {
    for (const file of this.paths) {
      const found = await stat(file).catch(() => undefined);
      if (!found?.isFile()) continue;
      const key = [file, found.ino, found.size, found.mtimeMs].join(":");
      if (this.known?.key !== key || (again && this.known.outdated)) {
        const known: NonNullable<typeof this.known> = {
          key,
          link: this.probe(file).then(version => {
            known.outdated = version === undefined;
            return version === undefined
              ? { state: "outdated", path: file }
              : { state: "ready", command: [file, "pwr-link"], version };
          }),
        };
        this.known = known;
      }
      return this.known.link;
    }
    this.known = undefined;
    return undefined;
  }
}
