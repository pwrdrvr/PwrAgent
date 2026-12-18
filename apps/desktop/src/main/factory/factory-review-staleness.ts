import {
  classifyReviewCoveragePath,
  createReviewCoveragePolicyMatcher,
  reviewCoverageSensitiveKind,
  type ReviewCoverageDelta,
  type ReviewCoveragePathClass,
} from "@pwragent/owner-core/factory-review-coverage";
import { isGitObjectId } from "@pwragent/shared/git-object-id";
import { runGitCommand } from "../app-server/git-executable";

export type FactoryReviewStalenessStatus =
  | "current"
  | "no_review"
  | "stale_rebase_only"
  | "stale_docs_only"
  | "stale_tests_only"
  | "stale_docs_and_tests_only"
  | "stale_logic_changed"
  | "stale_unknown";

export type FactoryReviewDiffClassification =
  | "none"
  | "rebase_only"
  | "docs_only"
  | "tests_only"
  | "docs_and_tests_only"
  | "logic_changed"
  | "unknown";

export interface FactoryReviewStalenessReport {
  status: FactoryReviewStalenessStatus;
  classification: FactoryReviewDiffClassification;
  logicChanged: boolean;
  reviewedHeadSha?: string;
  currentHeadSha?: string;
  changedFilesSinceReview: {
    total: number;
    logicFiles: string[];
    testFiles: string[];
    docFiles: string[];
    truncated: boolean;
  };
  summary: string;
}

const MAX_REPORTED_FILES = 50;

/**
 * Logic, test, or doc, shared with the review-coverage evaluator so agent
 * tools and Factory readiness classify a path the same way. Policy and
 * instruction files are logic; test setup (`test-setup/`, `vitest*.ts`,
 * `playwright*.config.*`) counts as tests.
 */
export function classifyReviewChangedPath(filePath: string): "logic" | "test" | "doc" {
  return classifyReviewCoveragePath(filePath);
}

export function classifyFactoryReviewDiff(input: {
  reviewedHeadSha?: string;
  currentHeadSha?: string;
  changedFiles?: readonly string[];
  treeEqual?: boolean;
  patchEqual?: boolean;
  truncated?: boolean;
  diffUnavailable?: boolean;
}): FactoryReviewStalenessReport {
  const reviewed = input.reviewedHeadSha?.trim().toLowerCase() || undefined;
  const current = input.currentHeadSha?.trim().toLowerCase() || undefined;

  if (!reviewed) {
    return {
      status: "no_review",
      classification: "unknown",
      logicChanged: true,
      ...(current ? { currentHeadSha: current } : {}),
      changedFilesSinceReview: {
        total: 0,
        logicFiles: [],
        testFiles: [],
        docFiles: [],
        truncated: false,
      },
      summary: "No settled independent review covers this pull request yet.",
    };
  }

  if (current && reviewed === current) {
    return {
      status: "current",
      classification: "none",
      logicChanged: false,
      reviewedHeadSha: reviewed,
      currentHeadSha: current,
      changedFilesSinceReview: {
        total: 0,
        logicFiles: [],
        testFiles: [],
        docFiles: [],
        truncated: false,
      },
      summary: `Independent review covers current head ${current.slice(0, 7)}.`,
    };
  }

  if (input.treeEqual || input.patchEqual) {
    return {
      status: "stale_rebase_only",
      classification: "rebase_only",
      logicChanged: false,
      reviewedHeadSha: reviewed,
      ...(current ? { currentHeadSha: current } : {}),
      changedFilesSinceReview: {
        total: 0,
        logicFiles: [],
        testFiles: [],
        docFiles: [],
        truncated: false,
      },
      summary: `Head moved from ${reviewed.slice(0, 7)} to ${current?.slice(0, 7) ?? "new head"} via rebase/metadata-only change with no code diff.`,
    };
  }

  if (input.diffUnavailable || !input.changedFiles) {
    return {
      status: "stale_unknown",
      classification: "unknown",
      logicChanged: true,
      reviewedHeadSha: reviewed,
      ...(current ? { currentHeadSha: current } : {}),
      changedFilesSinceReview: {
        total: 0,
        logicFiles: [],
        testFiles: [],
        docFiles: [],
        truncated: Boolean(input.truncated),
      },
      summary: `Head moved since last review (${reviewed.slice(0, 7)} → ${current?.slice(0, 7) ?? "unknown"}), and the diff could not be verified; treat logic as changed.`,
    };
  }

  const logicFiles: string[] = [];
  const testFiles: string[] = [];
  const docFiles: string[] = [];
  const seen = new Set<string>();
  for (const rawPath of input.changedFiles) {
    const filePath = rawPath.trim();
    if (!filePath || seen.has(filePath)) continue;
    seen.add(filePath);
    const kind = classifyReviewChangedPath(filePath);
    if (kind === "logic") logicFiles.push(filePath);
    else if (kind === "test") testFiles.push(filePath);
    else docFiles.push(filePath);
  }
  const total = logicFiles.length + testFiles.length + docFiles.length;
  const truncated = Boolean(input.truncated);

  if (total === 0 && !truncated) {
    return {
      status: "stale_rebase_only",
      classification: "rebase_only",
      logicChanged: false,
      reviewedHeadSha: reviewed,
      ...(current ? { currentHeadSha: current } : {}),
      changedFilesSinceReview: {
        total: 0,
        logicFiles: [],
        testFiles: [],
        docFiles: [],
        truncated: false,
      },
      summary: `Head moved from ${reviewed.slice(0, 7)} to ${current?.slice(0, 7) ?? "new head"} with zero changed files (rebase/metadata only).`,
    };
  }

  if (logicFiles.length > 0) {
    return {
      status: "stale_logic_changed",
      classification: "logic_changed",
      logicChanged: true,
      reviewedHeadSha: reviewed,
      ...(current ? { currentHeadSha: current } : {}),
      changedFilesSinceReview: {
        total,
        logicFiles: logicFiles.slice(0, MAX_REPORTED_FILES),
        testFiles: testFiles.slice(0, MAX_REPORTED_FILES),
        docFiles: docFiles.slice(0, MAX_REPORTED_FILES),
        truncated,
      },
      summary: `${logicFiles.length} product/logic ${logicFiles.length === 1 ? "file" : "files"} changed since last review (${reviewed.slice(0, 7)}..${current?.slice(0, 7) ?? "head"}). Independent re-review is needed.`,
    };
  }

  if (truncated) {
    return {
      status: "stale_unknown",
      classification: "unknown",
      logicChanged: true,
      reviewedHeadSha: reviewed,
      ...(current ? { currentHeadSha: current } : {}),
      changedFilesSinceReview: {
        total,
        logicFiles: [],
        testFiles: testFiles.slice(0, MAX_REPORTED_FILES),
        docFiles: docFiles.slice(0, MAX_REPORTED_FILES),
        truncated: true,
      },
      summary: `Diff since last review (${reviewed.slice(0, 7)}..${current?.slice(0, 7) ?? "head"}) was truncated; cannot rule out logic changes.`,
    };
  }

  if (testFiles.length > 0 && docFiles.length > 0) {
    return {
      status: "stale_docs_and_tests_only",
      classification: "docs_and_tests_only",
      logicChanged: false,
      reviewedHeadSha: reviewed,
      ...(current ? { currentHeadSha: current } : {}),
      changedFilesSinceReview: {
        total,
        logicFiles: [],
        testFiles: testFiles.slice(0, MAX_REPORTED_FILES),
        docFiles: docFiles.slice(0, MAX_REPORTED_FILES),
        truncated: false,
      },
      summary: `Only test (${testFiles.length}) and doc (${docFiles.length}) files changed since last review (${reviewed.slice(0, 7)}..${current?.slice(0, 7) ?? "head"}); no product logic changed.`,
    };
  }

  if (testFiles.length > 0) {
    return {
      status: "stale_tests_only",
      classification: "tests_only",
      logicChanged: false,
      reviewedHeadSha: reviewed,
      ...(current ? { currentHeadSha: current } : {}),
      changedFilesSinceReview: {
        total,
        logicFiles: [],
        testFiles: testFiles.slice(0, MAX_REPORTED_FILES),
        docFiles: [],
        truncated: false,
      },
      summary: `Only ${testFiles.length} test ${testFiles.length === 1 ? "file" : "files"} changed since last review (${reviewed.slice(0, 7)}..${current?.slice(0, 7) ?? "head"}); no product logic changed.`,
    };
  }

  return {
    status: "stale_docs_only",
    classification: "docs_only",
    logicChanged: false,
    reviewedHeadSha: reviewed,
    ...(current ? { currentHeadSha: current } : {}),
    changedFilesSinceReview: {
      total,
      logicFiles: [],
      testFiles: [],
      docFiles: docFiles.slice(0, MAX_REPORTED_FILES),
      truncated: false,
    },
    summary: `Only ${docFiles.length} documentation ${docFiles.length === 1 ? "file" : "files"} changed since last review (${reviewed.slice(0, 7)}..${current?.slice(0, 7) ?? "head"}); no product logic changed.`,
  };
}

export interface ReviewDiffReaderPorts {
  readLocalDiff?: (params: {
    projectDir: string;
    reviewedHeadSha: string;
    currentHeadSha: string;
    baseSha?: string;
  }) => Promise<{ files?: string[]; treeEqual?: boolean; patchEqual?: boolean; truncated?: boolean } | undefined>;
  readGithubCompare?: (params: {
    reviewedHeadSha: string;
    currentHeadSha: string;
  }) => Promise<{ files: string[]; truncated?: boolean } | undefined>;
}

async function gitSafe(cwd: string, args: string[], maxBuffer = 262_144): Promise<string | undefined> {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  const result = await runGitCommand(cwd, args, {
    env: { ...env, GIT_NO_LAZY_FETCH: "1", GIT_OPTIONAL_LOCKS: "0", GIT_NO_REPLACE_OBJECTS: "1" },
    timeout: 4_000,
    maxBuffer,
  }).catch(() => undefined);
  return result?.stdout;
}

/**
 * Inspects `reviewedHeadSha..currentHeadSha` in a local Git checkout with zero
 * network calls. Detects identical trees and rebase-equivalent patches via
 * `git patch-id --stable` when `baseSha` is available.
 */
/**
 * Parses a unified `git diff --unified=0` output into a per-file normalized patch map,
 * stripping volatile `index <hash>..<hash>` and `@@ -a,b +c,d @@` line-offset headers so
 * rebase-equivalent diffs compare equal in O(1) subprocesses without per-file git spawns.
 */
export function normalizeUnifiedDiffByFile(rawDiff: string): Map<string, string> {
  const perFile = new Map<string, string[]>();
  let currentFile: string | undefined;
  let currentLines: string[] = [];

  const flush = () => {
    if (currentFile !== undefined) {
      perFile.set(currentFile, currentLines);
    }
  };

  for (const line of rawDiff.split(/\r?\n/)) {
    if (line.startsWith("diff --git ")) {
      flush();
      const match = /^diff --git a\/(.+) b\/(.+)$/.exec(line);
      currentFile = match ? match[2] : line.slice("diff --git ".length).trim();
      currentLines = [];
      continue;
    }
    if (currentFile === undefined) continue;
    if (line.startsWith("index ") || line.startsWith("@@ ")) continue;
    currentLines.push(line);
  }
  flush();

  const normalized = new Map<string, string>();
  for (const [file, lines] of perFile) {
    normalized.set(file, lines.join("\n"));
  }
  return normalized;
}

export function diffNormalizedPatchMaps(
  reviewed: ReadonlyMap<string, string>,
  current: ReadonlyMap<string, string>,
): { files: string[]; patchEqual: boolean } {
  const union = new Set<string>([...reviewed.keys(), ...current.keys()]);
  const changed: string[] = [];
  for (const file of union) {
    if (reviewed.get(file) !== current.get(file)) {
      changed.push(file);
    }
  }
  return { files: changed, patchEqual: changed.length === 0 };
}

export async function readLocalReviewDiff(params: {
  projectDir: string;
  reviewedHeadSha: string;
  currentHeadSha: string;
  baseSha?: string;
}): Promise<{ files?: string[]; treeEqual?: boolean; patchEqual?: boolean; truncated?: boolean } | undefined> {
  const { projectDir, reviewedHeadSha, currentHeadSha, baseSha } = params;
  if (!isGitObjectId(reviewedHeadSha) || !isGitObjectId(currentHeadSha)) return undefined;

  const [reviewedTree, currentTree] = await Promise.all([
    gitSafe(projectDir, ["rev-parse", "--verify", "--quiet", `${reviewedHeadSha}^{tree}`]),
    gitSafe(projectDir, ["rev-parse", "--verify", "--quiet", `${currentHeadSha}^{tree}`]),
  ]);
  const rTree = reviewedTree?.trim();
  const cTree = currentTree?.trim();
  if (!rTree || !cTree) return undefined;
  if (rTree === cTree) {
    return { files: [], treeEqual: true };
  }

  // If the branch was rebased onto a newer base, the direct diff between
  // reviewedHeadSha and currentHeadSha includes unrelated base commits.
  // Compare the PR's normalized patch relative to each merge-base in strictly O(1) subprocesses.
  if (baseSha && isGitObjectId(baseSha)) {
    const [reviewedBase, currentBase] = await Promise.all([
      gitSafe(projectDir, ["merge-base", reviewedHeadSha, baseSha]),
      gitSafe(projectDir, ["merge-base", currentHeadSha, baseSha]),
    ]);
    const rBase = reviewedBase?.trim();
    const cBase = currentBase?.trim();
    if (rBase && cBase && rBase !== cBase) {
      const [rPatch, cPatch] = await Promise.all([
        gitSafe(projectDir, ["diff", "--no-ext-diff", "--no-textconv", "--unified=0", rBase, reviewedHeadSha], 2_097_152),
        gitSafe(projectDir, ["diff", "--no-ext-diff", "--no-textconv", "--unified=0", cBase, currentHeadSha], 2_097_152),
      ]);
      if (rPatch === undefined || cPatch === undefined) {
        // Diff exceeded 2 MiB cap or failed -> fail closed as truncated/unknown.
        return { files: [], truncated: true };
      }
      return diffNormalizedPatchMaps(
        normalizeUnifiedDiffByFile(rPatch),
        normalizeUnifiedDiffByFile(cPatch),
      );
    }
  }

  const names = await gitSafe(projectDir, ["diff", "--name-only", reviewedHeadSha, currentHeadSha]);
  if (names === undefined) return undefined;
  const files = names.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  return { files };
}

export async function analyzeFactoryReviewStaleness(
  params: {
    projectDir?: string;
    reviewedHeadSha?: string;
    currentHeadSha?: string;
    baseSha?: string;
  },
  ports: ReviewDiffReaderPorts = {},
): Promise<FactoryReviewStalenessReport> {
  const reviewed = params.reviewedHeadSha?.trim().toLowerCase();
  const current = params.currentHeadSha?.trim().toLowerCase();
  if (!reviewed || !current || reviewed === current) {
    return classifyFactoryReviewDiff({ reviewedHeadSha: reviewed, currentHeadSha: current });
  }

  const localReader = ports.readLocalDiff ?? readLocalReviewDiff;
  if (params.projectDir) {
    const local = await localReader({
      projectDir: params.projectDir,
      reviewedHeadSha: reviewed,
      currentHeadSha: current,
      baseSha: params.baseSha,
    }).catch(() => undefined);
    if (local) {
      return classifyFactoryReviewDiff({
        reviewedHeadSha: reviewed,
        currentHeadSha: current,
        changedFiles: local.files,
        treeEqual: local.treeEqual,
        patchEqual: local.patchEqual,
        truncated: local.truncated,
      });
    }
  }

  if (ports.readGithubCompare) {
    const remote = await ports.readGithubCompare({
      reviewedHeadSha: reviewed,
      currentHeadSha: current,
    }).catch(() => undefined);
    if (remote) {
      return classifyFactoryReviewDiff({
        reviewedHeadSha: reviewed,
        currentHeadSha: current,
        changedFiles: remote.files,
        truncated: remote.truncated,
      });
    }
  }

  return classifyFactoryReviewDiff({
    reviewedHeadSha: reviewed,
    currentHeadSha: current,
    diffUnavailable: true,
  });
}

/** File header lines of a unified diff, as opposed to content lines that start with `++` or `--`. */
const PATCH_FILE_HEADER = /^(--- (a\/|\/dev\/null)|\+\+\+ (b\/|\/dev\/null))/;

/** Patch content lines (`+`/`-`) of one file, without file headers. */
function patchContentLines(normalized: string | undefined): string[] {
  if (!normalized) return [];
  return normalized.split("\n").filter((line) =>
    (line.startsWith("+") || line.startsWith("-")) && !PATCH_FILE_HEADER.test(line)
  );
}

/** Lines in `left` that `right` does not have, as a multiset difference. */
function multisetMinus(left: readonly string[], right: readonly string[]): string[] {
  const counts = new Map<string, number>();
  for (const line of right) counts.set(line, (counts.get(line) ?? 0) + 1);
  const remaining: string[] = [];
  for (const line of left) {
    const count = counts.get(line) ?? 0;
    if (count > 0) counts.set(line, count - 1);
    else remaining.push(line);
  }
  return remaining;
}

export interface ReviewCoverageInterdiffFile {
  path: string;
  /** Lines the current PR patch has that the reviewed PR patch did not. */
  introduced: string[];
  /** Lines the reviewed PR patch had that the current PR patch no longer has. */
  dropped: string[];
}

/**
 * Per-file interdiff between two PR patches (each against its own merge
 * base), with line counts. A file whose patch differs only in headers (mode,
 * rename) counts as one changed line so it is never silently skipped.
 */
export function interdiffNormalizedPatchMaps(
  reviewed: ReadonlyMap<string, string>,
  current: ReadonlyMap<string, string>,
): ReviewCoverageInterdiffFile[] {
  const union = [...new Set<string>([...reviewed.keys(), ...current.keys()])].sort();
  const files: ReviewCoverageInterdiffFile[] = [];
  for (const file of union) {
    const before = reviewed.get(file);
    const after = current.get(file);
    if (before === after) continue;
    const beforeLines = patchContentLines(before);
    const afterLines = patchContentLines(after);
    const introduced = multisetMinus(afterLines, beforeLines);
    const dropped = multisetMinus(beforeLines, afterLines);
    if (introduced.length === 0 && dropped.length === 0) {
      introduced.push("(file header or mode changed)");
    }
    files.push({ path: file, introduced, dropped });
  }
  return files;
}

export interface ReviewCoverageGitDelta extends ReviewCoverageDelta {
  /** Merge base of the current head with the PR base, when known. */
  mergeBase?: string;
  interdiff: ReviewCoverageInterdiffFile[];
}

const REVIEW_COVERAGE_MAX_PATCH_BYTES = 2_097_152;

/**
 * The change from a review anchor (fixed-through commit, else reviewed head)
 * to the current head, with per-file line counts, the reviewed footprint
 * (files the anchor's PR patch touched), and the interdiff lines. Each head's
 * patch is read against its own merge base with `baseSha`, so a rebase onto a
 * newer base contributes nothing. At most six Git processes and zero network
 * calls. Fails closed: any unreadable piece marks the delta unavailable or
 * truncated, or leaves the footprint unknown.
 */
export async function readReviewCoverageDelta(params: {
  projectDir: string;
  anchorSha: string;
  currentHeadSha: string;
  baseSha?: string;
}): Promise<ReviewCoverageGitDelta> {
  const { projectDir, anchorSha, currentHeadSha, baseSha } = params;
  const unavailable: ReviewCoverageGitDelta = { unavailable: true, files: [], interdiff: [] };
  if (!isGitObjectId(anchorSha) || !isGitObjectId(currentHeadSha)) return unavailable;

  const [anchorTree, currentTree] = await Promise.all([
    gitSafe(projectDir, ["rev-parse", "--verify", "--quiet", `${anchorSha}^{tree}`]),
    gitSafe(projectDir, ["rev-parse", "--verify", "--quiet", `${currentHeadSha}^{tree}`]),
  ]);
  if (!anchorTree?.trim() || !currentTree?.trim()) return unavailable;

  let anchorBase: string | undefined;
  let currentBase: string | undefined;
  if (baseSha && isGitObjectId(baseSha)) {
    const [left, right] = await Promise.all([
      gitSafe(projectDir, ["merge-base", anchorSha, baseSha]),
      gitSafe(projectDir, ["merge-base", currentHeadSha, baseSha]),
    ]);
    anchorBase = left?.trim() && isGitObjectId(left.trim()) ? left.trim().toLowerCase() : undefined;
    currentBase = right?.trim() && isGitObjectId(right.trim()) ? right.trim().toLowerCase() : undefined;
  }
  if (anchorTree.trim() === currentTree.trim()) {
    return { treeEqual: true, files: [], interdiff: [], ...(currentBase ? { mergeBase: currentBase } : {}) };
  }
  if (!anchorBase || !currentBase) {
    // Without both merge bases a direct diff would include unrelated base
    // commits as if they were PR changes. Report what changed but leave the
    // reviewed footprint unknown so any logic change fails closed.
    const direct = await gitSafe(
      projectDir,
      ["diff", "--no-ext-diff", "--no-textconv", "--no-color", "--unified=0", anchorSha, currentHeadSha],
      REVIEW_COVERAGE_MAX_PATCH_BYTES,
    );
    if (direct === undefined) return { truncated: true, files: [], interdiff: [] };
    const interdiff = interdiffNormalizedPatchMaps(new Map(), normalizeUnifiedDiffByFile(direct));
    return { files: toDeltaFiles(interdiff), interdiff };
  }

  const [anchorPatch, currentPatch] = await Promise.all([
    gitSafe(
      projectDir,
      ["diff", "--no-ext-diff", "--no-textconv", "--no-color", "--unified=0", anchorBase, anchorSha],
      REVIEW_COVERAGE_MAX_PATCH_BYTES,
    ),
    gitSafe(
      projectDir,
      ["diff", "--no-ext-diff", "--no-textconv", "--no-color", "--unified=0", currentBase, currentHeadSha],
      REVIEW_COVERAGE_MAX_PATCH_BYTES,
    ),
  ]);
  if (anchorPatch === undefined || currentPatch === undefined) {
    return { truncated: true, files: [], interdiff: [], mergeBase: currentBase };
  }
  const anchorMap = normalizeUnifiedDiffByFile(anchorPatch);
  const interdiff = interdiffNormalizedPatchMaps(anchorMap, normalizeUnifiedDiffByFile(currentPatch));
  return {
    files: toDeltaFiles(interdiff),
    interdiff,
    ...(interdiff.length === 0 ? { patchEqual: true } : {}),
    reviewedFootprint: [...anchorMap.keys()].sort(),
    mergeBase: currentBase,
  };
}

function toDeltaFiles(interdiff: readonly ReviewCoverageInterdiffFile[]): ReviewCoverageDelta["files"] {
  return interdiff.map((file) => ({ path: file.path, added: file.introduced.length, deleted: file.dropped.length }));
}

export const REVIEW_COVERAGE_INTERDIFF_MAX_CHARS = 12_000;
const REVIEW_COVERAGE_INTERDIFF_FILE_MAX_CHARS = 2_500;

function interdiffPriority(
  file: ReviewCoverageInterdiffFile,
  pathClass: ReviewCoveragePathClass,
  isPolicyPath: (path: string) => boolean,
): number {
  if (isPolicyPath(file.path) || reviewCoverageSensitiveKind(file.path)) return 0;
  if (pathClass === "logic") return 1;
  if (pathClass === "test") return 2;
  return 3;
}

/**
 * A bounded interdiff excerpt for the Decision Model: policy and sensitive
 * files first, then product logic, tests, and docs; larger changes first
 * within a class; each file capped, the whole excerpt at most `maxChars`.
 * Files that do not fit are listed by name so the model knows they exist.
 */
export function buildReviewCoverageInterdiffExcerpt(
  files: readonly ReviewCoverageInterdiffFile[],
  options: { maxChars?: number; perFileChars?: number; alwaysHumanPatterns?: readonly string[] } = {},
): string {
  const maxChars = options.maxChars ?? REVIEW_COVERAGE_INTERDIFF_MAX_CHARS;
  const perFile = options.perFileChars ?? REVIEW_COVERAGE_INTERDIFF_FILE_MAX_CHARS;
  const isPolicyPath = createReviewCoveragePolicyMatcher(options.alwaysHumanPatterns);
  const ranked = files
    .map((file) => {
      const pathClass = classifyReviewCoveragePath(file.path);
      return { file, pathClass, priority: interdiffPriority(file, pathClass, isPolicyPath) };
    })
    .sort((left, right) =>
      left.priority - right.priority
      || (right.file.introduced.length + right.file.dropped.length)
        - (left.file.introduced.length + left.file.dropped.length)
      || (left.file.path < right.file.path ? -1 : left.file.path > right.file.path ? 1 : 0)
    );
  const sections: string[] = [];
  const omitted: string[] = [];
  let used = 0;
  for (const { file, pathClass } of ranked) {
    const header = `### ${file.path} (${pathClass}, +${file.introduced.length}/-${file.dropped.length})`;
    const body: string[] = [];
    if (file.introduced.length) body.push("now in PR patch:", ...file.introduced);
    if (file.dropped.length) body.push("no longer in PR patch:", ...file.dropped);
    let section = [header, ...body].join("\n");
    if (section.length > perFile) section = `${section.slice(0, perFile)}\n… (file excerpt truncated)`;
    if (used + section.length + 1 > maxChars) {
      omitted.push(file.path);
      continue;
    }
    sections.push(section);
    used += section.length + 1;
  }
  if (omitted.length) {
    const note = `… ${omitted.length} more changed ${omitted.length === 1 ? "file" : "files"} not shown: ${omitted.join(", ")}`;
    const room = Math.max(0, maxChars - used - 1);
    if (room > 0) sections.push(note.slice(0, room));
  }
  return sections.join("\n");
}
