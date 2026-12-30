export type CyberAccessProgram = "standard" | "daybreakBlue" | "daybreakRed";
export type ModelAccessPrograms = {
  cyber: CyberAccessProgram[];
  daybreakAvailability?: "available" | "enrollmentRequired" | "unavailableForModel" | "default";
};

// A manual reset is authoritative even if a pending thread summary still
// carries the program it was launched with.
export function threadCyberProgram(
  overlay: { modelSettingsManuallyUpdatedAt?: number; cyberAccessProgram?: CyberAccessProgram } | undefined,
  thread: { cyberAccessProgram?: CyberAccessProgram },
): CyberAccessProgram | undefined {
  return overlay?.modelSettingsManuallyUpdatedAt !== undefined
    ? overlay.cyberAccessProgram
    : overlay?.cyberAccessProgram ?? thread.cyberAccessProgram;
}

export function isRetiredDaybreakAlias(id: string | undefined): boolean {
  return /^gpt-daybreak-(blue|red)-latest$/i.test(id ?? "");
}

export function isCyberAccessProgram(value: unknown): value is CyberAccessProgram {
  return value === "standard" || value === "daybreakBlue" || value === "daybreakRed";
}

export function modelCyberPrograms(model?: {
  id: string;
  providerId?: string;
  availableAccessPrograms?: ModelAccessPrograms;
}): CyberAccessProgram[] {
  if (!model || model.providerId || model.id.startsWith("@") || isRetiredDaybreakAlias(model.id)) return [];
  const access = model.availableAccessPrograms;
  if (!Array.isArray(access?.cyber)) return [];
  return access.cyber.filter((value) => isCyberAccessProgram(value) && (
    value === "standard" || access.daybreakAvailability === "available"
  ));
}

/**
 * What the owner's catalog says about a program a thread already saved.
 * Until Codex has fetched the account's catalog it answers from a built-in
 * list that names no programs. That is `unconfirmed`, never a refusal: the
 * saved choice still goes out with the turn, and Codex authorizes it there.
 * Offering a program that is not yet saved needs `modelCyberPrograms`.
 */
export type CyberProgramStanding = "offered" | "unconfirmed" | "denied";

export function cyberProgramStanding(
  program: CyberAccessProgram,
  model: Parameters<typeof modelCyberPrograms>[0],
): CyberProgramStanding {
  if (!model) return "unconfirmed";
  if (modelCyberPrograms(model).includes(program)) return "offered";
  if (model.providerId || model.id.startsWith("@") || isRetiredDaybreakAlias(model.id)) return "denied";
  const access = model.availableAccessPrograms;
  const availability = access?.daybreakAvailability;
  if (!Array.isArray(access?.cyber) || availability === undefined || availability === "default") return "unconfirmed";
  return "denied";
}

export function cyberProgramLabel(program: CyberAccessProgram): string {
  return program === "standard" ? "Standard" : program === "daybreakBlue" ? "Daybreak Blue" : "Daybreak Red";
}

/**
 * The access a review runs with: the operator's choice for this review, else
 * the reviewed Codex thread's own where the review's model offers it. The
 * thread's own model always keeps Daybreak, so a refused program fails the
 * review rather than running it without. Standard needs no such guard.
 */
export function reviewCyberProgram(params: {
  chosen?: CyberAccessProgram;
  threadProgram?: CyberAccessProgram;
  sameModel: boolean;
  model?: Parameters<typeof modelCyberPrograms>[0];
}): CyberAccessProgram | undefined {
  const { chosen, threadProgram, sameModel, model } = params;
  if (chosen || !threadProgram) return chosen;
  if (sameModel && isDaybreak(threadProgram)) return threadProgram;
  return modelCyberPrograms(model).includes(threadProgram) ? threadProgram : undefined;
}

export function isDaybreak(program?: CyberAccessProgram): program is Exclude<CyberAccessProgram, "standard"> {
  return program === "daybreakBlue" || program === "daybreakRed";
}
