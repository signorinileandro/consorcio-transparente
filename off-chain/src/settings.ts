import {
  type BuiltTx,
  deserializeAddress,
  type IFetcher,
  type ISubmitter,
  KoiosProvider,
  networkConfig,
  type NetworkInput,
  resolveScriptHash,
  toMeshUtxo,
  TxBuilder,
  type TxWallet,
  type UTxO,
} from "@meshsdk/core";
import {
  applyParts,
  launchParts,
  proposalTiming,
  proposeParts,
  SETTINGS_TOKEN_NAME,
  type SettingsDatum,
  type SettingsParams,
  settingsScriptAddress,
  settingsTypedScript,
} from "@contracts-library/meshjs";

import { decodeSettingsDatum, type Rules, rulesData } from "./codec.js";

// The building's rules live in a ContractsLibrary Settings instance (typed
// variant), read by the consorcio validator as a reference input. A change
// takes two transactions: `propose` writes the new rules as pending, and
// `apply` makes them current once `applyDelay` ms have passed. So every rule
// change is public, and owners see it coming before it binds.
//
// Version note: @contracts-library/meshjs (package.json) ships the Settings
// validator the on-chain code reads through contracts-library-aiken
// (../on-chain/aiken.toml). Bump the two together. Browser-safe.

/** Reads chain state and submits. Give the wallet the same provider object. */
export type ChainClient = IFetcher & ISubmitter;

/**
 * Lovelace locked with the Settings UTxO. The rules datum grows with the
 * owners list, and a pending change holds a second copy, so the library's
 * default minimum is not enough: 10 ADA covers about 20 owners.
 */
export const SETTINGS_LOVELACE = 10_000_000n;

/** How long a propose transaction stays valid; apply waits for it to end. */
export const PROPOSE_TTL_MS = 180_000;

/**
 * The chain's "now": the latest block's time (POSIX ms). Validity ranges built
 * from it never start ahead of the slot the node checks them against. Works
 * with Blockfrost-compatible APIs (Blockfrost, Demeter, Yaci) and with Koios.
 */
export async function chainTime(fetcher: IFetcher): Promise<number> {
  // Koios has no blocks/latest: ask it for its tip directly (a 404 first would
  // show up as an error in a browser's console).
  if (!(fetcher instanceof KoiosProvider)) {
    try {
      const block = await fetcher.get("blocks/latest");
      if (block?.time !== undefined) return Number(block.time) * 1000;
    } catch {
      // Not a Blockfrost-compatible API: try Koios.
    }
  }
  const tip = await fetcher.get("tip");
  const latest = Array.isArray(tip) ? tip[0] : tip;
  if (latest?.block_time === undefined) throw new Error("Could not read the chain tip");
  return Number(latest.block_time) * 1000;
}

/** Everything needed to re-derive a Settings instance. Public chain data. */
export type SettingsDeployment = {
  seedUtxo: { txHash: string; outputIndex: number };
  /** Payment key hash allowed to propose and apply rule changes (the admin). */
  authKeyHash: string;
  /** Minimum ms between a proposal's validity window and its apply. */
  applyDelay: number;
};

/** The settings NFT and the address of the UTxO holding it. */
export type SettingsRef = { policyId: string; tokenName: string; address: string };

export function settingsParams(deployment: SettingsDeployment): SettingsParams {
  const auth = { kind: "key", hash: deployment.authKeyHash } as const;
  return {
    seedUtxo: deployment.seedUtxo,
    proposeAuth: auth,
    applyAuth: auth,
    applyDelay: deployment.applyDelay,
    settingsTokenName: SETTINGS_TOKEN_NAME,
  };
}

export function settingsScriptFor(deployment: SettingsDeployment) {
  return settingsTypedScript(settingsParams(deployment));
}

export function settingsRefFor(deployment: SettingsDeployment, networkId: number): SettingsRef {
  const script = settingsScriptFor(deployment);
  return {
    policyId: resolveScriptHash(script.code, script.version),
    tokenName: SETTINGS_TOKEN_NAME,
    address: settingsScriptAddress(script, networkId),
  };
}

export async function findSettingsUtxo(
  fetcher: IFetcher,
  ref: SettingsRef,
): Promise<UTxO | undefined> {
  const utxos = await fetcher.fetchAddressUTxOs(ref.address, ref.policyId + ref.tokenName);
  return utxos.find((u) => u.output.plutusData !== undefined);
}

export function paymentKeyHash(address: string): string {
  const { pubKeyHash } = deserializeAddress(address);
  if (!pubKeyHash) throw new Error("This address has no payment key");
  return pubKeyHash;
}

const networkIdOf = (network: NetworkInput): 0 | 1 =>
  networkConfig(network).networkId === 1 ? 1 : 0;

export type SettingsInput = {
  provider: ChainClient;
  wallet: TxWallet;
  network: NetworkInput;
};

/**
 * Launch a Settings instance holding `rules`, owned by the wallet's key (the
 * admin). Returns the UNSIGNED transaction and the deployment to persist.
 */
export async function launchSettings(
  input: SettingsInput & { rules: Rules; applyDelay: number },
): Promise<{ built: BuiltTx; deployment: SettingsDeployment }> {
  const builder = new TxBuilder({ network: input.network, provider: input.provider });
  const { utxos, changeAddress } = await builder.readPayer(input.wallet);
  const seed = utxos[0];
  if (seed === undefined) throw new Error("No UTxOs found in wallet");
  const authKeyHash = paymentKeyHash(changeAddress);
  if (authKeyHash !== input.rules.admin) {
    throw new Error("The wallet launching the building must be its admin");
  }
  const deployment: SettingsDeployment = {
    seedUtxo: { txHash: seed.txHash, outputIndex: seed.outputIndex },
    authKeyHash,
    applyDelay: input.applyDelay,
  };
  const parts = launchParts({
    script: settingsScriptFor(deployment),
    seedUtxo: toMeshUtxo(seed),
    datum: { current: rulesData(input.rules), next: null, nextApply: null },
    applyAuth: { kind: "key", hash: authKeyHash },
    networkId: networkIdOf(input.network),
    minUtxoLovelace: SETTINGS_LOVELACE,
  });
  const built = await builder.build(parts, { payer: input.wallet });
  return { built, deployment };
}

/** Read-only view of the rules: usable without a wallet (public page). */
export async function readRules(fetcher: IFetcher, ref: SettingsRef) {
  const utxo = await findSettingsUtxo(fetcher, ref);
  if (utxo === undefined) throw new Error(`Settings UTxO not found at ${ref.address}`);
  return { utxo, ...decodeSettingsDatum(utxo.output.plutusData!) };
}

/** A launched Settings instance: read the rules, propose a change, apply it. */
export class BuildingRules {
  readonly ref: SettingsRef;
  private readonly builder: TxBuilder;

  constructor(
    private readonly input: SettingsInput & { deployment: SettingsDeployment },
  ) {
    this.ref = settingsRefFor(input.deployment, networkIdOf(input.network));
    this.builder = new TxBuilder({ network: input.network, provider: input.provider });
  }

  private async fetch(): Promise<{ utxo: UTxO; datum: SettingsDatum }> {
    const { utxo, current, pending } = await readRules(this.input.provider, this.ref);
    return {
      utxo,
      datum: {
        current: rulesData(current),
        next: pending ? rulesData(pending.rules) : null,
        nextApply: pending ? pending.applyAfter : null,
      },
    };
  }

  read() {
    return readRules(this.input.provider, this.ref);
  }

  /** Propose new rules. Returns the UNSIGNED tx and when it can be applied. */
  async propose(rules: Rules, now?: number): Promise<{ built: BuiltTx; applyAfter: number }> {
    const validFrom = now ?? (await chainTime(this.input.provider));
    const { utxo, datum } = await this.fetch();
    const timing = {
      validFrom,
      applyDelay: this.input.deployment.applyDelay,
      ttlMs: PROPOSE_TTL_MS,
    };
    const parts = proposeParts({
      ...timing,
      script: settingsScriptFor(this.input.deployment),
      settingsUtxo: utxo,
      datum,
      newValue: rulesData(rules),
      proposeAuth: { kind: "key", hash: this.input.deployment.authKeyHash },
    });
    const built = await this.builder.build(parts, { payer: this.input.wallet });
    return { built, applyAfter: proposalTiming(timing).nextApply };
  }

  /** Make the pending rules current. Fails before their `applyAfter`. */
  async apply(now?: number): Promise<BuiltTx> {
    const validFrom = now ?? (await chainTime(this.input.provider));
    const { utxo, datum } = await this.fetch();
    const parts = applyParts({
      script: settingsScriptFor(this.input.deployment),
      settingsUtxo: utxo,
      datum,
      validFrom,
      applyAuth: { kind: "key", hash: this.input.deployment.authKeyHash },
    });
    return this.builder.build(parts, { payer: this.input.wallet });
  }
}
