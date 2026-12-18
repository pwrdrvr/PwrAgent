import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { gzipSync } from "node:zlib";
import { expect, it } from "vitest";

const desktop = createRequire(new URL("../apps/desktop/package.json", import.meta.url));
const builder = createRequire(desktop.resolve("electron-builder"));
const appBuilder = createRequire(builder.resolve("app-builder-lib"));
const rebuild = createRequire(appBuilder.resolve("@electron/rebuild"));
const nodeGyp = rebuild.resolve("node-gyp/bin/node-gyp.js");
const { create } = desktop("tar");
const run = promisify(execFile);
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

it.each([
  { valid: true, split: true },
  { valid: false, split: false },
])("installs node-gyp headers only with a valid checksum (valid: $valid, split: $split)", async ({ valid, split }) => {
  const root = await mkdtemp(join(tmpdir(), "pwragent-node-gyp-"));
  const server = createServer();
  try {
    const release = `node-v${process.versions.node}`;
    const header = "include/node/node.h";
    const tarball = `${release}-headers.tar.gz`;
    const archive = join(root, tarball);
    await mkdir(join(root, release, "include/node"), { recursive: true });
    await writeFile(join(root, release, header), "test header\n");
    await create({ cwd: root, file: archive, gzip: { level: 0 } }, [release]);
    const archiveBytes = await readFile(archive);
    // A valid concatenated gzip stream can reach the tar end marker while
    // another gzip member is still in transit.
    const tail = gzipSync("");
    const bytes = split ? Buffer.concat([archiveBytes, tail]) : archiveBytes;
    const lib = Buffer.from("test library");
    const checksums = [
      `${sha256(valid ? bytes : Buffer.alloc(0))}  ${tarball}`,
      `${sha256(lib)}  win-${process.arch}/node.lib`,
    ].join("\n");
    const assets = new Map([
      [`/v${process.versions.node}/${tarball}`, bytes],
      [`/v${process.versions.node}/SHASUMS256.txt`, checksums],
      [`/v${process.versions.node}/win-${process.arch}/node.lib`, lib],
    ]);
    server.on("request", (request, response) => {
      const body = assets.get(request.url);
      if (split && body === bytes) {
        response.writeHead(200).write(archiveBytes);
        const timer = setTimeout(() => response.end(tail), 150);
        response.once("close", () => clearTimeout(timer));
        return;
      }
      response.writeHead(body === undefined ? 404 : 200).end(body);
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");

    const devDir = join(root, "dev");
    // Keep proxy, npm, and user settings out of this loopback-only child.
    const env = {
      HOME: root,
      USERPROFILE: root,
      TMPDIR: root,
      TMP: root,
      TEMP: root,
      SystemRoot: process.env.SystemRoot,
    };
    const installation = run(process.execPath, [
      nodeGyp, "install", `--dist-url=http://127.0.0.1:${server.address().port}`, `--devdir=${devDir}`,
    ], { cwd: root, env });
    const installedHeader = join(devDir, process.versions.node, header);
    if (valid) {
      await installation;
      await expect(readFile(installedHeader, "utf8")).resolves.toBe("test header\n");
      await expect(readFile(join(devDir, process.versions.node, "download.tar.gz")))
        .rejects.toMatchObject({ code: "ENOENT" });
    } else {
      await expect(installation).rejects.toThrow(/not match remote/);
      await expect(readFile(installedHeader)).rejects.toMatchObject({ code: "ENOENT" });
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await rm(root, { recursive: true, force: true });
  }
});
