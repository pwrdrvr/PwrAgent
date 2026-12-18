"""Replay one private prompt from stdin. Redirect the JSONL stream to a private file."""

import argparse
import json
from pathlib import Path
import shutil
import subprocess


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("arm", choices=["baseline", "optional", "guided"])
    parser.add_argument("snapshot", type=Path)
    parser.add_argument("--model", default="claude-sonnet-5-5")
    args = parser.parse_args()
    snapshot = args.snapshot.resolve(strict=True)
    if not snapshot.is_dir():
        parser.error("snapshot must be a source directory")

    tools = ["Read", "Grep", "Glob", "ToolSearch"]
    allowed = tools.copy()
    servers = {}
    prompt = (
        "Answer the operator in one turn using the supplied source snapshot. "
        "Use available read-only tools to ground your answer in specific source paths and line numbers. "
        "Inspect only the snapshot. Answer the question and identify any appropriate follow-up; "
        "do not mutate external systems."
    )
    if args.arm != "baseline":
        node = shutil.which("node")
        if not node:
            parser.error("node must be on PATH")
        repo = Path(__file__).resolve().parents[2]
        adapter = repo / "apps/desktop/scripts/benchmark-file-outline-mcp.mjs"
        servers["nav"] = {"command": node, "args": [str(adapter), str(snapshot)]}
        allowed.append("mcp__nav__file_outline")
    if args.arm == "guided":
        prompt += (
            " Once you locate a relevant JavaScript or TypeScript file, "
            "use file_outline to choose a source range before answering."
        )

    result = subprocess.run([
        "claude", "-p", "--model", args.model, "--effort", "medium",
        "--no-session-persistence", "--strict-mcp-config",
        "--mcp-config", json.dumps({"mcpServers": servers}), "--setting-sources", "",
        "--permission-mode", "dontAsk", "--tools", ",".join(tools),
        "--allowedTools", ",".join(allowed), "--verbose", "--output-format", "stream-json",
        "--max-budget-usd", "2", "--system-prompt", prompt,
    ], cwd=snapshot, timeout=420)
    return result.returncode


if __name__ == "__main__":
    raise SystemExit(main())
