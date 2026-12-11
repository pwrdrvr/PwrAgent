import { afterEach, describe, expect, it, vi } from "vitest";
import type { OpenExternalOnLinuxOptions } from "../linux-external-links";

// The desktop-main setup mocks this module for every other test; this file
// covers the real platform routing.
vi.unmock("../shell/open-external");

const { shellOpenExternal, openOnLinux, warn, error } = vi.hoisted(() => ({
  shellOpenExternal: vi.fn(async (_url: string) => {}),
  openOnLinux: vi.fn(async (_url: string, _options: OpenExternalOnLinuxOptions) => {}),
  warn: vi.fn(),
  error: vi.fn(),
}));

vi.mock("electron", () => ({ shell: { openExternal: shellOpenExternal } }));
vi.mock("../log", () => ({ getMainLogger: () => ({ warn, error, info: vi.fn() }) }));
vi.mock("../linux-external-links", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../linux-external-links")>()),
  openExternalOnLinux: openOnLinux,
}));

const { openExternal } = await import("../shell/open-external");
const { LinuxLinkOpenError } = await import("../linux-external-links");
const { startupEnvironment } = await import("../shell/startup-environment");

const realPlatform = process.platform;
function onPlatform(platform: NodeJS.Platform): void {
  Object.defineProperty(process, "platform", { value: platform, configurable: true });
}

const url = "https://claude.ai/oauth/authorize";
const portalMissing = {
  launcher: "portal" as const,
  result: { kind: "failed" as const, message: "connect ENOENT /run/user/1000/bus" },
};
const xdgOpenFailed = {
  launcher: "xdg-open" as const,
  result: { kind: "exited" as const, code: 4, signal: null, stderr: "no handler" },
};

afterEach(() => {
  onPlatform(realPlatform);
  vi.clearAllMocks();
});

describe("openExternal", () => {
  it.each(["darwin", "win32"] as const)("hands links to Electron on %s", async (platform) => {
    onPlatform(platform);
    await openExternal(url);
    expect(shellOpenExternal).toHaveBeenCalledWith(url);
    expect(openOnLinux).not.toHaveBeenCalled();
  });

  it("opens links on Linux without Electron's xdg-open", async () => {
    onPlatform("linux");
    await openExternal(url);
    // The launch environment is rebuilt against the operator's startup values.
    expect(openOnLinux).toHaveBeenCalledWith(
      url,
      expect.objectContaining({ env: process.env, startup: startupEnvironment }),
    );
    expect(shellOpenExternal).not.toHaveBeenCalled();
  });

  it("stays quiet when a later launcher took the link", async () => {
    onPlatform("linux");
    openOnLinux.mockImplementationOnce(async (_url, options) => {
      options.onAttemptFailed?.(portalMissing);
    });
    await openExternal(url);
    expect(warn).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
  });

  it("logs every launcher, without the link, when none took it", async () => {
    onPlatform("linux");
    const failure = new LinuxLinkOpenError([portalMissing, xdgOpenFailed]);
    openOnLinux.mockImplementationOnce(async (_url, options) => {
      options.onAttemptFailed?.(portalMissing);
      options.onAttemptFailed?.(xdgOpenFailed);
      throw failure;
    });
    await expect(openExternal(url)).rejects.toBe(failure);
    expect(warn.mock.calls.map(([, fields]) => fields.detail)).toEqual([
      "portal: connect ENOENT /run/user/1000/bus",
      "xdg-open: exit 4: no handler",
    ]);
    expect(JSON.stringify(warn.mock.calls)).not.toContain(url);
    expect(error).toHaveBeenCalledTimes(1);
  });
});
