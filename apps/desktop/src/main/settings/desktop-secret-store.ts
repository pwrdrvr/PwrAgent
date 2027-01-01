import type { SettingsSecretStorage } from "@pwragent/owner-core/settings-secret-storage";
import type {
  DesktopSettingsSecretName,
  DesktopSettingsSecretStorageState,
} from "@pwragent/shared/contracts/settings";

/**
 * Opt-out env var for keychain access. When set to `"1"`, `"true"`,
 * or `"yes"`, the secret store reports as unavailable and all
 * setSecret/encrypt operations are silent no-ops. Intended for
 * unsigned dev Electron builds on macOS where `safeStorage.encryptString`
 * triggers a confusing "Keychain Not Found" dialog because the
 * Electron binary lacks a stable code-signed identity — the signed
 * release build doesn't have this problem. Set this in the dev
 * shell once and the wizard won't prompt anymore.
 *
 * **Dev-only.** `rejectDevOnlyEnvVarsInProduction()` in `index.ts`
 * clears this env var on packaged builds (`app.isPackaged ===
 * true`) before any consumer reads it, so a production operator
 * who copy-pastes a Stack-Overflow tip into their shell rc can't
 * silently disable their own keychain.
 */
export const SECRET_STORAGE_DISABLED_ENV =
  "PWRAGENT_DEV_DISABLE_SECRET_STORAGE";

/**
 * E2E-only writable secret-store mode. Documentation screenshot captures need
 * production-like empty credential fields, but must not let unsigned Electron
 * reach macOS safeStorage. The desktop singleton honors this only when the app
 * is unpackaged and PWRAGENT_E2E=1 is also present.
 */
export const E2E_MEMORY_SECRET_STORAGE_ENV =
  "PWRAGENT_E2E_MEMORY_SECRET_STORAGE";

/**
 * E2E-only AES-256-GCM file-key secret-store mode. Lets unsigned Electron E2E
 * specs exercise encrypted production paths (such as PWF3 identity/pin stores)
 * without touching OS safeStorage or macOS Keychain prompts. Honored only when
 * unpackaged and PWRAGENT_E2E=1 is also present.
 */
export const E2E_FILE_KEY_SECRET_STORAGE_ENV =
  "PWRAGENT_E2E_FILE_KEY_SECRET_STORAGE";

export function isSecretStorageDisabledByEnv(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const raw = env[SECRET_STORAGE_DISABLED_ENV]?.trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes";
}

export function isE2eMemorySecretStorageEnabled(
  env: NodeJS.ProcessEnv = process.env,
  isPackaged = false,
): boolean {
  if (isPackaged || env.PWRAGENT_E2E !== "1") {
    return false;
  }
  const raw = env[E2E_MEMORY_SECRET_STORAGE_ENV]?.trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes";
}

export function isE2eFileKeySecretStorageEnabled(
  env: NodeJS.ProcessEnv = process.env,
  isPackaged = false,
): boolean {
  if (isPackaged || env.PWRAGENT_E2E !== "1") {
    return false;
  }
  const raw = env[E2E_FILE_KEY_SECRET_STORAGE_ENV]?.trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes";
}

export type DesktopSecretStore = SettingsSecretStorage;

export class MemoryDesktopSecretStore implements DesktopSecretStore {
  private readonly values = new Map<DesktopSettingsSecretName, string>();

  constructor(
    private readonly state: DesktopSettingsSecretStorageState = {
      available: true,
      backend: "memory",
      encrypted: false,
    },
  ) {}

  describe(): DesktopSettingsSecretStorageState {
    return this.state;
  }

  getSecretAccessError(_name: DesktopSettingsSecretName): string | undefined {
    return undefined;
  }

  hasSecretSync(name: DesktopSettingsSecretName): boolean {
    return this.values.has(name);
  }

  async hasSecret(name: DesktopSettingsSecretName): Promise<boolean> {
    return this.hasSecretSync(name);
  }

  getSecretSync(name: DesktopSettingsSecretName): string | undefined {
    return this.values.get(name);
  }

  async getSecret(name: DesktopSettingsSecretName): Promise<string | undefined> {
    return this.getSecretSync(name);
  }

  async setSecret(name: DesktopSettingsSecretName, value: string): Promise<void> {
    if (!this.state.available) {
      throw new Error(this.state.unavailableReason ?? "Secret storage unavailable");
    }
    this.values.set(name, value);
  }

  async deleteSecret(name: DesktopSettingsSecretName): Promise<void> {
    this.values.delete(name);
  }
}
