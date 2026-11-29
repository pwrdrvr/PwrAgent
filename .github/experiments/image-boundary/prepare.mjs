import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const [variant, directory] = process.argv.slice(2);
const renderer = "apps/desktop/src/renderer/src";
const callers = {
  composer: renderer + "/features/composer/Composer.tsx",
  compact: renderer + "/features/composer/CompactComposer.tsx",
  intake: renderer + "/features/star-map/IntakeDialog.tsx",
};
const detector = renderer + "/features/composer/composer-image-files.ts";
const prologue = renderer + "/main.tsx";
const preserve = "const preservedType = await getAnimationPreservingImageType(file, type);";
const normalize = "const normalized = await normalizeImageFile(file, {";
const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
if (!directory || !["base", "shared-webp", "intake-gif-only"].includes(variant)) {
  throw new Error("Unknown image-boundary replay variant.");
}
if (git("status", "--porcelain", "--untracked-files=no")) {
  throw new Error("The coverage replay requires the unmodified experiment tree.");
}

const consumers = git("grep", "-l", "-w", "getAnimationPreservingImageType", "--", renderer).split("\n")
  .filter((file) => !file.includes("/__tests__/"));
if (JSON.stringify(consumers.sort()) !== JSON.stringify([detector, ...Object.values(callers)].sort())) {
  throw new Error("The image detector's production caller inventory changed.");
}
const manifest = { version: 1, revision: git("rev-parse", "HEAD"), tree: git("rev-parse", "HEAD^{tree}"),
  platform: process.platform, variant, callers: Object.keys(callers) };

const rewrites = new Map();
function rewrite(file, from, to) {
  const content = rewrites.get(file) ?? readFileSync(file, "utf8");
  const occurrences = content.split(from).length - 1;
  if (occurrences !== 1) throw new Error("Unexpected probe anchor in " + file + ": " + from);
  rewrites.set(file, content.replace(from, to));
}

if (variant === "shared-webp") {
  // Exact historical replay from #4727, whose full E2E lane failed the WebP test.
  rewrite(detector, "(header[20]! & 0x02) !== 0", "(header[20]! & 0x00) !== 0");
}
for (const [caller, file] of Object.entries(callers)) {
  const marker = (stage) => 'console.debug("[ci-image-boundary] " + JSON.stringify(['
    + JSON.stringify(caller) + ", " + JSON.stringify(stage) + ", type]));\n          ";
  // Replay the intake-specific behavior from before #3048 while preserving
  // the current surrounding paths, types, and support for animated GIF.
  const decision = caller === "intake" && variant === "intake-gif-only"
    ? 'const preservedType = type.toLowerCase() === "image/webp" ? undefined : await getAnimationPreservingImageType(file, type);'
    : preserve;
  rewrite(file, preserve, marker("attachment") + decision);
  rewrite(file, normalize, marker("normalize") + normalize);
}
rewrite(prologue, "const uninstallGlobalErrorHandlers =",
  'performance.mark("pwragent-ci-image-boundary-installed");\n\nconst uninstallGlobalErrorHandlers =');
for (const [file, content] of rewrites) writeFileSync(file, content);
mkdirSync(directory, { recursive: true });
writeFileSync(path.join(directory, "manifest.json"), JSON.stringify(manifest));
