import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

// Only these publisher URLs may leave the owner-independent viewer. Never
// forward a query, cookies, local path, or data from the chart.
const base = "https://persistent.oaistatic.com/plugins/visualize/charts/";
export const PLOT_MODULE = base + "1.13.7/plot.js";
export const CONTROLS_MODULE = base + "1.13.7/controls.js";
type Integrity = { size: number; sha256: string };
type ModulePin = Integrity & { url: string };
const controls0 = { size: 47782, sha256: "853f5a883aeacb28575d0711af4d7a76f3305190202104123a246454c3483b51" };
const controls1 = { size: 49178, sha256: "c74b5f15308a83fdbcb137e1b9f79b665ca5c0a9dab2f1721c574bfc3837269a" };
const controls2 = { size: 61241, sha256: "048505da237f938ba765f95f20f1b5cfdecc868202e62cd254dfbc1adea2ceca" };
const controls3 = { size: 62675, sha256: "02d0f676aea0da63d4c06a3e7b70ff56493f5b3fc4c3ca2f84cbb6912e851816" };
const versions: [string, Integrity, Integrity][] = [
  ["1.13.0", { size: 582629, sha256: "d159641f00d33260cb1470e0922d39ddf331eae915a8c29ec0046bd1ce2036dc" }, controls0],
  ["1.13.1", { size: 580604, sha256: "20066f7d635af8f2600df1817b2859116bb246a2847e02480cc6bf9efb2a8217" }, controls0],
  ["1.13.2", { size: 591169, sha256: "19d4fd0158f8a0ad8ec4c25e3dcaeeb221e11e8df38f1aec9165343aa5d8d48d" }, controls0],
  ["1.13.3", { size: 591652, sha256: "bca5ebceda3d7da884fb2c5dc968c65ec19dd64b1bf5b39267ef72410c5e20f2" }, controls0],
  ["1.13.4", { size: 591713, sha256: "c07874108818afa242d6269b0164f366da50201af9d8f959b2f43a3a8eea76a5" }, controls1],
  ["1.13.5", { size: 592397, sha256: "fefd298d0dfc3fbac458f51926f7a10426082e9a760e8569c13e0c88036c0426" }, controls2],
  ["1.13.6", { size: 592525, sha256: "e277e425331247e43646a4a5876b858566926f1ab60b88b0490346f0fa833bf8" }, controls2],
  ["1.13.7", { size: 593089, sha256: "0e18471ff907f74f47f6be94a0d31a3b38696ee9ee0ae83fb75c87970ac28058" }, controls2],
  ["1.13.8", { size: 594319, sha256: "539d2fcbb18ce7fbcd7648f79016e46e78751b44e8445f6e54cc8b7e19abd3e5" }, controls3],
  ["1.13.9", { size: 594319, sha256: "539d2fcbb18ce7fbcd7648f79016e46e78751b44e8445f6e54cc8b7e19abd3e5" }, controls3],
  ["1.13.10", { size: 594319, sha256: "539d2fcbb18ce7fbcd7648f79016e46e78751b44e8445f6e54cc8b7e19abd3e5" }, controls3],
  ["1.13.11", { size: 594875, sha256: "df2dbc2478435d5103caafb9c16d2d211d6050099ffb29da7ae89d10f480a1ec" }, controls3],
];
const modules = versions.flatMap(([version, plot, controls]) => [
  { url: base + version + "/plot.js", ...plot },
  { url: base + version + "/controls.js", ...controls },
]);

function verified(bytes: Buffer, pin: ModulePin) {
  return bytes.length === pin.size && createHash("sha256").update(bytes).digest("hex") === pin.sha256;
}

async function cached(file: string, pin: ModulePin) {
  const handle = await open(file, "r");
  try {
    if ((await handle.stat()).size !== pin.size) return;
    const bytes = Buffer.alloc(pin.size);
    if ((await handle.read(bytes)).bytesRead === pin.size && verified(bytes, pin)) return bytes;
  } finally {
    await handle.close();
  }
}

async function download(pin: ModulePin, fetchModule: typeof fetch) {
  const response = await fetchModule(pin.url, {
    redirect: "error",
    credentials: "omit",
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok || !response.body) throw new Error("Chart library unavailable");
  const reader = response.body.getReader();
  const bytes = Buffer.alloc(pin.size);
  let offset = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes.set(value, offset);
      offset += value.length;
    }
  } finally {
    await reader.cancel();
  }
  if (offset !== pin.size || !verified(bytes, pin)) throw new Error("Unexpected chart module");
  return bytes;
}

async function load(pin: ModulePin, fetchModule: typeof fetch, directory?: string) {
  const file = directory && join(directory, pin.sha256);
  const hit = file && await cached(file, pin).catch(() => undefined);
  if (hit) return hit;
  const bytes = await download(pin, fetchModule);
  if (file && directory) {
    const temp = file + "." + randomUUID();
    try {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      await writeFile(temp, bytes, { flag: "wx", mode: 0o600 });
      await rename(temp, file);
    } catch {
      // A read-only cache must not disable verified in-memory modules.
      await unlink(temp).catch(() => undefined);
    }
  }
  return bytes;
}

export function createVisualizationRuntime(pins: readonly ModulePin[] = modules, fetchModule?: typeof fetch) {
  const pending = new Map<string, Promise<Buffer>>();
  return async (content: string, directory?: string): Promise<string> => {
    // Do not multiply the payload or start an unbounded burst when a
    // document mentions every release. One dashboard normally needs two.
    const requested = pins.filter(({ url }) =>
      content.includes(url + '"') || content.includes(url + "'") || content.includes(url + "`"),
    ).slice(0, 4);
    if (!requested.length) return content;
    const imports: Record<string, string> = {};
    await Promise.all(requested.map(async (pin) => {
      let module = pending.get(pin.sha256);
      if (!module) {
        module = load(pin, fetchModule ?? fetch, directory).catch((error: unknown) => {
          pending.delete(pin.sha256);
          throw error;
        });
        pending.set(pin.sha256, module);
      }
      imports[pin.url] = `data:text/javascript;base64,${(await module).toString("base64")}`;
    }));
    return `<script type="importmap">${JSON.stringify({ imports })}</script>${content}`;
  };
}

export const withVisualizationRuntime = createVisualizationRuntime();
