import fc from "fast-check";
import { expect, it } from "vitest";
import { formatGitBranchRef, formatLocalBranchRef } from "../git-branch-ref";
import { FACTORY_TRACKER_KINDS, resolveFactoryTrackerAvailability } from "../factory-delivery-loop";

const segment = fc.stringMatching(/^[A-Za-z0-9._-]{1,12}$/);
const branchName = fc.array(segment, { minLength: 1, maxLength: 3 }).map((parts) => parts.join("/"));

it("never names a branch with its refs/heads/ or refs/remotes/ namespace", () => {
  fc.assert(fc.property(branchName, segment, (branch, remote) => {
    expect(formatGitBranchRef(`refs/heads/${branch}`)).toBe(branch);
    expect(formatGitBranchRef(`refs/remotes/${remote}/${branch}`)).toBe(`${remote}/${branch}`);
    expect(formatGitBranchRef(branch)).toBe(branch);
  }), { numRuns: 100 });
});

it("names the local branch Local delivery lands into, whatever remote the ref names", () => {
  fc.assert(fc.property(branchName, segment, (branch, remote) => {
    expect(formatLocalBranchRef(`refs/heads/${branch}`)).toBe(branch);
    expect(formatLocalBranchRef(`refs/remotes/${remote}/${branch}`)).toBe(branch);
    expect(formatLocalBranchRef(branch)).toBe(branch);
  }), { numRuns: 100 });
});

it("reports a tracker connected only when its snapshot says so, for every tracker kind", () => {
  const reported = fc.option(fc.record(Object.fromEntries(FACTORY_TRACKER_KINDS.map((kind) => [kind, fc.boolean()])) as {
    [K in (typeof FACTORY_TRACKER_KINDS)[number]]: fc.Arbitrary<boolean>;
  }), { nil: undefined });
  fc.assert(fc.property(reported, fc.boolean(), fc.option(fc.boolean(), { nil: undefined }), (availableTrackers, linearConnected, githubConnected) => {
    const availability = resolveFactoryTrackerAvailability({ availableTrackers, linearConnected, githubConnected });
    expect(Object.keys(availability).sort()).toEqual([...FACTORY_TRACKER_KINDS].sort());
    expect(availability.linear).toBe(availableTrackers?.linear ?? linearConnected);
    expect(availability.github).toBe(availableTrackers?.github ?? githubConnected ?? false);
    expect(availability.local).toBe(availableTrackers?.local ?? true);
  }), { numRuns: 100 });
});
