# Consorcio Transparente

**A building's shared money, on Cardano, in plain sight.**

In Argentina, apartment buildings are run as *consorcios*: every owner pays a monthly fee
(*expensas*) into a common fund, and an administrator spends it on cleaning, repairs, salaries
and services. Owners usually see only a monthly PDF with totals. They cannot check where the
money went, large expenses are approved in meetings few people attend, and distrust between
owners and administrators is the norm. The same story repeats with HOAs in the US and
*condomínios* in Brazil.

Consorcio Transparente puts the common fund in a smart contract:

- **Anyone can pay** their fees into the building's treasury.
- **The administrator pays small expenses alone**, up to a budget per period (100 ADA every 30
  days in the demo). The contract refuses anything above it.
- **Large expenses are voted by the owners**, each vote weighted by the owner's share of the
  building. The payment goes out only after the vote closes with quorum and more yes than no.
- **Everything is public**: balance, every payment with its concept, every proposal and every
  vote.
- **An emergency pause** stops all outgoing money, and every change to the rules is public and
  delayed before it applies.

**Live demo (preprod):** https://consorcio-transparente.pages.dev

Team: **Leandro Signorini** (solo).

---

## Try it

Open the [live page](https://consorcio-transparente.pages.dev). No wallet is needed to look:

- the treasury balance and how much of the administrator's budget is used this period;
- the open vote, *Cambio de bomba de agua* (450 ADA), with each owner's vote and the quorum line;
- the activity: fee payments, the administrator's small expenses with their concepts
  (*Reparacion canilla del lavadero*, *Lamparitas del pasillo*), approved expenses paid after a
  vote (*Pintura del hall*, *Limpieza del tanque de agua*), a rejected and withdrawn proposal
  (*Cambio de buzones*), and every vote, each linked to its transaction;
- the rules in force, read from the ContractsLibrary Settings.

With a [CIP-30](https://cips.cardano.org/cip/CIP-0030) wallet (Lace, Eternl…) set to **preprod**,
you can pay fees into the treasury. The owners' and administrator's actions (vote, propose, pay
small expenses, withdraw) show up for their wallets. The page is in Spanish, the product's
language; the button at the top switches it to English.

## How it works

```mermaid
flowchart LR
    owners["Owners<br/>(weighted shares)"]
    admin["Administrator"]
    anyone["Anyone"]
    settings[("Settings<br/>ContractsLibrary<br/>rules + pause")]
    treasury[("Treasury UTxO<br/>NFT + budget used")]
    proposal[("Proposal UTxO<br/>token + votes")]
    provider["Provider<br/>(plumber, painter…)"]

    anyone -- "Deposit" --> treasury
    owners -- "CreateProposal / Vote" --> proposal
    admin -- "CreateProposal /<br/>Cancel (only if rejected)" --> proposal
    treasury -- "AdminSpend: signed by the admin,<br/>within the period's budget" --> provider
    treasury -- "PayProposal + Execute: after the vote,<br/>with quorum and majority" --> provider
    proposal -. "approved, token burned" .-> provider
    settings -. "reference input" .-> treasury
    settings -. "reference input" .-> proposal
```

One Aiken validator, [`consorcio.ak`](on-chain/validators/consorcio.ak), handles both minting and
spending. It is parameterised by the Settings NFT and a one-shot seed UTxO, so each building has
its own script address.

- **Treasury.** A UTxO holding the building's money and a unique NFT, with a datum that tracks
  what the administrator spent in the current budget period. Deposits may only add money;
  `AdminSpend` checks the signer is the administrator, that the whole validity range sits inside
  one period, and that the period's total stays within the limit.
- **Proposals.** Each large expense is a UTxO with its own token (named after the seed UTxO that
  minted it), the recipient, amount, title, an optional document hash, the deadline and the votes
  so far. An owner votes once, signed with their own key, before the deadline. After the
  deadline anyone can execute an approved proposal: the treasury pays exactly the amount to the
  recipient and the token is burned, so it can never pay twice. The recipient must be a wallet
  (a key address, not a script), so no script output can pass for the payment. The administrator
  has no veto: they can only withdraw a proposal after its vote closed without approval.
- **Rules.** Administrator, owners and their weights, budget limit and period, minimum vote
  length, quorum and the pause flag live in a ContractsLibrary **Settings** UTxO, read as a
  reference input by every transaction that moves the treasury or a proposal.

The full specification (actors, datums, redeemers, transactions, invariants) is in
[`spec/consorcio.md`](spec/consorcio.md).

### How ContractsLibrary is used

The building's rules are an instance of IOG's
[contracts-library](https://github.com/input-output-hk/contracts-library) **Settings** (typed
variant), driven off-chain through `@contracts-library/meshjs` and read on-chain through
`contracts-library-aiken`:

- the consorcio validator finds the Settings UTxO by its NFT among the reference inputs and
  decodes the rules from it ([`settings.ak`](on-chain/lib/consorcio/settings.ak));
- a rule change takes two transactions, `propose` and then `apply` after the apply delay (15
  minutes in the demo), so owners always see a change coming before it binds
  ([`settings.ts`](off-chain/src/settings.ts));
- the emergency pause is a rule like any other: `pause` and `unpause` go through the same delayed
  change, and while paused the validator lets nothing out of the treasury (deposits and votes
  still work).

## Deployed on preprod

The demo building: three owners with 40, 35 and 25 % of the building; the administrator may
spend 100 ADA every 30 days alone; votes last at least 10 minutes and need 50 % of the shares
voting yes; rule changes wait 15 minutes.

| | |
|---|---|
| Consorcio script hash = policy ID (treasury NFT and proposal tokens) | `2d288cfda31b341f28d1c3a28371085b0c1d2738541bfe9234bfe309` |
| Treasury script address | [`addr_test1wqkj3r8a5vdng8eg68p69qm3ppdsc8f88p2phl5jxjl7xzgwvn7cx`](https://preprod.cardanoscan.io/address/addr_test1wqkj3r8a5vdng8eg68p69qm3ppdsc8f88p2phl5jxjl7xzgwvn7cx) |
| Settings policy ID (ContractsLibrary) | `4d1b5b394d004d8b6fb7f86062e135cfed20f1cf226af7833b69693b` |
| Deployment parameters (seeds, Settings authority, apply delay) | [`deployments/preprod.json`](deployments/preprod.json) |
| Building definition used to create it | [`deployments/preprod-building.json`](deployments/preprod-building.json) |

Every flow has run on preprod with real transactions: deposits, the administrator's small
expenses within the budget, proposals voted yes and no, approved proposals paid, rejected and
withdrawn proposals, and the same actions from the web page through a CIP-30 wallet.

## Security

The validator is tested against attacks, not only the happy path. **60 on-chain tests** in
[`consorcio.ak`](on-chain/validators/consorcio.ak), among them:

- **budget:** spending over the limit, in one payment or over several in the same period;
  lying about the amount already spent; a validity range that spans two periods or has no
  bounds; an owner (not the administrator) spending; spending while paused;
- **votes:** a non-owner voting, voting twice, voting on behalf of someone else, voting after the
  deadline, changing the amount or erasing earlier votes while voting;
- **payments:** executing before the deadline, without quorum, or when *no* outweighs *yes*;
  underpaying the recipient; releasing more than approved; not burning the token; paying a
  cancelled proposal; paying two proposals with one output in the same transaction; a proposal
  that pays a script (such as the treasury itself, whose own output would pass for the payment);
- **withdrawals:** an owner withdrawing; the administrator withdrawing an approved proposal (a
  veto) or one whose vote is still open;
- **treasury:** stealing or burning the NFT, moving the treasury to another address, a deposit
  that takes money out or resets the budget, a forged proposal token.

Invariants (from the [spec](spec/consorcio.md)): money leaves only through a bounded
administrator expense or an approved proposal; a proposal pays at most once; one owner, one vote;
the administrator cannot veto an approved proposal; nothing leaves while paused; rule changes are
public and delayed.

Off-chain, 19 unit tests cover the datum encoding, the budget and vote arithmetic and the reading
of the building's history, and an end-to-end test
([`consorcio.integration.test.ts`](off-chain/src/consorcio.integration.test.ts)) runs a whole
building on a local Yaci devnet: create it, deposit, a small expense within the budget (and one
over it refused), a proposal, three votes, no payment before the vote closes, the payment after
it, and the pause.

**Known limitations (MVP):**

- The Settings authority is the administrator's key. Changes are public and delayed, but moving
  that authority to an owners' multisig or the ContractsLibrary DAO is future work.
- Vote weights are read when a proposal is executed, so a rule change applied during a vote
  changes the count. The apply delay should be longer than the vote.
- Amounts are in ADA. Budgeting in a dollar stablecoin is future work.
- Proposals pay wallets only. Paying a provider's script (a multisig, say) safely needs a payment
  output tagged with the proposal; future work.
- The emergency pause also stops approved payments. Pausing is a public rule change that waits
  the apply delay, so owners see it coming.
- A proposal locks a small deposit (2 ADA + 0.2 ADA per owner) so that every owner can vote. It
  is released when the proposal is executed or withdrawn, to whoever submits that transaction.
- Neither this code nor the pre-release ContractsLibrary has been audited.

## Run it

**Requirements:** [Node.js](https://nodejs.org) 22+, [Aiken](https://aiken-lang.org) v1.1.24 and
[just](https://just.systems). The devnet end-to-end test also needs
[Yaci DevKit](https://devkit.yaci.xyz) (`npm install -g @bloxbean/yaci-devkit`, Linux or macOS);
without it that test is skipped.

```bash
just build      # validators (Aiken) → blueprint → off-chain library → frontend
just test       # on-chain tests, off-chain unit tests, frontend type-check, devnet end-to-end
just frontend   # the building's page against preprod at http://localhost:5173
```

`just frontend` needs no wallet and no API key: it reads preprod through
[Koios](https://koios.rest)'s public tier. Koios answers without CORS headers, so the page goes
through a small `/koios` proxy (the Vite server locally, a Cloudflare Pages Function in
production).

**Your own keys.** Copy [`.env.example`](.env.example) to `.env.local` (gitignored) and fill in
what you need: a Koios token (`KOIOS_API_KEY`, used by the CLI and the frontend's proxy, never
sent to the page), a Blockfrost or Demeter key for the CLI, and the CLI's test wallets. All of
them are optional to look at the demo.

On Windows, where Yaci DevKit does not run, `sh scripts/docker-test.sh` runs the whole
`just test` in a Linux container (needs Docker).

### Operate a building from the command line

The CLI builds and signs every transaction with local test wallets, kept in
`off-chain/.env.local` (gitignored). After `just build`:

```bash
cd off-chain
cp .env.example .env.local
npx tsx src/cli.ts wallet-new admin            # one wallet per person, saved to .env.local
npx tsx src/cli.ts wallet-new vecino1          # ...and vecino2, vecino3
npx tsx src/cli.ts --as admin address          # the address to fund
```

Fund the wallets from the [preprod faucet](https://docs.cardano.org/cardano-testnets/tools/faucet)
(with the demo's settings, creating the building takes about 70 tADA from the administrator;
owners need what they will deposit plus a few tADA for fees). Then describe your building in a
JSON file like [`deployments/preprod-building.json`](deployments/preprod-building.json), with your
owners' addresses and shares, and create it:

```bash
npx tsx src/cli.ts --as admin init my-building.json   # the wallet that runs init is the admin
npx tsx src/cli.ts --as admin status                  # rules, treasury, budget, proposals
npx tsx src/cli.ts --as vecino1 deposit 100
npx tsx src/cli.ts --as admin spend <address> 35 "Reparacion canilla"
npx tsx src/cli.ts --as admin propose <address> 300 "Pintura del hall" [voting-minutes]
npx tsx src/cli.ts --as vecino1 vote <proposal-id> yes
npx tsx src/cli.ts --as vecino1 execute <proposal-id>  # anyone, after the vote closes
npx tsx src/cli.ts --as admin pause                   # waits the Settings apply delay
```

`npx tsx src/cli.ts help` lists every command. `init` saves the new building to
`deployments/<network>.json`, replacing the demo building there, and the frontend then shows
yours.

## Repository layout

```
on-chain/      Aiken validator (consorcio.ak) and its 60 tests; builds blueprint/plutus.json
off-chain/     TypeScript library (MeshJS): datums, every transaction, Settings, history, CLI
frontend/      the building's page (Vite + TypeScript) and its Cloudflare Pages proxy
devnet/        Yaci DevKit: local devnet for the end-to-end test
deployments/   public deployment data of the preprod building
spec/          protocol specification
```

The project was scaffolded with [cardano-init](https://github.com/input-output-hk/cardano-init):
the on-chain and off-chain components meet only through the blueprint (`blueprint/plutus.json`)
and the shared `.env`; the frontend uses the off-chain library as a package.

## Who pays for it

Property management companies, per unit and per month. A management company that can show its
owners every peso, live, wins buildings from those that cannot; for owners, the treasury removes
the need to trust anyone with the fund. The same model applies to HOAs and *condomínios*.
