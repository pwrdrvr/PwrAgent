import { expect, it, vi } from "vitest";
import { DURABLE_TURN_REQUEST_RETENTION_MS } from "@pwragent/shared/contracts/durable-turn-requests";
import { LAUNCH_RECEIPT_RETENTION_MS } from "../app-server/launchpad-creation-operations";
import { InstanceLaunchBindings } from "../federation/instance-launch-bindings";

const lost = { ok: false, error: { code: "outcome_unknown", message: "Lost reply" } } as const;
const conflict = { ok: false, error: { code: "invalid_arguments" } };

it("keeps remote bindings through the command receipt lifetime while local receipts expire", async () => {
  let now = 0;
  const bindings = new InstanceLaunchBindings(() => now, 2);
  const send = (id: string, destination: string, scope: "remote" | "local") =>
    bindings.run(id, { destination }, async dispatch => {
      dispatch(scope);
      return lost;
    });
  await send("remote", "a", "remote");
  await send("local", "here", "local");
  now = LAUNCH_RECEIPT_RETENTION_MS + 1;
  expect(await send("remote", "b", "remote")).toMatchObject(conflict);
  expect(await send("local", "another", "remote")).toEqual(lost);
  now = DURABLE_TURN_REQUEST_RETENTION_MS;
  expect(await send("remote", "here", "local")).toMatchObject(conflict);
  now++;
  expect(await send("remote", "here", "local")).toEqual(lost);
});

it("protects pending and dispatched operations under pressure until the owner's receipt horizon", async () => {
  let now = 0;
  const bindings = new InstanceLaunchBindings(() => now, 1);
  const gate = Promise.withResolvers<void>();
  const work = vi.fn(async (dispatch: (scope: "local" | "remote") => void) => {
    dispatch("local");
    await gate.promise;
    return lost;
  });
  const full = { ok: false, error: { code: "internal_error" } };
  const first = bindings.run("one", { input: "go" }, work);
  now += LAUNCH_RECEIPT_RETENTION_MS + 1;
  expect(await bindings.run("one", { input: "changed" }, work)).toMatchObject(conflict);
  expect(await bindings.run("two", {}, work)).toMatchObject(full);
  gate.resolve();
  expect(await first).toEqual(lost);
  now += LAUNCH_RECEIPT_RETENTION_MS;
  expect(await bindings.run("two", {}, work)).toMatchObject(full);
  expect(await bindings.run("one", { input: "changed" }, work)).toMatchObject(conflict);
  expect(work).toHaveBeenCalledOnce();
  now++;
  expect(await bindings.run("two", {}, work)).toEqual(lost);
});

it("permits corrections before dispatch but retains the original binding after a thrown or denied retry", async () => {
  const bindings = new InstanceLaunchBindings();
  const refuse = async () => ({ ok: false, error: { code: "forbidden", message: "Denied" } } as const);
  const args = { input: "go", modelOptions: { speed: "fast", effort: "high" } };
  await bindings.run("id", { input: "invalid" }, refuse);
  await expect(bindings.run("id", args, async dispatch => {
    dispatch("local");
    throw new Error("Disconnected");
  })).rejects.toThrow("Disconnected");
  expect(await bindings.run("id", { modelOptions: { effort: "high", speed: "fast" }, input: "go" }, refuse))
    .toMatchObject({ error: { code: "forbidden" } });
  expect(await bindings.run("id", { ...args, input: "changed" }, refuse)).toMatchObject(conflict);
});
