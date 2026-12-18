import { describe, expect, it } from "vitest";
import { parseDesktopSettingsToml } from "../../settings/desktop-config";
import { PWRAGENT_NATIVE_SKILLS, PWRAGENT_WORKFLOW_SKILLS } from "../pwragent-workflow-skills";

// The skill tells agents which settings fix a local provider. Every key in
// its example must be one the profile config reader actually applies, or an
// agent following it changes nothing.

const skill = PWRAGENT_WORKFLOW_SKILLS.find((entry) => entry.name === "provider-tuning");

describe("provider-tuning skill", () => {
  it("is served to MCP clients and written for every harness", () => {
    expect(skill).toBeDefined();
    expect(PWRAGENT_NATIVE_SKILLS.map((entry) => entry.name)).toContain("provider-tuning");
  });

  it("documents only provider keys the config reader applies", () => {
    const example = /```toml\n([\s\S]*?)\n```/u.exec(skill?.body ?? "")?.[1];
    expect(example).toBeDefined();
    const config = parseDesktopSettingsToml(example!, "provider-tuning-skill.toml");
    expect(config.models?.codex?.providers).toEqual([
      expect.objectContaining({
        id: "flint",
        name: "Flint",
        baseUrl: "http://127.0.0.1:18081/v1",
        local: true,
        contextWindowCap: 65536,
        harnesses: ["opencode"],
        modelMetadata: [expect.objectContaining({ id: "flint", contextWindow: 65536, supportsImage: false })],
      }),
    ]);
  });
});
