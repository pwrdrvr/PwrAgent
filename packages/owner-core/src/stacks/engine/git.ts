import type { GitRunner, RefMove, WorktreeFollow } from "./types";

export const branchRef = (branch: string) => `refs/heads/${branch}`;
export const isOid = (value: string) => /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value);

/** Git's check_refname_format(ref, 0) for printable ASCII refs. Non-ASCII
 * falls back to Git so platform encoding rules stay owned by Git. */
export function isAsciiValidGitRefFormat(ref: string): boolean | undefined {
  if (!ref || ref.startsWith("/") || ref.endsWith("/") || ref.endsWith(".") || !ref.includes("/")) return false;
  if (ref.includes("..") || ref.includes("@{") || ref.includes("//")) return false;
  for (let i = 0; i < ref.length; i++) {
    const code = ref.charCodeAt(i);
    if (code >= 0x80) return undefined;
    if (code <= 0x20 || code === 0x7f || code === 0x7e || code === 0x5e
      || code === 0x3a || code === 0x3f || code === 0x2a || code === 0x5b || code === 0x5c) {
      return false;
    }
  }
  for (const component of ref.split("/")) {
    if (!component || component.startsWith(".") || component.endsWith(".lock")) return false;
  }
  return true;
}

function overlaps(dirty: string[], diff: string): string[] {
  const changed = diff.split("\0").filter(Boolean);
  return dirty.filter(file => changed.some(name => name === file || name.startsWith(file + "/") || file.startsWith(name + "/")));
}

export class StackGit {
  constructor(readonly runner: GitRunner, readonly cwd: string) {}

  run(args: string[], stdin?: string, cwd = this.cwd) {
    return this.runner.run(cwd, args, stdin === undefined ? undefined : { stdin });
  }

  async output(args: string[], stdin?: string, cwd?: string): Promise<string> {
    const result = await this.run(args, stdin, cwd);
    if (result.exitCode !== 0) throw new Error(result.stderr.trim() || `git ${args[0]} exited ${result.exitCode}`);
    return result.stdout;
  }

  async checkRefFormat(ref: string): Promise<void> {
    const ascii = isAsciiValidGitRefFormat(ref);
    if (ascii === true) return;
    if (ascii === false) throw new Error(`Invalid Git ref format: ${ref}`);
    await this.output(["check-ref-format", ref]);
  }

  async tips(branches: readonly string[]): Promise<Record<string, string | null>> {
    const unique = [...new Set(branches)];
    if (!unique.length) return {};
    const refToBranch = new Map<string, string>();
    for (const branch of unique) {
      const ref = branchRef(branch);
      await this.checkRefFormat(ref);
      refToBranch.set(ref, branch);
    }
    const result: Record<string, string | null> = Object.fromEntries(unique.map(branch => [branch, null]));
    const output = await this.output(["for-each-ref", "--format=%(refname) %(objectname)", "--", ...refToBranch.keys()]);
    for (const line of output.split(/\r?\n/)) {
      if (!line) continue;
      const space = line.indexOf(" ");
      if (space <= 0) continue;
      const ref = line.slice(0, space);
      const oid = line.slice(space + 1).trim();
      const branch = refToBranch.get(ref);
      if (branch === undefined) continue;
      if (!isOid(oid)) throw new Error(`Cannot read ${ref}`);
      result[branch] = oid;
    }
    // Git's for-each-ref skips corrupt or dangling refs and still exits 0.
    // Confirm each missing entry does not exist so broken refs throw like tip().
    const missing = unique.filter(branch => result[branch] === null);
    if (missing.length) {
      await Promise.all(missing.map(async branch => {
        const ref = branchRef(branch);
        const exists = await this.run(["show-ref", "--exists", ref]);
        if (exists.exitCode !== 2) {
          throw new Error(exists.stderr.trim() || `Cannot read ${ref}`);
        }
      }));
    }
    return result;
  }

  async tip(branch: string): Promise<string | null> {
    const ref = branchRef(branch);
    await this.checkRefFormat(ref);
    const result = await this.run(["show-ref", "--verify", "--hash", ref]);
    if (result.exitCode === 128 && !result.stdout) {
      const exists = await this.run(["show-ref", "--exists", ref]);
      if (exists.exitCode === 2) return null;
    }
    const oid = result.stdout.trim();
    if (result.exitCode !== 0 || !isOid(oid)) throw new Error(result.stderr.trim() || `Cannot read ${ref}`);
    return oid;
  }

  async ancestor(base: string, tip: string): Promise<boolean> {
    const result = await this.run(["merge-base", "--is-ancestor", base, tip]);
    if (result.exitCode > 1 || result.exitCode < 0) throw new Error(result.stderr.trim() || "Cannot verify ancestry");
    return result.exitCode === 0;
  }

  async transaction(moves: RefMove[], expected: Record<string, string | null>, extraCommands: string[] = []) {
    for (const branch of new Set([...Object.keys(expected), ...moves.map(move => move.branch)])) {
      await this.checkRefFormat(branchRef(branch));
    }
    const oids = [...Object.values(expected), ...moves.flatMap(({ old, next }) => [old, next])];
    if (oids.some(oid => oid !== null && (typeof oid !== "string" || !isOid(oid)))) {
      throw new Error("Invalid stack transaction object ID");
    }
    const updates = new Set(moves.map(move => move.branch));
    const commands = [
      ...extraCommands,
      ...Object.entries(expected).flatMap(([branch, oid]) => updates.has(branch) ? [] : [`verify ${branchRef(branch)} ${oid ?? ""}`.trimEnd()]),
      ...moves.map(({ branch, old, next }) => {
        const ref = branchRef(branch);
        if (next === null) return `delete ${ref} ${old}`;
        return old === null ? `create ${ref} ${next}` : `update ${ref} ${next} ${old}`;
      }),
    ];
    if (commands.length) {
      const output = await this.output(["update-ref", "--stdin"], ["start", ...commands, "prepare", "commit", ""].join("\n"));
      if (!output.split(/\r?\n/).includes("commit: ok")) {
        throw new Error("Git did not confirm the stack ref transaction");
      }
    }
  }

  async worktrees(moves: RefMove[]): Promise<WorktreeFollow[]> {
    if (!moves.length) return [];
    const byBranch = new Map(moves.map(move => [branchRef(move.branch), move]));
    const records = (await this.output(["worktree", "list", "--porcelain", "-z"])).split("\0\0");
    const follows: WorktreeFollow[] = [];
    let movedBranchNames: Set<string> | undefined;
    for (const record of records) {
      const fields = record.split("\0");
      if (!fields[0].startsWith("worktree ")) continue;
      const path = fields[0].slice("worktree ".length);
      const ref = fields.find(field => field.startsWith("branch "))?.slice(7);
      if (fields.includes("detached") && !fields.some(field => field.startsWith("prunable"))) {
        // A paused rebase can be detached with neither REBASE_HEAD nor
        // unmerged index entries. Git resolves these paths per worktree.
        const markers = await this.output(["rev-parse", "--path-format=absolute",
          "--git-path", "rebase-merge/head-name", "--git-path", "rebase-apply/head-name"], undefined, path);
        for (const marker of markers.trimEnd().split(/\r?\n/)) {
          const state = await this.run(["hash-object", "--no-filters", "--", marker], undefined, path);
          if (state.exitCode !== 0) continue;
          // The marker contains the full branch ref and a newline. Compare
          // blobs through Git so no file access or platform path parsing
          // escapes the portable runner.
          if (!movedBranchNames) {
            movedBranchNames = new Set();
            for (const name of byBranch.keys()) {
              movedBranchNames.add((await this.output(["hash-object", "--stdin"], name + "\n")).trim());
            }
          }
          if (movedBranchNames.has(state.stdout.trim())) {
            throw new Error(`Finish the paused rebase in ${path} before changing stack refs`);
          }
        }
      }
      const move = ref && byBranch.get(ref);
      if (!move || move.old === null) continue;
      if (move.next === null) throw new Error(`Switch away from ${move.branch} in ${path} before undoing its creation`);
      follows.push({ branch: move.branch, path, old: move.old, next: move.next });
    }
    return follows;
  }

  async requireMembership(moves: RefMove[], recorded: WorktreeFollow[]): Promise<void> {
    const key = ({ branch, path, old, next }: WorktreeFollow) => JSON.stringify([branch, path, old, next]);
    const current = await this.worktrees(moves);
    const keys = new Set(recorded.map(key));
    if (current.length !== recorded.length || current.some(worktree => !keys.has(key(worktree)))) {
      throw new Error("Stack worktree membership changed during the ref update");
    }
  }

  private async requireCheckout(path: string, branch: string): Promise<void> {
    const common = ["rev-parse", "--path-format=absolute", "--git-common-dir"];
    const [info, expectedRaw] = await Promise.all([
      this.run([...common, "--show-prefix", "--symbolic-full-name", "HEAD"], undefined, path),
      path === this.cwd ? Promise.resolve(undefined) : this.output(common),
    ]);
    const lines = info.stdout.split(/\r?\n/);
    const directory = lines[0];
    const prefix = lines[1];
    const head = lines[2]?.trim();
    const expected = expectedRaw === undefined ? directory : expectedRaw.trimEnd();
    if (info.exitCode !== 0 || !directory || directory !== expected || prefix !== "" || head !== branchRef(branch)) {
      throw new Error(`Stack worktree is missing or changed: ${path}`);
    }
  }

  async requireReplayWithoutSigning(cwd = this.cwd): Promise<void> {
    const signing = await this.run(["config", "--type=bool", "--get", "commit.gpgSign"], undefined, cwd);
    if (signing.exitCode === 0 && signing.stdout.trim() === "true") {
      throw new Error(`Stack replay cannot sign commits. Commit signing is enabled in ${cwd}.`);
    }
    if (signing.exitCode !== 0 && signing.exitCode !== 1) {
      throw new Error(signing.stderr.trim() || "Cannot read commit signing settings");
    }
  }

  async dirtyOverlap(follows: WorktreeFollow[]): Promise<{ path: string; files: string[] }[]> {
    const blocked = [];
    for (const follow of follows) {
      const { branch, path, old, next } = follow;
      const [, porcelain, diff] = await Promise.all([
        this.requireCheckout(path, branch),
        this.output(["--no-optional-locks", "status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignored", "--no-renames", "--ignore-submodules=none"], undefined, path),
        this.output(["diff-tree", "-r", "--name-only", "--no-renames", "-z", old, next]),
      ]);
      const dirty = porcelain.split("\0").filter(Boolean).map(entry => entry.slice(3).replace(/\/$/, ""));
      const files = overlaps(dirty, diff);
      if (files.length) blocked.push({ path, files });
      else await this.output(["read-tree", "--dry-run", "-m", "-u", old, next], undefined, path);
    }
    return blocked;
  }

  async follow(worktree: WorktreeFollow): Promise<void> {
    const { branch, path, old, next } = worktree;
    const [, tip, ignored, diff] = await Promise.all([
      this.requireCheckout(path, branch),
      this.tip(branch),
      this.output(["ls-files", "--others", "--ignored", "--exclude-standard", "-z"], undefined, path),
      this.output(["diff-tree", "-r", "--name-only", "--no-renames", "-z", old, next]),
    ]);
    if (tip !== next) {
      throw new Error(`Worktree changed while applying the stack: ${path}`);
    }
    const files = overlaps(ignored.split("\0").filter(Boolean), diff);
    if (files.length) throw new Error(`Ignored local files in ${path}: ${files.join(", ")}`);
    await this.output(["read-tree", "-m", "-u", old, next], undefined, path);
  }
}
