import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readdir, readlink, rename, rm } from "node:fs/promises";
import { createWriteStream } from "node:fs";
import { join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import { promisify } from "node:util";
import { sha256File } from "../managed-git-verify";

import { MANAGED_EMBEDDING_MODEL, MANAGED_EMBEDDING_RUNTIME } from "./managed-embedding-manifest";

type Artifact = Pick<typeof MANAGED_EMBEDDING_MODEL, "name" | "bytes" | "sha256" | "url">;
export type InstalledEmbeddingArtifacts = { model: string; server: string };

const run = promisify(execFile);
const DOWNLOAD_HOSTS = new Set([
  "github.com", "release-assets.githubusercontent.com",
  "huggingface.co", "us.aws.cdn.hf.co", "cas-bridge.xethub.hf.co", "cdn-lfs.huggingface.co",
]);

export function managedEmbeddingArtifactPaths(directory: string): InstalledEmbeddingArtifacts {
  return {
    model: join(directory, MANAGED_EMBEDDING_MODEL.name),
    server: join(directory, MANAGED_EMBEDDING_RUNTIME.archiveRoot, "llama-server"),
  };
}

async function artifactResponse(source: string, signal: AbortSignal): Promise<Response> {
  let url = new URL(source);
  for (let redirects = 0; redirects <= 5; redirects++) {
    if (url.protocol !== "https:" || url.port || url.username || url.password || !DOWNLOAD_HOSTS.has(url.hostname)) {
      throw new Error("The model download redirected to an unapproved host.");
    }
    const response = await fetch(url, { signal, redirect: "manual" });
    if (response.status === 200 && response.body) return response;
    const location = response.headers.get("location");
    await response.body?.cancel();
    if (response.status < 300 || response.status >= 400 || !location) break;
    url = new URL(location, url);
  }
  throw new Error("The model download source did not return the expected file.");
}

async function fetchArtifact(artifact: Artifact, destination: string, signal: AbortSignal, progress: (bytes: number) => void) {
  const response = await artifactResponse(artifact.url, signal);
  const contentLength = response.headers.get("content-length");
  if (contentLength !== null && Number(contentLength) !== artifact.bytes) {
    await response.body?.cancel();
    throw new Error("The downloaded file size does not match the pinned artifact.");
  }
  let bytes = 0;
  const meter = new Transform({
    transform(data: Buffer, _encoding, callback) {
      bytes += data.length;
      if (bytes > artifact.bytes) return callback(new Error("The downloaded file exceeds its pinned size."));
      progress(bytes);
      callback(null, data);
    },
  });
  await pipeline(Readable.fromWeb(response.body as unknown as NodeReadableStream<Uint8Array>), meter, createWriteStream(destination, { flags: "wx", mode: 0o600 }), { signal });
  if (bytes !== artifact.bytes || await sha256File(destination, signal) !== artifact.sha256) {
    throw new Error("The downloaded file does not match its pinned checksum.");
  }
}

async function unpackRuntime(archive: string, directory: string, signal: AbortSignal) {
  const args = { signal, maxBuffer: 64 * 1024, env: { PATH: "/usr/bin:/bin", LC_ALL: "C" } };
  const { stdout } = await run("/usr/bin/tar", ["-tf", archive], args);
  // This pinned upstream archive is deliberately flat below one directory.
  const prefix = MANAGED_EMBEDDING_RUNTIME.archiveRoot;
  const members = stdout.trimEnd().split("\n");
  if (members.length > 256 || !members.includes(prefix + "/llama-server")
    || members.some((name) => name !== prefix + "/" && (
      !name.startsWith(prefix + "/") || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(name.slice(prefix.length + 1))
    ))) throw new Error("The llama.cpp archive layout is unexpected.");
  const listing = await run("/usr/bin/tar", ["-tvf", archive], args);
  if (listing.stdout.trimEnd().split("\n").some((entry) => {
    if (entry.startsWith("-") || (entry.startsWith("d") && entry.endsWith(prefix + "/"))) return false;
    if (!entry.startsWith("l")) return true;
    const target = entry.split(" -> ")[1];
    return !target || !members.includes(prefix + "/" + target);
  })) throw new Error("The llama.cpp archive contains an unexpected link or entry.");
  await run("/usr/bin/tar", ["-xf", archive, "-C", directory, "--no-same-owner", "--no-same-permissions"], args);
}

async function runtimeMatchesPin(directory: string, signal: AbortSignal): Promise<boolean> {
  const root = join(directory, MANAGED_EMBEDDING_RUNTIME.archiveRoot);
  if (!(await lstat(root)).isDirectory()) return false;
  const names = (await readdir(root)).sort();
  if (names.length > 256 || !names.includes("llama-server")) return false;
  const inventory = [];
  let bytes = 0;
  for (const name of names) {
    signal.throwIfAborted();
    const file = join(root, name);
    const entry = await lstat(file);
    if (entry.isSymbolicLink()) {
      inventory.push([name, "link", await readlink(file)]);
    } else if (entry.isFile()) {
      bytes += entry.size;
      if (bytes > 64 * 1024 * 1024 || (name === "llama-server" && (entry.mode & 0o111) === 0)) return false;
      inventory.push([name, "file", await sha256File(file, signal)]);
    } else {
      return false;
    }
  }
  return createHash("sha256").update(JSON.stringify(inventory)).digest("hex") === MANAGED_EMBEDDING_RUNTIME.extractedSha256;
}

export async function readManagedEmbeddingArtifacts(directory: string, signal: AbortSignal) {
  const paths = managedEmbeddingArtifactPaths(directory);
  try {
    const model = await lstat(paths.model);
    if (model.isFile() && model.size === MANAGED_EMBEDDING_MODEL.bytes
      && await sha256File(paths.model, signal) === MANAGED_EMBEDDING_MODEL.sha256
      && await runtimeMatchesPin(directory, signal)) return paths;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  signal.throwIfAborted();
  return undefined;
}

export async function installManagedEmbeddingArtifacts(
  directory: string,
  signal: AbortSignal,
  progress: (bytes: number) => void,
): Promise<InstalledEmbeddingArtifacts> {
  const existing = await readManagedEmbeddingArtifacts(directory, signal);
  if (existing) return existing;

  // The destination includes the pinned model and runtime revisions and is
  // writable only by the profile owner. Never replace a usable installation
  // until both downloads and the unpack have succeeded.
  const parent = join(directory, "..");
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const stage = await mkdtemp(join(parent, ".embedding-install-"));
  try {
    const paths = managedEmbeddingArtifactPaths(stage);
    const archive = join(stage, MANAGED_EMBEDDING_RUNTIME.name);
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(10 * 60_000)]);
    await fetchArtifact(MANAGED_EMBEDDING_MODEL, paths.model, deadline, progress);
    await fetchArtifact(MANAGED_EMBEDDING_RUNTIME, archive, deadline, (bytes) => progress(MANAGED_EMBEDDING_MODEL.bytes + bytes));
    await unpackRuntime(archive, stage, deadline);
    if (!await runtimeMatchesPin(stage, deadline)) throw new Error("The extracted llama.cpp runtime does not match the pinned files.");
    await rm(archive);
    deadline.throwIfAborted();
    // Same-filesystem rename publishes the complete install. Another owner
    // may have published the same pin while this one was downloading.
    try {
      await rename(stage, directory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOTEMPTY" && (error as NodeJS.ErrnoException).code !== "EEXIST") {
        throw error;
      }
      const concurrent = await readManagedEmbeddingArtifacts(directory, deadline);
      if (concurrent) return concurrent;
      // Quarantine a corrupt generation only after verifying the replacement.
      const quarantine = await mkdtemp(join(parent, ".embedding-old-"));
      try {
        deadline.throwIfAborted();
        await rename(directory, join(quarantine, "corrupt"));
        await rename(stage, directory);
      } finally {
        await rm(quarantine, { recursive: true, force: true });
      }
    }
    return managedEmbeddingArtifactPaths(directory);
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}
