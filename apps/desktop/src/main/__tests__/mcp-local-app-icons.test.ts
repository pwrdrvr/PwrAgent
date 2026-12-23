import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HostImage } from "../owner-host";
import { encodeRgbaPng } from "../settings/local-app-icon-formats";
import {
  createLocalMcpAppIconResolver,
  extractDesktopExecCommand,
  extractLinuxWrapperTargets,
  extractMacAppBundlesFromText,
  extractOwningAppStem,
  extractWindowsCommandLinePaths,
  extractWindowsShimExeTargets,
  findMacAppBundleAncestor,
  isSafeWindowsIconPath,
  parseAppxManifestLogoPaths,
  parseLinuxDesktopEntry,
  parseMacPsOutput,
  parseProcNetTcpListeningInodes,
  parseProcNetUnixInodes,
  parseWindowsNetstatListeningPids,
  rankMsixAssetVariants,
} from "../mcp-connections/mcp-local-app-icons";

function makeTinyPng(r = 12, g = 34, b = 56): Buffer {
  const rgba = Buffer.alloc(16 * 16 * 4);
  for (let i = 0; i < 16 * 16; i += 1) {
    rgba[i * 4] = r;
    rgba[i * 4 + 1] = g;
    rgba[i * 4 + 2] = b;
    rgba[i * 4 + 3] = 255;
  }
  return encodeRgbaPng(16, 16, rgba);
}

function makeFakeHostImage(tag: string): HostImage {
  const image: HostImage = {
    isEmpty: () => false,
    getSize: () => ({ width: 48, height: 48 }),
    resize: () => image,
    toPNG: () => Buffer.from(tag),
    toJPEG: () => Buffer.from(tag),
    toBitmap: () => Buffer.alloc(4),
    toDataURL: () => `data:image/png;base64,${Buffer.from(tag).toString("base64")}`,
  };
  return image;
}

function buildIcoWithPng(png: Buffer): Buffer {
  const header = Buffer.alloc(22);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(1, 4);
  header[6] = 64;
  header[7] = 64;
  header.writeUInt16LE(1, 10);
  header.writeUInt16LE(32, 12);
  header.writeUInt32LE(png.length, 14);
  header.writeUInt32LE(22, 18);
  return Buffer.concat([header, png]);
}

let tempDir: string;

beforeEach(() => {
  tempDir = mkdtempSync(path.join(os.tmpdir(), "pwragent-local-mcp-icons-"));
});

afterEach(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

describe("mcp-local-app-icons pure parsers", () => {
  it("extracts macOS .app bundle paths with spaces while skipping Xcode/Framework runtimes", () => {
    const psArgs =
      "/Applications/Xcode.app/Contents/Developer/Library/Frameworks/Python3.framework/Versions/3.9/Resources/Python.app/Contents/MacOS/Python /Applications/PwrSuiteLab Control.app/Contents/Resources/service.py --repo /Users/operator/PwrSuiteLab";
    expect(extractMacAppBundlesFromText(psArgs)).toEqual(["/Applications/PwrSuiteLab Control.app"]);
    expect(findMacAppBundleAncestor("/Applications/PwrDisk.app/Contents/MacOS/pwrdisk")).toBe("/Applications/PwrDisk.app");
    expect(
      findMacAppBundleAncestor(
        "/Applications/Xcode.app/Contents/Developer/Library/Frameworks/Python3.framework/Versions/3.9/Resources/Python.app/Contents/MacOS/Python",
      ),
    ).toBeUndefined();
    expect(parseMacPsOutput("  870 /Applications/PwrSuiteLab Control.app/Contents/MacOS/PwrSuiteLabControl\n")).toEqual({
      ppid: 870,
      commandLine: "/Applications/PwrSuiteLab Control.app/Contents/MacOS/PwrSuiteLabControl",
    });
  });

  it("parses Windows shims, MSIX manifests, command lines, and netstat output", () => {
    expect(
      extractWindowsShimExeTargets(
        '@echo off\r\n"%~dp0\\..\\Code.exe" %*\r\n',
        "C:\\Users\\alice\\AppData\\Local\\Programs\\VS Code\\bin",
      ),
    ).toEqual(["C:\\Users\\alice\\AppData\\Local\\Programs\\VS Code\\Code.exe"]);

    expect(
      parseAppxManifestLogoPaths(`
        <Package>
          <Properties><Logo>Assets\\StoreLogo.png</Logo></Properties>
          <Applications>
            <Application>
              <uap:VisualElements Square44x44Logo="Assets\\Square44x44Logo.png" Square150x150Logo="Assets\\Square150x150Logo.png" />
            </Application>
          </Applications>
        </Package>
      `),
    ).toEqual([
      "Assets\\Square44x44Logo.png",
      "Assets\\Square150x150Logo.png",
      "Assets\\StoreLogo.png",
    ]);

    expect(
      rankMsixAssetVariants("Square44x44Logo", [
        "Square44x44Logo.contrast-black_scale-200.png",
        "Square44x44Logo.scale-100.png",
        "Square44x44Logo.targetsize-48_altform-unplated.png",
      ])[0],
    ).toBe("Square44x44Logo.targetsize-48_altform-unplated.png");

    expect(
      extractWindowsCommandLinePaths(
        '"C:\\Python312\\python.exe" "C:\\Program Files\\PwrSuiteLab Control\\service.py" --port 51733',
      ),
    ).toEqual([
      "C:\\Python312\\python.exe",
      "C:\\Program Files\\PwrSuiteLab Control\\service.py",
    ]);

    const netstat = [
      "  Proto  Local Address          Foreign Address        State           PID",
      "  TCP    127.0.0.1:51733        0.0.0.0:0              LISTENING       4242",
      "  TCP    10.0.0.5:51733         0.0.0.0:0              LISTENING       9999",
      "  TCP    [::1]:51733            [::]:0                 LISTENING       4242",
    ].join("\r\n");
    expect(parseWindowsNetstatListeningPids(netstat, 51733)).toEqual([4242]);
  });

  it("parses Linux .desktop entries (ignoring Desktop Action overrides) and /proc/net tables", () => {
    const desktop = [
      "[Desktop Entry]",
      "Type=Application",
      "Name=1Password",
      'Exec=env FOO=1 "/opt/1Password/1password" %U',
      "Icon=1password",
      "",
      "[Desktop Action quick-access]",
      "Name=Quick Access",
      "Icon=wrong-action-icon",
    ].join("\n");
    expect(parseLinuxDesktopEntry(desktop)).toEqual({
      execCommand: "/opt/1Password/1password",
      icon: "1password",
      noDisplay: false,
    });
    expect(extractDesktopExecCommand('env -u DISPLAY /usr/bin/code --new-window %F')).toBe("/usr/bin/code");
    expect(
      extractLinuxWrapperTargets('#!/bin/sh\nexec "/opt/1Password/1password-mcp" "$@"\n'),
    ).toEqual(["/opt/1Password/1password-mcp"]);

    const procTcp = [
      "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode",
      "   0: 0100007F:CA15 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 987654 1",
      "   1: 0100007F:CA15 00000000:0000 01 00000000:00000000 00:00000000 00000000  1000        0 111111 1",
    ].join("\n");
    expect(parseProcNetTcpListeningInodes(procTcp, 0xca15, false)).toEqual(["987654"]);

    const procUnix = [
      "Num       RefCount Protocol Flags    Type St Inode Path",
      "00000000: 00000002 00000000 00010000 0001 01 555123 /tmp/pwrsnap-mcp-501/mcp.sock",
    ].join("\n");
    expect(parseProcNetUnixInodes(procUnix, "/tmp/pwrsnap-mcp-501/mcp.sock")).toEqual(["555123"]);
  });

  it("property: owning app stem extraction strips MCP/relay/helper suffixes and never emits generic stems", () => {
    const baseArb = fc.constantFrom("1password", "pwrdisk", "pwrsnap", "obsidian", "raycast");
    const suffixArb = fc.constantFrom("-mcp", "_mcp", "-mcp-server", "-relay", "-helper", "-cli");
    fc.assert(
      fc.property(baseArb, suffixArb, (base, suffix) => {
        expect(extractOwningAppStem(`/usr/local/bin/${base}${suffix}`)).toBe(base);
      }),
      { numRuns: 30 },
    );
    expect(extractOwningAppStem("/usr/local/bin/mcp-server")).toBeUndefined();
    expect(extractOwningAppStem("/usr/bin/python3")).toBeUndefined();
  });
});

describe("createLocalMcpAppIconResolver across macOS, Windows, and Linux", () => {
  // POSIX-filesystem integration tests: macOS `.app` bundle/wrapper parsers and
  // Linux FreeDesktop `.desktop` / `XDG_DATA_DIRS` / `#!` wrapper parsers
  // require POSIX `/`-rooted temp paths rather than Windows `C:\...` paths.
  it.skipIf(process.platform === "win32")(
    "macOS: resolves direct .app binaries, symlinks, inode-matched binaries, wrapper scripts, and loopback/IPC listeners",
    async () => {
    const appsRoot = path.join(tempDir, "Applications");
    const pwrDiskApp = path.join(appsRoot, "PwrDisk.app");
    const pwrDiskBin = path.join(pwrDiskApp, "Contents", "MacOS", "pwrdisk");
    mkdirSync(path.dirname(pwrDiskBin), { recursive: true });
    writeFileSync(pwrDiskBin, "binary");

    const onePassApp = path.join(appsRoot, "1Password.app");
    const onePassBin = path.join(onePassApp, "Contents", "MacOS", "1password-mcp");
    mkdirSync(path.dirname(onePassBin), { recursive: true });
    writeFileSync(onePassBin, "binary");

    const labApp = path.join(appsRoot, "PwrSuiteLab Control.app");
    const labScript = path.join(labApp, "Contents", "Resources", "service.py");
    mkdirSync(path.dirname(labScript), { recursive: true });
    writeFileSync(labScript, "# python service");

    const usrBin = path.join(tempDir, "usr-local-bin");
    mkdirSync(usrBin, { recursive: true });
    const symlinkPath = path.join(usrBin, "1password-mcp");
    symlinkSync(onePassBin, symlinkPath);

    // Hardlink outside `.app` simulates a symlink whose target cannot be read
    // via `realpath()` (like 1Password's `0700 root:admin` `/usr/local/bin/1password-mcp`):
    // matching `(dev, ino)` still attributes it to `1Password.app`.
    const hardlinkDir = path.join(tempDir, "hardlink-bin");
    mkdirSync(hardlinkDir, { recursive: true });
    const hardlinkPath = path.join(hardlinkDir, "1password-mcp");
    linkSync(onePassBin, hardlinkPath);

    const wrapperPath = path.join(usrBin, "pwrdisk-wrapper");
    writeFileSync(wrapperPath, `#!/bin/sh\nexec "${pwrDiskBin}" mcp "$@"\n`);

    const readMacAppIcon = vi.fn(async (appPath: string) => {
      const name = path.basename(appPath, ".app");
      return `data:image/png;base64,${Buffer.from(`mac:${name}`).toString("base64")}`;
    });
    const readWindowsFileIcon = vi.fn(async () => makeFakeHostImage("should-not-run"));

    const resolver = createLocalMcpAppIconResolver({
      platform: "darwin",
      macApplicationRoots: [appsRoot],
      readMacAppIcon,
      readWindowsFileIcon,
      findLoopbackListenerProcess: async (port) => (
        port === 51733
          ? [
              {
                pid: 1094,
                ppid: 870,
                commandLine: `/Applications/Xcode.app/Contents/Developer/Library/Frameworks/Python3.framework/Versions/3.9/Resources/Python.app/Contents/MacOS/Python ${labScript} --github-status`,
              },
              {
                pid: 870,
                ppid: 1,
                commandLine: path.join(labApp, "Contents", "MacOS", "PwrSuiteLabControl"),
              },
            ]
          : port === 51734
            ? [
                {
                  pid: 2048,
                  ppid: 1,
                  // No `.app` path in `ps -o args=`; must fall through to inode matching.
                  commandLine: `${hardlinkPath} --port 51734`,
                },
              ]
            : []
      ),
      findUnixSocketListenerProcess: async () => [
        { pid: 400, ppid: 1, commandLine: pwrDiskBin },
      ],
    });

    expect(await resolver.resolveForStdioCommand(pwrDiskBin, ["mcp"])).toBe(
      `data:image/png;base64,${Buffer.from("mac:PwrDisk").toString("base64")}`,
    );
    expect(await resolver.resolveForStdioCommand(symlinkPath)).toBe(
      `data:image/png;base64,${Buffer.from("mac:1Password").toString("base64")}`,
    );
    expect(await resolver.resolveForStdioCommand(hardlinkPath)).toBe(
      `data:image/png;base64,${Buffer.from("mac:1Password").toString("base64")}`,
    );
    expect(await resolver.resolveForStdioCommand(wrapperPath)).toBe(
      `data:image/png;base64,${Buffer.from("mac:PwrDisk").toString("base64")}`,
    );
    expect(await resolver.resolveForStdioCommand("/usr/bin/python3", [labScript])).toBe(
      `data:image/png;base64,${Buffer.from("mac:PwrSuiteLab Control").toString("base64")}`,
    );
    expect(await resolver.resolveForLoopbackUrl(new URL("http://127.0.0.1:51733/mcp"))).toBe(
      `data:image/png;base64,${Buffer.from("mac:PwrSuiteLab Control").toString("base64")}`,
    );
    expect(await resolver.resolveForLoopbackUrl(new URL("http://127.0.0.1:51734/mcp"))).toBe(
      `data:image/png;base64,${Buffer.from("mac:1Password").toString("base64")}`,
    );
    expect(await resolver.resolveForIpcUrl("unix:///tmp/pwrdisk-mcp.sock")).toBe(
      `data:image/png;base64,${Buffer.from("mac:PwrDisk").toString("base64")}`,
    );
    expect(readWindowsFileIcon).not.toHaveBeenCalled();
  });

  it("Windows: resolves MSIX AppxManifest MRT logos, sibling .ico files, and Windows-only shell fallback", async () => {
    const msixRoot = path.join(tempDir, "AgileBits.1Password_8.0");
    const assetsDir = path.join(msixRoot, "Assets");
    mkdirSync(assetsDir, { recursive: true });
    writeFileSync(
      path.join(msixRoot, "AppxManifest.xml"),
      `<Package><Applications><Application><uap:VisualElements Square44x44Logo="Assets\\Square44x44Logo.png" /></Application></Applications></Package>`,
    );
    const pngBytes = makeTinyPng(1, 2, 3);
    writeFileSync(path.join(assetsDir, "Square44x44Logo.targetsize-48_altform-unplated.png"), pngBytes);
    const msixExe = path.join(msixRoot, "1password-mcp.exe");
    writeFileSync(msixExe, "stub");

    const msixBinDir = path.join(msixRoot, "bin");
    mkdirSync(msixBinDir, { recursive: true });
    const msixBinExe = path.join(msixBinDir, "helper-mcp.exe");
    writeFileSync(msixBinExe, "stub");

    const classicApp = path.join(tempDir, "PwrDisk");
    const resourcesDir = path.join(classicApp, "resources");
    const binDir = path.join(classicApp, "bin");
    mkdirSync(resourcesDir, { recursive: true });
    mkdirSync(binDir, { recursive: true });
    const classicHelper = path.join(resourcesDir, "pwrdisk-mcp.exe");
    const classicBinHelper = path.join(binDir, "pwrdisk-cli.exe");
    writeFileSync(classicHelper, "stub");
    writeFileSync(classicBinHelper, "stub");
    writeFileSync(path.join(classicApp, "app.ico"), buildIcoWithPng(pngBytes));

    // A generic `<homeDir>/bin` helper must NOT treat `homeDir` itself as an owning app.
    const homeBinDir = path.join(tempDir, "bin");
    mkdirSync(homeBinDir, { recursive: true });
    const homeBinExe = path.join(homeBinDir, "orphan-mcp.exe");
    writeFileSync(homeBinExe, "stub");
    writeFileSync(path.join(tempDir, "app.ico"), buildIcoWithPng(pngBytes));

    const aliasDir = path.join(tempDir, "WindowsApps");
    mkdirSync(aliasDir, { recursive: true });
    const aliasExe = path.join(aliasDir, "1password-mcp.exe");
    writeFileSync(aliasExe, "");

    const readWindowsFileIcon = vi.fn(async () => makeFakeHostImage("win-shell-alias"));
    const resolver = createLocalMcpAppIconResolver({
      platform: "win32",
      homeDir: tempDir,
      decodeImage: async (buf) => makeFakeHostImage(`decoded:${buf.length}`),
      readWindowsFileIcon,
    });

    const msixIcon = await resolver.resolveForStdioCommand(msixExe);
    expect(msixIcon).toMatch(/^data:image\/png;base64,/);
    expect(readWindowsFileIcon).not.toHaveBeenCalled();

    // Helpers nested under `<PackageRoot>/bin` and `<App>/bin` must walk up to the app root.
    const msixBinIcon = await resolver.resolveForStdioCommand(msixBinExe);
    expect(msixBinIcon).toMatch(/^data:image\/png;base64,/);
    expect(readWindowsFileIcon).not.toHaveBeenCalled();

    const classicIcon = await resolver.resolveForStdioCommand(classicHelper);
    expect(classicIcon).toMatch(/^data:image\/png;base64,/);
    expect(readWindowsFileIcon).not.toHaveBeenCalled();

    const classicBinIcon = await resolver.resolveForStdioCommand(classicBinHelper);
    expect(classicBinIcon).toMatch(/^data:image\/png;base64,/);
    expect(readWindowsFileIcon).not.toHaveBeenCalled();

    // `<homeDir>/bin` must stop at `homeDir` instead of reading `homeDir/app.ico`,
    // falling through cleanly to the shell fallback when available.
    expect(await resolver.resolveForStdioCommand(homeBinExe)).toBe(
      makeFakeHostImage("win-shell-alias").toDataURL(),
    );
    expect(readWindowsFileIcon).toHaveBeenCalledWith(homeBinExe);
    readWindowsFileIcon.mockClear();

    const aliasIcon = await resolver.resolveForStdioCommand(aliasExe);
    expect(aliasIcon).toBe(makeFakeHostImage("win-shell-alias").toDataURL());
    expect(readWindowsFileIcon).toHaveBeenCalledWith(aliasExe);

    // UNC / device / traversal paths must never touch disk or Shell APIs.
    expect(isSafeWindowsIconPath("\\\\evil.example\\share\\mcp.exe")).toBe(false);
    expect(isSafeWindowsIconPath("\\\\?\\C:\\Windows\\notepad.exe")).toBe(false);
    expect(isSafeWindowsIconPath("C:\\Apps\\..\\Windows\\notepad.exe")).toBe(false);
    expect(isSafeWindowsIconPath("C:\\Program Files\\1Password\\1password-mcp.exe")).toBe(true);
    readWindowsFileIcon.mockClear();
    expect(await resolver.resolveForStdioCommand("\\\\evil.example\\share\\mcp.exe")).toBeUndefined();
    expect(readWindowsFileIcon).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform === "win32")(
    "Linux: resolves .desktop -> XDG hicolor icon for symlinked /opt app binaries and rejects scripted SVGs",
    async () => {
    const xdgData = path.join(tempDir, "xdg-share");
    const desktopDir = path.join(xdgData, "applications");
    const iconDir = path.join(xdgData, "icons", "hicolor", "128x128", "apps");
    const svgDir = path.join(xdgData, "icons", "hicolor", "scalable", "apps");
    const optDir = path.join(tempDir, "opt", "1Password");
    const binDir = path.join(tempDir, "bin");
    mkdirSync(desktopDir, { recursive: true });
    mkdirSync(iconDir, { recursive: true });
    mkdirSync(svgDir, { recursive: true });
    mkdirSync(optDir, { recursive: true });
    mkdirSync(binDir, { recursive: true });

    const realMcp = path.join(optDir, "1password-mcp");
    const realApp = path.join(optDir, "1password");
    writeFileSync(realMcp, "binary");
    writeFileSync(realApp, "binary");
    const symlinkMcp = path.join(binDir, "1password-mcp");
    symlinkSync(realMcp, symlinkMcp);

    writeFileSync(
      path.join(desktopDir, "1password.desktop"),
      `[Desktop Entry]\nType=Application\nName=1Password\nExec=${realApp} %U\nIcon=1password\n`,
    );
    writeFileSync(path.join(iconDir, "1password.png"), makeTinyPng(9, 8, 7));

    // Unsafe SVG with <script> must be rejected; clean SVG accepted.
    writeFileSync(
      path.join(desktopDir, "evil.desktop"),
      `[Desktop Entry]\nType=Application\nExec=/opt/evil/evil-mcp\nIcon=evil\n`,
    );
    writeFileSync(path.join(svgDir, "evil.svg"), "<svg><script>alert(1)</script></svg>");
    writeFileSync(
      path.join(desktopDir, "clean.desktop"),
      `[Desktop Entry]\nType=Application\nExec=/opt/clean/clean-mcp\nIcon=clean\n`,
    );
    writeFileSync(path.join(svgDir, "clean.svg"), '<svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="6"/></svg>');

    const resolver = createLocalMcpAppIconResolver({
      platform: "linux",
      homeDir: tempDir,
      env: { XDG_DATA_HOME: xdgData, XDG_DATA_DIRS: xdgData },
      decodeImage: async (buf) => makeFakeHostImage(`linux:${buf.length}`),
    });

    const icon = await resolver.resolveForStdioCommand(symlinkMcp);
    expect(icon).toMatch(/^data:image\/png;base64,/);

    expect(await resolver.resolveForStdioCommand("/opt/evil/evil-mcp")).toBeUndefined();
    expect(await resolver.resolveForStdioCommand("/opt/clean/clean-mcp")).toMatch(/^data:image\/svg\+xml;base64,/);

    // Self-referencing symlinked wrapper and mutually cyclic wrappers must terminate without hanging,
    // while a real `#!` wrapper pointing to `1password-mcp` still resolves its owning app icon.
    const cycleDir = path.join(tempDir, "cycle");
    mkdirSync(cycleDir, { recursive: true });
    const selfReal = path.join(cycleDir, "self-real");
    const selfLink = path.join(cycleDir, "self-link");
    const wrapperA = path.join(cycleDir, "wrap-a");
    const wrapperB = path.join(cycleDir, "wrap-b");
    const goodWrapper = path.join(cycleDir, "good-wrapper");
    writeFileSync(selfReal, `#!/bin/sh\n# SELF="${selfLink}"\nexec "${selfLink}" "$@"\n`);
    symlinkSync(selfReal, selfLink);
    writeFileSync(wrapperA, `#!/bin/sh\nexec "${wrapperB}" "$@"\n`);
    writeFileSync(wrapperB, `#!/bin/sh\nexec "${wrapperA}" "$@"\n`);
    writeFileSync(goodWrapper, `#!/bin/sh\nexec "${realMcp}" "$@"\n`);
    expect(await resolver.resolveForStdioCommand(selfLink)).toBeUndefined();
    expect(await resolver.resolveForStdioCommand(wrapperA)).toBeUndefined();
    expect(await resolver.resolveForStdioCommand(goodWrapper)).toMatch(/^data:image\/png;base64,/);
  });
});
