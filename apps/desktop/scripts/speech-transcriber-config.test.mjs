import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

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

  it("guards macOS 26 SpeechAnalyzer APIs at runtime and emits fixed error codes", async () => {
    const source = await readDesktopFile("native/speech-transcriber/main.swift");

    expect(source).toContain("import Speech");
    expect(source).toContain("#available(macOS 26.0, *)");
    expect(source).toContain("SpeechAnalyzer");
    expect(source).toContain("DictationTranscriber");
    expect(source).toContain("SpeechTranscriber");
    expect(source).toContain("AssetInventory");
    expect(source).toContain("needs-macos-26");
  });
});
