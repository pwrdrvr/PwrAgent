import { readFileSync } from "node:fs";
import path from "node:path";

const { files: costs } = JSON.parse(readFileSync(new URL("./macos-unit-costs.json", import.meta.url), "utf8"));
const fallbackMs = new Map([["desktop-main", 400], ["desktop-renderer", 600]]);

/** @param {import("vitest/node").TestSpecification[]} specifications */
export function shardMacosUnitSpecifications(specifications, root, { count, index }) {
  const entries = specifications.map((specification) => {
    const project = specification.project.name;
    const file = path.relative(root, specification.moduleId).split(path.sep).join("/");
    return {
      specification,
      key: JSON.stringify([project, file]),
      weight: costs[file] ?? fallbackMs.get(project) ?? 150,
    };
  });
  entries.sort((a, b) => b.weight - a.weight || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));

  // Give the longest files first choice of lanes, then fill the remaining
  // capacity with short and unmeasured files. On equal load, use lane order.
  const lanes = Array.from({ length: count }, () => ({ weight: 0, specifications: [] }));
  for (const entry of entries) {
    const lane = lanes.reduce((least, candidate) => candidate.weight < least.weight ? candidate : least);
    lane.weight += entry.weight;
    lane.specifications.push(entry.specification);
  }
  return lanes[index - 1].specifications;
}
