import { describe, expect, it } from "vitest";
import {
  createE2eEphemeralSecretEncryption,
  E2E_EPHEMERAL_SECRET_STORAGE_ENV,
  E2E_MEMORY_SECRET_STORAGE_ENV,
  isE2eEphemeralSecretStorageEnabled,
  isE2eMemorySecretStorageEnabled,
} from "../settings/desktop-secret-store";

describe("E2E memory secret storage", () => {
  const enabledEnv = {
    PWRAGENT_E2E: "1",
    [E2E_MEMORY_SECRET_STORAGE_ENV]: "1",
  };

  it("is available only to unpackaged E2E processes", () => {
    expect(isE2eMemorySecretStorageEnabled(enabledEnv, false)).toBe(true);
    expect(isE2eMemorySecretStorageEnabled(enabledEnv, true)).toBe(false);
    expect(
      isE2eMemorySecretStorageEnabled(
        { [E2E_MEMORY_SECRET_STORAGE_ENV]: "1" },
        false,
      ),
    ).toBe(false);
  });
});

describe("E2E ephemeral secret storage", () => {
  const enabledEnv = {
    PWRAGENT_E2E: "1",
    [E2E_EPHEMERAL_SECRET_STORAGE_ENV]: "1",
  };

  it("is available only to unpackaged E2E processes", () => {
    expect(isE2eEphemeralSecretStorageEnabled(enabledEnv, false)).toBe(true);
    expect(isE2eEphemeralSecretStorageEnabled(enabledEnv, true)).toBe(false);
    expect(
      isE2eEphemeralSecretStorageEnabled(
        { [E2E_EPHEMERAL_SECRET_STORAGE_ENV]: "1" },
        false,
      ),
    ).toBe(false);
  });

  it("round-trips encrypted values in memory without writing a key file", () => {
    const encryption = createE2eEphemeralSecretEncryption();
    expect(encryption.isEncryptionAvailable()).toBe(true);
    expect(encryption.getSelectedStorageBackend?.()).toBe("e2e-ephemeral");
    const ciphertext = encryption.encryptString("ephemeral-secret-value");
    expect(ciphertext.toString("utf8")).not.toContain("ephemeral-secret-value");
    expect(encryption.decryptString(ciphertext)).toBe("ephemeral-secret-value");
  });
});
