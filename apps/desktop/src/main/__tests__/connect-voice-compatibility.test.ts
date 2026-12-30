import { expect, it } from "vitest";
import { supportsVoiceMerge } from "../federation/connect-voice-merge";

it("requires the voice card and phone operations, and distinguishes the two Git 3 previews", () => {
  expect(supportsVoiceMerge(undefined, true)).toBe(false);
  // Owner links and resumed lines have no playback offer.
  expect(supportsVoiceMerge(new Map([[5, 3], [13, 19]]))).toBe(false);
  for (const git of [2, 3, 99]) {
    for (const connect of [16, 17, 18, 19, 20]) {
      for (const playback of [false, true]) {
        const profiles = new Map([[5, git], [13, connect]]);
        const supported = git === 2 || connect === 16 ? false
          : git === 3 && connect === 19 ? playback : true;
        expect(supportsVoiceMerge(profiles, playback), JSON.stringify({ git, connect, playback })).toBe(supported);
      }
    }
  }
});
