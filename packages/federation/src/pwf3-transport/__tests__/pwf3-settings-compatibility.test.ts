import { expect, it } from "vitest";
import { authorizePwf3Operation, commandSchemas, connectCallVersion, CORE_NATIVE, PeerRole, validatePwf3Request } from "@pwragent/shared/contracts/pwf3-registry";
import { Pwf3CoreFeature, WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import { encodeValue } from "@pwragent/shared/contracts/pwf3-schema";
import { commandIdentity } from "../../pwf3-client/commands";
import { tuple } from "../../pwf3-navigation/wire";

it.each(["thread.model", "execution.set"] as const)("keeps published %s receipt requests off phone routes unless explicitly marked", tag => {
  const plain = tuple(tag, "owner", "request", tuple("thread", "codex"));
  expect(connectCallVersion("command.receipt", plain)).toBeUndefined();
  expect(validatePwf3Request("command.receipt", plain)).not.toHaveProperty("phoneSettings");
  const marked = new Map(plain).set(6, true);
  expect(validatePwf3Request("command.receipt", marked)).toHaveProperty("phoneSettings", true);
  expect(connectCallVersion("command.receipt", marked)).toBe(30);
  const gate = (version: number, verified = true, scopes = 15n) => authorizePwf3Operation(PeerRole.client, {
    profiles: new Map([[2, 2], [13, version]]),
    coreFeatureBits: CORE_NATIVE | Pwf3CoreFeature.CORE_PHONE_OPERATIONS,
    authenticatedConnectIngress: verified,
  }, scopes, "command.receipt", marked);
  expect(gate(29)).toBe(E.ERR_PROFILE_UNSUPPORTED);
  expect(gate(30)).toBeUndefined();
  expect(gate(30, false)).toBe(E.ERR_SCOPE_DENIED);
  expect(gate(30, true, 3n)).toBe(E.ERR_SCOPE_DENIED);
});

it.each(["thread.model", "execution.set"] as const)("retains the phone marker in %s recovery identity without changing desktop identities", tag => {
  const base = { owner: "owner", requestId: "request", target: { backend: "codex", threadId: "thread" },
    createdAtMs: 1n, payloadHash: new Uint8Array(32) };
  const input = tag === "thread.model" ? { tag, ...base, typedInput: { backend: "codex", model: "model" } }
    : { tag, ...base, typedInput: { mode: "default" } };
  const desktop = commandIdentity(input);
  expect(desktop).not.toHaveProperty("phoneSettings");
  const phone = input.tag === "thread.model"
    ? commandIdentity({ ...input, typedInput: { ...input.typedInput, phoneSettings: { expectedRevision: "revision" } } })
    : commandIdentity({ ...input, typedInput: { ...input.typedInput, phoneSettings: { expectedRevision: "revision" } } });
  expect(phone).toEqual({ ...desktop, phoneSettings: true });
  if (phone.tag !== "thread.model" && phone.tag !== "execution.set") throw Error("Wrong recovery tag");
  expect(validatePwf3Request("command.receipt", encodeValue(commandSchemas(tag).lookup, phone))).toEqual(phone);
});
