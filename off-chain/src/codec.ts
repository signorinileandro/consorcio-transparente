import {
  type Data,
  deserializeAddress,
  deserializeDatum,
  hexToBytes,
  hexToString,
  mConStr0,
  mConStr1,
  mConStr2,
  mConStr,
  serializeAddressObj,
  serializeData,
  stringToHex,
} from "@meshsdk/core";
import { blake2b } from "@noble/hashes/blake2.js";
import { bytesToHex } from "@noble/hashes/utils.js";

// Plutus data encoding of the consorcio protocol (see spec/consorcio.md and
// on-chain/lib/consorcio/types.ak). Pure and browser-safe: no Node imports.

/** A unit owner and the weight of their vote (the unit's share). */
export type Owner = { pkh: string; weight: number };

/** The building's rules, stored in the ContractsLibrary Settings UTxO. */
export type Rules = {
  paused: boolean;
  /** The administrator's payment key hash. */
  admin: string;
  owners: Owner[];
  /** Lovelace the admin may spend alone per budget period. */
  adminLimit: bigint;
  periodMs: number;
  votingMs: number;
  /** Yes weight needed, in basis points of the total weight. */
  quorumBps: number;
};

export type Vote = { voter: string; approve: boolean };

export type TreasuryState = { periodEnd: number; spent: bigint };

export type ProposalState = {
  /** Bech32 address that receives the money. */
  recipient: string;
  amount: bigint;
  title: string;
  /** Hex hash of the budget or invoice document (may be empty). */
  documentHash: string;
  /** POSIX ms when the vote closes. */
  deadline: number;
  votes: Vote[];
};

export type OutRef = { txHash: string; outputIndex: number };

export const TREASURY_TOKEN_NAME = stringToHex("treasury");

// ---------------------------------- encoding ----------------------------------

const bool = (b: boolean): Data => (b ? mConStr1([]) : mConStr0([]));

export const outRefData = (ref: OutRef): Data => mConStr0([ref.txHash, ref.outputIndex]);

/** A bech32 address as a Plutus `Address`. */
export function addressData(bech32: string): Data {
  const a = deserializeAddress(bech32);
  const payment = a.pubKeyHash ? mConStr0([a.pubKeyHash]) : mConStr1([a.scriptHash]);
  const stake = a.stakeCredentialHash
    ? mConStr0([mConStr0([mConStr0([a.stakeCredentialHash])])])
    : a.stakeScriptCredentialHash
      ? mConStr0([mConStr0([mConStr1([a.stakeScriptCredentialHash])])])
      : mConStr1([]);
  return mConStr0([payment, stake]);
}

/** `ConsorcioSettings { params: ConsorcioParams { .. } }` */
export function rulesData(r: Rules): Data {
  return mConStr0([
    mConStr0([
      bool(r.paused),
      r.admin,
      r.owners.map((o) => mConStr0([o.pkh, o.weight])),
      r.adminLimit,
      r.periodMs,
      r.votingMs,
      r.quorumBps,
    ]),
  ]);
}

export const treasuryData = (t: TreasuryState): Data => mConStr0([t.periodEnd, t.spent]);

export function proposalData(p: ProposalState): Data {
  return mConStr1([
    addressData(p.recipient),
    p.amount,
    stringToHex(p.title),
    p.documentHash,
    p.deadline,
    p.votes.map((v) => mConStr0([v.voter, bool(v.approve)])),
  ]);
}

/** Mint redeemers. */
export const mintRedeemer = {
  createTreasury: (): Data => mConStr0([]),
  createProposal: (seed: OutRef): Data => mConStr1([outRefData(seed)]),
  burnProposal: (): Data => mConStr2([]),
};

/** Spend redeemers, in the order of `SpendAction`. */
export const spendRedeemer = {
  deposit: (): Data => mConStr(0, []),
  adminSpend: (): Data => mConStr(1, []),
  payProposal: (): Data => mConStr(2, []),
  castVote: (voter: string, approve: boolean): Data => mConStr(3, [voter, bool(approve)]),
  execute: (): Data => mConStr(4, []),
  cancel: (): Data => mConStr(5, []),
};

/** The proposal token name for a seed UTxO: blake2b-224 of its CBOR. */
export function proposalTokenName(seed: OutRef): string {
  const cbor = serializeData(outRefData(seed), "Mesh");
  return bytesToHex(blake2b(hexToBytes(cbor), { dkLen: 28 }));
}

/** Hex blake2b-256 of a document's bytes, for `documentHash`. */
export function documentHash(bytes: Uint8Array): string {
  return bytesToHex(blake2b(bytes, { dkLen: 32 }));
}

// ---------------------------------- decoding ----------------------------------

export type J = {
  constructor?: number | bigint;
  fields?: J[];
  int?: number | bigint;
  bytes?: string;
  list?: J[];
};

function constr(v: J | undefined): number {
  const c = v?.constructor;
  if (typeof c !== "number" && typeof c !== "bigint") throw new Error("expected a constructor");
  return Number(c);
}
const int = (v: J | undefined): bigint => {
  if (v?.int === undefined) throw new Error("expected an integer");
  return BigInt(v.int);
};
const bytes = (v: J | undefined): string => {
  if (typeof v?.bytes !== "string") throw new Error("expected bytes");
  return v.bytes;
};
const list = (v: J | undefined): J[] => {
  if (!Array.isArray(v?.list)) throw new Error("expected a list");
  return v.list;
};
const decodeBool = (v: J | undefined): boolean => constr(v) === 1;

export function decodeRules(current: J): Rules {
  const [params] = current.fields ?? [];
  const [paused, admin, owners, adminLimit, periodMs, votingMs, quorumBps] =
    params?.fields ?? [];
  return {
    paused: decodeBool(paused),
    admin: bytes(admin),
    owners: list(owners).map((o) => ({
      pkh: bytes(o.fields?.[0]),
      weight: Number(int(o.fields?.[1])),
    })),
    adminLimit: int(adminLimit),
    periodMs: Number(int(periodMs)),
    votingMs: Number(int(votingMs)),
    quorumBps: Number(int(quorumBps)),
  };
}

export type Decoded =
  | { kind: "treasury"; treasury: TreasuryState }
  | { kind: "proposal"; proposal: ProposalState };

/** Decode a protocol UTxO's inline datum. `networkId` renders the recipient. */
export function decodeDatum(cbor: string, networkId: number): Decoded {
  return decodeDatumJson(deserializeDatum<J>(cbor), networkId);
}

/** `decodeDatum` for a datum already in detailed-schema JSON (as Koios gives it). */
export function decodeDatumJson(json: J, networkId: number): Decoded {
  const f = json.fields ?? [];
  if (constr(json) === 0) {
    return { kind: "treasury", treasury: { periodEnd: Number(int(f[0])), spent: int(f[1]) } };
  }
  return {
    kind: "proposal",
    proposal: {
      recipient: serializeAddressObj(f[0] as never, networkId),
      amount: int(f[1]),
      title: hexToString(bytes(f[2])),
      documentHash: bytes(f[3]),
      deadline: Number(int(f[4])),
      votes: list(f[5]).map((v) => ({
        voter: bytes(v.fields?.[0]),
        approve: decodeBool(v.fields?.[1]),
      })),
    },
  };
}

/** Decode the ContractsLibrary Settings datum: current rules and any pending change. */
export function decodeSettingsDatum(cbor: string): {
  current: Rules;
  pending: { rules: Rules; applyAfter: number } | null;
} {
  const json = deserializeDatum<J>(cbor);
  const [current, next, nextApply] = json.fields ?? [];
  const some = (v: J | undefined): J | null => (constr(v) === 0 ? (v?.fields?.[0] ?? null) : null);
  const nextValue = some(next);
  const nextApplyValue = some(nextApply);
  return {
    current: decodeRules(current!),
    pending:
      nextValue && nextApplyValue
        ? { rules: decodeRules(nextValue), applyAfter: Number(int(nextApplyValue)) }
        : null,
  };
}

// ---------------------------------- budget ------------------------------------

/** End (POSIX ms) of the budget period containing `time`, as the validator computes it. */
export const periodEnd = (time: number, periodMs: number): number =>
  (Math.floor(time / periodMs) + 1) * periodMs;

/** The treasury state after the admin spends `amount` at `time`, or an error if over budget. */
export function nextTreasuryState(
  state: TreasuryState,
  rules: Rules,
  time: number,
  amount: bigint,
): TreasuryState {
  const end = periodEnd(time, rules.periodMs);
  const spent = end === state.periodEnd ? state.spent + amount : amount;
  if (spent > rules.adminLimit) {
    throw new Error(
      `Over the admin budget: ${spent} > ${rules.adminLimit} lovelace this period. ` +
        "Larger expenses need an owners' vote.",
    );
  }
  return { periodEnd: end, spent };
}

/** What the admin can still spend alone at `time`. */
export function remainingBudget(state: TreasuryState, rules: Rules, time: number): bigint {
  const end = periodEnd(time, rules.periodMs);
  const spent = end === state.periodEnd ? state.spent : 0n;
  return rules.adminLimit - spent;
}

/** Yes/no weight and whether the proposal passes, by the current rules. */
export function tally(proposal: ProposalState, rules: Rules) {
  const weightOf = (pkh: string) => rules.owners.find((o) => o.pkh === pkh)?.weight ?? 0;
  let yes = 0;
  let no = 0;
  for (const v of proposal.votes) {
    if (v.approve) yes += weightOf(v.voter);
    else no += weightOf(v.voter);
  }
  const total = rules.owners.reduce((acc, o) => acc + o.weight, 0);
  const approved = yes * 10000 >= rules.quorumBps * total && yes > no;
  return { yes, no, total, approved };
}
