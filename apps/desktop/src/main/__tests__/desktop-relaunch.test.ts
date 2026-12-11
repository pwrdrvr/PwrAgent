import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Chromium's GTK UI sets NO_AT_BRIDGE=1 in PwrAgent's process, and unsets it
// again if it turns accessibility on. A relaunched PwrAgent records whatever
// it inherits as the operator's own value, so the successor must start with
// the value PwrAgent itself started with.

const mocks = vi.hoisted(() => ({
  spawn: vi.fn(),
  relaunch: vi.fn(),
  log: { warn: vi.fn() },
}));
vi.mock("node:child_process", () => ({ default: { spawn: mocks.spawn } }));
vi.mock("electron", () => ({ app: { relaunch: mocks.relaunch } }));
vi.mock("../log", () => ({ getMainLogger: () => mocks.log }));

let inherited: string | undefined | "not started";

beforeEach(() => {
  vi.resetModules();
  inherited = "not started";
  mocks.spawn.mockReset().mockImplementation((_command: string, _args: string[], options: { env?: NodeJS.ProcessEnv }) => {
    inherited = (options.env ?? process.env).NO_AT_BRIDGE;
    return { pid: 4242, stdin: null, on: vi.fn(), unref: vi.fn() };
  });
  mocks.relaunch.mockReset().mockImplementation(() => {
    inherited = process.env.NO_AT_BRIDGE;
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("relaunchDesktop", () => {
  it.each([
    ["linux", "unset", undefined],
    ["linux", "1", "1"],
    ["linux", "0", "0"],
    ["darwin", "unset", undefined],
    ["darwin", "0", "0"],
  ] as const)("starts the %s successor with the operator's NO_AT_BRIDGE (%s)", async (platform, _label, operatorValue) => {
    vi.spyOn(process, "platform", "get").mockReturnValue(platform);
    vi.stubEnv("NO_AT_BRIDGE", operatorValue);
    const { relaunchDesktop } = await import("../shell/desktop-relaunch");
    // GtkUi::Initialize, after the main script recorded the startup value.
    process.env.NO_AT_BRIDGE = "1";

    relaunchDesktop();

    expect(platform === "linux" ? mocks.spawn : mocks.relaunch).toHaveBeenCalledTimes(1);
    expect(inherited).toBe(operatorValue);
  });

  it("starts the successor with the operator's NO_AT_BRIDGE after Chromium unset it", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("linux");
    vi.stubEnv("NO_AT_BRIDGE", "1");
    const { relaunchDesktop } = await import("../shell/desktop-relaunch");
    // AtkUtilAuraLinux::PlatformInitializeAsync, when accessibility turns on.
    delete process.env.NO_AT_BRIDGE;

    relaunchDesktop(["--password-store=gnome-libsecret"]);

    expect(inherited).toBe("1");
  });
});
