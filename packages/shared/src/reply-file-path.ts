import { splitFileLineSuffix, type FileLocationSuffix } from "./transcript-file-reference";

const WINDOWS_DRIVE = /^[a-z]:[\\/]/i;

/**
 * The file that a Markdown link in a reply names, without its line, or
 * nothing for any other address. A phone sends this, and the computer that
 * runs the thread looks for the same value in its own copy of the replies, so
 * both read a link here.
 */
export function replyFilePath(target: string): string | undefined {
  return linked(target)?.path;
}

/** The line that the same link names, or the first of several. Only the phone uses it. */
export function replyFileLine(target: string): number | undefined {
  return linked(target)?.line;
}

function linked(target: string): FileLocationSuffix | undefined {
  let path = target.trim();
  if (/^file:\/\//i.test(path)) {
    path = path.slice("file://".length).replace(/^localhost(?=\/)/i, "");
    // A host, which names another computer.
    if (!/^(?:\/|[a-z](?::|%3a))/i.test(path)) return;
  }
  else if (/^[#?]/.test(path)) return;
  const location = splitFileLineSuffix(decoded(path));
  path = location.path;
  if (/^\/[a-z]:[\\/]/i.test(path)) path = path.slice(1);
  // Another computer's share, a folder, or a scheme such as `https:`.
  if (!path || /^[\\/]{2}/.test(path) || /[\\/]$/.test(path) || /\p{Cc}/u.test(path)
    || (/^[a-z][a-z\d+.-]*:/i.test(path) && !WINDOWS_DRIVE.test(path))) return;
  return path.length <= 4096 ? { path, line: location.line } : undefined;
}

/** What a person calls the file, on either kind of computer. */
export const replyFileName = (path: string) => path.split(/[\\/]/).at(-1)!;

function decoded(path: string): string {
  try {
    return decodeURIComponent(path);
  } catch {
    // A file name may hold a bare percent sign.
    return path;
  }
}
