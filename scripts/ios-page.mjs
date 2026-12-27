// Open the real iPhone page in a browser at iPhone size. Swift and the
// computers are stand-ins. Everything else is the bundle that Xcode builds.
import { cpSync, mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
// Playwright is a desktop development dependency.
export const playwright = createRequire(join(root, "apps/desktop/package.json"))("@playwright/test");
export const pairedId = n => "00000000-0000-4000-8000-00000000000" + n;

/**
 * Bundle the page into `out`, with a module whose named exports each return the
 * machines of one scene, the paired one first. The page's own policy forbids
 * evaluating a scene there. `source` can be an older page, to compare.
 */
export async function buildPage(out, scenes, source = join(root, "apps/ios")) {
  const viewer = join(root, "packages/federation/relay/viewer.ts");
  mkdirSync(out, { recursive: true });
  const fake = join(out, "fake-viewer.ts");
  writeFileSync(fake, `export * from ${JSON.stringify(viewer)};
import * as kit from ${JSON.stringify(join(root, "scripts/ios-workflow-fixture.mjs"))};
import * as scenes from ${JSON.stringify(scenes)};
globalThis.kit = kit;
const fleet = globalThis.fleet = kit.workflowFleet(scenes[globalThis.__scene](kit));
export const openViewer = fleet.openViewer;
`);
  cpSync(join(source, "Web"), join(out, "Web"), { recursive: true });
  await build({
    entryPoints: [join(source, "client.ts")], bundle: true, platform: "browser", target: "safari18",
    outfile: join(out, "Web/client.js"), logLevel: "error",
    plugins: [{
      name: "fake-owner",
      setup(b) { b.onResolve({ filter: /relay\/viewer$/ }, ({ importer }) => importer.startsWith(out) || importer === scenes || /ios-(inbox|workflow)-fixture/.test(importer) ? undefined : { path: fake }); },
    }],
  });
  return pathToFileURL(join(out, "Web/index.html")).href;
}

/** Open it on one scene, by name. Tests reach its computers through `fleet`. */
export async function openPage(browser, url, scene, { width = 390, height = 844, ...context } = {}) {
  const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 2, hasTouch: true, ...context });
  const key = "A".repeat(43);
  const host = { id: pairedId(1), hostname: "studio.example.com", label: "Studio", key, team: "team.cloudflareaccess.com", device: key, protocol: 3, provisioned: true };
  page.setDefaultTimeout(5000);
  page.errors = [];
  page.on("pageerror", error => page.errors.push(error.message));
  await page.addInitScript(`(() => {
    globalThis.__scene = ${JSON.stringify(scene)};
    const kept = globalThis.__kept = {};
    window.webkit = { messageHandlers: { phone: { postMessage: async ({ action, slot, data }) => {
      if (action === "read" && slot === "hosts") return ${JSON.stringify(JSON.stringify([host]))};
      if (action === "public") return "${key}";
      if (action === "open") return "ready";
      if (action === "next") return new Promise(() => {});
      if (action === "write" || action === "writeLocal") kept[action + slot] = data;
      return kept[action === "read" ? "write" + slot : action === "readLocal" ? "writeLocal" + slot : ""] ?? "";
    } } } };
  })();`);
  await page.goto(url);
  return page;
}
