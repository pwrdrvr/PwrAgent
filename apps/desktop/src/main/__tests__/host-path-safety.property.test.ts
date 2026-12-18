import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  ALLOWED_PWRAGENT_PROFILE_ASSET_SUBDIRS,
  checkHostFilePathSafety,
  hasWindowsAlternateDataStream,
  isAllowedPwrAgentProfileImagePath,
  isPosixVirtualPath,
  isPwrAgentInternalPath,
  isWindowsDeviceNamespacePath,
  isWindowsReservedDevicePath,
  parseNetworkUncPath,
  parseWslUncPath,
} from "../host-path-safety";
import {
  detectRasterImageMimeType,
  isValidImageContentForMimeType,
  isValidSvgContent,
} from "../image-content-validation";

const WINDOWS_RESERVED_STEMS = [
  "CON",
  "PRN",
  "AUX",
  "NUL",
  "CONIN$",
  "CONOUT$",
  "CLOCK$",
  "COM0",
  "COM1",
  "COM2",
  "COM3",
  "COM4",
  "COM5",
  "COM6",
  "COM7",
  "COM8",
  "COM9",
  "COM\u00B9",
  "COM\u00B2",
  "COM\u00B3",
  "LPT0",
  "LPT1",
  "LPT2",
  "LPT3",
  "LPT4",
  "LPT5",
  "LPT6",
  "LPT7",
  "LPT8",
  "LPT9",
  "LPT\u00B9",
  "LPT\u00B2",
  "LPT\u00B3",
] as const;

const WINDOWS_RESERVED_STEM_SET = new Set<string>(WINDOWS_RESERVED_STEMS);
const PATH_SEGMENT = fc.stringMatching(/^[a-zA-Z0-9_-]{1,12}$/);
const SAFE_SEGMENT = PATH_SEGMENT
  .filter((segment) => !WINDOWS_RESERVED_STEM_SET.has(segment.toUpperCase()));

describe("host path safety rules (POSIX and Windows flavors)", () => {
  it("rejects Windows device-namespace paths unconditionally, even if listed as approved roots", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("\\\\?\\", "\\\\.\\", "//?/", "//./", "\\/?\\", "/\\.\\"),
        fc.constantFrom("C:\\work\\a.png", "UNC\\evil\\share\\a.png", "PhysicalDrive0", "pipe\\pwragent"),
        fc.constantFrom("win32" as const, "posix" as const),
        (prefix, tail, platform) => {
          const candidate = `${prefix}${tail}`;
          expect(isWindowsDeviceNamespacePath(candidate, platform)).toBe(true);
          const result = checkHostFilePathSafety(candidate, {
            platform,
            approvedRoots: [candidate, `${prefix}C:\\work`, `${prefix}pipe`],
          });
          expect(result).toMatchObject({ ok: false, reason: "device-namespace" });
        },
      ),
      { numRuns: 60 },
    );

    // Pinned MBT counterexamples: `file://?/...` would otherwise be split into
    // `pathname: "/"` and `search: "?/..."` by WHATWG URL parsing.
    for (const deviceUrl of [
      "file://?/C:/Windows/win.ini",
      "file://?/UNC/evil/share/a.png",
      "file://./pipe/pwragent",
      "file://./PhysicalDrive0",
    ]) {
      for (const platform of ["win32", "posix"] as const) {
        expect(checkHostFilePathSafety(deviceUrl, { platform }), `${platform}: ${deviceUrl}`).toMatchObject({
          ok: false,
          reason: "device-namespace",
        });
      }
    }
  });

  it("rejects every Windows reserved device name across extensions, trailing dots/spaces, case, and path position", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...WINDOWS_RESERVED_STEMS),
        fc.boolean(),
        fc.constantFrom("", ".png", ".md", ".tar.gz", " .png", "..txt"),
        fc.constantFrom("", " ", ".", ". ", "  .."),
        fc.boolean(),
        SAFE_SEGMENT,
        (stem, lower, ext, trailing, asDirectory, extraSegment) => {
          const name = `${lower ? stem.toLowerCase() : stem}${ext}${trailing}`;
          const candidate = asDirectory
            ? `C:\\repo\\${name}\\${extraSegment}.png`
            : `C:\\repo\\${extraSegment}\\${name}`;
          expect(isWindowsReservedDevicePath(candidate, "win32")).toBe(true);
          expect(checkHostFilePathSafety(candidate, { platform: "win32" })).toMatchObject({
            ok: false,
            reason: "windows-reserved-device",
          });
        },
      ),
      { numRuns: 100 },
    );
  });

  it("rejects NTFS alternate data streams on Windows and allows ordinary lookalike filenames", () => {
    for (const adsPath of [
      "C:\\repo\\notes.md:hidden",
      "C:\\repo\\secret.env:fake.png",
      "C:\\repo\\image.png:$DATA",
      "C:\\repo\\NUL:stream",
      "C:\\repo\\dir:stream\\file.png",
      "C:relative.png",
    ]) {
      expect(hasWindowsAlternateDataStream(adsPath, "win32"), adsPath).toBe(true);
      expect(checkHostFilePathSafety(adsPath, { platform: "win32" }), adsPath).toMatchObject({
        ok: false,
        reason: "windows-alternate-data-stream",
      });
    }

    // Pinned MBT counterexample: ADS colon inside a UNC share segment must still
    // be rejected even when the share appears in `approvedRoots`.
    expect(hasWindowsAlternateDataStream("\\\\server\\share:ads\\file.png", "win32")).toBe(true);
    expect(
      checkHostFilePathSafety("\\\\server\\share:ads\\file.png", {
        platform: "win32",
        approvedRoots: ["\\\\server\\share:ads"],
      }),
    ).toMatchObject({ ok: false, reason: "windows-alternate-data-stream" });

    for (const ordinary of [
      "C:\\repo\\console.png",
      "C:\\repo\\null.ts",
      "C:\\repo\\com10.png",
      "C:\\repo\\lpt10.md",
      "C:\\repo\\auxiliary.json",
      "C:\\repo\\.nul",
    ]) {
      expect(checkHostFilePathSafety(ordinary, { platform: "win32" }), ordinary).toEqual({ ok: true });
    }

    // POSIX allows ordinary filenames that happen to match DOS device names.
    for (const posixName of ["/repo/con.ts", "/repo/nul.png", "/repo/aux.md", "/repo/com1.txt"]) {
      expect(checkHostFilePathSafety(posixName, { platform: "posix" }), posixName).toEqual({ ok: true });
    }
  });

  it("rejects unapproved network/UNC shares and file://host/share URLs before OS access, and allows only explicitly approved share roots", () => {
    fc.assert(
      fc.property(
        PATH_SEGMENT,
        PATH_SEGMENT,
        SAFE_SEGMENT,
        SAFE_SEGMENT,
        fc.constantFrom("\\\\", "//"),
        (server, share, dir, file, slashes) => {
          fc.pre(server.toLowerCase() !== "wsl.localhost" && server.toLowerCase() !== "wsl$");
          const sep = slashes === "\\\\" ? "\\" : "/";
          const candidate = `${slashes}${server}${sep}${share}${sep}${dir}${sep}${file}.png`;
          const approvedRoot = `\\\\${server.toUpperCase()}\\${share.toLowerCase()}\\${dir}`;
          const differentShare = `\\\\${server}\\other-${share}\\${dir}`;

          expect(parseNetworkUncPath(candidate, "win32")).toBeDefined();
          // Rejected without matching approved root (on both Windows and POSIX).
          expect(checkHostFilePathSafety(candidate, { platform: "win32" })).toMatchObject({
            ok: false,
            reason: "network-share",
          });
          expect(checkHostFilePathSafety(candidate, { platform: "posix" })).toMatchObject({
            ok: false,
            reason: "network-share",
          });
          expect(
            checkHostFilePathSafety(candidate, { platform: "win32", approvedRoots: [differentShare] }),
          ).toMatchObject({ ok: false, reason: "network-share" });

          // Allowed only when lexically inside an approved root on the same share.
          expect(
            checkHostFilePathSafety(candidate, { platform: "win32", approvedRoots: [approvedRoot] }),
          ).toEqual({ ok: true });

          // Traversal out of the approved root on the same share is rejected.
          const escaped = `\\\\${server}\\${share}\\${dir}\\..\\other\\${file}.png`;
          expect(
            checkHostFilePathSafety(escaped, { platform: "win32", approvedRoots: [approvedRoot] }),
          ).toMatchObject({ ok: false, reason: "network-share" });
        },
      ),
      { numRuns: 60 },
    );

    // file://host/share URLs are blocked unless inside an approved share root.
    expect(
      checkHostFilePathSafety("file://evil.example/share/shot.png", { platform: "win32" }),
    ).toMatchObject({ ok: false, reason: "network-share" });
    expect(
      checkHostFilePathSafety("file://evil.example/share/shot.png", { platform: "posix" }),
    ).toMatchObject({ ok: false, reason: "network-share" });
    expect(
      checkHostFilePathSafety("file://fileserver/team/repo/shot.png", {
        platform: "win32",
        approvedRoots: ["\\\\fileserver\\team\\repo"],
      }),
    ).toEqual({ ok: true });
  });

  it("rejects an SMB path when only a similarly named share is approved", () => {
    expect(
      checkHostFilePathSafety("\\\\a\\other-share\\a\\A.png", {
        platform: "win32",
        approvedRoots: ["\\\\a\\other-other-share\\a"],
      }),
    ).toMatchObject({ ok: false, reason: "network-share" });
  });

  it("handles WSL UNC paths explicitly without misclassifying them as SMB shares or waking unapproved distros", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("wsl.localhost", "wsl$", "WSL.LOCALHOST", "WSL$"),
        PATH_SEGMENT,
        SAFE_SEGMENT,
        SAFE_SEGMENT,
        (wslHost, distro, folder, file) => {
          const candidate = `\\\\${wslHost}\\${distro}\\home\\${folder}\\${file}.md`;
          const approvedRoot = `\\\\wsl.localhost\\${distro.toUpperCase()}\\home\\${folder}`;
          const otherDistroRoot = `\\\\wsl.localhost\\other-${distro}\\home\\${folder}`;

          expect(parseWslUncPath(candidate)?.distro).toBe(distro);
          expect(parseNetworkUncPath(candidate, "win32")).toBeUndefined();

          expect(checkHostFilePathSafety(candidate, { platform: "win32" })).toMatchObject({
            ok: false,
            reason: "wsl-unc-unapproved",
          });
          expect(
            checkHostFilePathSafety(candidate, { platform: "win32", approvedRoots: [otherDistroRoot] }),
          ).toMatchObject({ ok: false, reason: "wsl-unc-unapproved" });
          expect(
            checkHostFilePathSafety(candidate, { platform: "win32", approvedRoots: [approvedRoot] }),
          ).toEqual({ ok: true });

          // Virtual Linux paths inside an approved WSL distro stay blocked.
          for (const virtualTail of ["dev\\fd\\3", "proc\\self\\environ", "sys\\class\\net"]) {
            expect(
              checkHostFilePathSafety(`\\\\${wslHost}\\${distro}\\${virtualTail}`, {
                platform: "win32",
                approvedRoots: [`\\\\wsl.localhost\\${distro}\\`],
              }),
            ).toMatchObject({ ok: false, reason: "posix-virtual-path" });
          }
        },
      ),
      { numRuns: 50 },
    );

    expect(
      checkHostFilePathSafety("file://wsl.localhost/Ubuntu/home/dev/readme.md", { platform: "win32" }),
    ).toMatchObject({ ok: false, reason: "wsl-unc-unapproved" });
  });

  it.each([
    { component: "SMB server", approvedRoot: "\\\\con\\team\\repo" },
    { component: "SMB share", approvedRoot: "\\\\server\\com1\\repo" },
    { component: "WSL distro", approvedRoot: "\\\\wsl.localhost\\NuL\\home\\dev" },
  ])("allows an approved UNC path with a reserved-looking $component name", ({ approvedRoot }) => {
    expect(
      checkHostFilePathSafety(`${approvedRoot}\\readme.md`, {
        platform: "win32",
        approvedRoots: [approvedRoot],
      }),
    ).toEqual({ ok: true });
  });

  it("rejects a Windows reserved device name inside an approved WSL UNC root", () => {
    expect(
      checkHostFilePathSafety("\\\\wsl.localhost\\a\\home\\a\\con.md", {
        platform: "win32",
        approvedRoots: ["\\\\wsl.localhost\\a\\home\\a"],
      }),
    ).toMatchObject({ ok: false, reason: "windows-reserved-device" });
  });

  it("rejects POSIX device and virtual filesystem paths including /dev/fd, case variants, and traversals", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("dev", "proc", "sys", "DEV", "Proc", "SYS"),
        fc.constantFrom("fd/3", "zero", "null", "tty", "self/environ", "1/fd/4", "class/dmi/id"),
        (root, tail) => {
          const direct = `/${root}/${tail}`;
          const traversed = `/tmp/work/../..//${root}/${tail}`;
          expect(isPosixVirtualPath(direct, "posix")).toBe(true);
          expect(isPosixVirtualPath(traversed, "posix")).toBe(true);
          expect(checkHostFilePathSafety(direct, { platform: "posix" })).toMatchObject({
            ok: false,
            reason: "posix-virtual-path",
          });
          expect(checkHostFilePathSafety(traversed, { platform: "posix" })).toMatchObject({
            ok: false,
            reason: "posix-virtual-path",
          });
        },
      ),
      { numRuns: 50 },
    );
  });

  it("blocks PwrAgent internal state, DBs, secrets, and configs while preserving workspaces and designated asset subdirs", () => {
    const posixOptions = {
      platform: "posix" as const,
      env: { PWRAGENT_HOME: "/custom/pwragent" } as NodeJS.ProcessEnv,
      homeDir: "/Users/alice",
    };
    const winOptions = {
      platform: "win32" as const,
      env: { PWRAGENT_HOME: "C:\\Users\\alice\\.pwragent" } as NodeJS.ProcessEnv,
      homeDir: "C:\\Users\\alice",
    };

    const internalRelativePaths = [
      "profiles.toml",
      "keybindings.json",
      "host-id",
      ".bootstrap/config.toml",
      ".bootstrap/state/state.db",
      "profiles/default/config.toml",
      "profiles/default/rbac-policy.json",
      "profiles/default/evil.png",
      "profiles/default/state/state.db",
      "profiles/default/state/state.db-wal",
      "profiles/default/state/state.db-shm",
      "profiles/default/state/headless-secret.key",
      "profiles/default/state/headless/rpc.sock",
      "profiles/default/state/messaging-connections/slack.db",
      "profiles/default/state/mcp-connection-broker.json",
      "profiles/default/state/acp-rollouts/session.jsonl",
      "profiles/default/state/agent-memory/notes.md",
      "profiles/default/state/diagnostics/trace.png",
      "runtime/machine-cpu-budgets/default.json",
    ];

    for (const rel of internalRelativePaths) {
      const posixPath = `/custom/pwragent/${rel}`;
      const winPath = `C:\\Users\\alice\\.pwragent\\${rel.replace(/\//g, "\\")}`;
      expect(isPwrAgentInternalPath(posixPath, posixOptions), posixPath).toBe(true);
      expect(
        isPwrAgentInternalPath(posixPath, { ...posixOptions, allowProfileAssetSubdirectories: true }),
        posixPath,
      ).toBe(true);
      expect(isAllowedPwrAgentProfileImagePath(posixPath, posixOptions), posixPath).toBe(false);
      expect(isPwrAgentInternalPath(winPath, winOptions), winPath).toBe(true);
      expect(
        isPwrAgentInternalPath(winPath, { ...winOptions, allowProfileAssetSubdirectories: true }),
        winPath,
      ).toBe(true);
      expect(isAllowedPwrAgentProfileImagePath(winPath, winOptions), winPath).toBe(false);
    }

    // Designated profile asset subdirectories: blocked for generic previews, allowed for image/asset readers.
    for (const subdir of ALLOWED_PWRAGENT_PROFILE_ASSET_SUBDIRS) {
      const posixAsset = `/custom/pwragent/profiles/dev/state/${subdir}/codex/shot.png`;
      const winAsset = `C:\\Users\\alice\\.pwragent\\profiles\\dev\\state\\${subdir}\\codex\\shot.png`;
      expect(isPwrAgentInternalPath(posixAsset, posixOptions), posixAsset).toBe(true);
      expect(
        isPwrAgentInternalPath(posixAsset, { ...posixOptions, allowProfileAssetSubdirectories: true }),
        posixAsset,
      ).toBe(false);
      expect(isAllowedPwrAgentProfileImagePath(posixAsset, posixOptions), posixAsset).toBe(true);
      expect(isPwrAgentInternalPath(winAsset, winOptions), winAsset).toBe(true);
      expect(
        isPwrAgentInternalPath(winAsset, { ...winOptions, allowProfileAssetSubdirectories: true }),
        winAsset,
      ).toBe(false);
      expect(isAllowedPwrAgentProfileImagePath(winAsset, winOptions), winAsset).toBe(true);
    }

    // User worktrees, scratch projects, and repo-local `.pwragent/` documents
    // (e.g. `.pwragent/FACTORY.md` and `.pwragent/workflows/<name>.md`) remain readable.
    for (const rel of [
      "worktrees/mxdyi44r/PwrAgnt/README.md",
      "worktrees/mxdyi44r/PwrAgnt/.pwragent/FACTORY.md",
      "worktrees/mxdyi44r/PwrAgnt/.pwragent/workflows/release.md",
      "projects/scratch/notes.md",
      "profiles/dev/worktrees/wt-1/shot.png",
      "profiles/dev/projects/demo/index.html",
    ]) {
      const posixWork = `/Users/alice/.pwragent/${rel}`;
      const winWork = `C:\\Users\\alice\\.pwragent\\${rel.replace(/\//g, "\\")}`;
      expect(checkHostFilePathSafety(posixWork, posixOptions), posixWork).toEqual({ ok: true });
      expect(checkHostFilePathSafety(winWork, winOptions), winWork).toEqual({ ok: true });
    }
    for (const repoDoc of [
      "/Users/alice/code/my-repo/.pwragent/FACTORY.md",
      "/Users/alice/code/my-repo/.pwragent/workflows/deploy.md",
    ]) {
      expect(checkHostFilePathSafety(repoDoc, posixOptions), repoDoc).toEqual({ ok: true });
    }
    for (const repoDocWin of [
      "C:\\code\\my-repo\\.pwragent\\FACTORY.md",
      "C:\\code\\my-repo\\.pwragent\\workflows\\deploy.md",
    ]) {
      expect(checkHostFilePathSafety(repoDocWin, winOptions), repoDocWin).toEqual({ ok: true });
    }
    // Other users' or WSL home `.pwragent` internal entries remain blocked by the structural fallback.
    for (const otherHomeInternal of [
      "/Users/bob/.pwragent/profiles/default/state/state.db",
      "/Users/bob/.pwragent/profiles.toml",
      "/Users/bob/.pwragent/.bootstrap/config.toml",
      "/Users/bob/.pwragent/runtime/machine-cpu-budgets/default.json",
      "/Users/bob/.pwragent/host-id",
      "/custom/pwragent/FACTORY.md",
    ]) {
      expect(checkHostFilePathSafety(otherHomeInternal, posixOptions), otherHomeInternal).toMatchObject({
        ok: false,
        reason: "pwragent-internal",
      });
    }

    // Pinned MBT counterexamples: Win32 trailing dots/spaces on `.pwragent` or
    // internal segments, and dotfiles placed directly under `worktrees/` or `projects/`.
    for (const evasiveWinPath of [
      "C:\\Users\\alice\\.pwragent.\\profiles\\dev\\state\\state.db",
      "C:\\Users\\alice\\.pwragent \\profiles\\dev\\state\\state.db",
      "C:\\Users\\alice\\.pwragent\\profiles.\\dev\\config.toml",
      "C:\\Users\\alice\\.pwragent\\worktrees\\.secret-metadata.json",
      "C:\\Users\\alice\\.pwragent\\projects\\.internal.json",
    ]) {
      expect(checkHostFilePathSafety(evasiveWinPath, winOptions), evasiveWinPath).toMatchObject({
        ok: false,
        reason: "pwragent-internal",
      });
    }
  });
});

describe("image content magic-byte validation", () => {
  const validSamples: ReadonlyArray<[mimeType: string, bytes: Buffer]> = [
    ["image/png", Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d])],
    ["image/jpeg", Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])],
    ["image/gif", Buffer.from("GIF87a\x01\x00\x01\x00", "latin1")],
    ["image/gif", Buffer.from("GIF89a\x01\x00\x01\x00", "latin1")],
    ["image/webp", Buffer.concat([Buffer.from("RIFF"), Buffer.from([12, 0, 0, 0]), Buffer.from("WEBP")])],
    ["image/bmp", Buffer.from([0x42, 0x4d, 0x36, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x36, 0x00, 0x00, 0x00])],
    ["image/avif", Buffer.concat([Buffer.from([0, 0, 0, 20]), Buffer.from("ftypavif"), Buffer.from([0, 0, 0, 0]), Buffer.from("mif1")])],
    ["image/avif", Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from("ftypmif1"), Buffer.from([0, 0, 0, 0]), Buffer.from("miafavif")])],
  ];

  it("accepts valid headers for PNG, JPEG, GIF, WebP, BMP, AVIF, and rejects cross-format mismatches", () => {
    for (const [mimeType, bytes] of validSamples) {
      expect(detectRasterImageMimeType(bytes), mimeType).toBe(mimeType);
      expect(isValidImageContentForMimeType(bytes, mimeType), mimeType).toBe(true);
      const otherMime = mimeType === "image/png" ? "image/jpeg" : "image/png";
      expect(isValidImageContentForMimeType(bytes, otherMime), `${mimeType} as ${otherMime}`).toBe(false);
    }
  });

  it("validates SVG markup while rejecting binary, SQLite, and plain-text disguises", () => {
    for (const validSvg of [
      '<svg xmlns="http://www.w3.org/2000/svg"/>',
      '\uFEFF<?xml version="1.0" encoding="UTF-8"?>\n<!-- note -->\n<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">\n<svg viewBox="0 0 1 1"></svg>',
      "  \n <SVG width='10' height='10'></SVG>",
    ]) {
      expect(isValidSvgContent(Buffer.from(validSvg, "utf8")), validSvg).toBe(true);
      expect(isValidImageContentForMimeType(Buffer.from(validSvg, "utf8"), "image/svg+xml")).toBe(true);
    }

    for (const disguised of [
      Buffer.from("SQLite format 3\0hidden"),
      Buffer.from("SECRET_API_KEY=sk-12345\n"),
      Buffer.from("<html><body><svg></svg></body></html>"),
      Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'>\0</svg>"),
      Buffer.from("<svg"),
      Buffer.from("<svg   "),
      Buffer.from("<svg/"),
      Buffer.from("BM plain text that starts with BM but is not a bitmap"),
      // Pinned MBT counterexamples: AVIF boxSize=1 shifts major_brand to offset 16
      // (putting 64-bit largesize at offset 8), and boxSize=12 omits minor_version.
      Buffer.concat([
        Buffer.from([0, 0, 0, 1]),
        Buffer.from("ftypavif"),
        Buffer.from([0, 0, 0, 24]),
        Buffer.from("mp41"),
        Buffer.from([0, 0, 0, 0]),
      ]),
      Buffer.concat([Buffer.from([0, 0, 0, 12]), Buffer.from("ftypavif")]),
      Buffer.alloc(0),
    ]) {
      expect(isValidSvgContent(disguised)).toBe(false);
      expect(detectRasterImageMimeType(disguised)).toBeUndefined();
    }
  });

  it("rejects arbitrary non-magic payloads for every raster format", () => {
    const rasterMimes = [
      "image/png",
      "image/jpeg",
      "image/gif",
      "image/webp",
      "image/bmp",
      "image/avif",
    ] as const;
    fc.assert(
      fc.property(
        fc.uint8Array({ minLength: 0, maxLength: 48 }),
        (bytes) => {
          const detected = detectRasterImageMimeType(bytes);
          for (const mime of rasterMimes) {
            expect(isValidImageContentForMimeType(bytes, mime)).toBe(detected === mime);
          }
        },
      ),
      { numRuns: 100 },
    );
  });
});
