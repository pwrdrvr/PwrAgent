import { cleanup, render } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { FactoryVerifyEnvironment } from "../FactoryVerifyEnvironment";

afterEach(cleanup);

it.each([
  ["Markdown only", false, "---\nverify:\n  environment: \"ci\"\n---\n", "at the top"],
  ["---\nverify:\n    commands: [pnpm test]\n---", true, '    environment: "ci"', "Add this line"],
  ["---\nverify: {commands: [pnpm test]}\n---", true, '  environment: "ci"', "Convert"],
  ["---\nverify: {}\n...\nExample\nverify:\n    commands: []", true, '  environment: "ci"', "Convert"],
] as const)("gives applicable YAML for %s", (rawMarkdown, hasVerifyBlock, yaml, hint) => {
  const { container } = render(<FactoryVerifyEnvironment policy={{
    source: { found: true, path: ".pwragent/FACTORY.md", rawMarkdown, ref: "refs/heads/main", commitOid: "a".repeat(40) },
    verify: { commands: [], uiPaths: [], hasVerifyBlock, availableEnvironments: ["ci"] },
  }} />);
  expect(container.querySelector(".factory-ap-field__head code")?.textContent).toBe(yaml);
  expect(container.querySelector("details")?.textContent).toContain(hint);
});
