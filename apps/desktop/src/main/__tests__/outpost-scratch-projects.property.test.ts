import path from "node:path";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  classifyDirectory,
  classifyDirectoryInProfile,
  findConfiguredScratchProjectsRoot,
} from "@pwragent/shared/directory-navigation";
import {
  resolveScratchProjectsRoot,
  resolveScratchProjectsRoots,
} from "../app-server/scratch-projects";
import {
  OUTPOST_PERMISSION_PROFILE_IDS,
  canonicalOutpostPath,
  createOutpostCodexMessageRewriter,
  resolveOutpostCodexHome,
  resolveOutpostProtectedRoots,
} from "../headless/outpost-codex-sandbox";
import { checkHostFilePathSafety } from "../host-path-safety";
import { PWRAGENT_HOME_ENV, PWRAGENT_PROFILE_ENV } from "../profile";

const profileNameArb = fc.oneof(
  fc.constant("default"),
  fc.constant("dev"),
  fc.stringMatching(/^[a-z][a-z0-9-]{0,11}$/),
);

const scratchLeafArb = fc
  .tuple(
    fc.integer({ min: 2024, max: 2030 }),
    fc.integer({ min: 1, max: 12 }),
    fc.integer({ min: 1, max: 28 }),
    fc.stringMatching(/^[0-9a-f]{6}$/),
  )
  .map(
    ([year, month, day, suffix]) =>
      `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}-${suffix}`,
  );

const rootSegmentArb = fc.stringMatching(/^[a-z][a-z0-9_-]{1,8}$/);

function normalizeComparablePath(value: string): string {
  return value.replaceAll("\\", "/").replace(/\/+$/, "");
}

function isWithin(child: string, parent: string): boolean {
  return child === parent || child.startsWith(parent.endsWith(path.sep) ? parent : parent + path.sep);
}

describe("Outpost scratch projects model-based invariants", () => {
  it("recognizes sibling Outpost profile scratch directories without leaking them as named directories", () => {
    const pwragentRoot = path.resolve("/tmp/pwragent-mbt-root");
    const env = {
      [PWRAGENT_HOME_ENV]: pwragentRoot,
      [PWRAGENT_PROFILE_ENV]: "alpha",
    } as NodeJS.ProcessEnv;
    const workspaceRoots = resolveScratchProjectsRoots({ env, outpost: true });
    const siblingScratch = path.join(pwragentRoot, "projects", "beta", "2026-12-20-a1b2c3");

    expect(findConfiguredScratchProjectsRoot(siblingScratch, workspaceRoots)).toBe(
      normalizeComparablePath(path.join(pwragentRoot, "projects", "beta")),
    );
  });

  it("keeps legacy default-profile scratch directories distinct from sibling Outpost profiles", () => {
    const pwragentRoot = path.resolve("/tmp/pwragent-mbt-root");
    const env = {
      [PWRAGENT_HOME_ENV]: pwragentRoot,
      [PWRAGENT_PROFILE_ENV]: "default",
    } as NodeJS.ProcessEnv;
    const workspaceRoots = resolveScratchProjectsRoots({ env, outpost: true });
    const legacyScratch = path.join(pwragentRoot, "projects", "2026-12-20-a1b2c3");
    const siblingScratch = path.join(pwragentRoot, "projects", "beta", "2026-12-20-d4e5f6");

    expect(findConfiguredScratchProjectsRoot(legacyScratch, workspaceRoots)).toBe(
      normalizeComparablePath(path.join(pwragentRoot, "projects")),
    );
    expect(findConfiguredScratchProjectsRoot(siblingScratch, workspaceRoots)).toBe(
      normalizeComparablePath(path.join(pwragentRoot, "projects", "beta")),
    );

    const legacyDescendant = path.join(legacyScratch, "subdir");
    const siblingDescendant = path.join(siblingScratch, "subdir");
    expect(
      findConfiguredScratchProjectsRoot(legacyDescendant, workspaceRoots, { includeDescendants: true }),
    ).toBe(normalizeComparablePath(path.join(pwragentRoot, "projects")));
    expect(
      findConfiguredScratchProjectsRoot(siblingDescendant, workspaceRoots, { includeDescendants: true }),
    ).toBe(normalizeComparablePath(path.join(pwragentRoot, "projects", "beta")));
  });

  it("classifies unstamped Outpost scratch paths under ~/.pwragent/projects/<profile>/<scratch> as workspace", () => {
    const outpostScratch = path.join("/Users/tester", ".pwragent", "projects", "t", "2026-12-20-a1b2c3");
    const descriptor = classifyDirectory({
      id: outpostScratch,
      kind: "local",
      path: outpostScratch,
      label: "2026-12-20-a1b2c3",
    });
    expect(descriptor.kind).toBe("workspace");
    expect(descriptor.key).toBe(
      `workspace:${normalizeComparablePath(path.join("/Users/tester", ".pwragent", "projects", "t"))}`,
    );
  });

  it("satisfies Outpost sandbox, host path safety, and workspace classification invariants", () => {
    fc.assert(
      fc.property(
        rootSegmentArb,
        profileNameArb,
        profileNameArb,
        scratchLeafArb,
        (hostSeg, activeProfile, otherProfile, scratchLeaf) => {
          const baseRoot = path.resolve("/tmp", `pwr-mbt-${hostSeg}`);
          const pwragentRoot = path.join(baseRoot, "pwragent");
          const codexHome = path.join(baseRoot, "codex");
          const env = {
            [PWRAGENT_HOME_ENV]: pwragentRoot,
            [PWRAGENT_PROFILE_ENV]: activeProfile,
          } as NodeJS.ProcessEnv;

          const protectedRoots = resolveOutpostProtectedRoots(pwragentRoot, codexHome);
          const readOnlyRoots = [resolveOutpostCodexHome(codexHome)];
          const rewriter = createOutpostCodexMessageRewriter(protectedRoots, { readOnlyRoots });

          // 1. Outpost scratch directory is outside protected/read-only roots and passes sandbox + host safety.
          const outpostScratchRoot = resolveScratchProjectsRoot({ env, outpost: true });
          const outpostScratchDir = path.join(outpostScratchRoot, scratchLeaf);
          const canonicalScratch = canonicalOutpostPath(outpostScratchDir);
          expect(isWithin(canonicalScratch, canonicalOutpostPath(path.join(pwragentRoot, "profiles")))).toBe(false);
          expect(isWithin(canonicalScratch, canonicalOutpostPath(codexHome))).toBe(false);

          const rewritten = JSON.parse(
            rewriter(
              JSON.stringify({
                jsonrpc: "2.0",
                id: 1,
                method: "thread/start",
                params: { cwd: outpostScratchDir, sandbox: "workspace-write" },
              }),
            ),
          ) as { params: { cwd: string; permissions: string } };
          expect(rewritten.params.cwd).toBe(outpostScratchDir);
          expect(rewritten.params.permissions).toBe(OUTPOST_PERMISSION_PROFILE_IDS["workspace-write"]);

          expect(checkHostFilePathSafety(outpostScratchDir, { env }).ok).toBe(true);

          // 2. Desktop profile scratch path inside profiles/ remains refused by Outpost sandbox.
          const profileScratchDir = path.join(resolveScratchProjectsRoot({ env, outpost: false }), scratchLeaf);
          expect(() =>
            rewriter(
              JSON.stringify({
                jsonrpc: "2.0",
                id: 2,
                method: "thread/start",
                params: { cwd: profileScratchDir, sandbox: "workspace-write" },
              }),
            ),
          ).toThrow("This Outpost refuses a working directory inside its own state or Codex home.");

          // 3. Active Outpost scratch classifies as workspace with O(1) roots.
          const workspaceRoots = resolveScratchProjectsRoots({ env, outpost: true });
          expect(workspaceRoots.length).toBeLessThanOrEqual(4);
          const descriptor = classifyDirectoryInProfile(
            { id: "scratch", kind: "local", path: outpostScratchDir, label: scratchLeaf },
            workspaceRoots,
          );
          expect(descriptor.kind).toBe("workspace");

          // 4. Sibling Outpost profile scratch resolves to sibling's root, not undefined and not active root.
          if (otherProfile !== activeProfile) {
            const siblingRoot = path.join(pwragentRoot, "projects", otherProfile);
            const siblingScratchDir = path.join(siblingRoot, scratchLeaf);
            expect(findConfiguredScratchProjectsRoot(siblingScratchDir, workspaceRoots)).toBe(
              normalizeComparablePath(siblingRoot),
            );
          }
        },
      ),
      { numRuns: Number(process.env.MBT_RUNS ?? 50) },
    );
  });
});
