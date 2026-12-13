// weir vault builder (/builder). Walks through every vault parameter,
// explains each from the spec, then has the demo server create the vault
// with the test wallet as sponsor. Not linked from the dashboard.

const $ = (sel) => document.querySelector(sel);
const DAY = 86_400_000;
const netName = () => S.status?.network ?? "preprod";
const explorerBase = () => {
  const n = netName();
  return n === "mainnet" ? "https://cardanoscan.io" : `https://${n}.cardanoscan.io`;
};

const esc = (v) =>
  String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const big = (v) => (v === undefined || v === null ? 0 : Number(v));
const ada = (lovelace, digits = 2) =>
  `${(big(lovelace) / 1e6).toLocaleString("en-US", { minimumFractionDigits: 0, maximumFractionDigits: digits })} ₳`;
const short = (h) => (h ? `${h.slice(0, 8)}…${h.slice(-6)}` : "");
const txLink = (h) =>
  h && /^[0-9a-f]{64}$/.test(h)
    ? `<span class="hash"><a href="${explorerBase()}/transaction/${h}" target="_blank" rel="noopener">${short(h)}</a></span>`
    : "";
const addrLink = (a) => (a ? `<span class="hash"><a href="${explorerBase()}/address/${a}" target="_blank" rel="noopener">${short(a)}</a></span>` : "");
const HASH28 = /^[0-9a-f]{56}$/;

function toast(message, isError = false) {
  const el = $("#toast");
  el.textContent = message;
  el.className = `toast show${isError ? " error" : ""}`;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => (el.className = "toast"), isError ? 9000 : 4000);
}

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

// ## The form: strings as typed, converted on submit

const localDate = (ms) => {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
};

const F = {
  lock: "100",
  minJunior: "20",
  bonus: "20",
  reserve: "10",
  useTest: true,
  testCap: "1000000",
  custom: [], // { adapterHash, receiptPolicy, receiptName, cap }
  maxDeployed: "1",
  maturity: localDate(Date.now() + 14 * DAY),
  admitDelay: "30",
  notice: "2",
  window: "300",
  fillBatch: "3",
  admin: "none",
  applyDelay: "10",
  operator: "test",
  operatorHash: "",
  stakePool: "",
};

const S = { status: null, step: 0, working: null };

const STEPS = ["Asset", "Tranches", "Capital", "Timing", "Governance", "Review"];

const num = (v) => (String(v).trim() === "" ? NaN : Number(v));
/** A custom adapter row left untouched is ignored, not an error. */
const blank = (a) => [a.adapterHash, a.receiptPolicy, a.receiptName, a.cap].every((v) => String(v).trim() === "");
const customs = () => F.custom.map((a, i) => ({ a, i })).filter(({ a }) => !blank(a));
/** The test pool is a chosen adapter that isn't on chain yet. */
const poolMissing = () => F.useTest && S.status?.pool && !S.status.pool.launched;
const poolLaunching = () => S.status?.log?.some((e) => e.action === "Launch strategy pool" && e.status === "pending");

/** Field errors, keyed by field; the same rules the server and the chain apply. */
function errors() {
  const e = {};
  const pctOk = (v) => Number.isFinite(num(v)) && num(v) >= 0 && num(v) <= 100;
  if (!(num(F.lock) >= 0)) e.lock = "Zero or more.";
  if (!pctOk(F.minJunior)) e.minJunior = "0–100%.";
  if (!pctOk(F.bonus)) e.bonus = "0–100%.";
  if (!pctOk(F.reserve)) e.reserve = "0–100%.";
  if (F.useTest && !(num(F.testCap) > 0)) e.testCap = "A positive cap.";
  if (poolMissing()) e.pool = "The test lending pool isn't launched yet.";
  const seen = new Set();
  customs().forEach(({ a, i }) => {
    const h = a.adapterHash.trim().toLowerCase();
    const p = a.receiptPolicy.trim().toLowerCase();
    const n = a.receiptName.trim().toLowerCase();
    if (!HASH28.test(h)) e[`ad${i}`] = "Adapter hash: 56 hex characters.";
    else if (!HASH28.test(p)) e[`ad${i}`] = "Receipt policy id: 56 hex characters.";
    else if (!/^([0-9a-f]{2}){0,32}$/.test(n)) e[`ad${i}`] = "Receipt name: hex, at most 32 bytes.";
    else if (!(num(a.cap) > 0)) e[`ad${i}`] = "A positive cap.";
    else if (seen.has(h) || h === S.status?.testAdapter?.adapterHash) e[`ad${i}`] = "Each adapter can appear only once.";
    else if (seen.has(`${p}.${n}`)) e[`ad${i}`] = "Each adapter needs its own receipt token.";
    seen.add(h);
    seen.add(`${p}.${n}`);
  });
  if (!(Number.isInteger(num(F.maxDeployed)) && num(F.maxDeployed) >= 0)) e.maxDeployed = "A whole number, 0 or more.";
  const m = new Date(F.maturity).getTime();
  if (!Number.isFinite(m)) e.maturity = "Pick a date and time.";
  else if (m <= Date.now()) e.maturity = "Must be in the future.";
  if (!(num(F.admitDelay) >= 0)) e.admitDelay = "Zero or more.";
  if (!(num(F.notice) >= 0)) e.notice = "Zero or more.";
  if (!(num(F.window) >= 60)) e.window = "At least 60 s.";
  if (!(Number.isInteger(num(F.fillBatch)) && num(F.fillBatch) >= 1)) e.fillBatch = "A whole number, 1 or more.";
  if (F.admin === "test" && !(num(F.applyDelay) >= 0)) e.applyDelay = "Zero or more.";
  if (F.operator !== "test" && !HASH28.test(F.operatorHash.trim().toLowerCase())) e.operatorHash = "56 hex characters.";
  const pool = F.stakePool.trim();
  if (pool !== "" && !/^pool1[0-9a-z]{50,}$/.test(pool) && !HASH28.test(pool.toLowerCase())) e.stakePool = "A pool1… id or 56 hex characters.";
  return e;
}

const STEP_FIELDS = [
  [],
  ["lock", "minJunior", "bonus"],
  ["reserve", "testCap", "pool", "maxDeployed", "ad"],
  ["maturity", "admitDelay", "notice", "window", "fillBatch"],
  ["applyDelay", "operatorHash", "stakePool"],
  [],
];
const stepHasErrors = (i, e) => Object.keys(e).some((k) => STEP_FIELDS[i].some((f) => k === f || (f === "ad" && k.startsWith("ad"))));

/** Notes on how the chosen values interact; from the spec. */
function notes() {
  const out = [];
  const add = (level, text) => out.push({ level, text });
  const lock = num(F.lock);
  const minJ = num(F.minJunior);
  const adapters = (F.useTest ? 1 : 0) + customs().length;
  const maxDep = num(F.maxDeployed);
  const admit = num(F.admitDelay);
  const notice = num(F.notice) * 60;
  if (lock === 0 && minJ > 0)
    add("warn", `With no sponsor lock, seniors can't deposit until juniors do: every senior Fill must leave junior at ${minJ}% or more.`);
  if (num(F.reserve) >= 100 || adapters === 0 || maxDep === 0)
    add("warn", "Nothing can ever be deployed: the reserve floor is 100%, there are no adapters, or no positions are allowed. Yield is staking rewards only.");
  if (adapters > 0 && maxDep > adapters) add("info", `${maxDep} positions but ${adapters} adapter(s): the extra room is unused, and it costs min-UTxO ADA in the state UTxO.`);
  if (notice <= admit) add("warn", "The junior notice is no longer than the admit delay, so it has no effect: every request already waits the admit delay.");
  if (num(F.window) < 120) add("warn", `A validity window under 2 minutes can close before a ${netName()} block takes the transaction.`);
  if (num(F.fillBatch) > 3)
    add("warn", `Fill batch ${F.fillBatch}: Fill and Recall must pay that many ready entries at once. No execution-budget benchmark exists yet beyond 3; if a gainful Recall can't fit them, exits stall.`);
  if (F.admin === "none")
    add("info", "No admin: operator, stake pool and adapters are fixed for the vault's life, deposits can never be paused, and maturity is the only way to wind down.");
  else
    add("info", `Admin (the test wallet's key): every change waits ${F.applyDelay} min, pausing as much as unpausing. The admin can't be replaced, can narrow the adapters but never add one, and can never move funds.`);
  if (F.operator !== "test") add("warn", "The operator isn't the test wallet, so the dashboard can't fill orders or deploy for this vault.");
  if (customs().length > 0) add("info", "The dashboard can deploy only to the test lending pool; custom adapters need their own tooling.");
  if (!F.useTest && customs().length === 0) add("info", "No adapters: all capital stays in the reserve.");
  return out;
}

/** The request body for POST /api/vault/setup. */
function setupForm() {
  const pct = (v) => Math.round(num(v) * 100);
  const adapters = [
    ...(F.useTest ? [{ kind: "test", capAda: num(F.testCap) }] : []),
    ...customs().map(({ a }) => ({
      kind: "custom",
      adapterHash: a.adapterHash.trim().toLowerCase(),
      receiptPolicy: a.receiptPolicy.trim().toLowerCase(),
      receiptName: a.receiptName.trim().toLowerCase(),
      capAda: num(a.cap),
    })),
  ];
  return {
    sponsorLockAda: num(F.lock),
    minJuniorBps: pct(F.minJunior),
    juniorBonusBps: pct(F.bonus),
    minReserveBps: pct(F.reserve),
    adapters,
    maxDeployedEntries: num(F.maxDeployed),
    maturityMs: new Date(F.maturity).getTime(),
    admitDelayMs: Math.round(num(F.admitDelay) * 1000),
    juniorNoticeMs: Math.round(num(F.notice) * 60_000),
    maxValidityWidthMs: Math.round(num(F.window) * 1000),
    fillBatch: num(F.fillBatch),
    admin: F.admin === "test" ? { kind: "test", applyDelayMs: Math.round(num(F.applyDelay) * 60_000) } : { kind: "none" },
    operator: F.operator === "test" ? { kind: "test" } : { kind: F.operator, hash: F.operatorHash.trim().toLowerCase() },
    stakePool: F.stakePool.trim(),
  };
}

// ## Rendering

const err = (e, k) => (e[k] ? `<span class="err">${esc(e[k])}</span>` : "");

function knob({ id, label, param, unit, value, type = "number", why, e, wide = false }) {
  return `<div class="knob">
    <label for="${id}">${label}${param ? `<span class="mono">${param}</span>` : ""}</label>
    <div class="why">
      <div class="unit"><input id="${id}" data-f="${id}" type="${type}" ${type === "number" ? 'step="any" min="0"' : ""} value="${esc(value)}" class="${wide ? "wide" : ""}">${unit ? `<span class="muted">${unit}</span>` : ""}</div>
      ${err(e, id)}
      ${why}
    </div>
  </div>`;
}

function choice(id, value, options) {
  return `<div class="choice">${options
    .map(([v, text]) => `<button class="small ${value === v ? "on" : ""}" data-act="pick" data-f="${id}" data-v="${v}">${text}</button>`)
    .join("")}</div>`;
}

const p = (...lines) => lines.map((l) => `<p>${l}</p>`).join("");

function stepAsset() {
  return `<section class="panel"><h2>Asset</h2><p>What the vault holds and pays out.</p>
    <div class="knob"><label>Vault asset<span class="mono">asset</span></label><div class="why">
      <div class="choice"><button class="small on" disabled>ADA</button></div>
      ${p(
        "One vault holds one asset, fixed at creation. Every deposit, payout, reserve and position is counted in it.",
        "In an ADA vault the reserve and the queue are staked, and staking rewards are vault yield, booked by Harvest and split like any gain. The vault delegates its vote to Always Abstain, so no one directs its governance weight.",
        "This builder makes ADA vaults only.",
      )}
    </div></div></section>`;
}

function stepTranches(e) {
  return `<section class="panel"><h2>Tranches</h2><p>How losses and gains are shared between senior and junior.</p>
    ${knob({
      id: "lock", label: "Sponsor's first-loss lock", unit: "₳", value: F.lock, e,
      why: p(
        "Booked as junior value at Create, with no shares minted, and locked until Close. It is the vault's first buffer: losses take junior value first, and the sponsor's lock is part of it.",
        "Paid by the test wallet, the sponsor. Can be 0.",
      ),
    })}
    ${knob({
      id: "minJunior", label: "Minimum junior share", param: "min_junior_bps", unit: "% of total value", value: F.minJunior, e,
      why: p(
        "Until wind-down, a Fill that mints senior shares, and any junior payout, must leave junior at least this share of the vault. This keeps a loss buffer under the seniors.",
        "Higher protects seniors more, but caps senior deposits at what juniors can back, and can hold junior exits in the queue.",
      ),
    })}
    ${knob({
      id: "bonus", label: "Junior bonus", param: "junior_bonus_bps", unit: "% of senior yield", value: F.bonus, e,
      why: p(
        "Gains are split pro rata by value; then this share of the seniors' part moves to juniors, as pay for taking losses first. 0 means pure pro rata.",
        "It is a parameter of the yield script, so a different bonus means a different vault.",
      ),
    })}
  </section>`;
}

function stepCapital(e) {
  const t = S.status?.testAdapter;
  const pool = S.status?.pool;
  const rows = F.custom
    .map(
      (a, i) => `<div class="adrow">
        <div class="head"><strong>Custom adapter ${i + 1}</strong>${blank(a) ? `<span class="dim">Ignored while empty</span>` : ""}<button class="small danger" data-act="ad-del" data-i="${i}">Remove</button></div>
        <div class="fields">
          <label>Adapter script hash<input data-ad="${i}" data-k="adapterHash" value="${esc(a.adapterHash)}" spellcheck="false"></label>
          <label>Receipt policy id<input data-ad="${i}" data-k="receiptPolicy" value="${esc(a.receiptPolicy)}" spellcheck="false"></label>
          <label>Receipt asset name (hex)<input data-ad="${i}" data-k="receiptName" value="${esc(a.receiptName)}" spellcheck="false"></label>
          <label>Cap (₳)<input data-ad="${i}" data-k="cap" type="number" min="0" step="any" value="${esc(a.cap)}"></label>
        </div>
        ${err(e, `ad${i}`)}
      </div>`,
    )
    .join("");
  return `<section class="panel"><h2>Capital</h2><p>How much stays on hand, and where the rest may go.</p>
    ${knob({
      id: "reserve", label: "Reserve floor", param: "min_reserve_bps", unit: "% of total value", value: F.reserve, e,
      why: p(
        "Deploy must leave at least this share of the vault in the reserve. Withdrawals are paid from the reserve, so a higher floor means fewer recalls and less yield.",
        "When the reserve can't pay the head of the queue, anyone may Recall a position; deposits stop until the queue is paid.",
      ),
    })}
    <div class="knob"><label>Adapters<span class="mono">adapters</span></label><div class="why">
      ${p(
        "The protocols capital may be deployed to, each through an adapter script, a receipt token that represents the position, and a cap on principal. The list is fixed at creation: an admin can narrow it or lower caps, never add to it, so a compromised admin can't redirect funds.",
      )}
      <div class="adrow">
        <div class="head"><label class="toggle"><input type="checkbox" data-act="toggle-test" ${F.useTest ? "checked" : ""}> Test lending pool (${esc(netName())})</label>
          ${pool && !pool.launched ? `<span class="chip warn">not launched</span>` : ""}</div>
        ${F.useTest ? `<div class="fields"><label>Cap (₳)<input data-f="testCap" type="number" min="0" step="any" value="${esc(F.testCap)}"></label></div>${err(e, "testCap")}` : ""}
        <span class="dim">A fake lending protocol the test wallet controls, so a demo can earn or lose on demand. Never on mainnet.${t ? ` Adapter <span class="hash">${short(t.adapterHash)}</span>.` : ""}</span>
        ${poolMissing()
          ? poolLaunching()
            ? `<span class="muted">Launching the pool… (about a minute)</span>`
            : `<span class="bad">Not launched yet. Launch it, or untick it.</span>
               <div><button class="small" data-act="launch-pool" ${S.working ? "disabled" : ""}>Launch the test pool</button></div>`
          : ""}
      </div>
      ${rows}
      <button class="small" data-act="ad-add">Add an adapter</button>
      <p class="dim" style="margin-top:8px">Each needs a unique adapter hash and its own receipt token (a native token, not ADA). Its stake credential is registered during setup.</p>
    </div></div>
    ${knob({
      id: "maxDeployed", label: "Max positions at once", param: "max_deployed_entries", value: F.maxDeployed, e,
      why: p(
        "How many adapters may hold a position at the same time. It bounds the state UTxO's size, which Create funds for the worst case and which can't be topped up later.",
        "More positions spread risk but cost more min-UTxO ADA up front. 0 forbids deploying.",
      ),
    })}
  </section>`;
}

function stepTiming(e) {
  return `<section class="panel"><h2>Timing and queue</h2><p>When the vault ends, and how withdrawals move through the queue.</p>
    ${knob({
      id: "maturity", label: "Maturity", param: "maturity", type: "datetime-local", value: F.maturity, e,
      why: p(
        "After this, anyone may wind the vault down: deposits and deploys stop, positions are recalled, the sponsor's lock is released, and everyone is paid. Fill and Deploy are refused from maturity on.",
        "Mandatory: if the admin's Settings were closed, maturity is what still lets the vault end.",
      ),
    })}
    ${knob({
      id: "admitDelay", label: "Admit delay", param: "admit_delay", unit: "seconds", value: F.admitDelay, e,
      why: p(
        "No withdrawal is paid until it is this old. It gives each requester time to link their own request into the queue, so a keeper can't jump ahead by delaying others'. A request left unlinked longer may be overtaken.",
        "Every exit waits at least this long. Typically a few minutes.",
      ),
    })}
    ${knob({
      id: "notice", label: "Junior notice", param: "junior_notice", unit: "minutes", value: F.notice, e,
      why: p(
        "Before wind-down, a junior withdrawal can't be paid until this long after its request. Juniors who see a loss coming can't leave ahead of it if it is realised within the notice, which protects seniors.",
        "Requests can't be cancelled, so the notice can't be held open as a free option. Longer protects seniors more; it also slows junior exits.",
      ),
    })}
    ${knob({
      id: "window", label: "Max validity window", param: "max_validity_width", unit: "seconds", value: F.window, e,
      why: p(
        "The widest validity range accepted on Request, Fill, Deploy and Recall. A request's time is the end of its window, so a narrow window keeps the queue's order close to real time, and stops a stale lower bound from hiding payable entries.",
        `Too narrow, and transactions expire before a block takes them: ${netName()} blocks can be a minute or more apart.`,
      ),
    })}
    ${knob({
      id: "fillBatch", label: "Fill batch", param: "fill_batch", value: F.fillBatch, e,
      why: p(
        "When this many queue entries are ready, Fill and Recall must pay them, so deposits can't crowd out exits. It must be small enough that a gainful Recall still fits that many payouts in one transaction.",
        "3 is what the tests and the dashboard use; nothing larger has been benchmarked.",
      ),
    })}
  </section>`;
}

function stepGovernance(e) {
  const test = S.status?.testWallet;
  return `<section class="panel"><h2>Governance</h2><p>Who runs the vault, and who may change its settings.</p>
    <div class="knob"><label>Admin<span class="mono">settings</span></label><div class="why">
      ${choice("admin", F.admin, [["none", "No admin"], ["test", "Test wallet's key"]])}
      ${p(
        "An admin can pause deposits and deploys (never exits), narrow the adapters, trigger wind-down before maturity, and change the stake pool and operator. Every change is proposed, waits the apply delay, then applies. The admin never touches funds.",
        "Without an admin, the operator, stake pool and adapters set here apply for the vault's life, and maturity is the only way to wind down.",
        "The admin is a Settings instance from the contracts-library; it can't be replaced later. Here its key is the test wallet's, which launches it first.",
      )}
    </div></div>
    ${F.admin === "test" ? knob({
      id: "applyDelay", label: "Apply delay", unit: "minutes", value: F.applyDelay, e,
      why: p(
        "How long each change waits before it can apply, so depositors can see it coming and leave. It is symmetric: pausing deposits waits as long as unpausing. Pausing never affects exits.",
      ),
    }) : ""}
    <div class="knob"><label>Operator<span class="mono">operator</span></label><div class="why">
      ${choice("operator", F.operator, [["test", "Test wallet"], ["key", "Other key"], ["script", "Script"]])}
      ${F.operator !== "test" ? `<div class="unit" style="margin-top:8px"><input data-f="operatorHash" class="wide" placeholder="${F.operator === "key" ? "payment key hash" : "script hash"} (56 hex)" value="${esc(F.operatorHash)}" spellcheck="false"></div>${err(e, "operatorHash")}` : ""}
      ${p(
        "Fills deposit orders and deploys capital. It decides when deposits are priced and is trusted not to time its own deposits around yield; exits never depend on it.",
        `With an admin, the admin can replace it.${test ? ` The test wallet's key: <span class="hash">${short(test.keyHash)}</span>.` : ""}`,
      )}
    </div></div>
    ${knob({
      id: "stakePool", label: "Stake pool", param: "stake_pool", type: "text", value: F.stakePool, e, wide: true,
      why: p(
        "The pool the reserve and queue delegate to; rewards are vault yield. Without an admin it can't change, and a retired pool stops rewards (principal is unaffected).",
        `Leave blank to use the server's default (DEMO_STAKE_POOL, or the first registered ${netName()} pool).`,
      ),
    })}
  </section>`;
}

function stepReview(e) {
  const bad = Object.keys(e).length > 0;
  const t = S.status;
  const exists = t?.vault && t.vault.phase !== "failed";
  const adapters = [
    ...(F.useTest ? [`Test lending pool, cap ${Number(F.testCap).toLocaleString("en-US")} ₳`] : []),
    ...customs().map(({ a }) => `<span class="hash">${short(a.adapterHash.trim())}</span>, cap ${Number(a.cap).toLocaleString("en-US")} ₳`),
  ];
  const dd = (k, v) => `<dt>${k}</dt><dd>${v}</dd>`;
  const ns = notes();
  return `<section class="panel"><h2>Review</h2><p>Everything below is fixed at creation, except what an admin may change.</p>
    <dl class="review">
      <h3>Tranches</h3>
      ${dd("Asset", "ADA")}
      ${dd("Sponsor lock", `${esc(F.lock)} ₳, paid by the test wallet`)}
      ${dd("Minimum junior share", `${esc(F.minJunior)}%`)}
      ${dd("Junior bonus", `${esc(F.bonus)}% of senior yield`)}
      <h3>Capital</h3>
      ${dd("Reserve floor", `${esc(F.reserve)}%`)}
      ${dd("Adapters", adapters.length ? adapters.join("<br>") : "none")}
      ${dd("Max positions", esc(F.maxDeployed))}
      <h3>Timing and queue</h3>
      ${dd("Maturity", esc(new Date(F.maturity).toLocaleString()))}
      ${dd("Admit delay", `${esc(F.admitDelay)} s`)}
      ${dd("Junior notice", `${esc(F.notice)} min`)}
      ${dd("Max validity window", `${esc(F.window)} s`)}
      ${dd("Fill batch", esc(F.fillBatch))}
      <h3>Governance</h3>
      ${dd("Admin", F.admin === "test" ? `Test wallet's key, apply delay ${esc(F.applyDelay)} min` : "none")}
      ${dd("Operator", F.operator === "test" ? "Test wallet" : `${F.operator} <span class="hash">${esc(F.operatorHash.trim())}</span>`)}
      ${dd("Stake pool", F.stakePool.trim() ? `<span class="hash">${esc(F.stakePool.trim())}</span>` : "server default")}
    </dl>
    <h2 style="margin-top:18px">Before you create it</h2>
    <ul class="notes">${ns.map((n) => `<li class="${n.level}">${esc(n.text)}</li>`).join("")}</ul>
    ${bad ? `<p class="bad">Fix the steps marked in red first.</p>` : ""}
    ${exists ? `<p class="bad">A fund already exists (${esc(t.vault.phase)}). The demo keeps one fund at a time.
      <button class="small danger" data-act="reset">Forget it</button></p>` : ""}
    <p class="dim">The test wallet ${F.admin === "test" ? "launches the Settings, then " : ""}publishes the contracts (about 5 transactions), registers them, and creates the vault. Each step waits for the chain.</p>
    <button class="primary" data-act="create" ${bad || exists || S.working ? "disabled" : ""}>Create vault on ${esc(netName())}</button>
  </section>`;
}

const SETUP_STEPS = ["Launch Settings", "Publish contracts", "Register contracts", "Create vault", "Fund setup stopped"];

function renderProgress(st) {
  const v = st.vault;
  const log = st.log.filter((e) => SETUP_STEPS.includes(e.action)).reverse();
  const chip = (s) =>
    s === "confirmed" ? `<span class="chip ok">done</span>` : s === "failed" ? `<span class="chip fail">failed</span>` : `<span class="chip warn">pending</span>`;
  const head =
    v.phase === "live"
      ? `<h2>The vault is live</h2><p>Created ${txLink(v.createTx)}. Run it from the <a href="/">dashboard</a>.</p>`
      : v.phase === "failed"
        ? `<h2>Setup stopped</h2><p>See the failed step below. Resume picks up where it stopped.</p>`
        : `<h2>Creating the vault</h2><p>The test wallet is working through the steps; each waits for the chain (about 20–60 s).</p>`;
  return `<section class="panel">${head}
    <ul class="steps">${log.map((e) => `<li>${chip(e.status)} ${esc(e.action)} <span class="muted">${esc(e.detail ?? "")}</span> ${txLink(e.txHash)}${e.error ? `<div class="bad mono">${esc(e.error)}</div>` : ""}</li>`).join("")}</ul>
    ${v.phase === "failed" ? `<button class="primary" data-act="resume" ${S.working ? "disabled" : ""}>Resume</button>` : ""}
    ${v.phase === "live" ? `<button data-act="again">Build another</button>` : ""}
    <button class="small danger" data-act="reset" style="margin-left:8px">${v.phase === "live" ? "Forget this fund" : "Start over"}</button>
  </section>`;
}

function renderWalletBar(st) {
  const w = st?.testWallet;
  $("#wallet").innerHTML = w
    ? `<span class="muted">Test wallet</span> ${addrLink(w.address)} <strong class="num">${ada(w.lovelace, 0)}</strong>`
    : "";
}

function render() {
  const st = S.status;
  renderWalletBar(st);
  if (!st) return;
  const chip = $("#network");
  if (chip && st.network) chip.textContent = st.network;
  const focused = document.activeElement;
  const fKey = focused?.dataset?.f ?? (focused?.dataset?.ad !== undefined ? `ad${focused.dataset.ad}.${focused.dataset.k}` : null);
  const caret = focused?.selectionStart ?? null;

  const v = st.vault;
  let html = "";
  if (S.working) html += `<p class="muted">⏳ ${esc(S.working)}…</p>`;
  if (v && (S.watching || v.phase === "publishing" || v.phase === "ready")) {
    html += renderProgress(st);
  } else {
    const e = errors();
    const body = [stepAsset, stepTranches, stepCapital, stepTiming, stepGovernance, stepReview][S.step](e);
    html += `<div class="builder">
      <ol class="stepnav">${STEPS.map(
        (name, i) => `<li><button data-act="go" data-i="${i}" class="${i === S.step ? "on" : ""}"><span class="n">${i + 1}</span>${name}${stepHasErrors(i, e) ? `<span class="chip fail">fix</span>` : ""}</button></li>`,
      ).join("")}</ol>
      <div>${body}
        <div class="navbar">
          ${S.step > 0 ? `<button data-act="go" data-i="${S.step - 1}">Back</button>` : "<span></span>"}
          ${S.step < STEPS.length - 1 ? `<button class="primary" data-act="go" data-i="${S.step + 1}">Next: ${STEPS[S.step + 1]}</button>` : ""}
        </div>
      </div>
    </div>`;
  }
  $("#app").innerHTML = html;
  if (fKey) {
    const el = fKey.startsWith("ad") && fKey.includes(".")
      ? document.querySelector(`[data-ad="${fKey.slice(2, fKey.indexOf("."))}"][data-k="${fKey.slice(fKey.indexOf(".") + 1)}"]`)
      : document.querySelector(`[data-f="${fKey}"]`);
    if (el) {
      el.focus();
      try { if (caret !== null) el.setSelectionRange(caret, caret); } catch { /* number and date inputs */ }
    }
  }
}

// ## Events

async function refresh() {
  try {
    S.status = await api("status");
  } catch (error) {
    if (!S.status) $("#app").innerHTML = `<p class="pad bad">Can't reach the demo server: ${esc(error.message)}</p>`;
  }
  render();
}

async function run(label, fn) {
  if (S.working) return;
  S.working = label;
  render();
  try {
    await fn();
  } catch (error) {
    toast(`${label} failed: ${error.message ?? error}`, true);
  } finally {
    S.working = null;
    await refresh();
  }
}

document.addEventListener("input", (e) => {
  const t = e.target;
  if (t.dataset.f) F[t.dataset.f] = t.value;
  else if (t.dataset.ad !== undefined) F.custom[Number(t.dataset.ad)][t.dataset.k] = t.value;
});
// Errors and notes update when a field is left, not on every key.
document.addEventListener("change", (e) => {
  if (e.target.dataset.f || e.target.dataset.ad !== undefined) render();
});

document.addEventListener("click", (e) => {
  const b = e.target.closest("[data-act]");
  if (!b || b.disabled) return;
  switch (b.dataset.act) {
    case "go":
      S.step = Number(b.dataset.i);
      window.scrollTo(0, 0);
      return render();
    case "pick":
      F[b.dataset.f] = b.dataset.v;
      return render();
    case "toggle-test":
      F.useTest = b.checked;
      return render();
    case "ad-add": {
      F.custom.push({ adapterHash: "", receiptPolicy: "", receiptName: "", cap: "" });
      render();
      const first = document.querySelector(`[data-ad="${F.custom.length - 1}"][data-k="adapterHash"]`);
      first?.scrollIntoView({ block: "center" });
      first?.focus();
      return;
    }
    case "launch-pool":
      return run("Launch test pool", async () => {
        await api("operator/launch-pool", {});
        toast("Launching the test pool. It's usable once the chain confirms it.");
      });
    case "ad-del":
      F.custom.splice(Number(b.dataset.i), 1);
      return render();
    case "create":
      return run("Create vault", async () => {
        await api("vault/setup", { form: setupForm() });
        S.watching = true;
        toast("Setup started. The test wallet is publishing the contracts.");
      });
    case "resume":
      return run("Resume setup", () => api("vault/resume", {}));
    case "again":
      S.watching = false;
      S.step = 0;
      return render();
    case "reset":
      if (!confirm("Forget this fund in the demo? Its contracts stay on chain.")) return;
      return run("Reset", async () => {
        await api("vault/reset", {});
        S.watching = false;
      });
  }
});

await refresh();
// A setup in progress (or just finished) opens on its progress.
if (S.status?.vault && S.status.vault.phase !== "live") S.watching = true;
render();
setInterval(() => {
  // Don't redraw while someone is typing.
  if (!document.activeElement?.matches?.("input")) refresh();
}, 6000);
