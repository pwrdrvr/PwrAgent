import { describe, expect, it } from "vitest";
import { managedEmbeddingAvailable } from "../embeddings/managed-embedding-manifest";

describe("managed embedding native support matrix", () => {
  it.each([
    ["darwin", "arm64", undefined, true],
    ["darwin", "x64", undefined, false],
    ["win32", "x64", undefined, true],
    ["win32", "arm64", undefined, false],
    ["linux", "x64", "2.39", true],
    ["linux", "x64", "2.34", true],
    ["linux", "x64", "2.33", false],
    ["linux", "x64", undefined, false],
    ["linux", "arm64", "2.39", false],
    ["freebsd", "x64", undefined, false],
  ] as const)("offers the download on %s %s (glibc %s) only with a supported pin", (os, arch, libc, supported) => {
    expect(managedEmbeddingAvailable(os, arch, libc)).toBe(supported);
  });
});
