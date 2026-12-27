// Xcode's "Bundle PWF3 client" phase defines these. Nothing else does.
declare const PWRAGENT_BUILD_COMMIT: string | undefined;
declare const PWRAGENT_BUILD_MODIFIED: boolean | undefined;
declare const PWRAGENT_BUILD_CONFIGURATION: string | undefined;

/** The source this client was built from. */
export const source = {
  commit: typeof PWRAGENT_BUILD_COMMIT === "undefined" ? "" : PWRAGENT_BUILD_COMMIT ?? "",
  modified: typeof PWRAGENT_BUILD_MODIFIED === "undefined" ? false : !!PWRAGENT_BUILD_MODIFIED,
  configuration: typeof PWRAGENT_BUILD_CONFIGURATION === "undefined" ? "" : PWRAGENT_BUILD_CONFIGURATION ?? "",
};

/** What Swift says of the app before the page runs. `reloaded` means that only the page starts again. */
export type PhoneApp = { reloaded?: boolean; version?: string; build?: string; system?: string; preferences?: string };

export type AppFacts = { version: string; commit: string; configuration: string; system: string };

export function appFacts(app: PhoneApp | undefined, from: typeof source = source): AppFacts {
  return {
    version: app?.version ? app.version + (app.build ? " (" + app.build + ")" : "") : "Unknown",
    commit: from.commit ? from.commit.slice(0, 10) + (from.modified ? " with local changes" : "") : "Unknown",
    configuration: from.configuration,
    system: app?.system ?? "",
  };
}
