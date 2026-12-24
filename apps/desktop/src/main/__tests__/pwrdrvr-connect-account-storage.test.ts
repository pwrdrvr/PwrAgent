import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resolveDesktopConfigPath } from "../settings/desktop-config";
import { SecretCiphertextError } from "../settings/secret-encryption-envelope";
import { loadPwrDrvrConnectAccount, savePwrDrvrConnectAccount } from "../federation/cloudflare-setup-storage";

const storage = vi.hoisted(() => ({ available: true, decrypt: (value: Buffer) => value.toString() }));
vi.mock("../owner-host", async importOriginal => ({
  ...await importOriginal<typeof import("../owner-host")>(),
  secretEncryption: {
    isEncryptionAvailable: () => storage.available, getSelectedStorageBackend: () => "keychain",
    getCiphertextAccessError: () => undefined,
    encryptString: (value: string) => Buffer.from(value), decryptString: (value: Buffer) => storage.decrypt(value),
  },
}));

const account = { origin: "https://connect.example.test", privateKeyPem: "fixture" };
const state = () => path.join(path.dirname(resolveDesktopConfigPath()), "state");

beforeEach(async () => {
  storage.available = true;
  storage.decrypt = value => value.toString();
  await mkdir(state(), { recursive: true });
});
afterEach(() => savePwrDrvrConnectAccount(undefined));

it.each([
  ["another computer's key", () => { throw new Error("Error while decrypting the ciphertext"); }],
  ["another host's cipher", () => { throw new SecretCiphertextError("wrong-host", "unavailable in this host"); }],
  ["damaged text", () => "{"],
  ["a record without a key", () => JSON.stringify({ origin: account.origin })],
  ["no record", () => "null"],
])("offers a new sign-in for %s, and keeps the file until then", async (_name, decrypt) => {
  await savePwrDrvrConnectAccount(account);
  storage.decrypt = decrypt;
  await expect(loadPwrDrvrConnectAccount()).resolves.toBeUndefined();
  expect(await readFile(path.join(state(), "pwrdrvr-connect.enc"), "utf8")).toContain("fixture");
  storage.decrypt = value => value.toString();
  await expect(loadPwrDrvrConnectAccount()).resolves.toEqual(account);
});

it("waits for secure storage instead of forgetting the account", async () => {
  await savePwrDrvrConnectAccount(account);
  storage.available = false;
  await expect(loadPwrDrvrConnectAccount()).rejects.toThrow("Secure storage is unavailable");
});
