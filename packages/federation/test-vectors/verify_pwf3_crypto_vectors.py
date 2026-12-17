"""Independent 100% pure Python 3 stdlib oracle for PWF3 crypto & pairing vectors.

Verifies cross-implementation byte-for-byte agreement between TypeScript
(`packages/federation/src/pwf3-crypto/*`) and an independent pure-Python
implementation (RFC 7748 X25519, RFC 8032 Ed25519, FIPS 197 AES-256 +
NIST SP 800-38D GCM, RFC 5869 HKDF-SHA256, RFC 8949 §4.2 Deterministic CBOR,
draft-irtf-cfrg-cpace-17 CPace255) with ZERO external packages or CLI binaries:
  - Vector 7: SIGMA-I 1-RTT full transcript (authenticating offered & selected
              profiles and scopes), HKDF-SHA256 key schedule, Ed25519 mutual
              signatures, 1-indexed Deterministic CBOR payloads, and AES-256-GCM
              encrypted ServerAuthPayload / ClientAuthPayload.
  - Vector 8: CPace255 (draft-irtf-cfrg-cpace-17) Appendix B.1.1 generator,
              PWF3 AD_host / AD_viewer / CI, generator G, X25519 shares & K,
              ISK, role-separated Ed25519 confirmation signatures, confirmation
              key, and enrollment key.
  - Vector 9: Nearby Commit-Reveal SAS commitment, full-transcript digest,
              6-digit display code, and normative 4-word phonetic mnemonic.
  - Vector 10: Dormer-style AES-256-GCM record cipher (epoch 0 & epoch 1 HKDF
              rekey) and counter/epoch AAD binding.
"""
from hashlib import sha256, sha512
import hmac
from pathlib import Path
from struct import pack
import sys

# RFC 8032 Ed25519 test vector seeds 1 (host) and 2 (viewer)
HOST_ED25519_SEED = bytes.fromhex(
    "9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60"
)
HOST_ED25519_PK = bytes.fromhex(
    "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a"
)
VIEWER_ED25519_SEED = bytes.fromhex(
    "4ccd089b28ff96da9db6c346ec114e0f5b8a319f35aba624da8cf6ed4fb8a6fb"
)
VIEWER_ED25519_PK = bytes.fromhex(
    "3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c"
)

SAS_SYLLABLES = [
    "ba", "ce", "di", "fo", "gu", "ha", "je", "ki",
    "lo", "mu", "na", "pe", "ri", "so", "tu", "va",
]

# --- Pure Python RFC 7748 X25519 ---
P25519 = (1 << 255) - 19


def x25519(scalar_bytes: bytes, u_bytes: bytes) -> bytes:
    assert len(scalar_bytes) == 32 and len(u_bytes) == 32
    k_arr = bytearray(scalar_bytes)
    k_arr[0] &= 248
    k_arr[31] &= 127
    k_arr[31] |= 64
    k = int.from_bytes(k_arr, "little")
    u_arr = bytearray(u_bytes)
    u_arr[31] &= 127
    u = int.from_bytes(u_arr, "little") % P25519

    x_1 = u
    x_2, z_2 = 1, 0
    x_3, z_3 = u, 1
    swap = 0
    for t in range(254, -1, -1):
        k_t = (k >> t) & 1
        swap ^= k_t
        if swap:
            x_2, x_3 = x_3, x_2
            z_2, z_3 = z_3, z_2
        swap = k_t
        a = (x_2 + z_2) % P25519
        aa = (a * a) % P25519
        b = (x_2 - z_2) % P25519
        bb = (b * b) % P25519
        e = (aa - bb) % P25519
        c = (x_3 + z_3) % P25519
        d = (x_3 - z_3) % P25519
        da = (d * a) % P25519
        cb = (c * b) % P25519
        x_3 = pow(da + cb, 2, P25519)
        z_3 = (x_1 * pow(da - cb, 2, P25519)) % P25519
        x_2 = (aa * bb) % P25519
        z_2 = (e * (aa + 121665 * e)) % P25519
    if swap:
        x_2, x_3 = x_3, x_2
        z_2, z_3 = z_3, z_2
    return ((x_2 * pow(z_2, P25519 - 2, P25519)) % P25519).to_bytes(32, "little")


# --- Pure Python RFC 8032 Ed25519 ---
ED_L = (1 << 252) + 27742317777372353535851937790883648493
ED_D = (-121665 * pow(121666, P25519 - 2, P25519)) % P25519
ED_I = pow(2, (P25519 - 1) // 4, P25519)


def _ed_recover_x(y: int, sign: int) -> int:
    x2 = ((y * y - 1) * pow(ED_D * y * y + 1, P25519 - 2, P25519)) % P25519
    if x2 == 0:
        if sign:
            raise ValueError("Invalid Ed25519 point")
        return 0
    x = pow(x2, (P25519 + 3) // 8, P25519)
    if (x * x - x2) % P25519 != 0:
        x = (x * ED_I) % P25519
    if (x * x - x2) % P25519 != 0:
        raise ValueError("Invalid Ed25519 point")
    if (x & 1) != sign:
        x = P25519 - x
    return x


ED_BY = (4 * pow(5, P25519 - 2, P25519)) % P25519
ED_BX = _ed_recover_x(ED_BY, 0)
ED_G = (ED_BX, ED_BY, 1, (ED_BX * ED_BY) % P25519)


def _ed_add(p: tuple[int, int, int, int], q: tuple[int, int, int, int]) -> tuple[int, int, int, int]:
    x1, y1, z1, t1 = p
    x2, y2, z2, t2 = q
    a = ((y1 - x1) * (y2 - x2)) % P25519
    b = ((y1 + x1) * (y2 + x2)) % P25519
    c = (2 * t1 * t2 * ED_D) % P25519
    d = (2 * z1 * z2) % P25519
    e, f, g, h = (b - a) % P25519, (d - c) % P25519, (d + c) % P25519, (b + a) % P25519
    return ((e * f) % P25519, (g * h) % P25519, (f * g) % P25519, (e * h) % P25519)


def _ed_mul(s: int, pt: tuple[int, int, int, int]) -> tuple[int, int, int, int]:
    r = (0, 1, 1, 0)
    cur = pt
    while s > 0:
        if s & 1:
            r = _ed_add(r, cur)
        cur = _ed_add(cur, cur)
        s >>= 1
    return r


def _ed_encode(pt: tuple[int, int, int, int]) -> bytes:
    x, y, z, _ = pt
    zi = pow(z, P25519 - 2, P25519)
    px = (x * zi) % P25519
    py = (y * zi) % P25519
    return (py | ((px & 1) << 255)).to_bytes(32, "little")


def _ed_decode(b: bytes) -> tuple[int, int, int, int]:
    y = int.from_bytes(b, "little")
    sign = y >> 255
    y &= (1 << 255) - 1
    if y >= P25519:
        raise ValueError("Invalid Ed25519 encoding")
    x = _ed_recover_x(y, sign)
    return (x, y, 1, (x * y) % P25519)


def ed25519_sign(seed: bytes, msg: bytes) -> bytes:
    h = sha512(seed).digest()
    a_bytes = bytearray(h[:32])
    a_bytes[0] &= 248
    a_bytes[31] &= 127
    a_bytes[31] |= 64
    s = int.from_bytes(a_bytes, "little")
    prefix = h[32:]
    pk = _ed_encode(_ed_mul(s, ED_G))
    r = int.from_bytes(sha512(prefix + msg).digest(), "little") % ED_L
    r_enc = _ed_encode(_ed_mul(r, ED_G))
    k = int.from_bytes(sha512(r_enc + pk + msg).digest(), "little") % ED_L
    s_sig = (r + k * s) % ED_L
    return r_enc + s_sig.to_bytes(32, "little")


def ed25519_verify(pk: bytes, msg: bytes, sig: bytes) -> None:
    assert len(pk) == 32 and len(sig) == 64
    a_pt = _ed_decode(pk)
    r_pt = _ed_decode(sig[:32])
    s = int.from_bytes(sig[32:], "little")
    if s >= ED_L:
        raise ValueError("Invalid Ed25519 scalar")
    k = int.from_bytes(sha512(sig[:32] + pk + msg).digest(), "little") % ED_L
    if _ed_encode(_ed_mul(s, ED_G)) != _ed_encode(_ed_add(r_pt, _ed_mul(k, a_pt))):
        raise ValueError("Ed25519 verification failed")


# --- Pure Python FIPS 197 AES-256 + NIST SP 800-38D GCM ---
AES_SBOX = bytes([
    0x63, 0x7c, 0x77, 0x7b, 0xf2, 0x6b, 0x6f, 0xc5, 0x30, 0x01, 0x67, 0x2b, 0xfe, 0xd7, 0xab, 0x76,
    0xca, 0x82, 0xc9, 0x7d, 0xfa, 0x59, 0x47, 0xf0, 0xad, 0xd4, 0xa2, 0xaf, 0x9c, 0xa4, 0x72, 0xc0,
    0xb7, 0xfd, 0x93, 0x26, 0x36, 0x3f, 0xf7, 0xcc, 0x34, 0xa5, 0xe5, 0xf1, 0x71, 0xd8, 0x31, 0x15,
    0x04, 0xc7, 0x23, 0xc3, 0x18, 0x96, 0x05, 0x9a, 0x07, 0x12, 0x80, 0xe2, 0xeb, 0x27, 0xb2, 0x75,
    0x09, 0x83, 0x2c, 0x1a, 0x1b, 0x6e, 0x5a, 0xa0, 0x52, 0x3b, 0xd6, 0xb3, 0x29, 0xe3, 0x2f, 0x84,
    0x53, 0xd1, 0x00, 0xed, 0x20, 0xfc, 0xb1, 0x5b, 0x6a, 0xcb, 0xbe, 0x39, 0x4a, 0x4c, 0x58, 0xcf,
    0xd0, 0xef, 0xaa, 0xfb, 0x43, 0x4d, 0x33, 0x85, 0x45, 0xf9, 0x02, 0x7f, 0x50, 0x3c, 0x9f, 0xa8,
    0x51, 0xa3, 0x40, 0x8f, 0x92, 0x9d, 0x38, 0xf5, 0xbc, 0xb6, 0xda, 0x21, 0x10, 0xff, 0xf3, 0xd2,
    0xcd, 0x0c, 0x13, 0xec, 0x5f, 0x97, 0x44, 0x17, 0xc4, 0xa7, 0x7e, 0x3d, 0x64, 0x5d, 0x19, 0x73,
    0x60, 0x81, 0x4f, 0xdc, 0x22, 0x2a, 0x90, 0x88, 0x46, 0xee, 0xb8, 0x14, 0xde, 0x5e, 0x0b, 0xdb,
    0xe0, 0x32, 0x3a, 0x0a, 0x49, 0x06, 0x24, 0x5c, 0xc2, 0xd3, 0xac, 0x62, 0x91, 0x95, 0xe4, 0x79,
    0xe7, 0xc8, 0x37, 0x6d, 0x8d, 0xd5, 0x4e, 0xa9, 0x6c, 0x56, 0xf4, 0xea, 0x65, 0x7a, 0xae, 0x08,
    0xba, 0x78, 0x25, 0x2e, 0x1c, 0xa6, 0xb4, 0xc6, 0xe8, 0xdd, 0x74, 0x1f, 0x4b, 0xbd, 0x8b, 0x8a,
    0x70, 0x3e, 0xb5, 0x66, 0x48, 0x03, 0xf6, 0x0e, 0x61, 0x35, 0x57, 0xb9, 0x86, 0xc1, 0x1d, 0x9e,
    0xe1, 0xf8, 0x98, 0x11, 0x69, 0xd9, 0x8e, 0x94, 0x9b, 0x1e, 0x87, 0xe9, 0xce, 0x55, 0x28, 0xdf,
    0x8c, 0xa1, 0x89, 0x0d, 0xbf, 0xe6, 0x42, 0x68, 0x41, 0x99, 0x2d, 0x0f, 0xb0, 0x54, 0xbb, 0x16,
])
AES_RCON = [0x01, 0x02, 0x04, 0x08, 0x10, 0x20, 0x40]


def _xtime(a: int) -> int:
    return ((a << 1) ^ 0x1B) & 0xFF if (a & 0x80) else (a << 1)


def _aes256_expand_key(key: bytes) -> list[bytes]:
    assert len(key) == 32
    w = [list(key[i:i + 4]) for i in range(0, 32, 4)]
    for i in range(8, 60):
        t = list(w[i - 1])
        if i % 8 == 0:
            t = [AES_SBOX[t[1]] ^ AES_RCON[i // 8 - 1], AES_SBOX[t[2]], AES_SBOX[t[3]], AES_SBOX[t[0]]]
        elif i % 8 == 4:
            t = [AES_SBOX[b] for b in t]
        w.append([a ^ b for a, b in zip(w[i - 8], t)])
    return [bytes(sum(w[r * 4:(r + 1) * 4], [])) for r in range(15)]


def _aes256_encrypt_block(rk: list[bytes], block: bytes) -> bytes:
    s = [a ^ b for a, b in zip(block, rk[0])]
    for r in range(1, 15):
        s = [AES_SBOX[b] for b in s]
        # ShiftRows (column-major state)
        s = [
            s[0], s[5], s[10], s[15],
            s[4], s[9], s[14], s[3],
            s[8], s[13], s[2], s[7],
            s[12], s[1], s[6], s[11],
        ]
        if r < 14:
            for c in range(0, 16, 4):
                a0, a1, a2, a3 = s[c], s[c + 1], s[c + 2], s[c + 3]
                t = a0 ^ a1 ^ a2 ^ a3
                s[c] ^= t ^ _xtime(a0 ^ a1)
                s[c + 1] ^= t ^ _xtime(a1 ^ a2)
                s[c + 2] ^= t ^ _xtime(a2 ^ a3)
                s[c + 3] ^= t ^ _xtime(a3 ^ a0)
        k = rk[r]
        s = [a ^ b for a, b in zip(s, k)]
    return bytes(s)


def _gf128_mul(x: int, y: int) -> int:
    z = 0
    v = y
    r = 0xE1000000000000000000000000000000
    for i in range(128):
        if (x >> (127 - i)) & 1:
            z ^= v
        v = ((v >> 1) ^ r) if (v & 1) else (v >> 1)
    return z


def _ghash(h_bytes: bytes, aad: bytes, ct: bytes) -> bytes:
    h = int.from_bytes(h_bytes, "big")
    y = 0
    for buf in (aad, ct):
        padded = buf + bytes((-len(buf)) % 16)
        for i in range(0, len(padded), 16):
            y = _gf128_mul(y ^ int.from_bytes(padded[i:i + 16], "big"), h)
    lengths = pack(">QQ", len(aad) * 8, len(ct) * 8)
    y = _gf128_mul(y ^ int.from_bytes(lengths, "big"), h)
    return y.to_bytes(16, "big")


def aes256_gcm_seal(key: bytes, nonce: bytes, aad: bytes, plaintext: bytes) -> bytes:
    assert len(nonce) == 12
    rk = _aes256_expand_key(key)
    h = _aes256_encrypt_block(rk, bytes(16))
    j0 = nonce + b"\x00\x00\x00\x01"
    ct = bytearray()
    ctr = 2
    for off in range(0, len(plaintext), 16):
        ks = _aes256_encrypt_block(rk, nonce + pack(">I", ctr))
        chunk = plaintext[off:off + 16]
        ct.extend(a ^ b for a, b in zip(chunk, ks))
        ctr += 1
    ct_bytes = bytes(ct)
    tag = bytes(a ^ b for a, b in zip(_ghash(h, aad, ct_bytes), _aes256_encrypt_block(rk, j0)))
    return ct_bytes + tag


# --- PWF3 Binary & Deterministic CBOR Encoders ---
def u64(n: int) -> bytes:
    return pack(">Q", n)


def lp16(data: bytes) -> bytes:
    return pack(">H", len(data)) + data


def lv_varint(data: bytes) -> bytes:
    n = len(data)
    out = bytearray()
    while n >= 128:
        out.append((n & 127) | 128)
        n >>= 7
    out.append(n)
    return bytes(out) + data


def canonical_profiles(profiles: dict[int, int]) -> bytes:
    items = sorted(profiles.items())
    out = bytearray(pack(">H", len(items)))
    for pid, ver in items:
        out.extend(pack(">HH", pid, ver))
    return bytes(out)


def cbor_head(major: int, val: int) -> bytes:
    prefix = major << 5
    if val < 24:
        return bytes([prefix | val])
    if val <= 0xFF:
        return bytes([prefix | 24, val])
    if val <= 0xFFFF:
        return pack(">BH", prefix | 25, val)
    if val <= 0xFFFFFFFF:
        return pack(">BI", prefix | 26, val)
    return pack(">BQ", prefix | 27, val)


def cbor_uint(val: int) -> bytes:
    return cbor_head(0, val)


def cbor_bytes(val: bytes) -> bytes:
    return cbor_head(2, len(val)) + val


def cbor_text(val: str) -> bytes:
    raw = val.encode("utf-8")
    return cbor_head(3, len(raw)) + raw


def cbor_map(entries: list[tuple[int, bytes]]) -> bytes:
    ordered = sorted(entries, key=lambda kv: kv[0])
    out = bytearray(cbor_head(5, len(ordered)))
    for k, v in ordered:
        out.extend(cbor_uint(k))
        out.extend(v)
    return bytes(out)


def cbor_profile_map(profiles: dict[int, int]) -> bytes:
    return cbor_map([(pid, cbor_uint(ver)) for pid, ver in profiles.items()])


def hkdf_extract(salt: bytes, ikm: bytes) -> bytes:
    return hmac.new(salt, ikm, sha256).digest()


def hkdf_expand(prk: bytes, info: bytes, length: int = 32) -> bytes:
    out = bytearray()
    t = b""
    counter = 1
    while len(out) < length:
        t = hmac.new(prk, t + info + bytes([counter]), sha256).digest()
        out.extend(t)
        counter += 1
    return bytes(out[:length])


def hkdf_sha256(ikm: bytes, salt: bytes, info: bytes, length: int = 32) -> bytes:
    return hkdf_expand(hkdf_extract(salt, ikm), info, length)


def cpace255_generator(password: bytes, context: bytes, sid: bytes) -> bytes:
    a = 486662
    domain = lv_varint(b"CPace255")
    prs = lv_varint(password)
    pad = bytes(max(0, 127 - len(domain) - len(prs)))
    digest = sha512(domain + prs + lv_varint(pad) + lv_varint(context) + lv_varint(sid)).digest()
    r_bytes = bytearray(digest[:32])
    r_bytes[31] &= 0x7F
    r = int.from_bytes(r_bytes, "little")
    v = ((P25519 - a) * pow((1 + 2 * r * r) % P25519, P25519 - 2, P25519)) % P25519
    eps = pow((v * v * (v + a) + v) % P25519, (P25519 - 1) // 2, P25519)
    x = (eps * v + (eps + P25519 - 1) * (a // 2)) % P25519
    return x.to_bytes(32, "little")


def compute_vectors() -> list[tuple[str, bytes]]:
    vectors: list[tuple[str, bytes]] = []
    basepoint = bytes([9]) + bytes(31)

    # --- Vector 7: SIGMA-I full reconciled transcript, CBOR, HKDF, Ed25519 & AEAD ---
    e_c_sk = bytes([0x11]) * 32
    e_s_sk = bytes([0x22]) * 32
    e_c = x25519(e_c_sk, basepoint)
    e_s = x25519(e_s_sk, basepoint)
    n_c = bytes([0x33]) * 32
    n_s = bytes([0x44]) * 32
    offered_features = 0x12F
    selected_features = 0x12C
    offered_profiles = {1: 1, 2: 3}
    selected_profiles = {1: 1, 2: 2}
    requested_scopes = 0x0F
    granted_scopes = 0x07

    client_init_cbor = cbor_map([
        (1, cbor_uint(3)),
        (2, cbor_bytes(e_c)),
        (3, cbor_bytes(n_c)),
        (4, cbor_uint(offered_features)),
        (5, cbor_profile_map(offered_profiles)),
        (6, cbor_uint(requested_scopes)),
    ])
    t12 = (
        b"PWF3-transcript-v3\x00\x03"
        + e_c
        + n_c
        + u64(offered_features)
        + canonical_profiles(offered_profiles)
        + u64(requested_scopes)
        + e_s
        + n_s
        + u64(selected_features)
    )
    th_12 = sha256(t12).digest()
    dh = x25519(e_c_sk, e_s)
    assert dh == x25519(e_s_sk, e_c)
    k_hs_s2c = hkdf_sha256(dh, th_12, b"PWF3-hs-s2c\x00" + th_12)
    k_hs_c2s = hkdf_sha256(dh, th_12, b"PWF3-hs-c2s\x00" + th_12)
    k_app_c2s = hkdf_sha256(dh, th_12, b"PWF3-app-c2s\x00" + th_12)
    k_app_s2c = hkdf_sha256(dh, th_12, b"PWF3-app-s2c\x00" + th_12)
    session_id = hkdf_sha256(dh, th_12, b"PWF3-session\x00" + th_12)

    server_sig_input = (
        b"PWF3-handshake-server-v3\x00"
        + th_12
        + lp16(b"peer-host-01")
        + HOST_ED25519_PK
        + canonical_profiles(selected_profiles)
        + u64(granted_scopes)
    )
    sig_s = ed25519_sign(HOST_ED25519_SEED, server_sig_input)
    ed25519_verify(HOST_ED25519_PK, server_sig_input, sig_s)

    server_auth_cbor = cbor_map([
        (1, cbor_text("peer-host-01")),
        (2, cbor_bytes(HOST_ED25519_PK)),
        (3, cbor_profile_map(selected_profiles)),
        (4, cbor_uint(granted_scopes)),
        (5, cbor_bytes(sig_s)),
    ])
    enc_server_auth = aes256_gcm_seal(k_hs_s2c, bytes(12), th_12, server_auth_cbor)
    server_accept_cbor = cbor_map([
        (1, cbor_uint(3)),
        (2, cbor_bytes(e_s)),
        (3, cbor_bytes(n_s)),
        (4, cbor_uint(selected_features)),
        (5, cbor_bytes(enc_server_auth)),
    ])

    th_full = sha256(th_12 + enc_server_auth).digest()
    client_sig_input = (
        b"PWF3-handshake-client-v3\x00"
        + th_full
        + lp16(b"peer-viewer-01")
        + VIEWER_ED25519_PK
    )
    sig_c = ed25519_sign(VIEWER_ED25519_SEED, client_sig_input)
    ed25519_verify(VIEWER_ED25519_PK, client_sig_input, sig_c)

    client_auth_cbor = cbor_map([
        (1, cbor_text("peer-viewer-01")),
        (2, cbor_bytes(VIEWER_ED25519_PK)),
        (3, cbor_bytes(sig_c)),
    ])
    enc_client_auth = aes256_gcm_seal(k_hs_c2s, bytes(12), th_full, client_auth_cbor)
    client_finish_cbor = cbor_map([(1, cbor_bytes(enc_client_auth))])

    vectors.extend([
        ("7.e_c", e_c),
        ("7.e_s", e_s),
        ("7.client_init_cbor", client_init_cbor),
        ("7.transcript_1_2", t12),
        ("7.th_12", th_12),
        ("7.dh", dh),
        ("7.k_hs_s2c", k_hs_s2c),
        ("7.k_hs_c2s", k_hs_c2s),
        ("7.k_app_c2s", k_app_c2s),
        ("7.k_app_s2c", k_app_s2c),
        ("7.session_id", session_id),
        ("7.sig_s", sig_s),
        ("7.server_auth_cbor", server_auth_cbor),
        ("7.enc_server_auth", enc_server_auth),
        ("7.server_accept_cbor", server_accept_cbor),
        ("7.th_full", th_full),
        ("7.sig_c", sig_c),
        ("7.client_auth_cbor", client_auth_cbor),
        ("7.enc_client_auth", enc_client_auth),
        ("7.client_finish_cbor", client_finish_cbor),
    ])

    # --- Vector 8: CPace255 (draft-irtf-cfrg-cpace-17) full pairing flow ---
    cpace_b11 = cpace255_generator(
        b"Password",
        bytes.fromhex("6f630b425f726573706f6e6465720b415f696e69746961746f72"),
        bytes.fromhex("7e4b4791d6a8ef019b936c79fb7f2c57"),
    )
    assert cpace_b11.hex() == "64e8099e3ea682cfdc5cb665c057ebb514d06bf23ebc9f743b51b82242327074"

    ad_host = (
        b"PWF3-cpace-ad-host-v3\x00"
        + lp16(b"peer-host-01")
        + lp16(b"Mac Studio")
        + HOST_ED25519_PK
        + u64(0x3F)
    )
    ad_viewer = (
        b"PWF3-cpace-ad-viewer-v3\x00"
        + lp16(b"peer-viewer-01")
        + lp16(b"MacBook Pro")
        + VIEWER_ED25519_PK
        + u64(0x0F)
    )
    cpace_ci = b"PWF3-cpace-v3\x00" + lp16(b"peer-viewer-01") + lp16(b"peer-host-01")
    cpace_sid = bytes([0xAA]) * 16
    cpace_code = b"ABCDEFGHJKMNPQRS"
    cpace_g = cpace255_generator(cpace_code, cpace_ci, cpace_sid)
    ya_sk = bytes([0x31]) * 32
    yb_sk = bytes([0x42]) * 32
    ya = x25519(ya_sk, cpace_g)
    yb = x25519(yb_sk, cpace_g)
    cpace_k = x25519(ya_sk, yb)
    assert cpace_k == x25519(yb_sk, ya)
    isk = sha512(
        lv_varint(b"CPace255_ISK")
        + lv_varint(cpace_sid)
        + lv_varint(cpace_k)
        + lv_varint(ya)
        + lv_varint(ad_viewer)
        + lv_varint(yb)
        + lv_varint(ad_host)
    ).digest()
    confirm_digest = sha256(b"PWF3-pair-confirm-v3\x00" + isk + ad_host + ad_viewer).digest()
    cpace_sig_host = ed25519_sign(
        HOST_ED25519_SEED, b"PWF3-pair-confirm-host-v3\x00" + confirm_digest
    )
    cpace_sig_viewer = ed25519_sign(
        VIEWER_ED25519_SEED, b"PWF3-pair-confirm-viewer-v3\x00" + confirm_digest
    )
    ed25519_verify(HOST_ED25519_PK, b"PWF3-pair-confirm-host-v3\x00" + confirm_digest, cpace_sig_host)
    ed25519_verify(VIEWER_ED25519_PK, b"PWF3-pair-confirm-viewer-v3\x00" + confirm_digest, cpace_sig_viewer)
    confirm_key = hkdf_sha256(isk, cpace_sid, b"PWF3-pair-confirm-v3\x00")
    enrollment_key = hkdf_sha256(isk, confirm_key, b"PWF3-pair-enrollment-v3\x00")

    vectors.extend([
        ("8.cpace_b11_g", cpace_b11),
        ("8.ad_host", ad_host),
        ("8.ad_host_hash", sha256(ad_host).digest()),
        ("8.ad_viewer", ad_viewer),
        ("8.ad_viewer_hash", sha256(ad_viewer).digest()),
        ("8.ci", cpace_ci),
        ("8.g", cpace_g),
        ("8.ya", ya),
        ("8.yb", yb),
        ("8.k", cpace_k),
        ("8.isk", isk),
        ("8.confirm_digest", confirm_digest),
        ("8.sig_host", cpace_sig_host),
        ("8.sig_viewer", cpace_sig_viewer),
        ("8.confirm_key", confirm_key),
        ("8.enrollment_key", enrollment_key),
    ])

    # --- Vector 9: Nearby Commit-Reveal SAS ---
    sas_viewer_pk = bytes([0x55]) * 32
    sas_host_nonce = bytes([0x77]) * 32
    sas_viewer_nonce = bytes([0x66]) * 32
    sas_commitment = sha256(
        b"PWF3-pair-commit-v3\x00" + sas_viewer_pk + sas_viewer_nonce
    ).digest()
    sas_digest = sha256(
        b"PWF3-pair-sas-v3\x00\x03"
        + lp16(b"peer-host-01")
        + lp16(b"peer-viewer-01")
        + HOST_ED25519_PK
        + sas_viewer_pk
        + sas_host_nonce
        + sas_viewer_nonce
        + u64(0x0F)
    ).digest()
    sas_code = f"{int.from_bytes(sas_digest[:4], 'big') % 1_000_000:06d}"
    assert sas_code == "560607"
    hex_nibbles = sas_digest[4:10].hex()
    sas_words = [
        "".join(SAS_SYLLABLES[int(ch, 16)] for ch in hex_nibbles[i:i + 3])
        for i in range(0, 12, 3)
    ]
    assert sas_words == ["cepeba", "vajeva", "gunafo", "somuce"]

    vectors.extend([
        ("9.commitment", sas_commitment),
        ("9.sas_digest", sas_digest),
        ("9.sas_code_utf8", sas_code.encode("utf-8")),
        ("9.sas_words_utf8", " ".join(sas_words).encode("utf-8")),
    ])

    # --- Vector 10: Dormer-style RecordCipher epoch 0 & epoch 1 HKDF rekey ---
    rec_key_0 = k_app_c2s
    rec_pt_0 = b"pwf3-record-epoch-0"
    rec_ctr_0 = u64(0)
    rec_0 = rec_ctr_0 + aes256_gcm_seal(
        rec_key_0, bytes(4) + rec_ctr_0, bytes([0]) + rec_ctr_0, rec_pt_0
    )
    rec_key_1 = hkdf_expand(rec_key_0, b"PWF3-rekey-v3\x00\x01", 32)
    rec_pt_1 = b"pwf3-record-epoch-1"
    rec_1 = rec_ctr_0 + aes256_gcm_seal(
        rec_key_1, bytes(4) + rec_ctr_0, bytes([1]) + rec_ctr_0, rec_pt_1
    )

    vectors.extend([
        ("10.record_epoch_0", rec_0),
        ("10.rekey_epoch_1", rec_key_1),
        ("10.record_epoch_1", rec_1),
    ])

    return vectors


def main() -> None:
    vec_path = Path(__file__).with_name("pwf3-crypto-vectors.hex")
    computed = compute_vectors()
    if len(sys.argv) > 1 and sys.argv[1] == "--emit":
        lines = [f"{name} {data.hex()}" for name, data in computed]
        vec_path.write_text("\n".join(lines) + "\n", encoding="utf-8")
        print(f"Wrote {len(lines)} PWF3 crypto vectors to {vec_path.name}")
        return

    entries: dict[str, bytes] = {}
    for line in vec_path.read_text(encoding="utf-8").splitlines():
        if not line.strip() or line.startswith("#"):
            continue
        name, data = line.split()
        if name in entries:
            raise ValueError(f"Duplicate vector: {name}")
        entries[name] = bytes.fromhex(data)

    for name, expected in computed:
        actual = entries.pop(name, None)
        if actual != expected:
            raise ValueError(
                f"Vector mismatch for {name}: expected {expected.hex()}, got {actual.hex() if actual is not None else None}"
            )
    if entries:
        raise ValueError(f"Unexpected extra vectors: {sorted(entries.keys())}")
    print(f"Verified all {len(computed)} PWF3 cross-implementation crypto vectors")


if __name__ == "__main__":
    main()
