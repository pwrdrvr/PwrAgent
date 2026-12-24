import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  disambiguateMachineLabels,
  FALLBACK_REMOTE_MACHINE_LABEL,
  FALLBACK_UNKNOWN_MACHINE_LABEL,
  isOpaqueIdentityLabel,
  RetainedDisplayNameCache,
  sanitizeMachineDisplayName,
  sanitizeProjectDisplayName,
  sanitizeUserVisibleErrorText,
} from "../connect-display-labels";

const uuidArb = fc.uuid();
const pwrIdArb = uuidArb.map((u) => `pwr_${u}`);
const opaqueLabelArb = fc.oneof(
  pwrIdArb,
  pwrIdArb.map((id) => `${id} / dev`),
  pwrIdArb.map((id) => `${id} (profile unknown)`),
  uuidArb,
  fc.stringMatching(/^[a-f0-9]{32,48}$/),
  fc.stringMatching(/^(?:directory|workspace|proj|project|pairing|remote|local):[A-Za-z0-9/_.:-]{1,40}$/),
  fc.stringMatching(/^(?:device|pair)-[A-Za-z0-9_-]{8,32}$/),
  fc.stringMatching(/^\/Users\/[a-z]{3,10}\/[a-zA-Z0-9._-]{1,20}$/),
  fc.stringMatching(/^C:\\Users\\[a-z]{3,10}\\[a-zA-Z0-9._-]{1,20}$/),
);

const humanMachineNameArb = fc.oneof(
  fc.constantFrom("Studio Mini", "Workstation A", "Workstation A / dev", "Studio", "Build Box", "Office / work"),
  fc.tuple(
    fc.constantFrom("MacBook", "Studio", "Mini", "Workstation", "Outpost"),
    fc.integer({ min: 1, max: 99 }),
  ).map(([prefix, num]) => `${prefix} ${num}`),
);

const humanProjectNameArb = fc.oneof(
  fc.constantFrom("PwrAgnt", "atlas", "Scratch", "Codex Chats", "org/repo", "beacon-worker"),
  fc.stringMatching(/^[A-Z][a-z]{2,12}(?:-[a-z0-9]{2,8})?$/),
);

describe("connect-display-labels", () => {
  it("property: never accepts opaque IDs, raw pwr_ IDs, UUIDs, internal keys, or workstation paths as machine or project labels", () => {
    fc.assert(
      fc.property(opaqueLabelArb, pwrIdArb, (opaque, instanceId) => {
        expect(isOpaqueIdentityLabel(opaque, instanceId)).toBe(true);
        expect(sanitizeMachineDisplayName(opaque, { instanceId })).toBeUndefined();
        expect(sanitizeProjectDisplayName(opaque, { projectKey: opaque })).toBeUndefined();
      }),
    );
  });

  it("property: preserves valid human machine, profile, and project names verbatim", () => {
    fc.assert(
      fc.property(humanMachineNameArb, humanProjectNameArb, pwrIdArb, (machine, project, instanceId) => {
        expect(sanitizeMachineDisplayName(machine, { instanceId })).toBe(machine);
        expect(sanitizeProjectDisplayName(project, { projectKey: "proj:abc123" })).toBe(project);
      }),
    );
  });

  it("property: disambiguateMachineLabels always produces distinct human labels without raw ID or key suffixes", () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            id: pwrIdArb,
            name: fc.oneof(humanMachineNameArb, fc.constant("All computers"), fc.constant("Mac · 1")),
          }),
          { minLength: 1, maxLength: 16, size: "max" },
        ),
        (items) => {
          const uniqueItems = [...new Map(items.map((entry) => [entry.id, entry])).values()];
          const entries = uniqueItems.map((entry) => ({ item: entry.id, name: entry.name }));
          const resolved = disambiguateMachineLabels(entries);
          expect(resolved.size).toBe(uniqueItems.length);
          const folded = new Set<string>();
          for (const { id } of uniqueItems) {
            const label = resolved.get(id)!;
            expect(label).toBeTruthy();
            expect(isOpaqueIdentityLabel(label, id)).toBe(false);
            expect(label).not.toContain(id.slice(-6));
            expect(label.toLowerCase()).not.toBe("all computers");
            const key = label.replace(/\s+/gu, " ").toLocaleLowerCase("en-US");
            expect(folded.has(key)).toBe(false);
            folded.add(key);
          }
        },
      ),
    );
  });

  it("property: RetainedDisplayNameCache handles out-of-order snapshots, renames, offline gaps, and revocations without leaking raw IDs", () => {
    const peerIds = [
      "pwr_10000001-aaaa-4bbb-8ccc-000000000001",
      "pwr_10000002-aaaa-4bbb-8ccc-000000000002",
      "pwr_11111111-2222-4333-8444-555555555555",
    ] as const;

    type Step =
      | { kind: "delta"; id: string; rawName: string | undefined }
      | { kind: "resolve"; id: string; rawName: string | undefined; known: boolean }
      | { kind: "revoke"; id: string }
      | { kind: "clear" };

    const stepArb: fc.Arbitrary<Step> = fc.oneof(
      fc.record({
        kind: fc.constant("delta" as const),
        id: fc.constantFrom(...peerIds),
        rawName: fc.oneof(humanMachineNameArb, opaqueLabelArb, fc.constant(undefined)),
      }),
      fc.record({
        kind: fc.constant("resolve" as const),
        id: fc.constantFrom(...peerIds),
        rawName: fc.oneof(humanMachineNameArb, opaqueLabelArb, fc.constant(undefined)),
        known: fc.boolean(),
      }),
      fc.record({
        kind: fc.constant("revoke" as const),
        id: fc.constantFrom(...peerIds),
      }),
      fc.record({ kind: fc.constant("clear" as const) }),
    );

    fc.assert(
      fc.property(fc.array(stepArb, { minLength: 1, maxLength: 30, size: "max" }), (steps) => {
        const cache = new RetainedDisplayNameCache(8);
        const model = new Map<string, string>();
        for (const step of steps) {
          const prevRev = cache.revision;
          if (step.kind === "delta") {
            const clean = sanitizeMachineDisplayName(step.rawName, { instanceId: step.id });
            const prevValue = model.get(step.id);
            const recorded = cache.record(step.id, step.rawName);
            if (clean) model.set(step.id, clean);
            expect(recorded).toBe(model.get(step.id));
            if (clean && prevValue !== clean) expect(cache.revision).toBe(prevRev + 1);
            else expect(cache.revision).toBe(prevRev);
          } else if (step.kind === "revoke") {
            const had = model.has(step.id);
            cache.delete(step.id);
            model.delete(step.id);
            expect(cache.get(step.id)).toBeUndefined();
            expect(cache.revision).toBe(had ? prevRev + 1 : prevRev);
          } else if (step.kind === "clear") {
            const hadAny = model.size > 0;
            cache.clear();
            model.clear();
            expect(cache.size).toBe(0);
            expect(cache.revision).toBe(hadAny ? prevRev + 1 : prevRev);
          } else {
            const label = cache.resolve(step.id, step.rawName, { known: step.known });
            const liveClean = sanitizeMachineDisplayName(step.rawName, { instanceId: step.id });
            const expected = liveClean ?? model.get(step.id) ?? (step.known ? FALLBACK_REMOTE_MACHINE_LABEL : FALLBACK_UNKNOWN_MACHINE_LABEL);
            expect(label).toBe(expected);
            expect(isOpaqueIdentityLabel(label, step.id)).toBe(false);
            expect(cache.revision).toBe(prevRev);
          }
        }
      }),
    );
  });

  it("scrubs raw pwr_ identifiers from error copy using verified resolver or human fallback", () => {
    const id = "pwr_10000001-aaaa-4bbb-8ccc-000000000001";
    expect(sanitizeUserVisibleErrorText(`Peer ${id} is offline.`, () => "Workstation A"))
      .toBe("Peer Workstation A is offline.");
    expect(sanitizeUserVisibleErrorText(`Peer ${id} is offline.`, () => id))
      .toBe(`Peer ${FALLBACK_REMOTE_MACHINE_LABEL} is offline.`);
    expect(sanitizeUserVisibleErrorText(`Peer ${id} is offline.`))
      .toBe(`Peer ${FALLBACK_REMOTE_MACHINE_LABEL} is offline.`);
  });
});
