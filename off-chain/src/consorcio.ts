import {
  applyParamsToScript,
  builtinByteString,
  type BuiltTx,
  type IFetcher,
  mint,
  message,
  networkConfig,
  type NetworkInput,
  output,
  outputReference,
  guard,
  referenceInput,
  resolveScriptHash,
  spend,
  TxBuilder,
  type TxWallet,
  type UTxO,
  validity,
} from "@meshsdk/core";

import { bundledBlueprint } from "./blueprint.generated.js";
import {
  decodeDatum,
  mintRedeemer,
  nextTreasuryState,
  type OutRef,
  type ProposalState,
  proposalData,
  proposalTokenName,
  type Rules,
  spendRedeemer,
  tally,
  TREASURY_TOKEN_NAME,
  type TreasuryState,
  treasuryData,
} from "./codec.js";
import {
  chainTime,
  type ChainClient,
  findSettingsUtxo,
  paymentKeyHash,
  readRules,
  type SettingsDeployment,
  type SettingsRef,
  settingsRefFor,
} from "./settings.js";

// Framework-agnostic bindings for the consorcio validator: derive its script
// and address, read the treasury and proposals, and build every transaction of
// spec/consorcio.md. No Node-only dependencies: safe in a browser.

export const LANGUAGE_VERSION = "V3" as const;

/** Shape of the CIP-57 blueprint produced by the on-chain `aiken build`. */
export type Blueprint = {
  validators: { title: string; compiledCode: string; [key: string]: unknown }[];
  [key: string]: unknown;
};

export function hasBundledBlueprint(): boolean {
  return bundledBlueprint !== null;
}

function consorcioCode(): string {
  if (bundledBlueprint === null) {
    throw new Error(
      "No blueprint was bundled. Build the on-chain component, then the off-chain one.",
    );
  }
  const v = bundledBlueprint.validators.find((x) => x.title.endsWith("consorcio.spend"));
  if (!v) throw new Error("consorcio validator not found in the blueprint");
  return v.compiledCode;
}

/** Everything needed to find a building on chain. Public data: safe to commit. */
export type ConsorcioDeployment = {
  settings: SettingsDeployment;
  /** The UTxO spent to mint the treasury NFT; it parameterises the validator. */
  treasurySeed: OutRef;
};

export type ConsorcioScripts = {
  code: string;
  /** Policy id of the treasury NFT and proposal tokens = the script hash. */
  policyId: string;
  /** Address holding the treasury and the proposals. */
  address: string;
  treasuryUnit: string;
  settings: SettingsRef;
};

const networkIdOf = (network: NetworkInput): 0 | 1 =>
  networkConfig(network).networkId === 1 ? 1 : 0;

/** Derive the parameterised validator and its address. Pure: no network access. */
export function consorcioScripts(
  deployment: ConsorcioDeployment,
  network: NetworkInput,
): ConsorcioScripts {
  const settings = settingsRefFor(deployment.settings, networkIdOf(network));
  const code = applyParamsToScript(
    consorcioCode(),
    [
      builtinByteString(settings.policyId),
      builtinByteString(settings.tokenName),
      outputReference(deployment.treasurySeed.txHash, deployment.treasurySeed.outputIndex),
    ],
    "JSON",
  );
  const policyId = resolveScriptHash(code, LANGUAGE_VERSION);
  const address = new TxBuilder({ network }).scriptAddress({ code, version: LANGUAGE_VERSION });
  return { code, policyId, address, treasuryUnit: policyId + TREASURY_TOKEN_NAME, settings };
}

/**
 * Lovelace locked with a proposal. Every vote grows its datum (and so its
 * minimum ADA), while the validator keeps the proposal's value fixed during the
 * vote, so the deposit covers a vote from every owner from the start. It is
 * released when the proposal is executed or withdrawn.
 */
export const proposalDeposit = (owners: number): bigint => 2_000_000n + 200_000n * BigInt(owners);

export type Treasury = { utxo: UTxO; lovelace: bigint; state: TreasuryState };
export type Proposal = { utxo: UTxO; tokenName: string; state: ProposalState };

const lovelaceOf = (utxo: UTxO): bigint =>
  BigInt(utxo.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0");

/** Read-only view of a building: works without a wallet (the public page). */
export class ConsorcioReader {
  readonly scripts: ConsorcioScripts;
  protected readonly networkId: 0 | 1;

  constructor(
    protected readonly fetcher: IFetcher,
    protected readonly network: NetworkInput,
    readonly deployment: ConsorcioDeployment,
  ) {
    this.scripts = consorcioScripts(deployment, network);
    this.networkId = networkIdOf(network);
  }

  rules() {
    return readRules(this.fetcher, this.scripts.settings);
  }

  async treasury(): Promise<Treasury> {
    const utxos = await this.fetcher.fetchAddressUTxOs(
      this.scripts.address,
      this.scripts.treasuryUnit,
    );
    const utxo = utxos.find((u) => u.output.plutusData !== undefined);
    if (!utxo) throw new Error("Treasury not found: create the building first");
    const decoded = decodeDatum(utxo.output.plutusData!, this.networkId);
    if (decoded.kind !== "treasury") throw new Error("Malformed treasury datum");
    return { utxo, lovelace: lovelaceOf(utxo), state: decoded.treasury };
  }

  async proposals(): Promise<Proposal[]> {
    const utxos = await this.fetcher.fetchAddressUTxOs(this.scripts.address);
    const out: Proposal[] = [];
    for (const utxo of utxos) {
      const token = utxo.output.amount.find(
        (a) => a.unit.startsWith(this.scripts.policyId) && a.unit !== this.scripts.treasuryUnit,
      );
      if (!token || !utxo.output.plutusData) continue;
      const decoded = decodeDatum(utxo.output.plutusData, this.networkId);
      if (decoded.kind !== "proposal") continue;
      out.push({
        utxo,
        tokenName: token.unit.slice(this.scripts.policyId.length),
        state: decoded.proposal,
      });
    }
    return out.sort((a, b) => a.state.deadline - b.state.deadline);
  }
}

export type ConsorcioInput = {
  provider: ChainClient;
  network: NetworkInput;
  /** The wallet that pays, signs and gets the change. */
  wallet: TxWallet;
  deployment: ConsorcioDeployment;
};

/**
 * How long the time-bound transactions stay valid. The upper bound must stay
 * inside the node's time-conversion horizon, which is short on a local devnet
 * (a longer window fails there with PastHorizon); 3 minutes is safe everywhere.
 */
export const TX_TTL_MS = 180_000;

/**
 * Build the transaction that creates the building's treasury: spend a wallet
 * UTxO as the one-shot seed, mint the treasury NFT and lock it with
 * `initialLovelace`. Launch the Settings instance first.
 */
export async function createTreasury(input: {
  provider: ChainClient;
  network: NetworkInput;
  wallet: TxWallet;
  settings: SettingsDeployment;
  initialLovelace: bigint;
}): Promise<{ built: BuiltTx; deployment: ConsorcioDeployment }> {
  const builder = new TxBuilder({ network: input.network, provider: input.provider });
  const { utxos } = await builder.readPayer(input.wallet);
  // Never reuse the Settings seed (already spent) — any other wallet UTxO works.
  const seed = utxos.find(
    (u) =>
      !(u.txHash === input.settings.seedUtxo.txHash &&
        u.outputIndex === input.settings.seedUtxo.outputIndex),
  );
  if (!seed) throw new Error("No UTxOs found in wallet");
  const deployment: ConsorcioDeployment = {
    settings: input.settings,
    treasurySeed: { txHash: seed.txHash, outputIndex: seed.outputIndex },
  };
  const s = consorcioScripts(deployment, input.network);
  const built = await builder.build(
    [
      spend.pubKey({ utxo: seed, label: "seed" }),
      mint.plutus({
        script: { code: s.code, version: LANGUAGE_VERSION },
        redeemer: { data: mintRedeemer.createTreasury() },
        assets: { [TREASURY_TOKEN_NAME]: 1n },
      }),
      output({
        address: s.address,
        value: { lovelace: input.initialLovelace, [s.treasuryUnit]: 1n },
        datum: { type: "inline", data: treasuryData({ periodEnd: 0, spent: 0n }) },
        label: "treasury",
      }),
    ],
    { payer: input.wallet },
  );
  return { built, deployment };
}

const hasPaymentKey = (address: string): boolean => {
  try {
    paymentKeyHash(address);
    return true;
  } catch {
    return false;
  }
};

/** A building, with a wallet to act on it. Every method returns an UNSIGNED tx. */
export class Consorcio extends ConsorcioReader {
  private readonly builder: TxBuilder;
  private readonly wallet: TxWallet;
  private readonly provider: ChainClient;

  constructor(input: ConsorcioInput) {
    super(input.provider, input.network, input.deployment);
    this.provider = input.provider;
    this.wallet = input.wallet;
    this.builder = new TxBuilder({ network: input.network, provider: input.provider });
  }

  private get script() {
    return { code: this.scripts.code, version: LANGUAGE_VERSION };
  }

  private async settingsUtxo(): Promise<UTxO> {
    const utxo = await findSettingsUtxo(this.provider, this.scripts.settings);
    if (!utxo) throw new Error("Settings UTxO not found");
    return utxo;
  }

  /** The connected wallet: its address, payment key hash and balance. */
  async whoAmI(): Promise<{ address: string; pkh: string; lovelace: bigint }> {
    const { changeAddress, utxos } = await this.builder.readPayer(this.wallet);
    return {
      address: changeAddress,
      pkh: paymentKeyHash(changeAddress),
      lovelace: utxos.reduce((acc, u) => acc + BigInt(u.value.lovelace ?? 0n), 0n),
    };
  }

  private async signerKeyHash(): Promise<string> {
    const { changeAddress } = await this.builder.readPayer(this.wallet);
    return paymentKeyHash(changeAddress);
  }

  private treasuryOutput(t: Treasury, lovelace: bigint, state: TreasuryState) {
    return output({
      address: this.scripts.address,
      value: { lovelace, [this.scripts.treasuryUnit]: 1n },
      datum: { type: "inline", data: treasuryData(state) },
      label: "treasury",
    });
  }

  /** Pay expensas: anyone adds lovelace to the treasury. */
  async deposit(lovelace: bigint): Promise<BuiltTx> {
    if (lovelace <= 0n) throw new Error("The deposit must be positive");
    const t = await this.treasury();
    return this.builder.build(
      [
        spend.plutus({
          utxo: t.utxo,
          script: this.script,
          redeemer: { data: spendRedeemer.deposit() },
        }),
        this.treasuryOutput(t, t.lovelace + lovelace, t.state),
        referenceInput({ utxo: await this.settingsUtxo() }),
      ],
      { payer: this.wallet },
    );
  }

  /**
   * A small expense the admin pays alone, within the budget per period. The
   * concept and invoice hash go in the transaction metadata (CIP-20).
   */
  async adminSpend(
    recipient: string,
    lovelace: bigint,
    concept: string,
    invoiceHash = "",
  ): Promise<BuiltTx> {
    if (lovelace <= 0n) throw new Error("The amount must be positive");
    const [t, { current: rules }, now, signer] = await Promise.all([
      this.treasury(),
      this.rules(),
      chainTime(this.provider),
      this.signerKeyHash(),
    ]);
    if (signer !== rules.admin) throw new Error("Only the admin can pay expenses alone");
    if (rules.paused) throw new Error("The building is paused");
    const next = nextTreasuryState(t.state, rules, now, lovelace);
    // The whole validity range must lie inside one budget period.
    const until = Math.min(now + TX_TTL_MS, next.periodEnd - 1);
    return this.builder.build(
      [
        spend.plutus({
          utxo: t.utxo,
          script: this.script,
          redeemer: { data: spendRedeemer.adminSpend() },
        }),
        this.treasuryOutput(t, t.lovelace - lovelace, next),
        output({ address: recipient, value: { lovelace }, label: "provider" }),
        referenceInput({ utxo: await this.settingsUtxo() }),
        guard.pubKey({ keyHash: rules.admin }),
        validity({ from: now, until }),
        message({ text: [`Gasto: ${concept}`, ...(invoiceHash ? [`Factura: ${invoiceHash}`] : [])] }),
      ],
      { payer: this.wallet },
    );
  }

  /** Propose a large expense for the owners to vote on (admin or owner). */
  async propose(p: {
    recipient: string;
    lovelace: bigint;
    title: string;
    documentHash?: string;
    /** Vote length; at least the building's minimum. */
    votingMs?: number;
  }): Promise<{ built: BuiltTx; tokenName: string; deadline: number }> {
    const [{ current: rules }, now, signer] = await Promise.all([
      this.rules(),
      chainTime(this.provider),
      this.signerKeyHash(),
    ]);
    if (signer !== rules.admin && !rules.owners.some((o) => o.pkh === signer)) {
      throw new Error("Only the admin or an owner can propose an expense");
    }
    if (!hasPaymentKey(p.recipient)) {
      throw new Error("The recipient must be a wallet address, not a script");
    }
    const { utxos } = await this.builder.readPayer(this.wallet);
    const seed = utxos[0];
    if (!seed) throw new Error("No UTxOs found in wallet");
    const seedRef = { txHash: seed.txHash, outputIndex: seed.outputIndex };
    const tokenName = proposalTokenName(seedRef);
    const until = now + TX_TTL_MS;
    const deadline = until + Math.max(p.votingMs ?? 0, rules.votingMs);
    const state: ProposalState = {
      recipient: p.recipient,
      amount: p.lovelace,
      title: p.title,
      documentHash: p.documentHash ?? "",
      deadline,
      votes: [],
    };
    const built = await this.builder.build(
      [
        spend.pubKey({ utxo: seed, label: "seed" }),
        mint.plutus({
          script: this.script,
          redeemer: { data: mintRedeemer.createProposal(seedRef) },
          assets: { [tokenName]: 1n },
        }),
        output({
          address: this.scripts.address,
          value: {
            lovelace: proposalDeposit(rules.owners.length),
            [this.scripts.policyId + tokenName]: 1n,
          },
          datum: { type: "inline", data: proposalData(state) },
          label: "proposal",
        }),
        referenceInput({ utxo: await this.settingsUtxo() }),
        guard.pubKey({ keyHash: signer }),
        validity({ until }),
      ],
      { payer: this.wallet },
    );
    return { built, tokenName, deadline };
  }

  /** Cast the wallet owner's vote on an open proposal. */
  async vote(proposal: Proposal, approve: boolean): Promise<BuiltTx> {
    const [now, voter] = await Promise.all([chainTime(this.provider), this.signerKeyHash()]);
    if (now > proposal.state.deadline) throw new Error("The vote is closed");
    if (proposal.state.votes.some((v) => v.voter === voter)) {
      throw new Error("You already voted on this proposal");
    }
    const next: ProposalState = {
      ...proposal.state,
      votes: [...proposal.state.votes, { voter, approve }],
    };
    return this.builder.build(
      [
        spend.plutus({
          utxo: proposal.utxo,
          script: this.script,
          redeemer: { data: spendRedeemer.castVote(voter, approve) },
        }),
        output({
          address: this.scripts.address,
          value: Object.fromEntries(
            proposal.utxo.output.amount.map((a) => [a.unit, BigInt(a.quantity)]),
          ),
          datum: { type: "inline", data: proposalData(next) },
          label: "proposal",
        }),
        referenceInput({ utxo: await this.settingsUtxo() }),
        guard.pubKey({ keyHash: voter }),
        validity({ until: Math.min(now + TX_TTL_MS, proposal.state.deadline) }),
      ],
      { payer: this.wallet },
    );
  }

  /** Pay an approved proposal once its vote closed. Anyone can submit it. */
  async execute(proposal: Proposal): Promise<BuiltTx> {
    const [t, { current: rules }, now] = await Promise.all([
      this.treasury(),
      this.rules(),
      chainTime(this.provider),
    ]);
    if (now <= proposal.state.deadline) throw new Error("The vote has not closed yet");
    if (!tally(proposal.state, rules).approved) throw new Error("The proposal was not approved");
    if (t.lovelace - proposal.state.amount < 2_000_000n) {
      throw new Error("The treasury does not hold enough to pay this proposal");
    }
    return this.builder.build(
      [
        spend.plutus({
          utxo: t.utxo,
          script: this.script,
          redeemer: { data: spendRedeemer.payProposal() },
        }),
        spend.plutus({
          utxo: proposal.utxo,
          script: this.script,
          redeemer: { data: spendRedeemer.execute() },
        }),
        mint.plutus({
          script: this.script,
          redeemer: { data: mintRedeemer.burnProposal() },
          assets: { [proposal.tokenName]: -1n },
        }),
        this.treasuryOutput(t, t.lovelace - proposal.state.amount, t.state),
        output({
          address: proposal.state.recipient,
          value: { lovelace: proposal.state.amount },
          label: "recipient",
        }),
        referenceInput({ utxo: await this.settingsUtxo() }),
        validity({ from: proposal.state.deadline + 1 }),
        message({ text: [`Gasto aprobado: ${proposal.state.title}`] }),
      ],
      { payer: this.wallet },
    );
  }

  /**
   * The admin withdraws a proposal the owners did not approve, once its vote
   * has closed. An approved proposal cannot be withdrawn, only paid.
   */
  async cancel(proposal: Proposal): Promise<BuiltTx> {
    const [{ current: rules }, now] = await Promise.all([this.rules(), chainTime(this.provider)]);
    if (now <= proposal.state.deadline) throw new Error("The vote has not closed yet");
    if (tally(proposal.state, rules).approved) {
      throw new Error("The owners approved this proposal: it can only be paid");
    }
    return this.builder.build(
      [
        spend.plutus({
          utxo: proposal.utxo,
          script: this.script,
          redeemer: { data: spendRedeemer.cancel() },
        }),
        mint.plutus({
          script: this.script,
          redeemer: { data: mintRedeemer.burnProposal() },
          assets: { [proposal.tokenName]: -1n },
        }),
        referenceInput({ utxo: await this.settingsUtxo() }),
        guard.pubKey({ keyHash: rules.admin }),
        validity({ from: proposal.state.deadline + 1 }),
      ],
      { payer: this.wallet },
    );
  }
}

export type { Rules };
export type { BuiltTx, Cip30WalletApi, TxWallet, UTxO } from "@meshsdk/core";
