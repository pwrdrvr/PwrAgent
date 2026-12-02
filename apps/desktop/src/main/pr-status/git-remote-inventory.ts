import os from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { bundledGitLfsExecutable } from "../bundled-git";
import { isGitConfigNoMatch, nextRemoteSampleOrder, parseForgeRemote, readSshHost, REMOTE_CONFIG_KEYS, type InventoryRemoteConfigReader } from "./git-remote";
import { parseGitRemoteConfigRecords, type GitRemoteConfiguration } from "./git-remote-config";
import { canReadSingleBranchOrigin, parsePrConfigWithOrigins, readPrConfigInputs } from "./pr-config-observation";
import { runPrMetadataGit, SharedPrMetadataRead, type PrMetadataDemand } from "./pr-metadata-process";
import { observeLinkedPrCheckout, observePrCheckoutConfigFiles, observePrGitExecutable, readLinkedPrCheckoutHint } from "./pr-remote-heads";

const CONFIG_KEYS = `${REMOTE_CONFIG_KEYS}|^include\\.|^core\\.(bare|worktree|repositoryformatversion)$|^extensions\\.`;

function currentInputs(cwd: string) {
  try {
    const inputs = readPrConfigInputs(cwd, "inventory");
    if (!inputs || inputs === "native-only") return undefined;
    return { ...inputs, paths: [...inputs.paths, bundledGitLfsExecutable()] };
  } catch {
    return undefined;
  }
}

type InventoryInputs = NonNullable<ReturnType<typeof currentInputs>>;

function runInventoryGit(
  cwd: string, args: string[], inputs: InventoryInputs, demand: PrMetadataDemand, onSpawn?: (executable: string) => void,
) {
  return runPrMetadataGit(cwd, args, {
    env: inputs.env, purpose: "pr-remotes", maxBuffer: 64 * 1024, timeout: 2_000,
    beforeSpawn: (executable, env) => {
      if (executable !== inputs.executable || !isDeepStrictEqual(env, inputs.runtime)
        || !isDeepStrictEqual(inputs, currentInputs(cwd))) throw new Error("Git config inputs changed");
      onSpawn?.(executable);
    },
  }, demand);
}

async function observeSystemConfig(inputs: InventoryInputs, demand: PrMetadataDemand) {
  try {
    // The explicitly selected command can use Git's compiled-in system path.
    // Watch the binary before asking Git for that path, even if it is absent.
    const executableUnchanged = await observePrGitExecutable(inputs.executable, demand);
    if (!executableUnchanged) return undefined;
    // Git var loads config before printing the path. Suppress repository
    // discovery so a broken checkout cannot affect the rest of the batch.
    const { stdout, stderr } = await runInventoryGit(path.parse(inputs.executable).root,
      [`--git-dir=${os.devNull}`, "var", "GIT_CONFIG_SYSTEM"], inputs, demand);
    const file = stdout.endsWith("\n") ? stdout.slice(0, -1) : "";
    if (stderr || !path.isAbsolute(file) || /[\0\r\n\uFFFD]/.test(file) || file.split(path.sep).includes("..")) return undefined;
    if (!await executableUnchanged(demand)) return undefined;
    return { file: path.normalize(file), executableUnchanged };
  } catch {
    demand.signal?.throwIfAborted();
    return undefined;
  }
}

function shareableConfig(
  { sources, records }: NonNullable<ReturnType<typeof parsePrConfigWithOrigins>>,
  configuration: GitRemoteConfiguration | undefined, commonDir: string,
) {
  const remote = configuration?.remotes[0];
  if (!sources?.localOrigins.has(path.join(commonDir, "config")) || configuration?.hasConditionalIncludes
    || configuration?.remotes.length !== 1 || remote?.name !== "origin"
    || (!remote.url.startsWith("https://") && !readSshHost(remote.url)) || !parseForgeRemote(remote.url)) return undefined;
  // Share the raw URL. Each lookup still resolves its SSH hostname through
  // the same resolver used when the checkout supplies its own config.
  let ordinaryFormat = false;
  for (let i = 0; i < records.length; i += 2) {
    const record = records[i + 1];
    const newline = record.indexOf("\n");
    const key = newline < 0 ? record : record.slice(0, newline);
    const value = newline < 0 ? undefined : record.slice(newline + 1);
    if (records[i] === "worktree" || records[i] === "command" || key.startsWith("url.") || key === "core.worktree"
      || key === "core.bare" && value !== "false"
      || key === "core.repositoryformatversion" && value !== "0"
      || key.startsWith("extensions.") && (key !== "extensions.worktreeconfig" || (value !== "true" && value !== "false"))) return undefined;
    if (records[i] === "local" && key === "core.repositoryformatversion") ordinaryFormat = true;
  }
  return ordinaryFormat ? sources : undefined;
}

type LinkedCheckout = NonNullable<Awaited<ReturnType<typeof observeLinkedPrCheckout>>>;
type ConfigSample = { configuration?: GitRemoteConfiguration; sampleOrder: number };
type SystemConfigObservation = Awaited<ReturnType<typeof observeSystemConfig>>;

/** A seed is a normal per-checkout read. Its positive config can stand in
 * for a sibling only while both checkout and config witnesses still hold. */
async function sampleConfig(cwd: string, checkout: LinkedCheckout, inputs: InventoryInputs, system: SystemConfigObservation, demand: PrMetadataDemand) {
  const inputsUnchanged = () => isDeepStrictEqual(inputs, currentInputs(cwd));
  const paths = system ? [...inputs.paths, system.file] : inputs.paths;
  const read = async (reader: PrMetadataDemand) => {
    let sampleOrder: number | undefined;
    let allowSingleBranchOrigin = false;
    const result = await runInventoryGit(cwd,
      ["config", "--null", "--show-scope", "--show-origin", "--includes", "--get-regexp", CONFIG_KEYS],
      inputs, reader, (executable) => {
        sampleOrder = nextRemoteSampleOrder();
        allowSingleBranchOrigin = canReadSingleBranchOrigin(executable, inputs.env);
      });
    return { ...result, sampleOrder: sampleOrder ?? nextRemoteSampleOrder(), allowSingleBranchOrigin };
  };
  try {
    const roots = await observePrCheckoutConfigFiles(cwd, paths, demand);
    const result = await read(demand);
    const parsed = parsePrConfigWithOrigins(checkout.directory, result.stdout);
    if (!parsed) return undefined;
    // Only the exact bundled Git can supply a single-branch sample. Sharing
    // it also requires the ordinary checkout and config witnesses below.
    const configuration = parsed.configuration ?? (result.allowSingleBranchOrigin && !result.stderr
      ? parseGitRemoteConfigRecords(parsed.records, true) : undefined);
    const exact: ConfigSample = { configuration, sampleOrder: result.sampleOrder };
    const sources = shareableConfig(parsed, configuration, checkout.commonDir);
    if (!roots || roots.gitDir !== checkout.gitDir || result.stderr || !sources) return { exact };
    const includes = [...sources.includes].filter((file) => !roots.paths.has(file));
    const trackedPaths = new Set([...roots.paths, ...includes]);
    if ([...sources.origins].some((file) => !trackedPaths.has(file))) return { exact };
    type ConfigWitness = { files: typeof roots; sampleOrder: number };
    let completed: ConfigWitness | undefined = includes.length ? undefined : { files: roots, sampleOrder: result.sampleOrder };
    let confirming: Promise<ConfigWitness | undefined> | undefined;
    // Only a sibling needs the second Git read. Watch the discovered includes
    // before confirming the seed's config with Git again.
    const confirmIncludes = async (reader: PrMetadataDemand) => {
      try {
        const files = await observePrCheckoutConfigFiles(cwd, [...paths, ...includes], reader);
        if (!files || files.gitDir !== checkout.gitDir) return undefined;
        const confirmed = await read(reader);
        if (confirmed.stderr || confirmed.stdout !== result.stdout) return undefined;
        completed = { files, sampleOrder: confirmed.sampleOrder };
        return completed;
      } catch {
        if (reader.signal?.aborted) confirming = undefined;
        return undefined;
      }
    };
    const unchanged = async (reader: PrMetadataDemand, confirm = true) => {
      // A page can recheck completed evidence while inventory is busy.
      const witness = completed ?? (confirm ? await (confirming ??= confirmIncludes(reader)) : undefined);
      if (!witness) return undefined;
      const [seed, config, executable] = await Promise.all([
        checkout.unchanged(reader), witness.files.unchanged(reader), system?.executableUnchanged(reader) ?? true,
      ]);
      return seed && config && executable && inputsUnchanged() ? witness.sampleOrder : undefined;
    };
    return { exact, unchanged };
  } catch (error) {
    demand.signal?.throwIfAborted();
    if (isGitConfigNoMatch(error)) return { exact: { configuration: { names: [], remotes: [] }, sampleOrder: nextRemoteSampleOrder() } };
    return undefined;
  }
}

type InventoryConfigGroup = {
  seed: string;
  sample: SharedPrMetadataRead<Awaited<ReturnType<typeof sampleConfig>> | false>;
  checkoutObservations: number;
  pendingCheckouts: Set<Promise<unknown>>;
  checking?: { startedAfterObservation: number; result: SharedPrMetadataRead<number | undefined> };
};

function startConfigGroup(
  cwd: string, commonDir: string, inputs: InventoryInputs, system: SystemConfigObservation, proved?: LinkedCheckout,
): InventoryConfigGroup {
  return {
    seed: cwd, checkoutObservations: 0, pendingCheckouts: new Set(),
    sample: new SharedPrMetadataRead(async (shared) => {
      const checkout = proved ?? await observeLinkedPrCheckout(cwd, shared);
      // Distinguish a rejected group hint from a Git config sample that
      // failed or could not be shared for this whole repository.
      if (checkout?.commonDir !== commonDir) return false;
      return await sampleConfig(cwd, checkout, inputs, system, shared);
    }),
  };
}

export function createInventoryRemoteConfigReader(): InventoryRemoteConfigReader | undefined {
  if (process.platform === "win32") return undefined;
  const groups = new Map<string, InventoryConfigGroup>();
  let inputs: ReturnType<typeof currentInputs>;
  let initialized = false;
  let systemRead: SharedPrMetadataRead<SystemConfigObservation> | undefined;
  let systemResult: { observation: SystemConfigObservation } | undefined;
  const readSystem = async (batchInputs: InventoryInputs, demand: PrMetadataDemand) => {
    if (systemResult) return systemResult.observation;
    if (!systemRead || systemRead.signal.aborted) {
      systemRead = new SharedPrMetadataRead(async (shared) => {
        const observation = await observeSystemConfig(batchInputs, shared);
        shared.signal?.throwIfAborted();
        systemResult = { observation };
        return observation;
      });
    }
    return await systemRead.read(demand);
  };
  return async (cwd, demand) => {
    if (!path.isAbsolute(cwd) || cwd.split(path.sep).includes("..")) return undefined;
    if (!initialized) {
      inputs = currentInputs(cwd);
      initialized = true;
    }
    if (!inputs) return undefined;
    const hint = await readLinkedPrCheckoutHint(cwd, demand);
    if (!hint) return undefined;
    const { commonDir, canSeed } = hint;
    if (!canSeed && !groups.has(commonDir)) return undefined;
    const batchInputs = inputs;
    const system = batchInputs.discoverSystemConfig ? await readSystem(batchInputs, demand) : undefined;
    if (batchInputs.discoverSystemConfig && !system) return undefined;
    let group = groups.get(commonDir);
    if (!group) {
      group = startConfigGroup(cwd, commonDir, batchInputs, system);
      groups.set(commonDir, group);
    }
    let sample = await group.sample.read(demand);
    let proved: LinkedCheckout | undefined;
    if (sample === false) {
      if (group.seed === cwd) return undefined;
      // The first registered sibling replaces the unproved seed. Every
      // contender proves its checkout once and can reuse that evidence.
      proved = await observeLinkedPrCheckout(cwd, demand);
      if (proved?.commonDir !== commonDir) return undefined;
      const replacement = groups.get(commonDir);
      if (replacement && replacement !== group) {
        group = replacement;
      } else {
        group = startConfigGroup(cwd, commonDir, batchInputs, system, proved);
        groups.set(commonDir, group);
      }
      sample = await group.sample.read(demand);
    }
    if (!sample) return undefined;
    const verify = sample.unchanged;
    if (group.seed === cwd) {
      return verify ? {
        ...sample.exact,
        remoteNamesStillMatch: async (reader) => await verify(reader, false) !== undefined,
      } : sample.exact;
    }
    if (!verify) return undefined;
    const current = group;
    const pending = (proved ? Promise.resolve(proved) : observeLinkedPrCheckout(cwd, demand)).then((checkout) => checkout?.commonDir === commonDir
      ? { checkout, observation: ++current.checkoutObservations, sampleOrder: nextRemoteSampleOrder() } : undefined);
    current.pendingCheckouts.add(pending);
    const observed = await pending.finally(() => { current.pendingCheckouts.delete(pending); });
    if (!observed) return undefined;
    const { checkout, observation } = observed;
    // The shared verification must start after this checkout was observed.
    // Recheck the checkout afterward so both proofs cover the same interval.
    let checking = group.checking;
    if (!checking || checking.result.signal.aborted || checking.startedAfterObservation < observation) {
      const next: NonNullable<typeof checking> = {
        startedAfterObservation: Infinity,
        result: new SharedPrMetadataRead(async (shared) => {
          try {
            // Let the already queued first-pass probes share one verification.
            // A later checkout cannot join after that verification starts.
            await Promise.allSettled(current.pendingCheckouts);
            shared.signal?.throwIfAborted();
            next.startedAfterObservation = current.checkoutObservations;
            return await verify(shared);
          } finally {
            if (current.checking === next) current.checking = undefined;
          }
        }),
      };
      checking = current.checking = next;
    }
    const sampleOrder = await checking.result.read(demand);
    if (sampleOrder === undefined || !await checkout.unchanged() || !isDeepStrictEqual(batchInputs, currentInputs(cwd))) return undefined;
    return {
      ...sample.exact,
      sampleOrder: Math.max(sampleOrder, observed.sampleOrder),
      remoteNamesStillMatch: async (reader) => await checkout.unchanged(reader) === true && await verify(reader, false) !== undefined,
    };
  };
}
