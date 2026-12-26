import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  compareInboxItems,
  findInboxProjectGroup,
  groupInboxProjects,
  INBOX_NO_PROJECT,
  mergeInboxSources,
  type InboxOrder,
  type InboxPosition,
} from "../action-inbox";

const order = fc.constantFrom<InboxOrder>("newest", "oldest");
// Few distinct times, so ties are common.
const position = fc.record({
  owner: fc.constantFrom("m1", "m2", "m3"), key: fc.string({ minLength: 1, maxLength: 3 }), openedAt: fc.integer({ min: 0, max: 6 }),
});
const positions = fc.uniqueArray(position, { maxLength: 40, selector: ({ owner, key }) => JSON.stringify([owner, key]) });

describe("action inbox order", () => {
  it("lists the newest item first, and the oldest first only when asked", () => {
    const items = [1, 3, 2].map((openedAt) => ({ owner: "m1", key: String(openedAt), openedAt }));
    expect([...items].sort(compareInboxItems("newest")).map(({ key }) => key)).toEqual(["3", "2", "1"]);
    expect([...items].sort(compareInboxItems("oldest")).map(({ key }) => key)).toEqual(["1", "2", "3"]);
  });

  it("is one total order whatever order the items arrive in", () => {
    fc.assert(fc.property(positions, order, fc.infiniteStream(fc.nat()), (items, by, seed) => {
      const shuffled = items.map((item) => ({ item, rank: seed.next().value as number }))
        .sort((a, b) => a.rank - b.rank).map(({ item }) => item);
      expect(shuffled.sort(compareInboxItems(by))).toEqual([...items].sort(compareInboxItems(by)));
    }));
  });

  // The oracle knows every item of every owner. Whatever pages have arrived,
  // the merged list must be exactly the start of that complete list.
  it("never shows an item ahead of one it has not read", () => {
    fc.assert(fc.property(positions, order, fc.array(fc.nat(20), { minLength: 3, maxLength: 3 }), (items, by, read) => {
      const complete: InboxPosition[] = [...items].sort(compareInboxItems(by));
      const sources = ["m1", "m2", "m3"].map((owner, index) => {
        const own = complete.filter((item) => item.owner === owner);
        return { items: own.slice(0, read[index]), more: read[index]! < own.length };
      });
      const shown = mergeInboxSources(sources, by);
      expect(shown.items).toEqual(complete.slice(0, shown.items.length));
      expect(shown.more).toBe(sources.some(({ more }) => more));
      if (!shown.more) expect(shown.items).toEqual(complete);
    }));
  });

  it("shows an item once when a page repeats it", () => {
    const item = { owner: "m1", key: "a", openedAt: 1 };
    expect(mergeInboxSources([{ items: [item, item], more: false }], "newest").items).toEqual([item]);
  });
});

const project = fc.record({
  key: fc.constantFrom("k1", "k2", "k3"), label: fc.constantFrom("app", "App", "api"),
  repositoryKeys: fc.uniqueArray(fc.constantFrom("github.com/a/app", "GitHub.com/A/app", "github.com/b/app", "github.com/c/api"), { maxLength: 2 }),
  count: fc.integer({ min: 1, max: 9 }),
});
const inboxOwners = fc.uniqueArray(fc.record({
  owner: fc.constantFrom("m1", "m2", "m3"),
  projects: fc.uniqueArray(project, { maxLength: 3, selector: ({ key }) => key }),
}), { maxLength: 3, selector: ({ owner }) => owner });

describe("action inbox projects", () => {
  // The oracle joins pairs that share a repository until nothing changes.
  it("joins projects exactly when repositories link them, and loses none", () => {
    fc.assert(fc.property(inboxOwners, (owners) => {
      const entries = owners.flatMap(({ owner, projects }) => projects.map((entry) => ({
        id: `${owner}/${entry.key}`, count: entry.count, repositories: entry.repositoryKeys.map((key) => key.toLowerCase()),
      })));
      let sets = entries.map((entry) => ({ ids: [entry.id], repositories: entry.repositories }));
      for (let index = 0; index < sets.length;) {
        const other = sets.findIndex((set, at) => at !== index
          && set.repositories.some((key) => sets[index]!.repositories.includes(key)));
        if (other < 0) { index++; continue; }
        const joined = { ids: [...sets[index]!.ids, ...sets[other]!.ids],
          repositories: [...sets[index]!.repositories, ...sets[other]!.repositories] };
        sets = [...sets.filter((_, at) => at !== index && at !== other), joined];
        index = 0;
      }
      const groups = groupInboxProjects(owners);
      const names = (ids: string[]) => ids.sort().join(",");
      expect(groups.map((group) => names(group.members.map(({ owner, key }) => `${owner}/${key}`))).sort())
        .toEqual(sets.map(({ ids }) => names(ids)).sort());
      expect(groups.reduce((sum, group) => sum + group.count, 0)).toBe(entries.reduce((sum, entry) => sum + entry.count, 0));
      expect(new Set(groups.map(({ id }) => id)).size).toBe(groups.length);
    }));
  });

  it("keeps two unrelated checkouts of one name apart, and tells them apart", () => {
    const groups = groupInboxProjects([
      { owner: "m1", label: "Studio", projects: [{ key: "a", label: "app", repositoryKeys: [], count: 1 }] },
      { owner: "m2", label: "Laptop", projects: [{ key: "a", label: "app", repositoryKeys: ["github.com/acme/app"], count: 1 }] },
    ]);
    expect(groups.map(({ label, detail }) => [label, detail]).sort()).toEqual([["app", "Studio"], ["app", "acme/app"]]);
  });

  it("keeps a filter on its project while computers come and go", () => {
    const studio = { owner: "m1", projects: [{ key: "a", label: "app", repositoryKeys: ["github.com/z/app"], count: 1 }] };
    const laptop = { owner: "m2", projects: [{ key: "b", label: "fork", repositoryKeys: ["github.com/a/app", "github.com/z/app"], count: 4 }] };
    const [selected] = groupInboxProjects([studio]);
    const [joined] = groupInboxProjects([studio, laptop]);
    expect(joined!.id).not.toBe(selected!.id);
    expect(findInboxProjectGroup([joined!], selected!)).toBe(joined);
    expect(findInboxProjectGroup(groupInboxProjects([]), selected!)).toBeUndefined();
  });

  it("keeps the filter on items without a project, whichever computers have them", () => {
    const none = { key: INBOX_NO_PROJECT, label: "No project", repositoryKeys: [], count: 1 };
    const holders = fc.uniqueArray(fc.constantFrom("m1", "m2", "m3"), { minLength: 1 });
    fc.assert(fc.property(holders, holders, inboxOwners, (before, after, others) => {
      const [selected] = groupInboxProjects(before.map((owner) => ({ owner, projects: [none] })));
      const groups = groupInboxProjects([...others, ...after.map((owner) => ({ owner, projects: [none] }))]);
      expect(findInboxProjectGroup(groups, selected!)?.members.map(({ owner }) => owner).sort()).toEqual([...after].sort());
      expect(findInboxProjectGroup(groupInboxProjects(others), selected!)).toBeUndefined();
    }), { examples: [[["m1"], ["m2"], []]] });
  });
});
