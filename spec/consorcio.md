# Consorcio Transparente — protocol specification

A building's common money (the *consorcio*, an HOA) lives in a script that nobody can
drain on their own, not even the administrator. Small expenses are paid by the
administrator up to a budget per period; anything larger needs the owners'
weighted vote. Every movement is public.

## Actors

| Actor | Identified by | Can |
|---|---|---|
| **Administrator** | `admin` key hash in Settings | Pay expenses up to `admin_limit` per period. Propose expenses, and withdraw a proposal the owners rejected once its vote closed (no veto over an approved one). Propose Settings changes (they apply only after the Settings delay). |
| **Owner** (*propietario*) | an entry of `owners` in Settings, with a `weight` (the unit's share, *porcentual*) | Propose expenses. Vote yes or no on an open proposal, once each. |
| **Anyone** | — | Deposit into the treasury (pay *expensas*). Execute an approved proposal once its vote has closed. Read everything. |

## Assets

- **Treasury NFT**: policy = the `consorcio` script hash, name `"treasury"`. Minted exactly
  once (one-shot, gated by the `seed` UTxO). It marks the single treasury UTxO.
- **Proposal token**: same policy, name = `blake2b_224(cbor(seed_ref))`, where `seed_ref` is an
  output reference the minting transaction spends (given in the redeemer). A UTxO can be spent only
  once, so the name is unique. One per proposal, burned when the proposal
  is executed or withdrawn.
- **Funds**: lovelace (ADA). In the MVP the budget and amounts are lovelace. On mainnet the
  intended unit is a USD stablecoin (future work).

## Settings (ContractsLibrary)

The building's rules live in a ContractsLibrary **Settings** UTxO (typed variant), read by the
`consorcio` validator as a reference input. They are updated with Settings' own two-step
`propose` → `apply` flow, so **any change to the rules is public and only takes effect after the
Settings apply delay**. Owners see a pending change coming before it binds.

```
ConsorcioSettings { params: ConsorcioParams }          -- Constr(0, [_]), as settings_typed requires

ConsorcioParams {
  paused: Bool,               -- emergency brake: blocks every outflow while True
  admin: VerificationKeyHash,
  owners: List<Owner>,        -- Owner { pkh: VerificationKeyHash, weight: Int }
  admin_limit: Int,           -- lovelace the admin may spend alone per period
  period_ms: Int,             -- budget period length (e.g. 30 days)
  voting_ms: Int,             -- minimum length of a proposal's vote
  quorum_bps: Int,            -- yes weight needed, in basis points of the total weight (e.g. 5000 = 50 %)
}
```

## Validator `consorcio(settings_policy, settings_token_name, seed)`

One Plutus V3 validator with a `mint` and a `spend` handler, so the policy id and the payment
credential are the same hash. `settings_policy`/`settings_token_name` pin the Settings instance;
`seed` is the output reference whose spending enables the one-shot treasury NFT.

### Datum

```
ConsorcioDatum =
  | Treasury { period_end: Int, spent: Int }
      -- spent: lovelace the admin spent alone in the period ending at period_end (POSIX ms); 0/0 at start
  | Proposal { recipient: Address, amount: Int, title: ByteArray, document_hash: ByteArray,
               deadline: Int, votes: List<Vote> }
      -- Vote { voter: VerificationKeyHash, approve: Bool }
```

### Mint redeemer

| Redeemer | Rules |
|---|---|
| `CreateTreasury` | `seed` is spent. Exactly one token of this policy is minted: `"treasury"` × 1. It goes to an output at this script whose datum is `Treasury { period_end: 0, spent: 0 }`. |
| `CreateProposal { seed_ref }` | Signed by the admin or by an owner. `seed_ref` is spent. Exactly one token of this policy is minted, named `blake2b_224(cbor(seed_ref))`, ×1. It goes to an output at this script with a `Proposal` datum such that: `recipient` is a wallet (its payment credential is a key, not a script), `amount > 0`, `votes == []`, the validity range's upper bound is finite and `deadline >= upper + voting_ms`. |
| `BurnProposal` | Exactly one token of this policy is burned, ×−1, and it is not `"treasury"`. (The spend handler decides *when* a proposal may be closed.) |

### Spend redeemer

Every spend first requires the input being spent to hold a token of this policy (the treasury NFT
for `Treasury`, a proposal token for `Proposal`). UTxOs at the script address without one are not
part of the protocol and cannot be spent through it.

**On the treasury UTxO (`Treasury` datum):**

| Redeemer | Rules |
|---|---|
| `Deposit` | Exactly one continuing output: same address, still holds the NFT, same datum, and its value is ≥ the input's (lovelace strictly greater). |
| `AdminSpend` | Signed by `admin`. Not `paused`. The validity range is finite and lies inside one budget period `[end − period_ms, end)`, with `end = (lower / period_ms + 1) × period_ms`. `outflow` = input lovelace − continuing output lovelace, `outflow > 0`. New `spent` = `spent + outflow` if `end == period_end`, else `outflow`, and the new `spent ≤ admin_limit`. Continuing output: same address, holds the NFT, datum `Treasury { period_end: end, spent: new spent }`, no other assets removed. |
| `PayProposal` | Not `paused`. The transaction spends **exactly one** proposal input (an input at this script holding a proposal token), and that input is spent with the `Execute` redeemer (so a `Cancel` can never release funds). `outflow ≤ proposal.amount`. Continuing output: same address, holds the NFT, same datum. |

**On a proposal UTxO (`Proposal` datum):**

| Redeemer | Rules |
|---|---|
| `CastVote { voter, approve }` | `voter` signs the transaction, is an owner in Settings and has not voted yet. The validity range's upper bound is finite and `≤ deadline`. Exactly one continuing output at the same address with the same value and the same datum, except `votes` = the old votes with `Vote { voter, approve }` added. |
| `Execute` | Not `paused`. The lower bound of the validity range is finite and `> deadline` (the vote is closed). `yes` = sum of the weights of owners in Settings who voted yes, `no` likewise; `yes × 10000 ≥ quorum_bps × total weight` and `yes > no` (*approved*). `recipient` is a wallet (key payment credential) and the outputs to `recipient` add up to at least `amount` lovelace. Because the recipient can never be a script, no script's continuing output (this treasury's or another building's) can be counted as the payment. Exactly one proposal token is burned in the transaction (this one). |
| `Cancel` | Signed by `admin`. The lower bound of the validity range is finite and `> deadline` (the vote is closed), and the proposal is **not** approved by the same rule as `Execute`. This proposal's token is burned. The admin can clear a rejected proposal, never block an approved one. |

## Transactions

1. **Create building**: launch Settings (ContractsLibrary), then mint the treasury NFT and lock it
   with `Treasury { 0, 0 }`.
2. **Pay expensas**: `Deposit` into the treasury.
3. **Small expense**: `AdminSpend` to the provider. The off-chain attaches the invoice hash in the
   transaction metadata.
4. **Large expense**: `CreateProposal` → owners `Vote` → after the deadline, anyone runs
   `Execute` + `PayProposal` + `BurnProposal` in one transaction.
5. **Change rules / pause**: Settings `propose` → wait for the apply delay → `apply`.

## Invariants

- I1. Funds leave the treasury only through `AdminSpend` (bounded per period) or an approved
  proposal (bounded by its amount).
- I2. The admin can never spend more than `admin_limit` lovelace in one budget period on their own.
- I3. A proposal pays out at most once (its token is burned on execution) and only after its vote
  closed with the quorum met and more yes than no weight.
- I4. One owner, one vote per proposal; non-owners cannot vote.
- I5. Two proposals cannot be executed in the same transaction (prevents one payment output
  satisfying two proposals).
- I6. The treasury NFT never leaves the script, and the treasury datum only changes through
  `AdminSpend`.
- I7. While `paused`, nothing leaves the treasury; deposits and votes still work.
- I8. Rule changes are public and delayed by the Settings apply delay.
- I9. The admin has no veto: a proposal can be withdrawn only after its vote closed without
  approval. (The emergency pause still stops payments, as it stops everything; it is a public,
  delayed rule change.)
- I10. A proposal pays a wallet, never a script, so the payment cannot be faked with a script's
  continuing output.

## Known limitations (MVP)

- The Settings authority is the admin key (with the public, delayed change). Moving it to an
  owners' multisig or the ContractsLibrary DAO is future work.
- Weights are read at execution time: a Settings change applied during a vote changes the count.
  The Settings delay should be longer than `voting_ms`.
- Amounts are in lovelace; stablecoin budgeting is future work.
- Proposals pay wallets only. Paying a provider's script (a multisig, say) would need a payment
  output tagged with the proposal's token name; future work.
- A proposal locks a deposit (2 ADA + 0.2 ADA per owner) so every owner can vote without the
  output falling under its minimum ADA (`CastVote` keeps the value fixed). Whoever executes or
  withdraws the proposal receives that deposit back as change.
