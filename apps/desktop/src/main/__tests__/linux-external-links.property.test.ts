import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  captureStartupEnvironment,
  restoreStartupEnvironment,
  type StartupEnvironment,
} from "../chromium-startup-environment";
import {
  desktopLaunchEnvironment,
  describeLinuxLinkAttempt,
  LinuxLinkOpenError,
  openExternalOnLinux,
  runLinuxLauncher,
  type LinuxLauncherRequest,
  type LinuxLauncherResult,
} from "../linux-external-links";
import type { PortalOpenUriResult } from "../linux-portal-open-uri";

// On Ubuntu with a snap Firefox, Electron's `shell.openExternal` ran
// `xdg-open` in PwrAgent's own process environment and resolved as soon as it
// started. Claude sign-in and every other link then reported success while
// no browser opened. The promise: a link open resolves only when a launcher
// took the link, the link reaches it unchanged, and the launcher runs in the
// operator's desktop environment rather than PwrAgent's Electron runtime.
//
// The portal's OpenURI call returns before the link opens. Its outcome is the
// Request.Response signal that follows: only 0 means the link opened. A
// cancelled chooser (1), a missing handler or failed launch (2), or no answer
// must fall back to xdg-open, and an answer of 0 must not open a second tab.
//
// Chromium's GTK UI (`GtkUi::Initialize`, ui/gtk/gtk_ui.cc) runs
// `setenv("NO_AT_BRIDGE", "1")` in PwrAgent's own process on every Linux
// start, X11 or Wayland, after the main script has run. A browser that
// inherits it never loads the AT-SPI bridge, so screen readers cannot read
// it. The launcher gets the value the operator started PwrAgent with.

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
  fc.record({ kind: fc.constant("spawn-failed" as const), message: fc.constant("spawn xdg-open ENOENT") }),
  fc.constant<LinuxLauncherResult>({ kind: "running" }),
);

/** What the desktop session's portal does with one OpenURI request. */
const portalResult: fc.Arbitrary<PortalOpenUriResult> = fc.oneof(
  // 0 opened, 1 cancelled, 2 any other failure.
  fc.record({ kind: fc.constant("responded" as const), response: fc.integer({ min: 0, max: 2 }) }),
  fc.constant<PortalOpenUriResult>({ kind: "no-response" }),
  fc.record({
    kind: fc.constant("failed" as const),
    message: fc.constantFrom(
      "connect ENOENT /run/user/1000/bus",
      "org.freedesktop.DBus.Error.ServiceUnknown: The name is not activatable",
    ),
  }),
);

const portalOpened = (result: PortalOpenUriResult): boolean =>
  result.kind === "responded" && result.response === 0;

const xdgOpenTook = (result: LinuxLauncherResult): boolean =>
  (result.kind === "exited" && result.code === 0) || result.kind === "running";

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
    // Chromium sets it whatever the operator started PwrAgent with.
    NO_AT_BRIDGE: fc.constant("1"),
  },
  { requiredKeys: ["PATH", "DISPLAY", "NO_AT_BRIDGE"] },
);

/** PwrAgent's environment before Chromium changed it. */
const startupEnv: fc.Arbitrary<StartupEnvironment> = fc.record(
  { NO_AT_BRIDGE: fc.constantFrom("1", "0") },
  { requiredKeys: [] },
);

interface PortalRequest {
  url: string;
  env: NodeJS.ProcessEnv;
}

async function openWith(
  url: string,
  env: NodeJS.ProcessEnv,
  outcomes: { portal: PortalOpenUriResult; xdgOpen: LinuxLauncherResult },
  startup: StartupEnvironment = {},
): Promise<{
  opened: boolean;
  portalRequests: PortalRequest[];
  launches: LinuxLauncherRequest[];
  failures: string[];
}> {
  const portalRequests: PortalRequest[] = [];
  const launches: LinuxLauncherRequest[] = [];
  const failures: string[] = [];
  const opened = await openExternalOnLinux(url, {
    env,
    startup,
    portal: async (portalUrl, portalEnv) => {
      portalRequests.push({ url: portalUrl, env: portalEnv });
      return outcomes.portal;
    },
    run: async (request) => {
      launches.push(request);
      return outcomes.xdgOpen;
    },
    onAttemptFailed: (attempt) => failures.push(attempt.launcher),
  }).then(() => true, (error: unknown) => {
    expect(error).toBeInstanceOf(LinuxLinkOpenError);
    return false;
  });
  return { opened, portalRequests, launches, failures };
}

describe("openExternalOnLinux", () => {
  it("resolves only when the portal answered 0 or xdg-open took the link, and opens it once", async () => {
    await fc.assert(fc.asyncProperty(
      linkUrl,
      electronEnv,
      startupEnv,
      portalResult,
      launcherResult,
      async (url, env, startup, portal, xdgOpen) => {
        const { opened, portalRequests, launches, failures } = await openWith(url, env, { portal, xdgOpen }, startup);

        const portalTook = portalOpened(portal);
        expect(opened).toBe(portalTook || xdgOpenTook(xdgOpen));
        // The desktop session's portal goes first. xdg-open runs exactly
        // when the portal did not answer 0: never a second tab, never a
        // link the portal failed to open left unopened. Both get the parsed
        // link, as Electron's spec() handed xdg-open.
        const link = new URL(url).href;
        expect(portalRequests.map((request) => request.url)).toEqual([link]);
        expect(launches.map((launch) => [launch.command, ...launch.args]))
          .toEqual(portalTook ? [] : [["xdg-open", link]]);
        expect(failures).toEqual(
          portalTook ? [] : opened ? ["portal"] : ["portal", "xdg-open"],
        );

        for (const request of [...portalRequests, ...launches]) {
          for (const key of Object.keys(request.env)) {
            expect(key.startsWith("ELECTRON_")).toBe(false);
          }
          expect(request.env.CHROME_DESKTOP).toBeUndefined();
          expect(request.env.ORIGINAL_XDG_CURRENT_DESKTOP).toBeUndefined();
          expect(request.env.XDG_CURRENT_DESKTOP)
            .toBe(env.ORIGINAL_XDG_CURRENT_DESKTOP ?? env.XDG_CURRENT_DESKTOP);
          expect(request.env.NO_AT_BRIDGE).toBe(startup.NO_AT_BRIDGE);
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
    await fc.assert(fc.asyncProperty(anyInput, portalResult, async (input, portal) => {
      const { opened, portalRequests, launches } = await openWith(input, { PATH: "/usr/bin" }, {
        portal,
        xdgOpen: { kind: "exited", code: 0, signal: null, stderr: "" },
      });
      const links = [
        ...portalRequests.map((request) => request.url),
        ...launches.map((launch) => launch.args[0]!),
      ];
      for (const link of links) {
        expect(hasScheme(link)).toBe(true);
        expect(link.startsWith("-")).toBe(false);
      }
      if (!hasScheme(input.trim())) {
        expect(links).toEqual([]);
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
      fc.array(fc.tuple(portalResult, launcherResult), { minLength: 1, maxLength: 12 }),
      async (scheduler, outcomes) => {
        /** Each open's portal and launcher requests, by the link they carried. */
        const linksByOpen = outcomes.map((): string[] => []);
        const opens = outcomes.map(([portal, xdgOpen], index) => {
          const url = `https://example.com/open/${index}`;
          return openExternalOnLinux(url, {
            env: { PATH: "/usr/bin" },
            startup: {},
            portal: scheduler.scheduleFunction(async (portalUrl: string) => {
              linksByOpen[index]!.push(portalUrl);
              return portal;
            }),
            run: scheduler.scheduleFunction(async (request: LinuxLauncherRequest) => {
              linksByOpen[index]!.push(request.args[0]!);
              return xdgOpen;
            }),
          }).then(() => true, () => false);
        });
        const opened = await scheduler.waitFor(Promise.all(opens));

        const starts = linksByOpen.reduce((total, links) => total + links.length, 0);
        expect(starts).toBeLessThanOrEqual(2 * outcomes.length);
        outcomes.forEach(([portal, xdgOpen], index) => {
          const link = `https://example.com/open/${index}`;
          expect(opened[index]).toBe(portalOpened(portal) || xdgOpenTook(xdgOpen));
          expect(linksByOpen[index]).toEqual(portalOpened(portal) ? [link] : [link, link]);
        });
      },
    ), { numRuns: 25 });
  });

  it("does not open a second tab when the portal answered 0", async () => {
    const { opened, launches } = await openWith("https://claude.ai/oauth/authorize?code=true", { PATH: "/usr/bin" }, {
      portal: { kind: "responded", response: 0 },
      xdgOpen: { kind: "exited", code: 0, signal: null, stderr: "" },
    });
    expect(opened).toBe(true);
    expect(launches).toEqual([]);
  });

  it.each([
    ["the operator cancelled the chooser", { kind: "responded", response: 1 }],
    ["the portal had no handler or the browser failed to start", { kind: "responded", response: 2 }],
    ["the portal never answered", { kind: "no-response" }],
  ] as const)("tries xdg-open when %s", async (_case, portal) => {
    const { opened, launches, failures } = await openWith("https://claude.ai/oauth/authorize", { PATH: "/usr/bin" }, {
      portal,
      xdgOpen: { kind: "exited", code: 0, signal: null, stderr: "" },
    });
    expect(opened).toBe(true);
    expect(launches.map((launch) => launch.command)).toEqual(["xdg-open"]);
    expect(failures).toEqual(["portal"]);
  });

  it("rejects when the portal is missing and xdg-open exits with an error", async () => {
    // The Ubuntu report: no browser, and before this fix no error either.
    const { opened, failures } = await openWith("https://claude.ai/oauth/authorize", { PATH: "/usr/bin" }, {
      portal: { kind: "failed", message: "connect ENOENT /run/user/1000/bus" },
      xdgOpen: { kind: "exited", code: 4, signal: null, stderr: "gio: Operation not supported" },
    });
    expect(opened).toBe(false);
    expect(failures).toEqual(["portal", "xdg-open"]);
  });
});

describe("describeLinuxLinkAttempt", () => {
  it.each([
    [{ kind: "responded", response: 1 }, "portal: cancelled"],
    [{ kind: "responded", response: 2 }, "portal: could not open the link"],
    [{ kind: "responded", response: 7 }, "portal: response 7"],
    [{ kind: "no-response" }, "portal: no answer"],
    [{ kind: "failed", message: "rejected https://x.test/" }, "portal: rejected <link>"],
  ] as const)("describes the portal's %o without the link", (result, detail) => {
    expect(describeLinuxLinkAttempt({ launcher: "portal", result }, "https://x.test/")).toBe(detail);
  });
});

describe("desktopLaunchEnvironment", () => {
  it("keeps a desktop name the operator set when Electron kept none", () => {
    expect(desktopLaunchEnvironment({ XDG_CURRENT_DESKTOP: "ubuntu:GNOME" }, {}).XDG_CURRENT_DESKTOP)
      .toBe("ubuntu:GNOME");
  });

  it("does not pass Chromium's NO_AT_BRIDGE to the browser", () => {
    // The operator never set it; Chromium's GTK UI did, in PwrAgent's process.
    const launchEnv = desktopLaunchEnvironment({ PATH: "/usr/bin", NO_AT_BRIDGE: "1" }, {});
    expect(launchEnv).not.toHaveProperty("NO_AT_BRIDGE");
  });

  it("keeps NO_AT_BRIDGE when the operator set it", () => {
    expect(desktopLaunchEnvironment({ NO_AT_BRIDGE: "1" }, { NO_AT_BRIDGE: "1" }).NO_AT_BRIDGE)
      .toBe("1");
    // Chromium overwrote the operator's own value; the browser gets it back.
    expect(desktopLaunchEnvironment({ NO_AT_BRIDGE: "1" }, { NO_AT_BRIDGE: "0" }).NO_AT_BRIDGE)
      .toBe("0");
  });
});

describe("captureStartupEnvironment", () => {
  it("records each variable Chromium sets, set or not", () => {
    expect(captureStartupEnvironment({ PATH: "/usr/bin" })).toEqual({});
    expect(captureStartupEnvironment({ PATH: "/usr/bin", NO_AT_BRIDGE: "0" })).toEqual({ NO_AT_BRIDGE: "0" });
  });

  it("restores a relaunch's environment to the one PwrAgent started with", () => {
    fc.assert(fc.property(startupEnv, (startup) => {
      const env: NodeJS.ProcessEnv = { PATH: "/usr/bin", NO_AT_BRIDGE: "1" };
      restoreStartupEnvironment(env, startup);
      expect(captureStartupEnvironment(env)).toEqual(startup);
      expect(env.PATH).toBe("/usr/bin");
    }));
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
