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
// Every order's client_order_id carries the entry commit tag
// (hz1:<commit>:...) so fills are attributable to this entry.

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
const POSITION_PCT = 0.015;               // per market target, of equity
const SLICES = 3;                         // build each position in hourly slices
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
    liquidity: Number(m.liquidityNum ?? m.liquidity ?? 0), volume24h: Number(m.volume24hr ?? m.volume24h ?? 0), spread: Number(m.spread ?? (m.bestAsk!=null&&m.bestBid!=null?m.bestAsk-m.bestBid:0)),
    endDate: m.endDate ? new Date(m.endDate) : null,
    closed: !!m.closed,
  };
}

export function pickSide(quote) {
  // Returns 'yes' | 'no' | null: the favorite side inside the band.
  if (!quote || quote.closed || !(quote.liquidity >= MIN_LIQUIDITY) || !(quote.volume24h >= MIN_VOLUME_24H) || (quote.spread && quote.spread > MAX_SPREAD) || !quote.endDate) return null;
  if ((quote.endDate - Date.now()) < MIN_DAYS_TO_END*86400e3) return null;
  if (quote.endDate && (quote.endDate - Date.now()) > MAX_DAYS_TO_END * 86400e3) return null;
  if (quote.endDate && quote.endDate < Date.now()) return null;
  for (const [side, p] of [['yes', quote.yesProb], ['no', quote.noProb]]) {
    if (p >= MIN_PROB && p <= MAX_PROB) return side;
  }
  return null;
}

function loadState() {
  if (existsSync(STATE_FILE)) { try { return JSON.parse(readFileSync(STATE_FILE, 'utf8')); } catch { /* fresh */ } }
  return { day: null, dayStartEquity: null, entries: {} };
}
function saveState(s) { writeFileSync(STATE_FILE, JSON.stringify(s, null, 1), { mode: 0o600 }); }

let orderSeq = 0;
function clientOrderId(symbol, side) {
  const tag = symbol.split('_')[0].slice(0, 12);
  return `hz1:${COMMIT_TAG}:${tag}:${side}:${Date.now().toString(36)}${(orderSeq++).toString(36)}`.slice(0, 64);
}

function roundToIncrement(price, increment) {
  const inc = Number(increment) || 0.01;
  return Math.min(0.99, Math.max(inc, Math.round(price / inc) * inc));
}

async function placeOrder(inst, side, qty, limitPrice, effect) {
  const body = {
    client_order_id: clientOrderId(inst.symbol, side),
    symbol: inst.symbol, asset_class: 'prediction', side, type: 'limit',
    time_in_force: 'gtc', limit_price: limitPrice.toFixed(4).replace(/0+$/, '').replace(/\.$/, '.0'),
    qty: qty.toFixed(2), position_effect: effect,
  };
  if (DRY_RUN) { console.log('[dry-run] would place', JSON.stringify(body)); return { dry: true, body }; }
  const res = await api('/v1/orders', { method: 'POST', body: JSON.stringify(body) });
  console.log('[order]', body.client_order_id, side, inst.symbol, 'qty', body.qty, '@', body.limit_price,
    '->', res.order?.status, res.order?.id || '');
  return res;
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
  const today = new Date().toISOString().slice(0, 10); // UTC day, aligned with MPPM daily slices
  if (state.day !== today) { state.day = today; state.dayStartEquity = equity; }
  const dayPnlPct = state.dayStartEquity ? (equity - state.dayStartEquity) / state.dayStartEquity : 0;
  console.log(`[tick] equity $${equity.toFixed(2)} dayPnl ${(dayPnlPct * 100).toFixed(2)}% positions ${Object.keys(posBySymbol).length} dry=${DRY_RUN}`);
  const hardHalt = dayPnlPct < -DAILY_HARD_HALT_PCT, softHalt = dayPnlPct < -DAILY_SOFT_HALT_PCT;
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
        const sellPrice = roundToIncrement(Math.max(0.01, prob - LIMIT_SLACK), inst.price_increment);
        console.log(`[exit] prob ${prob} ${hardHalt?'hard-halt flatten':prob >= TAKE_PROFIT_PROB ? 'take-profit' : 'stop'} selling ${qty}`);
        await placeOrder(inst, 'sell', qty, sellPrice, 'close');
        delete state.entries[inst.symbol];
      } else {
        const entry = state.entries[heldSide === 'yes' ? yes.symbol : byEvent[yes.event_id].no.symbol];
        if (entry && (entry.slices || 1) < SLICES && prob >= MIN_PROB && prob <= MAX_PROB) {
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
  const themePct = {}; for (const c of candidates) if (c.topUp) themePct[themeOf(c.name)]=(themePct[themeOf(c.name)]||0)+POSITION_PCT/SLICES;
  for (const c of candidates) {
    console.log(`[candidate] ${c.side} prob ${c.prob} liq $${Math.round(c.liquidity)} ${c.name.slice(0, 60)}`);
    if (softHalt) { console.log('[breaker] soft halt: skip new entry'); break; }
    if (c.liquidity < MIN_LIQUIDITY || c.prob > MAX_PROB) { console.log(`[gate] liq/prob skip ${c.name.slice(0,40)}`); continue; }
    if (openCount >= MAX_POSITIONS) break;
    const theme = themeOf(c.name);
    if ((themePct[theme]||0) + POSITION_PCT/SLICES > MAX_THEME_PCT) { console.log(`[theme-cap] ${theme} skip`); continue; }
    themePct[theme]=(themePct[theme]||0)+POSITION_PCT/SLICES;
    const notional = equity * POSITION_PCT / SLICES;
    const qty = Math.floor((notional / c.prob) * 100) / 100;
    if (qty < Number(c.inst.min_qty || 5)) continue;
    const limitPrice = roundToIncrement(c.prob + LIMIT_SLACK, c.inst.price_increment);
    await placeOrder(c.inst, 'buy', qty, limitPrice, 'open');
    const prev = state.entries[c.inst.symbol];
    state.entries[c.inst.symbol] = { prob: c.prob, at: new Date().toISOString(), slices: (prev?.slices || 0) + 1 };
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
