#!/usr/bin/env python3
"""Read bounded evidence for a single Token Miser probe from the dev profile."""

import argparse
from collections import OrderedDict
from contextlib import closing
import json
import os
from pathlib import Path
import re
import sqlite3


RESULT_LIMIT = 6


def excerpt(value, limit):
    text = (value or {}).get("text")
    if text is None or len(text) <= limit:
        return text
    half = limit // 2
    return f"{text[:half]}\n[excerpt shortened]\n{text[-half:]}"


def diagnostic_records(path):
    for source in (Path(f"{path}.2"), Path(f"{path}.1"), path):
        try:
            diagnostics = source.open(encoding="utf-8")
        except FileNotFoundError:
            continue
        with diagnostics:
            for line in diagnostics:
                if not line.endswith("\n"):
                    break  # The app may still be appending this record.
                yield json.loads(line)


def gate_events(path, thread_id):
    recent = OrderedDict()
    for record in diagnostic_records(path):
        if record.get("threadId") != thread_id:
            continue
        for event in record.get("events", []):
            if event["kind"] != "gate":
                continue
            data = event["data"]
            delivered = data.get("delivered") or {}
            same_as_before = delivered.get("sameAsBefore", False)
            helper = data.get("helper") or {}
            key = (event["turnId"], event["sequence"])
            recent[key] = {
                "sequence": event["sequence"],
                "toolName": data.get("toolName"),
                "disposition": data.get("disposition"),
                "baselineParentTokens": data.get("baselineParentTokens"),
                "originalBytes": data.get("originalBytes"),
                "replacementBytes": data.get("replacementBytes"),
                "sameAsBefore": same_as_before,
                "delivered": excerpt(data.get("before") if same_as_before else delivered, 800),
                "summary": excerpt(data.get("summary"), 400),
                "helperModel": helper.get("model"),
                "helperEffort": helper.get("reasoningEffort"),
                "helperUsage": excerpt(helper.get("usage"), 400),
            }
            recent.move_to_end(key)
            if len(recent) > RESULT_LIMIT:
                recent.popitem(last=False)
    return list(recent.values()), "No sampled gate events found for this thread." if not recent else None


def capture_usage(path, thread_id):
    database = f"{path.resolve().as_uri()}?mode=ro"
    with closing(sqlite3.connect(database, uri=True)) as connection:
        connection.row_factory = sqlite3.Row
        rows = connection.execute(
            """
            SELECT model, reasoning_effort, input_tokens, cached_input_tokens,
                   output_tokens, reasoning_output_tokens, total_tokens,
                   total_cost_micros, currency, price_status
              FROM thread_usage_lines
             WHERE parent_thread_id = ?
               AND source_item_id LIKE 'system:token-miser-capture:%'
             ORDER BY created_at DESC, usage_line_id DESC
             LIMIT ?
            """,
            (thread_id, RESULT_LIMIT),
        )
        return [dict(row) for row in rows]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("runtime_instance_id")
    parser.add_argument("thread_id")
    args = parser.parse_args()
    if not re.fullmatch(r"[A-Za-z0-9_-]+", args.runtime_instance_id):
        parser.error("runtime_instance_id must contain only letters, digits, underscores or hyphens")

    root = Path(os.environ.get("PWRAGENT_HOME") or Path.home() / ".pwragent")
    state = root / "profiles" / "dev" / "state"
    diagnostics_path = state / "token-miser" / "diagnostics" / f"{args.runtime_instance_id}.jsonl"
    evidence = {"limitPerSource": RESULT_LIMIT}
    try:
        evidence["gateEvents"], evidence["diagnosticNote"] = gate_events(diagnostics_path, args.thread_id)
        evidence["captureUsage"] = capture_usage(state / "state.db", args.thread_id)
    except (OSError, ValueError, sqlite3.Error) as error:
        parser.exit(1, f"Could not read dev profile evidence: {error}\n")
    print(json.dumps(evidence, indent=2, ensure_ascii=False))


if __name__ == "__main__":
    main()
