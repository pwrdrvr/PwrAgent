import { execFile } from "node:child_process";
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, readlink, rm, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { zipSync } from "fflate";
import * as tar from "tar";
import { afterEach, expect, it } from "vitest";
import { exportWorkspaceArchive, importWorkspaceArchive } from "../federation/thread-workspace-archive";

const roots: string[] = [];
const run = promisify(execFile);
const require = createRequire(import.meta.url);
async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), "pwragent-workspace-archive-"));
  roots.push(root);
  const source = path.join(root, "source");
  const staging = path.join(root, "staging");
  const destination = path.join(root, "destination");
  await Promise.all([source, staging, destination].map((directory) => mkdir(directory)));
  return { root, source, staging, destination };
}
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

it.each(["darwin", "linux", "win32"])("transfers binary files and empty directories to %s using the required archive format", async (platform) => {
  const { source, staging, destination } = await fixture();
  await mkdir(path.join(source, "nested", "empty"), { recursive: true });
  const binary = Buffer.from([0, 255, 128, 13, 10]);
  await writeFile(path.join(source, "nested", "data.bin"), binary);
  const archive = await exportWorkspaceArchive(source, staging, platform);
  expect(archive.format).toBe(process.platform === "win32" || platform === "win32" ? "zip" : "tar.gz");
  await importWorkspaceArchive(destination, staging, archive);
  expect(await readFile(path.join(destination, "nested", "data.bin"))).toEqual(binary);
  expect((await lstat(path.join(destination, "nested", "empty"))).isDirectory()).toBe(true);
});

it("transfers an empty workspace", async () => {
  const { source, staging, destination } = await fixture();
  const archive = await exportWorkspaceArchive(source, staging, process.platform);
  await importWorkspaceArchive(destination, staging, archive);
  expect((await lstat(destination)).isDirectory()).toBe(true);
});

it.each(["linux", "win32"])("transfers leading @ filenames literally to %s", async (platform) => {
  const { source, staging, destination } = await fixture();
  await mkdir(path.join(source, "@directory"));
  await writeFile(path.join(source, "@notes.txt"), "ordinary notes\n");
  await writeFile(path.join(source, "@directory", "@nested.txt"), "nested notes\n");
  const archive = await exportWorkspaceArchive(source, staging, platform);
  await importWorkspaceArchive(destination, staging, archive);
  expect(await readFile(path.join(destination, "@notes.txt"), "utf8")).toBe("ordinary notes\n");
  expect(await readFile(path.join(destination, "@directory", "@nested.txt"), "utf8")).toBe("nested notes\n");
});

it.skipIf(process.platform === "win32")("does not expand an excluded external archive through a leading @ filename", async () => {
  const { root, source, staging, destination } = await fixture();
  const external = path.join(root, "external");
  await mkdir(external);
  await writeFile(path.join(external, "private.txt"), "private external bytes\n");
  await tar.c({ cwd: external, file: path.join(root, "backup.tar") }, ["private.txt"]);
  await symlink("../backup.tar", path.join(source, "backup.tar"));
  await writeFile(path.join(source, "@backup.tar"), "ordinary workspace bytes\n");
  const archive = await exportWorkspaceArchive(source, staging, "linux");
  await importWorkspaceArchive(destination, staging, archive);
  expect(await readFile(path.join(destination, "@backup.tar"), "utf8")).toBe("ordinary workspace bytes\n");
  await expect(lstat(path.join(destination, "private.txt"))).rejects.toMatchObject({ code: "ENOENT" });
  await expect(lstat(path.join(destination, "backup.tar"))).rejects.toMatchObject({ code: "ENOENT" });
});

it.skipIf(process.platform === "win32")("preserves executable files and internal tar links while omitting external links", async () => {
  const { root, source, staging, destination } = await fixture();
  await writeFile(path.join(source, "run.sh"), "#!/bin/sh\nexit 0\n");
  await chmod(path.join(source, "run.sh"), 0o755);
  await symlink("run.sh", path.join(source, "internal-link"));
  await symlink("missing-target", path.join(source, "dangling-link"));
  await writeFile(path.join(root, "external.txt"), "private bytes\n");
  await symlink("../external.txt", path.join(source, "external-link"));
  const archive = await exportWorkspaceArchive(source, staging, "linux");
  expect(archive.warnings).toContain("1 symlink(s) were omitted from the workspace archive.");
  await importWorkspaceArchive(destination, staging, archive);
  expect(await readlink(path.join(destination, "internal-link"))).toBe("run.sh");
  expect(await readlink(path.join(destination, "dangling-link"))).toBe("missing-target");
  // Group/other execution is governed by the receiver's umask. The explicit
  // subprocess matrix below checks every permission bit under 0022 and 0077.
  expect((await lstat(path.join(destination, "run.sh"))).mode & 0o100).toBe(0o100);
  await expect(lstat(path.join(destination, "external-link"))).rejects.toMatchObject({ code: "ENOENT" });
});

it.skipIf(process.platform === "win32").each([
  { mask: 0o022, expected: [0o755, 0o751, 0o700, 0o644, 0o640, 0o600, 0o755, 0o755, 0o755] },
  { mask: 0o077, expected: [0o700, 0o700, 0o700, 0o600, 0o600, 0o600, 0o700, 0o700, 0o700] },
])("applies receiver umask $mask without transferring privileged modes", async ({ mask, expected }) => {
  const { root } = await fixture();
  // umask is process-wide, even its deprecated getter writes it twice. Only
  // this dedicated child sets it; no test worker or sibling test is affected.
  const { stdout } = await run(process.execPath, [
    "--import", require.resolve("tsx"),
    fileURLToPath(new URL("./fixtures/workspace-archive-permissions.ts", import.meta.url)),
    root, String(mask),
  ]);
  expect(JSON.parse(stdout)).toEqual({ modes: expected, executable: true, links: true, externalOmitted: true });
});

it.skipIf(process.platform === "win32")("omits all symlinks and warns when Windows requires ZIP", async () => {
  const { source, staging, destination } = await fixture();
  await writeFile(path.join(source, "data.txt"), "file bytes\n");
  await symlink("data.txt", path.join(source, "link"));
  const archive = await exportWorkspaceArchive(source, staging, "win32");
  expect(archive.warnings).toContain("ZIP workspaces do not transfer symlinks.");
  await importWorkspaceArchive(destination, staging, archive);
  await expect(lstat(path.join(destination, "link"))).rejects.toMatchObject({ code: "ENOENT" });
  expect(await readFile(path.join(destination, "data.txt"), "utf8")).toBe("file bytes\n");
});

it.each(["../escape.txt", ".git/config", "/absolute.txt"])("rejects unsafe ZIP path %s before extracting", async (file) => {
  const { root, staging, destination } = await fixture();
  const bytes = zipSync({ [file]: Buffer.from("unsafe") });
  await expect(importWorkspaceArchive(destination, staging, { format: "zip", dataBase64: Buffer.from(bytes).toString("base64"), warnings: [] }))
    .rejects.toThrow("Unsafe");
  await expect(lstat(path.join(root, "escape.txt"))).rejects.toMatchObject({ code: "ENOENT" });
});

it("rejects ZIP paths nested under a file before extraction", async () => {
  const { staging, destination } = await fixture();
  const bytes = zipSync({ file: Buffer.from("parent"), "file/child": Buffer.from("child") });
  await expect(importWorkspaceArchive(destination, staging, { format: "zip", dataBase64: Buffer.from(bytes).toString("base64"), warnings: [] }))
    .rejects.toThrow("nested under a file or symlink");
  await expect(lstat(path.join(destination, "file"))).rejects.toMatchObject({ code: "ENOENT" });
});

it("rejects excessive declared ZIP expansion before decompressing", async () => {
  const { staging, destination } = await fixture();
  const bytes = Buffer.from(zipSync({ file: Buffer.from("small") }));
  const central = bytes.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
  // Declare a 129 MiB expansion over a few compressed bytes. fflate rejects an
  // implausible declared expansion ratio (over 1032:1) before invoking the
  // import filter, so the guard fires inside the unzip call rather than the
  // importWorkspaceArchive size check; either way nothing is decompressed or
  // written. Accept any rejection and prove the destination stays empty.
  bytes.writeUInt32LE(129 * 1024 * 1024, central + 24);
  await expect(importWorkspaceArchive(destination, staging, { format: "zip", dataBase64: bytes.toString("base64"), warnings: [] }))
    .rejects.toThrow();
  expect(await readdir(destination)).toEqual([]);
});

it.skipIf(process.platform === "win32")("rejects an incoming tar link outside the workspace", async () => {
  const { source, staging, destination } = await fixture();
  await symlink("../external", path.join(source, "link"));
  const file = path.join(staging, "unsafe.tar.gz");
  await tar.c({ cwd: source, file, gzip: true }, ["link"]);
  await expect(importWorkspaceArchive(destination, staging, { format: "tar.gz", dataBase64: (await readFile(file)).toString("base64"), warnings: [] }))
    .rejects.toThrow("Unsafe");
  await expect(lstat(path.join(destination, "link"))).rejects.toMatchObject({ code: "ENOENT" });
});

it.skipIf(process.platform === "win32").each(["..", ".git"])("rejects incoming tar paths prefixed by %s before extraction", async (prefix) => {
  const { root, source, staging, destination } = await fixture();
  await writeFile(path.join(source, "config"), "unsafe");
  const file = path.join(staging, "unsafe.tar.gz");
  await tar.c({ cwd: source, file, gzip: true, prefix }, ["config"]);
  await expect(importWorkspaceArchive(destination, staging, { format: "tar.gz", dataBase64: (await readFile(file)).toString("base64"), warnings: [] }))
    .rejects.toThrow("Unsafe");
  await expect(lstat(path.join(root, "config"))).rejects.toMatchObject({ code: "ENOENT" });
  await expect(lstat(path.join(destination, ".git"))).rejects.toMatchObject({ code: "ENOENT" });
});

it.skipIf(process.platform === "win32")("rejects tar entries nested under an internal symlink before extraction", async () => {
  const { source, staging, destination } = await fixture();
  await mkdir(path.join(source, "directory"));
  await writeFile(path.join(source, "directory", "child"), "bytes");
  await symlink("directory", path.join(source, "link"));
  const file = path.join(staging, "unsafe.tar.gz");
  await tar.c({ cwd: source, file, gzip: true, noDirRecurse: true }, ["link", "link/child"]);
  await expect(importWorkspaceArchive(destination, staging, { format: "tar.gz", dataBase64: (await readFile(file)).toString("base64"), warnings: [] }))
    .rejects.toThrow("nested under a file or symlink");
  await expect(lstat(path.join(destination, "link"))).rejects.toMatchObject({ code: "ENOENT" });
});
