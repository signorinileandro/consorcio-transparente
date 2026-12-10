import { serializeData } from "@meshsdk/core";
import { settingsDatumToData } from "@contracts-library/meshjs";
import { describe, expect, it } from "vitest";

import {
  decodeDatum,
  decodeSettingsDatum,
  nextTreasuryState,
  periodEnd,
  type ProposalState,
  proposalData,
  proposalTokenName,
  remainingBudget,
  type Rules,
  rulesData,
  tally,
  treasuryData,
} from "./codec.js";
import { consorcioScripts, type ConsorcioDeployment } from "./consorcio.js";

// Offline tests: encoding must match the on-chain types byte for byte, and the
// budget and tally logic must agree with the validator.

const pkh = (c: string) => c.repeat(56);
const RULES: Rules = {
  paused: false,
  admin: pkh("a"),
  owners: [
    { pkh: pkh("1"), weight: 50 },
    { pkh: pkh("2"), weight: 30 },
    { pkh: pkh("3"), weight: 20 },
  ],
  adminLimit: 100_000_000n,
  periodMs: 2_592_000_000,
  votingMs: 86_400_000,
  quorumBps: 5000,
};
const RECIPIENT =
  "addr_test1qz2fxv2umyhttkxyxp8x0dlpdt3k6cwng5pxj3jhsydzer3jcu5d8ps7zex2k2xt3uqxgjqnnj83ws8lhrn648jjxtwq2ytjqp";

describe("codec", () => {
  it("derives the proposal token name exactly as the validator does", () => {
    // Same value as the on-chain test `proposal_token_name_matches_the_off_chain`.
    expect(proposalTokenName({ txHash: "00".repeat(32), outputIndex: 7 })).toBe(
      "9078c05136a35575f3e6a1fe01ea555764f2e03b228fffddae73dfdc",
    );
  });

  it("round-trips the rules through the ContractsLibrary Settings datum", () => {
    const next = { ...RULES, paused: true };
    const cbor = serializeData(
      settingsDatumToData({
        current: rulesData(RULES),
        next: rulesData(next),
        nextApply: 1_700_000_000_000,
      }),
      "Mesh",
    );
    expect(decodeSettingsDatum(cbor)).toEqual({
      current: RULES,
      pending: { rules: next, applyAfter: 1_700_000_000_000 },
    });
  });

  it("round-trips a treasury datum", () => {
    const cbor = serializeData(treasuryData({ periodEnd: 5_184_000_000, spent: 40n }), "Mesh");
    expect(decodeDatum(cbor, 0)).toEqual({
      kind: "treasury",
      treasury: { periodEnd: 5_184_000_000, spent: 40n },
    });
  });

  it("round-trips a proposal datum, recipient included", () => {
    const state: ProposalState = {
      recipient: RECIPIENT,
      amount: 300_000_000n,
      title: "Pintura del hall",
      documentHash: "abcd",
      deadline: 3_100_000_000,
      votes: [
        { voter: pkh("1"), approve: true },
        { voter: pkh("2"), approve: false },
      ],
    };
    const cbor = serializeData(proposalData(state), "Mesh");
    expect(decodeDatum(cbor, 0)).toEqual({ kind: "proposal", proposal: state });
  });
});

describe("admin budget", () => {
  const now = 3_000_000_000;
  const fresh = { periodEnd: 0, spent: 0n };

  it("computes the period end like the validator", () => {
    expect(periodEnd(now, RULES.periodMs)).toBe(5_184_000_000);
  });

  it("accumulates within a period and refuses to go over the limit", () => {
    const after = nextTreasuryState(fresh, RULES, now, 60_000_000n);
    expect(after).toEqual({ periodEnd: 5_184_000_000, spent: 60_000_000n });
    expect(() => nextTreasuryState(after, RULES, now, 50_000_000n)).toThrow(/admin budget/);
    expect(remainingBudget(after, RULES, now)).toBe(40_000_000n);
  });

  it("starts from zero in a new period", () => {
    const old = { periodEnd: 5_184_000_000 - RULES.periodMs, spent: 95_000_000n };
    expect(remainingBudget(old, RULES, now)).toBe(100_000_000n);
    expect(nextTreasuryState(old, RULES, now, 90_000_000n).spent).toBe(90_000_000n);
  });
});

describe("tally", () => {
  const proposal = (votes: ProposalState["votes"]): ProposalState => ({
    recipient: RECIPIENT,
    amount: 1n,
    title: "",
    documentHash: "",
    deadline: 0,
    votes,
  });

  it("approves with the quorum and more yes than no", () => {
    const v = tally(
      proposal([
        { voter: pkh("1"), approve: true },
        { voter: pkh("3"), approve: true },
      ]),
      RULES,
    );
    expect(v).toEqual({ yes: 70, no: 0, total: 100, approved: true });
  });

  it("rejects a tie and a minority", () => {
    expect(
      tally(
        proposal([
          { voter: pkh("1"), approve: true },
          { voter: pkh("2"), approve: false },
          { voter: pkh("3"), approve: false },
        ]),
        RULES,
      ).approved,
    ).toBe(false);
    expect(tally(proposal([{ voter: pkh("3"), approve: true }]), RULES).approved).toBe(false);
  });

  it("ignores votes of non-owners", () => {
    expect(tally(proposal([{ voter: pkh("e"), approve: true }]), RULES).yes).toBe(0);
  });
});

describe("scripts", () => {
  const deployment: ConsorcioDeployment = {
    settings: {
      seedUtxo: { txHash: "00".repeat(32), outputIndex: 0 },
      authKeyHash: pkh("a"),
      applyDelay: 0,
    },
    treasurySeed: { txHash: "11".repeat(32), outputIndex: 1 },
  };

  it("derives one script per building, bound to its treasury seed", () => {
    const a = consorcioScripts(deployment, "preprod");
    expect(a.policyId).toMatch(/^[0-9a-f]{56}$/);
    expect(a.address.startsWith("addr_test")).toBe(true);
    const b = consorcioScripts(
      { ...deployment, treasurySeed: { ...deployment.treasurySeed, outputIndex: 2 } },
      "preprod",
    );
    expect(b.policyId).not.toBe(a.policyId);
  });
});
