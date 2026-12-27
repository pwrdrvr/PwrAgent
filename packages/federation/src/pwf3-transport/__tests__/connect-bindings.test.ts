import { expect, it } from "vitest";
import { tuple } from "../../../relay/viewer";
import { connectCallVersion } from "../connect-route";

it("never offers a phone route for an unregistered variant, even in a CONNECT family", () => {
  for (const method of ["connect.inbox", "connect.image", "command.dispatch", "command.receipt"]) {
    expect(connectCallVersion(method, tuple("future")), method).toBeUndefined();
  }
});
