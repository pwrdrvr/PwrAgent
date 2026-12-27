import { expect, it } from "vitest";
import { describePwf3Operation, getPwf3Operation, validatePwf3Response } from "@pwragent/shared/contracts/pwf3-registry";
import { tuple } from "../../pwf3-navigation/wire";
import {
  connectCallVersion, createdSetupFailureField, historyImagesField, historyWorkingField, lastPlainLaunchField,
  launchFields, turnImagesField, turnSteerField, workingField,
} from "../connect-route";

it("never offers a phone route for an unregistered variant, even in a CONNECT family", () => {
  for (const method of ["connect.inbox", "connect.image", "command.dispatch", "command.receipt"]) {
    expect(connectCallVersion(method, tuple("future")), method).toBeUndefined();
  }
});

it("preserves the published CONNECT keys even if two optional fields swap order", () => {
  expect({ historyImagesField, historyWorkingField, workingField, turnImagesField, turnSteerField,
    lastPlainLaunchField, createdSetupFailureField, launchFields }).toEqual({
    historyImagesField: 6, historyWorkingField: 7, workingField: 5, turnImagesField: 23, turnSteerField: 25,
    lastPlainLaunchField: 4, createdSetupFailureField: 7,
    launchFields: { executionMode: 5, serviceTier: 6, reasoningEffort: 7, fastMode: 8, workMode: 14, environment: 22 },
  });
});

it("distinguishes phone ingress from a gateway reading owner inventory on the same collection", () => {
  const inventory = getPwf3Operation("collection.read", 1)!;
  const scope = tuple("connect-owner", "summary", "owner", new Uint8Array(32));
  const gateway = tuple(1, tuple("gateway", "summary"));
  expect(describePwf3Operation(inventory.resolve(gateway)).admission).toMatchObject({
    from: [1], grants: "3", minimum: 3, additional: [[13, 2]], connectIngress: true, connectOwner: false,
  });
  for (const known of [false, true]) {
    const request = tuple(1, scope);
    if (known) request.set(6, new Uint8Array(32));
    expect(describePwf3Operation(inventory.resolve(request)).admission).toMatchObject({
      from: [3, 4], grants: "3", additional: [[13, known ? 3 : 2]], connectIngress: false, connectOwner: true,
    });
    expect(connectCallVersion("collection.read", request)).toBeUndefined();
  }
});

it("rejects an older history reply when the phone requested running state", () => {
  const request = tuple(tuple("thread", "codex"), 10);
  const page = tuple([], undefined, undefined, tuple(77, 33));
  request.set(6, true);
  expect(connectCallVersion("thread.history", request)).toBe(9);
  expect(validatePwf3Response("thread.history", request, page)).toMatchObject({ turns: [] });
  request.set(7, true);
  expect(connectCallVersion("thread.history", request)).toBe(12);
  expect(() => validatePwf3Response("thread.history", request, page)).toThrow("working");
  expect(validatePwf3Response("thread.history", request, page.set(5, false))).toMatchObject({ working: false });
});
