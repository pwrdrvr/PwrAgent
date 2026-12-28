// The merge parent supplies data only. Never import or execute its source.
export interface Contract {
  revisions: Record<string, { profile: string; legs: readonly string[]; requires: readonly string[] }>;
  witnesses: Record<string, { operation: string; below: number; grant: string; request: string; reply: string; stream?: string }>;
  gates: Record<string, string>;
  shapes: Record<string, string>;
}

export function checkIntegration(target: Contract, next: Contract) {
  const errors: string[] = [];
  const additions = new Set<string>();
  const versions = new Map<string, number>();
  const changes = new Set<string>();
  for (const [key, revision] of Object.entries(next.revisions)) {
    const [id, version] = key.split("@");
    if (Number(version) !== (versions.get(id) ?? 0) + 1) errors.push("gap or duplicate " + key);
    versions.set(id, Number(version));
    for (const change of revision.requires) {
      if (changes.has(change)) errors.push("duplicate requirement " + change);
      changes.add(change);
    }
    if (!target.revisions[key]) additions.add(key);
  }

  // Byte identity, grants, required bits, role restrictions and negotiated
  // floors of an existing witness cannot be bought back with a higher offer.
  for (const field of ["revisions", "witnesses", "gates"] as const) {
    for (const [key, before] of Object.entries(target[field])) {
      const after = next[field][key];
      if (JSON.stringify(after) !== JSON.stringify(before)) {
        errors.push(field + " " + key + ": " + JSON.stringify(before) + " -> " + JSON.stringify(after));
      }
    }
  }
  const extended = new Set<string>();
  const witnessed = new Set<string>();
  for (const [key, witness] of Object.entries(next.witnesses)) {
    const [floor, change] = key.split(" ");
    if (!next.revisions[floor]?.requires.includes(change)) errors.push("unowned witness " + key);
    if (witness.below === 771) {
      witnessed.add(change);
      if (additions.has(floor)) extended.add(witness.operation);
    }
  }
  for (const floor of additions) {
    for (const change of next.revisions[floor].requires) {
      if (!witnessed.has(change)) errors.push("missing wire witness for " + floor + " " + change);
    }
  }
  // A negotiated suffix may change a shared descriptor. Only an explicitly
  // witnessed new revision of that operation can account for that change.
  for (const [operation, signature] of Object.entries(target.shapes)) {
    if (!next.shapes[operation] || (signature !== next.shapes[operation] && !extended.has(operation))) {
      errors.push("unexplained descriptor change " + operation);
    }
  }
  for (const operation of Object.keys(next.shapes)) {
    if (!target.shapes[operation] && !extended.has(operation)) errors.push("unversioned operation " + operation);
  }
  for (const key of Object.keys(next.gates)) {
    if (!target.gates[key] && !extended.has(key.split(" ")[0])) errors.push("unversioned gate " + key);
  }
  return errors;
}
