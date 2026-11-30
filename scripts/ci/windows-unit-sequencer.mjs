import fs from "node:fs";
import path from "node:path";
import { BaseSequencer } from "vitest/node";

const costs = JSON.parse(fs.readFileSync(new URL("./windows-unit-costs.json", import.meta.url), "utf8"));
const balancedProjects = ["desktop-main", "owner-core"];

// Windows `desktop-main` lanes are dominated by real-Git and child-process
// tests that are 5-10x slower on Windows than on Linux, whereas SQLite-heavy
// Linux outliers are fast on Windows. Balance `desktop-main` and Windows-
// sensitive `owner-core` suites using Windows-measured durations.
export default class WindowsUnitSequencer extends BaseSequencer {
  async shard(specifications) {
    const selected = await super.shard(specifications);
    const { root, shard: { count, index } } = this.ctx.config;
    const balancedSet = new Set(balancedProjects);
    const result = selected.filter((spec) => !balancedSet.has(spec.project.name));
    const files = specifications
      .filter((spec) => balancedSet.has(spec.project.name))
      .map((spec) => {
        const file = path.relative(root, spec.moduleId).split(path.sep).join("/");
        return { spec, file, weight: costs.files[file] ?? costs.fallbackMs };
      });
    files.sort((a, b) => b.weight - a.weight || (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
    const lanes = Array.from({ length: count }, () => ({ weight: 0, specifications: [] }));
    for (const entry of files) {
      const lane = lanes.reduce((least, candidate) => candidate.weight < least.weight ? candidate : least);
      lane.weight += entry.weight;
      lane.specifications.push(entry.spec);
    }
    result.push(...lanes[index - 1].specifications);
    return result;
  }
}
