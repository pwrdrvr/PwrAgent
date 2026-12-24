import { spawn } from "node:child_process";
import { stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";

const probeMs = 5000;
const lineLimit = 64 * 1024;
const needed = ["streams", "exporter"];

export interface LinkGreeting {
  version: string;
  vpnPreference: boolean;
}

/** Dormer's own connection engine, shared from an installed Dormer. */
export type DormerLink =
  | { state: "ready"; command: [string, string]; version: string; vpnPreference: boolean }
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

/** The greeting of `dormer pwr-link`, or undefined without a usable one. */
export function linkGreeting(line: string): LinkGreeting | undefined {
  try {
    const hello = JSON.parse(line) as { type?: unknown; v?: unknown; version?: unknown; features?: unknown } | null;
    if (hello?.type !== "hello" || hello.v !== 1 || !Array.isArray(hello.features)) return undefined;
    const { features } = hello;
    if (!needed.every(name => features.includes(name))) return undefined;
    if (typeof hello.version !== "string" || !/^[\w.+-]{1,40}$/.test(hello.version)) return undefined;
    return { version: hello.version, vpnPreference: features.includes("vpn-preference") };
  } catch {
    return undefined;
  }
}

/** The version in the greeting of `dormer pwr-link`, or undefined without a usable one. */
export function linkVersion(line: string): string | undefined {
  return linkGreeting(line)?.version;
}

/** What the link process gets too: Windows cannot open sockets without `SystemRoot`. */
export function probeEnvironment(platform: NodeJS.Platform = process.platform): NodeJS.ProcessEnv {
  return { TMPDIR: tmpdir(), ...(platform === "win32" && { SystemRoot: process.env.SystemRoot }) };
}

/** Starts one session and ends it at once. An older Dormer prints a usage error instead. */
function greet(file: string): Promise<LinkGreeting | undefined> {
  return new Promise(resolve => {
    let text = "";
    const child = spawn(file, ["pwr-link"], {
      stdio: ["pipe", "pipe", "ignore"], windowsHide: true, cwd: tmpdir(), env: probeEnvironment(),
    });
    const finish = (line?: string) => {
      clearTimeout(timer);
      child.kill();
      resolve(line === undefined ? undefined : linkGreeting(line));
    };
    const timer = setTimeout(finish, probeMs);
    child.on("error", () => finish());
    child.on("close", () => finish(text.split("\n")[0]));
    child.stdin.on("error", () => {});
    child.stdin.end();
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      text += chunk;
      const newline = text.indexOf("\n");
      if ((newline >= 0 ? newline : text.length) > lineLimit) finish();
      else if (newline >= 0) finish(text.slice(0, newline));
    });
  });
}

interface Known {
  key: string;
  link: Promise<DormerLink>;
  outdated?: boolean;
}

/** Finds Dormer again on each call, and starts it again only after it changed or when asked to. */
export class DormerLinkFinder {
  private readonly known = new Map<string, Known>();
  private readonly statSeq = new Map<string, number>();
  private seq = 0;

  constructor(private readonly paths = dormerPaths(), private readonly probe = greet) {}

  /**
   * The first usable Dormer, or else an outdated one.
   * `again`: ask an unusable Dormer once more. A slow first start looks like an old version.
   */
  async find(again = false): Promise<DormerLink | undefined> {
    let outdated: DormerLink | undefined;
    for (const file of this.paths) {
      const token = ++this.seq;
      const found = await stat(file).catch(() => undefined);
      const latest = this.statSeq.get(file) ?? 0;
      if (token < latest) {
        let current = this.known.get(file);
        if (!current) continue;
        if (again && current.outdated) {
          current = this.ask(file, current.key);
          this.known.set(file, current);
        }
        const link = await current.link;
        if (link.state === "ready") return link;
        outdated ??= link;
        continue;
      }
      this.statSeq.set(file, token);
      if (!found?.isFile()) {
        this.known.delete(file);
        continue;
      }
      const key = [found.ino, found.size, found.mtimeMs].join(":");
      let known = this.known.get(file);
      if (known?.key !== key || (again && known.outdated)) {
        known = this.ask(file, key);
        this.known.set(file, known);
      }
      const link = await known.link;
      if (link.state === "ready") return link;
      outdated ??= link;
    }
    return outdated;
  }

  private ask(file: string, key: string): Known {
    const known: Known = {
      key,
      // `spawn` throws for a file the system cannot run, such as a damaged one.
      link: this.probe(file).catch(() => undefined).then(greeting => {
        known.outdated = greeting === undefined;
        return greeting === undefined
          ? { state: "outdated", path: file }
          : {
            state: "ready",
            command: [file, "pwr-link"],
            version: greeting.version,
            vpnPreference: greeting.vpnPreference,
          };
      }),
    };
    return known;
  }
}
