import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfigFromFile } from "electron-vite";
import { loadConfigFromFile as loadViteConfigFromFile } from "vite";
import { afterEach, describe, expect, it, vi } from "vitest";

const desktopRoot = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "..",
);
const configPath = resolve(desktopRoot, "electron.vite.config.ts");
const packageJson = JSON.parse(
  await readFile(resolve(desktopRoot, "package.json"), "utf8"),
);
const dependencies = Object.keys(packageJson.dependencies);
const workspacePackages = dependencies.filter(
  (name) => packageJson.dependencies[name].startsWith("workspace:"),
);

afterEach(() => vi.unstubAllEnvs());

async function loadDesktopConfig(command) {
  const result = await loadConfigFromFile(
    {
      command,
      mode: command === "build" ? "production" : "development",
    },
    configPath,
    desktopRoot,
  );
  return result.config;
}

it("resolves the same desktop paths with Vite's native config loader", async () => {
  vi.stubEnv("PWRAGENT_DEV_REACT_DEVTOOLS", "1");
  const expected = await loadDesktopConfig("serve");
  const { config } = await loadViteConfigFromFile(
    { command: "serve", mode: "development" },
    configPath,
    desktopRoot,
    undefined,
    undefined,
    "native",
  );

  for (const target of ["main", "preload", "renderer"]) {
    expect(config[target].build.rolldownOptions.input)
      .toEqual(expected[target].build.rolldownOptions.input);
  }
  expect(config.renderer.resolve.alias).toEqual(expected.renderer.resolve.alias);

  const bridgeTags = (renderer) => renderer.plugins
    .find((plugin) => plugin.name === "pwragent:react-devtools-bridge")
    .transformIndexHtml.handler();
  expect(bridgeTags(config.renderer)).toEqual(bridgeTags(expected.renderer));
});

describe("electron-vite dependency policy", () => {
  it.each(["build", "serve"])(
    "uses supported config-driven externalization for %s",
    async (command) => {
      const config = await loadDesktopConfig(command);
      const mainPlugins = config.main?.plugins ?? [];
      const preloadPlugins = config.preload?.plugins ?? [];

      expect(config.main?.build?.externalizeDeps).toBeTypeOf("object");
      expect(config.preload?.build?.externalizeDeps).toBeTypeOf("object");
      expect(mainPlugins).not.toContainEqual(
        expect.objectContaining({ name: "vite:externalize-deps" }),
      );
      expect(preloadPlugins).not.toContainEqual(
        expect.objectContaining({ name: "vite:externalize-deps" }),
      );
    },
  );

  it("bundles ws and every workspace source package in main", async () => {
    const config = await loadDesktopConfig("build");
    const excluded = config.main.build.externalizeDeps.exclude;

    expect(excluded).toEqual(expect.arrayContaining([
      ...workspacePackages,
      "ws",
    ]));
  });

  it("keeps runtime and optional native dependencies external", async () => {
    const config = await loadDesktopConfig("build");
    const excluded = config.main.build.externalizeDeps.exclude;
    const explicitExternal = config.main.build.rolldownOptions.external;
    const nativeRuntimeDependencies = [
      "@napi-rs/canvas",
      "better-sqlite3",
      "node-pty",
    ];

    expect(dependencies).toEqual(
      expect.arrayContaining(nativeRuntimeDependencies),
    );
    for (const dependency of nativeRuntimeDependencies) {
      expect(excluded).not.toContain(dependency);
    }
    expect(explicitExternal).toEqual([
      "abort-controller",
      "bufferutil",
      "node-fetch",
      "utf-8-validate",
      "zlib-sync",
    ]);
  });

  it("bundles only shared code into preload", async () => {
    const config = await loadDesktopConfig("build");

    expect(config.preload.build.externalizeDeps.exclude).toEqual([
      "@pwragent/shared",
    ]);
  });

  it.each(["main", "preload", "renderer"])(
    "selects only %s for an isolated production build",
    async (target) => {
      vi.stubEnv("PWRAGENT_BUILD_TARGET", target);
      const config = await loadDesktopConfig("build");

      expect(Object.keys(config)).toEqual([target]);
      expect(config[target].build.sourcemap).toBe("hidden");
      expect(config[target].build.minify).toBe("oxc");
    },
  );

  it("ignores build target selection in development", async () => {
    vi.stubEnv("PWRAGENT_BUILD_TARGET", "main");

    expect(Object.keys(await loadDesktopConfig("serve"))).toEqual([
      "main", "preload", "renderer",
    ]);
  });

  it("rejects an invalid target instead of silently skipping the build", async () => {
    vi.stubEnv("PWRAGENT_BUILD_TARGET", "typo");

    await expect(loadDesktopConfig("build")).rejects.toThrow(
      "Invalid PWRAGENT_BUILD_TARGET: typo",
    );
  });
});

it.each(["build", "serve"])("includes the registered Cloudflare public client in %s without a local override", async command => {
  vi.stubEnv("PWRAGENT_CLOUDFLARE_SETUP_CLIENT_ID", undefined);
  const config = await loadDesktopConfig(command);
  expect(JSON.parse(config.main.define.__CLOUDFLARE_SETUP_CLIENT_ID__)).toBe("a792cc8a90fe92e09b9a0e21670d3758");
  vi.stubEnv("PWRAGENT_CLOUDFLARE_SETUP_CLIENT_ID", " distributor-client ");
  expect(JSON.parse((await loadDesktopConfig(command)).main.define.__CLOUDFLARE_SETUP_CLIENT_ID__)).toBe("distributor-client");
});
