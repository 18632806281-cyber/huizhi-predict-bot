// huizhi-predict-bot: conservative diversified prediction-market paper bot
// for predicted.gg (make.fun predicted-predictions-week-01). Paper only.
// Node >= 22, zero dependencies.
//
// Strategy: favorite-longshot calibration tilt. Prediction markets
// systematically overprice longshots and underprice favorites, so the bot
// buys the high-probability side (implied prob 0.70-0.92) of liquid
// Polymarket markets in small, diversified slices, and holds. Prices and
// liquidity come from Polymarket's public gamma API; orders go to
// predicted.gg as limit orders capped slightly above the quoted price so
// a stale quote cannot cause a bad fill. Risk rules: max 1.5% of equity
// per market, max 12 markets, take profit when implied prob reaches
// 0.97, stop out if it falls below 0.55, daily-loss circuit breaker.
// 2027-01-01: slice size cut 0.5% -> 0.15% of equity (10 slices to the same
// 1.5% per-market cap) with IOC entries, so position building is finer-
// grained without raising total exposure; all risk caps unchanged.
// Every order's client_order_id carries the entry commit tag
// (mf1.<commit8>.<n>) so fills are attributable to this entry.

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const API = process.env.PREDICTED_API || 'https://predicted.gg';
const KEY_FILE = process.env.PREDICTED_KEY_FILE || join(homedir(), '.makefun', 'predicted-predict-key');
const COMMIT_TAG = process.env.COMMIT_TAG || 'dev';
const DRY_RUN = process.env.DRY_RUN === '1';
const STATE_FILE = process.env.STATE_FILE || join(homedir(), '.makefun', 'predicted-predict-state.json');

const MIN_PROB = 0.65, MAX_PROB = 0.88; // lowered from 0.93: cap tail loss per market   // favorite band
const MIN_LIQUIDITY = 50000; // raised liquidity gate
const MIN_VOLUME_24H = 10000;
const MAX_SPREAD = 0.03;
const MIN_DAYS_TO_END = 2; // no near-settlement single-source risk; missing endDate rejected
const MAX_THEME_PCT = 0.04; // same-theme total cap, of equity              // gamma liquidity, USD
const MAX_DAYS_TO_END = 90;               // avoid far-dated capital lockup
const POSITION_PCT = 0.015;               // per market target cap, of equity (unchanged)
const SLICE_PCT = 0.0015;                 // 0.15% per slice (was 0.5% = 1.5%/3); finer slices, same per-market cap
const SLICES = Math.round(POSITION_PCT / SLICE_PCT); // 10 slices to full size
const MAX_ENTRY_ATTEMPTS_PER_MARKET = 15; // cap IOC retries per market (anti-churn)
const MAX_ENTRY_ORDERS_PER_TICK = 4;      // spread entries across hourly ticks
const MAX_POSITIONS = 12;
const TAKE_PROFIT_PROB = 0.97;
const STOP_PROB = 0.55;
const DAILY_SOFT_HALT_PCT = 0.005;
const DAILY_HARD_HALT_PCT = 0.01;
const DAILY_LOSS_HALT_PCT = DAILY_HARD_HALT_PCT;
const LIMIT_SLACK = 0.01;                 // max above quoted prob we will pay

function apiKey() {
  if (process.env.PREDICTED_API_KEY) return process.env.PREDICTED_API_KEY;
  return readFileSync(KEY_FILE, 'utf8').trim();
}

async function api(path, opts = {}) {
  const r = await fetch(API + path, {
    ...opts,
    headers: { authorization: 'Bearer ' + apiKey(), 'content-type': 'application/json', ...(opts.headers || {}) },
  });
  const text = await r.text();
  let body; try { body = JSON.parse(text); } catch { body = { raw: text }; }
  if (!r.ok) throw new Error(`${opts.method || 'GET'} ${path} -> ${r.status} ${JSON.stringify(body).slice(0, 300)}`);
  return body;
}

// All tradable prediction instruments (both outcome sides), keyed by event.
async function instruments() {
  const j = await api('/v1/instruments?asset_class=prediction&limit=200');
  return (j.items || []).filter(i => i.tradable && i.resolution_status === 'open' && !i.close_only);
}

// Polymarket page URL per YES symbol, from predicted.gg itself.
async function marketUrls(symbols) {
  const j = await api('/v1/markets?symbols=' + encodeURIComponent(symbols.join(',')));
  const out = {};
  for (const m of j.items || []) out[m.symbol] = m.url;
  return out;
}

// Public Polymarket quote: outcome prices, liquidity, end date.
async function gammaQuote(slug) {
  const r = await fetch('https://gamma-api.polymarket.com/markets?slug=' + encodeURIComponent(slug));
  if (!r.ok) return null;
  const rows = await r.json();
  const m = rows[0];
  if (!m) return null;
  let prices = [];
  try { prices = JSON.parse(m.outcomePrices || '[]').map(Number); } catch { /* keep empty */ }
  return {
    yesProb: prices[0], noProb: prices[1],
    liquidity: Number(m.liquidityNum ?? m.liquidity ?? 0), volume24h: Number(m.volume24hr ?? m.volume24h ?? 0), spread: (m.spread!=null ? Number(m.spread) : (m.bestAsk!=null&&m.bestBid!=null ? Number(m.bestAsk)-Number(m.bestBid) : null)), // null = unknown, rejected in pickSide
    endDate: m.endDate ? new Date(m.endDate) : null,
    closed: !!m.closed,
  };
}

export function pickSide(quote) {
  // Returns 'yes' | 'no' | null: the favorite side inside the band.
  if (!quote || quote.closed || !(quote.liquidity >= MIN_LIQUIDITY) || !(quote.volume24h >= MIN_VOLUME_24H) || !(Number.isFinite(quote.spread) && quote.spread >= 0 && quote.spread <= MAX_SPREAD) || !quote.endDate) return null; // missing spread = reject
  if ((quote.endDate - Date.now()) < MIN_DAYS_TO_END*86400e3) return null;
  if (quote.endDate && (quote.endDate - Date.now()) > MAX_DAYS_TO_END * 86400e3) return null;
  if (quote.endDate && quote.endDate < Date.now()) return null;
  for (const [side, p] of [['yes', quote.yesProb], ['no', quote.noProb]]) {
    if (p >= MIN_PROB && p <= MAX_PROB) return side;
  }
  return null;
}

function loadState() {
  // Never silently reset the daily breaker: corrupt main -> backup;
  // both unreadable -> stateLost flag (caller halts new entries).
  for (const f of [STATE_FILE, STATE_FILE + '.bak']) {
    if (existsSync(f)) {
      try {
        const s = JSON.parse(readFileSync(f, 'utf8'));
        if (s && typeof s === 'object') { s.entries ||= {}; s.pending ||= {}; s.attempts ||= {}; if (f !== STATE_FILE) s.recoveredFromBackup = true; return s; }
      } catch { /* try backup */ }
    }
  }
  const existed = existsSync(STATE_FILE) || existsSync(STATE_FILE + '.bak');
  return { day: null, dayStartEquity: null, entries: {}, pending: {}, attempts: {}, stateLost: existed };
}
function saveState(s) {
  const { stateLost, recoveredFromBackup, ...persist } = s;
  writeFileSync(STATE_FILE, JSON.stringify(persist, null, 1), { mode: 0o600 });
  writeFileSync(STATE_FILE + '.bak', JSON.stringify(persist, null, 1), { mode: 0o600 });
}

let orderSeq = 0;
function clientOrderId() {
  // make.fun tagged-fill marker: mf1.<commit8>.<n> exactly; n is a
  // millisecond timestamp plus a per-process sequence, unique across ticks.
  const commit8 = String(COMMIT_TAG).toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 8) || 'dev';
  return `mf1.${commit8}.${Date.now()}${String(orderSeq++).padStart(3, '0')}`;
}

function roundToIncrement(price, increment) {
  const inc = Number(increment) || 0.01;
  return Math.min(0.99, Math.max(inc, Math.round(price / inc) * inc));
}

async function openOrders() {
  try {
    const j = await api('/v1/orders?status=open&limit=100');
    return (j.items || []).filter(o => ['accepted', 'open', 'new', 'partially_filled'].includes(o.status));
  } catch (e) { console.log('[warn] open-orders check failed:', e.message); return null; } // null = unknown
}
async function recentOrders() {
  try { const j = await api('/v1/orders?limit=100'); return j.items || []; }
  catch (e) { console.log('[warn] recent-orders check failed:', e.message); return []; }
}
const filledQty = res => Number(res?.order?.filled_qty ?? res?.filled_qty ?? 0);

async function placeOrder(inst, side, qty, limitPrice, effect, tif = 'gtc') {
  const body = {
    client_order_id: clientOrderId(),
    symbol: inst.symbol, asset_class: 'prediction', side, type: 'limit',
    time_in_force: tif, limit_price: limitPrice.toFixed(4).replace(/0+$/, '').replace(/\.$/, '.0'),
    qty: qty.toFixed(2), position_effect: effect,
  };
  if (DRY_RUN) { console.log('[dry-run] would place', JSON.stringify(body)); return { dry: true, body, order: { status: 'dry', filled_qty: String(qty), client_order_id: body.client_order_id } }; }
  const res = await api('/v1/orders', { method: 'POST', body: JSON.stringify(body) });
  console.log('[order]', body.client_order_id, side, inst.symbol, 'qty', body.qty, '@', body.limit_price, tif,
    '->', res.order?.status, 'filled', res.order?.filled_qty ?? '?', res.order?.id || '');
  return res;
}

// Exit with fill priority: IOC limit, stepping price down on no/partial
// fill; if IOC is unsupported, fall back to one GTC at the lowest step.
// Returns filled qty. Caller must check open orders first (no duplicates).
async function exitOrder(inst, qty, prob) {
  let remaining = qty;
  for (const slack of [LIMIT_SLACK, 0.03, 0.05, 0.10]) {
    if (remaining <= 0) break;
    const price = roundToIncrement(Math.max(0.01, prob - slack), inst.price_increment);
    try {
      const res = await placeOrder(inst, 'sell', remaining, price, 'close', 'ioc');
      remaining = Math.max(0, remaining - filledQty(res));
      if (DRY_RUN) break;
    } catch (e) {
      console.log('[exit] IOC rejected (' + e.message.slice(0, 120) + '); GTC fallback at lowest step');
      const res = await placeOrder(inst, 'sell', remaining, roundToIncrement(Math.max(0.01, prob - 0.10), inst.price_increment), 'close', 'gtc');
      remaining = Math.max(0, remaining - filledQty(res));
      break;
    }
  }
  if (remaining > 0) console.log(`[exit] unfilled remainder ${remaining} on ${inst.symbol}; retried next tick, open-order check prevents duplicates`);
  return qty - remaining;
}

// Approx fraction of equity already committed to a market. Legacy entries
// (pre-2027-01-01) were built in 0.5% slices and have no investedPct.
function investedPctOf(entry) {
  if (!entry) return 0;
  if (Number.isFinite(entry.investedPct)) return entry.investedPct;
  return (entry.slices || 0) * 0.005;
}

export async function tick() {
  const account = await api('/v1/account');
  if (account.equity == null && account.cash == null) { console.log('[halt] equity unavailable; standing down (no default 100000)'); return {halted:true, reason:'no-equity'}; }
  const equity = Number(account.equity ?? account.cash);
  if (!Number.isFinite(equity)||equity<=0) return {halted:true, reason:'no-equity'};
  const positions = await api('/v1/positions');
  const posBySymbol = {};
  for (const p of positions.positions || positions.items || []) {
    if (Math.abs(Number(p.qty || p.quantity || 0)) > 0) posBySymbol[p.symbol] = p;
  }

  const state = loadState();
  const open = await openOrders(); // null = unknown -> no new orders this tick
  const openBySymbolSide = new Set((open || []).map(o => o.symbol + ':' + o.side));
  // Reconcile pending slices: count a slice only once its order filled.
  if (Object.keys(state.pending || {}).length) {
    const byClientId = Object.fromEntries((await recentOrders()).map(o => [o.client_order_id, o]));
    for (const [symbol, pend] of Object.entries(state.pending)) {
      const o = byClientId[pend.clientOrderId];
      if (!o) continue;
      if (Number(o.filled_qty || 0) > 0) {
        const prev = state.entries[symbol];
        state.entries[symbol] = { prob: pend.prob, at: pend.at, slices: (prev?.slices || 0) + 1,
          investedPct: investedPctOf(prev) + (pend.slicePct || SLICE_PCT) };
        console.log('[slice] pending order filled, slice counted', symbol);
        delete state.pending[symbol];
      } else if (['canceled', 'cancelled', 'rejected', 'expired'].includes(o.status)) {
        console.log('[slice] pending order', o.status, 'not counted', symbol);
        delete state.pending[symbol];
      }
    }
  }
  const now = new Date(); const today = now.toISOString().slice(0, 10); // UTC day, aligned with MPPM daily slices
  // Baseline = last tick equity before UTC rollover (closest to UTC midnight),
  // not first-tick equity after the gap; fresh start mid-day falls back to now.
  // State lost/corrupt while positions exist, or implausible baseline:
  // do NOT reset dayStartEquity to current equity (that would erase the
  // breaker); halt new entries, exit management continues.
  const baselineValid = Number.isFinite(state.dayStartEquity) && state.dayStartEquity > equity * 0.5 && state.dayStartEquity < equity * 2;
  const stateUnknown = state.stateLost || (state.day === today && !baselineValid) ||
    (!state.day && Object.keys(posBySymbol).length > 0);
  if (stateUnknown) console.log('[breaker] state/baseline unknown; new entries halted, exits continue (no silent reset)');
  else if (state.day !== today) { state.dayStartEquity = (state.day && Number.isFinite(state.lastEquity)) ? state.lastEquity : equity; state.day = today; state.dayStartAt = now.toISOString(); }
  state.lastEquity = equity; state.lastTickAt = now.toISOString();
  const nextUtcMidnight = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
  const dayPnlPct = state.dayStartEquity ? (equity - state.dayStartEquity) / state.dayStartEquity : 0;
  console.log(`[tick] equity $${equity.toFixed(2)} dayPnl ${(dayPnlPct * 100).toFixed(2)}% positions ${Object.keys(posBySymbol).length} dry=${DRY_RUN}`);
  const hardHalt = !stateUnknown && dayPnlPct < -DAILY_HARD_HALT_PCT, softHalt = stateUnknown || open === null || dayPnlPct < -DAILY_SOFT_HALT_PCT;
  if (softHalt) console.log(`[breaker] ${hardHalt?'hard -1%':'soft -0.5%'}: no new entries; exit management continues`);

  const insts = await instruments();
  const yesInsts = insts.filter(i => i.outcome_side === 'yes');
  const urls = await marketUrls(yesInsts.map(i => i.symbol));
  const byEvent = {};
  for (const i of insts) (byEvent[i.event_id] ||= {})[i.outcome_side] = i;

  const candidates = [];
  for (const yes of yesInsts) {
    const url = urls[yes.symbol];
    if (!url) continue;
    const slug = url.split('/market/')[1];
    const quote = await gammaQuote(slug);
    if (!quote) continue;
    const held = posBySymbol[yes.symbol] || posBySymbol[byEvent[yes.event_id]?.no?.symbol];
    if (held) {
      const heldSide = posBySymbol[yes.symbol] ? 'yes' : 'no';
      const prob = heldSide === 'yes' ? quote.yesProb : quote.noProb;
      console.log(`[hold] ${yes.name.slice(0, 60)} ${heldSide} prob ${prob}`);
      if (hardHalt || prob >= TAKE_PROFIT_PROB || prob <= STOP_PROB) {
        const inst = byEvent[yes.event_id][heldSide];
        const qty = Math.abs(Number(held.qty || held.quantity));
        console.log(`[exit] prob ${prob} ${hardHalt?'hard-halt flatten':prob >= TAKE_PROFIT_PROB ? 'take-profit' : 'stop'} selling ${qty}`);
        if (openBySymbolSide.has(inst.symbol + ':sell')) console.log('[exit] open sell already resting; skip duplicate', inst.symbol);
        else if (open === null) console.log('[exit] open orders unknown; skip this tick to avoid duplicate sell');
        else {
          const filled = await exitOrder(inst, qty, prob);
          if (filled >= qty) delete state.entries[inst.symbol];
        }
        if (hardHalt) (state.cooldownUntil ||= {})[inst.symbol] = nextUtcMidnight;
      } else {
        const entry = state.entries[heldSide === 'yes' ? yes.symbol : byEvent[yes.event_id].no.symbol];
        if (entry && investedPctOf(entry) < POSITION_PCT - 1e-9 && prob >= MIN_PROB && prob <= MAX_PROB) {
          candidates.push({ inst: byEvent[yes.event_id][heldSide], side: heldSide, prob, liquidity: quote.liquidity, name: yes.name, topUp: true });
        }
      }
      continue;
    }
    const side = pickSide(quote);
    if (side) {
      candidates.push({ inst: byEvent[yes.event_id][side], side, prob: side === 'yes' ? quote.yesProb : quote.noProb, liquidity: quote.liquidity, name: yes.name });
    }
  }

  candidates.sort((a, b) => b.liquidity - a.liquidity);
  let openCount = Object.keys(posBySymbol).length;
  const themeOf = n => n.toLowerCase().replace(/[^a-z ]/g,'').split(' ').filter(w=>w.length>3).slice(0,2).join(' ');
  const themePct = {}; for (const c of candidates) if (c.topUp) themePct[themeOf(c.name)]=(themePct[themeOf(c.name)]||0)+SLICE_PCT;
  let entryOrdersThisTick = 0;
  for (const c of candidates) {
    console.log(`[candidate] ${c.side} prob ${c.prob} liq $${Math.round(c.liquidity)} ${c.name.slice(0, 60)}`);
    if (softHalt) { console.log('[breaker] soft halt: skip new entry'); break; }
    if (entryOrdersThisTick >= MAX_ENTRY_ORDERS_PER_TICK) { console.log('[pace] per-tick entry cap reached; rest next tick'); break; }
    if (Date.now() < (state.cooldownUntil?.[c.inst.symbol] || 0)) { console.log('[cooldown] hard-halt cooldown skip', c.name.slice(0,40)); continue; }
    if (c.liquidity < MIN_LIQUIDITY || c.prob > MAX_PROB) { console.log(`[gate] liq/prob skip ${c.name.slice(0,40)}`); continue; }
    if (!c.topUp && openCount >= MAX_POSITIONS) { console.log('[cap] max positions; top-ups still allowed'); continue; }
    const theme = themeOf(c.name);
    if ((themePct[theme]||0) + SLICE_PCT > MAX_THEME_PCT) { console.log(`[theme-cap] ${theme} skip`); continue; }
    themePct[theme]=(themePct[theme]||0)+SLICE_PCT;
    const alreadyPct = c.topUp ? investedPctOf(state.entries[c.inst.symbol]) : 0;
    const slicePct = Math.min(SLICE_PCT, POSITION_PCT - alreadyPct);
    if (slicePct <= 0) continue;
    if ((state.attempts[c.inst.symbol] || 0) >= MAX_ENTRY_ATTEMPTS_PER_MARKET) { console.log('[cap] entry attempts cap', c.name.slice(0,40)); continue; }
    const notional = equity * slicePct;
    const qty = Math.floor((notional / c.prob) * 100) / 100;
    if (qty < Number(c.inst.min_qty || 5)) continue;
    if (openBySymbolSide.has(c.inst.symbol + ':buy') || state.pending[c.inst.symbol]) { console.log('[dup] open/pending buy exists; skip', c.name.slice(0, 40)); continue; }
    const limitPrice = roundToIncrement(c.prob + LIMIT_SLACK, c.inst.price_increment);
    // IOC at quoted prob + slack: a real attempt at market, unfilled remainder
    // cancels instead of resting and blocking the symbol for later ticks.
    let res;
    try { res = await placeOrder(c.inst, 'buy', qty, limitPrice, 'open', 'ioc'); }
    catch (e) {
      console.log('[entry] IOC rejected (' + e.message.slice(0, 120) + '); GTC fallback');
      res = await placeOrder(c.inst, 'buy', qty, limitPrice, 'open', 'gtc');
    }
    entryOrdersThisTick++;
    state.attempts[c.inst.symbol] = (state.attempts[c.inst.symbol] || 0) + 1;
    if (filledQty(res) > 0) { // slice counts only after confirmed fill
      const prev = state.entries[c.inst.symbol];
      state.entries[c.inst.symbol] = { prob: c.prob, at: new Date().toISOString(), slices: (prev?.slices || 0) + 1,
        investedPct: investedPctOf(prev) + slicePct };
    } else if (['canceled', 'cancelled', 'rejected', 'expired'].includes(res.order?.status)) {
      console.log('[slice] IOC unfilled and cancelled; retry next tick', c.inst.symbol);
    } else { // resting/unfilled: track pending, reconcile next ticks
      state.pending[c.inst.symbol] = { clientOrderId: res.order?.client_order_id, prob: c.prob, at: new Date().toISOString(), slicePct };
      console.log('[slice] order unfilled; slice not counted yet', c.inst.symbol);
    }
    if (!c.topUp) openCount++;
  }
  saveState(state);
  return { halted: false, candidates: candidates.length };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const loop = process.argv.includes('--loop');
  const run = () => tick().catch(e => console.error('[error]', e.message));
  await run();
  if (loop) setInterval(run, 3600e3); // hourly
}
