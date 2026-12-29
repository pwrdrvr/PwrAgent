import { createHash, randomUUID } from "node:crypto";
import { link, mkdir, realpath, stat, unlink, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { AppServerThreadSummary } from "@pwragent/shared/contracts/normalized-app-server";
import { MAX_VISUALIZATION_FRAMES, parsePlacements, OPENAI, PORTABLE } from "../shared/visualization-placements";
import { threadAssetRoot, withAssetDirectory, type ThreadAssetOwner } from "./app-server/thread-assets";
import { checkHostFilePathSafety, openSafeRegularFile, readSafeRegularFileBounded, resolveCanonicalPwragentRoots } from "./host-path-safety";
import { isThreadWorkspaceFile, transcriptThreadDirectories } from "./transcript-files";
import { isThreadVisualizationOutput, MAX_VISUALIZATION_BYTES } from "./visualization-outputs";

// A fixed number of immutable slots per thread. Probe from the message key,
// stopping at the first free slot. Slots disappear only with the whole thread.
// Concurrent owners race on link(2), never overwrite or observe a partial file.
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

async function locate(owner: ThreadAssetOwner, key: Key) {
  const root = join(threadAssetRoot(owner), "visualizations-v1");
  const id = hash(JSON.stringify([owner.backend, owner.threadId, key.visualizationMessageId, key.path]));
  for (let n = 0; n < SLOTS; n++) {
    const file = join(root, String((id[0]! + n) % SLOTS));
    const opened = await openSafeRegularFile(file).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (!opened) return { root, file, id };
    const { handle } = opened;
    try {
      const header = Buffer.alloc(HEADER);
      if ((await handle.read(header)).bytesRead !== HEADER || !header.subarray(0, 32).equals(id)) continue;
      return { root, file, id, header };
    } finally {
      await handle.close();
    }
  }
}

export async function readVisualizationSnapshot(
  owner: ThreadAssetOwner, key: Key, remote?: { filePullOutsideThreadDirectories: boolean },
) {
  const slot = await locate(owner, key);
  if (!slot?.header) return;
  const { header } = slot;
  if (key.visualizationTurnId && !header.subarray(32, 64).equals(hash(key.visualizationTurnId))) return;
  const scope = header[64];
  if (scope !== WORKSPACE && scope !== LOCAL_ONLY && scope !== OUTPUT) return;
  if (remote && (scope === LOCAL_ONLY || (scope === OUTPUT && !remote.filePullOutsideThreadDirectories))) return;
  const { bytes } = await readSafeRegularFileBounded(slot.file, { maxBytes: MAX_VISUALIZATION_BYTES + HEADER });
  const html = bytes.subarray(HEADER);
  if (header.equals(bytes.subarray(0, HEADER)) && hash(html).equals(header.subarray(65))) return html;
}

async function capture(owner: ThreadAssetOwner, thread: AppServerThreadSummary, key: Key, options: Options) {
  const slot = await locate(owner, key);
  if (!slot || slot.header || !isAbsolute(key.path)) return;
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
  const record = Buffer.concat([slot.id, hash(key.visualizationTurnId ?? ""), Buffer.from([scope]), hash(bytes), bytes]);
  await mkdir(slot.root, { recursive: true, mode: 0o700 });
  const temp = join(slot.root, randomUUID());
  try {
    await writeFile(temp, record, { flag: "wx", mode: 0o600 });
    let next: Awaited<ReturnType<typeof locate>> = slot;
    while (next && !next.header) {
      try {
        await link(temp, next.file);
        return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        next = await locate(owner, key);
      }
    }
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
  message: NonNullable<ReturnType<typeof completedVisualization>>,
  resolve: (owner: ThreadAssetOwner) => Promise<AppServerThreadSummary | undefined>,
  options: Options,
) {
  const { owner, text, messageId, turnId } = message;
  const paths = new Set<string>();
  for (const ref of parsePlacements(text, text.split("\n"), false).values()) {
    if (ref.kind === "file") paths.add(ref.path);
    if (paths.size === MAX_VISUALIZATION_FRAMES) break;
  }
  if (!paths.size) return;
  await withAssetDirectory(threadAssetRoot(owner), async () => {
    const thread = await resolve(owner);
    if (!thread || thread.id !== owner.threadId || thread.source !== owner.backend) return;
    for (const path of paths) {
      await capture(owner, thread, { path, visualizationMessageId: messageId, visualizationTurnId: turnId }, options)
        .catch(() => undefined);
    }
  });
}
