import "@testing-library/jest-dom/vitest";
import axe from "axe-core";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { CodexSkillProfileControl } from "../CodexSkillProfileControl";

afterEach(cleanup);

describe("CodexSkillProfileControl", () => {
  it("gives the fixed snapshot chip a valid ARIA group role", async () => {
    render(
      <CodexSkillProfileControl
        disabled={false}
        profiles={[
          {
            id: "minimal",
            name: "Minimal",
            hiddenSkills: ["skill-a", "skill-b"],
          },
        ]}
        snapshot={{
          profileId: "minimal",
          profileName: "Minimal",
          hiddenSkills: ["skill-a", "skill-b"],
        }}
      />,
    );
    const chip = screen.getByLabelText("Skill profile");
    const results = await axe.run(chip, {
      runOnly: ["aria-prohibited-attr", "aria-allowed-role"],
    });
    expect(results.violations).toEqual([]);
    expect(results.incomplete).toEqual([]);
    expect(screen.getByRole("group", { name: "Skill profile" })).toBe(chip);
  });
});
