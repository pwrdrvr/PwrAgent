import fc from "fast-check";
import { expect, it } from "vitest";
import { transcriptDirectories } from "../transcript-directories";

it("reuses shared path lists without letting viewer-only directories authorize a machine label", () => {
  const lists = [undefined, [], ["/a", "/b", "/a"], ["/b", " /c ", ""]];
  const change = fc.record({
    linked: fc.constantFrom(...lists),
    viewer: fc.constantFrom(...lists),
    project: fc.constantFrom(undefined, "/a", "/viewer"),
  });
  fc.assert(fc.property(fc.array(change, { minLength: 2, maxLength: 15, size: "max" }), (changes) => {
    for (const { linked, viewer, project } of changes) {
      const index = transcriptDirectories(linked, {
        key: "review", title: "Review", directoryPaths: viewer, projectPath: project,
      });
      const ordered = [...(linked ?? []), ...(viewer ?? []), project ?? ""].map((path) => path.trim()).filter(Boolean);
      expect(index.markdownPaths ?? []).toEqual([...new Set(ordered)]);
      expect([...index.linked]).toEqual([...new Set(linked)]);
    }
  }), { numRuns: Number(process.env.MBT_RUNS ?? 10) });
});
