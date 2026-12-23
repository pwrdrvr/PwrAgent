import fs from "node:fs";
import path from "node:path";
import { build, type Plugin } from "esbuild";
import { buildHeadless } from "../../../../scripts/build-headless.mjs";

/** A rewrite that no longer matches its source must fail the build here, not
 * leave the bundle unchanged to fail later with an unrelated runtime error. */
function replaceOnce(file: string, source: string, expected: string, replacement: string): string {
  const count = source.split(expected).length - 1;
  if (count !== 1) {
    throw new Error(`built-owner-fixture: expected exactly one ${JSON.stringify(expected)} in ${file}, found ${count}. Update the fixture rewrite to match the source.`);
  }
  return source.replace(expected, () => replacement);
}

/** Fresh process and module graph with fixture-owned UI and CLI boundaries. */
export async function buildOwnerFixture(
  directory: string,
  kind: "desktop" | "headless" = "headless",
  extraExports = "",
  transport: "in-process" | "stdio" = "in-process",
  forgeCommands: Partial<Record<"gh" | "glab", string>> = {},
): Promise<string> {
  const main = path.resolve(import.meta.dirname, "../..");
  const fixture = path.join(main, "__tests__/fixtures/owner-conformance-codex-transport.ts");
  const packageRoot = path.resolve(main, "../../../../packages/pwragent");
  const settings = path.join(main, "settings");
  fs.mkdirSync(path.join(directory, "src"), { recursive: true });
  fs.cpSync(path.join(packageRoot, "bin"), path.join(directory, "bin"), { recursive: true });
  for (const name of ["cli", "daemon", "client", "wire", "version", "sandbox-preflight"]) {
    fs.copyFileSync(path.join(packageRoot, `src/${name}.js`), path.join(directory, `src/${name}.js`));
  }
  fs.copyFileSync(path.join(packageRoot, "package.json"), path.join(directory, "package.json"));
  const plugins: Plugin[] = [{ name: "owner-fixture-boundaries", setup(builder) {
    builder.onResolve({ filter: /^\.\/command-discovery$/ }, args => {
      if (args.namespace !== "file" || path.dirname(args.importer) !== settings) return;
      const cli = path.basename(args.importer, "-discovery.ts");
      if (cli === "gh" || cli === "glab") return { path: cli, namespace: "owned-forge-discovery" };
    });
    builder.onLoad({ filter: /^(gh|glab)$/, namespace: "owned-forge-discovery" }, args => {
      const command = args.path === "gh" ? forgeCommands.gh : forgeCommands.glab;
      const fixedCandidates = command ? [{ command: path.resolve(directory, command), source: "config" }] : [];
      // Keep version and auth probes for explicit test fakes. Ambient PATH,
      // profile preferences, environment overrides and absolute fallback
      // paths must never supply the executable for automatic discovery.
      return { contents: `
        import { discoverCommands as discover } from "./command-discovery";
        export { buildCommandDiscoveryCandidate } from "./command-discovery";
        export const discoverCommands = options => discover({
          ...options,
          fixedCandidates: ${JSON.stringify(fixedCandidates)},
          autoCandidates: [],
        });`, loader: "js", resolveDir: settings };
    });
    builder.onResolve({ filter: /^\.\.\/app-build-identity$/ }, args => {
      if (args.namespace !== "file" || args.importer !== path.join(main, "headless/owner-host-services.ts")) return;
      return { path: "app-build-identity", namespace: "owned-build-identity" };
    });
    builder.onLoad({ filter: /^app-build-identity$/, namespace: "owned-build-identity" }, () => ({
      contents: 'export const readAppBuildIdentity = async () => ({ kind: "packaged" });',
      loader: "js",
    }));
    if (transport === "in-process") builder.onResolve({ filter: /(?:^|\/)stdio-transport$/ }, () => ({ path: "codex", namespace: "owned-provider" }));
    builder.onLoad({ filter: /.*/, namespace: "owned-provider" }, () => ({ contents: `
      import { appendFileSync, readFileSync } from "node:fs"; import path from "node:path";
      import { OwnerConformanceCodexTransport } from ${JSON.stringify(fixture)};
      export class StdioJsonRpcTransport extends OwnerConformanceCodexTransport {
        constructor(options) { super(); this.launchOptions = options; }
        async connect() {
          await this.launchOptions.resolveCommand?.();
          await super.connect();
        }
        send(message) {
          OwnerConformanceCodexTransport.recordsFile = path.join(process.env.PWRAGENT_TEST_DATA, "fixture-threads.json");
          appendFileSync(path.join(process.env.PWRAGENT_TEST_DATA, "calls.jsonl"), message + "\\n");
          try { OwnerConformanceCodexTransport.helperTitle = JSON.parse(readFileSync(path.join(process.env.PWRAGENT_TEST_DATA, "helper-title.json"), "utf8")).title; }
          catch (error) { if (error.code !== "ENOENT") throw error; }
          super.send(message);
        }
      }`, loader: "ts", resolveDir: main }));
    builder.onLoad({ filter: /headless[\\/]index\.ts$/ }, args => {
      let source = fs.readFileSync(args.path, "utf8");
      if (kind === "desktop") {
        source = replaceOnce(args.path, source, 'import { createHeadlessOwnerHostServices, initializeOutpostPolicyDefaults, readOutpostRuntimePolicy } from "./owner-host-services";',
          'import { initializeOutpostPolicyDefaults, readOutpostRuntimePolicy } from "./owner-host-services";\n'
          + 'import { createDesktopOwnerHostServices } from "../shell/owner-host-services";');
        source = replaceOnce(args.path, source, 'createHeadlessOwnerHostServices({ runtime, profileDirectory, onQuit: options.onQuit ?? (() => signal("owner-request")), onRelaunch: options.onRelaunch, runtimePolicy })', "({ ...createDesktopOwnerHostServices(), runtimePolicy })");
      }
      return { contents: source + "\n" + extraExports, loader: "ts" };
    });
    if (transport === "in-process") builder.onLoad({ filter: /[\\/]app-server[\\/]backend-registry\.ts$/ }, args => ({
      contents: `import { holdOwnerFixtureBoundary } from ${JSON.stringify(fixture)};\n` + replaceOnce(
        args.path, fs.readFileSync(args.path, "utf8"), "    await this.discoverCodexBackend(permit);", `
    if (process.env.PWRAGENT_TEST_STARTUP_INVENTORY_PORT) {
      await holdOwnerFixtureBoundary(process.env.PWRAGENT_TEST_STARTUP_INVENTORY_PORT);
    }
    await this.discoverCodexBackend(permit);`,
      ), loader: "ts",
    }));
    if (transport === "in-process") builder.onLoad({ filter: /[\\/]app-server[\\/]desktop-app-server-service\.ts$/ }, args => {
      let source = fs.readFileSync(args.path, "utf8");
      source = replaceOnce(args.path, source,
        '        if (!this.ownerNavigationActive) return;\n        if (!isCurrent()) continue;\n        if (index.coverage?.state === "checking") return;',
        `        if (!this.ownerNavigationActive) return;
        if ((!index.coverage || index.coverage.state === "complete") && process.env.PWRAGENT_TEST_BEFORE_UNREAD_BASELINE_PORT) {
          const port = process.env.PWRAGENT_TEST_BEFORE_UNREAD_BASELINE_PORT;
          delete process.env.PWRAGENT_TEST_BEFORE_UNREAD_BASELINE_PORT;
          if (!await holdOwnerFixtureBoundary(port)) return;
        }
        if (!isCurrent()) continue;
        if (index.coverage?.state === "checking") return;`);
      source = replaceOnce(args.path, source,
        "        await Promise.all([this.loadPrStatusRegistry(), this.threadPullRequestLookup.loadPrLookupRegistry()]);",
        `        if ((!index.coverage || index.coverage.state === "complete") && process.env.PWRAGENT_TEST_AFTER_UNREAD_BASELINE_PORT) {
          const port = process.env.PWRAGENT_TEST_AFTER_UNREAD_BASELINE_PORT;
          delete process.env.PWRAGENT_TEST_AFTER_UNREAD_BASELINE_PORT;
          await holdOwnerFixtureBoundary(port);
        }
        await Promise.all([this.loadPrStatusRegistry(), this.threadPullRequestLookup.loadPrLookupRegistry()]);`);
      return { contents: `import { holdOwnerFixtureBoundary } from ${JSON.stringify(fixture)};\n` + source, loader: "ts" };
    });
    builder.onLoad({ filter: /codex-discovery-coordinator\.ts$/ }, args => ({
      contents: replaceOnce(args.path, fs.readFileSync(args.path, "utf8"), "export class CodexDiscoveryCoordinator", "class FixtureCoordinatorBase") + `
        export class CodexDiscoveryCoordinator extends FixtureCoordinatorBase {
          constructor(options) { super({ ...options, discover: async params => {
            const command = params.configuredCommand ?? process.env.PWRAGENT_CODEX_COMMAND;
            return { selectedCommand: command, selectedSource: "config", candidates: [{ command, source: "config", executable: true, selected: true, version: "0.159.2" }] };
          } }); }
        }`, loader: "ts",
    }));
    if (kind === "desktop") {
      builder.onResolve({ filter: /^electron$/ }, () => ({ path: "electron", namespace: "owner-shell-fixture" }));
      builder.onLoad({ filter: /.*/, namespace: "owner-shell-fixture" }, () => ({ contents: `
        export const app = { isPackaged: true, getVersion: () => "fixture", getPath: () => process.cwd(), on() {}, once() {} };
        export const BrowserWindow = { getAllWindows: () => [], getFocusedWindow: () => undefined };
        export const nativeImage = {}, dialog = {}, shell = {};
        export const powerMonitor = { isOnBatteryPower: () => false, on() {} };
        export const safeStorage = { isEncryptionAvailable: () => true, encryptString: value => Buffer.from(value), decryptString: value => value.toString() };`, loader: "js" }));
      builder.onResolve({ filter: /^\.\// }, args => {
        if (args.importer !== path.join(main, "shell/owner-host-services.ts")) return;
        return { path: args.path, namespace: "owner-ui-port" };
      });
      builder.onLoad({ filter: /.*/, namespace: "owner-ui-port" }, () => ({ contents: `
        export const subscribersForChannel = () => [];
        export const onLocalAgentMembershipChange = () => () => {};
        export const createReplayClientsFromEnv = () => undefined;
        export const createOpenThreadInUi = () => async () => undefined;
        export const getDesktopNotificationService = () => new Proxy({}, { get: () => () => {} });
        export const createStorageMaintenanceView = () => { throw new Error("An onboarding-incomplete fixture cannot open maintenance UI"); };
        export const broadcastInboundPreview = () => {}, broadcastManagedRuntimeProgress = () => {}, broadcastManagedGrokSignatureRejection = () => {};
        export const broadcastAgentEvent = () => {}, broadcastCodexEnvironmentSetupProgress = () => {}, broadcastAppearanceChange = () => {}, syncThemedDockIcon = () => {};
        export const requestShowThread = () => {}, requestOpenThreadMaintenance = () => false;
        export const checkForAppUpdatesNow = () => {}, installDownloadedAppUpdate = () => {}, readAppUpdateStatus = () => {}, requestQuit = () => {};
        export const relaunchDesktop = () => { throw new Error("The built owner fixture cannot relaunch the desktop"); };
        export const readAppUpdateStateToken = () => "fixture", reserveAppUpdateQuit = () => () => {};
        export const readMessagingInstallTarget = () => undefined, getCurrentQuitBlockers = () => ({ count: 0 });
        export const subscribeAppUpdateNotices = () => () => {};
        export const downloadAppUpdate = () => {}, cancelAppUpdateDownload = () => ({ canceled: false });
        export const sendStarMapCommand = () => {}, readStarMapView = () => {}, readOperatorFocus = () => {}, sendFactoryUiCommand = async () => undefined;
        export const integratedTerminalOutputSource = () => undefined;
        export const resolveAppBuildMetadata = async () => ({ applicationVersion: "fixture", buildIdentity: { kind: "packaged" } });
        export const openExternal = async () => {}, openPath = async () => "";`, loader: "js" }));
      builder.onResolve({ filter: /acp-instance-discovery$/ }, () => ({ path: "acp", namespace: "no-installed-agents" }));
      builder.onLoad({ filter: /.*/, namespace: "no-installed-agents" }, () => ({ contents: "export const discoverLocalAcpAgentRecords = async () => [];", loader: "js" }));
    }
  } }];
  await buildHeadless({ outputDirectory: path.join(directory, "dist"), plugins, sourcemap: false, logLevel: "warning" });
  const guard = path.join(directory, "guard.cjs");
  await build({ entryPoints: [path.join(main, "__tests__/setup/agent-cli-spawn-guard.ts")], outfile: guard, bundle: true, platform: "node", format: "cjs", logLevel: "silent",
    plugins: [{ name: "process-exit-hooks", setup(builder) {
      builder.onResolve({ filter: /^vitest$/ }, () => ({ path: "hooks", namespace: "child-hooks" }));
      builder.onLoad({ filter: /.*/, namespace: "child-hooks" }, () => ({ contents: 'export const afterEach = () => {}; export const afterAll = fn => process.once("exit", () => { try { fn(); } catch (error) { console.error(error.message); process.exitCode = 1; } });', loader: "js" }));
    } }],
  });
  return guard;
}
