import { resolve } from "node:path";
import { factoryAuditSkills } from "@pwragent/shared/factory-workflow";
import type { AppServerSkillSummary } from "@pwragent/shared/contracts/normalized-app-server";
import type { ThreadReview } from "@pwragent/shared/contracts/thread-reviews";
import type { FactoryLaunchInput } from "../factory-automatic-scheduler";
import type { LaunchAttempt } from "./factory-launch-review-ports";

export function investigationPrompt(
  input: FactoryLaunchInput,
  skills: readonly AppServerSkillSummary[],
  saved: string,
  repair?: ThreadReview,
) {
  const mentions: string[] = [];
  const missing: string[] = [];
  const enabled = skills.filter(skill => skill.enabled !== false && (!skill.mentionOnly || skill.path));
  const policy = input.item.plan?.find(row => row.step.id === "investigate")?.step ?? input.step;
  const names = factoryAuditSkills(enabled.map(skill => skill.name), policy.auditSkills);
  if (names.length !== 3 || new Set(names).size !== 3 || names.some(name => !/^[\w.-]+$/.test(name))) {
    throw new Error("Select three distinct audit skill names for Investigate.");
  }
  for (const name of names) {
    const candidates = enabled.filter(skill => skill.name === name);
    const local = resolve(input.worktreePath, ".agents", "skills", name, "SKILL.md");
    const skill = candidates.find(skill => skill.path && resolve(input.worktreePath, skill.path) === local) ?? candidates[0];
    if (!skill) missing.push(name);
    else mentions.push(skill.path ? "[$" + name + "](" + skill.path + ")" : "$" + name);
  }
  if (missing.length) {
    throw new Error(`Enable ${missing.join(", ")} for ${input.backend} on the machine running ${input.worktreePath}.`);
  }
  if (!repair && !saved.trim()) throw new Error("Restore the saved investigation prompt or its snippet.");
  // Older saved copies of the built-in prompt name the fallback skills explicitly.
  saved = saved.replace("Use `model-based-bug-hunt`, `ge-deterministic-simulation-testing` and `ge-scaling-audit` on this branch’s changes.",
    "Use the selected audits on this branch’s changes.");
  return [
    `Work only in ${input.worktreePath} on ${input.branch} at ${input.headOid} against ${input.baseBranch} (${input.baseOid}).`,
    repair ? [
      `Fix open findings in managed review ${repair.id}. Read list_reviews for full context.`,
      ...repair.items.map((item) => item.id + " (" + item.status + ") " + item.title),
      "Edit only open findings. Reverify all IDs above, including earlier fixes, on the final commit. Include every verified ID under verified.",
      "After signing fixes and verifying them, use update_review_item to mark each fixed item addressed with the change, test and commit. Leave unresolved findings open. Never decline or defer to pass the gate. Do not request another review.",
      "Recheck all three techniques on the resulting branch.",
    ].join("\n") : saved,
    `Use all three skills here: ${mentions.join(", ")}. Document concrete results or a specific reason a technique cannot apply.`,
    "Reproduce defects first. Keep small named red-to-green regressions. Sign all local commits. No push, publication, PR, rebase, delegation or change of branch. Leave the worktree clean.",
    "End with FACTORY_EVIDENCE followed by a single line of JSON. Use full SHAs. Include all new commits in oldest-first order. For each technique give a command and result, or a reason as {\"notApplicable\":\"reason\"}. Include named regressions for fixes. List only independently checked finding IDs under verified.",
    'FACTORY_EVIDENCE {"headOid":"...","model":{"command":"...","result":"..."},"simulation":{"command":"...","result":"..."},"scaling":{"command":"...","result":"..."},"commits":[],"regressions":[{"name":"...","red":"...","green":"..."}],"verified":[]}',
  ].join("\n\n");
}

function concrete(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && !/^(?:\.\.\.|n\/?a|skipped|none|todo)$/i.test(value.trim());
}

export function investigationProof(text: string, attempt: LaunchAttempt, headOid: string) {
  const line = text.trim().split("\n").at(-1);
  const invalid = () => new Error(`Turn ${attempt.turnId} needs FACTORY_EVIDENCE with the exact head, all three techniques and named red/green regressions for fixes.`);
  if (!line?.startsWith("FACTORY_EVIDENCE ") || line.length > 32_768) throw invalid();
  let data: Record<string, unknown>;
  try {
    data = JSON.parse(line.slice("FACTORY_EVIDENCE ".length));
  } catch {
    throw invalid();
  }
  if (data?.headOid !== headOid || !Array.isArray(data.verified) || !data.verified.every(concrete)
    || !Array.isArray(data.commits) || !data.commits.every(concrete)
    || (attempt.headOid === headOid ? data.commits.length !== 0 : data.commits.at(-1) !== headOid)
    || !Array.isArray(data.regressions) || (data.commits.length && !data.regressions.length)
    || !data.regressions.every((test) => concrete(test?.name) && concrete(test.red) && concrete(test.green))) {
    throw invalid();
  }
  const techniques = ["model", "simulation", "scaling"].map((key) => {
    const proof = data[key];
    if (proof && typeof proof === "object") {
      if ("command" in proof && "result" in proof && concrete(proof.command) && concrete(proof.result)) return key;
      if ("notApplicable" in proof && concrete(proof.notApplicable)) return key + " (reason recorded)";
    }
    throw invalid();
  });
  return {
    data,
    commits: data.commits as string[],
    verified: new Set<string>(data.verified),
    detail: techniques.join(", ") + ` · ${data.regressions.length} named regressions · ${data.commits.length} signed commits`,
  };
}
