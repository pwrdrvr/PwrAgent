import { expect, it } from "vitest";
import { deviceScopes, pairedDevice } from "../packages/shared/src/contracts/pwf3-phone";
import { commands, connectCallVersion, getPwf3Operation, phoneService } from "../packages/shared/src/contracts/pwf3-registry";
import { encodeValue } from "../packages/shared/src/contracts/pwf3-schema";

// Settings consent is device policy. It must not grant any new wire scope,
// and an old pairing (including a sending one) has never given that consent.
it("oracle: preserves only explicit sending-phone settings consent without widening the handshake", () => {
  for (const send of [false, true]) {
    for (const consent of [false, true]) {
      const device = pairedDevice({ key: "fixture", send, permissions: consent ? ["settings"] : [] });
      expect(device.permissions?.includes("settings") ?? false).toBe(send && consent);
      expect(deviceScopes(device)).toBe(send ? 15n : 3n);
    }
    expect(pairedDevice({ key: "fixture", send }).permissions?.includes("settings") ?? false).toBe(false);
  }
});

it.each(["thread.model", "execution.set"])("oracle: %s has a versioned phone path with native receipts", tag => {
  const command = {
    tag, owner: "owner", requestId: "request", createdAtMs: 1n, payloadHash: new Uint8Array(32),
    target: { backend: "codex", threadId: "existing" },
    typedInput: tag === "thread.model"
      ? { backend: "codex", model: "model-b", modelOptions: { model: "model-b", reasoningEffort: "high" },
        phoneSettings: { expectedRevision: "before" } }
      : { mode: "full-access", modeDetails: true,
        phoneSettings: { expectedRevision: "before", confirmFullAccess: true } },
  };
  const operation = getPwf3Operation("command.dispatch", tag);
  const params = encodeValue(operation.requestSchema, command);
  expect(connectCallVersion("command.dispatch", params)).toBe(30);
  expect(phoneService("command.dispatch", params)).toBe(15n);
  const resolved = operation.resolve(params);
  expect(resolved.additionalProfiles).toContainEqual([13, 30]);
  expect(resolved.profileVersion).toBeLessThanOrEqual(2);
  expect(commands[tag].mask).toBe(8n);
});
