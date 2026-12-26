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
 * The access a review runs with: the operator's choice for this review, else
 * the reviewed Codex thread's own. Another model keeps the thread's program only
 * when it offers it. The thread's own model always keeps it, so an unconfirmed
 * catalog fails the review rather than running it without the program.
 */
export function reviewCyberProgram(params: {
  chosen?: CyberAccessProgram;
  threadProgram?: CyberAccessProgram;
  sameModel: boolean;
  model?: Parameters<typeof modelCyberPrograms>[0];
}): CyberAccessProgram | undefined {
  if (params.chosen || !params.threadProgram || params.sameModel) return params.chosen ?? params.threadProgram;
  return modelCyberPrograms(params.model).includes(params.threadProgram) ? params.threadProgram : undefined;
}

export function isDaybreak(program?: CyberAccessProgram): program is Exclude<CyberAccessProgram, "standard"> {
  return program === "daybreakBlue" || program === "daybreakRed";
}
