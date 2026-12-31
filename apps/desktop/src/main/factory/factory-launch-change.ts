import { isGitObjectId } from "@pwragent/shared/git-object-id";
import type { ThreadGitRunner } from "../app-server/thread-git-actions";
import type { FactoryLaunchInput } from "../factory-automatic-scheduler";
import { localDeliveryGit, rawDeliveryGit } from "./factory-local-delivery";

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

export async function equivalentLaunchChange(input: Target, source: Range) {
  const cwd = input.worktreePath;
  const original = await launchFork(cwd, source);
  const current = await launchFork(cwd, input);
  if (source.headOid === input.headOid && original === current) return true;
  const before = await launchDelta(cwd, original, source.headOid);
  const after = await launchDelta(cwd, current, input.headOid);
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
  // Compare both sides of a clean rebase, including context, whitespace
  // and modes. Ignore only hunk headers and blob identifiers. Never trim.
  const patch = async (from: string, to: string) => {
    const text = await rawDeliveryGit(cwd, [
      "diff", "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames", "--binary",
      "--full-index", "--unified=3", "--ignore-submodules=none", from, to, "--",
    ]);
    if (!text || text.includes("\ufffd") || /^GIT binary patch$/m.test(text)) return undefined;
    return text.replace(/^index [a-f0-9]+\.\.[a-f0-9]+/gm, "index")
      .replace(/^@@ -\d+(,\d+)? \+\d+(,\d+)? @@.*$/gm, "@@ -$1 +$2 @@");
  };
  const samePatch = async (a: string, b: string, c: string, d: string) => {
    const left = await patch(a, b);
    return left !== undefined && left === await patch(c, d);
  };
  return await samePatch(original, source.headOid, current, input.headOid)
    && await samePatch(original, current, source.headOid, input.headOid);
}
