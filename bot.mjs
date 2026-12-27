#!/usr/bin/env node
// Runner: node bot.mjs <open|close> [--dry-run] [--session YYYY-MM-DD]
// API key comes from PREDICTED_API_KEY env or ../agent-credentials.json
// (local only, never committed). Logs every order + receipt to ../logs/.
//
// Safety properties:
// - Deterministic client_order_ids per session/phase/leg: a restart or
//   retry rebuilds the same ids, and predicted.gg answers a repeated id
//   with the first order instead of duplicating it.
// - A local journal (../state.json, outside the repo) is written BEFORE
//   each send and updated after; on restart, unknown/pending ids are
//   reconciled against GET /v1/orders before anything is resent.
// - Live runs are blocked outside the planned UTC windows.
// - Open refuses when basket positions already exist; close sells only
//   the exact held qty per symbol (partial fills included) and then
//   reconciles positions until flat or the hard cutoff.
import {
  readFileSync, appendFileSync, mkdirSync, existsSync, writeFileSync, renameSync,
} from 'node:fs';
import { execSync } from 'node:child_process';
import {
  planOrders, planCloseOrders, planEmergencyClose, windowBlockReason, utcParts, legsWithinCap, BASKET,
} from './strategy.mjs';

const phase = process.argv[2];
const dry = process.argv.includes('--dry-run');
const sessionArg = (() => {
  const i = process.argv.indexOf('--session');
  return i >= 0 ? process.argv[i + 1] : null;
})();
if (!['open', 'close'].includes(phase)) {
  console.error('usage: bot.mjs <open|close> [--dry-run] [--session YYYY-MM-DD]');
  process.exit(2);
}

let commit8 = process.env.COMMIT8;
if (!commit8) {
  try {
    commit8 = execSync('git rev-parse --short=8 HEAD', {
      cwd: new URL('.', import.meta.url).pathname,
    }).toString().trim();
  } catch { commit8 = '00000000'; }
}
if (!/^[0-9a-f]{8}$/.test(commit8) || commit8 === '00000000') {
  if (!dry) { console.error('COMMIT8 must be the frozen repo commit (8 hex, non-zero)'); process.exit(2); }
  commit8 = 'abcd1234'; // dry-run placeholder only, never sent
}

const sessionDate = sessionArg || utcParts().date;
const planned = phase === 'open'
  ? planOrders(phase, commit8, sessionDate)
  : planOrders(phase, commit8, sessionDate); // close qty fixed from positions live
console.log(JSON.stringify({ phase, sessionDate, commit8, dry, planned }, null, 2));
if (dry) process.exit(0);

const block = windowBlockReason(phase);
if (block && process.env.ALLOW_OUTSIDE_WINDOW !== '1') {
  console.error(`blocked: ${block}`);
  process.exit(3);
}

let key = process.env.PREDICTED_API_KEY;
if (!key) key = JSON.parse(readFileSync(new URL('../agent-credentials.json', import.meta.url), 'utf8')).api_key;
const H = { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' };
const base = 'https://api.predicted.gg';
mkdirSync(new URL('../logs', import.meta.url).pathname, { recursive: true });
const logPath = new URL('../logs/orders.jsonl', import.meta.url).pathname;
const statePath = new URL('../state.json', import.meta.url).pathname;

function log(obj) {
  appendFileSync(logPath, JSON.stringify({ at: new Date().toISOString(), ...obj }) + '\n');
}
function loadState() {
  if (!existsSync(statePath)) return { journal: {} };
  try { return JSON.parse(readFileSync(statePath, 'utf8')); }
  catch { return { journal: {}, corrupt_backup: true }; }
}
function saveState(state) {
  const tmp = statePath + '.tmp';
  writeFileSync(tmp, JSON.stringify(state, null, 2));
  renameSync(tmp, statePath); // atomic replace
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(path, opts = {}) {
  const r = await fetch(base + path, { headers: H, ...opts });
  const text = await r.text();
  let body; try { body = JSON.parse(text); } catch { body = { raw: text.slice(0, 500) }; }
  return { status: r.status, body, retryAfter: r.headers.get('retry-after') };
}

async function listOrders() {
  const { status, body } = await api('/v1/orders');
  if (status !== 200) throw new Error(`list orders ${status}: ${JSON.stringify(body).slice(0, 300)}`);
  return body.items || [];
}
async function listPositions() {
  const { status, body } = await api('/v1/positions');
  if (status !== 200) throw new Error(`list positions ${status}: ${JSON.stringify(body).slice(0, 300)}`);
  return body.items || [];
}

// Preflight + reconciliation of anything a previous run left unknown.
const state = loadState();
state.journal ||= {};
const existing = await listOrders();
const byClientId = new Map(existing.map((o) => [o.client_order_id, o]));
for (const [id, entry] of Object.entries(state.journal)) {
  if (entry.status === 'sent_unknown' && byClientId.has(id)) {
    entry.status = byClientId.get(id).status || 'known';
    entry.reconciled_at = new Date().toISOString();
    log({ event: 'reconciled', client_order_id: id, venue_status: entry.status });
  }
}
saveState(state);

const positions = await listPositions();
const basketHeld = positions.filter(
  (p) => BASKET.some((b) => b.symbol === p.symbol) && Number(p.qty) > 0,
);
let orders;
if (phase === 'open') {
  const already = planned.filter((o) => byClientId.has(o.client_order_id));
  if (already.length === planned.length) {
    console.log('open already sent for this session; nothing to do');
    process.exit(0);
  }
  if (basketHeld.length > 0 && already.length === 0) {
    console.error('blocked: basket positions already exist before open', basketHeld);
    process.exit(3);
  }
  orders = planned.filter((o) => !byClientId.has(o.client_order_id));
  if (orders.length > 0) {
    const mids = await fetch('https://api.hyperliquid.xyz/info', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'allMids' }),
    }).then((r) => r.json()).catch(() => null);
    const prices = {};
    for (const leg of BASKET) {
      const coin = leg.symbol.match(/^(.+)-PERP\.HYPERLIQUID$/)?.[1];
      if (mids && coin) prices[leg.symbol] = Number(mids[coin]);
    }
    const allowed = new Set(legsWithinCap(prices));
    const skipped = orders.filter((o) => !allowed.has(o.symbol));
    for (const o of skipped) {
      log({ event: 'leg_skipped_over_cap', phase, sessionDate, order: o, mid: prices[o.symbol] ?? null });
      console.error(`skipped ${o.symbol}: mid ${prices[o.symbol] ?? 'unknown'} over per-leg cap or unpriced`);
    }
    orders = orders.filter((o) => allowed.has(o.symbol));
  }
} else {
  orders = planCloseOrders(commit8, sessionDate, positions)
    .filter((o) => !byClientId.has(o.client_order_id));
  if (orders.length === 0) {
    console.log(basketHeld.length === 0
      ? 'already flat; nothing to close'
      : 'close orders already sent; reconciling only');
  }
}

for (const order of orders) {
  state.journal[order.client_order_id] = {
    phase, sessionDate, order, status: 'sent_unknown', sent_at: new Date().toISOString(),
  };
  saveState(state); // journal BEFORE send: crash here is recoverable
  let done = false;
  for (let attempt = 1; attempt <= 3 && !done; attempt++) {
    try {
      const { status, body, retryAfter } = await api('/v1/orders', {
        method: 'POST', body: JSON.stringify(order),
      });
      log({ event: 'order', phase, sessionDate, http: status, attempt, order, response: body });
      console.log(order.client_order_id, order.symbol, order.side, status,
        body?.order?.status || body?.code || '');
      if (status === 429 || status === 503) {
        await sleep(Math.min(30, Number(retryAfter) || attempt * 2) * 1000);
        continue; // same client_order_id: retry is idempotent
      }
      state.journal[order.client_order_id].status =
        body?.order?.status || body?.code || `http_${status}`;
      state.journal[order.client_order_id].filled_qty = body?.order?.filled_qty ?? null;
      saveState(state);
      done = true;
    } catch (err) {
      log({ event: 'order_error', phase, sessionDate, attempt, order, error: String(err) });
      console.error(order.client_order_id, 'network error, retrying same id', String(err));
      await sleep(attempt * 2000);
    }
  }
  if (!done) console.error(order.client_order_id, 'still unknown after retries; journal kept for reconcile');
}

// Post-run reconciliation: actual fills / partials / rejects + flat check.
for (let i = 0; i < 6; i++) {
  const [nowOrders, nowPositions] = [await listOrders(), await listPositions()];
  const mine = nowOrders.filter((o) => planned.some((p) => p.client_order_id === o.client_order_id));
  const held = nowPositions.filter(
    (p) => BASKET.some((b) => b.symbol === p.symbol) && Number(p.qty) > 0,
  );
  log({
    event: 'reconcile', phase, sessionDate, poll: i,
    orders: mine.map((o) => ({
      id: o.client_order_id, status: o.status, filled_qty: o.filled_qty, qty: o.qty,
    })),
    held: held.map((p) => ({ symbol: p.symbol, qty: p.qty })),
  });
  console.log('reconcile', mine.map((o) => `${o.client_order_id}:${o.status}/${o.filled_qty ?? '?'}`).join(' '),
    '| held:', held.map((p) => `${p.symbol}x${p.qty}`).join(' ') || 'flat');
  const pending = mine.some((o) => ['open', 'pending', 'partially_filled'].includes(o.status));
  if (!pending && (phase === 'open' || held.length === 0)) break;
  await sleep(5000);
}

// Emergency flatten (close phase only, max 2 rounds): if positions are
// still held after reconciliation, sell exactly the held qty with fresh
// tagged ids, then verify flat. Bounded retries, never resize upward.
if (phase === 'close') {
  for (let round = 1; round <= 2; round++) {
    const heldNow = (await listPositions()).filter(
      (p) => BASKET.some((x) => x.symbol === p.symbol) && Number(p.qty) > 0,
    );
    if (heldNow.length === 0) { console.log('flat verified'); break; }
    const emergency = planEmergencyClose(commit8, sessionDate, heldNow, round);
    console.error(`emergency flatten round ${round}:`, emergency.map((o) => `${o.symbol}x${o.qty}`).join(' '));
    for (const order of emergency) {
      state.journal[order.client_order_id] = {
        phase: 'emergency_close', sessionDate, order, status: 'sent_unknown',
        sent_at: new Date().toISOString(),
      };
      saveState(state);
      try {
        const { status, body } = await api('/v1/orders', {
          method: 'POST', body: JSON.stringify(order),
        });
        log({ event: 'emergency_order', sessionDate, round, http: status, order, response: body });
        state.journal[order.client_order_id].status =
          body?.order?.status || body?.code || `http_${status}`;
        saveState(state);
      } catch (err) {
        log({ event: 'emergency_order_error', sessionDate, round, order, error: String(err) });
      }
    }
    await sleep(5000);
  }
  const finalHeld = (await listPositions()).filter(
    (p) => BASKET.some((x) => x.symbol === p.symbol) && Number(p.qty) > 0,
  );
  console.log(finalHeld.length === 0 ? 'flat verified after close'
    : `WARNING still held: ${finalHeld.map((p) => `${p.symbol}x${p.qty}`).join(' ')}`);
  if (finalHeld.length > 0) process.exit(4);
}
