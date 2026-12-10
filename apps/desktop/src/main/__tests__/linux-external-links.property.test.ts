import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  desktopLaunchEnvironment,
  gvariantStringLiteral,
  LinuxLinkOpenError,
  openExternalOnLinux,
  portalOpenUriArgs,
  runLinuxLauncher,
  type LinuxLauncherRequest,
  type LinuxLauncherResult,
} from "../linux-external-links";

// On Ubuntu with a snap Firefox, Electron's `shell.openExternal` ran
// `xdg-open` in PwrAgent's own process environment and resolved as soon as it
// started. Claude sign-in and every other link then reported success while
// no browser opened. The promise: a link open resolves only when a launcher
// took the link, the link reaches it unchanged, and the launcher runs in the
// operator's desktop environment rather than PwrAgent's Electron runtime.

/** Independent reader for the GVariant text strings `gdbus call` parses. */
function readGvariantString(literal: string): string {
  expect(literal.startsWith("'") && literal.endsWith("'")).toBe(true);
  const body = literal.slice(1, -1);
  let value = "";
  for (let index = 0; index < body.length; index += 1) {
    const char = body[index]!;
    expect(char).not.toBe("'");
    if (char !== "\\") {
      value += char;
      continue;
    }
    const next = body[index + 1];
    if (next === "u") {
      value += String.fromCodePoint(Number.parseInt(body.slice(index + 2, index + 6), 16));
      index += 5;
    } else {
      expect(next === "\\" || next === "'").toBe(true);
      value += next;
      index += 1;
    }
  }
  return value;
}

const launcherResult: fc.Arbitrary<LinuxLauncherResult> = fc.oneof(
  fc.constant<LinuxLauncherResult>({ kind: "exited", code: 0, signal: null, stderr: "" }),
  fc.record({
    kind: fc.constant("exited" as const),
    code: fc.integer({ min: 1, max: 127 }),
    signal: fc.constant(null),
    stderr: fc.string(),
  }),
  fc.record({
    kind: fc.constant("exited" as const),
    code: fc.constant(null),
    signal: fc.constantFrom("SIGTERM", "SIGKILL"),
    stderr: fc.constant(""),
  }),
  fc.record({ kind: fc.constant("spawn-failed" as const), message: fc.constant("spawn gdbus ENOENT") }),
  fc.constant<LinuxLauncherResult>({ kind: "running" }),
);

const tookLink = (result: LinuxLauncherResult, launcher: "portal" | "xdg-open"): boolean =>
  (result.kind === "exited" && result.code === 0)
  // A portal call past gdbus's own timeout has not been accepted.
  || (launcher === "xdg-open" && result.kind === "running");

const linkUrl = fc.oneof(
  fc.webUrl({ withQueryParameters: true, withFragments: true }),
  fc.string({ unit: "binary", minLength: 1 }).map((suffix) => `https://claude.ai/oauth/authorize?state=${suffix}`),
);

const electronEnv: fc.Arbitrary<NodeJS.ProcessEnv> = fc.record(
  {
    PATH: fc.constant("/usr/local/bin:/usr/bin:/bin:/snap/bin"),
    DISPLAY: fc.constant(":0"),
    WAYLAND_DISPLAY: fc.constant("wayland-0"),
    DBUS_SESSION_BUS_ADDRESS: fc.constant("unix:path=/run/user/1000/bus"),
    XDG_CURRENT_DESKTOP: fc.constantFrom("ubuntu:GNOME", "Unity", "KDE"),
    ORIGINAL_XDG_CURRENT_DESKTOP: fc.constantFrom("ubuntu:GNOME", "KDE"),
    CHROME_DESKTOP: fc.constant("pwragent.desktop"),
    ELECTRON_RUN_AS_NODE: fc.constant("1"),
    ELECTRON_RENDERER_URL: fc.constant("http://localhost:5173"),
  },
  { requiredKeys: ["PATH", "DISPLAY"] },
);

async function openWith(
  url: string,
  env: NodeJS.ProcessEnv,
  outcomes: { portal: LinuxLauncherResult; xdgOpen: LinuxLauncherResult },
): Promise<{ opened: boolean; requests: LinuxLauncherRequest[]; failures: string[] }> {
  const requests: LinuxLauncherRequest[] = [];
  const failures: string[] = [];
  const opened = await openExternalOnLinux(url, {
    env,
    run: async (request) => {
      requests.push(request);
      return request.command === "gdbus" ? outcomes.portal : outcomes.xdgOpen;
    },
    onAttemptFailed: (attempt) => failures.push(attempt.launcher),
  }).then(() => true, (error: unknown) => {
    expect(error).toBeInstanceOf(LinuxLinkOpenError);
    return false;
  });
  return { opened, requests, failures };
}

describe("openExternalOnLinux", () => {
  it("resolves only when a launcher took the link, and opens it once", async () => {
    await fc.assert(fc.asyncProperty(
      linkUrl,
      electronEnv,
      launcherResult,
      launcherResult,
      async (url, env, portal, xdgOpen) => {
        const { opened, requests, failures } = await openWith(url, env, { portal, xdgOpen });

        const portalTook = tookLink(portal, "portal");
        expect(opened).toBe(portalTook || tookLink(xdgOpen, "xdg-open"));
        // The desktop session's portal goes first; xdg-open only after it
        // declined, so an accepted link never opens a second tab.
        expect(requests.map((request) => request.command))
          .toEqual(portalTook ? ["gdbus"] : ["gdbus", "xdg-open"]);
        expect(failures.length).toBe(requests.length - (opened ? 1 : 0));

        // Launchers get the parsed link, as Electron's spec() handed xdg-open.
        const link = new URL(url).href;
        expect(readGvariantString(requests[0]!.args.at(-2)!)).toBe(link);
        if (requests[1]) expect(requests[1].args).toEqual([link]);

        for (const request of requests) {
          for (const key of Object.keys(request.env)) {
            expect(key.startsWith("ELECTRON_")).toBe(false);
          }
          expect(request.env.CHROME_DESKTOP).toBeUndefined();
          expect(request.env.ORIGINAL_XDG_CURRENT_DESKTOP).toBeUndefined();
          expect(request.env.XDG_CURRENT_DESKTOP)
            .toBe(env.ORIGINAL_XDG_CURRENT_DESKTOP ?? env.XDG_CURRENT_DESKTOP);
          // The session the browser must join is untouched.
          for (const key of ["PATH", "DISPLAY", "WAYLAND_DISPLAY", "DBUS_SESSION_BUS_ADDRESS"]) {
            expect(request.env[key]).toBe(env[key]);
          }
        }
      },
    ), { numRuns: 50 });
  });

  it("hands launchers only links, never a path or an option", async () => {
    // Electron's opener ran `xdg-open` on the parsed URL's spec, which is
    // empty for anything that is not a URL. Passed through as typed, a
    // path would open a local file and `--…` would be read as an option.
    const hasScheme = (value: string) => /^[a-z][a-z0-9+.-]*:/i.test(value);
    const anyInput = fc.oneof(
      fc.string(),
      fc.constantFrom("--help", "-x", "/etc/passwd", "~/.ssh/id_rsa", "./run.desktop", "relative/path", ""),
      fc.webUrl(),
      fc.tuple(fc.constantFrom("mailto:", "slack://open?team=", "file:///tmp/"), fc.string()).map(([a, b]) => a + b),
    );
    await fc.assert(fc.asyncProperty(anyInput, launcherResult, async (input, portal) => {
      const { opened, requests } = await openWith(input, { PATH: "/usr/bin" }, {
        portal,
        xdgOpen: { kind: "exited", code: 0, signal: null, stderr: "" },
      });
      const links = requests.map((request) => request.command === "gdbus"
        ? readGvariantString(request.args.at(-2)!)
        : request.args[0]!);
      for (const link of links) {
        expect(hasScheme(link)).toBe(true);
        expect(link.startsWith("-")).toBe(false);
      }
      if (!hasScheme(input.trim())) {
        expect(requests).toEqual([]);
        expect(opened).toBe(false);
      }
    }));
  });

  it("keeps concurrent opens independent, at most two launchers each", async () => {
    // A burst of link clicks, finishing in any order: each open starts its
    // own launchers for its own link and gets its own outcome, so the work
    // is linear in the number of opens.
    await fc.assert(fc.asyncProperty(
      fc.scheduler(),
      fc.array(fc.tuple(launcherResult, launcherResult), { minLength: 1, maxLength: 12 }),
      async (scheduler, outcomes) => {
        const requestsByOpen = outcomes.map((): LinuxLauncherRequest[] => []);
        const opens = outcomes.map(([portal, xdgOpen], index) => {
          const url = `https://example.com/open/${index}`;
          return openExternalOnLinux(url, {
            env: { PATH: "/usr/bin" },
            run: scheduler.scheduleFunction(async (request: LinuxLauncherRequest) => {
              requestsByOpen[index]!.push(request);
              return request.command === "gdbus" ? portal : xdgOpen;
            }),
          }).then(() => true, () => false);
        });
        const opened = await scheduler.waitFor(Promise.all(opens));

        const starts = requestsByOpen.reduce((total, requests) => total + requests.length, 0);
        expect(starts).toBeLessThanOrEqual(2 * outcomes.length);
        outcomes.forEach(([portal, xdgOpen], index) => {
          const link = `https://example.com/open/${index}`;
          const requests = requestsByOpen[index]!;
          expect(opened[index]).toBe(tookLink(portal, "portal") || tookLink(xdgOpen, "xdg-open"));
          expect(readGvariantString(requests[0]!.args.at(-2)!)).toBe(link);
          if (requests[1]) expect(requests[1].args).toEqual([link]);
        });
      },
    ), { numRuns: 25 });
  });

  it("does not open a second tab when the portal took the link", async () => {
    const { opened, requests } = await openWith("https://claude.ai/oauth/authorize?code=true", { PATH: "/usr/bin" }, {
      portal: { kind: "exited", code: 0, signal: null, stderr: "" },
      xdgOpen: { kind: "exited", code: 0, signal: null, stderr: "" },
    });
    expect(opened).toBe(true);
    expect(requests.map((request) => request.command)).toEqual(["gdbus"]);
  });

  it("rejects when the portal is missing and xdg-open exits with an error", async () => {
    // The Ubuntu report: no browser, and before this fix no error either.
    const { opened, failures } = await openWith("https://claude.ai/oauth/authorize", { PATH: "/usr/bin" }, {
      portal: { kind: "spawn-failed", message: "spawn gdbus ENOENT" },
      xdgOpen: { kind: "exited", code: 4, signal: null, stderr: "gio: Operation not supported" },
    });
    expect(opened).toBe(false);
    expect(failures).toEqual(["portal", "xdg-open"]);
  });
});

describe("gvariantStringLiteral", () => {
  it("round-trips any string through gdbus's text format", () => {
    fc.assert(fc.property(fc.string({ unit: "binary" }), (value) => {
      expect(readGvariantString(gvariantStringLiteral(value))).toBe(value);
    }));
  });

  it("quotes a link with a quote and a backslash", () => {
    expect(gvariantStringLiteral("https://example.com/it's\\here"))
      .toBe("'https://example.com/it\\'s\\\\here'");
  });

  it("passes the link as the portal's uri argument", () => {
    const args = portalOpenUriArgs("https://claude.ai/");
    expect(args.slice(-3)).toEqual(["''", "'https://claude.ai/'", "@a{sv} {}"]);
    expect(args).toContain("org.freedesktop.portal.OpenURI.OpenURI");
  });
});

describe("desktopLaunchEnvironment", () => {
  it("keeps a desktop name the operator set when Electron kept none", () => {
    expect(desktopLaunchEnvironment({ XDG_CURRENT_DESKTOP: "ubuntu:GNOME" }).XDG_CURRENT_DESKTOP)
      .toBe("ubuntu:GNOME");
  });
});

describe("runLinuxLauncher", () => {
  const node = process.execPath;

  it("reports an exit code and stderr", async () => {
    const result = await runLinuxLauncher({
      command: node,
      args: ["-e", "process.stderr.write('no handler'); process.exit(4)"],
      env: { PATH: process.env.PATH },
      settleAfterMs: 5000,
    });
    expect(result).toEqual({ kind: "exited", code: 4, signal: null, stderr: "no handler" });
  });

  it("reports a launcher's exit while the browser it started keeps stderr open", async () => {
    // xdg-open exits once the browser is up, and the browser inherits its
    // stderr. Waiting for that pipe to close would wait for the browser.
    const browserLifetimeMs = 3000;
    const startedAt = Date.now();
    const result = await runLinuxLauncher({
      command: node,
      args: ["-e", [
        "const { spawn } = require('node:child_process');",
        `spawn(process.execPath, ['-e', 'setTimeout(() => {}, ${browserLifetimeMs})'], { stdio: ['ignore', 'ignore', 'inherit'], detached: true, windowsHide: true }).unref();`,
        "process.stderr.write('launched');",
        "process.exit(0);",
      ].join(" ")],
      env: { PATH: process.env.PATH },
      settleAfterMs: 5000,
    });
    expect(result).toMatchObject({ kind: "exited", code: 0 });
    expect(Date.now() - startedAt).toBeLessThan(browserLifetimeMs);
  });

  it("reports a launcher it could not start", async () => {
    const result = await runLinuxLauncher({
      command: "/nonexistent/pwragent-launcher",
      args: [],
      env: { PATH: process.env.PATH },
      settleAfterMs: 5000,
    });
    expect(result.kind).toBe("spawn-failed");
  });
});
