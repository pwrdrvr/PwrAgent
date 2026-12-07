import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  abbreviateHomePath,
  formatFilesystemPath,
  formatPathRelativeToDirectories,
  formatThreadFilePath,
  threadDirectoryPaths,
} from "../path-display";

const segmentArb = fc.stringMatching(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,12}$/);
const pathSegmentsArb = fc.array(segmentArb, { minLength: 1, maxLength: 4, size: "max" });
const posixRootArb = fc.array(segmentArb, { minLength: 2, maxLength: 5, size: "max" })
  .map((segments) => `/${segments.join("/")}`);
const windowsDriveArb = fc.constantFrom("C:", "D:", "z:");
const windowsRootArb = fc.tuple(
  windowsDriveArb,
  fc.array(segmentArb, { minLength: 1, maxLength: 4, size: "max" }),
).map(([drive, segments]) => `${drive}\\${segments.join("\\")}`);

describe("formatPathRelativeToDirectories properties", () => {
  // Pinned counterexample from pre-fix run: redundant inner slash produced leading "/0".
  it("strips redundant slashes and dot segments without leaving a leading slash", () => {
    expect(formatPathRelativeToDirectories("/a/a//0", ["/a/a"])).toBe("0");
    expect(formatPathRelativeToDirectories("/a/a/./src//index.ts", ["/a/a/."])).toBe("src/index.ts");
    expect(formatPathRelativeToDirectories("C:\\a\\\\src\\.\\index.ts", ["C:\\a\\"])).toBe("src\\index.ts");
  });

  // Pinned counterexample from pre-fix run: escaping ".." returned "../0/secret.ts".
  it("keeps paths that escape the root via '..' unstripped", () => {
    expect(formatPathRelativeToDirectories("/0/a/../0/secret.ts", ["/0/a"])).toBe("/0/a/../0/secret.ts");
    expect(formatPathRelativeToDirectories("/0/a/sub/../../0/secret.ts", ["/0/a"])).toBe("/0/a/sub/../../0/secret.ts");
  });

  it("strips POSIX and Windows worktree prefixes regardless of redundant slashes or dot segments", () => {
    fc.assert(
      fc.property(
        fc.boolean(),
        posixRootArb,
        windowsRootArb,
        pathSegmentsArb,
        fc.boolean(),
        fc.boolean(),
        (isWindows, posixRoot, windowsRoot, relSegments, extraRootSlash, extraInnerDot) => {
          const root = isWindows ? windowsRoot : posixRoot;
          const sep = isWindows ? "\\" : "/";
          const expected = relSegments.join(sep);

          // Double an inner separator (preserving a single leading POSIX `/` so
          // we do not turn `/a/b` into a Windows UNC path `//a/b`).
          const innerSepIndex = root.indexOf(sep, 1);
          const dirtyRoot = extraRootSlash && innerSepIndex > 0
            ? `${root.slice(0, innerSepIndex)}${sep}${sep}${root.slice(innerSepIndex + 1)}${sep}${extraInnerDot ? `.${sep}` : ""}`
            : root;
          const dirtyTarget = extraInnerDot
            ? `${root}${sep}${sep}.${sep}${relSegments.join(`${sep}${sep}`)}`
            : `${root}${sep}${sep}${relSegments.join(sep)}`;

          const actual = formatPathRelativeToDirectories(dirtyTarget, [dirtyRoot]);
          expect(actual).toBe(expected);
          expect(actual.startsWith("/")).toBe(false);
          expect(actual.startsWith("\\")).toBe(false);
          expect(actual.startsWith("./")).toBe(false);
          expect(actual.startsWith(".\\")).toBe(false);
        },
      ),
      { numRuns: 60 },
    );
  });

  it("never strips a path that escapes the root through parent '..' segments", () => {
    fc.assert(
      fc.property(
        fc.boolean(),
        posixRootArb,
        windowsRootArb,
        segmentArb,
        segmentArb,
        fc.boolean(),
        (isWindows, posixRoot, windowsRoot, child, outside, viaChild) => {
          const root = isWindows ? windowsRoot : posixRoot;
          const sep = isWindows ? "\\" : "/";
          const escapingPath = viaChild
            ? `${root}${sep}${child}${sep}..${sep}..${sep}${outside}${sep}secret.ts`
            : `${root}${sep}..${sep}${outside}${sep}secret.ts`;

          const actual = formatPathRelativeToDirectories(escapingPath, [root]);
          expect(actual).toBe(escapingPath);
        },
      ),
      { numRuns: 60 },
    );
  });

  it("never strips sibling directories that share a string prefix with the root", () => {
    fc.assert(
      fc.property(
        fc.boolean(),
        posixRootArb,
        windowsRootArb,
        fc.constantFrom("-other", "2", "_backup", ".tmp"),
        pathSegmentsArb,
        (isWindows, posixRoot, windowsRoot, suffix, relSegments) => {
          const root = isWindows ? windowsRoot : posixRoot;
          const sep = isWindows ? "\\" : "/";
          const siblingFile = `${root}${suffix}${sep}${relSegments.join(sep)}`;
          expect(formatPathRelativeToDirectories(siblingFile, [root])).toBe(siblingFile);
        },
      ),
      { numRuns: 60 },
    );
  });

  it("is independent of directoryPaths order and always picks the deepest matching root", () => {
    fc.assert(
      fc.property(
        posixRootArb,
        segmentArb,
        pathSegmentsArb,
        (parentRoot, nestedDir, relSegments) => {
          const childRoot = `${parentRoot}/${nestedDir}`;
          const filePath = `${childRoot}/${relSegments.join("/")}`;
          const expected = relSegments.join("/");

          expect(formatPathRelativeToDirectories(filePath, [parentRoot, childRoot])).toBe(expected);
          expect(formatPathRelativeToDirectories(filePath, [childRoot, parentRoot])).toBe(expected);
        },
      ),
      { numRuns: 60 },
    );
  });
});

describe("formatThreadFilePath and threadDirectoryPaths properties", () => {
  const homeDir = "/Users/operator";

  // Pinned counterexample from MBT run: bare "~/" expanded to homeDir and stripped every home file.
  it("never strips files against bare '~/' or '~' roots", () => {
    expect(formatThreadFilePath(`${homeDir}/A`, ["~/"], homeDir)).toBe("~/A");
    expect(formatThreadFilePath(`${homeDir}/A`, ["~"], homeDir)).toBe("~/A");
  });

  it("never strips files against degenerate filesystem roots or non-path keys", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("/", "///", "/.", "C:\\", "C:/", "~", "~/", "directory:PwrAgnt", "src"),
        pathSegmentsArb,
        (badRoot, relSegments) => {
          const posixFile = `${homeDir}/${relSegments.join("/")}`;
          const winFile = `C:\\Users\\operator\\${relSegments.join("\\")}`;
          expect(formatThreadFilePath(posixFile, [badRoot], homeDir)).toBe(`~/${relSegments.join("/")}`);
          expect(formatThreadFilePath(winFile, [badRoot], homeDir)).toBe(winFile);
        },
      ),
      { numRuns: 40 },
    );
  });

  it("strips worktree prefix across absolute and tilde spellings and falls back cleanly at root or outside", () => {
    fc.assert(
      fc.property(
        fc.stringMatching(/^[a-z0-9]{6,8}$/),
        fc.stringMatching(/^[a-z0-9]{6,8}$/),
        pathSegmentsArb,
        fc.boolean(),
        fc.boolean(),
        fc.constantFrom("inside", "exactRoot", "sibling", "otherWorktree", "outside"),
        (wtId, otherId, relSegments, tildeFile, tildeRoot, placement) => {
          fc.pre(wtId !== otherId);
          const worktreeAbs = `${homeDir}/.pwragent/worktrees/${wtId}/PwrAgnt`;
          const repoAbs = `${homeDir}/pwrdrvr/PwrAgnt`;
          const rootInput = tildeRoot ? `~/.pwragent/worktrees/${wtId}/PwrAgnt` : worktreeAbs;
          const rel = relSegments.join("/");

          const fileAbs =
            placement === "inside"
              ? `${worktreeAbs}/${rel}`
              : placement === "exactRoot"
                ? worktreeAbs
                : placement === "sibling"
                  ? `${worktreeAbs}-other/${rel}`
                  : placement === "otherWorktree"
                    ? `${homeDir}/.pwragent/worktrees/${otherId}/PwrAgnt/${rel}`
                    : `/etc/${rel}`;

          const fileInput = tildeFile && fileAbs.startsWith(`${homeDir}/`)
            ? `~${fileAbs.slice(homeDir.length)}`
            : fileAbs;

          const dirs = threadDirectoryPaths({
            projectKey: repoAbs,
            linkedDirectories: [{ path: repoAbs, worktreePath: rootInput }],
          });
          const actual = formatThreadFilePath(fileInput, dirs, homeDir);

          if (placement === "inside") {
            expect(actual).toBe(rel);
            expect(actual).not.toContain(wtId);
          } else {
            expect(actual).toBe(abbreviateHomePath(fileAbs, homeDir));
            expect(actual).not.toBe(".");
          }
        },
      ),
      { numRuns: 80 },
    );
  });

  it("handles Windows worktree paths with mixed separators and case differences", () => {
    fc.assert(
      fc.property(
        fc.stringMatching(/^[a-z0-9]{6,8}$/),
        pathSegmentsArb,
        fc.boolean(),
        fc.boolean(),
        (wtId, relSegments, forwardSlashes, lowercaseDrive) => {
          const worktreeRoot = `C:\\Users\\alice\\.pwragent\\worktrees\\${wtId}\\PwrAgnt`;
          const fileRoot = lowercaseDrive
            ? worktreeRoot.replace(/^C:/, "c:")
            : worktreeRoot;
          const rawFile = `${fileRoot}\\${relSegments.join("\\")}`;
          const fileInput = forwardSlashes ? rawFile.replace(/\\/g, "/") : rawFile;

          expect(formatThreadFilePath(fileInput, [worktreeRoot], homeDir)).toBe(relSegments.join("\\"));

          const outside = `D:\\other\\${relSegments.join("\\")}`;
          expect(formatThreadFilePath(outside.replace(/\\/g, "/"), [worktreeRoot], homeDir))
            .toBe(formatFilesystemPath(outside));
        },
      ),
      { numRuns: 60 },
    );
  });
});
