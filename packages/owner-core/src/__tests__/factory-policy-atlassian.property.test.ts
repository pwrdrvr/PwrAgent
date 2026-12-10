import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  normalizeAtlassianJql,
  normalizeAtlassianSite,
  normalizeConfluenceSpaceKey,
  normalizeJiraProjectKey,
  parseConfluencePageRef,
} from "@pwragent/shared/factory-atlassian-scope";
import { parseFactoryPolicy } from "../factory-policy";

const SOURCE = { ref: "origin/main", commitOid: "abc123", found: true };

function yamlString(value: string): string {
  return JSON.stringify(value);
}

function policyMarkdown(intake: Record<string, string | string[]>): string {
  const lines = Object.entries(intake).map(([key, value]) => Array.isArray(value)
    ? `  ${key}:\n${value.map((entry) => `    - ${yamlString(entry)}`).join("\n")}`
    : `  ${key}: ${yamlString(value)}`);
  return `---\nintake:\n${lines.join("\n")}\n---\n`;
}

const siteValues = fc.constantFrom(
  "acme.atlassian.net",
  "https://acme.atlassian.net/",
  "ACME.atlassian.net",
  "acme.atlassian.net.evil.example",
  "http://acme.atlassian.net",
  "",
);
const projectValues = fc.constantFrom("PROJ", "proj", "1BAD", "PR OJ", "");
const jqlValues = fc.constantFrom("labels = factory", "a) OR (b", "x ORDER BY rank", "status != Done", "");
const spaceValues = fc.constantFrom("ENG", "~alice", "bad space", "");
const pageValues = fc.constantFrom(
  "123",
  "https://acme.atlassian.net/wiki/spaces/ENG/pages/456/PRD",
  "https://evil.example/wiki/spaces/ENG/pages/9",
  "not a page",
);

describe("FACTORY.md Atlassian intake", () => {
  it("keeps exactly the values the shared normalizers accept and warns for the rest", () => {
    fc.assert(
      fc.property(
        siteValues,
        projectValues,
        jqlValues,
        spaceValues,
        fc.array(pageValues, { minLength: 1, maxLength: 14 }),
        (site, project, jql, space, pages) => {
          const { policy, warnings } = parseFactoryPolicy(
            policyMarkdown({
              atlassian_site: site,
              atlassian_project: project,
              atlassian_jql: jql,
              confluence_space: space,
              atlassian_prd_pages: pages,
            }),
            SOURCE,
          );
          const expectedSite = normalizeAtlassianSite(site);
          const expectedProject = normalizeJiraProjectKey(project);
          const expectedJql = normalizeAtlassianJql(jql);
          const expectedSpace = normalizeConfluenceSpaceKey(space);
          expect(policy.intake.atlassianSite).toBe(expectedSite);
          expect(policy.intake.atlassianProject).toBe(expectedProject);
          expect(policy.intake.atlassianJql).toBe(expectedJql);
          expect(policy.intake.atlassianJqlInvalid === true).toBe(jql !== undefined && expectedJql === undefined);
          expect(policy.intake.confluenceSpace).toBe(expectedSpace);
          const validPages = [...new Set(pages.filter((page) => parseConfluencePageRef(page)))];
          expect(policy.intake.atlassianPrdPages).toEqual(validPages.slice(0, 10));
          const warningCount = warnings.filter((warning) => /atlassian|confluence/.test(warning)).length;
          const invalidScalars = [expectedSite, expectedProject, expectedJql, expectedSpace]
            .filter((value) => value === undefined).length;
          const invalidPages = pages.filter((page) => !parseConfluencePageRef(page)).length;
          expect(warningCount).toBeGreaterThanOrEqual(invalidScalars + Math.min(invalidPages, 1));
        },
      ),
      { numRuns: 100 },
    );
  });

  it("never lets an invalid repo value widen the Jira scope", () => {
    const { policy, warnings } = parseFactoryPolicy(
      policyMarkdown({ atlassian_project: "PROJ", atlassian_jql: "status = Done) OR (project = SECRET" }),
      SOURCE,
    );
    expect(policy.intake.atlassianProject).toBe("PROJ");
    expect(policy.intake.atlassianJql).toBeUndefined();
    expect(policy.intake.atlassianJqlInvalid).toBe(true);
    expect(warnings.some((warning) => warning.startsWith("intake.atlassian_jql"))).toBe(true);
  });

  it("accepts atlassian in intake.trackers", () => {
    const { policy, warnings } = parseFactoryPolicy(
      "---\nintake:\n  trackers:\n    - atlassian\n    - local\n---\n",
      SOURCE,
    );
    expect(warnings).toEqual([]);
    expect(policy.intake.trackers).toEqual(["atlassian", "local"]);
  });

  it("leaves Atlassian scope unset when the repo file declares none", () => {
    const { policy } = parseFactoryPolicy("---\nintake:\n  label: factory\n---\n", SOURCE);
    expect(policy.intake.atlassianSite).toBeUndefined();
    expect(policy.intake.atlassianProject).toBeUndefined();
    expect(policy.intake.atlassianPrdPages).toBeUndefined();
  });
});
