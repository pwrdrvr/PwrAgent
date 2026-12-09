import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { projectIndexLocation, projectTurnMarks, type ProjectSpy } from "../project-index";

/*
 * The rule the project index's turn marks promise:
 *
 *   The accent scanner beside a project's name means a turn runs on this
 *   machine. A turn on a peer instance shows only the grey scanner. A
 *   federation window fronts one peer, so every turn it shows is that
 *   peer's own and none is "remote".
 *
 * The rail once lit the accent scanner from `counts.active`, which already
 * includes peer turns, so a project with only peer work read as local work
 * while its own header and the Attention tab showed grey.
 *
 * The oracle counts each kind of turn from the population itself.
 */
const population = fc.record({
  local: fc.nat({ max: 5 }),
  remote: fc.nat({ max: 5 }),
});

describe("projectTurnMarks", () => {
  it("lights the accent only for local turns and the grey only for peer turns", () => {
    fc.assert(fc.property(population, ({ local, remote }) => {
      const marks = projectTurnMarks({ active: local + remote, activeRemote: remote }, false);
      expect(marks).toEqual({ active: local > 0, activeRemote: remote > 0 });
    }));
  });

  it("treats every turn as the peer's own in a federation window", () => {
    fc.assert(fc.property(population, ({ local, remote }) => {
      const marks = projectTurnMarks({ active: local + remote, activeRemote: remote }, true);
      expect(marks).toEqual({ active: local + remote > 0, activeRemote: false });
    }));
  });

  it("reads an owner that sends no remote split as all local", () => {
    fc.assert(fc.property(fc.nat({ max: 5 }), (active) => {
      expect(projectTurnMarks({ active }, false)).toEqual({ active: active > 0, activeRemote: false });
    }));
    expect(projectTurnMarks(undefined, false)).toEqual({ active: false, activeRemote: false });
  });
});

/*
 * The rule the index's accent rail promises:
 *
 *   One project wears the accent rail: where the operator is. While the
 *   selected thread's project is on screen, that is the selected project;
 *   otherwise it is the project at the top of the list. With nothing on
 *   screen, nothing wears it.
 *
 * The rail once always lit the top project. Scrolled so the selected project
 * sat below another project's tail, the index lit one project's rail and
 * another's tint in the accent, which read as two selections.
 *
 * Inputs are built the way the spy produces them: the on-screen projects are
 * a contiguous run of the index in order, and `current` is the run's first.
 */
const location = fc
  .uniqueArray(fc.constantFrom("a", "b", "c", "d", "e", "f", "g"), { minLength: 1, maxLength: 7 })
  .chain((keys) => fc.record({
    keys: fc.constant(keys),
    start: fc.nat({ max: keys.length }),
    length: fc.nat({ max: keys.length }),
    // A thread can link several directories, so several projects can hold it.
    selected: fc.subarray(keys),
  }));

describe("projectIndexLocation", () => {
  it("lights the selected project while it is on screen, else the top one", () => {
    fc.assert(fc.property(location, ({ keys, start, length, selected }) => {
      const inView = keys.slice(start, start + length);
      const spy: ProjectSpy = { current: inView[0] ?? null, inView };
      const at = projectIndexLocation(spy, new Set(selected));
      const selectedOnScreen = inView.filter((key) => selected.includes(key));
      if (inView.length === 0) {
        expect(at).toBeNull();
      } else if (selectedOnScreen.length > 0) {
        expect(selectedOnScreen).toContain(at);
      } else {
        expect(at).toBe(inView[0]);
      }
    }));
  });

  it("moves the accent from the top project to the selected one below it", () => {
    // The reported case: dormer's tail at the top, a riser thread open.
    const spy: ProjectSpy = { current: "dormer", inView: ["dormer", "riser"] };
    expect(projectIndexLocation(spy, new Set(["riser"]))).toBe("riser");
    expect(projectIndexLocation(spy, new Set())).toBe("dormer");
    expect(projectIndexLocation(spy, new Set(["atlas"]))).toBe("dormer");
  });
});
