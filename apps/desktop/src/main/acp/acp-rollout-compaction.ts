import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { compactAcpRolloutUpdate } from "./acp-file-diff-window.js";

const BACKEND = "acp:antigravity";
const BACKEND_DIRECTORIES = ["acp_antigravity", "acp_3Aantigravity"];

export function hasAntigravityRolloutDirectory(root: string): boolean {
  return BACKEND_DIRECTORIES.some((name) => fs.lstatSync(path.join(root, name), { throwIfNoEntry: false })?.isDirectory());
}

/** JSONL uses LF. U+2028 and U+2029 inside JSON strings are ordinary text. */
export async function* readAcpRolloutLines(file: string): AsyncGenerator<string> {
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const handle = await fs.promises.open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  const input = handle.createReadStream();
  let fragments: string[] = [];
  for await (const chunk of input) {
    const lines = decoder.decode(chunk, { stream: true }).split("\n");
    fragments.push(lines[0]!);
    if (lines.length === 1) continue;
    yield fragments.join("");
    for (let index = 1; index < lines.length - 1; index += 1) yield lines[index]!;
    fragments = [lines[lines.length - 1]!];
  }
  const tail = fragments.join("") + decoder.decode();
  if (tail) yield tail;
}

/** Only rewrite the structured diff window. Other records remain intact. */
export async function compactAntigravityRollouts(
  root: string,
  commitIfExclusive: (commit: () => void) => boolean,
): Promise<{ bytesBefore: number; bytesAfter: number; skipped: number; complete: boolean }> {
  let bytesBefore = 0;
  let bytesAfter = 0;
  let skipped = 0;
  let complete = true;
  for (const name of BACKEND_DIRECTORIES) {
    const backend = path.join(root, name);
    if (!fs.lstatSync(backend, { throwIfNoEntry: false })?.isDirectory()) continue;
    for await (const session of await fs.promises.opendir(backend)) {
      if (!session.isDirectory()) continue;
      const file = path.join(backend, session.name, "rollout.jsonl");
      const temporary = `${file}.pwragent-hunks-v1.tmp`;
      const before = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
      // The prior startup may have stopped mid-file. Only the reserved scratch
      // name belongs to this migration. Other files, including archives, stay put.
      await fs.promises.rm(temporary, { force: true });
      if (!before?.isFile()) continue;
      let malformed = false;
      async function* compactLines() {
        for await (const line of readAcpRolloutLines(file)) {
          let record: { type?: string; update?: Record<string, unknown> } | undefined;
          try {
            record = line.trim() ? JSON.parse(line) : undefined;
          } catch {
            malformed = true;
            break;
          }
          if (record?.type === "update" && record.update && typeof record.update === "object") {
            const update = compactAcpRolloutUpdate(BACKEND, record.update);
            if (update !== record.update) {
              yield { text: `${JSON.stringify({ ...record, update })}\n`, changed: true };
              continue;
            }
          }
          yield { text: `${line}\n`, changed: false };
        }
      }
      try {
        // Retrying a partially completed pass must need no scratch space
        // for files already compacted. Stop the probe at the first change.
        let changed = false;
        for await (const record of compactLines()) {
          if (record.changed) { changed = true; break; }
        }
        if (malformed) { skipped += 1; continue; }
        if (!changed) continue;
        async function* replacement() {
          for await (const record of compactLines()) yield record.text;
        }
        await pipeline(Readable.from(replacement()), fs.createWriteStream(temporary, {
          flags: "wx", mode: Number(before.mode & 0o777n), flush: true,
        }));
        if (malformed) { skipped += 1; continue; }
        const size = (await fs.promises.stat(temporary, { bigint: true })).size;
        if (size >= before.size) continue;
        if (!commitIfExclusive(() => {
          const current = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
          if (!current || current.ino !== before.ino || current.dev !== before.dev || current.size !== before.size
            || current.ctimeNs !== before.ctimeNs || current.mtimeNs !== before.mtimeNs) {
            complete = false;
            return;
          }
          fs.renameSync(temporary, file);
          bytesBefore += Number(before.size);
          bytesAfter += Number(size);
        })) return { bytesBefore, bytesAfter, skipped, complete: false };
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ERR_ENCODING_INVALID_ENCODED_DATA") { skipped += 1; continue; }
        if (code === "ENOSPC" || code === "EDQUOT") return { bytesBefore, bytesAfter, skipped, complete: false };
        if (code !== "ENOENT" && code !== "EPERM" && code !== "EACCES" && code !== "ELOOP") throw error;
        complete = false;
      } finally {
        await fs.promises.rm(temporary, { force: true });
      }
    }
  }
  return { bytesBefore, bytesAfter, skipped, complete };
}
