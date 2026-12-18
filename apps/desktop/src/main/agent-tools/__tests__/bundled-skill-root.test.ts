import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import fc from "fast-check";
import { parseFactoryPolicy } from "@pwragent/owner-core/factory-policy";
import { afterEach, describe, expect, it } from "vitest";
import {
  bundledSkillRootAliases,
  materializeBundledSkills,
  STAGED_FILE_GRACE_MS,
} from "../bundled-skill-root";
import { PWRAGENT_NATIVE_SKILLS, PWRAGENT_WORKFLOW_SKILLS } from "../pwragent-workflow-skills";

const REPO_ROOT = path.resolve(__dirname, "../../../../../..");
const OUTPOST_SKILL = PWRAGENT_WORKFLOW_SKILLS.find((skill) => skill.name === "outpost-security-research");

function bundledText(file: string): string {
  const entry = OUTPOST_SKILL?.files.find((candidate) => candidate.path === file);
  if (!entry) throw new Error(`The outpost skill ships no ${file}.`);
  return entry.text;
}

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { force: true, recursive: true });
});

function tempRoot(): string {
  const root = mkdtempSync(path.join(tmpdir(), "bundled-skill-root-"));
  roots.push(root);
  return root;
}

describe("bundledSkillRootAliases", () => {
  it("adds the real path when the root sits behind a symlink, since Codex may report either", () => {
    const base = tempRoot();
    const realHome = path.join(base, "real-home");
    mkdirSync(path.join(realHome, "skills", "bundled"), { recursive: true });
    symlinkSync(realHome, path.join(base, "linked-home"), "dir");
    const linked = path.join(base, "linked-home", "skills", "bundled");

    expect(bundledSkillRootAliases(linked)).toEqual([linked, realpathSync(linked)]);
    const real = realpathSync(linked);
    expect(bundledSkillRootAliases(real)).toEqual([real]);
  });

  it("returns the configured root alone before it is written", () => {
    const missing = path.join(tempRoot(), "absent", "skills", "bundled");
    expect(bundledSkillRootAliases(missing)).toEqual([missing]);
  });
});

describe("bundled skill root", () => {
  it("writes every file of every native skill, with scripts executable", async () => {
    const root = path.join(tempRoot(), "skills", "bundled");
    await expect(materializeBundledSkills(root)).resolves.toBe(root);
    expect(readFileSync(path.join(root, "pwragent-factory-project-setup", "SKILL.md"), "utf8")).toContain("configure_factory_project_workflow");
    for (const skill of PWRAGENT_NATIVE_SKILLS) {
      for (const file of skill.native.files) {
        const target = path.join(root, skill.native.name, ...file.path.split("/"));
        expect(readFileSync(target, "utf8")).toBe(file.text);
        const mode = (await fs.stat(target)).mode & 0o777;
        if (process.platform !== "win32") expect(mode).toBe(file.executable ? 0o755 : 0o644);
      }
    }
    expect(PWRAGENT_NATIVE_SKILLS.flatMap((skill) => skill.native.files).some((file) => file.executable)).toBe(true);
  });

  it("ships a setup example the default-branch policy parser can apply", () => {
    const skill = PWRAGENT_NATIVE_SKILLS.find((entry) => entry.name === "factory-project-setup");
    const example = /```markdown\n([\s\S]*?)\n```/u.exec(skill?.body ?? "")?.[1];
    expect(example).toBeDefined();
    const { policy, warnings } = parseFactoryPolicy(example, { ref: "refs/remotes/origin/trunk", commitOid: "a".repeat(40), found: true });
    expect(warnings).toEqual([]);
    expect(policy.verify.commands).toEqual(["pnpm test", "pnpm lint"]);
    expect(policy.workflow?.steps.map(({ kind, gate }) => [kind, gate])).toEqual([
      ["commit", "auto"], ["review", "pause"], ["open_pr", "ask"],
    ]);
    expect(policy.instructionsMarkdown).toContain("summarize the review findings");
  });

  it("removes what an earlier release shipped, keeps unchanged files, and touches nothing outside the root", async () => {
    const base = tempRoot();
    const root = path.join(base, "bundled");
    const [skill] = PWRAGENT_NATIVE_SKILLS;
    await fs.mkdir(path.join(root, "retired-skill"), { recursive: true });
    await fs.writeFile(path.join(root, "retired-skill", "SKILL.md"), "old");
    await fs.mkdir(path.join(root, skill.native.name, "scripts"), { recursive: true });
    await fs.writeFile(path.join(root, skill.native.name, "scripts", "retired.sh"), "old");
    await fs.writeFile(path.join(root, skill.native.name, "SKILL.md"), "edited by hand");
    await fs.writeFile(path.join(base, "neighbour.txt"), "keep");

    await materializeBundledSkills(root);
    await expect(fs.readdir(root)).resolves.toEqual(PWRAGENT_NATIVE_SKILLS.map((entry) => entry.native.name).sort());
    await expect(fs.stat(path.join(root, skill.native.name, "scripts", "retired.sh"))).rejects.toThrow();
    expect(readFileSync(path.join(root, skill.native.name, "SKILL.md"), "utf8")).toBe(skill.native.files[0].text);
    expect(readFileSync(path.join(base, "neighbour.txt"), "utf8")).toBe("keep");

    const skillFile = path.join(root, skill.native.name, "SKILL.md");
    const past = new Date(Date.now() - 60_000);
    await fs.utimes(skillFile, past, past);
    // utimes passes seconds as a double, so the stored mtime can miss `past`
    // by a fraction of a millisecond. Compare with what the filesystem kept.
    const { mtimeMs: pastMtimeMs } = await fs.stat(skillFile);
    await materializeBundledSkills(root);
    expect((await fs.stat(skillFile)).mtimeMs).toBe(pastMtimeMs);
  });

  // Two PwrAgent processes, or two Codex clients in one, can materialize the
  // same root at once. A sweep that deletes the other's staged file fails its
  // rename, and that Codex starts without the skill.
  it("sweeps away stale files but never another writer's staged file", async () => {
    const [skill] = PWRAGENT_NATIVE_SKILLS;
    const target = (file: string) => path.join(skill.native.name, ...file.split("/"));
    const extra = fc.oneof(
      fc.record({
        kind: fc.constant("staged" as const),
        of: fc.constantFrom(...skill.native.files.map((file) => file.path)),
        pid: fc.integer({ min: 1, max: 99_999 }),
        suffix: fc.stringMatching(/^[0-9a-f]{8}$/u),
        ageMs: fc.integer({ min: 0, max: 3 * STAGED_FILE_GRACE_MS }),
      }),
      fc.record({
        kind: fc.constant("other" as const),
        name: fc.constantFrom("retired.sh", "notes.txt", "SKILL.md.tmp", "SKILL.md.1.xyz.tmp", "scripts/old.mjs"),
        ageMs: fc.integer({ min: 0, max: 3 * STAGED_FILE_GRACE_MS }),
      }),
    );
    await fc.assert(
      fc.asyncProperty(fc.array(extra, { maxLength: 6 }), async (extras) => {
        const root = path.join(tempRoot(), "bundled");
        const now = Date.now();
        const planted = new Map<string, boolean>();
        for (const item of extras) {
          const relative = item.kind === "staged"
            ? `${target(item.of)}.${item.pid}.${item.suffix}.tmp`
            : target(item.name);
          const file = path.join(root, relative);
          await fs.mkdir(path.dirname(file), { recursive: true });
          await fs.writeFile(file, "partial");
          const at = new Date(now - item.ageMs);
          await fs.utimes(file, at, at);
          // Judge age from the stored mtime, which can miss `at` by a
          // fraction of a millisecond (see the unchanged-file check above).
          const ageMs = now - (await fs.stat(file)).mtimeMs;
          planted.set(file, item.kind === "staged" && ageMs < STAGED_FILE_GRACE_MS);
        }
        await materializeBundledSkills(root, PWRAGENT_NATIVE_SKILLS, now);
        for (const [file, survives] of planted) {
          await expect(fs.stat(file).then(() => true, () => false)).resolves.toBe(survives);
        }
        for (const file of skill.native.files) {
          expect(readFileSync(path.join(root, target(file.path)), "utf8")).toBe(file.text);
        }
      }),
      { numRuns: 40 },
    );
  });

  it("ships the same relay and Dockerfile the repository uses", () => {
    expect(bundledText("scripts/tcp-relay.mjs")).toBe(readFileSync(
      path.join(REPO_ROOT, ".agents/skills/outpost-docker-lab/scripts/tcp-relay.mjs"), "utf8",
    ).replace(/\r\n/gu, "\n"));
    expect(bundledText("Dockerfile")).toBe(readFileSync(
      path.join(REPO_ROOT, "packages/pwragent/Dockerfile"), "utf8",
    ).replace(/\r\n/gu, "\n"));
  });

  // compose.yaml overrides the Outpost's entrypoint to start its relay, which
  // clears the image's CMD. It must run exactly what the Dockerfile runs.
  it("starts the Outpost in compose.yaml with the Dockerfile's entrypoint and command", () => {
    const dockerfile = bundledText("Dockerfile");
    const compose = bundledText("compose.yaml");
    const dockerArray = (instruction: string) => {
      const match = new RegExp(`^${instruction} (\\[.*\\])$`, "mu").exec(dockerfile);
      if (!match) throw new Error(`The Dockerfile has no exec-form ${instruction}.`);
      return JSON.parse(match[1]) as string[];
    };
    const outpost = /^ {2}outpost:\n([\s\S]*?)(?=^ {2}\S)/mu.exec(compose)?.[1] ?? "";
    const command = /^ {4}command: (\[.*\])$/mu.exec(outpost)?.[1];
    expect(command, "the outpost service's command, as a one-line JSON array").toBeDefined();
    expect(JSON.parse(command ?? "[]")).toEqual(dockerArray("CMD"));
    const entrypointBlock = /^ {4}entrypoint:\n((?: {6}- .+\n)+)/mu.exec(outpost)?.[1] ?? "";
    const entrypoint = [...entrypointBlock.matchAll(/^ {6}- (.+)$/gmu)].map((match) => match[1]);
    expect(entrypoint.at(-1)).toBe(dockerArray("ENTRYPOINT")[0]);
    expect(entrypoint.find((line) => line.includes("exec \"$$@\""))).toBeDefined();
    // The relay runs beside PID 1. When it exits, nothing would restart it,
    // so it must take PID 1 down with it and let Docker restart the container.
    expect(entrypoint.join("\n")).toMatch(/\{ node \S+\/tcp-relay\.mjs [^;&\n]+; kill -TERM 1; \} &/u);
  });

  // Host PwrAgent owns model proxy keys and placeholders in Secure Storage, so
  // the Compose stack and .env template must remain secret-free and relay :8787
  // directly to host PwrAgent.
  it("keeps Compose secret-free and relays model proxy traffic to host PwrAgent", () => {
    const compose = bundledText("compose.yaml");
    const envExample = bundledText("compose.env.example");
    const skillBody = bundledText("SKILL.md");
    expect(compose).toContain("MODEL_PROXY_HOST");
    expect(compose).toContain("MODEL_PROXY_PORT");
    expect(compose).not.toContain("MODEL_PROXY_API_KEY");
    expect(envExample).not.toMatch(/^MODEL_PROXY_API_KEY=/mu);
    expect(envExample).not.toMatch(/^MODEL_PROXY_PLACEHOLDER=/mu);
    expect(skillBody).toContain("Outpost Proxies");
    expect(skillBody).toContain("Migrate existing proxy");
  });

  it("names every script the skill ships, and ships every script it names", () => {
    const body = bundledText("SKILL.md");
    const shipped = OUTPOST_SKILL?.files.map((file) => file.path).filter((file) => file.startsWith("scripts/")) ?? [];
    const named = [...new Set([...body.matchAll(/scripts\/([a-z-]+\.(?:sh|mjs))/gu)].map((match) => `scripts/${match[1]}`))];
    expect(shipped).toEqual(expect.arrayContaining(named));
    for (const file of shipped) {
      expect(body).toContain(`\`${path.basename(file)}\``);
    }
  });
});
