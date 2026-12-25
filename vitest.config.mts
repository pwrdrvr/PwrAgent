// Default Vitest entry point so direct `vitest` runs (IDE runners,
// `pnpm exec vitest run ...`) load the same projects, disposable
// PWRAGENT_HOME/XDG/CODEX_HOME, PATH sandbox, and guards as `pnpm test`.
export { default } from "./vitest.workspace.mts";
