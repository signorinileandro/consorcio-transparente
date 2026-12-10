import { existsSync } from "node:fs";

import { config as loadDotenv } from "dotenv";
import { type BuiltTx, MeshWallet, YaciProvider } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import type { Rules } from "./codec.js";
import { Consorcio, createTreasury, hasBundledBlueprint } from "./consorcio.js";
import { resolveNetwork, waitForTx, waitUntil, walletFromWords } from "./node.js";
import { BuildingRules, launchSettings, paymentKeyHash } from "./settings.js";

// End-to-end test of a whole building on a local Yaci devnet:
//
//   create the building → owners pay expensas → the admin pays a small expense
//   within budget and is refused over it → an owner proposes a large expense →
//   owners vote → it cannot be paid before the vote closes → anyone executes it
//   → the emergency brake stops the admin but not deposits.
//
// Runs only when a devnet is up (INDEXER_URL, set by the devnet component's
// `just test`) and the blueprint has been built; otherwise it skips.

for (const path of ["../.env", ".env.local", ".env"]) {
  if (existsSync(path)) loadDotenv({ path, override: false });
}
const indexerUrl = (process.env.INDEXER_URL ?? "").trim();
const adminUrl = (process.env.YACI_ADMIN_URL ?? "http://localhost:10000").trim();
const canRun = indexerUrl !== "" && hasBundledBlueprint();
const requireDevnet = (process.env.CARDANO_INIT_REQUIRE_DEVNET ?? "").trim() !== "";

if (requireDevnet && indexerUrl !== "" && !hasBundledBlueprint()) {
  describe("Consorcio on a Yaci devnet", () => {
    it("must run under CARDANO_INIT_REQUIRE_DEVNET", () => {
      throw new Error("Devnet is live but no bundled blueprint: build the on-chain component.");
    });
  });
}

const ADA = 1_000_000n;
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function poll<T>(fn: () => Promise<T>, ok: (v: T) => boolean, tries = 90): Promise<T> {
  let last!: T;
  for (let i = 0; i < tries; i++) {
    last = await fn();
    if (ok(last)) return last;
    await wait(1000);
  }
  throw new Error("timed out waiting for the devnet");
}

(canRun ? describe : describe.skip)("Consorcio on a Yaci devnet", () => {
  it("runs a building end to end", async () => {
    const provider = new YaciProvider(indexerUrl, adminUrl);

    // Four throwaway wallets funded by the faucet: the admin and three owners.
    const fresh = async () => {
      const brewed = MeshWallet.brew();
      const words = Array.isArray(brewed) ? brewed : String(brewed).split(" ");
      const wallet = await walletFromWords(provider, words, 0);
      const address = await wallet.getChangeAddress();
      await provider.addressTopup(address, "10"); // collateral
      await provider.addressTopup(address, "5000");
      return { wallet, address, pkh: paymentKeyHash(address) };
    };
    const admin = await fresh();
    const owner1 = await fresh();
    const owner2 = await fresh();
    const owner3 = await fresh();
    const provider_ = await fresh(); // a supplier: plumber, painter...
    for (const w of [admin, owner1, owner2, owner3]) {
      await poll(
        () => provider.fetchAddressUTxOs(w.address),
        (u) => u.length >= 2,
      );
    }

    const network = await resolveNetwork(
      { network: "preview", provider: { kind: "yaci", url: indexerUrl, adminUrl } },
      provider,
    );
    const submit = async (built: BuiltTx) => {
      await built.sign();
      try {
        await built.submit();
      } catch (e) {
        // Surface the ledger's own reason, not only the builder's summary.
        const err = e as { cause?: unknown; details?: unknown };
        console.error("submit failed:", JSON.stringify({ details: err.details, cause: String(err.cause) }, null, 2));
        throw e;
      }
      await waitForTx(provider, built.txHash);
      return built.txHash;
    };

    // 1. Create the building: rules in ContractsLibrary Settings, then the treasury.
    const rules: Rules = {
      paused: false,
      admin: admin.pkh,
      owners: [
        { pkh: owner1.pkh, weight: 50 },
        { pkh: owner2.pkh, weight: 30 },
        { pkh: owner3.pkh, weight: 20 },
      ],
      adminLimit: 100n * ADA,
      periodMs: 30 * 86_400_000,
      votingMs: 30_000,
      quorumBps: 5000,
    };
    const launch = await launchSettings({
      provider,
      wallet: admin.wallet,
      network,
      rules,
      applyDelay: 5_000,
    });
    await submit(launch.built);
    const treasury = await createTreasury({
      provider,
      wallet: admin.wallet,
      network,
      settings: launch.deployment,
      initialLovelace: 10n * ADA,
    });
    await submit(treasury.built);
    const deployment = treasury.deployment;
    const as = (w: { wallet: MeshWallet }) =>
      new Consorcio({ provider, network, wallet: w.wallet, deployment });

    expect((await as(admin).rules()).current).toEqual(rules);
    expect((await as(admin).treasury()).lovelace).toBe(10n * ADA);

    // 2. Owners pay expensas.
    await submit(await as(owner1).deposit(500n * ADA));
    await submit(await as(owner2).deposit(300n * ADA));
    expect((await as(admin).treasury()).lovelace).toBe(810n * ADA);

    // 3. The admin pays a small expense alone, within the 100 ADA budget...
    await submit(await as(admin).adminSpend(provider_.address, 40n * ADA, "Lamparitas del pasillo"));
    const t = await as(admin).treasury();
    expect(t.lovelace).toBe(770n * ADA);
    expect(t.state.spent).toBe(40n * ADA);
    // ...but cannot go over it, and an owner cannot spend at all.
    await expect(as(admin).adminSpend(provider_.address, 70n * ADA, "Otra cosa")).rejects.toThrow(
      /admin budget/,
    );
    await expect(
      as(owner1).adminSpend(provider_.address, 10n * ADA, "Intento de un vecino"),
    ).rejects.toThrow(/Only the admin/);

    // 4. A large expense: an owner proposes, the owners vote.
    const proposed = await as(owner2).propose({
      recipient: provider_.address,
      lovelace: 300n * ADA,
      title: "Pintura del hall",
    });
    await submit(proposed.built);
    const find = async () => {
      const p = (await as(admin).proposals()).find((x) => x.tokenName === proposed.tokenName);
      if (!p) throw new Error("proposal not found");
      return p;
    };
    await submit(await as(owner1).vote(await find(), true));
    await submit(await as(owner3).vote(await find(), true));
    await submit(await as(owner2).vote(await find(), false));
    await expect(as(owner1).vote(await find(), true)).rejects.toThrow(/already voted/);
    expect((await find()).state.votes).toHaveLength(3);

    // It cannot be paid while the vote is open...
    await expect(as(admin).execute(await find())).rejects.toThrow(/not closed/);
    // ...and once it closes (70 % yes) anyone can execute it.
    await waitUntil(provider, proposed.deadline + 2_000);
    const before = (await as(admin).treasury()).lovelace;
    await submit(await as(owner3).execute(await find()));
    expect((await as(admin).treasury()).lovelace).toBe(before - 300n * ADA);
    expect(await as(admin).proposals()).toHaveLength(0);
    const supplierFunds = await provider.fetchAddressUTxOs(provider_.address);
    expect(supplierFunds.some((u) => u.output.amount[0]?.quantity === String(300n * ADA))).toBe(true);

    // 5. Emergency brake: once paused, the admin cannot spend; deposits still work.
    const brake = new BuildingRules({
      provider,
      wallet: admin.wallet,
      network,
      deployment: deployment.settings,
    });
    const pause = await brake.propose({ ...rules, paused: true });
    await submit(pause.built);
    await waitUntil(provider, pause.applyAfter + 1_000);
    await submit(await brake.apply());
    expect((await as(admin).rules()).current.paused).toBe(true);
    await expect(as(admin).adminSpend(provider_.address, 1n * ADA, "Durante la pausa")).rejects.toThrow(
      /paused/,
    );
    await submit(await as(owner1).deposit(5n * ADA));
  }, 900_000);
});
