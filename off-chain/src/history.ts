import { decodeDatum, decodeDatumJson, type J } from "./codec.js";
import type { ConsorcioScripts } from "./consorcio.js";

// The building's public history, read from Koios: every transaction that
// touched the treasury address, turned into a plain event (a deposit, an
// expense with its concept, a proposal, a vote...). Browser-safe: plain fetch.

/** The part of a Koios `tx_info` row this module reads. */
export type KoiosTx = {
  tx_hash: string;
  tx_timestamp: number;
  inputs: KoiosTxOutput[];
  outputs: KoiosTxOutput[];
  assets_minted?: KoiosAsset[] | null;
  metadata?: Record<string, unknown> | null;
};
export type KoiosAsset = { policy_id: string; asset_name: string | null; quantity: string };
export type KoiosTxOutput = {
  value: string;
  payment_addr: { bech32: string };
  asset_list?: KoiosAsset[] | null;
  /** With `_scripts: true`, Koios gives the datum as JSON in `value` (and `bytes` may be null). */
  inline_datum?: { bytes: string | null; value?: unknown } | null;
};

export type HistoryEvent = {
  txHash: string;
  /** POSIX ms. */
  time: number;
} & (
  | { kind: "created"; lovelace: bigint }
  | { kind: "deposit"; lovelace: bigint; from: string | null }
  | { kind: "admin-spend"; lovelace: bigint; to: string | null; concept: string }
  | { kind: "proposal-paid"; lovelace: bigint; to: string | null; title: string }
  | { kind: "proposal-created"; proposal: string; title: string; lovelace: bigint }
  | { kind: "proposal-cancelled"; proposal: string; title: string; lovelace: bigint }
  | {
      kind: "vote";
      proposal: string;
      title: string;
      lovelace: bigint;
      /** The vote this tx added (the last in the datum), when readable. */
      voter: string | null;
      approve: boolean | null;
    }
);

const has = (o: KoiosTxOutput, policyId: string, assetName?: string) =>
  (o.asset_list ?? []).some(
    (a) =>
      a.policy_id === policyId &&
      (assetName === undefined || (a.asset_name ?? "") === assetName) &&
      BigInt(a.quantity) > 0n,
  );

/** The CIP-20 message lines of a transaction, if any. */
export function messageOf(tx: Pick<KoiosTx, "metadata">): string[] {
  const msg = (tx.metadata?.["674"] as { msg?: unknown } | undefined)?.msg;
  if (Array.isArray(msg)) return msg.map(String);
  return typeof msg === "string" ? [msg] : [];
}

const stripPrefix = (lines: string[], prefix: string): string | null => {
  const line = lines.find((l) => l.startsWith(prefix));
  return line === undefined ? null : line.slice(prefix.length).trim();
};

/** Turn one transaction into a history event, or null if it is not the building's. */
export function classifyTx(
  tx: KoiosTx,
  scripts: Pick<ConsorcioScripts, "address" | "policyId" | "treasuryUnit">,
): HistoryEvent | null {
  const { address, policyId } = scripts;
  const treasuryName = scripts.treasuryUnit.slice(policyId.length);
  const base = { txHash: tx.tx_hash, time: tx.tx_timestamp * 1000 };
  const atScript = (o: KoiosTxOutput) => o.payment_addr.bech32 === address;
  const isTreasury = (o: KoiosTxOutput) => atScript(o) && has(o, policyId, treasuryName);
  const isProposal = (o: KoiosTxOutput) =>
    atScript(o) &&
    (o.asset_list ?? []).some((a) => a.policy_id === policyId && (a.asset_name ?? "") !== treasuryName);
  const proposalName = (o: KoiosTxOutput) =>
    (o.asset_list ?? []).find((a) => a.policy_id === policyId && (a.asset_name ?? "") !== treasuryName)
      ?.asset_name ?? "";

  const tIn = tx.inputs.find(isTreasury);
  const tOut = tx.outputs.find(isTreasury);
  const pIn = tx.inputs.find(isProposal);
  const pOut = tx.outputs.find(isProposal);
  const lines = messageOf(tx);

  if (tOut && !tIn) return { ...base, kind: "created", lovelace: BigInt(tOut.value) };
  if (tIn && tOut) {
    const delta = BigInt(tOut.value) - BigInt(tIn.value);
    if (delta > 0n) {
      const from = tx.inputs.find((i) => !atScript(i))?.payment_addr.bech32 ?? null;
      return { ...base, kind: "deposit", lovelace: delta, from };
    }
    if (delta < 0n) {
      const paid = -delta;
      const to =
        tx.outputs.find((o) => !atScript(o) && BigInt(o.value) === paid)?.payment_addr.bech32 ?? null;
      const title = stripPrefix(lines, "Gasto aprobado:");
      if (pIn || title !== null) {
        return { ...base, kind: "proposal-paid", lovelace: paid, to, title: title ?? "" };
      }
      return {
        ...base,
        kind: "admin-spend",
        lovelace: paid,
        to,
        concept: stripPrefix(lines, "Gasto:") ?? "",
      };
    }
    return null;
  }
  const about = (o: KoiosTxOutput) => {
    let title = "";
    let lovelace = 0n;
    let last: { voter: string; approve: boolean } | undefined;
    try {
      const datum = o.inline_datum;
      const d = datum?.bytes
        ? decodeDatum(datum.bytes, 0)
        : datum?.value
          ? decodeDatumJson(datum.value as J, 0)
          : null;
      if (d?.kind === "proposal") {
        ({ title, amount: lovelace } = d.proposal);
        last = d.proposal.votes.at(-1);
      }
    } catch {
      // Not a datum we can read: keep the event without its title.
    }
    return { proposal: proposalName(o), title, lovelace, last };
  };
  if (pOut && !pIn) {
    const { last: _, ...rest } = about(pOut);
    return { ...base, kind: "proposal-created", ...rest };
  }
  if (pIn && pOut) {
    const { last, ...rest } = about(pOut);
    return { ...base, kind: "vote", ...rest, voter: last?.voter ?? null, approve: last?.approve ?? null };
  }
  if (pIn && !pOut) {
    const { last: _, ...rest } = about(pIn);
    return { ...base, kind: "proposal-cancelled", ...rest };
  }
  return null;
}

async function post<T>(url: string, body: unknown, token?: string): Promise<T> {
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`Koios answered ${res.status} for ${url}`);
  return (await res.json()) as T;
}

/**
 * The building's history, newest first. `koiosBase` is e.g.
 * https://preprod.koios.rest/api/v1 (see `koiosUrl`). Reads at most `limit` txs.
 */
export async function fetchHistory(
  koiosBase: string,
  scripts: Pick<ConsorcioScripts, "address" | "policyId" | "treasuryUnit">,
  options: { token?: string; limit?: number } = {},
): Promise<HistoryEvent[]> {
  const list = await post<{ tx_hash: string; block_time: number }[]>(
    `${koiosBase}/address_txs`,
    { _addresses: [scripts.address] },
    options.token,
  );
  const hashes = list
    .sort((a, b) => b.block_time - a.block_time)
    .slice(0, options.limit ?? 200)
    .map((t) => t.tx_hash);
  const txs: KoiosTx[] = [];
  for (let i = 0; i < hashes.length; i += 50) {
    txs.push(
      ...(await post<KoiosTx[]>(
        `${koiosBase}/tx_info`,
        {
          _tx_hashes: hashes.slice(i, i + 50),
          _inputs: true,
          _metadata: true,
          _assets: true,
          _scripts: true,
        },
        options.token,
      )),
    );
  }
  return txs
    .map((tx) => classifyTx(tx, scripts))
    .filter((e): e is HistoryEvent => e !== null)
    .sort((a, b) => b.time - a.time);
}
