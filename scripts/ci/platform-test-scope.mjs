import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

/**
 * Audited Darwin-native Desktop E2E specs.
 *
 * Every other E2E spec is a portable replay-backed Electron UI spec that runs
 * on Linux (including `a11y.spec.ts` in `desktop-a11y`). The full 5-lane macOS
 * Desktop E2E matrix still runs on daily `schedule`, `releases/**`, `ci:full`,
 * and untrusted/fallback classifications.
 */
export const MACOS_NATIVE_E2E_SPECS = [
  "apps/desktop/e2e/macos-window-activation.spec.ts",
  "apps/desktop/e2e/visual-regression.spec.ts",
  "apps/desktop/e2e/get-started.spec.ts",
  "apps/desktop/e2e/smoke.spec.ts",
];

export const MACOS_FEDERATION_E2E_SPEC = "apps/desktop/e2e/federation-remote-window.spec.ts";
export const MACOS_VISUAL_E2E_SPECS = ["apps/desktop/e2e/visual-regression.spec.ts"];

/**
 * Audited Windows-native Desktop E2E specs.
 *
 * Exercises native Windows `.cmd` discovery, titlebar hover, profile registry
 * locking, Job-object launcher ownership, native shutdown, onboarding, shell
 * setup, editor launch, and Electron boot/quit in one ~3-minute lane.
 */
export const WINDOWS_NATIVE_E2E_SPECS = [
  "apps/desktop/e2e/windows-codex-discovery.spec.ts",
  "apps/desktop/e2e/windows-titlebar-hover.spec.ts",
  "apps/desktop/e2e/windows-profile-registration.spec.ts",
  "apps/desktop/e2e/electron-launcher-ownership.spec.ts",
  "apps/desktop/e2e/electron-native-session-shutdown.spec.ts",
  "apps/desktop/e2e/get-started.spec.ts",
  "apps/desktop/e2e/codex-environment-setup.spec.ts",
  "apps/desktop/e2e/source-link-editor-open.spec.ts",
  "apps/desktop/e2e/smoke.spec.ts",
];

// Explicit Darwin-only / macOS-native / packaging / native-helper unit tests.
const DARWIN_UNIT_PATH =
  /^(?:apps\/desktop\/scripts\/|scripts\/release\/|scripts\/ci\/macos-|scripts\/ci\/benchmark-dev-checks\.oracle\.test\.mjs$|scripts\/check-desktop-release-metadata\.test\.mjs$|scripts\/macos-)/;

// This suite exercises real Unix socket lifecycle on macOS and Linux. Its
// Windows run skips the socket cases and only exercises the in-memory cases.
const UNIX_BRIDGE_SOCKET_UNIT_FILE = "apps/desktop/src/main/__tests__/mcp-bridge-socket-lines.property.test.ts";
const MCP_CONNECTION_GATEWAY_FILE = "apps/desktop/src/main/mcp-connections/mcp-connection-gateway-service.ts";

const DARWIN_UNIT_NAME =
  /(?:macos|darwin|app-icon|apple-speech-transcription|dock-tile|mcp-ipc-relay|mcp-ipc-http|native-helper|integrated-terminal|code-signature|desktop-secret-store|themed-dock-icon|window-activation|application-discovery|recent-project-discovery|bundled-git|managed-git-verify|managed-runtime-signature|computer-use-runtime|auto-updater|desktop-notification|quit-confirmation|system-shutdown|receiving-folder|antigravity-(?:sign-in|usage|catalog-upgrade|managed-runtime)|codex-managed-runtime|grok-managed-runtime|claude-bundled-executable|federation-(?:available-memory|local-network|virtual-machine)|checkout-machine-evidence|pwrsuite-(?:installer|relay)|maintenance-(?:cargo-output|disk-usage)|thread-dependency-marker-probe|stack-(?:engine-ports|provisioning|recovery))/i;

const DARWIN_UNIT_CODE =
  /process\.platform\s*[!=]==?\s*["']darwin["']|["']darwin["']\s*[!=]==?\s*process\.platform|\bactool\b|PWRAGENT_REQUIRE_ACTOOL|\bswiftc?\b|\bcodesign\b|\bosascript\b|\bxcrun\b|dock-tile|mcp-ipc-relay|node-pty|@napi-rs\/canvas/;

// Audited `apps/desktop/src/main/shell/` modules that execute Darwin/macOS
// behavior. Enforced by repo-wide oracle in `platform-test-scope.test.mjs` so
// portable shell helpers (`testing/*`, `window-channels`, `diagnostics/*`,
// `linux-password-store`, etc.) do not trigger macOS unit runs.
export const DARWIN_SHELL_MODULES = new Set([
  "app-menu-bridge",
  "auto-updater",
  "auxiliary-window-chrome",
  "federation/federation-window",
  "index",
  "ipc/app-icon-drag",
  "ipc/app-server",
  "ipc/applications",
  "ipc/audio-transcription",
  "ipc/federation-direct-connections",
  "ipc/image-normalization",
  "ipc/profiles",
  "ipc/receiving-folder",
  "macos-window-chrome",
  "main-window-chrome",
  "main-window-startup-watchdog",
  "main-window-title",
  "menu",
  "notifications/desktop-notification-service",
  "owner-host-services",
  "quit-confirmation-dialog",
  "quit-retry",
  "star-map-window",
  "system-shutdown",
  "terminal/integrated-terminal-context-menu",
  "themed-dock-icon",
  "update-install-state",
  "window",
  "window-activation-restore",
  "window-controls-bridge",
  "window-frame-sync",
  "window-fullscreen-sync",
  "window-open-settings",
]);

const MAIN_SHELL_IMPORT = /(?:\bfrom\s+|\b(?:import|require)\s*\(\s*)["'][^"']*\/shell\/([^"']+)["']/g;

const DARWIN_ONLY_RUNTIME_GUARD =
  /\b(?:skipIf|runIf)\s*\([^)]*["']darwin["']|\bif\s*\(\s*(?:process\.platform|(?:os\.)?platform\s*\(\s*\))\s*[!=]==?\s*["']darwin["']\s*\)\s*(?:return|continue)\b/;

function importsDarwinShellModule(code) {
  for (const match of code.matchAll(MAIN_SHELL_IMPORT)) {
    const normalized = match[1].replace(/\.[cm]?[jt]sx?$/, "").replace(/\/index$/, "");
    if (DARWIN_SHELL_MODULES.has(normalized)) return true;
  }
  return false;
}

// Windows-sensitive unit test rules.
// `desktop-renderer`, `desktop-renderer-node`, `shared`, `messaging`, and
// `evals` have zero runtime `process.platform` reads; Windows unit runs focus
// on tests exercising `win32` branches, native helpers, child processes/Git,
// symlinks/locks, Windows scripts/release checks, and host boot oracles.
const WIN_UNIT_PATH =
  /^(?:apps\/desktop\/scripts\/windows-|apps\/desktop\/scripts\/build-windows-|scripts\/release\/|scripts\/ci\/windows-|scripts\/windows-|scripts\/check-desktop-release-metadata\.test\.mjs$)/;

const WIN_UNIT_NAME =
  /(?:windows|win32|deploy-isolation|production-entry-host\.oracle|headless-host\.boot\.oracle|bundled-git|managed-git|worktree-archive-git|stack-reader-installed-git)/i;

const WIN_UNIT_CODE =
  /process\.platform\s*[!=]==?\s*["']win32["']|["']win32["']|windows-job-launcher|pwragent-windows-job|powershell|cmd\.exe|git\.exe|bash\.exe|path\.win32|mcp-ipc-relay|node-pty|@napi-rs\/canvas|dugite|symlink|readlink|\bEPERM\b|\bEBUSY\b/;

const UNMOCKED_CHILD_PROCESS = /from\s+["'](?:node:)?child_process["']|require\(\s*["'](?:node:)?child_process["']\s*\)/;
const MOCKED_CHILD_PROCESS = /vi\.mock\(\s*["'](?:node:)?child_process["']/;

const NON_PRODUCT_PATH =
  /^(?:docs\/(?!desktop-e2e-shard-durations\.json$)|\.agents\/skills\/)|\.md$/i;

// Product paths that execute Darwin-specific behavior, native helpers, or packaging.
// Enforced by repo-wide source oracle in `platform-test-scope.test.mjs`.
export const DARWIN_IMPACTING_PATH =
  /^(?:pnpm-lock\.yaml$|package\.json$|vitest\.workspace\.mts$|\.github\/workflows\/ci\.yml$|apps\/desktop\/package\.json$|apps\/desktop\/playwright\.config\.ts$|apps\/desktop\/native\/(?:dock-tile-plugin|mcp-ipc-relay|mcp-stdio-relay|speech-transcriber)\/|apps\/desktop\/build\/|apps\/desktop\/scripts\/|scripts\/release\/|scripts\/ci\/macos-|scripts\/ci\/benchmark-dev-checks\.mjs$|scripts\/benchmark-outpost-native-preparation\.mjs$|scripts\/check-desktop-release-metadata\.mjs$|apps\/desktop\/e2e\/(?:macos-|visual-regression\.spec\.ts|get-started\.spec\.ts|fixtures\/detached-profile-instances\.ts|fixtures\/electron-app\.ts|global-setup\.ts)|apps\/desktop\/src\/main\/shell\/|apps\/desktop\/src\/main\/(?:apple-speech-transcription|bundled-git|host-path-safety|managed-git-verify|managed-runtime-signature|codex-managed-runtime|codex-openai-runtime)\.ts$|apps\/desktop\/src\/main\/acp\/(?:acp-platform-distribution|antigravity-managed-runtime|antigravity-sign-in|antigravity-usage|grok-managed-runtime)\.ts$|apps\/desktop\/src\/main\/agent-tools\/(?:agent-tool-mcp-server|codex-agent-tool-ipc)\.ts$|apps\/desktop\/src\/main\/app-server\/(?:backend-registry-wiring|desktop-app-server-service)\.ts$|apps\/desktop\/src\/main\/claude\/(?:claude-backend|claude-bundled-executable)\.ts$|apps\/desktop\/src\/main\/codex-app-server\/computer-use-runtime\.ts$|apps\/desktop\/src\/main\/embeddings\/managed-embedding-(?:artifacts|manifest|owner|process)\.ts$|apps\/desktop\/src\/main\/factory\/factory-branch-evidence\.ts$|apps\/desktop\/src\/main\/federation\/(?:cloudflare-connector|connect-placement-owner|federation-available-memory|federation-instance-label|federation-local-network|federation-runtime|federation-virtual-machine|thread-servers)\.ts$|apps\/desktop\/src\/main\/mcp-connections\/(?:mcp-ipc-http|pwrsuite-installer-service|pwrsuite-relay)\.ts$|apps\/desktop\/src\/main\/onboarding\/recent-project-discovery\.ts$|apps\/desktop\/src\/main\/resource-checkouts\/checkout-machine-evidence\.ts$|apps\/desktop\/src\/main\/settings\/(?:application-discovery|code-signature|desktop-secret-store|profile-secret-service|secret-encryption-envelope)\.ts$|apps\/desktop\/src\/main\/state\/secret-store-sqlite\.ts$|apps\/desktop\/src\/main\/terminal\/integrated-terminal-service\.ts$|packages\/federation\/src\/(?:receiving-folder-error|thread-workspace-archive)\.ts$|packages\/pwragent\/(?:scripts\/|src\/(?:cli|daemon)\.js$))/;

// Product paths that execute Windows-specific desktop runtime/E2E behavior.
export const WINDOWS_E2E_IMPACTING_PATH =
  /^(?:pnpm-lock\.yaml$|package\.json$|vitest\.workspace\.mts$|\.github\/workflows\/ci\.yml$|apps\/desktop\/package\.json$|apps\/desktop\/playwright\.config\.ts$|apps\/desktop\/native\/mcp-ipc-relay\/|apps\/desktop\/native\/windows-|apps\/desktop\/scripts\/(?:windows-|build-windows-job-launcher)|scripts\/ci\/windows-|apps\/desktop\/e2e\/(?:windows-|electron-launcher-ownership\.spec\.ts|electron-native-session-shutdown\.spec\.ts|get-started\.spec\.ts|codex-environment-setup\.spec\.ts|source-link-editor-open\.spec\.ts|fixtures\/detached-profile-instances\.ts|fixtures\/electron-app\.ts|global-setup\.ts)|apps\/desktop\/src\/main\/|apps\/desktop\/src\/preload\/)/;

export const RENDERER_UI_PATH =
  /^apps\/desktop\/src\/renderer\/src\/(?!.*(?:\/__tests__\/|\.test\.))/;

export const FEDERATION_IMPACTING_PATH =
  /^(?:packages\/federation\/|apps\/desktop\/src\/main\/federation\/|apps\/desktop\/e2e\/federation-remote-window\.spec\.ts$)/;

export const A11Y_IMPACTING_PATH =
  /^(?:apps\/desktop\/src\/renderer\/src\/(?!.*(?:\/__tests__\/|\.test\.))|apps\/desktop\/e2e\/a11y\.spec\.ts$|pnpm-lock\.yaml$)/;

function stripComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/.*$/gm, "$1");
}

function readSource(root, file, cache) {
  if (cache?.has(file)) return cache.get(file);
  const absolute = path.join(root, file);
  const content = existsSync(absolute) ? stripComments(readFileSync(absolute, "utf8")) : "";
  cache?.set(file, content);
  return content;
}

export function isMacosNativeUnitFile(file, project, root = process.cwd(), cache = undefined) {
  if (project !== "desktop-main") return false;
  if (file === UNIX_BRIDGE_SOCKET_UNIT_FILE || DARWIN_UNIT_PATH.test(file)) return true;
  if (file.startsWith("scripts/ci/")) return false;
  if (DARWIN_UNIT_NAME.test(file)) return true;
  const code = readSource(root, file, cache);
  return DARWIN_UNIT_CODE.test(code) || importsDarwinShellModule(code);
}

/**
 * Matches unit tests whose Darwin-only assertions skip on Linux (`skipIf`/`runIf`
 * or early `process.platform` guards) so Vitest-impacted changes to their
 * dependencies still execute those assertions on macOS.
 */
export function isDarwinOnlyRuntimeUnitFile(file, project, root = process.cwd(), cache = undefined) {
  if (project !== "desktop-main") return false;
  const code = readSource(root, file, cache);
  return DARWIN_ONLY_RUNTIME_GUARD.test(code);
}

export function isDirectUnitSelection({ reasons }) {
  return !Array.isArray(reasons) || reasons.some(({ reason }) =>
    !reason.startsWith("always run:") && !reason.startsWith("runs on product changes:"));
}

export function selectMacosNativeUnitFiles(unit, inventory, files, { narrowMainPush, root, cache }) {
  const selected = unit.mode === "selected";
  const candidates = selected ? unit.selected : inventory;
  if (!narrowMainPush) {
    return candidates.filter(({ file, project }) => isMacosNativeUnitFile(file, project, root, cache));
  }

  // On main pushes without Darwin product paths, keep directly edited native
  // tests, the affected Unix bridge socket test, and affected tests whose
  // Darwin-only assertions skip on Linux.
  const changedFiles = new Set(files.map(({ file }) => file));
  // Full plans have no Vitest reasons. Use the verified gateway edit to
  // retain the one test that exercises its real Unix socket lifecycle.
  const gatewayChangedInFullPlan = !selected && changedFiles.has(MCP_CONNECTION_GATEWAY_FILE);
  return candidates.filter((entry) => {
    const { file, project } = entry;
    const bridgeSocket = file === UNIX_BRIDGE_SOCKET_UNIT_FILE && project === "desktop-main";
    return (changedFiles.has(file) && isMacosNativeUnitFile(file, project, root, cache))
      || (bridgeSocket && gatewayChangedInFullPlan)
      || (selected && isDirectUnitSelection(entry)
        && (bridgeSocket || isDarwinOnlyRuntimeUnitFile(file, project, root, cache)));
  });
}

export function isWindowsSensitiveUnitFile(file, project, root = process.cwd(), cache = undefined) {
  if (project === "owner-core") {
    if (file.includes("/stacks/engine/")) return true;
    const code = readSource(root, file, cache);
    return (UNMOCKED_CHILD_PROCESS.test(code) && !MOCKED_CHILD_PROCESS.test(code))
      || WIN_UNIT_CODE.test(code);
  }
  if (project !== "desktop-main") return false;
  if (WIN_UNIT_PATH.test(file) || WIN_UNIT_NAME.test(file)) return true;
  const code = readSource(root, file, cache);
  if (WIN_UNIT_CODE.test(code)) return true;
  return UNMOCKED_CHILD_PROCESS.test(code) && !MOCKED_CHILD_PROCESS.test(code);
}

export function isMacosRelevantE2eSpec(file) {
  return MACOS_NATIVE_E2E_SPECS.includes(file)
    || file === MACOS_FEDERATION_E2E_SPEC
    || file.startsWith("apps/desktop/e2e/macos-");
}

/**
 * Classifies changed files for native platform E2E and accessibility scoping
 * on `main` pushes and platform-specific PRs (non-`ci:full`).
 */
export function classifyNativeImpact(files) {
  const product = files
    .map((entry) => (typeof entry === "string" ? entry : entry.file))
    .filter((file) => file && !NON_PRODUCT_PATH.test(file));
  const darwinNative = product.some((file) => DARWIN_IMPACTING_PATH.test(file));
  const windowsNative = product.some((file) => WINDOWS_E2E_IMPACTING_PATH.test(file));
  const rendererUi = product.some((file) => RENDERER_UI_PATH.test(file));
  const federation = product.some((file) => FEDERATION_IMPACTING_PATH.test(file));
  const a11y = product.some((file) => A11Y_IMPACTING_PATH.test(file));
  return {
    productCount: product.length,
    darwinNative,
    windowsNative,
    rendererUi,
    federation,
    a11y,
  };
}

export function selectMacosNativeE2eSpecs(impact) {
  if (impact.darwinNative) {
    return impact.federation
      ? [...MACOS_NATIVE_E2E_SPECS, MACOS_FEDERATION_E2E_SPEC]
      : [...MACOS_NATIVE_E2E_SPECS];
  }
  if (impact.rendererUi) {
    return [...MACOS_VISUAL_E2E_SPECS];
  }
  return [];
}

export function selectWindowsNativeE2eSpecs(impact) {
  return impact.windowsNative ? [...WINDOWS_NATIVE_E2E_SPECS] : [];
}
