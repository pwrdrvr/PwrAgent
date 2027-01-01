import workspace from "../../vitest.workspace.mts";

// Keep the desktop mocks, disposable storage and all process/network guards.
// The live CLI driver is a separate opt-in check outside the unit test glob.
const project = workspace.test.projects.find(entry => entry.test.name === "desktop-main");
project.test.include = ["scripts/codex-handoff/registry.mjs"];
workspace.test.projects = [project];
export default workspace;
