import { useState } from "react";
import type { FactoryPolicy } from "@pwragent/shared/factory-autopilot";
import { Select } from "../../components/Select";
import { copyText } from "../../lib/copy-text";

type Verify = FactoryPolicy["verify"];

export function verifyEnvironmentLabel(verify?: Verify) {
  if (!verify) return "Not reported";
  if (verify.environmentError) return "Needs attention";
  if (!verify.environment) return verify.availableEnvironments ? "Owner tools" : "Not reported";
  return verify.environmentName && verify.environmentName !== verify.environment
    ? verify.environmentName + " · " + verify.environment + ".toml" : verify.environment + ".toml";
}

function description(verify: Verify, branch: string, commit: string) {
  switch (verify.environmentError) {
    case "invalid": return "Set environment once, under verify, to a file name without .toml.";
    case "missing": return verify.environment + ".toml is missing on " + branch + ".";
    case "unreadable": return "Choose a regular TOML file up to 128 KiB on " + branch + ".";
    case "no_setup": return verify.environment + ".toml has no setup script for this machine.";
  }
  if (verify.environment) return "Verify runs setup once from " + branch + " at " + commit + " before running checks.";
  if (!verify.availableEnvironments) return "Update the owner to report the Verify environment.";
  return "Verify uses the tools installed on the owner.";
}

// Draft only a repository edit. Choosing a snippet never switches the
// running project's toolchain or writes to the worktree.
function EnvironmentSnippet({ verify, branch, found }: { verify: Verify; branch: string; found: boolean }) {
  const [selected, select] = useState("");
  const [feedback, report] = useState("");
  const ids = verify.availableEnvironments?.filter(id => id !== verify.environment);
  if (!ids?.length) return null;
  const id = ids.includes(selected) ? selected : ids[0]!;
  const line = "  environment: " + JSON.stringify(id);
  const block = "verify:\n" + line;
  const yaml = !found ? "---\n" + block + "\n---\n" : verify.hasVerifyBlock ? line : block;
  const instruction = !found ? "Create .pwragent/FACTORY.md with this frontmatter"
    : verify.hasVerifyBlock && (verify.environment || verify.environmentError) ? "Replace the environment line under verify in .pwragent/FACTORY.md"
      : verify.hasVerifyBlock ? "Add this line under verify in .pwragent/FACTORY.md"
        : "Add this block to the frontmatter in .pwragent/FACTORY.md";
  return (
    <details>
      <summary>{verify.environment ? "Change environment" : "Use a Codex environment"}</summary>
      <div className="factory-ap-field">
        <span className="factory-ap-help">
          {instruction} on {branch}.
          {" "}Setup comes from <code>.codex/environments/{id}.toml</code>.
        </span>
        {ids.length > 1 && <Select aria-label="Environment for YAML" value={id}
          options={ids.map(value => ({ value, label: value + ".toml" }))}
          onChange={value => { select(value); report(""); }} />}
        <div className="factory-ap-field__head">
          <code>{yaml}</code>
          <button type="button" className="button button--secondary"
            onClick={() => void copyText(yaml).then(() => report("Copied"), () => report("Copy the YAML manually."))}>
            Copy YAML
          </button>
        </div>
        {feedback && <span role="status" className="factory-ap-help">{feedback}</span>}
      </div>
    </details>
  );
}

export function FactoryVerifyEnvironment({ policy, pending }: {
  policy?: Pick<FactoryPolicy, "source" | "verify">; pending?: boolean;
}) {
  const branch = policy?.source.ref.replace(/^refs\/(?:heads|remotes\/[^/]+)\//, "") ?? "";
  const commit = policy?.source.commitOid ?? "";
  const verify = commit && !/^0+$/.test(commit) ? policy?.verify : undefined;
  return (
    <section id="factory-ap-sec-verify" className="factory-ap-field factory-verify-environment" aria-label="Verify environment">
      <div className="factory-ap-field__head">
        <span className="factory-ap-field__label">Verify environment</span>
        {verify?.environment && !verify.environmentError && <span className="factory-ap-source-pill" data-source="repo">Repository</span>}
      </div>
      <span className={verify?.environmentError ? "factory-ap-policy-warnings__label" : undefined}>{verify ? verifyEnvironmentLabel(verify) : pending ? "Checking…" : "Could not check"}</span>
      <span className="factory-ap-help">
        {verify?.environmentError && "Verify is on hold. "}
        {verify ? description(verify, branch, commit.slice(0, 8)) : !pending && "Refresh to check the default branch."}
        {verify?.environmentError && " Fix the selection on " + branch + "."}
        {verify?.environment && !verify.environmentError && <> Remove <code>verify.environment</code> to use owner tools.</>}
        {verify?.availableEnvironments?.length === 0 && !verify.environment &&
          <> Add a setup file under <code>.codex/environments/</code> on {branch} to use a project environment.</>}
      </span>
      {verify && <EnvironmentSnippet key={policy?.source.commitOid} verify={verify} branch={branch} found={Boolean(policy?.source.found)} />}
    </section>
  );
}
