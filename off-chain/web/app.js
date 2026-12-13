// weir fund dashboard. The connected CIP-30 wallet is the sponsor: it creates
// the vault and places subscriptions and redemptions for its clients. The
// demo server builds every transaction; the wallet only signs. Our operator
// key (on the server) fills orders, runs the strategy and pays the queue.

const $ = (sel) => document.querySelector(sel);
const EXPLORER = "https://preview.cardanoscan.io";

const S = {
  status: null,
  wallet: null, // { name, api }
  walletInfo: null,
  drafts: {}, // input values kept across re-renders
  working: null, // label of the action in flight
  lastExplainId: null,
};

// ## Formatting

const esc = (v) =>
  String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const big = (v) => (v === undefined || v === null ? 0 : Number(v));
const ada = (lovelace, digits = 2) =>
  `${(big(lovelace) / 1e6).toLocaleString("en-US", { minimumFractionDigits: 0, maximumFractionDigits: digits })} ₳`;
const units = (shares) => (big(shares) / 1e6).toLocaleString("en-US", { maximumFractionDigits: 2 });
const signedAda = (lovelace) => {
  const n = big(lovelace);
  const text = ada(Math.abs(n));
  return n > 0 ? `<span class="good">+${text}</span>` : n < 0 ? `<span class="bad">−${text}</span>` : `<span class="dim">${text}</span>`;
};
const pct = (part, whole) => (big(whole) === 0 ? "—" : `${((big(part) / big(whole)) * 100).toFixed(1)}%`);
const short = (h) => (h ? `${h.slice(0, 8)}…${h.slice(-6)}` : "");
const txLink = (h) => (h ? `<span class="hash"><a href="${EXPLORER}/transaction/${h}" target="_blank" rel="noopener">${short(h)}</a></span>` : "");
const addrLink = (a) => (a ? `<span class="hash"><a href="${EXPLORER}/address/${a}" target="_blank" rel="noopener">${short(a)}</a></span>` : "");
const ago = (ms) => {
  const s = Math.round((Date.now() - ms) / 1000);
  return s < 60 ? `${s}s ago` : s < 3600 ? `${Math.round(s / 60)}m ago` : `${Math.round(s / 3600)}h ago`;
};
const until = (ms) => {
  const s = Math.round((ms - Date.now()) / 1000);
  if (s <= 0) return "now";
  return s < 60 ? `in ${s}s` : `in ${Math.floor(s / 60)}m ${s % 60}s`;
};
const trancheChip = (t) => `<span class="chip ${t}">${t}</span>`;

function toast(message, isError = false) {
  const el = $("#toast");
  el.textContent = message;
  el.className = `toast show${isError ? " error" : ""}`;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => (el.className = "toast"), isError ? 9000 : 4000);
}

// ## API

async function api(path, body) {
  const res = await fetch(`/api/${path}`, body === undefined ? {} : {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
  if (!res.ok) throw new Error(json.error ?? `HTTP ${res.status}`);
  return json;
}

async function snapshot() {
  if (!S.wallet) throw new Error("Connect the sponsor wallet first.");
  const { api: w } = S.wallet;
  return { address: await w.getChangeAddress(), utxos: (await w.getUtxos()) ?? [] };
}

async function refresh() {
  try {
    S.status = await api("status");
    if (S.wallet) S.walletInfo = await api("wallet", { wallet: await snapshot() });
  } catch (error) {
    if (!S.status) $("#app").innerHTML = `<p class="pad bad">Can't reach the demo server: ${esc(error.message)}</p>`;
  }
  render();
}

/** Run one user action, with a label shown while it runs. */
async function run(label, fn) {
  if (S.working) return;
  S.working = label;
  render();
  try {
    const result = await fn();
    if (result?.txHash) toast(`${label}: submitted ${short(result.txHash)}. Waiting for the chain…`);
  } catch (error) {
    toast(`${label} failed: ${error.message ?? error}`, true);
  } finally {
    S.working = null;
    await refresh();
  }
}

/** Build a sponsor transaction on the server, sign it in the wallet, submit it. */
async function sponsorTx(label, body) {
  return run(label, async () => {
    const wallet = await snapshot();
    const { txHash, tx } = await api("sponsor/build", { ...body, wallet });
    const witness = await S.wallet.api.signTx(tx, true);
    return api("sponsor/submit", { txHash, witness });
  });
}

const operator = (label, action, body = {}) => run(label, () => api(`operator/${action}`, body));

// ## Wallet

function walletsAvailable() {
  const c = window.cardano ?? {};
  return Object.keys(c)
    .filter((k) => typeof c[k]?.enable === "function" && c[k]?.name)
    .map((k) => ({ key: k, name: c[k].name, icon: c[k].icon }));
}

async function connect(key) {
  try {
    const w = await window.cardano[key].enable();
    if ((await w.getNetworkId()) !== 0) throw new Error("Switch the wallet to a test network (preview).");
    S.wallet = { name: window.cardano[key].name, api: w, key };
    localStorage.setItem("weir.wallet", key);
    await refresh();
  } catch (error) {
    toast(`Couldn't connect: ${error.message ?? error.info ?? error}`, true);
  }
}

function renderWallet() {
  const el = $("#wallet");
  if (!S.wallet) {
    const found = walletsAvailable();
    el.innerHTML = found.length === 0
      ? `<span class="muted">No Cardano wallet found. Install Lace or Eternl, set to preview.</span>`
      : `<span class="muted">Sponsor wallet:</span>` +
        found.map((w) => `<button data-act="connect" data-key="${esc(w.key)}">Connect ${esc(w.name)}</button>`).join("");
    return;
  }
  const info = S.walletInfo;
  el.innerHTML = `
    <span class="chip ok">${esc(S.wallet.name)}</span>
    ${info ? addrLink(info.address) : ""}
    <strong class="num">${info ? ada(info.lovelace, 0) : "…"}</strong>
    ${info?.units ? `<span class="muted">${units(info.units.senior)} sr · ${units(info.units.junior)} jr units</span>` : ""}
    <button class="small" data-act="faucet" ${S.working ? "disabled" : ""} title="Sent by our operator wallet">+1,000 test ₳</button>`;
}

// ## Sections

function renderSetup(st) {
  const v = st.vault;
  const pool = st.pool;
  const d = S.drafts;
  const field = (id, label, value, hint) =>
    `<label>${label}<input id="${id}" data-draft="${id}" type="number" min="0" value="${esc(d[id] ?? value)}"><span class="dim">${hint}</span></label>`;
  if (!pool.launched) {
    return `<section class="panel"><h2>1. Launch the test strategy</h2>
      <p>A fake lending pool we control, so the demo can earn yield or crash on demand. One-time; our operator key signs it.</p>
      <button class="primary" data-act="launch-pool" ${S.working ? "disabled" : ""}>Launch strategy pool</button></section>`;
  }
  if (!v || v.phase === "failed") {
    return `<section class="panel"><h2>Create a tranched fund</h2>
      <p>The sponsor sets the terms. They're fixed in the contract at creation; a different fund is a new vault.</p>
      ${v?.phase === "failed" ? `<p class="bad">The last setup stopped; see the activity log.
        <button class="small" data-act="resume" ${S.working ? "disabled" : ""}>Resume it</button> or create a new fund below.</p>` : ""}
      <div class="form">
        ${field("lock", "Sponsor's first-loss commitment (₳)", 100, "Locked as junior until the fund closes")}
        ${field("minJunior", "Minimum junior share (%)", 20, "Senior subscriptions can't push juniors below this")}
        ${field("bonus", "Junior bonus (% of senior yield)", 20, "Paid to juniors for taking first loss")}
        ${field("reserve", "Cash reserve floor (%)", 10, "Kept in the vault, not deployed")}
        ${field("notice", "Junior notice period (min)", 2, "Juniors wait this long before being paid")}
      </div>
      <button class="primary" data-act="setup" ${!S.wallet || S.working ? "disabled" : ""}>${S.wallet ? "Create fund" : "Connect the sponsor wallet to create a fund"}</button>
      <p class="dim" style="margin-top:10px">Our operator key publishes the contracts first (about 5 transactions), then the sponsor signs Create.</p>
    </section>`;
  }
  if (v.phase === "publishing" || v.phase === "ready") {
    const pubs = st.log.filter((e) => e.action === "Publish contracts" || e.action === "Register contracts").reverse();
    const isSponsor = S.walletInfo?.isSponsor;
    return `<section class="panel"><h2>Deploying the fund's contracts</h2>
      <p>The sponsor's first-loss commitment: ${ada(v.sponsorLock, 0)}. Our operator key publishes the scripts; the sponsor's wallet then signs Create.</p>
      <ul class="steps">${pubs.map((e) => `<li>${statusChip(e.status)} ${esc(e.action)} <span class="muted">${esc(e.detail ?? "")}</span> ${txLink(e.txHash)}</li>`).join("")}
        ${v.phase === "publishing" ? `<li class="muted">Working… each step waits for the chain (~20–60 s).</li>` : ""}</ul>
      ${v.phase === "ready"
        ? `<button class="primary" data-act="create" ${!isSponsor || S.working ? "disabled" : ""}>Sign Create with the sponsor wallet</button>
           ${isSponsor ? "" : `<p class="muted">Connect the wallet that started this fund (${short(v.sponsor)}).</p>`}`
        : ""}
      <button class="small danger" data-act="reset" style="margin-left:8px">Start over</button>
    </section>`;
  }
  return "";
}

function statusChip(status) {
  return status === "confirmed"
    ? `<span class="chip ok">done</span>`
    : status === "failed"
      ? `<span class="chip fail">failed</span>`
      : `<span class="chip warn">pending</span>`;
}

function renderKpis(v) {
  const s = v.state;
  const total = big(v.total);
  const juniorShare = total === 0 ? 0 : (big(s.juniorValue) / total) * 100;
  const floor = big(v.params.minJuniorBps) / 100;
  const pos = v.position;
  return `
  <div class="kpis">
    <div class="kpi"><div class="label">Fund value</div><div class="value">${ada(total, 0)}</div>
      <div class="note">${pct(v.reserve, total)} in reserve · ${pos ? `${ada(pos.principal, 0)} deployed` : "nothing deployed"}</div></div>
    <div class="kpi senior"><div class="label">Senior</div><div class="value">${ada(s.seniorValue, 0)}</div>
      <div class="note">${units(s.seniorShares)} units · ${v.price.senior.toFixed(4)} ₳/unit</div></div>
    <div class="kpi junior"><div class="label">Junior (first loss)</div><div class="value">${ada(s.juniorValue, 0)}</div>
      <div class="note">${units(s.juniorShares)} units · ${v.price.junior.toFixed(4)} ₳/unit</div></div>
    <div class="kpi"><div class="label">Reserve</div><div class="value">${ada(v.reserve, 0)}</div>
      <div class="note">floor ${big(v.params.minReserveBps) / 100}% ${v.reserveFloorOk ? `<span class="good">ok</span>` : `<span class="bad">below</span>`}</div></div>
    <div class="kpi"><div class="label">Strategy</div><div class="value">${pos ? ada(pos.mark ?? pos.principal, 0) : "—"}</div>
      <div class="note">${pos ? `marked vs ${ada(pos.principal, 0)} in · ${signedAda(big(pos.mark ?? pos.principal) - big(pos.principal))} unbooked` : "Deploy reserve to earn yield"}</div></div>
  </div>
  <section class="panel">
    <div class="panel-head"><h2>Tranche split</h2>
      <span class="muted">Junior is ${juniorShare.toFixed(1)}% of the fund; minimum ${floor}% ${v.juniorFloorOk ? `<span class="good">ok</span>` : `<span class="bad">breached</span>`}</span></div>
    <div class="stack" title="senior | junior">
      <div class="s" style="width:${100 - juniorShare}%"></div><div class="j" style="width:${juniorShare}%"></div>
      <div class="floor" style="left:${100 - floor}%" title="Junior minimum"></div>
    </div>
    <div class="legend">
      <span><span class="dot" style="background:var(--senior)"></span>Senior: paid first, protected by the junior buffer</span>
      <span><span class="dot" style="background:var(--junior)"></span>Junior: absorbs losses first, earns a ${big(v.params.juniorBonusBps) / 100}% bonus on senior yield</span>
      <span>│ marker: junior minimum</span>
    </div>
  </section>`;
}

function renderClients(v) {
  const d = S.drafts;
  const disabled = !S.wallet || S.working ? "disabled" : "";
  const rows = v.clients
    .map((c) => {
      const id = c.name.replace(/[^a-z0-9]/gi, "_");
      return `<tr>
        <td><strong>${esc(c.name)}</strong><div>${trancheChip(c.tranche)}</div></td>
        <td class="num">${ada(c.invested)}${big(c.pendingIn) ? `<div class="dim">+${ada(c.pendingIn)} pending</div>` : ""}</td>
        <td class="num">${units(c.units)}${big(c.queued) ? `<div class="dim">${units(c.queued)} redeeming</div>` : ""}</td>
        <td class="num">${ada(c.value)}${big(c.paidOut) ? `<div class="dim">${ada(c.paidOut)} paid out</div>` : ""}</td>
        <td class="num">${signedAda(c.yield)}<div class="dim">${big(c.invested) ? pct(c.yield, c.invested) : ""}</div></td>
        <td><div class="trade">
          <input class="amt" type="number" min="0" placeholder="₳" data-draft="sub_${id}" value="${esc(d[`sub_${id}`] ?? "")}" aria-label="Subscribe amount for ${esc(c.name)}">
          <button class="small" data-act="subscribe" data-client="${esc(c.name)}" data-id="${id}" ${disabled}>Subscribe</button>
          <input class="amt" type="number" min="0" placeholder="units" data-draft="red_${id}" value="${esc(d[`red_${id}`] ?? "")}" aria-label="Units to redeem for ${esc(c.name)}">
          <button class="small" data-act="redeem" data-client="${esc(c.name)}" data-id="${id}" data-tranche="${c.tranche}" ${disabled}>Withdraw</button>
        </div></td>
      </tr>`;
    })
    .join("");
  const lock = big(v.state.sponsorLocked);
  return `<section class="panel">
    <div class="panel-head"><h2>Clients</h2><span class="muted">The sponsor's book. Units are held on-chain by the sponsor's wallet; client names are labels.</span></div>
    <table>
      <thead><tr><th>Client</th><th class="num">Invested</th><th class="num">Units</th><th class="num">Value now</th><th class="num">Yield</th><th></th></tr></thead>
      <tbody>${rows}
        ${lock ? `<tr><td><strong>Sponsor</strong><div>${trancheChip("junior")} <span class="dim">first loss</span></div></td><td class="num">${ada(v.sponsorLock)}</td><td class="num">${units(lock)}</td><td class="num">${ada(lock * v.price.junior)}</td><td class="num">${signedAda(lock * v.price.junior - big(v.sponsorLock))}</td><td class="dim">locked until close</td></tr>` : ""}
        <tr class="addrow"><td colspan="6"><div class="actions" style="justify-content:flex-start">
          <input placeholder="New client name" data-draft="newName" value="${esc(d.newName ?? "")}" aria-label="New client name">
          <select data-draft="newTranche" aria-label="Tranche">
            <option value="senior" ${d.newTranche !== "junior" ? "selected" : ""}>Senior</option>
            <option value="junior" ${d.newTranche === "junior" ? "selected" : ""}>Junior</option>
          </select>
          <button class="small" data-act="add-client">Add client</button>
        </div></td></tr>
      </tbody>
    </table>
    ${S.wallet ? "" : `<p class="muted">Connect the sponsor wallet to subscribe or withdraw for a client.</p>`}
  </section>`;
}

function renderQueue(v) {
  const now = Date.now();
  const node = (n) => {
    const chain = Number(S.status?.chainTime ?? now);
    const at = big(n.payableAt);
    const state = !n.linked ? "waiting to be admitted"
      : at > now ? `payable ${until(at)}`
      : at > chain ? "payable after the next block"
      : "payable now";
    return `<div class="qitem"><div><strong>${esc(n.client ?? "Holder")}</strong> · ${units(n.shares)} units
      <div class="meta">requested ${ago(big(n.insertedAt))} · ${state}</div></div></div>`;
  };
  const col = (t) => {
    const items = v.queue[t];
    return `<div class="qcol"><h3>${trancheChip(t)} redemptions</h3>${items.length ? items.map(node).join("") : `<div class="empty">None</div>`}</div>`;
  };
  const orders = v.orders.length
    ? v.orders
        .map(
          (o) => `<div class="qitem"><div><strong>${esc(o.client ?? "Order")}</strong> · ${ada(o.amount)} ${trancheChip(o.tranche)}
            <div class="meta">waiting for the operator to fill · ${txLink(o.txHash)}</div></div>
            <button class="small" data-act="cancel" data-tx="${o.txHash}" data-ix="${o.outputIndex}" ${!S.wallet || S.working ? "disabled" : ""}>Cancel</button></div>`,
        )
        .join("")
    : `<div class="empty">None</div>`;
  return `<section class="panel">
    <div class="panel-head"><h2>Queue</h2><span class="muted">All seniors are paid before any junior; oldest first within a tranche.</span></div>
    <div class="qcol" style="margin-bottom:14px"><h3>Subscriptions waiting</h3>${orders}</div>
    <div class="queue">${col("senior")}${col("junior")}</div>
  </section>`;
}

function renderOperator(st) {
  const v = st.vault;
  const d = S.drafts;
  const dis = S.working || st.busy ? "disabled" : "";
  const unlinked = [...v.queue.senior, ...v.queue.junior].filter((n) => !n.linked).length;
  const pool = st.pool;
  return `<section class="panel">
    <div class="panel-head"><h2>Operator &amp; keeper</h2><span class="muted">Signed by our key: ${addrLink(st.team.address)} · ${ada(st.team.lovelace, 0)}</span></div>
    ${st.busy ? `<p class="muted">Working: ${esc(st.busy)}…</p>` : ""}
    <div class="ops">
      <div class="op"><div class="what">Fill subscriptions<small>${v.orders.length} waiting · mints units at today's price, then pays payable redemptions</small></div>
        <div class="ctl"><button data-act="op" data-op="fill" ${dis || !v.orders.length ? "disabled" : ""}>Fill</button></div></div>
      <div class="op"><div class="what">Admit redemptions<small>${unlinked} waiting · links requests into the queue in time order</small></div>
        <div class="ctl"><button data-act="op" data-op="admit" ${dis || !unlinked ? "disabled" : ""}>Admit</button></div></div>
      <div class="op"><div class="what">Settle queue<small>Pays redemptions from the reserve (anyone can run this)</small></div>
        <div class="ctl"><button data-act="op" data-op="settle" ${dis}>Settle</button></div></div>
      <div class="op"><div class="what">Deploy to strategy<small>Moves reserve into the lending pool, keeping the ${big(v.params.minReserveBps) / 100}% floor</small></div>
        <div class="ctl"><input class="amt" type="number" min="0" placeholder="₳" data-draft="deploy" value="${esc(d.deploy ?? "")}" aria-label="Amount to deploy"><button data-act="deploy" ${dis}>Deploy</button></div></div>
      <div class="op"><div class="what">Recall from strategy<small>${esc(v.recall.reason)}</small></div>
        <div class="ctl"><button data-act="op" data-op="recall" ${dis || !v.recall.allowed ? "disabled" : ""}>Recall</button></div></div>
    </div>
  </section>
  <section class="panel">
    <div class="panel-head"><h2>Test strategy</h2><span class="muted">Pool owes ${ada(pool.claim, 0)} · holds ${ada(pool.liquid, 0)} liquid</span></div>
    <div class="ops">
      <div class="op"><div class="what">Earn yield<small>The pool's assets grow; the vault's position is worth more</small></div>
        <div class="ctl"><input class="amt" type="number" min="0" max="99" placeholder="%" data-draft="yieldPct" value="${esc(d.yieldPct ?? "5")}" aria-label="Yield percent"><button data-act="pool" data-op="yield" ${dis}>Earn</button></div></div>
      <div class="op"><div class="what">Crash<small>The pool loses assets; juniors take the loss first</small></div>
        <div class="ctl"><input class="amt" type="number" min="0" max="99" placeholder="%" data-draft="crashPct" value="${esc(d.crashPct ?? "30")}" aria-label="Crash percent"><button class="danger" data-act="pool" data-op="crash" ${dis}>Crash</button></div></div>
    </div>
  </section>`;
}

function explainBlock(e, big_ = true) {
  const x = e.explain;
  const table = x.table
    ? `<table><thead><tr><th>Tranche</th><th class="num">Before</th><th class="num">After</th><th class="num">Change</th><th class="num">Price ₳/unit</th></tr></thead><tbody>
        ${x.table
          .map(
            (r) => `<tr><td>${trancheChip(r.tranche)}</td><td class="num">${ada(r.before)}</td><td class="num">${ada(r.after)}</td>
              <td class="num">${signedAda(big(r.after) - big(r.before))}</td><td class="num">${r.priceBefore.toFixed(3)} → ${r.priceAfter.toFixed(3)}</td></tr>`,
          )
          .join("")}</tbody></table>`
    : "";
  return big_
    ? `<section class="panel explain"><div class="panel-head"><h2>${esc(x.title)}</h2><span class="muted">${ago(e.at)} ${txLink(e.txHash)}</span></div>
        <ul>${x.lines.map((l) => `<li>${esc(l)}</li>`).join("")}</ul>${table}</section>`
    : `<details><summary>${esc(x.title)}</summary><ul>${x.lines.map((l) => `<li>${esc(l)}</li>`).join("")}</ul>${table}</details>`;
}

function renderLatestExplain(st) {
  const e = st.log.find((l) => l.explain && l.status !== "failed");
  return e ? explainBlock(e) : `<section class="panel explain"><h2>What just happened</h2><p>Every yield, loss, fill and payout is explained here as it happens.</p></section>`;
}

/** A ledger refusal, named in a line, with the raw text folded away. */
function errorBlock(text) {
  const reasons = [...new Set([...text.matchAll(/UtxoFailure \((\w+)/g)].map((m) => m[1]))];
  if (/All inputs are spent/.test(text)) reasons.push("AllInputsSpent");
  if (/not confirmed in time/.test(text)) reasons.push("NotConfirmed");
  const known = {
    BadInputsUTxO: "an input was already spent (stale wallet view)",
    OutsideValidityIntervalUTxO: "outside its validity window",
    InsufficientCollateral: "not enough collateral",
    ValueNotConservedUTxO: "inputs and outputs don't balance",
    AllInputsSpent: "its coins were already spent by another transaction (wait for the previous one to confirm, then retry)",
    NotConfirmed: "it never made it into a block (often a coin was also used by another transaction); retry",
  };
  const head = reasons.length
    ? `Ledger refused it: ${reasons.map((r) => known[r] ?? r).join("; ")}.`
    : text.length > 180 ? `${text.slice(0, 180)}…` : text;
  return `<div class="err">${esc(head)}</div>${head === text ? "" : `<details><summary>Details</summary><div class="err">${esc(text)}</div></details>`}`;
}

function renderLog(st) {
  return `<section class="panel"><div class="panel-head"><h2>Activity</h2><span class="muted">Every action is a preview transaction</span></div>
    <div class="log">${st.log
      .map(
        (e) => `<div class="logitem"><div class="row1"><span>${statusChip(e.status)} <strong>${esc(e.action)}</strong>
            <span class="muted">${e.actor === "sponsor" ? "sponsor" : "operator"} · ${esc(e.detail ?? "")}</span></span>
            <span class="dim">${ago(e.at)} ${txLink(e.txHash)}</span></div>
          ${e.error ? errorBlock(e.error) : ""}
          ${e.explain ? explainBlock(e, false) : ""}</div>`,
      )
      .join("") || `<div class="empty">Nothing yet.</div>`}</div></section>`;
}

function renderContracts(v) {
  if (!v.contracts) return "";
  return `<section class="panel"><div class="panel-head"><h2>Deployed contracts</h2>
      <span class="muted">Fund created ${txLink(v.createTx)} · vault ${addrLink(v.address)}</span></div>
    <table><thead><tr><th>Contract</th><th>What it enforces</th><th>Script hash</th><th>Published in</th></tr></thead><tbody>
      ${v.contracts
        .map(
          (c) => `<tr><td><strong>${esc(c.name)}</strong></td><td class="muted">${esc(c.role)}</td>
            <td>${c.address ? addrLink(c.address).replace(short(c.address), short(c.hash)) : `<span class="hash">${short(c.hash)}</span>`}</td>
            <td>${c.refTx ? txLink(c.refTx) : `<span class="dim">—</span>`}</td></tr>`,
        )
        .join("")}</tbody></table>
    <p class="dim" style="margin:10px 0 0">Terms: junior minimum ${big(v.params.minJuniorBps) / 100}% · junior bonus ${big(v.params.juniorBonusBps) / 100}% · reserve floor ${big(v.params.minReserveBps) / 100}% · junior notice ${big(v.params.juniorNotice) / 60000} min · matures ${new Date(big(v.params.maturity)).toLocaleDateString()}</p>
  </section>`;
}

// ## Render, keeping focus and typed values

function render() {
  renderWallet();
  const st = S.status;
  if (!st) return;
  const focused = document.activeElement?.dataset?.draft;
  const caret = document.activeElement?.selectionStart ?? null;
  const v = st.vault;
  let html = "";
  if (st.vaultError) html += `<p class="bad">Couldn't read the vault: ${esc(st.vaultError)}</p>`;
  if (!v || v.phase !== "live" || !v.state) {
    html += renderSetup(st) + renderLog(st);
  } else {
    html += renderKpis(v);
    html += `<div class="grid cols-2"><div class="grid">${renderClients(v)}${renderQueue(v)}</div>
      <div class="grid">${renderLatestExplain(st)}${renderOperator(st)}</div></div>`;
    html += `<div class="grid cols-2"><div>${renderLog(st)}</div><div>${renderContracts(v)}
      <p class="dim" style="margin-top:12px">Demo resets: <button class="small danger" data-act="reset">Forget this fund</button></p></div></div>`;
  }
  if (S.working) html = `<p class="muted">⏳ ${esc(S.working)}…</p>` + html;
  $("#app").innerHTML = html;
  if (focused) {
    const el = document.querySelector(`[data-draft="${focused}"]`);
    if (el) {
      el.focus();
      try { if (caret !== null) el.setSelectionRange(caret, caret); } catch { /* number inputs */ }
    }
  }
}

// ## Events

document.addEventListener("input", (e) => {
  const key = e.target?.dataset?.draft;
  if (key) S.drafts[key] = e.target.value;
});
document.addEventListener("change", (e) => {
  const key = e.target?.dataset?.draft;
  if (key) S.drafts[key] = e.target.value;
});

document.addEventListener("click", async (e) => {
  const b = e.target.closest("[data-act]");
  if (!b || b.disabled) return;
  const d = S.drafts;
  switch (b.dataset.act) {
    case "connect":
      return connect(b.dataset.key);
    case "faucet":
      return operator("Send test ADA", "faucet", { address: (await snapshot()).address, amountAda: 1000 });
    case "launch-pool":
      return operator("Launch strategy pool", "launch-pool");
    case "setup":
      return run("Create fund", async () =>
        api("vault/setup", {
          wallet: await snapshot(),
          form: {
            sponsorLockAda: Number(d.lock ?? 100),
            minJuniorBps: Math.round(Number(d.minJunior ?? 20) * 100),
            juniorBonusBps: Math.round(Number(d.bonus ?? 20) * 100),
            minReserveBps: Math.round(Number(d.reserve ?? 10) * 100),
            juniorNoticeMin: Number(d.notice ?? 2),
          },
        }),
      );
    case "resume":
      return run("Resume setup", () => api("vault/resume", {}));
    case "create":
      return sponsorTx("Create fund", { kind: "create" });
    case "reset":
      if (!confirm("Forget this fund in the dashboard? Its contracts stay on chain.")) return;
      return run("Reset", () => api("vault/reset", {}));
    case "add-client":
      return run("Add client", async () => {
        await api("clients", { name: d.newName ?? "", tranche: d.newTranche ?? "senior" });
        d.newName = "";
      });
    case "subscribe": {
      const amountAda = Number(d[`sub_${b.dataset.id}`] ?? 0);
      if (!(amountAda > 0)) return toast("Enter an amount in ₳.", true);
      d[`sub_${b.dataset.id}`] = "";
      return sponsorTx(`Subscribe ${b.dataset.client}`, { kind: "order", client: b.dataset.client, amountAda });
    }
    case "redeem": {
      const u = Number(d[`red_${b.dataset.id}`] ?? 0);
      if (!(u > 0)) return toast("Enter the units to withdraw.", true);
      d[`red_${b.dataset.id}`] = "";
      return sponsorTx(`Withdraw for ${b.dataset.client}`, {
        kind: "request",
        client: b.dataset.client,
        shares: String(Math.round(u * 1e6)),
      });
    }
    case "cancel":
      return sponsorTx("Cancel order", { kind: "cancel", order: { txHash: b.dataset.tx, outputIndex: Number(b.dataset.ix) } });
    case "op":
      return operator(b.textContent.trim(), b.dataset.op);
    case "deploy": {
      const amountAda = Number(d.deploy ?? 0);
      if (!(amountAda > 0)) return toast("Enter an amount in ₳.", true);
      return operator("Deploy", "deploy", { amountAda });
    }
    case "pool": {
      const pctValue = Number(d[b.dataset.op === "yield" ? "yieldPct" : "crashPct"] ?? (b.dataset.op === "yield" ? 5 : 30));
      return operator(b.dataset.op === "yield" ? "Earn yield" : "Crash", b.dataset.op, { pct: pctValue });
    }
  }
});

// ## Start

const saved = localStorage.getItem("weir.wallet");
if (saved && window.cardano?.[saved] && (await window.cardano[saved].isEnabled?.())) await connect(saved);
await refresh();
setInterval(() => {
  // Don't redraw while someone is typing in a field.
  if (!document.activeElement?.dataset?.draft) refresh();
}, 6000);
