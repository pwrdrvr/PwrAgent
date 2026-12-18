import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import fc from "fast-check";
import { afterEach, expect, it } from "vitest";
import { DesktopConfigStore } from "../settings/config-store/desktop-config-store";
import { MemoryDesktopSecretStore } from "../settings/desktop-secret-store";
import { DesktopSettingsService } from "../settings/desktop-settings-service";

// The native IPC switch promises: the snapshot shows the saved value, the
// running owner keeps the value it pinned at startup, and Settings reports a
// pending restart exactly when the two differ. New-thread MCP never moves.
type Command =
  | { kind: "save"; value: boolean }
  | { kind: "editFile"; value: boolean | undefined }
  | { kind: "pin" }
  | { kind: "restart" }
  | { kind: "read" };

const command: fc.Arbitrary<Command> = fc.oneof(
  fc.record({ kind: fc.constant("save" as const), value: fc.boolean() }),
  fc.record({ kind: fc.constant("editFile" as const), value: fc.constantFrom(true, false, undefined) }),
  fc.constant({ kind: "pin" as const }),
  fc.constant({ kind: "restart" as const }),
  fc.constant({ kind: "read" as const }),
);
type Scenario = [initial: boolean | undefined, commands: Command[]];
const scenario: fc.Arbitrary<Scenario> = fc.tuple(
  fc.constantFrom(true, false, undefined),
  fc.array(command, { minLength: 1, maxLength: 16 }),
);

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function configText(nativeIpc: boolean | undefined): string {
  return [
    "[experimental]",
    "codex_agent_tools_mcp = false",
    ...(nativeIpc === undefined ? [] : [`codex_agent_tools_native_ipc = ${nativeIpc}`]),
    "",
  ].join("\n");
}

async function replay([initial, commands]: Scenario): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pwragent-native-ipc-model-"));
  roots.push(root);
  const configPath = path.join(root, "config.toml");
  fs.writeFileSync(configPath, configText(initial));
  // Each owner gets its own store, as the singleton does after a restart.
  let store!: DesktopConfigStore;
  const open = () => {
    store = new DesktopConfigStore({ configPath });
    return new DesktopSettingsService({ configPath, configStore: store, env: {}, secretStore: new MemoryDesktopSecretStore() });
  };
  const supported = process.platform === "darwin" || process.platform === "linux";

  let owner = open();
  let saved = initial;
  let pinned: boolean | undefined;

  async function check(label: string) {
    const { experimental } = await owner.readSettingsProjection();
    const setting = experimental.codexAgentToolsNativeIpc;
    const value = saved === true;
    expect({
      label,
      setting,
      pendingRestart: setting?.active !== undefined && setting.active !== setting.value,
      mcp: experimental.codexAgentToolsMcp?.value,
    }).toEqual({
      label,
      setting: {
        value,
        source: saved === undefined ? "default" : "config",
        supported,
        ...(pinned === undefined ? {} : { active: pinned }),
      },
      pendingRestart: pinned !== undefined && pinned !== value,
      mcp: false,
    });
  }

  for (const [step, cmd] of commands.entries()) {
    const label = `${step}: ${cmd.kind}`;
    if (cmd.kind === "save") {
      await owner.writeConfigPatchTargeted({ experimental: { codexAgentToolsNativeIpc: cmd.value } });
      saved = cmd.value;
    } else if (cmd.kind === "editFile") {
      // A hand edit while the owner runs changes the saved value, never the pin.
      // Production delivers it through the store's file watcher.
      fs.writeFileSync(configPath, configText(cmd.value));
      store.reloadFromDisk("watch");
      saved = cmd.value;
    } else if (cmd.kind === "pin") {
      // The registry pins once per owner; a later call keeps the first value.
      pinned ??= saved === true;
      expect(owner.pinCodexAgentToolsNativeIpc(), label).toBe(pinned);
    } else if (cmd.kind === "restart") {
      owner = open();
      pinned = undefined;
    }
    await check(label);
  }
}

// Shrunk shapes worth keeping: a save after the pin, a second pin after a
// save, and a restart that clears the pending state.
it.each<[string, Scenario]>([
  ["save after the pin reports a pending restart", [false, [{ kind: "pin" }, { kind: "save", value: true }]]],
  ["a second pin keeps the startup value", [true, [{ kind: "pin" }, { kind: "save", value: false }, { kind: "pin" }]]],
  ["a restart and pin clear the pending state", [undefined, [
    { kind: "pin" }, { kind: "save", value: true }, { kind: "restart" }, { kind: "pin" },
  ]]],
])("%s", async (_name, value) => {
  await replay(value);
});

it("keeps the saved value, the pinned owner value and the pending restart consistent", async () => {
  await fc.assert(fc.asyncProperty(scenario, replay), { numRuns: Number(process.env.MBT_RUNS ?? 5) });
});
