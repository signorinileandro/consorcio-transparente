//// Consorcio Transparente — on-chain types. See spec/consorcio.md.

use aiken/crypto.{VerificationKeyHash}
use cardano/address.{Address}
use cardano/transaction.{OutputReference}

/// A unit owner (propietario) and the weight of their vote (the unit's share).
pub type Owner {
  pkh: VerificationKeyHash,
  weight: Int,
}

/// The building's rules, stored in the ContractsLibrary Settings UTxO.
pub type ConsorcioParams {
  /// Emergency brake: while True nothing leaves the treasury.
  paused: Bool,
  /// The administrator's payment key hash.
  admin: VerificationKeyHash,
  /// The owners and their voting weights.
  owners: List<Owner>,
  /// Lovelace the admin may spend alone per budget period.
  admin_limit: Int,
  /// Budget period length, in milliseconds.
  period_ms: Int,
  /// Minimum length of a proposal's vote, in milliseconds.
  voting_ms: Int,
  /// Yes weight needed to approve, in basis points of the total weight.
  quorum_bps: Int,
}

/// The Settings `current` value. A single-field record encodes as
/// `Constr(0, [_])`, the shape the library's `settings_typed` validator
/// requires.
pub type ConsorcioSettings {
  params: ConsorcioParams,
}

/// One owner's vote on a proposal.
pub type Vote {
  voter: VerificationKeyHash,
  approve: Bool,
}

/// Datum of every UTxO the protocol manages.
pub type ConsorcioDatum {
  /// The treasury: `spent` is what the admin spent alone in the budget period
  /// ending at `period_end` (POSIX ms).
  Treasury { period_end: Int, spent: Int }
  /// An expense awaiting the owners' vote.
  Proposal {
    recipient: Address,
    amount: Int,
    title: ByteArray,
    document_hash: ByteArray,
    deadline: Int,
    votes: List<Vote>,
  }
}

pub type MintAction {
  CreateTreasury
  CreateProposal { seed_ref: OutputReference }
  BurnProposal
}

pub type SpendAction {
  // On the treasury
  Deposit
  AdminSpend
  PayProposal
  // On a proposal
  CastVote { voter: VerificationKeyHash, approve: Bool }
  Execute
  Cancel
}

/// Name of the NFT that marks the single treasury UTxO.
pub const treasury_token_name: ByteArray = "treasury"
