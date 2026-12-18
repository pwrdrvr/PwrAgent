import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { expect, test } from "vitest";

const jobs = (file) => parse(readFileSync(new URL(`../../.github/workflows/${file}.yml`, import.meta.url), "utf8")).jobs;

test.each([
  ["ci", "test-macos", ["changes", "pr-test-impact-plan"], "macos-install-deps", ["desktop-e2e-macos"]],
  ["release", "test", ["outpost-validate"], "install-deps", ["lint", "prepare"]],
])("%s joins checkout before dependency setup and keeps the cache gate for consumers", (file, name, needs, gate, consumers) => {
  const workflow = jobs(file);
  const job = workflow[name];
  expect(job.needs).toEqual(needs);
  expect(job.if ?? "").not.toContain(`needs.${gate}.`);
  for (const consumer of consumers) expect(workflow[consumer].needs).toContain(gate);

  const [checkout, setup] = job.steps;
  expect(checkout.parallel).toEqual([
    expect.objectContaining({ run: "sudo mdutil -a -i off", "continue-on-error": true }),
    expect.objectContaining({ uses: expect.stringMatching(/^actions\/checkout@/), with: expect.objectContaining({ "persist-credentials": false }) }),
  ]);
  if (file === "release") expect(checkout.parallel[1].with.ref).toBe("${{ github.sha }}");
  expect(setup.parallel).toEqual([
    expect.objectContaining({
      uses: expect.stringMatching(/^pwrdrvr\/configure-nodejs@[a-f0-9]{40}$/),
      with: expect.objectContaining({ "dependency-cache": "none", "cache-electron": "true" }),
    }),
    expect.objectContaining({ id: "xcode", uses: "./.github/actions/select-xcode-for-actool" }),
  ]);
  for (const step of [...checkout.parallel.slice(1), ...setup.parallel]) {
    expect(step["continue-on-error"]).toBeUndefined();
  }
  for (const name of ["Test (unit)", "Retry failed unit tests"]) {
    expect(job.steps.find((step) => step.name === name)?.env.DEVELOPER_DIR).toBe("${{ steps.xcode.outputs.developer-dir }}");
  }
});

test("replay skips setup for empty manifests and only bypasses the store on macOS", () => {
  const { steps } = jobs("unit-replay").replay;
  const collect = steps.findIndex((step) => step.id === "collect");
  expect(collect).toBeGreaterThanOrEqual(0);
  const [checkout, setup, otherInstall, ripgrep, replay] = steps.slice(collect + 1);
  const pending = "steps.collect.outputs.count != '0'";
  const mac = pending + " && runner.os == 'macOS'";
  expect(checkout.parallel).toHaveLength(2);
  expect(checkout.parallel[0]).toMatchObject({ if: mac, run: "sudo mdutil -a -i off", "continue-on-error": true });
  expect(checkout.parallel[1]).toMatchObject({ if: pending, uses: expect.stringMatching(/^actions\/checkout@/) });
  const [install, xcode] = setup.parallel;
  expect(install.if).toBe(mac);
  expect(install.uses).toBe(jobs("ci")["test-macos"].steps[1].parallel[0].uses);
  expect(install.with["dependency-cache"]).toBe("none");
  expect(xcode).toMatchObject({ if: mac, id: "xcode", uses: "./.github/actions/select-xcode-for-actool" });
  for (const step of [otherInstall, ripgrep]) expect(step.if).toBe(pending + " && runner.os != 'macOS'");
  expect(otherInstall.uses).toMatch(/^pwrdrvr\/configure-nodejs@/);
  expect(otherInstall.with["dependency-cache"]).toBeUndefined();
  expect(replay).toMatchObject({ id: "replay", if: pending, env: { DEVELOPER_DIR: "${{ steps.xcode.outputs.developer-dir }}" } });
});
