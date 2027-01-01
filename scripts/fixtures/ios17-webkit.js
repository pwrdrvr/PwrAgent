// For tests in a Simulator that is older than the app supports. What WebKit got in iOS 18.
{
  Promise.withResolvers ??= () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };
  AbortSignal.any ??= signals => {
    const all = new AbortController();
    for (const signal of signals) {
      if (signal.aborted) all.abort(signal.reason);
      else signal.addEventListener("abort", () => all.abort(signal.reason), { once: true, signal: all.signal });
    }
    return all.signal;
  };
  // WebKit before iOS 18 has no X25519, which the handshake needs. This is not constant time, and only for a test.
  const curve = { name: "X25519" }, own = new WeakMap(), P = 2n ** 255n - 19n, mod = n => ((n % P) + P) % P;
  const number = bytes => [...bytes].reduceRight((sum, byte) => sum << 8n | BigInt(byte), 0n);
  const multiply = (secret, point) => {
    const k = Uint8Array.from(secret), u = number(point) & (1n << 255n) - 1n;
    k[0] &= 248; k[31] = k[31] & 127 | 64;
    const scalar = number(k);
    let [a, b, c, d] = [1n, 0n, u, 1n];
    for (let i = 254n; i >= 0n; i--) {
      const bit = scalar >> i & 1n;
      if (bit) [a, b, c, d] = [c, d, a, b];
      const e = mod(a + b), f = mod(a - b), g = e * e % P, h = f * f % P, x = mod((c - d) * e), y = mod((c + d) * f), z = mod(g - h);
      [a, b, c, d] = [g * h % P, z * mod(g + 121665n * z) % P, mod((x + y) ** 2n), u * mod((x - y) ** 2n) % P];
      if (bit) [a, b, c, d] = [c, d, a, b];
    }
    let inverse = 1n;
    for (let base = b, power = P - 2n; power; power >>= 1n, base = base * base % P) if (power & 1n) inverse = inverse * base % P;
    let out = a * inverse % P;
    return Uint8Array.from({ length: 32 }, () => { const byte = Number(out & 255n); out >>= 8n; return byte; });
  };
  const isCurve = algorithm => (algorithm.name ?? algorithm) === "X25519";
  const swap = (name, make) => { const old = crypto.subtle[name].bind(crypto.subtle); crypto.subtle[name] = async (...args) => make(...args) ?? old(...args); };
  const token = (secret, point) => { const made = { type: secret ? "private" : "public", algorithm: curve }; own.set(made, { secret, point }); return made; };
  swap("generateKey", algorithm => {
    if (!isCurve(algorithm)) return;
    const secret = crypto.getRandomValues(new Uint8Array(32)), point = multiply(secret, Uint8Array.of(9, ...new Uint8Array(31)));
    return { privateKey: token(secret, point), publicKey: token(undefined, point) };
  });
  swap("importKey", (_, bytes, algorithm) => isCurve(algorithm) ? token(undefined, new Uint8Array(bytes.buffer ? bytes : new Uint8Array(bytes))) : undefined);
  swap("exportKey", (_, key) => own.get(key)?.point.slice().buffer);
  swap("deriveBits", (algorithm, key) => isCurve(algorithm) ? multiply(own.get(key).secret, own.get(algorithm.public).point).buffer : undefined);
}
