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
    case "invalid": return "Use a file name without .toml for verify.environment.";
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
function EnvironmentSnippet({ verify, branch }: { verify: Verify; branch: string }) {
  const [selected, select] = useState("");
  const [feedback, report] = useState("");
  const ids = verify.availableEnvironments?.filter(id => id !== verify.environment);
  if (!ids?.length) return null;
  const id = ids.includes(selected) ? selected : ids[0]!;
  const line = "  environment: " + JSON.stringify(id);
  return (
    <details>
      <summary>{verify.environment ? "Change environment" : "Use a Codex environment"}</summary>
      <div className="factory-ap-field">
        <span className="factory-ap-help">
          Set this under <code>verify</code> in <code>.pwragent/FACTORY.md</code> on {branch}.
          {" "}Setup comes from <code>.codex/environments/{id}.toml</code>.
        </span>
        {ids.length > 1 && <Select aria-label="Environment for YAML" value={id}
          options={ids.map(value => ({ value, label: value + ".toml" }))}
          onChange={value => { select(value); report(""); }} />}
        <div className="factory-ap-field__head">
          <code>{line}</code>
          <button type="button" className="button button--secondary"
            onClick={() => void copyText(line).then(() => report("Copied"), () => report("Copy the line manually."))}>
            Copy line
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
        {verify?.environment && <span className="factory-ap-source-pill" data-source="repo">Repository</span>}
      </div>
      <span>{verify ? verifyEnvironmentLabel(verify) : pending ? "Checking…" : "Could not check"}</span>
      <span className="factory-ap-help">
        {verify ? description(verify, branch, commit.slice(0, 8)) : !pending && "Refresh to check the default branch."}
        {verify?.environmentError && " Verify is on hold. Fix the selection on " + branch + "."}
        {verify?.environment && !verify.environmentError && <> Remove <code>verify.environment</code> to use owner tools.</>}
        {verify?.availableEnvironments?.length === 0 && !verify.environment &&
          <> Add a setup file under <code>.codex/environments/</code> on {branch} to use a project environment.</>}
      </span>
      {verify && <EnvironmentSnippet key={policy?.source.commitOid} verify={verify} branch={branch} />}
    </section>
  );
}
