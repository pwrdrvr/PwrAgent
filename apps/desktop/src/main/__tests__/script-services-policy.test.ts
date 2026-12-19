import { expect, it } from "vitest";
import { declaredAction, type ScriptSurface } from "@pwragent/owner-core/script-actions";
import type { ScriptAction } from "@pwragent/shared/script-services";

it("admits exactly the declared surfaces and key shapes for each scoped action", () => {
  const policy = { owner: 0, mcp: 1, workflow: 2, api: 4 } satisfies Record<ScriptSurface, number>;
  const surfaces = Object.keys(policy) as ScriptSurface[];
  const channels = surfaces.filter(surface => surface !== "owner");
  const schema = { type: "object" };
  let checked = 0;
  for (let mask = 0; mask < 8; mask++) {
    const method: ScriptAction = {
      name: "add", inputSchema: schema, outputSchema: schema,
      expose: channels.filter(surface => (policy[surface] & mask) !== 0),
    };
    for (const surface of surfaces) {
      for (const objectVersion of [undefined, 1]) {
        for (const key of [undefined, "a"]) {
          for (const action of ["add", "other"]) {
            const invoke = () => declaredAction({ actions: [method], objectVersion }, surface, { key, action });
            const allowed = (mask & policy[surface]) === policy[surface] && !!objectVersion === !!key && action === "add";
            if (allowed) expect(invoke()).toEqual(method);
            else expect(invoke).toThrow();
            checked++;
          }
        }
      }
    }
  }
  expect(checked).toBe(256);
});
