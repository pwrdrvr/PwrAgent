import { createHash } from "node:crypto";
import { isGitObjectId } from "@pwragent/shared/git-object-id";
import type { ThreadGitRunner } from "../app-server/thread-git-actions";
import type { FactoryLaunchInput } from "../factory-automatic-scheduler";
import { localDeliveryGit, streamDeliveryGit } from "./factory-local-delivery";

type Range = { headOid: string; baseOid: string };
type Target = Range & Pick<FactoryLaunchInput, "worktreePath">;

export async function launchFork(cwd: string, { headOid, baseOid }: Range, git: ThreadGitRunner = localDeliveryGit) {
  if (!isGitObjectId(headOid) || !isGitObjectId(baseOid)) throw new Error("Invalid Factory commit range.");
  const fork = (await git(cwd, ["merge-base", "--all", baseOid, headOid])).trim();
  if (!isGitObjectId(fork) || fork === headOid) throw new Error("Confirm a unique merge base with work ahead.");
  return fork;
}

// Raw tree deltas include both blob IDs and modes. Whitespace, binary, rename,
// symlink and submodule changes must not disappear into a stable patch ID.
export async function launchDelta(
  cwd: string, from: string, to: string, git: ThreadGitRunner = localDeliveryGit,
  format: "raw" | "name-status" = "raw",
) {
  if (!isGitObjectId(from) || !isGitObjectId(to)) throw new Error("Invalid Factory commit range.");
  // Verification only needs paths. Keep a status before each NUL-delimited
  // name so trimming Git output cannot strip a leading space from a path.
  const details = format === "raw" ? ["--raw", "--no-abbrev"] : ["--name-status"];
  const raw = await git(cwd, [
    "diff", "--no-ext-diff", "--no-textconv", "--no-renames", ...details,
    "--ignore-submodules=none", "-z", from, to, "--",
  ]);
  const fields = raw.split("\0");
  if (fields.pop() !== "" || fields.length % 2 || raw.includes("\ufffd")) throw new Error("Cannot prove the branch delta.");
  const changes = new Map<string, string>();
  for (let i = 0; i < fields.length; i += 2) {
    const detail = fields[i]!;
    const path = fields[i + 1]!;
    if (!detail || !path || changes.has(path) || (format === "name-status" && !/^[ADMT]$/.test(detail))) {
      throw new Error("Cannot prove the branch delta.");
    }
    changes.set(path, detail);
  }
  return changes;
}

export function uxPath(path: string) {
  return /(?:^|\/)(?:ui|ux|renderer|views?|screens?|components?|workflows?)(?:\/|$)|(?:^|[-/_.])workflow(?:[-_.]|$)|\.(?:tsx|jsx|vue|svelte|html?|css|scss|less|storyboard)$/i.test(path)
    && !path.startsWith(".github/workflows/");
}

// Limit work per comparison leg without retaining the patch in memory.
const MAX_PATCH_BYTES = 16 * 1024 * 1024;
const MAX_HEADER_LENGTH = 4096;

async function patchDigest(cwd: string, from: string, to: string) {
  const hash = createHash("sha256");
  let bytes = 0;
  let header = "";
  let continuingBody = false;
  const { stopped } = await streamDeliveryGit(cwd, [
    "diff", "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames", "--binary",
    "--full-index", "--unified=3", "--ignore-submodules=none", from, to, "--",
  ], chunk => {
    bytes += Buffer.byteLength(chunk);
    if (bytes > MAX_PATCH_BYTES || chunk.includes("\ufffd")) return false;
    // Only LF starts a new Git line. Feed even very long payload lines
    // directly to the hash, retaining only possible split metadata lines.
    for (let start = 0; start < chunk.length;) {
      const lf = chunk.indexOf("\n", start);
      const end = lf < 0 ? chunk.length : lf + 1;
      const part = chunk.slice(start, end);
      start = end;
      if (continuingBody || (!header && !/^[i@G]/.test(part))) {
        hash.update(part);
        continuingBody = lf < 0;
        continue;
      }
      header += part;
      if (header.length > MAX_HEADER_LENGTH) return false;
      if (lf < 0) break;
      if (header === "GIT binary patch\n") return false;
      // Ignore blob IDs and hunk positions, keeping counts, modes and all context.
      hash.update(header.replace(/^index [a-f0-9]+\.\.[a-f0-9]+/, "index")
        .replace(/^@@ -\d+(,\d+)? \+\d+(,\d+)? @@[^\n]*/, "@@ -$1 +$2 @@"));
      header = "";
    }
    return true;
  });
  if (stopped || !bytes || header || continuingBody) return undefined;
  return hash.digest("hex");
}

export async function equivalentLaunchChange(input: Target, source: Range) {
  const cwd = input.worktreePath;
  const original = await launchFork(cwd, source);
  const current = await launchFork(cwd, input);
  if (source.headOid === input.headOid && original === current) return true;
  let before, after;
  try {
    before = await launchDelta(cwd, original, source.headOid);
    after = await launchDelta(cwd, current, input.headOid);
  } catch (error) {
    // The raw file lists still use the small delivery buffer. Never compare a prefix.
    if (error instanceof Error && "code" in error && error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") return false;
    throw error;
  }
  if (!before.size || before.size !== after.size) return false;
  let overlapping = false;
  for (const [path, old] of before) {
    const next = after.get(path);
    if (old === next) continue;
    // Only compare patches for overlapping edits to regular files on a
    // changed fork. A CI path alone never certifies a repair. Attached-PR
    // repairs have their own authorized recovery and verification path.
    if (original === current || !next || !old.endsWith(" M") || !next.endsWith(" M")
      || old.slice(0, 15) !== next.slice(0, 15) || !old.startsWith(":100")
      || old.split(" ")[2] === next.split(" ")[2]) return false;
    overlapping = true;
  }
  if (!overlapping) return true;
  // Both the branch and the upstream change must survive the rebase intact.
  const samePatch = async (a: string, b: string, c: string, d: string) => {
    const left = await patchDigest(cwd, a, b);
    return left !== undefined && left === await patchDigest(cwd, c, d);
  };
  return await samePatch(original, source.headOid, current, input.headOid)
    && await samePatch(original, current, source.headOid, input.headOid);
}
