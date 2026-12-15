import { lstat, mkdir, open, realpath } from "node:fs/promises";
import path from "node:path";
import {
  PLAN_SAVE_DIRECTORY,
  PLAN_SAVE_MAX_BYTES,
  planSaveFileName,
  type SavePlanToWorkspaceResponse,
} from "../shared/plan-workspace-save";

const MAX_NAME_ATTEMPTS = 50;

/** True when `candidate` is `root` itself or a path below it. */
export function isPathInside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

/**
 * Writes a plan to `<root>/plans/<name>.md` and never anywhere else: the
 * name comes from `planSaveFileName`, the plans folder must be a real
 * directory inside the canonical root (not a link out of it), and the file is
 * created exclusively, so an existing file or link is never written through
 * or replaced. A taken name gets a numbered suffix.
 */
export async function savePlanMarkdown(
  root: string,
  markdown: string,
): Promise<SavePlanToWorkspaceResponse> {
  if (!markdown.trim()) {
    return { ok: false, error: "The plan is empty." };
  }
  if (Buffer.byteLength(markdown, "utf8") > PLAN_SAVE_MAX_BYTES) {
    return { ok: false, error: "The plan is too large to save." };
  }
  if (!path.isAbsolute(root)) {
    return { ok: false, error: "This thread has no working folder." };
  }
  let canonicalRoot: string;
  try {
    canonicalRoot = await realpath(root);
  } catch {
    return { ok: false, error: `The working folder is missing: ${root}` };
  }
  const directory = path.join(canonicalRoot, PLAN_SAVE_DIRECTORY);
  try {
    await mkdir(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
      return { ok: false, error: `Could not create ${PLAN_SAVE_DIRECTORY}/ in the working folder.` };
    }
  }
  // A case-insensitive volume may hold the folder as `Plans`; write into the
  // name the volume reports, which must still sit directly under the root.
  let saveDirectory: string;
  try {
    const stats = await lstat(directory);
    saveDirectory = await realpath(directory);
    if (
      !stats.isDirectory()
      || path.dirname(saveDirectory) !== canonicalRoot
      || !isPathInside(canonicalRoot, saveDirectory)
    ) {
      return { ok: false, error: `${PLAN_SAVE_DIRECTORY}/ in the working folder is not a folder PwrAgent can save into.` };
    }
  } catch {
    return { ok: false, error: `Could not open ${PLAN_SAVE_DIRECTORY}/ in the working folder.` };
  }
  const folderName = path.basename(saveDirectory);

  for (let attempt = 1; attempt <= MAX_NAME_ATTEMPTS; attempt += 1) {
    const name = planSaveFileName(markdown, attempt);
    const target = path.join(saveDirectory, name);
    if (path.dirname(target) !== saveDirectory) {
      return { ok: false, error: "The plan's file name is not valid." };
    }
    try {
      // `wx` fails on any existing entry, a symbolic link included.
      const handle = await open(target, "wx", 0o644);
      try {
        await handle.writeFile(markdown.endsWith("\n") ? markdown : `${markdown}\n`, "utf8");
      } finally {
        await handle.close();
      }
      return { ok: true, path: target, relativePath: `${folderName}/${name}` };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
      return { ok: false, error: `Could not write ${folderName}/${name}.` };
    }
  }
  return { ok: false, error: `Too many plans named like this one in ${PLAN_SAVE_DIRECTORY}/.` };
}
