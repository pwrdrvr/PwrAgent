import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";
import { phoneIdentity } from "./helpers/connect-phone";
import { send, talk, voiceGateway } from "./helpers/phone-voice";

vi.mock("../app-server/backend-registry", () => ({ getDesktopBackendRegistry: () => ({}) }));
vi.mock("../storage/desktop-overlay-store", () => ({ getDesktopOverlayStore: () => ({}) }));
vi.mock("../app-server/navigation-query-source", () => ({ loadLocalNavigationQueryIndex: async () => ({ threads: [], directories: [] }) }));

it("keeps typed voice admission, duplicate and receipt checks in memory", async () => {
  vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
  try {
    // The encrypted fixture uses real SQLite command stores; all setup is
    // outside the measured text operation. The voice provider is synthetic.
    const gateway = await voiceGateway();
    const line = await talk(await gateway.dial(15n, phoneIdentity(), 29));
    const request = { tag: "text" as const, call: line.call, line: line.dials, message: randomUUID(), text: "Synthetic plain text", viewing: {} };
    const { writes } = await measureSqliteWrites(async () => {
      await send(line.phone, request);
      await vi.waitFor(async () => expect(await send(line.phone, { tag: "textStatus", call: line.call, line: line.dials, message: request.message })).toEqual({ state: "accepted" }));
      expect(await send(line.phone, request)).toEqual({ state: "accepted" });
      expect(await send(line.phone, { tag: "textStatus", call: line.call, line: line.dials, message: randomUUID() })).toEqual({ state: "missing" });
    });
    expect(gateway.voice.text).toHaveBeenCalledOnce();
    expect(writes.commits).toBe(0);
    expectSqliteWriteBudget({ scenario: "phone-live-text-and-receipts", writes,
      note: "One same-session typed message, accepted check, duplicate submit and missing check: memory-only receipts, zero commits and 0 MB/day." });
  } finally { vi.unstubAllEnvs(); }
});
