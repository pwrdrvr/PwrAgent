import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openPath } from "../shell/open-external";

const { spawn, electronOpenPath, warn } = vi.hoisted(() => ({
  spawn: vi.fn(),
  electronOpenPath: vi.fn(async () => ""),
  warn: vi.fn(),
}));

// Exercise the real shell adapter instead of the workspace's Electron shim.
vi.unmock("../shell/open-external");
vi.mock("electron", () => ({ shell: { openPath: electronOpenPath } }));
vi.mock("../log", () => ({ getMainLogger: () => ({ warn }) }));
vi.mock("node:child_process", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:child_process")>(),
  spawn,
}));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

function simulateLinuxLaunch() {
  vi.spyOn(process, "platform", "get").mockReturnValue("linux");
  vi.stubEnv("XDG_CURRENT_DESKTOP", "Electron");
  vi.stubEnv("ORIGINAL_XDG_CURRENT_DESKTOP", "ubuntu:GNOME");
  vi.stubEnv("CHROME_DESKTOP", "pwragent.desktop");
  vi.stubEnv("ELECTRON_RENDERER_URL", "http://localhost:5173");
  vi.stubEnv("WAYLAND_DISPLAY", "wayland-0");
}

function xdgOpenExits(code: number | null, signal: NodeJS.Signals | null = null, stderr?: string) {
  spawn.mockReset();
  spawn.mockImplementation(() => {
    const stream = stderr === undefined ? undefined : new PassThrough();
    const child = Object.assign(new EventEmitter(), { stderr: stream });
    queueMicrotask(() => {
      stream?.end(stderr);
      child.emit("exit", code, signal);
    });
    return child;
  });
}

describe("openPath", () => {
  it("passes a local file to xdg-open in the desktop environment and reports its result", async () => {
    simulateLinuxLaunch();
    // OpenURI excludes file URIs. A local file has one launcher, and a
    // failure after spawn must reach the caller as a nonempty error string.
    await fc.assert(fc.asyncProperty(
      fc.string({ unit: fc.constantFrom("a", " ", "'", "#", "%", "?", "\\", "é") }),
      fc.oneof(fc.constant(0), fc.integer({ min: 1, max: 127 }), fc.constant(null)),
      async (name, code) => {
        const path = `/home/operator/${name}.html`;
        const signal = code === null ? "SIGTERM" : null;
        warn.mockClear();
        xdgOpenExits(code, signal, `gio: file:///home/operator/${encodeURIComponent(name)}.html: launch failed`);
        const error = await openPath(path);
        expect(typeof error).toBe("string");
        expect(error === "").toBe(code === 0);
        expect(spawn).toHaveBeenCalledExactlyOnceWith("xdg-open", [path], expect.objectContaining({
          env: expect.objectContaining({
            XDG_CURRENT_DESKTOP: "ubuntu:GNOME",
            WAYLAND_DISPLAY: "wayland-0",
          }),
        }));
        const env = spawn.mock.calls[0]![2].env as NodeJS.ProcessEnv;
        expect(env).not.toHaveProperty("ORIGINAL_XDG_CURRENT_DESKTOP");
        expect(env).not.toHaveProperty("CHROME_DESKTOP");
        expect(env).not.toHaveProperty("ELECTRON_RENDERER_URL");
        expect(electronOpenPath).not.toHaveBeenCalled();
        if (code === 0) {
          expect(warn).not.toHaveBeenCalled();
        } else {
          expect(warn).toHaveBeenCalledExactlyOnceWith("path-open-failed", { outcome: "exited", exitCode: code, signal });
        }
      },
    ));
  });

  it("logs launcher status without the encoded file URI from GIO", async () => {
    simulateLinuxLaunch();
    xdgOpenExits(4, null, "gio: file:///home/operator/report%20draft.pdf: launch failed");
    expect(await openPath("/home/operator/report draft.pdf")).not.toBe("");
    expect(warn).toHaveBeenCalledExactlyOnceWith("path-open-failed", { outcome: "exited", exitCode: 4, signal: null });
  });

  it("returns an error when xdg-open is terminated after starting", async () => {
    simulateLinuxLaunch();
    xdgOpenExits(null, "SIGTERM");
    expect(await openPath("/home/operator/.html")).not.toBe("");
  });

  it.each(["-preview.html", "notes:preview.html"])("passes %s as a relative filename", async (path) => {
    simulateLinuxLaunch();
    xdgOpenExits(0);
    expect(await openPath(path)).toBe("");
    expect(spawn).toHaveBeenCalledExactlyOnceWith("xdg-open", [`./${path}`], expect.anything());
  });

  it.each(["darwin", "win32"] as const)("returns the Electron shell result on %s", async (platform) => {
    vi.spyOn(process, "platform", "get").mockReturnValue(platform);
    electronOpenPath.mockResolvedValueOnce("No application is registered");
    expect(await openPath("preview.html")).toBe("No application is registered");
    expect(electronOpenPath).toHaveBeenCalledExactlyOnceWith("preview.html");
    expect(spawn).not.toHaveBeenCalled();
  });
});
