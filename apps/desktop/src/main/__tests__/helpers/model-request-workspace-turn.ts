import { expect, vi } from "vitest";
import type { DesktopBackendRegistry } from "../../app-server/backend-registry";

export function waitForWorkspaceTurn(
  owner: Pick<DesktopBackendRegistry, "isThreadTurnOccupied">,
  identity: Parameters<typeof owner.isThreadTurnOccupied>[0],
  terminal: Map<string, string[]>,
  index: number,
): Promise<void> {
  return vi.waitFor(() => {
    expect(terminal.get(identity.threadId)?.[index]).toBe("turn/completed");
    // The terminal retires the turn, but the owner can still have a newer
    // provider activity observation. The next phase needs both signals.
    expect(owner.isThreadTurnOccupied(identity), `${identity.backend} workspace turn ${index + 1} settled`).toBe(false);
  }, { timeout: 15_000 });
}
