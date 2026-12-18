import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { DesktopCodexInstaller } from "@pwragent/shared/contracts/settings";
import { codexNoticeAction } from "../codex-notice-action";

const installers: DesktopCodexInstaller[] = [
  "homebrew", "npm", "pnpm", "bun", "standalone", "application", "pwragent", "pwragent-openai", "unknown",
];

const inputs = fc.record({
  installer: fc.option(fc.constantFrom(...installers), { nil: undefined }),
  installOffer: fc.option(fc.constantFrom("missing" as const, "broken" as const, "outdated" as const), { nil: undefined }),
  canInstallOpenAi: fc.boolean(),
  canStartUserUpdate: fc.boolean(),
  userUpdate: fc.record({ loaded: fc.boolean(), canRunUpdate: fc.boolean(), running: fc.boolean() }),
});

describe("the Codex version notice's one way out", () => {
  it("offers its own installer when PwrAgent can run it, and OpenAI's Codex only when it cannot", () => {
    fc.assert(fc.property(inputs, (input) => {
      const action = codexNoticeAction(input);
      const outdated = input.installer !== undefined;
      const runnable = input.canStartUserUpdate && input.userUpdate.canRunUpdate;

      // The installer's own update, exactly when it is known PwrAgent can run it.
      expect(action === "user-update").toBe(outdated && input.userUpdate.loaded && runnable);

      // OpenAI's Codex never competes with that update, never while the update
      // state is unread (it might still say the installer can run), never
      // during a run, and never over PwrAgent's own OpenAI install or a path
      // Get started would not replace.
      if (action === "openai-install") {
        expect(input.userUpdate.loaded).toBe(true);
        expect(runnable).toBe(false);
        expect(input.userUpdate.running).toBe(false);
        expect(input.canInstallOpenAi).toBe(true);
        expect(input.installer).not.toBe("pwragent-openai");
        expect(input.installOffer).toBe("outdated");
      }
    }));
  });

  it("waits for the update state before offering either action", () => {
    fc.assert(fc.property(inputs, (input) => {
      const unread = { ...input, userUpdate: { ...input.userUpdate, loaded: false } };
      expect(codexNoticeAction(unread)).toBe("none");
    }));
  });

  it("offers OpenAI's Codex once the read says the installer cannot run", () => {
    // Counterexample: the notice used to offer the OpenAI install before the
    // first read resolved, then swapped it for Update a moment later.
    const base = {
      installer: "homebrew" as const,
      installOffer: "outdated" as const,
      canInstallOpenAi: true,
      canStartUserUpdate: true,
    };
    expect(codexNoticeAction({
      ...base,
      userUpdate: { loaded: false, canRunUpdate: false, running: false },
    })).toBe("none");
    expect(codexNoticeAction({
      ...base,
      userUpdate: { loaded: true, canRunUpdate: true, running: false },
    })).toBe("user-update");
    expect(codexNoticeAction({
      ...base,
      userUpdate: { loaded: true, canRunUpdate: false, running: false },
    })).toBe("openai-install");
  });
});
