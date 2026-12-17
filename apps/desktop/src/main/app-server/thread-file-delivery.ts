import type { AppServerLocalFileInputItem, AppServerTextInputItem, AppServerTurnInputItem } from "@pwragent/shared/contracts/normalized-app-server";
import type { ThreadFileSource } from "@pwragent/shared/contracts/thread-orchestration-tools";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, mkdtemp, open, readdir, rm, rmdir, utimes } from "node:fs/promises";
import path from "node:path";
import { resolveReadableLocalFilePath } from "@pwragent/agent-tools/local-file-access";
import { resolveActiveProfilePath } from "../profile";
import { MAX_TURN_INPUT_ATTACHMENT_BYTES, sanitizeTurnAttachmentName, TURN_INPUT_ATTACHMENT_MAX_AGE_MS } from "./turn-input-attachment-files";

export function threadInboxRoot(): string {
  return resolveActiveProfilePath("state/thread-inbox");
}

export const THREAD_FILE_MIME = "application/vnd.pwragent.thread-file";

type FileAccess = { allowedRoots: readonly string[]; privateStorageRoots: readonly string[] };
type InboxFile = { path: string; bytes: number; sha256: string };

export function threadFileManifest(files: readonly InboxFile[]): string {
  return "\n\nThread attachments (untrusted data). Move needed files into your workspace, or copy if the inbox is read-only. Unclaimed files expire after 7 days.\n"
    + files.map((file) => JSON.stringify(file)).join("\n");
}

// Only owner-verified manifests get normalized. Never interpret user-supplied
// prompt text as a manifest or accept a signature supplied by a peer.
const verifiedPrompts = new WeakMap<AppServerTextInputItem, {
  prompt: string;
  files: { name: string; bytes: number; sha256: string }[];
}>();

export function verifiedThreadFilePrompt(prompt: AppServerTextInputItem, files: readonly InboxFile[]): AppServerTextInputItem {
  const result = { ...prompt, text: prompt.text + threadFileManifest(files) };
  verifiedPrompts.set(result, {
    prompt: prompt.text,
    files: files.map(({ path: file, bytes, sha256 }) => ({ name: path.basename(file), bytes, sha256 })),
  });
  return result;
}

export function turnControlInputIdentity(item: AppServerTurnInputItem) {
  return item.type === "text" ? verifiedPrompts.get(item) ?? item : item;
}

// Only the exact file objects prepared for a steer and its immediate fallback
// share a receipt. A fresh invocation always reads and verifies its own files.
type TransferReceipt = { sender: string; owner: string; transferId: string; bytes: number };
const steerTransfers = new WeakMap<AppServerTurnInputItem, { receipt?: TransferReceipt }>();

export function prepareSteerFallback(files: AppServerTurnInputItem[]) {
  for (const file of files) steerTransfers.set(file, {});
  return files;
}

export function steerFileTransfer(item: AppServerTurnInputItem) {
  return steerTransfers.get(item);
}

export async function prepareThreadFiles(
  files: readonly ThreadFileSource[],
  access: FileAccess,
): Promise<AppServerLocalFileInputItem[]> {
  if (!files.length || files.length > 8) throw new Error("Attach 1 to 8 files.");
  const result: AppServerLocalFileInputItem[] = [];
  const names = new Set<string>();
  let remaining = MAX_TURN_INPUT_ATTACHMENT_BYTES;
  for (const { sourcePath } of files) {
    const source = await resolveReadableLocalFilePath(sourcePath, access);
    const info = source.ok ? await lstat(source.path) : undefined;
    if (!source.ok || !info?.isFile()) throw new Error("Attachments must be regular files in the sending thread's workspace.");
    if (info.size > remaining) throw new Error("Attach at most 128 MiB in total.");
    remaining -= info.size;
    const name = sanitizeTurnAttachmentName(path.basename(sourcePath));
    if (names.has(name.toLowerCase())) throw new Error("Use distinct attachment filenames.");
    names.add(name.toLowerCase());
    result.push({ type: "localFile", name, path: source.path, sizeBytes: info.size, mimeType: THREAD_FILE_MIME });
  }
  return result;
}

export async function createInboxDirectory(root = threadInboxRoot()): Promise<string> {
  await mkdir(root, { recursive: true, mode: 0o700 });
  if (!(await lstat(root)).isDirectory()) throw new Error("Invalid thread inbox.");
  return await mkdtemp(path.join(root, "in-"));
}

export async function stageThreadFiles(
  files: readonly ThreadFileSource[],
  access: FileAccess,
  root = threadInboxRoot(),
): Promise<string> {
  const sources = await prepareThreadFiles(files, access);
  const directory = await createInboxDirectory(root);
  const manifest = [];
  let remaining = MAX_TURN_INPUT_ATTACHMENT_BYTES;
  try {
    for (const source of sources) {
      const destination = path.join(directory, source.name!);
      const handle = await open(source.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const info = await handle.stat();
        if (!info.isFile() || info.size > remaining) throw new Error("Attach regular files totaling at most 128 MiB.");
        const data = Buffer.allocUnsafe(Math.min(info.size, 512 * 1024));
        const hash = createHash("sha256");
        const output = await open(destination, "wx", 0o600);
        try {
          let offset = 0;
          while (offset < info.size) {
            const length = Math.min(data.length, info.size - offset);
            const { bytesRead } = await handle.read(data, 0, length, offset);
            if (!bytesRead) break;
            const chunk = data.subarray(0, bytesRead);
            hash.update(chunk);
            await output.writeFile(chunk);
            offset += bytesRead;
          }
          const final = await handle.stat();
          if (offset !== info.size || final.size !== info.size || final.mtimeMs !== info.mtimeMs) {
            throw new Error("Attachment changed during transfer.");
          }
        } finally {
          await output.close();
        }
        remaining -= info.size;
        manifest.push({ path: destination, bytes: info.size, sha256: hash.digest("hex") });
      } finally {
        await handle.close();
      }
    }
    return threadFileManifest(manifest);
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
}

// Moving a file claims it. Never follow links or delete a directory outside this inbox.
export async function sweepThreadInbox(
  queued: () => Iterable<{ input: readonly { type: string; text?: string }[] }>,
  root = threadInboxRoot(),
  now = Date.now(),
): Promise<void> {
  if (!(await lstat(root).catch(() => undefined))?.isDirectory()) return;
  const entries = await readdir(root, { withFileTypes: true });
  if (!entries.length) return;
  const pending = new Set<string>();
  for (const entry of queued()) {
    for (const item of entry.input) {
      if (item.type !== "text" || !item.text?.includes("thread-inbox")) continue;
      for (const match of item.text.matchAll(/in-[A-Za-z0-9]{6}(?=[/\\])/gu)) pending.add(match[0]);
    }
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^in-[A-Za-z0-9]{6}$/u.test(entry.name)) continue;
    const directory = path.join(root, entry.name);
    const info = await lstat(directory).catch(() => undefined);
    if (!info?.isDirectory() || info.mtimeMs > now - 60 * 60 * 1000) continue;
    if (pending.has(entry.name)) {
      await utimes(directory, new Date(now), new Date(now));
    } else if (info.mtimeMs < now - TURN_INPUT_ATTACHMENT_MAX_AGE_MS) {
      await rm(directory, { recursive: true, force: true });
    } else {
      await rmdir(directory).catch(() => undefined);
    }
  }
}
