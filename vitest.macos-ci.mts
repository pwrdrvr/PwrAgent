import { mergeConfig } from "vitest/config";
import { BaseSequencer, type TestSpecification } from "vitest/node";
import { shardMacosUnitSpecifications } from "./scripts/ci/macos-unit-shards.mjs";
import workspace from "./vitest.workspace.mts";

class MacosUnitSequencer extends BaseSequencer {
  async shard(specifications: TestSpecification[]) {
    const { root, shard } = this.ctx.config;
    return shardMacosUnitSpecifications(specifications, root, shard!);
  }
}

export default mergeConfig(workspace, {
  test: { sequence: { sequencer: MacosUnitSequencer } },
});
