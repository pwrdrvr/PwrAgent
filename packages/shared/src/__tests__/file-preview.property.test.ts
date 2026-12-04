import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { filePreviewKind, fileViewerKind, isFilePreviewPath } from "../file-preview";
import { splitFileLineSuffix, transcriptFileReference } from "../transcript-file-reference";

const safeSegment = fc.stringMatching(/^[a-zA-Z0-9_-]{1,12}$/).filter(
  (segment) => !/^(?:\.codex|\.ssh|\.aws|\.gnupg|\.kube|rollout-)/i.test(segment),
);

const pathPrefix = fc.tuple(
  fc.constantFrom("/", "C:\\"),
  fc.array(safeSegment, { minLength: 1, maxLength: 3 }),
).map(([root, segments]) => {
  const sep = root === "/" ? "/" : "\\";
  return { prefix: `${root}${segments.join(sep)}${sep}`, sep };
});

function randomizeCase(value: string, mask: number): string {
  return [...value]
    .map((char, index) => ((mask >> (index % 16)) & 1 ? char.toUpperCase() : char.toLowerCase()))
    .join("");
}

describe("file preview security and classification properties", () => {
  it("opens a PDF only in the viewer, never through a text-preview gate", () => {
    fc.assert(
      fc.property(
        pathPrefix,
        safeSegment,
        fc.integer({ min: 0, max: 65535 }),
        fc.option(fc.constantFrom(".ssh", ".aws", ".gnupg", ".kube"), { nil: undefined }),
        ({ prefix, sep }, stem, mask, secretDirectory) => {
          const leaf = `${stem}.${randomizeCase("pdf", mask)}`;
          const fullPath = `${prefix}${secretDirectory ? `${secretDirectory}${sep}` : ""}${leaf}`;
          // The text read, the federation file pull, and transcript link
          // routing gate on these, and none of them may serve a PDF.
          expect(filePreviewKind(fullPath)).toBeUndefined();
          expect(isFilePreviewPath(fullPath)).toBe(false);
          // The denylist still runs before the viewer's PDF kind.
          expect(fileViewerKind(fullPath)).toBe(secretDirectory ? undefined : "pdf");
        },
      ),
    );
  });

  it("agrees with the text-preview kind on every path that is not a PDF", () => {
    fc.assert(
      fc.property(
        pathPrefix,
        safeSegment,
        fc.constantFrom("md", "json", "html", "ts", "csv", "txt", "pdf", "png", "env", "key", ""),
        ({ prefix }, stem, ext) => {
          const fullPath = `${prefix}${stem}${ext ? `.${ext}` : ""}`;
          const viewer = fileViewerKind(fullPath);
          expect(filePreviewKind(fullPath)).toBe(viewer === "pdf" ? undefined : viewer);
        },
      ),
    );
  });

  it("never marks .env* or *.env* files as previewable across separators, suffixes, and casing", () => {
    fc.assert(
      fc.property(
        pathPrefix,
        fc.constantFrom(
          ".env",
          ".env.local",
          ".env.production",
          ".env.development.ts",
          ".env.json",
          ".env.yaml",
          ".envrc",
          "production.env",
          "app.env.local",
          "config.env.ts",
          "service.env.yaml",
        ),
        fc.integer({ min: 0, max: 65535 }),
        ({ prefix }, name, mask) => {
          const fullPath = `${prefix}${randomizeCase(name, mask)}`;
          expect(filePreviewKind(fullPath)).toBeUndefined();
          expect(isFilePreviewPath(fullPath)).toBe(false);
        },
      ),
    );
  });

  it("never marks private key, credential, or secret-directory files as previewable", () => {
    fc.assert(
      fc.property(
        pathPrefix,
        fc.oneof(
          fc.tuple(
            safeSegment,
            fc.constantFrom("pem", "key", "p12", "pfx", "jks", "keystore", "p8", "ppk", "kdbx", "tfvars"),
          ).map(([stem, ext]) => `${stem}.${ext}`),
          fc.tuple(
            safeSegment,
            fc.constantFrom("pem", "key", "p12", "pfx", "jks", "p8", "ppk", "kdbx", "age", "gpg", "asc", "ovpn", "tfvars"),
            fc.constantFrom("txt", "json", "ts", "md"),
          ).map(([stem, secretExt, outerExt]) => `${stem}.${secretExt}.${outerExt}`),
          fc.tuple(
            fc.constantFrom(".env", ".env.local", "credentials.json", "id_rsa", "server.pem", "server.key"),
            fc.constantFrom("ts", "txt", "json", "md"),
          ).map(([secretLeaf, adsExt]) => `${secretLeaf}:fake.${adsExt}`),
          fc.constantFrom(
            ".npmrc",
            ".netrc",
            ".pypirc",
            ".git-credentials",
            "id_rsa",
            "id_ed25519",
            "id_ed25519.txt",
            "credentials.json",
            ".credentials.json",
            "secrets.yaml",
            "secrets.json",
            "master.key",
          ),
          fc.tuple(
            fc.constantFrom(".ssh", ".aws", ".gnupg", ".kube"),
            safeSegment,
            fc.constantFrom("ts", "json", "yaml", "txt", "conf", "md"),
          ).map(([dir, stem, ext]) => `${dir}/${stem}.${ext}`),
        ),
        fc.integer({ min: 0, max: 65535 }),
        ({ prefix, sep }, leaf, mask) => {
          const fullPath = `${prefix}${randomizeCase(leaf.replace(/\//g, sep), mask)}`;
          expect(filePreviewKind(fullPath)).toBeUndefined();
          expect(isFilePreviewPath(fullPath)).toBe(false);
        },
      ),
    );
  });

  it("never marks Codex session logs, root files, or rollout-* paths as previewable", () => {
    fc.assert(
      fc.property(
        pathPrefix,
        fc.constantFrom("jsonl", "json", "ts", "md", "txt", "yaml"),
        safeSegment,
        fc.integer({ min: 0, max: 65535 }),
        ({ prefix, sep }, ext, stem, mask) => {
          const candidates = [
            `${prefix}${randomizeCase(".codex", mask)}${sep}${randomizeCase("sessions", mask)}${sep}2026${sep}${stem}.${ext}`,
            `${prefix}${randomizeCase(".codex", mask)}${sep}${randomizeCase("archived_sessions", mask)}${sep}${stem}.${ext}`,
            `${prefix}${randomizeCase(".codex", mask)}${sep}${randomizeCase("secrets", mask)}${sep}${stem}.${ext}`,
            `${prefix}${randomizeCase(".codex", mask)}${sep}${stem}.${ext}`,
            `${prefix}${randomizeCase(".codex", mask)}${sep}.${sep}${stem}.${ext}`,
            `${prefix}${randomizeCase(".codex", mask)}${sep}${sep}${stem}.${ext}`,
            `${prefix}${randomizeCase(".codex", mask)}${sep}worktrees${sep}..${sep}${stem}.${ext}`,
            `${prefix}${randomizeCase("rollout-", mask)}${stem}.${ext}`,
          ];
          for (const candidate of candidates) {
            expect(filePreviewKind(candidate)).toBeUndefined();
            expect(isFilePreviewPath(candidate)).toBe(false);
          }
        },
      ),
    );
  });

  it("classifies safe source-code paths consistently across separators and casing", () => {
    fc.assert(
      fc.property(
        pathPrefix,
        safeSegment.filter((stem) => !/^(?:id_(?:rsa|dsa|ecdsa|ed25519)|credentials|secrets|service[-_]account|settings-secrets|master)$/i.test(stem)),
        fc.constantFrom(
          "ts", "tsx", "js", "jsx", "mjs", "cjs", "mts", "cts", "py", "rs", "go",
          "java", "c", "cpp", "h", "hpp", "cs", "rb", "sh", "zsh", "css", "scss",
          "less", "sql", "xml", "svg", "swift", "kt", "php", "lua", "zig",
        ),
        fc.integer({ min: 0, max: 65535 }),
        ({ prefix }, stem, ext, mask) => {
          const lowerPath = `${prefix}${stem}.${ext}`;
          const mixedPath = `${prefix}${stem}.${randomizeCase(ext, mask)}`;
          expect(filePreviewKind(lowerPath)).toBe("code");
          expect(filePreviewKind(mixedPath)).toBe("code");
          expect(isFilePreviewPath(mixedPath)).toBe(true);
        },
      ),
    );
  });

  it("preserves file paths and normalizes #L line and range suffixes", () => {
    fc.assert(
      fc.property(
        pathPrefix,
        safeSegment,
        fc.constantFrom("ts", "tsx", "py", "rs", "md"),
        fc.integer({ min: 1, max: 10000 }),
        fc.integer({ min: 1, max: 10000 }),
        ({ prefix }, stem, ext, lineA, lineB) => {
          const basePath = `${prefix}${stem}.${ext}`;
          expect(splitFileLineSuffix(`${basePath}#L${lineA}`)).toEqual({
            path: basePath,
            line: lineA,
          });
          const expectedMin = Math.min(lineA, lineB);
          const expectedMax = Math.max(lineA, lineB);
          const expected = expectedMin === expectedMax
            ? { path: basePath, line: expectedMin }
            : { path: basePath, line: expectedMin, endLine: expectedMax };
          expect(splitFileLineSuffix(`${basePath}#L${lineA}-L${lineB}`)).toEqual(expected);
          expect(transcriptFileReference(`${basePath}#L${lineA}-L${lineB}`)).toEqual(expected);
        },
      ),
    );
  });
});
