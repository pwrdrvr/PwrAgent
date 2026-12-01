import { createReadStream, createWriteStream } from "node:fs";
import { copyFile, lstat, mkdir, realpath, readdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { AcpSessionMetadata } from "@pwragent/owner-core/acp-storage";
import { type AcpRolloutRecord, compactAcpRolloutUpdate } from "../src/main/acp/acp-rollout-store.js";

// Build a replacement tree without changing the active profile. All of the
// state needed to open an existing rollout remains in the compact copy.
async function main(): Promise<void> {
  const [sourceArg, outputArg, flag, executable, ...extra] = process.argv.slice(2);
  if (!sourceArg || !outputArg || (flag && (flag !== "--verify-with" || !executable)) || extra.length > 0) {
    throw new Error("Usage: compact-antigravity-rollouts.ts <acp_antigravity directory> <new output directory> [--verify-with <agy executable>]");
  }
  const source = await realpath(sourceArg);
  if (path.basename(source) !== "acp_antigravity") {
    throw new Error("The source must be the Antigravity backend rollout directory.");
  }
  const output = path.join(await realpath(path.dirname(outputArg)), path.basename(outputArg));
  if (output === source || output.startsWith(source + path.sep)) {
    throw new Error("The output must be outside the source directory.");
  }
  const sessions = await readdir(source, { withFileTypes: true });
  const verification = executable ? await import("./antigravity-rollout-replay.js") : undefined;
  const sessionMetadata = verification ? await readAntigravitySessions(path.resolve(source, "../../state.db")) : undefined;
  await mkdir(output, { mode: 0o700 });
  let files = 0;
  let inputBytes = 0;
  let outputBytes = 0;
  let compactedRecords = 0;
  let verifiedSessions = 0;
  let replayFailures = 0;
  try {
    for (const session of sessions) {
      if (!session.isDirectory()) continue;
      const inputFile = path.join(source, session.name, "rollout.jsonl");
      const before = await lstat(inputFile, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
        return undefined;
      });
      if (!before?.isFile()) continue;
      const outputSession = path.join(output, session.name);
      await mkdir(outputSession, { mode: 0o700 });
      const temporary = path.join(outputSession, "rollout.jsonl.tmp");
      let lineNumber = 0;
      let written = 0;
      const metadata = sessionMetadata?.get(session.name);
      const records: AcpRolloutRecord[] | undefined = metadata ? [] : undefined;

      async function* compactLines() {
        for await (const line of readRolloutLines(inputFile)) {
          lineNumber += 1;
          let result = line;
          if (line.trim()) {
            const record = parseRolloutLine(line, inputFile, lineNumber);
            const update = compactAcpRolloutUpdate("acp:antigravity", record.update);
              records?.push(update === record.update ? record : { ...record, update });
            if (update !== record.update) {
              result = JSON.stringify({ ...record, update });
              compactedRecords += 1;
            }
          }
          written += Buffer.byteLength(result, "utf8") + 1;
          yield `${result}\n`;
        }
      }

      await pipeline(Readable.from(compactLines()), createWriteStream(temporary, { flags: "wx", mode: 0o600 }));
      const after = await lstat(inputFile, { bigint: true });
      if (before.ino !== after.ino || before.size !== after.size
        || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) {
        throw new Error(`The rollout changed while it was copied: ${inputFile}`);
      }
      if (verification && executable && metadata && records?.length) {
        let verified: AcpRolloutRecord[] | undefined;
        try {
          const transport = await verification.openAntigravityRolloutVerifier(executable, metadata);
          if (transport) verified = await verification.verifyAntigravityRolloutReplay(records, metadata, () => transport);
        } catch {
          // A missing checkout, unavailable authentication, or incomplete
          // replay leaves the independently usable compact copy in place.
          replayFailures += 1;
        }
        if (verified) {
          const data = verified.map((record) => JSON.stringify(record)).join("\n") + "\n";
          const bytes = Buffer.byteLength(data, "utf8");
          if (bytes < written) {
            const verifiedPath = path.join(outputSession, "verified.jsonl.tmp");
            await writeFile(verifiedPath, data, { flag: "wx", mode: 0o600 });
            await rename(verifiedPath, temporary);
            written = bytes;
            verifiedSessions += 1;
          }
        }
      }
      await rename(temporary, path.join(outputSession, "rollout.jsonl"));
      for (const entry of await readdir(path.dirname(inputFile), { withFileTypes: true })) {
        if (entry.isFile() && /^archive-\d+\.json$/.test(entry.name)) {
          await copyFile(path.join(path.dirname(inputFile), entry.name), path.join(outputSession, entry.name));
        }
      }
      inputBytes += Number(before.size);
      outputBytes += written;
      files += 1;
    }
  } catch (error) {
    await rm(output, { recursive: true, force: true });
    throw error;
  }
  process.stdout.write(`${JSON.stringify({ files, inputBytes, outputBytes, compactedRecords, verifiedSessions, replayFailures })}\n`);
}

async function readAntigravitySessions(dbPath: string): Promise<Map<string, AcpSessionMetadata>> {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const sessions = new Map<string, AcpSessionMetadata>();
    for (const row of db.prepare("SELECT payload FROM acp_sessions WHERE backend_id = ?").iterate("acp:antigravity")) {
      if (typeof row.payload !== "string") continue;
      const metadata = JSON.parse(row.payload) as AcpSessionMetadata;
      if (typeof metadata.sessionId === "string") sessions.set(metadata.sessionId, metadata);
    }
    return sessions;
  } finally {
    db.close();
  }
}

async function* readRolloutLines(file: string): AsyncGenerator<string> {
  // JSONL uses LF boundaries. In particular, U+2028 and U+2029 are valid
  // literal characters in JSON strings, even though readline splits on them.
  let fragments: string[] = [];
  for await (const chunk of createReadStream(file, { encoding: "utf8" })) {
    const lines = String(chunk).split("\n");
    if (lines.length === 1) {
      fragments.push(lines[0]!);
      continue;
    }
    fragments.push(lines[0]!);
    yield fragments.join("");
    for (const line of lines.slice(1, -1)) yield line;
    fragments = [lines[lines.length - 1]!];
  }
  const tail = fragments.join("");
  if (tail) yield tail;
}

function parseRolloutLine(line: string, file: string, lineNumber: number): AcpRolloutRecord {
  try {
    const record = JSON.parse(line);
    if (record?.type === "update" && typeof record.receivedAt === "number"
      && record.update && typeof record.update === "object" && !Array.isArray(record.update)) {
      return record;
    }
  } catch {
    // Report the location without writing transcript text to a log.
  }
  throw new Error(`Invalid rollout record at ${file}:${lineNumber}`);
}

void main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
