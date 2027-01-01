import { expect, it } from "vitest";
import {
  pwf3Implementations, pwf3ProfileHistory, pwf3ProfileLegs, pwf3ProfileOffers, Pwf3ProfileId,
} from "../pwf3";

it("cannot advertise scheduled returns through a missing mounted-page implementation", () => {
  const supported = new Set(pwf3Implementations.desktop);
  supported.delete("mountedPage");
  expect(pwf3ProfileOffers("desktop", supported).get(2)).toBe(17);
});

it("stops at every missing requirement, without extending another leg or profile", () => {
  const published = {
    desktop: [2, 26, 1, 1, 4, 1, 3, 1, 1, 1, 4, 1, 28],
    gateway: [5, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 28],
    services: [5, 2, 1, 0, 4, 0, 0, 0, 0, 1, 0, 0, 28],
    local: [5, 1, 1],
    relay: [3, 1],
    viewer: [2, 1],
  };
  for (const leg of Object.keys(published) as (keyof typeof published)[]) {
    const offers = pwf3ProfileOffers(leg);
    const expected = published[leg].flatMap((v, i) => v ? [[i + 1, v]] : []);
    expect([...offers], leg).toEqual(expected);
    const needed = new Set<string>();
    for (const name of Object.keys(Pwf3ProfileId) as (keyof typeof Pwf3ProfileId)[]) {
      const id = Pwf3ProfileId[name];
      let prior = 0;
      for (const [version, scope, ...changes] of pwf3ProfileHistory[name]) {
        if (!pwf3ProfileLegs[scope].some(candidate => candidate === leg)) continue;
        for (const change of changes) {
          expect(needed.has(change)).toBe(false);
          needed.add(change);
          const supported = new Set(pwf3Implementations[leg]);
          supported.delete(change);
          const limited = new Map(offers);
          if (prior) limited.set(id, prior);
          else limited.delete(id);
          expect(pwf3ProfileOffers(leg, supported), leg + "/" + change).toEqual(limited);
        }
        prior = version;
      }
    }
    expect(new Set(pwf3Implementations[leg])).toEqual(needed);
  }
});
