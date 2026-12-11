import type { ConsorcioDeployment } from "consorcio-transparente-off-chain";

// Which building the page shows: the network from VITE_CARDANO_NETWORK and its
// public deployment file, ../deployments/<network>.json (written by the CLI's
// `init`). Chain reads go through the /koios proxy (see vite.config.ts).

export const NETWORK = (import.meta.env.VITE_CARDANO_NETWORK || "preprod") as
  | "preprod"
  | "preview"
  | "mainnet";

const deployments = import.meta.glob<ConsorcioDeployment>("../../deployments/*.json", {
  eager: true,
  import: "default",
});

export const DEPLOYMENT: ConsorcioDeployment | null =
  deployments[`../../deployments/${NETWORK}.json`] ?? null;

export const KOIOS_BASE = `${location.origin}/koios`;

/** Network id CIP-30 wallets report: 1 for mainnet, 0 for the testnets. */
export const NETWORK_ID = NETWORK === "mainnet" ? 1 : 0;

const explorerHost =
  NETWORK === "mainnet" ? "https://cardanoscan.io" : `https://${NETWORK}.cardanoscan.io`;
export const explorer = {
  tx: (hash: string) => `${explorerHost}/transaction/${hash}`,
  address: (address: string) => `${explorerHost}/address/${address}`,
  token: (policyId: string) => `${explorerHost}/tokenPolicy/${policyId}`,
};

export const REFRESH_MS = 30_000;
