import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import fc from "fast-check";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { savedStore } from "./ios-saved-fixture.mjs";

const path = file => fileURLToPath(new URL(file, import.meta.url));

// The phone's own storage code, built for this Mac. It has the system SQLite too.
describe.skipIf(process.platform !== "darwin")("Saved.swift", () => {
  let root, program, runs = 0;
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "ios-saved-"));
    program = join(root, "saved");
    // swiftc takes top-level code only from a file with this name.
    writeFileSync(join(root, "main.swift"), readFileSync(path("fixtures/ios-saved-main.swift")));
    execFileSync("swiftc", [path("../apps/ios/Saved.swift"), join(root, "main.swift"), "-o", program]);
  }, 120000);
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  const folder = () => join(root, "run-" + ++runs);
  function run(calls, home, { threads = 200, bytes = 1 << 26 } = {}) {
    const { stdout, stderr, status } = spawnSync(program, [home, String(threads), String(bytes)],
      { input: calls.map(call => JSON.stringify(call) + "\n").join(""), encoding: "utf8" });
    expect(stderr).toBe("");
    expect(status).toBe(0);
    return stdout.trim().split("\n").map(line => JSON.parse(line));
  }
  const put = (pairing, key, rows, { at = 1000, remove = [], replace = false, meta = "{}", now } = {}) => ({
    saved: "put", pairing, key, data: JSON.stringify({ meta, at, replace, remove, rows }), ...(now && { now: String(now) }) });
  const read = (pairing, key) => ({ saved: "read", pairing, key });
  const slot = "00000000-0000-4000-8000-000000000001";

  const pairing = fc.constantFrom(slot + ".phone", slot + ".phone.remote", slot + ".older", "00000000-0000-4000-8000-000000000002.phone", "app");
  const key = fc.constantFrom("list", "a", "b", "c");
  const id = fc.constantFrom("1", "2", "3", "λ😀");
  const call = fc.oneof(
    { weight: 6, arbitrary: fc.tuple(pairing, key, fc.uniqueArray(fc.tuple(fc.integer({ min: -9, max: 9 }), id, fc.constantFrom("{}", '"é"', "x".repeat(300))), { selector: row => row[1], maxLength: 4 }),
      fc.uniqueArray(id, { maxLength: 2 }), fc.boolean(), fc.nat(40)).map(([where, name, rows, remove, replace, days]) =>
      put(where, name, rows.map(([at, row, body], i) => [at * 10 + i, row, body]), { remove, replace, at: days * 86400000 })) },
    { weight: 4, arbitrary: fc.tuple(pairing, key).map(([where, name]) => read(where, name)) },
    fc.tuple(pairing, fc.option(key, { nil: undefined })).map(([where, name]) => ({ saved: "drop", pairing: where, ...(name && { key: name }) })),
    fc.constant({ saved: "forget", slot }),
    fc.subarray([slot + ".phone", "app"]).map(kept => ({ saved: "keep", data: JSON.stringify(kept) })),
    fc.constant({ saved: "clear" }), fc.constant({ saved: "size" }),
  );

  it("answers like the model that the page's own tests use, within its limits", () => {
    fc.assert(fc.property(fc.array(fc.tuple(call, fc.nat(3)), { minLength: 5, maxLength: 40, size: "max" }), steps => {
      // Whole seconds that never repeat, so the least recently used copy is one copy.
      let now = 0;
      const calls = steps.map(([step, days]) => ({ ...step, now: String(now += days * 86400 + 1) }));
      const limits = { threads: 3, bytes: 900 };
      const model = savedStore({ ...limits, now: () => now });
      const expected = calls.map(one => {
        now = Number(one.now);
        return model.handle(one);
      });
      const parsed = value => value ? JSON.parse(value) : value;
      const got = run(calls, folder(), limits).map(({ ok }) => parsed(ok));
      for (const answer of got) if (answer?.bytes) answer.bytes = 0;
      expect(got).toEqual(expected.map(parsed));
    }), { numRuns: 5 });
  });

  it("keeps rows across a restart and leaves nothing of a dropped pairing in its files", () => {
    const home = folder(), secret = "the-secret-plan";
    run([put(slot + ".phone", "a", [[1, "1", JSON.stringify(secret)]]), put(slot + ".phone", "b", [[1, "1", '"other"']])], home);
    expect(JSON.parse(run([read(slot + ".phone", "a")], home)[0].ok).rows).toEqual([[1, "1", JSON.stringify(secret)]]);
    run([{ saved: "drop", pairing: slot + ".phone", key: "a" }], home);
    for (const file of readdirSync(home)) expect(readFileSync(join(home, file)).includes(secret)).toBe(false);
    expect(JSON.parse(run([read(slot + ".phone", "b")], home)[0].ok).rows).toHaveLength(1);
  });

  it("starts empty from a damaged file or another version, and works again", () => {
    for (const damage of ["not a database, for longer than a header takes ".repeat(40), undefined]) {
      const home = folder();
      run([put("p.k", "a", [[1, "1", "{}"]])], home);
      if (damage) for (const file of readdirSync(home)) {
        if (file === "saved.db") writeFileSync(join(home, file), damage);
        else rmSync(join(home, file));
      } else execFileSync("sqlite3", [join(home, "saved.db"), "PRAGMA user_version=99"]);
      expect(run([read("p.k", "a"), put("p.k", "a", [[1, "2", "{}"]]), read("p.k", "a")], home))
        .toEqual([{ ok: "" }, { ok: "1" }, { ok: expect.stringContaining('"2"') }]);
    }
  });

  it("keeps a file that it may not open yet, as while the iPhone is locked", () => {
    const home = folder(), file = join(home, "saved.db");
    run([put("p.k", "a", [[1, "1", "{}"]])], home);
    chmodSync(file, 0);
    const [answer] = run([read("p.k", "a")], home);
    expect(answer.error).toMatch(/sqlite/);
    chmodSync(file, 0o600);
    expect(JSON.parse(run([read("p.k", "a")], home)[0].ok).rows).toHaveLength(1);
  });

  it("refuses what the page would never send, and never half applies it", () => {
    const home = folder();
    mkdirSync(home);
    const answers = run([put("p.k", "a", [[1, "1", "{}"]]), put("p.k", "a", [[2, "2", "{}"], ["x", 3, 4]]), { saved: "exec", data: "DROP TABLE rows" },
      { saved: "forget", slot: "%" }, read("p.k", "a")], home);
    expect(answers.slice(1, 4).every(({ error }) => error)).toBe(true);
    expect(JSON.parse(answers[4].ok).rows).toEqual([[1, "1", "{}"]]);
    expect(statSync(join(home, "saved.db")).size).toBeGreaterThan(0);
  });
});
