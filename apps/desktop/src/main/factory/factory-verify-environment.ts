import { createHash } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import path from "node:path";
import { isFactoryEnvironmentId, type FactoryPolicy } from "@pwragent/shared/factory-autopilot";
import { isGitObjectId } from "@pwragent/shared/git-object-id";
import { parseCodexEnvironmentToml, resolvePlatformScript } from "../app-server/codex-environment-config";
import type { ThreadGitRunner } from "../app-server/thread-git-actions";
import { factoryVerificationFailures as failures } from "./factory-launch-failure";
import { FactoryCheckError } from "./factory-launch-inputs";
import { rawDeliveryGit } from "./factory-local-delivery";

type Verify = FactoryPolicy["verify"];
type Problem = NonNullable<Verify["environmentError"]>;
const problems = {
  invalid: failures.environmentInvalid,
  missing: failures.environmentMissing,
  unreadable: failures.environmentUnreadable,
  no_setup: failures.environmentEmpty,
} satisfies Record<Problem, string>;

export const environmentDirectory = ".codex/environments";

// Resolve the blob by immutable tree entry. Never dereference a worktree path,
// select by display name, or carry setup text in a policy or a receipt.
export async function readVerifyEnvironment(
  cwd: string, base: string, id: string, git: ThreadGitRunner = rawDeliveryGit,
  platform = process.platform,
): Promise<{ error: Problem } | { name: string; script: string }> {
  if (!isFactoryEnvironmentId(id)) return { error: "invalid" };
  if (!isGitObjectId(base)) return { error: "unreadable" };
  const file = environmentDirectory + "/" + id + ".toml";
  // Propagate transport failures so the policy reader cannot cache an outage.
  const entry = await git(cwd, ["ls-tree", "-l", "-z", base, "--", file]);
  if (!entry) return { error: "missing" };
  const [header, name] = entry.split("\t");
  const [mode, kind, oid, size] = header!.split(/\s+/);
  if (name !== file + "\0" || (mode !== "100644" && mode !== "100755") || kind !== "blob"
    || !oid || !isGitObjectId(oid) || !(Number(size) <= 128 * 1024)) return { error: "unreadable" };
  const source = await git(cwd, ["cat-file", "blob", oid]);
  if (source.includes("\ufffd") || source.includes("\0")) return { error: "unreadable" };
  try {
    const parsed = parseCodexEnvironmentToml(source, file);
    const script = resolvePlatformScript(parsed.setup, platform);
    if (!script) return { error: "no_setup" };
    return { name: parsed.name?.trim().replace(/\p{Cc}/gu, " ").slice(0, 100) || id, script };
  } catch {
    return { error: "unreadable" };
  }
}

export async function trustedVerifyScript(cwd: string, base: string, verify: Verify) {
  if (verify.environmentError) throw new FactoryCheckError(problems[verify.environmentError]);
  if (verify.environment === undefined) return undefined;
  const result = await readVerifyEnvironment(cwd, base, verify.environment);
  if ("error" in result) throw new FactoryCheckError(problems[result.error]);
  return result.script;
}

// Version managers can consult these files even when a script does not
// mention them. Compare actual bytes, including ignored and skipped files.
export async function confirmSetupInputs(cwd: string, base: string) {
  const names = [".nvmrc", ".node-version", ".tool-versions", "mise.toml", ".mise.toml"];
  const tree = await rawDeliveryGit(cwd, ["ls-tree", "-z", base, "--", ...names]);
  const entries = new Set(tree.split("\0").filter(Boolean));
  for (const name of names) {
    const file = path.join(cwd, name);
    const info = await lstat(file).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return undefined;
    });
    if (!info) continue;
    if (!info.isFile() || info.size > 128 * 1024) throw new FactoryCheckError(failures.workingConfiguration);
    const bytes = await readFile(file);
    const oid = createHash(base.length === 40 ? "sha1" : "sha256")
      .update("blob " + bytes.length + "\0").update(bytes).digest("hex");
    if (!entries.delete("100644 blob " + oid + "\t" + name) && !entries.delete("100755 blob " + oid + "\t" + name)) {
      throw new FactoryCheckError(failures.workingConfiguration);
    }
  }
  if (entries.size) throw new FactoryCheckError(failures.workingConfiguration);
}
