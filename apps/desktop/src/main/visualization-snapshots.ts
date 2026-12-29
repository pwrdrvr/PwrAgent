import { createHash, randomUUID } from "node:crypto";
import { link, mkdir, readdir, realpath, stat, unlink, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { AppServerThreadSummary } from "@pwragent/shared/contracts/normalized-app-server";
import { MAX_VISUALIZATION_FRAMES, parsePlacements, OPENAI, PORTABLE } from "../shared/visualization-placements";
import { threadAssetRoot, withAssetDirectory, type ThreadAssetOwner } from "./app-server/thread-assets";
import { checkHostFilePathSafety, readSafeRegularFileBounded, resolveCanonicalPwragentRoots } from "./host-path-safety";
import { isThreadWorkspaceFile, transcriptThreadDirectories } from "./transcript-files";
import { isThreadVisualizationOutput, MAX_VISUALIZATION_BYTES } from "./visualization-outputs";

// Keep the most recent 32 charts per thread. Each file holds one original
// document. A re-delivery cannot replace an existing file or refresh its age.
const SLOTS = 32;
const HEADER = 97; // message + path hash, turn hash, scope byte, content digest
const WORKSPACE = 1;
const OUTPUT = 2;
const LOCAL_ONLY = 3;
type Key = { path: string; visualizationMessageId: string; visualizationTurnId?: string };
type Options = Parameters<typeof isThreadVisualizationOutput>[2];

function hash(value: string | Buffer) {
  return createHash("sha256").update(value).digest();
}

function locate(owner: ThreadAssetOwner, key: Key) {
  const root = join(threadAssetRoot(owner), "visualizations-v1");
  const id = hash(JSON.stringify([owner.backend, owner.threadId, key.visualizationMessageId, key.path]));
  return { root, file: join(root, id.toString("hex")), id };
}

async function trim(root: string) {
  const files = (await readdir(root)).filter((name) => /^[a-f0-9]{64}$/.test(name));
  if (files.length <= SLOTS) return;
  const entries = await Promise.all(files.map(async (file) => {
    const path = join(root, file);
    return { path, time: (await stat(path).catch(() => undefined))?.mtimeMs ?? 0 };
  }));
  entries.sort((a, b) => a.time - b.time || a.path.localeCompare(b.path));
  for (const { path } of entries.slice(0, -SLOTS)) await unlink(path).catch(() => undefined);
}

export async function readVisualizationSnapshot(
  owner: ThreadAssetOwner, key: Key, remote?: { filePullOutsideThreadDirectories: boolean },
) {
  const slot = locate(owner, key);
  const record = await readSafeRegularFileBounded(slot.file, { maxBytes: MAX_VISUALIZATION_BYTES + HEADER })
    .catch(() => undefined);
  if (!record || record.bytes.length <= HEADER) return;
  const header = record.bytes.subarray(0, HEADER);
  if (!header.subarray(0, 32).equals(slot.id)) return;
  const turn = header.subarray(32, 64);
  if (key.visualizationTurnId && !turn.equals(hash("")) && !turn.equals(hash(key.visualizationTurnId))) return;
  const scope = header[64];
  if (scope !== WORKSPACE && scope !== LOCAL_ONLY && scope !== OUTPUT) return;
  if (remote && (scope === LOCAL_ONLY || (scope === OUTPUT && !remote.filePullOutsideThreadDirectories))) return;
  const html = record.bytes.subarray(HEADER);
  if (hash(html).equals(header.subarray(65))) return html;
}

async function capture(
  owner: ThreadAssetOwner, thread: AppServerThreadSummary, key: Key, options: Options, signal: AbortSignal,
) {
  const slot = locate(owner, key);
  if (!isAbsolute(key.path) || await stat(slot.file).catch(() => undefined)) return;
  const directories = transcriptThreadDirectories(thread);
  if (!checkHostFilePathSafety(key.path, { approvedRoots: directories }).ok) return;
  const target = await realpath(key.path);
  const roots = await Promise.all(directories.map((dir) => realpath(dir).catch(() => undefined)));
  const approvedRoots = [...directories, ...roots.filter((root): root is string => Boolean(root))];
  const canonicalPwragentRoots = await resolveCanonicalPwragentRoots();
  if (!/\.html$/i.test(target) || !checkHostFilePathSafety(target, { approvedRoots, canonicalPwragentRoots }).ok) return;
  const workspace = await isThreadWorkspaceFile(target, thread, { canonicalPwragentRoots });
  if (!workspace && !await isThreadVisualizationOutput(target, owner, options)) return;
  // Claude scratchpads and viewer-only navigation roots are not Federation
  // workspace grants. Classify using only the roots admitted for file pull.
  const pullRoots = new Set([thread.projectKey, ...thread.linkedDirectories.flatMap((d) => [d.path, d.worktreePath])]);
  const inside = roots.some((root, i) => {
    if (!root || !pullRoots.has(directories[i])) return false;
    const rel = relative(root, target);
    return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep);
  });
  const scope = inside ? WORKSPACE : workspace ? LOCAL_ONLY : OUTPUT;
  const { bytes, stats } = await readSafeRegularFileBounded(target, { maxBytes: MAX_VISUALIZATION_BYTES });
  const after = await stat(target);
  if (after.ino !== stats.ino || after.dev !== stats.dev || after.mtimeMs !== stats.mtimeMs
    || bytes.length !== stats.size || after.size !== stats.size || await realpath(key.path) !== target
    || await realpath(target) !== target || !bytes.toString("utf8").trim()) return;
  signal.throwIfAborted();
  const record = Buffer.concat([slot.id, hash(key.visualizationTurnId ?? ""), Buffer.from([scope]), hash(bytes), bytes]);
  await mkdir(slot.root, { recursive: true, mode: 0o700 });
  const temp = join(slot.root, randomUUID());
  try {
    await writeFile(temp, record, { flag: "wx", mode: 0o600 });
    // First writer wins even with several instances sharing a profile.
    signal.throwIfAborted();
    await link(temp, slot.file);
    return slot.root;
  } finally {
    await unlink(temp).catch(() => undefined);
  }
}

// No filesystem or parser work on deltas, examples without directives or
// viewer requests. Only the owner observes authoritative item completion.
export function completedVisualization(event: AgentEvent) {
  if (event.notification.method !== "item/completed") return;
  const { item: raw, turnId, threadId } = event.notification.params;
  if (!raw || typeof raw !== "object") return;
  const item = raw as Record<string, unknown>;
  if (item?.type !== "agentMessage" || item.origin || typeof item.text !== "string" || typeof item.id !== "string"
    || !item.id || !threadId || (!item.text.includes(OPENAI) && !item.text.includes(PORTABLE))) return;
  return { owner: { backend: event.backend, threadId }, text: item.text, messageId: item.id, turnId: turnId ?? undefined };
}

export async function captureVisualizations(
  message: { owner: ThreadAssetOwner; text: string; messageId: string; turnId?: string },
  resolve: (owner: ThreadAssetOwner) => Promise<AppServerThreadSummary | undefined>,
  options: Options,
) {
  const { owner, text, messageId, turnId } = message;
  const paths = new Set<string>();
  // Each placement consumes a frame, even if its file was already selected.
  let frames = 0;
  for (const ref of parsePlacements(text, text.split("\n"), false).values()) {
    if (ref.kind !== "file") continue;
    paths.add(ref.path);
    if (++frames === MAX_VISUALIZATION_FRAMES) break;
  }
  if (!paths.size) return;
  // Neither an offline mount nor a cold provider lookup may stall the
  // ordered transcript. A timed-out operation must not publish late bytes.
  const controller = new AbortController();
  const deadline = setTimeout(() => controller.abort(), 2000);
  const { signal } = controller;
  const expired = new Promise<void>((done) => signal.addEventListener("abort", () => done(), { once: true }));
  const work = withAssetDirectory(threadAssetRoot(owner), async () => {
    if (signal.aborted) return;
    const thread = await resolve(owner);
    if (!thread || thread.id !== owner.threadId || thread.source !== owner.backend) return;
    let directory: string | undefined;
    for (const path of paths) {
      if (signal.aborted) break;
      const key = { path, visualizationMessageId: messageId, visualizationTurnId: turnId };
      const saved = await capture(owner, thread, key, options, signal).catch(() => undefined);
      if (saved) directory = saved;
    }
    if (directory) await trim(directory);
  });
  try {
    await Promise.race([work, expired]);
  } finally {
    clearTimeout(deadline);
  }
}
