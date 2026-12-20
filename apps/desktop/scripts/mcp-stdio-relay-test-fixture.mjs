import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, release, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildMcpStdioRelay, mcpStdioRelayName, mcpStdioRelayTarget } from "./build-mcp-stdio-relay.mjs";

const repo = fileURLToPath(new URL("../../..", import.meta.url));
const source = join(repo, "apps/desktop/native/mcp-stdio-relay");
const binary = mcpStdioRelayName();
const hash = (data) => createHash("sha256").update(data).digest("hex");

export function supportsMcpStdioRelayTests(platform = process.platform, arch = process.arch, kernelRelease = release()) {
  if (arch !== "arm64" && arch !== "x64") return false;
  if (platform === "darwin") return true;
  const [major, minor] = kernelRelease.split(".").map(Number);
  return platform === "linux" && (major > 6 || (major === 6 && minor >= 5));
}

function sourceFiles(directory) {
  return readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)).flatMap((entry) => {
    const filename = join(directory, entry.name);
    if (entry.isDirectory()) return sourceFiles(filename);
    if (entry.isFile()) return [filename];
    throw new Error(`Unsupported relay input: ${filename}`);
  });
}

function hasCargoConfig() {
  const cargoHomes = [process.env.CARGO_HOME ?? join(homedir(), ".cargo")];
  for (let directory = repo; ; directory = dirname(directory)) {
    cargoHomes.push(join(directory, ".cargo"));
    if (directory === dirname(directory)) break;
  }
  return cargoHomes.some((directory) => ["config", "config.toml"].some((file) => existsSync(join(directory, file))));
}

export function mcpStdioTestArtifactKey() {
  if (!supportsMcpStdioRelayTests()) return undefined;
  // Cargo config and compiler overrides can inject inputs outside the crate.
  // Use the normal source build whenever those settings are present.
  if (hasCargoConfig() || Object.keys(process.env).some((name) =>
    name !== "CARGO_BUILD_JOBS" && process.env[name]
    && /^(?:CARGO_(?:BUILD|PROFILE|TARGET|SOURCE|PATCH|REGISTR)|RUSTC(?:_|$)|RUSTDOC(?:_|$)|RUSTFLAGS$|CARGO_ENCODED_RUSTFLAGS$|(?:CC|CXX|LD|AR|CFLAGS|CXXFLAGS|CPPFLAGS|LDFLAGS)(?:_|$)|(?:SDKROOT|LIBRARY_PATH|CPATH|RUSTUP_TOOLCHAIN)$)/.test(name))) return undefined;
  const command = (file, ...args) => execFileSync(file, args, { cwd: repo, encoding: "utf8", timeout: 5_000 }).trim();
  const files = [
    ...sourceFiles(source),
    fileURLToPath(new URL("./build-mcp-stdio-relay.mjs", import.meta.url)),
    fileURLToPath(import.meta.url),
  ];
  const key = hash(JSON.stringify({
    target: mcpStdioRelayTarget(process.platform, process.arch),
    image: [process.env.ImageOS, process.env.ImageVersion],
    rustc: command("rustc", "-vV"),
    cargo: command("cargo", "-vV"),
    cc: command("cc", "--version"),
    platformTools: process.platform === "darwin"
      ? [command("xcrun", "--sdk", "macosx", "--show-sdk-build-version"), command("xcodebuild", "-version")]
      : [command("ld", "--version"), command("getconf", "GNU_LIBC_VERSION")],
    files: files.map((file) => [file.slice(repo.length), hash(readFileSync(file))]),
  }));
  return `mcp-stdio-relay-test-${key}`;
}

function buildArtifact(directory) {
  const key = mcpStdioTestArtifactKey();
  if (!key) throw new Error("Expected the standard Rust MCP relay test toolchain");
  const buildRoot = mkdtempSync(join(tmpdir(), "mcp-stdio-relay-build-"));
  try {
    const destination = join(directory, binary);
    buildMcpStdioRelay({ outputRoot: buildRoot, destination });
    writeFileSync(join(directory, "fixture.json"), JSON.stringify({ key, sha256: hash(readFileSync(destination)) }));
    return key;
  } finally {
    rmSync(buildRoot, { recursive: true, force: true });
  }
}

function restoreTestBinary(directory, destination, key) {
  if (!key) return false;
  const manifest = JSON.parse(readFileSync(join(directory, "fixture.json"), "utf8"));
  const input = join(directory, binary);
  if (manifest.key !== key || !lstatSync(input).isFile()) return false;
  const bytes = readFileSync(input);
  if (bytes.length === 0 || hash(bytes) !== manifest.sha256) return false;
  mkdirSync(dirname(destination), { recursive: true });
  writeFileSync(destination, bytes);
  chmodSync(destination, 0o755);
  return true;
}

export function prepareMcpStdioTestBinary(root) {
  const destination = join(root, binary);
  const directory = process.env.PWRAGENT_MCP_STDIO_TEST_ARTIFACT;
  if (directory) {
    try {
      if (restoreTestBinary(directory, destination, mcpStdioTestArtifactKey())) return "artifact";
    } catch (error) {
      console.warn(`MCP stdio test artifact unavailable: ${error.message}`);
    }
  }
  buildMcpStdioRelay({ outputRoot: root, destination });
  return "source";
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [operation, directory] = process.argv.slice(2);
  if (operation === "key") {
    const key = mcpStdioTestArtifactKey();
    if (key) console.log(key);
  } else if (operation === "publish" && directory) {
    console.log(`Published fixture inputs as ${buildArtifact(directory)}`);
  } else if (operation === "prepare" && directory) {
    console.log(`MCP stdio test fixture: ${prepareMcpStdioTestBinary(directory)}`);
  } else {
    throw new Error("Expected key, publish <directory>, or prepare <directory>");
  }
}
