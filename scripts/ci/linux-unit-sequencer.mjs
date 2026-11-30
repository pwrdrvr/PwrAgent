import fs from "node:fs";
import path from "node:path";
import { BaseSequencer } from "vitest/node";

const costs = JSON.parse(fs.readFileSync(new URL("./linux-unit-costs.json", import.meta.url), "utf8"));
const rendererCosts = JSON.parse(fs.readFileSync(new URL("./linux-renderer-unit-costs.json", import.meta.url), "utf8"));
const projectCosts = new Map([["desktop-main", costs], ["desktop-renderer", rendererCosts]]);

// Linux's two full-workspace lanes used to receive equal file counts, but the
// path hash concentrated long main-process and renderer files in one lane.
// Balance each project independently; keep Vitest's sort, pools and isolation.
// Other projects retain their existing hash ownership.
export default class LinuxUnitSequencer extends BaseSequencer {
  async shard(specifications) {
    const selected = await super.shard(specifications);
    const { root, shard: { count, index } } = this.ctx.config;
    const result = selected.filter((spec) => !projectCosts.has(spec.project.name));
    let projectIndex = 0;
    for (const [project, measured] of projectCosts) {
      const files = specifications.filter((spec) => spec.project.name === project).map((spec) => {
        const file = path.relative(root, spec.moduleId).split(path.sep).join("/");
        return { spec, file, weight: measured.files[file] ?? measured.fallbackMs };
      });
      files.sort((a, b) => b.weight - a.weight || (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
      const lanes = Array.from({ length: count }, () => ({ weight: 0, specifications: [] }));
      // Alternate tie-break direction per project so lane 1 does not receive
      // the single largest outlier from every project (plus CLI tests).
      const reverse = projectIndex % 2 === 1;
      for (const entry of files) {
        let best = reverse ? count - 1 : 0;
        for (let step = 1; step < count; step++) {
          const candidate = reverse ? count - 1 - step : step;
          if (lanes[candidate].weight < lanes[best].weight) best = candidate;
        }
        lanes[best].weight += entry.weight;
        lanes[best].specifications.push(entry.spec);
      }
      result.push(...lanes[index - 1].specifications);
      projectIndex++;
    }
    return result;
  }
}
