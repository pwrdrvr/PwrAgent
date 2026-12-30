import { createHash } from "node:crypto";
import type { Operation } from "@pwragent/shared/contracts/pwf3-registry";
import { decodeCbor } from "../../pwf3/cbor-values";

type Route = NonNullable<Operation["phoneRoute"]>;
type Witness = { operation: string; grant: string; request: string; reply: string; stream?: string } & (
  | { below: 771; previousReply?: never }
  | { below: 0; previousReply?: string }
);

// The merge parent supplies data only. Never import or execute its source.
export interface Contract {
  revisions: Record<string, { profile: string; legs: readonly string[]; requires: readonly string[] }>;
  witnesses: Record<string, Witness>;
  gates: Record<string, string>;
  routes: Record<string, Route>;
  shapes: Record<string, string>;
}

export function requestGate(operation: string, request: string) {
  const bytes = Buffer.from(request, "base64");
  return operation + " " + bytes.length + "B " + createHash("sha256").update(bytes).digest("base64");
}

// Check the first matching selector as well as the version selected by the
// live registry. Several rules can introduce different fields at one floor.
function selectedRule(route: Route, request: string) {
  const wire = decodeCbor(Buffer.from(request, "base64"));
  if (!wire.ok || !(wire.value instanceof Map)) return;
  const value = route.within === undefined ? wire.value : wire.value.get(route.within);
  if (!(value instanceof Map)) return;
  return route.cases.find(({ equals, has, nestedHas, after }) =>
    (!equals || equals.every(([key, expected]) => value.get(key) === expected))
    && (has === undefined || value.has(has))
    && (!nestedHas || (value.get(nestedHas[0]) instanceof Map && (value.get(nestedHas[0]) as Map<number, unknown>).has(nestedHas[1])))
    && (after === undefined || [...value.keys()].some(key => key > after)));
}

function checkRoutes(target: Contract, next: Contract, selected: Set<Route["cases"][number]>, errors: string[]) {
  for (const operation of new Set([...Object.keys(target.routes), ...Object.keys(next.routes)])) {
    const before = target.routes[operation];
    const after = next.routes[operation];
    if (!after || (before && before.within !== after.within)) {
      errors.push("changed route scope " + operation);
      continue;
    }
    // Preserve the precedence of all existing rules, including the fallback.
    let retained = 0;
    for (const rule of after.cases) {
      if (JSON.stringify(rule) === JSON.stringify(before?.cases[retained])) retained++;
      else if (!selected.has(rule)) errors.push("unwitnessed route " + operation + " " + JSON.stringify(rule));
    }
    if (retained !== (before?.cases.length ?? 0)) errors.push("lost or reordered route " + operation);
  }
}

export function checkIntegration(target: Contract, next: Contract) {
  const errors: string[] = [];
  const additions = new Set<string>();
  const versions = new Map<string, number>();
  const owners = new Map<string, string>();
  for (const [key, revision] of Object.entries(next.revisions)) {
    const [id, version] = key.split("@");
    if (Number(version) !== (versions.get(id) ?? 0) + 1) errors.push("gap or duplicate " + key);
    versions.set(id, Number(version));
    for (const change of revision.requires) {
      if (owners.has(change)) errors.push("duplicate requirement " + change);
      owners.set(change, key);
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
  const owned = new Set<string>();
  const selected = new Set<Route["cases"][number]>();
  const controls = new Map<string, string>();
  const pairs = new Set<string>();
  const priorDecisions = new Set<string>();
  for (const [key, gate] of Object.entries(target.gates)) {
    if (key.includes(" ")) priorDecisions.add(key.split(" ")[0] + " " + gate);
  }
  for (const [key, witness] of Object.entries(next.witnesses)) {
    const [floor, change] = key.split(" ");
    if (owners.get(change) !== floor) {
      errors.push("unowned witness " + key);
      continue;
    }
    if (!additions.has(floor)) continue;
    const { operation, request, below, previousReply } = witness;
    const id = requestGate(operation, request);
    const pair = change + " " + operation;
    const gate = next.gates[id];
    if (!gate) {
      errors.push("missing request gate " + key);
      continue;
    }
    if (below === 771) {
      if (!gate.split(" ")[0].split("+").includes(floor)) {
        errors.push("wrong admission floor " + key);
        continue;
      }
    } else {
      // An ordinary control must repeat a published decision. Only a real
      // output transition counts as implementing a new requirement.
      if (!priorDecisions.has(operation + " " + gate)) continue;
      if (previousReply === undefined) {
        controls.set(id, pair);
        continue;
      }
      if (!previousReply || previousReply === witness.reply) {
        errors.push("missing output transition " + key);
        continue;
      }
    }
    owned.add(id);
    pairs.add(pair);
    if (floor.startsWith("1@")) {
      const version = Number(floor.slice(2));
      owned.add(id + " navigation=" + (version - 1));
      owned.add(id + " navigation=" + version);
    }
    witnessed.add(change);
    extended.add(operation);
    const route = next.routes[operation];
    if (route && floor.startsWith("13@")) {
      const rule = selectedRule(route, request);
      if (rule && floor === "13@" + rule.version && gate.endsWith(" phone=" + rule.version)) selected.add(rule);
    }
  }
  for (const [id, pair] of controls) {
    if (pairs.has(pair)) owned.add(id);
  }
  checkRoutes(target, next, selected, errors);
  for (const [change, floor] of owners) {
    if (additions.has(floor) && !witnessed.has(change)) errors.push("missing wire witness for " + floor + " " + change);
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
    if (target.gates[key] || owned.has(key)) continue;
    if (!key.includes(" ") && !target.shapes[key] && extended.has(key)) continue;
    errors.push("unversioned gate " + key);
  }
  return errors;
}
