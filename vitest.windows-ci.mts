import { mergeConfig } from "vitest/config";
import workspace from "./vitest.workspace.mts";
import WindowsUnitSequencer from "./scripts/ci/windows-unit-sequencer.mjs";

export default mergeConfig(workspace, {
  test: { sequence: { sequencer: WindowsUnitSequencer } },
});
