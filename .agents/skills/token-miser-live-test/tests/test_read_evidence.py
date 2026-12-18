"""Regression tests for the Token Miser evidence reader."""

import json
from pathlib import Path
import runpy
from tempfile import TemporaryDirectory
import unittest


SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "read-evidence.py"
gate_events = runpy.run_path(str(SCRIPT))["gate_events"]


def write_record(path, sequences):
    events = [
        {"kind": "gate", "sequence": n, "turnId": "turn", "data": {}}
        for n in sequences
    ]
    path.write_text(json.dumps({"threadId": "probe", "events": events}) + "\n", encoding="utf-8")


class DiagnosticsRotationTest(unittest.TestCase):
    def test_keeps_retained_events_in_order_with_one_limit_and_no_duplicates(self):
        with TemporaryDirectory() as directory:
            active = Path(directory) / "runtime.jsonl"
            write_record(active.with_suffix(".jsonl.2"), [1, 2, 3])
            write_record(active.with_suffix(".jsonl.1"), [3, 4, 5])
            write_record(active, [5, 6, 7, 8])

            events, note = gate_events(active, "probe")

            self.assertEqual([event["sequence"] for event in events], [3, 4, 5, 6, 7, 8])
            self.assertIsNone(note)

    def test_reads_retained_records_between_rotation_and_append(self):
        with TemporaryDirectory() as directory:
            active = Path(directory) / "runtime.jsonl"
            write_record(active.with_suffix(".jsonl.1"), [1])

            events, note = gate_events(active, "probe")

            self.assertEqual([event["sequence"] for event in events], [1])
            self.assertIsNone(note)


if __name__ == "__main__":
    unittest.main()
