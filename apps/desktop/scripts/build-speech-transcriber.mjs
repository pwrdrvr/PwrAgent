#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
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

function hasRequiredSlices(binaryPath, macArch) {
  const expected = macArch === "universal"
    ? ["arm64", "x86_64"]
    : [macArch === "x64" ? "x86_64" : "arm64"];
  const probe = spawnSync("lipo", [binaryPath, "-verify_arch", ...expected], {
    stdio: "ignore",
  });
  return probe.status === 0;
}

export function buildSpeechTranscriber(options = {}) {
  if ((options.platform ?? process.platform) !== "darwin") {
    console.log("[build-speech-transcriber] non-macOS platform — skipping");
    return 0;
  }

  const macArch = options.macArch
    ?? process.env.PWRAGENT_MAC_ARCH
    ?? (process.arch === "arm64" ? "arm64" : "x64");
  if (!["universal", "x64", "arm64"].includes(macArch)) {
    throw new Error("PWRAGENT_MAC_ARCH must be universal, x64 or arm64");
  }

  mkdirSync(outputDir, { recursive: true });

  const sourceMtime = statSync(sourcePath).mtimeMs;
  if (
    existsSync(outputPath)
    && statSync(outputPath).mtimeMs >= sourceMtime
    && hasRequiredSlices(outputPath, macArch)
  ) {
    console.log(`[build-speech-transcriber] ${macArch} binary up to date`);
    return 0;
  }

  const arches = macArch === "universal"
    ? ["arm64", "x86_64"]
    : [macArch === "x64" ? "x86_64" : "arm64"];

  if (arches.length === 1) {
    const compile = spawnSync(
      "xcrun",
      [
        "swiftc",
        "-O",
        "-target",
        `${arches[0]}-apple-macos13.0`,
        "-o",
        outputPath,
        sourcePath,
      ],
      { stdio: "inherit" },
    );
    if (compile.status !== 0 || !existsSync(outputPath)) {
      throw new Error(
        `[build-speech-transcriber] compilation (${arches[0]}) failed (exit ${compile.status})`,
      );
    }
  } else {
    const slices = [];
    try {
      for (const arch of arches) {
        const slice = `${outputPath}.${arch}`;
        const compile = spawnSync(
          "xcrun",
          [
            "swiftc",
            "-O",
            "-target",
            `${arch}-apple-macos13.0`,
            "-o",
            slice,
            sourcePath,
          ],
          { stdio: "inherit" },
        );
        if (compile.status !== 0 || !existsSync(slice)) {
          throw new Error(
            `[build-speech-transcriber] compilation (${arch}) failed (exit ${compile.status})`,
          );
        }
        slices.push(slice);
      }
      const lipo = spawnSync(
        "lipo",
        ["-create", ...slices, "-output", outputPath],
        { stdio: "inherit" },
      );
      if (lipo.status !== 0 || !existsSync(outputPath)) {
        throw new Error(
          `[build-speech-transcriber] lipo failed (exit ${lipo.status})`,
        );
      }
    } finally {
      for (const slice of slices) {
        rmSync(slice, { force: true });
      }
    }
  }

  const sign = spawnSync(
    "codesign",
    ["--sign", "-", "--force", "--options", "runtime", outputPath],
    { stdio: "inherit" },
  );
  if (sign.status !== 0) {
    throw new Error(
      `[build-speech-transcriber] ad-hoc signing failed (exit ${sign.status})`,
    );
  }

  console.log(`[build-speech-transcriber] ${macArch} binary → ${outputPath}`);
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === scriptPath) {
  process.exitCode = buildSpeechTranscriber();
}
