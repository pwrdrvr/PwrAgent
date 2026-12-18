import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  buildFactoryTrackerLinkLabel,
  factoryIssueExternalTrackerName,
  parseSafeFactoryExternalUrl,
  resolveBacklogRowActions,
} from "../factory-external-url";

function normalizeWords(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
}

function isContiguousSubsequence(haystack: readonly string[], needle: readonly string[]): boolean {
  if (needle.length === 0) return true;
  if (needle.length > haystack.length) return false;
  for (let start = 0; start <= haystack.length - needle.length; start += 1) {
    let ok = true;
    for (let offset = 0; offset < needle.length; offset += 1) {
      if (haystack[start + offset] !== needle[offset]) {
        ok = false;
        break;
      }
    }
    if (ok) return true;
  }
  return false;
}

const VALID_HOST = fc.constantFrom(
  "linear.app",
  "github.com",
  "acme.atlassian.net",
  "jira.internal",
  "localhost",
  "127.0.0.1",
);

const VALID_PATH_SEGMENT = fc.stringMatching(/^[A-Za-z0-9._-]{1,16}$/);

const SAFE_HTTP_URL = fc
  .tuple(
    fc.constantFrom("http://", "https://", "HTTP://", "HTTPS://"),
    VALID_HOST,
    fc.option(fc.integer({ min: 80, max: 65535 }), { nil: undefined }),
    fc.array(VALID_PATH_SEGMENT, { minLength: 0, maxLength: 4 }),
    fc.option(fc.stringMatching(/^[a-z]{1,6}=[A-Za-z0-9_-]{1,8}$/), { nil: undefined }),
  )
  .map(([scheme, host, port, segments, query]) => {
    const portSuffix = port !== undefined ? `:${port}` : "";
    const path = segments.length > 0 ? `/${segments.join("/")}` : "";
    const querySuffix = query ? `?${query}` : "";
    return `${scheme}${host}${portSuffix}${path}${querySuffix}`;
  });

const HOSTILE_URL = fc.oneof(
  fc.constantFrom(
    "javascript:alert(1)",
    "JAVASCRIPT:alert(1)",
    "java\tscript:alert(1)",
    "java\nscript:alert(1)",
    "vbscript:msgbox(1)",
    "data:text/html,<script>alert(1)</script>",
    "file:///etc/passwd",
    "file://localhost/etc/passwd",
    "blob:https://linear.app/1234",
    "mailto:ops@example.com",
    "ftp://files.example.com/issue/1",
    "pwragent://thread/t-1?backend=codex",
    "about:blank",
    "//linear.app/pwrdrvr/issue/PWR-733",
    "/pwrdrvr/issue/PWR-733",
    "linear.app/pwrdrvr/issue/PWR-733",
    // WHATWG URL quirk: scheme without `//` or with backslashes would parse as http(s)://host unless gated.
    "http:linear.app/issue/PWR-733",
    "https:linear.app/issue/PWR-733",
    "https:\\\\linear.app\\issue\\PWR-733",
    "http:\\\\evil.example\\x",
    "https://",
    "http://",
    "https://*.linear.app/issue/PWR-733",
    "https://user:pass@linear.app/issue/PWR-733",
    "https://token@github.com/pwrdrvr/dormer/issues/1",
    "https://linear.app/issue/PWR-733\n",
    "https://linear.app/issue/PWR-733\r\n",
    "https://linear.app/issue/\u0000PWR-733",
    "",
    "   ",
  ),
  // Arbitrary dangerous scheme prefix + random suffix
  fc.tuple(
    fc.constantFrom("javascript:", "file:", "data:", "vbscript:", "ftp:", "mailto:", "pwragent:", "chrome:"),
    fc.string({ maxLength: 32 }),
  ).map(([scheme, rest]) => `${scheme}${rest}`),
);

describe("factory-external-url properties", () => {
  it("pins counterexamples for WHATWG scheme-without-slashes, backslash-schemes, control chars, wildcards, and credentials", () => {
    const mustReject = [
      "http:foo",
      "https:linear.app/issue/PWR-733",
      "https:\\\\linear.app\\issue\\PWR-733",
      "java\tscript:alert(1)",
      "https://linear.app/issue/PWR-733\n",
      "https://user:pass@linear.app/issue/PWR-733",
      "https://*.linear.app/issue/PWR-733",
      "//linear.app/issue/PWR-733",
      "file:///etc/passwd",
      "pwragent://thread/abc",
    ];
    for (const candidate of mustReject) {
      expect(parseSafeFactoryExternalUrl(candidate), candidate).toBeUndefined();
    }
  });

  it("never accepts a non-http(s), control-char, credentialed, or wildcard URL for arbitrary string input and is idempotent", () => {
    fc.assert(
      fc.property(fc.oneof(fc.string({ maxLength: 80 }), HOSTILE_URL, SAFE_HTTP_URL), (candidate) => {
        const result = parseSafeFactoryExternalUrl(candidate);
        if (result === undefined) return;

        // Every accepted URL must be strictly http: or https: with a clean host and no credentials/control chars.
        expect(/[\u0000-\u001f\u007f]/u.test(result)).toBe(false);
        const parsed = new URL(result);
        expect(parsed.protocol === "http:" || parsed.protocol === "https:").toBe(true);
        expect(parsed.hostname.length).toBeGreaterThan(0);
        expect(parsed.hostname.includes("*")).toBe(false);
        expect(parsed.username).toBe("");
        expect(parsed.password).toBe("");

        // Idempotence: re-validating a validated URL yields the exact same string.
        expect(parseSafeFactoryExternalUrl(result)).toBe(result);
      }),
      { numRuns: 100 },
    );
  });

  it("rejects every generated hostile or non-http(s) URL", () => {
    fc.assert(
      fc.property(HOSTILE_URL, (hostile) => {
        expect(parseSafeFactoryExternalUrl(hostile)).toBeUndefined();
      }),
      { numRuns: 100 },
    );
  });

  it("accepts every generated valid http/https tracker URL (including surrounding spaces)", () => {
    fc.assert(
      fc.property(
        SAFE_HTTP_URL,
        fc.constantFrom("", " ", "  "),
        fc.constantFrom("", " ", "  "),
        (url, lead, trail) => {
          const result = parseSafeFactoryExternalUrl(`${lead}${url}${trail}`);
          expect(result).toBeDefined();
          const expected = new URL(url);
          const actual = new URL(result!);
          expect(actual.protocol).toBe(expected.protocol);
          expect(actual.hostname).toBe(expected.hostname);
          expect(actual.pathname).toBe(expected.pathname);
        },
      ),
      { numRuns: 100 },
    );
  });

  it("enforces Backlog row action & menu invariants across all combinations of row capabilities and URLs", () => {
    fc.assert(
      fc.property(
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        fc.oneof(fc.constant(undefined), SAFE_HTTP_URL, HOSTILE_URL),
        (hasTodo, canPromote, canDismiss, hasSourceThread, externalUrl) => {
          const result = resolveBacklogRowActions({
            hasTodo,
            canPromote,
            canDismiss,
            hasSourceThread,
            externalUrl,
          });
          const expectedSafeUrl = parseSafeFactoryExternalUrl(externalUrl);

          // 1. Valid URLs ALWAYS surface directly; unsafe URLs NEVER surface directly or in menu.
          expect(result.directExternalUrl).toBe(expectedSafeUrl);
          if (!expectedSafeUrl) {
            expect(result.menuItems.openExternal).toBe(false);
          }

          // 2. Non-todo rows can never promote or dismiss.
          if (!hasTodo) {
            expect(result.menuItems.promote).toBe(false);
            expect(result.menuItems.dismiss).toBe(false);
          }

          // 3. No empty kebab menus AND no redundant 1-item external-link-only kebab trap.
          const secondaryCount = Number(result.menuItems.promote)
            + Number(result.menuItems.openThread)
            + Number(result.menuItems.dismiss);
          const totalMenuItems = secondaryCount + Number(result.menuItems.openExternal);

          if (secondaryCount === 0) {
            expect(result.hasMenu).toBe(false);
            expect(totalMenuItems).toBe(0);
          } else {
            expect(result.hasMenu).toBe(true);
            expect(totalMenuItems).toBeGreaterThanOrEqual(1);
          }
        },
      ),
      { numRuns: 100 },
    );
  });

  it("preserves WCAG 2.5.3 Label in Name for every generated tracker link label", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(
          "Linear PWR-733",
          "Issue #123",
          "Jira PROJ-45",
          "GitHub CI · desktop-ci",
          "PWR-418",
          "#42",
          "PROJ-9",
        ),
        fc.option(fc.constantFrom("Linear", "Jira", "GitHub"), { nil: undefined }),
        fc.option(fc.constantFrom("In Progress", "Todo"), { nil: undefined }),
        (visibleLabel, trackerName, statusDetail) => {
          const accessibleName = buildFactoryTrackerLinkLabel(visibleLabel, trackerName, statusDetail);
          expect(
            isContiguousSubsequence(normalizeWords(accessibleName), normalizeWords(visibleLabel)),
          ).toBe(true);
        },
      ),
      { numRuns: 50 },
    );
  });

  it("classifies #N GitHub issues and redMain-carrying issues as GitHub regardless of omitted source or kind", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 99_999 }),
        fc.option(fc.constantFrom("linear", "github", "atlassian", "local_todo", "local_brief"), { nil: undefined }),
        fc.boolean(),
        (num, source, hasRedMain) => {
          // Any redMain-carrying issue is always classified as GitHub, even without kind: "red_main" or source.
          if (hasRedMain) {
            expect(
              factoryIssueExternalTrackerName({
                key: `CI-${num}`,
                source,
                redMain: { repository: "org/repo", workflowName: "ci", runId: String(num) },
              }),
            ).toBe("GitHub");
          }

          // Any #N issue with omitted source is always classified as GitHub, never Linear.
          expect(
            factoryIssueExternalTrackerName({
              key: `#${num}`,
              source: undefined,
            }),
          ).toBe("GitHub");
        },
      ),
      { numRuns: 100 },
    );
  });
});
