const FAMILIES = ["astra", "sol", "terra", "luna"];
const LEGACY_ORDER = [
  "gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna", "gpt-5.5",
  "gpt-5.4", "gpt-5.4-mini", "gpt-5.3-codex-spark", "gpt-5.2",
];

/** Only exact GPT-6 and later family IDs participate. A preview or provider alias is a separate model. */
export function codexModelFamily(id: string) {
  const match = /^gpt-(\d+)(?:\.(\d+))?-([a-z]+)$/i.exec(id);
  if (!match) return undefined;
  const major = Number(match[1]);
  const minor = Number(match[2] ?? 0);
  const family = match[3]!.toLowerCase();
  if (major < 6 || !Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !FAMILIES.includes(family)) {
    return undefined;
  }
  return { family, major, minor };
}

/** Keep provider order for equivalent releases and for unfamiliar models after the ranked catalog. */
export function sortCodexModels<T extends { id: string }>(models: readonly T[]): T[] {
  return models.map((model) => {
    const id = model.id;
    const version = codexModelFamily(id);
    if (version) return { model, rank: FAMILIES.indexOf(version.family), major: version.major, minor: version.minor };
    const legacy = LEGACY_ORDER.indexOf(id.toLowerCase());
    const rank = FAMILIES.length + (legacy < 0 ? LEGACY_ORDER.length : legacy);
    return { model, rank, major: 0, minor: 0 };
  }).sort((a, b) => a.rank - b.rank || b.major - a.major || b.minor - a.minor)
    .map(({ model }) => model);
}
