import { deserializeDatum, serializeData } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import { proposalData } from "./codec.js";

import { classifyTx, type KoiosTx, type KoiosTxOutput, messageOf } from "./history.js";

const POLICY = "aa".repeat(28);
const TREASURY = "7472656173757279"; // "treasury"
const PROPOSAL = "bb".repeat(28);
const SCRIPT = "addr_test1script";
const ALICE = "addr_test1alice";
const PLUMBER = "addr_test1plumber";
const scripts = { address: SCRIPT, policyId: POLICY, treasuryUnit: POLICY + TREASURY };

const out = (addr: string, ada: number, asset?: string): KoiosTxOutput => ({
  value: String(ada * 1_000_000),
  payment_addr: { bech32: addr },
  asset_list: asset ? [{ policy_id: POLICY, asset_name: asset, quantity: "1" }] : [],
});
const tx = (p: Partial<KoiosTx>): KoiosTx => ({
  tx_hash: "ff".repeat(32),
  tx_timestamp: 1_800_000_000,
  inputs: [],
  outputs: [],
  ...p,
});

describe("classifyTx", () => {
  it("reads the creation of the treasury", () => {
    const e = classifyTx(tx({ inputs: [out(ALICE, 100)], outputs: [out(SCRIPT, 50, TREASURY)] }), scripts);
    expect(e).toMatchObject({ kind: "created", lovelace: 50_000_000n, time: 1_800_000_000_000 });
  });

  it("reads a deposit and who paid it", () => {
    const e = classifyTx(
      tx({
        inputs: [out(SCRIPT, 50, TREASURY), out(ALICE, 500)],
        outputs: [out(SCRIPT, 450, TREASURY), out(ALICE, 99)],
      }),
      scripts,
    );
    expect(e).toMatchObject({ kind: "deposit", lovelace: 400_000_000n, from: ALICE });
  });

  it("reads an admin expense with its concept and recipient", () => {
    const e = classifyTx(
      tx({
        inputs: [out(SCRIPT, 450, TREASURY), out(ALICE, 20)],
        outputs: [out(SCRIPT, 415, TREASURY), out(PLUMBER, 35), out(ALICE, 19)],
        metadata: { "674": { msg: ["Gasto: Reparacion canilla"] } },
      }),
      scripts,
    );
    expect(e).toMatchObject({
      kind: "admin-spend",
      lovelace: 35_000_000n,
      to: PLUMBER,
      concept: "Reparacion canilla",
    });
  });

  it("reads a paid proposal", () => {
    const e = classifyTx(
      tx({
        inputs: [out(SCRIPT, 415, TREASURY), out(SCRIPT, 3, PROPOSAL)],
        outputs: [out(SCRIPT, 115, TREASURY), out(PLUMBER, 300)],
        metadata: { "674": { msg: ["Gasto aprobado: Pintura del hall"] } },
      }),
      scripts,
    );
    expect(e).toMatchObject({ kind: "proposal-paid", lovelace: 300_000_000n, title: "Pintura del hall" });
  });

  it("reads proposals being created, voted and cancelled", () => {
    const created = tx({ inputs: [out(ALICE, 20)], outputs: [out(SCRIPT, 3, PROPOSAL)] });
    const voted = tx({ inputs: [out(SCRIPT, 3, PROPOSAL)], outputs: [out(SCRIPT, 3, PROPOSAL)] });
    const cancelled = tx({ inputs: [out(SCRIPT, 3, PROPOSAL)], outputs: [out(ALICE, 3)] });
    expect(classifyTx(created, scripts)).toMatchObject({ kind: "proposal-created", proposal: PROPOSAL });
    expect(classifyTx(voted, scripts)).toMatchObject({ kind: "vote", proposal: PROPOSAL });
    expect(classifyTx(cancelled, scripts)).toMatchObject({ kind: "proposal-cancelled", proposal: PROPOSAL });
  });

  it("reads the vote a transaction added from the proposal's datum, as Koios gives it", () => {
    const voter = "cc".repeat(28);
    const datum = proposalData({
      recipient:
        "addr_test1qz50perjwpqpztehk7pw55mxha3692h8u2w47jaz78es7sxksfngeeqnw6k555wmxll0nujh24t5syjn90k9anw683nskx4flu",
      amount: 300_000_000n,
      title: "Pintura del hall",
      documentHash: "",
      deadline: 1_800_000_000_000,
      votes: [{ voter, approve: false }],
    });
    const value = deserializeDatum(serializeData(datum, "Mesh"));
    const withDatum = { ...out(SCRIPT, 3, PROPOSAL), inline_datum: { bytes: null, value } };
    const voted = tx({ inputs: [out(SCRIPT, 3, PROPOSAL)], outputs: [withDatum] });
    expect(classifyTx(voted, scripts)).toMatchObject({
      kind: "vote",
      title: "Pintura del hall",
      lovelace: 300_000_000n,
      voter,
      approve: false,
    });
  });

  it("ignores transactions that do not touch the building", () => {
    expect(classifyTx(tx({ inputs: [out(ALICE, 5)], outputs: [out(SCRIPT, 5)] }), scripts)).toBeNull();
  });
});

describe("messageOf", () => {
  it("accepts a CIP-20 message as a list or a single string", () => {
    expect(messageOf({ metadata: { "674": { msg: ["a", "b"] } } })).toEqual(["a", "b"]);
    expect(messageOf({ metadata: { "674": { msg: "a" } } })).toEqual(["a"]);
    expect(messageOf({ metadata: null })).toEqual([]);
  });
});
