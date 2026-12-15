import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  codexAppServerHelpListsProfile,
  codexConfigProfileArgs,
  codexConfigProfileNameFromFile,
  isValidCodexConfigProfileName,
} from "../codex-config-profile";

// `codex app-server --help`, Codex 0.177.4: no --profile.
const APP_SERVER_HELP_0_177 = `[experimental] Run the app server or related tooling

Usage: codex app-server [OPTIONS] [COMMAND]

Options:
  -c, --config <key=value>
          Deprecated. Override a legacy configuration key.
      --startup-sign-out
          Sign out using the managed auth path before loading fresh startup requirements
      --enable <FEATURE>
          Enable a feature (repeatable)
      --print-startup-config
          Validate configuration and print requirements as JSON without starting the app server
  -h, --help
          Print help
`;

const APP_SERVER_HELP_WITH_PROFILE = `${APP_SERVER_HELP_0_177}  -p, --profile <CONFIG_PROFILE_V2>
          Layer $CODEX_HOME/<name>.config.toml on top of the base user config
`;

describe("codexAppServerHelpListsProfile", () => {
  it("is false for Codex 0.177, whose app server refuses --profile", () => {
    expect(codexAppServerHelpListsProfile(APP_SERVER_HELP_0_177)).toBe(false);
  });

  it("is true once the app server lists the flag", () => {
    expect(codexAppServerHelpListsProfile(APP_SERVER_HELP_WITH_PROFILE)).toBe(true);
    expect(codexAppServerHelpListsProfile("      --profile=<NAME>\n")).toBe(true);
  });

  it("does not mistake a longer flag or prose for it", () => {
    expect(codexAppServerHelpListsProfile("      --profile-dir <PATH>\n")).toBe(false);
    expect(codexAppServerHelpListsProfile("Use a profile instead.\n")).toBe(false);
  });
});

describe("codexConfigProfileArgs", () => {
  it("adds --profile only for a supported Codex and a valid name", () => {
    expect(codexConfigProfileArgs("gateway", true)).toEqual(["--profile", "gateway"]);
    expect(codexConfigProfileArgs("gateway", false)).toEqual([]);
    expect(codexConfigProfileArgs(undefined, true)).toEqual([]);
    expect(codexConfigProfileArgs("../work", true)).toEqual([]);
    expect(codexConfigProfileArgs("-c", true)).toEqual([]);
  });

  it("never passes the flag to a Codex that did not list it, and never an unsafe name", () => {
    fc.assert(fc.property(fc.string({ maxLength: 80 }), fc.boolean(), (name, supported) => {
      const args = codexConfigProfileArgs(name, supported);
      if (!supported) expect(args).toEqual([]);
      if (args.length) {
        expect(args).toEqual(["--profile", name]);
        // Never read as another flag or a path.
        expect(name).not.toMatch(/^-|[/\\.\s]/u);
        expect(isValidCodexConfigProfileName(name)).toBe(true);
      }
    }));
  });
});

describe("codexConfigProfileNameFromFile", () => {
  it.each([
    ["gateway.config.toml", "gateway"],
    ["fast-review.config.toml", "fast-review"],
    ["config.toml", undefined],
    [".config.toml", undefined],
    ["a.b.config.toml", undefined],
    ["gateway.config.toml.bak", undefined],
  ])("%s names %s", (file, name) => {
    expect(codexConfigProfileNameFromFile(file)).toBe(name);
  });
});
