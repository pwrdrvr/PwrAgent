import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { describePwf3Operation, pwf3Operations, type Operation } from "../pwf3-registry";
import { sample } from "./pwf3-minimal-request";

// Revision 1 is the pre-freeze application cutover. Keep the historical
// compatibility fixtures and carrier vectors separate. The published static
// signatures do not cover ingress, phone routing or resolved payload gates.
function revision(operations: readonly Operation[]) {
  const byMethod = new Map<string, string[]>();
  for (const op of operations) {
    const descriptor = describePwf3Operation(op);
    const wire = sample(descriptor.request);
    const resolved = describePwf3Operation(op.resolve(wire));
    const entries = byMethod.get(op.method) ?? [];
    entries.push(JSON.stringify([op.variant, descriptor.admission, resolved.admission]));
    byMethod.set(op.method, entries);
  }
  return Object.fromEntries([...byMethod].map(([method, entries]) =>
    [method, createHash("sha256").update(JSON.stringify(entries.sort())).digest("base64")]));
}

it("pins every registered variant's declared and minimum-request admission at application revision 1", () => {
  expect(revision(pwf3Operations)).toEqual({
    // The read-only Factory board adds a CONNECT 26 variant to THREAD_TODOS.
    "collection.read": "Fl6fvqbIQCiTQ7/ry/eN4OYSxTta9lEMSc8tZi7XbNE=",
    // git.merge now selects WORKSPACE_GIT 3 only for a voice card.
    "command.dispatch": "vYTnuXQeGz0yFkyM5tTNrVJlM1S7ONulqbb26IqcjBU=",
    "command.receipt": "n5gkQkXcJDe1/yYGtFEGWnlYh+MFXxmOZf2Cgi/qpiw=",
    "connect.admitStart": "uaBStxcv6bN9q3mjyqx5F0Qw/rNoqziw+ErarGr44Yg=",
    "connect.checkStart": "7mCxypW9tusq7AlGcAx9+92TiAbbtWqVHSuc+eqwCVk=",
    "connect.computers": "5fn7mm+H/PC7OR9TBQZPeh4y7oeOBrUiaoVcqh5Za04=",
    "connect.image": "wLLXlQIcnqWG7MAC8B2oNNHLg5Y41PmIedBgwWF4AYU=",
    "connect.inbox": "iVUakM+NLhh+FEMpUto4PemsMGGG4bpvOaxkgSfiyVc=",
    "connect.link": "VcPlIIwV7tzEmcjKH1s4CzOChRlAU5nUS3XZ7qUTH10=",
    "connect.phoneGrant": "VAMhRiss/5krlujNFWtZMaX8tyShKTfO8fNU03k3K4Q=",
    "connect.placement": "zmr/DX0MCPBphYBXQC4TCj5EYUW9NFODdnyvt1MbRew=",
    "connect.settings": "sBuUgKcNIsyxu3+fstDImQaeiYKxAweaZhcQ7g+ZE80=",
    "connect.voice": "OMH+JyqfFLs9DPSno7su4K3da2Vk5glxD7f4CyzRMNc=",
    "directory": "ICikzB7Vr9DpGCs/Gu5ST3o4PEqeCrU3J1g3xig6tcs=",
    // todo.cards selects its Auto-fix reply by the nextSteps offer.
    "domain.read": "8uKDdRMN3e2OPicE6Oxl6ftmhxGSOa2KMUTf+0TyXGg=",
    // Dashboard batches now select their coverage schema using negotiated features.
    "events.subscribe": "S6eo2Gq+MVbod3uLuHE2siTKCr7eBwdLM2ERR5bnYJM=",
    "relay.pty": "TfBy3ErcO3N0jjBbtAqxOh+dXhHIYioemvbkxG4K8B8=",
    "relay.tcp": "TQYIZsliE4YoWuDbAUxqXqPxo3FVBuS0iWQgRRyKnAM=",
    "resource.abort": "c77voRuxu2xKnBk4GwmzZH0vF7Znj/vL88YITl5P6oY=",
    "resource.commit": "c77voRuxu2xKnBk4GwmzZH0vF7Znj/vL88YITl5P6oY=",
    "resource.open": "c77voRuxu2xKnBk4GwmzZH0vF7Znj/vL88YITl5P6oY=",
    "resource.prepare": "+7fbfYtMR0g8GvL6gyUX2q5bnKh4Ejd2IyhYkUajE+c=",
    "resource.status": "c77voRuxu2xKnBk4GwmzZH0vF7Znj/vL88YITl5P6oY=",
    "search.content": "7kkg87Wgi7T4GAhlsuELcULoCuCtF1YjTw2dYtTOmcw=",
    "search.threads": "UnvLeCX00G/T7dMhegJDf+HomHanaAb4pAUiFBWv8pw=",
    "thread.describe": "ohuMp8AH2fq8+xRwLuq7VFXx0Hf0tORnzpFR6WcwaQ4=",
    "thread.history": "u34a+53A+4g3dei//jmQbTJJl56kKt0wh0FXiR/ZE9U=",
    "thread.subscribe": "uAPQ9voTTL0YSlglqAExfdZf8Iu3xoX20A4E8N/beuM=",
    "thread.window": "KA1RHKcCwsjiCHazBrN6MPH2WiwXnEvHK4on4E1lUrM=",
  });
});
