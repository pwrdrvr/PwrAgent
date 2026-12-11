import fc from "fast-check";
import { expect, it } from "vitest";
import { FactoryProfileOwner } from "../factory-profile-owner";
import type { RuntimeLeaseKind } from "../runtime-lease-manager";

type Operation =
  | "enable federation" | "disable federation"
  | "acquire" | "release" | "second acquires" | "second releases" | "take over";

function replay(operations: readonly Operation[]) {
  const holders = new Map<RuntimeLeaseKind, string>();
  const manager = (instanceId: string): ConstructorParameters<typeof FactoryProfileOwner>[0] => ({
    snapshot: (kind) => {
      const holder = holders.get(kind);
      return {
        instanceId,
        leaseHeld: holder === instanceId,
        leaseHolder: holder && holder !== instanceId ? { instanceId: holder, deviceName: holder } : undefined,
      };
    },
    shouldRetryAcquisition: (kind) => !holders.has(kind),
    acquire: (kind) => {
      const holder = holders.get(kind);
      if (holder && holder !== instanceId) return { acquired: false, holder: { instanceId: holder } };
      holders.set(kind, instanceId);
      return { acquired: true };
    },
    takeOverFactoryLease: (expected) => {
      const holder = holders.get("factory");
      if (holder && holder !== expected) return { acquired: false, holder: { instanceId: holder } };
      holders.set("factory", instanceId);
      return { acquired: true };
    },
  });
  const local = manager("MacBook");
  const other = manager("Studio Mac");
  const owner = new FactoryProfileOwner(local);
  const secondOwner = new FactoryProfileOwner(other);
  let expected: "MacBook" | "Studio Mac" | undefined;
  let tracked = false;
  const setProjectTracking = () => {
    owner.require();
    tracked = true;
  };

  for (const op of operations) {
    switch (op) {
      case "enable federation":
        local.acquire("federation");
        break;
      case "disable federation":
        holders.delete("federation");
        break;
      case "acquire":
        owner.recover();
        expected ??= "MacBook";
        break;
      case "second acquires":
        secondOwner.recover();
        expected ??= "Studio Mac";
        break;
      case "release":
        if (holders.get("factory") === "MacBook") holders.delete("factory");
        if (expected === "MacBook") expected = undefined;
        break;
      case "second releases":
        if (holders.get("factory") === "Studio Mac") holders.delete("factory");
        if (expected === "Studio Mac") expected = undefined;
        break;
      case "take over":
        secondOwner.takeOver("MacBook");
        expected = "Studio Mac";
        break;
    }
    tracked = false;
    if (expected === "MacBook") expect(setProjectTracking, op).not.toThrow();
    else if (expected === "Studio Mac") expect(setProjectTracking, op).toThrow("Factory is owned by Studio Mac.");
    else expect(setProjectTracking, op).toThrow("Factory requires the active owner profile lease.");
    expect(tracked).toBe(expected === "MacBook");
    expect(secondOwner.status().held).toBe(expected === "Studio Mac");
  }
}

it("permits tracking on the Factory owner with Federation off and fences the old owner after takeover", () => {
  replay(["disable federation", "acquire", "enable federation", "take over", "acquire"]);
});

it("follows the profile owner through independent Federation and Factory lease transitions", () => {
  fc.assert(fc.property(fc.array(fc.constantFrom<Operation>(
    "enable federation", "disable federation", "acquire", "release",
    "second acquires", "second releases", "take over",
  ), { minLength: 1, maxLength: 24 }), replay), { numRuns: 20 });
});
