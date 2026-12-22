import { NODE_PTY_REQUIRED_FILES } from "./stage-native-prebuilds.mjs";

export function normalizeAsarListing(listing) {
  return listing.map((entry) => entry.replaceAll("\\", "/"));
}

const windowsX64CanvasBindingRoot =
  "/node_modules/@napi-rs/canvas-win32-x64-msvc";

// X.509 3.x imports asn1-schema as a peer, and asn1-schema imports asn1js
// as a peer. Both must resolve from the packaged app's node_modules.
const x509PeerFiles = ["@peculiar/asn1-schema", "asn1js"].flatMap((name) =>
  ["package.json", "build/index.js"].map((file) => ({
    entry: `/node_modules/${name}/${file}`,
    unpacked: false,
  })),
);

// beforePack stages these from each package's Node-API prebuilds, which are
// themselves excluded from the package. Both loaders fall back to
// build/Release, so a missing file here is a startup failure, not a warning.
function stagedNativeFiles(platform) {
  const nodePtyFiles = NODE_PTY_REQUIRED_FILES[platform] ?? [];
  return [
    "/node_modules/better-sqlite3/build/Release/better_sqlite3.node",
    ...nodePtyFiles.map((file) => `/node_modules/node-pty/build/Release/${file}`),
  ].map((entry) => ({ entry, unpacked: true }));
}

export function requiredPackagedRuntimeFiles(platform, arch) {
  const claudePackage = `@anthropic-ai/claude-agent-sdk-${platform}-${arch}`;
  const runtimeFiles = [
    ...stagedNativeFiles(platform),
    ...x509PeerFiles,
    { entry: `/node_modules/${claudePackage}/${platform === "win32" ? "claude.exe" : "claude"}`, unpacked: true },
  ];
  if (platform === "win32") runtimeFiles.push({ entry: "/out/main/pwragent-windows-job.exe", unpacked: true });
  if (platform !== "win32" || arch !== "x64") {
    return runtimeFiles;
  }

  return [
    {
      entry: `${windowsX64CanvasBindingRoot}/package.json`,
      unpacked: false,
    },
    {
      entry: `${windowsX64CanvasBindingRoot}/icudtl.dat`,
      unpacked: true,
    },
    {
      entry: `${windowsX64CanvasBindingRoot}/skia.win32-x64-msvc.node`,
      unpacked: true,
    },
    ...runtimeFiles,
  ];
}

export function missingPackagedRuntimeFiles(listing, platform, arch) {
  const entries = new Set(normalizeAsarListing(listing));
  return requiredPackagedRuntimeFiles(platform, arch)
    .filter(({ entry }) => !entries.has(entry));
}
