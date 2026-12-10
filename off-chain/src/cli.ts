// Command line for operating a building: npx tsx src/cli.ts <command> ...
// Reads the network and provider from ../.env and .env.local (see .env.example).
import { readFileSync } from "node:fs";

import type { BuiltTx } from "@meshsdk/core";

import { tally, remainingBudget, type Rules } from "./codec.js";
import { Consorcio, createTreasury, type Proposal } from "./consorcio.js";
import {
  createProvider,
  deploymentFile,
  loadDeployment,
  loadEnv,
  resolveNetwork,
  saveDeployment,
  waitForTx,
  waitUntil,
  walletFromWords,
} from "./node.js";
import { BuildingRules, chainTime, launchSettings, paymentKeyHash } from "./settings.js";

const USAGE = `Usage: npx tsx src/cli.ts <command>
  address                              the wallet's address and key hash (fund it first)
  init <building.json>                 create a building (Settings + treasury); you are the admin
  status                               rules, treasury, admin budget and proposals
  deposit <ada>                        pay expensas into the treasury
  spend <address> <ada> <concept> [invoice-hash]   admin pays a small expense
  propose <address> <ada> <title> [voting-minutes] propose a large expense
  vote <proposal-id> <yes|no>          vote as an owner
  execute <proposal-id>                pay an approved proposal after its vote
  cancel <proposal-id>                 admin withdraws a proposal
  pause | unpause                      emergency brake (waits the Settings delay)`;

const ada = (s: string) => BigInt(Math.round(Number(s) * 1_000_000));
const fmt = (lovelace: bigint) => `${(Number(lovelace) / 1_000_000).toLocaleString("es-AR")} ADA`;

type BuildingFile = {
  owners: { pkh?: string; address?: string; weight: number }[];
  adminLimitAda: number;
  periodDays: number;
  votingMinutes: number;
  quorumPercent: number;
  rulesDelayMinutes: number;
  initialAda: number;
};

async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (!command || command === "help") return console.log(USAGE);

  const loaded = loadEnv();
  if (!loaded.ok) throw new Error(`Missing configuration: ${loaded.missing.join(", ")}`);
  const env = loaded.env;
  const provider = createProvider(env.provider);
  const wallet = await walletFromWords(provider, env.mnemonic, env.networkId);
  const network = await resolveNetwork(env, provider);
  const me = await wallet.getChangeAddress();
  const file = deploymentFile(env.provider.kind === "yaci" ? "devnet" : env.network);

  const submit = async (built: BuiltTx, label: string) => {
    await built.sign();
    await built.submit();
    console.log(`${label}: ${built.txHash}`);
    await waitForTx(provider, built.txHash);
    return built.txHash;
  };

  if (command === "address") {
    console.log(`address:  ${me}\nkey hash: ${paymentKeyHash(me)}`);
    return;
  }

  if (command === "init") {
    const b = JSON.parse(readFileSync(args[0] ?? "building.json", "utf-8")) as BuildingFile;
    const rules: Rules = {
      paused: false,
      admin: paymentKeyHash(me),
      owners: b.owners.map((o) => ({ pkh: o.pkh ?? paymentKeyHash(o.address!), weight: o.weight })),
      adminLimit: ada(String(b.adminLimitAda)),
      periodMs: Math.round(b.periodDays * 86_400_000),
      votingMs: Math.round(b.votingMinutes * 60_000),
      quorumBps: Math.round(b.quorumPercent * 100),
    };
    const launch = await launchSettings({
      provider,
      wallet,
      network,
      rules,
      applyDelay: Math.round(b.rulesDelayMinutes * 60_000),
    });
    await submit(launch.built, "settings");
    const treasury = await createTreasury({
      provider,
      wallet,
      network,
      settings: launch.deployment,
      initialLovelace: ada(String(b.initialAda)),
    });
    await submit(treasury.built, "treasury");
    saveDeployment(treasury.deployment, file);
    const c = new Consorcio({ provider, network, wallet, deployment: treasury.deployment });
    console.log(`Building created. Deployment saved to ${file}`);
    console.log(`consorcio script / policy: ${c.scripts.policyId}`);
    console.log(`treasury address:          ${c.scripts.address}`);
    console.log(`settings policy:           ${c.scripts.settings.policyId}`);
    return;
  }

  const deployment = loadDeployment(file);
  if (!deployment) throw new Error(`No building at ${file}: run \`init\` first`);
  const c = new Consorcio({ provider, network, wallet, deployment });
  const find = async (id: string): Promise<Proposal> => {
    const p = (await c.proposals()).find((x) => x.tokenName.startsWith(id));
    if (!p) throw new Error(`No open proposal ${id}`);
    return p;
  };

  switch (command) {
    case "status": {
      const [{ current, pending }, t, proposals, now] = await Promise.all([
        c.rules(),
        c.treasury(),
        c.proposals(),
        chainTime(provider),
      ]);
      console.log(`treasury: ${fmt(t.lovelace)}   ${current.paused ? "PAUSED" : "active"}`);
      console.log(
        `admin budget left this period: ${fmt(remainingBudget(t.state, current, now))} of ${fmt(current.adminLimit)}`,
      );
      if (pending) console.log(`pending rule change, applies after ${new Date(pending.applyAfter).toISOString()}`);
      for (const p of proposals) {
        const v = tally(p.state, current);
        const open = now <= p.state.deadline;
        console.log(
          `- ${p.tokenName.slice(0, 8)}  ${p.state.title}  ${fmt(p.state.amount)}  ` +
            `yes ${v.yes}/${v.total} no ${v.no}  ${open ? `open until ${new Date(p.state.deadline).toISOString()}` : v.approved ? "APPROVED" : "rejected"}`,
        );
      }
      return;
    }
    case "deposit":
      return void (await submit(await c.deposit(ada(args[0]!)), "deposit"));
    case "spend":
      return void (await submit(await c.adminSpend(args[0]!, ada(args[1]!), args[2] ?? "", args[3]), "spend"));
    case "propose": {
      const r = await c.propose({
        recipient: args[0]!,
        lovelace: ada(args[1]!),
        title: args[2] ?? "",
        votingMs: args[3] ? Number(args[3]) * 60_000 : undefined,
      });
      await submit(r.built, `proposal ${r.tokenName.slice(0, 8)}`);
      return;
    }
    case "vote":
      return void (await submit(await c.vote(await find(args[0]!), args[1] === "yes"), "vote"));
    case "execute":
      return void (await submit(await c.execute(await find(args[0]!)), "execute"));
    case "cancel":
      return void (await submit(await c.cancel(await find(args[0]!)), "cancel"));
    case "pause":
    case "unpause": {
      const rules = new BuildingRules({ provider, wallet, network, deployment: deployment.settings });
      const { current } = await rules.read();
      const proposal = await rules.propose({ ...current, paused: command === "pause" });
      await submit(proposal.built, "propose");
      console.log(`waiting until ${new Date(proposal.applyAfter).toISOString()} ...`);
      await waitUntil(provider, proposal.applyAfter);
      await submit(await rules.apply(), "apply");
      return;
    }
    default:
      console.log(USAGE);
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
