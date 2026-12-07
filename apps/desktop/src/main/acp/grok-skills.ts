import type { AppServerSkillSummary } from "@pwragent/shared/contracts/normalized-app-server";

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function skillScope(scope: unknown): string | undefined {
  switch (scope) {
    case "user": return "grok-user";
    case "bundled": return "system";
    case "local": return "repo";
    default: return text(scope);
  }
}

function grokSkill(name: unknown, description: unknown, metadata: Record<string, unknown>): AppServerSkillSummary | undefined {
  const skillName = text(name);
  const path = text(metadata.path);
  if (!skillName || !path) return undefined;
  const scope = skillScope(metadata.scope);
  const summary = text(description);
  const pluginId = text(metadata.pluginName ?? metadata.plugin_name);
  return {
    name: skillName,
    path,
    enabled: true,
    ...(scope ? { scope } : {}),
    ...(summary ? { description: summary } : {}),
    ...(pluginId ? { pluginId } : {}),
  };
}

/** Only skills carry bareName and a source path. Workflows have workflowPath. */
export function grokAdvertisedSkill(command: Record<string, unknown>): AppServerSkillSummary | undefined {
  const meta = record(command._meta);
  return meta && grokSkill(meta.bareName, command.description, meta);
}

export function grokListedSkills(response: unknown): AppServerSkillSummary[] {
  // 1.0.92 and 1.0.104 return a second result envelope inside the JSON-RPC result.
  const body = record(response);
  const rows = (record(body?.result) ?? body)?.skills;
  if (!Array.isArray(rows)) throw new Error("Grok returned an invalid skills list.");
  const skills: AppServerSkillSummary[] = [];
  for (const row of rows) {
    const meta = record(row);
    if (!meta || meta.enabled === false || meta.user_invocable === false) continue;
    const skill = grokSkill(meta.name, meta.short_description ?? meta.description, meta);
    if (skill) skills.push(skill);
  }
  return skills;
}
