import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { AppServerThreadActivityEntry } from "@pwragent/shared/contracts/normalized-app-server";
import {
  clusterBoundaries,
  hasLoneSurrogate,
} from "../../../../../../../../packages/shared/src/__tests__/display-text-arbitraries";
import {
  ACTIVITY_MAX_FILENAME_COLUMNS,
  ACTIVITY_MAX_PATH_COLUMNS,
  FLEX_FILE_TAIL_MAX_COLUMNS,
  displayTextColumns,
  elideActivityDisplayPath,
  elideMiddleByColumns,
  formatActivityText,
  parseActivityPathLabel,
  splitBidiSafeFileName,
  splitDisplayPath,
  splitDisplayPathForFlexElision,
} from "../activity-path-display";
import { resolveSingleDirectDetail } from "../TranscriptActivity";

const segment = fc.stringMatching(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,12}$/u);

function detailFor(path: string, label = `File ${path}`): AppServerThreadActivityEntry["details"] {
  return [{ id: "detail-1", kind: "read", label, path }];
}

describe("formatActivityText", () => {
  it("relativizes a POSIX path whose leading slash was stripped in the label", () => {
    const root = "/Users/dev/.pwragent/worktrees/ab12/PwrAgnt";
    const fullPath = `${root}/docs/local-cpu-checkout.md`;
    const slashless = fullPath.slice(1);

    expect(
      formatActivityText(`File ${slashless}`, detailFor(fullPath, `File ${slashless}`), [root]),
    ).toBe("File docs/local-cpu-checkout.md");
  });

  it("relativizes a Windows path when the label mixes separators", () => {
    const root = "C:\\work\\repo";
    const fullPath = `${root}\\src\\main.ts`;

    expect(
      formatActivityText("File C:/work/repo\\src/main.ts", detailFor(fullPath), [root]),
    ).toBe("File src\\main.ts");
  });

  it("preserves a literal search query that matches the slashless location", () => {
    const label = 'Searched "repo/src/main.ts"';
    expect(formatActivityText(label, detailFor("/repo/src/main.ts", label), ["/repo"]))
      .toBe(label);
  });

  it("does not rewrite a single-segment root name inside ordinary prose", () => {
    expect(
      formatActivityText("Searched repo for pattern", detailFor("/repo"), ["/repo"]),
    ).toBe("Searched repo for pattern");
  });

  it("property: any POSIX path inside a linked directory relativizes with or without its leading slash", () => {
    const scenario = fc.record({
      workspace: fc.array(segment, { minLength: 1, maxLength: 5 }),
      relative: fc.array(segment, { minLength: 1, maxLength: 4 }),
      stripLeadingSlash: fc.boolean(),
      prefix: fc.constantFrom("File ", "Dir "),
    });

    fc.assert(
      fc.property(scenario, ({ workspace, relative, stripLeadingSlash, prefix }) => {
        const root = `/${workspace.join("/")}`;
        const rel = relative.join("/");
        const fullPath = `${root}/${rel}`;
        const labelPath = stripLeadingSlash ? fullPath.slice(1) : fullPath;
        const label = `${prefix}${labelPath}`;

        expect(formatActivityText(label, detailFor(fullPath, label), [root]))
          .toBe(`${prefix}${rel}`);
      }),
      { numRuns: 300 },
    );
  });

  it("property: a search query preserves slashless text regardless of its location", () => {
    fc.assert(fc.property(
      fc.array(segment, { minLength: 1, maxLength: 4 }),
      fc.array(segment, { minLength: 1, maxLength: 4 }),
      fc.constantFrom("", "File ", "Read ", "Dir "),
      (workspace, relative, queryPrefix) => {
        const root = `/${workspace.join("/")}`;
        const path = `${root}/${relative.join("/")}`;
        const label = `Searched "${queryPrefix}${path.slice(1)}"`;
        expect(formatActivityText(label, detailFor(path, label), [root])).toBe(label);
      },
    ));
  });

  it("property: paths outside linked directories or with no linked directories are not rewritten", () => {
    const scenario = fc.record({
      workspace: fc.array(segment, { minLength: 2, maxLength: 4 }),
      relative: fc.array(segment, { minLength: 1, maxLength: 3 }),
      place: fc.constantFrom("sibling", "parent", "unlinked"),
      stripLeadingSlash: fc.boolean(),
    });

    fc.assert(
      fc.property(scenario, ({ workspace, relative, place, stripLeadingSlash }) => {
        const root = `/${workspace.join("/")}`;
        const parent = `/${workspace.slice(0, -1).join("/")}`;
        const fullPath =
          place === "sibling"
            ? `${parent}/${workspace.at(-1)}-other/${relative.join("/")}`
            : place === "parent"
              ? `${parent}/${relative.join("/")}`
              : `${root}/${relative.join("/")}`;
        // Exclude the rare case where parent + relative happens to equal root or land inside root.
        fc.pre(place === "unlinked" || (fullPath !== root && !fullPath.startsWith(`${root}/`)));
        const labelPath = stripLeadingSlash ? fullPath.slice(1) : fullPath;
        const label = `File ${labelPath}`;
        const roots = place === "unlinked" ? [] : [root];

        expect(formatActivityText(label, detailFor(fullPath, label), roots)).toBe(label);
      }),
      { numRuns: 300 },
    );
  });

  it("property: Windows paths inside a linked Windows directory relativize regardless of label separators", () => {
    const scenario = fc.record({
      drive: fc.constantFrom("C", "D"),
      workspace: fc.array(segment, { minLength: 1, maxLength: 4 }),
      relative: fc.array(segment, { minLength: 1, maxLength: 3 }),
      detailSeparators: fc.array(fc.constantFrom("/", "\\"), { minLength: 7, maxLength: 7 }),
      labelSeparators: fc.array(fc.constantFrom("/", "\\"), { minLength: 7, maxLength: 7 }),
    });

    fc.assert(
      fc.property(
        scenario,
        ({ drive, workspace, relative, detailSeparators, labelSeparators }) => {
          const root = `${drive}:\\${workspace.join("\\")}`;
          const rel = relative.join("\\");
          const spellPath = (separators: string[]) => `${drive}:${[...workspace, ...relative]
            .map((part, index) => `${separators[index]}${part}`).join("")}`;
          const detailPath = spellPath(detailSeparators);
          const labelPath = spellPath(labelSeparators);

          expect(formatActivityText(`File ${labelPath}`, detailFor(detailPath), [root]))
            .toBe(`File ${rel}`);
        },
      ),
      { numRuns: 300 },
    );
  });

  it("disambiguates basename-only read labels using their workspace-relative paths", () => {
    const root = "/Users/dev/.pwragent/worktrees/mx13r630/PwrAgnt";
    const ownerCore = `${root}/packages/owner-core/package.json`;
    const shared = `${root}/packages/shared/package.json`;
    const desktop = `${root}/apps/desktop/package.json`;

    expect(
      formatActivityText("Read package.json", detailFor(ownerCore, "Read package.json"), [root]),
    ).toBe("Read packages/owner-core/package.json");
    expect(
      formatActivityText(
        "Read package.json (lines 1-14)",
        detailFor(shared, "Read package.json (lines 1-14)"),
        [root],
      ),
    ).toBe("Read packages/shared/package.json (lines 1-14)");
    expect(
      formatActivityText("Read package.json", detailFor(desktop, "Read package.json"), [root]),
    ).toBe("Read apps/desktop/package.json");
  });

  it("property: distinct workspace files with the same basename always format to distinct relative paths", () => {
    const dirSegment = fc.stringMatching(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,10}$/u);
    const scenario = fc.record({
      workspace: fc.array(dirSegment, { minLength: 1, maxLength: 3 }),
      dirA: fc.array(dirSegment, { minLength: 1, maxLength: 3 }),
      dirB: fc.array(dirSegment, { minLength: 1, maxLength: 3 }),
      fileName: fc.constantFrom("package.json", "index.ts", "README.md", "tsconfig.json"),
      verb: fc.constantFrom("Read", "Listed", "Edited", "Wrote"),
      rangeSuffix: fc.constantFrom("", " (lines 1-14)", " (from line 50)"),
    });

    fc.assert(
      fc.property(scenario, ({ workspace, dirA, dirB, fileName, verb, rangeSuffix }) => {
        const relDirA = dirA.join("/");
        const relDirB = dirB.join("/");
        fc.pre(relDirA !== relDirB);
        const root = `/${workspace.join("/")}`;
        const pathA = `${root}/${relDirA}/${fileName}`;
        const pathB = `${root}/${relDirB}/${fileName}`;
        const label = `${verb} ${fileName}${rangeSuffix}`;
        const kind = verb === "Edited" || verb === "Wrote" ? "write" : "read";

        const outA = formatActivityText(label, [{ id: "a", kind, label, path: pathA }], [root]);
        const outB = formatActivityText(label, [{ id: "b", kind, label, path: pathB }], [root]);

        expect(outA).toBe(`${verb} ${relDirA}/${fileName}${rangeSuffix}`);
        expect(outB).toBe(`${verb} ${relDirB}/${fileName}${rangeSuffix}`);
        expect(outA).not.toBe(outB);
      }),
      { numRuns: 100 },
    );
  });

  it("handles spaces, parenthesized path segments, and multiple suffixes cleanly", () => {
    const worktree = "/work/acme";

    // Counterexample: filename containing spaces.
    expect(
      formatActivityText(
        "Read My Report.md",
        [
          {
            id: "r-space",
            kind: "read",
            label: "Read My Report.md",
            path: `${worktree}/docs/My Report.md`,
          },
        ],
        [worktree],
      ),
    ).toBe("Read docs/My Report.md");

    // Counterexample: multiple trailing parenthesized suffixes (range + duration).
    const multiSuffixDetail = {
      id: "r-multi",
      kind: "read" as const,
      label: "Read package.json (lines 1-14) (12ms)",
      path: `${worktree}/packages/shared/package.json`,
    };
    const formattedMulti = formatActivityText(
      multiSuffixDetail.label,
      [multiSuffixDetail],
      [worktree],
    );
    expect(formattedMulti).toBe("Read packages/shared/package.json (lines 1-14) (12ms)");
    expect(
      parseActivityPathLabel(formattedMulti, [multiSuffixDetail], [worktree]),
    ).toEqual({
      verb: "Read",
      dirPrefix: "packages/shared/",
      fileName: "package.json",
      fullPath: multiSuffixDetail.path,
      displayPath: "packages/shared/package.json",
      suffix: " (lines 1-14) (12ms)",
    });

    // Counterexample: path ending in a parenthesized directory name.
    const parenDirDetail = {
      id: "r-paren",
      kind: "read" as const,
      label: "Listed Archive (Old)",
      path: `${worktree}/docs/Archive (Old)`,
    };
    const formattedParen = formatActivityText(
      parenDirDetail.label,
      [parenDirDetail],
      [worktree],
    );
    expect(formattedParen).toBe("Listed docs/Archive (Old)");
    expect(
      parseActivityPathLabel(formattedParen, [parenDirDetail], [worktree]),
    ).toEqual({
      verb: "Listed",
      dirPrefix: "docs/",
      fileName: "Archive (Old)",
      fullPath: parenDirDetail.path,
      displayPath: "docs/Archive (Old)",
      suffix: "",
    });
  });

  it("round-trips structured path parsing across spaces, parens, and multiple suffixes", () => {
    // Directory names can contain dots (e.g. `.github`, `v1.0`), but literal
    // `.` / `..` are path navigation tokens that normalize out or escape `/repo`.
    const dirSeg = fc
      .stringMatching(/^[a-zA-Z0-9._-]{1,10}$/)
      .filter((segment) => segment !== "." && segment !== "..");
    const fileName = fc.oneof(
      fc.stringMatching(/^[a-zA-Z0-9._-]{1,10}\.[a-z]{1,4}$/),
      fc.tuple(
        fc.stringMatching(/^[A-Za-z0-9]{1,6}$/),
        fc.stringMatching(/^[A-Za-z0-9]{1,6}$/),
      ).map(([left, right]) => `${left} ${right}.md`),
      fc.stringMatching(/^[A-Za-z0-9]{1,6}$/).map((stem) => `${stem} (Draft).txt`),
    );
    const suffix = fc
      .array(fc.constantFrom(" (lines 1-14)", " (12ms)", " (1.4s)"), {
        minLength: 0,
        maxLength: 2,
      })
      .map((parts) => parts.join(""));

    fc.assert(
      fc.property(
        fc.array(dirSeg, { minLength: 1, maxLength: 3 }),
        fileName,
        fc.constantFrom("Read", "Edited", "Wrote", "Listed"),
        suffix,
        (dirs, name, verb, trailingSuffix) => {
          const relPath = `${dirs.join("/")}/${name}`;
          const absPath = `/repo/${relPath}`;
          const rawLabel = `${verb} ${name}${trailingSuffix}`;
          const detail = {
            id: "d1",
            kind: (verb === "Edited" || verb === "Wrote" ? "write" : "read") as "read" | "write",
            label: rawLabel,
            path: absPath,
          };
          const formatted = formatActivityText(rawLabel, [detail], ["/repo"]);
          expect(formatted).toBe(`${verb} ${relPath}${trailingSuffix}`);
          const parsed = parseActivityPathLabel(formatted, [detail], ["/repo"]);
          expect(parsed).toBeDefined();
          expect(`${parsed!.verb} ${parsed!.dirPrefix}${parsed!.fileName}${parsed!.suffix}`)
            .toBe(formatted);
          expect(parsed!.fileName).toBe(name);
        },
      ),
      { numRuns: 100 },
    );
  });

  it("handles NFC/NFD mismatches, Windows case-insensitive embedded paths, trailing slashes, and CJK brackets", () => {
    // Shrunk MBT counterexample: label in NFD while root/path are NFC.
    const nfcRoot = "/Users/café/repo";
    const nfcPath = `${nfcRoot}/packages/café.ts`;
    const nfdLabel = "Read cafe\u0301.ts (lines 1-10)";
    const formattedNfd = formatActivityText(
      nfdLabel,
      [{ id: "d-nfd", kind: "read", label: nfdLabel, path: nfcPath }],
      [nfcRoot],
    );
    expect(formattedNfd).toBe("Read packages/café.ts (lines 1-10)");

    // Embedded Windows path with lowercase drive letter against mixed-case root.
    expect(
      formatActivityText(
        "File c:/work/repo/src/main.ts",
        detailFor("C:\\Work\\Repo\\src\\main.ts"),
        ["C:\\Work\\Repo"],
      ),
    ).toBe("File src\\main.ts");

    // Directory path with trailing separator preserves parent directory split.
    expect(splitDisplayPath("/repo/packages/shared/")).toEqual({
      dirPrefix: "/repo/packages/",
      fileName: "shared/",
    });
    expect(splitDisplayPath("C:\\repo\\packages\\shared\\")).toEqual({
      dirPrefix: "C:\\repo\\packages\\",
      fileName: "shared\\",
    });
    expect(splitDisplayPath("/")).toEqual({ dirPrefix: "", fileName: "/" });

    // Path wrapped in CJK brackets relativizes cleanly.
    expect(
      formatActivityText(
        "読み込み「/repo/src/日本語.ts」",
        detailFor("/repo/src/日本語.ts", "読み込み「/repo/src/日本語.ts」"),
        ["/repo"],
      ),
    ).toBe("読み込み「src/日本語.ts」");
  });

  it("property: relativizes and parses paths across NFC/NFD normalization mismatches", () => {
    const unicodeSeg = fc.constantFrom(
      "packages",
      "café",
      "cafe\u0301",
      "über",
      "u\u0308ber",
      "ガイド",
      "カ\u3099イド",
      "한글",
      "한글",
      "مشاريع",
      "פרויקט",
    );
    const unicodeFile = fc.constantFrom(
      "café.ts",
      "cafe\u0301.ts",
      "顧客請求書.test.tsx",
      "تقرير_مالي.md",
      "𠮷野家.json",
    );

    fc.assert(
      fc.property(
        fc.array(unicodeSeg, { minLength: 1, maxLength: 3 }),
        fc.array(unicodeSeg, { minLength: 1, maxLength: 2 }),
        unicodeFile,
        fc.constantFrom("NFC" as const, "NFD" as const),
        fc.constantFrom("NFC" as const, "NFD" as const),
        fc.constantFrom("NFC" as const, "NFD" as const),
        (workspace, relDirs, fileName, rootForm, pathForm, labelForm) => {
          const root = `/${workspace.join("/")}`.normalize(rootForm);
          const rel = `${relDirs.join("/")}/${fileName}`;
          const fullPath = `/${workspace.join("/")}/${rel}`.normalize(pathForm);
          const label = `Read ${fileName.normalize(labelForm)} (lines 1-10)`;
          const detail = [{ id: "d1", kind: "read" as const, label, path: fullPath }];

          const formatted = formatActivityText(label, detail, [root]);
          expect(formatted.normalize("NFC")).toBe(`Read ${rel} (lines 1-10)`.normalize("NFC"));

          const parsed = parseActivityPathLabel(formatted, detail, [root]);
          expect(parsed).toBeDefined();
          expect(parsed!.fileName.normalize("NFC")).toBe(fileName.normalize("NFC"));
          expect(parsed!.suffix).toBe(" (lines 1-10)");
        },
      ),
      { numRuns: 60 },
    );
  });

  it("property: flex path split is lossless, grapheme-safe, and column-bounded on CJK/emoji/long filenames", () => {
    const piece = fc.constantFrom(
      "apps",
      "packages",
      "thread-detail",
      "café",
      "cafe\u0301",
      "日本語",
      "顧客請求書照合処理テスト",
      "تقرير_مالي_2026",
      "𠮷野家",
      "👨\u200d👩\u200d👧\u200d👦",
      "🇺🇸",
      "super_long_enterprise_billing_reconciliation_handler_2026_v2",
    );
    const ext = fc.constantFrom("", ".ts", ".test.tsx", ".json", ".d.ts", "/");

    fc.assert(
      fc.property(
        fc.array(piece, { minLength: 0, maxLength: 5 }),
        piece,
        ext,
        fc.constantFrom("/", "\\"),
        (dirs, stem, suffix, sep) => {
          const displayPath = dirs.length > 0
            ? `${dirs.join(sep)}${sep}${stem}${suffix}`
            : `${stem}${suffix}`;
          const parts = splitDisplayPathForFlexElision(displayPath);
          const rebuilt = `${parts.headDir}${parts.headName}${parts.tailSep}${parts.tailName}`;

          expect(rebuilt).toBe(displayPath);
          expect(parts.tailName.length).toBeGreaterThan(0);

          const boundaries = clusterBoundaries(displayPath);
          let offset = 0;
          for (const part of [parts.headDir, parts.headName, parts.tailSep, parts.tailName]) {
            expect(hasLoneSurrogate(part)).toBe(false);
            offset += part.length;
            expect(boundaries.has(offset)).toBe(true);
          }

          if (parts.headName.length > 0) {
            expect(displayTextColumns(parts.tailName)).toBeLessThanOrEqual(
              FLEX_FILE_TAIL_MAX_COLUMNS,
            );
          }
        },
      ),
      { numRuns: 80 },
    );
  });

  it("property: column middle-elision and activity path elision stay within bounds without tearing clusters", () => {
    const token = fc.constantFrom(
      "reconcile",
      "e\u0301",
      "顧客請求書",
      "한글파일",
      "تقرير",
      "𠮷",
      "🚀",
      "👨\u200d👩\u200d👧\u200d👦",
      "🇺🇸",
    );

    fc.assert(
      fc.property(
        fc.array(token, { minLength: 1, maxLength: 18 }),
        fc.constantFrom("", ".test.tsx", ".json"),
        fc.integer({ min: 6, max: 40 }),
        (tokens, ext, maxCols) => {
          const source = `${tokens.join("_")}${ext}`;
          const elided = elideMiddleByColumns(source, maxCols, { preferExtension: true });

          expect(hasLoneSurrogate(elided)).toBe(false);
          expect(displayTextColumns(elided)).toBeLessThanOrEqual(maxCols);

          if (displayTextColumns(source) <= maxCols) {
            expect(elided).toBe(source);
          } else {
            const cut = elided.indexOf("…");
            expect(cut).toBeGreaterThanOrEqual(0);
            const head = elided.slice(0, cut);
            const tail = elided.slice(cut + 1);
            const boundaries = clusterBoundaries(source);
            expect(source.startsWith(head)).toBe(true);
            expect(source.endsWith(tail)).toBe(true);
            expect(boundaries.has(head.length)).toBe(true);
            expect(boundaries.has(source.length - tail.length)).toBe(true);
          }
        },
      ),
      { numRuns: 80 },
    );

    // Ordinary workspace path stays untouched; extreme nested CJK path elides cleanly.
    const ordinary = elideActivityDisplayPath(
      "apps/desktop/src/renderer/src/lib/",
      "useThreadSessionState.ts",
    );
    expect(ordinary).toEqual({
      dirPrefix: "apps/desktop/src/renderer/src/lib/",
      fileName: "useThreadSessionState.ts",
      elided: false,
    });

    const extreme = elideActivityDisplayPath(
      "packages/enterprise-platform/src/modules/billing/reconciliation/adapters/v2/",
      "顧客請求書照合処理の統合テストケース検証スクリプト_2026年度版_最終確認用.test.tsx",
    );
    expect(extreme.elided).toBe(true);
    expect(displayTextColumns(extreme.fileName)).toBeLessThanOrEqual(ACTIVITY_MAX_FILENAME_COLUMNS);
    expect(displayTextColumns(extreme.dirPrefix) + displayTextColumns(extreme.fileName))
      .toBeLessThanOrEqual(ACTIVITY_MAX_PATH_COLUMNS);
    expect(extreme.dirPrefix.endsWith("/")).toBe(true);
    expect(extreme.fileName.endsWith(".test.tsx")).toBe(true);
    expect(hasLoneSurrogate(extreme.fileName)).toBe(false);
  });

  it("flattens single-detail fileDiff and command entries symmetrically whenever summary and detail labels match", () => {
    const segArb = fc.stringMatching(/^[a-zA-Z0-9_-]{1,8}$/);
    const extArb = fc.constantFrom(".ts", ".tsx", ".json", ".md");
    const verbArb = fc.constantFrom("Edited", "Created", "Updated", "Deleted");
    const statusArb = fc.constantFrom("completed" as const, "failed" as const, "in_progress" as const);

    fc.assert(
      fc.property(
        fc.array(segArb, { minLength: 1, maxLength: 3 }),
        segArb,
        extArb,
        verbArb,
        statusArb,
        fc.constantFrom("fileDiff" as const, "command" as const, "both" as const, "none" as const),
        fc.constantFrom("same-basename" as const, "summary-full-detail-base" as const, "different-summary" as const),
        fc.boolean(),
        (dirs, stem, ext, verb, status, payloadKind, labelMode, hasMarkdownOrUrl) => {
          const root = "/work/repo";
          const fileName = `${stem}${ext}`;
          const relPath = `${dirs.join("/")}/${fileName}`;
          const absPath = `${root}/${relPath}`;
          const detailLabel = `${verb} ${fileName}`;
          const summary =
            labelMode === "same-basename"
              ? detailLabel
              : labelMode === "summary-full-detail-base"
                ? `${verb} ${absPath}`
                : "Edited 1 file, +1, -0";

          const detail = {
            id: "d1",
            kind: "write" as const,
            label: detailLabel,
            path: absPath,
            status,
            ...(payloadKind === "fileDiff" || payloadKind === "both"
              ? {
                  fileDiff: {
                    kind: "update" as const,
                    additions: 1,
                    removals: 0,
                    diff: "@@ -1,1 +1,2 @@\n a\n+b",
                  },
                }
              : {}),
            ...(payloadKind === "command" || payloadKind === "both"
              ? {
                  command: {
                    displayCommand: detailLabel,
                    source: "tool" as const,
                    output: "target content not found",
                  },
                }
              : {}),
            ...(hasMarkdownOrUrl ? { markdown: "extra note" } : {}),
          };

          const entry = {
            type: "activity" as const,
            id: "entry-1",
            summary,
            status,
            details: [detail],
          };

          const direct = resolveSingleDirectDetail(entry, [root]);
          const shouldFlatten =
            payloadKind !== "none"
            && !hasMarkdownOrUrl
            && labelMode !== "different-summary";
          expect(direct).toBe(shouldFlatten ? detail : undefined);

          // Multi-detail entries must never flatten into a single direct detail.
          const multiEntry = {
            ...entry,
            summary: detailLabel,
            details: [detail, { ...detail, id: "d2" }],
          };
          expect(resolveSingleDirectDetail(multiEntry, [root])).toBeUndefined();
        },
      ),
      { numRuns: 100 },
    );
  });

  it("splits bidi-safe filenames and trailing-slash directories without flipping slashes", () => {
    expect(splitBidiSafeFileName("ملف_2026.md")).toEqual({ stem: "ملف_2026", ltrSuffix: ".md" });
    expect(splitBidiSafeFileName("تقرير/")).toEqual({ stem: "تقرير", ltrSuffix: "/" });
    expect(splitBidiSafeFileName("تقرير\\")).toEqual({ stem: "تقرير", ltrSuffix: "\\" });
    expect(splitBidiSafeFileName("تقرير")).toEqual({ stem: "تقرير", ltrSuffix: "" });

    // Non-ASCII workspace path embedded inside a delimiter-heavy command label still matches NFD/NFC.
    const rootNfc = "/Users/caf\u00e9/project";
    const fileNfc = `${rootNfc}/src/app.ts`;
    const fileNfd = `/Users/cafe\u0301/project/src/app.ts`;
    const noisyCommand = `${"{\"k\":\"v\"} ".repeat(60)}${fileNfd} --flag`;
    expect(
      formatActivityText(noisyCommand, [{ id: "d", kind: "read", label: "Read app.ts", path: fileNfc }], [rootNfc]),
    ).toBe(`${"{\"k\":\"v\"} ".repeat(60)}src/app.ts --flag`);
  });
});
