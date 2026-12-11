import { KoiosProvider } from "@meshsdk/core";

// Browser-safe provider helpers, shared by the CLI (node.ts) and the frontend.

export type KoiosNetwork = "preview" | "preprod" | "mainnet";

/**
 * A Koios provider. Without a token it uses Koios's public tier (rate-limited,
 * no key needed). The network form sends no auth header without a token; the
 * URL form would send "Bearer undefined", which Koios rejects.
 */
export function koiosProvider(network: KoiosNetwork, token?: string): KoiosProvider {
  return token
    ? new KoiosProvider(network as "preprod", token)
    : new (KoiosProvider as unknown as new (n: string) => KoiosProvider)(network);
}

/** The Koios REST base URL for a network, for queries Mesh does not wrap. */
export const koiosUrl = (network: KoiosNetwork): string =>
  network === "mainnet" ? "https://api.koios.rest/api/v1" : `https://${network}.koios.rest/api/v1`;

/**
 * A Koios provider at a custom base URL, such as a same-origin proxy in a
 * browser (Koios's public tier answers without CORS headers, so a page cannot
 * call it directly). The proxy is expected to set or drop Authorization.
 */
export function koiosProviderAt(baseUrl: string): KoiosProvider {
  return new (KoiosProvider as unknown as new (url: string, token: string) => KoiosProvider)(
    baseUrl,
    "proxy",
  );
}
