"""Independent PWF3 oracle. Requires Python 3 and OpenSSL 3+ for Ed25519."""
from hashlib import sha256
from pathlib import Path
from struct import pack
from subprocess import run
from tempfile import TemporaryDirectory


def digest(data):
    return sha256(data).digest()


def frame(lane, kind, stream, payload, flags=0):
    return pack(">4sBBBBII", b"PWF3", 3, lane, flags, kind, stream, len(payload)) + payload


def u64(n):
    return pack(">Q", n)


def lp(data):
    return pack(">H", len(data)) + data


def expected():
    rev = digest(b"pwf3-page-0")
    yield "1", frame(1, 3, 0, b"\xa1\x01\x1b" + u64(1700000000000))
    yield "2", frame(1, 5, 0, b"\xa2\x01\x19\x04\x02\x02\x66budget")
    yield "3", frame(2, 4, 7, b"\xa1\x01\x19\x01\x05")
    yield "4", frame(4, 1, 42, b"ls -la\n")
    yield "5", frame(5, 2, 99, u64(0) + bytes.fromhex("deadbeef"), 1)
    yield "6", frame(2, 2, 12, b"\xa2\x01\x01\x02\x58\x20" + rev, 1)
    transcript = (b"PWF3-transcript-v3\0\x03" + b"\x11"*32 + b"\x33"*32
                  + u64(31) + b"\x22"*32 + b"\x44"*32 + u64(15))
    yield "7.hash", digest(transcript)
    pk = bytes.fromhex("d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a")
    host = lp(b"peer-host-01")
    ad = b"PWF3-cpace-ad-host-v3\0" + host + lp(b"Mac Studio") + pk + u64(63)
    yield "8", ad
    yield "8.hash", digest(ad)
    sas = digest(b"PWF3-pair-sas-v3\0\x03" + host + lp(b"peer-viewer-01")
                 + pk + b"\x55"*32 + b"\x77"*32 + b"\x66"*32 + u64(15))
    if int.from_bytes(sas[:4], "big") % 1000000 != 560607:
        raise ValueError("SAS mismatch")
    yield "9", sas
    for lane in range(1, 6):
        for kind in range(1, 11 if lane == 1 else 6):
            yield f"frame.{lane}.{kind}", frame(lane, kind, 0 if lane in (1, 3) else 1,
                                                b"\xa0" if lane <= 3 else b"")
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
    with TemporaryDirectory() as folder:
        root = Path(folder)
        (root / "pk").write_bytes(bytes.fromhex("302a300506032b6570032100") + dict(expected())["8"][-40:-8])
        (root / "msg").write_bytes(b"PWF3-handshake-server-v3\0" + dict(expected())["7.hash"])
        (root / "sig").write_bytes(entries.pop("7.signature"))
        run(["openssl", "pkeyutl", "-verify", "-rawin", "-pubin", "-keyform", "DER",
             "-inkey", "pk", "-sigfile", "sig", "-in", "msg"], cwd=root, check=True)
    if entries:
        raise ValueError(entries.keys())
    print("Verified all PWF3 vectors")


if __name__ == "__main__":
    verify()
