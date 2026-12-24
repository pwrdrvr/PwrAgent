"""Independent Python 3 oracle for PWF3 frames 1–6 and codec matrices."""
from hashlib import sha256
from pathlib import Path
from struct import pack


def frame(lane, kind, stream, payload, flags=0):
    return pack(">4sBBBBII", b"PWF3", 3, lane, flags, kind, stream, len(payload)) + payload


def u64(n):
    return pack(">Q", n)


def expected():
    rev = sha256(b"pwf3-page-0").digest()
    yield "1", frame(1, 3, 0, b"\xa1\x01\x1b" + u64(1700000000000))
    yield "2", frame(1, 5, 0, b"\xa3\x01\x19\x04\x02\x02\xf4\x05\x66budget")
    yield "3", frame(2, 4, 7, b"\xa1\x01\x19\x01\x05")
    yield "4", frame(4, 1, 42, b"ls -la\n")
    yield "5", frame(5, 2, 99, u64(0) + bytes.fromhex("deadbeef"), 1)
    yield "6", frame(2, 2, 12, b"\xa1\x01\xa3\x01\x01\x02\x58\x20" + rev + b"\x03\xa2\x01\x07\x02\x00", 1)
    yield "6.scalar", frame(2, 2, 12, b"\xa1\x01\xa3\x01\x01\x02\x58\x20" + rev + b"\x03\x00", 1)
    for lane in range(1, 6):
        for kind in range(1, 13 if lane == 1 else 8 if lane == 4 else 6):
            payload = b"\xa0" if lane <= 3 else b""
            if lane == 4 and kind == 7:
                payload = bytes.fromhex("a201010280")  # CONNECT: empty offer directory
            if lane == 1 and kind == 11:
                payload = bytes.fromhex("a201010200")
            if lane == 1 and kind == 12:
                payload = bytes.fromhex("a201010242dead")  # CARRIER_SIGNAL: attempt 1
            if lane == 1 and kind in (1, 2):
                payload = (bytes.fromhex("a70103026170035820") + bytes(32)
                           + bytes.fromhex("041901a805a101010601075840") + bytes(64))
            yield f"frame.{lane}.{kind}", frame(lane, kind, 0 if lane in (1, 3) else 1,
                                                payload)
    for group, count in enumerate([6, 5, 4, 6, 4], 1):
        for low in range(1, count + 1):
            code = 256 * group + low
            retry = code in (260, 516, 769, 770, 772, 1025, 1030, 1281, 1282, 1283)
            yield f"error.{code}", pack(">BBBHBB", 162, 1, 25, code, 2, 245 if retry else 244)
    for tag, size in enumerate([3, 4, 6, 6], 1):
        payload = bytes([160 + size, 1, tag, 2, 88, 32]) + rev + b"\x03\x00"
        if tag >= 2:
            payload += b"\x04\x58\x20" + rev
        if tag >= 3:
            payload += b"\x05\x50" + bytes(16) + b"\x06\x80"
        yield f"response.{tag}", payload


def verify():
    entries = {}
    for line in Path(__file__).with_name("pwf3-vectors.hex").read_text().splitlines():
        name, data = line.split()
        if name in entries:
            raise ValueError(name)
        entries[name] = bytes.fromhex(data)
    for name, data in expected():
        if entries.pop(name) != data:
            raise ValueError(name)
    if entries:
        raise ValueError(entries.keys())
    print("Verified all PWF3 frame and codec vectors")


if __name__ == "__main__":
    verify()
