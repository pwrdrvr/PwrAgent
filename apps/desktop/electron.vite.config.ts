import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig, type UserConfig } from "electron-vite";
import type { Plugin } from "vite";
import { inlineWorkerDebugCode } from "./scripts/inline-worker-debug-code.mjs";

const desktopRoot = dirname(fileURLToPath(import.meta.url));

/**
 * Dev-only: bridge the renderer to the standalone `react-devtools` app.
 *
 * Set to `1` to have the renderer HTML load the DevTools backend from
 * `http://<host>:<port>` as its very first script — the hook has to be
 * installed before `react-dom` initializes or React never registers a
 * renderer with it. Companion vars pick the endpoint; see
 * `apps/desktop/docs/react-devtools-profiling.md`.
 *
 * Read at Vite config time, not at app runtime. With the var unset the
 * plugin below is never constructed, so a normal `electron-vite build`
 * emits the same HTML it does today. `verify-asar-contents.mjs` fails
 * packaging if a bridged HTML ever reaches an app.asar anyway.
 */
const REACT_DEVTOOLS_ENV = "PWRAGENT_DEV_REACT_DEVTOOLS";
const REACT_DEVTOOLS_HOST_ENV = "PWRAGENT_DEV_REACT_DEVTOOLS_HOST";
const REACT_DEVTOOLS_PORT_ENV = "PWRAGENT_DEV_REACT_DEVTOOLS_PORT";
const DEFAULT_REACT_DEVTOOLS_HOST = "localhost";
const DEFAULT_REACT_DEVTOOLS_PORT = "8097";

/**
 * Dev-only: build the renderer against `react-dom/profiling` instead of
 * `react-dom/client`, so the DevTools Profiler can record a production
 * bundle. A plain production `react-dom` is compiled without the timing
 * instrumentation and the Profiler tab reports "Profiling not supported".
 *
 * Only `react-dom/client` is aliased. Every other entry — bare `react-dom`
 * for `createPortal`/`flushSync`, and `react-dom/server` — keeps resolving
 * normally, which is what keeps a single reconciler in the bundle: in
 * React 19 both `react-dom/client` and `react-dom/profiling` require the
 * shared bare `react-dom` module for their internals, so swapping the
 * client entry alone cannot produce two copies.
 */
const REACT_PROFILING_ENV = "PWRAGENT_DEV_REACT_PROFILING";

/**
 * Matches the allowlist the rest of the repository uses for dev flags
 * (`isEnvEnabled` in `src/preload/index.ts`, `isEnabled` in
 * `src/main/app-server/protocol-log-observer.ts`). Anything else is off —
 * in particular `false`, `off`, and `no`, which a "not empty and not 0"
 * test would read as on and silently bake the bridge into a build.
 */
function isEnabled(name: string): boolean {
  const value = process.env[name]?.trim().toLowerCase();
  return value !== undefined && ["1", "true", "yes", "on"].includes(value);
}

/**
 * Injects the standalone React DevTools backend as the first `<head>`
 * script. `head-prepend` matters: it lands above the appearance bootstrap
 * and above the `/src/main.tsx` module, which is the ordering the DevTools
 * hook needs.
 *
 * The script also logs the endpoint to the renderer console. Several
 * PwrAgent checkouts usually run at once on one machine and the standalone
 * DevTools window says nothing about which page it is attached to, so that
 * line is how an operator confirms that *this* window is the one talking to
 * the DevTools instance on that port.
 */
function reactDevtoolsBridge(): Plugin {
  const host = process.env[REACT_DEVTOOLS_HOST_ENV]?.trim()
    || DEFAULT_REACT_DEVTOOLS_HOST;
  const port = process.env[REACT_DEVTOOLS_PORT_ENV]?.trim()
    || DEFAULT_REACT_DEVTOOLS_PORT;
  const endpoint = `http://${host}:${port}`;
  return {
    name: "pwragent:react-devtools-bridge",
    transformIndexHtml: {
      order: "pre",
      // Returns the bare tag array rather than `{ html, tags }`: the object
      // form's `html` is required by the type, and passing "" to mean "leave
      // the document alone" only works because Vite happens to do
      // `res.html || html`. The array form says the same thing by contract.
      handler: () => ([
        {
          tag: "script",
          attrs: { src: endpoint },
          injectTo: "head-prepend" as const,
        },
        {
          tag: "script",
          // Vite escapes tag attributes but emits inline-script children
          // verbatim, and JSON.stringify does not escape `<` — so a host
          // carrying `</script>` would close this tag early.
          children: `console.info(${JSON.stringify(
            `[pwragent] React DevTools bridge -> ${endpoint} (renderer from ${desktopRoot})`,
          ).replaceAll("<", "\\u003c")});`,
          injectTo: "head-prepend" as const,
        },
      ]),
    },
  };
}

// electron-vite defaults `build.minify` to false for all three targets.
// Shipped builds retain hidden maps for separate debug artifacts. The maps
// are excluded from app.asar; hidden maps add no sourceMappingURL to the JS.
// Vite 8 uses Rolldown and Oxc for bundling and minification.
//
// The function form is needed so we can conditionally define process.env.NODE_ENV
// only during `electron-vite build`. Without this, the built main/preload bundles
// keep process.env.NODE_ENV as a runtime reference — and in the packaged .app
// it's undefined, so isDevelopment checks resolve to true.
export default defineConfig(({ command }) => {
  const workerDebug = inlineWorkerDebugCode();
  const isBuild = command === "build";
  const productionDefine = isBuild
    ? { "process.env.NODE_ENV": JSON.stringify("production") }
    : {};

  const devtoolsBridgeEnabled = isEnabled(REACT_DEVTOOLS_ENV);
  // The profiling alias is a build-only swap. `electron-vite dev` already
  // serves react-dom's development build, which carries the Profiler and
  // the hook-level "why did this render" attribution the production
  // profiling build drops — so aliasing in dev would cost a dependency
  // re-optimization and buy nothing.
  const profilingEnabled = isEnabled(REACT_PROFILING_ENV);
  if (profilingEnabled) {
    console.warn(
      isBuild
        ? `[pwragent] ${REACT_PROFILING_ENV} is set: aliasing react-dom/client -> react-dom/profiling.`
          + " Do not ship this build."
        : `[pwragent] ${REACT_PROFILING_ENV} is set but only applies to \`electron-vite build\`;`
          + " the dev server already serves a profilable react-dom.",
    );
  }
  if (devtoolsBridgeEnabled && isBuild) {
    console.warn(
      `[pwragent] ${REACT_DEVTOOLS_ENV} is set: the built renderer HTML will load the`
      + " React DevTools backend over http. Do not ship this build.",
    );
  }

  const config: UserConfig = {
    main: {
      define: {
        ...productionDefine,
        // Registered desktop PKCE client. This identifier is public. Releases
        // must support sign-in without a developer's environment or a secret.
        __CLOUDFLARE_SETUP_CLIENT_ID__: JSON.stringify(
          process.env.PWRAGENT_CLOUDFLARE_SETUP_CLIENT_ID?.trim() || "a792cc8a90fe92e09b9a0e21670d3758",
        ),
      },
      build: {
        externalizeDeps: {
          exclude: [
            "@jitl/quickjs-singlefile-mjs-release-sync",
            "quickjs-emscripten-core",
            "@pwragent/shared",
            "@pwragent/federation",
            "@pwragent/owner-core",
            "@pwragent/sqlite-storage",
            "@pwragent/agent-tools",
            "@pwrdrvr/codex-app-server-protocol",
            "@pwragent/messaging-interface",
            "@pwragent/messaging-provider-discord",
            "@pwragent/messaging-provider-feishu",
            "@pwragent/messaging-provider-line",
            "@pwragent/messaging-provider-mattermost",
            "@pwragent/messaging-provider-slack",
            "@pwragent/messaging-provider-telegram",
            "@larksuiteoapi/node-sdk",
            "protobufjs",
            "protobufjs/minimal",
            // Slack's bundled CommonJS Socket Mode client expects
            // require("ws").WebSocket. Externalizing ws rewrites that require
            // to an ESM default import whose constructor has no .WebSocket.
            "ws",
          ]
        },
        minify: "oxc",
        sourcemap: "hidden",
        rolldownOptions: {
          input: {
            index: resolve(desktopRoot, "src/main/index.ts"),
            "chromium-trace-worker": resolve(desktopRoot, "src/main/diagnostics/chromium-trace-worker.ts"),
            "chromium-trace-utility": resolve(desktopRoot, "src/main/shell/diagnostics/chromium-trace-utility.ts"),
            "script-executor": resolve(desktopRoot, "src/main/scripts/script-executor.ts"),
            "file-outline-worker": resolve(desktopRoot, "src/main/file-outline/file-outline-worker.ts"),
            "project-search-worker": resolve(desktopRoot, "src/main/project-search/project-search-worker.ts"),
            "automation-savings-worker": resolve(desktopRoot, "src/main/storage/automation-savings-worker.ts"),
            "storage-maintenance-worker": resolve(desktopRoot, "src/main/state/storage-maintenance-worker.ts"),
            "claude-session-reader-worker": resolve(desktopRoot, "src/main/claude/claude-session-reader-worker.ts"),
            "mcp-connection-bridge": resolve(
              desktopRoot,
              "src/main/mcp-connections/mcp-connection-bridge-entry.ts"
            ),
            "token-miser-hook": resolve(
              desktopRoot,
              "src/main/token-miser/token-miser-hook-entry.ts"
            )
          },
          output: {
            entryFileNames: "[name].js"
          },
          external: [
            "abort-controller",
            "bufferutil",
            "node-fetch",
            "utf-8-validate",
            "zlib-sync"
          ]
        }
      }
    },
    preload: {
      define: productionDefine,
      build: {
        externalizeDeps: {
          exclude: ["@pwragent/shared"]
        },
        minify: "oxc",
        sourcemap: "hidden",
        rolldownOptions: {
          input: {
            // Subframes get only the hardening in entry.ts; the bridge in
            // index.ts loads for a window's own document.
            index: resolve(desktopRoot, "src/preload/entry.ts"),
            "storage-maintenance": resolve(desktopRoot, "src/preload/storage-maintenance.ts"),
          },
          output: {
            format: "cjs"
          }
        }
      }
    },
    renderer: {
      plugins: devtoolsBridgeEnabled
        ? [react(), reactDevtoolsBridge(), workerDebug.renderer]
        : [react(), workerDebug.renderer],
      worker: {
        plugins: () => [workerDebug.worker],
      },
      optimizeDeps: {
        rolldownOptions: {
          output: {
            minify: true,
          },
        },
      },
      resolve: {
        alias: {
          "@renderer": resolve(desktopRoot, "src/renderer/src"),
          ...(profilingEnabled && isBuild
            ? { "react-dom/client": "react-dom/profiling" }
            : {})
        }
      },
      build: {
        minify: "oxc",
        sourcemap: "hidden",
        rolldownOptions: {
          input: {
            index: resolve(desktopRoot, "src/renderer/index.html"),
            "storage-maintenance": resolve(desktopRoot, "src/renderer/storage-maintenance.html"),
          },
          output: {
            codeSplitting: {
              groups: [{
                name(id) {
                  if (id.includes("node_modules")) {
                    if (/[\\/]node_modules[\\/](react|react-dom|scheduler)[\\/]/.test(id)) {
                      return "vendor-react";
                    }
                    if (/[\\/]node_modules[\\/](react-markdown|remark-|unified|mdast-|micromark|markdown-|vfile|hast-)[\\/]/.test(id)) {
                      return "vendor-markdown";
                    }
                    if (/[\\/]node_modules[\\/](@tiptap|prosemirror-|@popperjs|tippy)[\\/]/.test(id)) {
                      return "vendor-tiptap";
                    }
                  }
                },
              }],
            }
          }
        }
      }
    }
  };

  // scripts/build.mjs gives each target a fresh heap. Keep the regular
  // electron-vite config (including dev/preview) usable without the wrapper.
  const target = isBuild ? process.env.PWRAGENT_BUILD_TARGET : undefined;
  if (target === undefined) return config;
  if (target !== "main" && target !== "preload" && target !== "renderer") {
    throw new Error(`Invalid PWRAGENT_BUILD_TARGET: ${target}`);
  }
  return { [target]: config[target] };
});
