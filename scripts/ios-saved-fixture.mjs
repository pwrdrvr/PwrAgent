/**
 * The same calls that apps/ios/Saved.swift answers, over a Map. A test page
 * uses it as its iPhone's storage, and ios-saved.test.mjs compares the two.
 */
export function savedStore({ threads = 200, bytes = 64 * 1024 * 1024, age = 30 * 24 * 3600, now = () => Date.now() / 1000 } = {}) {
  const copies = new Map();
  const id = (pairing, key) => JSON.stringify([pairing, key]);
  const size = copy => [...copy.rows.values()].reduce((sum, row) => sum + Buffer.byteLength(row.body), 0);
  const counted = () => [...copies.values()].filter(copy => copy.pairing !== "app" && copy.key !== "list");
  const drop = test => { for (const [name, copy] of copies) if (test(copy)) copies.delete(name); };
  const expire = () => drop(copy => copy.confirmed < now() - age);
  const within = (scope, one) => scope === one || scope.startsWith(one + ".");
  return {
    copies,
    handle({ saved, pairing, key, data, slot }) {
      if (saved === "read") {
        expire();
        const copy = copies.get(id(pairing, key));
        if (!copy) return "";
        const rows = [...copy.rows].map(([row, { at, body }]) => [at, row, body]).sort((a, b) => a[0] - b[0]);
        return JSON.stringify({ meta: copy.meta, rows });
      }
      if (saved === "put") {
        const { meta, at, replace, remove, rows } = JSON.parse(data);
        const prior = replace ? undefined : copies.get(id(pairing, key));
        const copy = { pairing, key, meta, confirmed: at / 1000, used: now(), rows: new Map(prior?.rows) };
        for (const row of remove) copy.rows.delete(row);
        for (const [place, row, body] of rows) copy.rows.set(row, { at: place, body });
        copies.set(id(pairing, key), copy);
        let total = [...copies.values()].reduce((sum, one) => sum + size(one), 0);
        for (const old of counted().sort((a, b) => a.used - b.used)) {
          if (counted().length <= threads && total <= bytes) break;
          if (old === copy) continue;
          copies.delete(id(old.pairing, old.key));
          total -= size(old);
        }
        return String(copy.rows.size);
      }
      if (saved === "drop") drop(copy => key === undefined ? within(copy.pairing, pairing) : copy.pairing === pairing && copy.key === key);
      else if (saved === "forget") drop(copy => copy.pairing === "app" || copy.pairing.startsWith(slot + "."));
      else if (saved === "keep") {
        const kept = JSON.parse(data);
        drop(copy => !kept.some(one => within(copy.pairing, one)));
        expire();
      } else if (saved === "size") return JSON.stringify({ bytes: 0, threads: counted().length });
      else if (saved === "clear") copies.clear();
      else throw new Error("Unknown call");
      return "";
    },
  };
}
