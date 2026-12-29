import { isGitObjectId } from "@pwragent/shared/git-object-id";
import type { FactoryLaunchInput } from "../factory-automatic-scheduler";
import { localDeliveryGit } from "./factory-local-delivery";

type Range = { headOid: string; baseOid: string };
type Target = Range & Pick<FactoryLaunchInput, "worktreePath">;

export async function launchFork(cwd: string, { headOid, baseOid }: Range) {
  if (!isGitObjectId(headOid) || !isGitObjectId(baseOid)) throw new Error("Invalid Factory commit range.");
  const fork = await localDeliveryGit(cwd, ["merge-base", "--all", baseOid, headOid]);
  if (!isGitObjectId(fork) || fork === headOid) throw new Error("Confirm a unique merge base with work ahead.");
  return fork;
}

// Raw tree deltas include both blob IDs and modes. Whitespace, binary, rename,
// symlink and submodule changes must not disappear into a stable patch ID.
export async function launchDelta(cwd: string, from: string, to: string) {
  if (!isGitObjectId(from) || !isGitObjectId(to)) throw new Error("Invalid Factory commit range.");
  const raw = await localDeliveryGit(cwd, [
    "diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--raw", "--no-abbrev",
    "--ignore-submodules=none", "-z", from, to, "--",
  ]);
  const fields = raw.split("\0");
  if (fields.pop() !== "" || fields.length % 2 || raw.includes("\ufffd")) throw new Error("Cannot prove the branch delta.");
  const changes = new Map<string, string>();
  for (let i = 0; i < fields.length; i += 2) changes.set(fields[i + 1]!, fields[i]!);
  return changes;
}

export function uxPath(path: string) {
  return /(?:^|\/)(?:ui|ux|renderer|views?|screens?|components?|workflows?)(?:\/|$)|(?:^|[-_.])workflow(?:[-_.]|$)|\.(?:tsx|jsx|vue|svelte|html?|css|scss|less|storyboard)$/i.test(path)
    && !path.startsWith(".github/workflows/");
}

export async function equivalentLaunchChange(input: Target, source: Range) {
  const cwd = input.worktreePath;
  const original = await launchFork(cwd, source);
  const current = await launchFork(cwd, input);
  if (source.headOid === input.headOid && original === current) return true;
  const before = await launchDelta(cwd, original, source.headOid);
  const after = await launchDelta(cwd, current, input.headOid);
  if (!before.size || !after.size) return false;
  for (const path of new Set([...before.keys(), ...after.keys()])) {
    const old = before.get(path);
    const next = after.get(path);
    if (old === next) continue;
    // Only edits to existing CI definitions can avoid a second paid pass.
    // Never classify new workflows, permission mode changes or deletions as repairs.
    if (!/^(?:\.github\/workflows\/[^/]+\.ya?ml|\.gitlab-ci\.yml)$/.test(path)
      || !next?.startsWith(":100644 100644 ") || !next.endsWith(" M")
      || (old && (!old.endsWith(" M") || !old.startsWith(":100644 100644 ")))) return false;
  }
  return true;
}
