import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import { parse as parseDotenv } from "dotenv";
import {
  BlockfrostProvider,
  customNetwork,
  KoiosProvider,
  MeshWallet,
  type NetworkInput,
  YaciProvider,
} from "@meshsdk/core";

import type { ConsorcioDeployment } from "./consorcio.js";
import { koiosProvider } from "./provider.js";
import { chainTime } from "./settings.js";

// Node-only helpers: configuration from the environment, the deployment file,
// and a provider + mnemonic wallet. Frontends import the package root instead.

const NETWORK_IDS = { preview: 0, preprod: 0, mainnet: 1 } as const;
export type Network = keyof typeof NETWORK_IDS;

// Demeter's Blockfrost-compatible API, authenticated by the key in the hostname.
const demeterUrl = (network: Network, apiKey: string) =>
  `https://${apiKey}.cardano-${network}.blockfrost-m1.demeter.run/api/v0`;

// How this project reaches the chain, driven by the shared ../.env (the
// cardano-init connection seam) and the gitignored .env.local:
//
//   • INDEXER_URL set          → a local devnet (Yaci DevKit), no key needed.
//   • BLOCKFROST_PROJECT_ID    → Blockfrost for CARDANO_NETWORK.
//   • DEMETER_API_KEY          → Demeter's Blockfrost-compatible API.
//   • otherwise                → Koios, with KOIOS_API_KEY if given (its public
//                                tier works without a key, rate-limited).
export type ChainProvider = BlockfrostProvider | YaciProvider | KoiosProvider;

export type ProviderConfig =
  | { kind: "yaci"; url: string; adminUrl?: string }
  | { kind: "blockfrost"; projectId: string }
  | { kind: "blockfrost-url"; url: string }
  | { kind: "koios"; network: Network; token?: string };

export type Env = {
  network: Network;
  networkId: 0 | 1;
  provider: ProviderConfig;
  mnemonic: string[];
};

export type EnvResult = { ok: true; env: Env } | { ok: false; missing: string[] };

/**
 * Load configuration. `wallet` picks a named local wallet: its seed phrase is
 * `MNEMONIC_<NAME>` (e.g. `MNEMONIC_VECINO1`); without it, `MNEMONIC` (the admin).
 */
export function loadEnv(
  // The first file to set a variable wins: this component's own .env.local,
  // then the project's .env.local (see ../.env.example), then the shared .env.
  envFiles = [".env.local", "../.env.local", "../.env", ".env"],
  wallet?: string,
): EnvResult {
  for (const path of envFiles) {
    if (!existsSync(path)) continue;
    // An empty value (a key left blank from an example file) never hides one
    // set in a later file.
    for (const [key, value] of Object.entries(parseDotenv(readFileSync(path)))) {
      if (!process.env[key] && value) process.env[key] = value;
    }
  }
  const network = (process.env.CARDANO_NETWORK ?? "preprod") as Network;
  const mnemonicRaw =
    (wallet ? process.env[`MNEMONIC_${wallet.toUpperCase()}`] : process.env.MNEMONIC) ?? "";
  const indexerUrl = (process.env.INDEXER_URL ?? "").trim();
  const blockfrost = (process.env.BLOCKFROST_PROJECT_ID ?? "").trim();
  const demeter = (process.env.DEMETER_API_KEY ?? "").trim();

  const missing: string[] = [];
  if (!(network in NETWORK_IDS)) missing.push("CARDANO_NETWORK (preview|preprod|mainnet)");

  let provider: ProviderConfig;
  if (indexerUrl) {
    const adminUrl = (process.env.YACI_ADMIN_URL ?? "").trim();
    provider = { kind: "yaci", url: indexerUrl, adminUrl: adminUrl || undefined };
  } else if (blockfrost) {
    provider = { kind: "blockfrost", projectId: blockfrost };
  } else if (demeter) {
    provider = { kind: "blockfrost-url", url: demeterUrl(network, demeter) };
  } else {
    const token = (process.env.KOIOS_API_KEY ?? "").trim();
    provider = { kind: "koios", network, token: token || undefined };
  }
  if (!mnemonicRaw.trim()) missing.push(wallet ? `MNEMONIC_${wallet.toUpperCase()}` : "MNEMONIC");
  if (missing.length > 0) return { ok: false, missing };

  return {
    ok: true,
    env: {
      network,
      networkId: NETWORK_IDS[network],
      provider,
      mnemonic: mnemonicRaw.trim().split(/\s+/),
    },
  };
}

export function createProvider(config: ProviderConfig): ChainProvider {
  if (config.kind === "yaci") {
    return config.adminUrl
      ? new YaciProvider(config.url, config.adminUrl)
      : new YaciProvider(config.url);
  }
  if (config.kind === "blockfrost") return new BlockfrostProvider(config.projectId);
  if (config.kind === "koios") return koiosProvider(config.network, config.token);
  return new BlockfrostProvider(config.url);
}

/**
 * The network to build for. A local devnet is a `customNetwork` with its own
 * slot clock, derived from the indexer's genesis and latest block.
 */
export async function resolveNetwork(
  env: Pick<Env, "network" | "provider">,
  provider: ChainProvider,
): Promise<NetworkInput> {
  if (env.provider.kind !== "yaci") return env.network;
  let slotLengthMs = 1000;
  let epochLength = 432000;
  let magic: number | undefined;
  try {
    const genesis = await provider.get("genesis");
    if (Number(genesis?.slot_length) > 0) slotLengthMs = Number(genesis.slot_length) * 1000;
    if (Number(genesis?.epoch_length) > 0) epochLength = Number(genesis.epoch_length);
    if (Number.isSafeInteger(genesis?.network_magic)) magic = genesis.network_magic;
  } catch {
    // No genesis endpoint: keep the devnet default of 1 s slots.
  }
  const block = await provider.get("blocks/latest");
  const slot = Number(block?.slot);
  const time = Number(block?.time);
  if (!Number.isFinite(slot) || !Number.isFinite(time)) {
    throw new Error("The devnet returned no latest block to derive its slot timing");
  }
  return customNetwork({
    name: "devnet",
    magic,
    systemStart: time * 1000 - slot * slotLengthMs,
    slotLengthMs,
    epochLength,
  });
}

/** Where a building's deployment is kept, per network. Public chain data. */
export const deploymentFile = (network: string) => `../deployments/${network}.json`;

export function loadDeployment(path: string): ConsorcioDeployment | null {
  if (!existsSync(path)) return null;
  return JSON.parse(readFileSync(path, "utf-8")) as ConsorcioDeployment;
}

export function saveDeployment(deployment: ConsorcioDeployment, path: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(deployment, null, 2)}\n`);
}

/** A provider and a mnemonic wallet sharing it (so submits clear its UTxO cache). */
export async function walletFromWords(
  provider: ChainProvider,
  words: string[],
  networkId: 0 | 1,
): Promise<MeshWallet> {
  const wallet = new MeshWallet({
    networkId,
    fetcher: provider,
    submitter: provider,
    key: { type: "mnemonic", words },
  });
  await wallet.init();
  return wallet;
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Wait until a submitted tx is on chain. With `address`, also wait until that
 * address lists the tx's outputs (indexers can lag behind).
 */
export async function waitForTx(
  provider: ChainProvider,
  txHash: string,
  address?: string,
  timeoutMs = 300_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if (
        (await provider.fetchUTxOs(txHash)).length > 0 &&
        (address === undefined ||
          (await provider.fetchAddressUTxOs(address)).some((u) => u.input.txHash === txHash))
      )
        return;
    } catch {
      // not indexed yet
    }
    await wait(2000);
  }
  throw new Error(`tx ${txHash} was not confirmed in time`);
}

/** Wait until the chain's latest block reaches `time` (POSIX ms). */
export async function waitUntil(
  provider: ChainProvider,
  time: number,
  timeoutMs = 600_000,
): Promise<void> {
  const ms = time - Date.now();
  if (ms > 0) await wait(Math.min(ms, timeoutMs));
  const deadline = Date.now() + timeoutMs;
  while ((await chainTime(provider)) < time) {
    if (Date.now() > deadline) throw new Error("the chain did not advance in time");
    await wait(2000);
  }
}
