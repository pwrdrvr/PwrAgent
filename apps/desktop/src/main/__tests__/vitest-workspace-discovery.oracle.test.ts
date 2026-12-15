// Oracle: every test file under a workspace package's `src/` is collected by
// exactly one project of the root Vitest workspace. A suite no project
// includes never runs under `pnpm test` or CI (PWF3 crypto in
// packages/federation did exactly that); a suite two projects include runs twice.
import { globSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import workspaceConfig from "../../../../../vitest.workspace.mts";

const REPOSITORY_ROOT = fileURLToPath(new URL("../../../../../", import.meta.url));

type ConfiguredProject = {
  test?: {
    name?: string;
    include?: string[];
    exclude?: string[];
  };
};

describe("root Vitest workspace discovery", () => {
  it("collects each package source test file in exactly one project", () => {
    const projects = (workspaceConfig.test?.projects ?? []) as ConfiguredProject[];
    const files = globSync("packages/**/src/**/*.test.{ts,tsx,mjs}", {
      cwd: REPOSITORY_ROOT,
      exclude: (entry) => path.basename(entry) === "node_modules",
    }).map((file) => file.split(path.sep).join("/"));

    // Guard the oracle itself: an empty glob would pass vacuously.
    expect(files.length).toBeGreaterThan(0);

    const owners = files.map((file) => ({
      file,
      projects: projects
        .filter(({ test }) =>
          (test?.include ?? []).some((glob) => path.posix.matchesGlob(file, glob))
          && !(test?.exclude ?? []).some((glob) => path.posix.matchesGlob(file, glob)))
        .map(({ test }) => test?.name),
    }));

    expect(owners.filter(({ projects: names }) => names.length !== 1)).toEqual([]);
  });
});
