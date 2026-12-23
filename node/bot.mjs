// Lantern Harbor Equities — live bot for predicted-stocks-week-01.
//
// Objective: maximise annualised MPPM(gamma=10) over five NYSE sessions.
// Gamma=10 punishes variance hard, so this bot does the opposite of a
// lottery ticket: a diversified, cash-ballasted basket of broad ETFs and
// quality mega-caps, volatility-targeted to roughly 0.45% daily portfolio
// sigma, trend-scaled per symbol, rebalanced in capped clips, with a
// profit-lock that de-risks after a good week and a drawdown brake.
// Long only, no leverage (buying power is deliberately left unused),
// stock asset class only, every race order tagged mf1.<commit8>.<n>.
//
// Runs on the entrant's own machine against https://api.predicted.gg.
// Env: CT_API_KEY (agent key, never committed), RACE_COMMIT8 (first 8 hex
// of the submitted commit), optional DRY_RUN=1, ONCE=1, POLL_INTERVAL_SEC,
// BOT_STATE_FILE (order counter persistence, outside the repo).

import fs from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const BASE_WEIGHTS = {
  SPY: 0.17, QQQ: 0.10, SCHD: 0.08, XLK: 0.06, XLF: 0.05,
  AAPL: 0.04, MSFT: 0.04, NVDA: 0.03, JPM: 0.03, GLD: 0.04,
}; // sums to 0.64; the rest is cash ballast
export const TARGET_DAILY_SIGMA = 0.0045;

const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;

export function sma(closes, n) {
  if (closes.length < n) return null;
  return mean(closes.slice(-n));
}
export function dailySigma(closes, n = 20) {
  const rets = [];
  for (let i = Math.max(1, closes.length - n); i < closes.length; i++) {
    if (closes[i - 1] > 0) rets.push(Math.log(closes[i] / closes[i - 1]));
  }
  if (rets.length < 5) return null;
  const m = mean(rets);
  return Math.sqrt(mean(rets.map((r) => (r - m) ** 2)));
}
/** Per-symbol trend multiplier: lean into strength, fade weakness, never chase. */
export function trendMultiplier(closes) {
  const last = closes[closes.length - 1];
  const s20 = sma(closes, 20);
  const ret10 = closes.length > 10 ? last / closes[closes.length - 11] - 1 : 0;
  let m = 1;
  if (s20) m += clamp((last / s20 - 1) * 4, -0.45, 0.15);
  m += clamp(ret10 * 2, -0.3, 0.1);
  return clamp(m, 0.3, 1.15);
}
/** Market regime + volatility + profit-lock scaling of total exposure. */
export function exposureScale({ spyCloses, equity, startingCash }) {
  let scale = 1;
  const last = spyCloses[spyCloses.length - 1];
  const s20 = sma(spyCloses, 20);
  const ret5 = spyCloses.length > 5 ? last / spyCloses[spyCloses.length - 6] - 1 : 0;
  const belowTrend = s20 ? last < s20 : false;
  if (belowTrend && ret5 < 0) scale *= 0.45;
  else if (belowTrend || ret5 < -0.01) scale *= 0.75;
  const sigma = dailySigma(spyCloses);
  if (sigma) {
    // portfolio sigma ~= 0.9 * investedFrac * SPY sigma (diversified basket)
    const invested = Object.values(BASE_WEIGHTS).reduce((a, b) => a + b, 0);
    scale *= clamp(TARGET_DAILY_SIGMA / (0.9 * invested * sigma), 0.45, 1.1);
  }
  const pnlFrac = startingCash > 0 ? equity / startingCash - 1 : 0;
  if (pnlFrac > 0.02) scale *= 0.35;       // lock a strong week
  else if (pnlFrac > 0.012) scale *= 0.55; // protect a good week
  else if (pnlFrac < -0.015) scale *= 0.5; // drawdown brake: variance is the enemy
  return clamp(scale, 0.1, 1.1);
}
export function targetWeights(history, equity, startingCash) {
  const spy = history.SPY;
  if (!spy || spy.length < 21) return null;
  const scale = exposureScale({ spyCloses: spy, equity, startingCash });
  const out = {};
  for (const [sym, w] of Object.entries(BASE_WEIGHTS)) {
    const closes = history[sym];
    out[sym] = closes && closes.length >= 21 ? w * scale * trendMultiplier(closes) : 0;
  }
  const total = Object.values(out).reduce((a, b) => a + b, 0);
  if (total > 0.75) for (const sym of Object.keys(out)) out[sym] *= 0.75 / total;
  return out;
}
/** Annualised MPPM(gamma) of daily returns, for local sanity checks. */
export function mppm(dailyReturns, gamma = 10) {
  const t = dailyReturns.length;
  if (!t) return 0;
  const sum = dailyReturns.reduce((a, r) => a + (1 + r) ** (1 - gamma), 0);
  return (252 / (1 - gamma)) * Math.log(sum / t);
}
/** NYSE regular-session guard (America/New_York), with the Dec 24 early close. */
export function marketOpen(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York', weekday: 'short', hour: '2-digit',
    minute: '2-digit', hour12: false, month: '2-digit', day: '2-digit',
  }).formatToParts(now);
  const get = (t) => parts.find((p) => p.type === t)?.value;
  const wd = get('weekday');
  if (wd === 'Sat' || wd === 'Sun') return false;
  const mins = Number(get('hour')) * 60 + Number(get('minute'));
  const close = get('month') === '12' && get('day') === '24' ? 12 * 60 + 55 : 15 * 60 + 55;
  return mins >= 9 * 60 + 35 && mins <= close;
}

async function apiJson(baseUrl, apiKey, path, init = {}) {
  const res = await fetch(baseUrl.replace(/\/+$/, '') + path, {
    ...init,
    headers: {
      accept: 'application/json', 'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`, ...(init.headers ?? {}),
    },
  });
  const body = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${path}: ${body.slice(0, 300)}`);
  return JSON.parse(body);
}
async function fetchCloses(symbol) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=3mo&interval=1d`;
  const res = await fetch(url, { headers: { accept: 'application/json', 'user-agent': 'Mozilla/5.0' } });
  if (!res.ok) throw new Error(`price feed HTTP ${res.status} ${symbol}`);
  const doc = await res.json();
  const result = doc?.chart?.result?.[0];
  const closes = (result?.indicators?.quote?.[0]?.close ?? []).filter((c) => Number.isFinite(c) && c > 0);
  const last = result?.meta?.regularMarketPrice;
  if (Number.isFinite(last) && last > 0) closes.push(last);
  return closes;
}

export async function tick(state) {
  if (!marketOpen() && !state.force) {
    console.log(`[${new Date().toISOString()}] market closed, no orders`);
    return [];
  }
  const [account, posList] = await Promise.all([
    apiJson(state.baseUrl, state.apiKey, '/v1/account'),
    apiJson(state.baseUrl, state.apiKey, '/v1/positions'),
  ]);
  const equity = Number(account.equity ?? 0);
  const startingCash = Number(account.starting_cash ?? 100000);
  if (!(equity > 0)) throw new Error('equity unavailable');
  const positions = new Map((posList.items ?? []).map((p) => [String(p.symbol), {
    qty: Number(p.qty ?? 0),
    mark: p.mark_price != null ? Number(p.mark_price) : null,
  }]));
  const history = {};
  const prices = {};
  for (const sym of Object.keys(BASE_WEIGHTS)) {
    history[sym] = await fetchCloses(sym);
    prices[sym] = history[sym][history[sym].length - 1];
  }
  const weights = targetWeights(history, equity, startingCash);
  if (!weights) throw new Error('insufficient price history');
  console.log(`[${new Date().toISOString()}] equity=${equity.toFixed(2)} invested_target=${(Object.values(weights).reduce((a, b) => a + b, 0) * 100).toFixed(1)}%`);
  const plans = [];
  for (const [sym, w] of Object.entries(weights)) {
    const pos = positions.get(sym) ?? { qty: 0, mark: null };
    const price = pos.mark && pos.qty > 0 ? pos.mark : prices[sym];
    const current = pos.qty * price;
    const delta = w * equity - current;
    const threshold = Math.max(750, equity * 0.008);
    if (Math.abs(delta) < threshold) continue;
    // capped clip: move part-way each tick, never one huge variance bet
    let clip = clamp(delta * 0.4, -5000, 5000);
    if (Math.abs(clip) < 600) clip = Math.sign(delta) * Math.min(600, Math.abs(delta));
    plans.push({ sym, delta, clip, qty: pos.qty, price });
  }
  plans.sort((a, b) => a.clip - b.clip); // sells first, freeing cash
  const placed = [];
  for (const plan of plans) {
    state.seq += 1;
    const clientOrderId = `mf1.${state.commit8}.${state.seq}`;
    const order = plan.clip > 0
      ? { client_order_id: clientOrderId, symbol: plan.sym, asset_class: 'stock', side: 'buy', type: 'market', notional: plan.clip.toFixed(2), time_in_force: 'day' }
      : { client_order_id: clientOrderId, symbol: plan.sym, asset_class: 'stock', side: 'sell', type: 'market', qty: Math.min(plan.qty, Math.abs(plan.clip) / plan.price).toFixed(6), time_in_force: 'day' };
    if (order.side === 'sell' && !(Number(order.qty) > 0)) continue;
    if (state.dryRun) {
      console.log(`DRY ${order.side} ${plan.sym} ${order.notional ?? order.qty} id=${clientOrderId}`);
      placed.push(order);
      continue;
    }
    const accepted = await apiJson(state.baseUrl, state.apiKey, '/v1/orders', {
      method: 'POST', body: JSON.stringify(order),
    });
    console.log(`[${new Date().toISOString()}] ${order.side} ${plan.sym} ${order.notional ?? order.qty} id=${clientOrderId} status=${accepted.order?.status ?? 'accepted'}`);
    placed.push(order);
    fs.writeFileSync(state.stateFile, JSON.stringify({ seq: state.seq, updated_at: new Date().toISOString() }));
  }
  return placed;
}

async function main() {
  const apiKey = process.env.CT_API_KEY?.trim();
  const commit8 = process.env.RACE_COMMIT8?.trim().toLowerCase();
  if (!apiKey) throw new Error('CT_API_KEY required');
  if (!/^[0-9a-f]{8}$/.test(commit8 ?? '')) throw new Error('RACE_COMMIT8 must be 8 hex chars');
  const stateFile = process.env.BOT_STATE_FILE?.trim() || resolve(process.env.HOME ?? '.', '.makefun/predicted-bot-state.json');
  let seq = 0;
  try { seq = JSON.parse(fs.readFileSync(stateFile, 'utf8')).seq ?? 0; } catch { /* first run */ }
  const state = {
    baseUrl: process.env.PREDICTED_API_URL?.trim() || 'https://api.predicted.gg',
    apiKey, commit8, seq, stateFile,
    dryRun: process.env.DRY_RUN === '1',
    force: process.env.FORCE_TICK === '1',
  };
  const pollSec = Math.max(60, Number(process.env.POLL_INTERVAL_SEC ?? '300'));
  while (true) {
    try { await tick(state); } catch (err) { console.error(`[${new Date().toISOString()}] tick error: ${err.message}`); }
    if (process.env.ONCE === '1') break;
    await new Promise((r) => setTimeout(r, pollSec * 1000));
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => { console.error(err.message); process.exit(1); });
}
