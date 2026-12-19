import { randomUUID } from "node:crypto";
import { link, lstat, mkdir, open, realpath, unlink } from "node:fs/promises";
import path from "node:path";
import { resolveWritableLocalFilePath } from "@pwragent/agent-tools/local-file-access";
import type { AppServerBackendKind, AppServerThreadMessage } from "@pwragent/shared/contracts/normalized-app-server";
import type { PwrAgentThreadInspectionRequest, PwrAgentThreadInspectionResponse } from "@pwragent/shared/contracts/thread-tools";
import { checkHostFilePathSafety, isWindowsReservedDevicePath, resolveCanonicalPwragentRoots } from "../host-path-safety";
import { threadInspectionFailure, threadMessageSha256 } from "./thread-inspection-summaries";

export interface ThreadMessageExportHost {
  resolveThreadWorkspaceCwd(backend: AppServerBackendKind, threadId: string): Promise<string | undefined>;
  readonly localFilePrivateStorageRoots: readonly string[];
}

// Use one portable path syntax even when the source and caller run different OSes.
function relativeSegments(value: unknown): string[] | undefined {
  if (typeof value !== "string" || /[\p{Cc}<>:"|?*]/u.test(value)) return undefined;
  const parts = value.split(/[\\/]/u);
  if (parts[0] === ".") parts.shift();
  if (!parts.length || parts.some((part) =>
    !part || /[. ]$/u.test(part) || /^\.(git|codex|agents|claude|pwragent)$/iu.test(part)
    || isWindowsReservedDevicePath(part, "win32")
  )) return undefined;
  return parts;
}

const unsafeDestination = () => threadInspectionFailure(
  "forbidden", "Use a new file inside the calling workspace, outside private storage and without symlinks.",
);

export async function exportThreadMessage(
  { args, context }: PwrAgentThreadInspectionRequest<"export_thread_message">,
  messages: readonly AppServerThreadMessage[],
  host: ThreadMessageExportHost,
): Promise<PwrAgentThreadInspectionResponse> {
  const parts = relativeSegments(args.path);
  if (!parts || typeof args.messageId !== "string" || !args.messageId.trim()) {
    return threadInspectionFailure("invalid_arguments", "Provide a messageId and a workspace-relative file path without traversal.");
  }
  const matches = messages.filter((message) => message.id === args.messageId);
  if (matches.length !== 1) {
    return threadInspectionFailure(matches.length ? "invalid_arguments" : "not_found",
      "Expected one matching message. Use the message ID, instanceId, before and limit from the same read_thread page.");
  }
  const { text } = matches[0]!;
  // Codex numbers messages without provider IDs from the start of each
  // replay page. Even a unique ID can point to new content after a turn.
  if (args.messageSha256 === undefined && /^message-\d+$/u.test(args.messageId)) {
    return threadInspectionFailure("invalid_arguments",
      "For page-relative IDs, pass messageSha256 from read_thread with verbatim=true.");
  }
  if (args.messageSha256 !== undefined && args.messageSha256 !== threadMessageSha256(text)) {
    return threadInspectionFailure("invalid_arguments",
      "Message content differs from the selected version. Repeat read_thread and select the message again.");
  }
  const workspace = await host.resolveThreadWorkspaceCwd(context.backend, context.threadId);
  if (!workspace || !path.isAbsolute(workspace)) {
    return threadInspectionFailure("forbidden", "The calling thread has no assigned workspace.");
  }
  try {
    const lexical = path.join(workspace, ...parts);
    if (!checkHostFilePathSafety(lexical, { approvedRoots: [workspace] }).ok) return unsafeDestination();
    if (!(await lstat(path.resolve(workspace))).isDirectory()) return unsafeDestination();
    const root = await realpath(path.resolve(workspace));
    if (root === path.parse(root).root) return unsafeDestination();
    const target = path.join(root, ...parts);
    const canonicalPwragentRoots = await resolveCanonicalPwragentRoots();
    if (!checkHostFilePathSafety(target, { approvedRoots: [root], canonicalPwragentRoots }).ok) return unsafeDestination();
    const destination = await resolveWritableLocalFilePath(target, {
      allowedRoots: [root],
      privateStorageRoots: host.localFilePrivateStorageRoots,
    });
    if (!destination.ok || destination.path !== target) return unsafeDestination();

    // Never recursively mkdir through an unchecked parent. A dangling link
    // also occupies its name and is rejected by lstat.
    let parent = root;
    for (const part of parts.slice(0, -1)) {
      parent = path.join(parent, part);
      await mkdir(parent, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "EEXIST") throw error;
      });
      if (!(await lstat(parent)).isDirectory() || await realpath(parent) !== parent) return unsafeDestination();
    }

    // Write privately, then publish with a single no-replace link. Opening
    // the destination first would expose partial text and block a retry.
    const stage = path.join(parent, `.pwragent-export-${randomUUID()}.tmp`);
    const file = await open(stage, "wx", 0o600);
    try {
      const verifyStage = async () => {
        const opened = await file.stat({ bigint: true });
        const named = await lstat(stage, { bigint: true });
        return named.isFile() && opened.nlink === 1n && named.dev === opened.dev
          && named.ino === opened.ino && await realpath(stage) === stage;
      };
      try {
        if (!await verifyStage()) return unsafeDestination();
        await file.writeFile(text, "utf8");
        if (!await verifyStage()) return unsafeDestination();
      } finally {
        await file.close();
      }
      await link(stage, target);
    } finally {
      // Once linked, failure to remove the staging name cannot undo publication.
      await unlink(stage).catch(() => undefined);
    }
    return { ok: true, data: { exported: {
      messageId: args.messageId, path: parts.join("/"), bytes: Buffer.byteLength(text),
    } } };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      return threadInspectionFailure("invalid_arguments", "Destination already exists. Choose a new file.");
    }
    return threadInspectionFailure("internal_error", "Could not create the file in the calling workspace.");
  }
}
