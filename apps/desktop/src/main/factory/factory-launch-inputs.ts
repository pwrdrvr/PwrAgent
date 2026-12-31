import { realpath } from "node:fs/promises";
import path from "node:path";
import type { ThreadGitRunner } from "../app-server/thread-git-actions";
import { launchDelta, launchFork } from "./factory-launch-change";
import { localDeliveryGit } from "./factory-local-delivery";

/** These messages are metadata suitable for the workflow log. */
export class FactoryCheckError extends Error {}

const executionConfig = /(?:^|\/)(?:\.dependency-cruiser\.[cm]?js|\.oxlintrc\.[\w.]+|oxlint\.[\w.]+|package\.json|pnpm-(?:workspace|lock)\.yaml|\.npmrc|\.?pnpmfile\.[cm]?js|\.yarnrc.*|\.env(?:\..+)?|(?:[\w.-]+\.)?(?:config|workspace)\.[\w.]+|tsconfig[\w.-]*\.json|scripts(?:\/.*)?)$/is;

// Git's ordinary wildcards span directory separators. Ask for a superset
// of the paths above so unrelated source files never fill the Git buffer.
const verificationInputPathspecs = [
  "*.dependency-cruiser.*", "*oxlint.*", "*oxlintrc.*", "*package.json", "*pnpm-*", "*.npmrc",
  "*pnpmfile.*", "*.yarnrc*", "*.env*", "*config.*", "*workspace.*", "*tsconfig*.json", "*scripts", "*scripts/*",
].map(pattern => ":(icase)" + pattern);

export async function verificationInventory(cwd: string) {
  const raw = await localDeliveryGit(cwd, [
    "ls-files", "-v", "-z", "--", "*.test.*", "*.spec.*", ...verificationInputPathspecs,
  ]);
  return raw.split("\0").filter(Boolean);
}

export async function hasIgnoredVerificationInput(cwd: string) {
  const raw = await localDeliveryGit(cwd, [
    "ls-files", "--others", "--ignored", "--exclude-standard", "-z", "--",
    ...verificationInputPathspecs, ":(exclude,glob,icase)**/node_modules/**",
  ]);
  return raw.split("\0").some(isVerificationInput);
}

export function isVerificationInput(file: string): boolean {
  return executionConfig.test(file);
}

export function assertLaunchPaths(changed: string[]) {
  if (!changed.length) throw new FactoryCheckError("No changed paths to verify.");
  if (changed.some(isVerificationInput)) {
    throw new FactoryCheckError("This branch changes verification configuration. Review those changes with the owner before running scripts.");
  }
}

// Git lists files, not their containing directories. Check each parent
// against the other delta without comparing every pair of changed paths.
function hasBlockingFile(paths: Map<string, string>, other: Map<string, string>) {
  for (const [file, status] of paths) {
    if (status === "D") continue;
    for (let end = file.indexOf("/"); end !== -1; end = file.indexOf("/", end + 1)) {
      const parent = other.get(file.slice(0, end));
      if (parent && parent !== "D") return true;
    }
  }
  return false;
}

// Only the branch delta selects tests. Both sides must agree with the fork
// on execution inputs until an authorized refresh brings the base into HEAD.
export async function launchInputs(
  input: { worktreePath: string; headOid: string; baseOid: string },
  git: ThreadGitRunner = localDeliveryGit,
) {
  const { worktreePath: cwd, headOid, baseOid } = input;
  try {
    const fork = await launchFork(cwd, input, git);
    const branch = await launchDelta(cwd, fork, headOid, git, "name-status");
    const changed = [...branch.keys()];
    assertLaunchPaths(changed);
    if (fork === baseOid) return { changed, staleConfiguration: false, overlap: false };
    const base = await launchDelta(cwd, fork, baseOid, git, "name-status");
    if (hasBlockingFile(branch, base) || hasBlockingFile(base, branch)) {
      throw new FactoryCheckError("The branch and base need the same path as a file and directory. Resolve the conflict before refreshing.");
    }
    const upstream = [...base.keys()];
    return {
      changed,
      staleConfiguration: upstream.some(isVerificationInput),
      overlap: upstream.some(file => branch.has(file)),
    };
  } catch (error) {
    if (error instanceof FactoryCheckError) throw error;
    throw new FactoryCheckError("Confirm a unique merge base and complete branch history before refreshing.", { cause: error });
  }
}

export function insideDirectory(root: string, file: string): boolean {
  const relative = path.relative(root, file);
  return relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
}

export async function assertTrustedLaunchSigner(cwd: string, git: ThreadGitRunner = localDeliveryGit) {
  // A project-supplied allowed-signers file would let the candidate establish its own trust.
  const signer = (await git(cwd, ["config", "--path", "--get", "gpg.ssh.allowedSignersFile"])
    .catch((error) => {
      if (error.code === 1) return "";
      throw error;
    })).trim();
  if (signer && (!path.isAbsolute(signer) || insideDirectory(await realpath(cwd), await realpath(signer)))) {
    throw new FactoryCheckError("Use a trusted SSH allowed-signers file outside the candidate checkout.");
  }
}
