import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import {
  buildSpeechTranscriber,
  hasExactSlices,
  runSpeechTranscriberCli,
} from "./build-speech-transcriber.mjs";

const desktopRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const readDesktopFile = (path) =>
  readFile(resolve(desktopRoot, path), "utf8");

describe("macOS Apple speech transcriber packaging", () => {
  it("bundles the helper as a macOS extraResource", async () => {
    const builderConfig = await readDesktopFile("electron-builder.yml");

    expect(builderConfig).toContain("from: build/native/speech-transcriber");
    expect(builderConfig).toContain("to: PwrAgentSpeechTranscriber");
  });

  it("builds a universal weak-linked binary with ad-hoc signing", async () => {
    const buildScript = await readDesktopFile("scripts/build-speech-transcriber.mjs");

    expect(buildScript).toContain("swiftc");
    expect(buildScript).toContain("apple-macos13.0");
    expect(buildScript).toContain("\"arm64\"");
    expect(buildScript).toContain("\"x86_64\"");
    expect(buildScript).toContain("lipo");
    expect(buildScript).toContain("codesign");
  });

  it("requires exact lipo slice equality so single-arch builds do not reuse a universal binary", () => {
    const fakeUniversal = () => ({ status: 0, stdout: "x86_64 arm64\n" });
    const fakeArm64 = () => ({ status: 0, stdout: "arm64\n" });
    const fakeX64 = () => ({ status: 0, stdout: "x86_64\n" });

    expect(hasExactSlices("/fixture/bin", "universal", fakeUniversal)).toBe(true);
    expect(hasExactSlices("/fixture/bin", "arm64", fakeUniversal)).toBe(false);
    expect(hasExactSlices("/fixture/bin", "x64", fakeUniversal)).toBe(false);
    expect(hasExactSlices("/fixture/bin", "arm64", fakeArm64)).toBe(true);
    expect(hasExactSlices("/fixture/bin", "universal", fakeArm64)).toBe(false);
    expect(hasExactSlices("/fixture/bin", "x64", fakeX64)).toBe(true);
  });

  it.each(["15.5", "25.9"])("skips the helper only for unpackaged builds on macOS SDK %s", (sdkVersion) => {
    const dir = mkdtempSync(join(tmpdir(), "pwragent-speech-sdk-"));
    const sourcePath = join(dir, "main.swift");
    const outputPath = join(dir, "speech-transcriber");
    const warnings = [];
    const commands = [];
    writeFileSync(sourcePath, "// fixture\n");
    writeFileSync(outputPath, "cached helper");
    const options = {
      platform: "darwin",
      macArch: "arm64",
      sourcePath,
      outputPath,
      spawnSync: (cmd, args) => {
        commands.push([cmd, ...args]);
        if (args.includes("--show-sdk-version")) return { status: 0, stdout: `${sdkVersion}\n` };
        return { status: 0, stdout: "arm64\n" };
      },
      warn: (message) => warnings.push(message),
    };
    const sdkProbe = ["xcrun", "--sdk", "macosx", "--show-sdk-version"];
    const requirement = `requires the macOS 26 SDK or later (selected SDK: ${sdkVersion})`;
    try {
      expect(() => buildSpeechTranscriber(options)).toThrow(requirement);
      expect(existsSync(outputPath)).toBe(true);
      expect(buildSpeechTranscriber({ ...options, allowOldSdk: true })).toBe(0);
      expect(existsSync(outputPath)).toBe(false);
      expect(warnings).toEqual([expect.stringContaining(`${requirement}; skipping helper build`)]);
      expect(commands).toEqual([sdkProbe, sdkProbe]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not leave an unsigned output binary behind when ad-hoc codesign fails", () => {
    const dir = mkdtempSync(join(tmpdir(), "pwragent-speech-build-"));
    const sourcePath = join(dir, "main.swift");
    const outputPath = join(dir, "speech-transcriber");
    writeFileSync(sourcePath, "// fixture\n");
    const built = `[build-speech-transcriber] arm64 binary → ${outputPath}`;
    const log = console.log.bind(console);
    const progress = vi.spyOn(console, "log").mockImplementation((...args) => {
      if (args.length === 1 && args[0] === built) return;
      log(...args);
    });
    try {
      let signShouldFail = true;
      let compileCalls = 0;
      const fakeSpawn = (cmd, args) => {
        if (cmd === "xcrun" && args[2] === "--show-sdk-version") {
          return { status: 0, stdout: "26.0\n" };
        }
        if (cmd === "xcrun" && args[2] === "swiftc") {
          compileCalls++;
          const outIdx = args.indexOf("-o");
          writeFileSync(args[outIdx + 1], "fake-macho");
          return { status: 0 };
        }
        if (cmd === "codesign" && args[0] === "--sign") {
          return { status: signShouldFail ? 1 : 0 };
        }
        if (cmd === "codesign" && args[0] === "--verify") {
          return { status: 0 };
        }
        if (cmd === "lipo" && args[0] === "-archs") {
          return { status: 0, stdout: "arm64\n" };
        }
        return { status: 1 };
      };

      expect(() =>
        buildSpeechTranscriber({
          platform: "darwin",
          macArch: "arm64",
          sourcePath,
          outputPath,
          spawnSync: fakeSpawn,
          allowOldSdk: true,
        }),
      ).toThrow("ad-hoc signing failed");
      expect(existsSync(outputPath)).toBe(false);
      expect(progress).not.toHaveBeenCalled();

      // Next build retries cleanly and promotes only after codesign succeeds.
      signShouldFail = false;
      expect(
        buildSpeechTranscriber({
          platform: "darwin",
          macArch: "arm64",
          sourcePath,
          outputPath,
          spawnSync: fakeSpawn,
        }),
      ).toBe(0);
      expect(compileCalls).toBe(2);
      expect(existsSync(outputPath)).toBe(true);
      expect(progress.mock.calls).toEqual([[built]]);
    } finally {
      progress.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("guards macOS 26 SpeechAnalyzer APIs, fails mid-session errors immediately, and verifies asset installs", async () => {
    const source = await readDesktopFile("native/speech-transcriber/main.swift");

    expect(source).toContain("import Speech");
    expect(source).toContain("#available(macOS 26.0, *)");
    expect(source).toContain("SpeechAnalyzer");
    expect(source).toContain("DictationTranscriber");
    expect(source).toContain("SpeechTranscriber");
    expect(source).toContain("AssetInventory");
    expect(source).toContain("needs-macos-26");
    expect(source).toContain("if initialStatus == .unsupported");
    expect(source).toContain("guard finalStatus == .installed else");
    expect(source).toContain("Propagate mid-session recognizer errors immediately");
  });
});

// Development builds the helper on every launch; a missing Swift toolchain
// leaves Apple on-device Speech unavailable but must not block the app.
describe("speech transcriber build command", () => {
  const failingBuild = () => {
    throw new Error("swiftc not found");
  };

  it("warns and succeeds when an optional build fails", () => {
    const warnings = [];
    expect(runSpeechTranscriberCli(["--optional"], failingBuild, (message) => warnings.push(message))).toBe(0);
    expect(warnings).toEqual(["Apple on-device Speech is unavailable: swiftc not found"]);
  });

  it("fails a required build", () => {
    expect(() => runSpeechTranscriberCli([], failingBuild, () => {})).toThrow("swiftc not found");
  });
});
