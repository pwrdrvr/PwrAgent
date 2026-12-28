import { describe, expect, it } from "vitest";
import { cyberProgramStanding, modelCyberPrograms, type CyberAccessProgram, type ModelAccessPrograms } from "../codex-daybreak";

const programs = ["standard", "daybreakBlue", "daybreakRed"] as const;
const availabilities = ["available", "enrollmentRequired", "unavailableForModel", "default", undefined] as const;
const lists: Array<CyberAccessProgram[] | undefined> = [
  undefined, [], ["standard"], ["daybreakBlue"], ["standard", "daybreakBlue"], [...programs],
];

describe("cyberProgramStanding", () => {
  // The whole input space. A refusal needs a definitive answer that omits the
  // program; anything less is not an answer.
  it("refuses only on a definitive answer, and agrees with what the picker offers", () => {
    for (const program of programs) for (const cyber of lists) for (const daybreakAvailability of availabilities) {
      const model = { id: "gpt-6-astra", ...(cyber ? { availableAccessPrograms: { cyber, daybreakAvailability } as ModelAccessPrograms } : {}) };
      const offered = modelCyberPrograms(model).includes(program);
      const definitive = cyber !== undefined && daybreakAvailability !== undefined && daybreakAvailability !== "default";
      expect({ program, cyber, daybreakAvailability, standing: cyberProgramStanding(program, model) }).toEqual({
        program, cyber, daybreakAvailability, standing: offered ? "offered" : definitive ? "denied" : "unconfirmed",
      });
    }
  });

  it("has no answer for an unlisted model, and refuses models that never run OpenAI programs", () => {
    expect(cyberProgramStanding("daybreakBlue", undefined)).toBe("unconfirmed");
    expect(cyberProgramStanding("daybreakBlue", { id: "local", providerId: "llama" })).toBe("denied");
    expect(cyberProgramStanding("daybreakBlue", { id: "@llama/local" })).toBe("denied");
    expect(cyberProgramStanding("daybreakBlue", { id: "gpt-daybreak-blue-latest" })).toBe("denied");
  });
});
