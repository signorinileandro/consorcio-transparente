//// Read the building's rules from the ContractsLibrary Settings UTxO.

use aiken/collection/list
use aiken/crypto.{VerificationKeyHash}
use cardano/assets.{AssetName, PolicyId}
use cardano/transaction.{Transaction}
use consorcio/types.{ConsorcioParams, ConsorcioSettings, Owner, Vote}
use contracts_library/settings/utils.{get_settings_datum}

/// The current rules, from the reference input holding the settings NFT. Fails
/// if that reference input is missing or malformed. `settings_policy` and
/// `settings_token_name` must come from validator parameters.
pub fn read(
  tx: Transaction,
  settings_policy: PolicyId,
  settings_token_name: AssetName,
) -> ConsorcioParams {
  let datum = get_settings_datum(tx, settings_policy, settings_token_name)
  expect ConsorcioSettings { params }: ConsorcioSettings = datum.current
  params
}

/// The voting weight of `pkh`, or 0 if they are not an owner.
pub fn weight_of(owners: List<Owner>, pkh: VerificationKeyHash) -> Int {
  when list.find(owners, fn(owner) { owner.pkh == pkh }) is {
    Some(owner) -> owner.weight
    None -> 0
  }
}

pub fn is_owner(owners: List<Owner>, pkh: VerificationKeyHash) -> Bool {
  list.any(owners, fn(owner) { owner.pkh == pkh })
}

pub fn total_weight(owners: List<Owner>) -> Int {
  list.foldl(owners, 0, fn(owner, acc) { acc + owner.weight })
}

/// (yes weight, no weight) of the votes, by the owners' current weights. A
/// voter who is no longer an owner counts 0.
pub fn tally(owners: List<Owner>, votes: List<Vote>) -> (Int, Int) {
  list.foldl(
    votes,
    (0, 0),
    fn(vote, acc) {
      let (yes, no) = acc
      let w = weight_of(owners, vote.voter)
      if vote.approve {
        (yes + w, no)
      } else {
        (yes, no + w)
      }
    },
  )
}

/// The vote approved the proposal: the yes weight reaches the quorum and
/// outweighs the no weight, by the owners' current weights.
pub fn approved(params: ConsorcioParams, votes: List<Vote>) -> Bool {
  let (yes, no) = tally(params.owners, votes)
  yes * 10000 >= params.quorum_bps * total_weight(params.owners) && yes > no
}
