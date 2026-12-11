import type { Cip30WalletApi } from "consorcio-transparente-off-chain";

// CIP-30 browser wallets (Lace, Eternl, Nami...): each injects an entry into
// window.cardano with a name, an icon and enable(), which asks the person for
// access and returns the wallet's API. The off-chain library takes that API as
// is: it reads the UTxOs, builds, and asks the wallet to sign.

type Cip30Entry = {
  name: string;
  icon: string;
  apiVersion?: string;
  enable(): Promise<Cip30WalletApi>;
  isEnabled?(): Promise<boolean>;
};

const cardanoGlobal = (): Record<string, Cip30Entry | undefined> =>
  ((window as unknown as { cardano?: Record<string, Cip30Entry | undefined> }).cardano ?? {});

export type WalletChoice = { id: string; name: string; icon: string };

/** The wallets installed in this browser. */
export function installedWallets(): WalletChoice[] {
  const cardano = cardanoGlobal();
  return Object.entries(cardano)
    .filter(
      (e): e is [string, Cip30Entry] =>
        typeof e[1] === "object" && e[1] !== null && typeof e[1].enable === "function" && !!e[1].name,
    )
    .map(([id, w]) => ({ id, name: w.name, icon: w.icon }))
    .filter((w, i, all) => all.findIndex((x) => x.name === w.name) === i);
}

export async function enableWallet(id: string): Promise<Cip30WalletApi> {
  const entry = cardanoGlobal()[id];
  if (!entry) throw new Error(`Wallet ${id} not found`);
  return entry.enable();
}

const LAST = "wallet";
export const rememberWallet = (id: string | null) =>
  id ? localStorage.setItem(LAST, id) : localStorage.removeItem(LAST);
export const lastWallet = (): string | null => localStorage.getItem(LAST);

/** Whether an error means the person declined in the wallet (CIP-30 codes). */
export function isDeclined(e: unknown): boolean {
  const code = (e as { code?: number })?.code;
  const info = String((e as { info?: string })?.info ?? (e as Error)?.message ?? "");
  return code === 2 || code === -3 || /declin|reject|cancel|denied/i.test(info);
}
