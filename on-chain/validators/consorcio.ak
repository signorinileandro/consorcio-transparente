//// Consorcio Transparente: a building's treasury that nobody can drain alone.
////
//// One validator, two handlers, so the policy id and the payment credential
//// share the same hash:
////
//// - `mint` creates the treasury NFT (once) and one token per proposal.
//// - `spend` guards the treasury UTxO and the proposal UTxOs.
////
//// The rules (admin, owners and weights, admin budget, vote length, quorum,
//// pause flag) are read from a ContractsLibrary Settings UTxO given as a
//// reference input. See spec/consorcio.md for the full specification.

use aiken/cbor
use aiken/collection/dict
use aiken/collection/list
use aiken/collection/pairs
use aiken/crypto.{VerificationKeyHash, blake2b_224}
use aiken/interval.{Finite}
use cardano/address.{Address, Script, VerificationKey}
use cardano/assets.{AssetName, Assets, PolicyId, lovelace_of, quantity_of}
use cardano/transaction.{
  InlineDatum, Input, Output, OutputReference, Spend, Transaction, find_input,
}
use consorcio/settings
use contracts_library/settings/types.{SettingsDatum} as library_settings
use consorcio/types.{
  AdminSpend, BurnProposal, Cancel, CastVote, ConsorcioDatum, CreateProposal,
  CreateTreasury, Deposit, Execute, MintAction, PayProposal, Proposal,
  SpendAction, Treasury, Vote, treasury_token_name,
}

validator consorcio(
  settings_policy: PolicyId,
  settings_token_name: AssetName,
  seed: OutputReference,
) {
  mint(redeemer: MintAction, policy_id: PolicyId, self: Transaction) {
    let minted = self.mint |> assets.tokens(policy_id) |> dict.to_pairs()
    when redeemer is {
      CreateTreasury -> {
        expect [Pair(name, 1)] = minted
        expect Some(_) = find_input(self.inputs, seed)
        expect [out] = outputs_holding(self.outputs, policy_id, name)
        and {
          name == treasury_token_name,
          out.address.payment_credential == Script(policy_id),
          out.datum == InlineDatum(Treasury { period_end: 0, spent: 0 }),
        }
      }

      CreateProposal { seed_ref } -> {
        let params = settings.read(self, settings_policy, settings_token_name)
        expect [Pair(name, 1)] = minted
        expect Some(_) = find_input(self.inputs, seed_ref)
        expect Finite(upper) = self.validity_range.upper_bound.bound_type
        expect [out] = outputs_holding(self.outputs, policy_id, name)
        expect InlineDatum(raw) = out.datum
        expect Proposal { recipient, amount, deadline, votes, .. }: ConsorcioDatum =
          raw
        let proposer_ok =
          signed_by(self, params.admin) || list.any(
            params.owners,
            fn(owner) { signed_by(self, owner.pkh) },
          )
        and {
          name == blake2b_224(cbor.serialise(seed_ref)),
          proposer_ok,
          out.address.payment_credential == Script(policy_id),
          pays_a_wallet(recipient),
          amount > 0,
          votes == [],
          deadline >= upper + params.voting_ms,
        }
      }

      BurnProposal -> {
        // The spend handler decides when a proposal may be closed.
        expect [Pair(name, -1)] = minted
        name != treasury_token_name
      }
    }
  }

  spend(
    datum: Option<ConsorcioDatum>,
    redeemer: SpendAction,
    own_ref: OutputReference,
    self: Transaction,
  ) {
    expect Some(datum) = datum
    expect Some(own_input) = find_input(self.inputs, own_ref)
    expect Script(own_hash) = own_input.output.address.payment_credential
    let params = settings.read(self, settings_policy, settings_token_name)
    when datum is {
      Treasury { period_end, spent } -> {
        let own = own_input.output
        expect quantity_of(own.value, own_hash, treasury_token_name) == 1
        let cont =
          continuing_output(self.outputs, own.address, own_hash, treasury_token_name)
        expect InlineDatum(cont_raw) = cont.datum
        expect cont_datum: ConsorcioDatum = cont_raw
        let outflow = lovelace_of(own.value) - lovelace_of(cont.value)
        let tokens_kept =
          assets.without_lovelace(cont.value) == assets.without_lovelace(
            own.value,
          )
        when redeemer is {
          Deposit ->
            and {
              cont_datum == datum,
              outflow < 0,
              assets.match(cont.value, own.value, >=),
            }

          AdminSpend -> {
            expect Finite(lower) = self.validity_range.lower_bound.bound_type
            expect Finite(upper) = self.validity_range.upper_bound.bound_type
            expect params.period_ms > 0
            let end = ( lower / params.period_ms + 1 ) * params.period_ms
            let same_period =
              if self.validity_range.upper_bound.is_inclusive {
                upper < end
              } else {
                upper <= end
              }
            let new_spent =
              if end == period_end {
                spent + outflow
              } else {
                outflow
              }
            and {
              !params.paused,
              signed_by(self, params.admin),
              same_period,
              end >= period_end,
              outflow > 0,
              new_spent <= params.admin_limit,
              cont_datum == Treasury { period_end: end, spent: new_spent },
              tokens_kept,
            }
          }

          PayProposal -> {
            // Exactly one proposal in the transaction (I5), spent with Execute.
            expect [proposal_input] =
              list.filter(self.inputs, fn(i) { is_proposal(i, own_hash) })
            expect InlineDatum(raw) = proposal_input.output.datum
            expect Proposal { amount, .. }: ConsorcioDatum = raw
            expect Some(proposal_redeemer) =
              pairs.get_first(
                self.redeemers,
                Spend(proposal_input.output_reference),
              )
            expect proposal_action: SpendAction = proposal_redeemer
            and {
              !params.paused,
              proposal_action == Execute,
              outflow <= amount,
              cont_datum == datum,
              tokens_kept,
            }
          }

          _ -> False
        }
      }

      Proposal { recipient, amount, title, document_hash, deadline, votes } -> {
        let own = own_input.output
        expect [Pair(name, 1)] =
          own.value |> assets.tokens(own_hash) |> dict.to_pairs()
        expect name != treasury_token_name
        when redeemer is {
          CastVote { voter, approve } -> {
            expect Finite(upper) = self.validity_range.upper_bound.bound_type
            let cont = continuing_output(self.outputs, own.address, own_hash, name)
            expect InlineDatum(cont_raw) = cont.datum
            expect cont_datum: ConsorcioDatum = cont_raw
            let expected =
              Proposal {
                recipient,
                amount,
                title,
                document_hash,
                deadline,
                votes: list.concat(votes, [Vote { voter, approve }]),
              }
            and {
              signed_by(self, voter),
              settings.is_owner(params.owners, voter),
              !list.any(votes, fn(v) { v.voter == voter }),
              upper <= deadline,
              assets.match(cont.value, own.value, ==),
              cont_datum == expected,
            }
          }

          Execute -> {
            expect Finite(lower) = self.validity_range.lower_bound.bound_type
            and {
              !params.paused,
              lower > deadline,
              settings.approved(params, votes),
              // A wallet, never a script: no script's continuing output (this
              // treasury's included) can count as the payment.
              pays_a_wallet(recipient),
              paid_to(self.outputs, recipient) >= amount,
              burns_only(self, own_hash, name),
            }
          }

          // The admin clears a proposal the owners did not approve, once its
          // vote has closed. An approved proposal can only be paid: the admin
          // has no veto.
          Cancel -> {
            expect Finite(lower) = self.validity_range.lower_bound.bound_type
            and {
              signed_by(self, params.admin),
              lower > deadline,
              !settings.approved(params, votes),
              burns_only(self, own_hash, name),
            }
          }

          _ -> False
        }
      }
    }
  }

  else(_) {
    fail
  }
}

// --------------------------------- HELPERS ------------------------------------

fn signed_by(self: Transaction, pkh: VerificationKeyHash) -> Bool {
  list.has(self.extra_signatories, pkh)
}

fn outputs_holding(
  outputs: List<Output>,
  policy_id: PolicyId,
  name: AssetName,
) -> List<Output> {
  list.filter(outputs, fn(o) { quantity_of(o.value, policy_id, name) == 1 })
}

/// The single output that carries `name` on, back to the same address.
fn continuing_output(
  outputs: List<Output>,
  address: Address,
  policy_id: PolicyId,
  name: AssetName,
) -> Output {
  expect [cont] = outputs_holding(outputs, policy_id, name)
  expect cont.address == address
  cont
}

/// An input at this script holding a proposal token (any token of our policy
/// other than the treasury NFT).
fn is_proposal(input: Input, own_hash: PolicyId) -> Bool {
  input.output.address.payment_credential == Script(own_hash) && list.any(
    input.output.value |> assets.tokens(own_hash) |> dict.to_pairs(),
    fn(p) {
      let Pair(n, q) = p
      n != treasury_token_name && q == 1
    },
  )
}

/// The address is a wallet: its payment credential is a key, not a script.
fn pays_a_wallet(address: Address) -> Bool {
  when address.payment_credential is {
    VerificationKey(_) -> True
    Script(_) -> False
  }
}

/// Lovelace paid to `recipient` across all outputs.
fn paid_to(outputs: List<Output>, recipient: Address) -> Int {
  list.foldl(
    outputs,
    0,
    fn(o, acc) {
      if o.address == recipient {
        acc + lovelace_of(o.value)
      } else {
        acc
      }
    },
  )
}

/// The transaction burns exactly one token of our policy, and it is `name`.
fn burns_only(self: Transaction, own_hash: PolicyId, name: AssetName) -> Bool {
  (self.mint |> assets.tokens(own_hash) |> dict.to_pairs()) == [
    Pair(name, -1),
  ]
}

// ---------------------------------- TESTS -------------------------------------
// Unit tests for every handler, including the attacks the protocol must stop.
// Times are POSIX ms: the budget period is 30 days, `now` sits inside the
// period ending at `period_end_now`, and proposals close at `deadline`.

const ada = 1_000_000

const own_hash: ByteArray =
  #"c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0"

const settings_nft_policy: ByteArray =
  #"11111111111111111111111111111111111111111111111111111111"

const settings_nft_name: ByteArray = "settings"

const admin: ByteArray =
  #"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

const owner1: ByteArray =
  #"b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1"

const owner2: ByteArray =
  #"b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2"

const owner3: ByteArray =
  #"b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3"

const stranger: ByteArray =
  #"eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"

const period_ms = 2_592_000_000

const now = 3_000_000_000

const period_end_now = 5_184_000_000

const deadline = 3_100_000_000

fn oref(i: Int) -> OutputReference {
  OutputReference {
    transaction_id: #"0000000000000000000000000000000000000000000000000000000000000000",
    output_index: i,
  }
}

fn seed() -> OutputReference {
  oref(0)
}

fn rules(paused: Bool) -> types.ConsorcioParams {
  types.ConsorcioParams {
    paused,
    admin,
    owners: [
      types.Owner { pkh: owner1, weight: 50 },
      types.Owner { pkh: owner2, weight: 30 },
      types.Owner { pkh: owner3, weight: 20 },
    ],
    admin_limit: 100 * ada,
    period_ms,
    voting_ms: 86_400_000,
    quorum_bps: 5000,
  }
}

fn settings_input(params: types.ConsorcioParams) -> Input {
  let current: Data = types.ConsorcioSettings { params }
  Input {
    output_reference: oref(9),
    output: Output {
      address: address.from_script(settings_nft_policy),
      value: assets.from_lovelace(2 * ada)
        |> assets.add(settings_nft_policy, settings_nft_name, 1),
      datum: InlineDatum(
        contracts_library_settings_datum(current),
      ),
      reference_script: None,
    },
  }
}

fn contracts_library_settings_datum(current: Data) -> Data {
  let datum: Data = SettingsDatum { current, next: None, next_apply: None }
  datum
}

fn script_address() -> Address {
  address.from_script(own_hash)
}

fn recipient() -> Address {
  address.from_verification_key(
    #"dddddddddddddddddddddddddddddddddddddddddddddddddddddddd",
  )
}

fn treasury_value(lovelace: Int) -> Assets {
  assets.from_lovelace(lovelace) |> assets.add(own_hash, treasury_token_name, 1)
}

fn treasury_in(lovelace: Int, datum: ConsorcioDatum) -> Input {
  Input {
    output_reference: oref(1),
    output: Output {
      address: script_address(),
      value: treasury_value(lovelace),
      datum: InlineDatum(datum),
      reference_script: None,
    },
  }
}

fn treasury_out(lovelace: Int, datum: ConsorcioDatum) -> Output {
  Output {
    address: script_address(),
    value: treasury_value(lovelace),
    datum: InlineDatum(datum),
    reference_script: None,
  }
}

fn proposal_name() -> ByteArray {
  blake2b_224(cbor.serialise(oref(7)))
}

fn proposal(votes: List<Vote>) -> ConsorcioDatum {
  Proposal {
    recipient: recipient(),
    amount: 300 * ada,
    title: "Pintura del hall",
    document_hash: #"abcd",
    deadline,
    votes,
  }
}

/// `proposal(votes)` paying `to` instead.
fn proposal_to(to: Address, votes: List<Vote>) -> ConsorcioDatum {
  when proposal(votes) is {
    Proposal { amount, title, document_hash, deadline, votes, .. } ->
      Proposal { recipient: to, amount, title, document_hash, deadline, votes }
    other -> other
  }
}

fn proposal_value() -> Assets {
  assets.from_lovelace(2 * ada) |> assets.add(own_hash, proposal_name(), 1)
}

fn proposal_in(datum: ConsorcioDatum) -> Input {
  Input {
    output_reference: oref(2),
    output: Output {
      address: script_address(),
      value: proposal_value(),
      datum: InlineDatum(datum),
      reference_script: None,
    },
  }
}

fn proposal_out(datum: ConsorcioDatum) -> Output {
  Output {
    address: script_address(),
    value: proposal_value(),
    datum: InlineDatum(datum),
    reference_script: None,
  }
}

fn pay(address: Address, lovelace: Int) -> Output {
  Output {
    address,
    value: assets.from_lovelace(lovelace),
    datum: transaction.NoDatum,
    reference_script: None,
  }
}

fn base_tx(paused: Bool) -> Transaction {
  Transaction {
    ..transaction.placeholder,
    reference_inputs: [settings_input(rules(paused))],
  }
}

fn run_mint(redeemer: MintAction, tx: Transaction) -> Bool {
  consorcio.mint(
    settings_nft_policy,
    settings_nft_name,
    seed(),
    redeemer,
    own_hash,
    tx,
  )
}

fn run_spend(
  datum: ConsorcioDatum,
  redeemer: SpendAction,
  own_ref: OutputReference,
  tx: Transaction,
) -> Bool {
  consorcio.spend(
    settings_nft_policy,
    settings_nft_name,
    seed(),
    Some(datum),
    redeemer,
    own_ref,
    tx,
  )
}

fn fresh_treasury() -> ConsorcioDatum {
  Treasury { period_end: 0, spent: 0 }
}

// ------------------------------ mint: treasury --------------------------------

fn create_treasury_tx(out: Output, minted: Int) -> Transaction {
  Transaction {
    ..base_tx(False),
    inputs: [
      Input { ..treasury_in(0, fresh_treasury()), output_reference: seed() },
    ],
    outputs: [out],
    mint: assets.from_asset(own_hash, treasury_token_name, minted),
  }
}

test create_treasury() {
  run_mint(
    CreateTreasury,
    create_treasury_tx(treasury_out(5 * ada, fresh_treasury()), 1),
  )
}

test create_treasury_fails_without_seed() fail {
  let tx =
    Transaction {
      ..create_treasury_tx(treasury_out(5 * ada, fresh_treasury()), 1),
      inputs: [treasury_in(0, fresh_treasury())],
    }
  run_mint(CreateTreasury, tx)
}

test create_treasury_fails_with_prefilled_budget() fail {
  let out = treasury_out(5 * ada, Treasury { period_end: period_end_now, spent: 0 })
  run_mint(CreateTreasury, create_treasury_tx(out, 1))
}

test create_treasury_fails_minting_two() fail {
  run_mint(
    CreateTreasury,
    create_treasury_tx(treasury_out(5 * ada, fresh_treasury()), 2),
  )
}

test create_treasury_fails_sent_to_a_wallet() fail {
  let out = Output { ..treasury_out(5 * ada, fresh_treasury()), address: recipient() }
  run_mint(CreateTreasury, create_treasury_tx(out, 1))
}

// ------------------------------ mint: proposals -------------------------------

fn create_proposal_tx(
  signer: ByteArray,
  datum: ConsorcioDatum,
  name: ByteArray,
) -> Transaction {
  Transaction {
    ..base_tx(False),
    inputs: [Input { ..proposal_in(datum), output_reference: oref(7) }],
    outputs: [
      Output {
        ..proposal_out(datum),
        value: assets.from_lovelace(2 * ada) |> assets.add(own_hash, name, 1),
      },
    ],
    mint: assets.from_asset(own_hash, name, 1),
    extra_signatories: [signer],
    validity_range: interval.between(now, now + 600_000),
  }
}

test create_proposal_by_owner() {
  run_mint(
    CreateProposal { seed_ref: oref(7) },
    create_proposal_tx(owner2, proposal([]), proposal_name()),
  )
}

test create_proposal_by_admin() {
  run_mint(
    CreateProposal { seed_ref: oref(7) },
    create_proposal_tx(admin, proposal([]), proposal_name()),
  )
}

test create_proposal_fails_for_stranger() fail {
  run_mint(
    CreateProposal { seed_ref: oref(7) },
    create_proposal_tx(stranger, proposal([]), proposal_name()),
  )
}

test create_proposal_fails_with_short_vote() fail {
  let short =
    Proposal {
      recipient: recipient(),
      amount: 300 * ada,
      title: "x",
      document_hash: #"",
      deadline: now + 60_000,
      votes: [],
    }
  run_mint(
    CreateProposal { seed_ref: oref(7) },
    create_proposal_tx(owner1, short, proposal_name()),
  )
}

test create_proposal_fails_paying_a_script() fail {
  // A script recipient (here the treasury itself) would let a continuing
  // output count as the payment.
  run_mint(
    CreateProposal { seed_ref: oref(7) },
    create_proposal_tx(owner1, proposal_to(script_address(), []), proposal_name()),
  )
}

test create_proposal_fails_with_prefilled_votes() fail {
  run_mint(
    CreateProposal { seed_ref: oref(7) },
    create_proposal_tx(
      owner1,
      proposal([Vote { voter: owner1, approve: True }]),
      proposal_name(),
    ),
  )
}

test create_proposal_fails_with_forged_name() fail {
  run_mint(
    CreateProposal { seed_ref: oref(7) },
    create_proposal_tx(owner1, proposal([]), "forged"),
  )
}

test create_proposal_fails_when_seed_not_spent() fail {
  run_mint(
    CreateProposal { seed_ref: oref(8) },
    create_proposal_tx(owner1, proposal([]), blake2b_224(cbor.serialise(oref(8)))),
  )
}

test burn_treasury_nft_fails() fail {
  let tx =
    Transaction {
      ..base_tx(False),
      mint: assets.from_asset(own_hash, treasury_token_name, -1),
    }
  run_mint(BurnProposal, tx)
}

// ------------------------------ spend: deposit --------------------------------

fn deposit_tx(out: Output) -> Transaction {
  Transaction {
    ..base_tx(False),
    inputs: [treasury_in(500 * ada, fresh_treasury())],
    outputs: [out],
  }
}

test deposit() {
  run_spend(
    fresh_treasury(),
    Deposit,
    oref(1),
    deposit_tx(treasury_out(650 * ada, fresh_treasury())),
  )
}

test deposit_works_while_paused() {
  let tx =
    Transaction {
      ..deposit_tx(treasury_out(650 * ada, fresh_treasury())),
      reference_inputs: [settings_input(rules(True))],
    }
  run_spend(fresh_treasury(), Deposit, oref(1), tx)
}

test deposit_fails_if_it_takes_money() fail {
  run_spend(
    fresh_treasury(),
    Deposit,
    oref(1),
    deposit_tx(treasury_out(400 * ada, fresh_treasury())),
  )
}

test deposit_fails_if_it_resets_the_budget() fail {
  let spent = Treasury { period_end: period_end_now, spent: 90 * ada }
  let tx =
    Transaction {
      ..base_tx(False),
      inputs: [treasury_in(500 * ada, spent)],
      outputs: [treasury_out(650 * ada, fresh_treasury())],
    }
  run_spend(spent, Deposit, oref(1), tx)
}

// ---------------------------- spend: admin budget -----------------------------

fn admin_spend_tx(
  before: ConsorcioDatum,
  out_lovelace: Int,
  after: ConsorcioDatum,
  signer: ByteArray,
) -> Transaction {
  Transaction {
    ..base_tx(False),
    inputs: [treasury_in(500 * ada, before)],
    outputs: [
      treasury_out(out_lovelace, after),
      pay(recipient(), 500 * ada - out_lovelace),
    ],
    extra_signatories: [signer],
    validity_range: interval.between(now, now + 600_000),
  }
}

test admin_spend_within_budget() {
  let after = Treasury { period_end: period_end_now, spent: 40 * ada }
  run_spend(
    fresh_treasury(),
    AdminSpend,
    oref(1),
    admin_spend_tx(fresh_treasury(), 460 * ada, after, admin),
  )
}

test admin_spend_up_to_the_exact_limit() {
  let before = Treasury { period_end: period_end_now, spent: 60 * ada }
  let after = Treasury { period_end: period_end_now, spent: 100 * ada }
  run_spend(
    before,
    AdminSpend,
    oref(1),
    admin_spend_tx(before, 460 * ada, after, admin),
  )
}

test admin_spend_fails_over_budget_in_same_period() fail {
  // 80 already spent this period + 30 more > 100 limit.
  let before = Treasury { period_end: period_end_now, spent: 80 * ada }
  let after = Treasury { period_end: period_end_now, spent: 110 * ada }
  run_spend(
    before,
    AdminSpend,
    oref(1),
    admin_spend_tx(before, 470 * ada, after, admin),
  )
}

test admin_spend_budget_resets_in_a_new_period() {
  // 95 spent in the previous period; a new period starts from zero.
  let before = Treasury { period_end: period_end_now - period_ms, spent: 95 * ada }
  let after = Treasury { period_end: period_end_now, spent: 50 * ada }
  run_spend(
    before,
    AdminSpend,
    oref(1),
    admin_spend_tx(before, 450 * ada, after, admin),
  )
}

test admin_spend_fails_with_a_single_huge_payment() fail {
  let after = Treasury { period_end: period_end_now, spent: 400 * ada }
  run_spend(
    fresh_treasury(),
    AdminSpend,
    oref(1),
    admin_spend_tx(fresh_treasury(), 100 * ada, after, admin),
  )
}

test admin_spend_fails_if_it_lies_about_spent() fail {
  // Pays 40 but records 0, to get a fresh budget.
  let after = Treasury { period_end: period_end_now, spent: 0 }
  run_spend(
    fresh_treasury(),
    AdminSpend,
    oref(1),
    admin_spend_tx(fresh_treasury(), 460 * ada, after, admin),
  )
}

test admin_spend_fails_for_an_owner() fail {
  let after = Treasury { period_end: period_end_now, spent: 40 * ada }
  run_spend(
    fresh_treasury(),
    AdminSpend,
    oref(1),
    admin_spend_tx(fresh_treasury(), 460 * ada, after, owner1),
  )
}

test admin_spend_fails_when_paused() fail {
  let after = Treasury { period_end: period_end_now, spent: 40 * ada }
  let tx =
    Transaction {
      ..admin_spend_tx(fresh_treasury(), 460 * ada, after, admin),
      reference_inputs: [settings_input(rules(True))],
    }
  run_spend(fresh_treasury(), AdminSpend, oref(1), tx)
}

test admin_spend_fails_across_two_periods() fail {
  let after = Treasury { period_end: period_end_now, spent: 40 * ada }
  let tx =
    Transaction {
      ..admin_spend_tx(fresh_treasury(), 460 * ada, after, admin),
      validity_range: interval.between(now, period_end_now + 1),
    }
  run_spend(fresh_treasury(), AdminSpend, oref(1), tx)
}

test admin_spend_fails_with_open_validity_range() fail {
  let after = Treasury { period_end: period_end_now, spent: 40 * ada }
  let tx =
    Transaction {
      ..admin_spend_tx(fresh_treasury(), 460 * ada, after, admin),
      validity_range: interval.after(now),
    }
  run_spend(fresh_treasury(), AdminSpend, oref(1), tx)
}

test admin_spend_fails_if_it_takes_the_nft() fail {
  let after = Treasury { period_end: period_end_now, spent: 40 * ada }
  let tx =
    Transaction {
      ..admin_spend_tx(fresh_treasury(), 460 * ada, after, admin),
      outputs: [
        Output { ..treasury_out(460 * ada, after), value: assets.from_lovelace(460 * ada) },
        pay(recipient(), 40 * ada),
      ],
    }
  run_spend(fresh_treasury(), AdminSpend, oref(1), tx)
}

test admin_spend_fails_if_treasury_moves_address() fail {
  let after = Treasury { period_end: period_end_now, spent: 40 * ada }
  let tx =
    Transaction {
      ..admin_spend_tx(fresh_treasury(), 460 * ada, after, admin),
      outputs: [
        Output { ..treasury_out(460 * ada, after), address: recipient() },
        pay(recipient(), 40 * ada),
      ],
    }
  run_spend(fresh_treasury(), AdminSpend, oref(1), tx)
}

test spending_a_utxo_without_our_token_fails() fail {
  let fake =
    Input {
      ..treasury_in(500 * ada, fresh_treasury()),
      output: Output {
        ..treasury_out(500 * ada, fresh_treasury()),
        value: assets.from_lovelace(500 * ada),
      },
    }
  let tx =
    Transaction {
      ..base_tx(False),
      inputs: [fake],
      outputs: [treasury_out(460 * ada, fresh_treasury())],
      extra_signatories: [admin],
    }
  run_spend(fresh_treasury(), Deposit, oref(1), tx)
}

// -------------------------------- spend: votes --------------------------------

fn vote_tx(
  before: ConsorcioDatum,
  after: ConsorcioDatum,
  signer: ByteArray,
  at: Int,
) -> Transaction {
  Transaction {
    ..base_tx(False),
    inputs: [proposal_in(before)],
    outputs: [proposal_out(after)],
    extra_signatories: [signer],
    validity_range: interval.between(at - 600_000, at),
  }
}

test vote_yes() {
  let after = proposal([Vote { voter: owner1, approve: True }])
  run_spend(
    proposal([]),
    CastVote { voter: owner1, approve: True },
    oref(2),
    vote_tx(proposal([]), after, owner1, deadline),
  )
}

test vote_no_after_another_vote() {
  let before = proposal([Vote { voter: owner1, approve: True }])
  let after =
    proposal(
      [Vote { voter: owner1, approve: True }, Vote { voter: owner2, approve: False }],
    )
  run_spend(
    before,
    CastVote { voter: owner2, approve: False },
    oref(2),
    vote_tx(before, after, owner2, now),
  )
}

test vote_fails_for_non_owner() fail {
  let after = proposal([Vote { voter: stranger, approve: True }])
  run_spend(
    proposal([]),
    CastVote { voter: stranger, approve: True },
    oref(2),
    vote_tx(proposal([]), after, stranger, now),
  )
}

test vote_fails_twice() fail {
  let before = proposal([Vote { voter: owner1, approve: True }])
  let after =
    proposal(
      [Vote { voter: owner1, approve: True }, Vote { voter: owner1, approve: True }],
    )
  run_spend(
    before,
    CastVote { voter: owner1, approve: True },
    oref(2),
    vote_tx(before, after, owner1, now),
  )
}

test vote_fails_on_behalf_of_someone_else() fail {
  // owner2 signs but casts owner1's vote.
  let after = proposal([Vote { voter: owner1, approve: True }])
  run_spend(
    proposal([]),
    CastVote { voter: owner1, approve: True },
    oref(2),
    vote_tx(proposal([]), after, owner2, now),
  )
}

test vote_fails_after_deadline() fail {
  let after = proposal([Vote { voter: owner1, approve: True }])
  run_spend(
    proposal([]),
    CastVote { voter: owner1, approve: True },
    oref(2),
    vote_tx(proposal([]), after, owner1, deadline + 1),
  )
}

test vote_fails_if_it_changes_the_amount() fail {
  let after =
    Proposal {
      recipient: recipient(),
      amount: 3000 * ada,
      title: "Pintura del hall",
      document_hash: #"abcd",
      deadline,
      votes: [Vote { voter: owner1, approve: True }],
    }
  run_spend(
    proposal([]),
    CastVote { voter: owner1, approve: True },
    oref(2),
    vote_tx(proposal([]), after, owner1, now),
  )
}

test vote_fails_if_it_erases_votes() fail {
  let before = proposal([Vote { voter: owner2, approve: False }])
  let after = proposal([Vote { voter: owner1, approve: True }])
  run_spend(
    before,
    CastVote { voter: owner1, approve: True },
    oref(2),
    vote_tx(before, after, owner1, now),
  )
}

// --------------------------- spend: execute and pay ---------------------------

const approved_votes: List<Vote> =
  [Vote { voter: owner1, approve: True }, Vote { voter: owner3, approve: True }]

fn execute_tx(
  votes: List<Vote>,
  treasury_after: Int,
  paid: Int,
  burn: Int,
  proposal_redeemer: SpendAction,
) -> Transaction {
  let proposal_action: Data = proposal_redeemer
  let treasury_action: Data = PayProposal
  Transaction {
    ..base_tx(False),
    inputs: [treasury_in(500 * ada, fresh_treasury()), proposal_in(proposal(votes))],
    outputs: [treasury_out(treasury_after, fresh_treasury()), pay(recipient(), paid)],
    mint: assets.from_asset(own_hash, proposal_name(), burn),
    validity_range: interval.between(deadline + 1, deadline + 600_000),
    redeemers: [
      Pair(Spend(oref(1)), treasury_action),
      Pair(Spend(oref(2)), proposal_action),
    ],
  }
}

fn both_pass(tx: Transaction, votes: List<Vote>) -> Bool {
  run_spend(proposal(votes), Execute, oref(2), tx) && run_spend(
    fresh_treasury(),
    PayProposal,
    oref(1),
    tx,
  ) && run_mint(BurnProposal, tx)
}

test execute_approved_proposal() {
  // 50 + 20 = 70 % yes; anyone may submit it, no signature needed.
  both_pass(
    execute_tx(approved_votes, 200 * ada, 300 * ada, -1, Execute),
    approved_votes,
  )
}

test execute_fails_before_deadline() fail {
  let tx =
    Transaction {
      ..execute_tx(approved_votes, 200 * ada, 300 * ada, -1, Execute),
      validity_range: interval.between(deadline, deadline + 600_000),
    }
  run_spend(proposal(approved_votes), Execute, oref(2), tx)
}

test execute_fails_without_quorum() fail {
  // Only owner3 (20 %) voted yes.
  let votes = [Vote { voter: owner3, approve: True }]
  run_spend(
    proposal(votes),
    Execute,
    oref(2),
    execute_tx(votes, 200 * ada, 300 * ada, -1, Execute),
  )
}

test execute_fails_when_no_outweighs_yes() fail {
  // 50 % yes meets the 50 % quorum, but the other 50 % voted no: a tie fails.
  let votes =
    [
      Vote { voter: owner1, approve: True },
      Vote { voter: owner2, approve: False },
      Vote { voter: owner3, approve: False },
    ]
  run_spend(
    proposal(votes),
    Execute,
    oref(2),
    execute_tx(votes, 200 * ada, 300 * ada, -1, Execute),
  )
}

test execute_fails_if_recipient_is_underpaid() fail {
  run_spend(
    proposal(approved_votes),
    Execute,
    oref(2),
    execute_tx(approved_votes, 201 * ada, 299 * ada, -1, Execute),
  )
}

test execute_fails_paying_a_script() fail {
  // An approved proposal paying the treasury's own address: the treasury's
  // continuing output (600) would count as the payment while the 300 ADA go
  // to someone else.
  let to_treasury = proposal_to(script_address(), approved_votes)
  let tx =
    Transaction {
      ..execute_tx(approved_votes, 200 * ada, 300 * ada, -1, Execute),
      inputs: [treasury_in(900 * ada, fresh_treasury()), proposal_in(to_treasury)],
      outputs: [
        treasury_out(600 * ada, fresh_treasury()),
        pay(address.from_verification_key(stranger), 300 * ada),
      ],
    }
  run_spend(to_treasury, Execute, oref(2), tx)
}

test execute_fails_without_burning_the_token() fail {
  run_spend(
    proposal(approved_votes),
    Execute,
    oref(2),
    execute_tx(approved_votes, 200 * ada, 300 * ada, 0, Execute),
  )
}

test execute_fails_when_paused() fail {
  let tx =
    Transaction {
      ..execute_tx(approved_votes, 200 * ada, 300 * ada, -1, Execute),
      reference_inputs: [settings_input(rules(True))],
    }
  run_spend(proposal(approved_votes), Execute, oref(2), tx)
}

test pay_fails_if_treasury_releases_more_than_approved() fail {
  // The recipient gets 300, but 350 leave the treasury (50 to someone else).
  run_spend(
    fresh_treasury(),
    PayProposal,
    oref(1),
    execute_tx(approved_votes, 150 * ada, 300 * ada, -1, Execute),
  )
}

test pay_fails_with_a_cancelled_proposal() fail {
  // The admin cancels a proposal and tries to release its money anyway.
  run_spend(
    fresh_treasury(),
    PayProposal,
    oref(1),
    execute_tx(approved_votes, 200 * ada, 300 * ada, -1, Cancel),
  )
}

test pay_fails_with_two_proposals_in_one_tx() fail {
  // Two approved proposals for the same recipient, one payment output: a
  // double-satisfaction attempt (I5).
  let second =
    Input {
      ..proposal_in(proposal(approved_votes)),
      output_reference: oref(3),
    }
  let base = execute_tx(approved_votes, 200 * ada, 300 * ada, -1, Execute)
  let tx = Transaction { ..base, inputs: list.concat(base.inputs, [second]) }
  run_spend(fresh_treasury(), PayProposal, oref(1), tx)
}

test pay_fails_without_any_proposal() fail {
  let tx =
    Transaction {
      ..base_tx(False),
      inputs: [treasury_in(500 * ada, fresh_treasury())],
      outputs: [treasury_out(200 * ada, fresh_treasury()), pay(recipient(), 300 * ada)],
    }
  run_spend(fresh_treasury(), PayProposal, oref(1), tx)
}

// ------------------------------- spend: cancel --------------------------------

const rejected_votes: List<Vote> =
  [Vote { voter: owner1, approve: False }, Vote { voter: owner3, approve: True }]

fn cancel_tx(signer: ByteArray, votes: List<Vote>) -> Transaction {
  Transaction {
    ..base_tx(False),
    inputs: [proposal_in(proposal(votes))],
    mint: assets.from_asset(own_hash, proposal_name(), -1),
    extra_signatories: [signer],
    validity_range: interval.after(deadline + 1),
  }
}

test cancel_rejected_proposal_by_admin() {
  // 50 % no against 20 % yes, vote closed: the admin clears it.
  run_spend(
    proposal(rejected_votes),
    Cancel,
    oref(2),
    cancel_tx(admin, rejected_votes),
  )
}

test cancel_proposal_nobody_voted() {
  run_spend(proposal([]), Cancel, oref(2), cancel_tx(admin, []))
}

test cancel_fails_for_owner() fail {
  run_spend(
    proposal(rejected_votes),
    Cancel,
    oref(2),
    cancel_tx(owner1, rejected_votes),
  )
}

test cancel_fails_for_an_approved_proposal() fail {
  // The owners approved it: the admin cannot veto it.
  run_spend(
    proposal(approved_votes),
    Cancel,
    oref(2),
    cancel_tx(admin, approved_votes),
  )
}

test cancel_fails_while_the_vote_is_open() fail {
  // Nobody voted yet, but the vote is still open: it is the owners' call.
  let tx =
    Transaction {
      ..cancel_tx(admin, []),
      validity_range: interval.between(now, now + 600_000),
    }
  run_spend(proposal([]), Cancel, oref(2), tx)
}

test cancel_fails_without_a_lower_bound() fail {
  let tx = Transaction { ..cancel_tx(admin, []), validity_range: interval.everything }
  run_spend(proposal([]), Cancel, oref(2), tx)
}

// ------------------------------- settings logic -------------------------------

test tally_counts_weights() {
  settings.tally(
    rules(False).owners,
    [
      Vote { voter: owner1, approve: True },
      Vote { voter: owner2, approve: False },
      Vote { voter: owner3, approve: True },
    ],
  ) == (70, 30)
}

test tally_ignores_former_owners() {
  settings.tally(rules(False).owners, [Vote { voter: stranger, approve: True }]) == (
    0,
    0,
  )
}

test proposal_token_name_matches_the_off_chain() {
  // The off-chain derives the same name with MeshJS (see off-chain codec tests).
  blake2b_224(cbor.serialise(oref(7))) == #"9078c05136a35575f3e6a1fe01ea555764f2e03b228fffddae73dfdc"
}
