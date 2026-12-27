import { expect, it } from "vitest";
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
