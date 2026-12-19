import { expect, it } from "vitest";
import type { ScriptSummary } from "@pwragent/shared/script-workbench";
import { changes, filterScripts } from "../workbench-model";

it.each([100, 200, 400])("visits each of %i catalog rows once per filter, with no source reads", count => {
  let visits = 0;
  const rows = Array.from({ length: count }, (_, i) => ({
    get slug() { visits++; return "s-" + i; }, name: "Starter", description: "Demo",
    get source() { throw Error("Catalog fetched source"); },
  } as unknown as ScriptSummary));
  expect(filterScripts(rows, "unknown")).toEqual([]);
  expect(visits).toBe(count);
});

it("compares large scripts without a line-by-line product and keeps insertions at EOF", () => {
  const source = "x\n".repeat(60_000) + "return a";
  expect(changes(source, source + "\nend")).toEqual({ line: 60_002, removed: [], added: ["end"] });
});
