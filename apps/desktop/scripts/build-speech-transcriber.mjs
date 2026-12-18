#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const scriptPath = fileURLToPath(import.meta.url);
const desktopRoot = resolve(dirname(scriptPath), "..");
const sourcePath = join(desktopRoot, "native", "speech-transcriber", "main.swift");
const outputDir = join(desktopRoot, "build", "native");
const outputPath = join(outputDir, "speech-transcriber");
const macSdkArgs = ["--sdk", "macosx"];
const minimumSdkMajor = 26;

export function expectedSlicesForMacArch(macArch) {
  if (macArch === "universal") return ["arm64", "x86_64"];
  if (macArch === "x64") return ["x86_64"];
  if (macArch === "arm64") return ["arm64"];
  throw new Error("PWRAGENT_MAC_ARCH must be universal, x64 or arm64");
}

export function hasExactSlices(binaryPath, macArch, run = spawnSync) {
  const expected = [...expectedSlicesForMacArch(macArch)].sort();
  const probe = run("lipo", ["-archs", binaryPath], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  if (probe.status !== 0) return false;
  const actual = (probe.stdout ?? "")
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .sort();
  return actual.length === expected.length
    && actual.every((arch, index) => arch === expected[index]);
}

function hasValidCodeSignature(binaryPath, run = spawnSync) {
  const probe = run("codesign", ["--verify", "--strict", binaryPath], {
    stdio: "ignore",
  });
  return probe.status === 0;
}

export function buildSpeechTranscriber(options = {}) {
  const run = options.spawnSync ?? spawnSync;
  if ((options.platform ?? process.platform) !== "darwin") {
    console.log("[build-speech-transcriber] non-macOS platform — skipping");
    return 0;
  }

  const macArch = options.macArch
    ?? process.env.PWRAGENT_MAC_ARCH
    ?? (process.arch === "arm64" ? "arm64" : "x64");
  const arches = expectedSlicesForMacArch(macArch);
  const targetOutput = options.outputPath ?? outputPath;
  const targetSource = options.sourcePath ?? sourcePath;

  const sdk = run("xcrun", [...macSdkArgs, "--show-sdk-version"], { encoding: "utf8" });
  const sdkVersion = sdk.stdout?.trim() ?? "";
  const sdkMajor = /^(\d+)(?:\.\d+)*$/.exec(sdkVersion)?.[1];
  if (sdk.status !== 0 || sdkMajor === undefined) {
    const detail = sdk.error?.message || sdk.stderr?.trim() || "no valid SDK version returned";
    throw new Error(`[build-speech-transcriber] could not determine the macOS SDK version: ${detail}`);
  }
  if (Number(sdkMajor) < minimumSdkMajor) {
    const requirement = `Apple on-device Speech requires the macOS ${minimumSdkMajor} SDK or later (selected SDK: ${sdkVersion})`;
    if (!options.allowOldSdk) throw new Error(`[build-speech-transcriber] ${requirement}`);
    // Clear any previous helper so the unpackaged app reports Speech as unavailable.
    rmSync(targetOutput, { force: true });
    const warn = options.warn ?? console.warn;
    warn(`[build-speech-transcriber] ${requirement}; skipping helper build`);
    return 0;
  }

  mkdirSync(dirname(targetOutput), { recursive: true });

  const sourceMtime = statSync(targetSource).mtimeMs;
  if (
    existsSync(targetOutput)
    && statSync(targetOutput).mtimeMs >= sourceMtime
    && hasExactSlices(targetOutput, macArch, run)
    && hasValidCodeSignature(targetOutput, run)
  ) {
    console.log(`[build-speech-transcriber] ${macArch} binary up to date`);
    return 0;
  }

  const stagedPath = `${targetOutput}.tmp-${process.pid}`;
  const slices = [];
  let promoted = false;
  try {
    rmSync(stagedPath, { force: true });
    if (arches.length === 1) {
      const compile = run(
        "xcrun",
        [
          ...macSdkArgs,
          "swiftc",
          "-O",
          "-target",
          `${arches[0]}-apple-macos13.0`,
          "-o",
          stagedPath,
          targetSource,
        ],
        { stdio: "inherit" },
      );
      if (compile.status !== 0 || !existsSync(stagedPath)) {
        throw new Error(
          `[build-speech-transcriber] compilation (${arches[0]}) failed (exit ${compile.status})`,
        );
      }
    } else {
      for (const arch of arches) {
        const slice = `${stagedPath}.${arch}`;
        slices.push(slice);
        const compile = run(
          "xcrun",
          [
            ...macSdkArgs,
            "swiftc",
            "-O",
            "-target",
            `${arch}-apple-macos13.0`,
            "-o",
            slice,
            targetSource,
          ],
          { stdio: "inherit" },
        );
        if (compile.status !== 0 || !existsSync(slice)) {
          throw new Error(
            `[build-speech-transcriber] compilation (${arch}) failed (exit ${compile.status})`,
          );
        }
      }
      const lipo = run(
        "lipo",
        ["-create", ...slices, "-output", stagedPath],
        { stdio: "inherit" },
      );
      if (lipo.status !== 0 || !existsSync(stagedPath)) {
        throw new Error(
          `[build-speech-transcriber] lipo failed (exit ${lipo.status})`,
        );
      }
    }

    const sign = run(
      "codesign",
      ["--sign", "-", "--force", "--options", "runtime", stagedPath],
      { stdio: "inherit" },
    );
    if (sign.status !== 0) {
      throw new Error(
        `[build-speech-transcriber] ad-hoc signing failed (exit ${sign.status})`,
      );
    }

    renameSync(stagedPath, targetOutput);
    promoted = true;
  } finally {
    for (const slice of slices) {
      rmSync(slice, { force: true });
    }
    if (!promoted) {
      rmSync(stagedPath, { force: true });
    }
  }

  console.log(`[build-speech-transcriber] ${macArch} binary → ${targetOutput}`);
  return 0;
}

export function runSpeechTranscriberCli(argv, build = buildSpeechTranscriber, warn = console.warn) {
  const optional = argv.includes("--optional");
  try {
    return build({ allowOldSdk: optional, warn });
  } catch (error) {
    if (!optional) throw error;
    // Settings reports Apple on-device Speech as unavailable without the
    // helper; a missing Swift toolchain must not block development.
    warn(`Apple on-device Speech is unavailable: ${error.message}`);
    return 0;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === scriptPath) {
  process.exitCode = runSpeechTranscriberCli(process.argv.slice(2));
}
