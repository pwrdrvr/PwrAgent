"""Independent DetCBOR producer. No TypeScript, schema export or expected JSON as input."""
from hashlib import sha256
import json
from pathlib import Path


def head(major, n):
    if n < 24:
        return bytes([major + n])
    for index, size in enumerate((1, 2, 4, 8)):
        if n < 1 << (8 * size):
            return bytes([major + 24 + index]) + n.to_bytes(size, "big")
    raise ValueError(n)


def encode(value):
    if value is True:
        return b"\xf5"
    if isinstance(value, int):
        return head(0, value)
    if isinstance(value, str):
        data = value.encode()
        return head(96, len(data)) + data
    if isinstance(value, bytes):
        return head(64, len(value)) + value
    if isinstance(value, list):
        return head(128, len(value)) + b"".join(map(encode, value))
    return head(160, len(value)) + b"".join(encode(k) + encode(value[k]) for k in sorted(value))


def row(*values):
    return {i: value for i, value in enumerate(values, 1) if value is not None}


def dispatch(tag, target, body, scope=None):
    if tag == "turn.start" and target.get(4) is True:
        # Reconstruct this example's empty file and leading text after redemption.
        thread = {"threadId": target[1], "backend": target[2]}
        ref = body[2][0]
        submission = {
            "version": 1, "createdAt": 1, "operation": "startTurn",
            "destination": {"instanceId": "o", **thread},
            "request": {**thread, "input": [
                {"type": "text", "text": body[1]},
                {"type": "file", "name": ref[4], "mimeType": ref[5], "data": ""},
            ]},
        }
        payload = json.dumps(submission, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode()
    else:
        payload = encode({1: tag, 2: "o", 6: target, 7: body})
    digest = sha256(payload).digest()
    return row(tag, "o", "r", 1, digest, target, body, scope)


def cases():
    zero, token = bytes(32), bytes(16)
    thread, snap = row("t", "codex"), row(7, 9)
    scope = "phone:device-k"
    file = row(sha256(b"").digest(), 0, "notes.txt", "text/plain")
    ref = row("f", *file.values(), "o", 900, "threadFile")
    start = dispatch("turn.start", thread, row("Go", [ref], "queue"), scope)
    project = row("project", "p")
    item = row("i", "assistant", "a", "codex", 0)
    header = encode({4: "i", 5: "assistant", 6: "", 12: "message", 13: "final", 14: {2: "turn"}})
    entry = row("i", "tool", "", "desktop", 1 << 31, len(header).to_bytes(4, "big") + header)
    git = row("d", "/d", None, None, None, 0, 0, 0, 1, 2, token)
    sub = row(1, "git", row("d"), snap)
    delta = row(4, zero, row(7, 1), zero, token, [[1, 0]], None, 0xffffffff)
    target = {**thread, 4: True}
    body = {1: "Go", 2: [{**ref, 8: "turnInput"}], 3: "queue", 22: row(0, ["file"])}
    peer = row("p", "Peer", 424, row(2, 4), 1, row("dual", "connected", ["turn_control"]))
    events = [row("o", "questions", thread), row("o", "seen")]
    batch = row(1, 9, 10, events, None, 7)
    init = row(3, zero, zero, 256, {1: 1, 2: 2, 10: 1, 11: 1}, 64)
    positive = {
        "ClientInit": init,
        "SESSION_ROLE.client": row(1, 0),
        "collection.Delta": delta,
        "collection.Delta.zero": {**delta, 8: 0},
        "collection.RangeUnchanged": row(2, zero, snap, zero, None, None, b"\x09"),
        "thread.describe": row(thread, True),
        "thread.detail": row(thread, {1: "t", 6: 0, 7: [], 8: {}}, snap),
        "thread.history": row(thread, 10, "z"),
        "thread.history.interiorGap": row([row("turn", [item, {**item, 5: 10}], 1)], None, b"\x03", snap),
        "thread.history.gapRequest": row(thread, 1, None, b"\x03"),
        "command.dispatch.turn.start": start,
        "command.receipt": row("turn.start", "o", "r", thread, scope),
        "command.receipt.uncertain": row("r", "o", start[5], "uncertain", 2, 3, 604800002, "q",
                                         None, None, "turn.start", thread, snap),
        "command.dispatch.turn.steer": dispatch("turn.steer", thread, {1: "Stop", 3: "turn", 4: "none"}, scope),
        "command.dispatch.git.squashMerge": dispatch("git.squashMerge", row("p/r", 7), row("h", "b", "squash"), scope),
        "command.dispatch.pty.open": dispatch("pty.open", row("o"), row(80, 24), scope),
        "resource.prepare": row("upload", *file.values(), 900, "threadFile", row("thread", thread)),
        "resource.prepare.project": row("download", "filePull", project, row("notes.txt")),
        "search.content.project": row(project, "q", 1),
        "search.content.thread": row(row("thread", row("project", "p")), "q", 1),
        "resource.commit": row(ref),
        "ResourceRef": ref,
        "events.subscribe": sub,
        "events.subscribe.resume": {**sub, 4: row(7, 10)},
        "events.subscribe.ack": row(1, row(7, 10)),
        "events.subscribe.snapshot": row(git, snap),
        "events.subscribe.update": row(1, 9, 10, [git], None, 7),
        "events.subscribe.gap": row(1, 11, 12, [git], None, 7),
        "events.subscribe.reset": row(1, row(8, 10), 0x401),
        "domain.read.git.status": row("git.status", row("d")),
        "command.dispatch.thread.rename": dispatch("thread.rename", thread, row("Résumé", "Old")),
        "command.dispatch.files": dispatch("turn.start", target, body),
        "command.receipt.files": row("turn.start", "o", "r", target),
        "thread.history.desktop": {1: thread, 2: 1, 5: True},
        "thread.history.window": {1: [row("turn", [entry, {**item, 4: "message"}])], 4: snap},
        "directory.delta": row(7, 9, 10, [peer], ["old"]),
        "operator.batch": batch,
    }
    for backend in ("codex", "claude"):
        key = row("t", backend)
        positive["collection.read." + backend] = {1: 1, 2: row("exact", "compact", key), 5: key}
    negative = {
        "missingNative": (0x102, {**init, 4: 168}),
        "unknownKey": (0x101, row(1, 0, 0)),
        "duplicateKey": (0x101, bytes.fromhex("a3010101010200")),
        "unsupportedScope": (0x404, {1: 1, 2: row("bogus", "compact", thread), 5: thread}),
        "scalarCursor": (0x404, row(1, 10)),
        "overflow": (0x404, {**delta, 8: 1 << 32}),
        "clientReceive": (0x101, row(1, 1)),
        "unknownDeltaOp": (0x404, {**delta, 6: [[3, 0]]}),
        "unknownLastEvent": (0x404, {**batch, 4: [events[0], row("o", "nope")]}),
        "malformedLastEvent": (0x404, {**batch, 4: [events[0], {2: "seen"}]}),
        "unknownFileKind": (0x404, {**positive["command.dispatch.files"], 7: {**body, 22: row(0, ["fake"])}}),
        "forbiddenDirection": (0x202, row(thread, True)),
        "missingGrant": (0x202, row(thread, True)),
    }
    return positive, negative


def verify():
    path = Path(__file__).resolve().parents[2] / "shared/src/contracts/pwf3-golden-vectors.json"
    fixture = json.loads(path.read_text(encoding="utf8"))
    positive, negative = cases()
    for group, expected in (("positive", positive), ("negative", negative)):
        for case in fixture[group]:
            name = case["name"]
            value = expected.pop(name)
            if group == "negative":
                code, value = value
                if case["error"] != code:
                    raise ValueError(name)
            data = value if isinstance(value, bytes) else encode(value)
            if case["hex"] != data.hex():
                raise ValueError(name)
        if expected:
            raise ValueError(expected.keys())
    print("Verified PWF3 application bytes", len(fixture["positive"]), len(fixture["negative"]))


if __name__ == "__main__":
    verify()
