import fc from "fast-check";
import { expect, it } from "vitest";
import type { AcpAgentSettingsEntry } from "@pwragent/shared/contracts/backend";
import { buildXaiGrokCliUpdateNotice } from "../GrokCliUpdateNotice";
import { appNoticeReducer, INITIAL_APP_NOTICE_STATE } from "../app-notice-state";

const numRuns = Number(process.env.MBT_RUNS ?? 100);
const commands = ["grok", "codex", "current", "codex-finished", "snooze"] as const;
type Command = typeof commands[number];

function replay(steps: Command[]) {
  let state = INITIAL_APP_NOTICE_STATE;
  const pending = new Set<string>();
  let acknowledged = false;
  for (const step of steps) {
    const provider = step === "codex" || step === "codex-finished" ? "codex" : "grok";
    const id = provider + ":update";
    if (step === "snooze" && pending.has(id)) acknowledged = true;
    const available = step === "codex" || (step === "grok" && !acknowledged);
    if (available) pending.add(id);
    else pending.delete(id);
    state = appNoticeReducer(state, {
      type: "dismiss-prefix", prefix: provider + ":", exceptId: available ? id : undefined,
    });
    if (available) {
      state = appNoticeReducer(state, {
        type: "show", notice: { id, title: provider, message: "Update available", autoDismiss: false, tone: "warning" },
      });
    }
    expect(state.durable.map((notice) => notice.id)).toEqual([...pending]);
  }
}

it("retains Grok's place when its available status refreshes behind a Codex check", () => {
  replay(["grok", "codex", "grok", "codex-finished"]);
});

it("keeps outstanding offers in first-arrival order across checks and acknowledgements", () => {
  fc.assert(fc.property(fc.array(fc.constantFrom(...commands), { maxLength: 32, size: "max" }), replay), { numRuns });
});

it("withdraws a cached offer when the executable advances between discovery and a notice read", () => {
  const operations = ["external-update", "check", "snooze", "read"] as const;
  fc.assert(fc.property(fc.array(fc.constantFrom(...operations), { maxLength: 24 }), (steps) => {
    let installedVersion = "1.0.96";
    const latestVersion = "1.0.97";
    let entry = {
      registryId: "grok", enabled: true, version: installedVersion,
      update: { currentVersion: installedVersion, latestVersion, status: "available", checkedAt: 1 },
    } as AcpAgentSettingsEntry;
    let snoozed = false;
    for (const step of steps) {
      if (step === "external-update") installedVersion = latestVersion;
      if (step === "check") {
        entry = { ...entry, version: installedVersion, update: {
          ...entry.update!, currentVersion: installedVersion,
          status: installedVersion === latestVersion ? "up-to-date" : "available",
        } };
      }
      if (step === "snooze" && installedVersion !== latestVersion) {
        snoozed = true;
        entry = { ...entry, update: { ...entry.update!, snoozedUntil: 10 } };
      }
      const noop = () => undefined;
      const notice = buildXaiGrokCliUpdateNotice({
        entry, now: 2, onOpenUpdatePage: noop, onDismiss: noop, onSnooze: noop,
        externalUpdate: { plan: { canRunUpdate: true, installedVersion }, running: false, onUpdate: noop, onCopyCommand: noop },
      });
      expect(Boolean(notice)).toBe(installedVersion !== latestVersion && !snoozed);
    }
  }), { numRuns });
});
