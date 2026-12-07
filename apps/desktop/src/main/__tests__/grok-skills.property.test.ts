import fc from "fast-check";
import { expect, it } from "vitest";
import { grokAdvertisedSkill, grokListedSkills } from "../acp/grok-skills";

it("agrees on invocable file identities across Grok's full listing and its slash menu", () => {
  fc.assert(fc.property(fc.array(fc.record({
    name: fc.constantFrom("review", "release"),
    scope: fc.constantFrom("repo", "local", "user", "bundled", "plugin"),
    enabled: fc.boolean(),
    user_invocable: fc.boolean(),
  }), { maxLength: 40 }), (rows) => {
    const skills = rows.map((row, i) => ({ ...row, path: `/skills/${i}/SKILL.md`, description: "Run the skill" }));
    const invocable = skills.filter((skill) => skill.enabled && skill.user_invocable);
    // Grok can qualify a slash command to disambiguate a collision. The file
    // selected from either catalog still has the same bare name and path.
    const commands = [
      { name: "compact" },
      { name: "release", _meta: { workflowPath: "/workflows/release.rhai" } },
      ...invocable.map(({ name, scope, path, description }) => ({
        name: `${scope}:${name}`, description,
        _meta: { scope, bareName: name, qualifiedName: `${scope}:${name}`, path },
      })),
    ];
    const advertised = commands.flatMap((command) => grokAdvertisedSkill(command) ?? []);
    for (const response of [{ skills }, { result: { skills } }]) {
      const listed = grokListedSkills(response);
      expect(listed.map(({ name, path }) => ({ name, path }))).toEqual(invocable.map(({ name, path }) => ({ name, path })));
      expect(advertised).toEqual(listed);
    }
  }));
});
