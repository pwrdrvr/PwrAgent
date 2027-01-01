import { realpath } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fromMarkdown } from "mdast-util-from-markdown";
import { codexAssistantMarkdown } from "@pwragent/shared/codex-inline-directives";
import type { AppServerThreadMessage } from "@pwragent/shared/contracts/normalized-app-server";
import { extractInlineMarkdownDestination } from "@pwragent/shared/path-display";
import { WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import { maxReplyFileBytes } from "@pwragent/shared/contracts/pwf3-registry";
import { replyFilePath } from "@pwragent/shared/reply-file-path";
import {
  checkHostFilePathSafety, readSafeRegularFileBounded, resolveCanonicalPwragentRoots, SafeFileReadError,
} from "../host-path-safety";
import { ImageRefusal } from "./connect-images";

/** One answer for a moved file and one PwrAgent keeps closed, so it tells a phone nothing about either. */
export const UNREADABLE = "It may have moved, or PwrAgent can’t read it.";

type Node = {
  type: string; url?: string; children?: Node[];
  position?: { start: { offset?: number }; end: { offset?: number } };
};

/** `streaming` is a reply that is still being written, so a directive at its end shows nothing yet. */
export type Reply = Pick<AppServerThreadMessage, "role" | "text" | "parts"> & { streaming?: boolean };

/** Whether an assistant's reply links this file. What anyone else wrote gives a phone nothing to open. */
export function repliesLink(messages: readonly Reply[], file: string) {
  return messages.some(({ role, text, parts, streaming }) => role === "assistant" && [
    text, ...(parts ?? []).map(part => part.type === "text" ? part.text : undefined),
  ].some(written => !!written && links(written, file, !streaming)));
}

function links(written: string, file: string, complete: boolean) {
  const text = codexAssistantMarkdown(written, { complete });
  // Every inline link has this. Most replies have none to read.
  if (!text.includes("](")) return false;
  const named = (node: Node): boolean => {
    if (node.type !== "link") return !!node.children?.some(named);
    // Markdown takes `\_` in a Windows path for an escape. Read what was written.
    const source = extractInlineMarkdownDestination(text.slice(node.position?.start.offset, node.position?.end.offset));
    const target = source && /^(?:file:\/\/\/?)?[a-z]:\\/i.test(source) ? source : node.url ?? "";
    return replyFilePath(target) === file;
  };
  return named(fromMarkdown(text) as Node);
}

/**
 * The bytes of a linked file, wherever a reply says it is. Agents also save
 * outside the thread's folders. What is never readable through a link in the
 * desktop window, such as PwrAgent's own state, a device or an unapproved
 * network share, is not readable here either.
 */
export async function readReplyFile(link: string, base: string | undefined, directories: readonly string[]): Promise<Buffer> {
  const approvedRoots = [...new Set([...(base ? [base] : []), ...directories])].filter(directory => path.isAbsolute(directory));
  const written = /^~[\\/]/.test(link) ? path.join(os.homedir(), link.slice(2)) : link;
  const gone = () => new ImageRefusal(E.ERR_RESOURCE_NOT_FOUND, UNREADABLE);
  const target = path.isAbsolute(written) ? path.normalize(written) : base && path.resolve(base, written);
  // Check before the file system sees the path: a share can block on its host.
  if (!target || ![written, target].every(name => !path.isAbsolute(name) || checkHostFilePathSafety(name, { approvedRoots }).ok)) throw gone();
  const [resolved, canonicalPwragentRoots, ...roots] = await Promise.all([
    realpath(target).catch(() => undefined), resolveCanonicalPwragentRoots(),
    ...approvedRoots.map(root => realpath(root).catch(() => root)),
  ]);
  if (!resolved || !checkHostFilePathSafety(resolved, {
    approvedRoots: [...approvedRoots, ...roots], canonicalPwragentRoots,
  }).ok) throw gone();
  const { bytes } = await readSafeRegularFileBounded(resolved, { maxBytes: maxReplyFileBytes, minBytes: 1 }).catch((error: unknown) => {
    if (!(error instanceof SafeFileReadError)) throw gone();
    throw new ImageRefusal(E.ERR_INVALID_REQUEST, {
      "too-large": "This file is over 32 MB. Open it on the computer.",
      "too-small": "This file is empty.",
      "not-regular-file": "This link opens a folder, not a file.",
    }[error.code]);
  });
  return bytes;
}
