import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { resolveDesktopConfigPath } from "../settings/desktop-config";
import { loadConnectRegistration, saveConnectRegistration } from "../federation/cloudflare-setup-storage";

vi.mock("../owner-host", async importOriginal => ({
  ...await importOriginal<typeof import("../owner-host")>(),
  secretEncryption: {
    isEncryptionAvailable: () => true, getSelectedStorageBackend: () => "keychain", getCiphertextAccessError: () => undefined,
    encryptString: (value: string) => Buffer.from(value), decryptString: (value: Buffer) => value.toString(),
  },
}));

afterEach(() => saveConnectRegistration(undefined));

const record = {
  host: "00000000-0000-4000-8000-000000000001", hostname: "studio.example.com",
  gateway: { applicationId: "app", audience: "aud", team: "team.cloudflareaccess.com" }, privateKeyPem: "fixture",
};
type Saved = Parameters<typeof saveConnectRegistration>[0];
const state = () => path.join(path.dirname(resolveDesktopConfigPath()), "state");

// Builds 1.6.32 to 1.6.35 could also pair a phone through another gateway.
it("keeps a computer's own phones and drops the retired pairing options", async () => {
  await mkdir(state(), { recursive: true });
  await saveConnectRegistration({ ...record, viaOnly: false, share: true, devices: [
    { key: "first", send: true, forward: true }, { key: "second", send: false },
  ] } as Saved);
  expect(await loadConnectRegistration()).toEqual({ ...record,
    devices: [{ key: "first", send: true }, { key: "second", send: false }] });
});

it("treats a computer that phones reached only through another gateway as not linked, and erases nothing", async () => {
  await mkdir(state(), { recursive: true });
  await saveConnectRegistration({ ...record, hostname: "", gateway: undefined, viaOnly: true, share: true, devices: [] } as Saved);
  expect(await loadConnectRegistration()).toBeUndefined();
  expect(await readFile(path.join(state(), "connect-personal-v3.enc"), "utf8")).toContain("fixture");
});
