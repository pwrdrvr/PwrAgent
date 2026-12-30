import { expect, it } from "vitest";
import type { Session } from "@pwragent/federation/pwf3-transport/session";
import { Pwf3ConnectVersion, Pwf3ProfileId } from "@pwragent/shared/contracts/pwf3";
import { ConnectStartAdmissions, PhoneStartRefused } from "../federation/connect-start-admission";

const request = { device: "device-" + "a".repeat(43), source: "card", gateway: "home", destination: "work", operation: "id" };
const session = (peer: string, localId: string) => ({
  peer, localId, signal: new AbortController().signal, profiles: new Map([[Pwf3ProfileId.CONNECT, Pwf3ConnectVersion.admission]]),
}) as unknown as Session;

it("a different device, operation, source, destination, gateway, token or session cannot consume a pending start", () => {
  const gateway = new ConnectStartAdmissions();
  const link = session("work", "home");
  const issued = gateway.issue(request, link, () => {});
  const { ref } = issued.start;
  try {
    for (const key of Object.keys(ref)) {
      expect(gateway.accept(link, { ...ref, [key]: "other" }), key).toBe(false);
    }
    expect(gateway.accept(session("work", "home"), ref)).toBe(false);
    expect(gateway.accept(link, ref)).toBe(true);
    expect(gateway.accept(link, ref)).toBe(false);
  } finally {
    issued.close();
  }
});

it("requires both grants at admission and the same link after a deferred gateway answer", async () => {
  for (const change of ["none", "grant", "route", "cancel", "lost", "phone", "closed"] as const) {
    const gateway = new ConnectStartAdmissions(), owner = new ConnectStartAdmissions();
    const peer = session("work", "home");
    let authorized = true;
    const issued = gateway.issue(request, peer, () => { if (!authorized) throw new Error("revoked"); });
    let active = session("home", "work");
    const reply = Promise.withResolvers<boolean>();
    let calls = 0;
    owner.owner = { session: () => active, grant: () => authorized, ask: () => { calls++; return reply.promise; } };
    const abort = new AbortController();
    const start = owner.bind(issued.start.ref, request.source, () => abort.signal.throwIfAborted());
    try {
      const admission = start.admit();
      if (change === "phone") authorized = false;
      if (change === "closed") issued.close();
      const accepted = gateway.accept(peer, issued.start.ref);
      if (change === "grant") authorized = false;
      if (change === "route") active = session("home", "work");
      if (change === "cancel") abort.abort();
      if (change === "lost") reply.reject(new Error("no reply"));
      else reply.resolve(accepted);
      if (change === "none") await expect(admission).resolves.toBeUndefined();
      else await expect(admission, change).rejects.toBeInstanceOf(PhoneStartRefused);
      expect(calls).toBe(1);
      expect(gateway.accept(peer, issued.start.ref)).toBe(false);
    } finally {
      issued.close();
    }
  }
});
