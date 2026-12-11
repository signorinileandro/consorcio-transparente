import "./polyfills";
import "./style.css";

import {
  type BuiltTx,
  Consorcio,
  ConsorcioReader,
  fetchHistory,
  type HistoryEvent,
  koiosProviderAt,
  paymentKeyHash,
  periodEnd,
  type Proposal,
  remainingBudget,
  type Rules,
  tally,
  type Treasury,
} from "consorcio-transparente-off-chain";

import { DEPLOYMENT, explorer, KOIOS_BASE, NETWORK, NETWORK_ID, REFRESH_MS } from "./config";
import {
  ada,
  clock,
  date,
  dateTime,
  duration,
  esc,
  parseAda,
  pct,
  remaining,
  shortHash,
} from "./format";
import { getLang, setLang, t } from "./i18n";
import {
  enableWallet,
  installedWallets,
  isDeclined,
  lastWallet,
  rememberWallet,
} from "./wallet";

// The public page of a building, readable without a wallet, plus the actions
// a connected CIP-30 wallet can take. All the protocol logic (datums, budget,
// vote count, transactions) comes from the off-chain library.

type Data = {
  rules: Rules;
  pending: { rules: Rules; applyAfter: number } | null;
  treasury: Treasury;
  proposals: Proposal[];
  history: HistoryEvent[];
  now: number;
  loadedAt: number;
};

type Wallet = {
  id: string;
  consorcio: Consorcio;
  address: string;
  pkh: string;
  lovelace: bigint;
};

type TxState =
  | { stage: "building" | "signing" | "submitting" }
  | { stage: "confirming" | "done"; hash: string }
  | { stage: "error"; message: string };

const provider = koiosProviderAt(KOIOS_BASE);
const reader = DEPLOYMENT ? new ConsorcioReader(provider, NETWORK, DEPLOYMENT) : null;

const state: {
  data: Data | null;
  loading: boolean;
  error: string | null;
  wallet: Wallet | null;
  walletError: string | null;
  tx: TxState | null;
} = { data: null, loading: true, error: null, wallet: null, walletError: null, tx: null };

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

// ------------------------------------------------------------------ helpers ---

const ownerIndex = (rules: Rules, pkh: string) => rules.owners.findIndex((o) => o.pkh === pkh);
const totalWeight = (rules: Rules) => rules.owners.reduce((a, o) => a + o.weight, 0);

function pkhOf(address: string | null): string | null {
  if (!address) return null;
  try {
    return paymentKeyHash(address);
  } catch {
    return null;
  }
}

/** A person's name on this page: the admin, an owner by number, or a short address. */
function who(rules: Rules, pkh: string | null, address?: string | null): string {
  let name: string;
  const i = pkh ? ownerIndex(rules, pkh) : -1;
  if (pkh && pkh === rules.admin) name = t("who.admin");
  else if (i >= 0) name = t("who.owner", { n: i + 1 });
  else name = address ? shortHash(address, 12, 6) : "—";
  if (pkh && state.wallet?.pkh === pkh) name += ` (${t("who.you")})`;
  return name;
}

const proposalOpen = (p: Proposal) => Date.now() <= p.state.deadline;

function validAddress(address: string): boolean {
  const prefix = NETWORK === "mainnet" ? "addr1" : "addr_test1";
  return address.startsWith(prefix) && pkhOf(address) !== null;
}

// ------------------------------------------------------------------- render ---

function renderShell(): void {
  document.title = `${t("app.name")} · ${t("app.building")}`;
  $("app").innerHTML = `
    <a class="skip" href="#main">${getLang() === "es" ? "Ir al contenido" : "Skip to content"}</a>
    <header class="top">
      <div class="top__inner">
        <div class="brand">
          <span class="brand__mark" aria-hidden="true"></span>
          <div>
            <p class="brand__name">${t("app.name")}</p>
            <p class="brand__building">${t("app.building")}</p>
          </div>
        </div>
        <div class="top__tools">
          <span class="pill" title="${t("app.network")}">${NETWORK}</span>
          <button class="btn btn--ghost" data-action="lang" aria-label="${t("lang.switchLabel")}">${t("lang.switch")}</button>
          <div id="wallet-slot"></div>
        </div>
      </div>
    </header>
    <main id="main" class="layout">
      <div class="primary">
        <section id="hero" class="hero" aria-live="polite"></section>
        <section id="proposals" aria-labelledby="proposals-h"></section>
        <section id="history" aria-labelledby="history-h"></section>
      </div>
      <aside class="secondary">
        <section id="budget" class="panel" aria-labelledby="budget-h"></section>
        <section id="actions" class="panel" aria-labelledby="actions-h"></section>
        <section id="rules" class="panel" aria-labelledby="rules-h"></section>
      </aside>
    </main>
    <footer id="footer" class="footer"></footer>
    <div id="toast" class="toast" role="status" aria-live="polite" hidden></div>
    <dialog id="picker" class="picker" aria-labelledby="picker-h"></dialog>`;
  renderAll();
}

function renderAll(): void {
  renderWalletSlot();
  renderData();
  renderActions();
  renderToast();
}

function renderData(): void {
  const d = state.data;
  if (!DEPLOYMENT) {
    $("hero").innerHTML = `<p class="notice">${t("load.noDeployment")}</p>`;
    return;
  }
  if (!d) {
    $("hero").innerHTML = state.error
      ? `<div class="notice notice--error"><p>${t("load.error")}</p><p class="muted small">${esc(state.error)}</p>
           <button class="btn" data-action="retry">${t("load.retry")}</button></div>`
      : `<div class="skeleton" aria-busy="true"><span class="sr-only">${t("load.loading")}</span>
           <div class="skeleton__line w40"></div><div class="skeleton__line w70 tall"></div><div class="skeleton__line w30"></div></div>`;
    for (const id of ["proposals", "history", "budget", "rules"]) $(id).innerHTML = "";
    return;
  }
  renderHero(d);
  renderProposals(d);
  renderHistory(d);
  renderBudget(d);
  renderRules(d);
  renderFooter();
}

function renderHero(d: Data): void {
  const paused = d.rules.paused;
  $("hero").innerHTML = `
    <p class="eyebrow">${t("treasury.title")}</p>
    <p class="hero__amount"><span class="num">${ada(d.treasury.lovelace, { unit: false })}</span> <span class="hero__unit">ADA</span></p>
    <p class="hero__meta">
      <span class="status ${paused ? "status--paused" : "status--ok"}">${paused ? t("treasury.paused") : t("treasury.active")}</span>
      <a href="${explorer.address(reader!.scripts.address)}" target="_blank" rel="noopener">${t("treasury.explorer")}</a>
      <span class="muted">${t("load.updated", { time: clock(d.loadedAt) })}${state.loading ? " · …" : ""}</span>
    </p>
    <p class="hero__tagline">${t("app.tagline")}</p>`;
}

function renderBudget(d: Data): void {
  const left = remainingBudget(d.treasury.state, d.rules, d.now);
  const used = d.rules.adminLimit - left;
  const share = d.rules.adminLimit === 0n ? 0 : Number((used * 1000n) / d.rules.adminLimit) / 10;
  const resets = periodEnd(d.now, d.rules.periodMs);
  $("budget").innerHTML = `
    <h2 id="budget-h" class="panel__title">${t("budget.title")}</h2>
    <div class="meter" role="meter" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${share}" aria-label="${t("budget.used")}">
      <span class="meter__fill" style="width:${Math.min(100, share)}%"></span>
    </div>
    <dl class="split">
      <div><dt>${t("budget.used")}</dt><dd class="num">${ada(used)}</dd></div>
      <div><dt>${t("budget.left")}</dt><dd class="num strong">${ada(left)}</dd></div>
    </dl>
    <p class="muted small">${t("budget.of", { limit: ada(d.rules.adminLimit) })} · ${t("budget.resets", { date: date(resets) })}</p>
    <p class="small">${t("budget.help")}</p>`;
  const avail = document.getElementById("spend-available");
  if (avail) avail.textContent = t("spend.available", { amount: ada(left) });
}

function proposalCard(d: Data, p: Proposal): string {
  const v = tally(p.state, d.rules);
  const total = v.total || 1;
  const open = proposalOpen(p);
  const quorum = d.rules.quorumBps / 100;
  const status = open ? "open" : v.approved ? "approved" : "rejected";
  const statusText = {
    open: t("proposal.open"),
    approved: t("proposal.approved"),
    rejected: t("proposal.rejected"),
  }[status];
  const id = p.tokenName;
  const w = state.wallet;
  const isOwner = !!w && ownerIndex(d.rules, w.pkh) >= 0;
  const voted = !!w && p.state.votes.some((x) => x.voter === w.pkh);
  const isAdmin = !!w && w.pkh === d.rules.admin;
  const busy = state.tx !== null && state.tx.stage !== "done" && state.tx.stage !== "error";

  const voters = d.rules.owners
    .map((o, i) => {
      const vote = p.state.votes.find((x) => x.voter === o.pkh);
      const cls = vote ? (vote.approve ? "chip--yes" : "chip--no") : "";
      const label = vote ? (vote.approve ? t("proposal.yes") : t("proposal.no")) : t("proposal.notVoted");
      const me = w?.pkh === o.pkh ? ` (${t("who.you")})` : "";
      return `<li class="chip ${cls}"><span>${t("who.owner", { n: i + 1 })}${me} · ${pct(o.weight, total)}</span><strong>${label}</strong></li>`;
    })
    .join("");

  const actions: string[] = [];
  if (w && open && isOwner && !voted) {
    actions.push(
      `<button class="btn btn--yes" data-action="vote" data-id="${id}" data-approve="1" ${busy ? "disabled" : ""}>${t("proposal.voteYes")}</button>`,
      `<button class="btn btn--no" data-action="vote" data-id="${id}" data-approve="0" ${busy ? "disabled" : ""}>${t("proposal.voteNo")}</button>`,
    );
  }
  if (w && open && voted) actions.push(`<span class="muted small">${t("proposal.youVoted")}</span>`);
  if (w && !open && v.approved) {
    actions.push(
      `<button class="btn btn--primary" data-action="execute" data-id="${id}" ${busy ? "disabled" : ""}>${t("proposal.execute")}</button>`,
    );
  }
  // Only a rejected proposal, once its vote closed: the admin has no veto.
  if (isAdmin && !open && !v.approved) {
    actions.push(
      `<button class="btn btn--ghost" data-action="cancel" data-id="${id}" ${busy ? "disabled" : ""}>${t("proposal.cancel")}</button>`,
    );
  }

  return `
    <article class="proposal proposal--${status}">
      <header class="proposal__head">
        <div>
          <h3 class="proposal__title">${esc(p.state.title)}</h3>
          <p class="muted small">${t("proposal.to")} <a href="${explorer.address(p.state.recipient)}" target="_blank" rel="noopener">${esc(who(d.rules, pkhOf(p.state.recipient), p.state.recipient))}</a></p>
        </div>
        <p class="proposal__amount num">${ada(p.state.amount)}</p>
      </header>
      <div class="tally" aria-label="${t("proposal.yes")} ${pct(v.yes, total)}, ${t("proposal.no")} ${pct(v.no, total)}, ${t("proposal.quorum", { pct: `${quorum} %` })}">
        <div class="tally__bar">
          <span class="tally__yes" style="width:${(v.yes * 100) / total}%"></span>
          <span class="tally__no" style="width:${(v.no * 100) / total}%"></span>
          <span class="tally__quorum" style="left:${quorum}%" title="${t("proposal.quorum", { pct: `${quorum} %` })}"></span>
        </div>
        <p class="tally__legend small">
          <span><i class="dot dot--yes"></i>${t("proposal.yes")} ${pct(v.yes, total)}</span>
          <span><i class="dot dot--no"></i>${t("proposal.no")} ${pct(v.no, total)}</span>
          <span class="muted">${t("proposal.quorum", { pct: `${quorum} %` })}</span>
        </p>
      </div>
      <ul class="chips">${voters}</ul>
      <footer class="proposal__foot">
        <p class="small"><span class="status status--${status}">${statusText}</span>
          ${open ? `<span class="muted" data-deadline="${p.state.deadline}">${t("proposal.closesIn", { time: remaining(p.state.deadline - Date.now()) })}</span>` : `<span class="muted">${t("proposal.closed")} · ${dateTime(p.state.deadline)}</span>`}
        </p>
        ${actions.length ? `<div class="proposal__actions">${actions.join("")}</div>` : ""}
      </footer>
    </article>`;
}

function renderProposals(d: Data): void {
  const order = (p: Proposal) => {
    const open = proposalOpen(p);
    const approved = tally(p.state, d.rules).approved;
    return !open && approved ? 0 : open ? 1 : 2;
  };
  const list = [...d.proposals].sort((a, b) => order(a) - order(b) || a.state.deadline - b.state.deadline);
  $("proposals").innerHTML = `
    <h2 id="proposals-h" class="section__title">${t("proposals.title")}</h2>
    ${list.length ? list.map((p) => proposalCard(d, p)).join("") : `<p class="empty">${t("proposals.empty")}</p>`}`;
}

function historyRow(d: Data, e: HistoryEvent): string {
  let title = "";
  let detail = "";
  let amount = "";
  let tone = "";
  switch (e.kind) {
    case "created":
      title = t("history.created");
      amount = `+${ada(e.lovelace)}`;
      tone = "in";
      break;
    case "deposit":
      title = t("history.deposit");
      detail = t("history.from", { who: who(d.rules, pkhOf(e.from), e.from) });
      amount = `+${ada(e.lovelace)}`;
      tone = "in";
      break;
    case "admin-spend":
      title = e.concept ? esc(e.concept) : t("history.noConcept");
      detail = `${t("history.adminSpend")} · ${t("history.to", { who: esc(who(d.rules, pkhOf(e.to), e.to)) })}`;
      amount = `−${ada(e.lovelace)}`;
      tone = "out";
      break;
    case "proposal-paid":
      title = e.title ? esc(e.title) : t("history.noConcept");
      detail = `${t("history.proposalPaid")} · ${t("history.to", { who: esc(who(d.rules, pkhOf(e.to), e.to)) })}`;
      amount = `−${ada(e.lovelace)}`;
      tone = "out";
      break;
    case "proposal-created":
      title = `${t("history.proposalCreated")}: ${esc(e.title)}`;
      detail = ada(e.lovelace);
      break;
    case "proposal-cancelled":
      title = `${t("history.proposalCancelled")}: ${esc(e.title)}`;
      detail = ada(e.lovelace);
      break;
    case "vote": {
      const verdict = e.approve === null ? "" : ` · ${e.approve ? t("proposal.yes") : t("proposal.no")}`;
      title = `${t("history.vote")}: ${esc(e.title)}`;
      detail = `${esc(who(d.rules, e.voter))}${verdict}`;
      tone = e.approve === null ? "" : e.approve ? "yes" : "no";
      break;
    }
  }
  return `
    <li class="event event--${e.kind} ${tone ? `event--${tone}` : ""}">
      <time class="event__time small muted" datetime="${new Date(e.time).toISOString()}">${dateTime(e.time)}</time>
      <div class="event__body">
        <p class="event__title">${title}</p>
        ${detail ? `<p class="small muted">${detail}</p>` : ""}
      </div>
      <p class="event__amount num">${amount}</p>
      <a class="event__link small" href="${explorer.tx(e.txHash)}" target="_blank" rel="noopener" aria-label="${t("history.tx")} ${shortHash(e.txHash)}">${shortHash(e.txHash, 6, 4)}</a>
    </li>`;
}

function renderHistory(d: Data): void {
  $("history").innerHTML = `
    <h2 id="history-h" class="section__title">${t("history.title")}</h2>
    ${d.history.length ? `<ol class="events">${d.history.map((e) => historyRow(d, e)).join("")}</ol>` : `<p class="empty">${t("history.empty")}</p>`}`;
}

function renderRules(d: Data): void {
  const r = d.rules;
  const total = totalWeight(r);
  const owners = r.owners
    .map(
      (o, i) => `<li><span>${t("who.owner", { n: i + 1 })}${state.wallet?.pkh === o.pkh ? ` (${t("who.you")})` : ""}
        <code class="muted" title="${o.pkh}">${shortHash(o.pkh, 6, 4)}</code></span><strong class="num">${pct(o.weight, total)}</strong></li>`,
    )
    .join("");
  const pending = d.pending
    ? `<p class="notice notice--warn small">${t("rules.pending", { date: dateTime(d.pending.applyAfter) })}
        ${d.pending.rules.paused !== r.paused ? (d.pending.rules.paused ? t("rules.pendingPause") : t("rules.pendingUnpause")) : ""}</p>`
    : "";
  $("rules").innerHTML = `
    <h2 id="rules-h" class="panel__title">${t("rules.title")}</h2>
    ${pending}
    <dl class="facts">
      <div><dt>${t("rules.admin")}</dt><dd><code title="${r.admin}">${shortHash(r.admin, 6, 4)}</code>${state.wallet?.pkh === r.admin ? ` (${t("who.you")})` : ""}</dd></div>
      <div><dt>${t("rules.limit")}</dt><dd class="num">${ada(r.adminLimit)}</dd></div>
      <div><dt>${t("rules.period")}</dt><dd>${duration(r.periodMs)}</dd></div>
      <div><dt>${t("rules.voting")}</dt><dd>${duration(r.votingMs)}</dd></div>
      <div><dt>${t("rules.quorum")}</dt><dd>${t("rules.quorumValue", { pct: `${r.quorumBps / 100} %` })}</dd></div>
    </dl>
    <h3 class="panel__sub">${t("rules.owners")}</h3>
    <ul class="owners">${owners}</ul>
    <p class="muted small">${t("rules.note", { delay: duration(DEPLOYMENT!.settings.applyDelay) })}</p>`;
}

function renderFooter(): void {
  const s = reader!.scripts;
  $("footer").innerHTML = `
    <p><a href="https://github.com/signorinileandro/consorcio-transparente" target="_blank" rel="noopener">${t("footer.source")}</a></p>
    <p class="small muted">${t("footer.policy")}: <a href="${explorer.token(s.policyId)}" target="_blank" rel="noopener"><code>${shortHash(s.policyId, 10, 6)}</code></a>
      · ${t("footer.settings")}: <a href="${explorer.token(s.settings.policyId)}" target="_blank" rel="noopener"><code>${shortHash(s.settings.policyId, 10, 6)}</code></a></p>`;
}

function renderWalletSlot(): void {
  const w = state.wallet;
  $("wallet-slot").innerHTML = w
    ? `<div class="wallet-chip">
         <span class="wallet-chip__addr" title="${w.address}">${shortHash(w.address, 10, 4)}</span>
         <button class="btn btn--ghost btn--small" data-action="disconnect">${t("wallet.disconnect")}</button>
       </div>`
    : `<button class="btn btn--primary" data-action="connect" ${reader ? "" : "disabled"}>${t("wallet.connect")}</button>`;
}

function field(id: string, label: string, attrs: string, hint = ""): string {
  return `<div class="field">
    <label for="${id}">${label}</label>
    <input id="${id}" name="${id}" ${attrs} aria-describedby="${id}-err${hint ? ` ${id}-hint` : ""}" />
    ${hint ? `<p id="${id}-hint" class="field__hint small muted">${hint}</p>` : ""}
    <p id="${id}-err" class="field__error small" hidden></p>
  </div>`;
}

function renderActions(): void {
  const w = state.wallet;
  const d = state.data;
  if (!w || !d) {
    $("actions").innerHTML = `
      <h2 id="actions-h" class="panel__title">${t("actions.title")}</h2>
      ${state.walletError ? `<p class="notice notice--error small">${esc(state.walletError)}</p>` : ""}
      <p class="small">${t("actions.connectHint")}</p>
      ${reader && !w ? `<button class="btn btn--primary btn--block" data-action="connect">${t("wallet.connect")}</button>` : ""}`;
    return;
  }
  const isAdmin = w.pkh === d.rules.admin;
  const oi = ownerIndex(d.rules, w.pkh);
  const role = isAdmin
    ? t("wallet.role.admin")
    : oi >= 0
      ? t("wallet.role.owner", { pct: pct(d.rules.owners[oi]!.weight, totalWeight(d.rules)) })
      : t("wallet.role.visitor");
  const minDays = Math.max(1, Math.ceil(d.rules.votingMs / 86_400_000));
  const left = remainingBudget(d.treasury.state, d.rules, d.now);
  const busy = state.tx !== null && state.tx.stage !== "done" && state.tx.stage !== "error";
  const dis = busy ? "disabled" : "";

  $("actions").innerHTML = `
    <h2 id="actions-h" class="panel__title">${t("actions.title")}</h2>
    <p class="role">${role}</p>
    <p class="muted small">${t("wallet.balance")}: <span class="num">${ada(w.lovelace)}</span></p>

    <form class="form" data-form="deposit" novalidate>
      <h3 class="panel__sub">${t("deposit.title")}</h3>
      ${field("deposit-amount", t("deposit.amount"), `inputmode="decimal" autocomplete="off" placeholder="100" required`)}
      <button class="btn btn--primary btn--block" ${dis}>${t("deposit.submit")}</button>
    </form>

    ${
      isAdmin
        ? `<form class="form" data-form="spend" novalidate>
      <h3 class="panel__sub">${t("spend.title")}</h3>
      <p id="spend-available" class="small muted">${t("spend.available", { amount: ada(left) })}</p>
      ${field("spend-recipient", t("spend.recipient"), `autocomplete="off" spellcheck="false" placeholder="addr_test1…" required`)}
      ${field("spend-amount", t("spend.amount"), `inputmode="decimal" autocomplete="off" placeholder="35" required`)}
      ${field("spend-concept", t("spend.concept"), `maxlength="60" autocomplete="off" placeholder="${t("spend.conceptPlaceholder")}" required`)}
      <button class="btn btn--primary btn--block" ${dis}>${t("spend.submit")}</button>
    </form>`
        : ""
    }

    ${
      isAdmin || oi >= 0
        ? `<form class="form" data-form="propose" novalidate>
      <h3 class="panel__sub">${t("propose.title")}</h3>
      ${field("propose-title", t("propose.titleField"), `maxlength="60" autocomplete="off" placeholder="${t("propose.titlePlaceholder")}" required`)}
      ${field("propose-recipient", t("propose.recipient"), `autocomplete="off" spellcheck="false" placeholder="addr_test1…" required`)}
      ${field("propose-amount", t("propose.amount"), `inputmode="decimal" autocomplete="off" placeholder="300" required`)}
      ${field("propose-days", t("propose.days"), `type="number" min="${minDays}" max="60" step="1" value="${Math.max(minDays, 7)}" required`, t("propose.minVoting", { time: duration(d.rules.votingMs) }))}
      <button class="btn btn--primary btn--block" ${dis}>${t("propose.submit")}</button>
    </form>`
        : ""
    }`;
}

function renderToast(): void {
  const el = $("toast");
  const tx = state.tx;
  if (!tx) {
    el.hidden = true;
    el.innerHTML = "";
    return;
  }
  const text = {
    building: t("tx.building"),
    signing: t("tx.signing"),
    submitting: t("tx.submitting"),
    confirming: t("tx.confirming"),
    done: t("tx.done"),
    error: tx.stage === "error" ? tx.message : "",
  }[tx.stage];
  const link = "hash" in tx ? ` <a href="${explorer.tx(tx.hash)}" target="_blank" rel="noopener">${t("tx.view")}</a>` : "";
  const working = !["done", "error"].includes(tx.stage);
  el.hidden = false;
  el.className = `toast toast--${tx.stage}`;
  el.innerHTML = `${working ? `<span class="spinner" aria-hidden="true"></span>` : ""}<p>${esc(text)}${link}</p>
    ${working ? "" : `<button class="btn btn--ghost btn--small" data-action="dismiss" aria-label="${t("wallet.close")}">×</button>`}`;
}

/** Refresh the countdowns every second without re-rendering anything else. */
function tick(): void {
  let reopen = false;
  document.querySelectorAll<HTMLElement>("[data-deadline]").forEach((el) => {
    const left = Number(el.dataset.deadline) - Date.now();
    if (left <= 0) reopen = true;
    else el.textContent = t("proposal.closesIn", { time: remaining(left) });
  });
  if (reopen && state.data) renderProposals(state.data);
}

// --------------------------------------------------------------------- data ---

async function load(): Promise<void> {
  if (!reader) return;
  state.loading = true;
  if (state.data) renderHero(state.data);
  try {
    const [{ current, pending }, treasury, proposals, history] = await Promise.all([
      reader.rules(),
      reader.treasury(),
      reader.proposals(),
      fetchHistory(KOIOS_BASE, reader.scripts, { limit: 100 }),
    ]);
    // The page's clock stands in for the chain's: close enough to show the
    // budget period. Transactions take the chain's time when they are built.
    const now = Date.now();
    state.data = { rules: current, pending, treasury, proposals, now, history, loadedAt: now };
    state.error = null;
  } catch (e) {
    state.error = e instanceof Error ? e.message : String(e);
  } finally {
    state.loading = false;
  }
  const firstData = !!state.data && !document.querySelector("#actions form, #actions .role");
  renderData();
  if (firstData || (state.wallet && !document.querySelector("#actions form"))) renderActions();
}

async function refreshWallet(): Promise<void> {
  const w = state.wallet;
  if (!w) return;
  try {
    const me = await w.consorcio.whoAmI();
    w.lovelace = me.lovelace;
  } catch {
    // Keep the last balance; the next refresh tries again.
  }
}

// ------------------------------------------------------------------- wallet ---

function openPicker(): void {
  const dialog = $<HTMLDialogElement>("picker");
  const wallets = installedWallets();
  dialog.innerHTML = `
    <h2 id="picker-h" class="panel__title">${t("wallet.choose")}</h2>
    ${
      wallets.length
        ? `<ul class="picker__list">${wallets
            .map(
              (w) => `<li><button class="picker__item" data-action="pick" data-id="${esc(w.id)}">
                <img src="${esc(w.icon)}" alt="" width="28" height="28" /> <span>${esc(w.name)}</span></button></li>`,
            )
            .join("")}</ul>`
        : `<p class="small">${t("wallet.none")}</p>`
    }
    <form method="dialog"><button class="btn btn--ghost btn--block">${t("wallet.close")}</button></form>`;
  dialog.showModal();
}

async function connect(id: string): Promise<void> {
  if (!reader || !DEPLOYMENT) return;
  state.walletError = null;
  try {
    const api = await enableWallet(id);
    if ((await api.getNetworkId()) !== NETWORK_ID) throw new Error(t("wallet.wrongNetwork"));
    const consorcio = new Consorcio({ provider, network: NETWORK, wallet: api, deployment: DEPLOYMENT });
    const me = await consorcio.whoAmI();
    state.wallet = { id, consorcio, ...me };
    rememberWallet(id);
  } catch (e) {
    state.wallet = null;
    rememberWallet(null);
    state.walletError = isDeclined(e) ? null : e instanceof Error ? e.message : String(e);
  }
  renderAll();
}

// ---------------------------------------------------------------------- txs ---

async function waitForTx(hash: string, timeoutMs = 300_000): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    try {
      if ((await provider.fetchUTxOs(hash)).length > 0) return;
    } catch {
      // Not indexed yet.
    }
    await new Promise((r) => setTimeout(r, 3000));
  }
  throw new Error("timeout");
}

async function runTx(build: (c: Consorcio) => Promise<BuiltTx>): Promise<boolean> {
  const w = state.wallet;
  if (!w) return false;
  const set = (tx: TxState) => {
    state.tx = tx;
    renderToast();
  };
  const lockButtons = () => {
    if (state.data) renderProposals(state.data);
    document.querySelectorAll<HTMLButtonElement>("#actions button").forEach((b) => (b.disabled = true));
  };
  set({ stage: "building" });
  lockButtons();
  try {
    const built = await build(w.consorcio);
    set({ stage: "signing" });
    await built.sign();
    set({ stage: "submitting" });
    await built.submit();
    set({ stage: "confirming", hash: built.txHash });
    await waitForTx(built.txHash);
    set({ stage: "done", hash: built.txHash });
    await Promise.all([load(), refreshWallet()]);
    renderActions();
    // Indexers can list an address's new UTxOs a few seconds after the tx.
    setTimeout(() => void Promise.all([load(), refreshWallet()]).then(renderActions), 8000);
    return true;
  } catch (e) {
    const msg = isDeclined(e) ? t("tx.declined") : t("tx.error", { msg: e instanceof Error ? e.message : String(e) });
    set({ stage: "error", message: msg });
    if (state.data) renderProposals(state.data);
    document.querySelectorAll<HTMLButtonElement>("#actions button").forEach((b) => (b.disabled = false));
    return false;
  }
}

function findProposal(id: string): Proposal | undefined {
  return state.data?.proposals.find((p) => p.tokenName === id);
}

// ------------------------------------------------------------------- forms ---

function fieldError(id: string, message: string | null): boolean {
  const input = document.getElementById(id) as HTMLInputElement | null;
  const err = document.getElementById(`${id}-err`);
  if (!input || !err) return message === null;
  err.textContent = message ?? "";
  err.hidden = message === null;
  input.setAttribute("aria-invalid", message ? "true" : "false");
  return message === null;
}

const value = (id: string) => (document.getElementById(id) as HTMLInputElement).value.trim();

async function submitForm(form: HTMLFormElement): Promise<void> {
  const kind = form.dataset.form;
  const d = state.data;
  if (!d) return;
  if (kind === "deposit") {
    const amount = parseAda(value("deposit-amount"));
    if (!fieldError("deposit-amount", amount ? null : t("err.amount"))) return;
    if (await runTx((c) => c.deposit(amount!))) form.reset();
  }
  if (kind === "spend") {
    const recipient = value("spend-recipient");
    const amount = parseAda(value("spend-amount"));
    const concept = value("spend-concept");
    const left = remainingBudget(d.treasury.state, d.rules, Date.now());
    const ok = [
      fieldError("spend-recipient", validAddress(recipient) ? null : t("err.address")),
      fieldError(
        "spend-amount",
        !amount ? t("err.amount") : amount > left ? t("err.overBudget", { amount: ada(left) }) : null,
      ),
      fieldError("spend-concept", concept ? null : t("err.title")),
    ].every(Boolean);
    if (!ok) return;
    if (await runTx((c) => c.adminSpend(recipient, amount!, concept))) form.reset();
  }
  if (kind === "propose") {
    const title = value("propose-title");
    const recipient = value("propose-recipient");
    const amount = parseAda(value("propose-amount"));
    const days = Number(value("propose-days"));
    const ok = [
      fieldError("propose-title", title ? null : t("err.title")),
      fieldError("propose-recipient", validAddress(recipient) ? null : t("err.address")),
      fieldError("propose-amount", amount ? null : t("err.amount")),
    ].every(Boolean);
    if (!ok) return;
    const votingMs = Math.max(d.rules.votingMs, (Number.isFinite(days) ? days : 7) * 86_400_000);
    if (await runTx(async (c) => (await c.propose({ recipient, lovelace: amount!, title, votingMs })).built)) {
      form.reset();
    }
  }
}

// ------------------------------------------------------------------ events ---

document.addEventListener("click", (ev) => {
  const el = (ev.target as HTMLElement).closest<HTMLElement>("[data-action]");
  if (!el) return;
  const action = el.dataset.action;
  if (action === "lang") {
    setLang(getLang() === "es" ? "en" : "es");
    renderShell();
  } else if (action === "retry") {
    void load();
  } else if (action === "connect") {
    openPicker();
  } else if (action === "pick") {
    $<HTMLDialogElement>("picker").close();
    void connect(el.dataset.id!);
  } else if (action === "disconnect") {
    state.wallet = null;
    rememberWallet(null);
    renderAll();
  } else if (action === "dismiss") {
    state.tx = null;
    renderToast();
  } else if (action === "vote" || action === "execute" || action === "cancel") {
    const p = findProposal(el.dataset.id!);
    if (!p) return;
    if (action === "vote") void runTx((c) => c.vote(p, el.dataset.approve === "1"));
    if (action === "execute") void runTx((c) => c.execute(p));
    if (action === "cancel" && confirm(t("proposal.cancelConfirm", { title: p.state.title }))) {
      void runTx((c) => c.cancel(p));
    }
  }
});

document.addEventListener("submit", (ev) => {
  const form = (ev.target as HTMLElement).closest<HTMLFormElement>("form[data-form]");
  if (!form) return;
  ev.preventDefault();
  void submitForm(form);
});

document.addEventListener("input", (ev) => {
  const input = ev.target as HTMLInputElement;
  if (input.getAttribute("aria-invalid") === "true") fieldError(input.id, null);
});

// -------------------------------------------------------------------- start ---

renderShell();
void load();
setInterval(tick, 1000);
setInterval(() => {
  if (document.visibilityState === "visible" && !(state.tx && ["building", "signing", "submitting", "confirming"].includes(state.tx.stage))) {
    void load();
    void refreshWallet();
  }
}, REFRESH_MS);

// Reconnect the last wallet once wallets have injected themselves.
const last = lastWallet();
if (last) setTimeout(() => installedWallets().some((w) => w.id === last) && void connect(last), 600);
